# 隔离 TargetRoot 升级与回退演练：
# v1.9.6 基线安装 -> 记录受管清单 -> DryRun v2 -> 实装 v2 -> 核验 -> 重复安装 -> 回退 -> 全量字节核对原文件与个人哨兵
# 安全规则：-WorkRoot 仅作为父级临时目录，脚本始终新建随机子目录并记录归属令牌，只删除本次新建的子目录！
param(
    [string]$BaselineRoot = (Join-Path $env:TEMP 'agy-kit-v196-baseline'),
    [string]$WorkRoot = ""
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$repoRoot = Split-Path -Parent $PSScriptRoot
$expectedVer = ((Get-Content -Raw -Encoding UTF8 (Join-Path $repoRoot 'scripts\core\version.json')) | ConvertFrom-Json).version
if (-not (Test-Path -LiteralPath (Join-Path $BaselineRoot 'install.ps1'))) {
    throw "未找到 v1.9.6 基线副本: $BaselineRoot"
}
$parentRoot = if ($WorkRoot) { [IO.Path]::GetFullPath($WorkRoot) } else { [IO.Path]::GetFullPath($env:TEMP) }
if (-not (Test-Path -LiteralPath $parentRoot -PathType Container)) {
    throw "临时父目录不存在: $parentRoot"
}
$parentItem = Get-Item -LiteralPath $parentRoot -Force
if (($parentItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "拒绝使用链接或重解析点作为父目录: $parentRoot"
}
$ownerToken = 'agy-v2-upgrade-owner-' + [guid]::NewGuid().ToString('N')
$runRoot = Join-Path $parentRoot ('agy-v2-upgrade-' + [guid]::NewGuid().ToString('N'))
if (Test-Path -LiteralPath $runRoot) {
    throw "随机子目录已存在，拒绝覆盖: $runRoot"
}
New-Item -ItemType Directory -Path $runRoot | Out-Null
$ownerMarker = Join-Path $runRoot '.agy-test-owner'
[IO.File]::WriteAllText($ownerMarker, $ownerToken, [Text.UTF8Encoding]::new($false))
function Assert-True($v, $why) { if (-not $v) { throw $why } }

function Remove-OwnedRunRoot([string]$PathToRemove, [string]$ExpectedParent, [string]$ExpectedToken) {
    if (-not (Test-Path -LiteralPath $PathToRemove)) { return }
    $item = Get-Item -LiteralPath $PathToRemove -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return }
    $fullTarget = [IO.Path]::GetFullPath($PathToRemove)
    $parentPrefix = $ExpectedParent.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    if (-not $fullTarget.StartsWith($parentPrefix, [StringComparison]::OrdinalIgnoreCase)) { return }
    $markerFile = Join-Path $fullTarget '.agy-test-owner'
    if (-not (Test-Path -LiteralPath $markerFile -PathType Leaf)) { return }
    if (([IO.File]::ReadAllText($markerFile)).Trim() -ne $ExpectedToken) { return }
    Remove-Item -Recurse -Force -LiteralPath $fullTarget
}

try {
$target = Join-Path $runRoot 'home\config'
$geminiHome = Join-Path $runRoot 'home'
New-Item -ItemType Directory -Force -Path $target | Out-Null

# 1) 写入个人哨兵文件（升级与回退均绝不可破坏）
$sentinel = Join-Path $target 'GEMINI.md'
[IO.File]::WriteAllText($sentinel, "# Personal Sentinel`nKEEP_ME_SAFE`n", [Text.UTF8Encoding]::new($false))

# 2) 安装 v1.9.6
Push-Location $BaselineRoot
try {
    & .\install.ps1 -TargetRoot $target 6>$null
} finally {
    Pop-Location
}
$m196 = Get-Content -Raw (Join-Path $target '.state\agy-install-manifest.json') | ConvertFrom-Json
Assert-True ($m196.release_version -eq 'v1.9.6') "基线清单版本应为 v1.9.6，实际: $($m196.release_version)"
$v196Count = @($m196.files.PSObject.Properties).Count
$v196Hashes = @{}
foreach ($p in $m196.files.PSObject.Properties) {
    $fp = Join-Path $target ($p.Name -replace '/', '\')
    $v196Hashes[$p.Name] = (Get-FileHash -Algorithm SHA256 -LiteralPath $fp).Hash.ToLowerInvariant()
}

# 3) 预演新版（不写清单，不改文件）
Push-Location $repoRoot
try {
    $dryJson = (& .\install.ps1 -TargetRoot $target -DryRun) | ConvertFrom-Json
    Assert-True ($dryJson.ok -and $dryJson.dry_run -and $dryJson.release -eq $expectedVer) "DryRun 失败: $($dryJson | ConvertTo-Json -Compress)"
    $mAfterDry = Get-Content -Raw (Join-Path $target '.state\agy-install-manifest.json') | ConvertFrom-Json
    Assert-True ($mAfterDry.release_version -eq 'v1.9.6') "DryRun 不应修改清单"

    # 4) 正式升级到目标版本
    & .\install.ps1 -TargetRoot $target 6>$null
    $m200 = Get-Content -Raw (Join-Path $target '.state\agy-install-manifest.json') | ConvertFrom-Json
    Assert-True ($m200.release_version -eq $expectedVer) "升级后版本应为 $expectedVer"
    Assert-True ($m200.schema_version -eq 3) "清单 schema 应为 3"
    Assert-True ($m200.install_id -and $m200.build_ids) "缺少 install_id 或 build_ids"
    Assert-True ((Test-Path (Join-Path $target 'scripts\core\version.json'))) "缺少 scripts/core/version.json"
    Assert-True ((Test-Path (Join-Path $target 'scripts\work\scope.mjs'))) "缺少 scripts/work/scope.mjs"
    Assert-True ((Test-Path (Join-Path $target 'scripts\work\index-query.mjs'))) "缺少 scripts/work/index-query.mjs"
    Assert-True ((Test-Path (Join-Path $target 'scripts\health\adoption.mjs'))) "缺少 scripts/health/adoption.mjs"
    Assert-True ((Test-Path (Join-Path $target 'skills\gemlatch-web\scripts\cli\receipt.mjs'))) "缺少 gemlatch cli/receipt.mjs"
    Assert-True ((Test-Path (Join-Path $target 'skills\gemlatch-web\scripts\relay\meta.mjs'))) "缺少 gemlatch relay/meta.mjs"
    $backupDir = [string]$m200.last_backup
    Assert-True ($backupDir -and (Test-Path -LiteralPath $backupDir)) "缺少升级备份目录"

    # 验证安装副本体检
    $h = (node scripts/agy-health.mjs --skip-version --effective --short --gemini-home $geminiHome) | ConvertFrom-Json
    Assert-True ($h.ok -and $h.bundle.release -eq $expectedVer -and $h.bundle.ready -eq $true) "升级后体检异常: $($h | ConvertTo-Json -Compress)"
    Assert-True ($h.currentInstall.installId -eq $m200.install_id) "currentInstall.installId 不匹配"

    # 验证独立 SkipPlugins 与 SkipGemlatch 安装冒烟
    $spTarget = Join-Path $runRoot 'skip-plugins'
    & .\install.ps1 -TargetRoot $spTarget -SkipPlugins 6>$null
    Assert-True ((Test-Path (Join-Path $spTarget 'skills\gemlatch-web\scripts\mcp-server.mjs'))) "SkipPlugins 后网页 MCP 缺失"
    $sgTarget = Join-Path $runRoot 'skip-gemlatch'
    & .\install.ps1 -TargetRoot $sgTarget -SkipGemlatch 6>$null
    Assert-True ((Test-Path (Join-Path $sgTarget 'scripts\core\version.json'))) "SkipGemlatch 后核心缺失"

    # 5) 回退到 v1.9.6（使用确切备份目录）并逐字节核对全部原受管文件
    $rb = (& .\install.ps1 -TargetRoot $target -RollbackInstall -RollbackFrom $backupDir) | ConvertFrom-Json
    Assert-True ($rb.ok -eq $true) "回退失败"
    $mRolled = Get-Content -Raw (Join-Path $target '.state\agy-install-manifest.json') | ConvertFrom-Json
    Assert-True ($mRolled.release_version -eq 'v1.9.6') "回退后清单应恢复 v1.9.6"
    Assert-True (-not (Test-Path (Join-Path $target 'scripts\work\scope.mjs'))) "回退后新增文件 scope.mjs 应已移除"
    Assert-True ([IO.File]::ReadAllText($sentinel).Contains('KEEP_ME_SAFE')) "个人哨兵被破坏"
    foreach ($k in $v196Hashes.Keys) {
        $fp = Join-Path $target ($k -replace '/', '\')
        Assert-True (Test-Path -LiteralPath $fp -PathType Leaf) "回退后缺失原文件: $k"
        $actualHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $fp).Hash.ToLowerInvariant()
        Assert-True ($actualHash -eq $v196Hashes[$k]) "回退后文件哈希不一致: $k"
    }
} finally {
    Pop-Location
}

# 6) 独立目标二次安装（幂等）
$idemp = Join-Path $runRoot 'idemp'
Push-Location $repoRoot
try {
    & .\install.ps1 -TargetRoot $idemp 6>$null
    $mA = Get-Content -Raw (Join-Path $idemp '.state\agy-install-manifest.json') | ConvertFrom-Json
    & .\install.ps1 -TargetRoot $idemp 6>$null
    $mB = Get-Content -Raw (Join-Path $idemp '.state\agy-install-manifest.json') | ConvertFrom-Json
    Assert-True ($mA.release_version -eq $expectedVer -and $mB.release_version -eq $expectedVer) "二次安装版本异常"
    Assert-True ($mA.build_ids.work -eq $mB.build_ids.work) "确定性 buildId 二次安装应一致"
} finally {
    Pop-Location
}

$summary = [ordered]@{
    ok = $true
    release = $expectedVer
    v196_files = $v196Count
    v2_files = @($m200.files.PSObject.Properties).Count
    dry_run_new = $dryJson.new_files.Count
    dry_run_update = $dryJson.update_files.Count
    rollback_restored = $rb.restored_files
    rollback_removed = $rb.removed_files
    all_hashes_restored = $true
    sentinel_preserved = $true
}
Write-Output ($summary | ConvertTo-Json -Compress)
} finally {
    Remove-OwnedRunRoot -PathToRemove $runRoot -ExpectedParent $parentRoot -ExpectedToken $ownerToken
}
