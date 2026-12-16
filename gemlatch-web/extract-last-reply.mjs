// Extracts the full Markdown of the last Gemini Web response via CDP Copy-button clipboard hook
// (no 5,200-char report_task_done.summary truncation), without polluting the OS clipboard.
// Usage: node extract-last-reply.mjs <out_file> [chat_id_or_url] [cdp_port] [--wait-done]
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const waitDone = args.includes('--wait-done');
const posArgs = args.filter((a) => a !== '--wait-done');
const outFile = (posArgs[0] || '').trim();
const chatArg = (posArgs[1] || '').trim();
const cdpPort = posArgs[2] || '9222';

if (!outFile) {
  console.log(JSON.stringify({ ok: false, reason: 'missing_out_file' }));
  process.exit(1);
}

const chatIdMatch = chatArg.match(/(?:\/app\/)?([0-9a-f]{12,32})/i);
const targetChatId = chatIdMatch ? chatIdMatch[1] : '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const watchdog = setTimeout(() => {
  console.log(JSON.stringify({ ok: false, reason: 'watchdog_timeout' }));
  process.exit(5);
}, waitDone ? 120000 : 18000);
watchdog.unref();

async function main() {
  const res = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(4000) });
  const tabs = await res.json();
  const pageTabs = tabs.filter((t) => t.type === 'page');
  const tab =
    (targetChatId && pageTabs.find((t) => (t.url || '').includes(targetChatId))) ||
    pageTabs.find((t) => (t.url || '').includes('gemini.google.com')) ||
    pageTabs[0];

  if (!tab) {
    console.log(JSON.stringify({ ok: false, reason: 'no_gemini_tab' }));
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

    if (waitDone) {
      for (let w = 0; w < 90; w++) {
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
        if (ready) break;
        await sleep(1000);
      }
    }

    const evalRes = await send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const responses = [...document.querySelectorAll('model-response, .response-container')];
        const lastResp = responses[responses.length - 1] || document;

        let captured = '';
        let method = 'none';
        const origClip = navigator.clipboard;
        const origWriteText = origClip?.writeText ? origClip.writeText.bind(origClip) : null;
        const origWrite = origClip?.write ? origClip.write.bind(origClip) : null;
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
          if (origClip && origWriteText) {
            try { Object.defineProperty(origClip, 'writeText', { configurable: true, value: origWriteText }); } catch { origClip.writeText = origWriteText; }
          }
          if (origClip && origWrite) {
            try { Object.defineProperty(origClip, 'write', { configurable: true, value: origWrite }); } catch { origClip.write = origWrite; }
          }
        }

        if (!captured || !captured.trim()) {
          const domTarget = lastResp.querySelector?.('.markdown, message-content, .model-response-text') || lastResp;
          const fallback = (domTarget?.innerText || '').trim();
          if (fallback) {
            captured = fallback;
            method = 'dom_fallback';
          }
        }

        return { ok: Boolean(captured && captured.trim()), method, text: captured || '' };
      })()`,
    }, 10000);

    const val = evalRes?.result?.value;
    if (!val || !val.ok) {
      console.log(JSON.stringify({ ok: false, reason: 'empty_reply', method: val?.method || 'none' }));
      ws.close();
      process.exit(3);
    }

    const absOut = path.resolve(outFile);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    let cleanText = val.text.replace(/(?:\r?\n)+\s*GEMLATCH_DONE:\s*[A-Za-z0-9_-]+\s*$/i, '').trimEnd();
    fs.writeFileSync(absOut, `${cleanText}\n`, 'utf8');
    console.log(JSON.stringify({
      ok: true,
      method: val.method,
      chars: cleanText.length,
      out_file: absOut,
    }));
    ws.close();
    process.exit(0);
  } catch (err) {
    console.log(JSON.stringify({ ok: false, reason: String(err) }));
    try { ws.close(); } catch {}
    process.exit(4);
  }
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, reason: String(err) }));
  process.exit(1);
});
