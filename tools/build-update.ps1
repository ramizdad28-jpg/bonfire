# Package the actual network client, with no change to the installed update trust key.
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or -not $IsWindows -or $env:GITHUB_REPOSITORY -ne 'ramizdad28-jpg/bonfire') { throw 'Hosted Zareg job only' }
$cfg = Get-Content -Raw -LiteralPath 'app/src-tauri/tauri.conf.json' | ConvertFrom-Json
if ($cfg.version -ne '1.1.0' -or $cfg.identifier -ne 'com.ramveric.bonfire' -or $cfg.productName -ne 'Zareg') { throw 'Version or identifier mismatch' }
$ui = Get-Content -LiteralPath 'app/ui/index.html' -Raw
if ($ui.Contains('data-preview') -or -not $ui.Contains('id="loginKey"')) { throw 'Expected network client' }
$env:CARGO_TARGET_DIR = [IO.Path]::GetFullPath('target/windows-build')
Push-Location -LiteralPath 'app'
try {
    npx --yes @tauri-apps/cli@2.13.1 build -- --locked
    if ($LASTEXITCODE) { throw 'Tauri build failed' }
} finally { Pop-Location }
$setup = @(Get-ChildItem -LiteralPath 'target/windows-build/release/bundle/nsis' -Filter '*.exe' -File)
if ($setup.Count -ne 1 -or $setup[0].Length -lt 1000000) { throw 'Expected one NSIS installer' }
$program = Get-Item -LiteralPath 'target/windows-build/release/bonfire.exe'
if ($program.VersionInfo.ProductVersion -notmatch '^1\.1\.0(?:\.0)?$') { throw "Unexpected version $($program.VersionInfo.ProductVersion)" }
$pe = [IO.File]::ReadAllBytes($program.FullName)
if ([BitConverter]::ToUInt16($pe, [BitConverter]::ToInt32($pe, 60) + 4) -ne 0x8664) { throw 'Expected an x64 application' }
$dest = New-Item -ItemType Directory -Force -Path 'target/update-candidate'
$target = Join-Path $dest.FullName 'Bonfire-Setup.exe'
Copy-Item -LiteralPath $setup[0].FullName -Destination $target
$hash = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant()
"$hash  Bonfire-Setup.exe" | Set-Content -LiteralPath (Join-Path $dest.FullName 'SHA256SUMS.txt') -Encoding ascii
@('Zareg 1.1.0 / Windows x64 / NSIS', 'UNSIGNED - pending detached update signature', "Source $env:GITHUB_SHA", "Branch $env:GITHUB_REF_NAME", 'Base v1.0.0 (0f1215143b99b8ce4e62e2e7889942432f34c8f2)', "SHA256 $hash") |
    Set-Content -LiteralPath (Join-Path $dest.FullName 'BUILD.txt') -Encoding utf8
Copy-Item -LiteralPath 'docs/updates/1.1.0.md' -Destination (Join-Path $dest.FullName 'RELEASE-NOTES.md')
Write-Output "CANDIDATE $hash  Bonfire-Setup.exe"
Write-Output "PASS Zareg 1.1.0 native client x64 and NSIS installer, pending signature"
