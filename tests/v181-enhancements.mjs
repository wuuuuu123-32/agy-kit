import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

import { detectLoginBarrier } from '../gemlatch-web/prepare-web.mjs';
import { sanitizeDetail, runCli } from '../gemlatch-web/gemlatch-cli.mjs';
import { runHealthAudit } from '../scripts/agy-health.mjs';
import { rotateIndexIfNeeded } from '../plugins/open-artifacts/scripts/track-hook.mjs';
import { rotateLogIfNeeded } from '../plugins/mailbox-notify/scripts/worker.mjs';

const require = createRequire(import.meta.url);
const { dashboard, html } = require('../scripts/bench/agy-dashboard.cjs');

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v181-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('prepare-web detectLoginBarrier 识别 Sign in、全锁定模型与跳转登录页', () => {
  assert.equal(
    detectLoginBarrier(
      ['check_small Auto', 'lock Everyday help Helium', 'lock Deeper analysis Neon', 'person Sign in Get more access'],
      'Helium',
      { url: 'https://gemini.google.com/app?hl=en' }
    ).blocked,
    true
  );
  assert.equal(
    detectLoginBarrier(
      ['lock Everyday help Helium', 'lock Deeper analysis Neon', 'lock Code & complex work Carbon'],
      'Neon',
      { url: 'https://gemini.google.com/app?hl=en' }
    ).reason,
    'not_logged_in'
  );
  assert.equal(
    detectLoginBarrier([], 'Neon', { url: 'https://accounts.google.com/signin/v2' }).blocked,
    true
  );
  assert.equal(
    detectLoginBarrier(
      ['Everyday help Helium', 'Deeper analysis Neon', 'Code & complex work Carbon', 'Thinking level'],
      'Neon',
      { url: 'https://gemini.google.com/app?hl=en' }
    ).blocked,
    false
  );
});

test('gemlatch-cli sanitizeDetail 提取原因并彻底脱敏，auth-open 默认拒绝弹窗', async () => {
  const mockEmail = 'user' + '@' + 'example.org';
  const mockNgrok = 'https://fixture.' + 'ngrok-free.app/path';
  const mockTok = 'ghp_' + '1234567890abcdef';
  const s = sanitizeDetail(
    JSON.stringify({
      ok: false,
      reason: 'not_logged_in',
      hint: `联系 ${mockEmail} 访问 ${mockNgrok} C:\\Users\\Alice\\secret ${mockTok}`,
    })
  );
  assert.equal(s.error_reason, 'not_logged_in');
  assert.equal(s.detail.includes(mockEmail), false);
  assert.equal(s.hint.includes('ngrok-free'), false);
  assert.doesNotMatch(s.detail + ' ' + s.hint, /Users\\Alice|ghp_/);

  const authRes = await runCli(['auth-open']);
  assert.equal(authRes.ok, false);
  assert.equal(authRes.status, 'confirmation_required');
});

test('agy-health channels 检查 mailbox-notify、AGY_DESKTOP_UI=relay 与 gemlatch MCP', (t) => {
  const d = makeTmp(t);
  const gHome = path.join(d, '.gemini');
  const mbDir = path.join(gHome, 'config', 'plugins', 'mailbox-notify');
  const mbData = path.join(gHome, 'antigravity', 'plugin_data', 'mailbox-notify');
  const relayDir = path.join(d, 'agy-desktop-test01');
  fs.mkdirSync(mbDir, { recursive: true });
  fs.mkdirSync(mbData, { recursive: true });
  fs.mkdirSync(relayDir, { recursive: true });
  fs.writeFileSync(
    path.join(mbDir, 'config.json'),
    JSON.stringify({ smartDigest: true, mail: { pass: 'TOP_SECRET_AUTH_99' } }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(mbData, 'notify.log'),
    '[2026-12-20] Worker error: Missing dsh-mailbox-notify/index.js\n',
    'utf8'
  );

  const warnRep = runHealthAudit({
    workspace: d,
    geminiHome: gHome,
    skipVersion: true,
    env: { AGY_DESKTOP_ROOT: relayDir, AGY_DESKTOP_UI: 'relay' },
  });
  assert.equal(warnRep.channels.status, 'warn');
  assert.equal(warnRep.channels.mailbox_notify.upstream_ok, false);
  assert.equal(warnRep.channels.mailbox_notify.recent_error, 'missing_upstream');
  assert.equal(warnRep.channels.desktop_relay.root_valid, true);
  assert.equal(warnRep.channels.desktop_relay.global_relay_warning, true);
  assert.equal(JSON.stringify(warnRep).includes('TOP_SECRET_AUTH_99'), false);

  const upstreamDir = path.join(d, 'upstream-mb');
  fs.mkdirSync(upstreamDir, { recursive: true });
  fs.writeFileSync(path.join(upstreamDir, 'index.js'), '// mock\n', 'utf8');
  fs.writeFileSync(path.join(mbData, 'notify.log'), '[2026-12-21] ok\n', 'utf8');
  const okRep = runHealthAudit({
    workspace: d,
    geminiHome: gHome,
    skipVersion: true,
    env: { AGY_DESKTOP_ROOT: relayDir, AGY_MAILBOX_NOTIFY_DIR: upstreamDir },
  });
  assert.equal(okRep.channels.status, 'ok');
  assert.equal(okRep.channels.mailbox_notify.upstream_ok, true);
  assert.equal(okRep.channels.desktop_relay.global_relay_warning, false);
});

test('track-hook 与 worker 日志轮转瘦身且保留 .1 备份', (t) => {
  const d = makeTmp(t);
  const idx = path.join(d, 'artifacts-index.jsonl');
  const lines = [];
  for (let i = 0; i < 60; i += 1) {
    lines.push(JSON.stringify({ ts: i, conversationId: 'c1', path: `file-${i % 5}.md` }));
  }
  lines.push('{corrupt');
  fs.writeFileSync(idx, lines.join('\n') + '\n', 'utf8');
  assert.equal(rotateIndexIfNeeded(idx, 200, 10), true);
  assert.equal(fs.existsSync(`${idx}.1`), true);
  const kept = fs.readFileSync(idx, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(kept.length, 5);
  assert.equal(kept.every((x) => x.ts >= 55), true);

  const log = path.join(d, 'notify.log');
  fs.writeFileSync(log, 'line-entry-'.repeat(400) + '\n' + 'tail-line\n', 'utf8');
  const sizeBefore = fs.statSync(log).size;
  assert.equal(rotateLogIfNeeded(log, 1024, 512), true);
  assert.equal(fs.existsSync(`${log}.1`), true);
  const sizeAfter = fs.statSync(log).size;
  assert.ok(sizeAfter < sizeBefore);
  assert.match(fs.readFileSync(log, 'utf8'), /tail-line/);
});

test('scripts/agy-run.ps1 直包执行、精简输出并精确透传退出码', (t) => {
  const d = makeTmp(t);
  const logOk = path.join(d, 'ok.log');
  const logFail = path.join(d, 'fail.log');
  const runner = path.resolve('scripts/agy-run.ps1');
  const shellExe = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';

  const rOk = spawnSync(
    shellExe,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', runner, '-Command', 'Write-Output "HELLO_OK"', '-LogFile', logOk],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(rOk.status, 0, rOk.stderr);
  assert.match(rOk.stdout, /HELLO_OK/);
  assert.match(rOk.stdout, /原文日志:/);
  assert.equal(fs.existsSync(logOk), true);

  const failCmd = '1..120 | ForEach-Object { Write-Output ("routine " + $_) }; Write-Output "ERROR boom_17"; exit 17';
  const rFail = spawnSync(
    shellExe,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', runner, '-Command', failCmd, '-Budget', '900', '-LogFile', logFail],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(rFail.status, 17, rFail.stdout + rFail.stderr);
  assert.match(rFail.stdout, /boom_17/);
  assert.doesNotMatch(rFail.stdout, /agy-run:brief_failed/);
  assert.match(rFail.stdout, /原命令退出码 17/);

  // 摘要失败但原命令成功：保留真实 brief 失败、禁止自动重跑原命令
  const cnDir = path.join(d, '中文 路径');
  fs.mkdirSync(cnDir, { recursive: true });
  const counterFile = path.join(cnDir, 'run-count.txt');
  const badLog = path.join(cnDir, '坏编码.log');
  const badCmd = `Add-Content -LiteralPath '${counterFile.replace(/'/g, "''")}' -Value '1'; [Console]::OpenStandardOutput().Write([byte[]](0xff,0x80), 0, 2); exit 0`;
  const rBriefFail = spawnSync(
    shellExe,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', runner, '-Command', badCmd, '-LogFile', badLog],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(rBriefFail.status, 2, rBriefFail.stdout + rBriefFail.stderr);
  assert.match(rBriefFail.stdout, /agy-run:brief_failed/);
  assert.match(rBriefFail.stdout, /command_exit=0; no auto-rerun/);
  assert.equal(fs.readFileSync(counterFile, 'utf8').trim().split(/\r?\n/).length, 1);

  // 原命令输出含 NUL 的二进制字节：只报大小、类型、读取方式，不误报 brief_failed
  const binLog = path.join(cnDir, '二进制.png');
  const binCmd = '[Console]::OpenStandardOutput().Write([byte[]](0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x00,0x00), 0, 10); exit 0';
  const rBin = spawnSync(
    shellExe,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', runner, '-Command', binCmd, '-LogFile', binLog],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(rBin.status, 0, rBin.stdout + rBin.stderr);
  assert.doesNotMatch(rBin.stdout, /agy-run:brief_failed/);
  assert.match(rBin.stdout, /二进制\/含空字符/);
  assert.match(rBin.stdout, /type=png/);

  // -Command 模式下原生程序非零退出码（无显式 exit）必须透传，且无虚假 brief_failed
  const logNative = path.join(cnDir, 'native9.log');
  const rNative = spawnSync(
    shellExe,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', runner, '-Command', 'node --nonexistent-flag-999', '-LogFile', logNative],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(rNative.status, 9, rNative.stdout + rNative.stderr);
  assert.doesNotMatch(rNative.stdout, /agy-run:brief_failed/);
  assert.match(rNative.stdout, /原命令退出码 9/);
});

test('agy-dashboard 诊断洞察：高耗工具 Top-10 与缓存断崖脱敏输出', async (t) => {
  const d = makeTmp(t);
  const dir = path.join(d, 'private-session', '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const rows = [
    { type: 'USER_INPUT', created_at: '2026-12-20T01:00:00Z', step_index: 0 },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-20T01:00:05Z',
      step_index: 1,
      input_tokens: 10000,
      cache_read_tokens: 90000,
      output_tokens: 100,
      model: 'gemini-4-neon-high',
      tool_calls: [{ name: 'run_command' }],
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-20T01:00:06Z',
      step_index: 2,
      content: 'x'.repeat(12000),
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-20T01:00:35Z',
      step_index: 3,
      input_tokens: 105000,
      cache_read_tokens: 0,
      output_tokens: 50,
      model: 'gemini-4-hydrogen-high',
      tool_calls: [{ name: 'private-secret-tool-name with spaces' }],
    },
  ];
  fs.writeFileSync(path.join(dir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  const rep = await dashboard(d, '2026-12-20', '2026-12-21');
  assert.equal(rep.diagnostics.heavy_tools.length, 1);
  assert.equal(rep.diagnostics.heavy_tools[0].tool, 'run_command');
  assert.equal(rep.diagnostics.heavy_tools[0].estimatedToolTokens, 3000);
  assert.equal(rep.diagnostics.cache_drops.count, 1);
  assert.equal(rep.diagnostics.cache_drops.model_switch_count, 1);
  assert.doesNotMatch(html(rep) + JSON.stringify(rep), /private/);
});

test('install.ps1 -RegisterGemlatchMcp 幂等注册并保留已有 MCP 配置', (t) => {
  const d = makeTmp(t);
  const target = path.join(d, 'cfg');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(
    path.join(target, 'mcp_config.json'),
    JSON.stringify({ mcpServers: { keep_me: { command: 'node', args: ['a.js'] } } }),
    'utf8'
  );
  const shellExe = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
  const r = spawnSync(
    shellExe,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.resolve('install.ps1'), '-TargetRoot', target, '-Profile', 'core', '-RegisterGemlatchMcp'],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(r.status, 0, r.stderr);
  const cfg = JSON.parse(fs.readFileSync(path.join(target, 'mcp_config.json'), 'utf8'));
  assert.ok(cfg.mcpServers.keep_me);
  assert.ok(cfg.mcpServers.gemlatch);
  assert.match(cfg.mcpServers.gemlatch.args[0], /gemlatch-web\/scripts\/mcp-server\.mjs$/);
  assert.equal(fs.existsSync(path.join(target, 'scripts', 'agy-run.ps1')), true);
});
