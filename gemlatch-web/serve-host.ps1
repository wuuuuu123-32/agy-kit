# Foreground supervisor for relay-host.mjs.
# Compatible with Windows PowerShell 5.1 and PowerShell 7.
# No Windows Service, Scheduled Task, network, or UI automation.
param(
    [Parameter(Mandatory=$true)][string]$Work,
    [string]$Jobs='',
    [string]$Root='',
    [ValidateRange(0,3)][int]$MaxRestarts=2,
    [switch]$NoAutoContinue
)
$ErrorActionPreference='Stop'
$scriptDir=Split-Path -Parent $MyInvocation.MyCommand.Path
$hostScript=Join-Path $scriptDir 'relay-host.mjs'
$cliScript=Join-Path $scriptDir 'gemlatch-cli.mjs'
if (-not (Test-Path -LiteralPath $hostScript)) { throw "Missing relay-host.mjs: $hostScript" }
$exe=(Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source

if (-not $Root) { $Root=$env:AGY_DESKTOP_ROOT }
if (-not $Root) { throw 'Missing -Root or AGY_DESKTOP_ROOT' }
$workAbs=(Resolve-Path -LiteralPath $Work).Path
$rootAbs=(Resolve-Path -LiteralPath $Root).Path

if (-not $Jobs) {
    $infoJson=& $exe $cliScript host info --workdir $workAbs
    if ($LASTEXITCODE -ne 0 -and -not $infoJson) { throw 'Unable to resolve default jobsDir' }
    $info=$infoJson | ConvertFrom-Json
    if (-not $info.jobsDir) { throw ("Failed to resolve jobsDir: " + $infoJson) }
    $Jobs=$info.jobsDir
}
if (-not (Test-Path -LiteralPath $Jobs)) { New-Item -ItemType Directory -Force -Path $Jobs | Out-Null }
$jobsAbs=(Resolve-Path -LiteralPath $Jobs).Path

$dirs=@($jobsAbs,$rootAbs,$workAbs)
$serveArgs=@('serve') + $dirs
if (-not $NoAutoContinue) { $serveArgs += '--auto-continue' }
for ($attempt=0; $attempt -le $MaxRestarts; $attempt++) {
    $script:busy=$false
    & $exe $hostScript @serveArgs | ForEach-Object {
        try {
            $result=ConvertFrom-Json -InputObject $_
            if ($result.reason -eq 'host_busy') { $script:busy=$true }
        } catch {}
        Write-Output $_
    }
    $rc=$LASTEXITCODE
    if ($rc -eq 0) { return }
    if ($script:busy -or $attempt -eq $MaxRestarts) {
        throw 'Host stopped. Check health before restarting.'
    }
    Write-Warning 'Host exited unexpectedly. Waiting 17s for lease expiry (never re-sends).'
    Start-Sleep -Seconds 17
}
