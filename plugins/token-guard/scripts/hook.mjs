// Incremental planner context and idle-gap alerts (token-guard v2.1).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

const THRESHOLDS = [120000, 160000, 220000];
const IDLE_ALERT_MIN_CTX = 120000;
const IDLE_ALERT_MS = 10 * 60 * 1000;
const TAIL_READ_BYTES = 65536;
const COLD_START_MAX_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
  });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  for (let i = 0; i < 3; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && i < 2) {
        sleepSync(15);
        continue;
      }
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  }
}

function hashHead(fd, len) {
  const buf = Buffer.allocUnsafe(len);
  if (len > 0) fs.readSync(fd, buf, 0, len, 0);
  return createHash('sha256').update(buf).digest('hex').slice(0, 12);
}

function syncFileIdentity(file, stat, state) {
  const birth = Math.trunc(stat.birthtimeMs || 0);
  const fullLen = Math.min(256, stat.size);
  const fd = fs.openSync(file, 'r');
  try {
    const prevLen = Number(state.headBytes) || 0;
    const matched =
      state.file === file &&
      state.birth === birth &&
      stat.size >= (state.offset || 0) &&
      prevLen > 0 &&
      stat.size >= prevLen &&
      typeof state.headHex === 'string' &&
      hashHead(fd, prevLen) === state.headHex;

    if (matched) {
      if (prevLen < fullLen) {
        state.headBytes = fullLen;
        state.headHex = hashHead(fd, fullLen);
      }
      state.lastTs = Number(state.lastTs) || 0;
      state.lastIdleAlertTs = Number(state.lastIdleAlertTs) || 0;
      return state;
    }

    const next = {
      file,
      birth,
      headBytes: fullLen,
      headHex: hashHead(fd, fullLen),
      offset: 0,
      total: 0,
      peak: 0,
      dropStreak: 0,
      alerts: [],
      cache: 0,
      calls: 0,
      skippedHugeLines: 0,
      lastTs: 0,
      lastIdleAlertTs: 0,
    };
    if (stat.size > COLD_START_MAX_BYTES) {
      next.offset = stat.size - COLD_START_MAX_BYTES;
      next.skipPartialFirstLine = true;
    }
    return next;
  } finally {
    fs.closeSync(fd);
  }
}

// Consume only complete JSONL records. Skip huge tool payloads without buffering them.
function update(file, state) {
  const stat = fs.statSync(file);
  state = syncFileIdentity(file, stat, state || {});

  const fd = fs.openSync(file, 'r');
  let pos = state.offset || 0;
  let parts = [];
  let bytes = 0;
  try {
    while (pos < stat.size) {
      const buf = Buffer.allocUnsafe(Math.min(TAIL_READ_BYTES, stat.size - pos));
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (!n) break;
      let start = 0;
      while (start < n) {
        const nl = buf.subarray(0, n).indexOf(10, start);
        const end = nl < 0 ? n : nl;
        bytes += end - start;
        if (bytes <= MAX_LINE_BYTES && !state.skipPartialFirstLine) {
          parts.push(buf.subarray(start, end));
        }
        if (nl < 0) break;

        state.offset = pos + nl + 1;
        if (state.skipPartialFirstLine) {
          state.skipPartialFirstLine = false;
          parts = [];
          bytes = 0;
          start = nl + 1;
          continue;
        }
        if (bytes > MAX_LINE_BYTES) {
          state.skippedHugeLines = (state.skippedHugeLines || 0) + 1;
          parts = [];
          bytes = 0;
          start = nl + 1;
          continue;
        }

        let row;
        try {
          const lineStr = Buffer.concat(parts).toString('utf8').replace(/^\uFEFF/, '').trim();
          row = lineStr ? JSON.parse(lineStr) : null;
        } catch {}
        parts = [];
        bytes = 0;
        start = nl + 1;
        if (row?.type !== 'PLANNER_RESPONSE') continue;

        const cache = Number(row.cache_read_tokens) || 0;
        const total = (Number(row.input_tokens) || 0) + cache;
        if (total <= 0) continue;

        const peak = Math.max(state.peak || 0, state.total || 0);
        const steepCompactDrop = peak >= 100000 && total < peak * 0.55 && total < 100000;
        const moderateDrop = peak >= 100000 && total < peak * 0.7;

        if (moderateDrop) {
          state.dropStreak = (state.dropStreak || 0) + 1;
        } else {
          state.dropStreak = 0;
        }

        if (steepCompactDrop || state.dropStreak >= 2) {
          state.alerts = [];
          state.cache = 0;
          state.calls = 0;
          state.peak = total;
          state.dropStreak = 0;
          state.lastIdleAlertTs = 0;
        } else {
          state.peak = Math.max(peak, total);
        }

        const ts = Date.parse(row.created_at);
        if (Number.isFinite(ts) && ts > 0) state.lastTs = ts;
        state.total = total;
        state.cache += cache;
        state.calls += 1;
      }
      pos += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return state;
}

function handlePreInvocation(input) {
  if (Number(input.invocationNum) !== 0 || !input.transcriptPath) return {};
  if (!fs.existsSync(input.transcriptPath)) return {};

  const dir = input.artifactDirectoryPath
    ? path.join(input.artifactDirectoryPath, 'scratch')
    : process.env.PLUGIN_DATA || path.join(PLUGIN_ROOT, '.state');
  const convId = String(input.conversationId || 'default');
  const convHash = createHash('sha256').update(convId).digest('hex').slice(0, 8);
  const file = path.join(dir, `.token_guard_v2_${convHash}.json`);

  const prev = readJson(file, {});
  const state = update(input.transcriptPath, prev || {});
  const crossed = THRESHOLDS.filter((t) => state.total >= t);
  if (state.total >= 80000 && state.cache >= 1000000) crossed.push('cache');
  const notify = crossed.some((t) => !state.alerts.includes(t));
  state.alerts = [...new Set([...state.alerts, ...crossed])];

  const k = (n) => Math.round(n / 1000) + 'K';
  if (notify) {
    writeJsonAtomic(file, state);
    const msg =
      `> **AGY** 当前 ${k(state.total)}，阶段缓存读取 ${k(state.cache)}（${state.calls} 次）。` +
      (state.total >= 220000 ? '建议在安全停顿点压缩。' : '若还有大量调用，建议阶段交接时压缩。') +
      ' 即将结束可跳过 `/compact`';
    return { injectSteps: [{ systemMessage: { systemMessage: '', metadata: { user_markdown: msg } } }] };
  }

  const idleDue =
    state.total >= IDLE_ALERT_MIN_CTX &&
    state.lastTs > 0 &&
    (state.lastIdleAlertTs || 0) !== state.lastTs &&
    Date.now() - state.lastTs >= IDLE_ALERT_MS;
  if (idleDue) {
    state.lastIdleAlertTs = state.lastTs;
    writeJsonAtomic(file, state);
    const msg = `> **AGY** 当前上下文 ${k(state.total)} 且已静默较久，历史缓存可能已失效；若开启新阶段建议更新 HANDOFF 后 \`/compact\` 或开新会话。`;
    return { injectSteps: [{ systemMessage: { systemMessage: '', metadata: { user_markdown: msg } } }] };
  }

  writeJsonAtomic(file, state);
  return {};
}

async function main() {
  let event = '';
  try {
    const raw = await readStdin();
    if (!raw.trim()) {
      process.stdout.write('{}');
      return;
    }

    const input = JSON.parse(raw);
    event = input?.hookEventName || '';

    let out = {};
    if (event === 'PreToolUse') {
      out = { decision: 'allow' };
    } else if (event === 'PreInvocation') {
      out = handlePreInvocation(input);
    }

    process.stdout.write(JSON.stringify(out));
  } catch {
    process.stdout.write(event === 'PreToolUse' ? '{"decision":"allow"}' : '{}');
  }
}

main();
