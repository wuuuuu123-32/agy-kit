// 确定性受限 One-Shot 提交与等待适配器（零外部依赖、默认 fail-closed）。
// 仅在显式 liveUiAllowed === true 且本地可信代码注入 ui 适配器时执行一次受绑定触发；
// 免打扰/偏好缺失/旧单复用/状态漂移/异常均禁止发送，未知投递永久冻结。
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readTrustedPreferences } from './relay-ui.mjs';

export function buildBindingDigest(job, scopeKey, pre) {
  return createHash('sha256')
    .update(JSON.stringify([job, scopeKey, pre.window, pre.conversation, pre.appInstance]))
    .digest('hex');
}

export function checkFirstSendIntent(jobsDir, job) {
  return existsSync(join(jobsDir, `${job}.first-send.intent`));
}

const hold = (job, state, extra = {}) => ({
  ok: false,
  job: job || null,
  state,
  neverRedispatch: true,
  ...extra,
});

function policyAllowsUi(p) {
  return (
    p?.automatic === true &&
    p.quiet === false &&
    p.noFocus === false &&
    p.noPopup === false &&
    p.stop === false
  );
}

function defaultPolicyReader(opts = {}) {
  const prefs = readTrustedPreferences(opts);
  return {
    automatic: prefs.autoAllowed === true,
    quiet: prefs.quietOn === true,
    noFocus: prefs.noFocus === true,
    noPopup: prefs.noPopup === true,
    stop: false,
  };
}

export function createDryRunAdapter(overrides = {}) {
  return {
    async prepareEmptyTask({ job, root, account }) {
      return {
        job,
        root,
        account,
        window: 'dry-win',
        conversation: 'dry-conv',
        appInstance: 'dry-app',
        empty: true,
        userIdle: true,
        unlocked: true,
        draftEmpty: true,
        notGenerating: true,
        noPendingPermission: true,
        ...overrides.pre,
      };
    },
    async recheck() {
      return overrides.recheck !== false;
    },
    async deliverBoundTriggerOnce() {
      throw new Error('dry_run_cannot_deliver');
    },
  };
}

/**
 * host 须为已加载的 relay-host.mjs 模块；ui 与 policy 由本地可信调用方注入，
 * 严禁由模型文本或外部规格文件动态传入传输实现。
 */
export async function submitAndWait({
  host,
  sc,
  spec,
  ui = null,
  policy = null,
  timeout = 1800000,
  liveUiAllowed = false,
  workDbPath = '',
} = {}) {
  const p = await host.plan(sc, spec);
  const job = p.job;
  if (!p.ok || p.reused || !p.managed || !p.trigger) {
    return hold(job, p.state || 'check_job');
  }
  const readPolicy = typeof policy === 'function'
    ? policy
    : () => defaultPolicyReader({ workDbPath });
  // 默认 fail-closed：免打扰或未显式开启 liveUiAllowed 时 0 UI 触碰，退回人工触发。
  if (liveUiAllowed !== true || !policyAllowsUi(await readPolicy()) || !ui) {
    return hold(job, 'manual', { trigger: p.trigger, uiTouched: false });
  }
  const current = () => {
    const s = host.status(sc, job);
    return s.managed && s.state === 'await_trigger' && !s.sent && !s.intent && !s.files;
  };
  if (!current()) return hold(job, 'state_changed', { uiTouched: false });

  const audit = await ui.startAudit?.(sc,job);
  let receipt;
  try {
    if (audit && !audit.target) return receipt=hold(job,'window_unobservable');
    try {
      receipt = await dispatch();
    } finally {
      await ui.returnWindow?.();
    }
    if (!receipt) receipt=await host.waitResult(sc, job, timeout);
    return receipt;
  } finally {
    if (audit) {
      const summary = await audit.stop().catch(()=>null);
      if (receipt) receipt.windowAudit=summary;
    }
  }

  async function dispatch() {
    if (!current() || !policyAllowsUi(await readPolicy())) return hold(job,'state_changed');
    const pre = await ui.prepareEmptyTask({ job, root: sc.root, account: sc.account });
    if (
      !pre ||
      pre.account !== sc.account ||
      pre.root !== sc.root ||
      !pre.window ||
      !pre.conversation ||
      !pre.appInstance ||
      pre.empty !== true ||
      pre.userIdle !== true ||
      pre.unlocked !== true ||
      pre.draftEmpty !== true ||
      pre.notGenerating !== true ||
      pre.noPendingPermission !== true
    ) {
      return hold(job, 'unsafe_window');
    }

    const binding = buildBindingDigest(job, sc.key, pre);
    const intent = join(sc.jobs, `${job}.first-send.intent`);
    let fd;
    try {
      fd = openSync(intent, 'wx', 0o600);
    } catch {
      return hold(job, 'intent_unavailable');
    }
    try {
      writeFileSync(fd, JSON.stringify({ job, binding, at: Date.now() }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }

    // 一旦预留 intent，后续任何异常/中断均冻结为未决，严禁重发。
    try {
      if (!policyAllowsUi(await readPolicy()) || !current() || (await ui.recheck(pre)) !== true) {
        return hold(job, 'reserved_hold');
      }
      const reply = await ui.deliverBoundTriggerOnce({ job, pre, binding, trigger: p.trigger });
      if (reply?.confirmedJob !== job || reply?.binding !== binding || reply?.newTurn !== true) {
        return hold(job, 'send_unknown');
      }
      if (reply.sessionMeta && typeof reply.sessionMeta === 'object') {
        host.control(sc, job, 'sent', binding, reply.sessionMeta);
      } else {
        host.control(sc, job, 'sent', binding);
      }
    } catch {
      return hold(job, 'send_unknown');
    }
  }
}
