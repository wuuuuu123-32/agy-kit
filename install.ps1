param(
    [string]$TargetRoot = "",
    [string[]]$Plugins = @(),
    [ValidateSet("core","full")][string]$Profile = "full",
    [switch]$SkipGemlatch,
    [switch]$SkipPlugins,
    [switch]$SkipMailboxNotify,
    [switch]$InstallGlobalRuleTemplate,
    [switch]$SyncGlobalRules,
    [switch]$RollbackRules,
    [string]$BackupFile = "",
    [switch]$RegisterGemlatchMcp
)

$ErrorActionPreference = "Stop"

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$ruleBeginMarker = "<!-- AGY-KIT:BEGIN -->"
$ruleEndMarker = "<!-- AGY-KIT:END -->"

function Read-Utf8NoBom([string]$Path) {
    $raw = [IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
    if ($raw.Length -gt 0 -and $raw[0] -eq [char]0xFEFF) {
        return $raw.Substring(1)
    }
    return $raw
}

function Write-Utf8NoBom([string]$Path, [string]$Content) {
    $parent = Split-Path -Parent $Path
    if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    [IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Get-ManagedRuleBlock([string]$TemplatePath) {
    if (-not (Test-Path -LiteralPath $TemplatePath)) {
        throw "Rule template not found: $TemplatePath"
    }
    $tpl = Read-Utf8NoBom $TemplatePath
    $bMatches = [regex]::Matches($tpl, [regex]::Escape($ruleBeginMarker))
    $eMatches = [regex]::Matches($tpl, [regex]::Escape($ruleEndMarker))
    if ($bMatches.Count -ne 1 -or $eMatches.Count -ne 1) {
        throw "Rule template markers invalid (expected exactly 1 BEGIN and 1 END): $TemplatePath"
    }
    $bIdx = $bMatches[0].Index
    $eIdx = $eMatches[0].Index
    if ($eIdx -le $bIdx) {
        throw "Rule template markers out of order: $TemplatePath"
    }
    return $tpl.Substring($bIdx, ($eIdx + $ruleEndMarker.Length) - $bIdx)
}

function Sync-GlobalRulesFile([string]$RuleDst, [string]$TemplatePath) {
    $block = Get-ManagedRuleBlock $TemplatePath
    if (-not (Test-Path -LiteralPath $RuleDst)) {
        $tplRaw = Read-Utf8NoBom $TemplatePath
        Write-Utf8NoBom $RuleDst $tplRaw
        $newBytes = $utf8NoBom.GetByteCount($tplRaw)
        Write-Host "[rule] Installed template with managed block -> $RuleDst ($newBytes bytes)" -ForegroundColor Green
        return
    }

    $orig = Read-Utf8NoBom $RuleDst
    $bMatches = [regex]::Matches($orig, [regex]::Escape($ruleBeginMarker))
    $eMatches = [regex]::Matches($orig, [regex]::Escape($ruleEndMarker))
    if ($bMatches.Count -gt 1 -or $eMatches.Count -gt 1 -or ($bMatches.Count -ne $eMatches.Count)) {
        throw "Refusing to overwrite $RuleDst : malformed AGY-KIT markers (BEGIN=$($bMatches.Count), END=$($eMatches.Count)). Fix markers manually or restore from backup."
    }

    $merged = ""
    $action = ""
    $eol = if ($orig.Contains("`r`n")) { "`r`n" } else { "`n" }
    $blockNorm = if ($eol -eq "`r`n") { ($block -replace "`r?`n", "`r`n") } else { ($block -replace "`r`n", "`n") }
    if ($bMatches.Count -eq 1) {
        $bIdx = $bMatches[0].Index
        $eIdx = $eMatches[0].Index
        if ($eIdx -le $bIdx) {
            throw "Refusing to overwrite $RuleDst : AGY-KIT:END appears before AGY-KIT:BEGIN."
        }
        $before = $orig.Substring(0, $bIdx)
        $after = $orig.Substring($eIdx + $ruleEndMarker.Length)
        $merged = $before + $blockNorm + $after
        $action = "updated"
    } else {
        $trimmed = $orig.TrimEnd("`r", "`n")
        $merged = if ($trimmed.Length -gt 0) { $trimmed + $eol + $eol + $blockNorm + $eol } else { $blockNorm + $eol }
        $action = "appended"
    }

    $origBytes = $utf8NoBom.GetByteCount($orig)
    $mergedBytes = $utf8NoBom.GetByteCount($merged)
    if ($orig -ceq $merged) {
        Write-Host "[rule] Managed block already up to date ($mergedBytes bytes)" -ForegroundColor Green
        return
    }

    $stamp = (Get-Date).ToString("yyyyMMdd-HHmmss-fff")
    $bakPath = "$RuleDst.bak.$stamp"
    Write-Utf8NoBom $bakPath $orig
    Write-Utf8NoBom $RuleDst $merged
    Write-Host "[rule] Synced managed block ($action): $origBytes -> $mergedBytes bytes | backup: $bakPath" -ForegroundColor Green
    if ($mergedBytes -gt 15360) {
        Write-Host "[rule] WARNING: $RuleDst exceeds 15 KB ($mergedBytes bytes); consider trimming to avoid 24 KB truncation." -ForegroundColor Yellow
    }
}

function Restore-GlobalRulesBackup([string]$RuleDst, [string]$TargetRootDir, [string]$ExplicitBackup) {
    $chosen = $ExplicitBackup
    if (-not $chosen) {
        $cands = @(Get-ChildItem -LiteralPath $TargetRootDir -Filter "GEMINI.md.bak.*" -File -ErrorAction SilentlyContinue | Sort-Object Name -Descending)
        if ($cands.Count -eq 0) {
            throw "No GEMINI.md.bak.* backups found in $TargetRootDir"
        }
        $chosen = $cands[0].FullName
    }
    if (-not (Test-Path -LiteralPath $chosen -PathType Leaf)) {
        throw "Backup file not found: $chosen"
    }
    $bakContent = Read-Utf8NoBom $chosen
    if (Test-Path -LiteralPath $RuleDst) {
        $stamp = (Get-Date).ToString("yyyyMMdd-HHmmss-fff")
        $preBak = "$RuleDst.pre-rollback.$stamp"
        Write-Utf8NoBom $preBak (Read-Utf8NoBom $RuleDst)
        Write-Host "[rule] Saved current file before rollback -> $preBak" -ForegroundColor Yellow
    }
    Write-Utf8NoBom $RuleDst $bakContent
    $restoredBytes = $utf8NoBom.GetByteCount($bakContent)
    $verifyBytes = $utf8NoBom.GetByteCount((Read-Utf8NoBom $RuleDst))
    if ($restoredBytes -ne $verifyBytes) {
        throw "Rollback verification failed: byte count mismatch ($restoredBytes vs $verifyBytes)"
    }
    Write-Host "[rule] Rolled back $RuleDst from $chosen ($verifyBytes bytes)" -ForegroundColor Green
}

$repoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $TargetRoot) {
    $TargetRoot = Join-Path $env:USERPROFILE ".gemini\config"
}

if ($RollbackRules) {
    $ruleDst = Join-Path $TargetRoot "GEMINI.md"
    Restore-GlobalRulesBackup $ruleDst $TargetRoot $BackupFile
    exit 0
}

$pluginsDst = Join-Path $TargetRoot "plugins"
$skillsDst = Join-Path $TargetRoot "skills"
$scriptsDst = Join-Path $TargetRoot "scripts"
$benchDst = Join-Path $scriptsDst "bench"
New-Item -ItemType Directory -Force -Path $pluginsDst, $skillsDst, $scriptsDst, $benchDst | Out-Null

foreach ($sf in @("diagnose.ps1", "agy-energy.ps1", "agy-resume.mjs", "agy-brief.mjs", "agy-run.ps1", "agy-map.mjs", "agy-read.mjs", "agy-health.mjs", "page-qa.mjs", "HANDOFF.md", "conversation-title-core.mjs", "set-conv-title.mjs")) {
    $srcScript = Join-Path $repoRoot ("scripts\" + $sf)
    if (Test-Path -LiteralPath $srcScript) {
        Copy-Item -LiteralPath $srcScript -Destination (Join-Path $scriptsDst $sf) -Force
    }
}
foreach ($bf in @("agy-dashboard.cjs", "agy-audit.cjs", "agy-speed.cjs", "agy-hook-bench.cjs")) {
    $srcBench = Join-Path $repoRoot ("scripts\bench\" + $bf)
    if (Test-Path -LiteralPath $srcBench) {
        Copy-Item -LiteralPath $srcBench -Destination (Join-Path $benchDst $bf) -Force
    }
}

if (-not $SkipGemlatch) {
    $glSkillDst = Join-Path $skillsDst "gemlatch-web"
    $glScriptsDst = Join-Path $glSkillDst "scripts"
    New-Item -ItemType Directory -Force -Path $glScriptsDst | Out-Null

    Copy-Item (Join-Path $repoRoot "gemlatch-web\skill\SKILL.md") (Join-Path $glSkillDst "SKILL.md") -Force
    foreach ($f in @("run-gemlatch.ps1", "run-swarm.ps1", "plan-swarm.mjs", "model-policy.mjs", "isolated.ps1", "quiet-browser.ps1", "background-text.mjs", "desktop.mjs", "verify-office.ps1", "dispatch-desktop.ps1", "handoff.mjs", "gemlatch-cli.mjs", "mcp-server.mjs", "extract-last-reply.mjs", "ensure-gemlatch.ps1", "start-gemlatch-proxy.ps1", "prepare-web.mjs", "cleanup-chat.mjs", "config.example.json", "README.md")) {
        Copy-Item (Join-Path $repoRoot "gemlatch-web\$f") (Join-Path $glScriptsDst $f) -Force
    }

    $cfgReal = Join-Path $glScriptsDst "config.json"
    if (-not (Test-Path $cfgReal)) {
        Copy-Item (Join-Path $glScriptsDst "config.example.json") $cfgReal
        Write-Host "[gemlatch-web] Created initial config: $cfgReal (please edit local paths & ngrokUrl)" -ForegroundColor Yellow
    }
    Write-Host "[gemlatch-web] Installed skill & scripts -> $glSkillDst" -ForegroundColor Green
}

$installedPlugins = @()
if (-not $SkipPlugins) {
    $pluginsSrc = Join-Path $repoRoot "plugins"
    $allPlugins = Get-ChildItem $pluginsSrc -Directory | ForEach-Object { $_.Name }
    $selected = if ($Plugins.Count -gt 0) { $Plugins -split "," } elseif ($Profile -eq "core") { @("token-guard") } else { $allPlugins }

    foreach ($name in $selected) {
        if ($SkipMailboxNotify -and $name -eq "mailbox-notify") { continue }
        $src = Join-Path $pluginsSrc $name
        if (-not (Test-Path $src)) {
            Write-Warning "Unknown plugin: $name (skipped)"
            continue
        }
        if (Test-Path -LiteralPath (Join-Path $src "scripts/mcp-server.mjs")) {
            Copy-Item -LiteralPath (Join-Path $pluginsSrc "mcp-frames.mjs") -Destination $pluginsDst -Force
        }
        $dst = Join-Path $pluginsDst $name
        New-Item -ItemType Directory -Force -Path $dst | Out-Null
        Get-ChildItem $src -Recurse -File | ForEach-Object {
            $rel = $_.FullName.Substring($src.Length + 1)
            if ($rel -match '(^|[\\/])(notes|\.state|\.data|\.runtime)([\\/]|$)' -or
                $_.Name -in @('config.json','skills-map.json') -or $_.Name -like '*.bak*') { return }
            $outFile = Join-Path $dst $rel
            New-Item -ItemType Directory -Force -Path (Split-Path $outFile) | Out-Null
            if ($_.Name -eq "mcp_config.json" -and (Test-Path -LiteralPath $outFile)) { return }
            Copy-Item -LiteralPath $_.FullName -Destination $outFile -Force
            if ($_.Name -eq "mcp_config.json") {
                $txt = (Get-Content -Raw -Encoding UTF8 $outFile).Replace("__PLUGIN_ROOT__", ($dst -replace '\\', '/'))
                [IO.File]::WriteAllText($outFile, $txt, [System.Text.UTF8Encoding]::new($false))
            }
        }
        $installedPlugins += $name
        Write-Host "[plugin] Installed $name -> $dst" -ForegroundColor Green
    }
}

if ($SyncGlobalRules) {
    $ruleDst = Join-Path $TargetRoot "GEMINI.md"
    $tplPath = Join-Path $repoRoot "rules\GEMINI.example.md"
    Sync-GlobalRulesFile $ruleDst $tplPath
} elseif ($InstallGlobalRuleTemplate) {
    $ruleDst = Join-Path $TargetRoot "GEMINI.md"
    if (Test-Path $ruleDst) {
        Write-Host "[rule] $ruleDst already exists; skipped overwriting. Use -SyncGlobalRules to incrementally update the AGY-KIT managed block, or see rules\GEMINI.example.md." -ForegroundColor Yellow
    } else {
        Copy-Item (Join-Path $repoRoot "rules\GEMINI.example.md") $ruleDst
        Write-Host "[rule] Installed template -> $ruleDst" -ForegroundColor Green
    }
}

if ($RegisterGemlatchMcp -and -not $SkipGemlatch) {
    $mcpCfgPath = Join-Path $TargetRoot "mcp_config.json"
    $glMcpScript = (Join-Path $skillsDst "gemlatch-web\scripts\mcp-server.mjs") -replace '\\', '/'
    $mcpObj = $null
    if (Test-Path -LiteralPath $mcpCfgPath) {
        $rawMcp = [IO.File]::ReadAllText($mcpCfgPath, [System.Text.Encoding]::UTF8)
        if ($rawMcp.Trim()) {
            $mcpObj = $rawMcp | ConvertFrom-Json
        }
    }
    if (-not $mcpObj) {
        $mcpObj = [PSCustomObject]@{ mcpServers = [PSCustomObject]@{} }
    } elseif (-not $mcpObj.PSObject.Properties['mcpServers'] -or -not $mcpObj.mcpServers) {
        $mcpObj | Add-Member -NotePropertyName 'mcpServers' -NotePropertyValue ([PSCustomObject]@{}) -Force
    }
    $glEntry = [PSCustomObject]@{
        command = 'node'
        args    = @($glMcpScript)
    }
    if ($mcpObj.mcpServers.PSObject.Properties['gemlatch']) {
        $mcpObj.mcpServers.gemlatch = $glEntry
    } else {
        $mcpObj.mcpServers | Add-Member -NotePropertyName 'gemlatch' -NotePropertyValue $glEntry
    }
    $jsonOut = ($mcpObj | ConvertTo-Json -Depth 12) + "`n"
    [IO.File]::WriteAllText($mcpCfgPath, $jsonOut, [System.Text.UTF8Encoding]::new($false))
    Write-Host "[mcp] Registered gemlatch -> $mcpCfgPath" -ForegroundColor Green
}

$requiredChecks = New-Object System.Collections.Generic.List[string]
foreach ($sf in @("diagnose.ps1", "agy-energy.ps1", "agy-resume.mjs", "agy-brief.mjs", "agy-run.ps1", "agy-map.mjs", "agy-read.mjs", "agy-health.mjs", "page-qa.mjs", "HANDOFF.md", "conversation-title-core.mjs", "set-conv-title.mjs")) {
    $requiredChecks.Add((Join-Path $scriptsDst $sf))
}
foreach ($bf in @("agy-dashboard.cjs", "agy-audit.cjs", "agy-speed.cjs", "agy-hook-bench.cjs")) {
    $requiredChecks.Add((Join-Path $benchDst $bf))
}
if (-not $SkipGemlatch) {
    foreach ($f in @("SKILL.md", "scripts\run-gemlatch.ps1", "scripts\run-swarm.ps1", "scripts\plan-swarm.mjs", "scripts\model-policy.mjs", "scripts\isolated.ps1", "scripts\quiet-browser.ps1", "scripts\background-text.mjs", "scripts\desktop.mjs", "scripts\verify-office.ps1", "scripts\dispatch-desktop.ps1", "scripts\handoff.mjs", "scripts\gemlatch-cli.mjs", "scripts\mcp-server.mjs", "scripts\extract-last-reply.mjs", "scripts\prepare-web.mjs", "scripts\cleanup-chat.mjs", "scripts\ensure-gemlatch.ps1")) {
        $requiredChecks.Add((Join-Path $skillsDst ("gemlatch-web\" + $f)))
    }
}
foreach ($pName in $installedPlugins) {
    $requiredChecks.Add((Join-Path $pluginsDst ($pName + "\plugin.json")))
}
if ($InstallGlobalRuleTemplate -or $SyncGlobalRules) {
    $requiredChecks.Add((Join-Path $TargetRoot "GEMINI.md"))
}
foreach ($chk in $requiredChecks) {
    if (-not (Test-Path -LiteralPath $chk)) {
        throw "Install integrity check failed: missing $chk"
    }
}
if ($SyncGlobalRules) {
    $syncedRuleText = Read-Utf8NoBom (Join-Path $TargetRoot "GEMINI.md")
    if (-not $syncedRuleText.Contains($ruleBeginMarker) -or -not $syncedRuleText.Contains($ruleEndMarker)) {
        throw "Install integrity check failed: missing AGY-KIT managed block markers in GEMINI.md"
    }
}

Write-Host ""
Write-Host "Done! Restart or open a new Antigravity conversation to pick up installed plugins & skills." -ForegroundColor Cyan
