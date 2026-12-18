# Run from a reviewed checkout on the designated signing PC. Do not execute the installer.
param([Parameter(Mandatory)][string]$Installer)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Windows required' }
$path = (Resolve-Path -LiteralPath $Installer).ProviderPath
if ([IO.Path]::GetFileName($path) -cne 'Bonfire-Setup.exe') { throw 'Wrong file name' }
$node = (Get-Command node.exe -CommandType Application).Source
$private = Join-Path $env:LOCALAPPDATA 'Ramveric\ReleaseKeys\bonfire-v1.dpapi'
$entropy = [Text.Encoding]::UTF8.GetBytes('bonfire')
$bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($private), $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
try {
    [Text.Encoding]::UTF8.GetString($bytes) | & $node "$PSScriptRoot\sign-update.cjs" $path
    if ($LASTEXITCODE -ne 0) { throw 'Signature verification failed' }
} finally {
    [Array]::Clear($bytes, 0, $bytes.Length)
}
