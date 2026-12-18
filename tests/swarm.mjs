import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { plan } from '../gemlatch-web/plan-swarm.mjs';

// 1) plan-swarm.mjs manifest & read-only guardrails
const a = { id: 'a', prompt: '核对甲', template: 'recon', context_files: ['docs/a.md'] };
const b = { id: 'b', prompt: '核对乙', exclusive_group: 'group', context_files: ['docs\\b.md'] };
const c = { id: 'c', prompt: '复核', depends_on: ['a', 'b'] };

assert.equal(plan([a, b]).max_parallel, 1);
const batch = plan([a, b, c], 2);
assert.equal(batch.max_parallel, 2);
assert.equal(batch.stop_on_error, true);
assert.equal(batch.tasks[0].template, 'recon');
assert.deepEqual(batch.tasks[0].context_files, ['docs/a.md']);
assert.equal(batch.tasks[1].template, 'review');
assert.equal(batch.tasks[1].exclusive_group, 'group');
assert.deepEqual(batch.tasks[2].depends_on, ['a', 'b']);
assert.ok(batch.tasks.every(t => t.access === 'read_only' && ['review', 'recon'].includes(t.template) && t.mode === 'new'));
assert.notEqual(plan([a]).batch_id, plan([a]).batch_id);

for (const tasks of [
  [],
  [a, a],
  [c, a, b],
  [{ ...a, depends_on: ['a'] }],
  [{ ...a, prompt: ' ' }],
  [{ ...a, access: 'write' }],
  [{ ...a, template: 'patch' }],
  [{ ...a, context_files: ['../secret.key'] }],
  [{ ...a, context_files: ['/abs/file.md'] }],
  [{ ...a, context_files: ['C:\\secret.txt'] }],
  [{ ...a, context_files: ['docs/a.md', 'docs/a.md'] }],
  [{ ...a, attach_any: true }],
  [{ ...a, acceptance: ['cmd'] }],
  [{ ...a, workspace: '..' }],
]) {
  assert.throws(() => plan(tasks));
}
for (const n of [0, 3, 8, NaN]) assert.throws(() => plan([a], n));

// 2) run-swarm.ps1 + runner.lock offline integration tests
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-swarm-'));
let server;
try {
  const pkgDir = path.join(tmpDir, 'pkg');
  const rtDir = path.join(pkgDir, '.runtime');
  const origRoot = path.join(tmpDir, 'orig-root');
  const workRoot = path.join(tmpDir, 'work-root');
  fs.mkdirSync(rtDir, { recursive: true });
  fs.mkdirSync(origRoot, { recursive: true });
  fs.mkdirSync(workRoot, { recursive: true });

  const keyFile = path.join(rtDir, 'secret.key');
  const allowlist = path.join(pkgDir, 'allowlist.toml');
  fs.writeFileSync(keyFile, 'dummy-key\n');
  fs.writeFileSync(allowlist, '# dummy\n');

  const stateFile = path.join(tmpDir, 'gw-state.json');
  const callsFile = path.join(tmpDir, 'gem-calls.jsonl');
  const writeState = st => fs.writeFileSync(stateFile, JSON.stringify(st));
  const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));

  writeState({ version: '0.7.2', tools: 14, delegate: true, root: origRoot });

  server = http.createServer((req, res) => {
    if (req.url === '/health') {
      const st = readState();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', version: st.version, tools: st.tools, delegate: st.delegate, root: st.root }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const batchDir = path.join(pkgDir, '.runtime', String(port), 'batches');
  fs.mkdirSync(batchDir, { recursive: true });

  const mockScript = path.join(pkgDir, 'mock-gemlatch.mjs');
  fs.writeFileSync(mockScript, `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + '\\n');
const statePath = ${JSON.stringify(stateFile)};
const getFlag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : ''; };
if (args[0] === 'workspace' && args[1] === 'set') {
  const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  st.root = args[2];
  fs.writeFileSync(statePath, JSON.stringify(st));
  process.exit(0);
}
if (args[0] === 'task' && args[1] === 'batch-status') {
  const bid = args[2];
  const f = path.join(${JSON.stringify(batchDir)}, bid + '.json');
  if (fs.existsSync(f)) {
    console.log(fs.readFileSync(f, 'utf8'));
    process.exit(0);
  }
  process.exit(1);
}
if (args[0] === 'delegate-batch') {
  const scenario = process.env.MOCK_SCENARIO || 'ok';
  const repPath = getFlag('--report-path');
  const batchFile = getFlag('--batch-file');
  const resumeId = getFlag('--resume');
  const maxP = Number(getFlag('--max-parallel') || '1');
  let manifest = null;
  if (batchFile) manifest = JSON.parse(fs.readFileSync(batchFile, 'utf8'));
  const bid = (manifest && manifest.batch_id) || resumeId || 'agy_mock';
  let rep, code = 0;
  if (scenario === 'ok' || scenario === 'resume_ok') {
    const tasks = (manifest && manifest.tasks) || [{ id: 'r1' }, { id: 'r2' }];
    rep = {
      batch_id: bid, status: 'completed', exit_code: 0, exit_reason: 'completed',
      total: tasks.length, succeeded: tasks.length, failed: 0, skipped: 0,
      max_parallel: maxP, duration_ms: 120,
      checkpoint_path: path.join(${JSON.stringify(batchDir)}, bid + '.json'),
      report_path: repPath,
      items: tasks.map((t, i) => ({
        id: t.id, task_id: 'task_mock_' + (i + 1), status: 'completed', exit_code: 0,
        exit_reason: 'completed', duration_ms: 60 + i * 10, target_id: 'T' + i,
        send_phase: 'sent', summary: 'FULL_SECRET_SUMMARY_TEXT_' + t.id,
        report_path: path.join(${JSON.stringify(tmpDir)}, t.id + '.json'),
        metrics: { mcp_tool_calls: 2 }
      })),
      metrics: { task_total_ms: 210, wall_total_ms: 120 }
    };
  } else if (scenario === 'stop_on_error') {
    code = 1;
    rep = {
      batch_id: bid, status: 'failed', exit_code: 1, exit_reason: 'task_failed',
      total: 3, succeeded: 1, failed: 1, skipped: 1, max_parallel: maxP, duration_ms: 90,
      items: [
        { id: 'a', task_id: 't1', status: 'completed', exit_code: 0, exit_reason: 'completed', duration_ms: 40, metrics: { mcp_tool_calls: 1 } },
        { id: 'b', task_id: 't2', status: 'failed', exit_code: 1, exit_reason: 'boom', duration_ms: 50, metrics: { mcp_tool_calls: 1 } },
        { id: 'c', task_id: '', status: 'skipped', exit_code: 125, exit_reason: 'upstream_failed', duration_ms: 0, metrics: { mcp_tool_calls: 0 } },
      ],
      metrics: { task_total_ms: 90, wall_total_ms: 90 }
    };
  } else if (scenario === 'needs_human') {
    code = 4;
    rep = {
      batch_id: bid, status: 'needs_human', exit_code: 4, exit_reason: 'needs_human',
      total: 2, succeeded: 0, failed: 1, skipped: 1, max_parallel: maxP, duration_ms: 30,
      items: [
        { id: 'a', task_id: 't1', status: 'needs_human', exit_code: 4, exit_reason: 'permission_card', duration_ms: 30, metrics: { mcp_tool_calls: 0 } },
        { id: 'b', task_id: '', status: 'skipped', exit_code: 125, exit_reason: 'aborted', duration_ms: 0, metrics: { mcp_tool_calls: 0 } },
      ],
      metrics: { task_total_ms: 30, wall_total_ms: 30 }
    };
  } else if (scenario === 'rate_limited') {
    code = 15;
    rep = {
      batch_id: bid, status: 'rate_limited', exit_code: 15, exit_reason: 'rate_limited',
      total: 2, succeeded: 0, failed: 1, skipped: 1, max_parallel: maxP, duration_ms: 30,
      items: [
        { id: 'a', task_id: 't1', status: 'failed', exit_code: 15, exit_reason: 'rate_limited', duration_ms: 30, metrics: { mcp_tool_calls: 0 } },
        { id: 'b', task_id: '', status: 'skipped', exit_code: 125, exit_reason: 'aborted', duration_ms: 0, metrics: { mcp_tool_calls: 0 } },
      ],
      metrics: { task_total_ms: 30, wall_total_ms: 30 }
    };
  }
  fs.writeFileSync(repPath, JSON.stringify(rep));
  console.log(JSON.stringify(rep));
  process.exit(code);
}
process.exit(2);
`);

  const mockCmd = path.join(pkgDir, 'gemlatch.cmd');
  fs.writeFileSync(mockCmd, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\nexit /b %ERRORLEVEL%\r\n`);

  const cfgFile = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    gemlatchExe: mockCmd,
    allowlist,
    keyFile,
    gatewayPort: port,
    cdpPort: 9222,
    proxyHost: '127.0.0.1',
    proxyPort: 7897,
    mention: 'Gemlatch',
    defaultRoot: workRoot,
  }));

  const manifestPath = path.join(tmpDir, 'batch.json');
  const planned = plan([
    { id: 'step1', prompt: 'UNIQUE_PROMPT_MARKER_ALPHA', template: 'recon', exclusive_group: 'g1', context_files: ['a.md'] },
    { id: 'step2', prompt: 'UNIQUE_PROMPT_MARKER_BETA', exclusive_group: 'g1' },
    { id: 'step3', prompt: 'UNIQUE_PROMPT_MARKER_GAMMA', depends_on: ['step1', 'step2'] },
  ], 2);
  fs.writeFileSync(manifestPath, JSON.stringify(planned, null, 2));

  const runPs = (file, psArgs, envExtra = {}) => new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...psArgs], {
      env: { ...process.env, ...envExtra },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', reject);
    child.on('close', code => {
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      let json = null;
      if (lines.length) {
        try { json = JSON.parse(lines[lines.length - 1]); } catch {}
      }
      resolve({ status: code, json, raw: stdout, err: stderr });
    });
  });

  const runSwarm = (psArgs, scenario = 'ok') => runPs(
    path.resolve('gemlatch-web/run-swarm.ps1'),
    ['-ConfigPath', cfgFile, '-SkipServiceEnsure', ...psArgs],
    { MOCK_SCENARIO: scenario }
  );

  // Case 1: 0.6.4 / tools=10 version mismatch guard
  writeState({ version: '0.6.4', tools: 10, delegate: true, root: origRoot });
  const rMismatch = await runSwarm(['-BatchFile', manifestPath]);
  assert.equal(rMismatch.status, 21, rMismatch.raw + rMismatch.err);
  assert.equal(rMismatch.json.status, 'gateway_version_mismatch');

  // Restore 0.7.2 gateway
  writeState({ version: '0.7.2', tools: 14, delegate: true, root: origRoot });

  // Case 2: runner.lock contention across BOTH run-swarm.ps1 and run-gemlatch.ps1
  const lockPath = path.join(rtDir, 'runner.lock');
  const locker = spawn('powershell.exe', [
    '-NoProfile', '-Command',
    "$f=[IO.File]::Open($env:LOCK_PATH,'OpenOrCreate','ReadWrite','None'); [Console]::Out.WriteLine('LOCKED'); [Console]::In.ReadLine() | Out-Null; $f.Dispose()",
  ], { env: { ...process.env, LOCK_PATH: lockPath } });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('lock helper timeout')), 5000);
    locker.stdout.on('data', chunk => {
      if (String(chunk).includes('LOCKED')) { clearTimeout(timer); resolve(); }
    });
    locker.once('exit', code => { clearTimeout(timer); reject(new Error('lock helper exited ' + code)); });
  });
  try {
    const rSwarmLocked = await runSwarm(['-BatchFile', manifestPath]);
    assert.equal(rSwarmLocked.status, 16);
    assert.equal(rSwarmLocked.json.status, 'runner_locked');

    const rSingleLocked = await runPs(
      path.resolve('gemlatch-web/run-gemlatch.ps1'),
      ['-ConfigPath', cfgFile, '-Prompt', 'test lock']
    );
    assert.equal(rSingleLocked.status, 16);
    assert.equal(rSingleLocked.json.status, 'runner_locked');
  } finally {
    locker.stdin.write('\n');
    await new Promise(resolve => locker.once('exit', resolve));
  }

  // Case 3: invalid manifest (write field & bad max_parallel)
  const badManifest = path.join(tmpDir, 'bad-batch.json');
  fs.writeFileSync(badManifest, JSON.stringify({
    batch_id: 'agy_bad', max_parallel: 4,
    tasks: [{ id: 'x', prompt: 'hi', access: 'write', template: 'review', mode: 'new' }],
  }));
  const rBadMan = await runSwarm(['-BatchFile', badManifest]);
  assert.equal(rBadMan.status, 10);
  assert.equal(rBadMan.json.status, 'invalid_manifest');

  // Case 4: normal dual-path batch + workspace switch & restore + redacted summary
  const rOk = await runSwarm(['-BatchFile', manifestPath], 'ok');
  assert.equal(rOk.status, 0, rOk.err);
  assert.equal(rOk.json.ok, true);
  assert.equal(rOk.json.status, 'completed');
  assert.equal(rOk.json.total, 3);
  assert.equal(rOk.json.succeeded, 3);
  assert.equal(rOk.json.max_parallel, 2);
  assert.equal(rOk.json.gateway_version, '0.7.2');
  assert.equal(rOk.json.gateway_tools, 14);
  assert.equal(readState().root, origRoot); // restored in finally!
  assert.ok(!JSON.stringify(rOk.json).includes('UNIQUE_PROMPT_MARKER'));
  assert.ok(!JSON.stringify(rOk.json).includes('FULL_SECRET_SUMMARY_TEXT'));
  assert.equal(rOk.json.items[0].summary_chars, 'FULL_SECRET_SUMMARY_TEXT_step1'.length);
  const summaryOnDisk = fs.readFileSync(rOk.json.summary_path, 'utf8');
  assert.ok(!summaryOnDisk.includes('UNIQUE_PROMPT_MARKER'));
  assert.ok(!summaryOnDisk.includes('FULL_SECRET_SUMMARY_TEXT'));

  // Case 5: stop_on_error (succeeded=1, failed=1, skipped=1)
  const rStop = await runSwarm(['-BatchFile', manifestPath, '-StopOnError'], 'stop_on_error');
  assert.equal(rStop.status, 1);
  assert.equal(rStop.json.ok, false);
  assert.equal(rStop.json.succeeded, 1);
  assert.equal(rStop.json.failed, 1);
  assert.equal(rStop.json.skipped, 1);

  // Case 6: needs_human (exit 4)
  const rHuman = await runSwarm(['-BatchFile', manifestPath], 'needs_human');
  assert.equal(rHuman.status, 4);
  assert.equal(rHuman.json.status, 'needs_human');

  // Case 7: rate_limited (exit 15)
  const rLimit = await runSwarm(['-BatchFile', manifestPath], 'rate_limited');
  assert.equal(rLimit.status, 15);
  assert.equal(rLimit.json.status, 'rate_limited');

  // Case 8: cancelled batch must NOT resume
  const cancelledId = 'agy_cancelled_batch_01';
  fs.writeFileSync(path.join(batchDir, cancelledId + '.json'), JSON.stringify({ batch_id: cancelledId, status: 'cancelled' }));
  const callsBeforeCancel = fs.readFileSync(callsFile, 'utf8').trim().split('\n').length;
  const rCancelResume = await runSwarm(['-Resume', cancelledId]);
  assert.equal(rCancelResume.status, 11);
  assert.equal(rCancelResume.json.status, 'batch_cancelled_no_resume');
  const callsAfterCancel = fs.readFileSync(callsFile, 'utf8').trim().split('\n').length;
  assert.equal(callsAfterCancel, callsBeforeCancel);

  // Case 9: failed batch CAN resume with --resume
  const failedId = 'agy_failed_batch_02';
  fs.writeFileSync(path.join(batchDir, failedId + '.json'), JSON.stringify({ batch_id: failedId, status: 'failed' }));
  const rResumeOk = await runSwarm(['-Resume', failedId], 'resume_ok');
  assert.equal(rResumeOk.status, 0);
  assert.equal(rResumeOk.json.ok, true);
  assert.equal(rResumeOk.json.batch_id, failedId);
  const allCalls = fs.readFileSync(callsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(allCalls.some(cargs => cargs[0] === 'delegate-batch' && cargs.includes('--resume') && cargs.includes(failedId)));
} finally {
  if (server) server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 });
}

console.log('PASS swarm manifest + run-swarm P3 offline suite (9 cases)');
