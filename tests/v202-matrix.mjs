// v2.0.2 Phase E 双 Shell 去重计划与路由矩阵测试（仅注入假执行器，绝不在 check.ps1 内递归运行全量命令）
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { plan, execute } from '../scripts/agy-regress.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const REGRESS_CLI = path.join(REPO_ROOT, 'scripts', 'agy-regress.mjs');

test('E: plan 顺序、--fast-dual、--release 优先及数组不可变性', () => {
  const full = plan([], true);
  assert.equal(full.mode, 'full');
  assert.equal(full.reason, 'release');
  assert.deepEqual(full.commands, [
    ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'tests/check.ps1'],
    ['pwsh.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'tests/check.ps1'],
  ]);

  const fast = plan([], false, { fastDual: true });
  assert.equal(fast.mode, 'fast-dual');
  assert.equal(fast.reason, 'explicit_development_check');
  assert.deepEqual(fast.commands, [full.commands[1], [...full.commands[0], '-HostOnly']]);
  assert.equal(full.commands[0].includes('-HostOnly'), false);

  // --release 与 --fast-dual 同传时始终走两次完整回归
  const override = plan(['docs/a.md'], true, { fastDual: true });
  assert.equal(override.mode, 'full');
  assert.equal(override.reason, 'release');
  assert.deepEqual(override.commands, full.commands);

  // 无变更且未传 fastDual → no_delta full
  assert.equal(plan([]).reason, 'no_delta');
});

test('E: execute 保留首个非零退出码、跑完全部命令且缺宿主报错不伪装成功', () => {
  const fast = plan([], false, { fastDual: true });
  const seen = [];
  const rc = execute(fast, (cmd, args) => {
    seen.push([cmd, ...args]);
    return { status: seen.length === 1 ? 9 : 2 };
  });
  assert.equal(rc, 9);
  assert.deepEqual(seen, fast.commands);

  const missingHost = execute(fast, () => ({ status: null, error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }));
  assert.equal(missingHost, 127);

  const ok = execute(fast, () => ({ status: 0 }));
  assert.equal(ok, 0);
});

test('E: B/C/D 路由精确命中各自 v202 测试并去重；install.ps1 与 core/ 仍保守全量', () => {
  const rA = plan(['scripts/work/tasks.mjs']);
  assert.equal(rA.mode, 'focused');
  assert.ok(rA.commands[0].includes('tests/v202-return.mjs'));

  const rB = plan(['plugins/mailbox-notify/scripts/notice-policy.mjs', 'plugins/quality-gate/scripts/hook.mjs']);
  assert.equal(rB.mode, 'focused');
  const bArgs = rB.commands[0];
  assert.ok(bArgs.includes('tests/v202-notice.mjs'));
  assert.ok(bArgs.includes('tests/quality-gate.mjs'));
  assert.equal(bArgs.filter((x) => x === 'tests/v202-notice.mjs').length, 1);

  const rC = plan(['scripts/health/adoption.mjs', 'scripts/page-qa.mjs']);
  assert.equal(rC.mode, 'focused');
  assert.ok(rC.commands[0].includes('tests/v202-health.mjs'));

  for (const f of ['install.ps1', 'scripts/core/required-files.json', 'tests/check.ps1', 'scripts/agy-regress.mjs', 'unknown/foo.mjs']) {
    assert.equal(plan([f]).mode, 'full', `${f} must trigger full regression`);
  }
});

test('E: CLI --help 无副作用、未知参数退出 2、--fast-dual 默认只输出计划', () => {
  const help = spawnSync(process.execPath, [REGRESS_CLI, '--help'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--fast-dual/);

  const bad = spawnSync(process.execPath, [REGRESS_CLI, '--bogus'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true });
  assert.equal(bad.status, 2);

  const dry = spawnSync(process.execPath, [REGRESS_CLI, '--fast-dual'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true });
  assert.equal(dry.status, 0);
  const parsed = JSON.parse(dry.stdout);
  assert.equal(parsed.mode, 'fast-dual');
  assert.equal(parsed.commands.length, 2);

  const rel = spawnSync(process.execPath, [REGRESS_CLI, '--fast-dual', '--release'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true });
  assert.equal(rel.status, 0);
  assert.equal(JSON.parse(rel.stdout).mode, 'full');
});

test('桥接入口、模拟服务、夹具和技能单独修改时都有对应检查', () => {
  const checks = ['tests/codex-bridge.mjs','tests/codex-origin-review.mjs','tests/v2-links.mjs'];
  for (const source of [
    'plugins/tandem-codex/scripts/mcp-server.mjs',
    'plugins/tandem-codex/scripts/bridge/review-queue.mjs',
    'plugins/tandem-codex/scripts/bridge/tools.mjs',
    'plugins/tandem-codex/skills/tandem/SKILL.md',
    'tests/codex-bridge-fake-server.mjs',
    'tests/codex-bridge-acceptance.fixture.json',
  ]) {
    assert.deepEqual(plan([source]).commands, [['node','--test',...checks]], source);
  }
  for (const source of ['skills/agy-workflow/SKILL.md','skills/autonomous-verify-loop/SKILL.md']) {
    assert.ok(plan([source]).commands.flat().includes('tests/v2-links.mjs'),source);
  }
  assert.ok(plan(['skills/autonomous-verify-loop/SKILL.md']).commands.flat().includes('tests/quality-gate.mjs'));
});

test('精读基准仅使用固定命令，未知路径、共享模块与发布计划保留双端全量', () => {
  const bench='tests/agy-read-bench.mjs';
  const paths=[bench,bench.replaceAll('/','\\')];
  assert.deepEqual(plan(paths).commands,[['node',bench]]);
  const expected=plan([],true).commands;
  for (const file of ['tests/other-bench.mjs','scripts/core/digest.mjs','plugins/mcp-frames.mjs',
    'gemlatch-web/extract-core.mjs','plugins/tandem-codex/scripts/bridge/unknown.mjs']) {
    assert.deepEqual(plan([...paths,file]).commands,expected,file);
  }
  assert.deepEqual(plan(paths,true).commands,expected);
  assert.deepEqual(plan(paths,true,{fastDual:true}).commands,expected);
});

test('桥接、接力、统计与基准各命中实际入口，开发去重且发布完整', () => {
  const paths = [
    'plugins/tandem-codex/scripts/bridge/review-queue.mjs','tests/codex-origin-review.mjs',
    'plugins/tandem-codex/skills/tandem/SKILL.md','tests/agy-read-bench.mjs',
    'scripts/health/jobs.mjs','gemlatch-web/relay-host.mjs','tests/relay-m2.mjs',
  ];
  const result = plan(paths);
  assert.equal(result.mode,'focused');
  for (const name of ['codex-bridge','codex-origin-review','relay-continue','relay-host','relay-m2',
    'v194-desktop-relay','v202-health','v192-reliability-and-recovery','agy-read-bench']) {
    assert.equal(result.commands.flat().filter(x=>x==='tests/'+name+'.mjs').length,1,name);
  }
  assert.equal(plan([...paths,'plugins/tandem-codex/scripts/bridge/future.mjs']).mode,'full');
  assert.equal(plan([...paths,'gemlatch-web/extract-core.mjs']).mode,'full');
  assert.deepEqual(plan(paths,true,{fastDual:true}),plan([],true));
});

test('Helium 入口按依赖选测，模板含同步与生效检查，发布仍跑双端', () => {
  for (const [source, required] of [
    ['scripts/work/memory-candidates.mjs', 'tests/memory-and-quota.mjs'],
    ['scripts/work/memory-staging.mjs', 'tests/memory-and-quota.mjs'],
    ['scripts/work/proposal-common.mjs', 'tests/memory-and-quota.mjs'],
    ['scripts/work/proposals.mjs', 'tests/evolution-and-control-center.mjs'],
    ['scripts/cli/help.mjs', 'tests/daily-cli.mjs'],
    ['scripts/bench/agy-pairs.mjs', 'tests/p1-contracts.mjs'],
    ['rules/GEMINI.example.md', 'tests/v190-step1.mjs'],
  ]) {
    const focused = plan([source]);
    assert.equal(focused.mode, 'focused');
    assert.ok(focused.commands.flat().includes(required), source);
    assert.equal(plan([source], true).mode, 'full');
  }
  const combined = plan(['scripts/cli/help.mjs', 'tests/memory-and-quota.mjs', 'tests/p1-contracts.mjs', 'rules/GEMINI.example.md']);
  assert.equal(combined.mode, 'focused');
  const args = combined.commands.flat();
  for (const file of ['tests/daily-cli.mjs', 'tests/p1-contracts.mjs', 'tests/v190-step2.mjs']) {
    assert.equal(args.filter(x => x === file).length, 1);
  }
});
