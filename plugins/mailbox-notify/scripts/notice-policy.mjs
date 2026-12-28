// 统一通知判定、原子并发占位、发送前意图持久化与跨源故障去重（零外部依赖）
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const requireStr = (x) => typeof x === 'string' && x.trim().length > 0;
const inFlightByStore = new WeakMap();
const FALLBACK_STORE_KEY = {};

function getInFlightSet(store) {
  const bucket = store && typeof store === 'object' ? store : FALLBACK_STORE_KEY;
  let set = inFlightByStore.get(bucket);
  if (!set) {
    set = new Set();
    inFlightByStore.set(bucket, set);
  }
  return set;
}

/**
 * 为同一故障事件生成跨源归一键。
 * 同一 (scope, taskId, kind, reasonCode, episode) 无论来自哪条来源，归一到同一 owner key；
 * 保留原始 source 供排查。只有成功送达后才写入 acked。
 */
export function buildNoticeKey(event, { crossSource = true } = {}) {
  const { scope, taskId, source, kind, reasonCode, episode } = event || {};
  if (![scope, taskId, source, kind, reasonCode, episode].every(requireStr)) {
    const err = new Error('INVALID_NOTICE_EVENT');
    err.code = 'INVALID_INPUT';
    throw err;
  }
  const tuple = crossSource
    ? [scope.trim(), taskId.trim(), kind.trim(), reasonCode.trim(), episode.trim()]
    : [scope.trim(), taskId.trim(), source.trim(), kind.trim(), reasonCode.trim(), episode.trim()];
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}

export function noticeDecision(event, acknowledged = new Set(), { crossSource = true, observeOnly = false } = {}) {
  const key = buildNoticeKey(event, { crossSource });
  if (acknowledged && typeof acknowledged.has === 'function' && acknowledged.has(key)) {
    return { key, mode: 'skip', source: event.source, consume: false };
  }
  if (['success', 'progress'].includes(event.kind)) {
    return { key, mode: 'digest', source: event.source, consume: !observeOnly };
  }
  return { key, mode: 'interrupt', source: event.source, consume: !observeOnly };
}

function ensureNoticeSchema(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS notice_dedup (
        key TEXT PRIMARY KEY,
        source TEXT,
        state TEXT NOT NULL,
        claimed_at INTEGER NOT NULL,
        acked_at INTEGER,
        claim_token TEXT,
        delivery_phase TEXT NOT NULL DEFAULT 'claimed',
        review_reason TEXT
      )
    `);
    const cols = db.prepare('PRAGMA table_info(notice_dedup)').all();
    const names = new Set(cols.map((c) => c.name));
    if (!names.has('claim_token')) {
      db.exec('ALTER TABLE notice_dedup ADD COLUMN claim_token TEXT');
    }
    if (!names.has('delivery_phase')) {
      db.exec("ALTER TABLE notice_dedup ADD COLUMN delivery_phase TEXT NOT NULL DEFAULT 'claimed'");
    }
    if (!names.has('review_reason')) {
      db.exec('ALTER TABLE notice_dedup ADD COLUMN review_reason TEXT');
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

/**
 * 持久化 SQLite 通知去重存储（跨进程原子占位 + 持有令牌 + 发送前意图持久化 + 人工复核锁定）。
 * 状态模型：
 * - state='in_flight', delivery_phase='claimed'  ：尚未进入外部发送，允许过期回收与 release。
 * - state='in_flight', delivery_phase='sending'  ：已持久化发送意图，禁止过期回收，仅证明未发送才可释放。
 * - state='review',    delivery_phase='review'   ：已发送后报错/确认写库失败/结果不明，禁止过期回收与重发。
 * - state='acked',     delivery_phase='acked'    ：已确认送达，禁止重发。
 */
export function createSqliteNoticeStore(dbOrDir, { leaseMs = 60000 } = {}) {
  let db;
  let owned = false;
  if (typeof dbOrDir === 'string') {
    fs.mkdirSync(dbOrDir, { recursive: true });
    db = new DatabaseSync(path.join(dbOrDir, 'digest.sqlite'), { timeout: 3000 });
    owned = true;
  } else {
    db = dbOrDir;
  }
  ensureNoticeSchema(db);
  const acknowledged = {
    has(key) {
      const row = db.prepare("SELECT state FROM notice_dedup WHERE key=? AND state='acked'").get(key);
      return Boolean(row);
    },
  };
  return {
    acknowledged,
    status(key) {
      const row = db.prepare('SELECT state, delivery_phase AS phase, review_reason AS reason, source, claimed_at AS claimedAt, acked_at AS ackedAt FROM notice_dedup WHERE key=?').get(key);
      return row || null;
    },
    claim(key, source, now = Date.now()) {
      const token = randomUUID();
      const ch = db.prepare(`
        INSERT INTO notice_dedup(key, source, state, claimed_at, acked_at, claim_token, delivery_phase, review_reason)
        VALUES(?, ?, 'in_flight', ?, NULL, ?, 'claimed', NULL)
        ON CONFLICT(key) DO UPDATE SET
          source = excluded.source,
          claimed_at = excluded.claimed_at,
          claim_token = excluded.claim_token,
          delivery_phase = 'claimed',
          review_reason = NULL
        WHERE notice_dedup.state = 'in_flight'
          AND COALESCE(notice_dedup.delivery_phase, 'claimed') = 'claimed'
          AND notice_dedup.claimed_at <= ?
      `).run(key, source, now, token, now - leaseMs);
      if (Number(ch.changes) === 1) return { ok: true, token };
      const row = db.prepare('SELECT state, delivery_phase FROM notice_dedup WHERE key=?').get(key);
      if (row?.state === 'in_flight' && row?.delivery_phase === 'sending') {
        return { ok: false, reason: 'sending' };
      }
      return { ok: false, reason: row?.state || 'in_flight' };
    },
    markSending(key, token, now = Date.now()) {
      if (!requireStr(token)) return { ok: false, stale: true, reason: 'missing_token' };
      const ch = db.prepare(`
        UPDATE notice_dedup
        SET delivery_phase='sending', claimed_at=?
        WHERE key=? AND state='in_flight' AND COALESCE(delivery_phase, 'claimed')='claimed' AND claim_token=?
      `).run(now, key, token);
      return Number(ch.changes) === 1 ? { ok: true, token } : { ok: false, stale: true };
    },
    markReview(key, token, now = Date.now(), reason = 'delivery_unknown') {
      if (!requireStr(token)) return { ok: false, stale: true, reason: 'missing_token' };
      const cleanReason = String(reason || 'delivery_unknown').slice(0, 64);
      const ch = db.prepare(`
        UPDATE notice_dedup
        SET state='review', delivery_phase='review', review_reason=?, claimed_at=?, claim_token=NULL
        WHERE key=? AND state='in_flight' AND claim_token=?
      `).run(cleanReason, now, key, token);
      return Number(ch.changes) === 1 ? { ok: true } : { ok: false, stale: true };
    },
    renew(key, token, now = Date.now()) {
      if (!requireStr(token)) return { ok: false, stale: true, reason: 'missing_token' };
      const ch = db.prepare(`
        UPDATE notice_dedup SET claimed_at=?
        WHERE key=? AND state='in_flight' AND claim_token=?
      `).run(now, key, token);
      return Number(ch.changes) === 1 ? { ok: true, token } : { ok: false, stale: true };
    },
    acknowledge(key, source, now = Date.now(), token = null) {
      if (!requireStr(token)) return { ok: false, stale: true, reason: 'missing_token' };
      const ch = db.prepare(`
        UPDATE notice_dedup SET state='acked', delivery_phase='acked', review_reason=NULL, source=?, acked_at=?, claim_token=NULL
        WHERE key=? AND state='in_flight' AND claim_token=?
      `).run(source, now, key, token);
      return Number(ch.changes) === 1 ? { ok: true } : { ok: false, stale: true };
    },
    release(key, token = null, { notSent = false } = {}) {
      if (!requireStr(token)) return { ok: false, stale: true, reason: 'missing_token' };
      const ch = notSent
        ? db.prepare(`
            DELETE FROM notice_dedup
            WHERE key=? AND state='in_flight' AND claim_token=? AND COALESCE(delivery_phase, 'claimed') IN ('claimed', 'sending')
          `).run(key, token)
        : db.prepare(`
            DELETE FROM notice_dedup
            WHERE key=? AND state='in_flight' AND claim_token=? AND COALESCE(delivery_phase, 'claimed') = 'claimed'
          `).run(key, token);
      return Number(ch.changes) === 1 ? { ok: true } : { ok: false, stale: true };
    },
    close() {
      if (owned) db.close();
    },
  };
}

/**
 * 并发安全的持久化去重包装器：
 * 1) 按 store 实例做进程内同步原子占位，避免两个独立数据库互相抑制；
 * 2) 跨进程 store.claim 返回唯一 token，全程仅凭该 token 执行 markSending / acknowledge / markReview / release；
 * 3) 调用外部 deliver() 前先持久化 delivery_phase='sending' 意图，防止进程崩溃或确认写库失败后被过期回收重发；
 * 4) 仅当明确证明尚未发送（err.deliverySent === false && err.deliveryUnknown !== true）时才释放占位；
 *    已发送后报错、确认写库失败或结果不明一律停在 review，禁止自动重发；
 * 5) 绝不把 token 写入返回值、日志或通知正文。
 */
export async function deliverNoticeOnce(event, store, deliver, { crossSource = true, observeOnly = false, now = Date.now() } = {}) {
  const decision = noticeDecision(event, store?.acknowledged, { crossSource, observeOnly });
  if (decision.mode === 'skip') {
    return { delivered: false, mode: 'skip', key: decision.key, source: event.source };
  }
  if (observeOnly) {
    return { delivered: false, mode: `observe_${decision.mode}`, key: decision.key, source: event.source };
  }
  const inFlightKeys = getInFlightSet(store);
  if (inFlightKeys.has(decision.key)) {
    return { delivered: false, mode: 'skip', reason: 'in_flight', key: decision.key, source: event.source };
  }
  inFlightKeys.add(decision.key);
  let storeClaimed = false;
  let sendingStarted = false;
  let deliverSucceeded = false;
  let claimToken = null;
  try {
    if (typeof store?.claim === 'function') {
      const claimRes = store.claim(decision.key, event.source, now);
      if (!claimRes?.ok) {
        return { delivered: false, mode: 'skip', reason: claimRes?.reason || 'claimed', key: decision.key, source: event.source };
      }
      storeClaimed = true;
      claimToken = claimRes.token || null;
    }
    if (typeof store?.markSending === 'function') {
      const sendRes = store.markSending(decision.key, claimToken, now);
      if (!sendRes?.ok) {
        storeClaimed = false;
        return { delivered: false, mode: 'skip', reason: 'lost_lease', key: decision.key, source: event.source };
      }
    }
    sendingStarted = true;
    await deliver(decision, event);
    deliverSucceeded = true;
    if (decision.consume && typeof store?.acknowledge === 'function') {
      try {
        const ackRes = store.acknowledge(decision.key, event.source, now, claimToken);
        if (ackRes && ackRes.ok === false && ackRes.stale === true) {
          storeClaimed = false;
          return { delivered: true, mode: decision.mode, key: decision.key, source: event.source, staleAck: true };
        }
        storeClaimed = false;
      } catch (ackErr) {
        // 外部发送已成功但确认写库失败：停在 review（若 markReview 也失败则仍停在 sending，均不可过期重发）。
        if (typeof store?.markReview === 'function') {
          try { store.markReview(decision.key, claimToken, now, 'ack_failed'); } catch {}
        }
        storeClaimed = false;
        const wrapped = ackErr instanceof Error ? ackErr : new Error(String(ackErr));
        wrapped.deliverySent = true;
        wrapped.ackFailed = true;
        throw wrapped;
      }
    }
    return { delivered: true, mode: decision.mode, key: decision.key, source: event.source };
  } catch (err) {
    if (storeClaimed) {
      const shouldLockReview = deliverSucceeded
        || err?.deliverySent === true
        || err?.deliveryUnknown === true
        || err?.ackFailed === true;
      if (shouldLockReview) {
        if (typeof store?.markReview === 'function') {
          const reason = err?.ackFailed
            ? 'ack_failed'
            : err?.deliverySent === true
              ? 'delivery_sent_then_error'
              : 'delivery_unknown';
          try { store.markReview(decision.key, claimToken, now, reason); } catch {}
        }
      } else if (typeof store?.release === 'function') {
        // 仅在尚未确认成功且未标记 deliverySent/deliveryUnknown 时释放占位（如发送前失败或未标记的旧调用）。
        // 若进程崩溃导致 catch 未执行，数据库仍保留 delivery_phase='sending' 不会被过期回收重发。
        try { store.release(decision.key, claimToken, { notSent: sendingStarted }); } catch {}
      }
    }
    throw err;
  } finally {
    inFlightKeys.delete(decision.key);
  }
}
