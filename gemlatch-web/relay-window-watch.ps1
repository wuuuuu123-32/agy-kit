$ErrorActionPreference = "Stop"
$targets = @(Get-Process -Name Gemini -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })
if ($targets.Count -ne 1) { throw "Expected one Gemini process with a main window. No app was started." }
$target = $targets[0]
if (-not ("RelayWindowAudit" -as [type])) {
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public sealed class RelayWindowAudit {
  delegate void Notify(IntPtr hook,uint ev,IntPtr hwnd,int obj,int child,uint thread,uint tick);
  [StructLayout(LayoutKind.Sequential)]
  struct Msg { public IntPtr hwnd; public uint msg; public UIntPtr wp; public IntPtr lp; public uint time; public int x,y; public uint priv; }
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint a,uint b,IntPtr mod,Notify cb,uint pid,uint thread,uint flags);
  [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr w);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w,out uint pid);
  [DllImport("user32.dll")] static extern bool PeekMessageW(out Msg m,IntPtr h,uint a,uint b,uint remove);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessageW(ref Msg m);
  readonly Queue<string> events = new Queue<string>();
  IntPtr window;
  void OnEvent(IntPtr hook,uint ev,IntPtr hwnd,int obj,int child,uint thread,uint tick) {
    if(hwnd!=window) return;
    string kind=ev==3?"foreground_event":ev==22?"minimize_start":"minimize_end";
    events.Enqueue("{\"at\":\""+DateTimeOffset.Now.ToString("o")+"\",\"kind\":\""+kind+"\",\"eventTick\":"+tick+"}");
  }
  static string B(bool val) {return val?"true":"false";}
  public void Run(IntPtr hwnd,uint pid,int seconds) {
    window=hwnd;
    Notify cb=OnEvent;
    GCHandle pin=GCHandle.Alloc(cb);
    IntPtr a=IntPtr.Zero,b=IntPtr.Zero;
    try {
      a=SetWinEventHook(3,3,IntPtr.Zero,cb,pid,0,0);
      b=SetWinEventHook(22,23,IntPtr.Zero,cb,pid,0,0);
      if(a==IntPtr.Zero||b==IntPtr.Zero) throw new InvalidOperationException("hook_failed");
      {
        var output=Console.Out;
        var cancel=new ManualResetEvent(false);
        var reader=new Thread(new ThreadStart(delegate(){try{Console.ReadLine();}finally{cancel.Set();}}));
        reader.IsBackground=true;
        reader.Start();
        var timer=Stopwatch.StartNew();
        string previous=null;
        long last=0,lastWrite=0;
        for(;;) {
          Msg m;
          while(PeekMessageW(out m,IntPtr.Zero,0,0,1)) DispatchMessageW(ref m);
          while(events.Count>0) output.WriteLine(events.Dequeue());
          long elapsed=timer.ElapsedMilliseconds;
          uint current;
          string at=DateTimeOffset.Now.ToString("o");
          if(GetWindowThreadProcessId(hwnd,out current)==0||current!=pid) {
            output.WriteLine("{\"at\":\""+at+"\",\"kind\":\"target_lost\"}");
            throw new InvalidOperationException("target_lost");
          }
          if(elapsed-last>1000) output.WriteLine("{\"at\":\""+at+"\",\"kind\":\"sample_gap\",\"ms\":"+(elapsed-last)+"}");
          last=elapsed;
          IntPtr fg=GetForegroundWindow();
          string state="\"window\":\""+hwnd.ToInt64()+"\",\"pid\":"+pid+",\"minimized\":"+B(IsIconic(hwnd))+",\"visibleStyle\":"+B(IsWindowVisible(hwnd))+",\"foreground\":"+(fg==IntPtr.Zero?"null":B(fg==hwnd));
          bool done=elapsed>=seconds*1000L || cancel.WaitOne(0);
          string kind=previous==null?"start":done?"end":previous!=state?"change":"heartbeat";
          if(kind!="heartbeat"||elapsed-lastWrite>=15000) {
            output.WriteLine("{\"at\":\""+at+"\",\"kind\":\""+kind+"\","+state+"}");
            previous=state;lastWrite=elapsed;
          }
          if(done) break;
          Thread.Sleep(100);
        }
      }
    } finally {
      if(a!=IntPtr.Zero) UnhookWinEvent(a);
      if(b!=IntPtr.Zero) UnhookWinEvent(b);
      pin.Free();
    }
  }
}
"@
}
[RelayWindowAudit]::new().Run($target.MainWindowHandle,[uint32]$target.Id,14580)
