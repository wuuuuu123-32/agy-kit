[CmdletBinding(PositionalBinding=$false)]
param(
    [string]$ConfigPath = "",
    [string]$Root = "",
    [string]$BatchFile = "",
    [string]$Resume = "",
    [ValidateRange(0,2)][int]$MaxParallel = 0,
    [string]$WebModel = "",
    [string]$Mention = "",
    [switch]$StopOnError,
    [switch]$NoStopOnError,
    [int]$Port = 0,
    [int]$CdpPort = 0,
    [int]$ProxyPort = 0,
    [string]$ReportPath = "",
    [switch]$SkipServiceEnsure
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

function Write-SwarmJson {
    param([bool]$Ok, [int]$ExitCode, [string]$Status, [hashtable]$Extra = @{})
    $obj = [ordered]@{
        ok        = $Ok
        exit_code = $ExitCode
        status    = $Status
    }
    foreach ($k in $Extra.Keys) {
        $obj[$k] = $Extra[$k]
    }
    $obj | ConvertTo-Json -Compress -Depth 8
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

function Test-SemverAtLeast {
    param([string]$Actual, [string]$Required)
    if (-not $Actual) { return $false }
    if ($Actual -notmatch '(\d+)\.(\d+)\.(\d+)') { return $false }
    $aMaj = [int]$Matches[1]; $aMin = [int]$Matches[2]; $aPat = [int]$Matches[3]
    if ($Required -notmatch '(\d+)\.(\d+)\.(\d+)') { return $false }
    $rMaj = [int]$Matches[1]; $rMin = [int]$Matches[2]; $rPat = [int]$Matches[3]
    if ($aMaj -ne $rMaj) { return ($aMaj -gt $rMaj) }
    if ($aMin -ne $rMin) { return ($aMin -gt $rMin) }
    return ($aPat -ge $rPat)
}

function Get-SwarmStatus {
    param([switch]$ProxyOnly, [string]$ProxyHost, [int]$ProxyPort, [int]$Port, [int]$CdpPort, [string]$NgrokUrl, [string]$TunnelsUrl = "http://127.0.0.1:4040/api/tunnels", [string]$HealthUrl = "")
    $proxyOk = $false; $gwOk = $false; $gwReason = "not_running"; $gwRoot = ""; $gwVer = ""; $gwTools = 0; $gwDelegate = $false
    $gwCapMode = "unknown"; $gwMissing = @(); $gwHasCodeCtx = $false; $gwWebLead = $false; $gwCapable = $false
    $ngrokOk = $false; $ngrokReason = "not_running"; $cdpOk = $false
    try {
        $tcp = New-Object System.Net.Sockets.TcpClient
        $ar = $tcp.BeginConnect($ProxyHost, $ProxyPort, $null, $null)
        if ($ar.AsyncWaitHandle.WaitOne(500, $false)) { $tcp.EndConnect($ar); $proxyOk = $true }
        $tcp.Close()
    } catch {}
    if ($ProxyOnly) { return @{ proxy_ok = $proxyOk } }
    try {
        $effHealthUrl = if ($HealthUrl) { $HealthUrl } else { "http://127.0.0.1:$Port/health" }
        $h = Invoke-RestMethod $effHealthUrl -TimeoutSec 2
        if ($h -and $h.status -eq "ok") {
            $gwOk = $true
            $gwRoot = if ($h.root) { [string]$h.root } else { "" }
            $gwVer = if ($h.version) { [string]$h.version } else { "" }
            $gwTools = if ($null -ne $h.tools) { [int]$h.tools } else { 0 }
            $gwDelegate = [bool]$h.delegate
            $gwWebLead = [bool]$h.web_lead
            $hasNames = ($null -ne $h.PSObject.Properties['tool_names']) -and ($h.tool_names -is [System.Collections.IEnumerable]) -and -not ($h.tool_names -is [string])
            if ($hasNames) {
                $gwCapMode = "tool_names"
                $nameSet = @($h.tool_names | ForEach-Object { [string]$_ })
                $reqTools = @('workspace_snapshot','code_outline','code_search','code_context','batch_read','safe_patch','git_diff','scoped_exec','rollback_last','get_pending_task','report_task_done')
                $gwMissing = @($reqTools | Where-Object { $nameSet -notcontains $_ })
                $gwHasCodeCtx = ($nameSet -contains 'code_context')
                $semverOk = (Test-SemverAtLeast -Actual $gwVer -Required "0.7.2")
                if (-not $gwDelegate) {
                    $gwReason = "gateway_mismatch"; $gwCapable = $false
                } elseif ($gwMissing.Count -gt 0) {
                    $gwReason = "capability_missing"; $gwCapable = $false
                } elseif (-not $semverOk) {
                    $gwReason = "gateway_mismatch"; $gwCapable = $false
                } else {
                    $gwReason = "ok"; $gwCapable = $true
                }
            } else {
                $gwCapMode = "legacy_count_only"
                $gwHasCodeCtx = $false
                $gwMissing = @()
                $gwCapable = ((Test-SemverAtLeast -Actual $gwVer -Required "0.7.2") -and $gwDelegate -and ($gwTools -ge 14))
                $gwReason = if ($gwDelegate) { "ok" } else { "gateway_mismatch" }
            }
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
    return [PSCustomObject]@{
        proxy_ok                 = $proxyOk
        gateway_ok               = $gwOk
        gateway_reason           = $gwReason
        gateway_delegate         = $gwDelegate
        gateway_version          = $gwVer
        gateway_tools            = $gwTools
        gateway_capable          = $gwCapable
        gateway_capability_mode  = $gwCapMode
        gateway_has_code_context = $gwHasCodeCtx
        gateway_missing_tools    = $gwMissing
        gateway_web_lead         = $gwWebLead
        ngrok_ok                 = $ngrokOk
        ngrok_reason             = $ngrokReason
        cdp_ok                   = $cdpOk
        root                     = $gwRoot
    }
}

function Test-SwarmManifest {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return @{ ok = $false; detail = "manifest file not found" }
    }
    try {
        $rawText = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
        $m = $rawText | ConvertFrom-Json
    } catch {
        return @{ ok = $false; detail = "invalid JSON manifest" }
    }
    if ($null -eq $m -or $null -eq $m.tasks) {
        return @{ ok = $false; detail = "missing tasks array" }
    }
    if ($null -ne $m.defaults) {
        $keys = @($m.defaults.PSObject.Properties.Name)
        if ($keys.Count -ne 1 -or $keys[0] -cne 'web_model' -or !($m.defaults.web_model -is [string]) -or $m.defaults.web_model -cnotin @('Helium','Neon','Carbon')) {
            return @{ ok = $false; detail = "invalid defaults" }
        }
    }
    $tasks = @($m.tasks)
    if ($tasks.Count -lt 1 -or $tasks.Count -gt 8) {
        return @{ ok = $false; detail = "tasks count must be between 1 and 8" }
    }
    $mParallel = 1
    if ($null -ne $m.max_parallel) {
        try { $mParallel = [int]$m.max_parallel } catch { return @{ ok = $false; detail = "invalid max_parallel" } }
        if ($mParallel -notin @(1, 2) -or ([string]$m.max_parallel -ne "$mParallel")) {
            return @{ ok = $false; detail = "max_parallel must be 1 or 2" }
        }
    }
    $stopOnErr = $true
    if ($null -ne $m.stop_on_error) {
        $stopOnErr = [bool]$m.stop_on_error
    }

    $allowedKeys = @('id', 'prompt', 'depends_on', 'exclusive_group', 'access', 'template', 'mode', 'context_files')
    $forbiddenKeys = @('attach', 'attach_any', 'acceptance', 'workspace', 'base_ref', 'export_patch_only')
    $seenIds = New-Object 'System.Collections.Generic.HashSet[string]'
    $idPattern = '^[a-zA-Z][a-zA-Z0-9_-]{0,39}$'

    foreach ($t in $tasks) {
        if ($null -eq $t) { return @{ ok = $false; detail = "null task item" } }
        $propNames = @($t.PSObject.Properties | ForEach-Object { $_.Name })
        foreach ($pn in $propNames) {
            if ($forbiddenKeys -contains $pn -or ($allowedKeys -notcontains $pn)) {
                return @{ ok = $false; detail = "unsupported or write field: $pn" }
            }
        }
        $tid = if ($null -ne $t.id) { [string]$t.id } else { "" }
        if ($tid -notmatch $idPattern -or (-not $seenIds.Add($tid))) {
            return @{ ok = $false; detail = "invalid or duplicate task id: $tid" }
        }
        if (-not ($t.prompt -is [string]) -or [string]::IsNullOrWhiteSpace([string]$t.prompt)) {
            return @{ ok = $false; detail = "empty prompt on task $tid" }
        }
        if ([string]$t.access -ne 'read_only') {
            return @{ ok = $false; detail = "access must be read_only on task $tid" }
        }
        if ([string]$t.template -notin @('review', 'recon')) {
            return @{ ok = $false; detail = "template must be review or recon on task $tid" }
        }
        if ([string]$t.mode -ne 'new') {
            return @{ ok = $false; detail = "mode must be new on task $tid" }
        }
        if ($null -ne $t.exclusive_group) {
            $eg = [string]$t.exclusive_group
            if ($eg -notmatch $idPattern) {
                return @{ ok = $false; detail = "invalid exclusive_group on task $tid" }
            }
        }
        if ($null -ne $t.depends_on) {
            if (-not ($t.depends_on -is [System.Collections.IEnumerable]) -or ($t.depends_on -is [string])) {
                return @{ ok = $false; detail = "depends_on must be an array on task $tid" }
            }
            $seenDeps = New-Object 'System.Collections.Generic.HashSet[string]'
            foreach ($dep in @($t.depends_on)) {
                $depStr = [string]$dep
                if ($depStr -eq $tid -or (-not $seenDeps.Add($depStr)) -or (-not $seenIds.Contains($depStr))) {
                    # Note: $seenIds already contains $tid, checked above, so check depStr != tid and in earlier ids
                    return @{ ok = $false; detail = "invalid dependency '$depStr' on task $tid" }
                }
            }
        }
        if ($null -ne $t.context_files) {
            if (-not ($t.context_files -is [System.Collections.IEnumerable]) -or ($t.context_files -is [string])) {
                return @{ ok = $false; detail = "context_files must be an array on task $tid" }
            }
            $cfList = @($t.context_files)
            if ($cfList.Count -gt 16) {
                return @{ ok = $false; detail = "too many context_files on task $tid" }
            }
            $seenFiles = New-Object 'System.Collections.Generic.HashSet[string]'
            foreach ($cf in $cfList) {
                if (-not ($cf -is [string]) -or [string]::IsNullOrWhiteSpace($cf)) {
                    return @{ ok = $false; detail = "invalid context_files item on task $tid" }
                }
                if ($cf.StartsWith('/') -or $cf.StartsWith('\') -or ($cf -match '^[a-zA-Z]:') -or ($cf -match '(^|[\\/])\.\.([\\/]|$)') -or ($cf -match '[\x00-\x1f]')) {
                    return @{ ok = $false; detail = "unsafe context_files path '$cf' on task $tid" }
                }
                if (-not $seenFiles.Add($cf)) {
                    return @{ ok = $false; detail = "duplicate context_files '$cf' on task $tid" }
                }
            }
        }
    }

    return @{
        ok            = $true
        task_count    = $tasks.Count
        max_parallel  = $mParallel
        stop_on_error = $stopOnErr
    }
}

$totalSw = [System.Diagnostics.Stopwatch]::StartNew()
$lock = $null
$gemlatchExe = ""
$origGwRoot = ""
$rootSwitched = $false
$targetRootNorm = ""

try {
    if (($BatchFile -and $Resume) -or (-not $BatchFile -and -not $Resume)) {
        Write-Output (Write-SwarmJson -Ok:$false -ExitCode 10 -Status "invalid_args" -Extra @{ detail = "Specify either -BatchFile or -Resume (exactly one)." })
        exit 10
    }
    if ($StopOnError -and $NoStopOnError) {
        Write-Output (Write-SwarmJson -Ok:$false -ExitCode 10 -Status "invalid_args" -Extra @{ detail = "Specify at most one of -StopOnError and -NoStopOnError." })
        exit 10
    }
    if ($Resume -and ($Resume -notmatch '^[a-zA-Z0-9_-]{4,80}$')) {
        Write-Output (Write-SwarmJson -Ok:$false -ExitCode 10 -Status "invalid_args" -Extra @{ detail = "Invalid batch id format for -Resume." })
        exit 10
    }

    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    if (-not $ConfigPath) {
        if ($env:AGY_GEMLATCH_CONFIG) { $ConfigPath = $env:AGY_GEMLATCH_CONFIG }
        else { $ConfigPath = Join-Path $scriptDir "config.json" }
    }
    if (-not (Test-Path -LiteralPath $ConfigPath)) {
        Write-Output (Write-SwarmJson -Ok:$false -ExitCode 10 -Status "missing_config" -Extra @{ config = $ConfigPath })
        exit 10
    }

    $cfg = ([System.IO.File]::ReadAllText($ConfigPath, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)) | ConvertFrom-Json
    if ($Port -le 0) { $Port = if ($cfg.gatewayPort) { [int]$cfg.gatewayPort } else { 3006 } }
    if ($CdpPort -le 0) { $CdpPort = if ($cfg.cdpPort) { [int]$cfg.cdpPort } else { 9222 } }
    if ($ProxyPort -le 0) { $ProxyPort = if ($cfg.proxyPort) { [int]$cfg.proxyPort } else { 7897 } }
    $proxyHost = if ($cfg.proxyHost) { [string]$cfg.proxyHost } else { "127.0.0.1" }
    if (-not $Root) { $Root = if ($cfg.defaultRoot) { [string]$cfg.defaultRoot } else { (Get-Location).Path } }
    if (-not $Mention) { $Mention = if ($cfg.mention) { [string]$cfg.mention } else { "Gemlatch" } }

    $gemlatchExe = [string]$cfg.gemlatchExe
    $ngrokExe = if ($cfg.ngrokExe) { [string]$cfg.ngrokExe } else { "" }
    $pkgDir = Split-Path -Parent $gemlatchExe
    $runtimeDir = Split-Path -Parent ([string]$cfg.keyFile)
    $reportsDir = Join-Path $runtimeDir "reports"
    $allowlist = [string]$cfg.allowlist
    $keyFile = [string]$cfg.keyFile
    $ngrokCfg = if ($cfg.ngrokConfig) { [string]$cfg.ngrokConfig } else { "" }
    $ngrokUrl = if ($cfg.ngrokUrl) { [string]$cfg.ngrokUrl } else { "" }
    $proxyExe = if ($cfg.proxyExe) { [string]$cfg.proxyExe } else { "" }
    $chromeExe = if ($cfg.chromeExe) { [string]$cfg.chromeExe } else { "C:\Program Files\Google\Chrome\Application\chrome.exe" }
    $chromeProfile = if ($cfg.chromeProfileDir) { [string]$cfg.chromeProfileDir } else { Join-Path $env:LOCALAPPDATA "gemlatch-chrome-profile" }

    if (-not $gemlatchExe -or (-not (Test-Path -LiteralPath $gemlatchExe))) {
        Write-Output (Write-SwarmJson -Ok:$false -ExitCode 10 -Status "missing_gemlatch_exe" -Extra @{ exe = $gemlatchExe })
        exit 10
    }

    New-Item -ItemType Directory -Force -Path $reportsDir | Out-Null
    $lockPath = Join-Path $runtimeDir 'runner.lock'
    try {
        $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
    } catch [System.IO.IOException] {
        Write-Output (Write-SwarmJson -Ok:$false -ExitCode 16 -Status "runner_locked" -Extra @{ lock = $lockPath })
        exit 16
    }

    $manifestCheck = $null
    if ($BatchFile) {
        $manifestCheck = Test-SwarmManifest -Path $BatchFile
        if (-not $manifestCheck.ok) {
            Write-Output (Write-SwarmJson -Ok:$false -ExitCode 10 -Status "invalid_manifest" -Extra @{ detail = $manifestCheck.detail })
            exit 10
        }
    } else {
        $batchCkpt = Join-Path (Join-Path (Join-Path (Join-Path $pkgDir ".runtime") "$Port") "batches") "$Resume.json"
        $ckptStatus = ""
        if (Test-Path -LiteralPath $batchCkpt -PathType Leaf) {
            try {
                $ck = ([System.IO.File]::ReadAllText($batchCkpt, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)) | ConvertFrom-Json
                if ($ck -and $ck.status) { $ckptStatus = [string]$ck.status }
            } catch {}
        } else {
            $ErrorActionPreference = "Continue"
            $bsOut = (& $gemlatchExe task batch-status $Resume --port $Port 2>&1)
            $bsExit = $LASTEXITCODE
            $ErrorActionPreference = "Stop"
            if ($bsExit -eq 0 -and $bsOut) {
                $bsLine = ($bsOut | Where-Object { $_ -match '^\s*\{' } | Select-Object -Last 1)
                if ($bsLine) {
                    try {
                        $bsObj = $bsLine | ConvertFrom-Json
                        if ($bsObj -and $bsObj.status) { $ckptStatus = [string]$bsObj.status }
                    } catch {}
                }
            }
        }
        if ($ckptStatus -eq 'cancelled' -or $ckptStatus -eq 'canceled') {
            Write-Output (Write-SwarmJson -Ok:$false -ExitCode 11 -Status "batch_cancelled_no_resume" -Extra @{ batch_id = $Resume })
            exit 11
        }
        if ($ckptStatus -eq 'completed') {
            Write-Output (Write-SwarmJson -Ok:$false -ExitCode 11 -Status "batch_already_completed" -Extra @{ batch_id = $Resume })
            exit 11
        }
    }

    $st = Get-SwarmStatus -ProxyHost $proxyHost -ProxyPort $ProxyPort -Port $Port -CdpPort $CdpPort -NgrokUrl $ngrokUrl
    if (!$SkipServiceEnsure) {
        . (Join-Path $scriptDir 'quiet-browser.ps1')
        if (!$st.proxy_ok) {throw 'quiet_proxy_unavailable'}
        $quietPid=Start-QuietBrowser $CdpPort $chromeProfile $chromeExe $proxyHost $ProxyPort
        $st.cdp_ok=$true
    }
    if ($st.gateway_ok) {
        if (-not $st.gateway_capable) {
            Write-Output (Write-SwarmJson -Ok:$false -ExitCode 21 -Status "gateway_version_mismatch" -Extra @{
                version          = $st.gateway_version
                tools            = $st.gateway_tools
                delegate         = $st.gateway_delegate
                capability_mode  = $st.gateway_capability_mode
                missing_tools    = @($st.gateway_missing_tools)
                required_version = "0.7.2"
                required_tools   = 14
            })
            exit 21
        }
    } elseif ($SkipServiceEnsure) {
        Write-Output (Write-SwarmJson -Ok:$false -ExitCode 21 -Status "services_not_ready" -Extra @{ status_detail = $st })
        exit 21
    } else {
        $gemOut = Join-Path $runtimeDir "gemlatch-stdout.log"
        $gemErr = Join-Path $runtimeDir "gemlatch-stderr.log"
        $gemArgStr = Format-WinArg -ArgsList @("--root", $Root, "--allowlist", $allowlist, "--key-file", $keyFile, "--host", "127.0.0.1", "--port", "$Port", "--enable-delegate")
        Start-Process -FilePath $gemlatchExe -ArgumentList $gemArgStr -WorkingDirectory $pkgDir -WindowStyle Hidden -RedirectStandardOutput $gemOut -RedirectStandardError $gemErr | Out-Null

        if (-not $st.ngrok_ok -and $ngrokExe -and $ngrokUrl -and $ngrokCfg) {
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
        $svcWaitEnd = $totalSw.Elapsed.TotalSeconds + 20
        while ($totalSw.Elapsed.TotalSeconds -lt $svcWaitEnd) {
            $st = Get-SwarmStatus -ProxyHost $proxyHost -ProxyPort $ProxyPort -Port $Port -CdpPort $CdpPort -NgrokUrl $ngrokUrl
            if ($st.gateway_ok -and $st.ngrok_ok -and $st.cdp_ok) { break }
            Start-Sleep -Milliseconds $delayMs
            $delayMs = [Math]::Min(1000, $delayMs * 2)
        }
        if ($st.gateway_ok -and (-not $st.gateway_capable)) {
            Write-Output (Write-SwarmJson -Ok:$false -ExitCode 21 -Status "gateway_version_mismatch" -Extra @{
                version          = $st.gateway_version
                tools            = $st.gateway_tools
                delegate         = $st.gateway_delegate
                capability_mode  = $st.gateway_capability_mode
                missing_tools    = @($st.gateway_missing_tools)
                required_version = "0.7.2"
                required_tools   = 14
            })
            exit 21
        }
        if (-not ($st.gateway_ok -and $st.ngrok_ok -and $st.cdp_ok)) {
            Write-Output (Write-SwarmJson -Ok:$false -ExitCode 21 -Status "services_not_ready" -Extra @{ status_detail = $st })
            exit 21
        }
    }

    if (-not $SkipServiceEnsure -and (-not ($st.ngrok_ok -and $st.cdp_ok -and $st.proxy_ok))) {
        Write-Output (Write-SwarmJson -Ok:$false -ExitCode 21 -Status "services_not_ready" -Extra @{ status_detail = $st })
        exit 21
    }

    $targetRootNorm = [System.IO.Path]::GetFullPath($Root).TrimEnd('\')
    $origGwRoot = if ($st.root) { [System.IO.Path]::GetFullPath($st.root).TrimEnd('\') } else { "" }
    if ($origGwRoot -ine $targetRootNorm) {
        $ErrorActionPreference = "Continue"
        & $gemlatchExe workspace set $targetRootNorm --port $Port | Out-Null
        $switchExit = $LASTEXITCODE
        $ErrorActionPreference = "Stop"
        $stAfter = Get-SwarmStatus -ProxyHost $proxyHost -ProxyPort $ProxyPort -Port $Port -CdpPort $CdpPort -NgrokUrl $ngrokUrl
        $normGwAfter = if ($stAfter.root) { [System.IO.Path]::GetFullPath($stAfter.root).TrimEnd('\') } else { "" }
        if ($switchExit -ne 0 -or $normGwAfter -ine $targetRootNorm) {
            Write-Output (Write-SwarmJson -Ok:$false -ExitCode 21 -Status "workspace_mismatch" -Extra @{ expected = $targetRootNorm; actual = $normGwAfter })
            exit 21
        }
        $rootSwitched = $true
    }

    $tsTag = [guid]::NewGuid().ToString('N')
    $rawReportPath = if ($ReportPath) {
        $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ReportPath)
    } else {
        Join-Path $reportsDir "swarm_raw_$tsTag.json"
    }
    $rawReportDir = Split-Path -Parent $rawReportPath
    if ($rawReportDir) { New-Item -ItemType Directory -Force -Path $rawReportDir | Out-Null }
    $summaryPath = Join-Path $reportsDir "swarm_summary_$tsTag.json"

    $effParallel = 1
    if ($MaxParallel -gt 0) {
        $effParallel = $MaxParallel
    } elseif ($manifestCheck) {
        $effParallel = [int]$manifestCheck.max_parallel
    }
    if ($manifestCheck -and $effParallel -gt [int]$manifestCheck.task_count) {
        $effParallel = [int]$manifestCheck.task_count
    }

    $useStopOnError = $true
    if ($NoStopOnError) { $useStopOnError = $false }
    elseif ($StopOnError) { $useStopOnError = $true }
    elseif ($manifestCheck) { $useStopOnError = [bool]$manifestCheck.stop_on_error }

    if (!$SkipServiceEnsure -and (Get-QuietListener $CdpPort) -ne $quietPid) {throw 'quiet_owner_changed'}
    $batchArgs = [System.Collections.Generic.List[string]]::new()
    $batchArgs.Add("delegate-batch")
    if ($BatchFile) {
        $absBatchFile = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BatchFile)
        $batchArgs.AddRange([string[]]@("--batch-file", $absBatchFile))
    } else {
        $batchArgs.AddRange([string[]]@("--resume", $Resume))
    }
    $batchArgs.AddRange([string[]]@(
        "--max-parallel", "$effParallel",
        "--port", "$Port",
        "--cdp-port", "$CdpPort",
        "--mention", $Mention,
        "--format", "json",
        "--report-path", $rawReportPath
    ))
    if ($WebModel) { $batchArgs.AddRange([string[]]@("--web-model", $WebModel)) }
    if ($useStopOnError) { $batchArgs.Add("--stop-on-error") }

    Push-Location $pkgDir
    $ErrorActionPreference = "Continue"
    try {
        $delOut = (& $gemlatchExe @batchArgs 2>&1)
        $delExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = "Stop"
        Pop-Location
    }

    $repObj = $null
    if (Test-Path -LiteralPath $rawReportPath -PathType Leaf) {
        try { $repObj = ([System.IO.File]::ReadAllText($rawReportPath, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)) | ConvertFrom-Json } catch {}
    }
    if (-not $repObj -and $delOut) {
        $jsonLine = ($delOut | Where-Object { $_ -match '^\s*\{' } | Select-Object -Last 1)
        if ($jsonLine) { try { $repObj = $jsonLine | ConvertFrom-Json } catch {} }
    }

    $safeItems = @()
    if ($repObj -and $repObj.items) {
        foreach ($it in @($repObj.items)) {
            $sumChars = if ($null -ne $it.summary) { ([string]$it.summary).Length } else { 0 }
            $mcpCalls = if ($it.metrics -and $null -ne $it.metrics.mcp_tool_calls) { [int]$it.metrics.mcp_tool_calls } else { 0 }
            $safeItems += [ordered]@{
                id             = if ($null -ne $it.id) { [string]$it.id } else { "" }
                task_id        = if ($null -ne $it.task_id) { [string]$it.task_id } else { "" }
                status         = if ($null -ne $it.status) { [string]$it.status } else { "" }
                exit_code      = if ($null -ne $it.exit_code) { [int]$it.exit_code } else { -1 }
                exit_reason    = if ($null -ne $it.exit_reason) { [string]$it.exit_reason } else { "" }
                duration_ms    = if ($null -ne $it.duration_ms) { [int]$it.duration_ms } else { 0 }
                target_id      = if ($null -ne $it.target_id) { [string]$it.target_id } else { "" }
                send_phase     = if ($null -ne $it.send_phase) { [string]$it.send_phase } else { "" }
                mcp_tool_calls = $mcpCalls
                summary_chars  = $sumChars
                report_path    = if ($null -ne $it.report_path) { [string]$it.report_path } else { "" }
            }
        }
    }

    $batchIdOut = if ($repObj -and $repObj.batch_id) { [string]$repObj.batch_id } elseif ($Resume) { $Resume } else { "" }
    $totalCount = if ($repObj -and $null -ne $repObj.total) { [int]$repObj.total } elseif ($manifestCheck) { [int]$manifestCheck.task_count } else { $safeItems.Count }
    $succeededCount = if ($repObj -and $null -ne $repObj.succeeded) { [int]$repObj.succeeded } else { 0 }
    $failedCount = if ($repObj -and $null -ne $repObj.failed) { [int]$repObj.failed } else { 0 }
    $skippedCount = if ($repObj -and $null -ne $repObj.skipped) { [int]$repObj.skipped } else { 0 }
    $wallTotalMs = if ($repObj -and $repObj.metrics -and $null -ne $repObj.metrics.wall_total_ms) { [int]$repObj.metrics.wall_total_ms } elseif ($repObj -and $null -ne $repObj.duration_ms) { [int]$repObj.duration_ms } else { 0 }
    $taskTotalMs = if ($repObj -and $repObj.metrics -and $null -ne $repObj.metrics.task_total_ms) { [int]$repObj.metrics.task_total_ms } else { 0 }
    $ckptOut = if ($repObj -and $repObj.checkpoint_path) { [string]$repObj.checkpoint_path } else { "" }

    $finalOk = $false
    $finalExit = $delExit
    $finalStatus = if ($repObj -and $repObj.status) { [string]$repObj.status } else { "delegate_batch_failed" }

    if ($delExit -eq 4) {
        $finalExit = 4
        $finalStatus = "needs_human"
    } elseif ($delExit -eq 15) {
        $finalExit = 15
        $finalStatus = "rate_limited"
    } elseif ($delExit -eq 0) {
        $receiptValid = $false
        if ($repObj -and $batchIdOut -and ($repObj.status -eq 'completed') -and ($failedCount -eq 0) -and ($totalCount -ge 1) -and ($succeededCount -eq $totalCount) -and ($safeItems.Count -eq $totalCount)) {
            $allItemsCompleted = $true
            foreach ($si in $safeItems) {
                if ($si.status -ne 'completed' -or (-not $si.task_id)) {
                    $allItemsCompleted = $false
                    break
                }
            }
            $receiptValid = $allItemsCompleted
        }
        if ($receiptValid) {
            $finalOk = $true
            $finalExit = 0
            $finalStatus = "completed"
        } else {
            $finalOk = $false
            $finalExit = 22
            $finalStatus = "invalid_batch_receipt"
        }
    }

    $summaryObj = [ordered]@{
        ok              = $finalOk
        exit_code       = $finalExit
        delegate_exit   = $delExit
        status          = $finalStatus
        batch_id        = $batchIdOut
        gateway_version = $st.gateway_version
        gateway_tools   = $st.gateway_tools
        total           = $totalCount
        succeeded       = $succeededCount
        failed          = $failedCount
        skipped         = $skippedCount
        max_parallel    = $effParallel
        wall_total_ms   = $wallTotalMs
        task_total_ms   = $taskTotalMs
        duration_ms     = [int]$totalSw.ElapsedMilliseconds
        checkpoint_path = $ckptOut
        report_path     = $rawReportPath
        summary_path    = $summaryPath
        items           = $safeItems
    }

    [System.IO.File]::WriteAllText($summaryPath, ($summaryObj | ConvertTo-Json -Depth 8), [System.Text.UTF8Encoding]::new($false))
    Write-Output ($summaryObj | ConvertTo-Json -Compress -Depth 8)
    exit $finalExit
} catch {
    $errMsg = [string]$_.Exception.Message
    if ($errMsg.Length -gt 280) { $errMsg = $errMsg.Substring(0, 280) }
    Write-Output (Write-SwarmJson -Ok:$false -ExitCode 99 -Status "swarm_runner_exception" -Extra @{ detail = $errMsg; duration_ms = [int]$totalSw.ElapsedMilliseconds })
    exit 99
} finally {
    if ($rootSwitched -and $origGwRoot -and $gemlatchExe -and (Test-Path -LiteralPath $gemlatchExe)) {
        try {
            $ErrorActionPreference = "Continue"
            & $gemlatchExe workspace set $origGwRoot --port $Port | Out-Null
        } catch {}
    }
    if ($lock) {
        try { $lock.Dispose() } catch {}
    }
}
