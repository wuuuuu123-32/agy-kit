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

async function main() {
  const tabs = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
  const pageTabs = tabs.filter((t) => t.type === 'page');
  const tab = pageTabs.find((t) => (t.url || '').includes('gemini.google.com')) || pageTabs[0];
  if (!tab) {
    console.log(JSON.stringify({ ok: false, reason: 'no_gemini_tab' }));
    process.exit(1);
  }

  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));

  let id = 1;
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const cid = id++;
      const handler = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.id === cid) {
          ws.removeEventListener('message', handler);
          resolve(msg.result);
        }
      };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id: cid, method, params }));
    });

  const evalJs = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true });
    return res?.result?.value;
  };

  await evalJs(`(() => {
    const openBtn = document.querySelector('button[aria-label="Open sidebar"], button[aria-label="Main menu"]');
    if (openBtn && openBtn.offsetParent !== null) openBtn.click();
  })()`);
  await sleep(400);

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

  await sleep(500);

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

  let confirmed = 'NO_DIALOG';
  for (let i = 0; i < 6; i++) {
    await sleep(500);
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
  for (let i = 0; i < 12; i++) {
    await sleep(500);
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
