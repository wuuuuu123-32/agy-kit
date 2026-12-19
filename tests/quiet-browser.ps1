$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '../gemlatch-web/quiet-browser.ps1')
$exe=Join-Path $env:TEMP 'test chrome.exe'
$profile=Join-Path $env:TEMP 'test agy quiet'
$flags='"'+$exe+'" --headless=new --mute-audio --disable-notifications --remote-debugging-port=9333 "--user-data-dir='+$profile+'" --lang=en-US'
$info=[pscustomobject]@{ExecutablePath=$exe;CommandLine=$flags}
if (!(Test-QuietOwner $info $profile 9333 $exe)) {throw 'valid owner rejected'}
foreach ($part in '--headless=new','--mute-audio','--disable-notifications','--remote-debugging-port=9333',$profile) {
    $info.CommandLine=$flags.Replace($part,'')
    if (Test-QuietOwner $info $profile 9333 $exe) {throw 'missing guard'}
}
$info.CommandLine=$flags
if (Test-QuietOwner $info $profile 933 ($exe+'2')) {throw 'partial match'}
$info.CommandLine=$flags+' --type=renderer'
if (Test-QuietOwner $info $profile 9333 $exe) {throw 'child accepted'}
foreach ($runner in 'run-swarm.ps1','run-gemlatch.ps1') {
    $src=[IO.File]::ReadAllText((Join-Path $PSScriptRoot "../gemlatch-web/$runner"))
    if ($src -match 'Start-Process -FilePath \$chromeExe' -or $src -notmatch 'Start-QuietBrowser') {throw 'visible fallback'}
}
'PASS quiet browser owner guards'
