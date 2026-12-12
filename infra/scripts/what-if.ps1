<#
.SYNOPSIS  Preview what a profile would create or change. Creates NOTHING.
.EXAMPLE   .\infra\scripts\what-if.ps1 -Profile ha -ResourceGroup rg-nimbus-vault -Location eastasia
#>
param(
  [Parameter(Mandatory)][ValidateSet('core', 'ha', 'security', 'dr', 'private')][string]$Profile,
  [Parameter(Mandatory)][string]$ResourceGroup,
  [string]$Location = 'eastasia'
)
. "$PSScriptRoot\common.ps1"
Assert-AzReady | Out-Null
$params = Set-DeploymentEnvironment $Profile
Write-Host "`nCompiling Bicep (az bicep build)..."
az bicep build --file (Join-Path $Root 'infra\main.bicep') --outfile (Join-Path $env:TEMP 'nimbus-main.json') --only-show-errors
if ($LASTEXITCODE -ne 0) { throw 'Bicep compilation failed.' }
if ((az group exists --name $ResourceGroup) -eq 'false') {
  Write-Host "Resource group '$ResourceGroup' does not exist. what-if needs one; resource groups are free:"
  Write-Host "  az group create --name $ResourceGroup --location $Location"
  exit 1
}
az deployment group what-if --resource-group $ResourceGroup --name nimbus-main --parameters $params --only-show-errors
