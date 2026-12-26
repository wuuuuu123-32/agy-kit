import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareDesktopRelayJob } from '../gemlatch-web/desktop-relay.mjs';
import { journal, buildNoticeEnvelope } from '../gemlatch-web/relay-journal.mjs';
import { decide } from '../gemlatch-web/relay-policy.mjs';
import { locations, load, scan, scanAsync } from '../gemlatch-web/relay-scan.mjs';
import { main as watchMain, recoverStaleWatchers } from '../gemlatch-web/relay-watch.mjs';

function makeEnv() {
  const base = mkdtempSync(join(tmpdir(), 'relay-m2-'));
  const work = join(base, 'work');
  const jobs = join(base, 'jobs');
  const root = join(base, 'agy-desktop-m2test');
  mkdirSync(work, { recursive: true });
  mkdirSync(jobs, { recursive: true });
  mkdirSync(root, { recursive: true });
  return { base, work, jobs, root };
}

function tokenOf(relayDir, unitId) {
  const m = readFileSync(join(relayDir, 'units', unitId, 'request.txt'), 'utf8').match(/"token"\s*:\s*"([^"]+)"/);
  return m[1];
}

test('M2-01) 休眠唤醒重置停滞计时 & 限定结束信号校验 binding', () => {
  const env = makeEnv();
  try {
    let now = 1000;
    const j = journal(join(env.jobs, 'j1.watch.sqlite'), 'j1', { clock: () => now });
    try {
      j.claim('r1', 12, 'owner1');
      j.sample('owner1', j.read().rev, { ok: 0, files: 0, receipts: 0, failed: 0, onlyLast: false, writing: false, valid: true, marks: [], changed: false });
      j.signal('sent', 'r1', { binding: 'conv-A' });

      // 其他对话的 ended 信号或无绑定全局信号必须拒收
      assert.equal(j.signal('ended', 'r1', { binding: 'conv-B' }), null);
      assert.equal(j.signal('ended', 'r1', { scoped: false }), null);
      assert.equal(j.read().endAt, undefined);

      // 模拟休眠唤醒（超过 60s 租约）：先补扫标记 resumedFromSleepAt 并续期，再进入停滞判断 -> 保持 watch
      now += 400000;
      assert.ok(j.markWakeRescan('owner1', now));
      assert.equal(decide(j.read(), now), 'watch');

      // 真正匹配绑定的结束信号才会被接受，且早于末次进度/唤醒的 endAt 不提前触发
      assert.ok(j.signal('ended', 'r1', { binding: 'conv-A' }));
      assert.equal(j.read().endAt, now);
      now += 30000;
      assert.equal(decide(j.read(), now), 'check_stall');
    } finally {
      j.close();
    }
  } finally {
    rmSync(env.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});

test('M2-02) 增量哈希 / 批次字节上限 / 异步 Office 校验超时不阻塞', async () => {
  const env = makeEnv();
  try {
    const prep = prepareDesktopRelayJob({
      workdir: env.work,
      jobsDir: env.jobs,
      desktopRoot: env.root,
      units: [
        { id: 'u01', prompt: 'md', format: 'md', out_file: 'out/1.md', min_chars: 10 },
        { id: 'u02', prompt: 'docx', format: 'docx', out_file: 'out/2.docx', min_chars: 10 },
      ],
      keepRelay: true,
    });
    const loc = locations(prep.job_id, env.jobs, env.root);
    const { round } = load(loc);
    const body = '这是用于验证增量扫描与批次体积上限的 Markdown 正文。';
    const out1 = join(prep.relay_dir, 'units', 'u01', 'output');
    writeFileSync(join(out1, 'result.md'), body, 'utf8');
    writeFileSync(join(out1, 'DONE.json'), JSON.stringify({
      schema: 'agy.desktop.done.v2', job_id: prep.job_id, unit_id: 'u01', attempt: 1,
      token: tokenOf(prep.relay_dir, 'u01'), status: 'ok', artifact: 'result.md',
    }), 'utf8');

    const s0 = { round, marks: [] };
    const r1 = scan(loc, s0, 10000);
    assert.equal(r1.files, 1);
    assert.ok(r1.marks[0].aSize > 0);
    assert.ok(r1.marks[0].aMtime > 0);

    // 未变文件复用缓存哈希元数据
    const r2 = scan(loc, { round, marks: r1.marks }, 11000);
    assert.equal(r2.changed, false);
    assert.equal(r2.marks[0].a, r1.marks[0].a);

    // 超出批次字节上限 -> 标 failed
    const rOver = scan(loc, { round, marks: r1.marks }, 12000, { maxBatchBytes: 5 });
    assert.equal(rOver.failed, 1);
    assert.equal(rOver.marks[0].reason, 'batch_size_exceeded');

    // 先推进 u01 通过（避免每轮 checked===0 被 u01 占走名额）
    const r1Done = scan(loc, { round, marks: r2.marks }, 14000);
    assert.equal(r1Done.marks[0].kind, 'ok');

    // 异步 Office 校验超时 -> 优雅标 failed，不抛异常卡住观察者
    const out2 = join(prep.relay_dir, 'units', 'u02', 'output');
    writeFileSync(join(out2, 'result.docx'), 'fake-office', 'utf8');
    writeFileSync(join(out2, 'DONE.json'), JSON.stringify({
      schema: 'agy.desktop.done.v2', job_id: prep.job_id, unit_id: 'u02', attempt: 1,
      token: tokenOf(prep.relay_dir, 'u02'), status: 'ok', artifact: 'result.docx',
    }), 'utf8');
    const firstOffice = await scanAsync(loc, { round, marks: r1Done.marks }, 15000);
    const officeTimeout = await scanAsync(
      loc,
      { round, marks: firstOffice.marks },
      21000,
      { officeRunner: async () => ({ ok: false, error: 'office_verify_timeout' }) }
    );
    assert.equal(officeTimeout.marks[1].kind, 'failed');
    assert.equal(officeTimeout.marks[1].reason, 'office_verify_timeout');
  } finally {
    rmSync(env.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});

test('M2-03) outbox 持久化去重事件队列（仅关键状态入队，无正文，正常等待零入队）', () => {
  const env = makeEnv();
  try {
    let now = 1000;
    const j = journal(join(env.jobs, 'j2.watch.sqlite'), 'j2', { clock: () => now });
    try {
      j.claim('r1', 2, 'owner1');
      const sample0 = { ok: 0, files: 0, receipts: 0, failed: 0, onlyLast: false, writing: false, valid: true, marks: [], changed: false };
      j.sample('owner1', j.read().rev, sample0); // await_trigger
      j.signal('sent', 'r1');

      // 按真实心跳节奏（每步 <= 50s）推进到超过 300s 首份超时阈值
      for (let i = 0; i < 6; i++) {
        now += 45000;
        assert.ok(j.sample('owner1', j.read().rev, sample0));
      }
      // 此时 270s，仍为 watch，绝不入队
      assert.equal(j.read().state, 'watch');
      assert.equal(j.outbox().length, 0);

      // 再推进 40s 至 310s -> 进入 check_stall，仅入队一次且不含正文
      now += 40000;
      assert.ok(j.sample('owner1', j.read().rev, sample0));
      const pending = j.outbox();
      assert.equal(pending.length, 1);
      assert.equal(pending[0].kind, 'check_stall');
      assert.equal(pending[0].payload.schema, 'relay.notice.v1');
      assert.equal(pending[0].payload.contentVerified, false);
      assert.equal('prompt' in pending[0].payload, false);

      // 重复维持 check_stall 不重复入队
      now += 10000;
      assert.ok(j.sample('owner1', j.read().rev, sample0));
      assert.equal(j.outbox().length, 1);

      // 确认消费
      assert.equal(j.ackOutbox(pending[0].dedupe_key), true);
      assert.equal(j.outbox({ onlyPending: true }).length, 0);
      assert.equal(j.outbox({ onlyPending: false }).length, 1);

      assert.equal(buildNoticeEnvelope({ job: 'j2', round: 'r1', rev: 1, at: 1000, kind: 'watch', ok: 0, total: 2 }), null);
    } finally {
      j.close();
    }
  } finally {
    rmSync(env.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});

test('M2-04) 观察器失联后 recoverStaleWatchers 仅重启观察者，零 UI 命令且保留未决意图', async () => {
  const env = makeEnv();
  try {
    const prep = prepareDesktopRelayJob({
      workdir: env.work,
      jobsDir: env.jobs,
      desktopRoot: env.root,
      units: [{ id: 'u01', prompt: 'recover test', format: 'md', out_file: 'out/1.md' }],
      keepRelay: true,
    });
    const loc = locations(prep.job_id, env.jobs, env.root);
    const { round } = load(loc);
    let now = Date.now() - 120000; // 模拟 2 分钟前心跳已过期
    const j = journal(loc.db, prep.job_id, { clock: () => now });
    j.claim(round, 1, 'dead-owner');
    j.signal('sent', round);
    j.close();

    const rec = await recoverStaleWatchers(env.jobs, env.root);
    assert.equal(rec.ok, true);
    assert.equal(rec.restarted, 1);
    assert.equal(rec.uiCommandsSent, 0);

    const status = await watchMain(['status', prep.job_id, env.jobs, env.root]);
    assert.equal(status.monitor, 'live');
    assert.equal(status.promotedByMonitor, false);

    // 清理后台测试观察者
    await watchMain(['stop', prep.job_id, env.jobs, env.root]);
    assert.equal(existsSync(loc.db), true);
  } finally {
    rmSync(env.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});
