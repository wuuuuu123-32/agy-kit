import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { detectLoginBarrier } from '../gemlatch-web/prepare-web.mjs';
import { detectGuestPageState } from '../gemlatch-web/background-text.mjs';
import {
  CORE_GEMLATCH_TOOLS,
  DELEGATE_GEMLATCH_TOOLS,
  STANDARD_ERROR_CODES,
  buildModelIdentity,
  classifyErrorCode,
  evaluateGatewayHealth,
} from '../gemlatch-web/handoff.mjs';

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

function runPsAsync(script) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      windowsHide: true,
    });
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
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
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
    } else if (len === 127) {
      break;
    }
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

test('C0 访客态与登录墙检测（prepare-web + background-text）', () => {
  // 已登录正常页面放行
  assert.equal(detectLoginBarrier(['Neon', 'Helium'], 'Neon', { url: 'https://gemini.google.com/app?hl=en' }).blocked, false);
  assert.equal(detectGuestPageState({ url: 'https://gemini.google.com/app?hl=en', bannerText: '' }).blocked, false);

  // 访客态链接 / 中英文横幅全部 Fail-Closed 拦截
  const guestCases = [
    { hasServiceLoginLink: true },
    { signInHref: 'https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com' },
    { signInHref: 'https://accounts.google.com/v3/signin/identifier' },
    { bannerText: 'Sign in to save your activity on Gemini' },
    { bannerText: '登录即可保存活动记录' },
    { guestBanner: true },
  ];
  for (const c of guestCases) {
    const r1 = detectLoginBarrier(['Neon'], 'Neon', c);
    assert.equal(r1.blocked, true, JSON.stringify(c));
    assert.equal(r1.reason, 'guest_session_blocked');
    assert.equal(r1.standard_error, 'auth_required');

    const r2 = detectGuestPageState(c);
    assert.equal(r2.blocked, true, JSON.stringify(c));
    assert.equal(r2.reason, 'guest_session_blocked');
    assert.equal(r2.standard_error, 'auth_required');
  }
});

test('B1 GemLatch 0.8.x 按工具名能力检测 + 0.7.2 回滚兼容（handoff + run-swarm）', async (t) => {
  const fullTools = [...CORE_GEMLATCH_TOOLS, ...DELEGATE_GEMLATCH_TOOLS, 'batch_submit'];

  // 1) v0.7.2 回滚态（无 tool_names，tools=14）
  const legacy = evaluateGatewayHealth({ status: 'ok', delegate: true, version: '0.7.2', tools: 14, root: 'E:/demo' });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.version_ok, true);
  assert.equal(legacy.capability_mode, 'legacy_count_only');
  assert.equal(legacy.has_code_context, false);

  // 2) v0.8.1 按 tool_names 放行（即使 tools=12 < 14）
  const v081 = evaluateGatewayHealth({
    status: 'ok',
    delegate: true,
    version: '0.8.1',
    tools: 12,
    tool_names: fullTools,
    web_lead: false,
    root: 'E:/demo',
  });
  assert.equal(v081.ok, true);
  assert.equal(v081.version_ok, true);
  assert.equal(v081.capability_mode, 'tool_names');
  assert.equal(v081.has_code_context, true);
  assert.deepEqual(v081.missing_tools, []);

  // 3) 缺失 code_context 或 get_pending_task -> capability_missing
  const missing = evaluateGatewayHealth({
    status: 'ok',
    delegate: true,
    version: '0.8.1',
    tools: 10,
    tool_names: fullTools.filter((n) => n !== 'code_context' && n !== 'get_pending_task'),
  });
  assert.equal(missing.version_ok, false);
  assert.equal(missing.reason, 'capability_missing');
  assert.deepEqual(missing.missing_tools, ['code_context', 'get_pending_task']);

  // 4) web_lead 意外开启 -> web_lead_enabled + forbidWebLead 阻断
  const wl = evaluateGatewayHealth(
    { status: 'ok', delegate: true, version: '0.8.1', tools: 12, tool_names: fullTools, web_lead: true },
    { forbidWebLead: true }
  );
  assert.equal(wl.web_lead_enabled, true);
  assert.equal(wl.version_ok, false);
  assert.equal(wl.reason, 'web_lead_unexpected');

  // 5) run-swarm.ps1 Get-SwarmStatus 对齐验证（mock /health）
  let healthBody = {};
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url === '/health' ? healthBody : { tunnels: [] }));
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => srv.close());
  const port = srv.address().port;
  const swText = fs.readFileSync(path.resolve('gemlatch-web/run-swarm.ps1'), 'utf8');
  const mSemver = swText.match(/function Test-SemverAtLeast[\s\S]*?(?=\r?\nfunction Get-SwarmStatus)/);
  const mStatus = swText.match(/function Get-SwarmStatus[\s\S]*?(?=\r?\nfunction Test-SwarmManifest)/);
  assert.ok(mSemver && mStatus, 'failed to extract Get-SwarmStatus helpers');

  for (const sc of [
    { name: 'v072', body: { status: 'ok', delegate: true, version: '0.7.2', tools: 14 }, capable: true, mode: 'legacy_count_only' },
    { name: 'v081', body: { status: 'ok', delegate: true, version: '0.8.1', tools: 12, tool_names: fullTools, web_lead: false }, capable: true, mode: 'tool_names' },
    { name: 'missing', body: { status: 'ok', delegate: true, version: '0.8.1', tools: 11, tool_names: fullTools.filter((n) => n !== 'code_context') }, capable: false, mode: 'tool_names' },
  ]) {
    healthBody = sc.body;
    const ps = await runPsAsync(`${mSemver[0]}\n${mStatus[0]}\nGet-SwarmStatus -ProxyHost '127.0.0.1' -ProxyPort 1 -Port 3006 -CdpPort 1 -NgrokUrl '' -TunnelsUrl 'http://127.0.0.1:${port}/tunnels' -HealthUrl 'http://127.0.0.1:${port}/health' | ConvertTo-Json -Compress`);
    assert.equal(ps.code, 0, ps.stderr);
    const out = JSON.parse(ps.stdout.trim());
    assert.equal(out.gateway_capable, sc.capable, sc.name);
    assert.equal(out.gateway_capability_mode, sc.mode, sc.name);
    if (sc.name === 'missing') {
      assert.equal(out.gateway_reason, 'capability_missing');
      assert.deepEqual(out.gateway_missing_tools, ['code_context']);
    }
  }
});

test('B2 cleanup-chat.mjs --dry-run 与活跃生成 Stop 保护（mock CDP WS）', async (t) => {
  const chatId = '0123456789abcdef';
  const targetId = 'TARGET_LOCKED_01';
  let activeGenerating = false;
  let wsConnectedCount = 0;

  const srv = http.createServer((req, res) => {
    if (req.url === '/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        {
          id: targetId,
          type: 'page',
          url: `https://gemini.google.com/app/${chatId}`,
          webSocketDebuggerUrl: `ws://127.0.0.1:${srv.address().port}/ws`,
        },
      ]));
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
    wsConnectedCount++;
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    let rx = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      const { messages, rest } = decodeWsFrames(rx);
      rx = rest;
      for (const m of messages) {
        const msg = JSON.parse(m);
        const expr = String(msg.params?.expression || '');
        let value = null;
        if (expr.includes('Stop')) {
          value = activeGenerating;
        } else if (expr.includes('Open sidebar')) {
          value = null;
        } else if (expr.includes('ELIGIBLE_DRY_RUN')) {
          value = 'ELIGIBLE_DRY_RUN';
        }
        socket.write(encodeWsText(JSON.stringify({ id: msg.id, result: { result: { value } } })));
      }
    });
  });

  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => {
    for (const s of sockets) { try { s.destroy(); } catch {} }
    srv.close();
  });
  const cdpPort = String(srv.address().port);
  const cleanupScript = path.resolve('gemlatch-web/cleanup-chat.mjs');

  // 1) --target-id 不匹配时拒绝且不建 WS
  const rMismatch = await spawnNodeAsync([cleanupScript, chatId, cdpPort, '--target-id', 'WRONG_TARGET', '--dry-run']);
  assert.equal(rMismatch.code, 2);
  assert.equal(JSON.parse(rMismatch.stdout).reason, 'target_id_mismatch');
  assert.equal(wsConnectedCount, 0);

  // 2) 正常 --dry-run 返回 eligible:true
  const rDry = await spawnNodeAsync([cleanupScript, chatId, cdpPort, '--target-id', targetId, '--dry-run']);
  assert.equal(rDry.code, 0, rDry.stdout + rDry.stderr);
  const dryJson = JSON.parse(rDry.stdout);
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.dry_run, true);
  assert.equal(dryJson.eligible, true);
  assert.equal(dryJson.reason, 'dry_run_eligible');

  // 3) 活跃生成中（Stop 按钮可见）Fail-Closed 拒绝
  activeGenerating = true;
  const rBusy = await spawnNodeAsync([cleanupScript, chatId, cdpPort, '--target-id', targetId, '--dry-run']);
  assert.equal(rBusy.code, 2, rBusy.stdout + rBusy.stderr);
  assert.equal(JSON.parse(rBusy.stdout).reason, 'CHAT_ACTIVE_GENERATING');
});

test('B3 三态模型身份核验与标准化错误枚举', () => {
  const unv = buildModelIdentity({});
  assert.equal(unv.verification_level, 'unverified');
  assert.equal(unv.model_mismatch, null);

  const selOnly = buildModelIdentity({ requestedModel: 'auto', selectedModel: 'Neon' });
  assert.equal(selOnly.verification_level, 'selection_only');
  assert.equal(selOnly.response_model, null);
  assert.equal(selOnly.model_mismatch, null);

  const okVer = buildModelIdentity({ requestedModel: 'Neon', selectedModel: 'Neon', responseModel: 'neon' });
  assert.equal(okVer.verification_level, 'response_verified');
  assert.equal(okVer.model_mismatch, false);

  const badVer = buildModelIdentity({ requestedModel: 'Neon', selectedModel: 'Neon', responseModel: 'Helium' });
  assert.equal(badVer.verification_level, 'response_verified');
  assert.equal(badVer.model_mismatch, true);

  assert.equal(Object.keys(STANDARD_ERROR_CODES).length, 8);
  assert.equal(classifyErrorCode('background_send_unknown').code, 'send_unknown');
  assert.equal(classifyErrorCode('send_unknown').allow_retry, false);
  assert.equal(classifyErrorCode('not_logged_in').code, 'auth_required');
  assert.equal(classifyErrorCode('not_logged_in').allow_retry, false);
  assert.equal(classifyErrorCode('guest_session_blocked').code, 'guest_session_blocked');
  assert.equal(classifyErrorCode('guest_session_blocked').allow_retry, false);
  assert.equal(classifyErrorCode('incomplete_document').code, 'result_incomplete');
  assert.equal(classifyErrorCode('model_unverified').code, 'model_mismatch');
  assert.equal(classifyErrorCode('gateway_version_mismatch').code, 'capability_missing');
  assert.equal(classifyErrorCode('unverified_chat_ownership').code, 'cleanup_skipped');
  assert.equal(classifyErrorCode('context_length_exceeded').code, 'context_length_exceeded');
});
