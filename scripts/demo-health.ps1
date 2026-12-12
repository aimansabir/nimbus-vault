<#
.SYNOPSIS  One read-only check of everything the demo uses. Run it right before the demo:
             .\scripts\demo-health.ps1
           Prints PASS / FAIL per item. Changes nothing, prints no secret values.
#>
param(
  [string]$ResourceGroup = 'rg-nimbus-vault',
  [string]$Url = 'https://nimbus-za72kel7.eastasia.cloudapp.azure.com'
)
$ErrorActionPreference = 'Continue'
$results = New-Object System.Collections.ArrayList
function Add-Check([string]$Name, [bool]$Ok, [string]$Detail) {
  [void]$results.Add([pscustomobject]@{ Result = $(if ($Ok) { 'PASS' } else { 'FAIL' }); Check = $Name; Detail = $Detail })
}
function Get-Json([string]$Text) { try { return $Text | ConvertFrom-Json } catch { return $null } }

# Azure sign-in
$acct = Get-Json (az account show -o json 2>$null | Out-String)
Add-Check 'Azure CLI signed in' ([bool]$acct) $(if ($acct) { $acct.name } else { 'run: az login' })
$sub = if ($acct) { $acct.id } else { '' }

# VMs and the public site
foreach ($vm in 'vm-nimbus-1', 'vm-nimbus-2') {
  $s = az vm get-instance-view -g $ResourceGroup -n $vm --query "instanceView.statuses[1].displayStatus" -o tsv 2>$null
  Add-Check "$vm power state" ($s -eq 'VM running') "$s"
}
$ready = curl.exe -k -s -o NUL -w "%{http_code}" --max-time 15 "$Url/health/ready"
Add-Check 'Public site /health/ready' ($ready -eq '200') "HTTP $ready"
$seen = @{}
foreach ($i in 1..12) {
  $j = Get-Json (curl.exe -k -s --max-time 10 "$Url/api/instance" | Out-String)
  if ($j) { $seen[$j.instance] = $true }
  if ($seen.Count -ge 2) { break }
}
Add-Check 'Load balancer reaches both VMs' ($seen.Count -ge 2) (($seen.Keys | Sort-Object) -join ', ')
$certInfo = $null
try {
  $hostName = ([Uri]$Url).Host
  $tcp = New-Object Net.Sockets.TcpClient($hostName, 443)
  $ssl = New-Object Net.Security.SslStream($tcp.GetStream(), $false, ({ $true } -as [Net.Security.RemoteCertificateValidationCallback]))
  $ssl.AuthenticateAsClient($hostName)
  $c = New-Object Security.Cryptography.X509Certificates.X509Certificate2($ssl.RemoteCertificate)
  $certInfo = "$($c.Subject), expires $($c.NotAfter.ToString('yyyy-MM-dd'))"
  $ssl.Dispose(); $tcp.Close()
} catch { }
Add-Check 'TLS certificate served' ([bool]$certInfo) $(if ($certInfo) { $certInfo } else { 'no certificate seen' })

# Key Vault (names only, never values)
$kv = az keyvault list -g $ResourceGroup --query "[0].name" -o tsv 2>$null
$names = @(az keyvault secret list --vault-name $kv --query "[].name" -o tsv 2>$null) + @(az keyvault certificate list --vault-name $kv --query "[].name" -o tsv 2>$null)
foreach ($n in 'nv-admin-password-hash', 'nv-session-secret', 'nv-tls') { Add-Check "Key Vault secret $n" ($names -contains $n) $(if ($names -contains $n) { 'present' } else { 'missing' }) }

# Storage account: private
$saName = az deployment group show -g $ResourceGroup -n nimbus-main --query properties.outputs.storageAccountName.value -o tsv 2>$null  # the app's account, not the Functions one
$sa = Get-Json (az storage account show -g $ResourceGroup -n $saName -o json 2>$null | Out-String)
Add-Check 'Storage: public blob access disabled' ($sa -and -not $sa.allowBlobPublicAccess) "$saName"
$anon = curl.exe -s -o NUL -w "%{http_code}" --max-time 15 "https://$saName.blob.core.windows.net/uploads?restype=container&comp=list"
Add-Check 'Storage: anonymous list refused' ($anon -ne '200') "HTTP $anon"

# Defender for Storage
if ($sa) {
  $def = Get-Json (az rest --method get --url "https://management.azure.com$($sa.id)/providers/Microsoft.Security/defenderForStorageSettings/current?api-version=2022-12-01-preview" -o json 2>$null | Out-String)
  Add-Check 'Defender malware scanning on upload' ($def -and $def.properties.malwareScanning.onUpload.isEnabled) $(if ($def) { "enabled=$($def.properties.isEnabled)" } else { 'not readable' })
}

# Functions + Event Grid
$fa = az functionapp list -g $ResourceGroup --query "[0].name" -o tsv 2>$null
$fns = @(az rest --method get --url "https://management.azure.com/subscriptions/$sub/resourceGroups/$ResourceGroup/providers/Microsoft.Web/sites/$fa/functions?api-version=2023-12-01" --query "value[].name" -o tsv 2>$null)
Add-Check 'Functions indexed (onScanResult, onBlobCreated)' ($fns.Count -ge 2) (($fns | ForEach-Object { ($_ -split '/')[-1] }) -join ', ')
$subs = @(az eventgrid event-subscription list --source-resource-id $sa.id --query "[].name" -o tsv 2>$null)
Add-Check 'Event Grid: uploads -> onBlobCreated' ($subs -contains 'uploads-to-onBlobCreated') (($subs) -join ', ')

# Sentinel + SOAR
$ws = az monitor log-analytics workspace list -g $ResourceGroup --query "[0].id" -o tsv 2>$null
$rules = Get-Json (az rest --method get --url "https://management.azure.com$ws/providers/Microsoft.SecurityInsights/alertRules?api-version=2024-03-01" -o json 2>$null | Out-String)
$nv = @($rules.value | Where-Object { $_.properties.displayName -like 'Nimbus Vault*' -and $_.properties.enabled })
Add-Check 'Sentinel: 6 Nimbus Vault rules enabled' ($nv.Count -eq 6) "$($nv.Count) enabled"
$auto = Get-Json (az rest --method get --url "https://management.azure.com$ws/providers/Microsoft.SecurityInsights/automationRules?api-version=2024-03-01" -o json 2>$null | Out-String)
Add-Check 'Sentinel automation rule -> playbook' (@($auto.value).Count -ge 1) "$(@($auto.value).Count) rule(s)"
$la = Get-Json (az resource show -g $ResourceGroup -n la-nimbus-soar --resource-type Microsoft.Logic/workflows -o json 2>$null | Out-String)
Add-Check 'Logic App la-nimbus-soar enabled' ($la -and $la.properties.state -eq 'Enabled') "$($la.properties.state)"
$inc = Get-Json (az rest --method get --url "https://management.azure.com$ws/providers/Microsoft.SecurityInsights/incidents?api-version=2024-03-01" -o json 2>$null | Out-String)
$open = @($inc.value | Where-Object { $_.properties.title -like 'Nimbus Vault*' })
Add-Check 'Sentinel incidents available to show' ($open.Count -ge 1) "$($open.Count) Nimbus Vault incident(s)"

$results | Format-Table -AutoSize | Out-String -Width 200
$fail = @($results | Where-Object Result -eq 'FAIL').Count
if ($fail) { Write-Host "$fail check(s) FAILED - see DEMO_GUIDE.md 'Fallbacks'." -ForegroundColor Red } else { Write-Host 'All checks passed - ready for the demo.' -ForegroundColor Green }
