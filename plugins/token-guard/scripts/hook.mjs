// Windows command compression and incremental planner statistics (token-guard v2).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const RTK_BIN =
  process.env.RTK_BIN ||
  path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'rtk.exe' : 'rtk');

const UNSAFE_SHELL_CHARS = /[;|&><$`\r\n]/;
const READONLY_DEV_PATTERNS = [
  /^git\s+(?:(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?)(?:status|diff|log|show)(?:\s|$)/,
  /^git\s+(?:(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?)branch(?:\s+(?:--list|--show-current|--merged|--no-merged|-[arv]+))*\s*$/,
  /^(?:pytest|ruff\s+check|tsc\s+--noEmit|eslint|cargo\s+(?:check|test|clippy))(?:\s|$)/,
  /^gh\s+(?:pr|issue|run)\s+(?:list|view|status|checks|diff)(?:\s|$)/,
];
const DISALLOWED_WRITE_FLAGS =
  /(?:^|\s)(?:--fix(?:-dry-run)?|--add-noqa|--output(?:-file)?(?:=|\s)|--write|--update-snapshots|--snapshot-update|--junitxml(?:=|\s)|--cache|--init|--watch|--web|--tsBuildInfoFile(?:=|\s)|-(?:o|w|d|D|m|M|f)(?:\s|$))/i;

const THRESHOLDS = [120000, 160000, 220000];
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

function handlePreToolUse(input) {
  if (input?.toolCall?.name !== 'run_command') return { decision: 'allow' };
  const raw = input?.toolCall?.args?.CommandLine;
  if (typeof raw !== 'string') return { decision: 'allow' };
  const trimmed = raw.trim();
  if (!trimmed) return { decision: 'allow' };
  if (/^rtk(?:\s|$)/i.test(trimmed)) return { decision: 'allow' };
  if (UNSAFE_SHELL_CHARS.test(trimmed)) return { decision: 'allow' };
  if (DISALLOWED_WRITE_FLAGS.test(trimmed)) return { decision: 'allow' };
  if (!fs.existsSync(RTK_BIN)) return { decision: 'allow' };

  const matched = READONLY_DEV_PATTERNS.some((re) => re.test(trimmed));
  if (!matched) return { decision: 'allow' };

  return {
    decision: 'allow',
    overwrite: {
      CommandLine: `rtk ${trimmed}`,
    },
  };
}

function getFileIdentity(file, stat) {
  const fd = fs.openSync(file, 'r');
  try {
    const sampleLen = Math.min(256, stat.size);
    const headBuf = Buffer.allocUnsafe(sampleLen);
    if (sampleLen > 0) fs.readSync(fd, headBuf, 0, sampleLen, 0);
    const headHash = createHash('sha256').update(headBuf).digest('hex').slice(0, 12);
    return `${file}:${Math.trunc(stat.birthtimeMs || 0)}:${headHash}`;
  } finally {
    fs.closeSync(fd);
  }
}

// Consume only complete JSONL records. Skip huge tool payloads without buffering them.
function update(file, state) {
  const stat = fs.statSync(file);
  const key = getFileIdentity(file, stat);
  if (key !== state.key || stat.size < (state.offset || 0)) {
    state = {
      key,
      offset: 0,
      total: 0,
      peak: 0,
      dropStreak: 0,
      alerts: [],
      cache: 0,
      calls: 0,
      skippedHugeLines: 0,
    };
    if (stat.size > COLD_START_MAX_BYTES) {
      state.offset = stat.size - COLD_START_MAX_BYTES;
      state.skipPartialFirstLine = true;
    }
  }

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
        } else {
          state.peak = Math.max(peak, total);
        }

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
  writeJsonAtomic(file, state);

  if (!notify) return {};
  const k = (n) => Math.round(n / 1000) + 'K';
  const msg =
    `> **AGY** 当前 ${k(state.total)}，阶段缓存读取 ${k(state.cache)}（${state.calls} 次）。` +
    (state.total >= 220000 ? '建议在安全停顿点压缩。' : '若还有大量调用，建议阶段交接时压缩。') +
    ' 即将结束可跳过 `/compact`';
  return { injectSteps: [{ systemMessage: { systemMessage: '', metadata: { user_markdown: msg } } }] };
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
      out = handlePreToolUse(input);
    } else if (event === 'PreInvocation') {
      out = handlePreInvocation(input);
    }

    process.stdout.write(JSON.stringify(out));
  } catch {
    process.stdout.write(event === 'PreToolUse' ? '{"decision":"allow"}' : '{}');
  }
}

main();
