// Offline local AGY token & cache audit (Node 24+, read-only, UTC+8).
// Never executes commands from transcripts.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TZ_OFFSET_MS = 8 * 3600 * 1000;
const dayStr = (ms) => new Date(ms + TZ_OFFSET_MS).toISOString().slice(0, 10);
const parseDay = (s) => Date.parse(`${s}T00:00:00+08:00`);
const parseTime = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(s) ? parseDay(s) : Date.parse(s));

function printHelp() {
  console.log(
    [
      'Usage: node agy-audit.cjs [from] [until] [--since <YYYY-MM-DD|ISO>]',
      '',
      '  from     Start date inclusive in UTC+8 (default: 7 days ago)',
      '  until    End date exclusive in UTC+8 (default: tomorrow)',
      '  --since  Cutoff timestamp for "post" summary (default: installed hook.mjs mtime, else from)',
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
const from = pos[0] || dayStr(nowMs - 7 * 86400000);
const until = pos[1] || dayStr(nowMs + 86400000);
const min = parseDay(from);
const max = parseDay(until);
if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
  console.error(`Error: invalid date range [${from}, ${until})`);
  process.exit(1);
}

const home = os.homedir();
const root = path.join(home, '.gemini', 'antigravity');
const brainDir = path.join(root, 'brain');
if (!fs.existsSync(brainDir)) {
  console.error(`Error: brain directory not found: ${brainDir}`);
  process.exit(1);
}

const defaultHook = path.join(home, '.gemini', 'config', 'plugins', 'token-guard', 'scripts', 'hook.mjs');
let cut = min;
if (sinceArg) {
  cut = parseTime(sinceArg);
  if (!Number.isFinite(cut)) {
    console.error(`Error: invalid --since value: ${sinceArg}`);
    process.exit(1);
  }
} else if (fs.existsSync(defaultHook)) {
  cut = fs.statSync(defaultHook).mtimeMs;
}

const tr = fs
  .readdirSync(brainDir)
  .map((s) => path.join(brainDir, s, '.system_generated', 'logs', 'transcript_full.jsonl'))
  .filter((p) => fs.existsSync(p));

let bad = 0;
const rows = (p) =>
  fs
    .readFileSync(p, 'utf8')
    .trim()
    .split('\n')
    .flatMap((l) => {
      if (!l.trim()) return [];
      try {
        return [JSON.parse(l)];
      } catch {
        bad++;
        return [];
      }
    });

const sum = (a, f) => a.reduce((s, x) => s + f(x), 0);
const pct = (a, p) => (a.length ? a.slice().sort((x, y) => x - y)[Math.ceil(a.length * p) - 1] : 0);
const stats = (a) => ({
  n: a.length,
  total: sum(a, (x) => x),
  p50: pct(a, 0.5),
  p95: pct(a, 0.95),
  max: pct(a, 1),
});
const count = (a, f) => a.filter(f).length;

const UNSAFE_SHELL_CHARS = /[;|&><$`\r\n]/;
const READONLY_DEV_PATTERNS = [
  /^git\s+(?:(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?)(?:status|diff|log|show)(?:\s|$)/,
  /^git\s+(?:(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?)branch(?:\s+(?:--list|--show-current|--merged|--no-merged|-[arv]+))*\s*$/,
  /^(?:pytest|ruff\s+check|tsc\s+--noEmit|eslint|cargo\s+(?:check|test|clippy))(?:\s|$)/,
  /^gh\s+(?:pr|issue|run)\s+(?:list|view|status|checks|diff)(?:\s|$)/,
];
const DISALLOWED_WRITE_FLAGS =
  /(?:^|\s)(?:--fix(?:-dry-run)?|--add-noqa|--output(?:-file)?(?:=|\s)|--write|--update-snapshots|--snapshot-update|--junitxml(?:=|\s)|--cache|--init|--watch|--web|--tsBuildInfoFile(?:=|\s)|-(?:o|w|d|D|m|M|f)(?:\s|$))/i;

const sessions = tr.map((p) =>
  rows(p).filter((x) => {
    const t = Date.parse(x.created_at);
    return t >= min && t < max;
  }),
);

function summary(s) {
  const a = s.flat();
  const ctx = (x) => (+x.input_tokens || 0) + (+x.cache_read_tokens || 0);
  const nocache = (x) => !+x.cache_read_tokens;
  const r = a.filter((x) => x.type === 'PLANNER_RESPONSE' && ctx(x) > 0);
  const tc = a.filter((x) => x.type === 'PLANNER_RESPONSE').flatMap((x) => x.tool_calls || []);
  const cmd = tc.filter((x) => x.name === 'run_command').map((x) => String(x.args?.CommandLine || '').trim());

  const gaps = {};
  const same = [];
  const changed = [];
  const outputs = {};
  let drops = 0;
  let multi = 0;

  for (const group of s) {
    let last = null;
    for (let i = 0; i < group.length; i++) {
      const x = group[i];
      if (x.type !== 'PLANNER_RESPONSE') continue;
      if (ctx(x) > 0) {
        if (ctx(x) >= 100000 && nocache(x)) {
          const dt = last ? (Date.parse(x.created_at) - Date.parse(last.created_at)) / 1000 : 0;
          const k = !last ? 'first' : dt < 0 ? 'order' : dt >= 120 ? 'gap120' : last.model === x.model ? 'same' : 'changed';
          (gaps[k] ??= []).push(ctx(x));
        }
        if (last && ctx(last) >= 100000 && ctx(x) < ctx(last) * 0.55 && ctx(x) < 100000) drops++;
        if (
          last &&
          ctx(x) >= 100000 &&
          Date.parse(x.created_at) - Date.parse(last.created_at) < 120000 &&
          Date.parse(x.created_at) >= Date.parse(last.created_at)
        ) {
          (x.model === last.model ? same : changed).push(x);
        }
        last = x;
      }
      const calls = x.tool_calls || [];
      if (calls.length > 1) multi++;
      const y = group[i + 1];
      if (calls.length === 1 && y?.type === 'GENERIC' && y.step_index === x.step_index + 1 && typeof y.content === 'string') {
        let key = calls[0].name;
        if (
          ![
            'run_command',
            'read_file',
            'edit_file',
            'write_file',
            'run_workflow',
            'search_web',
            'call_mcp_tool',
            'update_focus',
            'update_steps',
          ].includes(key)
        ) {
          key = 'other';
        }
        (outputs[key] ??= []).push(y.content.length);
      }
    }
  }

  const largeCtx = r.filter((x) => ctx(x) >= 100000);
  const explicit = cmd.filter((x) => /^rtk(?:\s|$)/i.test(x));
  const possible = cmd.filter(
    (x) => !UNSAFE_SHELL_CHARS.test(x) && !DISALLOWED_WRITE_FLAGS.test(x) && READONLY_DEV_PATTERNS.some((re) => re.test(x)),
  );

  return {
    coldBreakdown: Object.fromEntries(Object.entries(gaps).map(([k, v]) => [k, stats(v)])),
    highSessions: s
      .map((g) => count(g, (x) => x.type === 'PLANNER_RESPONSE' && ctx(x) >= 220000))
      .filter(Boolean)
      .sort((x, y) => y - x),
    sessions: count(s, (x) => x.length),
    user: count(a, (x) => x.type === 'USER_INPUT'),
    responses: count(a, (x) => x.type === 'PLANNER_RESPONSE'),
    measured: r.length,
    tools: tc.length,
    commands: cmd.length,
    explicit: explicit.length,
    possible: possible.length,
    flags: Object.fromEntries(
      ['Get-Content', 'Select-String', 'Get-ChildItem', 'Start-Sleep', 'rtk'].map((k) => [
        k,
        count(cmd, (x) => new RegExp(`\\b${k}\\b`, 'i').test(x)),
      ]),
    ),
    complex: count(cmd, (x) => UNSAFE_SHELL_CHARS.test(x)),
    fileHead: count(cmd, (x) =>
      /^(get-content|gc|cat|type|select-string|sls|rg|get-childitem|gci|ls|dir|test-path|get-item|resolve-path|get-location|pwd|findstr)\b/i.test(
        x,
      ),
    ),
    multi,
    input: sum(r, (x) => +x.input_tokens || 0),
    cache: sum(r, (x) => +x.cache_read_tokens || 0),
    output: sum(r, (x) => +x.output_tokens || 0),
    ctx: stats(r.map(ctx)),
    above: [80000, 120000, 160000, 220000].map((n) => count(r, (x) => ctx(x) >= n)),
    drops,
    largeCold: count(largeCtx, nocache),
    large: largeCtx.length,
    coldNew: sum(largeCtx.filter(nocache), ctx),
    same: [same.length, count(same, nocache)],
    changed: [changed.length, count(changed, nocache)],
    outputs: Object.fromEntries(Object.entries(outputs).map(([k, v]) => [k, stats(v)])),
    maxSessionNew: Math.max(0, ...s.map((g) => sum(g.filter((x) => x.type === 'PLANNER_RESPONSE'), (x) => +x.input_tokens || 0))),
  };
}

console.log(
  JSON.stringify(
    {
      from,
      until,
      cut: new Date(cut).toISOString(),
      files: tr.length,
      bad,
      all: summary(sessions),
      post: summary(sessions.map((g) => g.filter((x) => Date.parse(x.created_at) >= cut))),
    },
    null,
    2,
  ),
);
