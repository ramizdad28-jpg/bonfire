param([int]$PreviewId)
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or -not $IsWindows) { throw 'Hosted Windows only' }
$ErrorActionPreference = 'Stop'
$app = Get-Process -Id $PreviewId
if ($app.ProcessName -ne 'Zareg Preview') { throw 'Not our test instance' }
$app | Select-Object ProcessName, MainWindowTitle, MainWindowHandle, Responding, CPU | Format-List
$children = Get-CimInstance Win32_Process -Filter "ParentProcessId = $PreviewId"
foreach ($item in $children) {
    $cmd = $item.CommandLine
    Write-Output ("child " + $item.Name + " debugging port supplied " + $cmd.Contains("--remote-debugging-port=9387") + " profile argument supplied " + $cmd.Contains("test-profile"))
}
if ($app.MainWindowHandle -ne 0) {
    Add-Type -AssemblyName UIAutomationClient
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
    $children = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
    $children | Select-Object -First 24 | ForEach-Object { Write-Output ($_.Current.ControlType.ProgrammaticName + " " + $_.Current.Name) }
}
