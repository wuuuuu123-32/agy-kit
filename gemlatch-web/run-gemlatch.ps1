param(
    [string]$ConfigPath = "",
    [string]$Root = "",
    [string]$Prompt = "",
    [string]$PromptFile = "",
    [string]$OutFile = "",
    [string]$Template = "",
    [string[]]$ContextFile = @(),
    [string[]]$Attach = @(),
    [switch]$AttachAny,
    [string]$WebModel = "Neon",
    [string]$Mention = "",
    [int]$TimeoutSec = 300,
    [int]$Port = 0,
    [int]$CdpPort = 0,
    [int]$ProxyPort = 0,
    [switch]$AllowTextSentinel,
    [switch]$KeepChat
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $ConfigPath) {
    if ($env:AGY_GEMLATCH_CONFIG) { $ConfigPath = $env:AGY_GEMLATCH_CONFIG }
    else { $ConfigPath = Join-Path $scriptDir "config.json" }
}
if (-not (Test-Path $ConfigPath)) {
    throw "Missing config file: $ConfigPath (copy config.example.json to config.json and fill in your local paths)"
}

$cfg = Get-Content -Raw -Encoding UTF8 $ConfigPath | ConvertFrom-Json
if ($Port -le 0) { $Port = if ($cfg.gatewayPort) { [int]$cfg.gatewayPort } else { 3006 } }
if ($CdpPort -le 0) { $CdpPort = if ($cfg.cdpPort) { [int]$cfg.cdpPort } else { 9222 } }
if ($ProxyPort -le 0) { $ProxyPort = if ($cfg.proxyPort) { [int]$cfg.proxyPort } else { 7897 } }
$proxyHost = if ($cfg.proxyHost) { [string]$cfg.proxyHost } else { "127.0.0.1" }
if (-not $Root) { $Root = if ($cfg.defaultRoot) { [string]$cfg.defaultRoot } else { (Get-Location).Path } }
if (-not $Mention) { $Mention = if ($cfg.mention) { [string]$cfg.mention } else { "Gemlatch" } }

$gemlatchExe = [string]$cfg.gemlatchExe
$ngrokExe = [string]$cfg.ngrokExe
$pkgDir = Split-Path -Parent $gemlatchExe
$runtimeDir = Split-Path -Parent ([string]$cfg.keyFile)
$reportsDir = Join-Path $runtimeDir "reports"
$allowlist = [string]$cfg.allowlist
$keyFile = [string]$cfg.keyFile
$ngrokCfg = [string]$cfg.ngrokConfig
$ngrokUrl = [string]$cfg.ngrokUrl
$proxyExe = if ($cfg.proxyExe) { [string]$cfg.proxyExe } else { "" }
$chromeExe = if ($cfg.chromeExe) { [string]$cfg.chromeExe } else { "C:\Program Files\Google\Chrome\Application\chrome.exe" }
$chromeProfile = if ($cfg.chromeProfileDir) { [string]$cfg.chromeProfileDir } else { Join-Path $env:LOCALAPPDATA "gemlatch-chrome-profile" }

$prepareScript = Join-Path $scriptDir "prepare-web.mjs"
$extractScript = Join-Path $scriptDir "extract-last-reply.mjs"
$cleanupScript = Join-Path $scriptDir "cleanup-chat.mjs"

if (-not $Prompt -and $PromptFile) {
    if (-not (Test-Path $PromptFile)) { throw "PromptFile not found: $PromptFile" }
    $Prompt = [System.IO.File]::ReadAllText($PromptFile, [System.Text.Encoding]::UTF8)
}
if (-not $Prompt) { throw "Either -Prompt or -PromptFile is required." }

New-Item -ItemType Directory -Force -Path $reportsDir | Out-Null

function Get-GemStatus {
    $proxyOk = $false; $gwOk = $false; $gwRoot = ""; $ngrokOk = $false; $cdpOk = $false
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
    return [PSCustomObject]@{ proxy_ok = $proxyOk; gateway_ok = $gwOk; ngrok_ok = $ngrokOk; cdp_ok = $cdpOk; root = $gwRoot }
}

$totalSw = [System.Diagnostics.Stopwatch]::StartNew()
$st = Get-GemStatus

if (-not $st.proxy_ok) {
    if ($proxyExe -and (Test-Path $proxyExe)) {
        Start-Process -FilePath $proxyExe | Out-Null
        for ($i = 0; $i -lt 12; $i++) {
            Start-Sleep -Seconds 1
            $st = Get-GemStatus
            if ($st.proxy_ok) { break }
        }
    }
    if (-not $st.proxy_ok) {
        @{ ok = $false; exit_code = 20; reason = "proxy_unavailable"; proxy_port = $ProxyPort } | ConvertTo-Json -Compress
        exit 20
    }
}

if (-not $st.gateway_ok) {
    $gemOut = Join-Path $runtimeDir "gemlatch-stdout.log"
    $gemErr = Join-Path $runtimeDir "gemlatch-stderr.log"
    $gemArgs = @("--root", $Root, "--allowlist", $allowlist, "--key-file", $keyFile, "--host", "127.0.0.1", "--port", "$Port", "--enable-delegate")
    Start-Process -FilePath $gemlatchExe -ArgumentList $gemArgs -WorkingDirectory $pkgDir -WindowStyle Hidden -RedirectStandardOutput $gemOut -RedirectStandardError $gemErr | Out-Null
}
if (-not $st.ngrok_ok) {
    $ngrokOut = Join-Path $runtimeDir "ngrok-stdout.log"
    $ngrokErr = Join-Path $runtimeDir "ngrok-stderr.log"
    $oldHttp = $env:HTTP_PROXY; $oldHttps = $env:HTTPS_PROXY; $oldAll = $env:ALL_PROXY
    try {
        # ngrok free tier forbids HTTP_PROXY/HTTPS_PROXY (ERR_NGROK_9009)
        Remove-Item Env:HTTP_PROXY, Env:HTTPS_PROXY, Env:ALL_PROXY -ErrorAction SilentlyContinue
        $ngrokArgs = @("http", "$Port", "--url", $ngrokUrl, "--config", $ngrokCfg, "--log", "stdout")
        Start-Process -FilePath $ngrokExe -ArgumentList $ngrokArgs -WorkingDirectory $pkgDir -WindowStyle Hidden -RedirectStandardOutput $ngrokOut -RedirectStandardError $ngrokErr | Out-Null
    } finally {
        if ($null -ne $oldHttp) { $env:HTTP_PROXY = $oldHttp }
        if ($null -ne $oldHttps) { $env:HTTPS_PROXY = $oldHttps }
        if ($null -ne $oldAll) { $env:ALL_PROXY = $oldAll }
    }
}
if (-not $st.cdp_ok) {
    $chromeArgs = @(
        "--remote-debugging-port=$CdpPort",
        "--user-data-dir=$chromeProfile",
        "--proxy-server=http://${proxyHost}:$ProxyPort",
        "--proxy-bypass-list=localhost;127.0.0.1;<local>",
        "--lang=en-US",
        "--no-first-run",
        "--no-default-browser-check",
        "https://gemini.google.com/app?hl=en"
    )
    Start-Process -FilePath $chromeExe -ArgumentList $chromeArgs | Out-Null
}

for ($i = 0; $i -lt 15; $i++) {
    $st = Get-GemStatus
    if ($st.gateway_ok -and $st.ngrok_ok -and $st.cdp_ok) { break }
    Start-Sleep -Seconds 1
}
if (-not ($st.gateway_ok -and $st.ngrok_ok -and $st.cdp_ok)) {
    @{ ok = $false; exit_code = 21; reason = "services_not_ready"; status = $st } | ConvertTo-Json -Compress
    exit 21
}

$normRoot = [System.IO.Path]::GetFullPath($Root).TrimEnd('\')
$normGwRoot = if ($st.root) { [System.IO.Path]::GetFullPath($st.root).TrimEnd('\') } else { "" }
if ($normGwRoot -ne $normRoot) {
    $ErrorActionPreference = "Continue"
    & $gemlatchExe workspace set $normRoot --port $Port | Out-Null
    $ErrorActionPreference = "Stop"
}

$ErrorActionPreference = "Continue"
$prepRaw = (& node $prepareScript $CdpPort 2>&1) -join "`n"
$prepExit = $LASTEXITCODE
$ErrorActionPreference = "Stop"
if ($prepExit -ne 0) {
    @{ ok = $false; exit_code = 13; reason = "prepare_web_failed"; detail = $prepRaw } | ConvertTo-Json -Compress
    exit 13
}

$tsTag = Get-Date -Format "yyyyMMdd_HHmmss"
$reportPath = Join-Path $reportsDir "run_$tsTag.json"
$taskSpecFile = Join-Path $reportsDir "prompt_$tsTag.md"
[System.IO.File]::WriteAllText($taskSpecFile, $Prompt, (New-Object System.Text.UTF8Encoding($false)))

$delArgs = [System.Collections.Generic.List[string]]::new()
$delArgs.AddRange([string[]]@("delegate", "--task-file", $taskSpecFile, "--mention", $Mention, "--web-model", $WebModel, "--format", "json", "--port", "$Port", "--cdp-port", "$CdpPort", "--timeout-sec", "$TimeoutSec", "--report-path", $reportPath))
if ($Template) { $delArgs.AddRange([string[]]@("--template", $Template)) }
if ($AllowTextSentinel) { $delArgs.Add("--allow-text-sentinel") }
foreach ($cf in $ContextFile) { if ($cf) { $delArgs.AddRange([string[]]@("--context-file", $cf)) } }
foreach ($att in $Attach) { if ($att) { $delArgs.AddRange([string[]]@("--attach", $att)) } }
if ($AttachAny) { $delArgs.Add("--attach-any") }

Push-Location $pkgDir
$ErrorActionPreference = "Continue"
try {
    $delOut = (& $gemlatchExe @delArgs 2>&1)
    $delExit = $LASTEXITCODE
} finally {
    $ErrorActionPreference = "Stop"
    Pop-Location
}

$repObj = $null
if (Test-Path $reportPath) {
    try { $repObj = Get-Content -Raw -Encoding UTF8 $reportPath | ConvertFrom-Json } catch {}
}
if (-not $repObj) {
    $jsonLine = ($delOut | Where-Object { $_ -match '^\s*\{' } | Select-Object -Last 1)
    if ($jsonLine) { try { $repObj = $jsonLine | ConvertFrom-Json } catch {} }
}

$chatUrl = if ($repObj -and $repObj.chat_url) { [string]$repObj.chat_url } else { "" }
if (-not $chatUrl) {
    try {
        $cdpTabs = Invoke-RestMethod "http://127.0.0.1:$CdpPort/json/list" -TimeoutSec 2
        $hitTab = $cdpTabs | Where-Object { $_.type -eq 'page' -and $_.url -match 'gemini\.google\.com/app/[0-9a-f]{12,}' } | Select-Object -First 1
        if ($hitTab) { $chatUrl = [string]$hitTab.url }
    } catch {}
}
$summaryTxt = if ($repObj -and $repObj.summary) { [string]$repObj.summary } else { "" }

$extractMethod = "none"
$outChars = 0
$absOutFile = ""
$recoveredFromFreeze = $false
$delOutJoined = ($delOut -join "`n")
$isCdpFreeze = ($delExit -eq 12) -and ($delOutJoined -match 'Runtime\.evaluate.*timed out') -and $AllowTextSentinel -and $OutFile -and $chatUrl

if ($OutFile -and ($delExit -eq 0 -or $delExit -eq 7 -or $isCdpFreeze)) {
    $absOutFile = [System.IO.Path]::GetFullPath($OutFile)
    $summaryComplete = $summaryTxt -and ($summaryTxt -notmatch '\[summary truncated\]')
    $needWaitDone = $isCdpFreeze -or $AllowTextSentinel -or (-not $summaryComplete) -or ($summaryTxt.Length -lt 1000)
    $extArgs = [System.Collections.Generic.List[string]]::new()
    $extArgs.AddRange([string[]]@($extractScript, $absOutFile, $chatUrl, "$CdpPort"))
    if ($needWaitDone) { $extArgs.Add("--wait-done") }

    $ErrorActionPreference = "Continue"
    $extRaw = (& node @extArgs 2>&1) -join "`n"
    $extExit = $LASTEXITCODE
    $ErrorActionPreference = "Stop"
    $extObj = $null
    try { $extObj = ($extRaw -split "`n" | Where-Object { $_ -match '^\s*\{' } | Select-Object -Last 1) | ConvertFrom-Json } catch {}

    if ($extExit -eq 0 -and $extObj -and $extObj.ok) {
        $extractMethod = [string]$extObj.method
        $outChars = [int]$extObj.chars
    }

    if ($isCdpFreeze -and $extractMethod -eq "clipboard_hook" -and $outChars -gt 0) {
        $delExit = 0
        $recoveredFromFreeze = $true
    }

    if ((-not $extObj -or -not $extObj.ok) -and $summaryTxt) {
        New-Item -ItemType Directory -Force -Path ([System.IO.Path]::GetDirectoryName($absOutFile)) | Out-Null
        [System.IO.File]::WriteAllText($absOutFile, $summaryTxt + "`n", [System.Text.Encoding]::UTF8)
        $extractMethod = "summary_fallback"
        $outChars = $summaryTxt.Length
    } elseif ($extractMethod -eq "dom_fallback" -and $summaryComplete -and $summaryTxt.Length -gt $outChars) {
        [System.IO.File]::WriteAllText($absOutFile, $summaryTxt + "`n", [System.Text.Encoding]::UTF8)
        $extractMethod = "summary_preferred"
        $outChars = $summaryTxt.Length
    }
}

$chatCleaned = $false
$cleanupMs = 0
if ($chatUrl -and (-not $KeepChat)) {
    $cSw = [System.Diagnostics.Stopwatch]::StartNew()
    $ErrorActionPreference = "Continue"
    $clRaw = (& node $cleanupScript $chatUrl $CdpPort 2>&1) -join "`n"
    $clExit = $LASTEXITCODE
    $ErrorActionPreference = "Stop"
    $cSw.Stop()
    $cleanupMs = [int]$cSw.ElapsedMilliseconds
    if ($clExit -eq 0) { $chatCleaned = $true }
}

$totalSw.Stop()
$result = [ordered]@{
    ok                        = ($delExit -eq 0)
    exit_code                 = $delExit
    status                    = if ($recoveredFromFreeze) { "completed" } elseif ($repObj) { $repObj.status } else { "unknown" }
    duration_ms               = [int]$totalSw.ElapsedMilliseconds
    delegate_ms               = if ($repObj -and $null -ne $repObj.duration_ms) { [int]$repObj.duration_ms } else { 0 }
    out_file                  = $absOutFile
    out_chars                 = $outChars
    extract_method            = $extractMethod
    recovered_from_cdp_freeze = $recoveredFromFreeze
    chat_cleaned              = $chatCleaned
    cleanup_ms                = $cleanupMs
    report_path               = $reportPath
    summary_len               = $summaryTxt.Length
}
if ($delExit -ne 0) {
    if ($repObj -and $repObj.detail) { $result.detail = $repObj.detail }
    elseif ($delOutJoined) { $result.detail = ($delOutJoined.Trim() -split "`n" | Select-Object -Last 4) -join " | " }
}

$result | ConvertTo-Json -Compress
exit $delExit
