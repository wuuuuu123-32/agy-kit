// v2.0.2 Phase B 通知并发与租约令牌测试（跨进程 IPC + 重启 + 独立库 + 观察模式 + quality-gate 接线）
// 全部使用新建临时目录与假投递函数，严禁连接外部邮件或 ntfy 服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  buildNoticeKey,
  createSqliteNoticeStore,
  deliverNoticeOnce,
} from '../plugins/mailbox-notify/scripts/notice-policy.mjs';
import { inbox } from '../plugins/mailbox-notify/scripts/digest.mjs';
import { evaluateStopPayload } from '../plugins/quality-gate/scripts/hook.mjs';
import {
  computeDependenciesDigest,
  computeTargetDigest,
  loadConversationState,
  markRunsNudged,
  registerRequiredCheck,
} from '../skills/autonomous-verify-loop/scripts/receipts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NOTICE_MOD_URL = pathToFileURL(path.resolve(__dirname, '../plugins/mailbox-notify/scripts/notice-policy.mjs')).href;

function makeTmp(t, prefix = 'agy-v202-notice-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const closers = [];
  t.after(async () => {
    for (const fn of closers.reverse()) {
      try { await fn(); } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  return Object.assign(dir, { dir });
}

function makeTmpDir(prefix = 'agy-v202-notice-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const closers = [];
  return {
    dir,
    onClose(fn) { closers.push(fn); },
    async cleanup() {
      for (const fn of closers.reverse()) {
        try { await fn(); } catch {}
      }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
    },
  };
}

function spawnNoticeWorker(dir, leaseMs) {
  const script = `
    import { createSqliteNoticeStore } from ${JSON.stringify(NOTICE_MOD_URL)};
    const store = createSqliteNoticeStore(${JSON.stringify(dir)}, { leaseMs: ${Number(leaseMs)} });
    process.on('message', (msg) => {
      try {
        if (msg.cmd === 'claim') {
          process.send({ id: msg.id, res: store.claim(msg.key, msg.source, msg.now) });
        } else if (msg.cmd === 'release') {
          process.send({ id: msg.id, res: store.release(msg.key, msg.token) });
        } else if (msg.cmd === 'ack') {
          process.send({ id: msg.id, res: store.acknowledge(msg.key, msg.source, msg.now, msg.token) });
        } else if (msg.cmd === 'renew') {
          process.send({ id: msg.id, res: store.renew(msg.key, msg.token, msg.now) });
        } else if (msg.cmd === 'acked') {
          process.send({ id: msg.id, res: store.acknowledged.has(msg.key) });
        } else if (msg.cmd === 'close') {
          store.close();
          process.exit(0);
        }
      } catch (err) {
        process.send({ id: msg.id, error: err?.code || err?.message || 'err' });
      }
    });
  `;
  const workerFile = path.join(dir, `ipc-worker-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(workerFile, script, 'utf8');
  const child = fork(workerFile, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  let seq = 0;
  const pending = new Map();
  child.on('message', (m) => {
    const fn = pending.get(m.id);
    if (fn) { pending.delete(m.id); fn(m); }
  });
  const send = (msg) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, (m) => m.error ? reject(new Error(m.error)) : resolve(m.res));
    child.send({ ...msg, id });
  });
  const close = async () => {
    if (child.exitCode === null) {
      await new Promise((res) => {
        child.once('exit', res);
        child.send({ cmd: 'close' });
      });
    }
    try { fs.unlinkSync(workerFile); } catch {}
  };
  return { send, close };
}

test('B01/B02: 跨进程旧占位迟到释放与迟到确认均不能破坏新占位', async () => {
  const tmp = makeTmpDir();
  const w1 = spawnNoticeWorker(tmp.dir, 50);
  const w2 = spawnNoticeWorker(tmp.dir, 50);
  tmp.onClose(() => w1.close());
  tmp.onClose(() => w2.close());
  try {
    // 场景 1：旧失败 release 不能释放新占位，第三次领取仍被拒绝
    const c1 = await w1.send({ cmd: 'claim', key: 'k-rel', source: 'p1', now: 100 });
    assert.equal(c1.ok, true);
    assert.ok(typeof c1.token === 'string' && c1.token.length >= 16);

    const c2 = await w2.send({ cmd: 'claim', key: 'k-rel', source: 'p2', now: 160 });
    assert.equal(c2.ok, true);
    assert.notEqual(c2.token, c1.token);

    const lateRel = await w1.send({ cmd: 'release', key: 'k-rel', token: c1.token });
    assert.equal(lateRel.ok, false);
    assert.equal(lateRel.stale, true);

    const c3 = await w1.send({ cmd: 'claim', key: 'k-rel', source: 'p3', now: 165 });
    assert.equal(c3.ok, false);
    assert.equal(c3.reason, 'in_flight');

    // 新持有者续租后仍阻止接管
    const ren = await w2.send({ cmd: 'renew', key: 'k-rel', token: c2.token, now: 190 });
    assert.equal(ren.ok, true);
    const c4 = await w1.send({ cmd: 'claim', key: 'k-rel', source: 'p4', now: 220 });
    assert.equal(c4.ok, false);
    assert.equal(c4.reason, 'in_flight');

    // 场景 2：旧成功 ack 不能覆盖新占位状态
    const a1 = await w1.send({ cmd: 'claim', key: 'k-ack', source: 'p1', now: 100 });
    const a2 = await w2.send({ cmd: 'claim', key: 'k-ack', source: 'p2', now: 160 });
    assert.equal(a1.ok && a2.ok, true);

    const lateAck = await w1.send({ cmd: 'ack', key: 'k-ack', source: 'p1', now: 161, token: a1.token });
    assert.equal(lateAck.ok, false);
    assert.equal(lateAck.stale, true);
    assert.equal(await w2.send({ cmd: 'acked', key: 'k-ack' }), false);

    // 合法 ack 成功并持久化（重启后仍 acked）
    const goodAck = await w2.send({ cmd: 'ack', key: 'k-ack', source: 'p2', now: 162, token: a2.token });
    assert.equal(goodAck.ok, true);
    const reopened = createSqliteNoticeStore(tmp.dir, { leaseMs: 50 });
    tmp.onClose(() => reopened.close());
    assert.equal(reopened.acknowledged.has('k-ack'), true);
    assert.equal(reopened.claim('k-ack', 'p3', 999).reason, 'acked');
  } finally {
    await tmp.cleanup();
  }
});

test('B: 旧表无 claim_token 幂等迁移保留 acked 与 in_flight 过期时间', async () => {
  const tmp = makeTmpDir();
  try {
    const dbFile = path.join(tmp.dir, 'digest.sqlite');
    const legacy = new DatabaseSync(dbFile);
    legacy.exec(`
      CREATE TABLE notice_dedup (key TEXT PRIMARY KEY, source TEXT, state TEXT NOT NULL, claimed_at INTEGER NOT NULL, acked_at INTEGER);
      INSERT INTO notice_dedup VALUES ('old-ack', 's', 'acked', 10, 20);
      INSERT INTO notice_dedup VALUES ('old-fly', 's', 'in_flight', 100, NULL);
    `);
    legacy.close();

    const store = createSqliteNoticeStore(tmp.dir, { leaseMs: 50 });
    const store2 = createSqliteNoticeStore(tmp.dir, { leaseMs: 50 });
    tmp.onClose(() => store.close());
    tmp.onClose(() => store2.close());
    assert.equal(store.acknowledged.has('old-ack'), true);
    assert.equal(store.claim('old-fly', 'x', 120).reason, 'in_flight');
    assert.equal(store.claim('old-fly', 'x', 160).ok, true);
  } finally {
    await tmp.cleanup();
  }
});

test('B: 同进程两个独立数据库相同 key 互不抑制；观察模式不占位；未知投递结果进 review 不释放重发', async () => {
  const t1 = makeTmpDir('agy-n1-');
  const t2 = makeTmpDir('agy-n2-');
  try {
    const s1 = createSqliteNoticeStore(t1.dir, { leaseMs: 5000 });
    const s2 = createSqliteNoticeStore(t2.dir, { leaseMs: 5000 });
    t1.onClose(() => s1.close());
    t2.onClose(() => s2.close());

    const event = { scope: 's', taskId: 't', source: 'a', kind: 'blocked', reasonCode: 'r', episode: 'e1' };
    let calls = 0;
    let releaseGate;
    const gate = new Promise((r) => { releaseGate = r; });

    const p1 = deliverNoticeOnce(event, s1, async () => { calls++; await gate; });
    const p2 = deliverNoticeOnce(event, s2, async () => { calls++; });
    releaseGate();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.delivered, true);
    assert.equal(r2.delivered, true);
    assert.equal(calls, 2);

    // 观察模式不占位
    const obsEvent = { ...event, episode: 'e-obs' };
    const obs = await deliverNoticeOnce(obsEvent, s1, async () => { throw new Error('must not call'); }, { observeOnly: true });
    assert.equal(obs.delivered, false);
    assert.equal(s1.claim(obs.key, 'a', Date.now()).ok, true);

    // 不明投递错误（deliveryUnknown）不释放占位，避免自动重发
    const ambEvent = { ...event, episode: 'e-amb' };
    await assert.rejects(() => deliverNoticeOnce(ambEvent, s1, async () => {
      const err = new Error('network timeout after send');
      err.deliveryUnknown = true;
      throw err;
    }));
    const k = buildNoticeKey(ambEvent);
    assert.equal(s1.claim(k, 'a', Date.now()).reason, 'review');

    // 明确发送前失败（deliverySent=false）释放占位以便重试
    const preEvent = { ...event, episode: 'e-pre' };
    await assert.rejects(() => deliverNoticeOnce(preEvent, s1, async () => {
      const err = new Error('bad config before send');
      err.deliverySent = false;
      throw err;
    }));
    assert.equal(s1.claim(buildNoticeKey(preEvent), 'a', Date.now()).ok, true);
  } finally {
    await t1.cleanup();
    await t2.cleanup();
  }
});

test('B: digest flush 与 quality-gate hook 均持令牌原子占位，观察模式不占位，写失败不无限续轮', async () => {
  const tBox = makeTmpDir();
  const tRcpt = makeTmpDir('agy-qg-rcpt-');
  const tNot = makeTmpDir('agy-qg-not-');
  try {
    const box = inbox(tBox.dir);
    tBox.onClose(() => box.close());
    box.add('conv-1', 1000, '完成项一');
    const sent = await box.flush(
      { smartDigest: true, focusUntil: new Date(500).toISOString(), observeOnly: true },
      async () => { throw new Error('should not send in observeOnly'); },
      2000,
    );
    assert.equal(sent, 0);
    let deliveredCount = 0;
    const sent2 = await box.flush(
      { smartDigest: true, focusUntil: new Date(500).toISOString() },
      async (n) => { deliveredCount += n; },
      2000,
    );
    assert.equal(sent2, 1);
    assert.equal(deliveredCount, 1);

    // quality-gate 接线：观察模式不占位；正常 enforce 持令牌并在 markMany 成功后确认
    const noticeStore = createSqliteNoticeStore(tNot.dir, { leaseMs: 5000 });
    tNot.onClose(() => noticeStore.close());
    const convId = 'conv-gate-b';
    registerRequiredCheck(convId, { taskId: 'T1', checker: 'study', target: tRcpt.dir }, { receiptDir: tRcpt.dir });

    const baseDeps = {
      receiptDir: tRcpt.dir,
      loadState: loadConversationState,
      computeDigest: computeTargetDigest,
      computeDepsDigest: computeDependenciesDigest,
      markMany: markRunsNudged,
      buildNoticeKey,
      noticeStore,
    };

    // observe 模式不写入 noticeStore 也不触发 continue
    assert.deepEqual(evaluateStopPayload({ hookEventName: 'Stop', conversationId: convId }, { ...baseDeps, mode: 'observe' }), {});

    // markMany 写失败：不触发续轮，且释放占位（不锁死）
    assert.deepEqual(evaluateStopPayload({ hookEventName: 'Stop', conversationId: convId }, {
      ...baseDeps,
      markMany: () => { throw new Error('disk full'); },
    }), {});

    // 正常 enforce：触发一次 continue，并确认 noticeStore；第二次不再重复触发
    const res1 = evaluateStopPayload({ hookEventName: 'Stop', conversationId: convId }, baseDeps);
    assert.equal(res1.decision, 'continue');
    const res2 = evaluateStopPayload({ hookEventName: 'Stop', conversationId: convId }, baseDeps);
    assert.deepEqual(res2, {});
  } finally {
    await tBox.cleanup();
    await tRcpt.cleanup();
    await tNot.cleanup();
  }
});

test('B2: 发送后报错、不明结果跨租约、确认写库失败、发送中崩溃均停在 review/sending 不重发', async () => {
  const tmp = makeTmpDir('agy-v202-b2-');
  try {
    // 1. deliverySent=true 后抛错
    {
      const dir = path.join(tmp.dir, 'sent-err');
      let s = createSqliteNoticeStore(dir, { leaseMs: 50 });
      const ev = { scope: 's', taskId: 'p', source: 'fake', kind: 'blocked', reasonCode: 'r', episode: 'e1' };
      let sends = 0;
      await assert.rejects(() => deliverNoticeOnce(ev, s, async () => {
        sends += 1;
        throw Object.assign(new Error('post-send'), { deliverySent: true });
      }, { now: 100 }));
      assert.equal(s.status(buildNoticeKey(ev)).state, 'review');
      s.close();
      s = createSqliteNoticeStore(dir, { leaseMs: 50 });
      const r = await deliverNoticeOnce(ev, s, async () => { sends += 1; }, { now: 999 });
      s.close();
      assert.equal(sends, 1);
      assert.equal(r.delivered, false);
      assert.equal(r.reason, 'review');
    }

    // 2. deliveryUnknown=true 租约到期也不回收
    {
      const dir = path.join(tmp.dir, 'unknown-err');
      let s = createSqliteNoticeStore(dir, { leaseMs: 50 });
      const ev = { scope: 's', taskId: 'p', source: 'fake', kind: 'blocked', reasonCode: 'r', episode: 'e2' };
      let sends = 0;
      await assert.rejects(() => deliverNoticeOnce(ev, s, async () => {
        sends += 1;
        throw Object.assign(new Error('timeout'), { deliveryUnknown: true });
      }, { now: 100 }));
      assert.equal(s.status(buildNoticeKey(ev)).state, 'review');
      s.close();
      s = createSqliteNoticeStore(dir, { leaseMs: 50 });
      const r = await deliverNoticeOnce(ev, s, async () => { sends += 1; }, { now: 500 });
      s.close();
      assert.equal(sends, 1);
      assert.equal(r.reason, 'review');
    }

    // 3. 发送成功后 ack 写库失败（即使 markReview 也失败，sending 仍阻断回收）
    {
      const dir = path.join(tmp.dir, 'ack-fail');
      const s = createSqliteNoticeStore(dir, { leaseMs: 50 });
      const ev = { scope: 's', taskId: 'p', source: 'fake', kind: 'blocked', reasonCode: 'r', episode: 'e3' };
      let sends = 0;
      const origAck = s.acknowledge;
      const origRev = s.markReview;
      s.acknowledge = () => { throw new Error('disk fault'); };
      s.markReview = () => { throw new Error('disk fault 2'); };
      await assert.rejects(() => deliverNoticeOnce(ev, s, async () => { sends += 1; }, { now: 100 }));
      s.acknowledge = origAck;
      s.markReview = origRev;
      assert.equal(s.status(buildNoticeKey(ev)).phase, 'sending');
      const r = await deliverNoticeOnce(ev, s, async () => { sends += 1; }, { now: 500 });
      s.close();
      assert.equal(sends, 1);
      assert.equal(r.reason, 'sending');
    }

    // 4. 模拟发送中进程崩溃（只有 claim + markSending，无 release/ack）
    {
      const dir = path.join(tmp.dir, 'crash-mid-send');
      let s = createSqliteNoticeStore(dir, { leaseMs: 50 });
      const c = s.claim('crash-key', 'p1', 100);
      assert.equal(c.ok, true);
      assert.equal(s.markSending('crash-key', c.token, 100).ok, true);
      assert.equal(s.release('crash-key', c.token).ok, false);
      s.close();
      s = createSqliteNoticeStore(dir, { leaseMs: 50 });
      assert.equal(s.claim('crash-key', 'p2', 9999).reason, 'sending');
      s.close();
    }

    // 5. worker.mjs channel=both：mail 成功、ntfy 失败后重试不得重发 mail
    {
      const http = await import('node:http');
      const { spawn } = await import('node:child_process');
      const wDir = path.join(tmp.dir, 'worker-both');
      const upDir = path.join(wDir, 'upstream');
      const dataDir = path.join(wDir, 'data');
      fs.mkdirSync(upDir, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });
      const mailCountFile = path.join(wDir, 'mail-count.txt');
      fs.writeFileSync(path.join(upDir, 'index.js'), `
        import fs from 'node:fs';
        export async function dropOldMails() { return 0; }
        export async function sendMail() {
          const p = ${JSON.stringify(mailCountFile)};
          const n = fs.existsSync(p) ? Number(fs.readFileSync(p, 'utf8')) : 0;
          fs.writeFileSync(p, String(n + 1));
        }
      `, 'utf8');
      let ntfyHits = 0;
      const srv = http.createServer((req, res) => {
        ntfyHits += 1;
        res.statusCode = 500;
        res.end('ntfy down');
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const port = srv.address().port;
      try {
        const cfgPath = path.join(wDir, 'cfg.json');
        fs.writeFileSync(cfgPath, JSON.stringify({
          channel: 'both',
          smartDigest: true,
          cleanupOld: false,
          mail: { host: 'fake', port: 465, user: 'u', pass: 'p', to: 't' },
          ntfy: { topic: 'local-test', server: `http://127.0.0.1:${port}` },
        }), 'utf8');
        const workerPath = path.resolve(__dirname, '../plugins/mailbox-notify/scripts/worker.mjs');
        const runWorker = (pFile) => new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [workerPath, 'send', pFile], {
            env: { ...process.env, PLUGIN_DATA: dataDir, AGY_MAILBOX_NOTIFY_DIR: upDir, AGY_MAILBOX_NOTIFY_CONFIG: cfgPath },
            stdio: 'ignore', windowsHide: true,
          });
          const timer = setTimeout(() => { child.kill(); reject(new Error('worker timeout')); }, 15000);
          child.once('error', (err) => { clearTimeout(timer); reject(err); });
          child.once('exit', () => { clearTimeout(timer); resolve(); });
        });
        for (let i = 0; i < 2; i += 1) {
          const pFile = path.join(wDir, `payload-${i}.json`);
          fs.writeFileSync(pFile, JSON.stringify({
            scope: 's', taskId: 't-both', kind: 'blocked', reasonCode: 'r', episode: 'ep-both',
            subject: 'sub', text: 'txt',
          }), 'utf8');
          await runWorker(pFile);
        }
        assert.equal(Number(fs.readFileSync(mailCountFile, 'utf8')), 1);
        assert.equal(ntfyHits, 1);
      } finally {
        await new Promise((r) => srv.close(r));
      }
    }
  } finally {
    await tmp.cleanup();
  }
});

test('B3: smartDigest=false 时 ntfy HTTP 500 锁定 review 不记 acked 且重试不盲目重发', async () => {
  const http = await import('node:http');
  const { spawn } = await import('node:child_process');
  const tmp = makeTmpDir('agy-v202-b3-');
  const upDir = path.join(tmp.dir, 'upstream');
  const dataDir = path.join(tmp.dir, 'data');
  fs.mkdirSync(upDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(upDir, 'index.js'), 'export async function sendMail(){throw Error("not mail")}', 'utf8');
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits += 1;
    res.statusCode = 500;
    res.end('boom');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const cfgPath = path.join(tmp.dir, 'cfg.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      channel: 'ntfy',
      smartDigest: false,
      cleanupOld: false,
      ntfy: { topic: 'local-test', server: `http://127.0.0.1:${port}` },
    }), 'utf8');
    const workerPath = path.resolve(__dirname, '../plugins/mailbox-notify/scripts/worker.mjs');
    const runWorker = (pFile) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [workerPath, 'send', pFile], {
        env: { ...process.env, PLUGIN_DATA: dataDir, AGY_MAILBOX_NOTIFY_DIR: upDir, AGY_MAILBOX_NOTIFY_CONFIG: cfgPath },
        stdio: 'ignore', windowsHide: true,
      });
      const timer = setTimeout(() => { child.kill(); reject(new Error('worker timeout')); }, 15000);
      child.once('error', (err) => { clearTimeout(timer); reject(err); });
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    for (let i = 0; i < 2; i += 1) {
      const pFile = path.join(tmp.dir, `payload-${i}.json`);
      fs.writeFileSync(pFile, JSON.stringify({
        scope: 'a', taskId: 'p', kind: 'blocked', episode: 'ep-500', subject: 's', text: 't',
      }), 'utf8');
      await runWorker(pFile);
    }
    const db = new DatabaseSync(path.join(dataDir, 'digest.sqlite'), { readOnly: true });
    const rows = db.prepare('SELECT state, delivery_phase FROM notice_dedup').all();
    db.close();
    assert.deepEqual(rows.map((r) => ({ ...r })), [{ state: 'review', delivery_phase: 'review' }]);
    assert.equal(hits, 1);
  } finally {
    await new Promise((r) => srv.close(r));
    await tmp.cleanup();
  }
});
