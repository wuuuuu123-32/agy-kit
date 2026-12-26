// Stage 2 (A/C)：真实来源只读适配器（零外部依赖，仅 Node.js 24+ 内置模块）
// 原则：缺库绝不建库；只读查询绝不改状态；completed 绝不自动标 retrieved；跨账号/跨工作区绝不泄露。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { peekDesktopRelayJob } from '../../gemlatch-web/desktop-relay.mjs';
import { runRecordedCheck } from './evidence.mjs';

const SHA256_RE = /^[a-f0-9]{64}$/;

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

export function readDesktopRelayReceipt({ jobsDir, jobId } = {}) {
  const observedAt = new Date().toISOString();
  if (!jobsDir || !jobId) {
    return { status: 'invalid_input', readOnly: true, observedAt, receipt: null };
  }
  const metaPath = path.join(path.resolve(String(jobsDir)), `${jobId}.json`);
  if (!fs.existsSync(metaPath)) {
    return { status: 'absent', readOnly: true, observedAt, receipt: null };
  }
  try {
    const snap = peekDesktopRelayJob(String(jobId), String(jobsDir));
    const overallReady = snap.status === 'verified' && snap.failedUnits === 0 && snap.awaitingUnits === 0 && snap.totalUnits > 0;
    const receivedUnits = snap.verifiedUnits + snap.observingUnits;
    const pendingUnits = Math.max(0, snap.totalUnits - snap.verifiedUnits);
    const summary = `${snap.totalUnits} 份中收到 ${receivedUnits} 份（已校验 ${snap.verifiedUnits}），${pendingUnits} 份未完成/待核对，未做内容验收`;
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
        verifiedUnits: snap.verifiedUnits,
        failedUnits: snap.failedUnits,
        observingUnits: snap.observingUnits,
        awaitingUnits: snap.awaitingUnits,
        units: snap.units,
        summary,
        observedAt: snap.observedAt,
      },
    };
  } catch (err) {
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
