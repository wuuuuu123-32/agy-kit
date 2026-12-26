// 真实 Gemini Windows App 受限 UIA 适配器（零外部依赖、零剪贴板、零 BringToFront）。
// 仅支持：只读探针 probe、空任务准备 prepareEmptyTask、固定格式接力触发句投递 deliverBoundTriggerOnce、
// 以及绑定会话后的固定字面量 "继续" 投递 createLocalContinueTransport。
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBoundSessionEvidence } from './relay-ui.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HELPER_PS1 = join(__dirname, 'relay-win-uia.ps1');
const TRIGGER_RE = /relay-dr_\d{8}_\d{6}_[a-f0-9]{6}\/brief(?:-resume-a\d+)?\.txt/;

export function isAllowedRelayTrigger(text) {
  return typeof text === 'string' && text.trim().length > 0 && text.trim().length <= 400 && TRIGGER_RE.test(text);
}

function runUiaHelper(args, extraEnv = {}, timeoutMs = 20000) {
  const r = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', HELPER_PS1,
    ...args,
  ], {
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
  });
  const lines = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  const last = lines[lines.length - 1] || '';
  try {
    return JSON.parse(last.replace(/^\uFEFF/, ''));
  } catch {
    return { ok: false, reason: 'uia_helper_protocol_error', exitCode: r.status ?? -1 };
  }
}

export function probeLiveGeminiWindow({
  job = '',
  round = '',
  binding = '',
  sessionMeta = null,
  prefs = null,
  observerHealthy = false,
  remainingConfirmed = false,
  prevDomDigest = '',
  allowRestore = false,
  silentStall = false,
  practical = false,
} = {}) {
  const args = ['-Action', 'probe'];
  if (job) args.push('-JobId', String(job));
  if (allowRestore) args.push('-AllowRestore');
  const raw = runUiaHelper(args, {}, 15000);
  const meta = sessionMeta && typeof sessionMeta === 'object' ? sessionMeta : null;
  const sameWindow = Boolean(
    raw?.ok &&
    meta?.windowId &&
    String(raw.windowId) === String(meta.windowId) &&
    (!meta.appInstance || String(raw.appInstance) === String(meta.appInstance))
  );
  const sameAccount = practical
    ? Boolean(raw?.ok && (!meta?.accountUiHash || !raw?.accountUiHash || String(raw.accountUiHash) === String(meta.accountUiHash)))
    : Boolean(
        raw?.ok &&
        meta?.accountUiHash &&
        raw.accountUiHash &&
        String(raw.accountUiHash) === String(meta.accountUiHash)
      );
  const sameConversation = practical
    ? Boolean(
        raw?.ok && (
          (meta?.conversationHash && raw.conversationHash && String(raw.conversationHash) === String(meta.conversationHash)) ||
          (!meta?.conversationHash && job && raw.hasJobIdInDom === true)
        )
      )
    : Boolean(
        raw?.ok &&
        meta?.conversationHash &&
        raw.conversationHash &&
        String(raw.conversationHash) === String(meta.conversationHash) &&
        (!job || raw.hasJobIdInDom === true)
      );
  const noNewMessages = prevDomDigest
    ? Boolean(raw?.ok && raw.domTextDigest && String(raw.domTextDigest) === String(prevDomDigest))
    : Boolean(raw?.ok);

  const expectedConversationId = meta?.conversationHash || (practical && job && raw?.hasJobIdInDom ? `dom:${job}` : '');
  const observedConversationId = sameConversation ? (raw.conversationHash || expectedConversationId) : '';
  const observedAccountId = sameAccount ? (raw?.accountUiHash || meta?.accountUiHash || '') : (raw?.accountUiHash || '');

  const evidence = parseBoundSessionEvidence(raw?.ok ? {
    accountId: observedAccountId,
    windowId: sameWindow ? raw.windowId : '',
    conversationId: observedConversationId,
    lastMessageText: raw.lastAssistantText || '',
    domTextDigest: raw.domTextDigest || '',
    draftText: raw.draftEmpty ? '' : (raw.editFound ? 'non_empty' : undefined),
    isGenerating: raw.isGenerating,
    newMessagesAfterDisconnect: !noNewMessages,
    unlocked: raw.unlocked,
    idleMs: raw.idleMs,
    foregroundHwnd: raw.foregroundHwnd,
  } : null, {
    job,
    round,
    binding,
    prefs,
    expectedAccount: meta?.accountUiHash || '',
    expectedWindow: meta?.windowId || '',
    expectedConversation: expectedConversationId,
    observerHealthy,
    remainingConfirmed,
    silentStall: Boolean(silentStall),
    ignoreUserIdle: practical,
    allowUnobservedAccount: practical,
  });
  return { raw, evidence, domTextDigest: raw?.domTextDigest || '' };
}

export function createLocalGeminiUiAdapter({ allowRestore = true, idleThresholdMs = 0 } = {}) {
  return {
    async prepareEmptyTask({ job, root, account }) {
      const args = ['-Action', 'prepare_empty', '-RootPath', String(root)];
      if (allowRestore) args.push('-AllowRestore');
      const res = runUiaHelper(args, {}, 30000);
      if (!res?.ok) {
        return {
          ok: false,
          reason: res?.reason || 'prepare_failed',
          focusTouched: Boolean(res?.focusTouched),
          mountedFolders: res?.mountedFolders || [],
        };
      }
      return {
        job,
        root,
        account,
        window: String(res.window || ''),
        pid: Number(res.pid) || 0,
        conversation: String(res.conversation || ''),
        appInstance: String(res.appInstance || ''),
        accountUiHash: String(res.accountUiHash || ''),
        rootChip: String(res.rootChip || ''),
        empty: res.empty === true,
        draftEmpty: res.draftEmpty === true,
        notGenerating: res.notGenerating === true,
        noPendingPermission: res.noPendingPermission === true,
        unlocked: res.unlocked === true,
        userIdle: idleThresholdMs <= 0 ? true : (Number(res.idleMs) >= idleThresholdMs),
        focusTouched: Boolean(res.focusTouched),
      };
    },
    async recheck(pre) {
      if (!pre?.window || !pre?.pid) return false;
      const cur = runUiaHelper(['-Action', 'probe'], {}, 15000);
      if (!cur?.ok || cur.minimized) return false;
      if (String(cur.windowId) !== String(pre.window) || Number(cur.pid) !== Number(pre.pid)) return false;
      if (cur.isGenerating || cur.hasPendingPermission || !cur.draftEmpty) return false;
      if (pre.rootChip && !(cur.mountedFolders || []).includes(pre.rootChip)) return false;
      return true;
    },
    async deliverBoundTriggerOnce({ job, pre, binding, trigger }) {
      if (!isAllowedRelayTrigger(trigger)) {
        throw new Error('invalid_trigger_format');
      }
      const b64 = Buffer.from(String(trigger).trim(), 'utf8').toString('base64');
      const res = runUiaHelper([
        '-Action', 'deliver_trigger',
        '-WindowId', String(pre.window),
        '-ExpectedPid', String(pre.pid || 0),
        '-RootChip', String(pre.rootChip || ''),
      ], { AGY_RELAY_TRIGGER_B64: b64 }, 30000);
      return {
        confirmedJob: res?.confirmedNewTurn ? job : '',
        binding,
        newTurn: res?.confirmedNewTurn === true,
        reason: res?.reason || 'unknown',
        focusTouched: Boolean(res?.focusTouched),
        beforeForeground: res?.beforeForeground ?? null,
        afterForeground: res?.afterForeground ?? null,
        sessionMeta: res?.sessionMeta || null,
      };
    },
  };
}

export function createLocalContinueTransport({ sessionMeta, job = '', allowRestore = true, practical = true } = {}) {
  const meta = sessionMeta && typeof sessionMeta === 'object' ? sessionMeta : {};
  return {
    async confirmStillSafe() {
      if (!meta.windowId || (!meta.conversationHash && !(practical && job))) return false;
      const args = ['-Action', 'probe'];
      if (job) args.push('-JobId', String(job));
      if (allowRestore) args.push('-AllowRestore');
      const cur = runUiaHelper(args, {}, 15000);
      if (!cur?.ok || cur.minimized || !cur.unlocked) return false;
      if (String(cur.windowId) !== String(meta.windowId)) return false;
      if (meta.pid && Number(cur.pid) !== Number(meta.pid)) return false;
      if (meta.conversationHash) {
        if (String(cur.conversationHash) !== String(meta.conversationHash)) return false;
        if (!practical && job && cur.hasJobIdInDom !== true) return false;
      } else if (!job || cur.hasJobIdInDom !== true) {
        return false;
      }
      if (practical) {
        if (meta.accountUiHash && cur.accountUiHash && String(cur.accountUiHash) !== String(meta.accountUiHash)) return false;
      } else if (meta.accountUiHash && String(cur.accountUiHash) !== String(meta.accountUiHash)) {
        return false;
      }
      if (meta.rootChip && !(cur.mountedFolders || []).includes(meta.rootChip)) return false;
      if (cur.isGenerating || cur.hasPendingPermission || !cur.draftEmpty) return false;
      return true;
    },
    async sendLiteralOnce(literal) {
      if (literal !== '继续') {
        throw new Error('forbidden_literal_rejected');
      }
      const args = [
        '-Action', 'deliver_continue',
        '-WindowId', String(meta.windowId || ''),
        '-ExpectedPid', String(meta.pid || 0),
        '-ExpectedConversationHash', String(meta.conversationHash || ''),
        '-ExpectedAccountUiHash', String(meta.accountUiHash || ''),
        '-RootChip', String(meta.rootChip || ''),
        '-JobId', String(job || ''),
      ];
      if (allowRestore) args.push('-AllowRestore');
      const res = runUiaHelper(args, {}, 25000);
      return {
        confirmedNewTurn: res?.confirmedNewTurn === true,
        focusTouched: Boolean(res?.focusTouched),
        beforeForeground: res?.beforeForeground ?? null,
        afterForeground: res?.afterForeground ?? null,
        reason: res?.reason || 'unknown',
      };
    },
  };
}
