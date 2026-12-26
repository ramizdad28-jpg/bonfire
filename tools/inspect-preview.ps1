# Windows UI Automation bound exclusively to the Zareg process started in this job.
param([ValidateSet("Preview","Baseline","Installed")][string]$Mode = "Preview")
# A release WebView does not expose a debug port. Nothing is enabled in the binary.
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or -not $IsWindows) { throw 'Hosted Windows only' }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
if (-not ('PreviewFrame' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PreviewFrame {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr window, IntPtr dc, uint options);
}
'@
}
$dir = New-Item -ItemType Directory -Force -Path 'evidence'
if ($Mode -eq "Preview") {
    $exe = (Resolve-Path 'target/preview11/portable/Zareg Preview.exe').Path
    $env:WEBVIEW2_USER_DATA_FOLDER = [IO.Path]::GetFullPath('target/preview11/test-profile')
    $title = 'Zareg Preview'
    $demoButton = 'Открыть демо'
} else {
    $exe = (Resolve-Path 'target/upgrade/Zareg/bonfire.exe').Path
    $title = 'Zareg'
    $demoButton = 'Посмотреть демо без ключа'
}
$tree = [System.Windows.Automation.TreeScope]::Descendants
function Find-PreviewNode([string]$Label, [string]$Type = '') {
    $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, $Label)
    if ($Type) {
        $kind = [System.Windows.Automation.ControlType]::$Type
        $typed = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty,$kind)
        $condition = [System.Windows.Automation.AndCondition]::new($condition, $typed)
    }
    $initial = $Label -eq $demoButton
    $limit = if ($initial) { 105 } else { 10 }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $lastLog = -1
    while ($timer.Elapsed.TotalSeconds -lt $limit) {
        if ($app.HasExited) { throw "Window process exited $($app.ExitCode)" }
        if ($initial) {
            $app.Refresh()
            if ($app.MainWindowHandle -ne 0) {
                $script:root = [System.Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
            }
            $bucket = [int][Math]::Floor($timer.Elapsed.TotalSeconds/12)
            if ($lastLog -ne $bucket) {
                $lastLog = $bucket
                Write-Output "Waiting for $Mode" | Out-Host
                Write-Output "Window $($app.MainWindowTitle) class $($root.Current.ClassName) at $([int]$timer.Elapsed.TotalSeconds)s, CPU time $($app.CPU)" | Out-Host
            }
        }
        try {
            $hit = $root.FindFirst($tree,$condition)
            if ($hit) { return $hit }
        } catch [System.Windows.Automation.ElementNotAvailableException] {
            if (-not $initial) { throw }
        }
        Start-Sleep -Milliseconds 200
    }
    throw "Preview did not expose $Type [$Label]"
}
function Invoke-PreviewButton([string]$Label) {
    $node = Find-PreviewNode $Label 'Button'
    if (-not $node.Current.IsEnabled) { throw "Disabled button $Label" }
    $pattern = $null
    if ($node.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
    } elseif ($node.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
        $pattern.Toggle()
    } elseif ($node.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
        $pattern.Select()
    } else {
        throw "No action supported for $Label"
    }
    Start-Sleep -Milliseconds 190
    Write-Output "Invoked $Label"
}
function Save-PreviewFrame([string]$Name) {
    $rect = $root.Current.BoundingRectangle
    $bmp = [System.Drawing.Bitmap]::new([int]$rect.Width,[int]$rect.Height)
    $draw = [System.Drawing.Graphics]::FromImage($bmp)
    $dc = $draw.GetHdc()
    try { $rendered = [PreviewFrame]::PrintWindow($app.MainWindowHandle,$dc,2) }
    finally { $draw.ReleaseHdc($dc); $draw.Dispose() }
    if ($rendered) {
        $bmp.Save((Join-Path $dir.FullName "$Name.png"),[System.Drawing.Imaging.ImageFormat]::Png)
        $colors = [Collections.Generic.HashSet[int]]::new()
        $bright = 0
        $samples = 0
        for ($x=0; $x -lt $bmp.Width; $x+=14) {
            for ($y=0; $y -lt $bmp.Height; $y+=14) {
                $pixel = $bmp.GetPixel($x,$y)
                $null = $colors.Add($pixel.ToArgb())
                if ($pixel.GetBrightness() -gt 0.62) { $bright++ }
                $samples++
            }
        }
        Write-Output "$Name sampled $($colors.Count) distinct colors, $bright / $samples light pixels"
        if ($Name -in @('windows-start','windows-reopened') -and $Mode -eq 'Installed' -and ($colors.Count -lt 12 -or $bright -lt 0.5*$samples)) {
            throw 'The previously selected light theme is missing after installation'
        }
    }
    $bmp.Dispose()
    if (-not $rendered) { throw 'No frame returned by the test window' }
}
function Start-PreviewInstance {
    $script:trace = Join-Path $dir.FullName "$Mode-$([Guid]::NewGuid()).log"
    $script:app = Start-Process -FilePath $exe -WindowStyle Hidden -PassThru -RedirectStandardError $trace
    $opened = [Diagnostics.Stopwatch]::StartNew()
    while ($opened.Elapsed.TotalSeconds -lt 75) {
        $app.Refresh()
        if ($app.HasExited) { throw "Preview exited on startup $($app.ExitCode)" }
        if ($app.MainWindowHandle -ne 0 -and $app.MainWindowTitle -eq $title) { break }
        Start-Sleep -Milliseconds 200
    }
    if ($app.MainWindowHandle -eq 0 -or $app.MainWindowTitle -ne $title) { throw 'No preview window' }
    $script:root = [System.Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
    $null = Find-PreviewNode $demoButton 'Button'
    Start-Sleep -Milliseconds 250
}
function Stop-PreviewInstance {
    if ($app -and -not $app.HasExited) {
        $null = $app.CloseMainWindow()
        if (-not $app.WaitForExit(3500)) { $app.Kill() }
    }
}
try {
    Start-PreviewInstance
    if ($Mode -eq 'Baseline') {
        $null = Find-PreviewNode 'Зайти' 'Button'
        Save-PreviewFrame 'windows-before'
        Invoke-PreviewButton $demoButton
        Invoke-PreviewButton 'Настройки'
        Invoke-PreviewButton 'Темы'
        Invoke-PreviewButton 'Light'
        Start-Sleep -Milliseconds 750
        Save-PreviewFrame 'windows-before-light'
        Write-Output 'PASS launched the published v1.0.0 application and selected Light'
        return
    }
    if ($Mode -eq 'Installed') {
        $null = Find-PreviewNode 'Войти' 'Button'
        $null = Find-PreviewNode 'Ключ' 'Edit'
        Start-Sleep -Milliseconds 850
    }
    Save-PreviewFrame 'windows-start'
    Invoke-PreviewButton 'Открыть справку без интернета'
    $null = Find-PreviewNode 'Как переключить канал связи?'
    $null = Find-PreviewNode 'Что делать, если я запретил доступ?'
    if ($Mode -eq 'Installed') { $null = Find-PreviewNode 'Zareg 1.1.0' }
    Save-PreviewFrame 'windows-faq'
    Invoke-PreviewButton 'Закрыть настройки'
    Invoke-PreviewButton $demoButton
    $null = Find-PreviewNode 'Ребят, сегодня собираемся?'
    Save-PreviewFrame 'windows-chat'
    $inputField = Find-PreviewNode 'Сообщение' 'Edit'
    $valuePattern = $inputField.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    $valuePattern.SetValue('Проверка сообщения в WebView2')
    Invoke-PreviewButton 'Отправить'
    $null = Find-PreviewNode 'Проверка сообщения в WebView2' 'Text'
    if ($valuePattern.Current.Value) { throw 'Message stayed in the composer' }
    Invoke-PreviewButton 'Тест звонка'
    $null = Find-PreviewNode 'Звонок · После девяти · 3'
    Invoke-PreviewButton 'Выключить микрофон'
    $null = Find-PreviewNode 'Включить микрофон' 'Button'
    Save-PreviewFrame 'windows-call'
    Invoke-PreviewButton 'Выйти'
    Invoke-PreviewButton 'Настройки'
    $null = Find-PreviewNode 'Сохранить профиль' 'Button'
    Invoke-PreviewButton 'Микрофон и связь'
    $null = Find-PreviewNode 'Сбросить разрешение на микрофон' 'Button'
    Save-PreviewFrame 'windows-settings'
    Invoke-PreviewButton 'Показать обрыв связи'
    $null = Find-PreviewNode 'Потеряна связь · пример'
    Invoke-PreviewButton 'Повторить'
    Invoke-PreviewButton 'Настройки'
    Invoke-PreviewButton 'Внешний вид'
    Invoke-PreviewButton 'Ocean'
    $null = Find-PreviewNode 'Предпросмотр · Ocean'
    Invoke-PreviewButton 'Применить'
    Invoke-PreviewButton 'Закрыть настройки'
    Stop-PreviewInstance
    Start-PreviewInstance
    if ($Mode -eq 'Installed') {
        $null = Find-PreviewNode 'Войти' 'Button'
        Start-Sleep -Milliseconds 850
        Save-PreviewFrame 'windows-reopened'
        Write-Output 'PASS installed 1.1.0: login, Light preference from 1.0.0 and separate preview settings on second launch'
    }
    Invoke-PreviewButton $demoButton
    $null = Find-PreviewNode 'Включить микрофон' 'Button'
    Invoke-PreviewButton 'Настройки'
    Invoke-PreviewButton 'Внешний вид'
    $null = Find-PreviewNode 'Предпросмотр · Ocean'
    Save-PreviewFrame 'windows-after-restart'
    Write-Output 'PASS Windows WebView2 executable, help, demo, chat send, call, mute, profile, recovery, Ocean and mute persisted on relaunch'
} catch {
    if ($trace -and (Test-Path -LiteralPath $trace)) { Get-Content -LiteralPath $trace -Tail 10 }
    if ($root -and $app -and -not $app.HasExited) {
        $nodes = $root.FindAll($tree,[System.Windows.Automation.Condition]::TrueCondition)
        $nodes | Select-Object -First 140 | ForEach-Object { Write-Output ($_.Current.ControlType.ProgrammaticName + " " + $_.Current.Name) }
        Save-PreviewFrame 'windows-failure'
    }
    throw
} finally { Stop-PreviewInstance }
