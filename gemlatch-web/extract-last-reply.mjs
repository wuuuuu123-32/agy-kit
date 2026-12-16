// Extracts the full Markdown of the last Gemini Web response via CDP Copy-button clipboard hook
// (no 5,200-char report_task_done.summary truncation), without polluting the OS clipboard.
// Usage: node extract-last-reply.mjs <out_file> <chat_id_or_url> <cdp_port> <run_marker> [--wait-done] [--timeout-ms <ms>]
import fs from 'node:fs';
import path from 'node:path';

const rawArgs = process.argv.slice(2);
const waitDone = rawArgs.includes('--wait-done');
let customTimeoutMs = 0;
const posArgs = [];
for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i];
  if (a === '--wait-done') continue;
  if (a === '--timeout-ms' && rawArgs[i + 1]) {
    customTimeoutMs = Number(rawArgs[i + 1]) || 0;
    i++;
    continue;
  }
  posArgs.push(a);
}

const outFile = (posArgs[0] || '').trim();
const chatArg = (posArgs[1] || '').trim();
const cdpPort = posArgs[2] || '9222';
const task = (posArgs[3] || '').trim();

if (!outFile) {
  console.log(JSON.stringify({ ok: false, reason: 'missing_out_file' }));
  process.exit(1);
}

const chatIdMatch = chatArg.match(/^(?:https:\/\/gemini\.google\.com\/app\/)?([0-9a-f]{12,32})(?:[?#].*)?$/i);
const targetChatId = chatIdMatch ? chatIdMatch[1] : '';
if (!targetChatId || !task) {
  console.log(JSON.stringify({ ok: false, reason: 'missing_identity' }));
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const totalTimeoutMs = customTimeoutMs > 0 ? Math.max(5000, customTimeoutMs) : (waitDone ? 120000 : 18000);
const startTime = Date.now();
const deadline = startTime + totalTimeoutMs;

const watchdog = setTimeout(() => {
  console.log(JSON.stringify({ ok: false, reason: 'watchdog_timeout', timeout_ms: totalTimeoutMs }));
  process.exit(5);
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

async function main() {
  const res = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(4000) });
  const tabs = await res.json();
  const pageTabs = tabs.filter((t) => t.type === 'page');
  const url = 'https://gemini.google.com/app/' + targetChatId;
  const matches = pageTabs.filter((t) => (t.url || '').split(/[?#]/)[0] === url);
  const tab = matches[0];
  if (matches.length !== 1) {
    console.log(JSON.stringify({ ok: false, reason: matches.length > 1 ? 'duplicate_gemini_tab' : 'no_gemini_tab', count: matches.length }));
    process.exit(2);
  }

  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('ws_open_timeout')), 4000);
    ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
    ws.addEventListener('error', (e) => { clearTimeout(t); reject(e); }, { once: true });
  });

  let id = 1;
  const send = (method, params = {}, timeoutMs = 5000) =>
    new Promise((resolve, reject) => {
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
          else resolve(msg.result);
        }
      };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id: cid, method, params }));
    });

  try {
    await send('Page.bringToFront', {}, 3000).catch(() => {});
    await sleep(250);

    {
      let finished = false;
      const pollReserveMs = 6000;
      for (let w = 0; w < 90; w++) {
        if (Date.now() > deadline - pollReserveMs && w > 0) break;
        const ready = await send('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => {
            const stopBtn = [...document.querySelectorAll('button[aria-label*="Stop" i], button[data-test-id="stop-button"]')].find((b) => {
              const r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            const responses = [...document.querySelectorAll('model-response, .response-container')];
            const lastResp = responses[responses.length - 1];
            const copyBtns = lastResp ? [...lastResp.querySelectorAll('button[aria-label*="Copy" i], button[data-test-id*="copy" i], copy-button button, button[mattooltip*="Copy" i]')].filter((b) => {
              const r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && !b.closest('pre, code-block, .code-block');
            }) : [];
            return Boolean(!stopBtn && copyBtns.length > 0);
          })()`,
        }, 5000).then((r) => Boolean(r?.result?.value)).catch(() => false);
        if (ready) {
          finished = true;
          break;
        }
        if (Date.now() > deadline - pollReserveMs) break;
        await sleep(1000);
      }
      if (!finished) throw new Error('reply_not_ready');
    }

    const evalRes = await send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const responses = [...document.querySelectorAll('model-response, .response-container')];
        const lastResp = responses[responses.length - 1];
        if (!lastResp) return { ok: false };

        let captured = '';
        let method = 'none';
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
            'button[aria-label*="Copy" i], button[data-test-id*="copy" i], copy-button button, button[mattooltip*="Copy" i]'
          )];
          const outerBtns = rawBtns.filter((b) => {
            const rect = b.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && !b.closest('pre, code-block, .code-block');
          });
          const btn = outerBtns.find((b) => /response/i.test(b.getAttribute('aria-label') || ''))
            || outerBtns[outerBtns.length - 1]
            || null;

          if (btn) {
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

        return { page: location.origin + location.pathname, ok: Boolean(captured && captured.trim()), method, text: captured || '' };
      })()`,
    }, 10000);

    const val = evalRes?.result?.value;
    if (!val || !val.ok) {
      console.log(JSON.stringify({ ok: false, reason: 'empty_reply', method: val?.method || 'none' }));
      process.exit(3);
    }

    if (val.page !== url || val.method !== 'clipboard_hook') {
      throw new Error('unverified_copy');
    }

    const parsed = stripTrailingSentinels(val.text);
    if (!parsed.agyMarker || parsed.agyMarker.toLowerCase() !== task.toLowerCase()) {
      throw new Error('task_marker_mismatch');
    }
    if (!parsed.text.trim()) {
      throw new Error('empty_body');
    }

    const absOut = path.resolve(outFile);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, parsed.text + '\n', { encoding: 'utf8', flag: 'wx' });
    console.log(JSON.stringify({
      ok: true,
      method: val.method,
      chars: parsed.text.length,
      out_file: absOut,
    }));
    process.exit(0);
  } catch (err) {
    console.log(JSON.stringify({ ok: false, reason: String(err) }));
    process.exit(4);
  } finally {
    try { ws.close(); } catch {}
  }
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, reason: String(err) }));
  process.exit(1);
});
