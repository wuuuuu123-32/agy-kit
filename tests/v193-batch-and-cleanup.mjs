// v1.9.3 综合故障注入、双语安全清理、防混装部署与单锁批量执行器回归（T01-T10）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MORE_OPTIONS_SELECTOR,
  SIDEBAR_OPEN_SELECTOR,
  isCancelButtonLabel,
  isConfirmDeleteDialogText,
  isDeleteMenuLabel,
  parseCleanupArgs,
} from '../gemlatch-web/cleanup-chat.mjs';
import {
  atomicPromoteFile,
  checkMarkdownIntegrity,
  validateExtractedMarkdown,
} from '../gemlatch-web/extract-core.mjs';
import {
  SHARED_ENV_FAULTS,
  UNIT_EXTRACT_FAULTS,
  UNIT_ISOLATE_FAULTS,
  createBatchLedger,
  formatBatchStatusSummary,
  loadBatchLedger,
  recordUnitOutcome,
  saveBatchLedger,
  selectBatchDispatchPlan,
} from '../gemlatch-web/batch-ledger.mjs';
import { runBatchExecutor } from '../gemlatch-web/batch-runner.mjs';
import { checkEffective } from '../scripts/agy-health.mjs';
import { tasks } from '../plugins/open-artifacts/scripts/tasks.mjs';

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('T01) install.ps1 -DryRun 只读不落盘；漂移时 -StrictBundle 拒绝混装，agy-health 报 mixed_not_ready', () => {
  const tmp = mkTmp('v193-t01-');
  try {
    const target = path.join(tmp, 'target');
    const installPs = path.resolve('install.ps1');

    // DryRun 对不存在的目标目录不产生任何文件写入
    const dryRes = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installPs, '-TargetRoot', target, '-Profile', 'core', '-DryRun'],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(dryRes.status, 0, dryRes.stderr);
    const dryObj = JSON.parse(dryRes.stdout.trim());
    assert.equal(dryObj.dry_run, true);
    assert.equal(dryObj.would_be_ready, true);
    assert.ok(dryObj.new_files.length > 0);
    assert.equal(fs.existsSync(target), false, 'DryRun must not write target dir');

    // 首次真实安装
    const r1 = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installPs, '-TargetRoot', target, '-Profile', 'core', '-SyncGlobalRules'],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(r1.status, 0, r1.stderr);

    // 制造本地漂移热修
    const driftFile = path.join(target, 'skills', 'gemlatch-web', 'scripts', 'prepare-web.mjs');
    fs.writeFileSync(driftFile, fs.readFileSync(driftFile, 'utf8') + '\n// local drift\n', 'utf8');

    // StrictBundle 必须以 exit 2 拒绝混装，并把 install_ready=false 写入清单
    const rStrict = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installPs, '-TargetRoot', target, '-Profile', 'core', '-StrictBundle'],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(rStrict.status, 2, `expected exit 2, got ${rStrict.status}: ${rStrict.stdout}`);

    const manifest = JSON.parse(fs.readFileSync(path.join(target, '.state', 'agy-install-manifest.json'), 'utf8'));
    assert.equal(manifest.install_ready, false);
    assert.ok(manifest.drifted_skipped.includes('skills/gemlatch-web/scripts/prepare-web.mjs'));

    const fakeGemHome = path.join(tmp, 'gemhome');
    fs.mkdirSync(fakeGemHome, { recursive: true });
    fs.symlinkSync(target, path.join(fakeGemHome, 'config'), 'junction');
    const ef = checkEffective({ geminiHome: fakeGemHome, workspace: tmp, repoRoot: path.resolve('.'), env: {} });
    assert.equal(ef.install_drift.bundle_ready, false);
    assert.equal(ef.install_drift.status_bucket, 'mixed_not_ready');
    assert.equal(ef.summary.bundle_ready, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T02) 双语安全清理选择器 + extract-core 公式与代码围栏完整性 + 原子替换保护旧成品', () => {
  const tmp = mkTmp('v193-t02-');
  try {
    assert.equal(isDeleteMenuLabel('Delete'), true);
    assert.equal(isDeleteMenuLabel('删除'), true);
    assert.equal(isDeleteMenuLabel('Delete all'), false);
    assert.equal(isCancelButtonLabel('Cancel'), true);
    assert.equal(isCancelButtonLabel('取消'), true);
    assert.equal(isConfirmDeleteDialogText('确定要永久删除此对话吗？'), true);
    assert.equal(isConfirmDeleteDialogText('Delete chat?'), true);
    assert.match(SIDEBAR_OPEN_SELECTOR, /侧边栏/);
    assert.match(MORE_OPTIONS_SELECTOR, /更多选项/);
    assert.deepEqual(parseCleanupArgs(['https://gemini.google.com/app/abcdef123456', '9222', '--target-id=T9', '--dry-run']), {
      rawArg: 'https://gemini.google.com/app/abcdef123456',
      cdpPort: '9222',
      expectedTargetId: 'T9',
      dryRun: true,
    });

    // 正常公式与表格通过校验
    const good = '## 结论\n\n公式 $E = mc^2$ 与表格\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```js\nconst x = 1;\n```\nAGY_END: deadbeef';
    const vGood = validateExtractedMarkdown(good, { runMarker: 'deadbeef', minChars: 20, requiredSections: ['结论', 'E = mc^2'] });
    assert.equal(vGood.ok, true);

    // 未闭合代码围栏被拦截
    const badFence = '## 结论\n```js\nconst x = 1;\nAGY_END: deadbeef';
    const vBad = validateExtractedMarkdown(badFence, { runMarker: 'deadbeef', minChars: 5 });
    assert.equal(vBad.ok, false);
    assert.equal(vBad.reason, 'incomplete_document');
    assert.equal(vBad.unclosed_code_fence, true);

    // 错结束标记拦截
    const vWrong = validateExtractedMarkdown('正文\nAGY_END: 00000000', { runMarker: 'deadbeef', minChars: 1 });
    assert.equal(vWrong.ok, false);
    assert.equal(vWrong.reason, 'task_marker_mismatch');

    // 引用缺失检查
    const refChk = checkMarkdownIntegrity('正文无图', { expectedRefs: ['fig_01.png'] });
    assert.equal(refChk.ok, false);
    assert.deepEqual(refChk.broken_refs, ['fig_01.png']);

    // 原子替换保留旧成品 .bak
    const finalFile = path.join(tmp, 'final.md');
    const candFile = path.join(tmp, 'cand.md');
    fs.writeFileSync(finalFile, 'OLD_GOOD\n', 'utf8');
    fs.writeFileSync(candFile, 'NEW_GOOD\n', 'utf8');
    const promoted = atomicPromoteFile(candFile, finalFile);
    assert.equal(promoted.promoted, true);
    assert.equal(fs.readFileSync(finalFile, 'utf8'), 'NEW_GOOD\n');
    assert.equal(fs.readFileSync(`${finalFile}.bak`, 'utf8'), 'OLD_GOOD\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T03) run-gemlatch.ps1 常规提取贯通 --target-id 与 --no-progress-ms 且透传 cleanup_reason', () => {
  const src = fs.readFileSync(path.resolve('gemlatch-web/run-gemlatch.ps1'), 'utf8');
  assert.match(src, /'--no-progress-ms',\s*\$extNoProgressMs/);
  assert.match(src, /\$extArgs \+= @\('--target-id',\s*\$cleanupTargetId\)/);
  assert.match(src, /cleanup_reason\s*=\s*\$cleanupReason/);
  assert.match(src, /ready_observed_at\s*=\s*\$readyObservedAt/);
  assert.match(src, /ready_to_extract_ms\s*=\s*\$readyToExtractMs/);
  assert.match(src, /verified_at\s*=\s*\$verifiedAt/);
  assert.doesNotMatch(src, /Start-Process\s+-FilePath\s+\$chromeExe/);
});

test('T04) 点击前失败零重派 vs 点击后崩溃/submitting 禁重派，已验 1、2 单直接复用', async () => {
  const tmp = mkTmp('v193-t04-');
  try {
    const ledgerPath = path.join(tmp, 'batch.json');
    const ledger = createBatchLedger({
      batchGroupId: 't04',
      units: [
        { unit_id: 'u1', prompt: 'p1', out_file: 'u1.md' },
        { unit_id: 'u2', prompt: 'p2', out_file: 'u2.md' },
        { unit_id: 'u3', prompt: 'p3', out_file: 'u3.md' },
        { unit_id: 'u4', prompt: 'p4', out_file: 'u4.md' },
      ],
      maxParallel: 2,
    });
    recordUnitOutcome(ledger, 'u1', { stage: 'verified', status: 'completed', clicked: true });
    recordUnitOutcome(ledger, 'u2', { stage: 'verified', status: 'completed', clicked: true });
    // u3 模拟 submitting 崩溃（未拿到 chat_url/target_id）
    recordUnitOutcome(ledger, 'u3', { stage: 'submitting', status: 'submitting', clicked: false });
    saveBatchLedger(ledgerPath, ledger);

    const dispatched = [];
    const res = await runBatchExecutor({
      ledgerPath,
      workdir: tmp,
      concurrency: 2,
      pollIntervalMs: 10,
      deps: {
        async prepareTab(u) { dispatched.push(u.unit_id); return { ok: true, target_id: `T_${u.unit_id}`, created_tab: true }; },
        async submitPrompt(u, _p, _t, runId) { return { ok: true, chat_url: `https://gemini.google.com/app/00000000000000${u.unit_id.slice(1)}a`, stage: 'accepted', clicked: true, runId }; },
        async pollTab() { return { ok: true, ready: true, stopVisible: false, responseCount: 1, copyBtnCount: 1, bodyLen: 80 }; },
        async extractTab(u) {
          const cur = loadBatchLedger(ledgerPath).units.find((x) => x.unit_id === u.unit_id);
          return { ok: true, text: `内容 ${u.unit_id}\nAGY_END: ${cur.run_id}`, method: 'clipboard_hook' };
        },
        async cleanupTab() { return { ok: true, reason: 'ok' }; },
      },
    });
    const after = loadBatchLedger(ledgerPath);
    assert.ok(!dispatched.includes('u1'), 'u1 already verified must be reused');
    assert.ok(!dispatched.includes('u2'), 'u2 already verified must be reused');
    assert.ok(!dispatched.includes('u3'), 'u3 submitting crash must never be redispatched');
    assert.equal(after.units.find((u) => u.unit_id === 'u3').stage, 'send_unknown');
    assert.equal(after.units.find((u) => u.unit_id === 'u4').stage, 'verified');
    assert.equal(res.summary.mutex_sum, 4);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T05) 并发 2 路就绪优先读回：pilot 通过后 u2 慢/缺复制按钮，u3 快页先落盘且 u2 旧成品无损', async () => {
  const tmp = mkTmp('v193-t05-');
  try {
    const ledgerPath = path.join(tmp, 'batch.json');
    const oldU2 = path.join(tmp, 'u2.md');
    fs.writeFileSync(oldU2, 'OLD_U2_CONTENT\n', 'utf8');
    const ledger = createBatchLedger({
      batchGroupId: 't05',
      units: [
        { unit_id: 'u1', prompt: 'pilot', out_file: 'u1.md' },
        { unit_id: 'u2', prompt: 'slow', out_file: 'u2.md' },
        { unit_id: 'u3', prompt: 'fast', out_file: 'u3.md' },
      ],
      maxParallel: 2,
    });
    saveBatchLedger(ledgerPath, ledger);

    const verifiedOrder = [];
    const pollCount = new Map();
    const res = await runBatchExecutor({
      ledgerPath,
      workdir: tmp,
      concurrency: 2,
      pollIntervalMs: 15,
      noProgressMs: 60000,
      deps: {
        async prepareTab(u) { return { ok: true, target_id: `T_${u.unit_id}`, created_tab: true }; },
        async submitPrompt(u) {
          const hex = { u1: '1111111111111111', u2: '2222222222222222', u3: '3333333333333333' }[u.unit_id];
          return { ok: true, chat_url: `https://gemini.google.com/app/${hex}`, stage: 'accepted', clicked: true };
        },
        async pollTab(u) {
          const c = (pollCount.get(u.unit_id) || 0) + 1;
          pollCount.set(u.unit_id, c);
          if (u.unit_id === 'u2' && c < 3) {
            return { ok: true, ready: false, stopVisible: true, responseCount: 1, copyBtnCount: 0, bodyLen: 10 + c };
          }
          return { ok: true, ready: true, stopVisible: false, responseCount: 1, copyBtnCount: 1, bodyLen: 100 };
        },
        async extractTab(u) {
          if (u.unit_id === 'u2') return { ok: false, reason: 'copy_button_missing' };
          const cur = loadBatchLedger(ledgerPath).units.find((x) => x.unit_id === u.unit_id);
          verifiedOrder.push(u.unit_id);
          return { ok: true, text: `合格产出 ${u.unit_id}\nAGY_END: ${cur.run_id}`, method: 'clipboard_hook' };
        },
        async cleanupTab() { return { ok: true, reason: 'ok' }; },
      },
    });
    assert.deepEqual(verifiedOrder, ['u1', 'u3']);
    assert.equal(res.status, 'completed_with_isolated');
    assert.equal(fs.readFileSync(oldU2, 'utf8'), 'OLD_U2_CONTENT\n', 'old u2 file must remain intact');
    assert.match(fs.readFileSync(path.join(tmp, 'u3.md'), 'utf8'), /合格产出 u3/);
    const after = loadBatchLedger(ledgerPath);
    assert.equal(after.paused, false, 'single copy_button_missing must not pause whole batch');
    assert.equal(after.units.find((u) => u.unit_id === 'u2').isolated, true);
    assert.equal(after.units.find((u) => u.unit_id === 'u3').cleanup_reason, 'ok');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T06) 原单恢复 boundary：恢复单不删除会话且仅在可信时进入提取', async () => {
  const tmp = mkTmp('v193-t06-');
  try {
    const ledgerPath = path.join(tmp, 'batch.json');
    const ledger = createBatchLedger({
      batchGroupId: 't06',
      units: [{ unit_id: 'u1', prompt: 'rec', out_file: 'u1.md' }],
    });
    recordUnitOutcome(ledger, 'u1', {
      stage: 'needs_review',
      status: 'needs_review',
      target_id: 'T1',
      chat_url: 'https://gemini.google.com/app/aaaaaaaaaaaaaaaa',
      run_id: 'abcd1234',
      clicked: true,
    });
    saveBatchLedger(ledgerPath, ledger);

    let cleanupCalled = 0;
    const res = await runBatchExecutor({
      ledgerPath,
      workdir: tmp,
      pollIntervalMs: 10,
      keepChat: false,
      deps: {
        async recoverUnit() { return { ok: true, target_id: 'T1', chat_url: 'https://gemini.google.com/app/aaaaaaaaaaaaaaaa', stage: 'accepted' }; },
        async pollTab() { return { ok: true, ready: true, stopVisible: false, responseCount: 1, copyBtnCount: 1, bodyLen: 50 }; },
        async extractTab() { return { ok: true, text: '恢复正文\nAGY_END: abcd1234', method: 'clipboard_hook' }; },
        async cleanupTab() { cleanupCalled += 1; return { ok: true, reason: 'ok' }; },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(cleanupCalled, 0, 'recovered unit must preserve chat');
    const after = loadBatchLedger(ledgerPath);
    assert.equal(after.units[0].cleanup_reason, 'recover_preserve_chat');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T07) 故障域分层：单页提取故障不整批暂停，≥2 不同单元同类故障升级共享暂停，STOP 停止不续发', () => {
  assert.equal(SHARED_ENV_FAULTS.has('copy_button_missing'), false);
  assert.equal(SHARED_ENV_FAULTS.has('extract_failed'), false);
  assert.equal(UNIT_EXTRACT_FAULTS.has('copy_button_missing'), true);
  assert.equal(UNIT_ISOLATE_FAULTS.has('refusal'), true);

  const ledger = createBatchLedger({
    batchGroupId: 't07',
    units: [
      { unit_id: 'u1', prompt: 'p1', out_file: 'u1.md' },
      { unit_id: 'u2', prompt: 'p2', out_file: 'u2.md' },
      { unit_id: 'u3', prompt: 'p3', out_file: 'u3.md' },
    ],
  });
  recordUnitOutcome(ledger, 'u1', { stage: 'needs_review', last_reason: 'copy_button_missing' });
  assert.equal(ledger.paused, false);
  recordUnitOutcome(ledger, 'u2', { stage: 'needs_review', last_reason: 'copy_button_missing' });
  assert.equal(ledger.paused, true);
  assert.equal(ledger.pause_reason, 'escalated_shared:copy_button_missing');
  assert.equal(selectBatchDispatchPlan(ledger, { maxConcurrency: 2 }).paused, true);
});

test('T08) 11 批生产 CLI：batch plan -> status -> run --dry-run -> pause 闭环与互斥计数校验', () => {
  const tmp = mkTmp('v193-t08-');
  try {
    const cli = path.resolve('gemlatch-web/gemlatch-cli.mjs');
    const cfg = path.join(tmp, 'cfg.json');
    const runtime = path.join(tmp, 'runtime');
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(cfg, JSON.stringify({ keyFile: path.join(runtime, 'key.txt'), cdpPort: 9222, proxyPort: 7897 }), 'utf8');

    const specPath = path.join(tmp, 'spec.json');
    const ledgerPath = path.join(tmp, 'batch_11.json');
    const units = Array.from({ length: 11 }, (_, i) => ({
      day_id: `day_${Math.min(9, Math.floor((i * 9) / 11) + 1)}`,
      batch_id: `b_${String(i + 1).padStart(2, '0')}`,
      unit_id: `u_${String(i + 1).padStart(2, '0')}`,
      prompt: `合成题目 ${i + 1}`,
      out_file: `out/u_${i + 1}.md`,
      estimated_chars: 1200,
    }));
    fs.writeFileSync(specPath, JSON.stringify({ batch_group_id: 'discrete_synth_11', units }), 'utf8');

    const planRes = spawnSync(process.execPath, [cli, 'batch', 'plan', '--spec', specPath, '--ledger', ledgerPath, '--workdir', tmp, '--concurrency', '2'], { encoding: 'utf8', windowsHide: true });
    assert.equal(planRes.status, 0, planRes.stdout + planRes.stderr);
    const planJson = JSON.parse(planRes.stdout.trim());
    assert.equal(planJson.dispatched, false);
    assert.equal(planJson.summary.total, 11);
    assert.equal(planJson.summary.mutex_sum, 11);

    const statusRes = spawnSync(process.execPath, [cli, 'batch', 'status', '--ledger', ledgerPath], { encoding: 'utf8', windowsHide: true });
    assert.equal(statusRes.status, 0, statusRes.stdout);
    const statusJson = JSON.parse(statusRes.stdout.trim());
    assert.equal(statusJson.mutex_sum, 11);
    assert.equal(statusJson.state, 'paused');

    const dryRunRes = spawnSync(process.execPath, [cli, 'batch', 'run', '--ledger', ledgerPath, '--workdir', tmp, '--config', cfg, '--concurrency', '2', '--dry-run'], { encoding: 'utf8', windowsHide: true });
    assert.equal(dryRunRes.status, 0, dryRunRes.stdout + dryRunRes.stderr);
    const dryJson = JSON.parse(dryRunRes.stdout.trim());
    assert.equal(dryJson.dry_run, true);
    assert.equal(dryJson.total_units, 11);

    const pauseRes = spawnSync(process.execPath, [cli, 'batch', 'pause', '--ledger', ledgerPath, '--reason', 'manual_stop'], { encoding: 'utf8', windowsHide: true });
    assert.equal(pauseRes.status, 0, pauseRes.stdout);
    assert.equal(fs.existsSync(`${ledgerPath}.STOP`), true);
    const pausedLedger = loadBatchLedger(ledgerPath);
    assert.equal(pausedLedger.stop_requested, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T09) run-background-batch.ps1 与 run-gemlatch.ps1 共享 runner.lock 互斥（占用返回 exit 16）', () => {
  const tmp = mkTmp('v193-t09-');
  try {
    const runtime = path.join(tmp, 'rt');
    fs.mkdirSync(runtime, { recursive: true });
    const cfg = path.join(tmp, 'cfg.json');
    fs.writeFileSync(cfg, JSON.stringify({ keyFile: path.join(runtime, 'key.txt'), cdpPort: 9222, proxyPort: 7897 }), 'utf8');
    const ledgerPath = path.join(tmp, 'b.json');
    fs.writeFileSync(ledgerPath, JSON.stringify(createBatchLedger({ batchGroupId: 't09', units: [{ unit_id: 'u1', prompt: 'x', out_file: 'u1.md' }] })), 'utf8');
    const lockPath = path.join(runtime, 'runner.lock');
    const wrapper = path.resolve('gemlatch-web/run-background-batch.ps1');

    // 在另一个 PS 进程里独占打开 runner.lock，再调用 run-background-batch.ps1
    const psCmd = `
$ErrorActionPreference='Stop'
$fs = [IO.File]::Open('${lockPath.replace(/'/g, "''")}', 'OpenOrCreate', 'ReadWrite', 'None')
try {
  $out = & '${wrapper.replace(/'/g, "''")}' -ConfigPath '${cfg.replace(/'/g, "''")}' -Root '${tmp.replace(/'/g, "''")}' -LedgerFile '${ledgerPath.replace(/'/g, "''")}' -DryRun
  $rc = $LASTEXITCODE
  @{ rc = $rc; out = $out } | ConvertTo-Json -Compress
} finally {
  $fs.Dispose()
}`;
    const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd], { encoding: 'utf8', windowsHide: true });
    assert.equal(res.status, 0, res.stderr);
    const wrapped = JSON.parse(res.stdout.trim());
    assert.equal(wrapped.rc, 16);
    assert.equal(JSON.parse(wrapped.out).status, 'runner_locked');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T10) install.ps1 -RollbackInstall 还原代码/规则/清单，100% 保留任务账本、config.json 与笔记', async () => {
  const tmp = mkTmp('v193-t10-');
  try {
    const target = path.join(tmp, 'target');
    const installPs = path.resolve('install.ps1');
    const r1 = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installPs, '-TargetRoot', target, '-Profile', 'core', '-SyncGlobalRules'], { encoding: 'utf8', windowsHide: true });
    assert.equal(r1.status, 0, r1.stderr);

    const cfgPath = path.join(target, 'skills', 'gemlatch-web', 'scripts', 'config.json');
    fs.writeFileSync(cfgPath, '{"custom":true}\n', 'utf8');
    const noteDir = path.join(target, 'plugins', 'personal-memory', 'notes');
    fs.mkdirSync(noteDir, { recursive: true });
    const noteFile = path.join(noteDir, 'keep.md');
    fs.writeFileSync(noteFile, 'USER_NOTE\n', 'utf8');
    const ledgerPath = path.join(tmp, 'ledger.json');
    saveBatchLedger(ledgerPath, createBatchLedger({ batchGroupId: 'keep_ledger', units: [{ unit_id: 'u1', prompt: 'x', out_file: 'u1.md' }] }));

    // 修改一个托管文件模拟“旧版”再执行一次升级安装
    const targetFile = path.join(target, 'skills', 'gemlatch-web', 'scripts', 'README.md');
    fs.writeFileSync(targetFile, 'OLD_README_MARKER\n', 'utf8');
    const r2 = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installPs, '-TargetRoot', target, '-Profile', 'core', '-ForceOverwriteDrifted'], { encoding: 'utf8', windowsHide: true });
    assert.equal(r2.status, 0, r2.stderr);
    assert.notEqual(fs.readFileSync(targetFile, 'utf8'), 'OLD_README_MARKER\n');

    // 执行回滚
    const rb = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installPs, '-TargetRoot', target, '-RollbackInstall'], { encoding: 'utf8', windowsHide: true });
    assert.equal(rb.status, 0, rb.stderr + rb.stdout);
    const rbObj = JSON.parse(rb.stdout.trim());
    assert.equal(rbObj.ok, true);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), 'OLD_README_MARKER\n', 'managed file restored');
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), '{"custom":true}\n', 'config.json untouched');
    assert.equal(fs.readFileSync(noteFile, 'utf8'), 'USER_NOTE\n', 'notes untouched');
    assert.equal(formatBatchStatusSummary(loadBatchLedger(ledgerPath)).total, 1, 'ledger untouched');

    // 任务中心可只读展示 batch 摘要
    const tRes = await tasks({ cwd: tmp, conversationId: 'c1', dirs: [] }, { AGY_BATCH_LEDGER: ledgerPath });
    assert.ok(tRes.batch && tRes.batch.total === 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T11) selectRecoveryTab 契约匹配 + pilot 未决退出 reason=pilot_unresolved + 脱敏指标汇总', async () => {
  const { selectRecoveryTab } = await import('../gemlatch-web/recover-chat.mjs');
  const sampleUrl = 'https://gemini.google.com/app/abcdef1234567890';
  const tabs = [{ id: 'TAB_A', type: 'page', url: `${sampleUrl}?hl=en` }];
  const picked = selectRecoveryTab(tabs, { chatUrl: sampleUrl, targetId: 'TAB_A' });
  assert.equal(picked.mode, 'matched_target');
  assert.equal(picked.tab.id, 'TAB_A');
  const runnerSrc = fs.readFileSync(path.resolve('gemlatch-web/batch-runner.mjs'), 'utf8');
  assert.match(runnerSrc, /selectRecoveryTab\(tabs,\s*\{\s*chatUrl:\s*unit\.chat_url,\s*targetId:\s*unit\.target_id\s*\}\)/);
  assert.doesNotMatch(runnerSrc, /selectRecoveryTab\(\{\s*tabs,/);

  const tmp = mkTmp('v193-t11-');
  try {
    const ledgerPath = path.join(tmp, 'b.json');
    saveBatchLedger(ledgerPath, createBatchLedger({
      batchGroupId: 't11',
      units: [
        { unit_id: 'u1', prompt: 'pilot', out_file: 'u1.md' },
        { unit_id: 'u2', prompt: 'second', out_file: 'u2.md' },
      ],
      maxParallel: 2,
    }));
    const res = await runBatchExecutor({
      ledgerPath,
      workdir: tmp,
      concurrency: 2,
      pollIntervalMs: 10,
      deps: {
        async prepareTab(u) { return { ok: true, target_id: `T_${u.unit_id}`, created_tab: true }; },
        async submitPrompt() { return { ok: false, clicked: true, reason: 'chat_url_not_observed', stage: 'send_unknown' }; },
        async pollTab() { return { ok: true, ready: false }; },
        async extractTab() { return { ok: false, reason: 'extract_failed' }; },
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'pilot_unresolved');
    assert.equal(res.unit_metrics.length, 2);
    assert.equal(res.unit_metrics[0].attempt_no, 1);
    assert.equal(res.unit_metrics[1].attempt_no, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T12) 延迟绑定 chat_url：submit 返回 chat_url_pending=true，pollTab 观测到 /app/<hex> 后回填并完成提取清理', async () => {
  const tmp = mkTmp('v193-t12-');
  try {
    const ledgerPath = path.join(tmp, 'b.json');
    saveBatchLedger(ledgerPath, createBatchLedger({
      batchGroupId: 't12',
      units: [{ unit_id: 'u1', prompt: 'pending_url', out_file: 'u1.md' }],
    }));
    let pollN = 0;
    const chatUrl = 'https://gemini.google.com/app/1234567890abcdef';
    let cleanupSawUrl = '';
    const res = await runBatchExecutor({
      ledgerPath,
      workdir: tmp,
      concurrency: 1,
      pollIntervalMs: 10,
      deps: {
        async prepareTab(u) { return { ok: true, target_id: `T_${u.unit_id}`, created_tab: true }; },
        async submitPrompt() { return { ok: true, chat_url: '', chat_url_pending: true, stage: 'accepted', clicked: true }; },
        async pollTab() {
          pollN += 1;
          if (pollN === 1) return { ok: true, ready: false, stopVisible: true, responseCount: 0, copyBtnCount: 0, bodyLen: 0, pageUrl: 'https://gemini.google.com/app' };
          return { ok: true, ready: true, stopVisible: false, responseCount: 1, copyBtnCount: 1, bodyLen: 80, pageUrl: chatUrl };
        },
        async extractTab(u) {
          assert.equal(u.chat_url, chatUrl);
          return { ok: true, text: `延迟绑定正文\nAGY_END: ${u.run_id}`, method: 'clipboard_hook' };
        },
        async cleanupTab(u) { cleanupSawUrl = u.chat_url; return { ok: true, reason: 'ok' }; },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.cleanup_ok_count, 1);
    assert.equal(cleanupSawUrl, chatUrl);
    assert.match(fs.readFileSync(path.join(tmp, 'u1.md'), 'utf8'), /延迟绑定正文/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
