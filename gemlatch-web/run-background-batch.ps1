[CmdletBinding(PositionalBinding=$false)]
param(
    [string]$ConfigPath = "",
    [string]$Root = "",
    [Parameter(Mandatory=$true)][string]$LedgerFile,
    [ValidateRange(1,4)][int]$Concurrency = 1,
    [int]$TimeoutSec = 1800,
    [int]$CdpPort = 0,
    [int]$ProxyPort = 0,
    [string]$WebModel = "auto",
    [switch]$KeepChat,
    [int]$NoProgressMs = 90000,
    [int]$FirstTextTimeoutMs = 0,
    [int]$StallTimeoutMs = 0,
    [ValidateSet("headless","minimized")][string]$BrowserMode = "headless",
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

function Write-BatchJson {
    param([bool]$Ok, [int]$ExitCode, [string]$Status, [hashtable]$Extra = @{})
    $obj = [ordered]@{
        ok        = $Ok
        exit_code = $ExitCode
        status    = $Status
    }
    foreach ($k in $Extra.Keys) { $obj[$k] = $Extra[$k] }
    $obj | ConvertTo-Json -Depth 8 -Compress
}

$lock = $null
try {
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    if (-not $ConfigPath) {
        if ($env:AGY_GEMLATCH_CONFIG) { $ConfigPath = $env:AGY_GEMLATCH_CONFIG }
        else { $ConfigPath = Join-Path $scriptDir "config.json" }
    }
    if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
        Write-Output (Write-BatchJson -Ok:$false -ExitCode 10 -Status "missing_config" -Extra @{ config = $ConfigPath })
        exit 10
    }
    if (-not (Test-Path -LiteralPath $LedgerFile -PathType Leaf)) {
        Write-Output (Write-BatchJson -Ok:$false -ExitCode 10 -Status "ledger_not_found" -Extra @{ ledger = $LedgerFile })
        exit 10
    }

    $cfg = Get-Content -Raw -Encoding UTF8 -LiteralPath $ConfigPath | ConvertFrom-Json
    if ($CdpPort -le 0) { $CdpPort = if ($cfg.cdpPort) { [int]$cfg.cdpPort } else { 9222 } }
    if ($ProxyPort -le 0) { $ProxyPort = if ($cfg.proxyPort) { [int]$cfg.proxyPort } else { 7897 } }
    $proxyHost = if ($cfg.proxyHost) { [string]$cfg.proxyHost } else { "127.0.0.1" }
    if (-not $Root) { $Root = if ($cfg.defaultRoot) { [string]$cfg.defaultRoot } else { (Get-Location).Path } }
    $chromeExe = if ($cfg.chromeExe) { [string]$cfg.chromeExe } else { "C:\Program Files\Google\Chrome\Application\chrome.exe" }
    $chromeProfile = if ($cfg.chromeProfileDir) { [string]$cfg.chromeProfileDir } else { Join-Path $env:LOCALAPPDATA "gemlatch-chrome-profile" }
    $runtimeDir = Split-Path -Parent ([string]$cfg.keyFile)
    New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null

    # 与单路 run-gemlatch.ps1 和 run-swarm.ps1 共享同一个独占锁
    $lockPath = Join-Path $runtimeDir 'runner.lock'
    try {
        $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
    } catch [System.IO.IOException] {
        Write-Output (Write-BatchJson -Ok:$false -ExitCode 16 -Status "runner_locked" -Extra @{ lock = $lockPath })
        exit 16
    }

    if ($DryRun) {
        $ledgerObj = Get-Content -Raw -Encoding UTF8 -LiteralPath $LedgerFile | ConvertFrom-Json
        $unitCount = @($ledgerObj.units).Count
        Write-Output (Write-BatchJson -Ok:$true -ExitCode 0 -Status "dry_run" -Extra @{
            dry_run     = $true
            ledger      = $LedgerFile
            concurrency = $Concurrency
            total_units = $unitCount
            lock_ok     = $true
        })
        exit 0
    }

    # 在同一把锁内按需启动并复用唯一专用无头 Chrome，不抢前台
    . (Join-Path $scriptDir 'quiet-browser.ps1')
    $quietPid = Start-QuietBrowser $CdpPort $chromeProfile $chromeExe $proxyHost $ProxyPort $BrowserMode
    if (-not $quietPid) {
        Write-Output (Write-BatchJson -Ok:$false -ExitCode 13 -Status "quiet_browser_not_ready" -Extra @{ reason = "quiet_browser_not_ready" })
        exit 13
    }

    $runnerScript = Join-Path $scriptDir 'batch-runner.mjs'
    $argsList = @(
        $runnerScript,
        '--ledger', $LedgerFile,
        '--workdir', $Root,
        '--cdp-port', "$CdpPort",
        '--web-model', $WebModel,
        '--concurrency', "$Concurrency",
        '--timeout-sec', "$TimeoutSec",
        '--no-progress-ms', "$NoProgressMs"
    )
    if ($FirstTextTimeoutMs -gt 0) { $argsList += @('--first-text-ms', "$FirstTextTimeoutMs") }
    if ($StallTimeoutMs -gt 0) { $argsList += @('--stall-ms', "$StallTimeoutMs") }
    if ($KeepChat) { $argsList += '--keep-chat' }

    $ErrorActionPreference = "Continue"
    $raw = (& node @argsList 2>&1) -join "`n"
    $rc = $LASTEXITCODE
    $ErrorActionPreference = "Stop"

    $lastLine = if ($raw -and $raw.Trim()) { ($raw.Trim() -split "`r?`n" | Select-Object -Last 1).Trim() } else { '' }
    if ($lastLine -and $lastLine.StartsWith('{') -and $lastLine.EndsWith('}')) {
        Write-Output $lastLine
        exit $rc
    }
    $outExit = if ($rc -ne 0) { $rc } else { 99 }
    Write-Output (Write-BatchJson -Ok:$false -ExitCode $outExit -Status "batch_runner_protocol_error" -Extra @{ exit_raw = $rc })
    exit $outExit
} catch {
    $msg = [string]$_.Exception.Message
    if ($msg.Length -gt 240) { $msg = $msg.Substring(0, 240) }
    Write-Output (Write-BatchJson -Ok:$false -ExitCode 99 -Status "batch_wrapper_exception" -Extra @{ detail = $msg })
    exit 99
} finally {
    if ($lock) {
        try { $lock.Dispose() } catch {}
    }
}
