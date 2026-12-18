import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  TitleError,
  getLock,
  getTitleState,
  manageTitle,
  parseLoopbackAddress,
  readLockMap,
  sanitizeTitle,
  setOrLockTitle,
} from '../scripts/conversation-title-core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'set-conv-title.mjs');
const MCP_SERVER_PATH = path.join(REPO_ROOT, 'plugins', 'open-artifacts', 'scripts', 'mcp-server.mjs');
const APP_HTML_PATH = path.join(REPO_ROOT, 'plugins', 'open-artifacts', 'ui', 'app.html');

function makeTmpDir(prefix = 'agy-titles-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function startMockConversationServer({ token = 'test-csrf-token', initialTitles = {} } = {}) {
  const state = new Map(Object.entries(initialTitles));
  const behavior = {
    getDelayMs: 0,
    updateDelayMs: 0,
    forceStatus: 0,
    commitOnTimeout: false,
    updateCalls: [],
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      if (req.headers['x-antigravity-csrf-token'] !== token) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden' }));
        return;
      }
      if (behavior.forceStatus) {
        res.writeHead(behavior.forceStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `forced ${behavior.forceStatus}` }));
        return;
      }

      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const cid = String(body.conversationId || '');
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        if (behavior.getDelayMs) await new Promise((r) => setTimeout(r, behavior.getDelayMs));
        const title = state.get(cid) ?? '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: cid, annotations: title ? { title } : {} }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/UpdateConversation') {
        const nextTitle = String(body?.annotations?.title ?? '');
        behavior.updateCalls.push({ cid, title: nextTitle, ts: Date.now() });
        if (behavior.updateDelayMs) {
          if (behavior.commitOnTimeout) {
            state.set(cid, nextTitle);
          }
          await new Promise((r) => setTimeout(r, behavior.updateDelayMs));
          if (res.writableEnded || res.destroyed) return;
        }
        state.set(cid, nextTitle);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: cid, annotations: { title: nextTitle } }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        address: `127.0.0.1:${addr.port}`,
        token,
        state,
        behavior,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('并发 10 个独立进程命名 10 个会话，锁记录 100% 保留', async () => {
  const dir = makeTmpDir();
  const mock = await startMockConversationServer();
  const dbPath = path.join(dir, 'conversation-titles.db');
  try {
    const ids = Array.from({ length: 10 }, () => crypto.randomUUID());
    const results = await Promise.all(
      ids.map((id, idx) =>
        runCli([`并发测试会话标题第${idx + 1}号`, '--id', id, '--json'], {
          ANTIGRAVITY_LS_ADDRESS: mock.address,
          ANTIGRAVITY_CSRF_TOKEN: mock.token,
          AGY_CONV_TITLES_DB: dbPath,
        })
      )
    );
    for (const r of results) {
      assert.equal(r.code, 0, `CLI exited ${r.code}: ${r.stderr} ${r.stdout}`);
      const parsed = JSON.parse(r.stdout.trim());
      assert.equal(parsed.ok, true);
      assert.equal(parsed.status, 'updated');
    }
    const lockRes = readLockMap({ dbPath });
    assert.equal(lockRes.error, null);
    assert.equal(Object.keys(lockRes.map).length, 10);
    for (let i = 0; i < ids.length; i++) {
      assert.equal(lockRes.map[ids[i]]?.title, `并发测试会话标题第${i + 1}号`);
    }
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('同会话互斥：并发执行 --restore 与 --force 改名不会互相踩踏', async () => {
  const dir = makeTmpDir();
  const cid = crypto.randomUUID();
  const mock = await startMockConversationServer({ initialTitles: { [cid]: '' } });
  const dbPath = path.join(dir, 'conversation-titles.db');
  try {
    const baseEnv = {
      ANTIGRAVITY_LS_ADDRESS: mock.address,
      ANTIGRAVITY_CSRF_TOKEN: mock.token,
      AGY_CONV_TITLES_DB: dbPath,
    };
    const init = await runCli(['初始锁定标题', '--id', cid, '--json'], baseEnv);
    assert.equal(init.code, 0);

    // 清空远端并让 Update 稍微延迟，先发 --restore，30ms 后发 --force 改名
    mock.state.set(cid, '');
    mock.behavior.updateDelayMs = 120;
    const pRestore = runCli(['--restore', '--id', cid, '--json'], baseEnv);
    await new Promise((r) => setTimeout(r, 30));
    const pRename = runCli(['最终手动新标题', '--force', '--id', cid, '--json'], baseEnv);

    const [resRestore, resRename] = await Promise.all([pRestore, pRename]);
    assert.equal(resRestore.code, 0);
    assert.equal(resRename.code, 0);

    const lock = getLock(cid, { dbPath });
    assert.equal(lock?.title, '最终手动新标题');
    assert.equal(mock.state.get(cid), '最终手动新标题');
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('旧 JSON 锁表迁移：损坏文件停止写入并保留原文件；UTF-8 BOM 无损迁移', async () => {
  const dir = makeTmpDir();
  try {
    // 1) 损坏 JSON
    const badDb = path.join(dir, 'bad.db');
    const badJson = path.join(dir, 'bad.json');
    const corruptText = '{ "not-valid-json": ';
    fs.writeFileSync(badJson, corruptText, 'utf8');
    const badRead = readLockMap({ dbPath: badDb, legacyJsonPath: badJson });
    assert.ok(badRead.error instanceof TitleError);
    assert.equal(badRead.error.code, 'LOCK_READ_FAILED');
    assert.equal(fs.readFileSync(badJson, 'utf8'), corruptText);

    // 2) 带 UTF-8 BOM 的合法 JSON
    const bomDb = path.join(dir, 'bom.db');
    const bomJson = path.join(dir, 'bom.json');
    const id1 = crypto.randomUUID();
    const id2 = crypto.randomUUID();
    const payload = '\uFEFF' + JSON.stringify({
      [id1]: { title: '带BOM标题一', updatedAt: '2026-12-18T10:00:00.000Z' },
      [id2]: { title: '带BOM标题二', updatedAt: '2026-12-18T11:00:00.000Z' },
    });
    fs.writeFileSync(bomJson, payload, 'utf8');

    const okRead = readLockMap({ dbPath: bomDb, legacyJsonPath: bomJson });
    assert.equal(okRead.error, null);
    assert.equal(okRead.map[id1]?.title, '带BOM标题一');
    assert.equal(okRead.map[id2]?.title, '带BOM标题二');
    assert.equal(okRead.map[id1]?.revision, 1);
    assert.equal(fs.existsSync(bomJson), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('参数校验、标题校验、回环限制、超时核对与错误分类', async () => {
  const dir = makeTmpDir();
  const cid = crypto.randomUUID();
  const mock = await startMockConversationServer();
  const dbPath = path.join(dir, 'conversation-titles.db');
  try {
    const baseEnv = {
      ANTIGRAVITY_LS_ADDRESS: mock.address,
      ANTIGRAVITY_CSRF_TOKEN: mock.token,
      AGY_CONV_TITLES_DB: dbPath,
      ANTIGRAVITY_CONVERSATION_ID: '',
    };

    // 非法 CLI 参数组合
    for (const badArgs of [
      ['--id', '--force'],
      ['--restore', '--force', '--id', cid],
      ['新标题', '--restore', '--id', cid],
      ['--id', 'not-a-uuid', '合法标题'],
      ['--id', cid, '--id', cid, '合法标题'],
    ]) {
      const r = await runCli([...badArgs, '--json'], baseEnv);
      assert.equal(r.code, 1, `Expected exit 1 for ${badArgs.join(' ')}`);
      const j = JSON.parse(r.stdout.trim());
      assert.equal(j.errorCode, 'INVALID_ARGS');
    }

    // 回环限制与标题清洗
    assert.throws(() => parseLoopbackAddress('example.com:8080'), /回环/);
    assert.throws(() => parseLoopbackAddress('192.168.1.5:5000'), /回环/);
    assert.equal(parseLoopbackAddress('localhost:52781').origin, 'http://localhost:52781');
    assert.throws(() => sanitizeTitle('...!!!', { mode: 'manual' }), /标点/);
    assert.throws(() => sanitizeTitle('English Only Title', { mode: 'auto' }), /中文/);
    assert.equal(sanitizeTitle('  中文\u0007标\n题  ', { mode: 'auto' }), '中文标 题');

    // --if-empty 不覆盖远端已有显式标题
    mock.state.set(cid, '远端已手动命名');
    const rPreserved = await runCli(['新自动标题', '--id', cid, '--if-empty', '--json'], baseEnv);
    assert.equal(rPreserved.code, 0);
    assert.equal(JSON.parse(rPreserved.stdout.trim()).status, 'preserved_remote');
    assert.equal(mock.state.get(cid), '远端已手动命名');

    // 403 -> AUTH_FAILED, 404 -> NOT_FOUND
    mock.behavior.forceStatus = 403;
    const r403 = await runCli(['强制覆盖标题', '--id', cid, '--force', '--json'], baseEnv);
    assert.equal(JSON.parse(r403.stdout.trim()).errorCode, 'AUTH_FAILED');

    mock.behavior.forceStatus = 404;
    const r404 = await runCli(['强制覆盖标题', '--id', cid, '--force', '--json'], baseEnv);
    assert.equal(JSON.parse(r404.stdout.trim()).errorCode, 'NOT_FOUND');
    mock.behavior.forceStatus = 0;

    // 超时后远端已提交 -> 自动 GetConversation 核对成功
    const cid2 = crypto.randomUUID();
    mock.behavior.updateDelayMs = 5400;
    mock.behavior.commitOnTimeout = true;
    const rTimeoutOk = await setOrLockTitle({
      convId: cid2,
      title: '超时核对成功标题',
      env: baseEnv,
      dbPath,
    });
    assert.equal(rTimeoutOk.status, 'updated');
    assert.equal(rTimeoutOk.recoveredFromTimeout, true);

    // 超时后远端未提交 -> uncertain
    const cid3 = crypto.randomUUID();
    mock.behavior.commitOnTimeout = false;
    const rTimeoutUncertain = await setOrLockTitle({
      convId: cid3,
      title: '超时未确认标题',
      env: baseEnv,
      dbPath,
    });
    assert.equal(rTimeoutUncertain.status, 'uncertain');
    mock.behavior.updateDelayMs = 0;

    // --status & --unlock
    const rStatus = await runCli(['--status', '--id', cid2, '--json'], baseEnv);
    assert.equal(JSON.parse(rStatus.stdout.trim()).state, 'locked');

    const rUnlock = await runCli(['--unlock', '--id', cid2, '--json'], baseEnv);
    assert.equal(JSON.parse(rUnlock.stdout.trim()).status, 'unlocked');
    assert.equal(getLock(cid2, { dbPath }), null);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('open-artifacts MCP Server 端到端测试：WAL 实时感知、重连缓存、超过 40 条定位、标题管理与只读降级', async () => {
  const dir = makeTmpDir();
  const mock = await startMockConversationServer();
  const agyData = path.join(dir, 'antigravity');
  const projectsDir = path.join(dir, 'projects');
  const pluginData = path.join(dir, 'plugin_data');
  const lockDb = path.join(dir, 'conversation-titles.db');
  fs.mkdirSync(agyData, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(pluginData, { recursive: true });

  const projId = crypto.randomUUID();
  const projFile = path.join(projectsDir, 'proj.json');
  fs.writeFileSync(projFile, JSON.stringify({
    id: projId,
    name: '项目Alpha',
    projectResources: { resources: [{ folderUri: `file:///${dir.replace(/\\/g, '/')}` }] },
  }));

  const sumDbPath = path.join(agyData, 'conversation_summaries.db');
  const sumDb = new DatabaseSync(sumDbPath);
  sumDb.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      preview TEXT NOT NULL DEFAULT "",
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL,
      workspace_uris TEXT NOT NULL DEFAULT "[]",
      project_id TEXT NOT NULL DEFAULT "",
      parent_conversation_id TEXT NOT NULL DEFAULT "",
      nesting_depth INTEGER NOT NULL DEFAULT 0
    );
  `);

  // 插入 45 条记录，其中第 1 条最旧（超出 LIMIT 40），包含空标题但 step_count > 0，且第 2 条标题含 $&
  const ids = [];
  const ins = sumDb.prepare(`
    INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, project_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (let i = 0; i < 45; i++) {
    const id = crypto.randomUUID();
    ids.push(id);
    const ts = `2026-12-18 10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000000+00:00`;
    const title = i === 0 ? '' : (i === 44 ? '带符号$&标题' : `测试会话${i}`);
    const preview = i === 0 ? '' : title;
    ins.run(id, title, preview, 10 + i, ts, projId);
  }
  const oldestId = ids[0];
  const latestId = ids[44];
  mock.state.set(latestId, '带符号$&标题');

  function spawnMcp(extraEnv = {}) {
    const child = spawn(process.execPath, [MCP_SERVER_PATH], {
      env: {
        ...process.env,
        PLUGIN_DATA: pluginData,
        AGY_DATA_ROOT: agyData,
        AGY_SUMMARIES_DB: sumDbPath,
        AGY_PROJECTS_DIR: projectsDir,
        AGY_CONV_TITLES_DB: lockDb,
        ANTIGRAVITY_CONVERSATION_ID: latestId,
        ...extraEnv,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    const waiters = new Map();
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && waiters.has(msg.id)) {
          const { resolve } = waiters.get(msg.id);
          waiters.delete(msg.id);
          resolve(msg);
        }
      }
    });
    let nextId = 1;
    function rpc(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          waiters.delete(id);
          reject(new Error(`RPC timeout: ${method}`));
        }, 5000);
        waiters.set(id, {
          resolve: (m) => { clearTimeout(t); resolve(m); },
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    }
    async function closeChild() {
      try { child.stdin.end(); } catch {}
      try { child.kill(); } catch {}
      await new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        const t = setTimeout(resolve, 1500);
        child.once('close', () => { clearTimeout(t); resolve(); });
      });
    }
    return { child, rpc, closeChild };
  }

  const mcp1 = spawnMcp({
    ANTIGRAVITY_LS_ADDRESS: mock.address,
    ANTIGRAVITY_CSRF_TOKEN: mock.token,
  });

  try {
    const initRes = await mcp1.rpc('initialize', {});
    assert.equal(initRes.result.serverInfo.version, '1.4.0');

    const toolsRes = await mcp1.rpc('tools/list', {});
    const toolNames = toolsRes.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('app_get_title_state'));
    assert.ok(toolNames.includes('app_manage_title'));

    // 1) resources/read 中包含 $& 标题且不被破坏（safeInlineJson 会将 & 编码为 \u0026）
    const htmlRes = await mcp1.rpc('resources/read', { uri: 'ui://open-artifacts/app.html' });
    const htmlText = htmlRes.result.contents[0].text;
    assert.ok(htmlText.includes('带符号$\\u0026标题'));
    assert.ok(!htmlText.includes('<!--__BOOTSTRAP__-->'));

    // 2) 未 checkpoint 的 WAL 写入立即可见
    sumDb.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?')
      .run('WAL未刷盘新标题', latestId);
    const st1 = await mcp1.rpc('tools/call', { name: 'app_get_state', arguments: {} });
    assert.equal(st1.result.structuredContent.conversations[0].dbTitle, 'WAL未刷盘新标题');

    // 3) 项目名称修改后能刷新
    fs.writeFileSync(projFile, JSON.stringify({
      id: projId,
      name: '项目Beta',
      projectResources: { resources: [{ folderUri: `file:///${dir.replace(/\\/g, '/')}` }] },
    }));
    const stProj = await mcp1.rpc('tools/call', { name: 'app_get_state', arguments: {} });
    assert.equal(stProj.result.structuredContent.conversations[0].projectName, '项目Beta');

    // 4) 超出最近 40 条的空标题会话仍可定位
    const stOld = await mcp1.rpc('tools/call', {
      name: 'app_get_state',
      arguments: { conversationId: oldestId },
    });
    assert.equal(stOld.result.structuredContent.conversationId, oldestId);
    assert.ok(stOld.result.structuredContent.conversations.some((c) => c.id === oldestId));

    // 5) 写操作必须携带有效 conversationId；测试 rename -> revision冲突 -> unlock -> lock -> restore
    const missingIdRes = await mcp1.rpc('tools/call', {
      name: 'app_manage_title',
      arguments: { action: 'rename', title: '不应该成功' },
    });
    assert.equal(missingIdRes.result.isError, true);

    const renameRes = await mcp1.rpc('tools/call', {
      name: 'app_manage_title',
      arguments: { conversationId: oldestId, action: 'rename', title: '旧对话恢复锁定名', expectedRevision: 0 },
    });
    assert.equal(renameRes.result.structuredContent.result.status, 'updated');
    assert.equal(renameRes.result.structuredContent.result.revision, 1);

    // 过期 revision 冲突拒绝
    const revConflict = await mcp1.rpc('tools/call', {
      name: 'app_manage_title',
      arguments: { conversationId: oldestId, action: 'rename', title: '旧版本覆盖', expectedRevision: 0 },
    });
    assert.equal(revConflict.result.isError, true);
    assert.equal(revConflict.result.structuredContent.errorCode, 'REVISION_CONFLICT');

    // 模拟 /compact 清空远端后，app_manage_title restore 恢复
    mock.state.set(oldestId, '');
    const restoreRes = await mcp1.rpc('tools/call', {
      name: 'app_manage_title',
      arguments: { conversationId: oldestId, action: 'restore', expectedRevision: 1 },
    });
    assert.equal(restoreRes.result.structuredContent.result.status, 'restored');
    assert.equal(mock.state.get(oldestId), '旧对话恢复锁定名');

    // 6) 无服务环境变量降级只读
    const mcpReadOnly = spawnMcp({
      ANTIGRAVITY_LS_ADDRESS: '',
      ANTIGRAVITY_CSRF_TOKEN: '',
    });
    try {
      await mcpReadOnly.rpc('initialize', {});
      const roState = await mcpReadOnly.rpc('tools/call', {
        name: 'app_get_title_state',
        arguments: { conversationId: oldestId },
      });
      assert.equal(roState.result.structuredContent.canUpdate, false);
      assert.equal(roState.result.structuredContent.serviceStatus, 'read_only');
    } finally {
      await mcpReadOnly.closeChild();
    }
  } finally {
    await mcp1.closeChild();
    sumDb.close();
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  }
});

test('app.html 前端并发切换防丢请求、projectName 更新与编辑防覆盖', async () => {
  const html = fs.readFileSync(APP_HTML_PATH, 'utf8');
  const m = html.match(/<!--__BOOTSTRAP__-->\s*<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'Missing inline script in app.html');

  function makeEl(id = '') {
    return {
      id,
      value: '',
      innerHTML: '',
      textContent: '',
      className: '',
      checked: true,
      disabled: false,
      style: {},
      dataset: {},
      children: [],
      listeners: new Map(),
      classList: {
        set: new Set(),
        add(c) { this.set.add(c); },
        remove(c) { this.set.delete(c); },
        contains(c) { return this.set.has(c); },
      },
      addEventListener(ev, fn) {
        if (!this.listeners.has(ev)) this.listeners.set(ev, []);
        this.listeners.get(ev).push(fn);
      },
      dispatch(ev, extra = {}) {
        for (const fn of (this.listeners.get(ev) || [])) {
          fn({ target: this, preventDefault() {}, ...extra });
        }
      },
      appendChild(c) { this.children.push(c); },
      append(...cs) { this.children.push(...cs); },
      querySelectorAll() { return []; },
      focus() {},
      select() {},
    };
  }

  const elements = new Map();
  for (const id of [
    'conv-select', 'btn-edit-title', 'title-alert', 'title-editor', 'title-input',
    'title-editor-meta', 'title-editor-actions', 'chk-auto-open', 'btn-open-all',
    'btn-refresh', 'status', 'content', 'quick-row', 'new-dir-name', 'btn-create', 'perf-tag',
  ]) {
    elements.set(id, makeEl(id));
  }

  const convA = crypto.randomUUID();
  const convB = crypto.randomUUID();
  const convC = crypto.randomUUID();
  let projectLabel = 'Proj1';
  const rpcCalls = [];

  const docListeners = new Map();
  const winListeners = new Map();

  const makeState = (cid, proj) => ({
    conversationId: cid,
    conversationTitle: `Title-${cid.slice(0, 4)}`,
    fullTitle: `Title-${cid.slice(0, 4)}`,
    dbTitle: `Title-${cid.slice(0, 4)}`,
    lockedTitle: `Title-${cid.slice(0, 4)}`,
    titleState: 'locked',
    titleRevision: 1,
    projectName: proj,
    cwd: 'E:\\agy',
    brainDir: '',
    blenderRoot: '',
    dirs: [],
    prefs: { autoOpenSingle: true },
    titleCapabilities: { canUpdateRemote: true },
    conversations: [
      { id: convA, title: 'A', fullTitle: 'A', projectName: proj, timeText: '10:00', titleState: 'locked' },
      { id: convB, title: 'B', fullTitle: 'B', projectName: proj, timeText: '10:01', titleState: 'locked' },
      { id: convC, title: 'C', fullTitle: 'C', projectName: proj, timeText: '10:02', titleState: 'locked' },
    ],
  });

  const windowObj = {
    innerWidth: 400,
    __INITIAL_DATA__: makeState(convA, projectLabel),
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    parent: {
      postMessage(msg) {
        if (msg.method === 'ui/initialize') {
          setTimeout(() => {
            for (const fn of (winListeners.get('message') || [])) {
              fn({ source: windowObj.parent, data: { jsonrpc: '2.0', id: msg.id, result: {} } });
            }
          }, 0);
          return;
        }
        if (msg.method === 'tools/call') {
          rpcCalls.push(msg.params);
          const name = msg.params?.name;
          const args = msg.params?.arguments || {};
          if (name === 'app_get_state') {
            const cid = args.conversationId || convA;
            // A 最慢 (80ms), B 中等 (45ms), C 最快 (10ms) -> 测乱序响应不会回退！
            const delay = cid === convA ? 80 : cid === convB ? 45 : 10;
            setTimeout(() => {
              const sc = makeState(cid, projectLabel);
              for (const fn of (winListeners.get('message') || [])) {
                fn({
                  source: windowObj.parent,
                  data: { jsonrpc: '2.0', id: msg.id, result: { structuredContent: sc } },
                });
              }
            }, delay);
          } else if (name === 'app_get_title_state') {
            setTimeout(() => {
              for (const fn of (winListeners.get('message') || [])) {
                fn({
                  source: windowObj.parent,
                  data: {
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: { structuredContent: { state: 'locked', revision: 1, canUpdate: true, lockedTitle: 'Title' } },
                  },
                });
              }
            }, 5);
          }
        }
      },
    },
  };

  const sandbox = {
    window: windowObj,
    document: {
      hidden: false,
      activeElement: null,
      documentElement: { dataset: {}, style: { setProperty() {} }, scrollWidth: 400, scrollHeight: 400 },
      body: { scrollHeight: 400, addEventListener() {} },
      getElementById: (id) => elements.get(id) || makeEl(id),
      createElement: (tag) => makeEl(tag),
      querySelectorAll: () => [],
      addEventListener(ev, fn) {
        if (!docListeners.has(ev)) docListeners.set(ev, []);
        docListeners.get(ev).push(fn);
      },
    },
    setTimeout,
    clearTimeout,
    Date,
    Map,
    Set,
    Array,
    JSON,
    Object,
    Promise,
    Error,
    Number,
    String,
    Boolean,
  };
  sandbox.window.document = sandbox.document;
  vm.runInNewContext(m[1], sandbox, { filename: 'app.html' });

  await new Promise((r) => setTimeout(r, 20));

  // 触发自动刷新（此时处于 convA），并在响应返回前连续切换 B -> C
  const select = elements.get('conv-select');
  elements.get('btn-refresh').dispatch('click');
  select.value = convB;
  select.dispatch('change');
  select.value = convC;
  select.dispatch('change');

  await new Promise((r) => setTimeout(r, 120));
  assert.equal(select.value, convC, '最终必须稳定停留在最后选中的会话 C');
  assert.ok(rpcCalls.some((c) => c.arguments?.conversationId === convC), '切换 C 请求不能被丢弃');

  // projectName 更新触发 <optgroup> 重建
  projectLabel = 'Proj2Renamed';
  elements.get('btn-refresh').dispatch('click');
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(select.innerHTML.includes('Proj2Renamed'), 'projectName 变化应重建下拉选项分组');

  // 编辑标题输入未保存期间触发自动刷新，不覆盖用户正在编辑的值
  elements.get('btn-edit-title').dispatch('click');
  const titleInput = elements.get('title-input');
  titleInput.value = '用户正在输入的新名称';
  titleInput.dispatch('input');
  elements.get('btn-refresh').dispatch('click');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(titleInput.value, '用户正在输入的新名称');
});
