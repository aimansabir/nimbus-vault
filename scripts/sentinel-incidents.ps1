<#
.SYNOPSIS  List Microsoft Sentinel incidents raised by the Nimbus Vault rules (read-only)
           and, given a scenarios file, the delay between trigger and incident.
.EXAMPLE   .\scripts\sentinel-incidents.ps1 -ResourceGroup rg-nimbus-vault
.EXAMPLE   .\scripts\sentinel-incidents.ps1 -ResourceGroup rg-nimbus-vault -Scenarios evidence\live\sentinel\scenarios-....json -Save
#>
param(
  [Parameter(Mandatory)][string]$ResourceGroup,
  [string]$Workspace = 'log-nimbus',
  [string]$Scenarios,
  [int]$Hours = 6,
  [switch]$Save
)
$ErrorActionPreference = 'Stop'
$ws = az monitor log-analytics workspace show -g $ResourceGroup -n $Workspace --query id -o tsv
$since = (Get-Date).ToUniversalTime().AddHours(-$Hours).ToString('o')
$url = "https://management.azure.com$ws/providers/Microsoft.SecurityInsights/incidents?api-version=2024-03-01&`$orderby=properties/createdTimeUtc desc&`$top=100"
$all = (az rest --method get --url $url -o json | ConvertFrom-Json).value |
  Where-Object { $_.properties.createdTimeUtc -ge $since -and $_.properties.title -like 'Nimbus Vault*' }

$triggers = @{}
if ($Scenarios) {
  $map = @{ failed = 'failed sign-ins'; downloads = 'excessive downloads'; deletion = 'mass deletion'; storage = 'unauthorized requests'; auth = 'account key'; malware = 'malware uploaded' }
  foreach ($t in (Get-Content $Scenarios -Raw | ConvertFrom-Json).triggered) { if ($map[$t.scenario]) { $triggers[$map[$t.scenario]] = [datetime]$t.at } }
}

$rows = foreach ($i in $all | Sort-Object { $_.properties.createdTimeUtc }) {
  $p = $i.properties
  $delay = ''
  foreach ($k in $triggers.Keys) {
    if ($p.title -like "*$k*") { $delay = '{0:N1} min' -f (([datetime]$p.createdTimeUtc) - $triggers[$k]).TotalMinutes }
  }
  [pscustomobject]@{ Number = $p.incidentNumber; Created = $p.createdTimeUtc; Severity = $p.severity; Status = $p.status; Title = $p.title; DelayFromTrigger = $delay }
}
if (-not $rows) { Write-Host "No Nimbus Vault incidents in the last $Hours hours." } else { $rows | Format-Table -AutoSize | Out-String -Width 220 }
if ($Save -and $rows) {
  $dir = Join-Path $PSScriptRoot '..\evidence\live\sentinel'
  New-Item -ItemType Directory -Force $dir | Out-Null
  $f = Join-Path $dir ("incidents-{0}.json" -f (Get-Date -Format 'yyyy-MM-ddTHH-mm-ss'))
  $rows | ConvertTo-Json -Depth 4 | Set-Content -Encoding ascii $f
  Write-Host "Saved $f"
}
