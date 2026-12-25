// 原单只读恢复与会话核验模块：绝不点击发送、绝不删除、绝不改标题、绝不切换账号。
// Usage: node recover-chat.mjs <cdp_port> <chat_url> <run_id> [--target-id <id>] [--timeout-ms <ms>]
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { BUILD_AUTH_PROBE_JS, evaluateAuthState } from './web-auth.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHAT_URL_RE = /^https:\/\/gemini\.google\.com\/app\/([0-9a-f]{12,32})(?:[?#].*)?$/i;

function emit(payload, exitCode = 0) {
  console.log(JSON.stringify(payload));
  if (exitCode !== 0) process.exitCode = exitCode;
}

async function openChatReadOnly(port, chatUrl) {
  const endpoint = `http://127.0.0.1:${port}/json/new?${encodeURIComponent(chatUrl)}`;
  let res = await fetch(endpoint, { method: 'PUT', signal: AbortSignal.timeout(4000) });
  if (res.status === 405) {
    res = await fetch(endpoint, { method: 'GET', signal: AbortSignal.timeout(4000) });
  }
  if (!res.ok) throw new Error(`cdp_new_tab_failed:${res.status}`);
  return await res.json();
}

export function selectRecoveryTab(tabs, { chatUrl, targetId = '' } = {}) {
  const m = CHAT_URL_RE.exec(String(chatUrl || ''));
  if (!m) return { mode: 'invalid_url', tab: null, canonicalUrl: '' };
  const canonicalUrl = 'https://gemini.google.com/app/' + m[1].toLowerCase();
  const pageTabs = (Array.isArray(tabs) ? tabs : []).filter((t) => t && t.type === 'page');
  const normTabUrl = (u) => String(u || '').split(/[?#]/)[0].toLowerCase();

  if (targetId) {
    const byTarget = pageTabs.filter((t) => t.id === targetId && normTabUrl(t.url) === canonicalUrl);
    if (byTarget.length === 1) return { mode: 'matched_target', tab: byTarget[0], canonicalUrl };
  }
  const byUrl = pageTabs.filter((t) => normTabUrl(t.url) === canonicalUrl);
  if (byUrl.length === 1) return { mode: 'matched_url', tab: byUrl[0], canonicalUrl };
  if (byUrl.length > 1) return { mode: 'ambiguous', tab: null, canonicalUrl, count: byUrl.length };
  return { mode: 'reopen_needed', tab: null, canonicalUrl };
}

export function evaluateRecoveryProbe({ expectedUrl, currentUrl, authState, markerFound, hasUserTurns }) {
  const norm = (u) => String(u || '').split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase();
  if (authState?.blocked) {
    return {
      ok: false,
      status: 'needs_review',
      stage: 'needs_review',
      reason: authState.auth_state === 'auth_unknown' ? 'auth_unknown' : 'auth_required',
      detail_reason: authState.reason || '',
      can_recover: false,
      next_action: authState.auth_state === 'auth_required' ? 'wait_manual_login' : 'manual_review',
    };
  }
  const exp = norm(expectedUrl);
  const cur = norm(currentUrl);
  if (!cur || cur !== exp) {
    // 禁止把“跳转首页/当前打不开”误报为“已删除”。
    return {
      ok: false,
      status: 'needs_review',
      stage: 'needs_review',
      reason: 'chat_inaccessible_or_redirected',
      can_recover: false,
      next_action: 'manual_review',
    };
  }
  if (!markerFound) {
    return {
      ok: false,
      status: 'needs_review',
      stage: 'needs_review',
      reason: hasUserTurns ? 'run_marker_not_found_in_chat' : 'chat_turns_not_loaded',
      can_recover: !hasUserTurns,
      next_action: hasUserTurns ? 'manual_review' : 'read_only_recover',
    };
  }
  return {
    ok: true,
    status: 'accepted',
    stage: 'accepted',
    reason: 'ok',
    can_recover: true,
    next_action: 'extract_reply',
  };
}

async function main() {
  const rawArgs = process.argv.slice(2);
  let targetId = '';
  let timeoutMs = 25000;
  const pos = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === '--target-id' && rawArgs[i + 1]) { targetId = String(rawArgs[++i]).trim(); continue; }
    if (a === '--timeout-ms' && rawArgs[i + 1]) { timeoutMs = Math.max(5000, Number(rawArgs[++i]) || 25000); continue; }
    pos.push(a);
  }
  const cdpPort = Number(pos[0] || 9222);
  const chatUrl = String(pos[1] || '').trim();
  const runId = String(pos[2] || '').trim();
  const deadline = Date.now() + timeoutMs;

  if (!CHAT_URL_RE.test(chatUrl) || !runId) {
    emit({ ok: false, status: 'needs_review', stage: 'needs_review', reason: 'invalid_recovery_identity', can_recover: false, next_action: 'manual_review' }, 2);
    return;
  }

  let tabs;
  try {
    tabs = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(4000) })).json();
  } catch {
    emit({ ok: false, status: 'needs_review', stage: 'needs_review', reason: 'browser_disconnected', can_recover: true, next_action: 'read_only_recover' }, 2);
    return;
  }

  const picked = selectRecoveryTab(tabs, { chatUrl, targetId });
  if (picked.mode === 'invalid_url') {
    emit({ ok: false, status: 'needs_review', stage: 'needs_review', reason: 'invalid_chat_url', can_recover: false, next_action: 'manual_review' }, 2);
    return;
  }
  if (picked.mode === 'ambiguous') {
    emit({ ok: false, status: 'needs_review', stage: 'needs_review', reason: 'duplicate_gemini_tab', count: picked.count, can_recover: false, next_action: 'manual_review' }, 2);
    return;
  }

  let tab = picked.tab;
  let reopened = false;
  if (picked.mode === 'reopen_needed') {
    try {
      tab = await openChatReadOnly(cdpPort, picked.canonicalUrl);
      reopened = true;
      await sleep(1500);
    } catch {
      emit({ ok: false, status: 'needs_review', stage: 'needs_review', reason: 'reopen_failed', can_recover: true, next_action: 'read_only_recover' }, 2);
      return;
    }
  }

  if (!tab?.webSocketDebuggerUrl) {
    emit({ ok: false, status: 'needs_review', stage: 'needs_review', reason: 'missing_tab_ws', can_recover: false, next_action: 'manual_review' }, 2);
    return;
  }

  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  try {
    await new Promise((ok, fail) => {
      const t = setTimeout(() => fail(new Error('ws_open_timeout')), 4000);
      ws.addEventListener('open', () => { clearTimeout(t); ok(); }, { once: true });
      ws.addEventListener('error', (e) => { clearTimeout(t); fail(e); }, { once: true });
    });
  } catch {
    emit({ ok: false, status: 'needs_review', stage: 'needs_review', reason: 'browser_disconnected', can_recover: true, next_action: 'read_only_recover' }, 2);
    return;
  }

  let seq = 1;
  const send = (method, params = {}, stepMs = 5000) =>
    new Promise((ok, fail) => {
      const cid = seq++;
      const timer = setTimeout(() => {
        ws.removeEventListener('message', onMsg);
        fail(new Error(`cdp_timeout:${method}`));
      }, stepMs);
      const onMsg = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.id === cid) {
          clearTimeout(timer);
          ws.removeEventListener('message', onMsg);
          if (msg.error) fail(new Error(msg.error.message || 'cdp_error'));
          else ok(msg.result);
        }
      };
      ws.addEventListener('message', onMsg);
      ws.send(JSON.stringify({ id: cid, method, params }));
    });
  const evalJs = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true })).result?.value;

  try {
    let verdict = null;
    const probeStart = Date.now();
    let redirectHits = 0;
    while (Date.now() < deadline) {
      const rawAuth = await evalJs(BUILD_AUTH_PROBE_JS);
      const snap = JSON.parse(rawAuth || '{}');
      const curUrlStr = String(snap.url || '').trim();
      const isTransientBlank = !curUrlStr || curUrlStr === 'about:blank';
      if (reopened && isTransientBlank && Date.now() - probeStart < 8000) {
        await sleep(800);
        continue;
      }
      const authState = evaluateAuthState(snap);
      if (authState.blocked && authState.auth_state === 'auth_required') {
        verdict = evaluateRecoveryProbe({ expectedUrl: picked.canonicalUrl, currentUrl: snap.url, authState, markerFound: false, hasUserTurns: false });
        break;
      }
      const turnProbe = JSON.parse((await evalJs(`JSON.stringify((()=>{const q=[...document.querySelectorAll('user-query')];return {hasUserTurns:q.length>0,markerFound:q.some(el=>(el.innerText||'').includes(${JSON.stringify(runId)}))}})())`)) || '{}');
      verdict = evaluateRecoveryProbe({
        expectedUrl: picked.canonicalUrl,
        currentUrl: snap.url,
        authState,
        markerFound: Boolean(turnProbe.markerFound),
        hasUserTurns: Boolean(turnProbe.hasUserTurns),
      });
      if (verdict.ok) break;
      if (verdict.reason === 'chat_inaccessible_or_redirected') {
        // 冷启动重开时给予初始 4s 导航缓冲，并要求非空白页连续观测 2 次才判定跳转。
        if (!isTransientBlank && Date.now() - probeStart >= 4000) {
          redirectHits += 1;
          if (redirectHits >= 2) break;
        }
        await sleep(900);
        continue;
      }
      redirectHits = 0;
      if (verdict.reason === 'run_marker_not_found_in_chat') break;
      await sleep(900);
    }

    if (!verdict) {
      verdict = { ok: false, status: 'needs_review', stage: 'needs_review', reason: 'recover_probe_timeout', can_recover: true, next_action: 'read_only_recover' };
    }
    emit({
      ...verdict,
      tab_id: tab.id || '',
      chat_url: picked.canonicalUrl,
      reopened,
      user_marker_verified: Boolean(verdict.ok),
    }, verdict.ok ? 0 : 2);
  } finally {
    try { ws.close(); } catch {}
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    emit({ ok: false, status: 'needs_review', stage: 'needs_review', reason: 'recover_exception', can_recover: false, next_action: 'manual_review' }, 2);
  });
}
