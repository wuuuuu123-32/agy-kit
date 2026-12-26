// M3 受限桌面 UI 适配器（零外部依赖、自包含、严禁 import plugins/、严禁暴露任意打字接口）。
// 默认只判不发（影子模式）；仅在显式 liveUiAllowed === true 且全部安全门控通过时，
// 通过 relay-policy.mjs continueOnce 发送固定字面量 "继续"。
import {join} from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { continueOnce, eligible, PRACTICAL_CONTINUE_POLICY } from './relay-policy.mjs';

export { PRACTICAL_CONTINUE_POLICY };

const ALLOWED_LITERAL = '继续';
const EXPLICIT_DISCONNECT_RE = /(?:连接已中断|连接中断|网络已断开|网络连接已断开|生成已中断|回答已中断|出现错误|出了点问题|请求超时|连接失败|无法连接|已停止生成|retry_button_visible|Something went wrong|Connection lost|Network error|Request timed out|Interrupted|stopped generating|Unable to connect)/i;

/**
 * 纯只读会话观测解析器：严格把「权限开关」与「真实窗口/会话观测」解耦。
 * 任何未观测字段一律 fail-closed 为 false，绝不把权限允许当作窗口已识别。
 */
export function parseBoundSessionEvidence(rawSnapshot, {
  job = '',
  round = '',
  binding = '',
  prefs = null,
  expectedAccount = '',
  expectedWindow = '',
  expectedConversation = '',
  observerHealthy = false,
  remainingConfirmed = false,
  idleThresholdMs = 5000,
  silentStall = false,
  ignoreUserIdle = false,
  allowUnobservedAccount = false,
  now = Date.now(),
} = {}) {
  const snap = rawSnapshot && typeof rawSnapshot === 'object' ? rawSnapshot : null;
  const lastMsg = typeof snap?.lastMessageText === 'string' ? snap.lastMessageText.trim() : '';
  const explicitDisconnect = Boolean(lastMsg && EXPLICIT_DISCONNECT_RE.test(lastMsg));
  const messageDigest = explicitDisconnect
    ? createHash('sha256').update(JSON.stringify([snap?.conversationId || '', lastMsg])).digest('hex')
    : '';
  const domTextDigest = typeof snap?.domTextDigest === 'string' ? snap.domTextDigest.trim() : '';
  const sameAccount = allowUnobservedAccount
    ? (!expectedAccount || !snap?.accountId || String(snap.accountId) === String(expectedAccount))
    : Boolean(expectedAccount && snap?.accountId && String(snap.accountId) === String(expectedAccount));
  const sameWindow = Boolean(expectedWindow && snap?.windowId && String(snap.windowId) === String(expectedWindow));
  const sameConversation = Boolean(expectedConversation && snap?.conversationId && String(snap.conversationId) === String(expectedConversation));
  const draftEmpty = snap?.draftText !== undefined ? String(snap.draftText).trim() === '' : false;
  const notGenerating = snap?.isGenerating === false;
  const noNewMessages = snap?.newMessagesAfterDisconnect === false;
  const unlocked = snap?.unlocked === true;
  const userIdle = ignoreUserIdle ? true : (Number.isFinite(snap?.idleMs) && snap.idleMs >= idleThresholdMs);
  const quietOff = Boolean(prefs && prefs.quietOn === false && prefs.noFocus === false && prefs.noPopup === false);
  const auto = Boolean(prefs && prefs.autoAllowed === true);
  const focusAllowed = Boolean(prefs && prefs.noFocus === false && prefs.noPopup === false);

  return {
    job,
    round,
    binding,
    at: now,
    messageDigest,
    domTextDigest,
    foregroundHwnd: Number(snap?.foregroundHwnd) || 0,
    auto,
    focusAllowed,
    unlocked,
    userIdle,
    sameAccount,
    sameWindow,
    sameConversation,
    explicitDisconnect,
    silentStall: Boolean(silentStall),
    draftEmpty,
    noNewMessages,
    notGenerating,
    remainingConfirmed: Boolean(remainingConfirmed),
    quietOff,
    observerHealthy: Boolean(observerHealthy),
  };
}

const ELIGIBLE_FLAGS = Object.freeze([
  'auto',
  'focusAllowed',
  'unlocked',
  'userIdle',
  'sameAccount',
  'sameWindow',
  'sameConversation',
  'explicitDisconnect',
  'draftEmpty',
  'noNewMessages',
  'notGenerating',
  'remainingConfirmed',
  'quietOff',
  'observerHealthy',
]);

/**
 * 只读读取本地可信免打扰偏好（缺失/异常一律 fail-closed 视为静默/不允许前台）。
 */
export function readTrustedPreferences({ workDbPath = '', env = process.env, overrides = null } = {}) {
  const result = {
    quietOn: false,
    noFocus: false,
    noPopup: false,
    autoAllowed: false,
    source: 'default_fail_closed',
  };
  if (env?.AGY_UI_QUIET === '1' || env?.AGY_NO_FOCUS === '1' || env?.AGY_NO_POPUP === '1') {
    result.quietOn = true;
    result.noFocus = env?.AGY_NO_FOCUS === '1' || env?.AGY_UI_QUIET === '1';
    result.noPopup = env?.AGY_NO_POPUP === '1' || env?.AGY_UI_QUIET === '1';
    result.source = 'env';
    return result;
  }
  // Match scripts/work/db.mjs even when the caller has no AGY_WORK_DB override.
  const home = env?.AGY_WORK_HOME || (env?.LOCALAPPDATA && join(env.LOCALAPPDATA,'agy-kit','work'));
  workDbPath ||= env?.AGY_WORK_DB || (home && join(home,'state.sqlite'));
  if (workDbPath && fs.existsSync(workDbPath)) {
    let db = null;
    try {
      db = new DatabaseSync(workDbPath, { readOnly: true, timeout: 1000 });
      const now = Date.now();
      const rows = db.prepare(
        "SELECT pref_key, typed_value_json, expires_at FROM preferences WHERE enabled = 1 AND pref_key IN ('ui.noFocus','ui.noPopup')"
      ).all();
      for (const r of rows) {
        if (r.expires_at !== null && r.expires_at !== undefined && Number(r.expires_at) <= now) continue;
        let val = false;
        try { val = Boolean(JSON.parse(r.typed_value_json)); } catch {}
        if (r.pref_key === 'ui.noFocus' && val) result.noFocus = true;
        if (r.pref_key === 'ui.noPopup' && val) result.noPopup = true;
      }
      result.quietOn = result.noFocus || result.noPopup;
      result.source = 'work_db';
    } catch {
      result.quietOn = true;
      result.noFocus = true;
      result.noPopup = true;
      result.source = 'work_db_error_fail_closed';
      return result;
    } finally {
      try { db?.close(); } catch {}
    }
  }
  if (overrides && typeof overrides === 'object') {
    if (overrides.noFocus === true) result.noFocus = true;
    if (overrides.noPopup === true) result.noPopup = true;
    if (overrides.quietOn === true) result.quietOn = true;
    if (overrides.autoAllowed === true && !result.quietOn && !result.noFocus && !result.noPopup) {
      result.autoAllowed = true;
    }
    if (result.quietOn || result.noFocus || result.noPopup) {
      result.autoAllowed = false;
    }
    result.source = `${result.source}+override`;
  }
  return result;
}

/**
 * 仅允许补充来自可信宿主的 binding 与 allowProbe；严禁覆盖 job / owner / rev / intent / stop。
 */
export function bindTrustedContext(state, trustedHost = {}) {
  if (!state || typeof state !== 'object') return null;
  const prefs = trustedHost.prefs || readTrustedPreferences(trustedHost);
  const binding = typeof trustedHost.binding === 'string' && trustedHost.binding.trim()
    ? trustedHost.binding.trim()
    : (state.binding || null);
  const allowProbe = Boolean(
    trustedHost.allowProbe !== false &&
    binding &&
    !prefs.quietOn &&
    !prefs.noFocus &&
    !prefs.noPopup &&
    prefs.autoAllowed === true &&
    !state.stop
  );
  return {
    ...state,
    // 明确锁死受保护核心字段不被宿主覆盖
    job: state.job,
    owner: state.owner,
    rev: state.rev,
    round: state.round,
    intent: state.intent,
    stop: state.stop,
    binding,
    allowProbe,
    _prefs: prefs,
  };
}

/**
 * 默认只读 Windows 窗口/锁屏/空闲探测（绝不调用 BringToFront 或 SetForegroundWindow）。
 * 可通过 probeImpl 注入离线模拟实现。
 */
export async function probeBoundSession(binding, { probeImpl = null, snapshotReader = null, job = '', round = '', idleThresholdMs = 5000, prefs = null, expectedAccount = '', expectedWindow = '', expectedConversation = '', observerHealthy = false, remainingConfirmed = false } = {}) {
  if (typeof probeImpl === 'function') {
    return await probeImpl({ binding, job, round });
  }
  const now = Date.now();
  if (typeof snapshotReader === 'function') {
    const raw = await snapshotReader({ binding, job, round });
    return parseBoundSessionEvidence(raw, {
      job, round, binding, prefs, expectedAccount, expectedWindow, expectedConversation,
      observerHealthy, remainingConfirmed, idleThresholdMs, now,
    });
  }
  // 真实 Windows 只读探测：检查锁屏（OpenInputDesktop）、空闲时长（GetLastInputInfo）、前台 HWND
  const ps = `
    $ErrorActionPreference = 'Stop'
    Add-Type -TypeDefinition @'
      using System;
      using System.Runtime.InteropServices;
      public static class RelayReadOnlyProbe {
        [StructLayout(LayoutKind.Sequential)]
        public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
        [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
        [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr hDesktop);
      }
'@
    $lii = New-Object RelayReadOnlyProbe+LASTINPUTINFO
    $lii.cbSize = [Runtime.InteropServices.Marshal]::SizeOf($lii)
    $okIdle = [RelayReadOnlyProbe]::GetLastInputInfo([ref]$lii)
    $idleMs = if ($okIdle) { [Environment]::TickCount - $lii.dwTime } else { -1 }
    $hDesk = [RelayReadOnlyProbe]::OpenInputDesktop(0, $false, 0x0001)
    $unlocked = ($hDesk -ne [IntPtr]::Zero)
    if ($unlocked) { [void][RelayReadOnlyProbe]::CloseDesktop($hDesk) }
    $fg = [RelayReadOnlyProbe]::GetForegroundWindow().ToInt64()
    @{ unlocked = $unlocked; idleMs = $idleMs; foregroundHwnd = $fg } | ConvertTo-Json -Compress
  `;
  let unlocked = false;
  let userIdle = false;
  let foregroundHwnd = 0;
  try {
    const encoded = Buffer.from(ps, 'utf16le').toString('base64');
    const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
    const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    if (r.status === 0 && r.stdout.trim()) {
      const info = JSON.parse(r.stdout.trim());
      unlocked = Boolean(info.unlocked);
      userIdle = Number.isFinite(info.idleMs) && info.idleMs >= idleThresholdMs;
      foregroundHwnd = Number(info.foregroundHwnd) || 0;
    }
  } catch {}

  // 默认真机未接入 App 对话 UIA 解析时，所有会话身份项严格 fail-closed 为 false，绝不盲发。
  return {
    job,
    round,
    binding,
    at: now,
    messageDigest: '',
    foregroundHwnd,
    auto: false,
    focusAllowed: false,
    unlocked,
    userIdle,
    sameAccount: false,
    sameWindow: false,
    sameConversation: false,
    explicitDisconnect: false,
    draftEmpty: false,
    noNewMessages: false,
    notGenerating: false,
    remainingConfirmed: false,
    quietOff: false,
    observerHealthy: false,
  };
}

function collectFailedGates(s, e, now, policy = null) {
  const practical = policy?.practical === true;
  const failed = [];
  if (!e || typeof e !== 'object') return ['missing_evidence'];
  if (e.job !== s.job) failed.push('job_mismatch');
  if (e.round !== s.round) failed.push('round_mismatch');
  if (e.binding !== s.binding) failed.push('binding_mismatch');
  const digest = practical ? (e.messageDigest || e.domTextDigest || '') : (e.messageDigest || '');
  if (!digest) failed.push('missing_message_digest');
  if (!Number.isFinite(e.at) || e.at > now || now - e.at > 10000) failed.push('stale_evidence');
  for (const k of ELIGIBLE_FLAGS) {
    if (practical && k === 'userIdle' && policy.ignoreUserIdle !== false) continue;
    if (practical && k === 'explicitDisconnect') {
      if (e.explicitDisconnect !== true && !(policy.allowSilentStall === true && e.silentStall === true)) {
        failed.push('disconnect_or_silent_stall');
      }
      continue;
    }
    if (e[k] !== true) failed.push(k);
  }
  return failed;
}

/**
 * M3-01 默认影子模式：只判不发。绝不调用 reserve、绝不触碰窗口/焦点/剪贴板。
 */
export async function evaluateShadowContinue({
  journal,
  trustedHost = {},
  probe = null,
  delay = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  policy = null,
} = {}) {
  const practical = policy?.practical === true;
  const waitMs = practical ? Math.max(500, Number(policy.doubleCheckMs) || 2000) : 5000;
  const s = bindTrustedContext(journal.read(), trustedHost);
  if (!s) return { decision: 'hold', mode: 'shadow', uiTouched: false, probeCalls: 0, failedGates: ['no_state'] };
  if (!s.allowProbe) {
    return { decision: 'hold', mode: 'shadow', uiTouched: false, probeCalls: 0, failedGates: ['probe_disallowed_or_quiet'] };
  }
  let probeCalls = 0;
  const doProbe = async () => {
    probeCalls += 1;
    return await probeBoundSession(s.binding, { probeImpl: probe, job: s.job, round: s.round });
  };
  const a = await doProbe();
  const dA = practical ? (a?.messageDigest || a?.domTextDigest || '') : (a?.messageDigest || '');
  const nowA = now();
  if (!eligible(s, a, nowA, policy) || !dA) {
    return {
      decision: 'hold',
      mode: 'shadow',
      uiTouched: false,
      probeCalls,
      failedGates: collectFailedGates(s, a, nowA, policy),
    };
  }
  await delay(waitMs);
  const t = bindTrustedContext(journal.read(), trustedHost);
  if (!t || !t.allowProbe || t.stop || t.job !== s.job || t.binding !== s.binding || t.round !== s.round || t.progress !== s.progress || (practical && t.ok !== s.ok)) {
    return { decision: 'hold', mode: 'shadow', uiTouched: false, probeCalls, failedGates: ['state_changed_during_wait'] };
  }
  const b = await doProbe();
  const dB = practical ? (b?.messageDigest || b?.domTextDigest || '') : (b?.messageDigest || '');
  const nowB = now();
  if (!eligible(t, b, nowB, policy) || b.at - a.at < waitMs || !dB || dB !== dA || b.binding !== a.binding) {
    const gates = collectFailedGates(t, b, nowB, policy);
    if (b.at - a.at < waitMs) gates.push('interval_too_short');
    if (dB !== dA) gates.push('message_drift');
    return { decision: 'hold', mode: 'shadow', uiTouched: false, probeCalls, failedGates: gates };
  }
  return {
    decision: 'would_continue',
    mode: 'shadow',
    uiTouched: false,
    probeCalls,
    failedGates: [],
    job: s.job,
    round: s.round,
    literal: ALLOWED_LITERAL,
  };
}

/**
 * M3-02 受限一次性续跑：liveUiAllowed !== true 时强制退回影子判定，绝不发送。
 * 可选 serialGate 用于与观察者心跳串行调度，防止心跳并发改变 rev。
 */
export async function executeRestrictedContinue({
  journal,
  owner,
  trustedHost = {},
  probe = null,
  transport = null,
  delay = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  liveUiAllowed = false,
  serialGate = null,
  policy = null,
} = {}) {
  const run = async () => {
    if (liveUiAllowed !== true) {
      const shadow = await evaluateShadowContinue({ journal, trustedHost, probe, delay, now, policy });
      return { ...shadow, result: 'shadow_only', sent: false };
    }
    if (!transport || typeof transport.sendLiteralOnce !== 'function') {
      return { decision: 'hold', result: 'missing_transport', sent: false, uiTouched: false };
    }

    let sendAudit = { attempted: false, beforeForeground: null, afterForeground: null, focusTouched: false };
    const result = await continueOnce({
      now,
      delay,
      policy,
      read: () => bindTrustedContext(journal.read(), trustedHost),
      probe: () => {
        const s = bindTrustedContext(journal.read(), trustedHost);
        return probeBoundSession(s?.binding || '', { probeImpl: probe, job: s?.job || '', round: s?.round || '' });
      },
      reserve: (state) => journal.reserve(
        owner,
        state,
        policy?.practical ? { practical: true, maxContinues: policy.maxContinues } : undefined
      ),
      recheck: async (ticket, evidence) => {
        if (!journal.current(owner, ticket)) return false;
        const latest = bindTrustedContext(journal.read(), trustedHost);
        if (!latest || !latest.allowProbe || latest.stop) return false;
        if (typeof transport.confirmStillSafe === 'function') {
          return Boolean(await transport.confirmStillSafe(evidence, ticket));
        }
        return true;
      },
      deliver: async (literal, ticket) => {
        // 硬红线：唯一允许文本为固定“继续”，严禁任意打字
        if (literal !== ALLOWED_LITERAL) {
          throw new Error('forbidden_literal_rejected');
        }
        if (!journal.current(owner, ticket)) return false;
        const latest = bindTrustedContext(journal.read(), trustedHost);
        if (!latest || !latest.allowProbe || latest.stop) return false;
        sendAudit.attempted = true;
        const outcome = await transport.sendLiteralOnce(ALLOWED_LITERAL, ticket);
        sendAudit.beforeForeground = outcome?.beforeForeground ?? null;
        sendAudit.afterForeground = outcome?.afterForeground ?? null;
        sendAudit.focusTouched = Boolean(
          outcome?.focusTouched ||
          outcome?.usedBringToFront ||
          (outcome?.beforeForeground !== null && outcome?.afterForeground !== null && outcome.beforeForeground !== outcome.afterForeground)
        );
        // 仅明确观察到新回合启动或新文件进展才返回 true；单纯投递按键不算确认
        return outcome?.confirmedNewTurn === true || outcome?.confirmedProgress === true;
      },
      finish: (ticket, outcome) => journal.finish(owner, ticket, outcome),
    });

    return {
      mode: 'live_restricted',
      result,
      sent: sendAudit.attempted,
      uiTouched: sendAudit.attempted,
      focusTouched: sendAudit.focusTouched,
      beforeForeground: sendAudit.beforeForeground,
      afterForeground: sendAudit.afterForeground,
    };
  };

  if (serialGate && typeof serialGate.runExclusive === 'function') {
    return await serialGate.runExclusive(run);
  }
  return await run();
}

export function createSerialGate() {
  let chain = Promise.resolve();
  return {
    runExclusive(fn) {
      const next = chain.then(fn, fn);
      chain = next.then(() => {}, () => {});
      return next;
    },
  };
}
