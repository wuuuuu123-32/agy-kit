param(
 [Parameter(Mandatory=$true)][ValidatePattern('^gl_\d{8}_\d{6}_[a-f0-9]{6}$')][string]$Job,
 [Parameter(Mandatory=$true)][string]$Folder,
 [Parameter(Mandatory=$true)][string]$Model,
 [Parameter(Mandatory=$true)][ValidateSet('active_only','idle_only','allow')][string]$Policy
)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class DesktopGuard {
  [StructLayout(LayoutKind.Sequential)] struct Last {public uint size,tick;}
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref Last input);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  public static bool Idle() {
    var last=new Last {size=8};
    return GetLastInputInfo(ref last) && unchecked((uint)Environment.TickCount-last.tick)>=60000;
  }
}
"@
$mutex=New-Object Threading.Mutex($false,'Local\AgyKitGeminiDesktop')
if (!$mutex.WaitOne(0)) { exit 16 }
$attempt=$false
try {
  $windows=@(Get-Process -Name Gemini -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 })
  if ($windows.Count -ne 1) { exit 18 }
  $hw=$windows[0].MainWindowHandle
  function Assert-Quiet {
    if ([DesktopGuard]::IsIconic($hw)) { throw 'minimized' }
    if ($Policy -eq 'active_only' -and [DesktopGuard]::GetForegroundWindow() -ne $hw) { throw 'inactive' }
    if ($Policy -eq 'idle_only' -and ![DesktopGuard]::Idle()) { exit 17 }
  }
  function Find-Control($kind,$pattern) {
    $root=[System.Windows.Automation.AutomationElement]::FromHandle($hw)
    $type=[System.Windows.Automation.ControlType]::$kind
    $condition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,$type)
    $items=@($root.FindAll([System.Windows.Automation.TreeScope]::Descendants,$condition) | Where-Object {
      $_.Current.IsEnabled -and !$_.Current.IsOffscreen -and $_.Current.Name -match $pattern
    })
    if ($items.Count -gt 1) { throw 'ambiguous' }
    if ($items.Count) { return $items[0] }
  }
  function Wait-Control($kind,$pattern) {
    for ($i=0;$i -lt 20;$i++) {
      Assert-Quiet
      $item=Find-Control $kind $pattern
      if ($item) { return $item }
      Start-Sleep -Milliseconds 100
    }
    throw 'missing'
  }
  function Invoke-Control($item) {
    $action=$item.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    Assert-Quiet
    $action.Invoke()
  }
  Assert-Quiet
  $edit=Find-Control Edit '^为 Gemini 输入提示$'
  if ($edit -and $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value) { throw 'draft' }
  Invoke-Control (Wait-Control Hyperlink '^发起新对话')
  Start-Sleep -Milliseconds 400
  $null=Wait-Control Button '^任务$'
  if (!(Find-Control Button '^文件夹$')) { Invoke-Control (Wait-Control Button '^任务$') }
  Invoke-Control (Wait-Control Button '^文件夹$')
  $match='(^|\s)'+[regex]::Escape($Folder.TrimEnd('\'))+'\\?($|\s)'
  Invoke-Control (Wait-Control ListItem $match)
  $chip='^'+[regex]::Escape((Split-Path $Folder -Leaf))+'$'
  $null=Wait-Control Button $chip
  $pattern=[regex]::Escape($Model)
  if (!(Find-Control Button ("打开模式选择器.*"+$pattern))) {
    Invoke-Control (Wait-Control Button '打开模式选择器')
    Invoke-Control (Wait-Control RadioButton $pattern)
  }
  $null=Wait-Control Button ("打开模式选择器.*"+$pattern)
  $value=(Wait-Control Edit '^为 Gemini 输入提示$').GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
  if ($value.Current.Value) { throw 'draft' }
  $prompt="只在已连接文件夹的 $Job 子目录工作。读取 $Job/TASK.md 并按要求交付。"
  Assert-Quiet
  $value.SetValue($prompt)
  $btn=Wait-Control Button '^发送$'
  if ($value.Current.Value -ne $prompt -or !(Find-Control Button $chip)) { throw 'changed' }
  $action=$btn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
  Assert-Quiet
  $attempt=$true
  $action.Invoke()
  'SENT'
} catch {
  if ($attempt) { exit 19 }
  exit 18
} finally {
  $mutex.ReleaseMutex()
  $mutex.Dispose()
}
