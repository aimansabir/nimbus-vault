<#
.SYNOPSIS  READ-ONLY checks of a deployment. Changes nothing.
.EXAMPLE   .\infra\scripts\verify.ps1 -ResourceGroup rg-nimbus-vault
           .\infra\scripts\verify.ps1 -ResourceGroup rg-nimbus-vault -EndToEnd   (also runs npm run verify:live)
#>
param([Parameter(Mandatory)][string]$ResourceGroup, [switch]$EndToEnd)
. "$PSScriptRoot\common.ps1"
Assert-AzReady | Out-Null
$out = Get-DeploymentOutputs $ResourceGroup
$fail = 0
function Check([string]$Name, [bool]$Ok, [string]$Detail = '') {
  if ($Ok) { Write-Host "  [ok]   $Name $Detail" -ForegroundColor Green } else { Write-Host "  [FAIL] $Name $Detail" -ForegroundColor Red; $script:fail++ }
}

Write-Host "`nStorage account $($out.storageAccountName)"
$sa = az storage account show -g $ResourceGroup -n $out.storageAccountName --output json | ConvertFrom-Json
Check 'anonymous blob access disabled' ($sa.allowBlobPublicAccess -eq $false)
Check 'HTTPS only, TLS 1.2+' ($sa.enableHttpsTrafficOnly -and $sa.minimumTlsVersion -eq 'TLS1_2')
Check 'shared key access' $true "(allowSharedKeyAccess = $($sa.allowSharedKeyAccess); disable only after Entra-only verification - SECURITY.md)"
$bs = az storage account blob-service-properties show -g $ResourceGroup -n $out.storageAccountName --output json | ConvertFrom-Json
Check 'blob versioning on' ($bs.isVersioningEnabled -eq $true)
Check 'blob soft delete on' ($bs.deleteRetentionPolicy.enabled -eq $true) "($($bs.deleteRetentionPolicy.days) days)"
$containers = az storage container list --account-name $out.storageAccountName --auth-mode login --query "[].{n:name,p:properties.publicAccess}" --output json 2>$null | ConvertFrom-Json
if ($containers) { Check 'containers private' (-not ($containers | Where-Object { $_.p })) "($(($containers.n) -join ', '))" }
else { Write-Host '  [info] container list needs Storage Blob Data Reader for your user - skipped' }

if ($out.loadBalancerId) {
  Write-Host "`nHigh availability"
  $vms = az vm list -g $ResourceGroup -d --query "[].{n:name,s:powerState,z:zones[0],ip:publicIps}" --output json | ConvertFrom-Json
  foreach ($vm in $vms) { Check "VM $($vm.n) running" ($vm.s -eq 'VM running') "(zone $($vm.z); public IP: $(if ($vm.ip) { $vm.ip } else { 'none' }))" }
  $nsgSsh = az network nsg list -g $ResourceGroup --query "[].securityRules[?destinationPortRange=='22' && access=='Allow'] | []" --output json | ConvertFrom-Json
  Check 'no inbound SSH rule' (-not $nsgSsh)
  $probe = az network lb probe list -g $ResourceGroup --lb-name ($out.loadBalancerId -split '/')[-1] --query "[0].{p:requestPath,i:intervalInSeconds}" --output json | ConvertFrom-Json
  Check 'LB probe /health/ready' ($probe.p -eq '/health/ready') "(every $($probe.i) s)"
  $health = az rest --method get --url "https://management.azure.com$($out.loadBalancerId)/providers/microsoft.insights/metrics?api-version=2023-10-01&metricnames=DipAvailability&interval=PT1M&timespan=PT10M&aggregation=Average&`$filter=BackendIPAddress eq '*'" --query "value[0].timeseries[].{ip:metadatavalues[0].value,last:data[-1].average}" --output json 2>$null | ConvertFrom-Json
  foreach ($h in $health) { Check "probe health $($h.ip)" ($h.last -ge 90) "($($h.last)% in the last minute, Azure Monitor)" }
  try { $r = Invoke-WebRequest -UseBasicParsing -Uri "http://$($out.publicIp)/health/ready" -TimeoutSec 10; Check 'GET /health/ready via LB' ($r.StatusCode -eq 200) }
  catch { Check 'GET /health/ready via LB' $false $_.Exception.Message }
}

if ($out.functionAppName) {
  Write-Host "`nSecurity"
  $def = az rest --method get --url "https://management.azure.com/$($sa.id)/providers/Microsoft.Security/defenderForStorageSettings/current?api-version=2022-12-01-preview" --query properties --output json 2>$null | ConvertFrom-Json
  Check 'Defender on-upload malware scanning' ($def.malwareScanning.onUpload.isEnabled -eq $true) "(cap $($def.malwareScanning.onUpload.capGBPerMonth) GB/month)"
  $ws = ($out.workspaceId -split '/')[-1]
  $rules = az rest --method get --url "https://management.azure.com$($out.workspaceId)/providers/Microsoft.SecurityInsights/alertRules?api-version=2024-03-01" --query "value[].name" --output json 2>$null | ConvertFrom-Json | Where-Object { $_ -like 'nv-*' }
  Check 'Sentinel analytics rules' (@($rules).Count -ge 6) "($(@($rules).Count) Nimbus Vault rules in $ws)"
  $subs = az eventgrid topic event-subscription list -g $ResourceGroup --topic-name (($out.scanTopicId -split '/')[-1]) --query "[].name" --output json 2>$null | ConvertFrom-Json
  Check 'scan result -> function subscription' (@($subs) -contains 'to-onScanResult')
}

if ($EndToEnd -and $out.appUrl) {
  Write-Host "`nEnd-to-end (npm run verify:live)"
  $env:APP_URL = $out.appUrl
  Push-Location $Root; node scripts/verify-live.js --insecure-tls; if ($LASTEXITCODE -ne 0) { $fail++ }; Pop-Location
}
Write-Host ""
if ($fail) { Write-Host "$fail check(s) failed." -ForegroundColor Red; exit 1 } else { Write-Host 'All checks passed.' -ForegroundColor Green }
