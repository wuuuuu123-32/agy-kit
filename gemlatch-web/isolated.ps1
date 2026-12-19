param([ValidateSet('probe','start','dispatch')][string]$Action='probe')
$ErrorActionPreference='Stop'

Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class QuietHost {
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
 struct Startup {
   public int size; public string reserved,desktop,title;
   public int x,y,xSize,ySize,xChars,yChars,fill,flags;
   public short show,extra; public IntPtr data,input,output,error;
 }
 [StructLayout(LayoutKind.Sequential)]
 struct ProcessInfo {public IntPtr process,thread; public int pid,tid;}
 [DllImport("user32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
 static extern IntPtr CreateDesktop(string name,IntPtr device,IntPtr mode,int flags,int access,IntPtr sa);
 [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desk);
 [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(int flags,bool inherit,int access);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr h,int n,StringBuilder value,int length,out int used);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
 static extern bool CreateProcess(string file,StringBuilder args,IntPtr p,IntPtr t,bool inherit,int flags,IntPtr env,string cwd,ref Startup si,out ProcessInfo pi);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
 [DllImport("kernel32.dll")] static extern int WaitForSingleObject(IntPtr h,int ms);
 [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h,out int code);
 public static string Input() {
   IntPtr h=OpenInputDesktop(0,false,1);
   if(h==IntPtr.Zero) return "";
   try { var s=new StringBuilder(256);int used;return GetUserObjectInformation(h,2,s,512,out used)?s.ToString():""; }
   finally {CloseDesktop(h);}
 }
 public static int Run(string desktop,string exe,string args,int ms) {
   var before=Input();
   if(before=="" || String.Equals(before,desktop,StringComparison.OrdinalIgnoreCase)) return 18;
   IntPtr d=CreateDesktop(desktop,IntPtr.Zero,IntPtr.Zero,0,0xC7,IntPtr.Zero);
   if(d==IntPtr.Zero) return 18;
   try {
     Startup si=new Startup();si.size=Marshal.SizeOf(si);si.desktop=desktop;
     ProcessInfo pi;
     if(!CreateProcess(exe,new StringBuilder("\""+exe+"\" "+args),IntPtr.Zero,IntPtr.Zero,false,0x08000000,IntPtr.Zero,System.IO.Path.GetDirectoryName(exe),ref si,out pi)) return 18;
     try {
       if(ms==0) return 0;
       if(WaitForSingleObject(pi.process,ms)!=0) return 19;
       int code;return GetExitCodeProcess(pi.process,out code) && Input()==before?code:19;
     } finally {CloseHandle(pi.thread);CloseHandle(pi.process);}
   } finally {CloseDesktop(d);}
 }
}
"@
$desk='AgyGeminiPrivate17'
$mutex=New-Object Threading.Mutex($false,'Local\AgyGeminiPrivateStart17')
if (!$mutex.WaitOne(0)) { exit 16 }
try {
  if ($Action -eq 'start') {

    $sid=(Get-Process -Id $PID).SessionId
    if (Get-Process Gemini -ErrorAction SilentlyContinue | Where-Object {$_.SessionId -eq $sid}) { exit 16 }
    $exe=Join-Path $env:LOCALAPPDATA 'Google\Gemini\Gemini.exe'
    if (!(Test-Path -LiteralPath $exe -PathType Leaf)) {exit 18}
    if ([QuietHost]::Run($desk,$exe,'',0) -ne 0) { exit 18 }
    'START_REQUESTED'
    exit 0
  }
  $body=@'
$ErrorActionPreference='Stop'
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class DeskCheck {
 [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
 [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr h,int n,StringBuilder value,int length,out int used);
 public static bool Owns(IntPtr h) {
   uint pid; uint tid=h==IntPtr.Zero?GetCurrentThreadId():GetWindowThreadProcessId(h,out pid);
   var buf=new StringBuilder(256); int used;
   return tid!=0 && GetUserObjectInformation(GetThreadDesktop(tid),2,buf,512,out used) && buf.ToString()=="AgyGeminiPrivate17";
 }
}
"@
if (![DeskCheck]::Owns([IntPtr]::Zero)) {exit 18}
if ($env:AGY_PRIVATE_TEST -eq '1') {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  $window=New-Object Windows.Forms.Form
  try {
    $window.Text='AGY isolated test'
    $window.Show()
    [Windows.Forms.Application]::DoEvents()
    if (!$window.Visible -or ![DeskCheck]::Owns($window.Handle)) {exit 18}
    $view=[System.Windows.Automation.AutomationElement]::FromHandle($window.Handle)
    if ($view.Current.Name -ne $window.Text) {exit 18}
    exit 0
  } finally {$window.Dispose()}
}
$argv=[string[]]($env:AGY_PRIVATE_ARGS | ConvertFrom-Json)
& ([scriptblock]::Create([IO.File]::ReadAllText($env:AGY_PRIVATE_DRIVER))) @argv
'@
  $env:AGY_PRIVATE_TEST=if($Action -eq 'probe'){'1'}else{'0'}
  $env:AGY_PRIVATE_DRIVER=Join-Path $PSScriptRoot 'dispatch-desktop.ps1'
  $encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($body))
  $exe=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $rc=[QuietHost]::Run($desk,$exe,"-NoProfile -NonInteractive -STA -EncodedCommand $encoded",22000)
  if ($Action -eq 'probe' -and $rc -eq 0) {'PROBE_OK'}
  elseif ($Action -eq 'dispatch' -and $rc -eq 42) {'SENT'}
  elseif ($rc -eq 0) {exit 19}
  else {exit $rc}
} finally {$mutex.ReleaseMutex();$mutex.Dispose()}
