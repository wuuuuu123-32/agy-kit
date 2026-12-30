import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';

import { evaluateAuthState } from '../gemlatch-web/web-auth.mjs';
import { detectLoginBarrier } from '../gemlatch-web/prepare-web.mjs';
import { detectGuestPageState } from '../gemlatch-web/background-text.mjs';
import {
  canRedispatch,
  computeLogicalTaskId,
  createHandoffJob,
  loadJobMeta,
  updateJobMeta,
  writeJsonAtomic,
} from '../gemlatch-web/handoff.mjs';
import { evaluateRecoveryProbe, selectRecoveryTab } from '../gemlatch-web/recover-chat.mjs';
import {
  createBatchLedger,
  estimateBatchRouting,
  formatBatchProgress,
  loadBatchLedger,
  recordUnitOutcome,
  saveBatchLedger,
  selectNextBatchAction,
  verifyBatchDeliverables,
} from '../gemlatch-web/batch-ledger.mjs';
import {
  canDesktopTakeoverWebJob,
  inspectDesktopCompliance,
  prepareCompliantDesktopDir,
} from '../gemlatch-web/desktop.mjs';
import { checkEffective } from '../scripts/agy-health.mjs';
import { tasks } from '../plugins/open-artifacts/scripts/tasks.mjs';

function spawnNodeAsync(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function encodeWsText(str) {
  const payload = Buffer.from(str, 'utf8');
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x81;
  hdr[1] = 126;
  hdr.writeUInt16BE(payload.length, 2);
  return Buffer.concat([hdr, payload]);
}

function decodeWsFrames(buf) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset] & 0x0f;
    const masked = (buf[offset + 1] & 0x80) !== 0;
    let len = buf[offset + 1] & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buf.length) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) break;
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + len > buf.length) break;
    let data = buf.subarray(pos + maskLen, pos + maskLen + len);
    if (masked) {
      const mask = buf.subarray(pos, pos + 4);
      const out = Buffer.alloc(len);
      for (let i = 0; i < len; i++) out[i] = data[i] ^ mask[i & 3];
      data = out;
    }
    if (opcode === 0x01) messages.push(data.toString('utf8'));
    offset = pos + maskLen + len;
  }
  return { messages, rest: buf.subarray(offset) };
}

function mkTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('1) 三态身份判断：头像放行、访客拦截、AccountChooser 不误认已登录、信号冲突判 unknown', () => {
  // 已登录头像链接（SignOutOptions / ManageAccount）不误拦
  const signedInCases = [
    { url: 'https://gemini.google.com/app?hl=en', signInHref: 'https://accounts.google.com/SignOutOptions?hl=en', hasAccountAvatar: true },
    { url: 'https://gemini.google.com/app?hl=en', signInHref: 'https://myaccount.google.com/ManageAccount', hasAccountAvatar: true },
  ];
  for (const sc of signedInCases) {
    assert.equal(evaluateAuthState(sc).auth_state, 'authenticated');
    assert.equal(detectLoginBarrier(['Neon'], 'Neon', sc).blocked, false);
    assert.equal(detectGuestPageState(sc).blocked, false);
  }

  // AccountChooser URL -> auth_required；AccountChooser 链接无正向信号 -> auth_unknown
  const acUrl = evaluateAuthState({ url: 'https://accounts.google.com/AccountChooser/signinchooser' });
  assert.equal(acUrl.auth_state, 'auth_required');
  assert.equal(acUrl.blocked, true);

  const acLink = evaluateAuthState({ url: 'https://gemini.google.com/app?hl=en', hasAccountChooserHref: true });
  assert.equal(acLink.auth_state, 'auth_unknown');
  assert.equal(acLink.reason, 'account_chooser_unconfirmed');
  assert.equal(acLink.blocked, true);

  // 真实访客 + 头像正向信号同时存在 -> auth_unknown (auth_signal_conflict)
  const conflict = evaluateAuthState({
    url: 'https://gemini.google.com/app?hl=en',
    hasAccountAvatar: true,
    guestBanner: true,
    bannerText: 'Sign in to save your activity',
  });
  assert.equal(conflict.auth_state, 'auth_unknown');
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.reason, 'auth_signal_conflict');
  assert.equal(conflict.blocked, true);
  assert.equal(detectLoginBarrier([], '', { url: 'https://gemini.google.com/app?hl=en', hasAccountAvatar: true, guestBanner: true }).auth_state, 'auth_unknown');
  assert.equal(detectGuestPageState({ url: 'https://gemini.google.com/app?hl=en', hasAccountAvatar: true, guestBanner: true }).auth_state, 'auth_unknown');
});

test('2) 新标签页就绪检查：缺模型按钮精确报 missing_items，不跨标签复用', async (t) => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{
        id: 'TAB_EMPTY',
        type: 'page',
        url: 'https://gemini.google.com/app?hl=en',
        webSocketDebuggerUrl: `ws://127.0.0.1:${srv.address().port}/ws`,
      }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const sockets = new Set();
  srv.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let rx = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      const { messages, rest } = decodeWsFrames(rx);
      rx = rest;
      for (const m of messages) {
        const msg = JSON.parse(m);
        const expr = String(msg.params?.expression || '');
        const value = expr === 'location.href'
          ? 'https://gemini.google.com/app?hl=en'
          : JSON.stringify({
              url: 'https://gemini.google.com/app?hl=en',
              lang: 'en',
              hasServiceLoginLink: false,
              hasAccountAvatar: true,
              hasModelButton: false,
              modelButtonText: '',
              hasEditor: true,
              hasSendButton: false,
              uiReady: true,
            });
        socket.write(encodeWsText(JSON.stringify({ id: msg.id, result: { result: { value } } })));
      }
    });
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => { for (const s of sockets) { try { s.destroy(); } catch {} } srv.close(); });

  const r = await spawnNodeAsync([
    path.resolve('gemlatch-web/prepare-web.mjs'),
    String(srv.address().port),
    '--timeout-ms', '5000',
    '--model', 'Neon',
    '--no-nav',
  ]);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert.equal(out.reason, 'model_button_not_found');
  assert.deepEqual(out.missing_items, ['model_button']);
  assert.equal(out.auth_state, 'authenticated');
});

test('3) 专用窗口归属保护：排除个人 Chrome / 子进程 / 未授权关闭 / 冲突端口', () => {
  const quietScript = path.resolve('gemlatch-web/quiet-browser.ps1');
  const psCmd = `
$ErrorActionPreference='Stop'
. '${quietScript.replace(/'/g, "''")}'
$exe = Join-Path $env:TEMP 'chrome-test.exe'
$ded = Join-Path $env:TEMP 'gemlatch-profile-test'
$personal = Join-Path $env:LOCALAPPDATA 'Google\\Chrome\\User Data'
$procs = @(
  [pscustomobject]@{ ProcessId = 101; ExecutablePath = $exe; CommandLine = ('"' + $exe + '" "--user-data-dir=' + $personal + '"') },
  [pscustomobject]@{ ProcessId = 102; ExecutablePath = $exe; CommandLine = ('"' + $exe + '" "--user-data-dir=' + $ded + '" --type=renderer') },
  [pscustomobject]@{ ProcessId = 103; ExecutablePath = $exe; CommandLine = ('"' + $exe + '" "--user-data-dir=' + $ded + '"') }
)
$closedIds = @()
$rNoAuth = Close-IdleDedicatedChrome -Port 9999 -Profile $ded -Exe $exe -LockHeld $true -AllowCloseVisible $false -ProcessList $procs -ListenerPid 0
$rConflict = Close-IdleDedicatedChrome -Port 9999 -Profile $ded -Exe $exe -LockHeld $true -AllowCloseVisible $true -ProcessList $procs -ListenerPid 101
$rOk = Close-IdleDedicatedChrome -Port 9999 -Profile $ded -Exe $exe -LockHeld $true -AllowCloseVisible $true -ProcessList $procs -ListenerPid 0 -CloseAction { param($pidInt,$info) $script:closedIds += $pidInt; return $true }
@{
  noAuth = $rNoAuth.reason
  conflict = $rConflict.reason
  okAction = $rOk.action
  closedIds = @($closedIds)
} | ConvertTo-Json -Compress
`;
  const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd], { encoding: 'utf8', windowsHide: true });
  assert.equal(res.status, 0, res.stderr);
  const data = JSON.parse(res.stdout.trim());
  assert.equal(data.noAuth, 'visible_close_not_authorized');
  assert.equal(data.conflict, 'quiet_browser_conflict');
  assert.equal(data.okAction, 'closed_gracefully');
  assert.deepEqual(data.closedIds, [103]);
});

test('4) 防重派规则与原子台账：logical_task_id 确定性、点击后/send_unknown 零重派', () => {
  const tmp = mkTmp('v192-ledger-');
  try {
    const work = path.join(tmp, 'work');
    const jobs = path.join(tmp, 'jobs');
    // 即使 TEMP 落在真实工作树内，交接也只能改动自己的模拟仓库。
    fs.mkdirSync(path.join(work, '.git'), { recursive: true });
    const id1 = computeLogicalTaskId({ batchId: 'b1', taskKey: 'd1', inputVersion: 'v1', outputSpecHash: 'h1' });
    const id2 = computeLogicalTaskId({ batchId: 'b1', taskKey: 'd1', inputVersion: 'v1', outputSpecHash: 'h1' });
    const id3 = computeLogicalTaskId({ batchId: 'b1', taskKey: 'd1', inputVersion: 'v2', outputSpecHash: 'h1' });
    assert.equal(id1, id2);
    assert.notEqual(id1, id3);

    const meta = createHandoffJob({ workdir: work, prompt: 'demo', jobsDir: jobs, outFile: 'out.md' });
    assert.equal(canRedispatch(meta).allowed, true);

    const submitting = updateJobMeta(meta.job_id, { stage: 'submitting', clicked: false }, jobs);
    assert.equal(canRedispatch(submitting).allowed, false);

    const unknown = updateJobMeta(meta.job_id, { stage: 'send_unknown', status: 'background_send_unknown', clicked: true }, jobs);
    assert.equal(canRedispatch(unknown).allowed, false);
    assert.equal(loadJobMeta(meta.job_id, jobs).stage, 'send_unknown');

    const desktopCheck = canDesktopTakeoverWebJob(unknown);
    assert.equal(desktopCheck.allowed, false);
    assert.equal(desktopCheck.reason, 'forbid_takeover_unresolved_web_job');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5) 提取诊断细分：无进展超时、缺复制按钮、错结束标记不覆写旧成品且无正文泄露', async (t) => {
  const tmp = mkTmp('v192-ext-');
  const chatId = '2222222222222222';
  const url = `https://gemini.google.com/app/${chatId}`;
  let scenario = 'copy_missing';

  const srv = http.createServer((req, res) => {
    if (req.url === '/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 'T1', type: 'page', url, webSocketDebuggerUrl: `ws://127.0.0.1:${srv.address().port}/ws` }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const sockets = new Set();
  srv.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let rx = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      const { messages, rest } = decodeWsFrames(rx);
      rx = rest;
      for (const m of messages) {
        const msg = JSON.parse(m);
        let value;
        if (msg.params?.awaitPromise) {
          value = scenario === 'wrong_marker'
            ? { ok: true, page: url, method: 'clipboard_hook', foundBtn: true, responseCount: 1, text: '公式 $E=mc^2$ 秘密正文不应打印\nAGY_END: wrong000' }
            : { ok: false, method: 'none', foundBtn: false, responseCount: 1, text: '' };
        } else {
          value = scenario === 'stall'
            ? { ready: false, stopVisible: true, responseCount: 1, copyBtnCount: 0, bodyLen: 50, pageUrl: url }
            : { ready: false, stopVisible: false, responseCount: 1, copyBtnCount: 0, bodyLen: 50, pageUrl: url };
          if (scenario === 'wrong_marker') {
            value = { ready: true, stopVisible: false, responseCount: 1, copyBtnCount: 1, bodyLen: 120, pageUrl: url };
          }
        }
        socket.write(encodeWsText(JSON.stringify({ id: msg.id, result: { result: { value } } })));
      }
    });
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => { for (const s of sockets) { try { s.destroy(); } catch {} } srv.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

  const extractScript = path.resolve('gemlatch-web/extract-last-reply.mjs');
  const existing = path.join(tmp, 'final.md');
  fs.writeFileSync(existing, 'OLD_VERIFIED_CONTENT\n', 'utf8');

  // 缺复制按钮（无进展超时触发）
  scenario = 'copy_missing';
  const r1 = await spawnNodeAsync([extractScript, path.join(tmp, 'p1.md'), url, String(srv.address().port), 'abc123', '--timeout-ms', '12000', '--no-progress-ms', '3000']);
  assert.notEqual(r1.code, 0);
  const j1 = JSON.parse(r1.stdout.trim());
  assert.equal(j1.reason, 'copy_button_missing');
  assert.equal(j1.can_recover, true);
  assert.equal(j1.signals.body_len_bucket, '1-256');

  // 慢生成无进展超时
  scenario = 'stall';
  const r2 = await spawnNodeAsync([extractScript, path.join(tmp, 'p2.md'), url, String(srv.address().port), 'abc123', '--timeout-ms', '12000', '--no-progress-ms', '3000']);
  assert.notEqual(r2.code, 0);
  const j2 = JSON.parse(r2.stdout.trim());
  assert.equal(j2.reason, 'no_progress_timeout');
  assert.equal(typeof j2.last_progress_ms, 'number');

  // 错结束标记不覆盖旧文件且不回显正文
  scenario = 'wrong_marker';
  const r3 = await spawnNodeAsync([extractScript, existing, url, String(srv.address().port), 'abc123', '--timeout-ms', '8000']);
  assert.notEqual(r3.code, 0);
  const j3 = JSON.parse(r3.stdout.trim());
  assert.equal(j3.reason, 'task_marker_mismatch');
  assert.ok(!r3.stdout.includes('秘密正文不应打印'));
  assert.equal(fs.readFileSync(existing, 'utf8'), 'OLD_VERIFIED_CONTENT\n');
});

test('6) 原单只读恢复：优先 targetId、重建重开、跳转首页不误报已删除、标识不符拒绑', () => {
  const url = 'https://gemini.google.com/app/3333333333333333';
  assert.equal(selectRecoveryTab([{ id: 'A', type: 'page', url }, { id: 'B', type: 'page', url }], { chatUrl: url, targetId: 'B' }).mode, 'matched_target');
  assert.equal(selectRecoveryTab([{ id: 'A', type: 'page', url }, { id: 'B', type: 'page', url }], { chatUrl: url }).mode, 'ambiguous');
  assert.equal(selectRecoveryTab([], { chatUrl: url }).mode, 'reopen_needed');

  const redirected = evaluateRecoveryProbe({
    expectedUrl: url,
    currentUrl: 'https://gemini.google.com/app',
    authState: { blocked: false },
    markerFound: false,
    hasUserTurns: false,
  });
  assert.equal(redirected.ok, false);
  assert.equal(redirected.status, 'needs_review');
  assert.equal(redirected.reason, 'chat_inaccessible_or_redirected');
  assert.ok(!/deleted|已删除/i.test(JSON.stringify(redirected)));

  const wrongChat = evaluateRecoveryProbe({
    expectedUrl: url,
    currentUrl: url,
    authState: { blocked: false },
    markerFound: false,
    hasUserTurns: true,
  });
  assert.equal(wrongChat.ok, false);
  assert.equal(wrongChat.reason, 'run_marker_not_found_in_chat');

  const okProbe = evaluateRecoveryProbe({
    expectedUrl: url,
    currentUrl: url,
    authState: { blocked: false },
    markerFound: true,
    hasUserTurns: true,
  });
  assert.equal(okProbe.ok, true);
  assert.equal(okProbe.stage, 'accepted');
});

test('7) 9 天拆 11 批合成任务：pilot 先行、第 3 批中断禁重派、共同故障整批暂停、未知用量不补零', () => {
  const tmp = mkTmp('v192-batch-');
  try {
    const units = Array.from({ length: 11 }, (_, i) => ({
      day_id: `day_${Math.min(9, Math.floor((i * 9) / 11) + 1)}`,
      batch_id: `b_${String(i + 1).padStart(2, '0')}`,
      unit_id: `u_${String(i + 1).padStart(2, '0')}`,
      out_file: `out/u_${i + 1}.md`,
      estimated_chars: 1800,
    }));
    const ledger = createBatchLedger({ batchGroupId: 'discrete_9d', units });
    assert.equal(ledger.routing.planned_channel, 'gemlatch_background');
    assert.equal(ledger.web_usage, 'unknown');

    // Pilot 先行
    assert.equal(selectNextBatchAction(ledger).action, 'dispatch_pilot');
    recordUnitOutcome(ledger, 'u_01', { stage: 'verified', status: 'completed', clicked: true });
    recordUnitOutcome(ledger, 'u_02', { stage: 'verified', status: 'completed', clicked: true });
    recordUnitOutcome(ledger, 'u_03', { stage: 'send_unknown', status: 'background_send_unknown', clicked: true });

    const ledgerPath = path.join(tmp, 'batch.json');
    saveBatchLedger(ledgerPath, ledger);
    const reloaded = loadBatchLedger(ledgerPath);
    const next = selectNextBatchAction(reloaded);
    assert.equal(next.action, 'recover_or_review');
    assert.equal(next.unit.unit_id, 'u_03');
    assert.equal(next.forbid_redispatch, true);

    const prog = formatBatchProgress(reloaded);
    assert.match(prog.summary, /11 批中/);
    assert.equal(prog.web_usage, 'unknown');
    assert.equal(prog.agy_measured_usage.orchestration_tokens, null);

    // 恢复后继续到 b_04；独立内容故障仅隔离对应单元；共同环境故障整批暂停
    recordUnitOutcome(reloaded, 'u_03', { stage: 'verified', status: 'completed' });
    recordUnitOutcome(reloaded, 'u_04', { stage: 'extracted', last_reason: 'incomplete_document' });
    assert.equal(reloaded.paused, false);
    assert.equal(selectNextBatchAction(reloaded).unit.unit_id, 'u_05');

    recordUnitOutcome(reloaded, 'u_05', { stage: 'needs_review', last_reason: 'auth_required' });
    assert.equal(reloaded.paused, true);
    assert.equal(selectNextBatchAction(reloaded).action, 'pause_batch');

    // 交付检查
    const work = path.join(tmp, 'ws');
    fs.mkdirSync(path.join(work, 'out'), { recursive: true });
    for (const u of reloaded.units) fs.writeFileSync(path.join(work, u.out_file), 'ok\n', 'utf8');
    const ver = verifyBatchDeliverables(reloaded, work);
    assert.equal(ver.structural_ok, false);
    assert.equal(ver.verified_count, 3);
    assert.equal(ver.content_approved_count, 0);

    const devRoute = estimateBatchRouting({ units, actualChannel: 'native_subagent', deviationReason: 'manual_override', nativeSubagentCalls: 3 });
    assert.equal(devRoute.deviated, true);
    assert.equal(devRoute.native_subagent_calls, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('8) Desktop 合规目录：不合规且空闲时创建新空目录并保留旧目录，活动/已停止队列不干扰', () => {
  const tmp = mkTmp('v192-desk-');
  try {
    const badDir = path.join(tmp, 'bad_name_dir');
    fs.mkdirSync(badDir);
    fs.writeFileSync(path.join(badDir, 'keep.txt'), 'old', 'utf8');

    const cBad = inspectDesktopCompliance({ root: badDir });
    assert.equal(cBad.dir_ready, false);
    assert.ok(cBad.issues.includes('invalid_dir_name'));

    const prep = prepareCompliantDesktopDir({ currentRoot: badDir, baseParentDir: tmp, suffix: 'safe2026' });
    assert.equal(prep.ok, true);
    assert.equal(prep.created, true);
    assert.equal(prep.previous_preserved, true);
    assert.equal(prep.env_changed, false);
    assert.equal(prep.relay_armed, false);
    assert.equal(fs.readFileSync(path.join(badDir, 'keep.txt'), 'utf8'), 'old');
    assert.equal(prep.compliance.dir_ready, true);

    // 活动队列拒绝切换/重建
    fs.writeFileSync(path.join(badDir, 'ARMED'), 'job1', 'utf8');
    const refused = prepareCompliantDesktopDir({ currentRoot: badDir, baseParentDir: tmp, suffix: 'safe9999' });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'queue_active');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('9) install.ps1 热修漂移防护：默认备份并跳过本地热修，-ForceOverwriteDrifted 备份后覆盖', () => {
  const tmp = mkTmp('v192-inst-');
  try {
    const target = path.join(tmp, 'target');
    const installPs = path.resolve('install.ps1');
    const r1 = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installPs, '-TargetRoot', target, '-Profile', 'core', '-SyncGlobalRules'], { encoding: 'utf8', windowsHide: true });
    assert.equal(r1.status, 0, r1.stderr);

    const hotfixFile = path.join(target, 'skills', 'gemlatch-web', 'scripts', 'prepare-web.mjs');
    const orig = fs.readFileSync(hotfixFile, 'utf8');
    fs.writeFileSync(hotfixFile, orig + '\n// local hotfix marker\n', 'utf8');

    const r2 = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installPs, '-TargetRoot', target, '-Profile', 'core', '-SyncGlobalRules'], { encoding: 'utf8', windowsHide: true });
    assert.equal(r2.status, 0, r2.stderr);
    assert.ok(fs.readFileSync(hotfixFile, 'utf8').includes('local hotfix marker'), 'drifted hotfix should be skipped');
    assert.match(r2.stdout, /skipped 1 drifted file/i);

    const r3 = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installPs, '-TargetRoot', target, '-Profile', 'core', '-SyncGlobalRules', '-ForceOverwriteDrifted'], { encoding: 'utf8', windowsHide: true });
    assert.equal(r3.status, 0, r3.stderr);
    assert.ok(!fs.readFileSync(hotfixFile, 'utf8').includes('local hotfix marker'), 'force should overwrite after backup');
    assert.ok(fs.existsSync(path.join(target, '.state', 'agy-install-manifest.json')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('10) agy-health --effective 与任务中心：排除模拟单、显式证据、未知值不补零、显示阶段与禁重派', async () => {
  const tmp = mkTmp('v192-health-');
  try {
    const gemHome = path.join(tmp, '.gemini');
    const jobsDir = path.join(gemHome, 'antigravity', 'plugin_data', 'gemlatch-jobs');
    const cwd = path.join(tmp, 'ws');
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(path.join(gemHome, 'config'), { recursive: true });
    fs.writeFileSync(path.join(gemHome, 'config', 'GEMINI.md'), '<!-- AGY-KIT:BEGIN -->\nagy-health.mjs --effective\n<!-- AGY-KIT:END -->\n', 'utf8');

    const realId = 'gl_20261225_010000_aaaaaa';
    const dryId = 'gl_20261225_010100_bbbbbb';
    writeJsonAtomic(path.join(jobsDir, `${realId}.json`), {
      job_id: realId,
      workdir: cwd,
      status: 'background_send_unknown',
      stage: 'send_unknown',
      extract_reason: 'copy_button_missing',
      can_recover: true,
      clicked: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    writeJsonAtomic(path.join(jobsDir, `${dryId}.json`), {
      job_id: dryId,
      workdir: cwd,
      status: 'dry_run',
      is_synthetic: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    const ef = checkEffective({ geminiHome: gemHome, workspace: cwd, env: {} });
    assert.equal(ef.summary.synthetic_jobs_excluded, 1);
    assert.equal(ef.desktop_compliance.env_configured, false);
    const mcpMod = ef.modules.find((m) => m.id === 'gemlatch_mcp_channel');
    assert.ok(mcpMod.evidence && typeof mcpMod.evidence.kind === 'string');
    assert.ok(typeof mcpMod.status_bucket === 'string');

    const taskRes = await tasks({ cwd, conversationId: 'c1', dirs: [] }, { AGY_JOBS_DIR: jobsDir });
    const row = taskRes.rows.find((r) => r.id === realId);
    assert.ok(row);
    assert.equal(row.stage, 'send_unknown');
    assert.equal(row.reason, 'copy_button_missing');
    assert.equal(row.can_recover, true);
    assert.equal(row.forbid_redispatch, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
