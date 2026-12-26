// Stage 2 (A/C)：真实来源只读适配器（零外部依赖，仅 Node.js 24+ 内置模块）
// 原则：缺库绝不建库；只读查询绝不改状态；completed 绝不自动标 retrieved；跨账号/跨工作区绝不泄露。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runRecordedCheck } from './evidence.mjs';

const SHA256_RE = /^[a-f0-9]{64}$/;
const normPathKey = (p) => path.resolve(p).replaceAll('\\', '/').toLowerCase();
const sha256Hex = (s) => createHash('sha256').update(s).digest('hex');

/**
 * 自包含只读桌面接力元数据观察（不跨目录依赖 gemlatch-web/desktop-relay.mjs，
 * 确保安装到 ~/.gemini/config/scripts/work/ 或使用 -SkipGemlatch 时仍可安全加载）。
 * 绝不调用任何写入、推广、清理或恢复函数。
 */
function readWatchSnapshotSelfContained(jobsDir, jobId) {
  const dbPath = path.join(path.resolve(String(jobsDir)), `${jobId}.watch.sqlite`);
  if (!fs.existsSync(dbPath)) return null;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    const row = db.prepare('SELECT body FROM state WHERE id=1').get();
    if (!row?.body) return null;
    const s = JSON.parse(row.body);
    if (s?.job !== jobId) return null;
    const now = Date.now();
    const stale = now - (Number(s.beat) || 0) >= 60000 || now < (Number(s.beat) || 0);
    let pendingOutboxCount = 0;
    let latestNoticeKind = null;
    try {
      const hasOutbox = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='outbox'").get();
      if (hasOutbox) {
        const cnt = db.prepare('SELECT COUNT(*) AS c FROM outbox WHERE acked_at IS NULL').get();
        pendingOutboxCount = Number(cnt?.c) || 0;
        const latest = db.prepare('SELECT kind FROM outbox WHERE acked_at IS NULL ORDER BY id DESC LIMIT 1').get();
        latestNoticeKind = latest?.kind || null;
      }
    } catch {}
    return {
      monitor: s.owner ? (stale ? 'stale' : 'live') : 'offline',
      watchState: s.state || 'unknown',
      revision: Number(s.rev) || 0,
      formatOk: Number(s.ok) || 0,
      files: Number(s.files) || 0,
      receipts: Number(s.receipts) || 0,
      failed: Number(s.failed) || 0,
      intent: s.intent || null,
      beat: Number(s.beat) || null,
      stop: Boolean(s.stop),
      pendingOutboxCount,
      latestNoticeKind,
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

function readHostRegistrySnapshotSelfContained(jobsDir, meta, workspaceRoot = '') {
  const account = String(meta?.account_hash || '').trim();
  const root = String(meta?.desktop_root || '').trim();
  if (!SHA256_RE.test(account) || !root) return null;
  const dir = path.resolve(String(jobsDir));
  const candidateFiles = [];
  if (workspaceRoot) {
    const key = sha256Hex(JSON.stringify([account, normPathKey(workspaceRoot), normPathKey(root)]));
    const exact = path.join(dir, `relay-host-${key}.sqlite`);
    if (fs.existsSync(exact)) candidateFiles.push(exact);
  }
  if (candidateFiles.length === 0) return null;
  for (const dbPath of candidateFiles) {
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
      const row = db.prepare('SELECT job, round, phase, owner, last_ok, error FROM jobs WHERE job=?').get(meta.job_id);
      if (!row) continue;
      const h = db.prepare('SELECT owner, pid, born, beat FROM host WHERE id=1').get();
      const now = Date.now();
      const hostLive = Boolean(h?.owner && now >= h.beat && now - h.beat < 15000);
      return {
        hostStatus: hostLive ? 'live' : 'offline',
        hostManaged: Boolean(hostLive && row.phase === 'observing' && row.owner === h.owner),
        hostPhase: row.phase || null,
        hostPid: h?.pid ?? null,
        hostError: row.error || null,
      };
    } catch {
      continue;
    } finally {
      try { db?.close(); } catch {}
    }
  }
  return null;
}

function peekDesktopRelayMetaReadOnly(jobId, jobsDir, { accountHash = null, workspaceRoot = '' } = {}) {
  const dir = path.resolve(String(jobsDir));
  const metaPath = path.join(dir, `${jobId}.json`);
  const raw = fs.readFileSync(metaPath, 'utf8').replace(/^\uFEFF/, '');
  const meta = JSON.parse(raw);
  if (meta?.schema !== 'agy.desktop.job.v2') {
    throw new Error('not_desktop_v2_job');
  }
  if (accountHash && meta.account_hash && String(meta.account_hash) !== String(accountHash)) {
    const err = new Error('ACCOUNT_MISMATCH');
    err.code = 'ACCOUNT_MISMATCH';
    throw err;
  }
  const observedAt = new Date().toISOString();
  const relayDirExists = Boolean(meta.relay_dir && fs.existsSync(meta.relay_dir));
  const watchSnap = readWatchSnapshotSelfContained(dir, String(jobId));
  const hostSnap = readHostRegistrySnapshotSelfContained(dir, meta, workspaceRoot);
  let verifiedUnits = 0;
  let failedUnits = 0;
  let observingUnits = 0;
  let awaitingUnits = 0;
  let receivedUnits = 0;
  let promotedUnits = 0;
  let retrievedUnits = 0;

  const units = (Array.isArray(meta.units) ? meta.units : []).map((u) => {
    let status = u.status || 'awaiting_user';
    let observedBytes = u.bytes || 0;
    let outputExists = false;
    let doneExists = false;
    let outputMtimeMs = null;
    if (relayDirExists && u.unit_id) {
      const artifactName = u.artifact || `result.${u.format || 'md'}`;
      const unitOutDir = path.join(meta.relay_dir, 'units', u.unit_id, 'output');
      const candidates = [
        path.join(unitOutDir, artifactName),
        u.output_file ? path.join(meta.relay_dir, u.output_file) : null,
        path.join(meta.relay_dir, 'out', `${u.unit_id}.${u.format || 'md'}`),
        path.join(meta.relay_dir, `${u.unit_id}.${u.format || 'md'}`),
      ].filter(Boolean);
      for (const cp of candidates) {
        try {
          if (insideSafe(meta.relay_dir, cp) && fs.existsSync(cp)) {
            const st = fs.statSync(cp);
            if (st.isFile()) {
              outputExists = true;
              observedBytes = st.size;
              outputMtimeMs = st.mtimeMs;
              break;
            }
          }
        } catch {}
      }
      try {
        const dp = path.join(unitOutDir, 'DONE.json');
        if (insideSafe(meta.relay_dir, dp) && fs.existsSync(dp)) doneExists = fs.statSync(dp).isFile();
      } catch {}
    }
    const isPromoted = Boolean(u.promoted_path);
    const isRetrieved = isPromoted || Boolean(u.read_confirmed);
    if (isPromoted) promotedUnits += 1;
    if (isRetrieved) retrievedUnits += 1;
    if (outputExists || status === 'verified' || isPromoted) receivedUnits += 1;

    if (status === 'verified') verifiedUnits += 1;
    else if (status === 'needs_review') failedUnits += 1;
    else if (status === 'observing' || ((outputExists || doneExists) && status === 'awaiting_user')) {
      if (status === 'awaiting_user') status = 'observing';
      observingUnits += 1;
    } else awaitingUnits += 1;

    return {
      unit_id: u.unit_id,
      attempt: u.attempt,
      format: u.format,
      status,
      bytes: observedBytes,
      output_exists: outputExists,
      done_exists: doneExists,
      output_mtime_ms: outputMtimeMs,
      sha256: u.sha256 || '',
      result_digest: u.result_digest || '',
      promoted: isPromoted,
      retrieved: isRetrieved,
      last_reason: u.last_reason || '',
    };
  });

  const totalUnits = units.length;
  const formatOkUnits = watchSnap ? Math.max(verifiedUnits, watchSnap.formatOk) : verifiedUnits;
  let aggregateStatus = meta.status || 'awaiting_user';
  if (totalUnits > 0 && verifiedUnits === totalUnits) aggregateStatus = 'verified';
  else if (verifiedUnits > 0) aggregateStatus = 'partial';
  else if (failedUnits > 0 && observingUnits === 0) aggregateStatus = 'needs_review';
  else if (observingUnits > 0) aggregateStatus = 'observing';
  else aggregateStatus = 'awaiting_user';

  return {
    ok: aggregateStatus !== 'needs_review',
    readOnly: true,
    jobId: meta.job_id,
    backend: 'desktop',
    mode: meta.mode,
    status: aggregateStatus,
    observedAt,
    totalUnits,
    receivedUnits,
    formatOkUnits,
    verifiedUnits,
    promotedUnits,
    retrievedUnits,
    contentVerified: false,
    failedUnits,
    observingUnits,
    awaitingUnits,
    monitor: watchSnap ? watchSnap.monitor : 'none',
    watchState: watchSnap ? watchSnap.watchState : null,
    watchRevision: watchSnap ? watchSnap.revision : null,
    watchIntent: watchSnap ? watchSnap.intent : null,
    pendingOutboxCount: watchSnap ? watchSnap.pendingOutboxCount : 0,
    latestNoticeKind: watchSnap ? watchSnap.latestNoticeKind : null,
    hostStatus: hostSnap ? hostSnap.hostStatus : null,
    hostManaged: hostSnap ? hostSnap.hostManaged : false,
    hostPhase: hostSnap ? hostSnap.hostPhase : null,
    hostPid: hostSnap ? hostSnap.hostPid : null,
    relayDirExists,
    relayCleaned: Boolean(meta.relay_cleaned),
    units,
  };
}

function insideSafe(root, target) {
  const rel = path.relative(root, target);
  return Boolean(rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

function mapBridgeJobState(rawState) {
  const s = String(rawState || '').toLowerCase();
  if (['queued', 'running', 'streaming', 'submitted'].includes(s)) return 'running';
  if (s === 'completed') return 'completed';
  if (['failed', 'cancelled', 'interrupted'].includes(s)) return s;
  return 'uncertain';
}

export function readCodexBridgeReceipt({ bridgeDbPath, jobId, accountHash = null, workspaceKey = null } = {}) {
  const observedAt = new Date().toISOString();
  if (!bridgeDbPath || !jobId) {
    return { status: 'invalid_input', readOnly: true, observedAt, receipt: null };
  }
  if (!fs.existsSync(bridgeDbPath)) {
    return { status: 'absent', readOnly: true, observedAt, receipt: null };
  }
  let db = null;
  try {
    db = new DatabaseSync(bridgeDbPath, { readOnly: true });
    const row = db.prepare(`
      SELECT job_id, account_hash, workspace_key, request_id, bridge_thread_id, turn_id,
             state, code, requested_model, requested_effort, server_model, server_effort,
             evidence_source, rerouted_to, model_verified, result_stored, result_sha256,
             result_total_chars, started_at, completed_at, updated_at
      FROM jobs WHERE job_id = ?
    `).get(String(jobId));
    if (!row) {
      return { status: 'not_found', readOnly: true, observedAt, receipt: null };
    }
    if (accountHash && row.account_hash && String(row.account_hash) !== String(accountHash)) {
      return {
        status: 'account_mismatch',
        readOnly: true,
        observedAt,
        receipt: {
          backend: 'codex',
          jobId: String(jobId),
          state: 'uncertain',
          reason: 'ACCOUNT_MISMATCH',
          observedAt,
        },
      };
    }
    if (workspaceKey && row.workspace_key && String(row.workspace_key) !== String(workspaceKey)) {
      return {
        status: 'workspace_mismatch',
        readOnly: true,
        observedAt,
        receipt: {
          backend: 'codex',
          jobId: String(jobId),
          state: 'uncertain',
          reason: 'WORKSPACE_MISMATCH',
          observedAt,
        },
      };
    }
    return {
      status: 'observed',
      readOnly: true,
      observedAt,
      receipt: {
        backend: 'codex',
        jobId: String(row.job_id),
        accountHash: row.account_hash || null,
        workspaceKey: row.workspace_key || null,
        requestId: row.request_id || null,
        threadId: row.bridge_thread_id || null,
        turnId: row.turn_id || null,
        state: mapBridgeJobState(row.state), // completed 保持 completed，绝不自动标 retrieved
        rawState: row.state,
        code: row.code || null,
        resultStored: Boolean(row.result_stored),
        resultTotalChars: row.result_total_chars ?? null,
        modelEvidence: row.rerouted_to ? 'rerouted' : (row.model_verified ? 'serverReported' : 'requested'),
        requestedModel: row.requested_model || null,
        serverModel: row.server_model || null,
        requestedEffort: row.requested_effort || null,
        serverEffort: row.server_effort || null,
        observedAt,
        updatedAt: row.updated_at ?? null,
      },
    };
  } catch (err) {
    return {
      status: 'degraded',
      readOnly: true,
      observedAt,
      reason: err?.code || 'bridge_read_error',
      receipt: null,
    };
  } finally {
    try { db?.close(); } catch {}
  }
}

export function buildCodexRetrievedReceipt({
  jobId,
  resultSha256,
  resultTotalChars = null,
  accountHash = null,
  requestId = null,
} = {}) {
  const digest = typeof resultSha256 === 'string' ? resultSha256.trim().toLowerCase() : '';
  if (!jobId || !SHA256_RE.test(digest)) {
    return { ok: false, code: 'INVALID_DIGEST', data: null };
  }
  const retrievedAt = new Date().toISOString();
  return {
    ok: true,
    code: 'OK',
    data: {
      backend: 'codex',
      jobId: String(jobId),
      requestId: requestId ? String(requestId) : null,
      accountHash: accountHash ? String(accountHash) : null,
      state: 'retrieved',
      payload: {
        resultDigest: digest,
        resultTotalChars: Number.isFinite(resultTotalChars) ? Number(resultTotalChars) : null,
        accountHash: accountHash ? String(accountHash) : null,
        retrievedAt,
      },
    },
  };
}

function mapRelayStatus(rawStatus) {
  if (rawStatus === 'awaiting_user') return 'queued';
  if (rawStatus === 'observing' || rawStatus === 'partial') return 'running';
  if (rawStatus === 'verified') return 'completed'; // 待显式取回确认后再 retrieved
  return 'uncertain';
}

export function readDesktopRelayReceipt({ jobsDir, jobId, accountHash = null, workspaceRoot = '' } = {}) {
  const observedAt = new Date().toISOString();
  if (!jobsDir || !jobId) {
    return { status: 'invalid_input', readOnly: true, observedAt, receipt: null };
  }
  const metaPath = path.join(path.resolve(String(jobsDir)), `${jobId}.json`);
  if (!fs.existsSync(metaPath)) {
    return { status: 'absent', readOnly: true, observedAt, receipt: null };
  }
  try {
    const snap = peekDesktopRelayMetaReadOnly(String(jobId), String(jobsDir), { accountHash, workspaceRoot });
    const overallReady = snap.status === 'verified' && snap.failedUnits === 0 && snap.awaitingUnits === 0 && snap.totalUnits > 0;
    const monitorTag = snap.monitor && snap.monitor !== 'none' ? `，监控=${snap.monitor}${snap.watchState ? '/' + snap.watchState : ''}` : '';
    const hostTag = snap.hostStatus ? `，宿主=${snap.hostStatus}${snap.hostManaged ? '/托管中' : ''}` : '';
    const outboxTag = snap.pendingOutboxCount > 0 ? `，待读通知=${snap.pendingOutboxCount}` : '';
    const summary = `${snap.totalUnits} 份：收到 ${snap.receivedUnits} / 格式通过 ${snap.formatOkUnits} / 已回写 ${snap.promotedUnits} / 已取回 ${snap.retrievedUnits} / 内容未验收${monitorTag}${hostTag}${outboxTag}`;
    return {
      status: 'observed',
      readOnly: true,
      observedAt: snap.observedAt,
      receipt: {
        backend: 'desktop',
        jobId: snap.jobId,
        state: mapRelayStatus(snap.status),
        rawStatus: snap.status,
        overallReady,
        contentVerified: false, // B 组内容验收完成前永不标 true
        autoFallbackToWeb: false,
        totalUnits: snap.totalUnits,
        receivedUnits: snap.receivedUnits,
        formatOkUnits: snap.formatOkUnits,
        verifiedUnits: snap.verifiedUnits,
        promotedUnits: snap.promotedUnits,
        retrievedUnits: snap.retrievedUnits,
        failedUnits: snap.failedUnits,
        observingUnits: snap.observingUnits,
        awaitingUnits: snap.awaitingUnits,
        monitor: snap.monitor,
        watchState: snap.watchState,
        watchRevision: snap.watchRevision,
        watchIntent: snap.watchIntent,
        pendingOutboxCount: snap.pendingOutboxCount,
        latestNoticeKind: snap.latestNoticeKind,
        hostStatus: snap.hostStatus,
        hostManaged: snap.hostManaged,
        hostPhase: snap.hostPhase,
        hostPid: snap.hostPid,
        units: snap.units,
        summary,
        observedAt: snap.observedAt,
      },
    };
  } catch (err) {
    if (err?.code === 'ACCOUNT_MISMATCH') {
      return {
        status: 'account_mismatch',
        readOnly: true,
        observedAt,
        receipt: {
          backend: 'desktop',
          jobId: String(jobId),
          state: 'uncertain',
          reason: 'ACCOUNT_MISMATCH',
          observedAt,
        },
      };
    }
    return {
      status: 'degraded',
      readOnly: true,
      observedAt,
      reason: err?.message || 'relay_read_error',
      receipt: null,
    };
  }
}

export async function recordLocalTestReceipt({
  workspace,
  targetRef,
  designRef,
  criterionId,
  criteriaVersion = 'v1',
  reviewCycleId,
  id,
  receiptDir = '.local-results',
} = {}, runSuite) {
  if (!workspace || !receiptDir || path.isAbsolute(receiptDir) || receiptDir.includes(':')) {
    throw new Error('receiptDir 必须是工作区内的安全相对路径');
  }
  const baseReal = fs.realpathSync(workspace);
  const absReceiptDir = path.resolve(baseReal, receiptDir);
  if (!insideSafe(baseReal, absReceiptDir)) {
    throw new Error('receiptDir 越界');
  }
  if (fs.existsSync(absReceiptDir)) {
    const st = fs.lstatSync(absReceiptDir);
    if (st.isSymbolicLink() || !insideSafe(baseReal, fs.realpathSync(absReceiptDir))) {
      throw new Error('receiptDir 不能是符号链接或越界联接');
    }
  } else {
    fs.mkdirSync(absReceiptDir, { recursive: true });
  }
  const safeId = String(id).replace(/[^A-Za-z0-9._-]/g, '_');
  const fileName = `${safeId}.json`;
  const ref = path.posix.join(receiptDir.replace(/\\/g, '/'), fileName);
  const fullPath = path.join(absReceiptDir, fileName);

  const run = await runRecordedCheck({
    workspace: baseReal,
    targetRef,
    designRef,
    criterionId,
    criteriaVersion,
    reviewCycleId,
    id,
  }, runSuite);
  fs.writeFileSync(fullPath, run.text, { encoding: 'utf8', flag: 'wx' });

  return {
    ref,
    outcome: run.outcome,
    evidence: { ...run.evidence, ref },
    check: { id: criterionId, verdict: run.outcome, evidence: [id] },
  };
}
