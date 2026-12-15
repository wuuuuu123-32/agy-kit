param(
    [string]$TargetRoot = "",
    [string]$Proxy = "",
    [switch]$SkipRtk,
    [switch]$SkipCodegraph,
    [switch]$SkipContextMode,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"

if (-not $TargetRoot) {
    $TargetRoot = Join-Path $env:USERPROFILE ".gemini\config"
}

if ($Proxy) {
    $env:HTTP_PROXY = $Proxy
    $env:HTTPS_PROXY = $Proxy
    Write-Host "[proxy] Using $Proxy for npm/network checks" -ForegroundColor Cyan
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw "Node.js is required (>= 24.15.0 recommended for context-mode). Please install Node.js first."
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    throw "npm is required. Please install Node.js / npm first."
}

$npmRootRaw = (& npm root -g).Trim()
$npmRoot = ($npmRootRaw -replace '\\', '/').TrimEnd('/')
Write-Host "[npm] Global node_modules: $npmRoot" -ForegroundColor Cyan

if (-not $SkipCodegraph) {
    $cgEntry = Join-Path $npmRootRaw "@colbymchenry\codegraph\npm-shim.js"
    if (-not (Test-Path $cgEntry)) {
        if ($DryRun) {
            Write-Host "[dry-run] Would run: npm install -g @colbymchenry/codegraph" -ForegroundColor Yellow
        } else {
            Write-Host "[install] npm install -g @colbymchenry/codegraph" -ForegroundColor Green
            & npm install -g @colbymchenry/codegraph
        }
    } else {
        Write-Host "[ok] @colbymchenry/codegraph already installed" -ForegroundColor Green
    }
}

if (-not $SkipContextMode) {
    $cmEntry = Join-Path $npmRootRaw "context-mode\cli.mjs"
    if (-not (Test-Path $cmEntry)) {
        if ($DryRun) {
            Write-Host "[dry-run] Would run: npm install -g context-mode" -ForegroundColor Yellow
        } else {
            Write-Host "[install] npm install -g context-mode" -ForegroundColor Green
            & npm install -g context-mode
        }
    } else {
        Write-Host "[ok] context-mode already installed" -ForegroundColor Green
    }
}

# 安全合并 mcp_config.json（保留用户已有其他 MCP 服务器条目）
$mcpConfigPath = Join-Path $TargetRoot "mcp_config.json"
$configObj = [ordered]@{ mcpServers = [ordered]@{} }
if (Test-Path $mcpConfigPath) {
    $existing = Get-Content -Raw -Encoding UTF8 $mcpConfigPath | ConvertFrom-Json
    if ($existing -and $existing.mcpServers) {
        foreach ($prop in $existing.mcpServers.PSObject.Properties) {
            $configObj.mcpServers[$prop.Name] = $prop.Value
        }
    }
}

if (-not $SkipCodegraph) {
    $configObj.mcpServers["codegraph"] = [ordered]@{
        command = "node"
        args    = @(
            "$npmRoot/@colbymchenry/codegraph/npm-shim.js",
            "serve",
            "--mcp"
        )
    }
}

if (-not $SkipContextMode) {
    $configObj.mcpServers["context-mode"] = [ordered]@{
        command = "node"
        args    = @(
            "$npmRoot/context-mode/cli.mjs",
            "server",
            "--agent",
            "gemini"
        )
    }
}

if ($DryRun) {
    Write-Host "[dry-run] Would write $mcpConfigPath :" -ForegroundColor Yellow
    Write-Host ($configObj | ConvertTo-Json -Depth 6)
} else {
    New-Item -ItemType Directory -Force -Path $TargetRoot | Out-Null
    $jsonText = $configObj | ConvertTo-Json -Depth 6
    [IO.File]::WriteAllText($mcpConfigPath, $jsonText + "`n", [System.Text.UTF8Encoding]::new($false))
    Write-Host "[ok] Updated $mcpConfigPath" -ForegroundColor Green
}

if (-not $SkipRtk) {
    $rtkCmd = Get-Command rtk -ErrorAction SilentlyContinue
    $rtkLocal = Join-Path $env:USERPROFILE ".local\bin\rtk.exe"
    if ($rtkCmd) {
        Write-Host "[ok] rtk found on PATH: $($rtkCmd.Source)" -ForegroundColor Green
    } elseif (Test-Path $rtkLocal) {
        Write-Host "[ok] rtk found at $rtkLocal (token-guard Hook will auto-detect it)" -ForegroundColor Green
    } else {
        Write-Host "[info] rtk binary not found yet." -ForegroundColor Yellow
        Write-Host "       Download Windows release binary from https://github.com/rtk-ai/rtk/releases/latest" -ForegroundColor Yellow
        Write-Host "       and place rtk.exe at $rtkLocal (add ~/.local/bin to User PATH)." -ForegroundColor Yellow
    }
}

Write-Host ""
Write-Host "Done! Open a new Antigravity conversation to activate updated MCP servers." -ForegroundColor Cyan
