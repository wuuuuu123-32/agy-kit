// Offline local AGY speed audit (Node 24+, read-only, never executes logged commands).
// Note: relies on internal AGY SQLite steps.metadata field indices (1/6/8/32);
// after AGY client updates, verify qc.mismatch === 0 before trusting durations.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const TZ_OFFSET_MS = 8 * 3600 * 1000;
const dayStr = (ms) => new Date(ms + TZ_OFFSET_MS).toISOString().slice(0, 10);
const parseDay = (s) => Date.parse(`${s}T00:00:00+08:00`);
const parseTime = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(s) ? parseDay(s) : Date.parse(s));

function printHelp() {
  console.log(
    [
      'Usage: node agy-speed.cjs [start] [until] [--since <YYYY-MM-DD|ISO>]',
      '',
      '  start    Start date inclusive in UTC+8 (default: 7 days ago)',
      '  until    End date exclusive in UTC+8 (default: tomorrow)',
      '  --since  Cutoff timestamp for "recent" scope (default: max(start, now - 24h))',
    ].join('\n'),
  );
}

const pos = [];
let sinceArg = null;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '-h' || a === '--help') {
    printHelp();
    process.exit(0);
  }
  if (a === '--since') {
    sinceArg = argv[++i];
    if (!sinceArg) {
      console.error('Error: --since requires a value');
      process.exit(1);
    }
    continue;
  }
  if (a.startsWith('--since=')) {
    sinceArg = a.slice(8);
    continue;
  }
  pos.push(a);
}

const nowMs = Date.now();
const start = pos[0] || dayStr(nowMs - 7 * 86400000);
const until = pos[1] || dayStr(nowMs + 86400000);
const min = parseDay(start);
const max = parseDay(until);
if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
  console.error(`Error: invalid date range [${start}, ${until})`);
  process.exit(1);
}

let sinceMs = Math.max(min, nowMs - 86400000);
if (sinceArg) {
  sinceMs = parseTime(sinceArg);
  if (!Number.isFinite(sinceMs)) {
    console.error(`Error: invalid --since value: ${sinceArg}`);
    process.exit(1);
  }
}

const root = path.join(os.homedir(), '.gemini', 'antigravity');
const brainDir = path.join(root, 'brain');
if (!fs.existsSync(brainDir)) {
  console.error(`Error: brain directory not found: ${brainDir}`);
  process.exit(1);
}

function fields(b) {
  let i = 0;
  const arr = [];
  const v = () => {
    let a = 0;
    for (let j = 0; j < 10 && i < b.length; j++) {
      const z = b[i++];
      a += (z & 127) * 128 ** j;
      if (z < 128) return a;
    }
    throw Error('v');
  };
  while (i < b.length) {
    const h = v();
    const n = Math.floor(h / 8);
    const w = h % 8;
    if (!n) throw Error('key');
    if (w === 0) {
      arr.push([n, v()]);
      continue;
    }
    const l = w === 2 ? v() : w === 1 ? 8 : w === 5 ? 4 : -1;
    if (l < 0 || i + l > b.length) throw Error('length');
    arr.push([n, b.subarray(i, i + l)]);
    i += l;
  }
  return arr;
}

function times(b) {
  const o = {};
  for (const [n, x] of fields(b || [])) {
    if (x.length >= 6 && x.length <= 15 && x[0] === 8) {
      try {
        const a = fields(x);
        const sec = a[0][1];
        const ns = a[1]?.[1] || 0;
        if (sec > 1700000000 && sec < 1900000000 && ns >= 0 && ns < 1e9) {
          o[n] = sec * 1000 + ns / 1e6;
        }
      } catch {}
    }
  }
  return o;
}

const openDb = (p) => new DatabaseSync(`${pathToFileURL(p).href}?mode=ro&immutable=1`, { readOnly: true });
const qc = { logs: 0, skipped: 0, parse: 0, mismatch: 0, badTime: 0, noBatch: 0, overlap: 0 };
const steps = [];
const tasks = [];
const tools = [];
const batches = [];

const ceil = (a, p) => a[Math.ceil(p * a.length) - 1] ?? 0;
function stats(a) {
  a = a.slice().sort((x, y) => x - y);
  return {
    n: a.length,
    sum: Math.round(a.reduce((x, y) => x + y, 0)),
    p50: Math.round(ceil(a, 0.5)),
    p95: Math.round(ceil(a, 0.95)),
    max: Math.round(a.at(-1) ?? 0),
  };
}
const tbl = (a, key, fn = (x) => x.ms) =>
  Object.fromEntries(
    [...new Set(a.map(key))]
      .map((k) => [k, stats(a.filter((x) => key(x) === k).map(fn))])
      .sort((a, b) => b[1].sum - a[1].sum),
  );
function union(a) {
  let end = -Infinity;
  let t = 0;
  for (const [l, r] of a.slice().sort((a, b) => a[0] - b[0])) {
    t += Math.max(0, r - Math.max(l, end));
    end = Math.max(end, r);
  }
  return t;
}

const names = new Set(
  'run_command read_file update_focus run_workflow update_steps write_file edit_file search_web call_mcp_tool exit_plan_mode manage_task send_message invoke_subagent webview_browser enter_plan_mode manage_subagents search_marketplace ask_question schedule read_resource list_plugin_accounts'.split(
    ' ',
  ),
);

let sid = 0;
for (const key of fs.readdirSync(brainDir)) {
  const p = path.join(brainDir, key, '.system_generated', 'logs', 'transcript_full.jsonl');
  const f = path.join(root, 'conversations', `${key}.db`);
  if (!fs.existsSync(p)) continue;
  qc.logs++;
  sid++;
  if (!fs.existsSync(f) || (fs.existsSync(`${f}-wal`) && fs.statSync(`${f}-wal`).size)) {
    qc.skipped++;
    continue;
  }
  const db = openDb(f);
  const map = new Map();
  try {
    for (const r of db.prepare('select idx,step_type,metadata from steps').iterate()) {
      map.set(r.idx, { t: times(r.metadata), type: r.step_type });
    }
  } finally {
    db.close();
  }

  const seq = [];
  let task = null;
  for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      qc.parse++;
      continue;
    }
    const ts = Date.parse(e.created_at);
    if (ts < min || ts >= max) continue;
    const r = map.get(e.step_index);
    if (!r || Math.floor(r.t[1] / 1000) !== ts / 1000) {
      qc.mismatch++;
      continue;
    }
    const c = (e.tool_calls || []).map((v) => ({
      name: names.has(v.name) ? v.name : 'other',
      wait: v.name === 'run_command' ? Number(v.args?.WaitMsBeforeAsync) : 0,
    }));
    seq.push({
      i: e.step_index,
      k: r.type,
      t: r.t,
      c,
      at: r.t[1],
      end: r.t[8],
      model: String(e.model || '')
        .split('-')
        .slice(-2)
        .join('-'),
      tok: +e.output_tokens || 0,
      ctx: (+e.input_tokens || 0) + (+e.cache_read_tokens || 0),
      sid,
    });
  }

  for (const [i, x] of seq.entries()) {
    if (x.k === 14) {
      task = { sid, at: x.at, r: [], g: [], err: 0, ended: false };
      tasks.push(task);
      continue;
    }
    if (x.k === 17 && task) task.err++;
    if (x.k === 132 && x.end >= x.t[6] && x.t[6] >= x.at) {
      if (task) task.g.push([x.t[6], x.end]);
      continue;
    }
    if (x.k !== 15) continue;
    if (!(x.end >= x.t[6] && x.t[6] >= x.at)) {
      qc.badTime++;
      continue;
    }
    const calls = x.c.map((c) => c.name);
    const admin = calls.filter((n) => n === 'update_focus' || n === 'update_steps');
    const work = calls.filter((n) => !admin.includes(n));
    Object.assign(x, {
      ms: x.end - x.at,
      first: x.t[6] - x.at,
      rest: x.end - x.t[6],
      cat: !calls.length ? 'final' : !work.length ? 'adminOnly' : work.length > 1 ? 'multi' : work[0],
      admin: admin.length,
    });
    steps.push(x);
    if (task) {
      task.r.push(x);
      if (!calls.length) {
        task.ended = true;
        task.end = x.end;
        task = null;
      }
    }
    if (!calls.length) continue;
    const g = seq.slice(i + 1, i + 1 + calls.length);
    if (
      g.length !== calls.length ||
      !g.every((v, j) => v.i === x.i + j + 1 && v.k === 132 && v.end >= v.t[32] && v.t[32] >= v.t[6] && v.t[6] >= v.at)
    ) {
      qc.noBatch++;
      continue;
    }
    const l = Math.min(...g.map((v) => v.t[6]));
    const end = Math.max(...g.map((v) => v.end));
    if (l < x.end - 1) qc.overlap++;
    const b = {
      sid,
      at: x.at,
      ms: end - l,
      modelMs: x.ms,
      cat: x.cat,
      n: g.length,
      range: g.map((v) => [v.t[6], v.end]),
      exec: g.map((v) => [v.t[32], v.end]),
    };
    x.batchMs = b.ms;
    batches.push(b);
    for (const [j, v] of g.entries()) {
      tools.push({ at: x.at, sid, name: calls[j], ms: v.end - v.t[32], wait: x.c[j].wait, solo: g.length === 1 });
    }
  }
}

for (const a of tasks.filter((a) => a.ended)) {
  let r = a.r.map((x) => [x.at, x.end]);
  a.ms = a.end - a.at;
  a.pending = a.g.some(([s, e]) => e > a.end + 1 || s < a.at) || a.r.some((y) => y.at < a.at || y.end > a.end + 1);
  const clamp = (v) => v.map(([s, e]) => [Math.max(s, a.at), Math.min(e, a.end)]).filter(([s, e]) => e >= s);
  r = clamp(r);
  a.g = clamp(a.g);
  a.model = union(r);
  a.tool = union(a.g);
  a.idle = a.ms - union([...r, ...a.g]);
  a.overlap = a.model + a.tool + a.idle - a.ms;
  a.toolOnly = a.tool - a.overlap;
  a.modelOnly = a.model - a.overlap;
  a.clean = a.ms > 0 && a.idle >= -1 && !a.err && a.idle <= 30000 && a.ms <= 3600000;
}

function scope(after) {
  const filt = (a) => a.filter((x) => x.at >= after);
  const m = filt(steps);
  const u = filt(tools);
  const b = filt(batches);
  const t = filt(tasks);
  const z = t.filter((x) => x.clean);
  const d = t.filter((x) => x.ended);
  const timesFn = (a, k = 'ms') => stats(a.map((v) => v[k]));
  const c = u.filter((x) => x.name === 'run_command');
  const single = u.filter((x) => x.solo);
  const taskstat = (a) => ({
    total: timesFn(a),
    model: timesFn(a, 'model'),
    tool: timesFn(a, 'tool'),
    gap: timesFn(a, 'idle'),
    modelOnly: timesFn(a, 'modelOnly'),
    toolOnly: timesFn(a, 'toolOnly'),
    overlap: timesFn(a, 'overlap'),
    turns: stats(a.map((x) => x.r.length)),
  });
  const models = m.filter((x) => x.cat !== 'final');
  const pairs = d.flatMap((x) =>
    x.r.slice(1).filter((v, i) => v.cat === x.r[i].cat && ['run_command', 'read_file', 'run_workflow'].includes(v.cat)),
  );
  const multiD = d.filter((x) => x.r.length >= 5);
  const mc = b.filter((x) => x.cat === 'run_command');
  const fast = mc.filter((x) => x.ms <= 2000);
  const quickPairs = d.flatMap((a) =>
    a.r.slice(1).filter((x, j) => x.cat === 'run_command' && a.r[j].cat === 'run_command' && x.batchMs <= 2000 && a.r[j].batchMs <= 2000),
  );

  return {
    quickPairs: timesFn(quickPairs),
    quickPairTools: timesFn(quickPairs, 'batchMs'),
    strict: taskstat(d.filter((x) => x.r.length > 1 && !x.pending)),
    admin: timesFn(d.flatMap((a) => a.r.filter((x) => x.cat === 'adminOnly'))),
    repeat: tbl(pairs, (x) => x.cat),
    timeByGroup: taskstat(multiD),
    hasTool: taskstat(d.filter((x) => x.r.length > 1)),
    quickTerminal: { model: timesFn(fast, 'modelMs'), tools: timesFn(fast) },
    run_model: timesFn(mc, 'modelMs'),
    sessions: new Set(m.map((x) => x.sid)).size,
    model: timesFn(m),
    first: timesFn(m, 'first'),
    rest: timesFn(m, 'rest'),
    category: tbl(m, (x) => x.cat),
    byModel: tbl(m, (x) => x.model),
    adminMixed: m.filter((x) => x.admin && x.cat !== 'adminOnly').length,
    tokens: tbl(m, (x) => (x.tok < 250 ? 'a' : x.tok < 1000 ? 'b' : x.tok < 3000 ? 'c' : 'd')),
    tools: tbl(u, (x) => x.name),
    solo: tbl(single, (x) => x.name),
    terminal: tbl(c, (x) => String(x.wait)),
    nearWait: c.filter((x) => Math.abs(x.wait - x.ms) < 500).length,
    batches: timesFn(b),
    batchUnion: stats(b.map((x) => union(x.range))),
    exec: stats(b.map((x) => union(x.exec))),
    byBatch: tbl(b, (x) => x.cat),
    requested: t.length,
    ended: taskstat(d),
    clean: taskstat(z),
    consecutive: stats(
      z.map((x) => x.r.slice(1).filter((v, i) => v.cat === x.r[i].cat && ['run_command', 'read_file', 'run_workflow'].includes(v.cat)).length),
    ),
    long: taskstat(z.filter((x) => x.r.length >= 5)),
    recentErrors: d.filter((x) => x.err).length,
    firstByCtx: tbl(models, (x) => (x.ctx < 80000 ? 'small' : x.ctx < 160000 ? 'medium' : 'large'), (x) => x.first),
  };
}

console.log(
  JSON.stringify(
    {
      start,
      until,
      since: new Date(sinceMs).toISOString(),
      qc,
      all: scope(min),
      recent: scope(sinceMs),
    },
    null,
    2,
  ),
);
