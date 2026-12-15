param(
    [string]$ConfigPath = "",
    [string]$Root = "",
    [int]$Port = 0,
    [int]$CdpPort = 0,
    [int]$ProxyPort = 0,
    [switch]$CheckOnly,
    [switch]$RunServices
)

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $ConfigPath) {
    if ($env:AGY_GEMLATCH_CONFIG) { $ConfigPath = $env:AGY_GEMLATCH_CONFIG }
    else { $ConfigPath = Join-Path $scriptDir "config.json" }
}
if (-not (Test-Path $ConfigPath)) {
    throw "Missing config file: $ConfigPath (copy config.example.json to config.json and fill in your local paths and ngrok URL)"
}

$cfg = Get-Content -Raw -Encoding UTF8 $ConfigPath | ConvertFrom-Json
if ($Port -le 0) { $Port = if ($cfg.gatewayPort) { [int]$cfg.gatewayPort } else { 3006 } }
if ($CdpPort -le 0) { $CdpPort = if ($cfg.cdpPort) { [int]$cfg.cdpPort } else { 9222 } }
if ($ProxyPort -le 0) { $ProxyPort = if ($cfg.proxyPort) { [int]$cfg.proxyPort } else { 7897 } }
$proxyHost = if ($cfg.proxyHost) { $cfg.proxyHost } else { "127.0.0.1" }
if (-not $Root) { $Root = if ($cfg.defaultRoot) { $cfg.defaultRoot } else { (Get-Location).Path } }

$gemlatchExe = [string]$cfg.gemlatchExe
$ngrokExe = [string]$cfg.ngrokExe
$pkgDir = Split-Path -Parent $gemlatchExe
$runtimeDir = Split-Path -Parent ([string]$cfg.keyFile)
$allowlist = [string]$cfg.allowlist
$keyFile = [string]$cfg.keyFile
$ngrokCfg = [string]$cfg.ngrokConfig
$ngrokUrl = [string]$cfg.ngrokUrl

function Get-Status {
    $proxyOk = $false
    $gwOk = $false
    $gwRoot = ""
    $ngrokOk = $false
    $cdpOk = $false

    try {
        $tcp = New-Object System.Net.Sockets.TcpClient
        $ar = $tcp.BeginConnect($proxyHost, $ProxyPort, $null, $null)
        if ($ar.AsyncWaitHandle.WaitOne(500, $false)) { $tcp.EndConnect($ar); $proxyOk = $true }
        $tcp.Close()
    } catch {}

    try {
        $h = Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 2
        if ($h.status -eq "ok" -and $h.delegate) { $gwOk = $true; $gwRoot = $h.root }
    } catch {}

    try {
        $t = Invoke-RestMethod "http://127.0.0.1:4040/api/tunnels" -TimeoutSec 2
        if ($t.tunnels -and $t.tunnels.Count -gt 0) { $ngrokOk = $true }
    } catch {}

    try {
        $v = Invoke-RestMethod "http://127.0.0.1:$CdpPort/json/version" -TimeoutSec 2
        if ($v.Browser) { $cdpOk = $true }
    } catch {}

    return [PSCustomObject]@{
        proxy_ok   = $proxyOk
        gateway_ok = $gwOk
        ngrok_ok   = $ngrokOk
        cdp_ok     = $cdpOk
        root       = $gwRoot
    }
}

$st = Get-Status
if ($CheckOnly -or (-not $RunServices)) {
    $st | ConvertTo-Json -Compress
    exit 0
}

New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
$children = @()

if (-not $st.gateway_ok) {
    $gemOut = Join-Path $runtimeDir "gemlatch-stdout.log"
    $gemErr = Join-Path $runtimeDir "gemlatch-stderr.log"
    $gemArgs = @(
        "--root", $Root,
        "--allowlist", $allowlist,
        "--key-file", $keyFile,
        "--host", "127.0.0.1",
        "--port", "$Port",
        "--enable-delegate"
    )
    $p1 = Start-Process -FilePath $gemlatchExe -ArgumentList $gemArgs -WorkingDirectory $pkgDir -WindowStyle Hidden -RedirectStandardOutput $gemOut -RedirectStandardError $gemErr -PassThru
    $children += $p1
    Write-Output "STARTED_GATEWAY pid=$($p1.Id)"
}

if (-not $st.ngrok_ok) {
    $ngrokOut = Join-Path $runtimeDir "ngrok-stdout.log"
    $ngrokErr = Join-Path $runtimeDir "ngrok-stderr.log"
    $oldHttp = $env:HTTP_PROXY; $oldHttps = $env:HTTPS_PROXY; $oldAll = $env:ALL_PROXY
    try {
        # ngrok free tier forbids HTTP_PROXY/HTTPS_PROXY (ERR_NGROK_9009); connect directly
        Remove-Item Env:HTTP_PROXY, Env:HTTPS_PROXY, Env:ALL_PROXY -ErrorAction SilentlyContinue
        $ngrokArgs = @("http", "$Port", "--url", $ngrokUrl, "--config", $ngrokCfg, "--log", "stdout")
        $p2 = Start-Process -FilePath $ngrokExe -ArgumentList $ngrokArgs -WorkingDirectory $pkgDir -WindowStyle Hidden -RedirectStandardOutput $ngrokOut -RedirectStandardError $ngrokErr -PassThru
        $children += $p2
        Write-Output "STARTED_NGROK pid=$($p2.Id)"
    } finally {
        if ($null -ne $oldHttp) { $env:HTTP_PROXY = $oldHttp }
        if ($null -ne $oldHttps) { $env:HTTPS_PROXY = $oldHttps }
        if ($null -ne $oldAll) { $env:ALL_PROXY = $oldAll }
    }
}

for ($i = 0; $i -lt 15; $i++) {
    $cur = Get-Status
    if ($cur.gateway_ok -and $cur.ngrok_ok) {
        Write-Output ("READY " + ($cur | ConvertTo-Json -Compress))
        break
    }
    Start-Sleep -Seconds 1
}

if ($children.Count -eq 0) {
    exit 0
}

try {
    Wait-Process -Id ($children | ForEach-Object { $_.Id })
} catch {}
