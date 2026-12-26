# Install the verified previous build, make one real WebView2 preference change,
# then install the unsigned candidate into exactly the same disposable Windows profile.
param([switch]$BaselineOnly)
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or -not $IsWindows -or $env:GITHUB_REPOSITORY -ne 'ramizdad28-jpg/bonfire') { throw 'Hosted Zareg job only' }
$testRoot = [IO.Path]::GetFullPath('target/upgrade')
$installPath = Join-Path $testRoot 'Zareg'
if (Test-Path -LiteralPath $installPath) { throw 'Expected a fresh job' }
$reg = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Bonfire'
if (Test-Path -LiteralPath $reg) { throw 'Refusing to overwrite an existing installation' }
function Install-ZaregFixture([string]$Path, [string]$Version, [bool]$Base) {
    $flags = @('/S','/NS')
    if ($Base) { $flags += "/D=$installPath" }
    $process = Start-Process -FilePath (Resolve-Path -LiteralPath $Path).Path -WindowStyle Hidden -ArgumentList $flags -PassThru
    if (-not $process.WaitForExit(90000)) { throw "NSIS timeout on $Version" }
    if ($process.ExitCode -ne 0) { throw "NSIS returned $($process.ExitCode) for $Version" }
    $entry = Get-ItemProperty -LiteralPath $reg
    if ($entry.DisplayVersion -ne $Version -or $entry.MainBinaryName -ne 'bonfire.exe' -or $entry.InstallLocation.Trim('"') -ne $installPath) {
        throw "Unexpected registration $($entry.DisplayVersion) $($entry.InstallLocation) $($entry.MainBinaryName)"
    }
    $exe = Get-Item -LiteralPath (Join-Path $installPath 'bonfire.exe')
    if (-not $exe.VersionInfo.ProductVersion.StartsWith($Version)) { throw 'Installed file version mismatch' }
    Write-Output "PASS NSIS $Version and matching HKCU installation path and main executable"
}
node tools/verify-existing-update.mjs
if ($LASTEXITCODE) { throw 'Previous installer failed validation' }
Install-ZaregFixture 'target/upgrade/base/Bonfire-Setup.exe' '1.0.0' $true
# Direct the launched client and its runtime away from remote services. No key is submitted.
$env:HTTPS_PROXY = 'http://127.0.0.1:9'
$env:HTTP_PROXY = 'http://127.0.0.1:9'
$env:ALL_PROXY = 'http://127.0.0.1:9'
# Use the runtime's normal embedded origin. The app starts without credentials.
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $env:LOCALAPPDATA 'com.ramveric.bonfire\EBWebView'
Write-Output 'Starting offline UI check with a fresh WebView2 profile'
& ./tools/inspect-preview.ps1 -Mode Baseline
if ($BaselineOnly) { return }
$markers = @()
foreach ($item in @($env:LOCALAPPDATA,$env:APPDATA)) {
    $profileDir = New-Item -ItemType Directory -Force -Path (Join-Path $item 'com.ramveric.bonfire')
    $marker = Join-Path $profileDir.FullName 'zareg-upgrade-check.txt'
    $env:GITHUB_SHA | Set-Content -LiteralPath $marker
    $markers += $marker
}
Start-Sleep -Seconds 2
Install-ZaregFixture 'target/update-candidate/Bonfire-Setup.exe' '1.1.0' $false
foreach ($marker in $markers) {
    if ((Get-Content -LiteralPath $marker) -ne $env:GITHUB_SHA) { throw 'Profile markers changed' }
}
# Read the exact, already packaged file independently of the installed copy.
$payload = New-Item -ItemType Directory -Path (Join-Path $testRoot 'unpacked')
$sevenZip = (Get-Command 7z.exe -CommandType Application | Select-Object -First 1).Source
& $sevenZip x -tNSIS -y -bd -bb0 "-o$($payload.FullName)" 'target/update-candidate/Bonfire-Setup.exe'
if ($LASTEXITCODE -ne 0) { throw 'Independent NSIS extraction failed' }
$inside = @(Get-ChildItem -LiteralPath $payload.FullName -Recurse -Filter 'bonfire.exe' -File)
if ($inside.Count -ne 1) { throw "Expected one NSIS payload. Found $($inside.Count)." }
node tools/check-nsis.mjs 'target/windows-build/release/bonfire.exe' $inside[0].FullName (Join-Path $installPath 'bonfire.exe')
if ($LASTEXITCODE -ne 0) { throw 'Installed binary or packaging comparison failed' }
Write-Output 'PASS in-place upgrade retained both profile markers, same main executable as packaged'
& ./tools/inspect-preview.ps1 -Mode Installed
$hash = (Get-FileHash -LiteralPath 'target/update-candidate/Bonfire-Setup.exe' -Algorithm SHA256).Hash.ToLowerInvariant()
if ((Get-Content -LiteralPath 'target/update-candidate/SHA256SUMS.txt') -ne "$hash  Bonfire-Setup.exe") { throw 'Installer changed during upgrade' }
Write-Output "PASS verified installer bytes $hash"
