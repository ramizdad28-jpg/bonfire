# Only used on the ephemeral Windows x64 test machine.
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or -not $IsWindows) {
    throw 'Only the GitHub-hosted Windows job may provision the test runtime.'
}
function Get-ZaregPreviewWebViewRuntime {
    $id = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    foreach ($path in @("HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\$id", "HKCU:\Software\Microsoft\EdgeUpdate\Clients\$id")) {
        $v = Get-ItemPropertyValue -Path $path -Name 'pv' -ErrorAction SilentlyContinue
        if ($v -and $v -ne '0.0.0.0') { return $v }
    }
}
$runtime = Get-ZaregPreviewWebViewRuntime
if (-not $runtime) {
    Write-Output 'The image lacks WebView2. Provisioning Microsoft Evergreen for the disposable runner.'
    $installer = Join-Path $env:RUNNER_TEMP 'MicrosoftEdgeWebview2Setup.exe'
    Invoke-WebRequest -Uri 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $installer
    $signature = Get-AuthenticodeSignature -FilePath $installer
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'CN=Microsoft Corporation,') {
        throw 'Microsoft signature did not verify.'
    }
    $process = Start-Process -FilePath $installer -ArgumentList '/silent', '/install' -WindowStyle Hidden -PassThru -Wait
    $runtime = Get-ZaregPreviewWebViewRuntime
    if (-not $runtime) { throw "WebView2 unavailable, bootstrapper returned $($process.ExitCode)" }
}
Write-Output "WebView2 installed in hosted VM: $runtime"
