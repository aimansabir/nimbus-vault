# Shared helpers for the Nimbus Vault deployment scripts (Windows PowerShell 5.1+ / PowerShell 7).
# Nothing here creates resources.
# 'Continue', not 'Stop': in Windows PowerShell 5.1 a native command (az) that
# writes to stderr - even with 2>$null - becomes a TERMINATING error under 'Stop'.
# Every step that matters checks $LASTEXITCODE and throws explicitly instead.
$ErrorActionPreference = 'Continue'
$script:Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$script:Profiles = @('core', 'ha', 'security', 'dr', 'private')

function Assert-AzReady {
  if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
    throw 'Azure CLI not found. Install it: winget install --exact --id Microsoft.AzureCLI  (then open a new terminal and run az login)'
  }
  $acct = az account show --output json 2>$null | ConvertFrom-Json
  if (-not $acct) { throw 'Not signed in. Run: az login' }
  az bicep version 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) { Write-Host 'Installing the Bicep CLI (az bicep install)...'; az bicep install | Out-Null }
  Write-Host ("Subscription: {0}  (signed in as {1})" -f $acct.name, $acct.user.name)
  return $acct
}

function Set-DeploymentEnvironment([string]$Profile) {
  if ($script:Profiles -notcontains $Profile) { throw "Unknown profile '$Profile'. Use one of: $($script:Profiles -join ', ')" }
  # The signed-in user's object ID (gets deploy-container upload and Key Vault secret/cert rights).
  if (-not $env:NV_DEPLOYER_OBJECT_ID) { $env:NV_DEPLOYER_OBJECT_ID = (az ad signed-in-user show --query id --output tsv) }
  if ($Profile -ne 'core' -and -not $env:NV_SSH_PUBLIC_KEY) {
    # Azure requires an SSH key on Linux VMs even though no SSH port is opened.
    $key = Join-Path $HOME '.ssh\nimbus_vault_rsa'
    if (-not (Test-Path "$key.pub")) {
      New-Item -ItemType Directory -Force (Split-Path $key) | Out-Null
      ssh-keygen -t rsa -b 4096 -N '""' -f $key -C 'nimbus-vault-emergency' | Out-Null
    }
    $env:NV_SSH_PUBLIC_KEY = (Get-Content "$key.pub" -Raw).Trim()
  }
  return (Join-Path $script:Root "infra\parameters\$Profile.bicepparam")
}

function Get-DeploymentOutputs([string]$ResourceGroup) {
  $o = az deployment group show --resource-group $ResourceGroup --name nimbus-main --query properties.outputs --output json | ConvertFrom-Json
  $h = @{}
  foreach ($p in $o.PSObject.Properties) { $h[$p.Name] = $p.Value.value }
  return $h
}

function ConvertTo-B64File([string]$Path) {
  $t = [IO.File]::ReadAllText($Path) -replace "`r", ''
  return [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t))
}

# Pushes the current configuration to existing VMs with Azure Run Command (no SSH,
# no open port), ONE VM AT A TIME: app.env (deployment outputs, no secrets),
# nginx site, update script, systemd units; then installs the uploaded package
# if it changed, restarts if the settings changed, and waits for /health/ready.
# Needed because a VM's customData (cloud-init) cannot change after creation.
function Push-VmConfig([string]$ResourceGroup, $Out) {
  $settings = @{}
  foreach ($p in $Out.vmSettings.PSObject.Properties) { $settings[$p.Name] = [string]$p.Value }
  foreach ($vm in $Out.vmNames) {
    $envMap = $settings.Clone(); $envMap['INSTANCE_NAME'] = $vm
    $envText = (($envMap.Keys | Sort-Object | ForEach-Object { "$_=$($envMap[$_])" }) -join "`n") + "`n"
    $envB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($envText))
    $vmDir = Join-Path $script:Root 'infra\vm'
    $sh = @"
[ -z "`${BASH_VERSION:-}" ] && exec /bin/bash "`$0" "`$@"   # Run Command starts scripts with sh
set -uo pipefail
w() { echo "`$2" | base64 -d > "`$1.new" && mv -f "`$1.new" "`$1"; }
echo '$envB64' | base64 -d > /etc/nimbus-vault/app.env.new
chgrp nimbus /etc/nimbus-vault/app.env.new; chmod 0640 /etc/nimbus-vault/app.env.new
envchanged=0
if ! cmp -s /etc/nimbus-vault/app.env.new /etc/nimbus-vault/app.env; then mv -f /etc/nimbus-vault/app.env.new /etc/nimbus-vault/app.env; envchanged=1; else rm -f /etc/nimbus-vault/app.env.new; fi
w /etc/nginx/sites-available/nimbus-vault '$(ConvertTo-B64File (Join-Path $vmDir 'nginx.conf'))'
w /usr/local/bin/nimbus-vault-update '$(ConvertTo-B64File (Join-Path $vmDir 'nimbus-vault-update.sh'))'; chmod 0755 /usr/local/bin/nimbus-vault-update
w /etc/systemd/system/nimbus-vault.service '$(ConvertTo-B64File (Join-Path $vmDir 'nimbus-vault.service'))'
w /etc/systemd/system/nimbus-tls.service '$(ConvertTo-B64File (Join-Path $vmDir 'nimbus-tls.service'))'
systemctl daemon-reload; systemctl enable nimbus-tls >/dev/null 2>&1
systemctl start nimbus-tls
if nginx -t -q; then systemctl reload nginx || systemctl restart nginx; echo "nginx: config OK"; else echo "nginx: CONFIG INVALID"; fi
before=`$(cat /opt/nimbus-vault/current/.package-sha256 2>/dev/null)
/usr/local/bin/nimbus-vault-update >/dev/null 2>&1
after=`$(cat /opt/nimbus-vault/current/.package-sha256 2>/dev/null)
if [ "`$before" = "`$after" ] && [ `$envchanged = 1 ]; then systemctl restart nimbus-vault; fi
echo "package `${after:0:12} (changed: `$([ "`$before" = "`$after" ] && echo no || echo yes)), settings changed: `$envchanged"
for i in `$(seq 1 40); do curl -sf http://127.0.0.1/health/ready >/dev/null && { echo NV-READY; exit 0; }; sleep 3; done
echo NV-NOT-READY; journalctl -u nimbus-vault -n 6 --no-pager | cut -c1-200
"@
    $f = Join-Path $env:TEMP "nv-push-$vm.sh"
    [IO.File]::WriteAllText($f, ($sh -replace "`r", ''))
    Write-Host "  $vm : pushing configuration (the other VM keeps serving)..."
    $msg = az vm run-command invoke -g $ResourceGroup -n $vm --command-id RunShellScript --scripts "@$f" --query "value[0].message" -o tsv 2>$null
    Remove-Item $f -Force
    ($msg -split "`n") | Where-Object { $_ -match 'nginx:|package|NV-|nimbus|cannot|Invalid|-' -and $_ -notmatch '^\[std' } | Select-Object -First 10 | ForEach-Object { Write-Host "    $_" }
    # -join first: -notmatch on an array filters its lines instead of testing them.
    if (($msg -join "`n") -notmatch 'NV-READY') { Write-Host "  !! $vm is not ready - see the lines above." }
  }
}


