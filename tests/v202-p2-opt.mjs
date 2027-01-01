import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { syncBuiltinESMExports } from 'node:module';

import {
  nextPollDelay,
  POLL_MIN_MS,
  POLL_IDLE_BASE_MS,
  POLL_MAX_IDLE_MS,
  scope as hostScope,
  serve as hostServe,
  status as hostStatus,
} from '../gemlatch-web/relay-host.mjs';
import { journal } from '../gemlatch-web/relay-journal.mjs';
import { openWorkDb, CURRENT_SCHEMA_VERSION } from '../scripts/work/db.mjs';
import { openStore, closeStore } from '../plugins/tandem-codex/scripts/bridge/store.mjs';
import { scanJobStats } from '../scripts/health/jobs.mjs';

const ACCT = 'a'.repeat(64);

test('P2-6 nextPollDelay 覆盖热活跃、静默退避、空闲退避与上限边界', () => {
  // 热活跃与有在途 tick 永远保持最小 1s 间隔
  assert.equal(nextPollDelay({ activeCount: 1, hot: true, idleMs: 0 }), POLL_MIN_MS);
  assert.equal(nextPollDelay({ activeCount: 3, hot: true, idleMs: 120000 }), POLL_MIN_MS);
  assert.equal(nextPollDelay({ activeCount: 0, hot: false, idleMs: 120000, hasPending: true }), POLL_MIN_MS);
  assert.equal(nextPollDelay({ activeCount: 1, hot: false, idleMs: 120000, hasPending: true }), POLL_MIN_MS);

  // 活跃但静默等待外部生成时温和退避，上限 3000ms（对齐心跳）
  assert.equal(nextPollDelay({ activeCount: 1, hot: false, idleMs: 0 }), POLL_MIN_MS);
  assert.equal(nextPollDelay({ activeCount: 1, hot: false, idleMs: 14999 }), POLL_MIN_MS);
  assert.equal(nextPollDelay({ activeCount: 1, hot: false, idleMs: 15000 }), 2000);
  assert.equal(nextPollDelay({ activeCount: 1, hot: false, idleMs: 59999 }), 2000);
  assert.equal(nextPollDelay({ activeCount: 1, hot: false, idleMs: 60000 }), POLL_MAX_IDLE_MS);
  assert.equal(nextPollDelay({ activeCount: 1, hot: false, idleMs: 999999 }), POLL_MAX_IDLE_MS);

  // 完全无活跃任务时温和退避，上限 3000ms
  assert.equal(nextPollDelay({ activeCount: 0, hot: false, idleMs: 0 }), POLL_IDLE_BASE_MS);
  assert.equal(nextPollDelay({ activeCount: 0, hot: false, idleMs: 29999 }), POLL_IDLE_BASE_MS);
  assert.equal(nextPollDelay({ activeCount: 0, hot: false, idleMs: 30000 }), 2500);
  assert.equal(nextPollDelay({ activeCount: 0, hot: false, idleMs: 89999 }), 2500);
  assert.equal(nextPollDelay({ activeCount: 0, hot: false, idleMs: 90000 }), POLL_MAX_IDLE_MS);
  assert.equal(nextPollDelay({ activeCount: 0, hot: false, idleMs: -500 }), POLL_IDLE_BASE_MS);
  assert.equal(nextPollDelay({ activeCount: 0, hot: false, idleMs: Number.NaN }), POLL_IDLE_BASE_MS);
});

test('P2-6 空闲宿主退避不掉心跳且支持信号立即退出', async (t) => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'relay-p2-poll-'));
  const jobs = join(dir, 'jobs');
  const root = join(dir, 'agy-desktop-p2poll');
  const work = join(dir, 'work');
  for (const d of [jobs, root, work]) fs.mkdirSync(d, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sc = hostScope(jobs, root, work, ACCT);
  const ac = new AbortController();
  const clock = t.mock.timers;
  clock.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const tStart = Date.now();
  let done = false;
  let ready = false;
  let run = null;
  try {
    syncBuiltinESMExports();
    run = hostServe(sc, { signal: ac.signal, onReady: () => { ready = true; } })
      .finally(() => { done = true; });
    // 推进 150 秒虚拟时间，检查宿主全程存活且未掉线
    for (let i = 0; i < 150; i++) {
      await new Promise((r) => setImmediate(r));
      if (done) break;
      clock.tick(1000);
    }
    assert.equal(ready, true);
    assert.equal(hostStatus(sc).host, 'live');
    assert.ok(Date.now() - tStart >= 150000);

    // 取消信号应立即结束，无需干等满 3000ms
    const beforeAbort = Date.now();
    ac.abort();
    await new Promise((r) => setImmediate(r));
    clock.tick(10);
    await new Promise((r) => setImmediate(r));
    await run;
    assert.equal(done, true);
    assert.ok(Date.now() - beforeAbort < 100);
    assert.equal(hostStatus(sc).host, 'offline');
  } finally {
    ac.abort();
    clock.reset();
    syncBuiltinESMExports();
  }
});

test('P2-7 四处核心 SQLite 索引就绪且查询计划命中索引（含旧库幂等补齐）', async (t) => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'p2-idx-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1) relay-host.sqlite 索引与查询计划
  const jobs = join(dir, 'jobs');
  const root = join(dir, 'agy-desktop-p2idx');
  const work = join(dir, 'work');
  for (const d of [jobs, root, work]) fs.mkdirSync(d, { recursive: true });
  const sc = hostScope(jobs, root, work, ACCT);
  const ac = new AbortController();
  const serving = hostServe(sc, { signal: ac.signal, onReady: () => ac.abort() });
  await serving;
  const hostDb = new DatabaseSync(sc.file, { readOnly: true });
  try {
    const names = hostDb.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);
    for (const expected of ['idx_jobs_phase_last_ok', 'idx_jobs_owner_phase', 'idx_jobs_history_job_at']) {
      assert.ok(names.includes(expected), `missing host index: ${expected}`);
    }
    const plan = hostDb.prepare(
      "EXPLAIN QUERY PLAN SELECT * FROM jobs WHERE phase IN ('queued','observing','lease_wait') ORDER BY last_ok ASC LIMIT 32",
    ).all().map((r) => r.detail).join(' | ');
    assert.match(plan, /idx_jobs_phase_last_ok/);
  } finally {
    hostDb.close();
  }

  // 2) relay-journal 索引
  const jrPath = join(dir, 'dr_20270101_000000_abcdef.watch.sqlite');
  const jr = journal(jrPath, 'dr_20270101_000000_abcdef');
  jr.close();
  const jrDb = new DatabaseSync(jrPath, { readOnly: true });
  try {
    const names = jrDb.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);
    assert.ok(names.includes('idx_window_events_round_at'));
    assert.ok(!names.includes('idx_outbox_pending'));
  } finally {
    jrDb.close();
  }

  // 3) tandem-codex bridge.sqlite 索引与查询计划
  const bridgeDir = join(dir, 'codex-bridge');
  const prevBridgeDir = process.env.AGY_CODEX_BRIDGE_DIR;
  process.env.AGY_CODEX_BRIDGE_DIR = bridgeDir;
  let bridgeDb = null;
  try {
    bridgeDb = openStore();
    const names = bridgeDb.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);
    for (const expected of ['idx_jobs_updated_purpose', 'idx_jobs_binding_created', 'idx_jobs_target_route_state']) {
      assert.ok(names.includes(expected), `missing bridge index: ${expected}`);
    }
    const statsPlan = bridgeDb.prepare(
      "EXPLAIN QUERY PLAN SELECT state, started_at, completed_at FROM jobs WHERE typeof(updated_at)='integer' AND updated_at BETWEEN 1 AND 2 AND purpose IN ('production','review','independent') AND COALESCE(test_run_id,'')=''",
    ).all().map((r) => r.detail).join(' | ');
    assert.match(statsPlan, /idx_jobs_updated_purpose/);

    const bindingPlan = bridgeDb.prepare(
      'EXPLAIN QUERY PLAN SELECT * FROM jobs WHERE binding_id = ? ORDER BY created_at DESC LIMIT 10',
    ).all('b1').map((r) => r.detail).join(' | ');
    assert.match(bindingPlan, /idx_jobs_binding_created/);

    const queuePlan = bridgeDb.prepare(
      "EXPLAIN QUERY PLAN SELECT COUNT(*) AS c FROM jobs WHERE target_thread_id = ? AND route = 'boundReview' AND state IN ('queued','submitting','running')",
    ).all('t1').map((r) => r.detail).join(' | ');
    assert.match(queuePlan, /idx_jobs_target_route_state/);
  } finally {
    closeStore();
    if (prevBridgeDir === undefined) delete process.env.AGY_CODEX_BRIDGE_DIR;
    else process.env.AGY_CODEX_BRIDGE_DIR = prevBridgeDir;
  }

  // 4) agy-work state.sqlite 新建与旧库原地幂等补齐索引（不改 schemaVersion）
  const workDbPath = join(dir, 'state.sqlite');
  const wdb = openWorkDb({ create: true, dbPath: workDbPath });
  wdb.exec('DROP INDEX idx_tasks_ws_branch_state; DROP INDEX idx_task_ops_task; DROP INDEX idx_task_job_refs_job;');
  wdb.close();

  const upgraded = openWorkDb({ create: true, dbPath: workDbPath });
  try {
    assert.equal(upgraded.schemaVersion, CURRENT_SCHEMA_VERSION);
    const names = upgraded.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);
    for (const expected of ['idx_tasks_ws_branch_state', 'idx_task_ops_task', 'idx_task_job_refs_job']) {
      assert.ok(names.includes(expected), `missing work index after reopen: ${expected}`);
    }
    const plan = upgraded.prepare(
      'EXPLAIN QUERY PLAN SELECT task_id, state, updated_at FROM tasks WHERE workspace_key=? AND is_git=? AND git_branch IS ?',
    ).all('ws', 1, 'main').map((r) => r.detail).join(' | ');
    assert.match(plan, /idx_tasks_ws_branch_state/);
  } finally {
    upgraded.close();
  }
});

test('P2-7 scanJobStats 忽略同名子目录但不误漏有效文件', (t) => {
  const home = fs.mkdtempSync(join(os.tmpdir(), 'p2-health-'));
  const jobsDir = join(home, 'jobs');
  const fakeSub = join(jobsDir, 'dr_20270101_000000_abcdef.json');
  fs.mkdirSync(fakeSub, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const now = Date.parse('2027-01-01T02:00:00Z');
  const validId = 'dr_20270101_010000_123456';
  fs.writeFileSync(join(jobsDir, `${validId}.json`), JSON.stringify({
    schema: 'agy.desktop.job.v2',
    backend: 'desktop',
    job_id: validId,
    status: 'verified',
    created_at: '2027-01-01T01:00:00Z',
    updated_at: '2027-01-01T01:01:00Z',
    duration_ms: 60000,
    units: [{ unit_id: 'u01', status: 'verified' }],
  }), 'utf8');

  const res = scanJobStats(home, home, now - 86400000, { AGY_JOBS_DIR: jobsDir }, now);
  assert.equal(res.stats.desktop.total, 1);
  assert.equal(res.stats.desktop.completed, 1);
  assert.equal(res.stats.skipped, 0);
});
