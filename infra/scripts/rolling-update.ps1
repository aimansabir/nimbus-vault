<#
.SYNOPSIS  Zero-downtime update: upload the committed code, then update VM1, wait
           until it is healthy again, then VM2. Uses Azure Run Command (no SSH).
.EXAMPLE   .\infra\scripts\rolling-update.ps1 -ResourceGroup rg-nimbus-vault
#>
param([Parameter(Mandatory)][string]$ResourceGroup)
. "$PSScriptRoot\common.ps1"
Assert-AzReady | Out-Null
$out = Get-DeploymentOutputs $ResourceGroup
$pkg = Join-Path $env:TEMP 'nimbus-vault.tgz'
git -C $Root archive --format=tar.gz -o $pkg HEAD
az storage blob upload --auth-mode login --account-name $out.storageAccountName --container-name deploy --name nimbus-vault.tgz --file $pkg --overwrite --only-show-errors --output none
Remove-Item $pkg
Push-VmConfig $ResourceGroup $out
Write-Host 'Both VMs updated.'
