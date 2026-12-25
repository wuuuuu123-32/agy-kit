// v1.9.3.1 热修回归：覆盖空壳/标题复现、progress-state 双预算状态机（T01-T07、T10）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { buildPollStateJs } from '../gemlatch-web/extract-core.mjs';
import {
  DETAIL_REASONS,
  createProgressState,
  resolveStageBudgets,
  stepProgressState,
} from '../gemlatch-web/progress-state.mjs';
import {
  createBatchLedger,
  loadBatchLedger,
  recordUnitOutcome,
  saveBatchLedger,
} from '../gemlatch-web/batch-ledger.mjs';
import { runBatchExecutor } from '../gemlatch-web/batch-runner.mjs';

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockEl({ tag = 'DIV', className = '', text = '', ariaHidden = '', role = '', children = [], visible = true, attrs = {} } = {}) {
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    className,
    textContent: text,
    innerText: text,
    childNodes: children,
    children: children.filter((c) => c && c.nodeType === 1),
    nextElementSibling: null,
    getAttribute: (k) => {
      if (k === 'aria-hidden') return ariaHidden;
      if (k === 'role') return role;
      return attrs[k] ?? '';
    },
    getBoundingClientRect: () => (visible ? { width: 120, height: 24 } : { width: 0, height: 0 }),
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  return el;
}

function runPollInVm({ respEl = null, stopVisible = false, copyBtnCount = 0, altNodes = [], queryEl = null, pageUrl = 'https://gemini.google.com/app/1111111111111111', bodyText = '', runMarker = '' } = {}) {
  const stopBtn = stopVisible ? makeMockEl({ tag: 'BUTTON', attrs: { 'aria-label': 'Stop response' }, visible: true }) : null;
  const copyBtns = Array.from({ length: copyBtnCount }, () => makeMockEl({ tag: 'BUTTON', attrs: { 'aria-label': 'Copy response' }, visible: true }));
  if (respEl) {
    respEl.querySelectorAll = (sel) => {
      if (/copy|复制/i.test(sel)) return copyBtns;
      if (/\.markdown/.test(sel)) return altNodes;
      return [];
    };
  }
  const responses = respEl ? [respEl] : [];
  const queries = queryEl ? [queryEl] : [];
  const sandbox = {
    document: {
      body: { innerText: bodyText, textContent: bodyText },
      querySelectorAll: (sel) => {
        if (/stop|停止/i.test(sel)) return stopBtn ? [stopBtn] : [];
        if (sel === 'model-response') return responses;
        if (sel === 'user-query') return queries;
        return [];
      },
    },
    location: {
      origin: 'https://gemini.google.com',
      pathname: new URL(pageUrl).pathname,
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    Math,
    RegExp,
    String,
    Number,
    Boolean,
    Array,
    Set,
    JSON,
  };
  return vm.runInNewContext(buildPollStateJs(runMarker), sandbox);
}

test('T01) GPT 3.1 四行模拟表离线复现：空壳、仅标题、隐藏提示均不算有效正文或就绪', () => {
  // 行 1：全空 + Stop 有 / 复制无
  const r1 = runPollInVm({ respEl: makeMockEl({ tag: 'MODEL-RESPONSE', text: '' }), stopVisible: true, copyBtnCount: 0 });
  assert.equal(r1.responseShell, true);
  assert.equal(r1.shellOnly, true);
  assert.equal(r1.effectiveTextLen, 0);
  assert.equal(r1.bodyLen, 0);
  assert.equal(r1.ready, false);

  // 行 2：只有 Gemini said 标题 + Stop 有 / 复制无
  const r2 = runPollInVm({ respEl: makeMockEl({ tag: 'MODEL-RESPONSE', text: 'Gemini said' }), stopVisible: true, copyBtnCount: 0 });
  assert.equal(r2.shellOnly, true);
  assert.equal(r2.effectiveTextLen, 0);
  assert.equal(r2.ready, false);

  // 行 3：只有 Gemini said 标题 + Stop 无 / 复制有 -> 绝不得报 ready=true
  const r3 = runPollInVm({ respEl: makeMockEl({ tag: 'MODEL-RESPONSE', text: 'Gemini said' }), stopVisible: false, copyBtnCount: 1 });
  assert.equal(r3.shellOnly, true);
  assert.equal(r3.effectiveTextLen, 0);
  assert.equal(r3.ready, false);

  // 行 4：标题 + 换行 + 真实正文 -> 只统计正文长度，不含标题
  const r4 = runPollInVm({
    respEl: makeMockEl({ tag: 'MODEL-RESPONSE', text: 'Gemini said\nBFS uses a queue.' }),
    stopVisible: false,
    copyBtnCount: 1,
    runMarker: 'm1',
  });
  assert.equal(r4.shellOnly, false);
  assert.equal(r4.effectiveTextLen, 'BFS uses a queue.'.length);
  assert.equal(r4.ready, true);

  // 隐藏节点与思考节点不计入有效正文；状态机首帧 0 与空壳不得推进 firstTextMs 或 generating
  const hiddenResp = makeMockEl({
    tag: 'MODEL-RESPONSE',
    children: [
      makeMockEl({ tag: 'DIV', ariaHidden: 'true', text: 'hidden label' }),
      makeMockEl({ tag: 'MODEL-THOUGHTS', text: 'thinking...' }),
      makeMockEl({ tag: 'BUTTON', text: 'Gemini said' }),
    ],
  });
  const rHidden = runPollInVm({ respEl: hiddenResp, stopVisible: true, copyBtnCount: 0 });
  assert.equal(rHidden.effectiveTextLen, 0);

  const st = createProgressState({ nowMs: 1000, firstTextTimeoutMs: 150000, firstTextSoftMs: 60000, stallTimeoutMs: 90000 });
  const s1 = stepProgressState(st, r1, { nowMs: 1000 });
  const s2 = stepProgressState(st, r2, { nowMs: 20000 });
  const s3 = stepProgressState(st, r3, { nowMs: 151000 });
  assert.equal(s1.first_text_ms, null);
  assert.equal(s1.last_confirmed_stage, 'accepted');
  assert.equal(s2.progressed, false);
  assert.equal(s2.first_text_ms, null);
  assert.equal(s3.action, 'fail');
  assert.equal(s3.reason, 'no_progress_timeout');
  assert.equal(s3.detail_reason, DETAIL_REASONS.EMPTY_RESPONSE_SHELL);
  assert.equal(s3.stage, 'needs_review');
  assert.equal(s3.forbid_redispatch, true);
});

test('T02) 80 秒才出现首字：60 秒软检查不中断，首字预算与后续停滞预算独立', () => {
  const st = createProgressState({ nowMs: 0, firstTextTimeoutMs: 150000, firstTextSoftMs: 60000, stallTimeoutMs: 90000, stallSoftMs: 60000 });
  const soft = stepProgressState(st, { responseShell: true, effectiveTextLen: 0, stopVisible: true, copyBtnCount: 0 }, { nowMs: 65000 });
  assert.equal(soft.action, 'continue');
  assert.equal(soft.soft_check, DETAIL_REASONS.EMPTY_RESPONSE_SHELL);
  assert.equal(soft.first_text_ms, null);

  const first = stepProgressState(st, { responseShell: true, effectiveTextLen: 12, effectiveTextHash: 'aaaa1111', blockCount: 1, stopVisible: true, copyBtnCount: 0 }, { nowMs: 80000 });
  assert.equal(first.action, 'continue');
  assert.equal(first.first_text_ms, 80000);
  assert.equal(first.last_text_ms, 80000);
  assert.equal(first.last_confirmed_stage, 'generating');

  const growing = stepProgressState(st, { responseShell: true, effectiveTextLen: 48, effectiveTextHash: 'bbbb2222', blockCount: 2, stopVisible: true, copyBtnCount: 0 }, { nowMs: 165000 });
  assert.equal(growing.action, 'continue');
  assert.equal(growing.last_text_ms, 165000);

  const stall = stepProgressState(st, { responseShell: true, effectiveTextLen: 48, effectiveTextHash: 'bbbb2222', blockCount: 2, stopVisible: true, copyBtnCount: 0 }, { nowMs: 256000 });
  assert.equal(stall.action, 'fail');
  assert.equal(stall.reason, 'no_progress_timeout');
  assert.equal(stall.detail_reason, DETAIL_REASONS.GENERATION_STALLED);
  assert.equal(stall.last_confirmed_stage, 'generating');
});

test('T03) 等长实质改写刷新进度，样式抖动与 A<->B 往返振荡不得无限续期', () => {
  const st = createProgressState({ nowMs: 0, firstTextTimeoutMs: 150000, stallTimeoutMs: 90000 });
  assert.equal(stepProgressState(st, { effectiveTextLen: 50, effectiveTextHash: 'h1', stopVisible: true }, { nowMs: 1000 }).progressed, true);
  // 同哈希抖动
  assert.equal(stepProgressState(st, { effectiveTextLen: 50, effectiveTextHash: 'h1', stopVisible: true }, { nowMs: 10000 }).progressed, false);
  // 等长实质改写 h2 -> 允许刷新
  const rewrite = stepProgressState(st, { effectiveTextLen: 50, effectiveTextHash: 'h2', stopVisible: true }, { nowMs: 20000 });
  assert.equal(rewrite.progressed, true);
  assert.equal(rewrite.last_text_ms, 20000);
  // A<->B 振荡回到 h1 -> 不得续期
  const osc1 = stepProgressState(st, { effectiveTextLen: 50, effectiveTextHash: 'h1', stopVisible: true }, { nowMs: 70000 });
  assert.equal(osc1.progressed, false);
  assert.equal(osc1.last_text_ms, 20000);
  const osc2 = stepProgressState(st, { effectiveTextLen: 50, effectiveTextHash: 'h2', stopVisible: true }, { nowMs: 111000 });
  assert.equal(osc2.action, 'fail');
  assert.equal(osc2.detail_reason, DETAIL_REASONS.GENERATION_STALLED);
});

test('T04) 一次性完成无 Stop 可进入候选取回；仅代码块复制按钮不得误取', () => {
  const st = createProgressState({ nowMs: 0, stablePollsRequired: 2 });
  const once = { effectiveTextLen: 120, effectiveTextHash: 'done1', blockCount: 2, stopVisible: false, copyBtnCount: 1 };
  assert.equal(stepProgressState(st, once, { nowMs: 500 }).action, 'continue');
  assert.equal(stepProgressState(st, once, { nowMs: 1500 }).action, 'candidate_ready');

  // 仅有代码块内部复制按钮时 copyBtnCount 必须为 0
  const codeCopyOnly = makeMockEl({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'Copy code' },
    visible: true,
  });
  codeCopyOnly.closest = (sel) => (/pre|code-block/i.test(sel) ? {} : null);
  const resp = makeMockEl({ tag: 'MODEL-RESPONSE', text: '```js\nconst a = 1;\n```' });
  resp.querySelectorAll = () => [codeCopyOnly];
  const poll = vm.runInNewContext(buildPollStateJs(''), {
    document: {
      body: { innerText: '' },
      querySelectorAll: (sel) => (sel === 'model-response' ? [resp] : []),
    },
    location: { origin: 'https://gemini.google.com', pathname: '/app/1111111111111111' },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    Math, RegExp, String, Number, Boolean, Array, Set, JSON,
  });
  assert.equal(poll.copyBtnCount, 0);
  assert.equal(poll.ready, false);
});

test('T05) 主选择器空但独立信号持续有正文报 detector_mismatch；CDP 异常报 probe_unavailable', () => {
  const stMismatch = createProgressState({ nowMs: 0, firstTextTimeoutMs: 150000 });
  const snap = { responseShell: true, effectiveTextLen: 0, altVisibleTextLen: 180, altBlockCount: 2, stopVisible: true };
  stepProgressState(stMismatch, snap, { nowMs: 1000 });
  stepProgressState(stMismatch, snap, { nowMs: 2000 });
  const failMismatch = stepProgressState(stMismatch, snap, { nowMs: 151000 });
  assert.equal(failMismatch.action, 'fail');
  assert.equal(failMismatch.detail_reason, DETAIL_REASONS.DETECTOR_MISMATCH);
  assert.equal(failMismatch.next_action, 'manual_review');

  const stProbe = createProgressState({ nowMs: 0, maxProbeFailures: 3 });
  assert.equal(stepProgressState(stProbe, { probeError: true }, { nowMs: 1000 }).action, 'continue');
  assert.equal(stepProgressState(stProbe, null, { nowMs: 2000 }).action, 'continue');
  const failProbe = stepProgressState(stProbe, { probeError: true }, { nowMs: 3000 });
  assert.equal(failProbe.action, 'fail');
  assert.equal(failProbe.detail_reason, DETAIL_REASONS.PROBE_UNAVAILABLE);
  assert.equal(failProbe.forbid_redispatch, true);
});

test('T06) 跳回首页、跨会话串单与错标记均被拦截且禁重派', () => {
  const stHome = createProgressState({ nowMs: 0 });
  const fHome = stepProgressState(
    stHome,
    { pageUrl: 'https://gemini.google.com/app', effectiveTextLen: 0 },
    { nowMs: 1000, expectedUrl: 'https://gemini.google.com/app/1111111111111111' }
  );
  assert.equal(fHome.action, 'fail');
  assert.equal(fHome.reason, 'chat_url_mismatch');
  assert.equal(fHome.detail_reason, DETAIL_REASONS.CHAT_UNAVAILABLE);
  assert.equal(fHome.forbid_redispatch, true);

  const stSwap = createProgressState({ nowMs: 0 });
  const fSwap = stepProgressState(
    stSwap,
    { pageUrl: 'https://gemini.google.com/app/2222222222222222', effectiveTextLen: 50, effectiveTextHash: 'x1' },
    { nowMs: 1000, expectedUrl: 'https://gemini.google.com/app/1111111111111111' }
  );
  assert.equal(fSwap.action, 'fail');
  assert.equal(fSwap.detail_reason, DETAIL_REASONS.IDENTITY_CONFLICT);
  assert.equal(fSwap.forbid_redispatch, true);
});

test('T07) 未知长度存 null，明确空壳存 0；batch-ledger 同阶段正文增长刷新批次进展', () => {
  const ledger = createBatchLedger({
    batchGroupId: 't07',
    units: [{ unit_id: 'u01', out_file: 'out/u01.md', prompt: 'hi' }],
  });
  assert.equal(ledger.units[0].effective_body_len, null);
  assert.equal(ledger.units[0].first_text_ms, null);
  recordUnitOutcome(ledger, 'u01', { stage: 'accepted', status: 'running', effective_body_len: 0 });
  assert.equal(ledger.units[0].effective_body_len, 0);
  const t1 = '2026-12-25T10:00:00.000Z';
  recordUnitOutcome(ledger, 'u01', {
    stage: 'generating',
    status: 'running',
    effective_body_len: 100,
    first_text_ms: 500,
    last_text_ms: 500,
    body_progress_at: t1,
  });
  const t2 = '2026-12-25T10:00:20.000Z';
  recordUnitOutcome(ledger, 'u01', {
    stage: 'generating',
    effective_body_len: 220,
    last_text_ms: 20500,
    body_progress_at: t2,
  });
  assert.equal(ledger.units[0].last_body_progress_at, t2);
  assert.equal(ledger.last_effective_progress_at, t2);
});

test('T10) 批量 c=1 空壳超时返回与单路语义一致：no_progress_timeout + empty_response_shell + stage=needs_review', async () => {
  const tmp = mkTmp('v1931-t10-');
  try {
    const ledgerPath = path.join(tmp, 'ledger.json');
    const ledger = createBatchLedger({
      batchGroupId: 't10',
      units: [{ unit_id: 'u01', out_file: 'out/u01.md', prompt: '解释 BFS', min_chars: 20 }],
    });
    saveBatchLedger(ledgerPath, ledger);
    let submitCalls = 0;
    const res = await runBatchExecutor({
      ledgerPath,
      workdir: tmp,
      concurrency: 1,
      timeoutSec: 20,
      firstTextTimeoutMs: 1200,
      stallTimeoutMs: 1200,
      pollIntervalMs: 50,
      deps: {
        async prepareTab() { return { ok: true, target_id: 'T1', created_tab: true }; },
        async submitPrompt() {
          submitCalls += 1;
          return { ok: true, chat_url: 'https://gemini.google.com/app/abcdef123456', stage: 'accepted', clicked: true };
        },
        async pollTab() {
          return {
            ok: true,
            pageUrl: 'https://gemini.google.com/app/abcdef123456',
            responseShell: true,
            responseCount: 1,
            effectiveTextLen: 0,
            stopVisible: true,
            copyBtnCount: 0,
          };
        },
        async extractTab() { throw new Error('must not extract empty shell'); },
      },
    });
    assert.equal(submitCalls, 1);
    assert.equal(res.ok, false);
    assert.equal(res.unit_metrics[0].stage, 'needs_review');
    assert.equal(res.unit_metrics[0].last_reason, 'no_progress_timeout');
    assert.equal(res.unit_metrics[0].detail_reason, DETAIL_REASONS.EMPTY_RESPONSE_SHELL);
    assert.equal(res.unit_metrics[0].first_text_ms, null);
    assert.equal(res.unit_metrics[0].effective_body_len, 0);
    const saved = loadBatchLedger(ledgerPath);
    assert.equal(saved.units[0].last_confirmed_stage, 'accepted');
    const b = resolveStageBudgets({ totalTimeoutMs: 240000 });
    assert.equal(b.first_text_timeout_ms, 150000);
    assert.equal(b.stall_timeout_ms, 90000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T09) quiet-browser headless/minimized 独立契约与 MCP 禁暴露 browser_mode', async () => {
  const { spawnSync } = await import('node:child_process');
  const { TOOLS } = await import('../gemlatch-web/mcp-server.mjs');
  for (const t of TOOLS) {
    const props = t.inputSchema?.properties || {};
    assert.equal('browser_mode' in props, false, `MCP tool ${t.name} must not expose browser_mode`);
    assert.equal('browserMode' in props, false, `MCP tool ${t.name} must not expose browserMode`);
  }
  const qb = path.resolve('gemlatch-web/quiet-browser.ps1');
  const psScript = `
    $ErrorActionPreference='Stop'
    . '${qb.replaceAll("'", "''")}'
    $exe = Join-Path $env:TEMP 'test chrome.exe'
    $profile = Join-Path $env:TEMP 'test agy min'
    $defaultProfile = Join-Path $env:LOCALAPPDATA 'Google\\Chrome\\User Data'
    $minCmd = '"' + $exe + '" --disable-notifications --mute-audio --remote-debugging-port=9344 "--user-data-dir=' + $profile + '" --proxy-server=http://127.0.0.1:7897'
    $headCmd = '"' + $exe + '" --headless=new --disable-notifications --mute-audio --remote-debugging-port=9344 "--user-data-dir=' + $profile + '" --proxy-server=http://127.0.0.1:7897'
    $minInfo = [pscustomobject]@{ ExecutablePath = $exe; CommandLine = $minCmd }
    $headInfo = [pscustomobject]@{ ExecutablePath = $exe; CommandLine = $headCmd }
    $defInfo = [pscustomobject]@{ ExecutablePath = $exe; CommandLine = $minCmd.Replace($profile, $defaultProfile) }
    if (!(Test-QuietOwner $minInfo $profile 9344 $exe 'minimized' '127.0.0.1' 7897)) { throw 'valid minimized rejected' }
    if (Test-QuietOwner $headInfo $profile 9344 $exe 'minimized' '127.0.0.1' 7897) { throw 'headless accepted as minimized' }
    if (Test-QuietOwner $minInfo $profile 9344 $exe 'headless') { throw 'minimized accepted as headless' }
    if (Test-QuietOwner $defInfo $defaultProfile 9344 $exe 'minimized' '127.0.0.1' 7897) { throw 'default profile accepted' }
    if (Test-QuietOwner $minInfo $profile 9344 $exe 'minimized' '127.0.0.1' 9999) { throw 'wrong proxy accepted' }
    'T09_OK'
  `;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', psScript], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /T09_OK/);
});

test('T08) 异步提交与观测解耦：u03 准备/提交慢阻塞 250ms 期间，u02 持续被观测并率先落盘，晚到旧事件不回退 verified', async () => {
  const tmp = mkTmp('v1931-t08-');
  try {
    const ledgerPath = path.join(tmp, 'ledger.json');
    const ledger = createBatchLedger({
      batchGroupId: 't08',
      units: [
        { unit_id: 'u01', out_file: 'out/u01.md', prompt: 'pilot', min_chars: 10 },
        { unit_id: 'u02', out_file: 'out/u02.md', prompt: 'fast', min_chars: 10 },
        { unit_id: 'u03', out_file: 'out/u03.md', prompt: 'slow submit', min_chars: 10 },
      ],
      maxParallel: 2,
    });
    saveBatchLedger(ledgerPath, ledger);
    const delay = (ms) => new Promise((r) => setTimeout(r, ms));
    const events = [];
    const pollCounts = { u01: 0, u02: 0, u03: 0 };
    const u02PollsWhileU03Submitting = [];
    let u03Submitting = false;

    const res = await runBatchExecutor({
      ledgerPath,
      workdir: tmp,
      concurrency: 2,
      timeoutSec: 20,
      firstTextTimeoutMs: 5000,
      stallTimeoutMs: 5000,
      pollIntervalMs: 20,
      deps: {
        async prepareTab(u) {
          if (u.unit_id === 'u03') {
            u03Submitting = true;
            events.push('u03_submit_start');
            await delay(260);
            u03Submitting = false;
            events.push('u03_submit_end');
          }
          return { ok: true, target_id: `T_${u.unit_id}`, created_tab: true };
        },
        async submitPrompt(u) {
          const hex = u.unit_id === 'u01' ? '111111111111' : (u.unit_id === 'u02' ? '222222222222' : '333333333333');
          return { ok: true, chat_url: `https://gemini.google.com/app/${hex}`, stage: 'accepted', clicked: true };
        },
        async pollTab(u) {
          pollCounts[u.unit_id] += 1;
          if (u.unit_id === 'u02' && u03Submitting) u02PollsWhileU03Submitting.push(pollCounts.u02);
          const hex = u.unit_id === 'u01' ? '111111111111' : (u.unit_id === 'u02' ? '222222222222' : '333333333333');
          return {
            ok: true,
            pageUrl: `https://gemini.google.com/app/${hex}`,
            responseShell: true,
            responseCount: 1,
            effectiveTextLen: 40,
            effectiveTextHash: `hash_${u.unit_id}`,
            blockCount: 1,
            stopVisible: false,
            copyBtnCount: 1,
          };
        },
        async extractTab(u) {
          events.push(`${u.unit_id}_extracted`);
          return { ok: true, text: `正文内容超过十个字符 ${u.unit_id}\nAGY_END: ${u.run_id}`, method: 'clipboard_hook' };
        },
        async cleanupTab() {
          return { ok: true, reason: 'ok' };
        },
      },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.verified_this_run.length, 3);
    assert.ok(u02PollsWhileU03Submitting.length >= 1, 'u02 must be polled while u03 prepareTab/submitPrompt is running');
    const idxU02 = events.indexOf('u02_extracted');
    const idxU03End = events.indexOf('u03_submit_end');
    assert.ok(idxU02 >= 0 && idxU03End >= 0 && idxU02 < idxU03End, `u02 should finish before u03 submit ends: ${events.join(',')}`);
    assert.equal(res.cleanup_ok_count, 3);
    assert.ok(res.poll_gap_ms && typeof res.poll_gap_ms.samples === 'number');
    assert.ok(res.active_tabs_max >= 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T11) thinking-overlay 38 字符思考叠层与角色播报节点不误报首字；model-response-content 有正文后才触发 first_text_ms', () => {
  const thinkingOverlay = makeMockEl({ tag: 'THINKING-OVERLAY', text: 'Analyzing Depth-First Search request..' });
  const announcer = makeMockEl({ tag: 'DIV', className: 'model-response-label-announcer', text: 'Gemini said' });
  const emptyContent = makeMockEl({ tag: 'MODEL-RESPONSE-CONTENT', text: '' });
  const thinkingResp = makeMockEl({
    tag: 'MODEL-RESPONSE',
    children: [thinkingOverlay, announcer, emptyContent],
  });
  thinkingResp.querySelector = (sel) => {
    if (sel === 'thinking-overlay') return thinkingOverlay;
    if (sel === 'model-response-content') return emptyContent;
    return null;
  };
  const altThoughtNode = makeMockEl({ tag: 'DIV', className: 'markdown', text: 'Analyzing Depth-First Search request..' });
  altThoughtNode.closest = (sel) => (/thinking-overlay/i.test(sel) ? thinkingOverlay : null);

  const rThinking = runPollInVm({
    respEl: thinkingResp,
    stopVisible: true,
    copyBtnCount: 0,
    altNodes: [altThoughtNode],
  });
  assert.equal(rThinking.thinkingActive, true);
  assert.equal(rThinking.effectiveTextLen, 0);
  assert.equal(rThinking.shellOnly, true);
  assert.equal(rThinking.altVisibleTextLen, 0);
  assert.equal(rThinking.ready, false);

  const st = createProgressState({ nowMs: 0, firstTextTimeoutMs: 180000, stallTimeoutMs: 90000 });
  const s1 = stepProgressState(st, rThinking, { nowMs: 37000 });
  assert.equal(s1.first_text_ms, null);
  assert.equal(s1.last_confirmed_stage, 'accepted');
  assert.equal(s1.detail_reason, DETAIL_REASONS.EMPTY_RESPONSE_SHELL);

  // model-response-content 出现真实正文后才触发 first_text_ms
  const filledContent = makeMockEl({ tag: 'MODEL-RESPONSE-CONTENT', text: '## 核心思想\n深度优先搜索沿着一条路径走到底。' });
  const filledResp = makeMockEl({
    tag: 'MODEL-RESPONSE',
    children: [thinkingOverlay, announcer, filledContent],
  });
  filledResp.querySelector = (sel) => {
    if (sel === 'thinking-overlay') return thinkingOverlay;
    if (sel === 'model-response-content') return filledContent;
    return null;
  };
  const rFilled = runPollInVm({ respEl: filledResp, stopVisible: true, copyBtnCount: 0 });
  assert.ok(rFilled.effectiveTextLen > 10);
  const s2 = stepProgressState(st, rFilled, { nowMs: 91000 });
  assert.equal(s2.first_text_ms, 91000);
  assert.equal(s2.last_confirmed_stage, 'generating');
});
