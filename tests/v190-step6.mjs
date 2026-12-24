import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { evaluateNgrokTunnels, runDoctor } from '../gemlatch-web/handoff.mjs';

function makeTmp(t, prefix = 'agy-v190-s6-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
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

function extractPsFunc(filePath, funcName) {
  const text = fs.readFileSync(filePath, 'utf8');
  const startRe = new RegExp(`^function ${funcName}\\b`, 'm');
  const m = startRe.exec(text);
  assert.ok(m, `missing ${funcName} in ${filePath}`);
  const rest = text.slice(m.index);
  const nextFn = rest.slice(1).search(/^function\s+/m);
  return nextFn >= 0 ? rest.slice(0, nextFn + 1) : rest;
}

test('四处 ngrok 健康检查对同一组 mock 矩阵结果 100% 一致', async (t) => {
  const d = makeTmp(t);
  const expectedUrl = 'https://demo-tunnel.ngrok-free.dev';
  const targetPort = 3006;

  let currentTunnelsBody = { tunnels: [] };
  let dropTunnels = false;
  const mockSrv = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', delegate: true, version: '0.7.2', tools: 14, root: d }));
      return;
    }
    if (req.url === '/api/tunnels') {
      if (dropTunnels) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(currentTunnelsBody));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  mockSrv.listen(0, '127.0.0.1');
  await once(mockSrv, 'listening');
  t.after(() => mockSrv.close());
  const mockPort = mockSrv.address().port;
  const healthUrl = `http://127.0.0.1:${mockPort}/health`;
  const tunnelsUrl = `http://127.0.0.1:${mockPort}/api/tunnels`;

  const cfgPath = path.join(d, 'config.json');
  const keyFile = path.join(d, 'secret.key');
  fs.writeFileSync(keyFile, 'dummy-key', 'utf8');
  fs.writeFileSync(cfgPath, JSON.stringify({
    gatewayPort: targetPort,
    cdpPort: 1,
    proxyPort: 1,
    ngrokUrl: expectedUrl,
    keyFile,
    gemlatchExe: path.join(d, 'gemlatch.exe'),
    ngrokExe: path.join(d, 'ngrok.exe'),
    allowlist: path.join(d, 'allow.json'),
    ngrokConfig: path.join(d, 'ngrok.yml'),
    defaultRoot: d,
  }), 'utf8');

  const gemFn = extractPsFunc(path.resolve('gemlatch-web/run-gemlatch.ps1'), 'Get-GemStatus');
  const swarmFn = extractPsFunc(path.resolve('gemlatch-web/run-swarm.ps1'), 'Get-SwarmStatus');
  const ensurePath = path.resolve('gemlatch-web/ensure-gemlatch.ps1');

  const matrix = [
    { name: 'ok_127', body: { tunnels: [{ public_url: expectedUrl + '/', config: { addr: 'http://127.0.0.1:3006' } }] }, ok: true, reason: 'ok' },
    { name: 'ok_localhost', body: { tunnels: [{ public_url: expectedUrl, config: { addr: 'localhost:3006/' } }] }, ok: true, reason: 'ok' },
    { name: 'non_loopback_addr', body: { tunnels: [{ public_url: expectedUrl, config: { addr: 'http://192.168.1.5:3006' } }] }, ok: false, reason: 'port_mismatch' },
    { name: 'wrong_port', body: { tunnels: [{ public_url: expectedUrl, config: { addr: 'http://127.0.0.1:13006' } }] }, ok: false, reason: 'port_mismatch' },
    { name: 'wrong_url', body: { tunnels: [{ public_url: 'https://other.ngrok-free.dev', config: { addr: 'http://127.0.0.1:3006' } }] }, ok: false, reason: 'url_mismatch' },
    { name: 'empty_tunnels', body: { tunnels: [] }, ok: false, reason: 'no_tunnels' },
    { name: 'unreachable', drop: true, ok: false, reason: 'not_running' },
  ];

  for (const tc of matrix) {
    dropTunnels = Boolean(tc.drop);
    currentTunnelsBody = tc.body || { tunnels: [] };

    // 1) handoff.mjs pure + runDoctor
    if (!tc.drop) {
      const ev = evaluateNgrokTunnels(currentTunnelsBody, { expectedUrl, targetPort });
      assert.equal(ev.ok, tc.ok, `eval ${tc.name}`);
      assert.equal(ev.reason, tc.reason, `eval reason ${tc.name}`);
    }
    const doc = await runDoctor({ configPath: cfgPath, healthUrl, tunnelsUrl, cdpUrl: 'http://127.0.0.1:1/json/version', proxyPort: 1, timeoutMs: 800 });
    assert.equal(doc.ngrok_ok, tc.ok, `handoff ${tc.name}`);
    assert.equal(doc.ngrok_reason, tc.reason, `handoff reason ${tc.name}`);

    // 2) ensure-gemlatch.ps1 -CheckOnly
    const ensRes = await runPsAsync(`& '${ensurePath.replace(/'/g, "''")}' -ConfigPath '${cfgPath.replace(/'/g, "''")}' -TunnelsUrl '${tunnelsUrl}' -HealthUrl '${healthUrl}' -CheckOnly`);
    assert.equal(ensRes.code, 0, `ensure exit ${tc.name}: ${ensRes.stderr}`);
    const ensJson = JSON.parse(ensRes.stdout.trim());
    assert.equal(ensJson.ngrok_ok, tc.ok, `ensure ${tc.name}`);
    assert.equal(ensJson.ngrok_reason, tc.reason, `ensure reason ${tc.name}`);
    assert.equal(ensJson.gateway_ok, true, `ensure gw ${tc.name}`);
    assert.equal(ensJson.gateway_reason, 'ok', `ensure gw reason ${tc.name}`);

    // 3) run-gemlatch.ps1 Get-GemStatus
    const gemRes = await runPsAsync(`${gemFn}\nGet-GemStatus -ProxyHost '127.0.0.1' -ProxyPort 1 -Port ${targetPort} -CdpPort 1 -NgrokUrl '${expectedUrl}' -TunnelsUrl '${tunnelsUrl}' -HealthUrl '${healthUrl}' | ConvertTo-Json -Compress`);
    assert.equal(gemRes.code, 0, `gem exit ${tc.name}: ${gemRes.stderr}`);
    const gemJson = JSON.parse(gemRes.stdout.trim());
    assert.equal(gemJson.ngrok_ok, tc.ok, `gem ${tc.name}`);
    assert.equal(gemJson.ngrok_reason, tc.reason, `gem reason ${tc.name}`);

    // 4) run-swarm.ps1 Get-SwarmStatus
    const swRes = await runPsAsync(`${swarmFn}\nGet-SwarmStatus -ProxyHost '127.0.0.1' -ProxyPort 1 -Port ${targetPort} -CdpPort 1 -NgrokUrl '${expectedUrl}' -TunnelsUrl '${tunnelsUrl}' -HealthUrl '${healthUrl}' | ConvertTo-Json -Compress`);
    assert.equal(swRes.code, 0, `swarm exit ${tc.name}: ${swRes.stderr}`);
    const swJson = JSON.parse(swRes.stdout.trim());
    assert.equal(swJson.ngrok_ok, tc.ok, `swarm ${tc.name}`);
    assert.equal(swJson.ngrok_reason, tc.reason, `swarm reason ${tc.name}`);
  }
});
