param([switch]$HostOnly)
$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 的重定向默认编码可能不匹配 Node UTF-8 输出。
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Set-Location (Split-Path $PSScriptRoot)
$d = Join-Path $env:TEMP ('agy-check-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $d | Out-Null
function Assert-True($v, $why) { if (-not $v) { throw $why } }

# 1) Install core & full (including scripts/ and integrity verification)
foreach ($p in 'core', 'full') {
    & ./install.ps1 -TargetRoot "$d/$p" -Profile $p -InstallGlobalRuleTemplate 6>$null
    foreach ($f in 'run-gemlatch.ps1', 'run-background-batch.ps1', 'run-swarm.ps1', 'plan-swarm.mjs', 'web-auth.mjs', 'web-circuit.mjs', 'recover-chat.mjs', 'batch-ledger.mjs', 'batch-runner.mjs', 'extract-core.mjs', 'progress-state.mjs', 'desktop-relay.mjs', 'relay-journal.mjs', 'relay-policy.mjs', 'relay-scan.mjs', 'relay-watch.mjs', 'relay-host.mjs', 'relay-account.mjs', 'serve-host.ps1', 'relay-win-uia.ps1', 'relay-window-watch.ps1', 'relay-window-audit.mjs', 'relay-win-ui.mjs', 'relay-cost.mjs', 'relay-await-guard.mjs', 'relay-delivery.mjs', 'relay-brief.mjs', 'relay-raw.mjs', 'relay-ui.mjs', 'relay-oneshot.mjs', 'relay-t3.mjs', 'diagnose-ttft.mjs', 'handoff.mjs', 'gemlatch-cli.mjs', 'mcp-server.mjs', 'extract-last-reply.mjs', 'prepare-web.mjs', 'cleanup-chat.mjs') {
        Assert-True (Test-Path "$d/$p/skills/gemlatch-web/scripts/$f") "missing gemlatch $f in $p"
    }
    Assert-True (Test-Path "$d/$p/skills/gemlatch-web/references/troubleshooting.md") "missing gemlatch troubleshooting ref in $p"
    foreach ($sf in 'diagnose.ps1', 'agy-energy.ps1', 'agy-resume.mjs', 'agy-work.mjs', 'agy-brief.mjs', 'agy-run.ps1', 'agy-map.mjs', 'agy-read.mjs', 'agy-health.mjs', 'page-qa.mjs', 'course-check.mjs', 'HANDOFF.md', 'conversation-title-core.mjs', 'set-conv-title.mjs') {
        Assert-True (Test-Path "$d/$p/scripts/$sf") "missing script $sf in $p"
    }
    foreach ($wf in 'redact.mjs', 'db.mjs', 'tasks.mjs', 'prefs.mjs', 'trace.mjs', 'review.mjs', 'build-id.mjs', 'verify.mjs', 'evidence.mjs', 'reconcile.mjs', 'snapshot.mjs', 'resume-check.mjs') {
        Assert-True (Test-Path "$d/$p/scripts/work/$wf") "missing work script $wf in $p"
    }
    Assert-True (Test-Path "$d/$p/skills/agy-workflow/SKILL.md") "missing agy-workflow skill in $p"
    foreach ($avf in 'SKILL.md', 'scripts/auto-verify.mjs', 'scripts/receipts.mjs', 'references/feature-maps.md', 'references/human-boundary.md', 'references/eval-playbook.md') {
        Assert-True (Test-Path "$d/$p/skills/autonomous-verify-loop/$avf") "missing autonomous-verify-loop $avf in $p"
    }
    foreach ($bf in 'agy-pairs.mjs', 'agy-delivery.mjs', 'agy-dashboard.cjs', 'agy-audit.cjs', 'agy-speed.cjs', 'agy-hook-bench.cjs') {
        Assert-True (Test-Path "$d/$p/scripts/bench/$bf") "missing bench script $bf in $p"
    }
    $expected = if ($p -eq 'core') { 1 } else { 9 }
    Assert-True (@(Get-ChildItem "$d/$p/plugins" -Directory).Count -eq $expected) "plugin count mismatch for $p"
    if ($p -eq 'full') {
        Assert-True (Test-Path "$d/$p/plugins/quality-gate/scripts/hook.mjs") "missing quality-gate hook in $p"
        Assert-True (Test-Path "$d/$p/plugins/personal-skills/skill-adaptations.json") "missing personal-skills adaptations in $p"
    }
}
& ./install.ps1 -TargetRoot "$d/selected" -Plugins @('personal-memory','mailbox-notify') -SkipMailboxNotify 6>$null
Assert-True (Test-Path "$d/selected/plugins/personal-memory/scripts/mcp-server.mjs") 'missing selected plugin'
Assert-True (Test-Path "$d/selected/plugins/mcp-frames.mjs") 'missing shared module'
Assert-True (-not (Test-Path "$d/selected/plugins/mailbox-notify")) 'unexpected mailbox'
$noteDir = New-Item -ItemType Directory -Force -Path "$d/selected/plugins/personal-memory/notes"
[IO.File]::WriteAllText("$noteDir/keep.md", 'preserve')
$localMcp = "$d/selected/plugins/personal-memory/mcp_config.json"
Assert-True (-not [IO.File]::ReadAllText($localMcp).Contains('__PLUGIN_ROOT__')) 'unresolved plugin path'
[IO.File]::WriteAllText($localMcp, '{"mcpServers":{},"local":true}')
& ./install.ps1 -TargetRoot "$d/selected" -Plugins personal-memory 6>$null
Assert-True ([IO.File]::ReadAllText($localMcp) -eq '{"mcpServers":{},"local":true}') 'custom MCP config lost'
Assert-True ([IO.File]::ReadAllText("$noteDir/keep.md") -eq 'preserve') 'note lost on reinstall'
'{"jsonrpc":"2.0","method":"initialize","id":7}' | node "$d/selected/plugins/personal-memory/scripts/mcp-server.mjs" | ConvertFrom-Json | ForEach-Object { Assert-True ($_.id -eq 7) 'installed plugin failed' }
Assert-True ($LASTEXITCODE -eq 0) 'installed plugin startup'
node tests/installed-mcp.mjs "$d/full"
Assert-True ($LASTEXITCODE -eq 0) 'installed MCP discovery failed'
node tests/tasks.mjs "$d/full/plugins/open-artifacts/scripts/tasks.mjs"
Assert-True ($LASTEXITCODE -eq 0) 'tasks failed'
node tests/resume.mjs "$d/full/scripts/agy-resume.mjs"
Assert-True ($LASTEXITCODE -eq 0) 'resume failed'
node tests/quiet-recovery.mjs "$d/full"
Assert-True ($LASTEXITCODE -eq 0) 'quiet recovery failed'
node tests/dashboard.cjs "$d/full/scripts/bench/agy-dashboard.cjs"
Assert-True ($LASTEXITCODE -eq 0) 'dashboard failed'
& ./tests/energy.ps1 "$d/full/scripts/agy-energy.ps1"
node tests/brief.mjs "$d/full/scripts/agy-brief.mjs"
Assert-True ($LASTEXITCODE -eq 0) 'agy-brief failed'
node tests/agy-map.mjs "$d/full/scripts/agy-map.mjs"
Assert-True ($LASTEXITCODE -eq 0) 'agy-map failed'
if (-not $HostOnly) {
node --test tests/v181-enhancements.mjs
Assert-True ($LASTEXITCODE -eq 0) 'v181 enhancements failed'
}
if (-not $HostOnly) {
node --test tests/v190-step1.mjs
Assert-True ($LASTEXITCODE -eq 0) 'v190 step1 tests failed'
}
if (-not $HostOnly) {
node --test tests/v190-step2.mjs
Assert-True ($LASTEXITCODE -eq 0) 'v190 step2 tests failed'
}
if (-not $HostOnly) {
node --test tests/v190-step3.mjs
Assert-True ($LASTEXITCODE -eq 0) 'v190 step3 tests failed'
}
if (-not $HostOnly) {
node --test tests/v190-step4.mjs
Assert-True ($LASTEXITCODE -eq 0) 'v190 step4 tests failed'
}
if (-not $HostOnly) {
node --test tests/v190-step5.mjs
Assert-True ($LASTEXITCODE -eq 0) 'v190 step5 tests failed'
}
if (-not $HostOnly) {
node --test tests/v190-step6.mjs
Assert-True ($LASTEXITCODE -eq 0) 'v190 step6 tests failed'
}
if (-not $HostOnly) {
node --test tests/v191-community-and-core.mjs
Assert-True ($LASTEXITCODE -eq 0) 'v191 community and core tests failed'
}
if (-not $HostOnly) {
node --test tests/v192-reliability-and-recovery.mjs
Assert-True ($LASTEXITCODE -eq 0) 'v192 reliability and recovery tests failed'
}
if (-not $HostOnly) {
node --test tests/v193-batch-and-cleanup.mjs
Assert-True ($LASTEXITCODE -eq 0) 'v193 batch and cleanup tests failed'
}
if (-not $HostOnly) {
node --test tests/v1931-progress-and-mode.mjs
Assert-True ($LASTEXITCODE -eq 0) 'v1931 progress and mode tests failed'
}
if (-not $HostOnly) {
node --test tests/v1932-thinking-and-timeline.mjs
Assert-True ($LASTEXITCODE -eq 0) 'v1932 thinking and timeline tests failed'
}
if (-not $HostOnly) {
node --test tests/v194-desktop-relay.mjs
Assert-True ($LASTEXITCODE -eq 0) 'v194 desktop relay tests failed'
}
if (-not $HostOnly) {
node --test tests/relay-watch.mjs tests/relay-host.mjs tests/relay-continue.mjs tests/relay-m1.mjs tests/relay-m2.mjs tests/relay-m3.mjs tests/relay-m4.mjs tests/relay-r2.mjs tests/relay-window.mjs tests/p0.mjs tests/relay-raw.mjs tests/course-check.mjs tests/p1-acceptance.mjs tests/p1-contracts.mjs
Assert-True ($LASTEXITCODE -eq 0) 'relay watch failed'
}
'PASS install core/full + scripts + selected'

& ./tests/install-maintenance.ps1 -Root "$d/maintenance"

# 2) token-guard v2: 68KB tail, dedup, phase reset (280->55 and 220->135), 1M cache, overwrite head-hash, 4MB+ cold start, RTK strict flags
$log = "$d/data.jsonl"
$convId = 'test-conv-1'
$evt = @{ hookEventName = 'PreInvocation'; invocationNum = 0; transcriptPath = $log; artifactDirectoryPath = $d; conversationId = $convId } | ConvertTo-Json -Compress
function Read-Guard($payload = $evt) { $payload | node plugins/token-guard/scripts/hook.mjs }

[IO.File]::WriteAllText($log, '{"type":"PLANNER_RESPONSE","input_tokens":8000,"cache_read_tokens":155000}' + "`n", [Text.UTF8Encoding]::new($false))
[IO.File]::AppendAllText($log, (@{ x = 'x' * 68000 } | ConvertTo-Json -Compress) + "`n", [Text.UTF8Encoding]::new($false))
$res1 = Read-Guard
Assert-True ($res1 -match '163K') "long tool tail missed: got $res1"
Assert-True ((Read-Guard) -eq '{}') 'duplicate alert not suppressed'

'{"type":"PLANNER_RESPONSE","input_tokens":5000,"cache_read_tokens":50000}' | Add-Content -Encoding UTF8 $log
$null = Read-Guard
$sha = [System.Security.Cryptography.SHA256]::Create()
$convHash = ([System.BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($convId))) -replace '-', '').ToLower().Substring(0, 8)
$stateFile = "$d/scratch/.token_guard_v2_$convHash.json"
$state = Get-Content -Encoding UTF8 $stateFile -Raw | ConvertFrom-Json
Assert-True ($state.cache -eq 50000 -and $state.calls -eq 1) 'steep compact reset failed'

1..11 | ForEach-Object { '{"type":"PLANNER_RESPONSE","input_tokens":5000,"cache_read_tokens":95000}' | Add-Content -Encoding UTF8 $log }
Assert-True ((Read-Guard) -match '1095K') '1M cache alert missed'

# Same-path overwrite with larger content must reset via head hash
$newLines = @(
    '{"type":"PLANNER_RESPONSE","input_tokens":4000,"cache_read_tokens":120000}'
    (@{ pad = 'p' * 5000 } | ConvertTo-Json -Compress)
)
[IO.File]::WriteAllText($log, ($newLines -join "`n") + "`n", [Text.UTF8Encoding]::new($false))
Assert-True ((Read-Guard) -match '124K') 'overwrite head-hash reset missed'

# Moderate compact (220K -> 135K twice)
'{"type":"PLANNER_RESPONSE","input_tokens":10000,"cache_read_tokens":210000}' | Add-Content -Encoding UTF8 $log
$null = Read-Guard
'{"type":"PLANNER_RESPONSE","input_tokens":5000,"cache_read_tokens":130000}' | Add-Content -Encoding UTF8 $log
$null = Read-Guard
$sBeforeSecond = Get-Content -Encoding UTF8 $stateFile -Raw | ConvertFrom-Json
Assert-True ($sBeforeSecond.calls -gt 2) 'single drop should not reset'
'{"type":"PLANNER_RESPONSE","input_tokens":5000,"cache_read_tokens":130000}' | Add-Content -Encoding UTF8 $log
$null = Read-Guard
$sAfterSecond = Get-Content -Encoding UTF8 $stateFile -Raw | ConvertFrom-Json
Assert-True ($sAfterSecond.calls -eq 1 -and $sAfterSecond.cache -eq 130000) 'two-step compact reset failed'

# 5MB cold start log
$bigLog = "$d/big.jsonl"
$swBig = [Diagnostics.Stopwatch]::StartNew()
$fsBig = [IO.File]::OpenWrite($bigLog)
$chunk = [Text.Encoding]::UTF8.GetBytes(('{"x":"' + ('a' * 4000) + '"}' + "`n"))
for ($i = 0; $i -lt 1250; $i++) { $fsBig.Write($chunk, 0, $chunk.Length) }
$tailLine = [Text.Encoding]::UTF8.GetBytes('{"type":"PLANNER_RESPONSE","input_tokens":10000,"cache_read_tokens":120000}' + "`n")
$fsBig.Write($tailLine, 0, $tailLine.Length)
$fsBig.Close()
$evtBig = @{ hookEventName = 'PreInvocation'; invocationNum = 0; transcriptPath = $bigLog; artifactDirectoryPath = $d; conversationId = 'big-conv' } | ConvertTo-Json -Compress
Assert-True ((Read-Guard $evtBig) -match '130K') '5MB cold start failed'
$swBig.Stop()
Assert-True ($swBig.ElapsedMilliseconds -lt 5000) '5MB cold start too slow'

# hooks.json: PreInvocation only (no PreToolUse overhead) + PreToolUse pass-through + idle-gap alert
$hooksCfg = Get-Content -Encoding UTF8 plugins/token-guard/hooks.json -Raw | ConvertFrom-Json
Assert-True ($hooksCfg.'token-guard'.PreInvocation.Count -eq 1) 'PreInvocation hook registration missing'
Assert-True (-not $hooksCfg.'token-guard'.PSObject.Properties['PreToolUse']) 'PreToolUse hook should be removed'

$preToolPayload = @{ hookEventName = 'PreToolUse'; toolCall = @{ name = 'run_command'; args = @{ CommandLine = 'git status -sb' } } } | ConvertTo-Json -Compress -Depth 5
$preToolRes = ($preToolPayload | node plugins/token-guard/scripts/hook.mjs) | ConvertFrom-Json
Assert-True ($preToolRes.decision -eq 'allow' -and -not $preToolRes.PSObject.Properties['overwrite']) 'PreToolUse should pass through without overwrite'

$idleLog = "$d/idle.jsonl"
$idleConvId = 'test-idle-conv'
$idleEvt = @{ hookEventName = 'PreInvocation'; invocationNum = 0; transcriptPath = $idleLog; artifactDirectoryPath = $d; conversationId = $idleConvId } | ConvertTo-Json -Compress
$nowIso = [DateTime]::UtcNow.ToString('o')
$oldIso = [DateTime]::UtcNow.AddMinutes(-15).ToString('o')
[IO.File]::WriteAllText($idleLog, (@{ type = 'PLANNER_RESPONSE'; input_tokens = 125000; cache_read_tokens = 0; created_at = $nowIso } | ConvertTo-Json -Compress) + "`n", [Text.UTF8Encoding]::new($false))
Assert-True ((Read-Guard $idleEvt) -match '125K') 'initial 120K alert missed for idle test'
[IO.File]::AppendAllText($idleLog, (@{ type = 'PLANNER_RESPONSE'; input_tokens = 135000; cache_read_tokens = 0; created_at = $oldIso } | ConvertTo-Json -Compress) + "`n", [Text.UTF8Encoding]::new($false))
$idleAlertRes = Read-Guard $idleEvt
Assert-True ($idleAlertRes -match '静默较久') "idle-gap alert missed: got $idleAlertRes"
Assert-True ((Read-Guard $idleEvt) -eq '{}') 'duplicate idle-gap alert not suppressed'
node tests/context-policy.mjs "$d/full/plugins/token-guard/scripts/hook.mjs"
Assert-True ($LASTEXITCODE -eq 0) 'context policy failed'
'PASS token-guard v2.2 (68KB, dedup, reset, 1M cache, head-hash, 5MB, no PreToolUse, idle-gap)'

# 3) page-qa.mjs (reset, scan --expected, page-number approve, suspect_blank, stale_scan, changed-page rescan)
$dir = "$d/pages"
$null = New-Item -Type Directory -Force $dir
$bigBlob = 'B' * 5000
1..30 | ForEach-Object { [IO.File]::WriteAllText("$dir/$_.png", "$bigBlob-$_", [Text.UTF8Encoding]::new($false)) }
$r = (node scripts/page-qa.mjs $dir scan --expected 30) | ConvertFrom-Json
Assert-True ($LASTEXITCODE -eq 0 -and $r.pending.Count -eq 30 -and $r.scan_id) 'first scan failed'
$pages1to30 = 1..30
$rApp = (node scripts/page-qa.mjs $dir approve --scan $r.scan_id @pages1to30) | ConvertFrom-Json
Assert-True ($LASTEXITCODE -eq 0 -and $rApp.pending.Count -eq 0) 'approve by page num failed'

[IO.File]::WriteAllText("$dir/8.png", "$bigBlob-changed", [Text.UTF8Encoding]::new($false))
node scripts/page-qa.mjs $dir approve --scan $r.scan_id 8 2>$null 1>$null
Assert-True ($LASTEXITCODE -ne 0) 'stale_scan should fail approve'

1..2 | ForEach-Object {
    $r2 = (node scripts/page-qa.mjs $dir scan --expected 30) | ConvertFrom-Json
    Assert-True ($LASTEXITCODE -eq 0 -and $r2.pending.Count -eq 1 -and $r2.pending[0].file -eq '8.png' -and $r2.pending[0].page -eq 8) 'incremental rescan failed'
}
[IO.File]::WriteAllText("$dir/8.png", "tiny", [Text.UTF8Encoding]::new($false))
$rBlank = (node scripts/page-qa.mjs $dir scan --expected 30) | ConvertFrom-Json
Assert-True ($rBlank.suspect_blank.Count -eq 1 -and $rBlank.suspect_blank[0].page -eq 8) 'suspect_blank detection failed'
node scripts/page-qa.mjs $dir scan --expected 29 2>$null 1>$null
Assert-True ($LASTEXITCODE -eq 2) 'expected count mismatch should exit 2'
$rReset = (node scripts/page-qa.mjs $dir reset) | ConvertFrom-Json
Assert-True ($rReset.ok -and $rReset.cleared -eq 30) 'reset failed'
'PASS page-qa (expected, page-num approve, 30->1->1, blank, reset)'

# 4) runner fixture & PS5.1 Start-Process quoting + runner core checks
$src = Get-Content -Encoding UTF8 gemlatch-web/run-gemlatch.ps1 -Raw
$tailIdx = $src.IndexOf('$partial = $null')
Assert-True ($tailIdx -gt 0) 'runner tail marker not found'
$tail = $src.Substring($tailIdx)
([IO.File]::ReadAllText("$PSScriptRoot/runner.fixture", [Text.UTF8Encoding]::new($false)) + "`n" + $tail) | Set-Content -Encoding UTF8 "$d/test.ps1"

foreach ($case in 'missing', 'freeze', 'empty', 'short', 'truncated', 'section', 'oldchat', 'unverified', 'recover', 'valid', 'expired', 'grace') {
    [IO.File]::WriteAllText("$d/$case.md", "old`n", [Text.UTF8Encoding]::new($false))
    $res = (& "$d/test.ps1" $case) | ConvertFrom-Json
    $pass = ($case -eq 'valid' -or $case -eq 'recover' -or $case -eq 'oldchat' -or $case -eq 'unverified' -or $case -eq 'grace')
    Assert-True ($res.ok -eq $pass) "runner ok mismatch: $case"
    if ($case -eq 'expired') { Assert-True ($res.status -eq 'extract_budget_exhausted' -and $res.exit_code -eq 22) 'expired recovery' }
    $expectedClean = ($case -eq 'valid')
    Assert-True ($res.chat_cleaned -eq $expectedClean) "runner cleanup mismatch: $case"
    if ($case -eq 'recover') { Assert-True ($res.cleanup_skipped_reason -eq 'recover_preserve_chat') 'recover must preserve chat' }
    if ($case -eq 'unverified') { Assert-True ($res.cleanup_skipped_reason -eq 'unverified_chat_ownership') 'unverified skip reason mismatch' }
    $nowOld = ((Get-Content -Encoding UTF8 "$d/$case.md" -Raw).Trim() -eq 'old')
    Assert-True ($nowOld -ne $pass) "file replace mismatch: $case"
}

# Verify Format-WinArg handles spaces and quotes properly under PS5.1
$fnStart = $src.IndexOf('function Format-WinArg')
$fnEnd = $src.IndexOf('function Get-RemainingSec')
$fnDef = $src.Substring($fnStart, $fnEnd - $fnStart)
. ([scriptblock]::Create($fnDef))
$quoted = Format-WinArg @('--root', 'C:\Test Dir\中文 路径', '--flag', 'plain')
Assert-True ($quoted -eq '--root "C:\Test Dir\中文 路径" --flag plain') "Format-WinArg mismatch: $quoted"

$ctxStart = $src.IndexOf('function ConvertTo-WorkspaceRelativeContextFile')
$ctxEnd = $src.IndexOf('$totalSw =', $ctxStart)
Assert-True ($ctxStart -gt 0 -and $ctxEnd -gt $ctxStart) 'ConvertTo-WorkspaceRelativeContextFile not found'
. ([scriptblock]::Create($src.Substring($ctxStart, $ctxEnd - $ctxStart)))
$cAbs = ConvertTo-WorkspaceRelativeContextFile 'E:\ws\中文 项目' 'E:\ws\中文 项目\_build\qa_merge\clean_web_qa.md'
Assert-True ($cAbs.ok -and $cAbs.relative -eq '_build/qa_merge/clean_web_qa.md') "abs context normalize failed: $($cAbs.relative)"
$cRel = ConvertTo-WorkspaceRelativeContextFile 'E:\ws' '_build\a.md'
Assert-True ($cRel.ok -and $cRel.relative -eq '_build/a.md') "rel context normalize failed: $($cRel.relative)"
Assert-True (-not (ConvertTo-WorkspaceRelativeContextFile 'E:\ws' '..\secret.md').ok) 'parent traversal context should fail'
Assert-True (-not (ConvertTo-WorkspaceRelativeContextFile 'E:\ws' 'C:\outside\x.md').ok) 'outside root context should fail'
Assert-True (-not (ConvertTo-WorkspaceRelativeContextFile 'E:\ws' 'E:\ws').ok) 'root itself context should fail'

$startGuard = $src.IndexOf('if ($remForDel -lt 55)')
$endGuard = $src.IndexOf('$delArgs =', $startGuard)
$guard = $src.Substring($startGuard, $endGuard - $startGuard)
$guardTest = @'
param($remForDel)
$totalSw = [Diagnostics.Stopwatch]::StartNew()
function Write-ShortJson([bool]$Ok,[int]$ExitCode,[string]$Status,[hashtable]$Extra) { $Extra.stage }
'@
[IO.File]::WriteAllText("$d/guard.ps1", $guardTest + [Environment]::NewLine + $guard + [Environment]::NewLine + '$delBudgetSec')
Assert-True ((& "$d/guard.ps1" 54) -eq 'before_delegate') 'unsafe delegate'
Assert-True ((& "$d/guard.ps1" 55) -eq 30) 'wrong delegate budget'
'PASS runner eleven cases (receipt, oldchat guard, recover, PS5.1 quoting)'

# 5) extract.mjs offline CDP mock tests
node tests/extract.mjs
if ($LASTEXITCODE) { throw 'extract tests failed' }

# 6) diagnose.ps1 UTF-8 Chinese log test
$cnLog = "$d/cn_app.log"
[IO.File]::WriteAllText($cnLog, "正常启动`nERROR: 中文编码与异常路径测试成功`n", [Text.UTF8Encoding]::new($false))
$diag = (& ./scripts/diagnose.ps1 -Hours 1 -LogFile $cnLog) | ConvertFrom-Json
Assert-True ($diag.logStatus -eq 'ok' -and $diag.log[0] -match '中文编码') 'diagnose.ps1 UTF-8 Chinese log failed'
'PASS diagnose.ps1 (PS5.1 + UTF-8 log)'

# 7) bench scripts syntax & hook micro-bench
foreach ($bf in 'agy-pairs.mjs', 'agy-delivery.mjs', 'agy-dashboard.cjs', 'agy-audit.cjs', 'agy-speed.cjs', 'agy-hook-bench.cjs') {
    node --check "scripts/bench/$bf"
    if ($LASTEXITCODE) { throw "syntax check failed for $bf" }
}
$benchOut = node scripts/bench/agy-hook-bench.cjs --hook plugins/token-guard/scripts/hook.mjs
if ($LASTEXITCODE) { throw 'agy-hook-bench.cjs failed' }
$benchJson = $benchOut | ConvertFrom-Json
Assert-True ($benchJson.ok -and $benchJson.idleAlertVerified) 'agy-hook-bench.cjs assertion failed'
'PASS bench scripts (syntax + agy-hook-bench)'

if (-not $HostOnly) {
node --test tests/update.mjs
if ($LASTEXITCODE) { throw 'update tests failed' }
}

node tests/swarm.mjs
if ($LASTEXITCODE) { throw 'swarm manifest tests failed' }

if (-not $HostOnly) {
node --test tests/conv-titles.mjs
if ($LASTEXITCODE) { throw 'conv-titles tests failed' }
}

if (-not $HostOnly) {
node --test tests/handoff-health.mjs
if ($LASTEXITCODE) { throw 'handoff-health tests failed' }
}

foreach ($script in 'dispatch-desktop.ps1','verify-office.ps1','isolated.ps1','run-background-batch.ps1') {
    $text = [IO.File]::ReadAllText((Join-Path $PWD "gemlatch-web/$script"))
    $null = [scriptblock]::Create($text)
}
if (-not $HostOnly) {
node --test tests/desktop.mjs
if ($LASTEXITCODE) { throw 'desktop tests failed' }
}
& ./tests/quiet-browser.ps1
node tests/model-policy.mjs
if ($LASTEXITCODE) { throw 'model policy tests failed' }

if (-not $HostOnly) {
node --test tests/codex-bridge.mjs
if ($LASTEXITCODE) { throw 'codex-bridge tests failed' }
node --test tests/codex-origin-review.mjs
if ($LASTEXITCODE) { throw 'codex-origin-review tests failed' }
}

if (-not $HostOnly) {
node --test tests/daily-cli.mjs tests/seven-upgrades.mjs tests/work-foundation.mjs tests/continuity.mjs
if ($LASTEXITCODE) { throw 'seven-upgrades tests failed' }
}

if (-not $HostOnly) {
node --test tests/memory-and-quota.mjs
if ($LASTEXITCODE) { throw 'memory-and-quota tests failed' }
}

if (-not $HostOnly) {
node --test tests/evolution-and-control-center.mjs
if ($LASTEXITCODE) { throw 'evolution-and-control-center tests failed' }
}

if (-not $HostOnly) {
node --test tests/autonomous-verify.mjs tests/quality-gate.mjs
if ($LASTEXITCODE) { throw 'autonomous-verify / quality-gate tests failed' }
}

if (-not $HostOnly) {
node --test tests/v2-contracts.mjs tests/v2-links.mjs tests/v201-regressions.mjs
if ($LASTEXITCODE) { throw 'v2 contracts / links tests failed' }
}
# HELIUM_ADD_TESTS
node --test tests/v202-return.mjs
if ($LASTEXITCODE) { throw 'v202 failed' }
node --test tests/v202-notice.mjs
if ($LASTEXITCODE) { throw 'v202 failed' }
node --test tests/v202-health.mjs
if ($LASTEXITCODE) { throw 'v202 failed' }
node --test tests/v202-package.mjs
if ($LASTEXITCODE) { throw 'v202 failed' }
node --test tests/v202-matrix.mjs
if ($LASTEXITCODE) { throw 'v202 failed' }
node --test tests/personal-skills-sync.mjs
if ($LASTEXITCODE) { throw 'personal-skills-sync failed' }
node --test tests/v202-p2-opt.mjs
if ($LASTEXITCODE) { throw 'v202 p2-opt failed' }
