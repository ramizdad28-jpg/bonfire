# Build and collect the isolated portable program on an ephemeral GitHub runner.
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or -not $IsWindows) { throw 'Hosted Windows only' }
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Push-Location -LiteralPath $root
try {
    $env:CARGO_TARGET_DIR = Join-Path $root 'target/windows-build'
    node tools/package-preview.mjs windows
    if ($LASTEXITCODE) { throw 'Preview staging failed' }
    Push-Location -LiteralPath 'target/preview11/app'
    try {
        npx --yes @tauri-apps/cli@2.13.1 build --no-bundle -- --locked
        if ($LASTEXITCODE) { throw 'Portable preview build failed' }
    } finally { Pop-Location }

    $dest = 'target/preview11/portable'
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    Copy-Item -LiteralPath 'target/windows-build/release/bonfire.exe' -Destination "$dest/Zareg Preview.exe"
    Get-ChildItem -LiteralPath 'target/windows-build/release' -Filter '*.dll' | Copy-Item -Destination $dest
    Copy-Item -LiteralPath 'PREVIEW.md' -Destination $dest
    @('Zareg Preview',"Source $env:GITHUB_SHA",'Base v1.0.0 (0f1215143b99b8ce4e62e2e7889942432f34c8f2)') |
        Set-Content -LiteralPath (Join-Path $dest 'BUILD.txt') -Encoding utf8
    Push-Location -LiteralPath $dest
    try {
        Get-ChildItem -File | Where-Object { $_.Name -ne 'SHA256SUMS.txt' } |
            Get-FileHash -Algorithm SHA256 |
            ForEach-Object { "$($_.Hash.ToLowerInvariant())  $(Split-Path -Leaf $_.Path)" } |
            Tee-Object -FilePath SHA256SUMS.txt
    } finally { Pop-Location }
} finally { Pop-Location }
