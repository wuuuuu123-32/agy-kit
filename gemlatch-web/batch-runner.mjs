// 单一持锁后台批量执行器（零外部依赖）：
// 发送严格串行（1路）+ 生成多槽位（默认1，支持1..4）+ 每页独立观测 + 就绪优先短互斥读回。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  formatBatchStatusSummary,
  loadBatchLedger,
  recordUnitOutcome,
  saveBatchLedger,
  selectBatchDispatchPlan,
} from './batch-ledger.mjs';
import {
  BUILD_CLIPBOARD_EXTRACT_JS,
  buildPollStateJs,
  atomicPromoteFile,
  lengthBucket,
  validateExtractedMarkdown,
} from './extract-core.mjs';
import {
  createProgressState,
  resolveStageBudgets,
  stepProgressState,
} from './progress-state.mjs';
import {
  canEnterWebCircuit,
  recordWebCircuitOutcome,
} from './web-circuit.mjs';
import { cleanupChatById } from './cleanup-chat.mjs';
import { evaluateRecoveryProbe, selectRecoveryTab } from './recover-chat.mjs';
import { BUILD_AUTH_PROBE_JS, evaluateAuthState } from './web-auth.mjs';
import { packText } from './background-text.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeRunId() {
  return crypto.randomBytes(8).toString('hex');
}

function buildUnitPrompt(unit, workdir, runId) {
  let basePrompt = String(unit.prompt || '').trim();
  if (!basePrompt && unit.prompt_file) {
    const abs = resolve(workdir, unit.prompt_file);
    basePrompt = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '').trim();
  }
  const packed = packText(basePrompt, workdir, Array.isArray(unit.context_files) ? unit.context_files : []);
  return `${packed}\nReturn the entire Markdown in the final response. End the body with this exact standalone line before any GEMLATCH_DONE sentinel:\nAGY_END: ${runId}`;
}

function runNodeAsync(args, { input = '', timeoutMs = 40000 } = {}) {
  return new Promise((resolveDone) => {
    let settled = false;
    const child = spawn(process.execPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      resolveDone({ status: null, stdout, stderr, timedOut: true });
    }, Math.max(1000, timeoutMs));
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveDone({ status: null, stdout, stderr: String(err?.message || err), timedOut: false });
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveDone({ status: code, stdout, stderr, timedOut: false });
    });
    try {
      if (input) child.stdin.write(input);
      child.stdin.end();
    } catch {}
  });
}

function calcP50(nums) {
  if (!nums.length) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

async function openCdpWs(wsUrl, timeoutMs = 4000) {
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error('ws_open_timeout')), timeoutMs);
    ws.addEventListener('open', () => { clearTimeout(t); ok(); }, { once: true });
    ws.addEventListener('error', (e) => { clearTimeout(t); fail(e); }, { once: true });
  });
  let seq = 0;
  const send = (method, params = {}, stepTimeoutMs = 8000) =>
    new Promise((ok, fail) => {
      const cid = ++seq;
      const timer = setTimeout(() => {
        ws.removeEventListener('message', handler);
        fail(new Error(`cdp_timeout:${method}`));
      }, stepTimeoutMs);
      const handler = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id !== cid) return;
        clearTimeout(timer);
        ws.removeEventListener('message', handler);
        if (msg.error || msg.result?.exceptionDetails) fail(new Error(msg.error?.message || 'cdp_eval_error'));
        else ok(msg.result);
      };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id: cid, method, params }));
    });
  return { ws, send };
}

function createRealDeps({ cdpPort, workdir, webModel = 'auto' }) {
  const prepareScript = join(__dirname, 'prepare-web.mjs');
  const submitScript = join(__dirname, 'background-text.mjs');
  const tmpDir = fs.mkdtempSync(join(os.tmpdir(), 'agy-batch-'));

  const listTabs = async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(4000) });
    const tabs = await res.json();
    return (Array.isArray(tabs) ? tabs : []).filter((t) => t.type === 'page');
  };

  const findExactTab = async (unit) => {
    const tabs = await listTabs();
    if (!unit.chat_url && unit.target_id) {
      const exact = tabs.filter((t) =>
        t.id === unit.target_id &&
        /^https:\/\/gemini\.google\.com\/app(?:\/[0-9a-f]{12,32})?\/?(?:[?#].*)?$/i.test(String(t.url || ''))
      );
      if (exact.length === 1) return { ok: true, tab: exact[0] };
      return { ok: false, reason: exact.length > 1 ? 'duplicate_gemini_tab' : 'no_gemini_tab' };
    }
    const sel = selectRecoveryTab(tabs, { chatUrl: unit.chat_url, targetId: unit.target_id });
    if ((sel.mode === 'matched_target' || sel.mode === 'matched_url') && sel.tab) {
      return { ok: true, tab: sel.tab };
    }
    const reason = sel.mode === 'ambiguous'
      ? 'duplicate_gemini_tab'
      : (sel.mode === 'invalid_url' ? 'invalid_chat_url' : 'no_gemini_tab');
    return { ok: false, reason };
  };

  return {
    cleanupTemp() {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    },
    async prepareTab(unit, fullPrompt) {
      const args = [prepareScript, String(cdpPort), '--fresh', '--model', webModel];
      if (unit.min_chars > 0) args.push('--min-chars', String(unit.min_chars));
      const proc = await runNodeAsync(args, { input: fullPrompt, timeoutMs: 60000 });
      const last = String(proc.stdout || '').trim().split(/\r?\n/).pop() || '';
      let parsed = null;
      try { parsed = last ? JSON.parse(last) : null; } catch {}
      if (proc.status !== 0 || !parsed?.ok || !parsed?.tab_id) {
        return {
          ok: false,
          reason: proc.timedOut ? 'prepare_timeout' : (parsed?.error_code || parsed?.reason || 'prepare_failed'),
          auth_state: parsed?.auth_state || '',
        };
      }
      return { ok: true, target_id: String(parsed.tab_id), created_tab: Boolean(parsed.created_tab) };
    },
    async submitPrompt(unit, fullPrompt, targetId, runId) {
      const pFile = join(tmpDir, `prompt_${unit.unit_id}_${runId}.txt`);
      fs.writeFileSync(pFile, fullPrompt, 'utf8');
      try {
        const proc = await runNodeAsync(
          [submitScript, String(cdpPort), targetId, pFile, '30000', runId, '--allow-pending-url'],
          { timeoutMs: 40000 }
        );
        const last = String(proc.stdout || '').trim().split(/\r?\n/).pop() || '';
        let parsed = null;
        try { parsed = last ? JSON.parse(last) : null; } catch {}
        if (proc.status === 0 && parsed?.status === 'sent' && (parsed?.chat_url || parsed?.chat_url_pending === true)) {
          return {
            ok: true,
            chat_url: String(parsed.chat_url || ''),
            chat_url_pending: Boolean(parsed.chat_url_pending),
            stage: parsed.stage || 'accepted',
            clicked: true,
          };
        }
        return {
          ok: false,
          clicked: parsed?.clicked === true ? true : (parsed?.clicked === false ? false : null),
          reason: proc.timedOut ? 'background_submit_timeout' : (parsed?.reason || parsed?.status || 'send_unknown'),
          stage: parsed?.stage || (parsed?.clicked === false ? 'prepared' : 'send_unknown'),
        };
      } finally {
        try { fs.unlinkSync(pFile); } catch {}
      }
    },
    async pollTab(unit) {
      const found = await findExactTab(unit);
      if (!found.ok) return { ok: false, reason: found.reason };
      let conn;
      try {
        conn = await openCdpWs(found.tab.webSocketDebuggerUrl);
        const r = await conn.send('Runtime.evaluate', { expression: buildPollStateJs(unit.run_id || ''), returnByValue: true }, 5000);
        const val = r?.result?.value;
        if (!val || typeof val !== 'object') return { ok: false, probeError: true, reason: 'probe_unavailable' };
        return { ok: true, ...val };
      } catch {
        return { ok: false, probeError: true, reason: 'browser_disconnected' };
      } finally {
        if (conn) try { conn.ws.close(); } catch {}
      }
    },
    async extractTab(unit) {
      const found = await findExactTab(unit);
      if (!found.ok) return { ok: false, reason: found.reason };
      const expectedUrl = String(unit.chat_url || '').split(/[?#]/)[0];
      let conn;
      try {
        conn = await openCdpWs(found.tab.webSocketDebuggerUrl);
        const r = await conn.send('Runtime.evaluate', {
          awaitPromise: true,
          returnByValue: true,
          expression: BUILD_CLIPBOARD_EXTRACT_JS,
        }, 12000);
        const val = r?.result?.value;
        if (!val || !val.ok) {
          return {
            ok: false,
            reason: val?.reason === 'response_not_found'
              ? 'response_not_found'
              : (val?.foundBtn === false ? 'copy_button_missing' : 'copy_unverified'),
          };
        }
        if (expectedUrl && val.page !== expectedUrl) {
          return { ok: false, reason: 'chat_url_mismatch' };
        }
        if (val.method !== 'clipboard_hook') {
          return { ok: false, reason: 'copy_unverified' };
        }
        return { ok: true, text: val.text, method: val.method };
      } catch {
        return { ok: false, reason: 'browser_disconnected' };
      } finally {
        if (conn) try { conn.ws.close(); } catch {}
      }
    },
    async recoverUnit(unit) {
      const tabs = await listTabs().catch(() => null);
      if (!tabs) return { ok: false, reason: 'browser_disconnected' };
      const sel = selectRecoveryTab(tabs, { chatUrl: unit.chat_url, targetId: unit.target_id });
      if ((sel.mode !== 'matched_target' && sel.mode !== 'matched_url') || !sel.tab) {
        const reason = sel.mode === 'ambiguous'
          ? 'duplicate_gemini_tab'
          : (sel.mode === 'invalid_url' ? 'invalid_chat_url' : 'no_gemini_tab');
        return { ok: false, reason };
      }
      let conn;
      try {
        conn = await openCdpWs(sel.tab.webSocketDebuggerUrl);
        const authRaw = await conn.send('Runtime.evaluate', { expression: BUILD_AUTH_PROBE_JS, returnByValue: true }, 5000);
        const authState = evaluateAuthState(JSON.parse(authRaw?.result?.value || '{}'));
        const curUrl = await conn.send('Runtime.evaluate', { expression: 'location.origin + location.pathname', returnByValue: true }, 5000);
        const markerInfo = unit.run_id
          ? await conn.send('Runtime.evaluate', {
              expression: `(()=>{const q=[...document.querySelectorAll('user-query')];return {hasTurns:q.length>0,found:q.some(e=>(e.innerText||'').includes(${JSON.stringify(unit.run_id)}))}})()`,
              returnByValue: true,
            }, 5000)
          : { result: { value: { hasTurns: false, found: false } } };
        const probe = evaluateRecoveryProbe({
          expectedUrl: unit.chat_url || '',
          currentUrl: curUrl?.result?.value || '',
          authState,
          markerFound: Boolean(markerInfo?.result?.value?.found),
          hasUserTurns: Boolean(markerInfo?.result?.value?.hasTurns),
        });
        if (!probe.ok) return { ok: false, reason: probe.reason };
        return { ok: true, target_id: String(sel.tab.id || ''), chat_url: String(curUrl?.result?.value || unit.chat_url || ''), stage: probe.stage };
      } catch {
        return { ok: false, reason: 'browser_disconnected' };
      } finally {
        if (conn) try { conn.ws.close(); } catch {}
      }
    },
    async cleanupTab(unit) {
      const m = String(unit.chat_url || '').match(/\/app\/([0-9a-f]{12,32})(?:[?#].*)?$/i);
      if (!m) return { ok: false, reason: 'invalid_chat_id' };
      try {
        const res = await cleanupChatById({
          chatId: m[1],
          cdpPort: String(cdpPort),
          expectedTargetId: unit.target_id || '',
          dryRun: false,
        });
        const ok = res.exitCode === 0;
        if (ok && unit.target_id) {
          try {
            const tabs = await listTabs();
            if (tabs.length > 1) {
              await fetch(`http://127.0.0.1:${cdpPort}/json/close/${encodeURIComponent(unit.target_id)}`, {
                signal: AbortSignal.timeout(4000),
              });
            }
          } catch {}
        }
        return { ok, reason: res.result?.reason || (ok ? 'ok' : 'cleanup_failed') };
      } catch {
        return { ok: false, reason: 'cleanup_exception' };
      }
    },
  };
}

export async function runBatchExecutor({
  ledgerPath,
  workdir = process.cwd(),
  cdpPort = 9222,
  webModel = 'auto',
  concurrency = 1,
  timeoutSec = 1800,
  keepChat = false,
  noProgressMs = 90000,
  firstTextTimeoutMs = 0,
  stallTimeoutMs = 0,
  pollIntervalMs = 1000,
  stopFile = '',
  circuitFile = '',
  deps = null,
} = {}) {
  const absLedger = resolve(ledgerPath);
  const absWorkdir = resolve(workdir);
  if (circuitFile) {
    const gate = canEnterWebCircuit(circuitFile);
    if (!gate.allowed) {
      return {
        ok: false,
        exit_code: 42,
        status: 'web_circuit_open',
        reason: gate.reason,
        last_reason: gate.last_reason,
        retry_after_ms: gate.retry_after_ms,
      };
    }
  }
  const ledger = loadBatchLedger(absLedger);
  const cap = Math.min(4, Math.max(1, Number(concurrency) || Number(ledger.concurrency) || 1));
  ledger.concurrency = cap;
  const effStopFile = stopFile || `${absLedger}.STOP`;
  const startMonotonic = Date.now();
  const totalBudgetMs = Math.max(10, Number(timeoutSec) || 1800) * 1000;
  const stageBudgets = resolveStageBudgets({
    totalTimeoutMs: totalBudgetMs,
    firstTextTimeoutMs,
    stallTimeoutMs,
    legacyNoProgressMs: noProgressMs,
  });
  const deadline = startMonotonic + totalBudgetMs;
  ledger.deadline_at = new Date(deadline).toISOString();

  const runtimeDeps = deps || createRealDeps({ cdpPort, workdir: absWorkdir, webModel });
  const progressMap = new Map(); // unit_id -> { pState, readyAtMonotonic }
  const makeUnitTracker = (initialStage = 'accepted') => ({
    pState: createProgressState({
      nowMs: Date.now(),
      initialStage,
      firstTextTimeoutMs: stageBudgets.first_text_timeout_ms,
      firstTextSoftMs: stageBudgets.first_text_soft_ms,
      stallTimeoutMs: stageBudgets.stall_timeout_ms,
      stallSoftMs: stageBudgets.stall_soft_ms,
      stablePollsRequired: 2,
      maxProbeFailures: 4,
    }),
    readyAtMonotonic: null,
  });
  const recoveredIds = new Set();
  const verifiedThisRun = [];
  const unitCharMap = new Map();
  let pilotMs = null;
  let pilotDoneAt = null;
  let firstExtractAttemptCount = 0;
  let firstExtractSuccessCount = 0;
  let cleanupOkCount = 0;
  let extractLockBusy = false;
  let exitReason = 'ok';
  let activeSubmitPromise = null;
  let submitQueueMaxMs = 0;
  let submitQueueTotalMs = 0;
  let copyQueueMaxMs = 0;
  let activeTabsMax = 0;
  let maxEventLoopLagMs = 0;
  let lastPollTickMs = null;
  const pollGapSamples = [];
  const pollSeqMap = new Map();
  const inFlightPolls = new Map(); // unit_id -> Promise
  const completedPolls = [];
  const cleanupQueue = [];
  let activeCleanupPromise = null;

  const startCleanupDrain = () => {
    if (activeCleanupPromise || cleanupQueue.length === 0) return;
    activeCleanupPromise = (async () => {
      while (cleanupQueue.length > 0) {
        const job = cleanupQueue.shift();
        let cleanupReason = 'cleanup_failed';
        try {
          const cRes = await runtimeDeps.cleanupTab(job.unit);
          cleanupReason = cRes?.ok ? 'ok' : (cRes?.reason || 'cleanup_failed');
          if (cRes?.ok) cleanupOkCount += 1;
        } catch {
          cleanupReason = 'cleanup_exception';
        }
        recordUnitOutcome(ledger, job.unit.unit_id, { cleanup_reason: cleanupReason });
        saveBatchLedger(absLedger, ledger);
      }
    })().finally(() => {
      activeCleanupPromise = null;
    });
  };

  const launchAsyncSubmit = (unit) => {
    const submitStartMs = Date.now();
    const runId = makeRunId();
    activeSubmitPromise = (async () => {
      let fullPrompt = '';
      try {
        fullPrompt = buildUnitPrompt(unit, absWorkdir, runId);
      } catch (err) {
        recordUnitOutcome(ledger, unit.unit_id, {
          stage: 'prepared',
          status: 'needs_review',
          isolated: true,
          last_reason: String(err?.message || 'prompt_prepare_failed').slice(0, 64),
        });
        saveBatchLedger(absLedger, ledger);
        return;
      }

      const prep = await runtimeDeps.prepareTab(unit, fullPrompt);
      if (!prep?.ok || !prep?.target_id) {
        recordUnitOutcome(ledger, unit.unit_id, {
          stage: 'prepared',
          status: 'needs_review',
          last_reason: prep?.reason || 'prepare_failed',
        });
        saveBatchLedger(absLedger, ledger);
        return;
      }

      // 写盘提交意图（失败则零发送）
      try {
        recordUnitOutcome(ledger, unit.unit_id, {
          stage: 'submitting',
          status: 'submitting',
          clicked: false,
          target_id: prep.target_id,
          run_id: runId,
          attempt_no: (Number(unit.attempt_no) || 0) + 1,
          last_reason: '',
          detail_reason: '',
        });
        saveBatchLedger(absLedger, ledger);
      } catch {
        exitReason = 'ledger_write_failed';
        ledger.paused = true;
        ledger.pause_reason = 'ledger_write_failed';
        return;
      }

      const sub = await runtimeDeps.submitPrompt(unit, fullPrompt, prep.target_id, runId);
      if (sub?.ok && (sub?.chat_url || sub?.chat_url_pending)) {
        recordUnitOutcome(ledger, unit.unit_id, {
          stage: sub.stage === 'accepted' ? 'accepted' : 'chat_bound',
          status: 'running',
          clicked: true,
          chat_url: sub.chat_url || '',
          target_id: prep.target_id,
          last_reason: '',
          detail_reason: '',
          last_confirmed_stage: sub.stage === 'accepted' ? 'accepted' : 'chat_bound',
        });
        progressMap.set(unit.unit_id, makeUnitTracker(sub.stage === 'accepted' ? 'accepted' : 'chat_bound'));
      } else if (sub?.clicked === false) {
        recordUnitOutcome(ledger, unit.unit_id, {
          stage: 'prepared',
          status: 'prepare_failed',
          clicked: false,
          last_reason: sub?.reason || 'prepare_failed',
        });
      } else {
        recordUnitOutcome(ledger, unit.unit_id, {
          stage: 'send_unknown',
          status: 'background_send_unknown',
          clicked: true,
          target_id: prep.target_id,
          last_reason: sub?.reason || 'send_unknown',
          detail_reason: 'send_unknown',
        });
      }
      saveBatchLedger(absLedger, ledger);
    })()
      .catch(() => {
        recordUnitOutcome(ledger, unit.unit_id, {
          stage: 'needs_review',
          status: 'needs_review',
          last_reason: 'submit_exception',
        });
        saveBatchLedger(absLedger, ledger);
      })
      .finally(() => {
        const dur = Math.max(0, Date.now() - submitStartMs);
        submitQueueTotalMs += dur;
        if (dur > submitQueueMaxMs) submitQueueMaxMs = dur;
        activeSubmitPromise = null;
      });
  };

  // 先持久化当前执行配置
  saveBatchLedger(absLedger, ledger);

  try {
    // 1) 启动/恢复时优先只读核查既有未决单元（禁止重派）
    const existingUnresolved = ledger.units.filter((u) =>
      !u.isolated && ['submitting', 'send_unknown', 'chat_bound', 'accepted', 'generating', 'needs_review'].includes(u.stage)
    );
    for (const u of existingUnresolved) {
      if (fs.existsSync(effStopFile) || ledger.stop_requested) {
        ledger.stop_requested = true;
        ledger.paused = true;
        ledger.pause_reason = 'stop_requested';
        saveBatchLedger(absLedger, ledger);
        exitReason = 'stop_requested';
        break;
      }
      if (!u.chat_url && !u.target_id) {
        // 如 submitting 后崩溃但尚未获得地址，严禁自动重发，保持 send_unknown 待人工核查
        recordUnitOutcome(ledger, u.unit_id, {
          stage: 'send_unknown',
          status: 'send_unknown',
          last_reason: 'missing_recovery_identity',
        });
        saveBatchLedger(absLedger, ledger);
        continue;
      }
      if (typeof runtimeDeps.recoverUnit === 'function') {
        recoveredIds.add(u.unit_id);
        const rec = await runtimeDeps.recoverUnit(u);
        if (rec?.ok) {
          recordUnitOutcome(ledger, u.unit_id, {
            stage: rec.stage || 'accepted',
            status: 'running',
            target_id: rec.target_id || u.target_id,
            chat_url: rec.chat_url || u.chat_url,
            last_reason: '',
          });
          progressMap.set(u.unit_id, makeUnitTracker(rec.stage || 'accepted'));
        } else {
          recordUnitOutcome(ledger, u.unit_id, {
            stage: 'needs_review',
            status: 'needs_review',
            last_reason: rec?.reason || 'recover_failed',
          });
        }
        saveBatchLedger(absLedger, ledger);
      }
    }

    // 2) 主事件循环：单锁内并发观测，发单串行，就绪优先短互斥提取落盘
    while (true) {
      if (fs.existsSync(effStopFile) || ledger.stop_requested) {
        ledger.stop_requested = true;
        ledger.paused = true;
        ledger.pause_reason = 'stop_requested';
        saveBatchLedger(absLedger, ledger);
        exitReason = 'stop_requested';
        break;
      }
      if (Date.now() >= deadline) {
        ledger.paused = true;
        ledger.pause_reason = 'batch_deadline_exceeded';
        saveBatchLedger(absLedger, ledger);
        exitReason = 'batch_deadline_exceeded';
        break;
      }

      const plan = selectBatchDispatchPlan(ledger, { maxConcurrency: cap });
      if (plan.paused) {
        exitReason = plan.pause_reason || 'paused';
        break;
      }

      // 2a) 独立单路异步提交队列：不阻塞正在进行的观测与就绪读回
      if (!activeSubmitPromise && plan.dispatchable_units.length > 0) {
        launchAsyncSubmit(plan.dispatchable_units[0]);
      }

      // 2b) 有界并发独立观测（每标签最多 1 个在途 pollTab，附带 seq/attempt_no/target_id 防乱序回退）
      const activeUnits = ledger.units.filter((u) =>
        !u.isolated && ['chat_bound', 'accepted', 'generating'].includes(u.stage)
      );
      if (activeUnits.length > activeTabsMax) activeTabsMax = activeUnits.length;

      const tickNow = Date.now();
      if (activeUnits.length > 0) {
        if (lastPollTickMs !== null) {
          pollGapSamples.push(Math.max(0, tickNow - lastPollTickMs));
        }
        lastPollTickMs = tickNow;
      } else {
        lastPollTickMs = null;
      }

      for (const u of activeUnits.slice(0, cap)) {
        if (inFlightPolls.has(u.unit_id)) continue;
        const seq = (pollSeqMap.get(u.unit_id) || 0) + 1;
        pollSeqMap.set(u.unit_id, seq);
        const token = {
          unit_id: u.unit_id,
          attempt_no: Number(u.attempt_no) || 0,
          target_id: String(u.target_id || ''),
          seq,
        };
        const p = Promise.resolve()
          .then(() => runtimeDeps.pollTab(u))
          .then(
            (poll) => { completedPolls.push({ token, poll, atMs: Date.now() }); },
            () => { completedPolls.push({ token, poll: { ok: false, probeError: true, reason: 'browser_disconnected' }, atMs: Date.now() }); }
          )
          .finally(() => {
            inFlightPolls.delete(u.unit_id);
          });
        inFlightPolls.set(u.unit_id, p);
      }

      // 若没有正在处理的完成事件且有在途 poll，短暂让出事件循环（上限 pollIntervalMs）以便快速响应
      const waitMs = Math.max(10, Number(pollIntervalMs) || 1000);
      const raceTargets = [];
      if (completedPolls.length === 0) {
        if (inFlightPolls.size > 0) raceTargets.push(Promise.race([...inFlightPolls.values()]));
        if (activeSubmitPromise) raceTargets.push(activeSubmitPromise);
      }
      if (completedPolls.length === 0 && raceTargets.length > 0) {
        await Promise.race([...raceTargets, sleep(waitMs)]);
      }

      // 消费已完成观测事件（严格校验 token，晚到旧事件绝不回退已验/隔离单元）
      const readyQueue = [];
      const batchEvents = completedPolls.splice(0, completedPolls.length);
      for (const ev of batchEvents) {
        const u = ledger.units.find((x) => x.unit_id === ev.token.unit_id);
        if (!u || u.isolated) continue;
        if (!['chat_bound', 'accepted', 'generating'].includes(u.stage)) continue;
        if ((Number(u.attempt_no) || 0) !== ev.token.attempt_no) continue;
        if (String(u.target_id || '') !== ev.token.target_id) continue;
        const latestSeq = pollSeqMap.get(u.unit_id) || 0;
        if (ev.token.seq < latestSeq) continue;

        const poll = ev.poll;
        const nowMs = ev.atMs;
        let track = progressMap.get(u.unit_id);
        if (!track) {
          track = makeUnitTracker(u.stage || 'accepted');
          progressMap.set(u.unit_id, track);
        }

        // 延迟绑定：高思考模型从 /app 切到 /app/<hex> 后立刻原子回填 chat_url
        if (poll?.ok && !u.chat_url && typeof poll.pageUrl === 'string' && /^https:\/\/gemini\.google\.com\/app\/[0-9a-f]{12,32}$/i.test(poll.pageUrl)) {
          recordUnitOutcome(ledger, u.unit_id, { chat_url: poll.pageUrl });
          saveBatchLedger(absLedger, ledger);
        }

        const isProbeErr = !poll || !poll.ok;
        const fatalTabMissing = isProbeErr && ['duplicate_gemini_tab', 'invalid_chat_url', 'no_gemini_tab'].includes(poll?.reason);
        if (fatalTabMissing) {
          recordUnitOutcome(ledger, u.unit_id, {
            stage: 'needs_review',
            status: 'needs_review',
            last_reason: poll.reason,
            detail_reason: poll.reason,
            last_confirmed_stage: track.pState.lastConfirmedStage,
          });
          saveBatchLedger(absLedger, ledger);
          continue;
        }

        const step = stepProgressState(
          track.pState,
          isProbeErr ? { probeError: true, reason: poll?.reason || 'browser_disconnected' } : poll,
          { nowMs, expectedUrl: u.chat_url || '' }
        );

        if (step.progressed) {
          recordUnitOutcome(ledger, u.unit_id, {
            stage: 'generating',
            status: 'running',
            first_text_ms: step.first_text_ms,
            last_text_ms: step.last_text_ms,
            effective_body_len: step.effective_text_len,
            body_len_bucket: lengthBucket(step.effective_text_len),
            last_confirmed_stage: step.last_confirmed_stage,
            body_progress_at: new Date(nowMs).toISOString(),
            last_reason: '',
            detail_reason: '',
          });
          saveBatchLedger(absLedger, ledger);
        } else if (step.effective_text_len === 0 && u.effective_body_len === null) {
          recordUnitOutcome(ledger, u.unit_id, {
            effective_body_len: 0,
            detail_reason: step.detail_reason,
            last_confirmed_stage: step.last_confirmed_stage,
          });
          saveBatchLedger(absLedger, ledger);
        }

        if (step.action === 'candidate_ready') {
          if (track.readyAtMonotonic === null) {
            track.readyAtMonotonic = nowMs;
            recordUnitOutcome(ledger, u.unit_id, {
              ready_observed_at: new Date(nowMs).toISOString(),
              first_text_ms: step.first_text_ms,
              last_text_ms: step.last_text_ms,
              effective_body_len: step.effective_text_len,
              last_confirmed_stage: step.last_confirmed_stage,
            });
            saveBatchLedger(absLedger, ledger);
          }
          readyQueue.push({ unit: u, readyAt: track.readyAtMonotonic });
          continue;
        }

        if (step.action === 'fail') {
          if (circuitFile) {
            recordWebCircuitOutcome(circuitFile, {
              ok: false,
              reason: step.reason || 'no_progress_timeout',
              detailReason: step.detail_reason || '',
            });
          }
          recordUnitOutcome(ledger, u.unit_id, {
            stage: 'needs_review',
            status: 'needs_review',
            last_reason: step.reason || 'no_progress_timeout',
            detail_reason: step.detail_reason || '',
            last_confirmed_stage: step.last_confirmed_stage,
            first_text_ms: step.first_text_ms,
            last_text_ms: step.last_text_ms,
            effective_body_len: step.effective_text_len,
            body_len_bucket: step.effective_text_len === null ? null : lengthBucket(step.effective_text_len),
          });
          saveBatchLedger(absLedger, ledger);
        }
      }

      // 2c) 就绪优先进入短互斥区提取、校验并原子落盘（不阻塞生成中的慢页）
      readyQueue.sort((a, b) => a.readyAt - b.readyAt);
      for (const item of readyQueue) {
        if (extractLockBusy) break;
        const u = item.unit;
        if (!/^https:\/\/gemini\.google\.com\/app\/[0-9a-f]{12,32}(?:[?#].*)?$/i.test(String(u.chat_url || ''))) {
          const track = progressMap.get(u.unit_id);
          if (track && Date.now() - track.readyAtMonotonic > 15000) {
            recordUnitOutcome(ledger, u.unit_id, {
              stage: 'needs_review',
              status: 'needs_review',
              last_reason: 'chat_url_not_observed',
            });
            saveBatchLedger(absLedger, ledger);
          }
          continue;
        }
        extractLockBusy = true;
        try {
          firstExtractAttemptCount += 1;
          const ext = await runtimeDeps.extractTab(u);
          if (!ext?.ok) {
            recordUnitOutcome(ledger, u.unit_id, {
              stage: 'needs_review',
              status: 'needs_review',
              last_reason: ext?.reason || 'extract_failed',
            });
            saveBatchLedger(absLedger, ledger);
            continue;
          }
          const check = validateExtractedMarkdown(ext.text, {
            runMarker: u.run_id || '',
            minChars: u.min_chars || 1,
            requiredSections: u.required_sections || [],
            expectedRefs: u.expected_refs || [],
          });
          if (!check.ok) {
            recordUnitOutcome(ledger, u.unit_id, {
              stage: 'extracted',
              status: 'needs_review',
              last_reason: check.reason,
            });
            saveBatchLedger(absLedger, ledger);
            continue;
          }
          firstExtractSuccessCount += 1;
          const absOut = resolve(absWorkdir, u.out_file || `out_${u.unit_id}.md`);
          fs.mkdirSync(path.dirname(absOut), { recursive: true });
          const candidatePath = `${absOut}.${u.run_id || makeRunId()}.partial`;
          fs.writeFileSync(candidatePath, check.body + '\n', 'utf8');
          atomicPromoteFile(candidatePath, absOut);

          const verifiedNow = Date.now();
          const track = progressMap.get(u.unit_id);
          const readyToVerifiedMs = track?.readyAtMonotonic ? Math.max(0, verifiedNow - track.readyAtMonotonic) : 0;
          if (track?.readyAtMonotonic) {
            const copyWait = Math.max(0, verifiedNow - track.readyAtMonotonic);
            if (copyWait > copyQueueMaxMs) copyQueueMaxMs = copyWait;
          }

          let cleanupReason = keepChat ? 'keep_chat' : '';
          if (recoveredIds.has(u.unit_id)) {
            cleanupReason = 'recover_preserve_chat';
          } else if (!keepChat && typeof runtimeDeps.cleanupTab === 'function') {
            cleanupReason = 'cleanup_pending';
            cleanupQueue.push({ unit: { ...u } });
          }

          recordUnitOutcome(ledger, u.unit_id, {
            stage: 'verified',
            status: 'completed',
            verified_at: new Date(verifiedNow).toISOString(),
            ready_to_verified_ms: readyToVerifiedMs,
            cleanup_reason: cleanupReason,
            body_len_bucket: lengthBucket(check.chars),
            last_reason: '',
            detail_reason: '',
          });
          if (circuitFile) {
            recordWebCircuitOutcome(circuitFile, { ok: true });
          }
          unitCharMap.set(u.unit_id, check.chars);
          if (u.is_pilot && pilotMs === null) {
            pilotDoneAt = verifiedNow;
            pilotMs = Math.max(0, verifiedNow - startMonotonic);
          }
          verifiedThisRun.push(u.unit_id);
          saveBatchLedger(absLedger, ledger);
          startCleanupDrain();
        } finally {
          extractLockBusy = false;
        }
      }

      const afterLoop = selectBatchDispatchPlan(ledger, { maxConcurrency: cap });
      const stillActive = ledger.units.some((u) =>
        !u.isolated && ['chat_bound', 'accepted', 'generating'].includes(u.stage)
      );
      if (afterLoop.paused) {
        exitReason = afterLoop.pause_reason || 'paused';
        break;
      }
      if (!stillActive && !activeSubmitPromise && inFlightPolls.size === 0 && afterLoop.dispatchable_units.length === 0) {
        break;
      }
      if (completedPolls.length === 0 && !activeSubmitPromise && inFlightPolls.size === 0) {
        const sleepStart = Date.now();
        await sleep(waitMs);
        const lag = Math.max(0, (Date.now() - sleepStart) - waitMs);
        if (lag > maxEventLoopLagMs) maxEventLoopLagMs = lag;
      } else if (completedPolls.length === 0 && stillActive && inFlightPolls.size === 0) {
        const sleepStart = Date.now();
        await sleep(Math.min(50, waitMs));
        const lag = Math.max(0, (Date.now() - sleepStart) - Math.min(50, waitMs));
        if (lag > maxEventLoopLagMs) maxEventLoopLagMs = lag;
      }
    }
  } finally {
    if (activeSubmitPromise) await activeSubmitPromise.catch(() => {});
    if (inFlightPolls.size > 0) await Promise.allSettled([...inFlightPolls.values()]);
    startCleanupDrain();
    if (activeCleanupPromise) await activeCleanupPromise.catch(() => {});
    if (typeof runtimeDeps.cleanupTemp === 'function') runtimeDeps.cleanupTemp();
  }

  const finishedAt = Date.now();
  const finalSummary = formatBatchStatusSummary(ledger, { runnerActive: false });
  const ok = finalSummary.state === 'completed';
  if (!ok && exitReason === 'ok') {
    const unresolvedUnits = ledger.units.filter((u) => !u.isolated && ['send_unknown', 'needs_review'].includes(u.stage));
    if (unresolvedUnits.some((u) => u.is_pilot)) {
      exitReason = 'pilot_unresolved';
    } else if (unresolvedUnits.length > 0) {
      exitReason = 'unresolved_units';
    }
  }
  const postPilotMs = pilotDoneAt !== null ? Math.max(0, finishedAt - pilotDoneAt) : null;
  const unitMetrics = ledger.units.map((u) => ({
    unit_id: u.unit_id,
    stage: u.stage,
    last_confirmed_stage: u.last_confirmed_stage || u.stage,
    attempt_no: Number(u.attempt_no) || 0,
    out_chars: unitCharMap.has(u.unit_id) ? unitCharMap.get(u.unit_id) : null,
    first_text_ms: u.first_text_ms ?? null,
    last_text_ms: u.last_text_ms ?? null,
    effective_body_len: u.effective_body_len ?? null,
    ready_to_verified_ms: u.ready_to_verified_ms ?? null,
    cleanup_reason: u.cleanup_reason || '',
    last_reason: u.last_reason || '',
    detail_reason: u.detail_reason || '',
  }));
  return {
    ok,
    exit_code: ok ? 0 : (finalSummary.state === 'completed_with_isolated' ? 22 : (ledger.paused ? 22 : 1)),
    status: finalSummary.state,
    reason: ok ? 'ok' : (ledger.pause_reason || exitReason),
    concurrency: cap,
    effective_budgets: stageBudgets,
    verified_this_run: verifiedThisRun,
    elapsed_ms: Math.max(0, finishedAt - startMonotonic),
    pilot_ms: pilotMs,
    post_pilot_ms: postPilotMs,
    first_extract_attempt_count: firstExtractAttemptCount,
    first_extract_success_count: firstExtractSuccessCount,
    cleanup_ok_count: cleanupOkCount,
    poll_gap_ms: {
      p50: calcP50(pollGapSamples),
      max: pollGapSamples.length ? Math.max(...pollGapSamples) : null,
      samples: pollGapSamples.length,
    },
    event_loop_lag_ms: { max: maxEventLoopLagMs },
    submit_queue_ms: { max: submitQueueMaxMs, total: submitQueueTotalMs },
    copy_queue_ms: { max: copyQueueMaxMs },
    active_tabs_max: activeTabsMax,
    unit_metrics: unitMetrics,
    summary: finalSummary,
  };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ledger' && argv[i + 1]) opts.ledgerPath = argv[++i];
    else if (a === '--workdir' && argv[i + 1]) opts.workdir = argv[++i];
    else if (a === '--cdp-port' && argv[i + 1]) opts.cdpPort = Number(argv[++i]);
    else if (a === '--web-model' && argv[i + 1]) opts.webModel = argv[++i];
    else if (a === '--concurrency' && argv[i + 1]) opts.concurrency = Number(argv[++i]);
    else if (a === '--timeout-sec' && argv[i + 1]) opts.timeoutSec = Number(argv[++i]);
    else if (a === '--no-progress-ms' && argv[i + 1]) opts.noProgressMs = Number(argv[++i]);
    else if (a === '--first-text-ms' && argv[i + 1]) opts.firstTextTimeoutMs = Number(argv[++i]);
    else if (a === '--stall-ms' && argv[i + 1]) opts.stallTimeoutMs = Number(argv[++i]);
    else if (a === '--poll-ms' && argv[i + 1]) opts.pollIntervalMs = Number(argv[++i]);
    else if (a === '--stop-file' && argv[i + 1]) opts.stopFile = argv[++i];
    else if (a === '--keep-chat') opts.keepChat = true;
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.ledgerPath) {
    console.log(JSON.stringify({ ok: false, exit_code: 10, status: 'invalid_args', reason: 'missing_ledger' }));
    process.exit(10);
  }
  runBatchExecutor(opts)
    .then((res) => {
      console.log(JSON.stringify(res));
      process.exit(res.exit_code);
    })
    .catch((err) => {
      console.log(JSON.stringify({ ok: false, exit_code: 99, status: 'batch_runner_exception', reason: String(err?.message || err).slice(0, 200) }));
      process.exit(99);
    });
}
