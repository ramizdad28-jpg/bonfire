# Build the isolated Windows preview from this checkout. Only packaged demo data.
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot\..").Path
$stage = Join-Path $root 'target\preview100'
New-Item -ItemType Directory -Force $stage | Out-Null
Copy-Item "$root\app\ui\*" -Destination $stage -Force
$file = Join-Path $stage 'app.js'
$source = [IO.File]::ReadAllText($file)
$source = $source.Replace('checkUpdate();','').Replace('setInterval(checkUpdate, 3 * 3600 * 1000);','')
$source = $source -replace '(?m)^resume\(\);\s*$','demo=true;wizardPreview=true;showSetup();'
if ($source -notmatch 'wizardPreview=true;showSetup' -or $source -match '(?m)^resume\(') { throw 'Preview startup mismatch' }
[IO.File]::WriteAllText($file,$source)
$config = Join-Path $root 'target\preview100.json'
[IO.File]::WriteAllText($config,'{"productName":"Zareg 1.0 Preview","identifier":"com.ramveric.zareg.preview100","build":{"frontendDist":"../../target/preview100"}}')
Push-Location "$root\app"
try {
  cargo tauri build --no-bundle --config $config -- --locked
  if ($LASTEXITCODE) {throw 'Build failed'}
} finally {Pop-Location}