/**
 * cover-pipeline MCP Server (零依赖 stdio JSON-RPC 2.0)
 * 桥接 dsh-cover-pipeline/src/index.js 的全部 9 个工具（通过环境变量 AGY_COVER_PIPELINE_DIR 配置）：
 *   cover_doctor / cover_setup / cover_plan / cover_status /
 *   cover_separate / cover_shift / cover_convert / cover_mix / cover_verify
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

const origStdoutWrite = process.stdout.write.bind(process.stdout);
console.log = (...a) => console.error(...a);
console.info = (...a) => console.error(...a);
console.warn = (...a) => console.error(...a);

const toolsMap = new Map();

function makeCordisMockCtx() {
  const logger = {
    info: (...a) => console.error('[cover-pipeline]', ...a),
    warn: (...a) => console.error('[cover-pipeline WARN]', ...a),
    error: (...a) => console.error('[cover-pipeline ERR]', ...a),
    debug: () => {},
  };
  const toolsService = {
    register(def) {
      if (def && def.name) toolsMap.set(def.name, def);
      return () => { toolsMap.delete(def?.name); };
    },
  };
  return {
    logger,
    tools: toolsService,
    get(key) { return key === 'tools' ? toolsService : undefined; },
    on() { return () => {}; },
    effect(fn) { try { return fn(); } catch { return () => {}; } },
  };
}

function renderResult(tool, args, value) {
  try {
    if (tool.output && typeof tool.output.render === 'function') {
      const blocks = tool.output.render(args, value);
      if (Array.isArray(blocks) && blocks.length) {
        return blocks.map((b) => (b?.type === 'text' ? { type: 'text', text: String(b.text ?? '') } : { type: 'text', text: JSON.stringify(b) }));
      }
    }
  } catch {}
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];
}

let bootPromise = null;
async function ensureBooted() {
  if (bootPromise) return bootPromise;
  bootPromise = (async () => {
    const upstreamDir = process.env.AGY_COVER_PIPELINE_DIR || path.resolve(PLUGIN_ROOT, '..', 'dsh-cover-pipeline');
    const upstreamEntry = path.join(upstreamDir, 'src', 'index.js');
    if (!fs.existsSync(upstreamEntry)) {
      throw Object.assign(new Error('upstream_missing'), { code: 'UPSTREAM_MISSING' });
    }
    const mod = await import(pathToFileURL(upstreamEntry).href);
    await mod.apply(makeCordisMockCtx(), {});
  })();
  return bootPromise;
}

function send(msg) {
  origStdoutWrite(JSON.stringify(msg) + '\n');
}

async function handleMessage(raw) {
  let req;
  try { req = JSON.parse(raw); } catch { return; }
  const { id, method, params } = req;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'cover-pipeline-mcp', version: '1.0.1' },
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || id === undefined) return;
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  try {
    await ensureBooted();
  } catch (e) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: e?.code === 'UPSTREAM_MISSING'
        ? '未找到可选组件。请核对 AGY_COVER_PIPELINE_DIR 指向的目录是否含 src/index.js，再重启服务。'
        : '可选组件加载失败。请核对 AGY_COVER_PIPELINE_DIR、依赖和组件版本后重启服务。' },
    });
    return;
  }

  if (method === 'tools/list') {
    const tools = [...toolsMap.values()].map((t) => ({
      name: t.name,
      description: t.description || '',
      inputSchema: t.parameters || { type: 'object', properties: {} },
    }));
    send({ jsonrpc: '2.0', id, result: { tools } });
    return;
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments || {};
    const tool = toolsMap.get(toolName);
    if (!tool) {
      send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: `Unknown cover tool: ${toolName}` }] },
      });
      return;
    }
    try {
      const ac = new AbortController();
      const value = await tool.execute(args, { signal: ac.signal, cwd: process.cwd() });
      const content = renderResult(tool, args, value);
      send({ jsonrpc: '2.0', id, result: { content } });
    } catch (e) {
      send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: String(e?.stack || e?.message || e) }] },
      });
    }
    return;
  }

  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
}

import { readMessages } from '../../mcp-frames.mjs';
readMessages(process.stdin, handleMessage);
