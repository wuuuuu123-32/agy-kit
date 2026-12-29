import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { CLIENT_NAME, BRIDGE_VERSION, DEFAULTS } from './constants.mjs';
import { BridgeError, CODES } from './errors.mjs';

const STRIP_ENV_KEYS = new Set([
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_API_BASE',
  'OPENAI_ORG_ID',
  'OPENAI_ORGANIZATION',
  'OPENAI_PROJECT_ID',
  'CODEX_API_KEY',
  'CHATGPT_BASE_URL',
  'AZURE_OPENAI_API_KEY',
  'AZURE_OPENAI_ENDPOINT',
  'ANTHROPIC_API_KEY',
]);

export function sanitizeChildEnv(baseEnv = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (STRIP_ENV_KEYS.has(k.toUpperCase())) continue;
    env[k] = v;
  }
  return env;
}

const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'applyPatchApproval',
  'execCommandApproval',
  'item/tool/call',
]);

const INPUT_REQUEST_METHODS = new Set([
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
]);

export class JsonlDecoder {
  constructor(onMessage) {
    this.buf = Buffer.alloc(0);
    this.onMessage = onMessage;
  }

  push(chunk) {
    if (!chunk || !chunk.length) return;
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.buf = this.buf.length ? Buffer.concat([this.buf, part]) : part;
    while (this.buf.length) {
      const nl = this.buf.indexOf(10);
      if (nl < 0) return;
      const lineBuf = this.buf.subarray(0, nl);
      this.buf = this.buf.subarray(nl + 1);
      const line = lineBuf.toString('utf8').replace(/\r$/, '').trim();
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this.onMessage(msg);
    }
  }
}

export class CodexRpcClient extends EventEmitter {
  constructor({ binary, args, cwd, env, timeoutMs = DEFAULTS.rpcTimeoutMs }) {
    super();
    this.binary = binary;
    this.args = args;
    this.cwd = cwd;
    this.env = env || sanitizeChildEnv();
    this.timeoutMs = timeoutMs;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.notificationBuffer = [];
    this.maxBufferedNotifications = 512;
    this.closed = false;
    this.exitInfo = null;
    this.deniedServerRequests = [];
    this.needsInputRequests = [];
    this.decoder = new JsonlDecoder((msg) => this._handleMessage(msg));
  }

  start() {
    if (this.proc) return;
    // 支持 tests/codex-bridge-fake-server.mjs 通过 .mjs/.js 路径在 Node 中启动
    const isJsScript = /\.(?:m|c)?js$/i.test(this.binary);
    const cmd = isJsScript ? process.execPath : this.binary;
    const cmdArgs = isJsScript ? [this.binary, ...this.args] : this.args;

    this.proc = spawn(cmd, cmdArgs, {
      cwd: this.cwd,
      env: this.env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.proc.stdout.on('data', (chunk) => {
      this.decoder.push(chunk);
    });
    // 吞掉 stderr 防止管道堵塞，绝不写进 MCP stdout 或明文日志
    this.proc.stderr.on('data', () => {});

    this.proc.on('error', (err) => {
      this._rejectAll(new BridgeError(CODES.BINARY_UNAVAILABLE, `Codex 进程启动失败: ${err?.code || 'error'}`));
    });
    this.proc.on('exit', (code, signal) => {
      this.closed = true;
      this.exitInfo = { code, signal };
      this._rejectAll(new BridgeError(CODES.RPC_ERROR, 'Codex App Server 连接已断开', { exitCode: code }));
      this.emit('disconnect', this.exitInfo);
    });
  }

  _rejectAll(err) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  _write(obj) {
    if (this.closed || !this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new BridgeError(CODES.RPC_ERROR, 'Codex App Server 输入流已关闭');
    }
    this.proc.stdin.write(JSON.stringify(obj) + '\n', 'utf8');
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    // 响应
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (entry) {
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new BridgeError(
            CODES.RPC_ERROR,
            `RPC ${entry.method} 返回错误 (${msg.error.code ?? 'unknown'})`,
            { rpcMethod: entry.method, rpcCode: msg.error.code ?? null }
          ));
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }

    // 服务端发起请求（提权审批、工具调用、用户输入请求）
    if (msg.id !== undefined && typeof msg.method === 'string') {
      this._handleServerRequest(msg);
      return;
    }

    // 通知
    if (typeof msg.method === 'string') {
      if (this.listenerCount('notification') === 0) {
        if (this.notificationBuffer.length >= this.maxBufferedNotifications) {
          this.notificationBuffer.shift();
        }
        this.notificationBuffer.push(msg);
      } else {
        this.emit('notification', msg);
      }
    }
  }

  drainBufferedNotifications() {
    const out = this.notificationBuffer;
    this.notificationBuffer = [];
    return out;
  }

  _handleServerRequest(msg) {
    const { id, method } = msg;
    if (APPROVAL_METHODS.has(method)) {
      this.deniedServerRequests.push({ method, ts: Date.now() });
      this.emit('policyBlocked', { method });
      let result;
      if (method === 'item/tool/call') {
        result = { contentItems: [], success: false };
      } else if (method === 'item/permissions/requestApproval') {
        result = { permissions: {}, scope: 'turn' };
      } else {
        result = { decision: 'decline' };
      }
      try {
        this._write({ jsonrpc: '2.0', id, result });
      } catch {}
      return;
    }

    if (INPUT_REQUEST_METHODS.has(method)) {
      this.needsInputRequests.push({ method, params: msg.params || null, ts: Date.now() });
      this.emit('needsInput', { method, params: msg.params || null });
      const result = method === 'mcpServer/elicitation/request'
        ? { action: 'cancel', content: null }
        : { answers: {} };
      try {
        this._write({ jsonrpc: '2.0', id, result });
      } catch {}
      return;
    }

    // 未知服务端请求一律拒绝，绝不无限挂起
    try {
      this._write({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Server request rejected by bridge policy' },
      });
    } catch {}
  }

  call(method, params = {}, timeoutMs = this.timeoutMs) {
    if (!this.proc) this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new BridgeError(CODES.RPC_ERROR, `RPC ${method} 超时`, { rpcMethod: method, timeoutMs }));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this._write({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params = undefined) {
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    this._write(payload);
  }

  async initialize({ experimentalApi = false } = {}) {
    this.start();
    const params = {
      clientInfo: {
        name: CLIENT_NAME,
        version: BRIDGE_VERSION,
      },
    };
    if (experimentalApi) {
      params.capabilities = { experimentalApi: true };
    }
    const res = await this.call('initialize', params);
    this.notify('initialized');
    return res;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    try { proc.stdin.end(); } catch {}
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        resolve();
      }, 1500);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try { proc.kill(); } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}
