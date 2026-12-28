param([Parameter(Mandatory=$true)][string]$Root)
$ErrorActionPreference = 'Stop'
$install = Join-Path (Split-Path $PSScriptRoot) 'install.ps1'
$target = Join-Path $Root 'config'
function Assert-InstallResult($condition, $message) {
    if (-not $condition) { throw $message }
}
function Read-BundleState {
    $r = node scripts/agy-health.mjs --skip-version --effective --gemini-home $Root | ConvertFrom-Json
    Assert-InstallResult ($LASTEXITCODE -eq 0 -and $r.ok) 'health check failed'
    return $r.effective.install_drift
}

$plan = & $install -TargetRoot $target -DryRun | ConvertFrom-Json
Assert-InstallResult ($plan.new_files.Count -eq @($plan.new_files | Sort-Object -Unique).Count) 'duplicate files in plan'
Assert-InstallResult (-not (Test-Path -LiteralPath $target)) 'preview wrote data'
& $install -TargetRoot $target -Profile core -SkipGemlatch 6>$null
Assert-InstallResult (Read-BundleState).bundle_ready 'intentionally skipped web module should not be missing'

$managed = Join-Path $target 'scripts/agy-work.mjs'
Rename-Item -LiteralPath $managed -NewName 'agy-work.off'
$state = Read-BundleState
Assert-InstallResult (-not $state.bundle_ready -and $state.missing_required -contains 'scripts/agy-work.mjs') 'missing script not reported'
Rename-Item -LiteralPath (Join-Path $target 'scripts/agy-work.off') -NewName 'agy-work.mjs'

$manifestPath = Join-Path $target '.state/agy-install-manifest.json'
$manifest = [IO.File]::ReadAllText($manifestPath) | ConvertFrom-Json
foreach ($name in 'case','study') {
    $file = Join-Path $target "scripts/work/$name.mjs"
    [IO.File]::WriteAllText($file, 'original')
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($file))).Replace('-', '') }
    finally { $sha.Dispose() }
    $manifest.files | Add-Member -NotePropertyName "scripts/work/$name.mjs" -NotePropertyValue $digest
}
[IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 6))
$custom = Join-Path $target 'scripts/work/study.mjs'
$old = Join-Path $target 'scripts/work/case.mjs'
[IO.File]::WriteAllText($custom, 'local')
$argsForInstall = @{TargetRoot=$target; Profile='core'; SkipGemlatch=$true}
$plan = & $install @argsForInstall -DryRun | ConvertFrom-Json
Assert-InstallResult ($plan.retire_files -contains 'scripts/work/case.mjs' -and $plan.drifted_skip -contains 'scripts/work/study.mjs') 'retirement plan incomplete'
Assert-InstallResult (Test-Path -LiteralPath $old) 'preview removed file'
& $install @argsForInstall 6>$null
Assert-InstallResult (([IO.File]::ReadAllText($custom) -eq 'local') -and -not (Test-Path -LiteralPath $old)) 'retirement mismatch'
foreach ($mode in 'RollbackRules','RollbackInstall') {
    $flag = @{$mode=$true}
    $rejected = $false
    try { & $install -TargetRoot $target @flag -DryRun | Out-Null }
    catch { $rejected = $_.Exception.Message -like '*DryRun*' }
    Assert-InstallResult ($rejected -and -not (Test-Path -LiteralPath $old)) 'rollback must reject dry-run'
}
& $install -TargetRoot $target -RollbackInstall | Out-Null
Assert-InstallResult (([IO.File]::ReadAllText($old) -eq 'original') -and ([IO.File]::ReadAllText($custom) -eq 'local')) 'rollback failed to restore retired file'
'PASS install preview + partial profile + missing files + retirement rollback'
