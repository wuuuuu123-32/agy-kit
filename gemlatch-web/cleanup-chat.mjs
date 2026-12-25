// Deletes ONLY a specific Gemini Web chat by its exact hex chat_id (from gemlatch delegate chat_url).
// Usage: node cleanup-chat.mjs <chat_id_or_url> [cdp_port] [--target-id <id>] [--dry-run]
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SIDEBAR_OPEN_SELECTOR = 'button[aria-label="Open sidebar"], button[aria-label="Main menu"], button[aria-label*="侧边栏"], button[aria-label*="主菜单"], button[aria-label*="展开菜单"], button[data-test-id="side-nav-menu-button"]';
export const MORE_OPTIONS_SELECTOR = 'button[aria-label^="More options" i], button[aria-label*="更多选项"], button[aria-label*="更多操作"], button[data-test-id*="more-options" i], button[mattooltip*="More" i], button[mattooltip*="更多"]';

export function isDeleteMenuLabel(text) {
  return /^(Delete|删除)$/i.test(String(text || '').trim());
}

export function isCancelButtonLabel(text) {
  return /^(Cancel|取消)$/i.test(String(text || '').trim());
}

export function isConfirmDeleteDialogText(text) {
  return /delete|删除/i.test(String(text || ''));
}

export function parseCleanupArgs(rawCliArgs = []) {
  let expectedTargetId = '';
  let dryRun = false;
  const posArgs = [];
  for (let i = 0; i < rawCliArgs.length; i++) {
    const a = rawCliArgs[i];
    if (a === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (a === '--target-id' && rawCliArgs[i + 1]) {
      expectedTargetId = String(rawCliArgs[i + 1]).trim();
      i++;
      continue;
    }
    if (a.startsWith('--target-id=')) {
      expectedTargetId = a.slice('--target-id='.length).trim();
      continue;
    }
    posArgs.push(a);
  }
  return {
    rawArg: (posArgs[0] || '').trim(),
    cdpPort: posArgs[1] || '9222',
    expectedTargetId,
    dryRun,
  };
}

export async function cleanupChatById({ chatId, cdpPort = '9222', expectedTargetId = '', dryRun = false, timeoutMs = 15000 } = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const res = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(Math.min(4000, timeoutMs)) });
  const tabs = await res.json();
  const pageTabs = tabs.filter((t) => t.type === 'page');
  const hits = pageTabs.filter((t) => (t.url || '').split(/[?#]/)[0] === 'https://gemini.google.com/app/' + chatId);
  const tab = hits.length === 1 ? hits[0] : null;
  if (!tab) {
    return { exitCode: 1, result: { ok: false, reason: hits.length > 1 ? 'duplicate_gemini_tab' : 'no_gemini_tab', count: hits.length } };
  }
  if (expectedTargetId && String(tab.id || '') !== expectedTargetId) {
    return { exitCode: 2, result: { ok: false, chat_id: chatId, reason: 'target_id_mismatch' } };
  }

  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolveOpen, reject) => {
    const t = setTimeout(() => reject(new Error('ws_open_timeout')), 4000);
    ws.addEventListener('open', () => { clearTimeout(t); resolveOpen(); }, { once: true });
    ws.addEventListener('error', (e) => { clearTimeout(t); reject(e); }, { once: true });
  });

  let id = 1;
  const send = (method, params = {}, stepTimeoutMs = 4000) =>
    new Promise((resolveSend, reject) => {
      const cid = id++;
      const timer = setTimeout(() => {
        ws.removeEventListener('message', handler);
        reject(new Error(`cdp_timeout:${method}`));
      }, stepTimeoutMs);
      const handler = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.id === cid) {
          clearTimeout(timer);
          ws.removeEventListener('message', handler);
          resolveSend(msg.result);
        }
      };
      ws.addEventListener('message', handler);
      ws.send(JSON.stringify({ id: cid, method, params }));
    });

  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true });
    return r?.result?.value;
  };

  try {
    // 活跃生成保护（防止误删仍在生成或用户正在交互的会话）
    const activeGen = await evalJs(`(() => {
      const stopBtns = [...document.querySelectorAll('button[aria-label*="Stop" i], button[aria-label*="停止"]')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && !el.disabled;
      });
      return stopBtns.length > 0;
    })()`);
    if (activeGen === true) {
      return { exitCode: 2, result: { ok: false, dry_run: dryRun, eligible: false, chat_id: chatId, reason: 'CHAT_ACTIVE_GENERATING' } };
    }

    await evalJs(`(() => {
      const openBtn = document.querySelector(${JSON.stringify(SIDEBAR_OPEN_SELECTOR)});
      if (openBtn && openBtn.offsetParent !== null) openBtn.click();
    })()`);
    await sleep(350);

    // Locate exact link by chatId and find a strictly single-chat row container (bilingual EN/ZH selectors)
    const opened = await evalJs(`(() => {
      if (location.pathname !== '/app/${chatId}') return 'PATH_MISMATCH';
      const busyMenus = [...document.querySelectorAll('.cdk-overlay-container [role="menu"], .cdk-overlay-container .mat-mdc-menu-panel')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const busyDialogs = [...document.querySelectorAll('.cdk-overlay-container [role="dialog"], mat-dialog-container, .mdc-dialog--open')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (busyMenus.length || busyDialogs.length) return 'BUSY';

      const links = [...document.querySelectorAll('a[href*="/app/${chatId}"]')].filter((el) => {
        const href = (el.getAttribute('href') || '').split(/[?#]/)[0];
        return href === '/app/${chatId}';
      });
      if (links.length !== 1) return links.length === 0 ? 'NOT_FOUND' : 'AMBIGUOUS_LINK';
      const a = links[0];
      if (!${dryRun ? 'true' : 'false'}) a.scrollIntoView({ block: 'center' });

      const moreSel = ${JSON.stringify(MORE_OPTIONS_SELECTOR)};
      let row = null;
      let cur = a.parentElement;
      for (let depth = 0; depth < 6 && cur; depth++) {
        const appLinks = cur.querySelectorAll('a[href^="/app/"]');
        const moreBtns = cur.querySelectorAll(moreSel);
        if (appLinks.length === 1 && moreBtns.length === 1) {
          row = cur;
          break;
        }
        if (appLinks.length > 1) break;
        cur = cur.parentElement;
      }
      if (!row) return 'AMBIGUOUS_ROW';
      const btn = row.querySelector(moreSel);
      if (!btn) return 'NO_MORE_BTN';
      if (${dryRun ? 'true' : 'false'}) return 'ELIGIBLE_DRY_RUN';
      btn.click();
      return 'OPENED';
    })()`);

    if (dryRun) {
      const ok = opened === 'ELIGIBLE_DRY_RUN';
      return {
        exitCode: ok ? 0 : 2,
        result: {
          ok,
          dry_run: true,
          eligible: ok,
          chat_id: chatId,
          target_id: String(tab.id || ''),
          reason: ok ? 'dry_run_eligible' : opened,
        },
      };
    }

    if (opened !== 'OPENED') {
      return { exitCode: 2, result: { ok: false, chat_id: chatId, reason: opened } };
    }

    await sleep(400);

    // Click Delete/删除 ONLY inside a unique visible overlay menu panel (also re-verify no pre-existing dialog)
    const clickedDel = await evalJs(`(() => {
      if (location.pathname !== '/app/${chatId}') return 'MISMATCH';
      const preDialogs = [...document.querySelectorAll('.cdk-overlay-container [role="dialog"], mat-dialog-container, .mdc-dialog--open')].filter((d) => {
        const r = d.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (preDialogs.length > 0) return 'BUSY_PRE_DIALOG';
      const menus = [...document.querySelectorAll('.cdk-overlay-container [role="menu"], .cdk-overlay-container .mat-mdc-menu-panel, [role="menu"]')].filter((m) => {
        const r = m.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const uniqueMenus = [...new Set(menus)];
      if (uniqueMenus.length !== 1) return 'AMBIGUOUS_MENU:' + uniqueMenus.length;
      const items = [...uniqueMenus[0].querySelectorAll('[role=menuitem],[role=option],.mat-mdc-menu-item')];
      const del = items.find((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && /^(Delete|删除)$/i.test((el.innerText || '').trim());
      });
      if (!del) return 'NO_DELETE_ITEM:' + JSON.stringify(items.map((e) => (e.innerText || '').trim()));
      del.click();
      return 'CLICKED_DELETE';
    })()`);

    if (clickedDel !== 'CLICKED_DELETE') {
      return { exitCode: 3, result: { ok: false, chat_id: chatId, reason: clickedDel } };
    }

    // Wait up to 2.4s for a unique Delete confirmation dialog bound with Cancel/取消 + Delete/删除 + delete text
    let confirmed = 'NO_DIALOG';
    for (let i = 0; i < 6; i++) {
      await sleep(400);
      confirmed = await evalJs(`(() => {
        if (location.pathname !== '/app/${chatId}') return 'MISMATCH';
        const dialogs = [...document.querySelectorAll('.cdk-overlay-container [role="dialog"], mat-dialog-container, .mdc-dialog--open')].filter((d) => {
          const r = d.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const uniqueDialogs = [...new Set(dialogs)];
        if (!uniqueDialogs.length) return 'NO_DIALOG';
        if (uniqueDialogs.length !== 1) return 'AMBIGUOUS_DIALOG:' + uniqueDialogs.length;
        const dialog = uniqueDialogs[0];
        if (!/delete|删除/i.test(dialog.innerText || '')) return 'DIALOG_MISMATCH';
        const btns = [...dialog.querySelectorAll('button')];
        const hasCancel = btns.some((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && /^(Cancel|取消)$/i.test((b.innerText || '').trim());
        });
        const confirmBtn = btns.find((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && /^(Delete|删除)$/i.test((b.innerText || '').trim());
        });
        if (!hasCancel || !confirmBtn) return 'DIALOG_MISMATCH:' + JSON.stringify(btns.map((b) => (b.innerText || '').trim()));
        confirmBtn.click();
        return 'CONFIRMED_DELETE';
      })()`);
      if (confirmed !== 'NO_DIALOG') break;
    }

    if (confirmed !== 'CONFIRMED_DELETE') {
      return { exitCode: 3, result: { ok: false, chat_id: chatId, reason: confirmed } };
    }

    let stillThere = true;
    for (let i = 0; i < 8; i++) {
      await sleep(300);
      stillThere = await evalJs(`[...document.querySelectorAll('a[href*="/app/${chatId}"]')].some((el) => (el.getAttribute('href') || '').split(/[?#]/)[0] === '/app/${chatId}')`);
      if (typeof stillThere !== 'boolean') throw new Error('unknown_state');
      if (!stillThere) break;
    }
    return {
      exitCode: stillThere ? 4 : 0,
      result: {
        ok: !stillThere,
        chat_id: chatId,
        step: confirmed,
        still_in_sidebar: stillThere,
        reason: stillThere ? 'still_in_sidebar' : 'ok',
      },
    };
  } finally {
    try { ws.close(); } catch {}
  }
}

async function main() {
  const { rawArg, cdpPort, expectedTargetId, dryRun } = parseCleanupArgs(process.argv.slice(2));
  const m = rawArg.match(/^(?:https:\/\/gemini\.google\.com\/app\/)?([0-9a-f]{12,32})(?:[?#].*)?$/i);
  if (!m) {
    console.log(JSON.stringify({ ok: false, reason: 'invalid_chat_id', input: rawArg }));
    process.exit(1);
  }
  const chatId = m[1];

  const watchdog = setTimeout(() => {
    console.log(JSON.stringify({ ok: false, chat_id: chatId, reason: 'watchdog_timeout' }));
    process.exit(5);
  }, 15000);
  watchdog.unref();

  try {
    const out = await cleanupChatById({ chatId, cdpPort, expectedTargetId, dryRun });
    console.log(JSON.stringify(out.result));
    process.exit(out.exitCode);
  } catch (err) {
    console.log(JSON.stringify({ ok: false, chat_id: chatId, reason: String(err) }));
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
