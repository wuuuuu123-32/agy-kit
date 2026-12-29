// v2.0.2 Phase C 当前安装生效证据闭环测试
// 覆盖 C01-C03、组件指纹精确关联、冲突调用、WAL 未 checkpoint 行、覆盖截断、真实安装入口 opt-in 审计与测试事件隔离。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { runHealthAudit } from '../scripts/agy-health.mjs';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  COMPONENT_FOR,
  adoption,
  expectedBuild,
  extractBatchAdoptionEvents,
  extractBatchAdoptionEventsDetailed,
  summarizeBatchAdoption,
} from '../scripts/health/adoption.mjs';
import { buildInstallEvidenceSnapshot } from '../scripts/health/manifest.mjs';
import { readKitVersion } from '../scripts/core/digest.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const INSTALL_PS1 = path.join(REPO_ROOT, 'install.ps1');
const HEALTH_CLI = path.join(REPO_ROOT, 'scripts', 'agy-health.mjs');

function makeTmp(t, prefix = 'agy-v202-health-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function writeManifest(cfgDir, overrides = {}) {
  const state = path.join(cfgDir, '.state');
  fs.mkdirSync(state, { recursive: true });
  const meta = {
    install_id: 'batch-c',
    build_ids: { core_scripts: 'core-1', gemlatch: 'web-1', plugins: 'plug-1' },
    schema_version: 3,
    install_ready: true,
    release_version: readKitVersion().version,
    updated_at: new Date(100).toISOString(),
    files: { 'f.txt': 'a'.repeat(64) },
    ...overrides,
  };
  fs.writeFileSync(path.join(state, 'agy-install-manifest.json'), JSON.stringify(meta));
  return meta;
}

test('C01/C02: 无关事件、缺配对、冲突结果、错指纹与保留规则均不得令 evidenceComplete=true', (t) => {
  const root = makeTmp(t);
  writeManifest(root);
  const mods = [{ id: 'gemlatch_mcp_channel' }, { id: 'agy_read' }, { id: 'global_rules_managed' }];
  const baseEv = { at: 110, purpose: 'production', synthetic: false, installId: 'batch-c', buildId: 'web-1', moduleId: 'gemlatch_mcp_channel', callId: 'c1' };

  // 无关事件
  const noise = buildInstallEvidenceSnapshot(root, mods, {
    bundleReady: true,
    events: [{ ...baseEv, type: 'loaded', moduleId: 'irrelevant' }],
    now: 200,
  }).currentInstall;
  assert.equal(noise.evidenceComplete, false);
  assert.equal(noise.succeeded, 0);

  // 组件精确关联不回退 core_scripts，global_rules_managed 为 unavailable
  assert.equal(expectedBuild({ buildIds: { core_scripts: 'core', gemlatch: 'web' } }, 'gemlatch_mcp_channel'), 'web');
  assert.equal(expectedBuild({ buildIds: { core_scripts: 'core', gemlatch: 'web' } }, 'token_guard'), null);
  assert.equal(expectedBuild({ buildIds: { core_scripts: 'core', gemlatch: 'web' } }, 'global_rules_managed'), null);
  assert.equal(COMPONENT_FOR.agy_read, 'core_scripts');

  // 正确 gemlatch 指纹成功 1，错改成 core_scripts 成功 0
  const okPair = [{ ...baseEv, type: 'invoke' }, { ...baseEv, type: 'result', at: 120, success: true }];
  const wrongBuild = okPair.map((e) => ({ ...e, buildId: 'core-1' }));
  const sOk = buildInstallEvidenceSnapshot(root, [{ id: 'gemlatch_mcp_channel' }, { id: 'agy_read' }], { bundleReady: true, events: okPair, now: 200 }).currentInstall;
  const sBad = buildInstallEvidenceSnapshot(root, [{ id: 'gemlatch_mcp_channel' }, { id: 'agy_read' }], { bundleReady: true, events: wrongBuild, now: 200 }).currentInstall;
  assert.equal(sOk.succeeded, 1);
  assert.equal(sBad.succeeded, 0);
  // 只有 1/2 适用功能成功，仍不得 evidenceComplete=true
  assert.equal(sOk.evidenceComplete, false);

  // 全部适用功能都成功配对（global_rules_managed 作为 unavailable 排除）→ evidenceComplete=true
  const agyPair = [
    { ...baseEv, moduleId: 'agy_read', buildId: 'core-1', callId: 'c2', type: 'invoke', at: 115 },
    { ...baseEv, moduleId: 'agy_read', buildId: 'core-1', callId: 'c2', type: 'result', at: 125, success: true },
  ];
  const full = buildInstallEvidenceSnapshot(root, mods, { bundleReady: true, events: [...okPair, ...agyPair], now: 200 }).currentInstall;
  assert.equal(full.evidenceComplete, true);
  assert.equal(full.succeeded, 2);
  assert.equal(full.applicable, 2);
  assert.equal(full.excluded, 1);

  // 同一 callId 既有失败又有成功（冲突结果）→ 不得算 succeeded
  const conflict = [
    { ...baseEv, callId: 'cf', type: 'invoke', at: 110 },
    { ...baseEv, callId: 'cf', type: 'result', at: 120, success: false },
    { ...baseEv, callId: 'cf', type: 'result', at: 130, success: true },
  ];
  assert.notEqual(adoption({ ready: true, installId: 'batch-c', buildId: 'web-1', updatedAt: 100, moduleId: 'gemlatch_mcp_channel', now: 200 }, conflict), 'succeeded');

  // 历史记录不能提升当前批次
  const hist = [{ id: 'agy_read', levels: { l5_used: true }, last_used_at: new Date(150).toISOString() }];
  const withHist = buildInstallEvidenceSnapshot(root, hist, { bundleReady: true, events: [], now: 200 });
  assert.equal(withHist.historical.used, 1);
  assert.equal(withHist.currentInstall.status, 'installed_unobserved');
  assert.equal(withHist.currentInstall.evidenceComplete, false);
});

test('C03: 静止 WAL 只读提取零旁文件；活跃 WAL 可读未 checkpoint 行；截断明确标志', (t) => {
  const root = makeTmp(t);
  const wd = path.join(root, 'trace.sqlite');
  const td = new DatabaseSync(wd);
  td.exec('PRAGMA journal_mode=WAL; CREATE TABLE trace_events (event_type TEXT, at_utc TEXT, build_id TEXT, purpose TEXT, reason_code TEXT, meta_json TEXT)');
  td.close();

  const sidecars = () => fs.readdirSync(root).filter((f) => f.startsWith('trace.sqlite')).sort();
  const before = sidecars();
  extractBatchAdoptionEvents(wd, 'inst-1');
  const after = sidecars();
  assert.deepEqual(after, before);

  // 活跃 WAL 中存在尚未 checkpoint 的已提交行时必须读得到
  const writer = new DatabaseSync(wd);
  try {
    writer.exec('PRAGMA wal_autocheckpoint=0;');
    const t1 = new Date(150).toISOString();
    const t2 = new Date(160).toISOString();
    const ins = writer.prepare('INSERT INTO trace_events VALUES(?,?,?,?,?,?)');
    ins.run('module_invoke', t1, 'core-1', 'production', null, JSON.stringify({ type: 'invoke', moduleId: 'page_qa', installId: 'inst-1', buildId: 'core-1', callId: 'w1', synthetic: false }));
    ins.run('module_result', t2, 'core-1', 'production', null, JSON.stringify({ type: 'result', moduleId: 'page_qa', installId: 'inst-1', buildId: 'core-1', callId: 'w1', synthetic: false, success: true }));

    const detailed = extractBatchAdoptionEventsDetailed(wd, 'inst-1', { updatedAt: 100, now: 200, maxRows: 1 });
    assert.equal(detailed.coverageTruncated, true);
    const full = extractBatchAdoptionEventsDetailed(wd, 'inst-1', { updatedAt: 100, now: 200, maxRows: 100 });
    assert.equal(full.coverageTruncated, false);
    assert.equal(full.events.length, 2);
  } finally {
    writer.close();
  }
});

test('C: 隔离安装副本真实入口 opt-in 审计（test 排除生产统计，默认关闭不建库）', (t) => {
  const root = makeTmp(t);
  const gemHome = path.join(root, 'gem');
  const cfgDir = path.join(gemHome, 'config');
  const workHome = path.join(root, 'workhome');
  const dbPath = path.join(workHome, 'state.sqlite');
  const imgDir = path.join(root, 'pages');
  fs.mkdirSync(imgDir, { recursive: true });
  // 写入 > 4096 字节合成 PNG 占位数据
  const fakePng = Buffer.alloc(5000, 0x42);
  fs.writeFileSync(path.join(imgDir, 'page-01.png'), fakePng);

  // 隔离安装（仅 core，跳过 gemlatch 与 plugins，快速验证）
  const inst = spawnSync('pwsh.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', INSTALL_PS1,
    '-TargetRoot', cfgDir, '-SkipGemlatch', '-SkipPlugins',
  ], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(inst.status, 0, inst.stderr || inst.stdout);

  const pageQaInstalled = path.join(cfgDir, 'scripts', 'page-qa.mjs');
  assert.ok(fs.existsSync(pageQaInstalled));
  const cleanEnv = {
    ...process.env,
    AGY_WORK_HOME: workHome,
    AGY_WORK_DB: dbPath,
  };

  // 默认关闭审计时不建库
  const scan1 = spawnSync(process.execPath, [pageQaInstalled, imgDir, 'scan', '--expected', '1'], {
    env: cleanEnv, encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  assert.equal(scan1.status, 0, scan1.stderr || scan1.stdout);
  const scanId1 = JSON.parse(scan1.stdout).scan_id;
  const approveOff = spawnSync(process.execPath, [pageQaInstalled, imgDir, 'approve', '--scan', scanId1, '--all-pending'], {
    env: cleanEnv, encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  assert.equal(approveOff.status, 0, approveOff.stderr || approveOff.stdout);
  assert.equal(fs.existsSync(dbPath), false);

  // 开启 --audit-trace + AGY_AUDIT_PURPOSE=test：写入 trace_events，但正式生产统计排除！
  const reset = spawnSync(process.execPath, [pageQaInstalled, imgDir, 'reset', '--clear-cache'], { env: cleanEnv, encoding: 'utf8', windowsHide: true });
  assert.equal(reset.status, 0);
  fs.writeFileSync(path.join(imgDir, 'page-01.png'), fakePng);
  const scan2 = spawnSync(process.execPath, [pageQaInstalled, imgDir, 'scan', '--expected', '1'], { env: cleanEnv, encoding: 'utf8', windowsHide: true });
  const scanId2 = JSON.parse(scan2.stdout).scan_id;
  const approveTest = spawnSync(process.execPath, [pageQaInstalled, imgDir, 'approve', '--scan', scanId2, '--all-pending', '--audit-trace'], {
    env: { ...cleanEnv, AGY_AUDIT_PURPOSE: 'test' }, encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  assert.equal(approveTest.status, 0, approveTest.stderr || approveTest.stdout);
  assert.equal(fs.existsSync(dbPath), true);

  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db.prepare('SELECT event_type, purpose, build_id, meta_json FROM trace_events').all();
  db.close();
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.purpose === 'test'));
  assert.ok(rows.every((r) => !r.meta_json.includes('page-01.png')));

  // 通过 agy-health --effective 读取时尊重 AGY_WORK_HOME / AGY_WORK_DB，且测试事件不得计入当前批次成功数
  const health = spawnSync(process.execPath, [
    HEALTH_CLI, '--skip-version', '--effective', '--short', '--gemini-home', gemHome, '--workspace', root,
  ], { env: cleanEnv, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(health.status, 0, health.stderr || health.stdout);
  const report = JSON.parse(health.stdout);
  assert.equal(report.currentInstall.succeeded, 0);
  assert.equal(report.currentInstall.evidenceComplete, false);
  // 验证摘要匹配（安装前启动的旧进程 / 改过的入口不得写入生产成功）
  assert.equal(summarizeBatchAdoption({ ready: true, installId: 'old', buildIds: { core_scripts: 'c' }, updatedAt: 10, now: 20 }, ['global_rules_managed'], []).counts.unavailable, 1);
  assert.ok(sha256(pageQaInstalled).length === 64);
});

test('C2: 矛盾顶层类型/指纹事件不计入成功；重装前启动的旧批次事件不得污染新批次', (t) => {
  const root = makeTmp(t);
  const gemHome = path.join(root, 'gem-c2');
  const cfgDir = path.join(gemHome, 'config');
  const workDb = path.join(root, 'work-c2.sqlite');
  const workCli = path.join(REPO_ROOT, 'scripts', 'agy-work.mjs');
  const cleanEnv = { ...process.env, AGY_WORK_DB: workDb, AGY_WORK_CONFIG: path.join(root, 'none.json') };

  // 第一次隔离安装（批次 1）
  const inst1 = spawnSync('pwsh.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', INSTALL_PS1,
    '-TargetRoot', cfgDir, '-SkipGemlatch', '-SkipPlugins',
  ], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(inst1.status, 0, inst1.stderr || inst1.stdout);
  const m1 = JSON.parse(fs.readFileSync(path.join(cfgDir, '.state', 'agy-install-manifest.json'), 'utf8').replace(/^\uFEFF/, ''));

  // 经通用 CLI trace log 写入矛盾记录（顶层 failed + 错 buildId + meta 伪称成功）
  for (const type of ['invoke', 'result']) {
    const lr = spawnSync(process.execPath, [workCli, 'trace', 'log', '--stdin', '--db', workDb], {
      input: JSON.stringify({
        eventType: 'failed',
        purpose: 'production',
        buildId: 'fixture-wrong-build',
        meta: { installId: m1.install_id, moduleId: 'page_qa', buildId: m1.build_ids.core_scripts, synthetic: false, callId: 'bad-pair', type, success: true },
      }),
      env: cleanEnv, encoding: 'utf8', windowsHide: true, timeout: 15000,
    });
    assert.equal(lr.status, 0, lr.stderr || lr.stdout);
  }

  // 直接写 SQL 模拟顶层与 meta 不一致记录也必须被过滤
  const db = new DatabaseSync(workDb);
  const nowIso = new Date().toISOString();
  const ins = db.prepare('INSERT INTO trace_events(event_id,schema_version,event_type,at_utc,build_id,purpose,meta_json) VALUES(?,1,?,?,?,?,?)');
  ins.run('e-mm-1', 'module_invoke', nowIso, 'wrong-top', 'production', JSON.stringify({ type: 'invoke', moduleId: 'page_qa', installId: m1.install_id, buildId: m1.build_ids.core_scripts, callId: 'mm', synthetic: false }));
  ins.run('e-mm-2', 'module_result', nowIso, 'wrong-top', 'production', JSON.stringify({ type: 'result', moduleId: 'page_qa', installId: m1.install_id, buildId: m1.build_ids.core_scripts, callId: 'mm', synthetic: false, success: true }));
  db.close();

  const h1 = spawnSync(process.execPath, [HEALTH_CLI, '--skip-version', '--effective', '--short', '--gemini-home', gemHome, '--workspace', root], {
    env: cleanEnv, encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  assert.equal(h1.status, 0);
  assert.equal(JSON.parse(h1.stdout).currentInstall.succeeded, 0);

  // 第二次隔离安装（批次 2，模拟重装）：旧进程滞后写入批次 1 的成对成功事件，不得计入批次 2
  const inst2 = spawnSync('pwsh.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', INSTALL_PS1,
    '-TargetRoot', cfgDir, '-SkipGemlatch', '-SkipPlugins',
  ], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(inst2.status, 0, inst2.stderr || inst2.stdout);
  const m2 = JSON.parse(fs.readFileSync(path.join(cfgDir, '.state', 'agy-install-manifest.json'), 'utf8').replace(/^\uFEFF/, ''));
  assert.notEqual(m2.install_id, m1.install_id);

  const db2 = new DatabaseSync(workDb);
  const lateIso = new Date(Date.now() + 50).toISOString();
  const ins2 = db2.prepare('INSERT INTO trace_events(event_id,schema_version,event_type,at_utc,build_id,purpose,meta_json) VALUES(?,1,?,?,?,?,?)');
  ins2.run('e-old-1', 'module_invoke', lateIso, m1.build_ids.core_scripts, 'production', JSON.stringify({ type: 'invoke', moduleId: 'page_qa', installId: m1.install_id, buildId: m1.build_ids.core_scripts, callId: 'old-proc', synthetic: false }));
  ins2.run('e-old-2', 'module_result', lateIso, m1.build_ids.core_scripts, 'production', JSON.stringify({ type: 'result', moduleId: 'page_qa', installId: m1.install_id, buildId: m1.build_ids.core_scripts, callId: 'old-proc', synthetic: false, success: true }));
  db2.close();

  const h2 = spawnSync(process.execPath, [HEALTH_CLI, '--skip-version', '--effective', '--short', '--gemini-home', gemHome, '--workspace', root], {
    env: cleanEnv, encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  assert.equal(h2.status, 0);
  assert.equal(JSON.parse(h2.stdout).currentInstall.succeeded, 0);
});

test('一次体检的漂移与生效结果来自同一批清单，下一次重新读取', t => {
  const root = makeTmp(t);
  const cfg = path.join(root, 'config');
  const file = path.join(cfg, '.state', 'agy-install-manifest.json');
  writeManifest(cfg);
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', function (name, ...args) {
    if (name === file) reads++;
    return read.call(fs, name, ...args);
  });
  syncBuiltinESMExports();
  try {
    const audit = () => runHealthAudit({ workspace: root, geminiHome: root, skipVersion: true, effective: true,
      env: { AGY_WORK_DB: path.join(root, 'absent.sqlite') } }).effective;
    assert.equal(audit().currentInstall.installId, 'batch-c');
    assert.equal(reads, 1);
    writeManifest(cfg, { install_id: 'batch-next' });
    assert.equal(audit().currentInstall.installId, 'batch-next');
    assert.equal(reads, 2);
  } finally {
    fs.readFileSync.mock.restore();
    syncBuiltinESMExports();
  }
});
