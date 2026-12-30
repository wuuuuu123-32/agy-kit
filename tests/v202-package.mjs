// v2.0.2 Phase D 安装依赖完整性闭环测试（双 Shell 故障注入 + 未选插件免误报 + 体检/交付检查同步失配）
// 全部在新建临时目录操作隔离源与隔离目标，严禁触碰日用配置或真实安装目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const HEALTH_CLI = path.join(REPO_ROOT, 'scripts', 'agy-health.mjs');
const VERIFY_CLI = path.join(REPO_ROOT, 'skills', 'autonomous-verify-loop', 'scripts', 'auto-verify.mjs');

function makeTmp(t, prefix = 'agy-v202-pkg-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

function copyManagedSource(dstRoot) {
  const topDirs = ['scripts', 'plugins', 'skills', 'gemlatch-web', 'rules'];
  fs.mkdirSync(dstRoot, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'install.ps1'), path.join(dstRoot, 'install.ps1'));
  for (const d of topDirs) {
    const src = path.join(REPO_ROOT, d);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(dstRoot, d), {
      recursive: true,
      filter: (p) => !/(\\|\/)(\.state|notes|\.data|\.runtime|__pycache__)(\\|\/|$)/.test(p) &&
        !['config.json', 'skills-map.json'].includes(path.basename(p)) &&
        !/\.bak/i.test(path.basename(p)),
    });
  }
}

test('D: 省略 notice-policy.mjs 时双端 DryRun 与实装均阻断且保留目标哨兵；未选插件不误报', (t) => {
  const root = makeTmp(t);
  const brokenSrc = path.join(root, 'src-broken');
  copyManagedSource(brokenSrc);
  fs.unlinkSync(path.join(brokenSrc, 'plugins', 'mailbox-notify', 'scripts', 'notice-policy.mjs'));

  const target = path.join(root, 'target-gem', 'config');
  fs.mkdirSync(path.join(target, '.state'), { recursive: true });
  const sentinelPath = path.join(target, 'sentinel.txt');
  const oldManifestPath = path.join(target, '.state', 'agy-install-manifest.json');
  const sentinelBody = 'KEEP_ME_INTACT_v202';
  const oldManifestBody = JSON.stringify({ schema_version: 3, release_version: 'v2.0.1', install_ready: true, files: {} });
  fs.writeFileSync(sentinelPath, sentinelBody, 'utf8');
  fs.writeFileSync(oldManifestPath, oldManifestBody, 'utf8');

  for (const shell of ['powershell.exe', 'pwsh.exe']) {
    for (const dryArgs of [['-DryRun'], []]) {
      const res = spawnSync(shell, [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(brokenSrc, 'install.ps1'),
        '-TargetRoot', target, ...dryArgs,
      ], { cwd: brokenSrc, encoding: 'utf8', windowsHide: true, timeout: 60000 });
      assert.notEqual(res.status, 0, `${shell} ${dryArgs.join(' ')} should fail on missing notice-policy.mjs`);
      assert.equal(fs.readFileSync(sentinelPath, 'utf8'), sentinelBody);
      assert.equal(fs.readFileSync(oldManifestPath, 'utf8'), oldManifestBody);
      assert.equal(fs.existsSync(path.join(target, 'plugins')), false);
    }
  }

  // 未选 mailbox-notify 时不得误报缺件
  for (const [label, extra] of [
    ['SkipMailboxNotify', ['-SkipMailboxNotify', '-SkipGemlatch']],
    ['Profile-core', ['-Profile', 'core', '-SkipGemlatch']],
    ['SkipPlugins', ['-SkipPlugins', '-SkipGemlatch']],
  ]) {
    const okTarget = path.join(root, `ok-${label}`);
    const r = spawnSync('pwsh.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(brokenSrc, 'install.ps1'),
      '-TargetRoot', okTarget, ...extra,
    ], { cwd: brokenSrc, encoding: 'utf8', windowsHide: true, timeout: 60000 });
    assert.equal(r.status, 0, `${label} failed: ${r.stderr || r.stdout}`);
  }
});

test('D: 完整安装可动态 import digest.mjs；删文件且删清单条目后体检与 ship verify-install 均检出缺口', async (t) => {
  const root = makeTmp(t);
  const gemHome = path.join(root, 'gem-home');
  const cfgDir = path.join(gemHome, 'config');

  const inst = spawnSync('pwsh.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO_ROOT, 'install.ps1'),
    '-TargetRoot', cfgDir, '-SkipGemlatch',
  ], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(inst.status, 0, inst.stderr || inst.stdout);

  const read = spawnSync(process.execPath, [path.join(cfgDir, 'scripts/agy-read.mjs'),'--batch','--stdin','--json'], {
    cwd:cfgDir,encoding:'utf8',windowsHide:true,
    input:JSON.stringify({items:[{file:'scripts/core/read-batch.mjs',mode:'range',range:'1:2',id:'installed'}]}),
  });
  assert.equal(read.status,0,read.stderr);
  assert.equal(JSON.parse(read.stdout).items[0].id,'installed');

  const proposals = await import(pathToFileURL(path.join(cfgDir, 'scripts/work/proposals.mjs')).href);
  assert.equal(proposals.classifyCorrectionIntent({text: '这次先别弹窗'}).data.action, 'set_temp_pref');
  // 动态 import 已安装 digest.mjs（不启动 worker 发送）
  const installedDigest = path.join(cfgDir, 'plugins', 'mailbox-notify', 'scripts', 'digest.mjs');
  const mod = await import(pathToFileURL(installedDigest).href + `?t=${Date.now()}`);
  assert.equal(typeof mod.inbox, 'function');

  // 正常状态下清单记录 selected_plugins 且体检无缺件
  const manifestPath = path.join(cfgDir, '.state', 'agy-install-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.ok(Array.isArray(manifest.selected_plugins));
  assert.ok(manifest.selected_plugins.includes('mailbox-notify'));

  const verifyBundle = () => spawnSync(process.execPath, [
    VERIFY_CLI, 'ship', 'verify-install', '--repo', REPO_ROOT, '--installed', cfgDir, '--no-receipt', '--json',
  ], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  const initial = verifyBundle();
  assert.equal(initial.status, 0, '显式跳过接力模块的完整安装应通过 ' + (initial.stdout ? JSON.parse(initial.stdout).checks.filter(c=>c.status!=='pass').map(c=>c.id).join(',') : 'no_report'));
  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, gemlatch_managed: true }));
  const noRelay = verifyBundle();
  assert.equal(noRelay.status, 1);
  assert.ok(noRelay.stdout.includes('skills/gemlatch-web/scripts/relay-delivery.mjs'));
  const benchRel = 'scripts/bench/agy-pairs.mjs';
  const bench = path.join(cfgDir, benchRel);
  const expected = manifest.files[benchRel];
  const content = fs.readFileSync(bench);
  fs.unlinkSync(bench);
  delete manifest.files[benchRel];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const incomplete = verifyBundle();
  assert.equal(incomplete.status, 1, '核心脚本与清单记录同时缺失必须报错');
  assert.ok(incomplete.stdout.includes(benchRel));
  fs.writeFileSync(bench, content);
  manifest.files[benchRel] = expected;

  // 同时删除 notice-policy.mjs 文件及其在 manifest.files 中的条目
  const depRel = 'plugins/mailbox-notify/scripts/notice-policy.mjs';
  fs.unlinkSync(path.join(cfgDir, depRel));
  delete manifest.files[depRel];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  const health = spawnSync(process.execPath, [
    HEALTH_CLI, '--skip-version', '--effective', '--gemini-home', gemHome, '--workspace', root,
  ], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(health.status, 0, health.stderr || health.stdout);
  const report = JSON.parse(health.stdout);
  assert.equal(report.effective.install_drift.bundle_ready, false);
  assert.ok(report.effective.install_drift.missing_required.includes(depRel));

  const verify = verifyBundle();
  assert.notEqual(verify.status, 0, 'ship verify-install must catch missing plugin dependency even if removed from manifest');
});

test('D2: 整目录缺失 mailbox-notify 或 plugins 时双端 full 安装写入前阻断；显式跳过放行', (t) => {
  const root = makeTmp(t);
  const srcNoMailbox = path.join(root, 'src-no-mailbox');
  copyManagedSource(srcNoMailbox);
  fs.rmSync(path.join(srcNoMailbox, 'plugins', 'mailbox-notify'), { recursive: true, force: true });

  const target = path.join(root, 'target-no-mailbox', 'config');
  fs.mkdirSync(path.join(target, '.state'), { recursive: true });
  const sentinelPath = path.join(target, 'keep.txt');
  fs.writeFileSync(sentinelPath, 'KEEP_SENTINEL', 'utf8');

  for (const shell of ['powershell.exe', 'pwsh.exe']) {
    for (const dryArgs of [['-DryRun'], []]) {
      const res = spawnSync(shell, [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(srcNoMailbox, 'install.ps1'),
        '-TargetRoot', target, '-Profile', 'full', '-SkipGemlatch', ...dryArgs,
      ], { cwd: srcNoMailbox, encoding: 'utf8', windowsHide: true, timeout: 60000 });
      assert.notEqual(res.status, 0, `${shell} ${dryArgs.join(' ')} must fail when mailbox-notify directory is missing`);
      assert.equal(fs.readFileSync(sentinelPath, 'utf8'), 'KEEP_SENTINEL');
      assert.equal(fs.existsSync(path.join(target, 'plugins')), false);
    }
  }

  // 显式跳过 mailbox-notify 放行
  const okSkip = spawnSync('pwsh.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(srcNoMailbox, 'install.ps1'),
    '-TargetRoot', path.join(root, 'ok-skip-mb'), '-Profile', 'full', '-SkipMailboxNotify', '-SkipGemlatch',
  ], { cwd: srcNoMailbox, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(okSkip.status, 0, okSkip.stderr || okSkip.stdout);

  // 整个 plugins 目录缺失：full 必须阻断，-SkipPlugins 放行
  const srcNoPlugins = path.join(root, 'src-no-plugins');
  copyManagedSource(srcNoPlugins);
  fs.rmSync(path.join(srcNoPlugins, 'plugins'), { recursive: true, force: true });
  const failAll = spawnSync('pwsh.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(srcNoPlugins, 'install.ps1'),
    '-TargetRoot', path.join(root, 'fail-all-plug'), '-Profile', 'full', '-SkipGemlatch',
  ], { cwd: srcNoPlugins, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.notEqual(failAll.status, 0);
  assert.equal(fs.existsSync(path.join(root, 'fail-all-plug')), false);

  const okNoPlug = spawnSync('pwsh.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(srcNoPlugins, 'install.ps1'),
    '-TargetRoot', path.join(root, 'ok-no-plug'), '-Profile', 'full', '-SkipPlugins', '-SkipGemlatch',
  ], { cwd: srcNoPlugins, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(okNoPlug.status, 0, okNoPlug.stderr || okNoPlug.stdout);
});

test('预检覆盖基准脚本、验收 Skill 和可选接力依赖，缺件拒绝写入', t => {
  const root = makeTmp(t);
  const src = path.join(root, 'bundle');
  const target = path.join(root, 'empty');
  copyManagedSource(src);
  const check = (...args) => spawnSync('pwsh.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(src, 'install.ps1'),
    '-TargetRoot', target, '-Profile', 'core', ...args,
  ], { cwd: src, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  for (const rel of ['scripts/bench/agy-pairs.mjs', 'skills/autonomous-verify-loop/scripts/receipts.mjs', 'gemlatch-web/relay-delivery.mjs']) {
    const file = path.join(src, rel);
    const original = fs.readFileSync(file);
    fs.unlinkSync(file);
    for (const args of [['-DryRun'], []]) {
      const result = check(...args);
      assert.notEqual(result.status, 0, rel);
      assert.ok((result.stderr + result.stdout).includes(path.basename(rel)), result.stderr);
      assert.equal(fs.existsSync(target), false);
    }
    if (rel.startsWith('gemlatch-web/')) assert.equal(check('-DryRun', '-SkipGemlatch').status, 0);
    fs.writeFileSync(file, original);
  }
});

test('插件协作 Skill 与规则缺件只阻断选中的插件', t => {
  const root = makeTmp(t);
  const src = path.join(root, 'src');
  const target = path.join(root, 'plan');
  copyManagedSource(src);
  const absent = ['plugins/tandem-codex/skills/tandem/SKILL.md', 'plugins/personal-skills/rules/AGENTS.md'];
  for (const rel of absent) fs.unlinkSync(path.join(src, rel));
  const plan = profile => spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(src, 'install.ps1'),
    '-Profile', profile, '-TargetRoot', target, '-SkipGemlatch', '-DryRun',
  ], { cwd: src, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  const full = plan('full');
  assert.notEqual(full.status, 0);
  for (const rel of absent) assert.ok(full.stderr.replace(/\s/g, '').includes(rel), rel);
  assert.equal(plan('core').status, 0);
  assert.equal(fs.existsSync(target), false);
});
