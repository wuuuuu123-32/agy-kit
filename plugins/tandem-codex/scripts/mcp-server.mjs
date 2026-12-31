/**
 * tandem-codex MCP Server (零依赖 stdio JSON-RPC 2.0)
 *
 * 1) 优先提供原生官方 Codex ChatGPT 桥接工具（codex_*）：
 *    codex_status / codex_threads / codex_consult / codex_job / codex_preferences
 *    零外部 DSH 依赖；initialize / tools/list 绝不启动 Codex 或加载 DSH。
 * 2) 保留旧 dsh-tandem 通道（tandem_*）惰性加载兼容：
 *    DSH 缺失、报错或挂起均不会阻塞 codex_*。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readMessages } from '../../mcp-frames.mjs';
import {
  CODEX_TOOL_DEFINITIONS,
  executeCodexBridgeTool,
  isCodexBridgeTool,
} from './bridge/tools.mjs';
import { BRIDGE_VERSION } from './bridge/constants.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

// 防止上游模块任何 console.log 污染 MCP stdout
const origStdoutWrite = process.stdout.write.bind(process.stdout);
console.log = (...a) => console.error(...a);
console.info = (...a) => console.error(...a);
console.warn = (...a) => console.error(...a);

const LEGACY_DESC_PREFIX = '[旧第三方/DSH 通道，仅在用户明确指定原 tandem/DSH 通道时使用] ';
const legacyToolsMap = new Map();
// 请求取消只结束本次观察，绝不映射到撤单或中断原对话。
const reviewWaits = new Map();
process.stdin.once('end', () => {
  for (const controller of reviewWaits.values()) controller.abort();
});

function loadUserTandemConfig() {
  let base = {};
  const dshCfgPath = path.join(os.homedir(), '.dsh', 'tandem.json');
  try { base = JSON.parse(fs.readFileSync(dshCfgPath, 'utf8')); } catch {}
  const roots = new Set(Array.isArray(base.workRoots) ? base.workRoots : []);
  if (process.env.AGY_TANDEM_WORK_ROOTS) {
    for (const r of process.env.AGY_TANDEM_WORK_ROOTS.split(/[;,]/).map((s) => s.trim()).filter(Boolean)) {
      roots.add(r);
    }
  }
  roots.add(process.cwd());
  return {
    ...base,
    workRoots: [...roots],
    reviewGuardNotice: 'off',
    autoRescue: false,
  };
}

function makeCordisMockCtx() {
  const logger = {
    info: (...a) => console.error('[tandem]', ...a),
    warn: (...a) => console.error('[tandem WARN]', ...a),
    error: (...a) => console.error('[tandem ERR]', ...a),
    debug: () => {},
  };
  const toolsService = {
    register(def) {
      if (def && def.name) legacyToolsMap.set(def.name, def);
      return () => { legacyToolsMap.delete(def?.name); };
    },
  };
  const services = { tools: toolsService };
  return {
    logger,
    tools: toolsService,
    get(key) { return services[key]; },
    on() { return () => {}; },
    effect(fn) { try { return fn(); } catch { return () => {}; } },
    sessions: { get() { return undefined; } },
    agents: { turnBoundaryOf() { return undefined; } },
    reflect: { get() { return undefined; } },
  };
}

function normalizeSchema(params) {
  if (!params || typeof params !== 'object') {
    return { type: 'object', properties: {} };
  }
  if (params.type === 'object') return params;
  return { type: 'object', properties: params };
}

function renderLegacyResult(tool, args, value) {
  try {
    if (tool.output && typeof tool.output.render === 'function') {
      const blocks = tool.output.render(args, value);
      if (Array.isArray(blocks) && blocks.length) {
        return blocks.map((b) => {
          if (b && b.type === 'text') return { type: 'text', text: String(b.text ?? '') };
          return { type: 'text', text: JSON.stringify(b) };
        });
      }
    }
  } catch {}
  if (typeof value === 'string') return [{ type: 'text', text: value }];
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

let legacyBootPromise = null;
async function ensureLegacyBooted() {
  if (legacyBootPromise) return legacyBootPromise;
  legacyBootPromise = (async () => {
    const upstreamDir = process.env.AGY_TANDEM_DIR || path.resolve(PLUGIN_ROOT, '..');
    const upstreamEntry = path.join(upstreamDir, 'index.js');
    if (!fs.existsSync(upstreamEntry)) {
      throw new Error(`Missing dsh-tandem/index.js at ${upstreamEntry}. Set AGY_TANDEM_DIR to your dsh-tandem directory.`);
    }
    const mod = await import(pathToFileURL(upstreamEntry).href);
    const ctx = makeCordisMockCtx();
    const cfg = loadUserTandemConfig();
    await mod.apply(ctx, cfg);
  })();
  // 若加载失败，清除 Promise 以允许后续诊断或显式重试，同时不影响 codex_*
  legacyBootPromise.catch(() => {
    legacyBootPromise = null;
  });
  return legacyBootPromise;
}

async function probeLegacyToolsBounded(timeoutMs = 1500) {
  if (process.env.AGY_TANDEM_DISABLE_LEGACY === '1') return [];
  const upstreamDir = process.env.AGY_TANDEM_DIR || path.resolve(PLUGIN_ROOT, '..');
  const upstreamEntry = path.join(upstreamDir, 'index.js');
  if (!fs.existsSync(upstreamEntry)) return [];

  let timer = null;
  try {
    await Promise.race([
      ensureLegacyBooted(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('legacy_probe_timeout')), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return [...legacyToolsMap.values()].map((t) => ({
      name: t.name,
      description: `${LEGACY_DESC_PREFIX}${t.description || ''}`,
      inputSchema: normalizeSchema(t.parameters),
    }));
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function send(msg) {
  origStdoutWrite(JSON.stringify(msg) + '\n');
}

async function handleMessage(raw) {
  let req;
  try { req = JSON.parse(raw); } catch { return; }
  const { id, method, params } = req;
  if (method === 'notifications/cancelled') {
    reviewWaits.get(params?.requestId)?.abort();
    return;
  }

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'tandem-codex-mcp', version: BRIDGE_VERSION },
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || id === undefined) return;
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    const legacyTools = await probeLegacyToolsBounded(1500);
    const tools = [...CODEX_TOOL_DEFINITIONS, ...legacyTools];
    send({ jsonrpc: '2.0', id, result: { tools } });
    return;
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments || {};

    // 新官方 Codex 桥接分支：零 DSH 依赖；透传宿主可选 _meta 供稳定会话身份核验
    if (isCodexBridgeTool(toolName)) {
      const hostMeta = (params && typeof params._meta === 'object' && params._meta) ? params._meta : null;
      const controller = toolName === 'codex_job' && args.action === 'wait_auto'
        ? new AbortController() : null;
      if (controller) reviewWaits.set(id, controller);
      let resp;
      try {
        resp = await executeCodexBridgeTool(toolName, args, { hostMeta, signal:controller?.signal });
        if (controller?.signal.aborted) return;
      } finally {
        if (controller) reviewWaits.delete(id);
      }
      send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: !resp.ok,
          content: [{ type: 'text', text: JSON.stringify(resp) }],
        },
      });
      return;
    }

    // 旧 tandem_* 显式调用分支：惰性加载，绝不牵连 codex_*
    try {
      await ensureLegacyBooted();
    } catch (e) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `旧 tandem/DSH 通道不可用: ${e?.message || e}` }],
        },
      });
      return;
    }

    const tool = legacyToolsMap.get(toolName);
    if (!tool) {
      send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: `Unknown tool: ${toolName}` }] },
      });
      return;
    }
    try {
      const ac = new AbortController();
      const execCtx = {
        sessionId: process.env.ANTIGRAVITY_CONVERSATION_ID || 'agy-session',
        signal: ac.signal,
        cwd: process.cwd(),
      };
      const value = await tool.execute(args, execCtx);
      const content = renderLegacyResult(tool, args, value);
      send({ jsonrpc: '2.0', id, result: { content } });
    } catch (e) {
      send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: String(e?.message || e) }] },
      });
    }
    return;
  }

  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
}

readMessages(process.stdin, handleMessage);
