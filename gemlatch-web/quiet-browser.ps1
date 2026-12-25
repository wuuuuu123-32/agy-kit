function Resolve-BrowserMode([string]$BrowserMode = 'headless') {
    $m = if ($BrowserMode) { $BrowserMode.Trim().ToLowerInvariant() } else { 'headless' }
    if ($m -notin @('headless', 'minimized')) { throw 'invalid_browser_mode' }
    return $m
}
function Test-DedicatedProfileProcess($Info, $Profile, $Exe) {
    if (!$Info -or !$Info.ExecutablePath -or !$Info.CommandLine -or !$Profile -or !$Exe) { return $false }
    $canonicalProfile = [IO.Path]::GetFullPath($Profile).TrimEnd('\')
    $defaultChromeProfile = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data')).TrimEnd('\')
    if ($canonicalProfile -eq $defaultChromeProfile) { return $false }
    $cmd = $Info.CommandLine.Replace('/', '\').Replace('"', '')
    $prefix = [regex]::Escape($canonicalProfile)
    return ([IO.Path]::GetFullPath($Exe) -eq $Info.ExecutablePath -and
        $cmd -match "(?:^|\s)--user-data-dir=$prefix\\?(?:\s+--|$)" -and
        $cmd -notmatch '(?:^|\s)--type=')
}
function Test-QuietOwner($Info, $Profile, $Port, $Exe, [string]$BrowserMode = 'headless', [string]$ProxyHost = '', [int]$ProxyPort = 0) {
    if (!(Test-DedicatedProfileProcess $Info $Profile $Exe)) { return $false }
    $mode = Resolve-BrowserMode $BrowserMode
    $rawCmd = $Info.CommandLine.Replace('"', '')
    $cmd = $rawCmd.Replace('/', '\')
    $commonOk = ($cmd -match "(?:^|\s)--remote-debugging-port=$Port(?:\s|$)" -and
        $cmd -match '(?:^|\s)--disable-notifications(?:\s|$)' -and
        $cmd -match '(?:^|\s)--mute-audio(?:\s|$)')
    if (-not $commonOk) { return $false }
    if ($mode -eq 'headless') {
        return ($cmd -match '(?:^|\s)--headless=new(?:\s|$)')
    }
    # minimized 模式为独立契约：严禁混入 --headless，若指定代理须匹配 --proxy-server。
    if ($cmd -match '(?:^|\s)--headless(?:=|\s|$)') { return $false }
    if ($ProxyPort -gt 0 -and $ProxyHost) {
        $proxyRe = [regex]::Escape("--proxy-server=http://$($ProxyHost):$ProxyPort")
        if ($rawCmd -notmatch "(?:^|\s)$proxyRe(?:\s|$)") { return $false }
    }
    return $true
}
function Get-QuietListener($Port) {
    $rows=@(& "$env:SystemRoot\System32\netstat.exe" -ano -p tcp | Where-Object {
        $_ -match "^\s*TCP\s+127\.0\.0\.1:$Port\s+0\.0\.0\.0:0\s+\S+\s+\d+\s*$"
    })
    if ($LASTEXITCODE -ne 0 -or $rows.Count -gt 1) {throw 'quiet_listener_unknown'}
    if ($rows.Count) {return [int](($rows[0].Trim() -split '\s+')[-1])}
    return 0
}
function Confirm-QuietBrowser($Port, $Profile, $Exe, [string]$BrowserMode = 'headless', [string]$ProxyHost = '', [int]$ProxyPort = 0) {
    $ownerId = Get-QuietListener $Port
    if (!$ownerId) { throw 'quiet_listener_missing' }
    $info = Get-CimInstance Win32_Process -Filter "ProcessId=$ownerId" -ErrorAction Stop
    if (!(Test-QuietOwner $info $Profile $Port $Exe $BrowserMode $ProxyHost $ProxyPort)) { throw 'quiet_browser_conflict' }
    $ct1 = $info.CreationDate
    $info2 = Get-CimInstance Win32_Process -Filter "ProcessId=$ownerId" -ErrorAction Stop
    if (!$info2 -or $info2.CreationDate -ne $ct1) { throw 'quiet_owner_changed' }
    return $ownerId
}
function Ensure-QuietWin32Helper {
    if ('AgyQuietWin32' -as [type]) { return }
    $code = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class AgyQuietWin32 {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        int dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    public static int StartMinimizedNoActive(string exePath, string argsLine) {
        var si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        si.dwFlags = 0x00000001; // STARTF_USESHOWWINDOW
        si.wShowWindow = 7;      // SW_SHOWMINNOACTIVE
        var cmd = new StringBuilder("\"" + exePath + "\" " + argsLine);
        PROCESS_INFORMATION pi;
        bool ok = CreateProcessW(exePath, cmd, IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, null, ref si, out pi);
        if (!ok) return 0;
        if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
        if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
        return pi.dwProcessId;
    }

    public static uint GetForegroundPid() {
        IntPtr hw = GetForegroundWindow();
        if (hw == IntPtr.Zero) return 0;
        uint pid = 0;
        GetWindowThreadProcessId(hw, out pid);
        return pid;
    }
}
'@
    Add-Type -TypeDefinition $code -Language CSharp -ErrorAction Stop
}
function Measure-QuietForegroundFocus {
    param(
        [int[]]$TargetPids,
        [int]$DurationMs = 2000,
        [int]$SampleMs = 50
    )
    Ensure-QuietWin32Helper
    $pidSet = [System.Collections.Generic.HashSet[int]]::new()
    foreach ($p in @($TargetPids)) {
        if ($p -gt 0) { $null = $pidSet.Add([int]$p) }
    }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $stolenEvents = 0
    $maxStolenMs = 0
    $curStart = -1
    $prevStolen = $false
    while ($sw.ElapsedMilliseconds -lt $DurationMs) {
        $fgPid = [int][AgyQuietWin32]::GetForegroundPid()
        $isStolen = ($fgPid -gt 0 -and $pidSet.Contains($fgPid))
        $now = [int]$sw.ElapsedMilliseconds
        if ($isStolen -and -not $prevStolen) {
            $stolenEvents += 1
            $curStart = $now
        } elseif (-not $isStolen -and $prevStolen -and $curStart -ge 0) {
            $dur = $now - $curStart
            if ($dur -gt $maxStolenMs) { $maxStolenMs = $dur }
            $curStart = -1
        }
        $prevStolen = $isStolen
        Start-Sleep -Milliseconds $SampleMs
    }
    if ($prevStolen -and $curStart -ge 0) {
        $dur = [int]$sw.ElapsedMilliseconds - $curStart
        if ($dur -gt $maxStolenMs) { $maxStolenMs = $dur }
    }
    return [PSCustomObject]@{
        stolen        = ($stolenEvents -gt 0)
        stolen_events = $stolenEvents
        max_stolen_ms = $maxStolenMs
    }
}
function Close-IdleDedicatedChrome {
    param(
        [int]$Port,
        [string]$Profile,
        [string]$Exe,
        [bool]$LockHeld = $false,
        [bool]$AllowCloseVisible = $false,
        [int]$WaitMs = 5000,
        [array]$ProcessList = $null,
        [int]$ListenerPid = -1,
        [scriptblock]$CloseAction = $null
    )
    if (!$LockHeld) { return [PSCustomObject]@{ ok = $false; action = 'skipped'; reason = 'lock_not_held'; closed = 0 } }
    if (!$AllowCloseVisible) { return [PSCustomObject]@{ ok = $false; action = 'skipped'; reason = 'visible_close_not_authorized'; closed = 0 } }
    $canonical = [IO.Path]::GetFullPath($Profile).TrimEnd('\')
    $defaultProfile = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data')).TrimEnd('\')
    if ($canonical -eq $defaultProfile) { return [PSCustomObject]@{ ok = $false; action = 'refused'; reason = 'quiet_default_profile'; closed = 0 } }
    $ownerId = if ($ListenerPid -ge 0) { $ListenerPid } else { Get-QuietListener $Port }
    $allProcs = if ($null -ne $ProcessList) { @($ProcessList) } else { @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction Stop) }
    if ($ownerId -gt 0) {
        $ownerInfo = $allProcs | Where-Object { [int]$_.ProcessId -eq $ownerId } | Select-Object -First 1
        if (!$ownerInfo -or !(Test-DedicatedProfileProcess $ownerInfo $canonical $Exe)) {
            return [PSCustomObject]@{ ok = $false; action = 'refused'; reason = 'quiet_browser_conflict'; closed = 0 }
        }
    }
    $targets = @($allProcs | Where-Object { Test-DedicatedProfileProcess $_ $canonical $Exe })
    if ($targets.Count -eq 0) {
        return [PSCustomObject]@{ ok = $true; action = 'noop'; reason = 'no_dedicated_process'; closed = 0 }
    }
    $closed = 0
    foreach ($t in $targets) {
        $cmd = ([string]$t.CommandLine).Replace('/','\').Replace('"','')
        if ($cmd -match '(?:^|\s)--headless=new(?:\s|$)') {
            return [PSCustomObject]@{ ok = $false; action = 'refused'; reason = 'headless_instance_exists'; closed = 0 }
        }
        $pidInt = [int]$t.ProcessId
        if ($CloseAction) {
            $okClose = [bool](& $CloseAction $pidInt $t)
            if ($okClose) { $closed++ }
        } else {
            try {
                $p = Get-Process -Id $pidInt -ErrorAction Stop
                if ($p.MainWindowHandle -ne [IntPtr]::Zero -and $p.CloseMainWindow()) {
                    $null = $p.WaitForExit($WaitMs)
                    if ($p.HasExited) { $closed++ }
                }
            } catch {}
        }
    }
    if ($closed -eq $targets.Count) {
        return [PSCustomObject]@{ ok = $true; action = 'closed_gracefully'; reason = 'ok'; closed = $closed }
    }
    return [PSCustomObject]@{ ok = $false; action = 'partial_or_open'; reason = 'close_incomplete'; closed = $closed }
}
function Start-QuietBrowser($Port, $Profile, $Exe, $ProxyHost, $ProxyPort, [string]$BrowserMode = 'headless', [string]$InitialUrl = 'https://gemini.google.com/app?hl=en') {
    $mode = Resolve-BrowserMode $BrowserMode
    if (!(Test-Path -LiteralPath $Profile -PathType Container)) { throw 'quiet_profile_missing' }
    $canonical = [IO.Path]::GetFullPath($Profile).TrimEnd('\')
    if ($canonical -eq [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data')).TrimEnd('\')) { throw 'quiet_default_profile' }
    if (Get-QuietListener $Port) { return Confirm-QuietBrowser $Port $canonical $Exe $mode $ProxyHost $ProxyPort }
    $prefix = [regex]::Escape($canonical)
    $existing = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction Stop | Where-Object {
        $_.CommandLine -and $_.CommandLine.Replace('/','\').Replace('"','') -match "(?:^|\s)--user-data-dir=$prefix\\?(?:\s|$)"
    })
    if ($existing.Count) { throw 'quiet_profile_busy' }
    $commonArgs = @(
        ('"--user-data-dir=' + $canonical + '"'),
        '--disable-notifications', '--mute-audio', '--no-first-run',
        '--no-default-browser-check', '--disable-session-crashed-bubble', '--lang=en-US',
        '--remote-debugging-address=127.0.0.1', "--remote-debugging-port=$Port"
    )
    if ($ProxyPort -gt 0 -and $ProxyHost) {
        $commonArgs += "--proxy-server=http://$($ProxyHost):$ProxyPort"
        $commonArgs += '--proxy-bypass-list=localhost;127.0.0.1;<local>'
    }
    $commonArgs += $InitialUrl
    $procId = 0
    $proc = $null
    if ($mode -eq 'headless') {
        $argList = @('--headless=new') + $commonArgs
        $proc = Start-Process -FilePath $Exe -ArgumentList $argList -WindowStyle Hidden -PassThru
        $procId = $proc.Id
    } else {
        # 2026-12-25 离线 5+5 焦点实测：冷启动 5/5 零抢焦点，但复用 /json/new 抢焦点 843ms，默认停用。
        if ($env:AGY_ALLOW_MINIMIZED_DIAG -ne '1') { throw 'minimized_mode_disabled_focus_stolen' }
        Ensure-QuietWin32Helper
        $argsLine = $commonArgs -join ' '
        $procId = [AgyQuietWin32]::StartMinimizedNoActive($Exe, $argsLine)
        if ($procId -le 0) { throw 'quiet_start_failed' }
    }
    for ($n = 0; $n -lt 60; $n++) {
        Start-Sleep -Milliseconds 200
        if ($proc -and $proc.HasExited) { throw 'quiet_start_failed' }
        if (-not $proc -and -not (Get-Process -Id $procId -ErrorAction SilentlyContinue)) { throw 'quiet_start_failed' }
        try { $v = Invoke-RestMethod "http://127.0.0.1:$Port/json/version" -TimeoutSec 1 } catch { continue }
        if ($v.Browser) {
            $ownerId = Confirm-QuietBrowser $Port $canonical $Exe $mode $ProxyHost $ProxyPort
            if ($ownerId -ne $procId) { throw 'quiet_owner_changed' }
            return $ownerId
        }
    }
    throw 'quiet_start_timeout'
}
