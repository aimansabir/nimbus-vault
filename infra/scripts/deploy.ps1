<#
.SYNOPSIS  Deploy Nimbus Vault with one profile. CREATES PAID AZURE RESOURCES.
.DESCRIPTION
  1. resource group (if missing)       4. shared TLS certificate in Key Vault
  2. Bicep: infra/main.bicep + profile 5. security profile: Functions code + Event Grid
  3. app package -> storage "deploy"    6. prints the app URL and next steps
  The VMs install the package themselves (cloud-init) with their managed identity.
  Read COST_ESTIMATE.md first. Remove everything with cleanup.ps1.
.EXAMPLE   .\infra\scripts\deploy.ps1 -Profile ha -ResourceGroup rg-nimbus-vault -Location eastasia
#>
param(
  [Parameter(Mandatory)][ValidateSet('core', 'ha', 'security', 'dr', 'private')][string]$Profile,
  [Parameter(Mandatory)][string]$ResourceGroup,
  [string]$Location = 'eastasia',
  [switch]$Yes   # skip the typed confirmation (only if you already approved the cost)
)
. "$PSScriptRoot\common.ps1"
$acct = Assert-AzReady
$params = Set-DeploymentEnvironment $Profile

$costs = @{ core = '~$1-2/month'; ha = '~$0.06/hour (~$45-47/month 24x7)'; security = '~$0.07/hour (~$55-57/month 24x7)'; dr = '~$0.07/hour (~$55-58/month 24x7)'; private = '~$0.10/hour (~$79-81/month 24x7)' }
Write-Host "`nProfile '$Profile' in '$ResourceGroup' ($Location), subscription '$($acct.name)'."
Write-Host "Estimated cost while deployed: $($costs[$Profile]) - an ESTIMATE from list prices (COST_ESTIMATE.md), not a bill."
if (-not $Yes) {
  $answer = Read-Host "Type DEPLOY to create these resources"
  if ($answer -ne 'DEPLOY') { Write-Host 'Cancelled. Nothing was created.'; exit 1 }
}

if ((az group exists --name $ResourceGroup) -eq 'false') {
  az group create --name $ResourceGroup --location $Location --tags project=nimbus-vault --output none
}

# New subscriptions (e.g. Azure for Students) start with most services unregistered.
# Registering a resource provider is free and creates nothing.
$providers = 'Microsoft.Storage', 'Microsoft.KeyVault', 'Microsoft.ManagedIdentity', 'Microsoft.OperationalInsights', 'Microsoft.Insights'
if ($Profile -ne 'core') { $providers += 'Microsoft.Compute', 'Microsoft.Network' }
if ($Profile -in 'security', 'dr', 'private') { $providers += 'Microsoft.Web', 'Microsoft.EventGrid', 'Microsoft.Logic', 'Microsoft.Security', 'Microsoft.SecurityInsights', 'Microsoft.OperationsManagement' }
foreach ($p in $providers) {
  if ((az provider show --namespace $p --query registrationState --output tsv) -ne 'Registered') {
    Write-Host "Registering resource provider $p (free, one-time)..."
    az provider register --namespace $p --wait --output none
  }
}

# Session secret: created ONCE, never overwritten (both VMs must share it, and a
# redeploy must not sign everyone out). Only its version ID is ever printed.
function Get-SecretVersion([string]$Vault, [string]$Name) {
  $id = az keyvault secret show --vault-name $Vault --name $Name --query id --output tsv 2>$null
  if ($id) { return ($id -split '/')[-1] } else { return '' }
}
# Existing VMs are never re-created or re-PUT (customData is immutable); their
# configuration is pushed with Run Command after the deployment instead.
# (no parentheses inside --query: az.cmd passes arguments through cmd.exe)
$existingVms = @(az vm list -g $ResourceGroup --query "[].name" -o tsv 2>$null | Where-Object { $_ -like 'vm-*' })
$env:NV_DEPLOY_VMS = if ($existingVms.Count -ge 2) { 'false' } else { 'true' }
if ($env:NV_DEPLOY_VMS -eq 'false') { Write-Host "VMs exist ($($existingVms -join ', ')): configuration will be pushed with Run Command." }
$kvBefore = az keyvault list -g $ResourceGroup --query "[0].name" --output tsv 2>$null
$sessionVersionBefore = if ($kvBefore) { Get-SecretVersion $kvBefore 'nv-session-secret' } else { '' }

Write-Host "`n[1/5] Deploying infrastructure (10-20 minutes)..."
az deployment group create --resource-group $ResourceGroup --name nimbus-main --parameters $params --output none --only-show-errors
if ($LASTEXITCODE -ne 0) { throw 'Bicep deployment failed - see the Azure Portal -> resource group -> Deployments.' }
$out = Get-DeploymentOutputs $ResourceGroup
$kv = $out.keyVaultName

Write-Host "[2/5] Session secret 'nv-session-secret' (create once, never rotate)..."
$sessionVersion = Get-SecretVersion $kv 'nv-session-secret'
if (-not $sessionVersion) {
  $bytes = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $tmp = [System.IO.Path]::GetTempFileName()
  try {
    [System.IO.File]::WriteAllText($tmp, (($bytes | ForEach-Object { $_.ToString('x2') }) -join ''))
    for ($i = 0; $i -lt 10; $i++) {   # the Key Vault role can take a minute to apply
      az keyvault secret set --vault-name $kv --name nv-session-secret --file $tmp --content-type text/plain --output none --only-show-errors
      if ($LASTEXITCODE -eq 0) { break }; Start-Sleep -Seconds 15
    }
  } finally { Remove-Item $tmp -Force }
  $sessionVersion = Get-SecretVersion $kv 'nv-session-secret'
  Write-Host "  created (version $sessionVersion)"
} elseif ($sessionVersionBefore -and $sessionVersionBefore -ne $sessionVersion) {
  throw "nv-session-secret changed during this deployment ($sessionVersionBefore -> $sessionVersion). It must never rotate."
} else {
  Write-Host "  unchanged (version $sessionVersion)"
}

if ($Profile -ne 'core') {
  Write-Host "[3/5] Shared TLS certificate 'nv-tls' for $($out.fqdn) (self-signed, PEM, created once)..."
  $exists = az keyvault certificate show --vault-name $kv --name nv-tls --query id --output tsv 2>$null
  if (-not $exists) {
    $policy = @{ issuerParameters = @{ name = 'Self' }; keyProperties = @{ exportable = $true; keyType = 'RSA'; keySize = 2048; reuseKey = $true }
      secretProperties = @{ contentType = 'application/x-pem-file' }
      x509CertificateProperties = @{ subject = "CN=$($out.fqdn)"; subjectAlternativeNames = @{ dnsNames = @($out.fqdn) }; validityInMonths = 12; keyUsage = @('digitalSignature', 'keyEncipherment'); ekus = @('1.3.6.1.5.5.7.3.1') }
      lifetimeActions = @(@{ trigger = @{ daysBeforeExpiry = 30 }; action = @{ actionType = 'EmailContacts' } }) } | ConvertTo-Json -Depth 8
    $pf = Join-Path $env:TEMP 'nv-tls-policy.json'; [System.IO.File]::WriteAllText($pf, $policy)
    az keyvault certificate create --vault-name $kv --name nv-tls --policy "@$pf" --output none
    Remove-Item $pf
    for ($i = 0; $i -lt 20; $i++) {
      if (az keyvault secret show --vault-name $kv --name nv-tls --query id --output tsv 2>$null) { break }; Start-Sleep -Seconds 5
    }
  }
  # VM sign-in: only the password HASH lives in Key Vault. Set it with set-admin-password.ps1.
  if (-not (Get-SecretVersion $kv 'nv-admin-password-hash')) {
    Write-Host "  !! Key Vault has no 'nv-admin-password-hash' yet. The VMs keep restarting the app until it exists."
    Write-Host "     Run:  .\infra\scripts\set-admin-password.ps1 -ResourceGroup $ResourceGroup"
  }
}

Write-Host "[4/5] Uploading the app package (committed code only: git archive HEAD)..."
$pkg = Join-Path $env:TEMP 'nimbus-vault.tgz'
git -C $Root archive --format=tar.gz -o $pkg HEAD
if ($LASTEXITCODE -ne 0) { throw 'git archive failed - commit your changes first.' }
# The role assignment for the deploy container can take a minute to apply.
for ($i = 0; $i -lt 10; $i++) {
  az storage blob upload --auth-mode login --account-name $out.storageAccountName --container-name deploy --name nimbus-vault.tgz --file $pkg --overwrite --only-show-errors --output none
  if ($LASTEXITCODE -eq 0) { break }
  Start-Sleep -Seconds 20
}
Remove-Item $pkg
if ($Profile -ne 'core' -and $env:NV_DEPLOY_VMS -eq 'false') {
  Write-Host "[4b] Updating the existing VMs one at a time..."
  Push-VmConfig $ResourceGroup $out
}

if ($Profile -in @('security', 'dr', 'private')) {
  Write-Host "[5/5] Publishing the Functions app and creating Event Grid subscriptions..."
  Push-Location $Root
  node scripts/build-functions.js
  $zip = Join-Path $env:TEMP 'nimbus-functions.zip'
  if (Test-Path $zip) { Remove-Item $zip }
  # Not Compress-Archive: in Windows PowerShell 5.1 it writes '\' into zip paths,
  # which Linux treats as part of the file name (entry point "does not exist").
  $items = Get-ChildItem functions -Exclude node_modules, local.settings.json | ForEach-Object { $_.Name }
  tar -a -c -f $zip -C functions @items
  if ($LASTEXITCODE -ne 0) { throw 'Could not build the Functions zip.' }
  az functionapp deployment source config-zip --resource-group $ResourceGroup --name $out.functionAppName --src $zip --build-remote true --output none
  Remove-Item $zip
  Pop-Location
  $topicName = ($out.scanTopicId -split '/')[-1]
  $prefix = if ($env:NV_PREFIX) { $env:NV_PREFIX } else { 'nimbus' }
  $funcIdentity = az identity show --resource-group $ResourceGroup --name "id-$prefix-func" --query id --output tsv
  az deployment group create --only-show-errors --resource-group $ResourceGroup --name nimbus-event-grid --template-file (Join-Path $Root 'infra\event-grid.bicep') `
    --parameters functionAppName=$($out.functionAppName) scanTopicName=$topicName storageAccountName=$($out.storageAccountName) funcIdentityId=$funcIdentity --output none
  if ($LASTEXITCODE -ne 0) { throw 'Event Grid subscriptions failed (is the Functions app indexed? see Portal -> Function App -> Functions).' }
}

Write-Host "`nDone."
if ($out.appUrl) {
  Write-Host "App:              $($out.appUrl)   (the VMs finish installing ~5 minutes after deployment)"
  Write-Host "Entra redirect:   $($out.entraRedirectUri)   (add it to your app registration)"
  Write-Host "Check:            .\infra\scripts\verify.ps1 -ResourceGroup $ResourceGroup"
}
Write-Host "Stop paying:      .\infra\scripts\cleanup.ps1 -ResourceGroup $ResourceGroup"
