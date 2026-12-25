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
  if (/chat_url_mismatch|unverified_page/.test(m)) return 'chat_url_mismatch';
  if (/still_generating/.test(m)) return 'still_generating';
  if (/no_progress_timeout/.test(m)) return 'no_progress_timeout';
  if (/response_not_found/.test(m)) return 'response_not_found';
  if (/copy_button_missing/.test(m)) return 'copy_button_missing';
  if (/unverified_copy|copy_unverified/.test(m)) return 'copy_unverified';
  if (/task_marker_mismatch/.test(m)) return 'task_marker_mismatch';
  if (/empty_body/.test(m)) return 'empty_body';
  return 'extract_failed';
}

// 统一中英文就绪信号探测脚本：排除代码块内复制按钮，返回结构化信号。
export const BUILD_POLL_STATE_JS = `(() => {
  const stopBtn = [...document.querySelectorAll('button[aria-label*="Stop" i], button[aria-label*="停止"], button[data-test-id="stop-button"]')].find((b) => {
    const r = b.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  const _mr = [...document.querySelectorAll('model-response')];
  const responses = _mr.length > 0 ? _mr : [...document.querySelectorAll('response-container, .response-container')];
  const lastResp = responses[responses.length - 1];
  const copyBtns = lastResp ? [...lastResp.querySelectorAll('button[aria-label*="Copy" i], button[aria-label*="复制"], button[data-test-id*="copy" i], copy-button button, button[mattooltip*="Copy" i], button[mattooltip*="复制"]')].filter((b) => {
    const r = b.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && !b.closest('pre, code-block, .code-block');
  }) : [];
  const bodyLen = lastResp ? (lastResp.textContent || '').length : 0;
  const pageUrl = location.origin + location.pathname;
  return {
    ready: Boolean(!stopBtn && copyBtns.length > 0),
    stopVisible: Boolean(stopBtn),
    responseCount: responses.length,
    copyBtnCount: copyBtns.length,
    bodyLen,
    pageUrl,
  };
})()`;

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
