/**
 * quality-gate Stop Hook (v2.1.0) — Policy-Aware, Receipt-Driven, Per-Run Bounded Nudge
 *
 * - ZERO transcript string regex scanning.
 * - ZERO Git push auto-continuation.
 * - Resolves receipts.mjs relative to current install root first (relocatable across -TargetRoot / repo / ~/.gemini/config).
 * - Checks registered requiredChecks, corrupt receipts, unresolved failed receipts, and post-verification target/dependency drift.
 * - Persists nudgedRunIds (max 1 nudge per runId across session), yields on USER_CANCELED / continuationActive / exit 2 / token-guard >= 210K.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_GUARD_YIELD_THRESHOLD = 210000;

function resolveReceiptsModule() {
  const candidates = [
    process.env.AGY_VERIFY_RECEIPTS_MODULE,
    path.resolve(__dirname, '../../../skills/autonomous-verify-loop/scripts/receipts.mjs'),
    path.join(os.homedir(), '.gemini', 'config', 'skills', 'autonomous-verify-loop', 'scripts', 'receipts.mjs'),
  ].filter(Boolean);
  return candidates.find(p => fs.existsSync(p)) || null;
}

let cachedNoticePolicy = undefined;
async function loadSharedNoticePolicy() {
  if (cachedNoticePolicy !== undefined) return cachedNoticePolicy;
  const candidate = path.resolve(__dirname, '../../mailbox-notify/scripts/notice-policy.mjs');
  if (!fs.existsSync(candidate)) {
    cachedNoticePolicy = null;
    return null;
  }
  try {
    const mod = await import(pathToFileURL(candidate).href);
    cachedNoticePolicy = {
      buildNoticeKey: typeof mod.buildNoticeKey === 'function' ? mod.buildNoticeKey : null,
      createSqliteNoticeStore: typeof mod.createSqliteNoticeStore === 'function' ? mod.createSqliteNoticeStore : null,
    };
  } catch {
    cachedNoticePolicy = null;
  }
  return cachedNoticePolicy;
}

function makeGateNoticeKey(convId, kind, reasonCode, episode, buildNoticeKey) {
  if (typeof buildNoticeKey === 'function') {
    try {
      return buildNoticeKey({
        scope: 'quality-gate',
        taskId: String(convId || 'unknown'),
        source: 'quality-gate:stop',
        kind,
        reasonCode,
        episode: String(episode),
      });
    } catch {}
  }
  return createHash('sha256').update(JSON.stringify(['quality-gate', convId, kind, reasonCode, episode])).digest('hex');
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
  });
}

function isTokenGuardNearCeiling(payload, existsSync = fs.existsSync, readFileSync = fs.readFileSync) {
  if (!payload?.artifactDirectoryPath || !payload?.conversationId) return false;
  try {
    const convHash = createHash('sha256').update(String(payload.conversationId)).digest('hex').slice(0, 8);
    const stateFile = path.join(payload.artifactDirectoryPath, 'scratch', `.token_guard_v2_${convHash}.json`);
    if (!existsSync(stateFile)) return false;
    const st = JSON.parse(readFileSync(stateFile, 'utf8'));
    return Number(st?.total || 0) >= TOKEN_GUARD_YIELD_THRESHOLD;
  } catch {
    return false;
  }
}

export function evaluateStopPayload(payload, deps = {}) {
  if (process.env.AGY_QUALITY_GATE_DISABLE === '1') return {};
  if (!payload || payload.hookEventName !== 'Stop') return {};
  if (payload.continuationActive === true) return {};
  if (payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') return {};
  if (isTokenGuardNearCeiling(payload, deps.existsSync, deps.readFileSync)) return {};

  const convId = payload.conversationId;
  if (!convId || !deps.loadState || !deps.computeDigest || !deps.computeDepsDigest) return {};

  const state = deps.loadState(convId, { receiptDir: deps.receiptDir });
  const { receipts, requiredChecks, nudgedRunIds, corruptFiles } = state;

  const CHECKABLE_PREFIXES = ['study', 'ship:', 'audio'];
  const unresolvedFailures = [];
  const staleTargets = [];
  const missingRequired = [];
  const budgetWarnings = [];
  const toMarkNudged = [];

  if (corruptFiles.length && !nudgedRunIds.has(`corrupt:${corruptFiles.join(',')}`)) {
    const k = `corrupt:${corruptFiles.join(',')}`;
    unresolvedFailures.push(`回执存储异常（${corruptFiles.join('；')}），不得宣称已通过`);
    toMarkNudged.push(k);
  }

  const normP = (p) => (process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || ''));
  for (const req of requiredChecks) {
    const matched = receipts.find(r =>
      r.checker === req.checker &&
      normP(r.target) === normP(req.target) &&
      (!req.policyDigest || r.policyDigest === req.policyDigest)
    );
    if (!matched) {
      const k = `missing:${req.taskId}:${req.checker}:${normP(req.target)}`;
      if (!nudgedRunIds.has(k)) {
        missingRequired.push(`${req.checker} @ ${req.target}（任务 ${req.taskId} 已登记必需验收但尚未运行）`);
        toMarkNudged.push(k);
      }
    }
  }

  for (const r of receipts) {
    if (!r || !r.checker || !r.target) continue;
    if (!CHECKABLE_PREFIXES.some(p => r.checker === p || r.checker.startsWith(p))) continue;
    if (r.status === 'env_error' || r.exitCode === 2) continue;

    const runKey = r.runId || r.receiptKey;
    if (r.status === 'failed' || r.exitCode === 1) {
      if (nudgedRunIds.has(`fail:${runKey}`)) continue;
      const topErrs = (r.hardFailures || []).slice(0, 2).map(e => `[${e.code}] ${e.message}`).join('；');
      unresolvedFailures.push(`${r.checker} @ ${r.target}${topErrs ? `（${topErrs}）` : ''}`);
      toMarkNudged.push(`fail:${runKey}`);
      continue;
    }

    if (r.status === 'passed' && r.exitCode === 0) {
      const live = deps.computeDigest(r.target, {
        receiptDir: deps.receiptDir,
        timeBudgetMs: deps.timeBudgetMs ?? 350,
        maxFiles: deps.maxFiles ?? 2000,
      });
      if (live.status === 'budget_exceeded') {
        const bk = `budget:${runKey}`;
        if (!nudgedRunIds.has(bk)) {
          budgetWarnings.push(`${r.checker} @ ${r.target}（目标过大或核查超时，${live.reason}）`);
          toMarkNudged.push(bk);
        }
        continue;
      }
      if (live.status === 'missing' || live.status === 'unreadable') {
        const key = `target:${runKey}:${live.status}`;
        if (!nudgedRunIds.has(key)) {
          staleTargets.push(`${r.checker} @ ${r.target}（产物缺失或不可读）`);
          toMarkNudged.push(key);
        }
        continue;
      }
      if (live.exists && r.inputDigest && live.digest !== r.inputDigest) {
        const sk = `stale:${runKey}:${live.digest}`;
        if (!nudgedRunIds.has(sk)) {
          staleTargets.push(`${r.checker} @ ${r.target}（产物内容已变）`);
          toMarkNudged.push(sk);
        }
        continue;
      }
      if (Array.isArray(r.dependencyFiles) && r.dependencyFiles.length && r.dependencyDigest) {
        const liveDep = deps.computeDepsDigest(r.dependencyFiles, {
          receiptDir: deps.receiptDir,
          timeBudgetMs: deps.timeBudgetMs ?? 200,
        });
        if (liveDep.status !== 'ok') {
          const key = `depcheck:${runKey}:${liveDep.status}`;
          if (!nudgedRunIds.has(key)) {
            const label = liveDep.status === 'budget_exceeded' ? '依赖核查超出预算' : '外部依赖缺失或不可读';
            budgetWarnings.push(`${r.checker} @ ${r.target}（${label}）`);
            toMarkNudged.push(key);
          }
        } else if (liveDep.digest !== r.dependencyDigest) {
          const dk = `depstale:${runKey}:${liveDep.digest}`;
          if (!nudgedRunIds.has(dk)) {
            staleTargets.push(`${r.checker} @ ${r.target}（外部依赖文件已变）`);
            toMarkNudged.push(dk);
          }
        }
      }
    }
  }

  const parts = [];
  if (missingRequired.length) parts.push(`已登记但尚未验证：${missingRequired.join(' | ')}。`);
  if (unresolvedFailures.length) parts.push(`校验未通过：${unresolvedFailures.join(' | ')}。`);
  if (staleTargets.length) parts.push(`验后文件/依赖已变化，原回执失效：${staleTargets.join(' | ')}。`);
  if (budgetWarnings.length) parts.push(`无法即时确认未变：${budgetWarnings.join(' | ')}（请确认最新校验）。`);

  if (!parts.length) return {};

  const mode = deps.mode || process.env.AGY_QUALITY_GATE_MODE || 'enforce';
  if (mode === 'observe') return {};
  // 与 mailbox-notify/notice-policy 共享归一键；同步门禁在 markMany 前原子占位，成功后持令牌确认，失败立即释放避免无界续轮或死锁。
  const noticeKey = makeGateNoticeKey(
    convId,
    missingRequired.length || unresolvedFailures.length ? 'blocked' : 'warning',
    missingRequired.length ? 'missing_required' : unresolvedFailures.length ? 'verify_failed' : staleTargets.length ? 'stale_receipt' : 'budget_warning',
    toMarkNudged.join('|'),
    deps.buildNoticeKey,
  );
  const now = deps.now ?? Date.now();
  let claimToken = null;
  let claimed = false;
  if (typeof deps.noticeStore?.claim === 'function') {
    let claimRes;
    try { claimRes = deps.noticeStore.claim(noticeKey, 'quality-gate:stop', now); }
    catch { claimRes = null; }
    if (claimRes && !claimRes.ok) return {};
    if (claimRes?.ok) {
      claimed = true;
      claimToken = claimRes.token || null;
    }
  } else if (deps.noticeStore?.acknowledged?.has?.(noticeKey)) {
    return {};
  }

  if (deps.markMany) {
    try { deps.markMany(convId, toMarkNudged, { receiptDir: deps.receiptDir }); }
    catch {
      if (claimed && typeof deps.noticeStore?.release === 'function') {
        try { deps.noticeStore.release(noticeKey, claimToken); } catch {}
      }
      return {}; // 无法持久化去重时，不启动无界续轮
    }
  } else if (deps.markNudged) {
    for (const k of toMarkNudged) {
      try { deps.markNudged(convId, k, { receiptDir: deps.receiptDir }); } catch {}
    }
  }
  if (typeof deps.noticeStore?.acknowledge === 'function') {
    try { deps.noticeStore.acknowledge(noticeKey, 'quality-gate:stop', now, claimToken); } catch {}
  }

  return {
    decision: 'continue',
    reason: `[quality-gate v2.1 回执核验] ${parts.join(' ')}请修复并重跑对应 auto-verify.mjs，或向用户如实汇报未通过/未验证状态。`,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  readStdin().then(async raw => {
    try {
      const payload = JSON.parse(raw.trim() || '{}');
      if (payload?.hookEventName !== 'Stop' || !payload.conversationId ||
          payload.continuationActive === true || process.env.AGY_QUALITY_GATE_DISABLE === '1') {
        process.stdout.write('{}');
        return;
      }
      const receiptsModPath = resolveReceiptsModule();
      if (!receiptsModPath) { process.stdout.write('{}'); return; }
      const mod = await import(pathToFileURL(receiptsModPath).href);
      const policy = await loadSharedNoticePolicy();
      let noticeStore = null;
      const stateDir = process.env.PLUGIN_DATA || path.resolve(__dirname, '../../mailbox-notify/.state');
      if (policy?.createSqliteNoticeStore && fs.existsSync(path.dirname(stateDir))) {
        try { noticeStore = policy.createSqliteNoticeStore(stateDir); } catch { noticeStore = null; }
      }
      try {
        const out = evaluateStopPayload(payload, {
          loadState: mod.loadConversationState,
          computeDigest: mod.computeTargetDigest,
          computeDepsDigest: mod.computeDependenciesDigest,
          markMany: mod.markRunsNudged,
          markNudged: mod.markRunNudged,
          buildNoticeKey: policy?.buildNoticeKey || null,
          noticeStore,
        });
        process.stdout.write(JSON.stringify(out));
      } finally {
        try { noticeStore?.close?.(); } catch {}
      }
    } catch {
      process.stdout.write('{}');
    }
  });
}
