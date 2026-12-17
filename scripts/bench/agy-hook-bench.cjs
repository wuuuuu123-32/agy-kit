// Synthetic benchmark and behavioral verification for token-guard v2.1+.
// Runs strictly in os.tmpdir() and cleans up all temporary files on exit.
'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance: perf } = require('node:perf_hooks');

function printHelp() {
  console.log(
    [
      'Usage: node agy-hook-bench.cjs [--hook <path>]',
      '',
      '  --hook  Path to token-guard hook.mjs (default: ~/.gemini/config/plugins/token-guard/scripts/hook.mjs, fallback repo plugin)',
    ].join('\n'),
  );
}

let hookArg = '';
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '-h' || a === '--help') {
    printHelp();
    process.exit(0);
  }
  if (a === '--hook') {
    hookArg = argv[++i] || '';
    continue;
  }
  if (a.startsWith('--hook=')) {
    hookArg = a.slice(7);
  }
}

const installedHook = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'token-guard', 'scripts', 'hook.mjs');
const repoHook = path.resolve(__dirname, '../../plugins/token-guard/scripts/hook.mjs');
const hookPath = hookArg ? path.resolve(hookArg) : fs.existsSync(installedHook) ? installedHook : repoHook;

if (!fs.existsSync(hookPath)) {
  console.error(`Error: hook.mjs not found at ${hookPath}`);
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-hook-bench-'));

try {
  const run = (obj) =>
    JSON.parse(
      execFileSync(process.execPath, [hookPath], {
        input: JSON.stringify(obj),
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, PLUGIN_DATA: tmp },
      }),
    );

  // 1) Threshold sequence verification
  const p = path.join(tmp, 'synthetic.jsonl');
  const inv = {
    hookEventName: 'PreInvocation',
    invocationNum: 0,
    transcriptPath: p,
    artifactDirectoryPath: tmp,
    conversationId: 'fixture',
  };
  const add = (n, logPath = p, createdAt = new Date().toISOString()) =>
    fs.appendFileSync(
      logPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        input_tokens: 1000,
        cache_read_tokens: n - 1000,
        created_at: createdAt,
      }) + '\n',
      'utf8',
    );

  add(110000);
  const seq = [110000, 125000, 165000, 225000, 235000, 55000, 125000];
  const thresholdHits = [];
  for (const n of seq) {
    add(n);
    thresholdHits.push(Boolean(run(inv).injectSteps));
  }
  assert.deepEqual(thresholdHits, [false, true, true, true, false, false, true], 'threshold trigger sequence mismatch');

  // 2) PreToolUse compatibility check: must allow without overwrite
  const cmd = (c) => ({
    hookEventName: 'PreToolUse',
    toolCall: { name: 'run_command', args: { CommandLine: c } },
  });
  const preToolGit = run(cmd('git status'));
  assert.equal(preToolGit.decision, 'allow', 'PreToolUse must allow');
  assert.equal(preToolGit.overwrite, undefined, 'PreToolUse must not rewrite CommandLine');

  // 3) Idle-gap alert verification (>=120K context & >=10m idle)
  const idlePath = path.join(tmp, 'idle.jsonl');
  const idleInv = {
    hookEventName: 'PreInvocation',
    invocationNum: 0,
    transcriptPath: idlePath,
    artifactDirectoryPath: tmp,
    conversationId: 'idle-fixture',
  };
  add(125000, idlePath, new Date().toISOString());
  assert.ok(run(idleInv).injectSteps, 'initial 120K alert expected');
  const oldTs = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  add(135000, idlePath, oldTs);
  const idleOut = run(idleInv);
  assert.ok(idleOut.injectSteps, 'idle-gap alert expected');
  assert.match(idleOut.injectSteps[0].systemMessage.metadata.user_markdown, /静默较久/);
  assert.deepEqual(run(idleInv), {}, 'duplicate idle-gap alert must be suppressed');

  // 4) Micro-benchmark (22 iterations, discard warm-up index 0)
  const stat = (a) => {
    const s = a.slice().sort((x, y) => x - y);
    return { p50_ms: +s[10].toFixed(2), p95_ms: +s[19].toFixed(2) };
  };
  const cases = {
    pass: cmd('git status'),
    skip: { ...inv, invocationNum: 1 },
    increment: inv,
  };
  const timings = {};
  for (const [k, v] of Object.entries(cases)) {
    const arr = [];
    for (let j = 0; j < 22; j++) {
      if (k === 'increment') add(10000);
      const t = perf.now();
      run(v);
      if (j > 0) arr.push(perf.now() - t);
    }
    timings[k] = stat(arr);
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        hookPath,
        thresholdSeq: seq,
        thresholdHits,
        idleAlertVerified: true,
        timings,
      },
      null,
      2,
    ),
  );
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
