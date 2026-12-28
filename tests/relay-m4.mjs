import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { formatShortReceipt } from '../gemlatch-web/gemlatch-cli.mjs';
import { usageReport } from '../gemlatch-web/relay-brief.mjs';
import { journal } from '../gemlatch-web/relay-journal.mjs';
import { drainOutbox, reconcileAfterRestart, sanitizeT3Notice } from '../gemlatch-web/relay-t3.mjs';

test('短回执保留禁止重派和只读恢复提示，不携带整个任务对象', () => {
  const pending = formatShortReceipt({ ok: true, job: { status: 'send_unknown', body: 'private-fixture' } });
  assert.ok(pending.never_redispatch);
  assert.equal(pending.next_action, 'forbid_redispatch');
  assert.doesNotMatch(JSON.stringify(pending), /private-fixture/);
  const review = formatShortReceipt({ ok: false, job: { job_id: 'J', exit_code: 22, can_recover: true },
    status: 'needs_review', next_action: 'read_only_recover', backend: 'x'.repeat(5000) });
  assert.equal(review.job, 'J');
  assert.ok(review.truncated && review.can_recover && review.never_redispatch);
  assert.equal(review.next_action, 'read_only_recover');
  assert.equal(review.content_verified, false);
  for (const ok of [true, false]) {
    const huge = formatShortReceipt({ ok, never_redispatch: true, job_id: '字'.repeat(5000),
      status: 'x'.repeat(5000), error: 'E'.repeat(8000) });
    assert.ok(huge.truncated && huge.never_redispatch);
    assert.ok(Buffer.byteLength(JSON.stringify(huge) + '\n') <= (ok ? 1024 : 4096));
  }
});

test('M4-01) formatShortReceipt 常规 <= 1 KiB、异常 <= 4 KiB 且带 truncated 标记', () => {
  const normal = formatShortReceipt({
    ok: true,
    job_id: 'dr_20261226_120000_abcdef',
    status: 'verified',
    backend: 'desktop',
    mode: 'batch',
    monitor: 'offline',
    total_units: 12,
    received_units: 12,
    format_ok_units: 12,
    promoted_units: 12,
    retrieved_units: 12,
    trigger_text: '请读取 relay-dr_xxx/brief.txt',
    huge_payload: 'X'.repeat(20000),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(normal), 'utf8') <= 1024);
  assert.equal(normal.content_verified, false);
  assert.equal('huge_payload' in normal, false);

  const errRec = formatShortReceipt({
    ok: false,
    job_id: 'dr_20261226_120000_abcdef',
    status: 'needs_review',
    error: 'E'.repeat(10000),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(errRec), 'utf8') <= 4096);
  assert.equal(errRec.truncated, true);
});

test('M4-02) page-qa.mjs --manifest 检出漏页、区分四维状态、修改后仅增量重验变化页', () => {
  const base = mkdtempSync(join(tmpdir(), 'relay-m4-qa-'));
  try {
    const pagesDir = join(base, 'pages');
    mkdirSync(pagesDir, { recursive: true });
    const imgBuf = Buffer.alloc(6000, 1);
    writeFileSync(join(pagesDir, 'p1.png'), imgBuf);
    writeFileSync(join(pagesDir, 'p2.png'), imgBuf);

    const manifestPath = join(base, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify({
      items: [
        { id: 'doc1', pages: ['p1.png', 'p2.png'], format_ok: true, content_verified: false, retrieved: true },
        { id: 'plan', pages: ['p3.png'], format_ok: true, content_verified: false, retrieved: false },
      ],
    }));

    const script = join(process.cwd(), 'scripts', 'page-qa.mjs');
    // 缺 p3.png -> 必须报错并列出 missing_pages
    const rMiss = spawnSync(process.execPath, [script, pagesDir, 'scan', '--manifest', manifestPath], { encoding: 'utf8' });
    assert.equal(rMiss.status, 2);
    const jMiss = JSON.parse(rMiss.stdout.trim());
    assert.deepEqual(jMiss.missing_pages, ['p3.png']);
    assert.equal(jMiss.format_ok, true);
    assert.equal(jMiss.content_verified, false);
    assert.equal(jMiss.retrieved, false);

    // 补齐 p3.png 并 approve 全部
    writeFileSync(join(pagesDir, 'p3.png'), imgBuf);
    const rOk = spawnSync(process.execPath, [script, pagesDir, 'scan', '--manifest', manifestPath], { encoding: 'utf8' });
    assert.equal(rOk.status, 0);
    const jOk = JSON.parse(rOk.stdout.trim());
    assert.equal(jOk.pending.length, 3);

    const rApp = spawnSync(process.execPath, [script, pagesDir, 'approve', '--scan', jOk.scan_id, '--all-pending'], { encoding: 'utf8' });
    assert.equal(rApp.status, 0);

    // 只改动 p2.png -> 再次 scan 仅 p2.png 出现在 pending
    writeFileSync(join(pagesDir, 'p2.png'), Buffer.alloc(6500, 2));
    const rInc = spawnSync(process.execPath, [script, pagesDir, 'scan', '--manifest', manifestPath], { encoding: 'utf8' });
    assert.equal(rInc.status, 0);
    const jInc = JSON.parse(rInc.stdout.trim());
    assert.deepEqual(jInc.pending.map((p) => p.file), ['p2.png']);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});

test('M4-03) relay-brief usageReport 分项统计主会话/压缩/子代理/额外调用并保留 null，拒重复会话', async () => {
  const base = mkdtempSync(join(tmpdir(), 'relay-m4-usage-'));
  try {
    const mainDir = join(base, 'main');
    const subDir = join(base, 'sub1');
    mkdirSync(mainDir); mkdirSync(subDir);
    const mainFull = join(mainDir, 'transcript_full.jsonl');
    const mainCompact = join(mainDir, 'transcript.jsonl');
    const subFile = join(subDir, 'transcript_full.jsonl');

    writeFileSync(mainFull, [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 100, cache_read_tokens: 200, output_tokens: 50 }),
      JSON.stringify({ step_index: 2, type: 'CHECKPOINT', input_tokens: 500, cache_read_tokens: 0, output_tokens: 80 }),
    ].join('\n'));
    writeFileSync(mainCompact, JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 100, cache_read_tokens: 200, output_tokens: 50 }));
    writeFileSync(subFile, JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 40, cache_read_tokens: 60, output_tokens: 20 }));

    const rep = await usageReport({
      main: { file: mainFull },
      subagents: [{ label: 'qa', file: subFile }],
      extra: [{ source: 't3', calls: 1, input: null, cache: null, output: null, quota: null }],
    });
    assert.equal(rep.main.input, 100);
    assert.equal(rep.compaction.input, 500);
    assert.equal(rep.subagents[0].input, 40);
    assert.equal(rep.total.input, 640);
    assert.equal(rep.total.incomplete, true);
    assert.equal(rep.geminiAppQuota, null);
    assert.equal(rep.quotaSavingsPercent, null);

    // 同一会话同时传入 compact 和 full 必须拒绝
    await assert.rejects(() => usageReport({
      main: { file: mainFull },
      subagents: [{ label: 'dup', file: mainCompact }],
    }), /duplicate_session_transcript/);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});

test('M4-04) relay-t3 可选桥接：去重、离线留队、重启回查、无发窗权限、禁用时独立运行', async () => {
  const base = mkdtempSync(join(tmpdir(), 'relay-m4-t3-'));
  try {
    const dbPath = join(base, 'j_t3.watch.sqlite');
    let now = 1000;
    const j = journal(dbPath, 'j_t3', { clock: () => now });
    try {
      j.claim('r1', 2, 'o1');
      const s0 = { ok: 0, files: 0, receipts: 0, failed: 0, onlyLast: false, writing: false, valid: true, marks: [], changed: false };
      j.sample('o1', j.read().rev, s0);
      j.signal('sent', 'r1');
      for (let i = 0; i < 6; i++) { now += 45000; j.sample('o1', j.read().rev, s0); }
      now += 40000;
      j.sample('o1', j.read().rev, s0); // check_stall 入队
    } finally { j.close(); }

    // 禁用/无 runner 时仅只读报告，不丢事件
    const disabled = await drainOutbox({ dbPath, jobId: 'j_t3', runner: null });
    assert.equal(disabled.status, 'disabled');
    assert.equal(disabled.pending, 1);
    assert.equal(disabled.uiAuthority, false);

    // 模拟 T3 离线失败 -> 保留未 ack
    const offline = await drainOutbox({ dbPath, jobId: 'j_t3', runner: async () => false });
    assert.equal(offline.ok, false);
    assert.equal(offline.status, 'deferred_offline');
    assert.equal(offline.deferred, 1);

    // 恢复在线 -> 投递脱敏信封并 ack
    const received = [];
    const online = await drainOutbox({
      dbPath, jobId: 'j_t3',
      runner: async (notice) => { received.push(notice); return true; },
    });
    assert.equal(online.ok, true);
    assert.equal(online.sent, 1);
    assert.equal(received[0].schema, 'relay.notice.v1');
    assert.equal(received[0].kind, 'check_stall');

    // 再次 drain 不重复投递
    const again = await drainOutbox({ dbPath, jobId: 'j_t3', runner: async () => { throw new Error('should_not_call'); } });
    assert.equal(again.sent, 0);

    // 重启后回查 SQLite 状态，严禁重放 UI
    const rec = reconcileAfterRestart({ dbPath, jobId: 'j_t3' });
    assert.equal(rec.replayUiAllowed, false);
    assert.equal(rec.uiAuthority, false);
    assert.equal(rec.watchState, 'check_stall');

    // sanitizeT3Notice 剔除任何多余敏感字段
    const clean = sanitizeT3Notice({ ...received[0], prompt: 'SECRET', content: 'BODY' });
    assert.equal('prompt' in clean, false);
    assert.equal('content' in clean, false);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});
