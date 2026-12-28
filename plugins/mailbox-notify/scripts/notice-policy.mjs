// 统一通知判定、原子并发占位与跨源故障去重（零外部依赖）
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const requireStr = (x) => typeof x === 'string' && x.trim().length > 0;
const inFlightKeys = new Map();

/**
 * 为同一故障事件生成跨源归一键。
 * 同一 (scope, taskId, kind, reasonCode, episode) 无论来自哪条来源，归一到同一 owner key；
 * 保留原始 source 供排查。只有成功送达后才写入 acknowledged！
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

/**
 * 持久化 SQLite 通知去重存储（跨进程原子占位 + 过期租约回收 + 成功确认 + 失败释放）。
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
  db.exec(`
    CREATE TABLE IF NOT EXISTS notice_dedup (
      key TEXT PRIMARY KEY,
      source TEXT,
      state TEXT NOT NULL,
      claimed_at INTEGER NOT NULL,
      acked_at INTEGER
    )
  `);
  const acknowledged = {
    has(key) {
      const row = db.prepare("SELECT state FROM notice_dedup WHERE key=? AND state='acked'").get(key);
      return Boolean(row);
    },
  };
  return {
    acknowledged,
    claim(key, source, now = Date.now()) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db.prepare('SELECT state, claimed_at FROM notice_dedup WHERE key=?').get(key);
        if (row) {
          if (row.state === 'acked') { db.exec('COMMIT'); return { ok: false, reason: 'acked' }; }
          if (row.state === 'in_flight' && now - row.claimed_at < leaseMs) {
            db.exec('COMMIT');
            return { ok: false, reason: 'in_flight' };
          }
          db.prepare("UPDATE notice_dedup SET state='in_flight', source=?, claimed_at=? WHERE key=?").run(source, now, key);
          db.exec('COMMIT');
          return { ok: true };
        }
        db.prepare("INSERT INTO notice_dedup(key, source, state, claimed_at, acked_at) VALUES(?, ?, 'in_flight', ?, NULL)").run(key, source, now);
        db.exec('COMMIT');
        return { ok: true };
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        throw err;
      }
    },
    acknowledge(key, source, now = Date.now()) {
      db.prepare(`
        INSERT INTO notice_dedup(key, source, state, claimed_at, acked_at)
        VALUES(?, ?, 'acked', ?, ?)
        ON CONFLICT(key) DO UPDATE SET state='acked', source=excluded.source, acked_at=excluded.acked_at
      `).run(key, source, now, now);
    },
    release(key) {
      db.prepare("DELETE FROM notice_dedup WHERE key=? AND state='in_flight'").run(key);
    },
    close() {
      if (owned) db.close();
    },
  };
}

/**
 * 并发安全的持久化去重包装器：
 * 1) 同步原子占位（支持进程内并发 inFlightKeys 与跨进程 store.claim）；
 * 2) 仅在 deliver() 成功后确认送达并记录 key；
 * 3) 发送失败释放占位以便重试；观察模式不消耗去重，也不重试外部作业！
 */
export async function deliverNoticeOnce(event, store, deliver, { crossSource = true, observeOnly = false, now = Date.now() } = {}) {
  const decision = noticeDecision(event, store?.acknowledged, { crossSource, observeOnly });
  if (decision.mode === 'skip') {
    return { delivered: false, mode: 'skip', key: decision.key, source: event.source };
  }
  if (observeOnly) {
    return { delivered: false, mode: `observe_${decision.mode}`, key: decision.key, source: event.source };
  }
  // 进程内同步原子占位，避免 await 前后 TOCTOU 并发重发
  if (inFlightKeys.has(decision.key)) {
    return { delivered: false, mode: 'skip', reason: 'in_flight', key: decision.key, source: event.source };
  }
  inFlightKeys.set(decision.key, now);
  let storeClaimed = false;
  try {
    if (typeof store?.claim === 'function') {
      const claimRes = store.claim(decision.key, event.source, now);
      if (!claimRes?.ok) {
        return { delivered: false, mode: 'skip', reason: claimRes?.reason || 'claimed', key: decision.key, source: event.source };
      }
      storeClaimed = true;
    }
    await deliver(decision, event);
    if (decision.consume && typeof store?.acknowledge === 'function') {
      store.acknowledge(decision.key, event.source, now);
      storeClaimed = false;
    }
    return { delivered: true, mode: decision.mode, key: decision.key, source: event.source };
  } catch (err) {
    if (storeClaimed && typeof store?.release === 'function') {
      try { store.release(decision.key); } catch {}
    }
    throw err;
  } finally {
    inFlightKeys.delete(decision.key);
  }
}
