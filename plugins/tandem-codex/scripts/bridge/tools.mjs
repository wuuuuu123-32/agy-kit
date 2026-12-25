import {
  BRIDGE_VERSION,
  DEFAULTS,
  EFFORT_VALUES,
  INTENTS,
  ROUTES,
} from './constants.mjs';
import {
  BridgeError,
  CODES,
  fail,
  ok,
  toFailureResponse,
} from './errors.mjs';
import { randomToken } from './crypto.mjs';
import { canonicalizeWorkspace } from './evidence.mjs';
import {
  deleteBinding,
  deletePreferenceRow,
  getBinding,
  getCandidate,
  getJob,
  openStore,
  resolveEffectivePreferences,
  setBinding,
  setPreferenceRow,
} from './store.mjs';
import {
  getLocalRuntimeStatus,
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
    description: '检查官方 Codex ChatGPT 桥接状态、版本、只读隔离策略、偏好与阻断项。scope=local 不启动 Codex。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scope: { type: 'string', enum: ['local', 'probe'], description: 'local 仅查本地元数据，probe 启动隔离实例探测能力' },
        workspace: { type: 'string', description: '可选授权工作区路径' },
        topicId: { type: 'string', description: '可选议题 ID' },
      },
    },
  },
  {
    name: 'codex_threads',
    description: '按当前账号查询、绑定、解绑项目历史对话候选（只读查询与记录来源，不创建分支或修改个人对话）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'workspace'],
      properties: {
        action: { type: 'string', enum: ['list', 'bind', 'unbind', 'topics'] },
        workspace: { type: 'string' },
        topicId: { type: 'string' },
        query: { type: 'string' },
        candidateRef: { type: 'string' },
      },
    },
  },
  {
    name: 'codex_consult',
    description: '向本机官方 Codex（ChatGPT 登录，默认 gpt-6.3-astra / high）发起只读技术咨询，支持新建、同议题追问、独立判断、盲审、受限讨论与历史分支。',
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
        replyToJobId: { type: 'string' },
        sourceRef: { type: 'string' },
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
      rejectUnknownKeys(args, new Set(['scope', 'workspace', 'topicId']));
      const scope = args.scope || 'local';
      if (scope !== 'local' && scope !== 'probe') {
        throw new BridgeError(CODES.INVALID_INPUT, 'scope 必须是 local 或 probe');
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
      rejectUnknownKeys(args, new Set(['action', 'workspace', 'topicId', 'query', 'candidateRef']));
      const ws = canonicalizeWorkspace(args.workspace);
      const db = openStore();

      if (args.action === 'topics') {
        const rows = db.prepare(
          'SELECT topic_id, label, owner, turn_count, discuss_turns, last_completed_turn_id, updated_at FROM topics WHERE workspace_key = ? ORDER BY updated_at DESC LIMIT 20'
        ).all(ws.workspaceKey);
        return ok(CODES.OK, {
          workspaceShort: ws.shortName,
          topics: rows.map((r) => ({
            topicId: r.topic_id,
            label: r.label,
            owner: r.owner,
            turnCount: r.turn_count,
            discussTurns: r.discuss_turns,
            hasAnchor: Boolean(r.last_completed_turn_id),
            updatedAt: new Date(r.updated_at).toISOString(),
          })),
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
        'requestId', 'workspace', 'intent', 'route', 'topicId',
        'replyToJobId', 'sourceRef', 'model', 'effort', 'handoff',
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
        replyToJobId: args.replyToJobId || null,
        sourceRef: args.sourceRef || null,
        model: args.model || null,
        effort: args.effort || null,
        sessionKey: resolveSessionKey(args),
        accountHash,
      });
      return ok(res.code, res.data);
    }

    if (name === 'codex_job') {
      rejectUnknownKeys(args, new Set(['action', 'jobId', 'waitMs', 'cursor']));
      const db = openStore();
      const job = getJob(db, args.jobId);
      if (!job) {
        throw new BridgeError(CODES.JOB_NOT_FOUND, '未找到指定任务');
      }

      if (args.action === 'status') {
        return ok(CODES.OK, formatJobSummary(job));
      }
      if (args.action === 'wait') {
        const data = await waitForJob({ jobId: args.jobId, waitMs: args.waitMs });
        return ok(CODES.OK, data);
      }
      if (args.action === 'result') {
        const data = await reconcileAndReadResult({
          jobId: args.jobId,
          cursor: args.cursor || 0,
        });
        return ok(data.code || CODES.OK, data);
      }
      if (args.action === 'cancel') {
        const data = await cancelJob({ jobId: args.jobId });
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
