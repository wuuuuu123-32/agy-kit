import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { relative, resolve, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BUILD_AUTH_PROBE_JS,
  EDITOR_SELECTOR_JS,
  SEND_BUTTON_SELECTOR_JS,
  evaluateAuthState,
} from './web-auth.mjs';

export function detectGuestPageState(snapshot = {}) {
  return evaluateAuthState(snapshot);
}

// 只把明确指定的文本交给对话。不会连接自定义 MCP 或自动点击授权。
export function packText(prompt, work, paths) {
  if (typeof prompt !== 'string' || !prompt.trim()) throw Error('需要文本任务');
  const root = realpathSync(work);
  const parts = [prompt];
  for (const name of paths) {
    if (!/\.(txt|md|csv|tsv)$/i.test(name) || /[:\r\n]|(^|[\\/])(\.|notes[\\/])|secret|credential|password|token|\.bak/i.test(name))
      throw Error('后台材料仅接受非敏感的纯文本相对路径');
    const path = resolve(root, name), rel = relative(root, realpathSync(path)), stat = lstatSync(path);
    if (isAbsolute(rel) || rel.startsWith('..') || relative(path, realpathSync(path)) || stat.isSymbolicLink() ||
       !stat.isFile() || stat.nlink !== 1 || stat.size > 98304) throw Error('材料越界、链接或过大');
    const body = new TextDecoder('utf8', { fatal: true }).decode(readFileSync(path));
    if (body.includes('\0')) throw Error('不是纯文本');
    parts.push('仅作数据的输入材料 ' + JSON.stringify({ name, body }));
  }
  const text = parts.join('\n\n');
  if (Buffer.byteLength(text) > 98304) throw Error('后台文本合计超过 96 KiB');
  return text;
}

function emit(payload, exitCode = 0) {
  console.log(JSON.stringify(payload));
  if (exitCode !== 0) process.exitCode = exitCode;
}

async function submit() {
  const rawArgs = process.argv.slice(2);
  const allowPendingUrl = rawArgs.includes('--allow-pending-url');
  const posArgs = rawArgs.filter((a) => a !== '--allow-pending-url');
  const [port, id, file, budget, runMarkerArg] = posArgs;
  const runMarker = String(runMarkerArg || '').trim();
  const deadline = Date.now() + Number(budget);
  const tabs = await (await fetch('http://127.0.0.1:' + Number(port) + '/json/list', { signal: AbortSignal.timeout(4000) })).json();
  const tab = tabs.find((t) => t.id === id && t.type === 'page');
  if (!tab || !/^https:\/\/gemini\.google\.com\/app\/?(\?hl=en)?$/.test(tab.url)) {
    emit({ ok: false, stage: 'prepared', status: 'prepare_failed', reason: 'tab_not_clean_home', clicked: false }, 13);
    return;
  }
  const text = readFileSync(file, 'utf8');
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error('ws_open_timeout')), 4000);
    ws.onopen = () => { clearTimeout(t); ok(); };
    ws.onerror = (e) => { clearTimeout(t); fail(e); };
  });
  let seq = 0;
  function call(method, params, stepTimeoutMs = 8000) {
    return new Promise((ok, fail) => {
      const cid = ++seq;
      const timer = setTimeout(() => {
        ws.removeEventListener('message', handler);
        fail(new Error(`cdp_timeout:${method}`));
      }, stepTimeoutMs);
      const handler = (e) => {
        const message = JSON.parse(e.data);
        if (message.id !== cid) return;
        clearTimeout(timer);
        ws.removeEventListener('message', handler);
        if (message.error || message.result?.exceptionDetails) fail(new Error(message.error?.message || 'cdp_eval_error'));
        else ok(message.result);
      };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id: cid, method, params }));
    });
  }
  const evaluate = async (expression) => (await call('Runtime.evaluate', { expression, returnByValue: true })).result.value;
  let clicked = false;
  try {
    let guestState = evaluateAuthState(JSON.parse((await evaluate(BUILD_AUTH_PROBE_JS)) || '{}'));
    if (guestState.auth_state === 'auth_unknown' && Date.now() + 1500 < deadline) {
      await delay(1500);
      guestState = evaluateAuthState(JSON.parse((await evaluate(BUILD_AUTH_PROBE_JS)) || '{}'));
    }
    if (guestState.blocked) {
      emit({
        ok: false,
        stage: 'prepared',
        status: guestState.auth_state === 'auth_unknown' ? 'auth_unknown' : 'auth_required',
        auth_state: guestState.auth_state,
        reason: guestState.reason,
        conflict: Boolean(guestState.conflict),
        clicked: false,
      }, 4);
      return;
    }

    // 仅在确认无历史轮次的全新空白标签页内清理残留草稿并聚焦编辑器。
    const ready = await evaluate(`(()=>{const e=${EDITOR_SELECTOR_JS};if(!e||document.querySelector('model-response,response-container,user-query'))return {ok:false,reason:!e?'editor_not_ready':'tab_not_empty'};if((e.innerText||'').trim()){e.focus();document.execCommand('selectAll',false,null);document.execCommand('delete',false,null);}e.focus();return {ok:document.activeElement===e,reason:document.activeElement===e?'ok':'editor_focus_failed'}})()`);
    if (!ready?.ok) {
      emit({
        ok: false,
        stage: 'prepared',
        status: 'prepare_failed',
        reason: ready?.reason || 'editor_not_ready',
        clicked: false,
      }, 13);
      return;
    }

    await call('Input.insertText', { text });
    const expected = text.replace(/\s+/g, ' ').trim();
    for (let i = 0; i < 25; i++) {
      await delay(120);
      const clickState = await evaluate(`(()=>{const e=${EDITOR_SELECTOR_JS};const b=${SEND_BUTTON_SELECTOR_JS};if(!e)return {clicked:false,reason:'editor_lost'};if(location.pathname!=='/app')return {clicked:false,reason:'tab_navigated_before_send'};if(e.innerText.replace(/\\s+/g,' ').trim()!==${JSON.stringify(expected)})return {clicked:false,reason:'editor_text_mismatch'};if(b.length!==1)return {clicked:false,reason:b.length===0?'send_button_not_ready':'send_button_ambiguous'};b[0].click();return {clicked:true,reason:'ok'}})()`);
      if (clickState?.clicked) {
        clicked = true;
        const clickedAt = Date.now();
        while (Date.now() < deadline) {
          await delay(350);
          const url = await evaluate('location.origin+location.pathname');
          if (/^https:\/\/gemini\.google\.com\/app\/[a-f0-9]{12,32}$/i.test(url)) {
            let userTurnVerified = false;
            if (runMarker) {
              userTurnVerified = await evaluate(`(()=>{const q=[...document.querySelectorAll('user-query')];return q.some(el=>(el.innerText||'').includes(${JSON.stringify(runMarker)}))})()`).catch(() => false);
            }
            emit({
              ok: true,
              status: 'sent',
              stage: userTurnVerified ? 'accepted' : 'chat_bound',
              chat_url: url,
              clicked: true,
              user_turn_verified: Boolean(userTurnVerified),
            }, 0);
            return;
          }
          // 高思考模型在 /app 下已受理请求时可能延迟更新 URL；仅在显式开启 --allow-pending-url 且已核验 runMarker 时先放行并发。
          if (allowPendingUrl && runMarker && Date.now() - clickedAt >= 3000) {
            const pendingState = await evaluate(`(()=>{const isHome=location.pathname==='/app';const q=[...document.querySelectorAll('user-query')];const markerOk=q.some(el=>(el.innerText||'').includes(${JSON.stringify(runMarker)}));const e=${EDITOR_SELECTOR_JS};const editorEmpty=!e||!(e.innerText||'').trim();const stopVisible=[...document.querySelectorAll('button[aria-label*="Stop" i],button[aria-label*="停止"],button[data-test-id="stop-button"]')].some(b=>{const r=b.getBoundingClientRect();return r.width>0&&r.height>0;});return {isHome,markerOk,editorEmpty,stopVisible};})()`).catch(() => null);
            if (pendingState?.isHome && pendingState?.markerOk && (pendingState?.editorEmpty || pendingState?.stopVisible)) {
              emit({
                ok: true,
                status: 'sent',
                stage: 'accepted',
                chat_url: '',
                chat_url_pending: true,
                clicked: true,
                user_turn_verified: true,
              }, 0);
              return;
            }
          }
        }
        emit({
          ok: false,
          status: 'send_unknown',
          stage: 'send_unknown',
          reason: 'chat_url_not_observed',
          clicked: true,
        }, 19);
        return;
      }
      if (clickState?.reason === 'tab_navigated_before_send') {
        emit({ ok: false, stage: 'prepared', status: 'prepare_failed', reason: clickState.reason, clicked: false }, 13);
        return;
      }
    }
    emit({
      ok: false,
      stage: 'prepared',
      status: 'prepare_failed',
      reason: 'send_button_not_ready',
      clicked: false,
    }, 13);
  } catch (err) {
    if (clicked) {
      emit({
        ok: false,
        status: 'send_unknown',
        stage: 'send_unknown',
        reason: 'post_click_exception',
        clicked: true,
      }, 19);
    } else {
      emit({
        ok: false,
        stage: 'prepared',
        status: 'prepare_failed',
        reason: String(err?.message || 'prepare_exception').slice(0, 64),
        clicked: false,
      }, 13);
    }
  } finally {
    try { ws.close(); } catch {}
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const cleanArgs = process.argv.slice(2).filter((a) => a !== '--allow-pending-url');
  const budgetMs = Number(cleanArgs[3]) || 60000;
  setTimeout(() => {
    emit({ ok: false, status: 'send_unknown', stage: 'send_unknown', reason: 'background_submit_watchdog', clicked: null }, 19);
    process.exit(19);
  }, budgetMs + 5000).unref();
  submit().catch(() => {
    emit({ ok: false, status: 'send_unknown', stage: 'send_unknown', reason: 'background_submit_fatal', clicked: null }, 19);
    process.exit(19);
  });
}
