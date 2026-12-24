// Extracts the full Markdown of the last Gemini Web response via CDP Copy-button clipboard hook
// (no 5,200-char report_task_done.summary truncation), without polluting the OS clipboard.
// Usage: node extract-last-reply.mjs <out_file> <chat_id_or_url> <cdp_port> <run_marker> [--wait-done] [--timeout-ms <ms>] [--no-progress-ms <ms>] [--target-id <id>] [--candidate-file <path>]
import fs from 'node:fs';
import path from 'node:path';

const rawArgs = process.argv.slice(2);
const waitDone = rawArgs.includes('--wait-done');
let customTimeoutMs = 0;
let customNoProgressMs = 0;
let expectedTargetId = '';
let candidateFile = '';
const posArgs = [];
for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i];
  if (a === '--wait-done') continue;
  if (a === '--timeout-ms' && rawArgs[i + 1]) {
    customTimeoutMs = Number(rawArgs[i + 1]) || 0;
    i++;
    continue;
  }
  if (a === '--no-progress-ms' && rawArgs[i + 1]) {
    customNoProgressMs = Number(rawArgs[i + 1]) || 0;
    i++;
    continue;
  }
  if (a === '--target-id' && rawArgs[i + 1]) {
    expectedTargetId = String(rawArgs[i + 1]).trim();
    i++;
    continue;
  }
  if (a === '--candidate-file' && rawArgs[i + 1]) {
    candidateFile = String(rawArgs[i + 1]).trim();
    i++;
    continue;
  }
  posArgs.push(a);
}

const outFile = (posArgs[0] || '').trim();
const chatArg = (posArgs[1] || '').trim();
const cdpPort = posArgs[2] || '9222';
const task = (posArgs[3] || '').trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const totalTimeoutMs = customTimeoutMs > 0 ? Math.max(5000, customTimeoutMs) : (waitDone ? 120000 : 18000);
const noProgressMs = customNoProgressMs > 0
  ? Math.max(3000, customNoProgressMs)
  : Math.min(90000, Math.max(30000, Math.floor(totalTimeoutMs * 0.6)));
const startTime = Date.now();
const deadline = startTime + totalTimeoutMs;
let lastProgressMs = 0;
let lastBodyLen = -1;
let lastSignals = {
  stop_visible: false,
  response_count: 0,
  copy_button_count: 0,
  body_len_bucket: '0',
};
let emitted = false;

export function lengthBucket(len) {
  const n = Number(len) || 0;
  if (n <= 0) return '0';
  if (n <= 256) return '1-256';
  if (n <= 1024) return '257-1k';
  if (n <= 4096) return '1k-4k';
  if (n <= 16384) return '4k-16k';
  if (n <= 65536) return '16k-64k';
  return '64k+';
}

function emitAndExit(payload, code) {
  if (emitted) return;
  emitted = true;
  const out = {
    ok: Boolean(payload.ok),
    stage: payload.stage || (payload.ok ? 'extracted' : 'needs_review'),
    reason: payload.reason || (payload.ok ? 'ok' : 'extract_failed'),
    method: payload.method || 'none',
    elapsed_ms: Math.max(0, Date.now() - startTime),
    last_progress_ms: lastProgressMs,
    no_progress_ms: noProgressMs,
    can_recover: payload.can_recover !== undefined ? Boolean(payload.can_recover) : !payload.ok,
    next_action: payload.next_action || (payload.ok ? 'verify_document' : 'read_only_recover'),
    signals: payload.signals || lastSignals,
  };
  if (payload.chars !== undefined) out.chars = payload.chars;
  if (payload.out_file !== undefined) out.out_file = payload.out_file;
  if (payload.count !== undefined) out.count = payload.count;
  if (payload.timeout_ms !== undefined) out.timeout_ms = payload.timeout_ms;
  if (payload.candidate_file !== undefined) out.candidate_file = payload.candidate_file;
  console.log(JSON.stringify(out));
  process.exit(code);
}

if (!outFile) {
  emitAndExit({ ok: false, stage: 'prepared', reason: 'missing_out_file', can_recover: false, next_action: 'fix_args' }, 1);
}

const chatIdMatch = chatArg.match(/^(?:https:\/\/gemini\.google\.com\/app\/)?([0-9a-f]{12,32})(?:[?#].*)?$/i);
const targetChatId = chatIdMatch ? chatIdMatch[1] : '';
if (!targetChatId || !task) {
  emitAndExit({ ok: false, stage: 'prepared', reason: 'missing_identity', can_recover: false, next_action: 'manual_review' }, 1);
}

const watchdog = setTimeout(() => {
  emitAndExit({
    ok: false,
    stage: 'generating',
    reason: 'watchdog_timeout',
    timeout_ms: totalTimeoutMs,
    can_recover: true,
    next_action: 'read_only_recover',
  }, 5);
}, totalTimeoutMs);
watchdog.unref();

export function stripTrailingSentinels(rawText) {
  let text = String(rawText || '').trimEnd();
  let agyMarker = '';
  let hasGemDone = false;

  for (let round = 0; round < 2; round++) {
    const mDone = text.match(/(?:\r?\n)\s*GEMLATCH_DONE:\s*[\w-]+\s*$/i);
    if (mDone) {
      hasGemDone = true;
      text = text.slice(0, mDone.index).trimEnd();
      continue;
    }
    const mAgy = text.match(/(?:\r?\n)\s*AGY_END:\s*([a-f0-9]+)\s*$/i);
    if (mAgy && !agyMarker) {
      agyMarker = mAgy[1];
      text = text.slice(0, mAgy.index).trimEnd();
      continue;
    }
    break;
  }

  return { text, agyMarker, hasGemDone };
}

function classifyFailureReason(rawMessage) {
  const m = String(rawMessage || '').toLowerCase();
  if (/ws_open_timeout|econnrefused|fetch failed|websocket|closed/.test(m)) return 'browser_disconnected';
  if (/chat_url_mismatch|unverified_page/.test(m)) return 'chat_url_mismatch';
  if (/still_generating/.test(m)) return 'still_generating';
  if (/no_progress_timeout/.test(m)) return 'no_progress_timeout';
  if (/response_not_found/.test(m)) return 'response_not_found';
  if (/copy_button_missing/.test(m)) return 'copy_button_missing';
  if (/unverified_copy|copy_unverified/.test(m)) return 'copy_unverified';
  if (/task_marker_mismatch/.test(m)) return 'task_marker_mismatch';
  if (/empty_body/.test(m)) return 'empty_body';
  return 'extract_failed';
}

async function main() {
  let tabs;
  try {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(4000) });
    tabs = await res.json();
  } catch {
    emitAndExit({ ok: false, stage: 'needs_review', reason: 'browser_disconnected', can_recover: true, next_action: 'read_only_recover' }, 2);
  }
  const pageTabs = (Array.isArray(tabs) ? tabs : []).filter((t) => t.type === 'page');
  const url = 'https://gemini.google.com/app/' + targetChatId;
  let matches = pageTabs.filter((t) => (t.url || '').split(/[?#]/)[0] === url);
  if (expectedTargetId) {
    const exact = matches.filter((t) => t.id === expectedTargetId);
    if (exact.length === 1) matches = exact;
  }
  const tab = matches[0];
  if (matches.length !== 1) {
    emitAndExit({
      ok: false,
      stage: 'needs_review',
      reason: matches.length > 1 ? 'duplicate_gemini_tab' : 'no_gemini_tab',
      count: matches.length,
      can_recover: matches.length === 0,
      next_action: matches.length === 0 ? 'read_only_recover' : 'manual_review',
    }, 2);
  }

  let ws;
  try {
    ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((resolveOpen, reject) => {
      const t = setTimeout(() => reject(new Error('ws_open_timeout')), 4000);
      ws.addEventListener('open', () => { clearTimeout(t); resolveOpen(); }, { once: true });
      ws.addEventListener('error', (e) => { clearTimeout(t); reject(e); }, { once: true });
    });
  } catch {
    emitAndExit({ ok: false, stage: 'needs_review', reason: 'browser_disconnected', can_recover: true, next_action: 'read_only_recover' }, 2);
  }

  let id = 1;
  const send = (method, params = {}, timeoutMs = 5000) =>
    new Promise((resolveSend, reject) => {
      const cid = id++;
      const timer = setTimeout(() => {
        ws.removeEventListener('message', handler);
        reject(new Error(`cdp_timeout:${method}`));
      }, timeoutMs);
      const handler = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.id === cid) {
          clearTimeout(timer);
          ws.removeEventListener('message', handler);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolveSend(msg.result);
        }
      };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id: cid, method, params }));
    });

  try {
    await sleep(150);

    {
      let finished = false;
      const pollReserveMs = 6000;
      const maxWaitSec = Math.max(90, Math.ceil(totalTimeoutMs / 1000));
      let lastPollState = null;

      for (let w = 0; w < maxWaitSec; w++) {
        if (Date.now() > deadline - pollReserveMs && w > 0) break;
        const pollVal = await send('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => {
            const stopBtn = [...document.querySelectorAll('button[aria-label*="Stop" i], button[aria-label*="停止"], button[data-test-id="stop-button"]')].find((b) => {
              const r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            const responses = [...document.querySelectorAll('model-response, response-container, .response-container')];
            const lastResp = responses[responses.length - 1];
            const copyBtns = lastResp ? [...lastResp.querySelectorAll('button[aria-label*="Copy" i], button[aria-label*="复制"], button[data-test-id*="copy" i], copy-button button, button[mattooltip*="Copy" i], button[mattooltip*="复制"]')].filter((b) => {
              const r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && !b.closest('pre, code-block, .code-block');
            }) : [];
            const bodyLen = lastResp ? (lastResp.textContent || '').length : 0;
            const pageUrl = location.origin + location.pathname;
            return {
              ready: Boolean(!stopBtn && copyBtns.length > 0),
              stopVisible: Boolean(stopBtn),
              responseCount: responses.length,
              copyBtnCount: copyBtns.length,
              bodyLen,
              pageUrl,
            };
          })()`,
        }, 5000).then((r) => r?.result?.value).catch(() => null);

        // 兼容旧离线测试 mock 直接返回布尔值
        if (typeof pollVal === 'boolean') {
          if (pollVal) {
            finished = true;
            break;
          }
          lastPollState = { ready: false, stopVisible: true, responseCount: 0, copyBtnCount: 0, bodyLen: 0, pageUrl: url };
        } else if (pollVal && typeof pollVal === 'object') {
          lastPollState = pollVal;
          const elapsedNow = Math.max(0, Date.now() - startTime);
          if (typeof pollVal.bodyLen === 'number' && pollVal.bodyLen > lastBodyLen) {
            lastBodyLen = pollVal.bodyLen;
            lastProgressMs = elapsedNow;
          }
          lastSignals = {
            stop_visible: Boolean(pollVal.stopVisible),
            response_count: Number(pollVal.responseCount) || 0,
            copy_button_count: Number(pollVal.copyBtnCount) || 0,
            body_len_bucket: lengthBucket(pollVal.bodyLen),
          };
          if (pollVal.pageUrl && pollVal.pageUrl !== url) {
            emitAndExit({
              ok: false,
              stage: 'needs_review',
              reason: 'chat_url_mismatch',
              can_recover: false,
              next_action: 'manual_review',
            }, 4);
          }
          if (pollVal.ready) {
            finished = true;
            break;
          }
          if (elapsedNow - lastProgressMs >= noProgressMs && w > 0) {
            const stallReason = pollVal.stopVisible
              ? 'no_progress_timeout'
              : (pollVal.responseCount === 0
                  ? 'response_not_found'
                  : (pollVal.copyBtnCount === 0 ? 'copy_button_missing' : 'no_progress_timeout'));
            emitAndExit({
              ok: false,
              stage: pollVal.stopVisible ? 'generating' : 'needs_review',
              reason: stallReason,
              can_recover: true,
              next_action: 'read_only_recover',
            }, 4);
          }
        }
        if (Date.now() > deadline - pollReserveMs) break;
        await sleep(1000);
      }

      if (!finished) {
        const notReadyReason = lastPollState?.stopVisible
          ? 'still_generating'
          : (lastPollState?.responseCount === 0
              ? 'response_not_found'
              : (lastPollState?.copyBtnCount === 0 ? 'copy_button_missing' : 'still_generating'));
        emitAndExit({
          ok: false,
          stage: notReadyReason === 'still_generating' ? 'generating' : 'needs_review',
          reason: notReadyReason,
          can_recover: true,
          next_action: 'read_only_recover',
        }, 4);
      }
    }

    const evalRes = await send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const responses = [...document.querySelectorAll('model-response, response-container, .response-container')];
        const lastResp = responses[responses.length - 1];
        if (!lastResp) return { ok: false, reason: 'response_not_found', copyBtnCount: 0, responseCount: 0 };

        let captured = '';
        let method = 'none';
        let foundBtn = false;
        const origClip = navigator.clipboard;
        const origWriteTextDesc = origClip ? Object.getOwnPropertyDescriptor(origClip, 'writeText') : undefined;
        const origWriteDesc = origClip ? Object.getOwnPropertyDescriptor(origClip, 'write') : undefined;
        const copyListener = (e) => {
          try {
            const dt = e.clipboardData;
            if (dt && typeof dt.getData === 'function') {
              const txt = dt.getData('text/plain');
              if (txt) captured = txt;
            }
          } catch {}
        };

        try {
          if (origClip) {
            try {
              Object.defineProperty(origClip, 'writeText', {
                configurable: true,
                value: async (text) => { captured = String(text ?? ''); }
              });
            } catch {
              origClip.writeText = async (text) => { captured = String(text ?? ''); };
            }
            try {
              Object.defineProperty(origClip, 'write', {
                configurable: true,
                value: async (items) => {
                  if (Array.isArray(items)) {
                    for (const it of items) {
                      if (it?.types?.includes('text/plain')) {
                        const blob = await it.getType('text/plain');
                        captured = await blob.text();
                        break;
                      }
                    }
                  }
                }
              });
            } catch {}
          }
          document.addEventListener('copy', copyListener, true);

          const rawBtns = [...lastResp.querySelectorAll(
            'button[aria-label*="Copy" i], button[aria-label*="复制"], button[data-test-id*="copy" i], copy-button button, button[mattooltip*="Copy" i], button[mattooltip*="复制"]'
          )];
          const outerBtns = rawBtns.filter((b) => {
            const rect = b.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && !b.closest('pre, code-block, .code-block');
          });
          const btn = outerBtns.find((b) => /response|回答|回复/i.test(b.getAttribute('aria-label') || ''))
            || outerBtns[outerBtns.length - 1]
            || null;

          if (btn) {
            foundBtn = true;
            btn.scrollIntoView({ block: 'center' });
            await sleep(150);
            btn.click();
            for (let i = 0; i < 25; i++) {
              if (captured && captured.trim()) {
                method = 'clipboard_hook';
                break;
              }
              await sleep(100);
            }
          }
        } finally {
          document.removeEventListener('copy', copyListener, true);
          if (origClip) {
            try {
              if (origWriteTextDesc) Object.defineProperty(origClip, 'writeText', origWriteTextDesc);
              else delete origClip.writeText;
            } catch {}
            try {
              if (origWriteDesc) Object.defineProperty(origClip, 'write', origWriteDesc);
              else delete origClip.write;
            } catch {}
          }
        }

        return {
          page: location.origin + location.pathname,
          ok: Boolean(captured && captured.trim()),
          method,
          foundBtn,
          responseCount: responses.length,
          text: captured || '',
        };
      })()`,
    }, 10000);

    const val = evalRes?.result?.value;
    if (!val || !val.ok) {
      const emptyReason = val?.reason === 'response_not_found'
        ? 'response_not_found'
        : (val?.foundBtn === false ? 'copy_button_missing' : 'copy_unverified');
      lastSignals = {
        ...lastSignals,
        response_count: Number(val?.responseCount ?? lastSignals.response_count) || 0,
        copy_button_count: val?.foundBtn === false ? 0 : lastSignals.copy_button_count,
      };
      emitAndExit({
        ok: false,
        stage: 'needs_review',
        reason: emptyReason,
        method: val?.method || 'none',
        can_recover: true,
        next_action: 'read_only_recover',
      }, 3);
    }

    if (val.page !== url) {
      emitAndExit({
        ok: false,
        stage: 'needs_review',
        reason: 'chat_url_mismatch',
        method: val.method || 'none',
        can_recover: false,
        next_action: 'manual_review',
      }, 4);
    }
    if (val.method !== 'clipboard_hook') {
      emitAndExit({
        ok: false,
        stage: 'needs_review',
        reason: 'copy_unverified',
        method: val.method || 'none',
        can_recover: true,
        next_action: 'read_only_recover',
      }, 4);
    }

    const parsed = stripTrailingSentinels(val.text);
    lastSignals = {
      ...lastSignals,
      body_len_bucket: lengthBucket(parsed.text.length),
    };
    if (!parsed.agyMarker || parsed.agyMarker.toLowerCase() !== task.toLowerCase()) {
      if (candidateFile && parsed.text.trim()) {
        try {
          const absCand = path.resolve(candidateFile);
          fs.mkdirSync(path.dirname(absCand), { recursive: true });
          fs.writeFileSync(absCand, parsed.text + '\n', { encoding: 'utf8' });
        } catch {}
      }
      emitAndExit({
        ok: false,
        stage: 'needs_review',
        reason: 'task_marker_mismatch',
        method: val.method,
        can_recover: false,
        next_action: 'manual_review',
      }, 4);
    }
    if (!parsed.text.trim()) {
      emitAndExit({
        ok: false,
        stage: 'needs_review',
        reason: 'empty_body',
        method: val.method,
        can_recover: true,
        next_action: 'read_only_recover',
      }, 4);
    }

    const absOut = path.resolve(outFile);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, parsed.text + '\n', { encoding: 'utf8', flag: 'wx' });
    lastProgressMs = Math.max(0, Date.now() - startTime);
    emitAndExit({
      ok: true,
      stage: 'extracted',
      reason: 'ok',
      method: val.method,
      chars: parsed.text.length,
      out_file: absOut,
      can_recover: false,
      next_action: 'verify_document',
    }, 0);
  } catch (err) {
    const reason = classifyFailureReason(err?.message || err);
    emitAndExit({
      ok: false,
      stage: 'needs_review',
      reason,
      can_recover: !['chat_url_mismatch', 'task_marker_mismatch'].includes(reason),
      next_action: ['chat_url_mismatch', 'task_marker_mismatch'].includes(reason) ? 'manual_review' : 'read_only_recover',
    }, 4);
  } finally {
    try { ws.close(); } catch {}
  }
}

main().catch((err) => {
  const reason = classifyFailureReason(err?.message || err);
  emitAndExit({
    ok: false,
    stage: 'needs_review',
    reason,
    can_recover: true,
    next_action: 'read_only_recover',
  }, 1);
});
