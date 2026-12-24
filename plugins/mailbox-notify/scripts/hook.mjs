/**
 * Antigravity 生命周期 Hook 入口 —— 同步处理轮次状态，实际发信与超时等待交给 detached 后台进程。
 * 配置文件读取顺序：环境变量 AGY_MAILBOX_NOTIFY_CONFIG > 插件目录 config.json > 上游 dsh-mailbox-notify/config.json。
 */
import { beginTurn, countRequests } from './turn.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const STATE_DIR = process.env.PLUGIN_DATA || path.join(PLUGIN_ROOT, '.state');
const WORKER_SCRIPT = path.join(__dirname, 'worker.mjs');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function safeId(id) {
  return String(id || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

function stateFile(convId) {
  return path.join(STATE_DIR, `conv-${safeId(convId)}.json`);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function loadConfig() {
  const upstreamDir = process.env.AGY_MAILBOX_NOTIFY_DIR || path.resolve(PLUGIN_ROOT, '..');
  const candidates = [
    process.env.AGY_MAILBOX_NOTIFY_CONFIG,
    path.join(PLUGIN_ROOT, 'config.json'),
    path.join(upstreamDir, 'config.json'),
  ].filter(Boolean);

  let merged = {
    channel: 'mail',
    notifyOn: 'goals',
    longTaskMs: 60000,
    minToolCalls: 2,
    debounceMs: 60000,
    cleanupOld: true,
    mailTag: '[agy-notify]',
    approvalTimeoutMs: 60000,
    questionTimeoutMs: 60000,
    link: 'https://antigravity.google.com',
    mailTimeoutMs: 15000,
  };

  for (const p of candidates.reverse()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        merged = {
          ...merged,
          ...parsed,
          mail: { ...(merged.mail || {}), ...(parsed.mail || {}) },
          imap: { ...(merged.imap || {}), ...(parsed.imap || {}) },
          ntfy: { ...(merged.ntfy || {}), ...(parsed.ntfy || {}) },
        };
      }
    } catch {}
  }
  // 保持独立 tag 与 AGY 远程控制链接，不与 DSH 旧通知互相误删
  if (!process.env.AGY_NOTIFY_KEEP_DSH_TAG) {
    merged.mailTag = '[agy-notify]';
  }
  if (!merged.link || merged.link.includes('.ts.net')) {
    merged.link = 'https://antigravity.google.com';
  }
  return merged;
}

function spawnWorker(args) {
  const child = spawn(process.execPath, [WORKER_SCRIPT, ...args], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, PLUGIN_DATA: STATE_DIR },
  });
  child.unref();
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem ? `${m} 分 ${rem} 秒` : `${m} 分钟`;
}

function isSubagentConversation(input, state) {
  if (input.lastUserInput || state.lastUserInput) return false;
  const tp = input.transcriptPath;
  if (tp) {
    let fd;
    try {
      fd = fs.openSync(tp, 'r');
      const buf = Buffer.alloc(4096);
      const bytesRead = fs.readSync(fd, buf, 0, 4096, 0);
      const head = buf.subarray(0, bytesRead).toString('utf8');
      if (head.includes('"USER_INPUT"')) return false;
      return true;
    } catch {
      // ignore read failure and fall through
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }
  return true;
}

let fallback = {};
async function main() {
  const raw = await readStdin();
  let input = {};
  try { input = raw.trim() ? JSON.parse(raw) : {}; } catch {}

  const event = input.hookEventName || '';
  if (event === 'PreToolUse') fallback = {decision:'allow'};
  const convId = input.conversationId || 'unknown';
  const file = stateFile(convId);
  const now = Date.now();
  const cfg = loadConfig();

  const state = readJson(file, {
    conversationId: convId,
    turnStartMs: 0,
    lastNotifyMs: 0,
    lastUserInput: '',
    cwd: '',
    pending: {},
  });

  if (input.lastUserInput) state.lastUserInput = String(input.lastUserInput).slice(0, 200);
  if (input.cwd) state.cwd = input.cwd;
  else if (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) state.cwd = input.workspacePaths[0];

  if (cfg.notifySubagents !== true && isSubagentConversation(input, state)) {
    if (event === 'PreToolUse') {
      process.stdout.write(JSON.stringify({ decision: 'allow' }));
    } else {
      process.stdout.write('{}');
    }
    return;
  }

  if (event === 'PreInvocation') {
    // 若上一轮已 Stop（turnStartMs === 0），标记新一轮起点
    if (!state.turnStartMs) {
      state.turnStartMs = now;
      state.mark = beginTurn(input.transcriptPath);
    }
    state.pending = {};
    writeJson(file, state);
    process.stdout.write('{}');
    return;
  }

  if (event === 'PreToolUse') {
    if (!state.turnStartMs) {
      state.turnStartMs = now;
      state.mark = beginTurn(input.transcriptPath);
    }
    const tc = input.toolCall || {};
    const toolName = String(tc.name || '');
    const callId = String(tc.id || `call_${now}`);
    const isQuestion = toolName === 'ask_question';
    const timeoutMs = isQuestion ? cfg.questionTimeoutMs : cfg.approvalTimeoutMs;

    if (timeoutMs > 0 && !(cfg.smartDigest===true && (cfg.draft===true||cfg.stopped===true||input.draft===true))) {
      let detail = '';
      if (isQuestion) {
        const qs = tc.args?.questions;
        if (Array.isArray(qs) && qs.length) {
          detail = qs.map((q, idx) => {
            const opts = Array.isArray(q.options) ? q.options.map((o, j) => `  ${j + 1}. ${o}`).join('\n') : '';
            return `问题 ${idx + 1}: ${q.question || ''}${opts ? '\n' + opts : ''}`;
          }).join('\n\n');
        }
      } else {
        const cmd = tc.args?.CommandLine || tc.args?.Path || '';
        detail = `工具: ${toolName}${cmd ? `\n目标: ${String(cmd).slice(0, 200)}` : ''}`;
      }

      state.pending[callId] = {
        kind: isQuestion ? 'question' : 'approval',
        toolName,
        detail,
        startedAt: now,
      };
      writeJson(file, state);

      spawnWorker([
        'wait',
        file,
        callId,
        String(timeoutMs),
      ]);
    }
    // PreToolUse 仅挂在 ask_question 上，必须返回合法 decision: "allow" 否则 AGY 会当作 deny
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
    return;
  }

  if (event === 'PostToolUse') {
    const tc = input.toolCall || {};
    const callId = String(tc.id || '');
    if (callId && state.pending && state.pending[callId]) {
      delete state.pending[callId];
    }
    writeJson(file, state);
    process.stdout.write('{}');
    return;
  }

  if (event === 'Stop') {
    state.pending = {};
    const reason = String(input.terminationReason || 'NO_TOOL_CALL');
    const fullyIdle = input.fullyIdle !== false;
    const elapsedMs = state.turnStartMs ? (now - state.turnStartMs) : 0;
    const toolCalls = countRequests(state.mark, input.transcriptPath);

    // 决定是否发送通知
    let kind = null;
    if (reason === 'ERROR' || reason === 'MAX_INVOCATIONS' || reason === 'MAX_TOKEN_BUDGET_EXCEEDED') {
      kind = 'error';
    } else if (reason === 'USER_CANCELED') {
      if (elapsedMs >= 30000) kind = 'aborted';
    } else if (reason === 'NO_TOOL_CALL' && fullyIdle) {
      if (cfg.notifyOn === 'all') {
        kind = 'completed';
      } else if (cfg.notifyOn === 'goals') {
        if (elapsedMs >= cfg.longTaskMs || (toolCalls !== null && toolCalls >= cfg.minToolCalls)) {
          if (now - (state.lastNotifyMs || 0) >= cfg.debounceMs) {
            kind = 'completed';
          }
        }
      }
    }

    const started=state.turnStartMs;
    if(cfg.smartDigest===true && (input.draft===true || cfg.draft===true || cfg.stopped===true ||
        reason==='USER_CANCELED' || (kind==='completed'&&!started)))kind=null;
    // 重置本轮计时
    state.turnStartMs = 0;
    delete state.mark;
    if (kind === 'completed') state.lastNotifyMs = now;
    writeJson(file, state);

    if(cfg.smartDigest===true && (kind==='completed'||reason==='USER_CANCELED')){
      const {inbox}=await import('./digest.mjs');
      const box=inbox(STATE_DIR);
      try{
        if(reason==='USER_CANCELED')box.read(convId);
        else{
          const titleSnippet = (state.lastUserInput || '未命名对话').replace(/\s+/g, ' ').trim().slice(0, 40);
          if(box.add(convId,started,titleSnippet))spawnWorker(['digest']);
        }
      }finally{box.close();}
    }else if (kind) {
      const payloadFile = path.join(STATE_DIR, `job-${safeId(convId)}-${now}.json`);
      const titleSnippet = (state.lastUserInput || '未命名对话').replace(/\s+/g, ' ').slice(0, 40);
      const kindMap = {
        completed: { short: '✅ 完成', title: '✅ 任务完成' },
        error: { short: '❌ 出错', title: '❌ 任务出错' },
        aborted: { short: '⚠️ 中断', title: '⚠️ 任务中断' },
      };
      const meta = kindMap[kind] || kindMap.completed;
      const subject = `${cfg.mailTag} ${meta.short} · ${titleSnippet}`;
      const lines = [
        `${meta.title}`,
        `会话: ${convId.slice(0, 8)}`,
        `工作区: ${state.cwd || '(未知)'}`,
        `耗时: ${formatDuration(elapsedMs)} · 工具请求: ${toolCalls ?? '未知'}`,
        state.lastUserInput ? `请求: ${state.lastUserInput}` : '',
        input.error ? `错误: ${String(input.error).slice(0, 300)}` : '',
        cfg.link ? `远程查看: ${cfg.link}` : '',
      ].filter(Boolean);

      writeJson(payloadFile, { subject, text: lines.join('\n'), kind });
      spawnWorker(['send', payloadFile]);
    }

    process.stdout.write('{}');
    return;
  }

  process.stdout.write('{}');
}

main().catch(() => {
  process.stdout.write(JSON.stringify(fallback));
});
