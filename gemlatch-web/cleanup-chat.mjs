// Deletes ONLY a specific Gemini Web chat by its exact hex chat_id (from gemlatch delegate chat_url).
// Usage: node cleanup-chat.mjs <chat_id_or_url> [cdp_port]
const rawArg = (process.argv[2] || '').trim();
const cdpPort = process.argv[3] || '9222';

const m = rawArg.match(/(?:\/app\/)?([0-9a-f]{12,32})/i);
if (!m) {
  console.log(JSON.stringify({ ok: false, reason: 'invalid_chat_id', input: rawArg }));
  process.exit(1);
}
const chatId = m[1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const watchdog = setTimeout(() => {
  console.log(JSON.stringify({ ok: false, chat_id: chatId, reason: 'watchdog_timeout' }));
  process.exit(5);
}, 15000);
watchdog.unref();

async function main() {
  const res = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(4000) });
  const tabs = await res.json();
  const pageTabs = tabs.filter((t) => t.type === 'page');
  const tab = pageTabs.find((t) => (t.url || '').includes('gemini.google.com')) || pageTabs[0];
  if (!tab) {
    console.log(JSON.stringify({ ok: false, reason: 'no_gemini_tab' }));
    process.exit(1);
  }

  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('ws_open_timeout')), 4000);
    ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
    ws.addEventListener('error', (e) => { clearTimeout(t); reject(e); }, { once: true });
  });

  let id = 1;
  const send = (method, params = {}, timeoutMs = 4000) =>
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
          resolve(msg.result);
        }
      };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id: cid, method, params }));
    });

  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true });
    return r?.result?.value;
  };

  await send('Page.bringToFront', {}, 3000).catch(() => {});

  // Ensure sidebar is visible so the chat item link is in DOM
  await evalJs(`(() => {
    const openBtn = document.querySelector('button[aria-label="Open sidebar"], button[aria-label="Main menu"]');
    if (openBtn && openBtn.offsetParent !== null) openBtn.click();
  })()`);
  await sleep(350);

  // Locate exact link by chatId and open its sibling More options button
  const opened = await evalJs(`(() => {
    const a = document.querySelector('a[href*="/app/${chatId}"]');
    if (!a) return 'NOT_FOUND';
    a.scrollIntoView({ block: 'center' });
    const row = a.closest('div, li') || a.parentElement;
    const btn = row?.querySelector('button[aria-label^="More options"]')
      || a.parentElement?.querySelector('button')
      || a.nextElementSibling?.querySelector?.('button')
      || (a.nextElementSibling?.tagName === 'BUTTON' ? a.nextElementSibling : null);
    if (!btn) return 'NO_MORE_BTN';
    btn.click();
    return 'OPENED';
  })()`);

  if (opened !== 'OPENED') {
    console.log(JSON.stringify({ ok: false, chat_id: chatId, reason: opened }));
    ws.close();
    process.exit(2);
  }

  await sleep(400);

  // Click Delete in the context menu
  const clickedDel = await evalJs(`(() => {
    const items = [...document.querySelectorAll('[role=menuitem],[role=option],.mat-mdc-menu-item')];
    const del = items.find(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && /Delete/i.test((el.innerText||'').trim());
    });
    if (!del) return 'NO_DELETE_ITEM:' + JSON.stringify(items.map(e => (e.innerText||'').trim()));
    del.click();
    return 'CLICKED_DELETE';
  })()`);

  if (clickedDel !== 'CLICKED_DELETE') {
    console.log(JSON.stringify({ ok: false, chat_id: chatId, reason: clickedDel }));
    ws.close();
    process.exit(3);
  }

  // Wait up to 2.4s for Delete confirmation dialog and click its Delete button
  let confirmed = 'NO_DIALOG';
  for (let i = 0; i < 6; i++) {
    await sleep(400);
    confirmed = await evalJs(`(() => {
      const dialog = document.querySelector('[role="dialog"], mat-dialog-container, .mdc-dialog--open');
      if (!dialog) return 'NO_DIALOG';
      const btns = [...dialog.querySelectorAll('button')];
      const confirmBtn = btns.find(b => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && /^Delete$/i.test((b.innerText||'').trim());
      });
      if (!confirmBtn) return 'NO_CONFIRM_BTN:' + JSON.stringify(btns.map(b => (b.innerText||'').trim()));
      confirmBtn.click();
      return 'CONFIRMED_DELETE';
    })()`);
    if (confirmed !== 'NO_DIALOG') break;
  }

  let stillThere = true;
  for (let i = 0; i < 8; i++) {
    await sleep(300);
    stillThere = await evalJs(`Boolean(document.querySelector('a[href*="/app/${chatId}"]'))`);
    if (!stillThere) break;
  }
  console.log(JSON.stringify({ ok: !stillThere, chat_id: chatId, step: confirmed, still_in_sidebar: stillThere }));
  ws.close();
  process.exit(stillThere ? 4 : 0);
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, chat_id: chatId, reason: String(err) }));
  process.exit(1);
});
