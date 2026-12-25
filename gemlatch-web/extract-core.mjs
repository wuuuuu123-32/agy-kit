// 提取、校验与原子交付共享核心模块（零外部依赖，供单路提取器与批量执行器复用）。
import fs from 'node:fs';
import path from 'node:path';

export function lengthBucket(len) {
  const n = Number(len) || 0;
  if (n <= 0) return '0';
  if (n <= 256) return '1-256';
  if (n <= 1024) return '257-1k';
  if (n <= 4096) return '1k-4k';
  if (n <= 16384) return '4k-16k';
  if (n <= 65536) return '16k-64k';
  return '64k+';
}

export function stripTrailingSentinels(rawText) {
  let text = String(rawText || '').trimEnd();
  let agyMarker = '';
  let hasGemDone = false;

  for (let round = 0; round < 2; round++) {
    const mDone = text.match(/(?:\r?\n)\s*GEMLATCH_DONE:\s*[\w-]+\s*$/i);
    if (mDone) {
      hasGemDone = true;
      text = text.slice(0, mDone.index).trimEnd();
      continue;
    }
    const mAgy = text.match(/(?:\r?\n)\s*AGY_END:\s*([a-f0-9]+)\s*$/i);
    if (mAgy && !agyMarker) {
      agyMarker = mAgy[1];
      text = text.slice(0, mAgy.index).trimEnd();
      continue;
    }
    break;
  }

  return { text, agyMarker, hasGemDone };
}

export function classifyFailureReason(rawMessage) {
  const m = String(rawMessage || '').toLowerCase();
  if (/ws_open_timeout|econnrefused|fetch failed|websocket|closed/.test(m)) return 'browser_disconnected';
  if (/probe_unavailable/.test(m)) return 'probe_unavailable';
  if (/chat_url_mismatch|unverified_page/.test(m)) return 'chat_url_mismatch';
  if (/still_generating/.test(m)) return 'still_generating';
  if (/empty_response_shell/.test(m)) return 'empty_response_shell';
  if (/waiting_response/.test(m)) return 'waiting_response';
  if (/detector_mismatch/.test(m)) return 'detector_mismatch';
  if (/generation_stalled/.test(m)) return 'generation_stalled';
  if (/no_progress_timeout/.test(m)) return 'no_progress_timeout';
  if (/response_not_found/.test(m)) return 'response_not_found';
  if (/copy_button_missing/.test(m)) return 'copy_button_missing';
  if (/unverified_copy|copy_unverified/.test(m)) return 'copy_unverified';
  if (/task_marker_mismatch/.test(m)) return 'task_marker_mismatch';
  if (/empty_body/.test(m)) return 'empty_body';
  return 'extract_failed';
}

// 统一中英文正文/就绪观测脚本生成器：
// - 支持按 runMarker 绑定当前 user-query 之后的紧邻助手轮次；
// - 剥离按钮/思考状态/隐藏辅助节点及容器开头独立角色标签（如单独首行 "Gemini said"）；
// - 仅返回规范化 FNV-1a 短哈希与长度/块数，绝不回传正文原文；
// - 附带一条独立只读对照信号（altVisibleTextLen / altBlockCount）以识别选择器遗漏。
export function buildPollStateJs(runMarker = '') {
  const markerLiteral = JSON.stringify(String(runMarker || '').trim());
  return `(() => {
  const marker = ${markerLiteral};
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
    const cls = typeof el.className === 'string' ? el.className : '';
    if (/(?:^|\\s)(?:cdk-visually-hidden|visually-hidden|sr-only|skeleton|loading-shimmer|shimmer)(?:\\s|$)/i.test(cls)) return false;
    try {
      const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return false;
    } catch {}
    if (typeof el.getBoundingClientRect === 'function') {
      const r = el.getBoundingClientRect();
      if (r && r.width === 0 && r.height === 0 && el.children && el.children.length === 0) return false;
    }
    return true;
  };
  const hasVisibleBox = (b) => {
    if (!b || typeof b.getBoundingClientRect !== 'function') return true;
    const r = b.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const fnv1a = (str) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  };
  const isExcludedNode = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const tag = String(el.tagName || '').toLowerCase();
    if ([
      'button', 'nav', 'svg', 'mat-icon', 'script', 'style', 'noscript', 'avatar',
      'copy-button', 'model-thoughts', 'thinking-overlay', 'feedback-buttons', 'message-actions',
      'sensitive-memories-banner', 'freemium-rag-disclaimer', 'sources-list',
      'election-info-disclaimer', 'finance-info-disclaimer', 'permissions-reminder-banner',
    ].includes(tag)) return true;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return true;
    const role = el.getAttribute ? (el.getAttribute('role') || '') : '';
    if (/^(?:button|navigation|status|progressbar|img)$/i.test(role)) return true;
    const cls = typeof el.className === 'string' ? el.className : '';
    if (/(?:^|\\s)(?:cdk-visually-hidden|visually-hidden|sr-only|thought-container|thinking-indicator|model-thoughts|thinking-overlay|model-response-label-announcer|response-container-header|response-container-header-processing-state|response-container-footer|response-footer|hotline-card-live-region|response-header|speaker-label|avatar|action-buttons|skeleton|loading-shimmer|shimmer)(?:\\s|$)/i.test(cls)) return true;
    try {
      const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return true;
    } catch {}
    return false;
  };
  const stripLeadingRoleLabel = (txt) => {
    let s = String(txt || '').replace(/\\r\\n/g, '\\n').replace(/\\u00a0/g, ' ').trim();
    // 仅剥离容器开头单独的 UI 角色标签（如 "Gemini said" / "Gemini 说"），不动用户正文内部同名短语
    s = s.replace(/^(?:Gemini\\s+said|Gemini\\s*说|Assistant\\s+said)\\s*(?:\\n+|$)/i, '').trim();
    return s;
  };
  const collectEffectiveText = (root) => {
    if (!root) return { text: '', blockCount: 0 };
    const preferred = (typeof root.querySelector === 'function')
      ? root.querySelector('model-response-content')
      : null;
    const targetRoot = preferred || root;
    const chunks = [];
    const blockTags = new Set(['p', 'li', 'pre', 'table', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'mjx-container']);
    let blockCount = 0;
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const v = String(node.nodeValue || '').trim();
        if (v) chunks.push(v);
        return;
      }
      if (node.nodeType !== 1) return;
      if (isExcludedNode(node)) return;
      const tag = String(node.tagName || '').toLowerCase();
      const cls = typeof node.className === 'string' ? node.className : '';
      if (blockTags.has(tag) || /(?:^|\\s)katex(?:\\s|$)/.test(cls)) {
        const inner = String(node.textContent || '').trim();
        if (inner) blockCount += 1;
      }
      const children = node.childNodes || [];
      if (children.length === 0) {
        // 兼容轻量离线 vm mock：无 childNodes 时读取自身 textContent
        const direct = String(node.textContent || '').trim();
        if (direct) chunks.push(direct);
        return;
      }
      for (let i = 0; i < children.length; i++) walk(children[i]);
    };
    const rootChildren = targetRoot.childNodes || [];
    if (rootChildren.length > 0) {
      walk(targetRoot);
    } else {
      const raw = String(targetRoot.textContent || '').trim();
      if (raw) chunks.push(raw);
    }
    return {
      text: stripLeadingRoleLabel(chunks.join('\\n')),
      blockCount,
    };
  };
  // 独立第二路只读对照信号：不复用上述主正文块/排除选择器，但排除思考叠层
  const collectAltSignal = (root) => {
    if (!root) return { altVisibleTextLen: 0, altBlockCount: 0 };
    let altLen = 0;
    let altBlocks = 0;
    if (typeof root.querySelectorAll === 'function') {
      const nodes = root.querySelectorAll('.markdown, .model-response-text, message-content, article, code, math');
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (!isVisible(n)) continue;
        if (typeof n.closest === 'function' && n.closest('thinking-overlay, model-thoughts, .thought-container')) continue;
        const t = stripLeadingRoleLabel(n.innerText !== undefined ? n.innerText : (n.textContent || ''));
        if (t.length > altLen) altLen = t.length;
        if (t.length >= 4) altBlocks += 1;
      }
    }
    return { altVisibleTextLen: altLen, altBlockCount: altBlocks };
  };

  const stopBtn = [...document.querySelectorAll('button[aria-label*="Stop" i], button[aria-label*="停止"], button[data-test-id="stop-button"]')].find((b) => hasVisibleBox(b));
  const _mr = [...document.querySelectorAll('model-response')];
  const responses = _mr.length > 0 ? _mr : [...document.querySelectorAll('response-container, .response-container')];

  let targetResp = responses[responses.length - 1] || null;
  let turnMatched = false;
  if (marker) {
    const queries = [...document.querySelectorAll('user-query')];
    const qEl = queries.find((q) => String(q.innerText || q.textContent || '').includes(marker));
    if (qEl) {
      let next = qEl.nextElementSibling;
      while (next) {
        const tName = String(next.tagName || '').toLowerCase();
        if (tName === 'model-response' || tName === 'response-container' || (next.classList && next.classList.contains('response-container'))) {
          targetResp = next;
          turnMatched = true;
          break;
        }
        const nested = next.querySelector ? next.querySelector('model-response, response-container, .response-container') : null;
        if (nested) {
          targetResp = nested;
          turnMatched = true;
          break;
        }
        if (tName === 'user-query') break;
        next = next.nextElementSibling;
      }
      if (!turnMatched && responses.length > 0) {
        const lastIdx = responses.length - 1;
        const cand = responses[lastIdx];
        if (typeof qEl.compareDocumentPosition === 'function' && (qEl.compareDocumentPosition(cand) & 4)) {
          targetResp = cand;
          turnMatched = true;
        } else if (responses.length === 1 && queries.length === 1) {
          targetResp = cand;
          turnMatched = true;
        }
      }
    }
  }

  const rawBodyLen = targetResp ? String(targetResp.textContent || '').length : 0;
  const eff = collectEffectiveText(targetResp);
  const alt = collectAltSignal(targetResp);
  const normText = eff.text.replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim();
  const effectiveTextLen = normText.length;
  const effectiveTextHash = effectiveTextLen > 0 ? fnv1a(normText) : '';
  const hasEndMarker = Boolean(marker && effectiveTextLen > 0 && new RegExp('(?:^|\\n)\\s*AGY_END:\\s*' + marker.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&') + '\\s*(?:\\n\\s*GEMLATCH_DONE:\\s*[\\w-]+\\s*)?$', 'i').test(normText));

  const copyBtns = targetResp ? [...targetResp.querySelectorAll('button[aria-label*="Copy" i], button[aria-label*="复制"], button[data-test-id*="copy" i], copy-button button, button[mattooltip*="Copy" i], button[mattooltip*="复制"]')].filter((b) => {
    return hasVisibleBox(b) && !(b.closest && b.closest('pre, code-block, .code-block'));
  }) : [];

  const bodyTextAll = (document.body && (document.body.innerText || document.body.textContent)) ? String(document.body.innerText || document.body.textContent) : '';
  const rateLimited = /(?:too many requests|rate limit|try again later|请求过于频繁|达到使用上限|稍后再试)/i.test(bodyTextAll.slice(0, 1200));
  const pageError = /(?:something went wrong|unable to load|an error occurred|出现错误|出了点问题)/i.test(normText.slice(0, 200)) && copyBtns.length === 0 && !stopBtn && effectiveTextLen < 120;

  const pageUrl = location.origin + location.pathname;
  const responseShell = Boolean(targetResp);
  const shellOnly = responseShell && effectiveTextLen === 0;
  const thinkingEl = (targetResp && typeof targetResp.querySelector === 'function')
    ? targetResp.querySelector('thinking-overlay')
    : null;
  const thinkingActive = Boolean(thinkingEl && String(thinkingEl.textContent || '').trim().length > 0);
  return {
    ready: Boolean(!stopBtn && copyBtns.length > 0 && effectiveTextLen > 0),
    stopVisible: Boolean(stopBtn),
    thinkingActive,
    responseCount: responses.length,
    responseShell,
    shellOnly,
    turnMatched,
    copyBtnCount: copyBtns.length,
    bodyLen: effectiveTextLen,
    rawBodyLen,
    effectiveTextLen,
    effectiveTextHash,
    blockCount: eff.blockCount,
    altVisibleTextLen: alt.altVisibleTextLen,
    altBlockCount: alt.altBlockCount,
    hasEndMarker,
    rateLimited,
    pageError,
    pageUrl,
  };
})()`;
}

export const BUILD_POLL_STATE_JS = buildPollStateJs('');

// 受控剪贴板钩子提取脚本：不修改 OS 剪贴板，不激活窗口，结束后在 finally 还原描述符。
export const BUILD_CLIPBOARD_EXTRACT_JS = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const _mr = [...document.querySelectorAll('model-response')];
  const responses = _mr.length > 0 ? _mr : [...document.querySelectorAll('response-container, .response-container')];
  const lastResp = responses[responses.length - 1];
  if (!lastResp) return { ok: false, reason: 'response_not_found', copyBtnCount: 0, responseCount: 0 };

  let captured = '';
  let method = 'none';
  let foundBtn = false;
  const origClip = navigator.clipboard;
  const origWriteTextDesc = origClip ? Object.getOwnPropertyDescriptor(origClip, 'writeText') : undefined;
  const origWriteDesc = origClip ? Object.getOwnPropertyDescriptor(origClip, 'write') : undefined;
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
      'button[aria-label*="Copy" i], button[aria-label*="复制"], button[data-test-id*="copy" i], copy-button button, button[mattooltip*="Copy" i], button[mattooltip*="复制"]'
    )];
    const outerBtns = rawBtns.filter((b) => {
      const rect = b.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && !b.closest('pre, code-block, .code-block');
    });
    const btn = outerBtns.find((b) => /response|回答|回复/i.test(b.getAttribute('aria-label') || ''))
      || outerBtns[outerBtns.length - 1]
      || null;

    if (btn) {
      foundBtn = true;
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
    if (origClip) {
      try {
        if (origWriteTextDesc) Object.defineProperty(origClip, 'writeText', origWriteTextDesc);
        else delete origClip.writeText;
      } catch {}
      try {
        if (origWriteDesc) Object.defineProperty(origClip, 'write', origWriteDesc);
        else delete origClip.write;
      } catch {}
    }
  }

  return {
    page: location.origin + location.pathname,
    ok: Boolean(captured && captured.trim()),
    method,
    foundBtn,
    responseCount: responses.length,
    text: captured || '',
  };
})()`;

// Markdown 结构完整性检查：检测未闭合代码围栏、截断占位符与缺失章节/引用。
export function checkMarkdownIntegrity(body, { requiredSections = [], expectedRefs = [] } = {}) {
  const text = String(body || '');
  const missingSections = [];
  for (const sec of requiredSections || []) {
    if (sec && !text.includes(sec)) missingSections.push(sec);
  }
  const brokenRefs = [];
  for (const ref of expectedRefs || []) {
    if (ref && !text.includes(ref)) brokenRefs.push(ref);
  }
  const fenceMatches = text.match(/^\s*```/gm);
  const unclosedCodeFence = fenceMatches ? (fenceMatches.length % 2 !== 0) : false;
  const truncated = /\[summary truncated\]/i.test(text);
  return {
    ok: missingSections.length === 0 && brokenRefs.length === 0 && !unclosedCodeFence && !truncated,
    missing_sections: missingSections,
    broken_refs: brokenRefs,
    unclosed_code_fence: unclosedCodeFence,
    truncated,
  };
}

export function validateExtractedMarkdown(rawText, {
  runMarker = '',
  minChars = 1,
  requiredSections = [],
  expectedRefs = [],
} = {}) {
  const parsed = stripTrailingSentinels(rawText);
  if (runMarker && (!parsed.agyMarker || parsed.agyMarker.toLowerCase() !== String(runMarker).toLowerCase())) {
    return {
      ok: false,
      reason: 'task_marker_mismatch',
      chars: parsed.text.length,
      body: parsed.text,
      missing_sections: [],
      broken_refs: [],
      unclosed_code_fence: false,
    };
  }
  if (!parsed.text.trim()) {
    return {
      ok: false,
      reason: 'empty_body',
      chars: 0,
      body: '',
      missing_sections: [],
      broken_refs: [],
      unclosed_code_fence: false,
    };
  }
  const chars = parsed.text.trim().length;
  const integrity = checkMarkdownIntegrity(parsed.text, { requiredSections, expectedRefs });
  if (chars < (Number(minChars) || 1) || !integrity.ok) {
    return {
      ok: false,
      reason: 'incomplete_document',
      chars,
      body: parsed.text,
      missing_sections: integrity.missing_sections,
      broken_refs: integrity.broken_refs,
      unclosed_code_fence: integrity.unclosed_code_fence,
      truncated: integrity.truncated,
    };
  }
  return {
    ok: true,
    reason: 'ok',
    chars,
    body: parsed.text,
    missing_sections: [],
    broken_refs: [],
    unclosed_code_fence: false,
    truncated: false,
  };
}

// 仅在校验通过后原子替换正式成品，并保留旧成品 .bak 备份。
export function atomicPromoteFile(candidatePath, finalPath) {
  const src = path.resolve(candidatePath);
  const dst = path.resolve(finalPath);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const bakPath = `${dst}.bak`;
  if (fs.existsSync(dst)) {
    fs.copyFileSync(dst, bakPath);
  }
  fs.renameSync(src, dst);
  return { promoted: true, final_path: dst, backup_path: fs.existsSync(bakPath) ? bakPath : '' };
}
