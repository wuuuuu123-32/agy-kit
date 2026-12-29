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
    [switch]$RegisterGemlatchMcp,
    [switch]$ForceOverwriteDrifted,
    [switch]$DryRun,
    [switch]$StrictBundle,
    [switch]$RollbackInstall,
    [string]$RollbackFrom = ""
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
        if ($mergedBytes -ge 15000) {
            throw "Refusing $RuleDst : merged rules reach/exceed 15000 B hard limit ($mergedBytes bytes). No changes made."
        }
        Write-Host "[rule] Managed block already up to date ($mergedBytes bytes)" -ForegroundColor Green
        return
    }
    if ($mergedBytes -ge 15000) {
        $over = $mergedBytes - 14999
        throw "Refusing to overwrite $RuleDst : merged rules would be $mergedBytes bytes (over <15000 B hard limit by $over bytes). Trim custom content first; no changes made."
    }

    $stamp = (Get-Date).ToString("yyyyMMdd-HHmmss-fff")
    $bakPath = "$RuleDst.bak.$stamp"
    Write-Utf8NoBom $bakPath $orig
    Write-Utf8NoBom $RuleDst $merged
    Write-Host "[rule] Synced managed block ($action): $origBytes -> $mergedBytes bytes | backup: $bakPath" -ForegroundColor Green
    if ($mergedBytes -ge 13500) {
        Write-Host "[rule] NOTICE: $RuleDst is getting tight ($mergedBytes / 15000 bytes, remaining $(15000 - $mergedBytes) bytes)." -ForegroundColor Yellow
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

if ($DryRun -and ($RollbackRules -or $RollbackInstall)) {
    throw "DryRun cannot be combined with rollback. No changes made."
}
if ($RollbackRules) {
    $ruleDst = Join-Path $TargetRoot "GEMINI.md"
    Restore-GlobalRulesBackup $ruleDst $TargetRoot $BackupFile
    exit 0
}

function Restore-ReleaseBackup([string]$TargetRootDir, [string]$ExplicitBackupDir) {
    $backupsRoot = Join-Path $TargetRootDir ".state\release-backups"
    $chosenDir = $ExplicitBackupDir
    if (-not $chosenDir) {
        if (-not (Test-Path -LiteralPath $backupsRoot -PathType Container)) {
            throw "No release backups found in $backupsRoot"
        }
        $cands = @(Get-ChildItem -LiteralPath $backupsRoot -Directory | Sort-Object Name -Descending)
        if ($cands.Count -eq 0) {
            throw "No release backups found in $backupsRoot"
        }
        $chosenDir = $cands[0].FullName
    }
    $metaFile = Join-Path $chosenDir "rollback-meta.json"
    if (-not (Test-Path -LiteralPath $metaFile -PathType Leaf)) {
        throw "Rollback metadata not found: $metaFile"
    }
    $meta = Read-Utf8NoBom $metaFile | ConvertFrom-Json
    $restoredCount = 0
    $removedCount = 0
    # 仅还原受管程序文件、规则与安装清单；严禁触碰 config.json、notes、任务账本与产出文件。
    foreach ($relKey in @($meta.overwritten_files)) {
        if (-not $relKey) { continue }
        $relWin = ([string]$relKey) -replace '/', '\'
        if ($relWin -match '(^|\\)(notes|\.runtime|\.data|plugin_data)(\\|$)' -or $relWin -match 'config\.json$') { continue }
        $bakSrc = Join-Path (Join-Path $chosenDir "files") $relWin
        $dstPath = Join-Path $TargetRootDir $relWin
        if (Test-Path -LiteralPath $bakSrc -PathType Leaf) {
            $dstParent = Split-Path -Parent $dstPath
            if ($dstParent) { New-Item -ItemType Directory -Force -Path $dstParent | Out-Null }
            Copy-Item -LiteralPath $bakSrc -Destination $dstPath -Force
            $restoredCount += 1
        }
    }
    foreach ($relKey in @($meta.added_files)) {
        if (-not $relKey) { continue }
        $relWin = ([string]$relKey) -replace '/', '\'
        if ($relWin -match '(^|\\)(notes|\.runtime|\.data|plugin_data)(\\|$)' -or $relWin -match 'config\.json$') { continue }
        $dstPath = Join-Path $TargetRootDir $relWin
        if (Test-Path -LiteralPath $dstPath -PathType Leaf) {
            Remove-Item -LiteralPath $dstPath -Force
            $removedCount += 1
        }
    }
    if ($meta.manifest_backup -and (Test-Path -LiteralPath ([string]$meta.manifest_backup) -PathType Leaf)) {
        $mDst = Join-Path $TargetRootDir ".state\agy-install-manifest.json"
        $mParent = Split-Path -Parent $mDst
        if ($mParent) { New-Item -ItemType Directory -Force -Path $mParent | Out-Null }
        Copy-Item -LiteralPath ([string]$meta.manifest_backup) -Destination $mDst -Force
    }
    if ($meta.rule_backup -and (Test-Path -LiteralPath ([string]$meta.rule_backup) -PathType Leaf)) {
        Copy-Item -LiteralPath ([string]$meta.rule_backup) -Destination (Join-Path $TargetRootDir "GEMINI.md") -Force
    }
    $summary = [ordered]@{
        ok             = $true
        action         = "rollback_install"
        backup_dir     = $chosenDir
        restored_files = $restoredCount
        removed_files  = $removedCount
    }
    Write-Output ($summary | ConvertTo-Json -Compress)
}

if ($RollbackInstall) {
    Restore-ReleaseBackup $TargetRoot $RollbackFrom
    exit 0
}

function Get-FileSha256Hex([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return "" }
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $fs = [IO.File]::OpenRead($Path)
    try {
        $bytes = $sha.ComputeHash($fs)
        return ([System.BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
    } finally {
        $fs.Dispose()
        $sha.Dispose()
    }
}

function Load-InstallManifest([string]$ManifestPath) {
    $map = @{}
    if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) { return $map }
    try {
        $raw = Read-Utf8NoBom $ManifestPath
        $obj = $raw | ConvertFrom-Json
        if ($obj -and $obj.files) {
            foreach ($prop in $obj.files.PSObject.Properties) {
                $map[$prop.Name] = [string]$prop.Value
            }
        }
    } catch {}
    return $map
}

function Get-KitVersionMeta([string]$RepoRootDir) {
    $verFile = Join-Path $RepoRootDir "scripts\core\version.json"
    if (-not (Test-Path -LiteralPath $verFile -PathType Leaf)) {
        throw "Missing version source file: $verFile"
    }
    try {
        $parsed = (Read-Utf8NoBom $verFile) | ConvertFrom-Json
    } catch {
        throw "Invalid JSON in version source file: $verFile ($($_.Exception.Message))"
    }
    $ver = [string]$parsed.version
    $msv = [int]$parsed.manifestSchemaVersion
    if (-not $ver -or $ver -notmatch '^v\d+\.\d+\.\d+' -or $msv -lt 1) {
        throw "Invalid version fields in $verFile (version='$ver', manifestSchemaVersion=$msv)"
    }
    return @{
        version = $ver
        manifestSchemaVersion = $msv
    }
}

function Test-SafeManagedRelPath([string]$RelKey) {
    if (-not $RelKey -or $RelKey -notmatch '^(scripts|skills|plugins)/') { return $false }
    if ($RelKey -match '[\\:\x00-\x1f]') { return $false }
    foreach ($seg in ($RelKey -split '/')) {
        if (-not $seg -or $seg -eq '.' -or $seg -eq '..') { return $false }
    }
    return $true
}

function Get-RequiredFilesSpec([string]$RepoRootDir) {
    $specFile = Join-Path $RepoRootDir "scripts\core\required-files.json"
    if (-not (Test-Path -LiteralPath $specFile -PathType Leaf)) {
        throw "Missing required files spec: $specFile"
    }
    try {
        $parsed = (Read-Utf8NoBom $specFile) | ConvertFrom-Json
    } catch {
        throw "Invalid JSON in required files spec: $specFile ($($_.Exception.Message))"
    }
    $coreList = @($parsed.core | Where-Object { $_ -and [string]$_ })
    $glList = @($parsed.gemlatch | Where-Object { $_ -and [string]$_ })
    $pluginMap = @{}
    if ($parsed.plugins) {
        foreach ($prop in $parsed.plugins.PSObject.Properties) {
            $pluginMap[$prop.Name] = @($prop.Value | Where-Object { $_ -and [string]$_ })
            foreach ($pr in $pluginMap[$prop.Name]) {
                if (-not (Test-SafeManagedRelPath ([string]$pr))) {
                    throw "Invalid managed path in required-files.json plugins.$($prop.Name): $pr"
                }
            }
        }
    }
    foreach ($cr in @($coreList + $glList)) {
        if (-not (Test-SafeManagedRelPath ([string]$cr))) {
            throw "Invalid managed path in required-files.json: $cr"
        }
    }
    $profileMap = @{}
    if ($parsed.profiles) {
        foreach ($prop in $parsed.profiles.PSObject.Properties) {
            $profileMap[$prop.Name] = @($prop.Value | Where-Object { $_ -and [string]$_ })
        }
    }
    if ($coreList.Count -eq 0) {
        throw "Empty core required list in $specFile"
    }
    return @{
        core = $coreList
        gemlatch = $glList
        plugins = $pluginMap
        profiles = $profileMap
    }
}

function Resolve-SelectedPlugins([string]$RepoRootDir, [string[]]$RequestedPlugins, [string]$ProfileName, [bool]$SkipPluginsFlag, [bool]$SkipMailboxFlag, [hashtable]$RequiredSpec) {
    $resolved = New-Object System.Collections.Generic.List[string]
    if ($SkipPluginsFlag) { return ,@() }
    $pluginsSrc = Join-Path $RepoRootDir "plugins"
    $selected = if ($RequestedPlugins.Count -gt 0) {
        $RequestedPlugins -split ","
    } elseif ($RequiredSpec.profiles -and $RequiredSpec.profiles.ContainsKey($ProfileName)) {
        @($RequiredSpec.profiles[$ProfileName])
    } elseif ($ProfileName -eq "core") {
        @("token-guard")
    } elseif ($RequiredSpec.plugins -and $RequiredSpec.plugins.Count -gt 0) {
        @($RequiredSpec.plugins.Keys | Sort-Object)
    } else {
        throw "Missing profile '$ProfileName' plugin specification in required-files.json"
    }
    $missingPluginDirs = New-Object System.Collections.Generic.List[string]
    foreach ($req in $selected) {
        $name = ([string]$req).Trim()
        if (-not $name) { continue }
        if ($resolved.Contains($name)) { continue }
        if ($SkipMailboxFlag -and $name -eq "mailbox-notify") { continue }
        $pluginDir = Join-Path $pluginsSrc $name
        if (-not (Test-Path -LiteralPath $pluginDir -PathType Container)) {
            $missingPluginDirs.Add($name)
            continue
        }
        $resolved.Add($name)
    }
    if ($missingPluginDirs.Count -gt 0) {
        throw ("Source integrity check failed: missing required plugin directory(s): " + ($missingPluginDirs -join ', '))
    }
    return ,@($resolved)
}

function Resolve-RepoSourcePath([string]$RepoRootDir, [string]$RelKey) {
    if ($RelKey -eq 'skills/gemlatch-web/SKILL.md') {
        return Join-Path $RepoRootDir 'gemlatch-web\skill\SKILL.md'
    }
    if ($RelKey.StartsWith('skills/gemlatch-web/scripts/')) {
        $sub = $RelKey.Substring('skills/gemlatch-web/scripts/'.Length) -replace '/', '\'
        return Join-Path $RepoRootDir ('gemlatch-web\' + $sub)
    }
    return Join-Path $RepoRootDir ($RelKey -replace '/', '\')
}

function Get-ComponentBuildId([string]$Prefix, [string]$ReleaseVersion, [hashtable]$FilesMap) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $sb = New-Object System.Text.StringBuilder
        [void]$sb.Append($Prefix).Append(':').Append($ReleaseVersion).Append("`n")
        foreach ($k in ($FilesMap.Keys | Where-Object { $_.StartsWith($Prefix) } | Sort-Object)) {
            [void]$sb.Append($k).Append(':').Append([string]$FilesMap[$k]).Append("`n")
        }
        $bytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($sb.ToString()))
        $hex = ([System.BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
        return "$ReleaseVersion-$($hex.Substring(0, 12))"
    } finally {
        $sha.Dispose()
    }
}

function Save-InstallManifest([string]$ManifestPath, [hashtable]$FilesMap, [string]$ReleaseVersion, [int]$ManifestSchemaVersion = 3, [bool]$InstallReady = $true, [string[]]$DriftedSkippedList = @(), [string]$LastBackupDir = "", [string]$InstallId = "", [string[]]$SelectedPluginsList = @()) {
    $sorted = [ordered]@{}
    foreach ($k in ($FilesMap.Keys | Sort-Object)) {
        $sorted[$k] = [string]$FilesMap[$k]
    }
    $buildIds = [ordered]@{
        core_scripts = Get-ComponentBuildId "scripts/" $ReleaseVersion $FilesMap
        work         = Get-ComponentBuildId "scripts/work/" $ReleaseVersion $FilesMap
        health       = Get-ComponentBuildId "scripts/health/" $ReleaseVersion $FilesMap
        gemlatch     = Get-ComponentBuildId "skills/gemlatch-web/" $ReleaseVersion $FilesMap
        plugins      = Get-ComponentBuildId "plugins/" $ReleaseVersion $FilesMap
        workflow     = Get-ComponentBuildId "skills/agy-workflow/" $ReleaseVersion $FilesMap
    }
    $payload = [ordered]@{
        schema_version   = $ManifestSchemaVersion
        gemlatch_managed = (-not $SkipGemlatch -or $FilesMap.ContainsKey("skills/gemlatch-web/SKILL.md"))
        selected_plugins = @($SelectedPluginsList)
        release_version  = $ReleaseVersion
        install_id       = $InstallId
        build_ids        = $buildIds
        install_ready    = $InstallReady
        drifted_skipped  = @($DriftedSkippedList)
        last_backup      = $LastBackupDir
        updated_at       = (Get-Date).ToString("o")
        files            = $sorted
    }
    Write-Utf8NoBom $ManifestPath (($payload | ConvertTo-Json -Depth 6) + "`n")
}

$kitMeta = Get-KitVersionMeta $repoRoot
$releaseVersion = $kitMeta.version
$manifestSchemaVersion = $kitMeta.manifestSchemaVersion
$requiredSpec = Get-RequiredFilesSpec $repoRoot
$selectedPluginsResolved = Resolve-SelectedPlugins -RepoRootDir $repoRoot -RequestedPlugins $Plugins -ProfileName $Profile -SkipPluginsFlag ([bool]$SkipPlugins) -SkipMailboxFlag ([bool]$SkipMailboxNotify) -RequiredSpec $requiredSpec
$expectedSourceRels = New-Object System.Collections.Generic.List[string]
$seenExpected = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
foreach ($rk in $requiredSpec.core) { if ($seenExpected.Add([string]$rk)) { $expectedSourceRels.Add([string]$rk) } }
if (-not $SkipGemlatch) {
    foreach ($rk in $requiredSpec.gemlatch) { if ($seenExpected.Add([string]$rk)) { $expectedSourceRels.Add([string]$rk) } }
}
foreach ($pName in $selectedPluginsResolved) {
    if ($requiredSpec.plugins.ContainsKey($pName)) {
        foreach ($rk in $requiredSpec.plugins[$pName]) {
            if ($seenExpected.Add([string]$rk)) { $expectedSourceRels.Add([string]$rk) }
        }
    }
}
$missingSourceRels = New-Object System.Collections.Generic.List[string]
foreach ($rk in $expectedSourceRels) {
    $srcChk = Resolve-RepoSourcePath $repoRoot $rk
    if (-not (Test-Path -LiteralPath $srcChk -PathType Leaf)) {
        $missingSourceRels.Add($rk)
    }
}
if ($missingSourceRels.Count -gt 0) {
    throw ("Source integrity check failed: missing required file(s): " + ($missingSourceRels -join ', '))
}
$installBatchId = [guid]::NewGuid().ToString("N")

$manifestPath = Join-Path $TargetRoot ".state\agy-install-manifest.json"
$manifestFiles = Load-InstallManifest $manifestPath
$driftStamp = (Get-Date).ToString("yyyyMMdd-HHmmss-fff")
$driftBackupRoot = Join-Path $TargetRoot ".state\drift-backups\$driftStamp"
$releaseBackupRoot = Join-Path $TargetRoot ".state\release-backups\$driftStamp"
$releaseBackupFilesDir = Join-Path $releaseBackupRoot "files"
$releaseManifestBackup = ""
$releaseRuleBackup = ""
$overwrittenRelKeys = New-Object System.Collections.Generic.List[string]
$addedRelKeys = New-Object System.Collections.Generic.List[string]
$driftedSkipped = New-Object System.Collections.Generic.List[string]
$driftedOverwritten = New-Object System.Collections.Generic.List[string]
$dryPlanRetire = New-Object System.Collections.Generic.List[string]
$dryPlanNew = New-Object System.Collections.Generic.List[string]
$dryPlanUpdate = New-Object System.Collections.Generic.List[string]
$dryPlanDrifted = New-Object System.Collections.Generic.List[string]
$dryPlanSame = New-Object System.Collections.Generic.List[string]

function Record-ReleaseBackupFile([string]$Dst, [string]$RelKey) {
    if (-not (Test-Path -LiteralPath $Dst -PathType Leaf)) { return }
    $relWin = $RelKey -replace '/', '\'
    $bakFile = Join-Path $releaseBackupFilesDir $relWin
    $bakParent = Split-Path -Parent $bakFile
    if ($bakParent) { New-Item -ItemType Directory -Force -Path $bakParent | Out-Null }
    Copy-Item -LiteralPath $Dst -Destination $bakFile -Force
}

function Copy-ManagedFile {
    param([string]$Src, [string]$Dst, [string]$RelKey)
    if (-not (Test-Path -LiteralPath $Src -PathType Leaf)) { return }
    $srcHash = Get-FileSha256Hex $Src
    if (Test-Path -LiteralPath $Dst -PathType Leaf) {
        $dstHash = Get-FileSha256Hex $Dst
        if ($dstHash -eq $srcHash) {
            if ($DryRun) {
                $dryPlanSame.Add($RelKey)
                return
            }
            $manifestFiles[$RelKey] = $srcHash
            return
        }
        $lastHash = if ($manifestFiles.ContainsKey($RelKey)) { [string]$manifestFiles[$RelKey] } else { "" }
        # 当目标文件与仓库不同且不同于上次部署哈希（或无历史部署清单）时，视为本地独立热修漂移
        if ($dstHash -ne $lastHash) {
            if ($DryRun) {
                if ($ForceOverwriteDrifted) { $dryPlanUpdate.Add($RelKey) } else { $dryPlanDrifted.Add($RelKey) }
                return
            }
            $bakFile = Join-Path $driftBackupRoot $RelKey
            $bakParent = Split-Path -Parent $bakFile
            if ($bakParent) { New-Item -ItemType Directory -Force -Path $bakParent | Out-Null }
            Copy-Item -LiteralPath $Dst -Destination $bakFile -Force
            if (-not $ForceOverwriteDrifted) {
                $driftedSkipped.Add($RelKey)
                Write-Host "[drift] Skipped locally modified file (backed up): $RelKey" -ForegroundColor Yellow
                return
            }
            $driftedOverwritten.Add($RelKey)
            Write-Host "[drift] Backed up and overwritten drifted file: $RelKey" -ForegroundColor Yellow
        } elseif ($DryRun) {
            $dryPlanUpdate.Add($RelKey)
            return
        }
        Record-ReleaseBackupFile -Dst $Dst -RelKey $RelKey
        $overwrittenRelKeys.Add($RelKey)
    } else {
        if ($DryRun) {
            $dryPlanNew.Add($RelKey)
            return
        }
        $addedRelKeys.Add($RelKey)
    }
    $dstParent = Split-Path -Parent $Dst
    if ($dstParent) { New-Item -ItemType Directory -Force -Path $dstParent | Out-Null }
    Copy-Item -LiteralPath $Src -Destination $Dst -Force
    $manifestFiles[$RelKey] = $srcHash
}

$pluginsDst = Join-Path $TargetRoot "plugins"
$skillsDst = Join-Path $TargetRoot "skills"
$scriptsDst = Join-Path $TargetRoot "scripts"
$workDst = Join-Path $scriptsDst "work"
$benchDst = Join-Path $scriptsDst "bench"
if (-not $DryRun) {
    New-Item -ItemType Directory -Force -Path $pluginsDst, $skillsDst, $scriptsDst, $workDst, $benchDst | Out-Null
    if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
        New-Item -ItemType Directory -Force -Path $releaseBackupRoot | Out-Null
        $releaseManifestBackup = Join-Path $releaseBackupRoot "agy-install-manifest.json"
        Copy-Item -LiteralPath $manifestPath -Destination $releaseManifestBackup -Force
    }
    $curRulePath = Join-Path $TargetRoot "GEMINI.md"
    if (($SyncGlobalRules -or $InstallGlobalRuleTemplate) -and (Test-Path -LiteralPath $curRulePath -PathType Leaf)) {
        New-Item -ItemType Directory -Force -Path $releaseBackupRoot | Out-Null
        $releaseRuleBackup = Join-Path $releaseBackupRoot "GEMINI.md"
        Copy-Item -LiteralPath $curRulePath -Destination $releaseRuleBackup -Force
    }
}

$scriptFiles = @("diagnose.ps1", "agy-energy.ps1", "agy-resume.mjs", "agy-work.mjs", "agy-brief.mjs", "agy-run.ps1", "agy-map.mjs", "agy-read.mjs", "agy-health.mjs", "page-qa.mjs", "course-check.mjs", "HANDOFF.md", "conversation-title-core.mjs", "set-conv-title.mjs")
$benchFiles = @("agy-pairs.mjs", "agy-delivery.mjs", "agy-dashboard.cjs", "agy-audit.cjs", "agy-speed.cjs", "agy-hook-bench.cjs")
$gemlatchFiles = @("run-gemlatch.ps1", "run-background-batch.ps1", "run-swarm.ps1", "plan-swarm.mjs", "model-policy.mjs", "isolated.ps1", "quiet-browser.ps1", "web-auth.mjs", "web-circuit.mjs", "recover-chat.mjs", "batch-ledger.mjs", "batch-runner.mjs", "extract-core.mjs", "progress-state.mjs", "background-text.mjs", "desktop.mjs", "desktop-relay.mjs", "relay-journal.mjs", "relay-policy.mjs", "relay-scan.mjs", "relay-watch.mjs", "relay-host.mjs", "relay-account.mjs", "serve-host.ps1", "relay-win-uia.ps1", "relay-window-watch.ps1", "relay-window-audit.mjs", "relay-win-ui.mjs", "relay-cost.mjs", "relay-await-guard.mjs", "relay-delivery.mjs", "relay-brief.mjs", "relay-raw.mjs", "relay-ui.mjs", "relay-oneshot.mjs", "relay-t3.mjs", "diagnose-ttft.mjs", "verify-office.ps1", "dispatch-desktop.ps1", "handoff.mjs", "gemlatch-cli.mjs", "mcp-server.mjs", "extract-last-reply.mjs", "ensure-gemlatch.ps1", "start-gemlatch-proxy.ps1", "prepare-web.mjs", "cleanup-chat.mjs", "config.example.json", "README.md")

foreach ($sf in $scriptFiles) {
    $srcScript = Join-Path $repoRoot ("scripts\" + $sf)
    if (Test-Path -LiteralPath $srcScript) {
        Copy-ManagedFile -Src $srcScript -Dst (Join-Path $scriptsDst $sf) -RelKey ("scripts/" + $sf)
    }
}
$workSrcDir = Join-Path $repoRoot "scripts\work"
if (Test-Path -LiteralPath $workSrcDir -PathType Container) {
    Get-ChildItem -LiteralPath $workSrcDir -Filter "*.mjs" -File | Sort-Object Name | ForEach-Object {
        Copy-ManagedFile -Src $_.FullName -Dst (Join-Path $workDst $_.Name) -RelKey ("scripts/work/" + $_.Name)
    }
}
foreach ($subDir in @("core", "cli", "health")) {
    $srcSub = Join-Path $repoRoot ("scripts\" + $subDir)
    if (Test-Path -LiteralPath $srcSub -PathType Container) {
        $dstSub = Join-Path $scriptsDst $subDir
        if (-not $DryRun) { New-Item -ItemType Directory -Force -Path $dstSub | Out-Null }
        Get-ChildItem -LiteralPath $srcSub -File | Where-Object { $_.Extension -in @('.mjs', '.cjs', '.js', '.json') } | Sort-Object Name | ForEach-Object {
            Copy-ManagedFile -Src $_.FullName -Dst (Join-Path $dstSub $_.Name) -RelKey ("scripts/$subDir/" + $_.Name)
        }
    }
}
foreach ($bf in $benchFiles) {
    $srcBench = Join-Path $repoRoot ("scripts\bench\" + $bf)
    if (Test-Path -LiteralPath $srcBench) {
        Copy-ManagedFile -Src $srcBench -Dst (Join-Path $benchDst $bf) -RelKey ("scripts/bench/" + $bf)
    }
}

if (-not $SkipGemlatch) {
    $glSkillDst = Join-Path $skillsDst "gemlatch-web"
    $glScriptsDst = Join-Path $glSkillDst "scripts"
    if (-not $DryRun) { New-Item -ItemType Directory -Force -Path $glScriptsDst | Out-Null }

    Copy-ManagedFile -Src (Join-Path $repoRoot "gemlatch-web\skill\SKILL.md") -Dst (Join-Path $glSkillDst "SKILL.md") -RelKey "skills/gemlatch-web/SKILL.md"
    foreach ($f in $gemlatchFiles) {
        Copy-ManagedFile -Src (Join-Path $repoRoot "gemlatch-web\$f") -Dst (Join-Path $glScriptsDst $f) -RelKey ("skills/gemlatch-web/scripts/" + $f)
    }
    foreach ($glSub in @("cli", "relay")) {
        $glSubSrc = Join-Path $repoRoot ("gemlatch-web\" + $glSub)
        if (Test-Path -LiteralPath $glSubSrc -PathType Container) {
            $glSubDst = Join-Path $glScriptsDst $glSub
            if (-not $DryRun) { New-Item -ItemType Directory -Force -Path $glSubDst | Out-Null }
            Get-ChildItem -LiteralPath $glSubSrc -Filter "*.mjs" -File | Sort-Object Name | ForEach-Object {
                Copy-ManagedFile -Src $_.FullName -Dst (Join-Path $glSubDst $_.Name) -RelKey ("skills/gemlatch-web/scripts/$glSub/" + $_.Name)
            }
        }
    }

    $cfgReal = Join-Path $glScriptsDst "config.json"
    if (-not $DryRun -and -not (Test-Path $cfgReal)) {
        Copy-Item (Join-Path $glScriptsDst "config.example.json") $cfgReal
        Write-Host "[gemlatch-web] Created initial config: $cfgReal (please edit local paths & ngrokUrl)" -ForegroundColor Yellow
    }
    if (-not $DryRun) {
        Write-Host "[gemlatch-web] Installed skill & scripts -> $glSkillDst" -ForegroundColor Green
    }
}

# 安装公共工作流 Skill（agy-workflow：①②③⑤⑦ 自然语言入口）
$wfSkillSrc = Join-Path $repoRoot "skills\agy-workflow\SKILL.md"
if (Test-Path -LiteralPath $wfSkillSrc -PathType Leaf) {
    $wfSkillDst = Join-Path $skillsDst "agy-workflow\SKILL.md"
    Copy-ManagedFile -Src $wfSkillSrc -Dst $wfSkillDst -RelKey "skills/agy-workflow/SKILL.md"
    if (-not $DryRun) {
        Write-Host "[agy-workflow] Installed skill -> $(Split-Path -Parent $wfSkillDst)" -ForegroundColor Green
    }
}

# 安装自主验证闭环 Skill（autonomous-verify-loop：结构化回执 + fail-closed 机械校验）
$avSkillSrcDir = Join-Path $repoRoot "skills\autonomous-verify-loop"
if (Test-Path -LiteralPath $avSkillSrcDir -PathType Container) {
    $avSkillDstDir = Join-Path $skillsDst "autonomous-verify-loop"
    Get-ChildItem -LiteralPath $avSkillSrcDir -Recurse -File | Sort-Object FullName | ForEach-Object {
        $rel = $_.FullName.Substring($avSkillSrcDir.Length + 1)
        if ($_.Name -like 'test-*.mjs' -or $_.Name -like '*.bak*') { return }
        Copy-ManagedFile -Src $_.FullName -Dst (Join-Path $avSkillDstDir $rel) -RelKey ("skills/autonomous-verify-loop/" + ($rel -replace '\\', '/'))
    }
    if (-not $DryRun) {
        Write-Host "[autonomous-verify-loop] Installed skill & scripts -> $avSkillDstDir" -ForegroundColor Green
    }
}

# Only retire unmodified managed files. Preserve local edits even on forced upgrades.
foreach ($retiredRel in @("scripts/work/study.mjs", "scripts/work/case.mjs")) {
    if (-not $manifestFiles.ContainsKey($retiredRel)) { continue }
    $retiredDst = Join-Path $TargetRoot $retiredRel
    if (Test-Path -LiteralPath $retiredDst -PathType Leaf) {
        if ((Get-FileSha256Hex $retiredDst) -ne $manifestFiles[$retiredRel]) {
            if ($DryRun) { $dryPlanDrifted.Add($retiredRel) }
            else { $driftedSkipped.Add($retiredRel) }
            continue
        }
        if ($DryRun) { $dryPlanRetire.Add($retiredRel); continue }
        Record-ReleaseBackupFile -Dst $retiredDst -RelKey $retiredRel
        $overwrittenRelKeys.Add($retiredRel)
        Remove-Item -LiteralPath $retiredDst -Force
        Write-Host "[cleanup] Retired managed module: $retiredRel" -ForegroundColor Yellow
    }
    if (-not $DryRun) { $manifestFiles.Remove($retiredRel) }
}

$installedPlugins = @()
if (-not $SkipPlugins) {
    $pluginsSrc = Join-Path $repoRoot "plugins"
    $framesCopied = $false
    foreach ($name in $selectedPluginsResolved) {
        if ($installedPlugins -contains $name) { continue }
        $src = Join-Path $pluginsSrc $name
        if (-not $framesCopied -and (Test-Path -LiteralPath (Join-Path $src "scripts/mcp-server.mjs"))) {
            $framesCopied = $true
            Copy-ManagedFile -Src (Join-Path $pluginsSrc "mcp-frames.mjs") -Dst (Join-Path $pluginsDst "mcp-frames.mjs") -RelKey "plugins/mcp-frames.mjs"
        }
        $dst = Join-Path $pluginsDst $name
        if (-not $DryRun) { New-Item -ItemType Directory -Force -Path $dst | Out-Null }
        Get-ChildItem $src -Recurse -File | ForEach-Object {
            $rel = $_.FullName.Substring($src.Length + 1)
            if ($rel -match '(^|[\\/])(notes|\.state|\.data|\.runtime)([\\/]|$)' -or
                $_.Name -in @('config.json','skills-map.json') -or $_.Name -like '*.bak*') { return }
            $outFile = Join-Path $dst $rel
            if (-not $DryRun) { New-Item -ItemType Directory -Force -Path (Split-Path $outFile) | Out-Null }
            if ($_.Name -eq "mcp_config.json" -and (Test-Path -LiteralPath $outFile)) { return }
            if ($_.Name -eq "mcp_config.json") {
                if ($DryRun) {
                    $dryPlanNew.Add("plugins/" + $name + "/mcp_config.json")
                } else {
                    Copy-Item -LiteralPath $_.FullName -Destination $outFile -Force
                    $txt = (Get-Content -Raw -Encoding UTF8 $outFile).Replace("__PLUGIN_ROOT__", ($dst -replace '\\', '/'))
                    [IO.File]::WriteAllText($outFile, $txt, [System.Text.UTF8Encoding]::new($false))
                }
            } else {
                $relKey = ("plugins/" + $name + "/" + ($rel -replace '\\', '/'))
                Copy-ManagedFile -Src $_.FullName -Dst $outFile -RelKey $relKey
            }
        }
        $installedPlugins += $name
        if (-not $DryRun) { Write-Host "[plugin] Installed $name -> $dst" -ForegroundColor Green }
    }
}

if ($DryRun) {
    $rulesPlan = $null
    if ($SyncGlobalRules) {
        $ruleDstDry = Join-Path $TargetRoot "GEMINI.md"
        $tplPathDry = Join-Path $repoRoot "rules\GEMINI.example.md"
        if (Test-Path -LiteralPath $tplPathDry -PathType Leaf) {
            $tplRawDry = Read-Utf8NoBom $tplPathDry
            $bMark = "<!-- AGY-KIT:BEGIN -->"
            $eMark = "<!-- AGY-KIT:END -->"
            $tb = [regex]::Matches($tplRawDry, [regex]::Escape($bMark))
            $te = [regex]::Matches($tplRawDry, [regex]::Escape($eMark))
            if ($tb.Count -eq 1 -and $te.Count -eq 1 -and $te[0].Index -gt $tb[0].Index) {
                $blk = $tplRawDry.Substring($tb[0].Index, ($te[0].Index + $eMark.Length) - $tb[0].Index)
                if (Test-Path -LiteralPath $ruleDstDry -PathType Leaf) {
                    $origDry = Read-Utf8NoBom $ruleDstDry
                    $ob = [regex]::Matches($origDry, [regex]::Escape($bMark))
                    $oe = [regex]::Matches($origDry, [regex]::Escape($eMark))
                    if ($ob.Count -eq 1 -and $oe.Count -eq 1 -and $oe[0].Index -gt $ob[0].Index) {
                        $eolDry = if ($origDry.Contains("`r`n")) { "`r`n" } else { "`n" }
                        $blkNorm = if ($eolDry -eq "`r`n") { ($blk -replace "`r?`n", "`r`n") } else { ($blk -replace "`r`n", "`n") }
                        $beforeDry = $origDry.Substring(0, $ob[0].Index)
                        $afterDry = $origDry.Substring($oe[0].Index + $eMark.Length)
                        $mergedDry = $beforeDry + $blkNorm + $afterDry
                        $beforeBytes = $utf8NoBom.GetByteCount($origDry)
                        $afterBytes = $utf8NoBom.GetByteCount($mergedDry)
                        $rulesPlan = [ordered]@{
                            action           = if ($origDry -ceq $mergedDry) { "unchanged" } else { "update_managed_block" }
                            beforeBytes      = $beforeBytes
                            afterBytes       = $afterBytes
                            savedBytes       = $beforeBytes - $afterBytes
                            budgetLimit      = 15000
                            budgetRemaining  = 15000 - $afterBytes
                            outsideUnchanged = $true
                            withinHardLimit  = ($afterBytes -lt 15000)
                        }
                    } else {
                        $rulesPlan = [ordered]@{ action = "needs_manual_check"; markerError = "invalid_or_missing_markers" }
                    }
                } else {
                    $afterBytes = $utf8NoBom.GetByteCount($tplRawDry)
                    $rulesPlan = [ordered]@{
                        action           = "create_from_template"
                        beforeBytes      = 0
                        afterBytes       = $afterBytes
                        savedBytes       = 0
                        budgetLimit      = 15000
                        budgetRemaining  = 15000 - $afterBytes
                        outsideUnchanged = $true
                        withinHardLimit  = ($afterBytes -lt 15000)
                    }
                }
            }
        }
    }
    $dryResult = [ordered]@{
        ok             = $true
        dry_run        = $true
        target_root    = $TargetRoot
        release        = $releaseVersion
        would_be_ready = ($dryPlanDrifted.Count -eq 0)
        retire_files   = @($dryPlanRetire)
        new_files      = @($dryPlanNew)
        update_files   = @($dryPlanUpdate)
        drifted_skip   = @($dryPlanDrifted)
        same_count     = $dryPlanSame.Count
    }
    if ($null -ne $rulesPlan) {
        $dryResult['rules'] = $rulesPlan
    }
    Write-Output ($dryResult | ConvertTo-Json -Depth 5 -Compress)
    exit 0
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
foreach ($rk in $requiredSpec.core) {
    $requiredChecks.Add((Join-Path $TargetRoot ($rk -replace '/', '\')))
}
foreach ($sf in $scriptFiles) {
    $requiredChecks.Add((Join-Path $scriptsDst $sf))
}
$workSrcCheckDir = Join-Path $repoRoot "scripts\work"
if (Test-Path -LiteralPath $workSrcCheckDir -PathType Container) {
    Get-ChildItem -LiteralPath $workSrcCheckDir -Filter "*.mjs" -File | Sort-Object Name | ForEach-Object {
        $requiredChecks.Add((Join-Path $workDst $_.Name))
    }
}
foreach ($subDir in @("core", "cli", "health")) {
    $srcSubCheck = Join-Path $repoRoot ("scripts\" + $subDir)
    if (Test-Path -LiteralPath $srcSubCheck -PathType Container) {
        Get-ChildItem -LiteralPath $srcSubCheck -File | Where-Object { $_.Extension -in @('.mjs', '.cjs', '.js', '.json') } | Sort-Object Name | ForEach-Object {
            $requiredChecks.Add((Join-Path (Join-Path $scriptsDst $subDir) $_.Name))
        }
    }
}
foreach ($bf in $benchFiles) {
    $requiredChecks.Add((Join-Path $benchDst $bf))
}
if (-not $SkipGemlatch) {
    foreach ($rk in $requiredSpec.gemlatch) {
        $requiredChecks.Add((Join-Path $TargetRoot ($rk -replace '/', '\')))
    }
    $requiredChecks.Add((Join-Path $skillsDst "gemlatch-web\SKILL.md"))
    foreach ($f in $gemlatchFiles) {
        $requiredChecks.Add((Join-Path $skillsDst ("gemlatch-web\scripts\" + $f)))
    }
    foreach ($glSub in @("cli", "relay")) {
        $glSubCheck = Join-Path $repoRoot ("gemlatch-web\" + $glSub)
        if (Test-Path -LiteralPath $glSubCheck -PathType Container) {
            Get-ChildItem -LiteralPath $glSubCheck -Filter "*.mjs" -File | Sort-Object Name | ForEach-Object {
                $requiredChecks.Add((Join-Path $skillsDst ("gemlatch-web\scripts\$glSub\" + $_.Name)))
            }
        }
    }
}
$wfSkillCheck = Join-Path $repoRoot "skills\agy-workflow\SKILL.md"
if (Test-Path -LiteralPath $wfSkillCheck -PathType Leaf) {
    $requiredChecks.Add((Join-Path $skillsDst "agy-workflow\SKILL.md"))
}
$avSkillCheckDir = Join-Path $repoRoot "skills\autonomous-verify-loop"
if (Test-Path -LiteralPath $avSkillCheckDir -PathType Container) {
    foreach ($avf in @("SKILL.md", "scripts\auto-verify.mjs", "scripts\receipts.mjs", "references\feature-maps.md", "references\human-boundary.md", "references\eval-playbook.md")) {
        $requiredChecks.Add((Join-Path $skillsDst ("autonomous-verify-loop\" + $avf)))
    }
}
foreach ($pName in $installedPlugins) {
    $requiredChecks.Add((Join-Path $pluginsDst ($pName + "\plugin.json")))
    if ($requiredSpec.plugins.ContainsKey($pName)) {
        foreach ($rk in $requiredSpec.plugins[$pName]) {
            $requiredChecks.Add((Join-Path $TargetRoot ($rk -replace '/', '\')))
        }
    }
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

$installReady = ($driftedSkipped.Count -eq 0)
$savedBackupDir = ""
if ($overwrittenRelKeys.Count -gt 0 -or $addedRelKeys.Count -gt 0 -or $releaseManifestBackup -or $releaseRuleBackup) {
    New-Item -ItemType Directory -Force -Path $releaseBackupRoot | Out-Null
    $rbMeta = [ordered]@{
        schema_version    = 1
        release_version   = $releaseVersion
        install_id        = $installBatchId
        created_at        = (Get-Date).ToString("o")
        overwritten_files = @($overwrittenRelKeys)
        added_files       = @($addedRelKeys)
        manifest_backup   = $releaseManifestBackup
        rule_backup       = $releaseRuleBackup
    }
    Write-Utf8NoBom (Join-Path $releaseBackupRoot "rollback-meta.json") (($rbMeta | ConvertTo-Json -Depth 6) + "`n")
    $savedBackupDir = $releaseBackupRoot
}

# 对安装副本关键入口执行安全 --help 冒烟（置于 rollback-meta 落盘之后、manifest 更新之前）
$smokeEntries = New-Object System.Collections.Generic.List[string]
$smokeEntries.Add((Join-Path $scriptsDst "agy-work.mjs"))
$smokeEntries.Add((Join-Path $scriptsDst "agy-health.mjs"))
$smokeEntries.Add((Join-Path $scriptsDst "agy-map.mjs"))
if (-not $SkipGemlatch) {
    $smokeEntries.Add((Join-Path $skillsDst "gemlatch-web\scripts\gemlatch-cli.mjs"))
}
foreach ($se in $smokeEntries) {
    $smokeOut = & node $se --help 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw ("Install entrypoint smoke check failed for " + $se + " (exit=" + $LASTEXITCODE + "): " + ($smokeOut -join ' '))
    }
}

Save-InstallManifest -ManifestPath $manifestPath -FilesMap $manifestFiles -ReleaseVersion $releaseVersion -ManifestSchemaVersion $manifestSchemaVersion -InstallReady $installReady -DriftedSkippedList @($driftedSkipped) -LastBackupDir $savedBackupDir -InstallId $installBatchId -SelectedPluginsList @($installedPlugins)
if ($driftedSkipped.Count -gt 0) {
    Write-Host ("[drift] SUMMARY: skipped " + $driftedSkipped.Count + " drifted file(s): " + ($driftedSkipped -join ', ') + " | retained in place") -ForegroundColor Yellow
    Write-Host ("[install] NOT READY (mixed version): " + $driftedSkipped.Count + " drifted file(s) skipped") -ForegroundColor Yellow
}
if ($driftedOverwritten.Count -gt 0) {
    Write-Host ("[drift] SUMMARY: overwritten " + $driftedOverwritten.Count + " drifted file(s): " + ($driftedOverwritten -join ', ') + " | backup: " + $driftBackupRoot) -ForegroundColor Yellow
}
if ($StrictBundle -and -not $installReady) {
    Write-Host "[install] StrictBundle aborted with exit 2 (mixed version detected)." -ForegroundColor Red
    exit 2
}

Write-Host ""
Write-Host "Done! Restart or open a new Antigravity conversation to pick up installed plugins & skills." -ForegroundColor Cyan
