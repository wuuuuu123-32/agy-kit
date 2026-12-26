import {
  ACTIVE_JOB_STATES,
  BRIDGE_VERSION,
  DEFAULTS,
  EFFORT_VALUES,
  INTENTS,
  PURPOSES,
  REVIEW_MODES,
  ROUTES,
} from './constants.mjs';
import {
  BridgeError,
  CODES,
  fail,
  ok,
  shortId,
  toFailureResponse,
} from './errors.mjs';
import { randomToken } from './crypto.mjs';
import {
  buildAutoThreadName,
  canonicalizeWorkspace,
  deriveConciseTopicTitle,
  normalizeTopicKey,
} from './evidence.mjs';
import {
  deleteBinding,
  deletePreferenceRow,
  getBinding,
  getCandidate,
  getJob,
  getTopic,
  invalidateAccountEphemeralState,
  listDerivedTopics,
  listTopicsForWorkspace,
  openStore,
  resolveEffectivePreferences,
  setBinding,
  setPreferenceRow,
  updateTopic,
} from './store.mjs';
import {
  createConnectedClient,
  getLocalRuntimeStatus,
  resolveRuntimeCandidate,
  runProbe,
} from './runtime.mjs';
import { listRemoteHistoryCandidates } from './routing.mjs';
import {
  cancelJob,
  formatJobSummary,
  reconcileAndReadResult,
  submitConsult,
  waitForJob,
} from './jobs.mjs';
import { queryCodexQuota } from './quota.mjs';

const EPHEMERAL_SESSION_KEY = randomToken('sess', 8);

function resolveSessionKey(args) {
  if (typeof args?.sessionKey === 'string' && args.sessionKey.trim()) {
    return args.sessionKey.trim();
  }
  if (process.env.ANTIGRAVITY_CONVERSATION_ID && process.env.ANTIGRAVITY_CONVERSATION_ID.trim()) {
    return process.env.ANTIGRAVITY_CONVERSATION_ID.trim();
  }
  return EPHEMERAL_SESSION_KEY;
}

function rejectUnknownKeys(args, allowed) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new BridgeError(CODES.INVALID_INPUT, '参数必须是 JSON 对象');
  }
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      throw new BridgeError(CODES.INVALID_INPUT, `不支持的未知字段: ${key}`);
    }
  }
}

export const CODEX_TOOL_DEFINITIONS = [
  {
    name: 'codex_status',
    description: '检查官方 Codex ChatGPT 桥接状态、版本、只读隔离策略、偏好与阻断项。scope=local 不启动 Codex；scope=quota 仅在显式要求时只读查询额度（零 thread/turn）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scope: { type: 'string', enum: ['local', 'probe', 'quota'], description: 'local 仅查本地元数据，probe 启动隔离实例探测能力，quota 显式只读查询额度' },
        workspace: { type: 'string', description: '可选授权工作区路径' },
        topicId: { type: 'string', description: '可选议题 ID' },
        useCache: { type: 'boolean', description: 'quota 模式是否允许使用 60 秒内且未过重置时刻的同账号进程内缓存' },
      },
    },
  },
  {
    name: 'codex_threads',
    description: '按当前账号查询、绑定、解绑项目历史对话候选，查询本地可复用议题（topics）或重命名桥接议题（rename）。绝不修改个人对话。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'workspace'],
      properties: {
        action: { type: 'string', enum: ['list', 'bind', 'unbind', 'topics', 'rename', 'archive_preview', 'archive_tests'] },
        workspace: { type: 'string' },
        topicId: { type: 'string' },
        topicTitle: { type: 'string', description: 'rename 时的新议题标题（仅重命名桥接拥有的议题）' },
        query: { type: 'string' },
        candidateRef: { type: 'string' },
        testRunId: { type: 'string', description: '可选自测批次 ID' },
        confirmAutoArchive: { type: 'boolean', description: '显式确认自动归档纯自测终态线程（默认关闭）' },
      },
    },
  },
  {
    name: 'codex_consult',
    description: '向本机官方 Codex（ChatGPT 登录，默认 gpt-6.3-astra / high）发起只读技术咨询，支持自动命名、按议题跨会话复用、同议题追问、独立判断、盲审、受限讨论与历史分支。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requestId', 'workspace', 'intent', 'handoff'],
      properties: {
        requestId: { type: 'string', description: '本次逻辑请求的唯一 UUID' },
        workspace: { type: 'string', description: '授权工作区目录绝对路径' },
        intent: { type: 'string', enum: [...INTENTS] },
        route: { type: 'string', enum: [...ROUTES], default: 'auto' },
        topicId: { type: 'string' },
        topicTitle: { type: 'string', description: '简洁议题标题，用于自动命名对话及正式咨询跨会话按议题复用' },
        replyToJobId: { type: 'string' },
        sourceRef: { type: 'string' },
        reviewMode: { type: 'string', enum: [...REVIEW_MODES] },
        designRef: { type: 'string' },
        reviewCycleId: { type: 'string' },
        purpose: { type: 'string', enum: [...PURPOSES] },
        testRunId: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string', enum: [...EFFORT_VALUES] },
        handoff: {
          type: 'object',
          additionalProperties: false,
          required: ['goal'],
          properties: {
            goal: { type: 'string' },
            constraints: { type: 'array', items: { type: 'string' } },
            facts: { type: 'array', items: { type: 'string' } },
            evidence: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  ref: { type: 'string' },
                  text: { type: 'string' },
                },
              },
            },
            attempts: { type: 'array', items: { type: 'string' } },
            hypotheses: { type: 'array', items: { type: 'string' } },
            artifact: { type: 'string' },
            selfReview: { type: 'string' },
            author: { type: 'string' },
            previousReviews: { type: 'array', items: { type: 'string' } },
            verifiedSummary: { type: 'string' },
            deliverable: { type: 'string' },
          },
        },
      },
    },
  },
  {
    name: 'codex_job',
    description: '查询、等待、读取原文结果（支持分页与断线只读对账）或取消已有 Codex 咨询任务。不会再次发起模型生成。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'jobId'],
      properties: {
        action: { type: 'string', enum: ['status', 'wait', 'result', 'cancel'] },
        jobId: { type: 'string' },
        workspace: { type: 'string' },
        waitMs: { type: 'integer', minimum: 0, maximum: 20000 },
        cursor: { type: 'integer', minimum: 0 },
      },
    },
  },
  {
    name: 'codex_preferences',
    description: '查看、设置或重置 AGY-Codex 桥接自身的默认模型与思考强度（user/project/topic 三级作用域），绝不修改 Codex 全局 config.toml。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['get', 'set', 'reset'] },
        scope: { type: 'string', enum: ['user', 'project', 'topic'], default: 'user' },
        workspace: { type: 'string' },
        topicId: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string', enum: [...EFFORT_VALUES] },
      },
    },
  },
];

const TOOL_NAMES = new Set(CODEX_TOOL_DEFINITIONS.map((t) => t.name));

export function isCodexBridgeTool(name) {
  return TOOL_NAMES.has(name);
}

async function resolveCurrentAccountHash(workspace = null) {
  const probe = await runProbe({ workspace, useCache: true });
  return { accountHash: probe.accountHash, probe };
}

function resolveCachedAccountHash() {
  return 'local';
}

export async function executeCodexBridgeTool(name, args = {}) {
  try {
    if (name === 'codex_status') {
      rejectUnknownKeys(args, new Set(['scope', 'workspace', 'topicId', 'useCache']));
      const scope = args.scope || 'local';
      if (scope !== 'local' && scope !== 'probe' && scope !== 'quota') {
        throw new BridgeError(CODES.INVALID_INPUT, 'scope 必须是 local、probe 或 quota');
      }
      if (scope === 'quota') {
        const quota = await queryCodexQuota({
          workspace: args.workspace || null,
          useCache: args.useCache !== false,
        });
        return ok(CODES.OK, {
          bridgeVersion: BRIDGE_VERSION,
          scope: 'quota',
          ...quota,
        });
      }
      const ws = args.workspace ? canonicalizeWorkspace(args.workspace) : null;
      const db = openStore();
      const localRt = getLocalRuntimeStatus({ workspace: ws?.realPath || null });

      if (scope === 'local') {
        const prefs = resolveEffectivePreferences(db, {
          accountHash: resolveCachedAccountHash(),
          workspaceKey: ws?.workspaceKey || null,
          topicId: args.topicId || null,
        });
        return ok(CODES.OK, {
          bridgeVersion: BRIDGE_VERSION,
          scope: 'local',
          runtime: localRt,
          preferences: prefs,
          defaults: {
            model: DEFAULTS.model,
            effort: DEFAULTS.effort,
            contextMode: DEFAULTS.contextMode,
            maxConcurrent: DEFAULTS.maxConcurrent,
            maxConsultTurns: DEFAULTS.maxConsultTurns,
            maxDiscussTurns: DEFAULTS.maxDiscussTurns,
          },
          canDispatch: localRt.pinned ? (localRt.exists && !localRt.insideRepo) : null,
          note: 'local 模式未启动 Codex 进程，需实时核验登录与能力请使用 scope=probe',
        });
      }

      const targetPrefs = resolveEffectivePreferences(db, {
        accountHash: resolveCachedAccountHash(),
        workspaceKey: ws?.workspaceKey || null,
        topicId: args.topicId || null,
      });
      const probe = await runProbe({
        workspace: ws?.realPath || null,
        targetModel: targetPrefs.model,
        targetEffort: targetPrefs.effort,
        useCache: false,
      });
      const effectivePrefs = resolveEffectivePreferences(db, {
        accountHash: probe.accountHash,
        workspaceKey: ws?.workspaceKey || null,
        topicId: args.topicId || null,
      });
      return ok(CODES.OK, {
        bridgeVersion: BRIDGE_VERSION,
        scope: 'probe',
        runtime: probe.runtime,
        authType: probe.authType,
        planType: probe.planType,
        policy: probe.policy,
        modelCheck: probe.modelCheck,
        preferences: effectivePrefs,
        canDispatch: true,
        blockers: [],
      });
    }

    if (name === 'codex_threads') {
      rejectUnknownKeys(args, new Set([
        'action', 'workspace', 'topicId', 'topicTitle', 'query', 'candidateRef',
        'testRunId', 'confirmAutoArchive',
      ]));
      const ws = canonicalizeWorkspace(args.workspace);
      const db = openStore();

      if (args.action === 'topics') {
        const { accountHash } = await resolveCurrentAccountHash(ws.realPath);
        invalidateAccountEphemeralState(db, accountHash);
        const rows = listTopicsForWorkspace(db, ws.workspaceKey, {
          accountHash,
          query: args.query || '',
          limit: 20,
        });
        return ok(CODES.OK, {
          workspaceShort: ws.shortName,
          topics: rows.map((r) => ({
            topicId: r.topic_id,
            topicKey: r.topic_key || null,
            topicTitle: r.label || null,
            topicKind: r.topic_kind || 'formal',
            purpose: r.purpose || 'production',
            userRenamed: Boolean(r.user_renamed),
            archived: Boolean(r.archived_at),
            reusable: Boolean(r.owner === 'bridge' && r.bridge_thread_id && (r.topic_kind || 'formal') === 'formal' && !r.archived_at),
            owner: r.owner,
            threadShort: shortId(r.bridge_thread_id, 8),
            threadName: r.thread_name || null,
            threadNamed: Boolean(r.thread_named),
            turnCount: r.turn_count,
            discussTurns: r.discuss_turns,
            rolloverSuggested: Boolean(
              r.turn_count >= DEFAULTS.rolloverTurnThreshold ||
              (r.head_commit && ws.headCommit && r.head_commit !== ws.headCommit)
            ),
            hasAnchor: Boolean(r.last_completed_turn_id),
            updatedAt: new Date(r.updated_at).toISOString(),
          })),
        });
      }

      if (args.action === 'archive_preview' || args.action === 'archive_tests') {
        const { accountHash } = await resolveCurrentAccountHash(ws.realPath);
        const allTopics = listTopicsForWorkspace(db, ws.workspaceKey, { accountHash, limit: 200 });
        const eligible = [];
        const skipped = [];

        for (const t of allTopics) {
          if (args.testRunId && t.test_run_id !== args.testRunId) continue;
          if (t.purpose !== 'e2e') {
            if (args.testRunId) skipped.push({ topicId: t.topic_id, reason: 'not_e2e_purpose' });
            continue;
          }
          if (t.archived_at) {
            skipped.push({ topicId: t.topic_id, reason: 'already_archived' });
            continue;
          }
          if (t.user_renamed) {
            skipped.push({ topicId: t.topic_id, reason: 'user_renamed' });
            continue;
          }
          if (t.owner !== 'bridge' || !t.bridge_thread_id) {
            skipped.push({ topicId: t.topic_id, reason: 'not_bridge_owned' });
            continue;
          }
          const activeJobs = db.prepare('SELECT job_id, state FROM jobs WHERE topic_id = ?').all(t.topic_id)
            .filter((j) => ACTIVE_JOB_STATES.has(j.state));
          if (activeJobs.length > 0) {
            skipped.push({ topicId: t.topic_id, reason: 'active_job_present' });
            continue;
          }
          const derived = listDerivedTopics(db, accountHash, ws.workspaceKey, t.topic_id)
            .concat(listDerivedTopics(db, accountHash, ws.workspaceKey, t.bridge_thread_id));
          const hasProductionDescendant = derived.some((d) => d.topic_id !== t.topic_id && d.purpose !== 'e2e');
          if (hasProductionDescendant) {
            skipped.push({ topicId: t.topic_id, reason: 'has_production_descendant' });
            continue;
          }
          eligible.push(t);
        }

        // 叶到根排序（有 parent_topic_id 的先归档）
        eligible.sort((a, b) => (b.parent_topic_id ? 1 : 0) - (a.parent_topic_id ? 1 : 0));

        if (args.action === 'archive_preview' || !args.confirmAutoArchive) {
          return ok(CODES.OK, {
            preview: true,
            testEligibleCount: eligible.length,
            eligible: eligible.map((t) => ({ topicId: t.topic_id, threadShort: shortId(t.bridge_thread_id, 8), threadName: t.thread_name })),
            skipped,
            archives: 0,
            renames: 0,
            deletes: 0,
            skipReasonPresent: skipped.length > 0,
          });
        }

        const rt = resolveRuntimeCandidate({ workspace: ws.realPath });
        const client = createConnectedClient(rt);
        const archivedIds = [];
        try {
          await client.initialize();
          for (const t of eligible) {
            await client.call('thread/archive', { threadId: t.bridge_thread_id });
            updateTopic(db, t.topic_id, { archived_at: Date.now() });
            archivedIds.push(t.topic_id);
          }
        } finally {
          await client.close().catch(() => {});
        }
        return ok(CODES.OK, {
          preview: false,
          archived: archivedIds,
          testArchived: archivedIds.length,
          productionArchived: 0,
          skipped,
          renames: 0,
          deletes: 0,
          skipReasonPresent: skipped.length > 0,
        });
      }

      if (args.action === 'rename') {
        if (!args.topicId || !args.topicTitle || !String(args.topicTitle).trim()) {
          throw new BridgeError(CODES.INVALID_INPUT, 'rename 操作必须提供 topicId 和 topicTitle');
        }
        const { accountHash } = await resolveCurrentAccountHash(ws.realPath);
        const topic = getTopic(db, args.topicId);
        if (!topic || topic.workspace_key !== ws.workspaceKey) {
          throw new BridgeError(CODES.JOB_NOT_FOUND, '未找到当前工作区下的指定议题');
        }
        if (topic.account_hash !== accountHash) {
          throw new BridgeError(CODES.ACCOUNT_MISMATCH, '当前账号与议题所属账号不一致，已拒绝重命名');
        }
        if (topic.owner !== 'bridge' || !topic.bridge_thread_id) {
          throw new BridgeError(CODES.POLICY_UNVERIFIED, '拒绝重命名非桥接拥有的个人对话');
        }
        const concise = deriveConciseTopicTitle(args.topicTitle, '');
        const newKey = normalizeTopicKey(concise);
        const newThreadName = buildAutoThreadName({
          workspaceShort: ws.shortName,
          intent: topic.topic_kind === 'isolated' ? 'independent' : 'design',
          route: topic.source_thread_id ? 'fork' : 'new',
          topicTitle: concise,
        });
        const rt = resolveRuntimeCandidate({ workspace: ws.realPath });
        const client = createConnectedClient(rt);
        let named = false;
        try {
          await client.initialize();
          await client.call('thread/name/set', {
            threadId: topic.bridge_thread_id,
            name: newThreadName,
          });
          named = true;
        } finally {
          await client.close().catch(() => {});
        }
        const updated = updateTopic(db, topic.topic_id, {
          label: concise,
          topic_key: newKey || topic.topic_key,
          thread_name: newThreadName,
          thread_named: named ? 1 : 0,
          user_renamed: 1,
        });
        return ok(CODES.OK, {
          topicId: updated.topic_id,
          topicTitle: updated.label,
          topicKey: updated.topic_key,
          threadName: updated.thread_name,
          threadNamed: Boolean(updated.thread_named),
        });
      }

      const { accountHash } = await resolveCurrentAccountHash(ws.realPath);
      const topicKey = args.topicId || 'default';

      if (args.action === 'list') {
        const candidates = await listRemoteHistoryCandidates({
          db,
          accountHash,
          workspaceKey: ws.workspaceKey,
          workspaceShort: ws.shortName,
          query: args.query || '',
        });
        const binding = getBinding(db, accountHash, ws.workspaceKey, topicKey);
        return ok(CODES.OK, {
          candidates,
          currentBinding: binding ? {
            topicKey: binding.topic_key,
            title: binding.title_sanitized,
            cwdShort: binding.cwd_short,
            hasAnchor: Boolean(binding.anchor_turn_id),
          } : null,
        });
      }

      if (args.action === 'bind') {
        if (!args.candidateRef) {
          throw new BridgeError(CODES.INVALID_INPUT, 'bind 操作必须提供 candidateRef');
        }
        const cand = getCandidate(db, args.candidateRef, accountHash, ws.workspaceKey);
        if (!cand) {
          throw new BridgeError(CODES.CANDIDATE_EXPIRED, '候选句柄无效或已过期，请重新执行 list');
        }
        if (!cand.anchor_turn_id) {
          throw new BridgeError(CODES.NO_COMPLETED_ANCHOR, '该候选没有已确认完成的轮次锚点，无法绑定');
        }
        const saved = setBinding(db, {
          accountHash,
          workspaceKey: ws.workspaceKey,
          topicKey,
          sourceThreadId: cand.thread_id,
          anchorTurnId: cand.anchor_turn_id,
          titleSanitized: cand.title_sanitized,
          cwdShort: cand.cwd_short,
        });
        return ok(CODES.OK, {
          bound: true,
          topicKey: saved.topic_key,
          title: saved.title_sanitized,
          cwdShort: saved.cwd_short,
          note: '仅记录来源绑定，尚未创建分支，不修改个人对话',
        });
      }

      if (args.action === 'unbind') {
        deleteBinding(db, accountHash, ws.workspaceKey, topicKey);
        return ok(CODES.OK, { unbound: true, topicKey });
      }

      throw new BridgeError(CODES.INVALID_INPUT, `不支持的 action: ${args.action}`);
    }

    if (name === 'codex_consult') {
      rejectUnknownKeys(args, new Set([
        'requestId', 'workspace', 'intent', 'route', 'topicId', 'topicTitle',
        'replyToJobId', 'sourceRef', 'reviewMode', 'designRef', 'reviewCycleId',
        'purpose', 'testRunId', 'model', 'effort', 'handoff',
      ]));
      if (!INTENTS.includes(args.intent)) {
        throw new BridgeError(CODES.INVALID_INPUT, `不支持的 intent: ${args.intent}`);
      }
      if (args.route && !ROUTES.includes(args.route)) {
        throw new BridgeError(CODES.INVALID_INPUT, `不支持的 route: ${args.route}`);
      }
      const ws = canonicalizeWorkspace(args.workspace);
      const { accountHash } = await resolveCurrentAccountHash(ws.realPath);
      const res = submitConsult({
        requestId: args.requestId,
        workspace: ws.realPath,
        intent: args.intent,
        route: args.route || 'auto',
        handoff: args.handoff,
        topicId: args.topicId || null,
        topicTitle: args.topicTitle || null,
        replyToJobId: args.replyToJobId || null,
        sourceRef: args.sourceRef || null,
        reviewMode: args.reviewMode || null,
        designRef: args.designRef || null,
        reviewCycleId: args.reviewCycleId || null,
        purpose: args.purpose || 'production',
        testRunId: args.testRunId || null,
        model: args.model || null,
        effort: args.effort || null,
        sessionKey: resolveSessionKey(args),
        accountHash,
      });
      return ok(res.code, res.data);
    }

    if (name === 'codex_job') {
      rejectUnknownKeys(args, new Set(['action', 'jobId', 'workspace', 'waitMs', 'cursor']));
      const ws = args.workspace ? canonicalizeWorkspace(args.workspace) : null;
      const { accountHash } = await resolveCurrentAccountHash(ws?.realPath || null);
      const db = openStore();
      const job = getJob(db, args.jobId);
      // 跨账号/跨工作区保护：一律返回 JOB_NOT_FOUND，绝不泄露标题、内容与任务存在性
      if (!job || job.account_hash !== accountHash || (ws && job.workspace_key !== ws.workspaceKey)) {
        throw new BridgeError(CODES.JOB_NOT_FOUND, '未找到指定任务');
      }

      if (args.action === 'status') {
        return ok(CODES.OK, formatJobSummary(job));
      }
      if (args.action === 'wait') {
        const data = await waitForJob({ jobId: args.jobId, waitMs: args.waitMs, accountHash });
        return ok(CODES.OK, data);
      }
      if (args.action === 'result') {
        const data = await reconcileAndReadResult({
          jobId: args.jobId,
          cursor: args.cursor || 0,
          accountHash,
        });
        return ok(data.code || CODES.OK, data);
      }
      if (args.action === 'cancel') {
        const data = await cancelJob({ jobId: args.jobId, accountHash });
        return ok(CODES.OK, data);
      }
      throw new BridgeError(CODES.INVALID_INPUT, `不支持的 action: ${args.action}`);
    }

    if (name === 'codex_preferences') {
      rejectUnknownKeys(args, new Set(['action', 'scope', 'workspace', 'topicId', 'model', 'effort']));
      const scope = args.scope || 'user';
      if (!['user', 'project', 'topic'].includes(scope)) {
        throw new BridgeError(CODES.INVALID_INPUT, 'scope 必须是 user、project 或 topic');
      }
      const ws = args.workspace ? canonicalizeWorkspace(args.workspace) : null;
      if (scope === 'project' && !ws) {
        throw new BridgeError(CODES.INVALID_INPUT, 'project 作用域必须提供 workspace');
      }
      if (scope === 'topic' && !args.topicId) {
        throw new BridgeError(CODES.INVALID_INPUT, 'topic 作用域必须提供 topicId');
      }

      const db = openStore();
      let accountHash = 'local';
      let probe = null;
      if (args.action === 'set') {
        probe = await runProbe({
          workspace: ws?.realPath || null,
          targetModel: args.model || DEFAULTS.model,
          targetEffort: args.effort || DEFAULTS.effort,
          useCache: false,
        });
        accountHash = probe.accountHash;
      } else {
        try {
          const r = await resolveCurrentAccountHash(ws?.realPath || null);
          accountHash = r.accountHash;
        } catch {
          accountHash = 'local';
        }
      }

      const scopeKey = scope === 'user'
        ? accountHash
        : scope === 'project'
          ? `${accountHash}:${ws.workspaceKey}`
          : `${accountHash}:${args.topicId}`;

      if (args.action === 'get') {
        const eff = resolveEffectivePreferences(db, {
          accountHash,
          workspaceKey: ws?.workspaceKey || null,
          topicId: args.topicId || null,
        });
        return ok(CODES.OK, {
          scope,
          effective: eff,
          note: '仅作用于 AGY-Codex 桥接，不会修改 ~/.codex/config.toml',
        });
      }

      if (args.action === 'set') {
        const before = resolveEffectivePreferences(db, {
          accountHash,
          workspaceKey: ws?.workspaceKey || null,
          topicId: args.topicId || null,
        });
        setPreferenceRow(db, scope, scopeKey, {
          model: args.model || null,
          effort: args.effort || null,
        });
        const after = resolveEffectivePreferences(db, {
          accountHash,
          workspaceKey: ws?.workspaceKey || null,
          topicId: args.topicId || null,
        });
        return ok(CODES.OK, {
          scope,
          previous: before,
          effective: after,
          globalCodexConfigChanged: false,
        });
      }

      if (args.action === 'reset') {
        deletePreferenceRow(db, scope, scopeKey);
        const after = resolveEffectivePreferences(db, {
          accountHash,
          workspaceKey: ws?.workspaceKey || null,
          topicId: args.topicId || null,
        });
        return ok(CODES.OK, {
          scope,
          reset: true,
          effective: after,
          globalCodexConfigChanged: false,
        });
      }

      throw new BridgeError(CODES.INVALID_INPUT, `不支持的 action: ${args.action}`);
    }

    return fail(CODES.INVALID_INPUT, `未知工具: ${name}`);
  } catch (err) {
    return toFailureResponse(err);
  }
}
