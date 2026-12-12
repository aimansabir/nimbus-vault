<#
.SYNOPSIS  Set the password of the VMs' local administrator "nvadmin".
.DESCRIPTION
  You type the password twice (hidden). It is hashed ON THIS PC with the app's
  own scrypt code (scripts/hash-password.js), and ONLY the hash is stored in
  Key Vault as secret "nv-admin-password-hash" (via a temp file that is deleted
  at once - never on a command line). The VMs read it at startup through their
  managed identity. Run it again to change the password; then restart the app
  on the VMs (rolling-update.ps1 or a VM restart) so they read the new hash.
.EXAMPLE   .\infra\scripts\set-admin-password.ps1 -ResourceGroup rg-nimbus-vault
#>
param([Parameter(Mandatory)][string]$ResourceGroup)
. "$PSScriptRoot\common.ps1"
$null = Assert-AzReady
$kv = az keyvault list -g $ResourceGroup --query "[0].name" --output tsv
if (-not $kv) { throw "No Key Vault in $ResourceGroup. Deploy the core profile first." }

function Read-Plain([string]$prompt) {
  $s = Read-Host -AsSecureString $prompt
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}
$p1 = Read-Plain "New password for 'nvadmin' (min 12 characters)"
$p2 = Read-Plain "Type it again"
if ($p1 -ne $p2) { throw 'The two passwords differ. Nothing was changed.' }
if ($p1.Length -lt 12) { throw 'Use at least 12 characters. Nothing was changed.' }

$hash = $p1 | node (Join-Path $Root 'scripts\hash-password.js') --stdin
$p1 = $null; $p2 = $null
if ($LASTEXITCODE -ne 0 -or $hash -notmatch '^scrypt\$') { throw 'Hashing failed. Nothing was changed.' }
$tmp = [System.IO.Path]::GetTempFileName()
try {
  [System.IO.File]::WriteAllText($tmp, $hash)
  az keyvault secret set --vault-name $kv --name nv-admin-password-hash --file $tmp --content-type text/plain --output none --only-show-errors
  if ($LASTEXITCODE -ne 0) { throw 'Key Vault refused the secret (do you have Key Vault Secrets Officer?).' }
} finally { Remove-Item $tmp -Force; $hash = $null }
Write-Host "Stored the password hash in Key Vault '$kv' (secret nv-admin-password-hash)."
Write-Host "Sign in at the app URL as:  nvadmin  (with the password you just typed)"
