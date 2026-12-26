// Optional, disabled-by-default, credential-free T3 Workflows bridge adapter.
// Consumes deduplicated relay.notice.v1 envelopes from relay-journal SQLite outbox.
// Never sends UI commands, never exposes prompts/body text/absolute paths.
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { journal } from './relay-journal.mjs';

const FORBIDDEN_FIELDS = ['prompt', 'content', 'body', 'token', 'password', 'secret', 'out_file', 'relay_dir', 'desktop_root'];

export function sanitizeT3Notice(raw) {
  if (!raw || typeof raw !== 'object' || raw.schema !== 'relay.notice.v1') {
    throw new Error('invalid_notice_schema');
  }
  const clean = {
    schema: 'relay.notice.v1',
    subject: String(raw.subject || ''),
    key: String(raw.key || ''),
    revision: Number(raw.revision),
    kind: String(raw.kind || ''),
    observedAt: Number(raw.observedAt),
    formatOk: Number(raw.formatOk),
    total: Number(raw.total),
    contentVerified: false,
  };
  for (const k of FORBIDDEN_FIELDS) {
    if (Object.hasOwn(clean, k)) throw new Error('forbidden_notice_field');
  }
  if (!clean.subject || !clean.key || !Number.isSafeInteger(clean.revision) || clean.revision <= 0) {
    throw new Error('invalid_notice_identity');
  }
  return clean;
}

/**
 * 按 outbox 顺序投递去重通知给可选外部 T3 runner。
 * 离线/失败时绝不 ack，保留在 SQLite 队列等待下次重连幂等重投。
 */
export async function drainOutbox({ dbPath, jobId, namespace = 'local', runner = null, limit = 50 } = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { ok: true, status: 'no_outbox', sent: 0, deferred: 0, uiAuthority: false };
  }
  if (typeof runner !== 'function') {
    const jRo = journal(dbPath, jobId, { readOnly: true, namespace });
    try {
      const pending = jRo.outbox({ onlyPending: true, limit });
      return { ok: true, status: 'disabled', pending: pending.length, sent: 0, deferred: pending.length, uiAuthority: false };
    } finally {
      jRo.close();
    }
  }

  const j = journal(dbPath, jobId, { readOnly: false, namespace });
  let sent = 0;
  let deferred = 0;
  const deliveredKeys = [];
  try {
    const rows = j.outbox({ onlyPending: true, limit });
    for (const row of rows) {
      const notice = sanitizeT3Notice(row.payload);
      let delivered = false;
      try {
        const res = await runner(notice);
        delivered = res === true || res?.ok === true;
      } catch {
        delivered = false;
      }
      if (delivered) {
        j.ackOutbox(row.dedupe_key);
        deliveredKeys.push(notice.key);
        sent += 1;
      } else {
        deferred += 1;
        // 保持队列顺序，遇离线/失败即停止本轮投递
        break;
      }
    }
    return {
      ok: deferred === 0,
      status: deferred === 0 ? 'drained' : 'deferred_offline',
      sent,
      deferred,
      deliveredKeys,
      uiAuthority: false,
    };
  } finally {
    j.close();
  }
}

/**
 * T3 重启后只读回查本机 SQLite 事实源，绝不重放已发送或未决 UI 操作。
 */
export function reconcileAfterRestart({ dbPath, jobId, jobsDir = '' } = {}) {
  let watchState = null;
  let intent = null;
  let revision = null;
  let round = null;
  let pendingOutbox = 0;
  if (dbPath && fs.existsSync(dbPath)) {
    const j = journal(dbPath, jobId, { readOnly: true });
    try {
      const s = j.read();
      if (s) {
        watchState = s.state;
        intent = s.intent || null;
        revision = s.rev;
        round = s.round;
      }
      pendingOutbox = j.outbox({ onlyPending: true }).length;
    } finally {
      j.close();
    }
  }
  let metaStatus = null;
  if (jobsDir) {
    const metaPath = join(resolve(jobsDir), `${jobId}.json`);
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8').replace(/^\uFEFF/, ''));
        metaStatus = meta?.status || null;
      } catch {}
    }
  }
  return {
    ok: true,
    job: jobId,
    round,
    revision,
    watchState,
    metaStatus,
    intent,
    pendingOutbox,
    replayUiAllowed: false,
    uiAuthority: false,
  };
}
