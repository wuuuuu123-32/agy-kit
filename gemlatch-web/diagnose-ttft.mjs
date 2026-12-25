// 只读分阶段 TTFT 全链路诊断脚本（零外部依赖、零抢焦点、零反检测、脱敏输出）。
// 采集 click -> StreamGenerate request/response/data/finish -> thinking UI 起止 -> first_text -> ready 全时间线。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cleanupChatById } from './cleanup-chat.mjs';
import { buildPollStateJs } from './extract-core.mjs';
import {
  BUILD_AUTH_PROBE_JS,
  EDITOR_SELECTOR_JS,
  SEND_BUTTON_SELECTOR_JS,
  evaluateAuthState,
} from './web-auth.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sub(a, b) {
  return (Number.isFinite(a) && Number.isFinite(b)) ? (a - b) : null;
}

function sanitizePathname(rawUrl = '') {
  try {
    const u = new URL(String(rawUrl));
    if (!/(^|\.)google\.com$|(^|\.)googleapis\.com$|(^|\.)googleusercontent\.com$/i.test(u.hostname)) return '';
    return u.pathname.replace(/\/[0-9a-f]{12,32}(?=\/|$)/gi, '/<id>').slice(0, 140);
  } catch {
    return '';
  }
}

function sanitizeHostPath(rawUrl = '') {
  try {
    const u = new URL(String(rawUrl));
    if (/^(fonts\.|www\.gstatic\.|ssl\.gstatic\.|lh\d+\.googleusercontent\.|play\.google\.com$)/i.test(u.hostname)) return '';
    const p = u.pathname.replace(/\/[0-9a-f]{12,32}(?=\/|$)/gi, '/<id>').slice(0, 120);
    return `${u.hostname}${p}`;
  } catch {
    return '';
  }
}

export function summarizeTimeline(ev = {}) {
  const streamReq = Number.isFinite(ev.stream_request_ms) ? ev.stream_request_ms : null;
  const streamResp = Number.isFinite(ev.stream_response_ms) ? ev.stream_response_ms : null;
  const streamFirstData = Number.isFinite(ev.stream_first_data_ms) ? ev.stream_first_data_ms : null;
  const thinkStart = Number.isFinite(ev.thinking_first_seen_ms) ? ev.thinking_first_seen_ms : null;
  const thinkEnd = Number.isFinite(ev.thinking_end_ms) ? ev.thinking_end_ms : null;
  const firstText = Number.isFinite(ev.first_text_ms) ? ev.first_text_ms : null;
  const lastText = Number.isFinite(ev.last_text_ms) ? ev.last_text_ms : null;
  const elapsed = Number.isFinite(ev.elapsed_ms) ? ev.elapsed_ms : null;

  const dispatchDelay = streamReq;
  const responseHeadersWait = sub(streamResp, streamReq);
  const firstDataWait = sub(streamFirstData, streamReq);
  const thinkingStartDelay = thinkStart;
  const thinkingVisible = Number.isFinite(thinkStart)
    ? (Number.isFinite(thinkEnd) ? (thinkEnd - thinkStart) : (Number.isFinite(elapsed) ? (elapsed - thinkStart) : null))
    : null;
  const postThinkingGap = sub(firstText, thinkEnd);
  const firstDataToText = sub(firstText, streamFirstData);
  const textEmit = sub(lastText, firstText);

  let diagnosisBucket = 'UNKNOWN';
  if (streamReq === null) {
    diagnosisBucket = 'S5_NO_STREAM_REQUEST';
  } else if (dispatchDelay >= 15000 && (elapsed === null || dispatchDelay >= Math.max(15000, (firstText ?? elapsed) * 0.4))) {
    diagnosisBucket = 'S2_PRE_DISPATCH_DELAY';
  } else if (
    (Number.isFinite(responseHeadersWait) && responseHeadersWait >= 15000) ||
    (streamFirstData === null && elapsed !== null && elapsed - streamReq >= 15000) ||
    (Number.isFinite(firstDataWait) && firstDataWait >= 15000)
  ) {
    diagnosisBucket = 'S3_UPSTREAM_HEADERS_OR_FIRST_DATA_WAIT';
  } else if (
    Number.isFinite(postThinkingGap) && postThinkingGap >= 15000
  ) {
    diagnosisBucket = 'S4_POST_THINKING_OR_RENDER_GAP';
  } else if (
    Number.isFinite(thinkingVisible) && thinkingVisible >= 10000 &&
    (firstText === null || thinkingVisible >= firstText * 0.4)
  ) {
    diagnosisBucket = 'S1_THINKING_DOMINATED';
  } else if (
    streamFirstData !== null && thinkStart === null &&
    ((Number.isFinite(firstDataToText) && firstDataToText >= 15000) || (firstText === null && elapsed !== null && elapsed - streamFirstData >= 15000))
  ) {
    diagnosisBucket = 'S6_SILENT_DATA_WAIT';
  } else if (firstText !== null && firstText < 15000) {
    diagnosisBucket = 'FAST_OK';
  } else if (Number.isFinite(thinkingVisible) && thinkingVisible > 0) {
    diagnosisBucket = 'S1_THINKING_DOMINATED';
  }

  return {
    dispatch_delay_ms: dispatchDelay,
    response_headers_wait_ms: responseHeadersWait,
    first_data_wait_ms: firstDataWait,
    thinking_start_delay_ms: thinkingStartDelay,
    thinking_visible_ms: thinkingVisible,
    post_thinking_gap_ms: postThinkingGap,
    first_data_to_text_ms: firstDataToText,
    text_emit_ms: textEmit,
    diagnosis_bucket: diagnosisBucket,
  };
}

function parseArgs(argv) {
  const get = (k, d = '') => {
    const idx = argv.indexOf(k);
    return idx >= 0 && argv[idx + 1] !== undefined ? argv[idx + 1] : d;
  };
  return {
    cdpPort: Number(get('--cdp-port', '9222')) || 9222,
    model: get('--model', 'Neon'),
    thinking: get('--thinking', 'high'),
    promptFile: get('--prompt-file', ''),
    variant: get('--variant', 'unnamed'),
    timeoutSec: Math.max(20, Number(get('--timeout-sec', '210')) || 210),
    pollMs: Math.max(200, Number(get('--poll-ms', '500')) || 500),
    keepChat: argv.includes('--keep-chat'),
    noAgyEnd: argv.includes('--no-agy-end'),
  };
}

function runPrepare(cdpPort, model, thinking) {
  const prepPath = join(__dirname, 'prepare-web.mjs');
  return new Promise((resolveDone) => {
    const child = spawn(
      process.execPath,
      [prepPath, String(cdpPort), '--fresh', '--model', model, '--thinking', thinking],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolveDone({ exitCode: 13, parsed: { ok: false, reason: 'prepare_timeout' }, stderr });
    }, 55000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.once('close', (code) => {
      clearTimeout(timer);
      const last = stdout.trim().split(/\r?\n/).pop() || '';
      let parsed = null;
      try { parsed = last ? JSON.parse(last) : null; } catch {}
      resolveDone({ exitCode: code ?? 1, parsed, stderr: stderr.slice(0, 200) });
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.promptFile) throw new Error('missing --prompt-file');
  const rawPrompt = fs.readFileSync(resolve(opts.promptFile), 'utf8').replace(/^\uFEFF/, '').trim();
  const runId = crypto.randomBytes(6).toString('hex');
  const fullPrompt = opts.noAgyEnd
    ? rawPrompt
    : `${rawPrompt}\n最后另起一行原样输出：AGY_END: ${runId}`;

  const prep = await runPrepare(opts.cdpPort, opts.model, opts.thinking);
  if (prep.exitCode !== 0 || !prep.parsed?.ok || !prep.parsed?.tab_id) {
    console.log(JSON.stringify({
      ok: false,
      variant: opts.variant,
      stage: 'prepare',
      exit_code: prep.exitCode,
      prepare: prep.parsed,
    }));
    process.exitCode = prep.exitCode || 1;
    return;
  }

  const tabId = String(prep.parsed.tab_id);
  const tabsRes = await fetch(`http://127.0.0.1:${opts.cdpPort}/json/list`, { signal: AbortSignal.timeout(4000) });
  const tabs = (await tabsRes.json()).filter((t) => t.type === 'page');
  const tab = tabs.find((t) => t.id === tabId);
  if (!tab?.webSocketDebuggerUrl) {
    throw new Error('target_tab_not_found');
  }

  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error('ws_open_timeout')), 5000);
    ws.onopen = () => { clearTimeout(t); ok(); };
    ws.onerror = (e) => { clearTimeout(t); fail(e); };
  });

  let seq = 0;
  const pending = new Map();
  let t0 = null;
  let relNow = () => (t0 === null ? -1 : Date.now() - t0);

  const netRequests = new Map();
  const reqStats = new Map();
  const wsConnections = new Map();
  const routeEvents = [];
  const postLog = [];
  let psPostMs = null;
  let psPostStatus = null;
  let psGetMs = null;
  let psGetRespMs = null;
  let psGetProto = null;
  let psGetCount = 0;
  let psTotalBytes = 0;
  let psFirstPayloadMs = null;
  let streamReqId = null;
  let streamReqPath = '';
  let streamReqMs = null;
  let streamRespMs = null;
  let streamHttpStatus = null;
  let streamProtocol = null;
  let streamMime = '';
  let streamFirstDataMs = null;
  let streamFirst1kDataMs = null;
  let streamLastDataMs = null;
  let streamDataEvents = 0;
  let streamTotalBytes = 0;
  let streamDataMaxGapMs = 0;
  let streamFinishedMs = null;
  let streamFailedReason = null;
  let conversationUrlMs = null;
  let chatUrl = '';
  let routeReset = false;
  let runtimeExceptionCount = 0;
  let runtimeExceptionTypes = [];

  const bindStreamIfNeeded = (reqId, pathName, createdMs, mimeType = '') => {
    if (streamReqId) return;
    const isStreamPath = /StreamGenerate/i.test(pathName);
    const isEventStream = /event-stream/i.test(mimeType);
    if (isStreamPath || isEventStream) {
      streamReqId = reqId;
      streamReqPath = pathName;
      streamReqMs = createdMs;
    }
  };

  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const { ok, fail, timer } = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(timer);
      if (msg.error || msg.result?.exceptionDetails) {
        fail(new Error(msg.error?.message || 'cdp_eval_error'));
      } else {
        ok(msg.result);
      }
      return;
    }
    if (t0 === null || !msg.method) return;
    const t = relNow();
    const p = msg.params || {};

    if (msg.method === 'Network.requestWillBeSent') {
      const hostPath = sanitizeHostPath(p.request?.url || '');
      const pathName = sanitizePathname(p.request?.url || '');
      const method = String(p.request?.method || '');
      const rType = String(p.type || '');
      if (hostPath && (method === 'POST' || /Fetch|XHR|EventSource|WebSocket/i.test(rType))) {
        const entry = {
          hostPath,
          pathName: pathName || hostPath,
          method,
          rType,
          createdMs: t,
          respMs: null,
          status: null,
          proto: null,
          mime: '',
          firstDataMs: null,
          lastDataMs: null,
          dataEvents: 0,
          bytes: 0,
          maxGapMs: 0,
          finishedMs: null,
          failed: null,
        };
        netRequests.set(p.requestId, entry);
        reqStats.set(p.requestId, entry);
        if (/\/v1\/processSession/i.test(entry.pathName)) {
          if (method === 'POST' && psPostMs === null) psPostMs = t;
          if (method === 'GET') {
            psGetCount += 1;
            if (psGetMs === null) psGetMs = t;
          }
        }
        if (postLog.length < 40) {
          postLog.push({ t_ms: t, method, type: rType, path: hostPath });
        }
        bindStreamIfNeeded(p.requestId, entry.pathName, t);
      }
    } else if (msg.method === 'Network.responseReceived') {
      const info = netRequests.get(p.requestId);
      const pathName = info?.pathName || sanitizePathname(p.response?.url || '');
      const mime = String(p.response?.mimeType || '');
      if (info) {
        if (info.respMs === null) info.respMs = t;
        info.status = p.response?.status ?? null;
        info.proto = p.response?.protocol || null;
        info.mime = mime;
        if (/\/v1\/processSession/i.test(info.pathName)) {
          if (info.method === 'POST' && psPostStatus === null) psPostStatus = info.status;
          if (info.method === 'GET') {
            if (psGetRespMs === null) psGetRespMs = t;
            if (!psGetProto) psGetProto = info.proto;
          }
        }
      }
      if (info && !streamReqId) {
        bindStreamIfNeeded(p.requestId, pathName, info.createdMs, mime);
      }
      if (p.requestId === streamReqId) {
        if (streamRespMs === null) streamRespMs = t;
        streamHttpStatus = p.response?.status ?? null;
        streamProtocol = p.response?.protocol || null;
        streamMime = mime;
      }
      const row = postLog.find((x) => info && x.t_ms === info.createdMs && x.path === info.hostPath && x.status === undefined);
      if (row) {
        row.status = p.response?.status ?? null;
        row.proto = p.response?.protocol || null;
      }
    } else if (msg.method === 'Network.dataReceived') {
      const len = Number(p.encodedDataLength ?? p.dataLength ?? 0) || 0;
      const info = reqStats.get(p.requestId);
      if (info) {
        if (info.firstDataMs === null) info.firstDataMs = t;
        else {
          const gap = t - info.lastDataMs;
          if (gap > info.maxGapMs) info.maxGapMs = gap;
        }
        info.lastDataMs = t;
        info.dataEvents += 1;
        info.bytes += len;
        if (/\/v1\/processSession/i.test(info.pathName) && info.method === 'GET') {
          psTotalBytes += len;
          if (psFirstPayloadMs === null && (len > 500 || psTotalBytes >= 1024)) {
            psFirstPayloadMs = t;
          }
        }
      }
      if (p.requestId === streamReqId) {
        if (streamFirstDataMs === null) {
          streamFirstDataMs = t;
        } else {
          const gap = t - streamLastDataMs;
          if (gap > streamDataMaxGapMs) streamDataMaxGapMs = gap;
        }
        streamLastDataMs = t;
        streamDataEvents += 1;
        streamTotalBytes += len;
        if (streamFirst1kDataMs === null && streamTotalBytes >= 1024) {
          streamFirst1kDataMs = t;
        }
      }
    } else if (msg.method === 'Network.loadingFinished') {
      const info = reqStats.get(p.requestId);
      if (info && info.finishedMs === null) info.finishedMs = t;
      if (p.requestId === streamReqId && streamFinishedMs === null) {
        streamFinishedMs = t;
      }
    } else if (msg.method === 'Network.loadingFailed') {
      const info = reqStats.get(p.requestId);
      if (info) info.failed = String(p.errorText || 'loading_failed').slice(0, 64);
      if (p.requestId === streamReqId) {
        streamFailedReason = String(p.errorText || 'loading_failed').slice(0, 64);
      }
    } else if (msg.method === 'Network.webSocketCreated') {
      wsConnections.set(p.requestId, {
        hostPath: sanitizeHostPath(p.url || ''),
        createdMs: t,
        sentFrames: 0,
        recvFrames: 0,
        firstSentMs: null,
        firstRecvMs: null,
        lastRecvMs: null,
        maxRecvGapMs: 0,
        recvBytes: 0,
      });
    } else if (msg.method === 'Network.webSocketFrameSent') {
      const w = wsConnections.get(p.requestId);
      if (w) {
        w.sentFrames += 1;
        if (w.firstSentMs === null) w.firstSentMs = t;
      }
    } else if (msg.method === 'Network.webSocketFrameReceived') {
      const w = wsConnections.get(p.requestId);
      if (w) {
        w.recvFrames += 1;
        const len = String(p.response?.payloadData || '').length;
        w.recvBytes += len;
        if (w.firstRecvMs === null) w.firstRecvMs = t;
        else {
          const gap = t - w.lastRecvMs;
          if (gap > w.maxRecvGapMs) w.maxRecvGapMs = gap;
        }
        w.lastRecvMs = t;
      }
    } else if (msg.method === 'Page.navigatedWithinDocument' || msg.method === 'Page.frameNavigated') {
      const u = String(p.url || p.frame?.url || '').split(/[?#]/)[0];
      const sp = sanitizePathname(u);
      if (sp && routeEvents.length < 10) routeEvents.push({ t_ms: t, ev: msg.method.split('.')[1], path: sp });
      if (/^https:\/\/gemini\.google\.com\/app\/[0-9a-f]{12,32}$/i.test(u)) {
        if (conversationUrlMs === null) conversationUrlMs = t;
        chatUrl = u;
      } else if (chatUrl && /^https:\/\/gemini\.google\.com\/app\/?$/i.test(u) && msg.frame?.parentId === undefined) {
        routeReset = true;
      }
    } else if (msg.method === 'Runtime.exceptionThrown') {
      runtimeExceptionCount += 1;
      const nm = String(p.exceptionDetails?.exception?.className || p.exceptionDetails?.text || 'error').slice(0, 32);
      if (runtimeExceptionTypes.length < 5 && !runtimeExceptionTypes.includes(nm)) {
        runtimeExceptionTypes.push(nm);
      }
    }
  };

  const call = (method, params = {}, stepTimeoutMs = 8000) =>
    new Promise((ok, fail) => {
      const cid = ++seq;
      const timer = setTimeout(() => {
        pending.delete(cid);
        fail(new Error(`cdp_timeout:${method}`));
      }, stepTimeoutMs);
      pending.set(cid, { ok, fail, timer });
      ws.send(JSON.stringify({ id: cid, method, params }));
    });
  const evalJs = async (expression) => (await call('Runtime.evaluate', { expression, returnByValue: true })).result?.value;

  let cleanupReason = 'skipped';
  try {
    await call('Network.enable');
    await call('Page.enable');
    await call('Runtime.enable');

    const authRaw = await evalJs(BUILD_AUTH_PROBE_JS);
    const authState = evaluateAuthState(JSON.parse(authRaw || '{}'));
    if (authState.blocked) {
      console.log(JSON.stringify({
        ok: false,
        variant: opts.variant,
        stage: 'auth',
        auth_state: authState.auth_state,
        reason: authState.reason,
      }));
      process.exitCode = 4;
      return;
    }

    const envBefore = await evalJs(`(() => {
      const ua = navigator.userAgent || '';
      const cm = ua.match(/Chrome\\/(\\d+)/);
      if (window.__agyDiag && window.__agyDiag.timer) clearInterval(window.__agyDiag.timer);
      const st = { last: performance.now(), maxGapMs: 0, samples: 0, visChanges: [] };
      const onVis = () => { st.visChanges.push({ state: document.visibilityState, at: Math.round(performance.now()) }); };
      document.addEventListener('visibilitychange', onVis);
      st.onVis = onVis;
      st.timer = setInterval(() => {
        const now = performance.now();
        const gap = now - st.last;
        if (gap > st.maxGapMs) st.maxGapMs = gap;
        st.last = now;
        st.samples += 1;
      }, 250);
      window.__agyDiag = st;
      return {
        visibilityState: document.visibilityState,
        hidden: Boolean(document.hidden),
        hasFocus: Boolean(document.hasFocus()),
        chromeMajor: cm ? Number(cm[1]) : null,
      };
    })()`);

    const readyEd = await evalJs(`(()=>{const e=${EDITOR_SELECTOR_JS};if(!e||document.querySelector('model-response,response-container,user-query'))return {ok:false,reason:!e?'editor_not_ready':'tab_not_empty'};if((e.innerText||'').trim()){e.focus();document.execCommand('selectAll',false,null);document.execCommand('delete',false,null);}e.focus();return {ok:document.activeElement===e,reason:document.activeElement===e?'ok':'editor_focus_failed'}})()`);
    if (!readyEd?.ok) {
      console.log(JSON.stringify({ ok: false, variant: opts.variant, stage: 'editor', reason: readyEd?.reason || 'editor_not_ready' }));
      process.exitCode = 13;
      return;
    }

    await call('Input.insertText', { text: fullPrompt });
    const expected = fullPrompt.replace(/\s+/g, ' ').trim();
    let clicked = false;
    for (let i = 0; i < 25; i++) {
      await sleep(120);
      const cs = await evalJs(`(()=>{const e=${EDITOR_SELECTOR_JS};const b=${SEND_BUTTON_SELECTOR_JS};if(!e)return {clicked:false,reason:'editor_lost'};if(e.innerText.replace(/\\s+/g,' ').trim()!==${JSON.stringify(expected)})return {clicked:false,reason:'editor_text_mismatch'};if(b.length!==1)return {clicked:false,reason:'send_button_not_ready'};b[0].click();return {clicked:true,reason:'ok'}})()`);
      if (cs?.clicked) {
        t0 = Date.now();
        clicked = true;
        break;
      }
    }
    if (!clicked) {
      console.log(JSON.stringify({ ok: false, variant: opts.variant, stage: 'send', reason: 'send_not_clicked' }));
      process.exitCode = 13;
      return;
    }

    const pollBaseJs = buildPollStateJs(opts.noAgyEnd ? '' : runId);
    const combinedPollJs = `(() => {
      const base = ${pollBaseJs};
      const uqCount = document.querySelectorAll('user-query').length;
      const thEl = document.querySelector('model-response thinking-overlay');
      const thLen = thEl ? String(thEl.textContent || '').trim().length : 0;
      const d = window.__agyDiag || { maxGapMs: null, samples: 0, visChanges: [] };
      return {
        ...base,
        uqCount,
        thinkingTextLen: thLen,
        visibilityState: document.visibilityState,
        hasFocus: Boolean(document.hasFocus()),
        maxGapMs: d.maxGapMs !== null ? Math.round(d.maxGapMs) : null,
        diagSamples: d.samples || 0,
        visChangeCount: Array.isArray(d.visChanges) ? d.visChanges.length : 0,
      };
    })()`;

    let userQuerySeenMs = null;
    let stopSeenMs = null;
    let stopGoneMs = null;
    let respContainerMs = null;
    let thinkingFirstSeenMs = null;
    let thinkingLastSeenMs = null;
    let thinkingEndMs = null;
    let thinkingPrevActive = false;
    let thinkingPrevLen = 0;
    let thinkingChangeCount = 0;
    let thinkingMaxLen = 0;
    let thinkingIntervalCount = 0;
    let firstTextMs = null;
    let lastTextMs = null;
    let lastEffLen = 0;
    let lastEffHash = '';
    let readyStable = 0;
    let readyMs = null;
    let finalPoll = null;
    let status = 'timeout';
    let lastDiag = { maxGapMs: null, diagSamples: 0, visChangeCount: 0, visibilityState: envBefore?.visibilityState };

    const deadline = t0 + opts.timeoutSec * 1000;
    while (Date.now() < deadline) {
      await sleep(opts.pollMs);
      let snap;
      try {
        snap = await evalJs(combinedPollJs);
      } catch {
        continue;
      }
      if (!snap) continue;
      const t = relNow();
      finalPoll = snap;
      lastDiag = {
        maxGapMs: snap.maxGapMs,
        diagSamples: snap.diagSamples,
        visChangeCount: snap.visChangeCount,
        visibilityState: snap.visibilityState,
        hasFocus: snap.hasFocus,
      };

      if (/^https:\/\/gemini\.google\.com\/app\/[0-9a-f]{12,32}$/i.test(snap.pageUrl || '')) {
        if (conversationUrlMs === null) conversationUrlMs = t;
        chatUrl = snap.pageUrl;
      } else if (chatUrl && /^https:\/\/gemini\.google\.com\/app\/?$/i.test(snap.pageUrl || '')) {
        routeReset = true;
        status = 'route_reset';
        break;
      }

      if (userQuerySeenMs === null && snap.uqCount > 0) userQuerySeenMs = t;
      if (snap.stopVisible) {
        if (stopSeenMs === null) stopSeenMs = t;
      } else if (stopSeenMs !== null && stopGoneMs === null) {
        stopGoneMs = t;
      }
      if (respContainerMs === null && snap.responseShell) respContainerMs = t;

      const isThActive = Boolean(snap.thinkingActive || snap.thinkingTextLen > 0);
      if (isThActive) {
        if (!thinkingPrevActive) thinkingIntervalCount += 1;
        if (thinkingFirstSeenMs === null) thinkingFirstSeenMs = t;
        thinkingLastSeenMs = t;
        thinkingEndMs = null; // 若思考重新出现，以最后一次结束为准
        if (snap.thinkingTextLen > thinkingMaxLen) thinkingMaxLen = snap.thinkingTextLen;
        if (snap.thinkingTextLen !== thinkingPrevLen) {
          thinkingChangeCount += 1;
          thinkingPrevLen = snap.thinkingTextLen;
        }
      } else if (thinkingPrevActive) {
        thinkingEndMs = t;
      }
      thinkingPrevActive = isThActive;

      const effLen = Number(snap.effectiveTextLen) || 0;
      if (effLen > 0) {
        if (firstTextMs === null) {
          firstTextMs = t;
          lastTextMs = t;
          lastEffLen = effLen;
          lastEffHash = snap.effectiveTextHash || '';
          readyStable = 0;
        } else if (effLen !== lastEffLen || (snap.effectiveTextHash && snap.effectiveTextHash !== lastEffHash)) {
          lastTextMs = t;
          lastEffLen = effLen;
          lastEffHash = snap.effectiveTextHash || '';
          readyStable = 0;
        }
      }

      if (snap.rateLimited) {
        status = 'rate_limited';
        break;
      }
      if (snap.pageError) {
        status = 'page_error';
        break;
      }
      if (snap.ready && effLen > 0) {
        readyStable += 1;
        if (readyStable >= 2) {
          readyMs = t;
          status = 'ok';
          break;
        }
      } else {
        readyStable = 0;
      }
    }

    const elapsedMs = relNow();
    const replyProbe = await evalJs(`(() => {
      const mr = [...document.querySelectorAll('model-response')];
      const last = mr[mr.length - 1];
      const content = last ? (last.querySelector('model-response-content') || last) : null;
      const txt = content ? String(content.innerText || content.textContent || '').trim() : '';
      const thNodes = document.querySelectorAll('thinking-overlay, model-thoughts, .thought-container');
      return {
        mrCount: mr.length,
        thinkingNodeCount: thNodes.length,
        hasChinese: /[\\u4e00-\\u9fff]/.test(txt),
        hasBfsTerm: /广度优先|BFS|队列|queue/i.test(txt),
        looksLikeError: /something went wrong|encountered an error|try again|unable to|sorry|出错|错误|无法|稍后/i.test(txt),
        replyLen: txt.length,
        firstLineShort: txt.length <= 120 ? txt.replace(/\\s+/g, ' ').slice(0, 120) : '',
      };
    })()`).catch(() => null);
    await evalJs(`(() => { if (window.__agyDiag) { clearInterval(window.__agyDiag.timer); document.removeEventListener('visibilitychange', window.__agyDiag.onVis); delete window.__agyDiag; } })()`).catch(() => {});

    if (!streamReqId && (psPostMs !== null || psGetMs !== null)) {
      streamReqPath = 'geminiweb-pa.clients6.google.com/v1/processSession';
      streamReqMs = psPostMs ?? psGetMs;
      streamRespMs = psGetRespMs;
      streamProtocol = psGetProto;
      streamHttpStatus = psPostStatus;
      streamFirstDataMs = psFirstPayloadMs;
      streamTotalBytes = psTotalBytes;
    }

    const derived = summarizeTimeline({
      stream_request_ms: streamReqMs,
      stream_response_ms: streamRespMs,
      stream_first_data_ms: streamFirstDataMs,
      thinking_first_seen_ms: thinkingFirstSeenMs,
      thinking_end_ms: thinkingEndMs,
      first_text_ms: firstTextMs,
      last_text_ms: lastTextMs,
      elapsed_ms: elapsedMs,
    });

    const topRequests = [...reqStats.values()]
      .sort((a, b) => (b.bytes - a.bytes) || ((b.finishedMs ?? b.lastDataMs ?? 0) - b.createdMs) - ((a.finishedMs ?? a.lastDataMs ?? 0) - a.createdMs))
      .slice(0, 12)
      .map((r) => ({
        path: r.hostPath,
        type: r.rType,
        t0: r.createdMs,
        resp: r.respMs,
        first: r.firstDataMs,
        last: r.lastDataMs,
        fin: r.finishedMs,
        status: r.status,
        proto: r.proto,
        mime: r.mime.slice(0, 40),
        ev: r.dataEvents,
        bytes: r.bytes,
        max_gap: r.maxGapMs,
        fail: r.failed,
      }));
    const wsSummary = [...wsConnections.values()].slice(0, 6);

    if (!opts.keepChat && /^https:\/\/gemini\.google\.com\/app\/[0-9a-f]{12,32}$/i.test(chatUrl) && status !== 'route_reset') {
      const chatId = chatUrl.match(/\/app\/([0-9a-f]{12,32})$/i)?.[1];
      if (chatId) {
        try {
          const cl = await cleanupChatById({ chatId, cdpPort: String(opts.cdpPort), expectedTargetId: tabId, dryRun: false });
          cleanupReason = cl.result?.reason || (cl.exitCode === 0 ? 'ok' : 'cleanup_failed');
          if (cl.exitCode === 0) {
            const nowTabs = await (await fetch(`http://127.0.0.1:${opts.cdpPort}/json/list`, { signal: AbortSignal.timeout(4000) })).json();
            if (nowTabs.filter((x) => x.type === 'page').length > 1) {
              await fetch(`http://127.0.0.1:${opts.cdpPort}/json/close/${encodeURIComponent(tabId)}`, { signal: AbortSignal.timeout(4000) }).catch(() => {});
            }
          }
        } catch {
          cleanupReason = 'cleanup_exception';
        }
      }
    } else if (opts.keepChat) {
      cleanupReason = 'keep_chat';
    } else if (!chatUrl) {
      cleanupReason = 'no_chat_url';
    }

    const out = {
      ok: status === 'ok',
      variant: opts.variant,
      status,
      model_requested: opts.model,
      model_confirmed: prep.parsed.model,
      thinking_requested: opts.thinking,
      thinking_before: prep.parsed.thinking_before,
      thinking_confirmed: prep.parsed.thinking_confirmed,
      available_thinking_levels: prep.parsed.available_thinking_levels,
      prepare_ms: prep.parsed.prepare_ms,
      prompt_chars: fullPrompt.length,
      agy_end_enabled: !opts.noAgyEnd,
      tab_count: tabs.length,
      chrome_major: envBefore?.chromeMajor ?? null,
      visibility_at_send: envBefore?.visibilityState ?? null,
      has_focus_at_send: envBefore?.hasFocus ?? null,
      visibility_at_end: lastDiag.visibilityState ?? null,
      vis_change_count: lastDiag.visChangeCount ?? 0,
      renderer_timer_gap_max_ms: lastDiag.maxGapMs,
      renderer_timer_samples: lastDiag.diagSamples,
      elapsed_ms: elapsedMs,
      conversation_url_ms: conversationUrlMs,
      route_reset: routeReset,
      user_query_seen_ms: userQuerySeenMs,
      stop_button_seen_ms: stopSeenMs,
      stop_button_gone_ms: stopGoneMs,
      response_container_ms: respContainerMs,
      stream_request_path: streamReqPath,
      stream_request_ms: streamReqMs,
      stream_response_ms: streamRespMs,
      stream_http_status: streamHttpStatus,
      stream_protocol: streamProtocol,
      stream_mime: streamMime,
      stream_first_data_ms: streamFirstDataMs,
      stream_first_1k_data_ms: streamFirst1kDataMs,
      stream_last_data_ms: streamLastDataMs,
      stream_data_events: streamDataEvents,
      stream_total_bytes: streamTotalBytes,
      stream_data_max_gap_ms: streamDataMaxGapMs,
      stream_finished_ms: streamFinishedMs,
      stream_failed_reason: streamFailedReason,
      process_session_post_ms: psPostMs,
      process_session_post_status: psPostStatus,
      process_session_get_ms: psGetMs,
      process_session_get_count: psGetCount,
      process_session_total_bytes: psTotalBytes,
      process_session_first_payload_ms: psFirstPayloadMs,
      thinking_first_seen_ms: thinkingFirstSeenMs,
      thinking_last_seen_ms: thinkingLastSeenMs,
      thinking_end_ms: thinkingEndMs,
      thinking_interval_count: thinkingIntervalCount,
      thinking_change_count: thinkingChangeCount,
      thinking_max_len: thinkingMaxLen,
      first_text_ms: firstTextMs,
      last_text_ms: lastTextMs,
      ready_ms: readyMs,
      final_effective_len: finalPoll?.effectiveTextLen ?? 0,
      alt_visible_len: finalPoll?.altVisibleTextLen ?? 0,
      has_end_marker: Boolean(finalPoll?.hasEndMarker),
      runtime_exception_count: runtimeExceptionCount,
      runtime_exception_types: runtimeExceptionTypes,
      reply_probe: replyProbe,
      route_events: routeEvents,
      top_requests: topRequests,
      ws_summary: wsSummary,
      cleanup_reason: cleanupReason,
      ...derived,
      post_log_summary: postLog.slice(0, 12),
    };
    console.log(JSON.stringify(out));
    if (status === 'rate_limited') process.exitCode = 42;
    else if (status !== 'ok') process.exitCode = 22;
  } finally {
    try { ws.close(); } catch {}
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.log(JSON.stringify({ ok: false, reason: String(err?.message || err).slice(0, 160) }));
    process.exit(1);
  });
}
