// 普通完成通知只存匿名键和时间。接入统一 notice-policy 实现原子占位、成功确认与失败释放。
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createSqliteNoticeStore, deliverNoticeOnce } from './notice-policy.mjs';

const hash = (x) => createHash('sha256').update(x).digest('hex');

export function inbox(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'digest.sqlite'), { timeout: 3000 });
  db.exec('CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, conv TEXT, stamp INTEGER, state TEXT)');
  const cols = db.prepare('PRAGMA table_info(events)').all();
  if (!cols.some((c) => c.name === 'title')) {
    db.exec("ALTER TABLE events ADD COLUMN title TEXT NOT NULL DEFAULT ''");
  }
  const noticeStore = createSqliteNoticeStore(db);
  const set = db.prepare('UPDATE events SET state=? WHERE id=?');
  const insert = db.prepare("INSERT OR IGNORE INTO events(id, conv, stamp, state, title) VALUES(?,?,?,'pending',?)");
  return {
    add(conv, start, title = '') {
      if (!conv || !Number.isSafeInteger(start) || start <= 0) return false;
      const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 40);
      return insert.run(hash(JSON.stringify([conv, start])), hash(conv), start, cleanTitle).changes === 1;
    },
    read(conv, at = Date.now()) {
      db.prepare("UPDATE events SET state='read' WHERE conv=? AND stamp<=? AND state='pending'").run(hash(conv), at);
    },
    counts() {
      return db.prepare('SELECT state,count(*) AS n FROM events GROUP BY state').all().map((r) => ({ state: r.state, n: r.n }));
    },
    async flush(options, deliver, now = Date.now()) {
      if (options.smartDigest !== true || options.draft === true || options.stopped === true) return 0;
      const until = options.focusUntil ? Date.parse(options.focusUntil) : 0;
      if (!Number.isFinite(until) || until > now) return 0;
      let batch;
      db.exec('BEGIN IMMEDIATE');
      try {
        batch = db.prepare("SELECT id, title FROM events WHERE state='pending' ORDER BY stamp ASC").all();
        for (const { id } of batch) set.run('review', id);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      if (!batch.length) return 0;
      const episode = hash(batch.map((r) => r.id).join(','));
      const event = {
        scope: 'mailbox-digest',
        taskId: 'batch',
        source: 'mailbox-notify:digest',
        kind: 'success',
        reasonCode: 'digest_batch_done',
        episode,
      };
      try {
        const outcome = await deliverNoticeOnce(
          event,
          noticeStore,
          () => deliver(batch.length, batch.map((r) => r.title || '')),
          { observeOnly: options.observeOnly === true, now },
        );
        if (outcome.delivered) {
          for (const { id } of batch) set.run('sent', id);
          return batch.length;
        }
        if (outcome.mode === 'observe_digest') {
          for (const { id } of batch) set.run('pending', id);
        }
        return 0;
      } catch (err) {
        if (err?.deliverySent === false && err?.deliveryUnknown !== true) {
          for (const { id } of batch) set.run('pending', id);
        }
        throw err;
      }
    },
    close() { db.close(); },
  };
}
