<#
.SYNOPSIS  Stop paying. DESTRUCTIVE: deletes the whole resource group (VMs, storage
           accounts WITH ALL FILES, logs). Asks you to type the group name.
           -DeallocateOnly stops the two VMs instead (keeps everything; the load
           balancer, public IP, disks and storage still cost a little).
.EXAMPLE   .\infra\scripts\cleanup.ps1 -ResourceGroup rg-nimbus-vault -DeallocateOnly
           .\infra\scripts\cleanup.ps1 -ResourceGroup rg-nimbus-vault
#>
param([Parameter(Mandatory)][string]$ResourceGroup, [switch]$DeallocateOnly)
. "$PSScriptRoot\common.ps1"
Assert-AzReady | Out-Null
if ($DeallocateOnly) {
  $ids = az vm list -g $ResourceGroup --query "[].id" --output tsv
  if ($ids) { az vm deallocate --ids $ids --output none; Write-Host 'VMs deallocated (compute billing stopped). Start again with: az vm start --ids <ids>' }
  exit 0
}
Write-Host "This permanently deletes resource group '$ResourceGroup' and everything in it, including all uploaded files." -ForegroundColor Yellow
Write-Host 'Download anything you need first (evidence, files).'
$answer = Read-Host "Type the resource group name to confirm"
if ($answer -ne $ResourceGroup) { Write-Host 'Cancelled. Nothing was deleted.'; exit 1 }
$kv = az keyvault list -g $ResourceGroup --query "[].name" --output tsv
az group delete --name $ResourceGroup --yes
Write-Host "Deleted. Key Vault(s) stay soft-deleted for 7 days (no charge): $kv"
Write-Host 'To reuse the same vault name sooner: az keyvault purge --name <name>   (permanent)'
