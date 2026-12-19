function Test-QuietOwner($Info,$Profile,$Port,$Exe) {
    if (!$Info -or !$Info.ExecutablePath -or !$Info.CommandLine) {return $false}
    $cmd=$Info.CommandLine.Replace('/','\').Replace('"','')
    $prefix=[regex]::Escape([IO.Path]::GetFullPath($Profile).TrimEnd('\'))
    return ([IO.Path]::GetFullPath($Exe) -eq $Info.ExecutablePath -and
        $cmd -match "(?:^|\s)--user-data-dir=$prefix\\?(?:\s+--|$)" -and
        $cmd -match '(?:^|\s)--headless=new(?:\s|$)' -and
        $cmd -match "(?:^|\s)--remote-debugging-port=$Port(?:\s|$)" -and
        $cmd -match '(?:^|\s)--disable-notifications(?:\s|$)' -and
        $cmd -match '(?:^|\s)--mute-audio(?:\s|$)' -and
        $cmd -notmatch '(?:^|\s)--type=')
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
