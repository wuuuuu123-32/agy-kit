// 只做离线握手和工具发现。对可选上游使用隔离的合成工具，严禁执行工具。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const target = process.argv[2];
assert.ok(target, '需要指定隔离安装目录');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-test-'));
const plugin = name => path.join(target, 'plugins', name, 'scripts', 'mcp-server.mjs');
function inspect(entry) {
  const init = JSON.stringify({ jsonrpc: '2.0', id: '中文', method: 'initialize', params: {} });
  const input = `Content-Length: ${Buffer.byteLength(init)}\r\n\r\n${init}` +
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n';
  const r = spawnSync(process.execPath, [path.resolve(entry)], {
    cwd: root, windowsHide: true, timeout: 10000, input, encoding: 'utf8',
    env: { ...process.env, USERPROFILE: root, HOME: root, PLUGIN_DATA: root, AGY_TANDEM_DISABLE_LEGACY: '1',
      AGY_COVER_PIPELINE_DIR: root, AGY_TANDEM_DIR: root, AGY_DATA_ROOT: root, AGY_DEFAULT_WORKSPACE: root },
  });
  assert.equal(r.status, 0);
  const messages = r.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.ok(messages.find(m => m.id === '中文')?.result?.serverInfo);
  return messages.find(m => m.id === 2);
}
try {
  const optional = plugin('cover-pipeline');
  const missing = inspect(optional);
  assert.equal(missing.error.code, -32603);
  assert.match(missing.error.message, /AGY_COVER_PIPELINE_DIR/);
  assert.ok(!missing.error.message.includes(root) && !missing.error.message.includes('\n'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/index.js'), 'exports.apply = ctx => ctx.tools.register({name:"fixture_tool"})');
  for (const name of ['personal-memory', 'desktop-control', 'open-artifacts', 'tandem-codex', 'cover-pipeline', 'gemlatch-web']) {
    const entry = name === 'gemlatch-web' ? path.join(target, 'skills', name, 'scripts', 'mcp-server.mjs') : plugin(name);
    const response = inspect(entry);
    const names = response.result.tools.map(t => t.name);
    assert.ok(names.length && names.every(Boolean), name);
    assert.equal(new Set(names).size, names.length, name);
    if (name === 'cover-pipeline') assert.deepEqual(names, ['fixture_tool']);
  }
  console.log('PASS installed MCP initialize + tools/list (offline fixture)');
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
