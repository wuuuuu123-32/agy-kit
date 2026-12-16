// Ensures debug Chrome (CDP 9222) is on a clean English Gemini Web chat (?hl=en)
// with model = 4 Neon and Thinking level = High.
const cdpPort = process.argv[2] || '9222';
const skipNav = process.argv.includes('--no-nav');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const tabs = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
  const pageTabs = tabs.filter((t) => t.type === 'page');
  if (pageTabs.length === 0) {
    console.log(JSON.stringify({ ok: false, reason: 'no_page_tab' }));
    process.exit(1);
  }
  const tab = pageTabs.find((t) => (t.url || '').includes('gemini.google.com')) || pageTabs[0];
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));

  let id = 1;
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const cid = id++;
      const handler = (e) => {
        const m = JSON.parse(e.data);
        if (m.id === cid) {
          ws.removeEventListener('message', handler);
          resolve(m.result);
        }
      };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id: cid, method, params }));
    });

  const evalJs = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true });
    return res?.result?.value;
  };

  await send('Page.bringToFront').catch(() => {});

  const isCleanHome = /^https:\/\/gemini\.google\.com\/app(\?hl=en)?\/?$/.test(tab.url || '');
  if (!skipNav && !isCleanHome) {
    await send('Page.navigate', { url: 'https://gemini.google.com/app?hl=en' });
    await sleep(3500);
  }

  const findBtnJs = `[...document.querySelectorAll('button')].find(x => x.offsetParent !== null && (/Hydrogen|Neon|Carbon|Auto/i.test((x.innerText||'').trim()) || /Open mode picker/i.test(x.getAttribute('aria-label')||'')))`;

  // Wait up to 25s for model selector button to appear
  let btnText = '';
  for (let i = 0; i < 25; i++) {
    btnText = await evalJs(`(() => {
      const b = ${findBtnJs};
      return b ? (b.innerText || b.getAttribute('aria-label') || '').trim() : '';
    })()`);
    if (btnText) break;
    await sleep(1000);
  }

  if (!btnText) {
    const info = await evalJs('JSON.stringify({url: location.href, lang: document.documentElement.lang})');
    console.log(JSON.stringify({ ok: false, reason: 'model_button_not_found', page: JSON.parse(info || '{}') }));
    ws.close();
    process.exit(2);
  }

  // Open model menu, ensure 4 Neon + Thinking level High
  await evalJs(`(() => {
    const b = ${findBtnJs};
    if (b) b.click();
  })()`);
  await sleep(600);

  const neonChecked = await evalJs(`(() => {
    const el = [...document.querySelectorAll('[role=menuitem],[role=option],[role=menuitemradio],.mat-mdc-menu-item')].find(e => /Neon/i.test(e.innerText||''));
    if (!el) return 'MISSING';
    const c = el.getAttribute('aria-checked') || el.getAttribute('aria-selected') || '';
    if (c !== 'true') el.click();
    return c === 'true' ? 'ALREADY_NEON' : 'SWITCHED_NEON';
  })()`);

  if (neonChecked === 'SWITCHED_NEON') {
    await sleep(800);
    await evalJs(`(() => {
      const b = ${findBtnJs};
      if (b) b.click();
    })()`);
    await sleep(600);
  }

  // Open Thinking level submenu and ensure High
  await evalJs(`(() => {
    const el = [...document.querySelectorAll('[role=menuitem],[role=option],[role=menuitemradio],.mat-mdc-menu-item')].find(e => /Thinking level/i.test(e.innerText||''));
    if (el) el.click();
  })()`);
  await sleep(600);

  const highRes = await evalJs(`(() => {
    const el = [...document.querySelectorAll('[role=menuitem],[role=option],[role=menuitemradio],.mat-mdc-menu-item')].find(e => /High/i.test(e.innerText||''));
    if (!el) return 'MISSING';
    const c = el.getAttribute('aria-checked') || el.getAttribute('aria-selected') || '';
    if (c !== 'true') el.click();
    return c === 'true' ? 'ALREADY_HIGH' : 'SWITCHED_HIGH';
  })()`);

  await sleep(400);
  await evalJs('document.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape", bubbles: true})); document.body.click();');

  const finalInfo = JSON.parse(
    (await evalJs(`JSON.stringify({
      url: location.href,
      lang: document.documentElement.lang,
      btn: ((${findBtnJs}?.innerText)||'').trim()
    })`)) || '{}'
  );

  console.log(JSON.stringify({ ok: true, neon: neonChecked, thinking: highRes, ...finalInfo }));
  ws.close();
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, reason: String(err) }));
  process.exit(1);
});
