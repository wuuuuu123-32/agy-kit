// Ensures debug Chrome (CDP 9222) has a clean English Gemini Web chat (?hl=en)
// 模型由轻量规则或显式参数决定，思考等级始终独立核验。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { modelPlan } from './model-policy.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOME_RE = /^https:\/\/gemini\.google\.com\/app\/?(?:[?].*)?$/;
const CLEAN_EN_RE = /^https:\/\/gemini\.google\.com\/app(\?hl=en)?\/?$/;
const LOGIN_URL_RE = /accounts\.google\.com/i;
const LOGIN_HINT = '专用 Chrome 配置未登录，请在终端执行 gemlatch-cli.mjs auth-open --confirm-ui 手动登录后重试';

const GUEST_BANNER_RE = /Sign in to save your activity|登录即可保存活动记录/i;
const SERVICE_LOGIN_RE = /ServiceLogin|v3\/signin|accounts\.google\.com/i;

export function detectLoginBarrier(menuItems = [], target = '', pageInfo = {}) {
  const url = String(pageInfo?.url || '');
  if (LOGIN_URL_RE.test(url) || pageInfo?.hasSignIn === true) {
    return { blocked: true, reason: 'not_logged_in', standard_error: 'auth_required' };
  }
  const hasGuestSignal =
    pageInfo?.hasServiceLoginLink === true ||
    pageInfo?.guestBanner === true ||
    GUEST_BANNER_RE.test(String(pageInfo?.bannerText || '')) ||
    SERVICE_LOGIN_RE.test(String(pageInfo?.signInHref || ''));
  if (hasGuestSignal) {
    return { blocked: true, reason: 'guest_session_blocked', standard_error: 'auth_required' };
  }
  const texts = (Array.isArray(menuItems) ? menuItems : [])
    .map((item) => (typeof item === 'string' ? item : String(item?.text || '')))
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (texts.some((t) => /\bSign in\b/i.test(t))) {
    return { blocked: true, reason: 'not_logged_in', standard_error: 'auth_required' };
  }
  const modelEntries = texts.filter((t) => /\b(Helium|Neon|Carbon)\b/i.test(t));
  if (modelEntries.length > 0 && modelEntries.every((t) => /\block\b/i.test(t))) {
    return { blocked: true, reason: 'not_logged_in', standard_error: 'auth_required' };
  }
  if (target) {
    const tRe = new RegExp(`\\b${String(target).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    const targetEntry = modelEntries.find((t) => tRe.test(t));
    if (targetEntry && /\block\b/i.test(targetEntry)) {
      return { blocked: true, reason: 'not_logged_in', standard_error: 'auth_required' };
    }
  }
  return { blocked: false, reason: '' };
}

async function openNewGeminiTab(port) {
  const newUrl = 'https://gemini.google.com/app?hl=en';
  const endpoint = `http://127.0.0.1:${port}/json/new?${encodeURIComponent(newUrl)}`;
  let res = await fetch(endpoint, { method: 'PUT', signal: AbortSignal.timeout(4000) });
  if (res.status === 405) {
    res = await fetch(endpoint, { method: 'GET', signal: AbortSignal.timeout(4000) });
  }
  if (!res.ok) throw new Error(`cdp_new_tab_failed:${res.status}`);
  return await res.json();
}

async function main() {
  const args = process.argv.slice(2);
  let cdpPort = '9222';
  let timeoutMs = 35000;
  const arg = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  const requested = arg('--model', 'Neon');
  const plan =
    requested === 'KeepLight'
      ? { sticky: true, model: 'Neon' }
      : modelPlan(
          {
            prompt: requested.toLowerCase() === 'auto' ? readFileSync(0, 'utf8').trim() : '',
            model: requested,
            contextFiles: { length: Number(arg('--inputs', 0)) },
            minChars: Number(arg('--min-chars', 0)),
          },
          'web'
        );
  const skipNav = args.includes('--no-nav');
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--timeout-ms' && args[i + 1]) {
      timeoutMs = Math.max(5000, Number(args[i + 1]) || 35000);
      i++;
    } else if (['--inputs', '--model', '--min-chars'].includes(args[i])) {
      i++;
    } else if (!args[i].startsWith('-') && /^\d+$/.test(args[i])) {
      cdpPort = args[i];
    }
  }

  const watchdog = setTimeout(() => {
    console.log(JSON.stringify({ ok: false, reason: 'prepare_timeout', timeout_ms: timeoutMs }));
    process.exit(13);
  }, timeoutMs);
  watchdog.unref();

  const listRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(4000) });
  const tabs = await listRes.json();
  const pageTabs = tabs.filter((t) => t.type === 'page');
  if (pageTabs.length === 0) {
    console.log(JSON.stringify({ ok: false, reason: 'no_page_tab' }));
    process.exit(1);
  }

  let createdTab = false;
  let tab = !args.includes('--fresh') && pageTabs.find((t) => HOME_RE.test(t.url || ''));
  if (!tab) {
    if (skipNav) {
      console.log(JSON.stringify({ ok: false, reason: 'open_clean_gemini_home' }));
      process.exit(1);
    }
    tab = await openNewGeminiTab(cdpPort);
    createdTab = true;
    await sleep(3000);
  }

  if (!tab || !tab.webSocketDebuggerUrl) {
    console.log(JSON.stringify({ ok: false, reason: 'missing_tab_ws' }));
    process.exit(1);
  }

  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('ws_open_timeout')), 4000);
    ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
    ws.addEventListener('error', (e) => { clearTimeout(t); reject(e); }, { once: true });
  });

  let id = 1;
  const send = (method, params = {}, stepTimeoutMs = 5000) =>
    new Promise((resolve, reject) => {
      const cid = id++;
      const timer = setTimeout(() => {
        ws.removeEventListener('message', handler);
        reject(new Error(`cdp_timeout:${method}`));
      }, stepTimeoutMs);
      const handler = (e) => {
        const m = JSON.parse(e.data);
        if (m.id === cid) {
          clearTimeout(timer);
          ws.removeEventListener('message', handler);
          if (m.error) reject(new Error(m.error.message || JSON.stringify(m.error)));
          else resolve(m.result);
        }
      };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id: cid, method, params }));
    });

  const evalJs = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true });
    return res?.result?.value;
  };

  try {
    // 后台准备不主动激活页面。

    const isCleanEn = CLEAN_EN_RE.test(tab.url || '');
    if (!skipNav && !createdTab && !isCleanEn) {
      await send('Page.navigate', { url: 'https://gemini.google.com/app?hl=en' });
      await sleep(3000);
    }

    const findBtnJs = `[...document.querySelectorAll('button')].find(x => x.offsetParent !== null && (/Hydrogen|Helium|Neon|Carbon|Auto/i.test((x.innerText||'').trim()) || /Open mode picker/i.test(x.getAttribute('aria-label')||'')))`;

    const probeGuestJs = `JSON.stringify((() => {
      const vis = (el) => {
        if (!el) return false;
        if (typeof el.getBoundingClientRect === 'function') { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }
        if (typeof el.getClientRects === 'function') return el.getClientRects().length > 0;
        return el.offsetParent !== null;
      };
      const signLinks = [...document.querySelectorAll('a[href*="ServiceLogin"],a[href*="v3/signin"],a[href*="accounts.google.com"]')].filter((el) => vis(el) && /ServiceLogin|v3\\/signin|accounts\\.google\\.com/i.test(el.getAttribute('href') || ''));
      const bannerNodes = [...document.querySelectorAll('nav,header,aside,[role="banner"],[role="status"],[role="alert"],[class*="banner" i],[class*="sign-in" i],[class*="signin" i]')].filter(vis);
      const bannerText = bannerNodes.map((n) => (n.innerText || '').trim()).join(' ').slice(0, 800);
      return {
        url: location.href,
        lang: document.documentElement.lang,
        hasServiceLoginLink: signLinks.length > 0,
        signInHref: signLinks[0] ? (signLinks[0].getAttribute('href') || '') : '',
        guestBanner: /Sign in to save your activity|登录即可保存活动记录/i.test(bannerText),
        bannerText,
      };
    })())`;

    let btnText = '';
    for (let i = 0; i < 20; i++) {
      const curUrl = await evalJs('location.href');
      if (LOGIN_URL_RE.test(String(curUrl || ''))) {
        console.log(JSON.stringify({ ok: false, reason: 'not_logged_in', error_code: 'auth_required', hint: LOGIN_HINT }));
        process.exit(4);
      }
      btnText = await evalJs(`(() => {
        const b = ${findBtnJs};
        return b ? (b.innerText || b.getAttribute('aria-label') || '').trim() : '';
      })()`);
      if (btnText) break;
      await sleep(1000);
    }

    const guestInfo = JSON.parse((await evalJs(probeGuestJs)) || '{}');
    const guestBarrier = detectLoginBarrier([], '', guestInfo);
    if (guestBarrier.blocked) {
      console.log(JSON.stringify({
        ok: false,
        reason: 'not_logged_in',
        detail_reason: guestBarrier.reason,
        error_code: guestBarrier.standard_error || 'auth_required',
        hint: LOGIN_HINT,
      }));
      process.exit(4);
    }

    if (!btnText) {
      console.log(JSON.stringify({ ok: false, reason: 'model_button_not_found', page: { url: guestInfo.url, lang: guestInfo.lang } }));
      process.exit(2);
    }

    const normalize=label=>label.replace(/(Neon|Helium|Carbon)(High|Low|Medium|Auto)\b/ig,'$1 $2');
    btnText=normalize(btnText);
    const target=plan.sticky && /\bHelium\b/i.test(btnText)?'Helium':plan.model;
    const selected=new RegExp('\\b'+target+'\\b','i');
    if(selected.test(btnText) && /\bHigh\b/i.test(btnText) && !/\b(Low|Medium|Auto)\b/i.test(btnText)){
      console.log(JSON.stringify({
        ok:true,tab_id:tab.id,created_tab:createdTab,model:target,high_confirmed:true,thinking:'ALREADY_HIGH',
        requested_model:requested,selected_model:target,response_model:null,verification_level:'selection_only',model_mismatch:null
      }));
      return;
    }
    await evalJs(`(() => {
      const b = ${findBtnJs};
      if (b) b.click();
    })()`);
    await sleep(600);

    const menuTexts = JSON.parse(
      (await evalJs(`JSON.stringify([...document.querySelectorAll('[role=menuitem],[role=option],[role=menuitemradio],.mat-mdc-menu-item')].filter(e => e.getClientRects().length > 0).map(e => (e.innerText||'').replace(/\\s+/g,' ').trim()))`)) || '[]'
    );
    const pageUrl = await evalJs('location.href');
    const loginBarrier = detectLoginBarrier(menuTexts, target, { url: pageUrl });
    if (loginBarrier.blocked) {
      console.log(JSON.stringify({ ok: false, reason: 'not_logged_in', hint: LOGIN_HINT }));
      process.exit(4);
    }

    const modelChecked = await evalJs(`(() => {
      const el = [...document.querySelectorAll('[role=menuitem],[role=option],[role=menuitemradio],.mat-mdc-menu-item')].find(e => /\\b${target}(?=High|Low|Medium|Auto|\\b)/i.test(e.innerText||''));
      if (!el) return 'MISSING';
      const c = el.getAttribute('aria-checked') || el.getAttribute('aria-selected') || '';
      if (c !== 'true') el.click();
      return c === 'true' ? 'ALREADY_MODEL' : 'SWITCHED_MODEL';
    })()`);

    if (modelChecked === 'MISSING') {
      console.log(JSON.stringify({ ok: false, reason: 'model_option_missing', target }));
      process.exit(3);
    }

    if (modelChecked === 'SWITCHED_MODEL') {
      await sleep(800);
      await evalJs(`(() => {
        const b = ${findBtnJs};
        if (b) b.click();
      })()`);
      await sleep(600);
    }

    await evalJs(`(() => {
      const el = [...document.querySelectorAll('[role=menuitem],[role=option],[role=menuitemradio],.mat-mdc-menu-item')].find(e => /Thinking level/i.test(e.innerText||''));
      if (el) el.click();
    })()`);
    await sleep(600);

    const highRes = await evalJs(`(() => {
      const el = [...document.querySelectorAll('[role=menuitem],[role=option],[role=menuitemradio],.mat-mdc-menu-item')].find(e => e.getClientRects().length && /^High\\b/i.test((e.innerText||'').trim()));
      if (!el) return 'MISSING';
      const c = el.getAttribute('aria-checked') || el.getAttribute('aria-selected') || '';
      if (c !== 'true') el.click();
      return c === 'true' ? 'ALREADY_HIGH' : 'SWITCHED_HIGH';
    })()`);

    if (highRes === 'MISSING') {
      console.log(JSON.stringify({ ok: false, reason: 'model_option_missing', target: 'High' }));
      process.exit(3);
    }

    await sleep(400);
    await evalJs('document.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape", bubbles: true})); document.body.click();');

    const finalInfo = JSON.parse(
      (await evalJs(`JSON.stringify({
        url: location.href,
        lang: document.documentElement.lang,
        btn: ((${findBtnJs}?.innerText)||'').trim()
      })`)) || '{}'
    );

    if (!selected.test(normalize(finalInfo.btn || ''))) {
      console.log(JSON.stringify({ ok: false, reason: 'model_not_confirmed', btn: finalInfo.btn || '' }));
      process.exit(3);
    }

    await evalJs(`(${findBtnJs})?.click()`);
    await sleep(600);
    await evalJs("Array.from(document.querySelectorAll('[role=menuitem],[role=option],[role=menuitemradio],.mat-mdc-menu-item')).find(e=>/Thinking level/i.test(e.innerText))?.click()");
    await sleep(600);
    const highConfirmed = await evalJs("Array.from(document.querySelectorAll('[aria-checked=true],[aria-selected=true]')).some(e=>e.getClientRects().length && /^High\\b/i.test(e.innerText.trim()))");
    await evalJs('document.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape", bubbles: true})); document.body.click();');
    if (!highConfirmed) {
      console.log(JSON.stringify({ ok: false, reason: 'high_not_confirmed' }));
      process.exit(3);
    }

    console.log(JSON.stringify({
      ok: true,
      tab_id: tab.id || '',
      created_tab: createdTab,
      model: target, high_confirmed: true, selection: modelChecked,
      thinking: highRes,
      requested_model: requested,
      selected_model: target,
      response_model: null,
      verification_level: 'selection_only',
      model_mismatch: null,
      ...finalInfo
    }));
  } finally {
    try { ws.close(); } catch {}
  }
}

if (
  process.argv[1] &&
  (process.argv[1] === 'prepare-web.mjs' || pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
) {
  main().catch((err) => {
    console.log(JSON.stringify({ ok: false, reason: String(err) }));
    process.exit(1);
  });
}
