param(
    [string]$ConfigPath = "",
    [string]$Root = "",
    [string]$Url = "https://gemini.google.com/app?hl=en",
    [switch]$ChromeOnly
)

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $ConfigPath) {
    if ($env:AGY_GEMLATCH_CONFIG) { $ConfigPath = $env:AGY_GEMLATCH_CONFIG }
    else { $ConfigPath = Join-Path $scriptDir "config.json" }
}
if (-not (Test-Path $ConfigPath)) {
    throw "Missing config file: $ConfigPath (copy config.example.json to config.json first)"
}

$cfg = Get-Content -Raw -Encoding UTF8 $ConfigPath | ConvertFrom-Json
$port = if ($cfg.gatewayPort) { [int]$cfg.gatewayPort } else { 3006 }
$cdpPort = if ($cfg.cdpPort) { [int]$cfg.cdpPort } else { 9222 }
$proxyHost = if ($cfg.proxyHost) { $cfg.proxyHost } else { "127.0.0.1" }
$proxyPort = if ($cfg.proxyPort) { [int]$cfg.proxyPort } else { 7897 }
$proxy = "http://${proxyHost}:${proxyPort}"
if (-not $Root) { $Root = if ($cfg.defaultRoot) { $cfg.defaultRoot } else { (Get-Location).Path } }

$gemlatchExe = [string]$cfg.gemlatchExe
$ngrokExe = [string]$cfg.ngrokExe
$pkgDir = Split-Path -Parent $gemlatchExe
$runtimeDir = Split-Path -Parent ([string]$cfg.keyFile)
$chromeExe = if ($cfg.chromeExe) { [string]$cfg.chromeExe } else { "C:\Program Files\Google\Chrome\Application\chrome.exe" }
$chromeProfile = if ($cfg.chromeProfileDir) { [string]$cfg.chromeProfileDir } else { Join-Path $env:LOCALAPPDATA "gemlatch-chrome-profile" }

New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null

if (-not $ChromeOnly) {
    Write-Host "[1/3] Starting gemlatch gateway (port $port, delegate=enabled, root=$Root)..." -ForegroundColor Cyan
    $gemOut = Join-Path $runtimeDir "gemlatch-stdout.log"
    $gemErr = Join-Path $runtimeDir "gemlatch-stderr.log"
    $gemArgs = @(
        "--root", $Root,
        "--allowlist", ([string]$cfg.allowlist),
        "--key-file", ([string]$cfg.keyFile),
        "--host", "127.0.0.1",
        "--port", "$port",
        "--enable-delegate"
    )
    Start-Process -FilePath $gemlatchExe -ArgumentList $gemArgs -WorkingDirectory $pkgDir -WindowStyle Hidden -RedirectStandardOutput $gemOut -RedirectStandardError $gemErr

    Write-Host "[2/3] Starting ngrok tunnel (direct without proxy env to avoid ERR_NGROK_9009)..." -ForegroundColor Cyan
    $ngrokOut = Join-Path $runtimeDir "ngrok-stdout.log"
    $ngrokErr = Join-Path $runtimeDir "ngrok-stderr.log"
    $oldHttp = $env:HTTP_PROXY; $oldHttps = $env:HTTPS_PROXY; $oldAll = $env:ALL_PROXY
    try {
        Remove-Item Env:HTTP_PROXY, Env:HTTPS_PROXY, Env:ALL_PROXY -ErrorAction SilentlyContinue
        $ngrokArgs = @("http", "$port", "--url", ([string]$cfg.ngrokUrl), "--config", ([string]$cfg.ngrokConfig), "--log", "stdout")
        Start-Process -FilePath $ngrokExe -ArgumentList $ngrokArgs -WorkingDirectory $pkgDir -WindowStyle Hidden -RedirectStandardOutput $ngrokOut -RedirectStandardError $ngrokErr
    } finally {
        if ($null -ne $oldHttp) { $env:HTTP_PROXY = $oldHttp }
        if ($null -ne $oldHttps) { $env:HTTPS_PROXY = $oldHttps }
        if ($null -ne $oldAll) { $env:ALL_PROXY = $oldAll }
    }
}

Write-Host "[3/3] Launching proxy-bound debug Chrome (CDP=$cdpPort, proxy=$proxy)..." -ForegroundColor Cyan
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $chromeExe
$psi.UseShellExecute = $false
$psi.Arguments = "--remote-debugging-port=$cdpPort --user-data-dir=`"$chromeProfile`" --proxy-server=$proxy --proxy-bypass-list=`"localhost;127.0.0.1;<local>`" --lang=en-US --no-first-run --no-default-browser-check `"$Url`""
[void][System.Diagnostics.Process]::Start($psi)

Write-Host ""
Write-Host "Started! Verify with:" -ForegroundColor Green
Write-Host "  & `"$gemlatchExe`" doctor --port $port --cdp-port $cdpPort"
