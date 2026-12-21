param(
    [string]$TargetRoot = "",
    [string[]]$Plugins = @(),
    [ValidateSet("core","full")][string]$Profile = "full",
    [switch]$SkipGemlatch,
    [switch]$SkipPlugins,
    [switch]$SkipMailboxNotify,
    [switch]$InstallGlobalRuleTemplate,
    [switch]$RegisterGemlatchMcp
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $TargetRoot) {
    $TargetRoot = Join-Path $env:USERPROFILE ".gemini\config"
}

$pluginsDst = Join-Path $TargetRoot "plugins"
$skillsDst = Join-Path $TargetRoot "skills"
$scriptsDst = Join-Path $TargetRoot "scripts"
$benchDst = Join-Path $scriptsDst "bench"
New-Item -ItemType Directory -Force -Path $pluginsDst, $skillsDst, $scriptsDst, $benchDst | Out-Null

foreach ($sf in @("diagnose.ps1", "agy-energy.ps1", "agy-resume.mjs", "agy-brief.mjs", "agy-run.ps1", "agy-map.mjs", "agy-health.mjs", "page-qa.mjs", "HANDOFF.md", "conversation-title-core.mjs", "set-conv-title.mjs")) {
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

if ($InstallGlobalRuleTemplate) {
    $ruleDst = Join-Path $TargetRoot "GEMINI.md"
    if (Test-Path $ruleDst) {
        Write-Host "[rule] $ruleDst already exists; skipped overwriting. See rules\GEMINI.example.md to merge manually." -ForegroundColor Yellow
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
foreach ($sf in @("diagnose.ps1", "agy-energy.ps1", "agy-resume.mjs", "agy-brief.mjs", "agy-run.ps1", "agy-map.mjs", "agy-health.mjs", "page-qa.mjs", "HANDOFF.md", "conversation-title-core.mjs", "set-conv-title.mjs")) {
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
if ($InstallGlobalRuleTemplate) {
    $requiredChecks.Add((Join-Path $TargetRoot "GEMINI.md"))
}
foreach ($chk in $requiredChecks) {
    if (-not (Test-Path -LiteralPath $chk)) {
        throw "Install integrity check failed: missing $chk"
    }
}

Write-Host ""
Write-Host "Done! Restart or open a new Antigravity conversation to pick up installed plugins & skills." -ForegroundColor Cyan
