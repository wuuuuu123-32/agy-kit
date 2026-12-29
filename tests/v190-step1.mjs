import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkEffective, formatPrettyReport, runHealthAudit } from '../scripts/agy-health.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const installPs1 = path.join(repoRoot, 'install.ps1');

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v190-s1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function runInstall(args) {
  const shell = process.platform === 'win32' && process.env.AGY_TEST_INSTALL_SHELL !== 'pwsh' ? 'powershell.exe' : 'pwsh';
  return spawnSync(
    shell,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installPs1, ...args],
    { encoding: 'utf8', cwd: repoRoot }
  );
}

test('install.ps1 -SyncGlobalRules 首次安装、保留自定义内容更新、幂等、追加与损坏拒绝', (t) => {
  const d = makeTmp(t);
  const target = path.join(d, 'cfg');
  const ruleFile = path.join(target, 'GEMINI.md');

  // 1) 首次安装生成带受管标记的 GEMINI.md
  const r1 = runInstall(['-TargetRoot', target, '-Profile', 'core', '-SkipGemlatch', '-SyncGlobalRules']);
  assert.equal(r1.status, 0, r1.stderr || r1.stdout);
  const firstText = fs.readFileSync(ruleFile, 'utf8');
  assert.match(firstText, /<!-- AGY-KIT:BEGIN -->/);
  assert.match(firstText, /<!-- AGY-KIT:END -->/);

  // 2) 修改区块外自定义内容与区块内旧内容，再次同步：保留个人内容、更新区块、生成备份
  const customized =
    '# My Personal Header\n- 个人规则 A：永远保留\n\n' +
    '<!-- AGY-KIT:BEGIN -->\n旧的受管内容\n<!-- AGY-KIT:END -->\n\n' +
    '- 个人尾注 B：也必须保留\n';
  fs.writeFileSync(ruleFile, customized, 'utf8');

  const r2 = runInstall(['-TargetRoot', target, '-Profile', 'core', '-SkipGemlatch', '-SyncGlobalRules']);
  assert.equal(r2.status, 0, r2.stderr || r2.stdout);
  const afterSync = fs.readFileSync(ruleFile, 'utf8');
  assert.ok(afterSync.includes('个人规则 A：永远保留'));
  assert.ok(afterSync.includes('个人尾注 B：也必须保留'));
  assert.equal(afterSync.includes('旧的受管内容'), false);
  assert.match(afterSync, /agy-health\.mjs["']?\s+--effective/);

  const baks1 = fs.readdirSync(target).filter((f) => f.startsWith('GEMINI.md.bak.'));
  assert.equal(baks1.length, 1);

  // 3) 再次运行保持幂等，不生成多余备份
  const r3 = runInstall(['-TargetRoot', target, '-Profile', 'core', '-SkipGemlatch', '-SyncGlobalRules']);
  assert.equal(r3.status, 0, r3.stderr || r3.stdout);
  const baks2 = fs.readdirSync(target).filter((f) => f.startsWith('GEMINI.md.bak.'));
  assert.equal(baks2.length, 1);

  // 4) 回滚恢复最新备份
  const rRollback = runInstall(['-TargetRoot', target, '-RollbackRules']);
  assert.equal(rRollback.status, 0, rRollback.stderr || rRollback.stdout);
  assert.equal(fs.readFileSync(ruleFile, 'utf8'), customized);

  // 5) 无标记旧版文件追加受管区块而不丢原文
  const legacyDir = path.join(d, 'legacy');
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacyRule = path.join(legacyDir, 'GEMINI.md');
  fs.writeFileSync(legacyRule, '# Legacy User Rules\n保留我的旧规则。\n', 'utf8');
  const rLegacy = runInstall(['-TargetRoot', legacyDir, '-Profile', 'core', '-SkipGemlatch', '-SyncGlobalRules']);
  assert.equal(rLegacy.status, 0, rLegacy.stderr || rLegacy.stdout);
  const legacyAfter = fs.readFileSync(legacyRule, 'utf8');
  assert.ok(legacyAfter.includes('保留我的旧规则。'));
  assert.match(legacyAfter, /<!-- AGY-KIT:BEGIN -->/);
  assert.match(legacyAfter, /<!-- AGY-KIT:END -->/);

  // 6) 单边损坏标记拒绝覆盖并返回非 0
  const brokenDir = path.join(d, 'broken');
  fs.mkdirSync(brokenDir, { recursive: true });
  const brokenRule = path.join(brokenDir, 'GEMINI.md');
  const brokenContent = '# Broken\n<!-- AGY-KIT:BEGIN -->\n未闭合内容\n';
  fs.writeFileSync(brokenRule, brokenContent, 'utf8');
  const rBroken = runInstall(['-TargetRoot', brokenDir, '-Profile', 'core', '-SkipGemlatch', '-SyncGlobalRules']);
  assert.notEqual(rBroken.status, 0);
  assert.equal(fs.readFileSync(brokenRule, 'utf8'), brokenContent);
});

test('agy-health --effective 严格区分 L0~L5、缺规则、就绪无任务与真实使用', (t) => {
  const d = makeTmp(t);
  const gHome = path.join(d, '.gemini');
  const cfgDir = path.join(gHome, 'config');
  const scriptsDir = path.join(cfgDir, 'scripts');
  const tgDir = path.join(cfgDir, 'plugins', 'token-guard');
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(path.join(tgDir, 'scripts'), { recursive: true });

  // 仅安装 agy-run.ps1 / agy-brief.mjs / agy-map.mjs / agy-resume.mjs / page-qa.mjs，但无规则
  fs.copyFileSync(path.join(repoRoot, 'scripts', 'agy-run.ps1'), path.join(scriptsDir, 'agy-run.ps1'));
  fs.copyFileSync(path.join(repoRoot, 'scripts', 'agy-brief.mjs'), path.join(scriptsDir, 'agy-brief.mjs'));
  fs.copyFileSync(path.join(repoRoot, 'scripts', 'agy-map.mjs'), path.join(scriptsDir, 'agy-map.mjs'));
  fs.copyFileSync(path.join(repoRoot, 'scripts', 'agy-resume.mjs'), path.join(scriptsDir, 'agy-resume.mjs'));
  fs.copyFileSync(path.join(repoRoot, 'scripts', 'page-qa.mjs'), path.join(scriptsDir, 'page-qa.mjs'));
  fs.copyFileSync(path.join(repoRoot, 'plugins', 'token-guard', 'scripts', 'hook.mjs'), path.join(tgDir, 'scripts', 'hook.mjs'));
  fs.copyFileSync(path.join(repoRoot, 'plugins', 'token-guard', 'plugin.json'), path.join(tgDir, 'plugin.json'));
  fs.copyFileSync(path.join(repoRoot, 'plugins', 'token-guard', 'hooks.json'), path.join(tgDir, 'hooks.json'));

  const resNoRule = checkEffective({ geminiHome: gHome, repoRoot, days: 7 });
  const mod = (res, id) => res.modules.find((m) => m.id === id);

  // 未安装的 agy_read 必须诚实标 L0 / not_installed
  assert.equal(mod(resNoRule, 'agy_read').highest_level, 'L0');
  assert.equal(mod(resNoRule, 'agy_read').usage_state, 'not_installed');

  // 已装但缺规则：只能 L1，不可升 L2/L5
  assert.equal(mod(resNoRule, 'agy_run_brief').highest_level, 'L1');
  assert.equal(mod(resNoRule, 'agy_run_brief').usage_state, 'missing_rule');
  assert.equal(mod(resNoRule, 'agy_run_brief').hash_match, true);
  assert.ok(resNoRule.summary.missing_rule_count >= 1);

  // 补齐受管规则（无冒烟、无调用）：L3 待本机验证，绝不虚报 L4/L5
  fs.copyFileSync(path.join(repoRoot, 'rules', 'GEMINI.example.md'), path.join(cfgDir, 'GEMINI.md'));
  const resWithRule = checkEffective({ geminiHome: gHome, repoRoot, days: 7 });
  assert.equal(mod(resWithRule, 'agy_map_resume').highest_level, 'L3');
  assert.equal(mod(resWithRule, 'agy_map_resume').usage_state, 'pending_verification');

  // 注入冒烟通过记录（无近期调用）：L4 就绪无适用任务，不判故障
  const stateDir = path.join(cfgDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, 'agy-effective-verify.json'),
    JSON.stringify({
      updated_at: new Date().toISOString(),
      modules: {
        page_qa: { ok: true, verified_at: new Date().toISOString(), detail: 'smoke ok' },
      },
    }),
    'utf8'
  );
  const resVerified = checkEffective({ geminiHome: gHome, repoRoot, days: 7 });
  assert.equal(mod(resVerified, 'page_qa').highest_level, 'L4');
  assert.equal(mod(resVerified, 'page_qa').usage_state, 'idle_no_eligible_tasks');

  // 注入活跃 transcript.jsonl 与 token-guard 状态：准确升至 L5
  const convLogDir = path.join(gHome, 'antigravity', 'brain', 'conv-1', '.system_generated', 'logs');
  const convScratchDir = path.join(gHome, 'antigravity', 'brain', 'conv-1', 'scratch');
  fs.mkdirSync(convLogDir, { recursive: true });
  fs.mkdirSync(convScratchDir, { recursive: true });
  const nowIso = new Date().toISOString();
  fs.writeFileSync(
    path.join(convLogDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        tool_calls: [{ name: 'run_command', arguments: { CommandLine: 'node scripts/agy-map.mjs foo' } }],
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        tool_calls: [{ name: 'run_command', arguments: { CommandLine: 'pwsh -File scripts/agy-run.ps1 -Command "echo hi"' } }],
      }),
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(convScratchDir, '.token_guard_v2_deadbeef.json'),
    JSON.stringify({ calls: 3, lastTs: Date.now() }),
    'utf8'
  );

  const audit = runHealthAudit({ workspace: repoRoot, geminiHome: gHome, skipVersion: true, effective: true, repoRoot });
  assert.equal(mod(audit.effective, 'agy_map_resume').highest_level, 'L5');
  assert.equal(mod(audit.effective, 'agy_map_resume').recent_calls, 1);
  assert.equal(mod(audit.effective, 'agy_run_brief').highest_level, 'L5');
  assert.equal(mod(audit.effective, 'token_guard').highest_level, 'L5');
  assert.equal(mod(audit.effective, 'token_guard').recent_calls, 3);

  const pretty = formatPrettyReport(audit);
  assert.match(pretty, /功能实际生效核验 L1~L5/);
  assert.match(pretty, /agy-read 智能大文件读取/);
  assert.match(pretty, /未安装/);
});

test('R4 严格 <15000 B 硬上限阻断与 -DryRun -SyncGlobalRules 脱敏字节预演', (t) => {
  const d = makeTmp(t);
  const target = path.join(d, 'config');
  fs.mkdirSync(target, { recursive: true });
  const ruleFile = path.join(target, 'GEMINI.md');
  const markerBlock = '<!-- AGY-KIT:BEGIN -->\nold\n<!-- AGY-KIT:END -->\n';

  // 1) 正常超标预算：DryRun 只报字节统计且零写入
  const customOk = '# 私人规则\n' + '说明文字'.repeat(200) + '\n';
  fs.writeFileSync(ruleFile, customOk + markerBlock, 'utf8');
  const dry = runInstall(['-TargetRoot', target, '-Profile', 'core', '-SkipGemlatch', '-DryRun', '-SyncGlobalRules']);
  assert.equal(dry.status, 0, dry.stderr);
  const dryJson = JSON.parse(dry.stdout.trim().split('\n').pop());
  assert.equal(dryJson.dry_run, true);
  assert.equal(dryJson.rules.outsideUnchanged, true);
  assert.equal(dryJson.rules.withinHardLimit, true);
  assert.equal(dryJson.rules.budgetLimit, 15000);
  assert.doesNotMatch(dry.stdout, /私人规则/);
  assert.equal(fs.readFileSync(ruleFile, 'utf8'), customOk + markerBlock);

  // 2) 预计合并后 >= 15000 B：实装必须阻断并完整保留原文件
  const customHuge = '# 超长私人规则\n' + 'A'.repeat(12000) + '\n';
  fs.writeFileSync(ruleFile, customHuge + markerBlock, 'utf8');
  const preview = () => {
    const r = runInstall(['-TargetRoot', target, '-Profile', 'core', '-SkipGemlatch', '-DryRun', '-SyncGlobalRules']);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split('\n').pop());
  };
  const over = preview();
  assert.equal(over.rules.withinHardLimit, false);
  assert.equal(over.would_be_ready, false);
  const blocked = runInstall(['-TargetRoot', target, '-Profile', 'core', '-SkipGemlatch', '-SyncGlobalRules']);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stdout + blocked.stderr, /15000/);
  assert.equal(fs.readFileSync(ruleFile, 'utf8'), customHuge + markerBlock);
  assert.deepEqual(fs.readdirSync(target), ['GEMINI.md']);
  fs.writeFileSync(ruleFile, '<!-- AGY-KIT:END -->');
  const broken = preview();
  assert.equal(broken.would_be_ready, false);
  assert.equal(broken.rules.action, 'needs_manual_check');
  fs.writeFileSync(ruleFile, 'legacy\r\n');
  const append = preview();
  assert.equal(append.rules.action, 'append_managed_block');
  assert.equal(append.would_be_ready, true);
  const installed = runInstall(['-TargetRoot', target, '-Profile', 'core', '-SkipGemlatch', '-SyncGlobalRules']);
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(fs.statSync(ruleFile).size, append.rules.afterBytes);
});
