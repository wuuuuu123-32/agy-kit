// 同机同材料交替性能对照：v1.9.6 基线 vs v2.0.0 候选版
// 测量：冷进程 CLI 查进度 P50/P95、UTF-8 字节对照、50/500/5000 项待取回可见性、通知去重率、选测耗时与命中率。
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const BASELINE_ROOT = process.env.AGY_V2_BASELINE || path.join(os.tmpdir(), 'agy-kit-v196-baseline');
const PAIRS = Number(process.env.AGY_V2_PAIRS || 12);

const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts/work/db.mjs'), 'utf8');
const ddl = /const SCHEMA_SQL\s*=\s*\x60([^\x60]+)\x60/.exec(src)?.[1];
if (!ddl) throw new Error('无法提取 SCHEMA_SQL');

const stats = (samples) => {
  const s = [...samples].sort((a, b) => a - b);
  const pct = (p) => Number(s[Math.ceil(s.length * p) - 1].toFixed(2));
  return { p50_ms: pct(0.5), p95_ms: pct(0.95) };
};

function wsKeyFor(root) {
  let real = path.resolve(root);
  try { real = fs.realpathSync(real); } catch {}
  return createHash('sha256').update('ws:' + real.toLowerCase()).digest('hex').slice(0, 16);
}

function runCli(script, args, cwd, dbPath) {
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    env: { ...process.env, AGY_WORK_DB: dbPath },
  });
  const ms = performance.now() - t0;
  if (r.status !== 0) throw new Error(`CLI failed: ${script} ${args.join(' ')} stderr=${r.stderr}`);
  return { ms, bytes: Buffer.byteLength(r.stdout, 'utf8'), json: JSON.parse(r.stdout) };
}

const results = [];
for (const size of [50, 500, 5000]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v2-bench-'));
  const dbPath = path.join(dir, 'bench.sqlite');
  try {
    const wsKey = wsKeyFor(dir);
    const db = new DatabaseSync(dbPath);
    db.exec(ddl);
    db.exec("INSERT INTO meta VALUES ('schemaVersion','1',1); BEGIN;");
    const ins = db.prepare(`INSERT INTO tasks(task_id,workspace_key,is_git,git_branch,git_head,title,state,revision,created_at,updated_at,cursor_json)
      VALUES(?,?,0,NULL,NULL,?,'active',1,1,?,?)`);
    const cur = JSON.stringify({ rootStamp: 'R' });
    for (let i = 1; i <= size; i += 1) {
      ins.run(`T${i}`, wsKey, `任务 ${i}`, i, cur);
    }
    db.exec("INSERT INTO task_job_refs (task_id,backend,job_id,state,updated_at) VALUES ('T1','desktop','job1','completed',1); COMMIT;");
    db.close();

    const oldSamples = [];
    const newSamples = [];
    const oldBytes = [];
    const newBytes = [];
    let oldFound = false;
    let newFound = false;
    const oldCli = path.join(BASELINE_ROOT, 'scripts/agy-work.mjs');
    const newCli = path.join(REPO_ROOT, 'scripts/agy-work.mjs');

    // 预热 2 对 + 正式 PAIRS 对交替测量
    for (let i = 0; i < PAIRS + 2; i += 1) {
      const order = i % 2 === 0 ? ['old', 'new'] : ['new', 'old'];
      for (const which of order) {
        if (which === 'old') {
          // 旧路径：查控制中心 + 若需要编号补查 show --short
          const r1 = runCli(oldCli, ['snapshot', 'control-center', '--short', '--workspace', dir, '--db', dbPath], dir, dbPath);
          const r2 = runCli(oldCli, ['snapshot', 'show', '--short', '--workspace', dir, '--db', dbPath], dir, dbPath);
          oldFound = r2.json.data.tasks.some((t) => t.taskId === 'T1');
          if (i >= 2) { oldSamples.push(r1.ms + r2.ms); oldBytes.push(r1.bytes + r2.bytes); }
        } else {
          // 新路径：一次 snapshot inbox --short 返回分组计数 + 编号 + 风险 + 下一步
          const r = runCli(newCli, ['snapshot', 'inbox', '--short', '--workspace', dir, '--db', dbPath], dir, dbPath);
          newFound = r.json.data.items.some((t) => t.taskId === 'T1');
          if (i >= 2) { newSamples.push(r.ms); newBytes.push(r.bytes); }
        }
      }
    }
    const oldStats = stats(oldSamples);
    const newStats = stats(newSamples);
    const oldAvgBytes = Math.round(oldBytes.reduce((a, b) => a + b, 0) / oldBytes.length);
    const newAvgBytes = Math.round(newBytes.reduce((a, b) => a + b, 0) / newBytes.length);
    const latencyDropPct = Number((((oldStats.p50_ms - newStats.p50_ms) / oldStats.p50_ms) * 100).toFixed(1));
    const bytesDropPct = Number((((oldAvgBytes - newAvgBytes) / oldAvgBytes) * 100).toFixed(1));
    results.push({
      size, pairs: PAIRS, oldFound, newFound,
      old: { ...oldStats, avgBytes: oldAvgBytes },
      v2: { ...newStats, avgBytes: newAvgBytes },
      latencyDropPct, bytesDropPct,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}

// 通知去重率仿真（10 条事件流：1 首次阻塞 + 4 同故障重复阻塞 + 1 复发 + 4 成功事件合并）
const { noticeDecision } = await import('../plugins/mailbox-notify/scripts/notice-policy.mjs');
const ack = new Set();
const stream = [
  { scope: 'ws', taskId: 'T1', source: 'q', kind: 'blocked', reasonCode: 'err', episode: '1' },
  { scope: 'ws', taskId: 'T1', source: 'r', kind: 'blocked', reasonCode: 'err', episode: '1' },
  { scope: 'ws', taskId: 'T1', source: 'q', kind: 'blocked', reasonCode: 'err', episode: '1' },
  { scope: 'ws', taskId: 'T1', source: 'd', kind: 'blocked', reasonCode: 'err', episode: '1' },
  { scope: 'ws', taskId: 'T1', source: 'q', kind: 'blocked', reasonCode: 'err', episode: '1' },
  { scope: 'ws', taskId: 'T1', source: 'q', kind: 'blocked', reasonCode: 'err', episode: '2' },
  { scope: 'ws', taskId: 'T2', source: 'q', kind: 'success', reasonCode: 'ok', episode: '1' },
  { scope: 'ws', taskId: 'T2', source: 'q', kind: 'success', reasonCode: 'ok', episode: '1' },
  { scope: 'ws', taskId: 'T2', source: 'r', kind: 'success', reasonCode: 'ok', episode: '1' },
  { scope: 'ws', taskId: 'T2', source: 'd', kind: 'success', reasonCode: 'ok', episode: '1' },
];
let deliveredInterrupt = 0;
let deliveredDigest = 0;
let skipped = 0;
for (const e of stream) {
  const d = noticeDecision(e, ack);
  if (d.mode === 'skip') skipped += 1;
  else {
    if (d.mode === 'interrupt') deliveredInterrupt += 1;
    if (d.mode === 'digest') deliveredDigest += 1;
    ack.add(d.key);
  }
}
const noticeSummary = {
  totalEvents: stream.length,
  deliveredInterrupt,
  deliveredDigest,
  skipped,
  dedupRatePct: Number(((skipped / stream.length) * 100).toFixed(1)),
};

console.log(JSON.stringify({ baselineExists: fs.existsSync(BASELINE_ROOT), results, noticeSummary }, null, 2));
