// Ensures debug Chrome (CDP 9222) has a clean English Gemini Web chat (?hl=en)
// 模型由轻量规则或显式参数决定，思考等级始终独立核验。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { modelPlan } from './model-policy.mjs';
import {
  BUILD_AUTH_PROBE_JS,
  LOGIN_URL_RE,
  MODEL_BUTTON_SELECTOR_JS,
  evaluateAuthState,
} from './web-auth.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOME_RE = /^https:\/\/gemini\.google\.com\/app\/?(?:[?].*)?$/;
const CLEAN_EN_RE = /^https:\/\/gemini\.google\.com\/app(\?hl=en)?\/?$/;
const LOGIN_HINT = '专用 Chrome 配置未登录，请在终端执行 gemlatch-cli.mjs auth-open --confirm-ui 手动登录后重试';
const VALID_THINKING_POLICIES = new Set(['high', 'medium', 'low', 'auto', 'preserve']);

export function resolveThinkingPolicy(raw = 'high') {
  const val = raw === undefined || raw === null || String(raw).trim() === ''
    ? 'high'
    : String(raw).trim().toLowerCase();
  if (!VALID_THINKING_POLICIES.has(val)) {
    throw new Error(`invalid_thinking_policy:${val}`);
  }
  return val;
}

export function normalizeModelButtonText(label = '') {
  return String(label || '')
    .replace(/(Gemini)(Hydrogen|Helium|Neon|Carbon)/ig, '$1 $2')
    .replace(/(Hydrogen|Neon|Helium|Carbon)(High|Low|Medium|Auto)\b/ig, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseButtonThinking(btnText = '') {
  const normalized = normalizeModelButtonText(btnText);
  const hits = [];
  if (/\bHigh\b/i.test(normalized)) hits.push('high');
  if (/\bMedium\b/i.test(normalized)) hits.push('medium');
  if (/\bLow\b/i.test(normalized)) hits.push('low');
  if (/\bAuto\b/i.test(normalized)) hits.push('auto');
  return hits.length === 1 ? hits[0] : null;
}

export function detectLoginBarrier(menuItems = [], target = '', pageInfo = {}) {
  return evaluateAuthState(pageInfo, menuItems, target);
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
  const prepareStart = Date.now();
  const args = process.argv.slice(2);
  let cdpPort = '9222';
  let timeoutMs = 35000;
  const arg = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  const requested = arg('--model', 'Neon');
  const thinkingPolicy = resolveThinkingPolicy(arg('--thinking', 'high'));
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
    } else if (['--inputs', '--model', '--min-chars', '--thinking'].includes(args[i])) {
      i++;
    } else if (!args[i].startsWith('-') && /^\d+$/.test(args[i])) {
      cdpPort = args[i];
    }
  }

  const deadline = Date.now() + timeoutMs;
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
    await sleep(1500);
  }

  if (!tab || !tab.webSocketDebuggerUrl) {
    console.log(JSON.stringify({ ok: false, reason: 'missing_tab_ws' }));
    process.exit(1);
  }

  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolveOpen, reject) => {
    const t = setTimeout(() => reject(new Error('ws_open_timeout')), 4000);
    ws.addEventListener('open', () => { clearTimeout(t); resolveOpen(); }, { once: true });
    ws.addEventListener('error', (e) => { clearTimeout(t); reject(e); }, { once: true });
  });

  let id = 1;
  const send = (method, params = {}, stepTimeoutMs = 5000) =>
    new Promise((resolveSend, reject) => {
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
          else resolveSend(m.result);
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
      await sleep(1500);
    }

    const findBtnJs = MODEL_BUTTON_SELECTOR_JS;
    const probeAuthAndReady = async () => {
      const raw = await evalJs(BUILD_AUTH_PROBE_JS);
      return JSON.parse(raw || '{}');
    };

    // 新标签页有界等待：分别核验身份、模型按钮、编辑器与发送按钮。
    let guestInfo = {};
    let btnText = '';
    let authState = { auth_state: 'auth_unknown', blocked: true, reason: 'auth_unknown', standard_error: 'auth_unknown', conflict: false };
    let recheckedUnknown = false;
    const readyWaitEnd = Math.min(deadline - 8000, Date.now() + 20000);
    while (true) {
      const curUrl = await evalJs('location.href');
      if (LOGIN_URL_RE.test(String(curUrl || ''))) {
        authState = evaluateAuthState({ url: String(curUrl || '') });
        console.log(JSON.stringify({
          ok: false,
          auth_state: authState.auth_state,
          reason: 'not_logged_in',
          detail_reason: authState.reason,
          error_code: 'auth_required',
          hint: LOGIN_HINT,
        }));
        process.exit(4);
      }

      guestInfo = await probeAuthAndReady();
      authState = evaluateAuthState(guestInfo);

      if (authState.auth_state === 'auth_required') {
        console.log(JSON.stringify({
          ok: false,
          auth_state: 'auth_required',
          reason: 'not_logged_in',
          detail_reason: authState.reason,
          error_code: 'auth_required',
          hint: LOGIN_HINT,
        }));
        process.exit(4);
      }

      if (authState.auth_state === 'auth_unknown' && guestInfo.uiReady !== false) {
        if (!recheckedUnknown && Date.now() + 1500 < deadline) {
          recheckedUnknown = true;
          await sleep(1500);
          continue;
        }
        console.log(JSON.stringify({
          ok: false,
          auth_state: 'auth_unknown',
          reason: 'auth_unknown',
          detail_reason: authState.reason,
          conflict: Boolean(authState.conflict),
          error_code: 'auth_unknown',
        }));
        process.exit(4);
      }

      btnText = String(guestInfo.modelButtonText || '').trim();
      const editorReady = guestInfo.hasEditor === true || guestInfo.editorSupported === false;
      if (authState.auth_state === 'authenticated' && btnText && editorReady) {
        break;
      }
      if (Date.now() >= readyWaitEnd) break;
      await sleep(800);
    }

    if (authState.auth_state === 'auth_unknown') {
      if (!recheckedUnknown && Date.now() + 1500 < deadline) {
        await sleep(1500);
        guestInfo = await probeAuthAndReady();
        authState = evaluateAuthState(guestInfo);
      }
      if (authState.auth_state === 'auth_required') {
        console.log(JSON.stringify({
          ok: false,
          auth_state: 'auth_required',
          reason: 'not_logged_in',
          detail_reason: authState.reason,
          error_code: 'auth_required',
          hint: LOGIN_HINT,
        }));
        process.exit(4);
      }
      if (authState.auth_state === 'auth_unknown') {
        console.log(JSON.stringify({
          ok: false,
          auth_state: 'auth_unknown',
          reason: 'auth_unknown',
          detail_reason: authState.reason,
          conflict: Boolean(authState.conflict),
          error_code: 'auth_unknown',
        }));
        process.exit(4);
      }
    }

    const editorEnforced = guestInfo.editorSupported !== false;
    const readiness = {
      model_button: Boolean(btnText),
      editor: editorEnforced ? Boolean(guestInfo.hasEditor) : null,
      send_button: Boolean(guestInfo.hasSendButton),
    };
    const missingItems = [];
    if (!readiness.model_button) missingItems.push('model_button');
    if (editorEnforced && !readiness.editor) missingItems.push('editor');

    if (!readiness.model_button) {
      console.log(JSON.stringify({
        ok: false,
        auth_state: authState.auth_state,
        reason: 'model_button_not_found',
        missing_items: missingItems,
        readiness,
        page: { lang: guestInfo.lang || '' },
      }));
      process.exit(2);
    }
    if (editorEnforced && !readiness.editor) {
      console.log(JSON.stringify({
        ok: false,
        auth_state: authState.auth_state,
        reason: 'editor_not_ready',
        missing_items: missingItems,
        readiness,
        page: { lang: guestInfo.lang || '' },
      }));
      process.exit(2);
    }

    const closeMenus = async () => {
      for (let k = 0; k < 8; k++) {
        const openCnt = await evalJs(`[...document.querySelectorAll('[role=menuitem],[role=option],[role=menuitemradio],.mat-mdc-menu-item')].filter(e => e.getClientRects().length > 0).length`);
        if (!openCnt) return true;
        await evalJs(`(() => {
          [...document.querySelectorAll('.cdk-overlay-backdrop')].forEach(b => { try { if (b.getClientRects().length > 0) b.click(); } catch {} });
          const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
          const target = document.activeElement || document.body;
          if (target && typeof target.dispatchEvent === 'function') target.dispatchEvent(ev);
          else if (typeof document.dispatchEvent === 'function') document.dispatchEvent(ev);
        })()`);
        await sleep(150);
      }
      return false;
    };

    const normalize = normalizeModelButtonText;
    btnText = normalize(btnText);
    const thinkingBefore = parseButtonThinking(btnText);
    const target = plan.sticky && /\bHelium\b/i.test(btnText) ? 'Helium' : plan.model;
    const selected = new RegExp('\\b' + target + '\\b', 'i');
    const levelLabel = thinkingPolicy === 'preserve' ? '' : (thinkingPolicy[0].toUpperCase() + thinkingPolicy.slice(1));
    const alreadyTargetModel = selected.test(btnText);
    const alreadyTargetThinking = thinkingPolicy === 'preserve' || thinkingBefore === thinkingPolicy;

    if (alreadyTargetModel && alreadyTargetThinking) {
      const thinkingStatus = thinkingPolicy === 'preserve'
        ? 'PRESERVED'
        : `ALREADY_${thinkingPolicy.toUpperCase()}`;
      console.log(JSON.stringify({
        ok: true,
        auth_state: 'authenticated',
        tab_id: tab.id,
        created_tab: createdTab,
        model: target,
        high_confirmed: thinkingBefore === 'high',
        thinking: thinkingStatus,
        thinking_policy: thinkingPolicy,
        thinking_requested: thinkingPolicy,
        thinking_before: thinkingBefore,
        thinking_after: thinkingBefore,
        thinking_confirmed: thinkingBefore,
        available_thinking_levels: [],
        confirmation_status: thinkingPolicy === 'preserve' ? 'preserved' : 'confirmed',
        prepare_ms: Date.now() - prepareStart,
        readiness,
        requested_model: requested,
        selected_model: target,
        response_model: null,
        verification_level: 'selection_only',
        model_mismatch: null,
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
      console.log(JSON.stringify({
        ok: false,
        auth_state: loginBarrier.auth_state,
        reason: loginBarrier.auth_state === 'auth_unknown' ? 'auth_unknown' : 'not_logged_in',
        detail_reason: loginBarrier.reason,
        error_code: loginBarrier.standard_error || 'auth_required',
        hint: loginBarrier.auth_state === 'auth_required' ? LOGIN_HINT : '',
      }));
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

    if (thinkingPolicy === 'preserve') {
      await sleep(400);
      await evalJs('document.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape", bubbles: true})); document.body.click();');
      const finalInfo = JSON.parse(
        (await evalJs(`JSON.stringify({
          lang: document.documentElement.lang || '',
          btn: ((${findBtnJs}?.innerText)||'').trim()
        })`)) || '{}'
      );
      const normFinalBtn = normalize(finalInfo.btn || '');
      if (!selected.test(normFinalBtn)) {
        console.log(JSON.stringify({ ok: false, reason: 'model_not_confirmed', btn: finalInfo.btn || '' }));
        process.exit(3);
      }
      const thinkingAfter = parseButtonThinking(normFinalBtn);
      console.log(JSON.stringify({
        ok: true,
        auth_state: 'authenticated',
        tab_id: tab.id || '',
        created_tab: createdTab,
        model: target,
        high_confirmed: thinkingAfter === 'high',
        selection: modelChecked,
        thinking: 'PRESERVED',
        thinking_policy: 'preserve',
        thinking_requested: 'preserve',
        thinking_before: thinkingBefore,
        thinking_after: thinkingAfter,
        thinking_confirmed: thinkingAfter,
        available_thinking_levels: [],
        confirmation_status: 'preserved',
        prepare_ms: Date.now() - prepareStart,
        readiness,
        requested_model: requested,
        selected_model: target,
        response_model: null,
        verification_level: 'selection_only',
        model_mismatch: null,
        lang: finalInfo.lang || '',
      }));
      return;
    }

    if (modelChecked === 'SWITCHED_MODEL') {
      await sleep(800);
      await evalJs(`(() => {
        const b = ${findBtnJs};
        if (b) b.click();
      })()`);
      await sleep(600);
    }

    const openedThinking = await evalJs(`(() => {
      const el = [...document.querySelectorAll('[role=menuitem],[role=option],[role=menuitemradio],.mat-mdc-menu-item')].find(e => /Thinking level/i.test(e.innerText||''));
      if (!el) return false;
      el.click();
      return true;
    })()`);
    await sleep(600);

    const availableThinkingLevels = JSON.parse(
      (await evalJs(`JSON.stringify([...document.querySelectorAll('[role=menuitem],[role=option],[role=menuitemradio],.mat-mdc-menu-item')].filter(e => e.getClientRects().length > 0).map(e => (e.innerText||'').replace(/\\s+/g,' ').trim()).filter(t => /^(High|Medium|Low|Auto)\\b/i.test(t)))`)) || '[]'
    );

    if (!openedThinking && availableThinkingLevels.length === 0) {
      console.log(JSON.stringify({
        ok: false,
        reason: 'thinking_option_missing',
        target_thinking: thinkingPolicy,
        available_thinking_levels: availableThinkingLevels,
        prepare_ms: Date.now() - prepareStart,
      }));
      process.exit(3);
    }

    const levelReSrc = `^${levelLabel}\\b`;
    const thinkingRes = await evalJs(`(() => {
      const re = new RegExp(${JSON.stringify(levelReSrc)}, 'i');
      const el = [...document.querySelectorAll('[role=menuitem],[role=option],[role=menuitemradio],.mat-mdc-menu-item')].find(e => e.getClientRects().length && re.test((e.innerText||'').trim()));
      if (!el) return 'MISSING';
      const c = el.getAttribute('aria-checked') || el.getAttribute('aria-selected') || '';
      if (c !== 'true') el.click();
      return c === 'true' ? 'ALREADY_${thinkingPolicy.toUpperCase()}' : 'SWITCHED_${thinkingPolicy.toUpperCase()}';
    })()`);

    if (thinkingRes === 'MISSING') {
      console.log(JSON.stringify({
        ok: false,
        reason: 'thinking_option_missing',
        target_thinking: thinkingPolicy,
        available_thinking_levels: availableThinkingLevels,
        prepare_ms: Date.now() - prepareStart,
      }));
      process.exit(3);
    }

    await sleep(400);
    await closeMenus();

    const finalInfo = JSON.parse(
      (await evalJs(`JSON.stringify({
        lang: document.documentElement.lang || '',
        btn: ((${findBtnJs}?.innerText)||'').trim()
      })`)) || '{}'
    );

    const normFinalBtn = normalize(finalInfo.btn || '');
    if (!selected.test(normFinalBtn)) {
      console.log(JSON.stringify({ ok: false, reason: 'model_not_confirmed', btn: finalInfo.btn || '' }));
      process.exit(3);
    }

    const menuOpenBefore = await evalJs(`[...document.querySelectorAll('[role=menuitem],[role=option],[role=menuitemradio],.mat-mdc-menu-item')].filter(e => e.getClientRects().length > 0).length`);
    if (!menuOpenBefore) {
      await evalJs(`(${findBtnJs})?.click()`);
      await sleep(700);
    }
    const levelVisibleBefore = await evalJs(`(() => {
      const re = new RegExp(${JSON.stringify(levelReSrc)}, 'i');
      return [...document.querySelectorAll('[role=menuitem],[role=option],[role=menuitemradio],.mat-mdc-menu-item')].some(e => e.getClientRects().length > 0 && re.test((e.innerText||'').trim()));
    })()`);
    if (!levelVisibleBefore) {
      await evalJs("Array.from(document.querySelectorAll('[role=menuitem],[role=option],[role=menuitemradio],.mat-mdc-menu-item')).find(e=>e.getClientRects().length && /Thinking level/i.test(e.innerText))?.click()");
      await sleep(700);
    }
    const levelConfirmed = await evalJs(`(() => {
      const re = new RegExp(${JSON.stringify(levelReSrc)}, 'i');
      return Array.from(document.querySelectorAll('[aria-checked=true],[aria-selected=true]')).some(e => e.getClientRects().length && re.test((e.innerText||'').trim()));
    })()`);
    await closeMenus();
    if (!levelConfirmed) {
      console.log(JSON.stringify({
        ok: false,
        reason: thinkingPolicy === 'high' ? 'high_not_confirmed' : 'thinking_not_confirmed',
        target_thinking: thinkingPolicy,
        available_thinking_levels: availableThinkingLevels,
        prepare_ms: Date.now() - prepareStart,
      }));
      process.exit(3);
    }

    const thinkingAfter = parseButtonThinking(normFinalBtn) || thinkingPolicy;
    console.log(JSON.stringify({
      ok: true,
      auth_state: 'authenticated',
      tab_id: tab.id || '',
      created_tab: createdTab,
      model: target,
      high_confirmed: thinkingPolicy === 'high',
      selection: modelChecked,
      thinking: thinkingRes,
      thinking_policy: thinkingPolicy,
      thinking_requested: thinkingPolicy,
      thinking_before: thinkingBefore,
      thinking_after: thinkingAfter,
      thinking_confirmed: thinkingPolicy,
      available_thinking_levels: availableThinkingLevels,
      confirmation_status: 'confirmed',
      prepare_ms: Date.now() - prepareStart,
      readiness,
      requested_model: requested,
      selected_model: target,
      response_model: null,
      verification_level: 'selection_only',
      model_mismatch: null,
      lang: finalInfo.lang || '',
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
    console.log(JSON.stringify({ ok: false, reason: String(err?.message || err) }));
    process.exit(1);
  });
}
