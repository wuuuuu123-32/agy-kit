param(
    [string]$TargetRoot = "",
    [string[]]$Plugins = @(),
    [switch]$SkipGemlatch,
    [switch]$SkipPlugins,
    [switch]$InstallGlobalRuleTemplate
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $TargetRoot) {
    $TargetRoot = Join-Path $env:USERPROFILE ".gemini\config"
}

$pluginsDst = Join-Path $TargetRoot "plugins"
$skillsDst = Join-Path $TargetRoot "skills"
New-Item -ItemType Directory -Force -Path $pluginsDst, $skillsDst | Out-Null

if (-not $SkipGemlatch) {
    $glSkillDst = Join-Path $skillsDst "gemlatch-web"
    $glScriptsDst = Join-Path $glSkillDst "scripts"
    New-Item -ItemType Directory -Force -Path $glScriptsDst | Out-Null

    Copy-Item (Join-Path $repoRoot "gemlatch-web\skill\SKILL.md") (Join-Path $glSkillDst "SKILL.md") -Force
    foreach ($f in @("ensure-gemlatch.ps1", "start-gemlatch-proxy.ps1", "prepare-web.mjs", "cleanup-chat.mjs", "config.example.json", "README.md")) {
        Copy-Item (Join-Path $repoRoot "gemlatch-web\$f") (Join-Path $glScriptsDst $f) -Force
    }

    $cfgReal = Join-Path $glScriptsDst "config.json"
    if (-not (Test-Path $cfgReal)) {
        Copy-Item (Join-Path $glScriptsDst "config.example.json") $cfgReal
        Write-Host "[gemlatch-web] Created initial config: $cfgReal (please edit local paths & ngrokUrl)" -ForegroundColor Yellow
    }
    Write-Host "[gemlatch-web] Installed skill & scripts -> $glSkillDst" -ForegroundColor Green
}

if (-not $SkipPlugins) {
    $pluginsSrc = Join-Path $repoRoot "plugins"
    $allPlugins = Get-ChildItem $pluginsSrc -Directory | ForEach-Object { $_.Name }
    $selected = if ($Plugins.Count -gt 0) { $Plugins } else { $allPlugins }

    foreach ($name in $selected) {
        $src = Join-Path $pluginsSrc $name
        if (-not (Test-Path $src)) {
            Write-Warning "Unknown plugin: $name (skipped)"
            continue
        }
        $dst = Join-Path $pluginsDst $name
        New-Item -ItemType Directory -Force -Path $dst | Out-Null
        Get-ChildItem $src -Recurse -File | ForEach-Object {
            $rel = $_.FullName.Substring($src.Length + 1)
            $outFile = Join-Path $dst $rel
            New-Item -ItemType Directory -Force -Path (Split-Path $outFile) | Out-Null
            Copy-Item $_.FullName $outFile -Force
            if ($_.Name -eq "mcp_config.json") {
                $txt = (Get-Content -Raw -Encoding UTF8 $outFile).Replace("__PLUGIN_ROOT__", ($dst -replace '\\', '/'))
                [IO.File]::WriteAllText($outFile, $txt, [System.Text.UTF8Encoding]::new($false))
            }
        }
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

Write-Host ""
Write-Host "Done! Restart or open a new Antigravity conversation to pick up installed plugins & skills." -ForegroundColor Cyan
