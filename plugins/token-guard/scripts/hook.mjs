// Incremental planner context and idle-gap alerts (token-guard v2.2).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

function safeModelName(v) {
  if (typeof v !== 'string') return '';
  const trimmed = v.trim();
  if (!trimmed) return '';
  if (/^(gemini|claude|gpt|o[1-9])[-.a-z0-9]{0,60}$/i.test(trimmed)) return trimmed;
  return `model-${createHash('sha256').update(trimmed).digest('hex').slice(0, 8)}`;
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
      state.lastModel = typeof state.lastModel === 'string' ? state.lastModel : '';
      state.warmModel = typeof state.warmModel === 'string' ? state.warmModel : '';
      state.modelSwitchDrops = Number(state.modelSwitchDrops) || 0;
      state.lastDropTs = Number(state.lastDropTs) || 0;
      state.lastDropReason = typeof state.lastDropReason === 'string' ? state.lastDropReason : '';
      state.lastSwitchAlertTs = Number(state.lastSwitchAlertTs) || 0;
      state.capabilityMode = 'detect_and_advise_only';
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
      lastModel: '',
      warmModel: '',
      modelSwitchDrops: 0,
      lastDropTs: 0,
      lastDropReason: '',
      lastSwitchAlertTs: 0,
      capabilityMode: 'detect_and_advise_only',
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

        const prevTotal = state.total || 0;
        const prevTs = state.lastTs || 0;
        const prevModel = state.lastModel || '';
        const model = safeModelName(row.model);

        const peak = Math.max(state.peak || 0, prevTotal);
        const steepCompactDrop = peak >= 100000 && total < peak * 0.55 && total < 100000;
        const moderateDrop = peak >= 100000 && total < peak * 0.7;

        const ts = Date.parse(row.created_at);
        const hasTs = Number.isFinite(ts) && ts > 0;
        const withinSwitchWindow = !(hasTs && prevTs > 0) || (ts >= prevTs && ts - prevTs < 120000);
        if (
          !steepCompactDrop &&
          prevTotal >= 80000 &&
          prevModel &&
          model &&
          model !== prevModel &&
          Number.isFinite(row.cache_read_tokens) &&
          cache === 0 &&
          withinSwitchWindow
        ) {
          state.modelSwitchDrops = (state.modelSwitchDrops || 0) + 1;
          state.lastDropTs = hasTs ? ts : Date.now();
          state.lastDropReason = `${prevModel}->${model}`;
        }

        if (moderateDrop) {
          state.dropStreak = (state.dropStreak || 0) + 1;
        } else {
          state.dropStreak = 0;
        }

        if (steepCompactDrop || state.dropStreak >= 2) {
          state.alerts = [];
          state.cache = 0;
          state.recent = [];
          state.calls = 0;
          state.peak = total;
          state.dropStreak = 0;
          state.lastIdleAlertTs = 0;
          state.warmModel = '';
        } else {
          state.peak = Math.max(peak, total);
        }

        if (!hasTs || ts < state.lastTs || ts - state.lastTs >= IDLE_ALERT_MS) {
          state.recent = [];
        }
        state.lastTs = hasTs ? ts : 0;
        state.recent = [...(state.recent || []).slice(-3), {
          total, cached: Number.isFinite(row.cache_read_tokens) && cache >= 0 && cache <= total ? cache : null
        }];
        state.total = total;
        state.cache += cache;
        state.calls += 1;
        if (model) state.lastModel = model;
        if (total >= 80000 && cache > 0 && model) state.warmModel = model;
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
  const before = JSON.stringify(prev);
  const state = update(input.transcriptPath, prev || {});
  const crossed = THRESHOLDS.filter((t) => state.total >= t);
  if (state.total >= 80000 && state.cache >= 1000000) crossed.push('cache');
  const notify = crossed.some((t) => !state.alerts.includes(t));
  state.alerts = [...new Set([...state.alerts, ...crossed])];

  const idle = state.lastTs > 0 && Date.now() - state.lastTs >= IDLE_ALERT_MS;
  const idleDue = idle && state.total >= IDLE_ALERT_MIN_CTX && state.lastIdleAlertTs !== state.lastTs;
  if (idleDue) state.lastIdleAlertTs = state.lastTs;
  const switchDropDue = state.lastDropTs > 0 && state.lastDropTs !== (state.lastSwitchAlertTs || 0);
  if (switchDropDue) state.lastSwitchAlertTs = state.lastDropTs;
  if (before !== JSON.stringify(state)) writeJsonAtomic(file, state);
  if (notify || idleDue) {
    const k = n => Math.round(n / 1000) + 'K';
    const rows = state.recent || [];
    const known = rows.length >= 2 && rows.every(r => r.cached !== null);
    const ratio = known ? rows.reduce((a,r)=>a+r.cached,0) / rows.reduce((a,r)=>a+r.total,0) : null;
    const growing = rows.length >= 2 && state.total - rows[0].total >= 30000;
    const warm = !idle && known && ratio >= 0.85 && rows.at(-1).cached > 0 && !growing;
    const evidence = idle ? '静默较久，缓存待确认。' :
      known ? `近${rows.length}轮缓存读取占比${Math.round(ratio*100)}%。` : '近期缓存样本不足。';
    const warmModelSuffix = state.warmModel ? `(${state.warmModel})` : '';
    const advice = warm && state.total < 220000 ? `同阶段优先保留上下文和模型${warmModelSuffix}。` :
      (growing ? '上下文增长较快，先缩减工具输出。' : '') +
      '若换阶段或仍有多轮工作，先交接目标、证据和待办，再评估 /compact。';
    const switchSuffix = switchDropDue
      ? ` 检测到高上下文切模缓存归零(${state.lastDropReason})，本钩子仅检测与建议，请保持同模型或改用独立子代理。`
      : '';
    const msg = `> **AGY** 当前 ${k(state.total)}，阶段缓存读取 ${k(state.cache)}。${evidence}${advice}收尾可跳过压缩。${switchSuffix}`;
    return { injectSteps: [{ systemMessage: { systemMessage: '', metadata: { user_markdown: msg } } }] };
  }
  if (switchDropDue) {
    const msg = `> **AGY** 检测到高上下文切模导致缓存归零（${state.lastDropReason}，累计 ${state.modelSwitchDrops} 次）；本钩子仅做检测与建议，同阶段请保持原模型或改用独立子代理。`;
    return { injectSteps: [{ systemMessage: { systemMessage: '', metadata: { user_markdown: msg } } }] };
  }
  return {};
}

// 只保存交付位置，绝不复制正文或触发续轮。单根主会话且本轮有文件写入才记录。
async function bookmark(input) {
  const {conversationId,rootConversationId,workspacePaths,transcriptPath}=input;
  if (!conversationId || (rootConversationId && rootConversationId!==conversationId) ||
      workspacePaths?.length!==1 || !transcriptPath || input.continuationActive) return;
  const fd=fs.openSync(transcriptPath,'r');
  let raw;
  try {
    const size=fs.fstatSync(fd).size;
    const buf=Buffer.alloc(Math.min(131072,size));
    raw=buf.subarray(0,fs.readSync(fd,buf,0,buf.length,size-buf.length)).toString('utf8');
  } finally { fs.closeSync(fd); }
  let step=null;
  for (const line of raw.trimEnd().split('\n').reverse()) {
    let event;
    try { event=JSON.parse(line); } catch { break; }
    if (event.type==='USER_INPUT'||event.type==='CHECKPOINT') break;
    if (event.type!=='PLANNER_RESPONSE') continue;
    if (step===null) {
      if (event.tool_calls?.length || !event.content) return;
      step=event.step_index;
    }
    if (event.tool_calls?.some(t=>['edit_file','write_file'].includes(t.name))) {
      const module=path.resolve(PLUGIN_ROOT,'../../scripts/work/continuity.mjs');
      const {continuity}=await import(pathToFileURL(module));
      continuity('bookmark',{workspace:workspacePaths[0],conversationId,step});
      return;
    }
  }
}

async function main() {
  let event = '';
  try {
    const raw = await readStdin();
    if (!raw.trim()) {
      process.stdout.write('{}');
      return;
    }

    const input = JSON.parse(raw.replace(/^\uFEFF/, ''));
    event = input?.hookEventName || '';

    let out = {};
    if (event === 'PreToolUse') {
      out = { decision: 'allow' };
    } else if (event === 'PreInvocation') {
      out = handlePreInvocation(input);
    } else if (event === 'Stop') {
      try {
        const mod=path.resolve(PLUGIN_ROOT,'../../scripts/bench/agy-delivery.mjs');
        (await import(pathToFileURL(mod))).mark(input);
      } catch {}
      await bookmark(input);
    }

    process.stdout.write(JSON.stringify(out));
  } catch {
    process.stdout.write(event === 'PreToolUse' ? '{"decision":"allow"}' : '{}');
  }
}

main();
