[CmdletBinding(PositionalBinding=$false)]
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
    [string]$WebModel = "auto",
    [string]$Mention = "",
    [int]$TimeoutSec = 420,
    [int]$Port = 0,
    [int]$CdpPort = 0,
    [int]$ProxyPort = 0,
    [switch]$AllowTextSentinel,
    [ValidateRange(1,1000000)][int]$MinChars = 1000,
    [string[]]$RequiredSection = @(),
    [string]$RecoverFromReport = "",
    [switch]$BackgroundText,
    [switch]$KeepChat,
    [switch]$CleanupDryRun,
    [ValidateRange(0,600)][int]$CleanupDelaySec = 0,
    [int]$NoProgressMs = 0,
    [int]$FirstTextTimeoutMs = 0,
    [int]$StallTimeoutMs = 0,
    [ValidateSet("headless","minimized")][string]$BrowserMode = "headless"
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

function Write-ShortJson {
    param([bool]$Ok, [int]$ExitCode, [string]$Status, [hashtable]$Extra = @{})
    $obj = [ordered]@{
        ok        = $Ok
        exit_code = $ExitCode
        status    = $Status
    }
    foreach ($k in $Extra.Keys) {
        $obj[$k] = $Extra[$k]
    }
    $obj | ConvertTo-Json -Compress
}

function Format-WinArg {
    param([string[]]$ArgsList)
    $parts = foreach ($a in $ArgsList) {
        $s = [string]$a
        if ($s -eq "" -or $s -match '[\s"]') {
            $escaped = $s -replace '(\\*)"', '$1$1\"'
            $escaped = $escaped -replace '(\\+)$', '$1$1'
            '"' + $escaped + '"'
        } else {
            $s
        }
    }
    return ($parts -join ' ')
}

function Get-RemainingSec {
    param([System.Diagnostics.Stopwatch]$Sw, [int]$BudgetSec)
    return [int][Math]::Floor($BudgetSec - $Sw.Elapsed.TotalSeconds)
}

function Get-GemStatus {
    param([switch]$ProxyOnly, [string]$ProxyHost, [int]$ProxyPort, [int]$Port, [int]$CdpPort, [string]$NgrokUrl, [string]$TunnelsUrl = "http://127.0.0.1:4040/api/tunnels", [string]$HealthUrl = "")
    $proxyOk = $false; $gwOk = $false; $gwReason = "not_running"; $gwRoot = ""; $gwVer = ""; $gwTools = 0; $ngrokOk = $false; $ngrokReason = "not_running"; $cdpOk = $false
    try {
        $tcp = New-Object System.Net.Sockets.TcpClient
        $ar = $tcp.BeginConnect($ProxyHost, $ProxyPort, $null, $null)
        if ($ar.AsyncWaitHandle.WaitOne(500, $false)) { $tcp.EndConnect($ar); $proxyOk = $true }
        $tcp.Close()
    } catch {}
    if ($ProxyOnly) { return @{ proxy_ok = $proxyOk } }
    try {
        $effHealthUrl = if ($HealthUrl) { $HealthUrl } else { "http://127.0.0.1:$Port/health" }
        $resp = Invoke-WebRequest $effHealthUrl -UseBasicParsing -TimeoutSec 2
        $h = [System.Text.Encoding]::UTF8.GetString($resp.RawContentStream.ToArray()) | ConvertFrom-Json
        if ($h -and $h.status -eq "ok" -and $h.delegate) {
            $gwOk = $true
            $gwReason = "ok"
            $gwRoot = [string]$h.root
            if ($h.version) { $gwVer = [string]$h.version }
            if ($null -ne $h.tools) { $gwTools = [int]$h.tools }
        } elseif ($null -ne $h) {
            $gwReason = "gateway_mismatch"
        }
    } catch {}
    try {
        $t = Invoke-RestMethod $TunnelsUrl -TimeoutSec 2
        if ($null -eq $t -or $null -eq $t.tunnels) {
            $ngrokOk = $false; $ngrokReason = "not_running"
        } else {
            $arr = @($t.tunnels)
            if ($arr.Count -eq 0) {
                $ngrokOk = $false; $ngrokReason = "no_tunnels"
            } else {
                $addrRe = "^(https?://)?(127\.0\.0\.1|localhost|\[::1\]):$Port$"
                $exp = if ($NgrokUrl) { $NgrokUrl.Trim().TrimEnd('/').ToLowerInvariant() } else { "" }
                $urlMatched = $false
                foreach ($tn in $arr) {
                    $pub = if ($tn -and $tn.public_url) { ([string]$tn.public_url).Trim().TrimEnd('/').ToLowerInvariant() } else { "" }
                    $addr = if ($tn -and $tn.config -and $tn.config.addr) { ([string]$tn.config.addr).Trim().TrimEnd('/') } else { "" }
                    $isUrlOk = (-not $exp) -or ($pub -eq $exp)
                    if ($isUrlOk) {
                        $urlMatched = $true
                        if ($addr -match $addrRe) { $ngrokOk = $true; $ngrokReason = "ok"; break }
                    }
                }
                if (-not $ngrokOk) {
                    $ngrokReason = if ($exp -and -not $urlMatched) { "url_mismatch" } else { "port_mismatch" }
                }
            }
        }
    } catch {
        $ngrokOk = $false; $ngrokReason = "not_running"
    }
    try {
        $v = Invoke-RestMethod "http://127.0.0.1:$CdpPort/json/version" -TimeoutSec 2
        if ($v.Browser) { $cdpOk = $true }
    } catch {}
    return [PSCustomObject]@{ proxy_ok = $proxyOk; gateway_ok = $gwOk; gateway_reason = $gwReason; ngrok_ok = $ngrokOk; ngrok_reason = $ngrokReason; cdp_ok = $cdpOk; root = $gwRoot; version = $gwVer; tools = $gwTools }
}

function Get-CdpChatSnapshot {
    param([int]$CdpPort)
    $ids = New-Object System.Collections.Generic.List[string]
    try {
        $tabs = Invoke-RestMethod "http://127.0.0.1:$CdpPort/json/list" -TimeoutSec 2
        if ($null -eq $tabs) {
            return [PSCustomObject]@{ ok = $false; ids = @() }
        }
        $tabArr = @($tabs)
        foreach ($t in $tabArr) {
            if ($t -and $t.type -eq 'page' -and $t.url -match '^https://gemini\.google\.com/app/([0-9a-f]{12,32})([?#].*)?$') {
                $ids.Add($Matches[1].ToLowerInvariant())
            }
        }
        return [PSCustomObject]@{ ok = $true; ids = @($ids | Select-Object -Unique) }
    } catch {
        return [PSCustomObject]@{ ok = $false; ids = @() }
    }
}

function Get-CdpChatIds {
    param([int]$CdpPort)
    $snap = Get-CdpChatSnapshot -CdpPort $CdpPort
    return @($snap.ids)
}

function ConvertTo-WorkspaceRelativeContextFile {
    param([string]$RootPath, [string]$InputPath)
    if ([string]::IsNullOrWhiteSpace($InputPath) -or $InputPath -match '[\x00-\x1f]') {
        return @{ ok = $false; detail = "invalid_context_file_path" }
    }
    $normRoot = [System.IO.Path]::GetFullPath($RootPath).TrimEnd('\', '/')
    try {
        $fullPath = if ([System.IO.Path]::IsPathRooted($InputPath) -or $InputPath -match '^[a-zA-Z]:') {
            [System.IO.Path]::GetFullPath($InputPath)
        } else {
            [System.IO.Path]::GetFullPath((Join-Path $normRoot $InputPath))
        }
    } catch {
        return @{ ok = $false; detail = "invalid_context_file_path: $InputPath" }
    }
    $rootPrefix = $normRoot + [System.IO.Path]::DirectorySeparatorChar
    if (-not $fullPath.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        return @{ ok = $false; detail = "context_file_outside_root: $InputPath" }
    }
    $rel = $fullPath.Substring($rootPrefix.Length).Replace('\', '/')
    if (-not $rel) {
        return @{ ok = $false; detail = "context_file_outside_root: $InputPath" }
    }
    return @{ ok = $true; relative = $rel }
}

$totalSw = [System.Diagnostics.Stopwatch]::StartNew()
$lock = $null

try {
    if ($Prompt -and $PromptFile) {
        Write-Output (Write-ShortJson -Ok:$false -ExitCode 10 -Status "invalid_args" -Extra @{ detail = "Specify one prompt source only." })
        exit 10
    }
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    if (-not $ConfigPath) {
        if ($env:AGY_GEMLATCH_CONFIG) { $ConfigPath = $env:AGY_GEMLATCH_CONFIG }
        else { $ConfigPath = Join-Path $scriptDir "config.json" }
    }
    if (-not (Test-Path -LiteralPath $ConfigPath)) {
        Write-Output (Write-ShortJson -Ok:$false -ExitCode 10 -Status "missing_config" -Extra @{ config = $ConfigPath })
        exit 10
    }

    $cfg = Get-Content -Raw -Encoding UTF8 -LiteralPath $ConfigPath | ConvertFrom-Json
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
    $recoverScript = Join-Path $scriptDir "recover-chat.mjs"

    New-Item -ItemType Directory -Force -Path $reportsDir | Out-Null
    $lockPath = Join-Path $runtimeDir 'runner.lock'
    try {
        $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
    } catch [System.IO.IOException] {
        Write-Output (Write-ShortJson -Ok:$false -ExitCode 16 -Status "runner_locked" -Extra @{ lock = $lockPath })
        exit 16
    }

    $isRecoverMode = [bool]$RecoverFromReport
    $tsTag = [guid]::NewGuid().ToString('N')
    $reportPath = Join-Path $reportsDir "run_$tsTag.json"
    $metaPath = Join-Path $reportsDir "meta_$tsTag.json"
    $repObj = $null
    $delExit = 0
    $beforeChatIds = @()
    $beforeChatIdsVerified = $false
    $cleanupTargetId = ""

    if ($isRecoverMode) {
        # 先校验本地报告、配套元数据、任务标识与已有成品，再检查浏览器监听（避免 quiet_listener_missing 掩盖本地诊断）。
        if (-not (Test-Path -LiteralPath $RecoverFromReport)) {
            Write-Output (Write-ShortJson -Ok:$false -ExitCode 10 -Status "recover_file_not_found" -Extra @{ stage = "needs_review"; reason = "recover_file_not_found"; can_recover = $false; next_action = "manual_review"; recover = $RecoverFromReport })
            exit 10
        }
        $recRaw = Get-Content -Raw -Encoding UTF8 -LiteralPath $RecoverFromReport | ConvertFrom-Json
        $metaObj = $null
        if ($recRaw.run_id -and $recRaw.report_path) {
            $metaObj = $recRaw
            $metaPath = $RecoverFromReport
            $reportPath = [string]$metaObj.report_path
        } else {
            $repObj = $recRaw
            $reportPath = $RecoverFromReport
            $repLeaf = Split-Path -Leaf $reportPath
            if ($repLeaf -match '^run_([a-f0-9]+)\.json$') {
                $candMeta = Join-Path (Split-Path -Parent $reportPath) ("meta_" + $Matches[1] + ".json")
                if (Test-Path -LiteralPath $candMeta) {
                    $metaObj = Get-Content -Raw -Encoding UTF8 -LiteralPath $candMeta | ConvertFrom-Json
                    $metaPath = $candMeta
                }
            }
        }
        if ($metaObj) {
            $tsTag = [string]$metaObj.run_id
            if (-not $OutFile -and $metaObj.out_file) { $OutFile = [string]$metaObj.out_file }
            if ($metaObj.min_chars -and -not $PSBoundParameters.ContainsKey('MinChars')) { $MinChars = [int]$metaObj.min_chars }
            if ($metaObj.required_section -and -not $PSBoundParameters.ContainsKey('RequiredSection')) { $RequiredSection = @($metaObj.required_section) }
            if ($metaObj.before_chat_ids) { $beforeChatIds = @($metaObj.before_chat_ids) }
            if ($metaObj.PSObject.Properties['before_chat_ids_verified'] -and $metaObj.before_chat_ids_verified -eq $true) {
                $beforeChatIdsVerified = $true
            }
            if ($metaObj.PSObject.Properties['target_id'] -and $metaObj.target_id) {
                $cleanupTargetId = [string]$metaObj.target_id
            }
            if (-not $repObj -and $metaObj.report_path -and (Test-Path -LiteralPath $metaObj.report_path)) {
                try { $repObj = Get-Content -Raw -Encoding UTF8 -LiteralPath $metaObj.report_path | ConvertFrom-Json } catch {}
            }
        }
        if (-not $cleanupTargetId -and $repObj -and $repObj.PSObject.Properties['target_id'] -and $repObj.target_id) {
            $cleanupTargetId = [string]$repObj.target_id
        }
        if (-not $tsTag -or -not $OutFile) {
            Write-Output (Write-ShortJson -Ok:$false -ExitCode 10 -Status "recover_missing_metadata" -Extra @{ stage = "needs_review"; reason = "recover_missing_metadata"; can_recover = $false; next_action = "manual_review"; report_path = $reportPath })
            exit 10
        }
        $chatUrl = if ($repObj -and $repObj.chat_url) { [string]$repObj.chat_url } else { "" }
        if (-not $chatUrl -and $metaObj -and $metaObj.PSObject.Properties['chat_url'] -and $metaObj.chat_url) {
            $chatUrl = [string]$metaObj.chat_url
        }

        . (Join-Path $scriptDir 'quiet-browser.ps1')
        $listenerPid = 0
        try {
            $listenerPid = Get-QuietListener $CdpPort
        } catch {
            Write-Output (Write-ShortJson -Ok:$false -ExitCode 22 -Status "needs_review" -Extra @{ stage = "needs_review"; reason = "quiet_listener_unknown"; can_recover = $false; next_action = "manual_review"; report_path = $reportPath; meta_path = $metaPath })
            exit 22
        }
        if ($listenerPid -gt 0) {
            try {
                $quietPid = Confirm-QuietBrowser $CdpPort $chromeProfile $chromeExe $BrowserMode $proxyHost $ProxyPort
            } catch {
                Write-Output (Write-ShortJson -Ok:$false -ExitCode 22 -Status "needs_review" -Extra @{ stage = "needs_review"; reason = [string]$_.Exception.Message; can_recover = $false; next_action = "manual_review"; report_path = $reportPath; meta_path = $metaPath })
                exit 22
            }
        } else {
            $proxyCheck = Get-GemStatus -ProxyOnly -ProxyHost $proxyHost -ProxyPort $ProxyPort -Port $Port -CdpPort $CdpPort -NgrokUrl $ngrokUrl
            if (-not $proxyCheck.proxy_ok) {
                Write-Output (Write-ShortJson -Ok:$false -ExitCode 22 -Status "needs_review" -Extra @{ stage = "needs_review"; reason = "quiet_proxy_unavailable"; can_recover = $true; next_action = "start_proxy_and_recover"; report_path = $reportPath; meta_path = $metaPath })
                exit 22
            }
            try {
                $quietPid = Start-QuietBrowser $CdpPort $chromeProfile $chromeExe $proxyHost $ProxyPort $BrowserMode
            } catch {
                Write-Output (Write-ShortJson -Ok:$false -ExitCode 22 -Status "needs_review" -Extra @{ stage = "needs_review"; reason = [string]$_.Exception.Message; can_recover = $true; next_action = "close_idle_or_review"; report_path = $reportPath; meta_path = $metaPath })
                exit 22
            }
        }

        if (-not $chatUrl -and $repObj -and $repObj.status -eq 'send_unknown' -and $cleanupTargetId) {
            $matchesTab = @(Invoke-RestMethod "http://127.0.0.1:$CdpPort/json/list" -TimeoutSec 3 | ForEach-Object { $_ } | Where-Object { $_.id -eq $cleanupTargetId })
            if ($matchesTab.Count -ne 1 -or $matchesTab[0].url -notmatch '^https://gemini\.google\.com/app/[a-f0-9]{12,32}([?#].*)?$') {
                Write-Output (Write-ShortJson -Ok:$false -ExitCode 22 -Status 'background_target_pending' -Extra @{ stage = "send_unknown"; reason = "background_target_pending"; can_recover = $true; next_action = "read_only_recover"; report_path = $reportPath; meta_path = $metaPath })
                exit 22
            }
            $chatUrl = $matchesTab[0].url
        }
        if (-not $chatUrl -and $beforeChatIdsVerified) {
            $nowSnap = Get-CdpChatSnapshot -CdpPort $CdpPort
            if (-not $nowSnap.ok) {
                Write-Output (Write-ShortJson -Ok:$false -ExitCode 22 -Status "recover_chat_unverified" -Extra @{ stage = "needs_review"; reason = "recover_chat_unverified"; can_recover = $true; next_action = "read_only_recover"; report_path = $reportPath; meta_path = $metaPath })
                exit 22
            }
            $addedIds = @($nowSnap.ids | Where-Object { $_ -notin $beforeChatIds })
            if ($addedIds.Count -eq 1) {
                $chatUrl = "https://gemini.google.com/app/" + $addedIds[0]
            } else {
                Write-Output (Write-ShortJson -Ok:$false -ExitCode 22 -Status "recover_chat_ambiguous" -Extra @{ stage = "needs_review"; reason = "recover_chat_ambiguous"; added_count = $addedIds.Count; can_recover = $false; next_action = "manual_review"; report_path = $reportPath; meta_path = $metaPath })
                exit 22
            }
        }
        if ($chatUrl -match '^https://gemini\.google\.com/app/[0-9a-f]{12,32}([?#].*)?$' -and (Test-Path -LiteralPath $recoverScript)) {
            $recArgs = @($recoverScript, "$CdpPort", $chatUrl, $tsTag, "--timeout-ms", "25000")
            if ($cleanupTargetId) { $recArgs += @("--target-id", $cleanupTargetId) }
            $ErrorActionPreference = "Continue"
            $recProbeRaw = (& node @recArgs 2>$null) -join "`n"
            $recProbeExit = $LASTEXITCODE
            $ErrorActionPreference = "Stop"
            $recProbeObj = $null
            if ($recProbeRaw -and $recProbeRaw.Trim()) {
                try { $recProbeObj = $recProbeRaw.Trim() | ConvertFrom-Json } catch {}
            }
            if ($recProbeExit -ne 0 -or -not $recProbeObj -or -not $recProbeObj.ok) {
                $rReason = if ($recProbeObj -and $recProbeObj.reason) { [string]$recProbeObj.reason } else { "recover_chat_unverified" }
                $rNext = if ($recProbeObj -and $recProbeObj.next_action) { [string]$recProbeObj.next_action } else { "manual_review" }
                $rCan = if ($recProbeObj -and $recProbeObj.PSObject.Properties['can_recover']) { [bool]$recProbeObj.can_recover } else { $false }
                Write-Output (Write-ShortJson -Ok:$false -ExitCode 22 -Status "needs_review" -Extra @{ stage = "needs_review"; reason = $rReason; can_recover = $rCan; next_action = $rNext; report_path = $reportPath; meta_path = $metaPath })
                exit 22
            }
            if ($recProbeObj.tab_id) { $cleanupTargetId = [string]$recProbeObj.tab_id }
        }
    } else {
        if (-not $Prompt -and $PromptFile) {
            if (-not (Test-Path -LiteralPath $PromptFile)) {
                Write-Output (Write-ShortJson -Ok:$false -ExitCode 10 -Status "prompt_file_not_found" -Extra @{ prompt_file = $PromptFile })
                exit 10
            }
            $Prompt = [System.IO.File]::ReadAllText($PromptFile, [System.Text.Encoding]::UTF8)
        }
        if (-not $Prompt) {
            Write-Output (Write-ShortJson -Ok:$false -ExitCode 10 -Status "missing_prompt")
            exit 10
        }

        $normalizedContextFiles = New-Object System.Collections.Generic.List[string]
        $seenContextFiles = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
        foreach ($cf in $ContextFile) {
            if (-not $cf) { continue }
            $conv = ConvertTo-WorkspaceRelativeContextFile -RootPath $Root -InputPath $cf
            if (-not $conv.ok) {
                Write-Output (Write-ShortJson -Ok:$false -ExitCode 10 -Status "invalid_context_file" -Extra @{ detail = $conv.detail })
                exit 10
            }
            if ($seenContextFiles.Add($conv.relative)) {
                $normalizedContextFiles.Add($conv.relative)
            }
        }

        $st = Get-GemStatus -ProxyHost $proxyHost -ProxyPort $ProxyPort -Port $Port -CdpPort $CdpPort -NgrokUrl $ngrokUrl
        . (Join-Path $scriptDir 'quiet-browser.ps1')
        if (!$st.proxy_ok) {throw 'quiet_proxy_unavailable'}
        $quietPid=Start-QuietBrowser $CdpPort $chromeProfile $chromeExe $proxyHost $ProxyPort $BrowserMode
        $st.cdp_ok=$true

        if ($BackgroundText -and ($ContextFile.Count -or $Attach.Count -or !$OutFile -or $Template)) {throw 'background_inline_only'}
        if (!$BackgroundText) {
            if (-not $st.gateway_ok) {
                $gemOut = Join-Path $runtimeDir "gemlatch-stdout.log"
                $gemErr = Join-Path $runtimeDir "gemlatch-stderr.log"
                $gemArgStr = Format-WinArg -ArgsList @("--root", $Root, "--allowlist", $allowlist, "--key-file", $keyFile, "--host", "127.0.0.1", "--port", "$Port", "--enable-delegate")
                Start-Process -FilePath $gemlatchExe -ArgumentList $gemArgStr -WorkingDirectory $pkgDir -WindowStyle Hidden -RedirectStandardOutput $gemOut -RedirectStandardError $gemErr | Out-Null
            }
            if (-not $st.ngrok_ok) {
                $ngrokOut = Join-Path $runtimeDir "ngrok-stdout.log"
                $ngrokErr = Join-Path $runtimeDir "ngrok-stderr.log"
                $oldHttp = $env:HTTP_PROXY; $oldHttps = $env:HTTPS_PROXY; $oldAll = $env:ALL_PROXY
                try {
                    Remove-Item Env:HTTP_PROXY, Env:HTTPS_PROXY, Env:ALL_PROXY -ErrorAction SilentlyContinue
                    $ngrokArgStr = Format-WinArg -ArgsList @("http", "$Port", "--url", $ngrokUrl, "--config", $ngrokCfg, "--log", "stdout")
                    Start-Process -FilePath $ngrokExe -ArgumentList $ngrokArgStr -WorkingDirectory $pkgDir -WindowStyle Hidden -RedirectStandardOutput $ngrokOut -RedirectStandardError $ngrokErr | Out-Null
                } finally {
                    if ($null -ne $oldHttp) { $env:HTTP_PROXY = $oldHttp }
                    if ($null -ne $oldHttps) { $env:HTTPS_PROXY = $oldHttps }
                    if ($null -ne $oldAll) { $env:ALL_PROXY = $oldAll }
                }
            }
            $delayMs = 250
            $svcWaitEnd = $totalSw.Elapsed.TotalSeconds + [Math]::Min(15, [Math]::Max(3, (Get-RemainingSec -Sw $totalSw -BudgetSec $TimeoutSec) - 25))
            while ($totalSw.Elapsed.TotalSeconds -lt $svcWaitEnd) {
                $st = Get-GemStatus -ProxyHost $proxyHost -ProxyPort $ProxyPort -Port $Port -CdpPort $CdpPort -NgrokUrl $ngrokUrl
                if ($st.gateway_ok -and $st.ngrok_ok -and $st.cdp_ok) { break }
                Start-Sleep -Milliseconds $delayMs
                $delayMs = [Math]::Min(1000, $delayMs * 2)
            }
            if (-not ($st.gateway_ok -and $st.ngrok_ok -and $st.cdp_ok)) {
                Write-Output (Write-ShortJson -Ok:$false -ExitCode 21 -Status "services_not_ready" -Extra @{ status_detail = $st })
                exit 21
            }

            $normRoot = [System.IO.Path]::GetFullPath($Root).TrimEnd('\')
            $normGwRoot = if ($st.root) { [System.IO.Path]::GetFullPath($st.root).TrimEnd('\') } else { "" }
            if ($normGwRoot -ine $normRoot) {
                $ErrorActionPreference = "Continue"
                & $gemlatchExe workspace set $normRoot --port $Port | Out-Null
                $switchExit = $LASTEXITCODE
                $ErrorActionPreference = "Stop"
                $stAfter = Get-GemStatus -ProxyHost $proxyHost -ProxyPort $ProxyPort -Port $Port -CdpPort $CdpPort -NgrokUrl $ngrokUrl
                $normGwAfter = if ($stAfter.root) { [System.IO.Path]::GetFullPath($stAfter.root).TrimEnd('\') } else { "" }
                if ($switchExit -ne 0 -or $normGwAfter -ine $normRoot) {
                    Write-Output (Write-ShortJson -Ok:$false -ExitCode 21 -Status "workspace_mismatch" -Extra @{ expected = $normRoot; actual = $normGwAfter })
                    exit 21
                }
            }
        }
        $remBeforePrep = Get-RemainingSec -Sw $totalSw -BudgetSec $TimeoutSec
        if ($remBeforePrep -lt 30) {
            Write-Output (Write-ShortJson -Ok:$false -ExitCode 124 -Status "budget_exceeded" -Extra @{ stage = "before_prepare"; duration_ms = [int]$totalSw.ElapsedMilliseconds })
            exit 124
        }
        if ((Get-QuietListener $CdpPort) -ne $quietPid) {throw "quiet_owner_changed"}
        $prepBudgetMs = [Math]::Min(35000, [Math]::Max(8000, ($remBeforePrep - 25) * 1000))
        $ErrorActionPreference = "Continue"
        $routeText = if ($WebModel -eq 'auto') { $Prompt.Substring(0, [Math]::Min(1801, $Prompt.Length)) } else { '' }
        $freshArgs = @()
        if ($BackgroundText) { $freshArgs = @("--fresh") }
        $prepRaw = ($routeText | & node $prepareScript $CdpPort --timeout-ms $prepBudgetMs --model $WebModel --inputs $normalizedContextFiles.Count --min-chars $MinChars @freshArgs 2>&1) -join "`n"
        $prepExit = $LASTEXITCODE
        $ErrorActionPreference = "Stop"
        if ($prepExit -ne 0) {
            $shortDetail = if ($prepRaw.Length -gt 280) { $prepRaw.Substring(0, 280) } else { $prepRaw }
            Write-Output (Write-ShortJson -Ok:$false -ExitCode 13 -Status "prepare_web_failed" -Extra @{ detail = $shortDetail })
            exit 13
        }

        $prepared = $prepRaw | ConvertFrom-Json
        if (!$prepared.ok -or $prepared.model -notin @('Neon','Helium','Carbon') -or !$prepared.high_confirmed) {
            Write-Output (Write-ShortJson -Ok:$false -ExitCode 13 -Status "model_unverified")
            exit 13
        }
        $requestedWebModel = $WebModel
        $WebModel = $prepared.model
        $beforeSnap = Get-CdpChatSnapshot -CdpPort $CdpPort
        $beforeChatIds = @($beforeSnap.ids)
        $beforeChatIdsVerified = [bool]$beforeSnap.ok
        if ($prepared.PSObject.Properties['tab_id'] -and $prepared.tab_id) {
            $cleanupTargetId = [string]$prepared.tab_id
        }

        if ($OutFile) {
            $Prompt += "`nReturn the entire Markdown in the final response. End the body with this exact standalone line before any GEMLATCH_DONE sentinel:`nAGY_END: $tsTag"
        }
        $taskSpecFile = Join-Path $reportsDir "prompt_$tsTag.md"
        [System.IO.File]::WriteAllText($taskSpecFile, $Prompt, (New-Object System.Text.UTF8Encoding($false)))

        $metaRecord = [ordered]@{
            requested_model          = $requestedWebModel
            selected_model           = $WebModel
            response_model           = $null
            verification_level       = 'selection_only'
            model_mismatch           = $null
            thinking_level           = 'High'
            run_id                   = $tsTag
            out_file                 = if ($OutFile) { $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutFile) } else { "" }
            min_chars                = $MinChars
            required_section         = @($RequiredSection)
            report_path              = $reportPath
            before_chat_ids          = @($beforeChatIds)
            before_chat_ids_verified = $beforeChatIdsVerified
            target_id                = $cleanupTargetId
            created_at               = (Get-Date).ToString('o')
        }
        [System.IO.File]::WriteAllText($metaPath, ($metaRecord | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))

        $remForDel = Get-RemainingSec -Sw $totalSw -BudgetSec $TimeoutSec
        if ($remForDel -lt 55) {
            Write-Output (Write-ShortJson -Ok:$false -ExitCode 124 -Status "budget_exceeded" -Extra @{ stage = "before_delegate"; duration_ms = [int]$totalSw.ElapsedMilliseconds })
            exit 124
        }
        $delBudgetSec = $remForDel - 25
        $delArgs = [System.Collections.Generic.List[string]]::new()

        if ($BackgroundText) {
            if (!$prepared.created_tab -or !$prepared.tab_id -or (Get-QuietListener $CdpPort) -ne $quietPid) {throw 'background_identity'}
            # 点击前先持久化 submitting 意图；写盘失败绝不发送。
            try {
                $submittingMeta = [ordered]@{}
                foreach ($p in $metaRecord.Keys) { $submittingMeta[$p] = $metaRecord[$p] }
                $submittingMeta['stage'] = 'submitting'
                $submittingMeta['clicked'] = $false
                [IO.File]::WriteAllText($metaPath, ($submittingMeta | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
                $pending = @{ status = 'send_unknown'; stage = 'submitting'; target_id = $prepared.tab_id; run_id = $tsTag } | ConvertTo-Json -Compress
                [IO.File]::WriteAllText($reportPath, $pending, [Text.UTF8Encoding]::new($false))
            } catch {
                Write-Output (Write-ShortJson -Ok:$false -ExitCode 22 -Status 'ledger_write_failed' -Extra @{ stage = 'prepared'; reason = 'ledger_write_failed'; can_recover = $false; next_action = 'fix_disk_and_retry' })
                exit 22
            }
            $ErrorActionPreference = "Continue"
            $raw = (& node (Join-Path $scriptDir 'background-text.mjs') $CdpPort $prepared.tab_id $taskSpecFile ($delBudgetSec*1000) $tsTag 2>$null) -join "`n"
            $bgExit = $LASTEXITCODE
            $ErrorActionPreference = "Stop"
            $bgObj = $null
            if ($raw -and $raw.Trim()) {
                try { $bgObj = ($raw.Trim() -split "`r?`n" | Select-Object -Last 1) | ConvertFrom-Json } catch {}
            }
            if ($bgExit -ne 0 -or -not $bgObj -or ($bgObj.status -ne 'sent')) {
                $bgStage = if ($bgObj -and $bgObj.stage) { [string]$bgObj.stage } else { 'send_unknown' }
                $bgStatus = if ($bgObj -and $bgObj.status) { [string]$bgObj.status } else { 'background_send_unknown' }
                $bgReason = if ($bgObj -and $bgObj.reason) { [string]$bgObj.reason } else { $bgStatus }
                $bgClicked = if ($bgObj -and $bgObj.PSObject.Properties['clicked']) { $bgObj.clicked } else { $null }
                if ($bgClicked -eq $false) {
                    Write-Output (Write-ShortJson -Ok:$false -ExitCode 13 -Status $bgStatus -Extra @{ stage = $bgStage; reason = $bgReason; clicked = $false; can_recover = $false; next_action = 'fix_and_retry'; report_path = $reportPath; meta_path = $metaPath })
                    exit 13
                }
                Write-Output (Write-ShortJson -Ok:$false -ExitCode 22 -Status 'background_send_unknown' -Extra @{ stage = 'send_unknown'; reason = $bgReason; clicked = $true; can_recover = $true; next_action = 'read_only_recover'; report_path = $reportPath; meta_path = $metaPath })
                exit 22
            }
            $repObj = $bgObj
            $chatUrl = [string]$repObj.chat_url
            $delExit = 0
            $submittingMeta['stage'] = if ($repObj.stage) { [string]$repObj.stage } else { 'chat_bound' }
            $submittingMeta['clicked'] = $true
            $submittingMeta['chat_url'] = $chatUrl
            [IO.File]::WriteAllText($metaPath, ($submittingMeta | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
            [IO.File]::WriteAllText($reportPath, ($repObj | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
        } else {
            $delArgs.AddRange([string[]]@("delegate", "--task-file", $taskSpecFile, "--mention", $Mention, "--web-model", $WebModel, "--format", "json", "--port", "$Port", "--cdp-port", "$CdpPort", "--timeout-sec", "$delBudgetSec", "--report-path", $reportPath))
            if ($Template) { $delArgs.AddRange([string[]]@("--template", $Template)) }
            if ($AllowTextSentinel) { $delArgs.Add("--allow-text-sentinel") }
            foreach ($cf in $normalizedContextFiles) { if ($cf) { $delArgs.AddRange([string[]]@("--context-file", $cf)) } }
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

            if (Test-Path -LiteralPath $reportPath) {
                try { $repObj = Get-Content -Raw -Encoding UTF8 -LiteralPath $reportPath | ConvertFrom-Json } catch {}
            }
            if (-not $repObj) {
                $jsonLine = ($delOut | Where-Object { $_ -match '^\s*\{' } | Select-Object -Last 1)
                if ($jsonLine) { try { $repObj = $jsonLine | ConvertFrom-Json } catch {} }
            }
            $chatUrl = if ($repObj -and $repObj.chat_url) { [string]$repObj.chat_url } else { "" }
        }
    }

    $partial = $null
    $verified = $false
    $outChars = 0
    $absOutFile = ''
    $reason = 'delegate_failed'
    $stage = 'needs_review'
    $extractExit = $null
    $extractReason = ''
    $extractElapsedMs = 0
    $lastProgressMs = $null
    $canRecover = $false
    $nextAction = 'manual_review'
    $extSignals = $null
    $chatCleaned = $false
    $cleanupMs = 0
    $cleanupSkippedReason = ''
    $cleanupReason = ''
    $readyObservedAt = $null
    $readyToExtractMs = $null
    $verifiedAt = $null
    $detailReason = ''
    $lastConfirmedStage = 'accepted'
    $firstTextMs = $null
    $lastTextMs = $null
    $effectiveBudgets = $null
    $forbidRedispatch = $false
    $method = 'none'
    $exitCode = $delExit
    $isNewChat = $false

    if ($delExit -eq 0 -or $isRecoverMode) {
        $exitCode = 22
        $reason = 'missing_receipt'
        $stage = 'needs_review'
        $receiptValid = if ($isRecoverMode) { [bool]$chatUrl } elseif ($BackgroundText) { [bool]($chatUrl -and $repObj.status -eq 'sent') } else { [bool]($repObj -and $repObj.task_id -and $repObj.status -eq 'completed') }
        if ($receiptValid) {
            if (-not $OutFile) {
                $verified = $true
                $method = 'report'
                $stage = 'verified'
                $nextAction = 'none'
            } elseif ($chatUrl -match '^https://gemini\.google\.com/app/([0-9a-f]{12,32})([?#].*)?$') {
                $chatHexId = $Matches[1].ToLowerInvariant()
                if ($beforeChatIdsVerified) {
                    $isNewChat = ($chatHexId -notin $beforeChatIds)
                } else {
                    $isNewChat = $false
                    $cleanupSkippedReason = 'unverified_chat_ownership'
                }
                $absOutFile = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutFile)
                $outDir = Split-Path -Parent $absOutFile
                if ($outDir) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
                $partial = "$absOutFile.$tsTag.partial"
                $reason = 'extract_failed'

                $remForExt = Get-RemainingSec -Sw $totalSw -BudgetSec $TimeoutSec
                $extBudgetMs = if ($isRecoverMode) { [Math]::Min(180000, [Math]::Max(15000, $remForExt * 1000)) } else { [Math]::Min(240000, [Math]::Max(0, ($remForExt + 10) * 1000)) }
                if ($extBudgetMs -lt 5000) {
                    $reason = 'extract_budget_exhausted'
                    $extractReason = 'extract_budget_exhausted'
                    $stage = 'generating'
                    $canRecover = $true
                    $nextAction = 'read_only_recover'
                } else {
                    $extErrFile = [IO.Path]::GetTempFileName()
                    $extRaw = ''
                    $extExit = 0
                    $extNoProgressMs = if ($NoProgressMs -gt 0) { [Math]::Min($extBudgetMs, [Math]::Max(3000, $NoProgressMs)) } else { [Math]::Min(90000, [Math]::Max(15000, [int]($extBudgetMs * 0.6))) }
                    $extArgs = @($extractScript, $partial, $chatUrl, $CdpPort, $tsTag, '--wait-done', '--timeout-ms', $extBudgetMs, '--no-progress-ms', $extNoProgressMs)
                    if ($FirstTextTimeoutMs -gt 0) {
                        $extArgs += @('--first-text-ms', [Math]::Min($extBudgetMs, [Math]::Max(3000, $FirstTextTimeoutMs)))
                    }
                    if ($StallTimeoutMs -gt 0) {
                        $extArgs += @('--stall-ms', [Math]::Min($extBudgetMs, [Math]::Max(3000, $StallTimeoutMs)))
                    }
                    if ($cleanupTargetId) {
                        $extArgs += @('--target-id', $cleanupTargetId)
                    }
                    try {
                        $ErrorActionPreference = "Continue"
                        $extRaw = (& node @extArgs 2>$extErrFile) -join "`n"
                        $extExit = $LASTEXITCODE
                    } finally {
                        $ErrorActionPreference = "Stop"
                        if (Test-Path -LiteralPath $extErrFile) {
                            Remove-Item -LiteralPath $extErrFile -Force -ErrorAction SilentlyContinue
                        }
                    }
                    $extractExit = [int]$extExit
                    $extObj = $null
                    $extTrim = if ($extRaw) { $extRaw.Trim() } else { '' }
                    if ($extTrim) {
                        $lastExtLine = ($extTrim -split "`r?`n" | Select-Object -Last 1).Trim()
                        if ($lastExtLine.StartsWith('{') -and $lastExtLine.EndsWith('}')) {
                            try { $extObj = $lastExtLine | ConvertFrom-Json } catch { $extObj = $null }
                        }
                        if ($null -eq $extObj) {
                            $extractReason = 'extractor_protocol_error'
                            $reason = 'extractor_protocol_error'
                            $canRecover = $true
                            $nextAction = 'read_only_recover'
                        } else {
                            if ($extObj.PSObject.Properties['reason'] -and $extObj.reason) { $extractReason = [string]$extObj.reason }
                            if ($extObj.PSObject.Properties['detail_reason'] -and $extObj.detail_reason) { $detailReason = [string]$extObj.detail_reason }
                            if ($extObj.PSObject.Properties['stage'] -and $extObj.stage) { $stage = [string]$extObj.stage }
                            if ($extObj.PSObject.Properties['last_confirmed_stage'] -and $extObj.last_confirmed_stage) { $lastConfirmedStage = [string]$extObj.last_confirmed_stage }
                            if ($extObj.PSObject.Properties['elapsed_ms'] -and $null -ne $extObj.elapsed_ms) { $extractElapsedMs = [int]$extObj.elapsed_ms }
                            if ($extObj.PSObject.Properties['last_progress_ms'] -and $null -ne $extObj.last_progress_ms) { $lastProgressMs = [int]$extObj.last_progress_ms }
                            if ($extObj.PSObject.Properties['first_text_ms']) { $firstTextMs = $extObj.first_text_ms }
                            if ($extObj.PSObject.Properties['last_text_ms']) { $lastTextMs = $extObj.last_text_ms }
                            if ($extObj.PSObject.Properties['effective_budgets'] -and $extObj.effective_budgets) { $effectiveBudgets = $extObj.effective_budgets }
                            if ($extObj.PSObject.Properties['ready_observed_at'] -and $extObj.ready_observed_at) { $readyObservedAt = [string]$extObj.ready_observed_at }
                            if ($extObj.PSObject.Properties['ready_to_extract_ms'] -and $null -ne $extObj.ready_to_extract_ms) { $readyToExtractMs = [int]$extObj.ready_to_extract_ms }
                            if ($extObj.PSObject.Properties['can_recover']) { $canRecover = [bool]$extObj.can_recover }
                            if ($extObj.PSObject.Properties['forbid_redispatch']) { $forbidRedispatch = [bool]$extObj.forbid_redispatch }
                            if ($extObj.PSObject.Properties['next_action'] -and $extObj.next_action) { $nextAction = [string]$extObj.next_action }
                            if ($extObj.PSObject.Properties['signals'] -and $extObj.signals) { $extSignals = $extObj.signals }
                        }
                    } elseif ($extExit -ne 0) {
                        $extractReason = 'extractor_empty_output'
                        $canRecover = $true
                        $nextAction = 'read_only_recover'
                    }

                    if ($extExit -eq 0 -and (Test-Path -LiteralPath $partial -PathType Leaf)) {
                        $body = [IO.File]::ReadAllText($partial, [System.Text.Encoding]::UTF8)
                        $outChars = $body.Trim().Length
                        $missing = @($RequiredSection | Where-Object { -not $body.Contains($_) })
                        $reason = 'incomplete_document'
                        $stage = 'extracted'
                        $canRecover = $false
                        $nextAction = 'manual_review'
                        if ($outChars -ge $MinChars -and $missing.Count -eq 0 -and ($body -notmatch '\[summary truncated\]')) {
                            if ([IO.File]::Exists($absOutFile)) {
                                [IO.File]::Replace($partial, $absOutFile, "$partial.bak")
                            } else {
                                [IO.File]::Move($partial, $absOutFile)
                            }
                            $verified = $true
                            $method = 'clipboard_hook'
                            $stage = 'verified'
                            $nextAction = 'none'
                        }
                    } elseif ($extractReason) {
                        $reason = $extractReason
                    }
                }
            } else {
                $reason = 'invalid_chat_url'
                $extractReason = 'invalid_chat_url'
                $canRecover = $false
                $nextAction = 'manual_review'
            }
        }
    }

    if ($verified) {
        $exitCode = 0
        $reason = 'completed'
        $stage = 'verified'
        $verifiedAt = (Get-Date).ToUniversalTime().ToString('o')
        if ($isRecoverMode) {
            # 恢复流程始终保留原会话。
            $chatCleaned = $false
            $cleanupSkippedReason = 'recover_preserve_chat'
            $cleanupReason = 'recover_preserve_chat'
        } elseif ($OutFile -and (-not $KeepChat)) {
            if ($isNewChat -and $beforeChatIdsVerified) {
                $skipCleanup = $false
                if (-not $CleanupDryRun -and $CleanupDelaySec -gt 0) {
                    $remForClean = Get-RemainingSec -Sw $totalSw -BudgetSec $TimeoutSec
                    if ($remForClean -lt ($CleanupDelaySec + 5)) {
                        $cleanupSkippedReason = 'cleanup_delay_budget_exhausted'
                        $cleanupReason = 'cleanup_delay_budget_exhausted'
                        $skipCleanup = $true
                    } else {
                        Start-Sleep -Seconds $CleanupDelaySec
                    }
                }
                if (-not $skipCleanup) {
                    $sw = [Diagnostics.Stopwatch]::StartNew()
                    $ErrorActionPreference = "Continue"
                    $cleanArgs = @($cleanupScript, $chatUrl, $CdpPort)
                    if ($cleanupTargetId) {
                        $cleanArgs += @('--target-id', $cleanupTargetId)
                    }
                    if ($CleanupDryRun) {
                        $cleanArgs += '--dry-run'
                    }
                    $cleanRaw = (& node @cleanArgs 2>&1) -join "`n"
                    $cleanRc = $LASTEXITCODE
                    $ErrorActionPreference = "Stop"
                    $cleanupMs = [int]$sw.ElapsedMilliseconds
                    $cleanParsed = $null
                    if ($cleanRaw -and $cleanRaw.Trim()) {
                        $cleanLast = ($cleanRaw.Trim() -split "`r?`n" | Select-Object -Last 1).Trim()
                        if ($cleanLast.StartsWith('{') -and $cleanLast.EndsWith('}')) {
                            try { $cleanParsed = $cleanLast | ConvertFrom-Json } catch { $cleanParsed = $null }
                        }
                    }
                    if ($CleanupDryRun) {
                        $chatCleaned = $false
                        $cleanupSkippedReason = 'dry_run'
                        $cleanupReason = if ($cleanParsed -and $cleanParsed.reason) { [string]$cleanParsed.reason } else { 'dry_run' }
                    } else {
                        $chatCleaned = ($cleanRc -eq 0)
                        $cleanupReason = if ($chatCleaned) { 'ok' } elseif ($cleanParsed -and $cleanParsed.reason) { [string]$cleanParsed.reason } else { "cleanup_exit_$cleanRc" }
                    }
                }
            } elseif (-not $beforeChatIdsVerified) {
                $cleanupSkippedReason = 'unverified_chat_ownership'
                $cleanupReason = 'unverified_chat_ownership'
            } elseif (-not $cleanupSkippedReason) {
                $cleanupSkippedReason = 'existing_chat_preserved'
                $cleanupReason = 'existing_chat_preserved'
            }
        }
    }

    $resultObj = [ordered]@{
        ok                       = $verified
        exit_code                = $exitCode
        delegate_exit            = $delExit
        status                   = $reason
        stage                    = $stage
        last_confirmed_stage     = $lastConfirmedStage
        reason                   = if ($extractReason -and -not $verified) { $extractReason } else { $reason }
        detail_reason            = $detailReason
        extract_exit             = $extractExit
        extract_reason           = $extractReason
        elapsed_ms               = if ($extractElapsedMs -gt 0) { $extractElapsedMs } else { [int]$totalSw.ElapsedMilliseconds }
        last_progress_ms         = $lastProgressMs
        first_text_ms            = $firstTextMs
        last_text_ms             = $lastTextMs
        effective_budgets        = $effectiveBudgets
        ready_observed_at        = $readyObservedAt
        ready_to_extract_ms      = $readyToExtractMs
        verified_at              = $verifiedAt
        can_recover              = $canRecover
        forbid_redispatch        = $forbidRedispatch
        next_action              = $nextAction
        signals                  = $extSignals
        out_file                 = $absOutFile
        out_chars                = $outChars
        extract_method           = $method
        is_new_chat              = $isNewChat
        before_chat_ids_verified = [bool]$beforeChatIdsVerified
        chat_cleaned             = $chatCleaned
        cleanup_skipped_reason   = $cleanupSkippedReason
        cleanup_reason           = $cleanupReason
        cleanup_ms               = $cleanupMs
        meta_path     = $metaPath
        report_path   = $reportPath
        duration_ms   = [int]$totalSw.ElapsedMilliseconds
        delegate_ms   = if ($repObj -and $null -ne $repObj.duration_ms) { [int]$repObj.duration_ms } else { 0 }
        partial       = if ((-not $verified) -and $partial -and [IO.File]::Exists($partial)) { $partial } else { '' }
    }
    $resultObj | ConvertTo-Json -Compress
    exit $exitCode
} catch {
    $errMsg = [string]$_.Exception.Message
    if ($errMsg.Length -gt 280) { $errMsg = $errMsg.Substring(0, 280) }
    Write-Output (Write-ShortJson -Ok:$false -ExitCode 99 -Status "runner_exception" -Extra @{ detail = $errMsg; duration_ms = [int]$totalSw.ElapsedMilliseconds })
    exit 99
} finally {
    if ($lock) {
        try { $lock.Dispose() } catch {}
    }
}
