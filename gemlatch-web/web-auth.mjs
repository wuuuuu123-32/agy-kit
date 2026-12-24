// 共享三态身份判断与页面就绪探测模块（prepare-web / background-text / recover-chat 复用）。
export const LOGIN_URL_RE = /accounts\.google\.com/i;
export const ACCOUNT_CHOOSER_URL_RE = /accounts\.google\.com\/AccountChooser/i;
export const GUEST_BANNER_RE = /Sign in to save your activity|登录即可保存活动记录/i;
export const SERVICE_LOGIN_RE = /ServiceLogin|v3\/signin/i;
// 仅 SignOutOptions / ManageAccount 属于已登录账号入口；AccountChooser 本身不能证明登录完成。
export const SIGNED_IN_ACCOUNT_RE = /SignOutOptions|ManageAccount/i;
export const ACCOUNT_CHOOSER_RE = /AccountChooser/i;
export const MODEL_BUTTON_SELECTOR_JS = `[...document.querySelectorAll('button')].find(x => x.offsetParent !== null && (/Hydrogen|Helium|Neon|Carbon|Auto/i.test((x.innerText||'').trim()) || /Open mode picker/i.test(x.getAttribute('aria-label')||'')))`;
export const EDITOR_SELECTOR_JS = `document.querySelector('rich-textarea [contenteditable=true],.ql-editor[contenteditable=true]')`;
export const SEND_BUTTON_SELECTOR_JS = `[...document.querySelectorAll('button.send-button,button[aria-label^="Send" i],button[aria-label*="发送"]')].filter(x => x.getClientRects().length > 0 && !x.disabled && x.getAttribute('aria-disabled') !== 'true')`;

// 返回结构化 DOM 布尔与长度信号（严禁读取或回传用户正文/账号信息）。
export const BUILD_AUTH_PROBE_JS = `JSON.stringify((() => {
  const vis = (el) => {
    if (!el) return false;
    if (typeof el.getBoundingClientRect === 'function') {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }
    if (typeof el.getClientRects === 'function') return el.getClientRects().length > 0;
    return el.offsetParent !== null;
  };
  const links = [...document.querySelectorAll('a[href]')].filter(vis);
  const signLinks = links.filter((el) => {
    const href = el.getAttribute('href') || '';
    return /ServiceLogin|v3\\/signin/i.test(href) && !/SignOutOptions|ManageAccount|AccountChooser/i.test(href);
  });
  const accountChooserLinks = links.filter((el) => /AccountChooser/i.test(el.getAttribute('href') || ''));
  const avatarLinks = links.filter((el) => /SignOutOptions|ManageAccount/i.test(el.getAttribute('href') || ''));
  const avatarBtns = [...document.querySelectorAll('a[aria-label],button[aria-label]')].filter((el) => {
    if (!vis(el)) return false;
    const al = el.getAttribute('aria-label') || '';
    return /Google Account|Google 账号|Google 帳戶/i.test(al);
  });
  const signInControls = [...document.querySelectorAll('a,button')].filter((el) => {
    if (!vis(el)) return false;
    const txt = (el.innerText || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
    return /^(Sign in|登录|登入)$/i.test(txt);
  });
  const bannerNodes = [...document.querySelectorAll('nav,header,aside,[role="banner"],[role="status"],[role="alert"],[class*="banner" i],[class*="sign-in" i],[class*="signin" i]')].filter(vis);
  const bannerText = bannerNodes.map((n) => (n.innerText || '').trim()).join(' ').slice(0, 800);
  const modelBtn = ${MODEL_BUTTON_SELECTOR_JS};
  const editorSupported = typeof document.querySelector === 'function';
  const editor = editorSupported ? ${EDITOR_SELECTOR_JS} : null;
  const sendBtns = ${SEND_BUTTON_SELECTOR_JS};
  const hasExistingTurns = editorSupported ? Boolean(document.querySelector('model-response, response-container, user-query')) : false;
  return {
    url: location.href,
    lang: document.documentElement.lang || '',
    hasServiceLoginLink: signLinks.length > 0,
    signInHref: signLinks[0] ? (signLinks[0].getAttribute('href') || '') : '',
    hasAccountChooserHref: accountChooserLinks.length > 0,
    hasAccountAvatar: avatarLinks.length > 0 || avatarBtns.length > 0,
    hasSignInButton: signInControls.length > 0,
    guestBanner: /Sign in to save your activity|登录即可保存活动记录/i.test(bannerText),
    bannerText,
    hasModelButton: Boolean(modelBtn),
    modelButtonText: modelBtn ? (modelBtn.innerText || modelBtn.getAttribute('aria-label') || '').trim() : '',
    editorSupported,
    hasEditor: editorSupported ? Boolean(editor) : null,
    editorEmpty: editor ? (editor.innerText || '').trim().length === 0 : false,
    hasSendButton: sendBtns.length > 0,
    sendButtonCount: sendBtns.length,
    hasExistingTurns,
    uiReady: Boolean(modelBtn || editor || hasExistingTurns),
  };
})())`;

export function evaluateAuthState(snapshot = {}, menuItems = [], target = '') {
  const url = String(snapshot?.url || '');
  const signInHref = String(snapshot?.signInHref || '');
  const bannerText = String(snapshot?.bannerText || '');

  if (ACCOUNT_CHOOSER_URL_RE.test(url)) {
    return {
      auth_state: 'auth_required',
      blocked: true,
      reason: 'account_chooser_pending',
      standard_error: 'auth_required',
      conflict: false,
    };
  }
  if (LOGIN_URL_RE.test(url) || SERVICE_LOGIN_RE.test(url) || snapshot?.hasSignIn === true) {
    return {
      auth_state: 'auth_required',
      blocked: true,
      reason: 'not_logged_in',
      standard_error: 'auth_required',
      conflict: false,
    };
  }

  const hrefIsSignedInAccount = SIGNED_IN_ACCOUNT_RE.test(signInHref);
  const hrefIsAccountChooser = ACCOUNT_CHOOSER_RE.test(signInHref);
  const realSignInHref = SERVICE_LOGIN_RE.test(signInHref) && !hrefIsSignedInAccount && !hrefIsAccountChooser;

  const hasPositiveSignal =
    snapshot?.hasAccountAvatar === true ||
    (hrefIsSignedInAccount && !SERVICE_LOGIN_RE.test(signInHref));

  const hasGuestSignal =
    snapshot?.hasServiceLoginLink === true ||
    snapshot?.guestBanner === true ||
    GUEST_BANNER_RE.test(bannerText) ||
    snapshot?.hasSignInButton === true ||
    realSignInHref;

  const hasAccountChooserSignal =
    snapshot?.hasAccountChooserHref === true || hrefIsAccountChooser;

  if (hasGuestSignal && hasPositiveSignal) {
    return {
      auth_state: 'auth_unknown',
      blocked: true,
      reason: 'auth_signal_conflict',
      standard_error: 'auth_unknown',
      conflict: true,
    };
  }

  if (hasGuestSignal) {
    return {
      auth_state: 'auth_required',
      blocked: true,
      reason: 'guest_session_blocked',
      standard_error: 'auth_required',
      conflict: false,
    };
  }

  if (hasAccountChooserSignal && !hasPositiveSignal) {
    return {
      auth_state: 'auth_unknown',
      blocked: true,
      reason: 'account_chooser_unconfirmed',
      standard_error: 'auth_unknown',
      conflict: false,
    };
  }

  const texts = (Array.isArray(menuItems) ? menuItems : [])
    .map((item) => (typeof item === 'string' ? item : String(item?.text || '')))
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (texts.some((t) => /\bSign in\b/i.test(t))) {
    return {
      auth_state: 'auth_required',
      blocked: true,
      reason: 'not_logged_in',
      standard_error: 'auth_required',
      conflict: false,
    };
  }
  const modelEntries = texts.filter((t) => /\b(Helium|Neon|Carbon)\b/i.test(t));
  if (modelEntries.length > 0 && modelEntries.every((t) => /\block\b/i.test(t))) {
    return {
      auth_state: 'auth_required',
      blocked: true,
      reason: 'not_logged_in',
      standard_error: 'auth_required',
      conflict: false,
    };
  }
  if (target) {
    const tRe = new RegExp(`\\b${String(target).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    const targetEntry = modelEntries.find((t) => tRe.test(t));
    if (targetEntry && /\block\b/i.test(targetEntry)) {
      return {
        auth_state: 'auth_required',
        blocked: true,
        reason: 'not_logged_in',
        standard_error: 'auth_required',
        conflict: false,
      };
    }
  }

  if (snapshot?.uiReady === false && !hasPositiveSignal) {
    return {
      auth_state: 'auth_unknown',
      blocked: true,
      reason: 'auth_unknown',
      standard_error: 'auth_unknown',
      conflict: false,
    };
  }

  return {
    auth_state: 'authenticated',
    blocked: false,
    reason: '',
    standard_error: '',
    conflict: false,
  };
}
