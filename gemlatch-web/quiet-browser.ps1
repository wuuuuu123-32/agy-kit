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
function Test-QuietOwner($Info,$Profile,$Port,$Exe) {
    if (!(Test-DedicatedProfileProcess $Info $Profile $Exe)) {return $false}
    $cmd=$Info.CommandLine.Replace('/','\').Replace('"','')
    return ($cmd -match '(?:^|\s)--headless=new(?:\s|$)' -and
        $cmd -match "(?:^|\s)--remote-debugging-port=$Port(?:\s|$)" -and
        $cmd -match '(?:^|\s)--disable-notifications(?:\s|$)' -and
        $cmd -match '(?:^|\s)--mute-audio(?:\s|$)')
}
function Get-QuietListener($Port) {
    $rows=@(& "$env:SystemRoot\System32\netstat.exe" -ano -p tcp | Where-Object {
        $_ -match "^\s*TCP\s+127\.0\.0\.1:$Port\s+0\.0\.0\.0:0\s+\S+\s+\d+\s*$"
    })
    if ($LASTEXITCODE -ne 0 -or $rows.Count -gt 1) {throw 'quiet_listener_unknown'}
    if ($rows.Count) {return [int](($rows[0].Trim() -split '\s+')[-1])}
    return 0
}
function Confirm-QuietBrowser($Port,$Profile,$Exe) {
    $ownerId=Get-QuietListener $Port
    if (!$ownerId) {throw 'quiet_listener_missing'}
    $info=Get-CimInstance Win32_Process -Filter "ProcessId=$ownerId" -ErrorAction Stop
    if (!(Test-QuietOwner $info $Profile $Port $Exe)) {throw 'quiet_browser_conflict'}
    return $ownerId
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
function Start-QuietBrowser($Port,$Profile,$Exe,$ProxyHost,$ProxyPort) {
    if (!(Test-Path -LiteralPath $Profile -PathType Container)) {throw 'quiet_profile_missing'}
    $canonical=[IO.Path]::GetFullPath($Profile).TrimEnd('\')
    if ($canonical -eq (Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data')) {throw 'quiet_default_profile'}
    if (Get-QuietListener $Port) {return Confirm-QuietBrowser $Port $canonical $Exe}
    $prefix=[regex]::Escape($canonical)
    $existing=@(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction Stop | Where-Object {
        $_.CommandLine -and $_.CommandLine.Replace('/','\').Replace('"','') -match "(?:^|\s)--user-data-dir=$prefix\\?(?:\s|$)"
    })
    if ($existing.Count) {throw 'quiet_profile_busy'}
    $argList=@('--headless=new','--disable-notifications','--mute-audio','--no-first-run',
      '--no-default-browser-check','--disable-session-crashed-bubble','--lang=en-US',
      '--remote-debugging-address=127.0.0.1',"--remote-debugging-port=$Port",
      ('"--user-data-dir='+$canonical+'"'),"--proxy-server=http://$($ProxyHost):$ProxyPort",
      '--proxy-bypass-list=localhost;127.0.0.1;<local>','https://gemini.google.com/app?hl=en')
    $proc=Start-Process -FilePath $Exe -ArgumentList $argList -WindowStyle Hidden -PassThru
    for($n=0;$n -lt 60;$n++){
        Start-Sleep -Milliseconds 200
        if ($proc.HasExited) {throw 'quiet_start_failed'}
        try {$v=Invoke-RestMethod "http://127.0.0.1:$Port/json/version" -TimeoutSec 1} catch {continue}
        if ($v.Browser) {
            $ownerId=Confirm-QuietBrowser $Port $canonical $Exe
            if ($ownerId -ne $proc.Id) {throw 'quiet_owner_changed'}
            return $ownerId
        }
    }
    throw 'quiet_start_timeout'
}
