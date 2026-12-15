/**
 * desktop-control MCP Server (完全独立、零外部 npm 依赖、Windows 原生 Computer Use)
 * 直接驱动随包 win32-helper.ps1（UIA 无障碍树 + PrintWindow 截图 + 不抢焦点后台操控）。
 * 暴露工具：app_list / app_launch / screen_read / screen_shot / click / type / scroll / key
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HELPER_PATH = path.join(__dirname, 'win32-helper.ps1');
const MAX_OBSERVATION_AGE_MS = 60_000;

const origStdoutWrite = process.stdout.write.bind(process.stdout);
console.log = (...a) => console.error(...a);
console.info = (...a) => console.error(...a);
console.warn = (...a) => console.error(...a);

// 观察缓存：observationId -> { id, createdAt, windowId, pid, processName, title, pixelHash, treeHash, runtimeIdByShortId }
const observations = new Map();

function saveObservation(snap, elements = []) {
  const id = `obs-${randomUUID().slice(0, 12)}`;
  const runtimeIdByShortId = new Map();
  const shortElements = [];
  if (Array.isArray(elements)) {
    elements.forEach((el, idx) => {
      const shortId = el.id || `e${idx + 1}`;
      const rid = el.runtimeId || el.id;
      if (rid) runtimeIdByShortId.set(shortId, rid);
      shortElements.push({ ...el, id: shortId });
    });
  }
  const win = snap?.window || snap || {};
  const rec = {
    id,
    createdAt: Date.now(),
    windowId: win.windowId ?? win.hwnd ?? snap?.windowId ?? null,
    pid: win.processId ?? win.pid ?? snap?.processId ?? snap?.pid ?? null,
    processName: win.processName ?? win.executablePath ?? win.exe ?? '',
    title: win.title ?? '',
    pixelHash: snap?.shotHash ?? snap?.pixelHash ?? null,
    treeHash: snap?.treeHash ?? null,
    runtimeIdByShortId,
  };
  observations.set(id, rec);
  if (observations.size > 50) {
    const oldest = observations.keys().next().value;
    observations.delete(oldest);
  }
  return { rec, shortElements };
}

function invokeHelper(op, opArgs = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const psExe = fs.existsSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
      ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      : 'powershell.exe';

    const payload = {
      protocol: 1,
      pluginVersion: '1.0.0',
      requestId: randomUUID(),
      op,
      args: opArgs,
    };

    const child = spawn(psExe, [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      HELPER_PATH,
    ], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const outChunks = [];
    const errChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error(`helper "${op}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString('utf8').trim();
      const stderr = Buffer.concat(errChunks).toString('utf8').trim();
      if (code !== 0) {
        reject(new Error(`helper "${op}" failed (exit ${code}): ${stderr.slice(-400)}`));
        return;
      }
      let env;
      try {
        env = JSON.parse(stdout);
      } catch {
        reject(new Error(`helper "${op}" returned malformed JSON: ${stdout.slice(0, 300)}`));
        return;
      }
      if (!env || env.ok !== true) {
        const msg = env?.error?.message || JSON.stringify(env?.error || env);
        reject(new Error(`[${env?.error?.code || 'HELPER_ERROR'}] ${msg}`));
        return;
      }
      resolve(env.result);
    });

    child.stdin.write(JSON.stringify(payload), 'utf8');
    child.stdin.end();
  });
}

async function resolveBasedOn(basedOn, explicitWindowId, allowStale = false) {
  let obs = null;
  if (basedOn) {
    obs = observations.get(basedOn);
    if (!obs) {
      throw new Error(`observationId "${basedOn}" 不存在或已过期，请先重新调用 screen_read 或 screen_shot。`);
    }
    if (!allowStale && Date.now() - obs.createdAt > MAX_OBSERVATION_AGE_MS) {
      throw new Error(`observationId "${basedOn}" 已超过 60 秒，请重新观察后再操作。`);
    }
  }
  const windowId = explicitWindowId ?? obs?.windowId;
  if (windowId === undefined || windowId === null || windowId === '') {
    throw new Error('缺少目标窗口：请提供 basedOn（来自 screen_read / screen_shot）或 windowId（来自 app_list）。');
  }
  if (obs && !allowStale && obs.pid) {
    try {
      const snap = await invokeHelper('snapshot', { windowId });
      const curPid = snap?.window?.processId ?? snap?.window?.pid ?? snap?.processId ?? snap?.pid;
      if (curPid && obs.pid && curPid !== obs.pid) {
        throw new Error(`PROCESS_CHANGED: 窗口进程已变化（原 pid=${obs.pid}，现 pid=${curPid}），拒绝执行！`);
      }
    } catch (e) {
      if (String(e?.message || '').includes('PROCESS_CHANGED')) throw e;
    }
  }
  return { obs, windowId };
}

function mapElementId(obs, elementId) {
  if (!elementId) return undefined;
  if (obs && obs.runtimeIdByShortId.has(elementId)) {
    return obs.runtimeIdByShortId.get(elementId);
  }
  return elementId;
}

const TARGET_SCHEMA = {
  type: 'object',
  description: '目标窗口选择器（任选其一，省略则默认前台窗口）',
  properties: {
    windowId: { type: 'string', description: '窗口句柄 ID（来自 app_list）' },
    title: { type: 'string', description: '窗口标题子串/正则' },
    processName: { type: 'string', description: '进程名，如 Code、WeChat、notepad' },
    pid: { type: 'integer', description: '进程 PID' },
  },
};

const TOOLS = [
  {
    name: 'app_list',
    description: '列出当前 Windows 桌面上所有正在运行的应用及其可见窗口（包含 windowId、标题、进程名、pid、矩形坐标、是否最小化）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'app_launch',
    description: '按程序名或可执行路径启动一个 Windows 应用。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '可执行文件名或完整路径，如 notepad.exe、calc.exe 或程序路径' },
        args: { type: 'array', items: { type: 'string' }, description: '可选启动参数' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'screen_read',
    description: '读取指定窗口（默认前台窗口）的 UIA 无障碍树：返回 observationId、窗口信息以及所有可交互元素列表（含 elementId、控件类型、名称、坐标矩形与支持模式）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: TARGET_SCHEMA,
        maxElements: { type: 'integer', description: '最多返回元素数，默认 300' },
        maxDepth: { type: 'integer', description: '无障碍树遍历深度，默认 24' },
        includePixels: { type: 'boolean', description: '是否附带像素位置提示，默认 true' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'screen_shot',
    description: '截取指定窗口或整个主屏幕/虚拟多屏图像，返回 observationId 并直接附带 PNG 图像供模型查看。优先使用 PrintWindow，不受遮挡影响。',
    inputSchema: {
      type: 'object',
      properties: {
        target: TARGET_SCHEMA,
        scope: { type: 'string', enum: ['primary', 'virtual'], description: '未指定 target 时的截屏范围：primary=主屏，virtual=所有屏幕' },
        maxSide: { type: 'integer', description: '缩放后最大边长像素，默认 1600' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'click',
    description: '点击窗口中的某个无障碍元素（elementId）或屏幕/窗口坐标（x, y）。默认不抢前台焦点（优先 UIA invoke，其次后台窗口消息）。',
    inputSchema: {
      type: 'object',
      properties: {
        basedOn: { type: 'string', description: '来自 screen_read 或 screen_shot 的 observationId' },
        windowId: { type: 'string', description: '可选，直接传窗口 ID' },
        elementId: { type: 'string', description: '要点击的元素 ID（来自 screen_read，如 e12）' },
        x: { type: 'integer', description: '屏幕坐标 X（不传 elementId 时使用）' },
        y: { type: 'integer', description: '屏幕坐标 Y（不传 elementId 时使用）' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: '鼠标按键，默认 left' },
        doubleClick: { type: 'boolean', description: '是否双击，默认 false' },
        focusFallback: { type: 'boolean', description: '若后台消息无效，是否允许临时激活该窗口，默认 false' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'type',
    description: '向指定输入元素写入文本（优先走 UIA ValuePattern，支持中文 CJK 安全输入）。',
    inputSchema: {
      type: 'object',
      properties: {
        basedOn: { type: 'string', description: '来自 screen_read 的 observationId' },
        windowId: { type: 'string', description: '可选，窗口 ID' },
        elementId: { type: 'string', description: '输入框元素 ID（来自 screen_read）' },
        text: { type: 'string', description: '要输入的文本内容' },
        clear: { type: 'boolean', description: '写入前是否清空原内容，默认 false' },
        focusFallback: { type: 'boolean', description: '是否允许回退激活窗口，默认 false' },
      },
      required: ['elementId', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'scroll',
    description: '在指定窗口或元素上滚动（up / down / page-up / page-down）。',
    inputSchema: {
      type: 'object',
      properties: {
        basedOn: { type: 'string', description: '来自 screen_read / screen_shot 的 observationId' },
        windowId: { type: 'string', description: '可选，窗口 ID' },
        elementId: { type: 'string', description: '可选，指定滚动容器元素 ID' },
        direction: { type: 'string', enum: ['up', 'down', 'page-up', 'page-down'], description: '滚动方向' },
        amount: { type: 'integer', description: '滚动步数，默认 3' },
        focusFallback: { type: 'boolean', description: '是否允许回退激活窗口，默认 false' },
      },
      required: ['direction'],
      additionalProperties: false,
    },
  },
  {
    name: 'key',
    description: '向窗口发送按键或组合键（例如 Enter、Escape、Ctrl+S、Alt+F4、Tab）。',
    inputSchema: {
      type: 'object',
      properties: {
        basedOn: { type: 'string', description: '来自 screen_read / screen_shot 的 observationId' },
        windowId: { type: 'string', description: '可选，窗口 ID' },
        keys: { type: 'string', description: '按键组合表达式，如 Enter、Ctrl+C、Ctrl+Shift+P' },
        focusFallback: { type: 'boolean', description: '是否允许回退激活窗口，默认 false' },
      },
      required: ['keys'],
      additionalProperties: false,
    },
  },
];

async function handleToolCall(name, args = {}) {
  if (name === 'app_list') {
    const res = await invokeHelper('apps', {});
    return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
  }

  if (name === 'app_launch') {
    const res = await invokeHelper('launch', { name: args.name, args: args.args || [] });
    return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
  }

  if (name === 'screen_read') {
    const res = await invokeHelper('tree', {
      target: args.target || {},
      maxElements: args.maxElements ?? 300,
      maxDepth: args.maxDepth ?? 24,
      includePixels: args.includePixels ?? true,
    });
    const elements = res?.elements || res?.tree?.elements || [];
    const { rec, shortElements } = saveObservation(res?.snapshot || res, elements);
    const summary = {
      observationId: rec.id,
      window: res?.snapshot?.window || res?.window || { windowId: rec.windowId, title: rec.title, pid: rec.pid },
      elementCount: shortElements.length,
      elements: shortElements.slice(0, 200),
    };
    return { content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }] };
  }

  if (name === 'screen_shot') {
    const res = await invokeHelper('shot', {
      target: args.target || {},
      scope: args.scope || 'primary',
      maxSide: args.maxSide ?? 1600,
    });
    const { rec } = saveObservation(res?.snapshot || res, res?.elements || []);
    const b64 = res?.pngBase64 || res?.imageBase64 || res?.base64 || res?.image?.data || '';
    const meta = {
      observationId: rec.id,
      window: res?.snapshot?.window || res?.window || null,
      width: res?.width,
      height: res?.height,
      captureMethod: res?.captureMethod,
      scope: res?.scope || args.scope || 'primary',
    };
    const content = [{ type: 'text', text: JSON.stringify(meta, null, 2) }];
    if (b64) {
      content.push({ type: 'image', data: b64, mimeType: 'image/png' });
    }
    return { content };
  }

  if (name === 'click') {
    const { obs, windowId } = await resolveBasedOn(args.basedOn, args.windowId);
    const req = {
      windowId,
      elementId: mapElementId(obs, args.elementId),
      x: args.x,
      y: args.y,
      button: args.button || 'left',
      doubleClick: Boolean(args.doubleClick),
    };
    const res = await invokeHelper('click', { request: req, focusFallback: Boolean(args.focusFallback) });
    return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
  }

  if (name === 'type') {
    const { obs, windowId } = await resolveBasedOn(args.basedOn, args.windowId);
    const req = {
      windowId,
      elementId: mapElementId(obs, args.elementId),
      text: String(args.text ?? ''),
      clear: Boolean(args.clear),
      rollback: true,
    };
    const res = await invokeHelper('type', { request: req, focusFallback: Boolean(args.focusFallback) });
    return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
  }

  if (name === 'scroll') {
    const { obs, windowId } = await resolveBasedOn(args.basedOn, args.windowId);
    const req = {
      windowId,
      elementId: mapElementId(obs, args.elementId),
      direction: args.direction,
      amount: args.amount ?? 3,
    };
    const res = await invokeHelper('scroll', { request: req, focusFallback: Boolean(args.focusFallback) });
    return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
  }

  if (name === 'key') {
    const { windowId } = await resolveBasedOn(args.basedOn, args.windowId);
    const req = { windowId, keys: String(args.keys ?? '') };
    const res = await invokeHelper('key', { request: req, focusFallback: Boolean(args.focusFallback) });
    return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
  }

  return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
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
        serverInfo: { name: 'desktop-control-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || id === undefined) return;
  if (method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return; }
  if (method === 'tools/list') { send({ jsonrpc: '2.0', id, result: { tools: TOOLS } }); return; }
  if (method === 'tools/call') {
    try {
      const res = await handleToolCall(params?.name, params?.arguments || {});
      send({ jsonrpc: '2.0', id, result: res });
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

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  while (buf.length > 0) {
    if (buf.startsWith('Content-Length:')) {
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const m = buf.slice(0, headerEnd).match(/Content-Length:\s*(\d+)/i);
      const len = m ? parseInt(m[1], 10) : 0;
      const total = headerEnd + 4 + len;
      if (Buffer.byteLength(buf, 'utf8') < total) return;
      const body = buf.slice(headerEnd + 4, total);
      buf = buf.slice(total);
      handleMessage(body);
    } else {
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) handleMessage(line);
    }
  }
});
