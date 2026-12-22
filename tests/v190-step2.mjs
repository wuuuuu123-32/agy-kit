import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkEffective } from '../scripts/agy-health.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v190-s2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function hasActiveBringToFront(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  return text.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) return false;
    return /Page\.bringToFront/.test(trimmed);
  });
}

test('静态审计：后台通道脚本均无默认 Page.bringToFront', () => {
  for (const name of ['extract-last-reply.mjs', 'cleanup-chat.mjs', 'background-text.mjs']) {
    const p = path.join(repoRoot, 'gemlatch-web', name);
    assert.equal(hasActiveBringToFront(p), false, `${name} 仍包含 Page.bringToFront`);
  }
});

test('extract-last-reply 运行时全程不发送 Page.bringToFront', (t) => {
  const d = makeTmp(t);
  const outFile = path.join(d, 'reply.md');
  const methodsFile = path.join(d, 'methods.json');
  const runnerFile = path.join(d, 'run-extract-mock.mjs');
  const extractUrl = 'file:///' + path.join(repoRoot, 'gemlatch-web', 'extract-last-reply.mjs').replace(/\\/g, '/');

  fs.writeFileSync(
    runnerFile,
    `
import fs from 'node:fs';
const methods = [];
const hexId = '1111111111111111';
const url = 'https://gemini.google.com/app/' + hexId;
const tab = { id: 'tab-1', type: 'page', url, webSocketDebuggerUrl: 'mock' };
globalThis.fetch = async () => ({ json: async () => [tab] });
const origTimeout = setTimeout;
globalThis.setTimeout = (fn, ms) => origTimeout(fn, ms === 1000 ? 0 : ms);
globalThis.WebSocket = class extends EventTarget {
  constructor() {
    super();
    queueMicrotask(() => this.dispatchEvent(new Event('open')));
  }
  send(raw) {
    const { id, method, params } = JSON.parse(raw);
    methods.push(method);
    const body = '静音测试正文'.repeat(10) + '\\nAGY_END: abc';
    const value = params.awaitPromise
      ? { ok: true, page: url, method: 'clipboard_hook', text: body }
      : true;
    queueMicrotask(() =>
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result: { result: { value } } }) }))
    );
  }
  close() {}
};
process.on('exit', () => {
  fs.writeFileSync(${JSON.stringify(methodsFile)}, JSON.stringify(methods), 'utf8');
});
process.argv = ['node', 'extract', ${JSON.stringify(outFile)}, url, '9999', 'abc', '--wait-done', '--timeout-ms', '8000'];
await import(${JSON.stringify(extractUrl)});
`,
    'utf8'
  );

  const r = spawnSync(process.execPath, [runnerFile], { encoding: 'utf8', timeout: 8000 });
  assert.equal(r.status, 0, r.stdout + '\n' + r.stderr);
  assert.equal(fs.existsSync(outFile), true);
  const methods = JSON.parse(fs.readFileSync(methodsFile, 'utf8'));
  assert.equal(methods.includes('Page.bringToFront'), false, `检测到前台激活调用: ${methods.join(', ')}`);
  assert.ok(methods.includes('Runtime.evaluate'));
});

test('cleanup-chat.mjs 严格校验 --target-id 并拒绝重复标签页', async (t) => {
  const hexId = '2222222222222222';
  const chatUrl = 'https://gemini.google.com/app/' + hexId;
  let tabs = [{ id: 'tab-real-1', type: 'page', url: chatUrl, webSocketDebuggerUrl: 'ws://127.0.0.1:1/mock' }];

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(tabs));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const script = path.join(repoRoot, 'gemlatch-web', 'cleanup-chat.mjs');

  const runNodeAsync = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('timeout'));
      }, 6000);
      child.stdout.on('data', (c) => (stdout += c.toString('utf8')));
      child.stderr.on('data', (c) => (stderr += c.toString('utf8')));
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
    });

  // 1) --target-id 不匹配 -> exit 2 target_id_mismatch
  const rMismatch = await runNodeAsync([script, chatUrl, String(port), '--target-id', 'tab-wrong-9']);
  assert.equal(rMismatch.status, 2, rMismatch.stdout + '\n' + rMismatch.stderr);
  const jMismatch = JSON.parse(rMismatch.stdout.trim());
  assert.equal(jMismatch.ok, false);
  assert.equal(jMismatch.reason, 'target_id_mismatch');

  // 2) 重复同会话标签页 -> exit 1 duplicate_gemini_tab
  tabs = [
    { id: 'tab-real-1', type: 'page', url: chatUrl, webSocketDebuggerUrl: 'ws://127.0.0.1:1/mock' },
    { id: 'tab-real-2', type: 'page', url: chatUrl, webSocketDebuggerUrl: 'ws://127.0.0.1:1/mock' },
  ];
  const rDup = await runNodeAsync([script, chatUrl, String(port)]);
  assert.equal(rDup.status, 1, rDup.stdout + '\n' + rDup.stderr);
  const jDup = JSON.parse(rDup.stdout.trim());
  assert.equal(jDup.ok, false);
  assert.equal(jDup.reason, 'duplicate_gemini_tab');
});

test('Get-CdpChatSnapshot 端口不可达返回 ok=false，agy-health 识别 Step 2 修复完成', (t) => {
  const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
  const runGlPath = path.join(repoRoot, 'gemlatch-web', 'run-gemlatch.ps1');
  const psCmd = `
$src = [IO.File]::ReadAllText(${JSON.stringify(runGlPath)}, [Text.Encoding]::UTF8)
$s = $src.IndexOf('function Get-CdpChatSnapshot')
$e = $src.IndexOf('function ConvertTo-WorkspaceRelativeContextFile')
if ($s -lt 0 -or $e -le $s) { throw 'markers not found' }
. ([scriptblock]::Create($src.Substring($s, $e - $s)))
$snap = Get-CdpChatSnapshot -CdpPort 1
$snap | ConvertTo-Json -Compress
`;
  const r = spawnSync(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd], {
    encoding: 'utf8',
    timeout: 8000,
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const snap = JSON.parse(r.stdout.trim());
  assert.equal(snap.ok, false);
  assert.deepEqual(snap.ids, []);

  // 验证 agy-health --effective 识别 gemlatch_quiet_background 已达到 L4
  const d = makeTmp(t);
  const gHome = path.join(d, '.gemini');
  const cfgDir = path.join(gHome, 'config');
  const glDst = path.join(cfgDir, 'skills', 'gemlatch-web', 'scripts');
  fs.mkdirSync(glDst, { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'rules', 'GEMINI.example.md'), path.join(cfgDir, 'GEMINI.md'));
  for (const f of ['background-text.mjs', 'extract-last-reply.mjs', 'cleanup-chat.mjs', 'run-gemlatch.ps1']) {
    fs.copyFileSync(path.join(repoRoot, 'gemlatch-web', f), path.join(glDst, f));
  }
  const ef = checkEffective({ geminiHome: gHome, repoRoot, days: 7 });
  const mod = ef.modules.find((m) => m.id === 'gemlatch_quiet_background');
  assert.equal(mod.levels.l4_verified, true);
  assert.equal(mod.gap, null);
  assert.equal(mod.usage_state, 'idle_no_eligible_tasks');
});
