# AGY 界面负载采样。默认只读，显式 Compare、Guard 或 Park 才操作窗口。
[CmdletBinding()]
param(
    [ValidateSet('Measure','Compare','Park','Guard')][string]$Mode='Measure',
    [ValidateRange(5,300)][int]$Seconds=20
)
$ErrorActionPreference='Stop'
if (-not ('AgyPowerWindow' -as [type])) {
    Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class AgyPowerWindow {
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h,int command);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
}
function Get-AgyWindow {
    $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
    $windows = @(Get-Process -Name Antigravity -ErrorAction SilentlyContinue | Where-Object {
        $_.SessionId -eq $session -and $_.MainWindowHandle -ne 0 -and [AgyPowerWindow]::IsWindowVisible($_.MainWindowHandle)
    })
    if ($windows.Count -ne 1) { throw '需当前会话中一个可识别的 AGY 窗口' }
    return $windows[0]
}
function Get-AgySnapshot {
    $map=@{}
    foreach ($p in (Get-Process -Name Antigravity -ErrorAction SilentlyContinue)) {
        if ($p.SessionId -eq $owner.SessionId -and $null -ne $p.CPU) {
            $map[$p.Id]=@{cpu=$p.CPU; start=$p.StartTime.Ticks}
        }
    }
    return $map
}
function Assert-AgyWindow {
    $p=Get-AgyWindow
    if ($p.Id -ne $owner.Id -or $p.StartTime.Ticks -ne $birth -or $p.MainWindowHandle -ne $hw) {throw '窗口已变化，停止操作'}
}
function Test-AgyBusyGraphics($sample) {
    return $sample.valid -and !$sample.minimized -and $sample.foregroundChecks -eq 0 -and
        $sample.cpuMsPerSecond -ge 100 -and ($sample.gpu3DSpotPct -ge 3 -or $sample.videoDecodeSpotPct -ge 3)
}
function Test-AgyForeground {
    return [AgyPowerWindow]::GetForegroundWindow() -eq $hw
}
function Test-AgyZoomed {
    return [AgyPowerWindow]::IsZoomed($hw)
}
function Test-AgyIconic {
    return [AgyPowerWindow]::IsIconic($hw)
}
function Set-AgyMinimized([bool]$minimize) {
    Assert-AgyWindow
    if ([AgyPowerWindow]::IsIconic($hw) -eq $minimize) {return}
    if ($Mode -eq 'Guard' -and ((Test-AgyForeground) -or (Test-AgyZoomed))) {throw '窗口正在使用，取消收起'}
    $cmd=4 # SW_SHOWNOACTIVATE
    if ($minimize) {$cmd=7} # SW_SHOWMINNOACTIVE
    if (![AgyPowerWindow]::ShowWindowAsync($hw,$cmd)) {throw '无法切换 AGY 窗口状态'}
    for ($i=0;$i -lt 20;$i++) {
        Start-Sleep -Milliseconds 100
        if ([AgyPowerWindow]::IsIconic($hw) -eq $minimize) {return}
    }
    throw '窗口未响应'
}
function Measure-AgyPhase([string]$phase,[bool]$min) {
    Assert-AgyWindow
    $start=Get-AgySnapshot
    $sw=[Diagnostics.Stopwatch]::StartNew()
    $gpu=$null
    $decode=$null
    $front=[int](Test-AgyForeground)
    $checks=1
    $valid=$true
    # 首次采样一次，之后只读前台和窗口状态，避免持续轮询性能计数器。
    try {
        $samples=(Get-Counter '\GPU Engine(*)\Utilization Percentage' -ErrorAction Stop).CounterSamples
        foreach ($s in $samples) {
            if ($s.InstanceName -match '^pid_(\d+)_.*_engtype_(3D|VideoDecode)$' -and $start.ContainsKey([int]$Matches[1]) -and $s.Status -in 0,1) {
                if ($Matches[2] -eq '3D') {$gpu=[Math]::Max([double]$gpu,[double]$s.CookedValue)}
                else {$decode=[Math]::Max([double]$decode,[double]$s.CookedValue)}
            }
        }
    } catch { $gpu=$null; $decode=$null }
    do {
        if ([AgyPowerWindow]::IsIconic($hw) -ne $min) {$valid=$false}
        if ([AgyPowerWindow]::GetForegroundWindow() -eq $hw) {$front++}
        $checks++
        if ($sw.Elapsed.TotalSeconds -ge $Seconds) {break}
        Start-Sleep -Milliseconds 500
    } while ($true)
    $end=Get-AgySnapshot
    $sec=$sw.Elapsed.TotalSeconds
    Assert-AgyWindow
    $cpu=0
    if ($end.Count -ne $start.Count) {$valid=$false}
    foreach ($key in $start.Keys) {
        if (!$end.ContainsKey($key) -or $start[$key].start -ne $end[$key].start) {$valid=$false;continue}
        $cpu+=$end[$key].cpu-$start[$key].cpu
    }
    [pscustomobject]@{phase=$phase;valid=$valid;minimized=$min;foregroundChecks=$front;checks=$checks;
        seconds=[Math]::Round($sec,2);cpuSeconds=[Math]::Round($cpu,3);
        cpuMsPerSecond=[Math]::Round(1000*$cpu/$sec,2);gpu3DSpotPct=$gpu;videoDecodeSpotPct=$decode}
}
function Invoke-AgyEnergy {
    $owner=Get-AgyWindow
    $birth=$owner.StartTime.Ticks
    $hw=$owner.MainWindowHandle
    $min=Test-AgyIconic
    if ($Mode -eq 'Guard') {
        $samples=@()
        foreach ($i in 1,2) {
            if ((Test-AgyIconic) -or (Test-AgyForeground) -or (Test-AgyZoomed)) {
                return [pscustomobject]@{action='skip_window';samples=$samples}
            }
            $sample=Measure-AgyPhase "guard$i" $false
            $samples+=$sample
            if (!(Test-AgyBusyGraphics $sample)) {
                return [pscustomobject]@{action='skip_load';samples=$samples}
            }
        }
        Set-AgyMinimized $true
        return [pscustomobject]@{action='park';samples=$samples}
    }
    if ($Mode -eq 'Measure') {return Measure-AgyPhase 'sample' $min}
    if ($Mode -eq 'Park') {
        Set-AgyMinimized $true
        return [pscustomobject]@{minimized=$true}
    }
    if ($min -or (Test-AgyZoomed)) {throw '对照测试需要普通大小、未最小化的窗口'}
    $a=Measure-AgyPhase 'before' $false
    if (!$a.valid -or (Test-AgyZoomed)) {throw '基线发生变化，取消对照'}
    try {
        Set-AgyMinimized $true
        Start-Sleep -Seconds 2
        $b=Measure-AgyPhase 'minimized' $true
    } finally {
        Set-AgyMinimized $false
    }
    Start-Sleep -Seconds 2
    $c=Measure-AgyPhase 'restored' $false
    return @($a,$b,$c)
}
if ($MyInvocation.InvocationName -ne '.') {
    Invoke-AgyEnergy | ConvertTo-Json -Depth 4
}
