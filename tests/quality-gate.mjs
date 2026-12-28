import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateStopPayload } from '../plugins/quality-gate/scripts/hook.mjs';
import {
  computeDependenciesDigest,
  computeTargetDigest,
  loadConversationState,
  markRunsNudged,
  markRunNudged,
  registerRequiredCheck,
  saveReceipt,
} from '../skills/autonomous-verify-loop/scripts/receipts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_CLI = path.resolve(__dirname, '../plugins/quality-gate/scripts/hook.mjs');
const VERIFY_CLI = path.resolve(__dirname, '../skills/autonomous-verify-loop/scripts/auto-verify.mjs');

test('损坏的登记表保留原样，禁止覆盖或假报清除，提醒可去重', t => {
  const receiptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-state-'));
  t.after(() => fs.rmSync(receiptDir, { recursive: true, force: true }));
  const conversationId = 'conv-invalid';
  const dir = path.join(receiptDir, conversationId);
  fs.mkdirSync(dir);
  const registry = path.join(dir, '_registry.json');
  fs.writeFileSync(registry, '{bad');
  const probe = () => evaluateStopPayload({ hookEventName: 'Stop', conversationId },
    makeDeps(receiptDir, { markMany: markRunsNudged }));
  assert.equal(probe().decision, 'continue');
  assert.deepEqual(probe(), {});
  for (const cmd of ['register', 'clear-task']) {
    const r = spawnSync(process.execPath, [VERIFY_CLI, cmd, '--conversation-id', conversationId,
      '--task', 'test', '--checker', 'study', '--target', dir, '--receipt-dir', receiptDir],
    { windowsHide: true, timeout: 10000, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.equal(r.stdout, '');
    assert.equal(fs.readFileSync(registry, 'utf8'), '{bad');
  }
});

test('一次 Stop 的多条提醒只写一批，保留验收要求', t => {
  const receiptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-many-'));
  t.after(() => fs.rmSync(receiptDir, { recursive: true, force: true }));
  const conversationId = 'conv-many';
  for (let i = 0; i < 12; i++) {
    registerRequiredCheck(conversationId, { taskId: 'T' + i, target: receiptDir, checker: 'study' }, { receiptDir });
  }
  let calls = 0;
  const probe = () => evaluateStopPayload({ hookEventName: 'Stop', conversationId },
    makeDeps(receiptDir, { markMany: (...args) => { calls++; markRunsNudged(...args); } }));
  assert.equal(probe().decision, 'continue');
  assert.deepEqual(probe(), {});
  assert.equal(calls, 1);
  const state = loadConversationState(conversationId, { receiptDir });
  assert.equal(state.nudgedRunIds.size, 12);
  assert.equal(state.requiredChecks.length, 12);
});

test('含中文和空格的安装路径，BOM、损坏模块与只观察模式', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), '验收 路径-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rdir = path.join(root, 'receipts');
  const env = { ...process.env, AGY_VERIFY_RECEIPT_DIR: rdir, AGY_QUALITY_GATE_MODE: 'enforce', AGY_QUALITY_GATE_DISABLE: '0' };
  const cli = path.join(root, 'auto-verify.mjs');
  const hook = path.join(root, 'hook.mjs');
  const mod = path.join(root, 'receipts.mjs');
  fs.copyFileSync(VERIFY_CLI, cli);
  fs.copyFileSync(HOOK_CLI, hook);
  fs.copyFileSync(path.join(path.dirname(VERIFY_CLI), 'receipts.mjs'), mod);
  const input = '\uFEFF' + JSON.stringify({ hookEventName: 'Stop', conversationId: 'conv-path' });
  function run(file, args, extra = {}) {
    const r = spawnSync(process.execPath, [file, ...args], { input, windowsHide: true, encoding: 'utf8', timeout: 10000,
      env: { ...env, AGY_VERIFY_RECEIPTS_MODULE: mod, ...extra } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  }
  assert.equal(run(cli, ['register', '--conversation-id', 'conv-path', '--checker', 'study', '--target', root]).ok, true);
  assert.deepEqual(run(hook, [], { AGY_QUALITY_GATE_MODE: 'observe' }), {});
  assert.equal(run(hook, []).decision, 'continue');
  assert.deepEqual(run(hook, []), {});
  fs.writeFileSync(mod, 'throw Error("fixture");');
  assert.deepEqual(run(hook, []), {});
});

test('验后删除依赖和产物均需复核，同一异常不重复打扰', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qg-missing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rdir = path.join(root, 'receipts');
  const target = path.join(root, 'out.txt'), dep = path.join(root, 'dep.txt');
  for (const name of [target, dep]) fs.writeFileSync(name, 'ok');
  const conversationId = 'conv-missing';
  const probe = () => evaluateStopPayload({ hookEventName: 'Stop', conversationId }, makeDeps(rdir));
  saveReceipt({ conversationId, checker: 'study', target, policyDigest: 'p', status: 'passed', exitCode: 0,
    inputDigest: computeTargetDigest(target).digest, dependencyFiles: [dep],
    dependencyDigest: computeDependenciesDigest([dep]).digest }, { receiptDir: rdir });
  assert.deepEqual(probe(), {});
  fs.unlinkSync(dep);
  assert.match(probe().reason, /依赖缺失/);
  assert.deepEqual(probe(), {});
  fs.unlinkSync(target);
  assert.match(probe().reason, /产物缺失/);
  assert.deepEqual(probe(), {});
});

function makeDeps(receiptDir, extra = {}) {
  return {
    receiptDir,
    loadState: loadConversationState,
    computeDigest: computeTargetDigest,
    computeDepsDigest: computeDependenciesDigest,
    markNudged: markRunNudged,
    ...extra,
  };
}

test('T05, T10, T11: fake log text & dirty/other-user Git workspace NEVER trigger Hook', () => {
  const rdir = fs.mkdtempSync(path.join(os.tmpdir(), 'qg-t05-'));
  try {
    const out = evaluateStopPayload({
      hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false,
      conversationId: 'conv-t05',
      lastUserInput: 'auto-verify.mjs Command exited with code 1 "passed": false git dirty other user edit',
    }, makeDeps(rdir));
    assert.deepEqual(out, {});
  } finally { fs.rmSync(rdir, { recursive: true, force: true }); }
});

test('T01, T02 & V201: weak pass (different policyDigest) NEVER clears strict manifest failure on same target', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qg-v201-'));
  const rdir = path.join(root, 'receipts');
  const dirA = path.join(root, 'packA');
  fs.mkdirSync(dirA);
  fs.writeFileSync(path.join(dirA, '2-讲义.md'), 'content');
  try {
    saveReceipt({
      conversationId: 'conv-v201', checker: 'study', target: dirA, policyDigest: 'sha256:strict_manifest',
      inputDigest: computeTargetDigest(dirA).digest, exitCode: 1, status: 'failed',
      hardFailures: [{ code: 'manifest_completeness', message: 'missing D2' }],
    }, { receiptDir: rdir });

    saveReceipt({
      conversationId: 'conv-v201', checker: 'study', target: dirA, policyDigest: 'sha256:weak_no_manifest',
      inputDigest: computeTargetDigest(dirA).digest, exitCode: 0, status: 'passed', hardFailures: [],
    }, { receiptDir: rdir });

    const out = evaluateStopPayload({
      hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false, conversationId: 'conv-v201',
    }, makeDeps(rdir));
    assert.equal(out.decision, 'continue');
    assert.match(out.reason, /manifest_completeness/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('V202: registered requiredCheck with zero receipts is caught as unverified', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qg-v202-'));
  const rdir = path.join(root, 'receipts');
  const pack = path.join(root, 'pack');
  fs.mkdirSync(pack);
  try {
    registerRequiredCheck('conv-v202', { taskId: 'task-1', checker: 'study', target: pack }, { receiptDir: rdir });
    const out = evaluateStopPayload({
      hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false, conversationId: 'conv-v202',
    }, makeDeps(rdir));
    assert.equal(out.decision, 'continue');
    assert.match(out.reason, /已登记但尚未验证/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('T03, T04 & V204: post-verification target edit (PowerShell) OR external dependency change invalidates receipt', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qg-v204-'));
  const rdir = path.join(root, 'receipts');
  const pack = path.join(root, 'pack');
  const dep = path.join(root, 'manifest.json');
  fs.mkdirSync(pack);
  const f = path.join(pack, '2-讲义.md');
  fs.writeFileSync(f, 'v1 clean');
  fs.writeFileSync(dep, '{"v":1}');
  try {
    saveReceipt({
      conversationId: 'conv-v204', checker: 'study', target: pack, policyDigest: 'p1',
      inputDigest: computeTargetDigest(pack).digest,
      dependencyFiles: [dep], dependencyDigest: computeDependenciesDigest([dep]).digest,
      exitCode: 0, status: 'passed', hardFailures: [],
    }, { receiptDir: rdir });

    assert.deepEqual(evaluateStopPayload({
      hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false, conversationId: 'conv-v204',
    }, makeDeps(rdir)), {});

    fs.writeFileSync(dep, '{"v":2}');
    const rDep = evaluateStopPayload({
      hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false, conversationId: 'conv-v204',
    }, makeDeps(rdir));
    assert.equal(rDep.decision, 'continue');
    assert.match(rDep.reason, /外部依赖文件已变/);

    spawnSync('powershell.exe', ['-NoProfile', '-Command', `Set-Content -LiteralPath '${f}' -Value 'v2 ps edit'`], { windowsHide: true });
    const rPs = evaluateStopPayload({
      hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false, conversationId: 'conv-v204',
    }, makeDeps(rdir));
    assert.equal(rPs.decision, 'continue');
    assert.match(rPs.reason, /产物内容已变/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('V205 & V208: failed run nudges AT MOST ONCE across turns so paused Task A never nags unrelated Task B', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qg-v205-'));
  const rdir = path.join(root, 'receipts');
  const packA = path.join(root, 'packA');
  fs.mkdirSync(packA);
  try {
    saveReceipt({
      conversationId: 'conv-v205', taskId: 'taskA', runId: 'run-A-1', checker: 'study', target: packA,
      policyDigest: 'p1', inputDigest: 'sha256:x', exitCode: 1, status: 'failed',
      hardFailures: [{ code: 'err', message: 'fail A' }],
    }, { receiptDir: rdir });

    const first = evaluateStopPayload({
      hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false, conversationId: 'conv-v205',
    }, makeDeps(rdir));
    assert.equal(first.decision, 'continue');

    const second = evaluateStopPayload({
      hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false, conversationId: 'conv-v205',
    }, makeDeps(rdir));
    assert.deepEqual(second, {});
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('V207 & V210: corrupt receipt JSON is flagged (not silently ignored); budget_exceeded reported honestly', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qg-v207-'));
  const rdir = path.join(root, 'receipts');
  const bdir = path.join(rdir, 'conv-v207');
  fs.mkdirSync(bdir, { recursive: true });
  fs.writeFileSync(path.join(bdir, 'rcpt_broken.json'), '{not valid json');
  try {
    const rCorrupt = evaluateStopPayload({
      hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false, conversationId: 'conv-v207',
    }, makeDeps(rdir));
    assert.equal(rCorrupt.decision, 'continue');
    assert.match(rCorrupt.reason, /回执存储异常/);

    const huge = path.join(root, 'huge');
    fs.mkdirSync(huge);
    for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(huge, `f${i}.txt`), 'x');
    saveReceipt({
      conversationId: 'conv-v210', runId: 'run-h', checker: 'study', target: huge, policyDigest: 'p1',
      inputDigest: 'sha256:abc', exitCode: 0, status: 'passed', hardFailures: [],
    }, { receiptDir: rdir });
    const rBudget = evaluateStopPayload({
      hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false, conversationId: 'conv-v210',
    }, makeDeps(rdir, { maxFiles: 3 }));
    assert.equal(rBudget.decision, 'continue');
    assert.match(rBudget.reason, /目标过大/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('T08, T09, T21, T26 & observe mode: loop guard, USER_CANCELED, env_error, token-guard yield, shadow observe', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qg-guards-'));
  const rdir = path.join(root, 'receipts');
  const artDir = path.join(root, 'art');
  const pack = path.join(root, 'pack');
  fs.mkdirSync(pack);
  try {
    saveReceipt({
      conversationId: 'conv-g', runId: 'run-g1', checker: 'study', target: pack, policyDigest: 'p1',
      inputDigest: 'sha256:x', exitCode: 1, status: 'failed', hardFailures: [{ code: 'err', message: 'fail' }],
    }, { receiptDir: rdir });

    assert.deepEqual(evaluateStopPayload({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: true, conversationId: 'conv-g' }, makeDeps(rdir)), {});
    assert.deepEqual(evaluateStopPayload({ hookEventName: 'Stop', terminationReason: 'USER_CANCELED', continuationActive: false, conversationId: 'conv-g' }, makeDeps(rdir)), {});

    const convHash = createHash('sha256').update('conv-g').digest('hex').slice(0, 8);
    fs.mkdirSync(path.join(artDir, 'scratch'), { recursive: true });
    fs.writeFileSync(path.join(artDir, 'scratch', `.token_guard_v2_${convHash}.json`), JSON.stringify({ total: 215000 }));
    assert.deepEqual(evaluateStopPayload({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false, conversationId: 'conv-g', artifactDirectoryPath: artDir }, makeDeps(rdir)), {});

    assert.deepEqual(evaluateStopPayload({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false, conversationId: 'conv-g' }, makeDeps(rdir, { mode: 'observe' })), {});

    saveReceipt({ conversationId: 'conv-env', checker: 'audio', target: pack, policyDigest: 'p1', exitCode: 2, status: 'env_error', hardFailures: [] }, { receiptDir: rdir });
    assert.deepEqual(evaluateStopPayload({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false, conversationId: 'conv-env' }, makeDeps(rdir)), {});
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('E2E integration: real auto-verify CLI writes receipt -> real hook.mjs stdin blocks, then passes after fix', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qg-e2e-'));
  const rdir = path.join(root, 'receipts');
  const pack = path.join(root, 'pack');
  fs.mkdirSync(pack);
  const f = path.join(pack, '2-讲义.md');
  fs.writeFileSync(f, '# 1. 概念\n未闭合公式 $$ x + y');
  const convId = 'conv-e2e-v21';
  const env = { ...process.env, ANTIGRAVITY_CONVERSATION_ID: convId, AGY_VERIFY_RECEIPT_DIR: rdir };
  try {
    const v1 = spawnSync(process.execPath, [VERIFY_CLI, 'study', '--dir', pack, '--json'], { encoding: 'utf8', env, windowsHide: true });
    assert.equal(v1.status, 1);

    const payload = JSON.stringify({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false, conversationId: convId });
    const h1 = spawnSync(process.execPath, [HOOK_CLI], { input: payload, encoding: 'utf8', env, windowsHide: true });
    assert.equal(h1.status, 0);
    assert.equal(JSON.parse(h1.stdout).decision, 'continue');

    fs.writeFileSync(f, '# 1. 概念\n闭合公式 $$ x + y $$');
    const v2 = spawnSync(process.execPath, [VERIFY_CLI, 'study', '--dir', pack, '--json'], { encoding: 'utf8', env, windowsHide: true });
    assert.equal(v2.status, 0);

    const h2 = spawnSync(process.execPath, [HOOK_CLI], { input: payload, encoding: 'utf8', env, windowsHide: true });
    assert.equal(h2.status, 0);
    assert.deepEqual(JSON.parse(h2.stdout), {});
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
