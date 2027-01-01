import fs from 'node:fs';
import {
  ACTIVE_JOB_STATES,
  BRIDGE_VERSION,
  DEFAULTS,
  EFFORT_VALUES,
  INTENTS,
  PURPOSES,
  REVIEW_MODES,
  ROUTES,
  TASK_KINDS,
  resolveBridgePaths,
} from './constants.mjs';
import {
  BridgeError,
  CODES,
  fail,
  ok,
  shortId,
  toFailureResponse,
} from './errors.mjs';
import { loadEncryptedResult, randomToken, saveEncryptedResult, sha256Hex } from './crypto.mjs';
import {
  buildAutoThreadName,
  canonicalizeWorkspace,
  deriveConciseTopicTitle,
  normalizeTopicKey,
  sanitizeHandoff,
} from './evidence.mjs';
import {
  countQueuedJobsForTarget,
  deleteBinding,
  deletePreferenceRow,
  findActivePendingPersonalCreate,
  findActiveReviewBinding,
  getBinding,
  getCandidate,
  getJob,
  getLatestActivePickerSnapshot,
  getPendingPersonalCreateByRequest,
  getReviewBindingById,
  getTopic,
  invalidateAccountEphemeralState,
  listDerivedTopics,
  listJobsForBinding,
  listRecentProjectBindings,
  listTopicsForWorkspace,
  openStore,
  resolveEffectivePreferences,
  resolveHostId,
  savePendingPersonalCreate,
  setBinding,
  setPreferenceRow,
  updatePendingPersonalCreate,
  updateReviewBinding,
  updateTopic,
  upsertReviewBinding,
} from './store.mjs';
import {
  createConnectedClient,
  createQueueClient,
  getLocalRuntimeStatus,
  resolveRuntimeCandidate,
  runProbe,
} from './runtime.mjs';
import { decideRoute, isValidStableSessionKey, listRemoteHistoryCandidates } from './routing.mjs';
import {
  cancelPickerSnapshot,
  cleanPersonalThreadTitle,
  createAndVerifyPersonalThread,
  formatRelativeTime,
  listRecentPersonalThreads,
  matchPersonalThreadByTitle,
  openNewDesktopThread,
  selectFromPickerSnapshot,
  verifyPersonalTargetThread,
} from './review-picker.mjs';
import {
  buildBoundReviewPrompt,
  canReconcileOriginInterrupted,
  cancelBoundReviewJob,
  formatBoundJobSummary,
  formatDeliveryStateLabel,
  isBoundReviewFeatureEnabled,
  isUserStoppedBoundJob,
  isVerifyingBoundJob,
  pollBoundReviewOnce,
  probeQueueCapability,
  retainInitialTurn,
  submitBoundReview,
  waitForBoundReview,
  waitForBoundReviewWindow,
} from './review-queue.mjs';
import {
  cancelJob,
  formatJobSummary,
  reconcileAndReadResult,
  submitConsult,
  waitForJob,
} from './jobs.mjs';
import { queryCodexQuota } from './quota.mjs';

function extractHostConversationId(hostMeta) {
  if (!hostMeta || typeof hostMeta !== 'object') return null;
  for (const k of ['conversationId', 'agyConversationId', 'sessionId']) {
    const v = hostMeta[k];
    if (typeof v === 'string' && isValidStableSessionKey(v)) {
      return v.trim();
    }
  }
  return null;
}

/**
 * 统一解析当前 AGY 会话的稳定持久身份。
 * 优先级：宿主可信 _meta > 显式参数 agySessionKey > 进程环境 ANTIGRAVITY_CONVERSATION_ID。
 * 严禁回退到进程随机 sess_*、项目名、最新日志目录或猜测值；缺失则明确报错并停止绑定/投递。
 */
function resolveSessionIdentity(args, { hostMeta = null, required = true } = {}) {
  const metaId = extractHostConversationId(hostMeta);
  const rawArgId = (typeof args?.agySessionKey === 'string' && args.agySessionKey.trim())
    ? args.agySessionKey.trim()
    : (typeof args?.sessionKey === 'string' && args.sessionKey.trim() ? args.sessionKey.trim() : null);

  if (rawArgId !== null && !isValidStableSessionKey(rawArgId)) {
    throw new BridgeError(
      CODES.SESSION_IDENTITY_MISSING,
      '传入的 agySessionKey 不是有效的稳定 AGY 会话 ID（禁止使用 sess_* 等临时标识），已停止操作'
    );
  }
  if (metaId && rawArgId && metaId !== rawArgId) {
    throw new BridgeError(
      CODES.SESSION_IDENTITY_MISMATCH,
      '传入的 agySessionKey 与宿主提供的当前会话身份不一致，已拒绝跨会话操作'
    );
  }
  if (metaId) return { sessionKey: metaId, source: 'host_meta' };
  if (rawArgId) return { sessionKey: rawArgId, source: 'arg' };

  const envId = process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() || '';
  if (isValidStableSessionKey(envId)) {
    return { sessionKey: envId, source: 'env' };
  }
  if (required) {
    throw new BridgeError(
      CODES.SESSION_IDENTITY_MISSING,
      '无法识别当前 AGY 对话身份（共享 MCP 进程未注入会话 ID），已停止绑定与投递。请在调用时传入当前对话的 Conversation ID 作为 agySessionKey。'
    );
  }
  return { sessionKey: null, source: 'missing' };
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
    name: 'codex_collab',
    description: '日常 AGY→Codex 个人对话统一协作入口（优先使用）。服务端统一处理稳定会话身份、按完整标题唯一匹配绑定、未绑定自动返回最近 3 条+固定 4 新建菜单、显式新建个人对话、续发审核/出方案/复验、取回上次结果（recover）、查询状态、换绑、暂停与解绑。绝不擅自 fork 分支或覆盖现有绑定。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'workspace'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'auto', 'status', 'recover', 'bind', 'bind_and_send',
            'create_and_bind', 'create_bind_and_send',
            'send', 'pick', 'page', 'search', 'cancel',
            'unbind', 'pause', 'resume',
          ],
        },
        workspace: { type: 'string', description: '当前工作区绝对路径' },
        agySessionKey: { type: 'string', description: '当前 AGY 对话的稳定 Conversation ID（禁止传 sess_* 或项目名）' },
        jobId: { type: 'string', description: '可选：仅 recover 在多条未决候选需要用户指定时使用' },
        targetTitle: { type: 'string', description: '用户明确指定的完整原始 Codex 对话标题（保留内部空格、标点与数字）' },
        newTitle: { type: 'string', description: '用户明确要求新建个人 Codex 对话时的标题（可选）' },
        pickerId: { type: 'string', description: '回答菜单时对应的快照 ID' },
        menuVersion: { type: 'integer', description: '回答菜单时对应的菜单版本号' },
        choice: { type: 'integer', minimum: 1, maximum: 4, description: '1–3 选择现有候选；4 固定代表新开 Codex 对话并绑定' },
        page: { type: 'integer', minimum: 1, description: '翻页页码（默认 1）' },
        query: { type: 'string', description: '按名称搜索关键词' },
        requestId: { type: 'string', description: '本次逻辑请求的唯一 UUID（菜单选择与重试保持同一 ID）' },
        taskKind: { type: 'string', enum: [...TASK_KINDS], description: '任务类型：review/plan/followup/verify/diagnose/discuss' },
        onlyBind: { type: 'boolean', description: '用户说「这次先只绑定」时为 true，取消待投递动作' },
        parentJobId: { type: 'string', description: '复验/续聊关联的上轮任务 ID' },
        roundLabel: { type: 'string', description: '轮次标签，如 R1/R2' },
        artifactHash: { type: 'string', description: '待审产物指纹' },
        designRef: { type: 'string', description: '参照判据或文档路径' },
        materialRefs: { type: 'array', items: { type: 'string' }, description: '本机只读材料路径清单' },
        allowedArtifactRoots: { type: 'array', items: { type: 'string' }, description: '绑定允许的材料目录根' },
        targetCanReadFiles: { type: 'boolean', description: '目标个人对话是否具备本机文件读取能力（默认 true）' },
        explicitIsolation: { type: 'boolean', description: '仅用户明确要求独立盲审时为 true（普通协作勿传）' },
        waitMs: { type: 'integer', minimum: 0, maximum: 20000, description: '新建带首条任务时可选等待首轮完成的毫秒数' },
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
            artifact: { type: 'string' },
            deliverable: { type: 'string' },
          },
        },
      },
    },
  },
  {
    name: 'codex_threads',
    description: '按当前账号查询/绑定/解绑来源对话（list/bind/unbind）、查询可复用议题（topics/rename），以及个人对话绑定（recent/bind_by_title/create_personal/pick_review/cancel_picker/pair_review/review_status/pause_review/resume_review/unpair_review）。绝不修改个人已有对话。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'workspace'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'list', 'bind', 'unbind', 'topics', 'rename', 'archive_preview', 'archive_tests',
            'recent', 'bind_by_title', 'create_personal', 'pick_review', 'cancel_picker',
            'pair_review', 'review_status', 'pause_review', 'resume_review', 'unpair_review',
          ],
        },
        workspace: { type: 'string' },
        topicId: { type: 'string' },
        topicTitle: { type: 'string', description: 'rename 或绑定时的新议题标题' },
        topicKey: { type: 'string', description: '可选回审绑定议题键（默认 default 即本 AGY 会话默认绑定）' },
        query: { type: 'string' },
        targetTitle: { type: 'string', description: 'bind_by_title / create_personal 的完整原始标题' },
        page: { type: 'integer', minimum: 1, description: 'recent 分页页码（默认 1）' },
        pageSize: { type: 'integer', minimum: 1, maximum: 3, description: 'recent 每页条数（默认 3，4 固定为新建）' },
        purpose: { type: 'string', enum: ['bind', 'rebind', 'review'], description: 'recent 菜单目的' },
        pickerId: { type: 'string', description: 'pick_review / cancel_picker 菜单快照 ID' },
        menuVersion: { type: 'integer', description: '菜单版本防过期错选' },
        choice: { type: 'integer', minimum: 1, maximum: 4, description: '用户回复的数字选项（1–3 现有，4 固定新建）' },
        candidateRef: { type: 'string' },
        targetThreadId: { type: 'string', description: '仅 pair_review 在用户明确指定原对话 ID 时使用' },
        agySessionKey: { type: 'string', description: '当前 AGY 对话的稳定 Conversation ID' },
        bindingId: { type: 'string' },
        designRef: { type: 'string', description: '可选设计参照路径' },
        displayTitle: { type: 'string', description: '可选显示名' },
        allowedArtifactRoots: { type: 'array', items: { type: 'string' } },
        testRunId: { type: 'string', description: '可选自测批次 ID' },
        confirmAutoArchive: { type: 'boolean', description: '显式确认自动归档纯自测终态线程（默认关闭）' },
      },
    },
  },
  {
    name: 'codex_consult',
    description: '向本机官方 Codex（ChatGPT 登录，默认 gpt-6.3-astra / high）发起独立盲审（explicitIsolation=true）或已绑定原对话投递。日常绑定、审核与出方案请优先使用 codex_collab。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requestId', 'workspace', 'intent', 'handoff'],
      properties: {
        requestId: { type: 'string', description: '本次逻辑请求的唯一 UUID' },
        workspace: { type: 'string', description: '授权工作区目录绝对路径' },
        agySessionKey: { type: 'string', description: '当前 AGY 对话的稳定 Conversation ID' },
        intent: { type: 'string', enum: [...INTENTS] },
        route: { type: 'string', enum: [...ROUTES], default: 'auto' },
        taskKind: { type: 'string', enum: [...TASK_KINDS], description: '任务类型：review/plan/followup/verify/diagnose/discuss' },
        topicId: { type: 'string' },
        topicTitle: { type: 'string', description: '简洁议题标题，用于自动命名对话及正式咨询跨会话按议题复用' },
        topicKey: { type: 'string', description: '可选回审绑定议题键' },
        bindingId: { type: 'string', description: '可选指定回审绑定 ID（禁止传任意 targetThreadId）' },
        explicitIsolation: { type: 'boolean', description: '仅在用户明确要求「独立盲审/另开对话/别看之前讨论」时为 true' },
        explicitFork: { type: 'boolean', description: '仅在用户明确要求「从某个历史对话分叉/分支」时为 true' },
        parentJobId: { type: 'string', description: '定向复验关联的父任务 ID' },
        artifactHash: { type: 'string', description: '待审产物指纹' },
        roundLabel: { type: 'string', description: '回审轮次短标签，如 R1 / R2' },
        targetCanReadFiles: { type: 'boolean', description: '目标原对话是否具备本机文件读取能力（默认 true）' },
        materialRefs: { type: 'array', items: { type: 'string' }, description: '本机只读材料路径清单' },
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
    description: '绑定回审优先 wait_auto，传 workspace 和 agySessionKey。从原投递算，排队 5 分钟，已定位执行轮最多 20 分钟。shouldContinueWaiting=true 时继续追踪原 jobId，无需用户刷新。普通任务用 wait（上限 20 秒）。status 查缓存，result 补查和分页，cancel 安全撤回或停止等待。禁止重发。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'jobId'],
      properties: {
        action: { type: 'string', enum: ['status', 'wait', 'wait_auto', 'result', 'cancel'] },
        jobId: { type: 'string' },
        workspace: { type: 'string' },
        agySessionKey: { type: 'string', description: '当前 AGY 对话的稳定 Conversation ID' },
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
  try {
    const { probeCachePath } = resolveBridgePaths();
    if (fs.existsSync(probeCachePath)) {
      const parsed = JSON.parse(fs.readFileSync(probeCachePath, 'utf8'));
      if (parsed?.accountHash) return parsed.accountHash;
    }
  } catch {}
  return 'local';
}

function verifiedOrPickedTitle(picked) {
  return picked?.titleSanitized || picked?.title || null;
}

function buildWaitNextStepHint(title, jobId) {
  const label = title ? `《${title}》` : '目标 Codex 对话';
  return `已送达${label}。沿用原 workspace 和 agySessionKey 调用 codex_job(action="wait_auto", jobId="${jobId}")。仅当 shouldContinueWaiting=true 时继续等同一任务，预算耗尽可用 result 补查。禁止重发或误报取消，按 nextCursor 取完结果后汇报一次。`;
}

function taskKindToIntent(taskKind) {
  if (taskKind === 'plan') return 'design';
  if (taskKind === 'diagnose') return 'diagnose';
  if (taskKind === 'discuss') return 'discuss';
  if (taskKind === 'verify' || taskKind === 'followup' || taskKind === 'review') return 'followup';
  return 'followup';
}

function formatPendingTaskFromArgs(args) {
  if (args.onlyBind === true || !args.handoff || typeof args.handoff !== 'object' || !args.handoff.goal) {
    return null;
  }
  const effTaskKind = args.taskKind || 'review';
  return {
    requestId: (typeof args.requestId === 'string' && args.requestId.trim()) ? args.requestId.trim() : randomToken('req', 8),
    taskKind: effTaskKind,
    intent: taskKindToIntent(effTaskKind),
    handoff: args.handoff,
    parentJobId: args.parentJobId || null,
    roundLabel: args.roundLabel || 'R1',
    artifactHash: args.artifactHash || null,
    designRef: args.designRef || null,
    materialRefs: Array.isArray(args.materialRefs) ? args.materialRefs : [],
    targetCanReadFiles: args.targetCanReadFiles !== false,
    reviewMode: effTaskKind === 'verify' ? 'verify' : null,
  };
}

async function bindVerifiedPersonalTarget({
  db,
  client,
  accountHash,
  hostId,
  sessionKey,
  ws,
  topicKey = 'default',
  targetThreadId,
  displayTitle = null,
  designRef = null,
  allowedArtifactRoots = null,
}) {
  const existing = findActiveReviewBinding(db, {
    accountHash,
    hostId,
    agySessionKey: sessionKey,
    topicKey,
    includePaused: true,
    strictTopicOnly: topicKey !== 'default',
  });
  const verified = await verifyPersonalTargetThread(client, targetThreadId);
  const cap = await probeQueueCapability({ client, targetThreadId: verified.threadId });
  const targetWs = verified.cwdRaw ? (() => {
    try { return canonicalizeWorkspace(verified.cwdRaw); } catch { return null; }
  })() : null;

  // 若已绑定同一稳定线程 ID，复用现有绑定（标题改名只更新显示）
  if (existing && existing.target_thread_id === verified.threadId && existing.status === 'active') {
    const nextTitle = displayTitle || verified.titleSanitized || existing.display_title;
    const updated = updateReviewBinding(db, existing.binding_id, {
      display_title: nextTitle,
      last_verified_at: Date.now(),
      delivery_mode: cap.supported ? 'queue_rpc' : 'unavailable',
      last_error: cap.supported ? null : (cap.reason || 'QUEUE_UNSUPPORTED'),
      ...(designRef ? { design_ref: designRef } : {}),
    });
    return { saved: updated, verified, cap, reusedExisting: true };
  }

  const saved = upsertReviewBinding(db, {
    accountHash,
    hostId,
    agySessionKey: sessionKey,
    sourceWorkspaceKey: ws.workspaceKey,
    topicKey,
    targetWorkspaceKey: targetWs?.workspaceKey || null,
    targetWorkspaceShort: targetWs?.shortName || verified.cwdShort,
    targetWorkspacePath: verified.cwdRaw,
    targetThreadId: verified.threadId,
    deliveryMode: cap.supported ? 'queue_rpc' : 'unavailable',
    status: cap.supported ? 'active' : 'unavailable',
    displayTitle: displayTitle || verified.titleSanitized,
    designRef: designRef || null,
    allowedArtifactRoots: allowedArtifactRoots || null,
    lastError: cap.supported ? null : (cap.reason || 'QUEUE_UNSUPPORTED'),
  });
  return { saved, verified, cap, reusedExisting: false };
}

async function handleCreatePersonalThreadAndOptionallySend({
  db,
  ws,
  accountHash,
  hostId,
  sessionKey,
  topicKey = 'default',
  newTitle = null,
  pendingTask = null,
  allowedArtifactRoots = null,
  waitMs = DEFAULTS.defaultWaitMs,
  clientOverride = null,
}) {
  const effectiveTitle = cleanPersonalThreadTitle(newTitle)
    || deriveConciseTopicTitle(null, pendingTask?.handoff?.goal || '')
    || '新 Codex 对话';
  const reqId = pendingTask?.requestId || null;

  // 幂等/可恢复检查：绝不因重试而多建第二条个人对话
  let rec = reqId
    ? getPendingPersonalCreateByRequest(db, { accountHash, hostId, requestId: reqId })
    : findActivePendingPersonalCreate(db, { accountHash, hostId, agySessionKey: sessionKey, topicKey });
  if (rec && (rec.agy_session_key !== sessionKey || rec.workspace_key !== ws.workspaceKey)) {
    throw new BridgeError(CODES.REQUEST_CONFLICT, '新建请求与原会话或工作区不匹配');
  }
  if (rec?.state === 'desktop_pending') {
    return fail(CODES.CREATE_UNCERTAIN, '已有新对话正在交接或未确认完成，请按原任务核实，禁止重新创建或投递。', {
      targetThreadShort: shortId(rec.target_thread_id, 8),
    });
  }
  if (rec && rec.state === 'bound' && rec.target_thread_id) {
    const existingBinding = findActiveReviewBinding(db, {
      accountHash, hostId, agySessionKey: sessionKey, topicKey, includePaused: true,
    });
    const existingJob = rec.job_id ? getJob(db, rec.job_id) : null;
    return ok(CODES.OK, {
      paired: Boolean(existingBinding),
      created: false,
      recovered: true,
      sent: Boolean(existingJob),
      deliveryState: existingJob ? (existingJob.delivery_state || existingJob.state) : 'bound_not_sent',
      deliveryLabel: existingJob
        ? formatDeliveryStateLabel(existingJob.delivery_state || existingJob.state, existingJob.task_kind)
        : formatDeliveryStateLabel('bound_not_sent'),
      bindingId: existingBinding?.binding_id || null,
      title: existingBinding?.display_title || rec.requested_title,
      targetThreadShort: shortId(rec.target_thread_id, 8),
      job: existingJob ? formatBoundJobSummary(existingJob) : null,
      note: '已找回同一新建对话与绑定，未重复创建。',
    });
  }
  if (rec && (rec.state === 'creating' || rec.state === 'uncertain') && !rec.target_thread_id) {
    return fail(
      CODES.CREATE_UNCERTAIN,
      '上一次新建个人对话的结果尚未确认，为防止重复创建，请先按标题刷新列表核实后再操作。',
      { createId: rec.create_id, requestedTitle: rec.requested_title }
    );
  }

  let ownedClient = null;
  const client = clientOverride || (() => {
    const rt = resolveRuntimeCandidate({ workspace: ws.realPath });
    ownedClient = createQueueClient(rt);
    return ownedClient;
  })();

  try {
    if (ownedClient) {
      await ownedClient.initialize({ experimentalApi: true });
    }

    // 桌面接手只由本机显式启用，不接受工具参数开启。已存在的创建记录不另开窗口。
    const desktop = !rec && (clientOverride ? clientOverride.desktopHandoff :
      process.platform === 'win32' && process.env.AGY_CODEX_DESKTOP_HANDOFF === '1' &&
      !process.env.FAKE_CODEX_SCENARIO && {
        writer: createQueueClient(resolveRuntimeCandidate({workspace: ws.realPath})),
        open: openNewDesktopThread,
      });
    if (!pendingTask || desktop) {
      if (pendingTask) sanitizeHandoff(pendingTask.intent, pendingTask.handoff, ws.realPath);
      if (!rec) {
        rec = savePendingPersonalCreate(db, {
          accountHash,
          hostId,
          agySessionKey: sessionKey,
          topicKey,
          requestId: reqId,
          workspaceKey: ws.workspaceKey,
          workspacePath: ws.realPath,
          requestedTitle: effectiveTitle,
          state: 'creating',
        });
      }
      let created;
      try {
        if (desktop) await desktop.writer.initialize({ experimentalApi: true });
        created = await createAndVerifyPersonalThread({
          client: desktop ? desktop.writer : client,
          workspaceRealPath: ws.realPath,
          title: effectiveTitle,
          existingThreadId: rec.target_thread_id || null,
        });
      } finally {
        if (desktop) await desktop.writer.close();
      }
      updatePendingPersonalCreate(db, rec.create_id, {
        target_thread_id: created.threadId,
        state: desktop ? 'desktop_pending' : created.discoverable ? 'created' : 'pending_first_message',
        last_error: desktop || created.discoverable ? null : 'PERSONAL_THREAD_REQUIRES_FIRST_MESSAGE',
      });

      if (desktop) {
        // 空对话可能不在列表里。创建进程退出后通过独立连接按 ID 验证持久性。
        const target = await verifyPersonalTargetThread(client, created.threadId);
        if (target.threadId !== created.threadId || !target.cwdRaw ||
            canonicalizeWorkspace(target.cwdRaw).workspaceKey !== ws.workspaceKey) {
          throw new BridgeError(CODES.THREAD_CHANGED, '新对话的标识或项目不一致，未打开、未投递');
        }
        try {
          await desktop.open(created.threadId);
        } catch {
          return fail(CODES.TARGET_UNAVAILABLE, '新对话已创建，桌面打开失败。保留原绑定，未发消息，禁止重复创建。', {
            sent: false, targetThreadShort: created.threadShort,
          });
        }
      } else if (!created.readable || !created.discoverable) {
        return fail(
          CODES.PERSONAL_THREAD_REQUIRES_FIRST_MESSAGE,
          `当前 Codex 桌面要求发送第一条真实消息后才会持久化并出现在对话列表中。为避免发送占位消息或谎报已绑定，已保留待建意图「${created.title}」；请给出第一条实际任务（我会在新建时直接作为首条发送），或在 Codex 桌面手动建好后按名称绑定。`,
          {
            createId: rec.create_id,
            requestedTitle: created.title,
            paired: false,
            sent: false,
            createdCount: created.createdNow ? 1 : 0,
            deliveryLabel: '未绑定（需首条真实消息以持久化）',
          }
        );
      }

      const { saved, cap } = await bindVerifiedPersonalTarget({
        db,
        client,
        accountHash,
        hostId,
        sessionKey,
        ws,
        topicKey,
        targetThreadId: created.threadId,
        displayTitle: created.title,
        allowedArtifactRoots,
      });
      if (pendingTask) {
        const sub = await submitBoundReview({
          ...pendingTask, workspace: ws.realPath, binding: saved, sessionKey, accountHash, hostId, client,
        });
        updatePendingPersonalCreate(db, rec.create_id, { state: 'bound', job_id: sub.data.jobId, last_error: null });
        const accepted = sub.code === CODES.ACCEPTED;
        return ok(sub.code, {
          paired: true, created: true, sent: accepted, desktopOpenRequested: true,
          bindingId: saved.binding_id, revision: saved.revision, title: saved.display_title,
          targetThreadShort: created.threadShort, targetWorkspaceShort: saved.target_workspace_short,
          deliveryState: sub.data.deliveryState, deliveryLabel: sub.data.deliveryLabel, job: sub.data,
          nextStep: accepted ? buildWaitNextStepHint(saved.display_title, sub.data.jobId)
            : '仅按原 jobId 用 result 核对，禁止重发或再次新建。',
        });
      }
      updatePendingPersonalCreate(db, rec.create_id, { state: 'bound', last_error: null });
      return ok(CODES.OK, {
        paired: true,
        created: created.createdNow,
        sent: false,
        deliveryState: 'bound_not_sent',
        deliveryLabel: '已绑定，未发送',
        bindingId: saved.binding_id,
        revision: saved.revision,
        title: saved.display_title,
        targetThreadShort: shortId(saved.target_thread_id, 8),
        targetWorkspaceShort: saved.target_workspace_short,
        deliveryMode: saved.delivery_mode,
        ...(desktop ? { desktopOpenRequested: true, discoverableInList: created.discoverable } : {}),
        note: desktop && cap.supported
          ? '已请求桌面打开并绑定，未发送消息。首条实际任务后才可能出现在列表。'
          : cap.supported
          ? '已创建并绑定独立个人 Codex 对话（未发送占位消息、未继承旧历史）。'
          : '已创建并绑定，但当前运行时暂不支持自动队列投递。',
      });
    }

    // 情况 2：新建个人对话 + 真实首条任务一次发送（不创建后再重复 queue/add）
    const sanitized = sanitizeHandoff(pendingTask.intent, pendingTask.handoff, ws.realPath);
    const promptText = buildBoundReviewPrompt({
      displayTitle: effectiveTitle,
      roundLabel: pendingTask.roundLabel || 'R1',
      reviewMode: pendingTask.reviewMode || null,
      taskKind: pendingTask.taskKind || 'plan',
      parentJobId: pendingTask.parentJobId || null,
      designRef: pendingTask.designRef || null,
      sanitized,
      targetCanReadFiles: pendingTask.targetCanReadFiles !== false,
      materialRefs: pendingTask.materialRefs || [],
    });

    if (!rec) {
      rec = savePendingPersonalCreate(db, {
        accountHash,
        hostId,
        agySessionKey: sessionKey,
        topicKey,
        requestId: reqId,
        workspaceKey: ws.workspaceKey,
        workspacePath: ws.realPath,
        requestedTitle: effectiveTitle,
        state: 'creating',
      });
    } else if (rec.state === 'pending_first_message') {
      updatePendingPersonalCreate(db, rec.create_id, {
        request_id: reqId,
        requested_title: effectiveTitle,
        state: 'creating',
      });
    }

    // 若上一步已成功创建但未绑定，先仅恢复绑定而不重复 turn/start
    const resumeExistingThread = Boolean(rec.target_thread_id && rec.state === 'created');
    let created;
    try {
      created = await createAndVerifyPersonalThread({
        client,
        workspaceRealPath: ws.realPath,
        title: effectiveTitle,
        initialPromptText: resumeExistingThread ? null : promptText,
        requestId: reqId,
        existingThreadId: resumeExistingThread ? rec.target_thread_id : null,
      });
    } catch (err) {
      updatePendingPersonalCreate(db, rec.create_id, {
        state: 'uncertain',
        last_error: err?.code || 'CREATE_UNCERTAIN',
      });
      throw new BridgeError(
        CODES.CREATE_UNCERTAIN,
        `新建个人对话失败或状态不确定（${err?.message || 'create_error'}），已禁止自动重复新建`
      );
    }

    updatePendingPersonalCreate(db, rec.create_id, {
      target_thread_id: created.threadId,
      state: 'created',
      last_error: null,
    });

    // 确认可用后才原子替换旧绑定
    const { saved } = await bindVerifiedPersonalTarget({
      db,
      client,
      accountHash,
      hostId,
      sessionKey,
      ws,
      topicKey,
      targetThreadId: created.threadId,
      displayTitle: created.title,
      designRef: pendingTask.designRef || null,
      allowedArtifactRoots,
    });

    const now = Date.now();
    const jobId = randomToken('job', 8);
    const payloadHash = sha256Hex(JSON.stringify({
      mode: 'initial_turn',
      targetThreadId: created.threadId,
      reqId,
      taskKind: pendingTask.taskKind,
      handoff: sanitized,
    }));
    if (!resumeExistingThread) {
      db.prepare(`
        INSERT INTO jobs (
          job_id, account_hash, workspace_key, request_id, payload_hash,
          topic_id, topic_title, session_key, intent, route, route_reason,
          reply_to_job_id, bridge_thread_id, client_user_message_id,
          state, phase, code, purpose, review_mode, task_kind, design_ref,
          delivery_mode, binding_id, binding_revision, target_thread_id,
          target_turn_id, parent_job_id, artifact_hash, delivery_state, target_can_read_files,
          started_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'boundReview', ?, ?, NULL, ?, 'running', 'initial_turn_running', 'ACCEPTED', 'review', ?, ?, ?, 'initial_turn', ?, ?, ?, ?, ?, ?, 'reviewing', ?, ?, ?, ?)
      `).run(
        jobId, accountHash, ws.workspaceKey, reqId, payloadHash,
        topicKey, saved.display_title, sessionKey, pendingTask.intent,
        '显式新建个人 Codex 对话并发送真实首条任务（无历史继承、无重复排队）',
        pendingTask.parentJobId || null, reqId,
        pendingTask.reviewMode || null, pendingTask.taskKind || 'plan', pendingTask.designRef || null,
        saved.binding_id, saved.revision, created.threadId,
        created.turnId || null, pendingTask.parentJobId || null, pendingTask.artifactHash || null,
        pendingTask.targetCanReadFiles !== false ? 1 : 0, now, now, now
      );
    }

    updatePendingPersonalCreate(db, rec.create_id, {
      state: 'bound',
      job_id: resumeExistingThread ? rec.job_id : jobId,
      last_error: null,
    });

    let finalJob = resumeExistingThread ? (rec.job_id ? getJob(db, rec.job_id) : null) : getJob(db, jobId);
    let resultPage = null;
    if (!resumeExistingThread && created.initialTurnStarted) {
      if (ownedClient && created.turnId) {
        // 工具等待时间只限本次应答，不能在返回时杀掉执行首轮的 app-server。
        const finished = retainInitialTurn(client, finalJob);
        ownedClient = null;
        const capped = Math.max(0, Math.min(Number(waitMs) || 0, DEFAULTS.maxWaitMs));
        if (capped > 0) {
          let timer;
          try {
            const polled = await Promise.race([
              finished, new Promise(resolve => { timer = setTimeout(resolve, capped); }),
            ]);
            resultPage = polled?.result || null;
          } finally { clearTimeout(timer); }
        }
      } else {
        const polled = await pollBoundReviewOnce({ jobId, accountHash, client }).catch(() => null);
        resultPage = polled?.result || null;
      }
      finalJob = getJob(db, jobId);
    }

    return ok(resultPage ? CODES.OK : CODES.ACCEPTED, {
      paired: true,
      created: created.createdNow,
      recovered: resumeExistingThread,
      sent: !resumeExistingThread,
      bindingId: saved.binding_id,
      revision: saved.revision,
      title: saved.display_title,
      targetThreadShort: shortId(saved.target_thread_id, 8),
      targetWorkspaceShort: saved.target_workspace_short,
      deliveryState: finalJob?.delivery_state || 'reviewing',
      deliveryLabel: finalJob
        ? formatDeliveryStateLabel(finalJob.delivery_state || finalJob.state, finalJob.task_kind)
        : '已在新建对话中开始处理',
      job: finalJob ? formatBoundJobSummary(finalJob) : null,
      result: resultPage,
      discoverableInList: created.discoverable,
      ...(finalJob && !resultPage ? { nextStep: buildWaitNextStepHint(saved.display_title, finalJob.job_id) } : {}),
      note: '已新建独立个人 Codex 对话并发送真实首条任务一次（未继承旧历史、未重复排队）。',
    });
  } finally {
    if (ownedClient) {
      await ownedClient.close().catch(() => {});
    }
  }
}

export async function executeCodexBridgeTool(name, args = {}, { hostMeta = null, clientOverride = null, signal } = {}) {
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
        const sid = resolveSessionIdentity(args, { hostMeta, required: false });
        const prefs = resolveEffectivePreferences(db, {
          accountHash: resolveCachedAccountHash(),
          workspaceKey: ws?.workspaceKey || null,
          topicId: args.topicId || null,
        });
        return ok(CODES.OK, {
          bridgeVersion: BRIDGE_VERSION,
          scope: 'local',
          sessionIdentity: {
            present: sid.source !== 'missing',
            source: sid.source,
            shortId: sid.sessionKey ? shortId(sid.sessionKey, 8) : null,
            processEnvPresent: isValidStableSessionKey(process.env.ANTIGRAVITY_CONVERSATION_ID || ''),
            hostMetaPresent: Boolean(extractHostConversationId(hostMeta)),
          },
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

    if (name === 'codex_collab') {
      rejectUnknownKeys(args, new Set([
        'action', 'workspace', 'agySessionKey', 'jobId', 'targetTitle', 'newTitle',
        'pickerId', 'menuVersion', 'choice', 'page', 'query',
        'requestId', 'taskKind', 'onlyBind', 'parentJobId', 'roundLabel',
        'artifactHash', 'designRef', 'materialRefs', 'allowedArtifactRoots',
        'targetCanReadFiles', 'explicitIsolation', 'waitMs', 'handoff',
      ]));
      const ws = canonicalizeWorkspace(args.workspace);
      const { sessionKey, source: identitySource } = resolveSessionIdentity(args, { hostMeta, required: true });
      const db = openStore();
      const hostId = resolveHostId();
      const topicKey = 'default';

      if (args.action === 'status') {
        const acctHash = resolveCachedAccountHash();
        const binding = findActiveReviewBinding(db, {
          accountHash: acctHash,
          hostId,
          agySessionKey: sessionKey,
          topicKey,
          includePaused: true,
        });
        const activePicker = getLatestActivePickerSnapshot(db, {
          accountHash: acctHash, hostId, agySessionKey: sessionKey, topicKey,
        });
        const pendingCreate = findActivePendingPersonalCreate(db, {
          accountHash: acctHash, hostId, agySessionKey: sessionKey, topicKey,
        });
        if (!binding) {
          return ok(CODES.OK, {
            bound: false,
            identitySource,
            deliveryState: 'unpaired',
            deliveryLabel: '未绑定',
            binding: null,
            activePicker: activePicker ? {
              pickerId: activePicker.picker_id,
              menuVersion: activePicker.menu_version,
              hasPendingTask: Boolean(activePicker.pending_review_json),
              expiresAt: new Date(activePicker.expires_at).toISOString(),
            } : null,
            pendingCreate: pendingCreate ? {
              createId: pendingCreate.create_id,
              requestedTitle: pendingCreate.requested_title,
              state: pendingCreate.state,
            } : null,
          });
        }
        const recentJobs = listJobsForBinding(db, binding.binding_id, 5);
        const queuedCount = countQueuedJobsForTarget(db, binding.target_thread_id);
        return ok(CODES.OK, {
          bound: true,
          identitySource,
          binding: {
            bindingId: binding.binding_id,
            revision: binding.revision,
            status: binding.status,
            title: binding.display_title,
            targetThreadShort: shortId(binding.target_thread_id, 8),
            targetWorkspaceShort: binding.target_workspace_short,
            deliveryMode: binding.delivery_mode,
            lastError: binding.last_error || null,
          },
          queuedCount,
          lastReview: recentJobs[0] ? formatBoundJobSummary(recentJobs[0]) : null,
        });
      }

      if (args.action === 'recover') {
        // 按当前账号 + AGY 会话定位最近未决或已完成任务，绝不读全局最近 job、不改投新绑定、不重发
        const acctHash = resolveCachedAccountHash();
        if (args.jobId) {
          const picked = getJob(db, args.jobId);
          if (!picked || picked.route !== 'boundReview' || picked.account_hash !== acctHash || (picked.session_key && picked.session_key !== sessionKey)) {
            throw new BridgeError(CODES.JOB_NOT_FOUND, '未找到当前对话对应的任务');
          }
          const polled = await pollBoundReviewOnce({
            jobId: picked.job_id,
            accountHash: acctHash,
            client: clientOverride,
            deepScan: true,
          });
          return ok(polled.code || CODES.OK, {
            found: true,
            recovered: true,
            sent: false,
            ...polled,
          });
        }
        const rows = db.prepare(`
          SELECT * FROM jobs
          WHERE route = 'boundReview' AND account_hash = ? AND session_key = ?
          ORDER BY created_at DESC LIMIT 12
        `).all(acctHash, sessionKey);
        const unresolved = rows.filter((j) =>
          !isUserStoppedBoundJob(j) && (
            j.state === 'queued' || j.state === 'submitting' || j.state === 'running' ||
            j.state === 'delivery_unknown' || isVerifyingBoundJob(j) || canReconcileOriginInterrupted(j)
          )
        );
        if (unresolved.length === 1) {
          const target = unresolved[0];
          const polled = await pollBoundReviewOnce({
            jobId: target.job_id,
            accountHash: acctHash,
            client: clientOverride,
            deepScan: true,
          });
          return ok(polled.code || CODES.OK, {
            found: true,
            sent: false,
            ...polled,
          });
        }
        if (unresolved.length > 1) {
          return ok(CODES.NEEDS_SELECTION, {
            found: true,
            sent: false,
            ambiguousCount: unresolved.length,
            candidates: unresolved.map((j, i) => ({
              index: i + 1,
              jobId: j.job_id,
              title: j.topic_title || '未命名任务',
              taskKind: j.task_kind || 'review',
              deliveryLabel: formatDeliveryStateLabel(j.delivery_state || j.state, j.task_kind, j.phase),
              timeLabel: formatRelativeTime(j.created_at),
              targetThreadShort: shortId(j.target_thread_id, 8),
            })),
            promptText: [
              '当前对话有多个尚未完成的 Codex 任务，你要取回哪一个？',
              ...unresolved.map((j, i) => `${i + 1}  《${j.topic_title || '未命名任务'}》 · ${formatDeliveryStateLabel(j.delivery_state || j.state, j.task_kind, j.phase)} · ${formatRelativeTime(j.created_at)}`),
            ].join('\n'),
          });
        }
        const recentDone = rows.find((j) => j.state === 'completed' && j.result_stored);
        if (recentDone) {
          const polled = await pollBoundReviewOnce({
            jobId: recentDone.job_id,
            accountHash: acctHash,
            client: clientOverride,
            deepScan: false,
          });
          return ok(CODES.OK, {
            found: true,
            sent: false,
            fromCache: true,
            ...polled,
          });
        }
        return ok(CODES.OK, {
          found: false,
          sent: false,
          message: '当前 AGY 对话没有待取回或已完成的 Codex 协作任务（不会跨对话读取或重发）。',
        });
      }

      if (args.action === 'pause' || args.action === 'resume' || args.action === 'unbind') {
        const { accountHash } = await resolveCurrentAccountHash(ws.realPath);
        const binding = findActiveReviewBinding(db, {
          accountHash, hostId, agySessionKey: sessionKey, topicKey, includePaused: true,
        });
        if (!binding) {
          throw new BridgeError(CODES.REVIEW_NOT_BOUND, '当前 AGY 对话尚未绑定 Codex 对话');
        }
        const nextStatus = args.action === 'pause' ? 'paused' : args.action === 'resume' ? 'active' : 'revoked';
        const updated = updateReviewBinding(db, binding.binding_id, { status: nextStatus });
        return ok(CODES.OK, {
          bindingId: updated.binding_id,
          revision: updated.revision,
          status: updated.status,
          title: updated.display_title,
          targetThreadShort: shortId(updated.target_thread_id, 8),
          note: args.action === 'unbind'
            ? '已解绑本 AGY 对话（Codex 原对话和历史保留不变，未发任务立即阻止）'
            : args.action === 'pause'
              ? '已暂停，待发任务保持挂起'
              : '已恢复绑定',
        });
      }

      if (args.action === 'cancel') {
        const { accountHash } = await resolveCurrentAccountHash(ws.realPath);
        const targetPickerId = args.pickerId || getLatestActivePickerSnapshot(db, {
          accountHash, hostId, agySessionKey: sessionKey, topicKey,
        })?.picker_id;
        if (!targetPickerId) {
          return ok(CODES.OK, { cancelled: false, note: '当前没有待选择菜单，原绑定保持不变' });
        }
        const res = cancelPickerSnapshot({
          db, pickerId: targetPickerId, accountHash, hostId, agySessionKey: sessionKey, topicKey,
        });
        return ok(CODES.OK, { ...res, note: '已取消，未创建、未绑定、未发送，原绑定保持不变' });
      }

      const { accountHash } = await resolveCurrentAccountHash(ws.realPath);
      const pendingTask = formatPendingTaskFromArgs(args);

      if (args.action === 'create_and_bind' || args.action === 'create_bind_and_send') {
        const taskForCreate = args.action === 'create_and_bind' ? null : pendingTask;
        return await handleCreatePersonalThreadAndOptionallySend({
          db, ws, accountHash, hostId, sessionKey, topicKey,
          newTitle: args.newTitle || args.targetTitle || null,
          pendingTask: taskForCreate,
          allowedArtifactRoots: args.allowedArtifactRoots || null,
          waitMs: args.waitMs,
          clientOverride,
        });
      }

      let ownedClient = null;
      const client = clientOverride || (() => {
        const rt = resolveRuntimeCandidate({ workspace: ws.realPath });
        ownedClient = createQueueClient(rt);
        return ownedClient;
      })();

      try {
        if (ownedClient) {
          await client.initialize({ experimentalApi: true });
        }

        if (args.action === 'page' || args.action === 'search') {
          const prevSnap = args.pickerId
            ? db.prepare('SELECT * FROM review_picker_snapshots WHERE picker_id = ?').get(args.pickerId)
            : getLatestActivePickerSnapshot(db, { accountHash, hostId, agySessionKey: sessionKey, topicKey });
          let carriedPending = pendingTask;
          if (!carriedPending && prevSnap?.pending_review_json) {
            try { carriedPending = JSON.parse(prevSnap.pending_review_json); } catch {}
          }
          const currentBinding = findActiveReviewBinding(db, {
            accountHash, hostId, agySessionKey: sessionKey, topicKey, includePaused: true,
          });
          const nextVer = prevSnap ? (Number(prevSnap.menu_version || 1) + 1) : (currentBinding ? currentBinding.revision + 1 : 1);
          const q = args.action === 'search'
            ? (args.query || args.targetTitle || '')
            : (args.query !== undefined ? args.query : (prevSnap?.query || ''));
          const pageData = await listRecentPersonalThreads({
            client, db, accountHash, hostId, agySessionKey: sessionKey,
            workspaceKey: ws.workspaceKey, topicKey,
            query: q,
            page: args.page || 1,
            pageSize: DEFAULTS.pickerPageSize,
            purpose: currentBinding ? 'rebind' : 'bind',
            menuVersion: nextVer,
            pendingReview: carriedPending,
          });
          return ok(CODES.NEEDS_SELECTION, {
            ...pageData,
            sent: false,
            createdCount: 0,
            currentBinding: currentBinding ? {
              bindingId: currentBinding.binding_id,
              title: currentBinding.display_title,
              targetThreadShort: shortId(currentBinding.target_thread_id, 8),
            } : null,
          });
        }

        if (args.action === 'pick') {
          if (!args.pickerId || args.choice === undefined) {
            throw new BridgeError(CODES.INVALID_INPUT, 'pick 必须提供 pickerId 与 choice（1–3 或 4）');
          }
          const sel = selectFromPickerSnapshot({
            db,
            pickerId: args.pickerId,
            menuVersion: args.menuVersion ?? null,
            choice: args.choice,
            accountHash,
            hostId,
            agySessionKey: sessionKey,
            topicKey,
          });
          const effectiveTask = args.onlyBind === true ? null : (pendingTask || sel.pendingReview || null);

          if (sel.action === 'create_new') {
            return await handleCreatePersonalThreadAndOptionallySend({
              db, ws, accountHash, hostId, sessionKey, topicKey,
              newTitle: args.newTitle || args.targetTitle || null,
              pendingTask: effectiveTask,
              allowedArtifactRoots: args.allowedArtifactRoots || null,
              waitMs: args.waitMs,
              clientOverride, // 选择新建时由内层独立持有执行首轮的连接
            });
          }

          const { saved, verified, cap, reusedExisting } = await bindVerifiedPersonalTarget({
            db, client, accountHash, hostId, sessionKey, ws, topicKey,
            targetThreadId: sel.picked.threadId,
            displayTitle: verifiedOrPickedTitle(sel.picked),
            designRef: effectiveTask?.designRef || null,
            allowedArtifactRoots: args.allowedArtifactRoots || null,
          });

          if (!effectiveTask) {
            return ok(CODES.OK, {
              paired: true,
              reusedExisting,
              sent: false,
              deliveryState: 'bound_not_sent',
              deliveryLabel: '已绑定，未发送',
              bindingId: saved.binding_id,
              revision: saved.revision,
              title: saved.display_title,
              targetThreadShort: shortId(saved.target_thread_id, 8),
              targetWorkspaceShort: saved.target_workspace_short,
              note: args.onlyBind ? '已按你的要求只绑定，已取消待投递动作。' : '已绑定，未发送消息。',
            });
          }

          const sub = await submitBoundReview({
            requestId: effectiveTask.requestId,
            workspace: ws.realPath,
            binding: saved,
            intent: effectiveTask.intent,
            taskKind: effectiveTask.taskKind,
            handoff: effectiveTask.handoff,
            sessionKey,
            accountHash,
            hostId,
            reviewMode: effectiveTask.reviewMode,
            designRef: effectiveTask.designRef,
            parentJobId: effectiveTask.parentJobId,
            artifactHash: effectiveTask.artifactHash,
            roundLabel: effectiveTask.roundLabel || 'R1',
            targetCanReadFiles: effectiveTask.targetCanReadFiles !== false,
            materialRefs: effectiveTask.materialRefs || [],
            client,
          });
          return ok(sub.code, {
            paired: true,
            reusedExisting,
            sent: true,
            bindingId: saved.binding_id,
            title: saved.display_title,
            targetThreadShort: shortId(saved.target_thread_id, 8),
            deliveryState: sub.data.deliveryState,
            deliveryLabel: sub.data.deliveryLabel,
            nextStep: buildWaitNextStepHint(saved.display_title, sub.data.jobId),
            job: sub.data,
          });
        }

        // 若明确指定了目标标题（bind / bind_and_send / auto with targetTitle）
        const explicitTitle = (typeof args.targetTitle === 'string' && args.targetTitle.trim())
          ? args.targetTitle.trim()
          : null;
        if (args.action === 'bind' || args.action === 'bind_and_send' || explicitTitle) {
          if (!explicitTitle) {
            const currentBinding = findActiveReviewBinding(db, {
              accountHash, hostId, agySessionKey: sessionKey, topicKey, includePaused: true,
            });
            const pageData = await listRecentPersonalThreads({
              client, db, accountHash, hostId, agySessionKey: sessionKey,
              workspaceKey: ws.workspaceKey, topicKey,
              page: args.page || 1,
              pageSize: DEFAULTS.pickerPageSize,
              purpose: currentBinding ? 'rebind' : 'bind',
              menuVersion: currentBinding ? (currentBinding.revision + 1) : 1,
              pendingReview: pendingTask,
            });
            return ok(CODES.NEEDS_SELECTION, {
              ...pageData,
              sent: false,
              createdCount: 0,
            });
          }

          const currentBinding = findActiveReviewBinding(db, {
            accountHash, hostId, agySessionKey: sessionKey, topicKey, includePaused: true,
          });
          const matchRes = await matchPersonalThreadByTitle({
            client, db, queryTitle: explicitTitle,
            accountHash, hostId, agySessionKey: sessionKey,
            workspaceKey: ws.workspaceKey, topicKey,
            purpose: currentBinding ? 'rebind' : 'bind',
            menuVersion: currentBinding ? (currentBinding.revision + 1) : 1,
            page: args.page || 1,
            pageSize: DEFAULTS.pickerPageSize,
            pendingReview: args.action === 'bind' ? null : pendingTask,
          });

          if (matchRes.status !== 'unique_exact') {
            return ok(CODES.NEEDS_SELECTION, {
              matchStatus: matchRes.status,
              reasonCode: matchRes.code,
              searchComplete: matchRes.searchComplete,
              ...matchRes.menu,
              sent: false,
              createdCount: 0,
              existingBindingPreserved: Boolean(currentBinding),
            });
          }

          const { saved, reusedExisting } = await bindVerifiedPersonalTarget({
            db, client, accountHash, hostId, sessionKey, ws, topicKey,
            targetThreadId: matchRes.match.threadId,
            displayTitle: matchRes.match.rawTitle || matchRes.match.titleSanitized,
            designRef: pendingTask?.designRef || null,
            allowedArtifactRoots: args.allowedArtifactRoots || null,
          });

          if (args.action === 'bind' || !pendingTask) {
            return ok(CODES.OK, {
              paired: true,
              reusedExisting,
              sent: false,
              deliveryState: 'bound_not_sent',
              deliveryLabel: '已绑定，未发送',
              bindingId: saved.binding_id,
              revision: saved.revision,
              title: saved.display_title,
              targetThreadShort: shortId(saved.target_thread_id, 8),
              targetWorkspaceShort: saved.target_workspace_short,
              note: reusedExisting ? '当前已绑定同一目标对话（未发送消息）。' : '已按标题唯一命中并绑定（未发送消息）。',
            });
          }

          const sub = await submitBoundReview({
            requestId: pendingTask.requestId,
            workspace: ws.realPath,
            binding: saved,
            intent: pendingTask.intent,
            taskKind: pendingTask.taskKind,
            handoff: pendingTask.handoff,
            sessionKey,
            accountHash,
            hostId,
            reviewMode: pendingTask.reviewMode,
            designRef: pendingTask.designRef,
            parentJobId: pendingTask.parentJobId,
            artifactHash: pendingTask.artifactHash,
            roundLabel: pendingTask.roundLabel || 'R1',
            targetCanReadFiles: pendingTask.targetCanReadFiles !== false,
            materialRefs: pendingTask.materialRefs || [],
            client,
          });
          return ok(sub.code, {
            paired: true,
            reusedExisting,
            sent: true,
            bindingId: saved.binding_id,
            title: saved.display_title,
            targetThreadShort: shortId(saved.target_thread_id, 8),
            deliveryState: sub.data.deliveryState,
            deliveryLabel: sub.data.deliveryLabel,
            nextStep: buildWaitNextStepHint(saved.display_title, sub.data.jobId),
            job: sub.data,
          });
        }

        // 未指定目标标题（auto / send）：查当前会话绑定
        const binding = findActiveReviewBinding(db, {
          accountHash, hostId, agySessionKey: sessionKey, topicKey, includePaused: true,
        });
        if (!binding) {
          const pageData = await listRecentPersonalThreads({
            client, db, accountHash, hostId, agySessionKey: sessionKey,
            workspaceKey: ws.workspaceKey, topicKey,
            query: args.query || '',
            page: args.page || 1,
            pageSize: DEFAULTS.pickerPageSize,
            purpose: 'bind',
            menuVersion: 1,
            pendingReview: pendingTask,
          });
          return ok(CODES.NEEDS_SELECTION, {
            bound: false,
            ...pageData,
            sent: false,
            createdCount: 0,
          });
        }

        if (!pendingTask) {
          return ok(CODES.OK, {
            bound: true,
            sent: false,
            deliveryState: binding.status === 'active' ? 'bound_not_sent' : binding.status,
            deliveryLabel: binding.status === 'active' ? '已绑定，未发送' : formatDeliveryStateLabel(binding.status),
            binding: {
              bindingId: binding.binding_id,
              revision: binding.revision,
              status: binding.status,
              title: binding.display_title,
              targetThreadShort: shortId(binding.target_thread_id, 8),
              targetWorkspaceShort: binding.target_workspace_short,
            },
            note: '当前已绑定该目标对话（本次未附带新任务，未发送消息）。',
          });
        }

        const sub = await submitBoundReview({
          requestId: pendingTask.requestId,
          workspace: ws.realPath,
          binding,
          intent: pendingTask.intent,
          taskKind: pendingTask.taskKind,
          handoff: pendingTask.handoff,
          sessionKey,
          accountHash,
          hostId,
          reviewMode: pendingTask.reviewMode,
          designRef: pendingTask.designRef,
          parentJobId: pendingTask.parentJobId,
          artifactHash: pendingTask.artifactHash,
          roundLabel: pendingTask.roundLabel || 'R1',
          targetCanReadFiles: pendingTask.targetCanReadFiles !== false,
          materialRefs: pendingTask.materialRefs || [],
          client,
        });
        return ok(sub.code, {
          paired: true,
          sent: true,
          bindingId: binding.binding_id,
          title: binding.display_title,
          targetThreadShort: shortId(binding.target_thread_id, 8),
          deliveryState: sub.data.deliveryState,
          deliveryLabel: sub.data.deliveryLabel,
          nextStep: buildWaitNextStepHint(binding.display_title, sub.data.jobId),
          job: sub.data,
        });
      } finally {
        if (ownedClient) {
          await ownedClient.close().catch(() => {});
        }
      }
    }

    if (name === 'codex_threads') {
      rejectUnknownKeys(args, new Set([
        'action', 'workspace', 'topicId', 'topicTitle', 'topicKey', 'query',
        'targetTitle', 'page', 'pageSize', 'purpose', 'pickerId', 'menuVersion', 'choice',
        'candidateRef', 'targetThreadId', 'agySessionKey', 'bindingId',
        'designRef', 'displayTitle', 'allowedArtifactRoots',
        'testRunId', 'confirmAutoArchive',
      ]));
      const ws = canonicalizeWorkspace(args.workspace);
      const db = openStore();
      const hostId = resolveHostId();
      const requireSession = !['topics', 'list', 'archive_preview', 'archive_tests', 'rename'].includes(args.action);
      const { sessionKey } = resolveSessionIdentity(args, { hostMeta, required: requireSession });
      const reviewTopicKey = (typeof args.topicKey === 'string' && args.topicKey.trim())
        ? args.topicKey.trim()
        : (args.topicId || 'default');

      if (args.action === 'review_status') {
        // 状态查询严格零模型调用、不启动 Codex 进程
        const acctHash = resolveCachedAccountHash();
        const rawBinding = args.bindingId
          ? getReviewBindingById(db, args.bindingId)
          : findActiveReviewBinding(db, {
              accountHash: acctHash,
              hostId,
              agySessionKey: sessionKey,
              topicKey: reviewTopicKey,
              includePaused: true,
            });
        const binding = (rawBinding && rawBinding.account_hash === acctHash && rawBinding.host_id === hostId && rawBinding.agy_session_key === sessionKey)
          ? rawBinding
          : null;
        if (!binding) {
          const projectRecent = listRecentProjectBindings(db, {
            accountHash: acctHash,
            hostId,
            sourceWorkspaceKey: ws.workspaceKey,
            limit: 1,
          });
          return ok(CODES.OK, {
            bound: false,
            featureEnabled: isBoundReviewFeatureEnabled(),
            deliveryState: 'unpaired',
            deliveryLabel: '待配对',
            binding: null,
            reuseSuggestion: projectRecent[0] ? {
              bindingId: projectRecent[0].binding_id,
              title: projectRecent[0].display_title,
              targetThreadShort: shortId(projectRecent[0].target_thread_id, 8),
              note: '同一项目上次绑定的原设计对话，需用户确认「沿用上次」，不静默继承',
            } : null,
          });
        }
        const recentJobs = listJobsForBinding(db, binding.binding_id, 5);
        const queuedCount = countQueuedJobsForTarget(db, binding.target_thread_id);
        return ok(CODES.OK, {
          bound: true,
          featureEnabled: isBoundReviewFeatureEnabled(),
          binding: {
            bindingId: binding.binding_id,
            revision: binding.revision,
            status: binding.status,
            topicKey: binding.topic_key,
            displayTitle: binding.display_title,
            targetKind: binding.target_kind,
            targetThreadShort: shortId(binding.target_thread_id, 8),
            targetWorkspaceShort: binding.target_workspace_short,
            deliveryMode: binding.delivery_mode,
            designRef: binding.design_ref || null,
            lastError: binding.last_error || null,
            confirmedAt: binding.confirmed_at ? new Date(binding.confirmed_at).toISOString() : null,
            lastVerifiedAt: binding.last_verified_at ? new Date(binding.last_verified_at).toISOString() : null,
            perTurnReadOnlyEnforced: false,
          },
          queuedCount,
          lastReview: recentJobs[0] ? formatBoundJobSummary(recentJobs[0]) : null,
        });
      }

      if (args.action === 'pause_review' || args.action === 'resume_review' || args.action === 'unpair_review') {
        const { accountHash } = await resolveCurrentAccountHash(ws.realPath);
        const binding = args.bindingId
          ? getReviewBindingById(db, args.bindingId)
          : findActiveReviewBinding(db, {
              accountHash,
              hostId,
              agySessionKey: sessionKey,
              topicKey: reviewTopicKey,
              includePaused: true,
            });
        if (!binding || binding.account_hash !== accountHash || binding.host_id !== hostId || binding.agy_session_key !== sessionKey) {
          throw new BridgeError(CODES.REVIEW_NOT_BOUND, '未找到可操作的回审绑定');
        }
        const nextStatus = args.action === 'pause_review'
          ? 'paused'
          : args.action === 'resume_review'
            ? 'active'
            : 'revoked';
        const updated = updateReviewBinding(db, binding.binding_id, { status: nextStatus });
        return ok(CODES.OK, {
          bindingId: updated.binding_id,
          revision: updated.revision,
          status: updated.status,
          targetThreadShort: shortId(updated.target_thread_id, 8),
          note: args.action === 'unpair_review'
            ? '已解绑，待发任务立即阻止；已发送任务仅查回执，不中断原对话'
            : args.action === 'pause_review'
              ? '已暂停回审，待发任务保持挂起'
              : '已恢复回审绑定',
        });
      }

      if (args.action === 'recent') {
        const { accountHash } = await resolveCurrentAccountHash(ws.realPath);
        const rt = resolveRuntimeCandidate({ workspace: ws.realPath });
        const client = createQueueClient(rt);
        try {
          await client.initialize({ experimentalApi: true });
          const currentBinding = findActiveReviewBinding(db, {
            accountHash,
            hostId,
            agySessionKey: sessionKey,
            topicKey: reviewTopicKey,
            includePaused: true,
          });
          const pageData = await listRecentPersonalThreads({
            client,
            db,
            accountHash,
            hostId,
            agySessionKey: sessionKey,
            workspaceKey: ws.workspaceKey,
            topicKey: reviewTopicKey,
            query: args.query || '',
            page: args.page || 1,
            pageSize: args.pageSize || DEFAULTS.pickerPageSize,
            purpose: args.purpose || (currentBinding ? 'rebind' : 'bind'),
            menuVersion: currentBinding ? (currentBinding.revision + 1) : 1,
          });
          return ok(CODES.OK, {
            ...pageData,
            currentBinding: currentBinding ? {
              bindingId: currentBinding.binding_id,
              status: currentBinding.status,
              title: currentBinding.display_title,
              targetThreadShort: shortId(currentBinding.target_thread_id, 8),
            } : null,
          });
        } finally {
          await client.close().catch(() => {});
        }
      }

      if (args.action === 'cancel_picker') {
        if (!args.pickerId) throw new BridgeError(CODES.INVALID_INPUT, 'cancel_picker 必须提供 pickerId');
        const { accountHash } = await resolveCurrentAccountHash(ws.realPath);
        const res = cancelPickerSnapshot({
          db,
          pickerId: args.pickerId,
          accountHash,
          hostId,
          agySessionKey: sessionKey,
          topicKey: reviewTopicKey,
        });
        return ok(CODES.OK, { ...res, note: '已取消选择，原绑定保持不变' });
      }

      if (args.action === 'bind_by_title') {
        const title = String(args.targetTitle || args.query || '').trim();
        if (!title) throw new BridgeError(CODES.INVALID_INPUT, 'bind_by_title 必须提供 targetTitle');
        const { accountHash } = await resolveCurrentAccountHash(ws.realPath);
        const rt = resolveRuntimeCandidate({ workspace: ws.realPath });
        const client = clientOverride || createQueueClient(rt);
        try {
          if (!clientOverride) await client.initialize({ experimentalApi: true });
          const currentBinding = findActiveReviewBinding(db, {
            accountHash, hostId, agySessionKey: sessionKey, topicKey: reviewTopicKey, includePaused: true,
          });
          const matchRes = await matchPersonalThreadByTitle({
            client, db, queryTitle: title, accountHash, hostId, agySessionKey: sessionKey,
            workspaceKey: ws.workspaceKey, topicKey: reviewTopicKey,
            purpose: currentBinding ? 'rebind' : 'bind',
            menuVersion: currentBinding ? (currentBinding.revision + 1) : 1,
            page: args.page || 1,
            pageSize: args.pageSize || DEFAULTS.pickerPageSize,
          });
          if (matchRes.status !== 'unique_exact') {
            return ok(CODES.NEEDS_SELECTION, {
              matchStatus: matchRes.status,
              reasonCode: matchRes.code,
              searchComplete: matchRes.searchComplete,
              ...matchRes.menu,
            });
          }
          const { saved, reusedExisting } = await bindVerifiedPersonalTarget({
            db, client, accountHash, hostId, sessionKey, ws, topicKey: reviewTopicKey,
            targetThreadId: matchRes.match.threadId,
            displayTitle: args.displayTitle || matchRes.match.rawTitle || matchRes.match.titleSanitized,
            designRef: args.designRef || null,
            allowedArtifactRoots: args.allowedArtifactRoots || null,
          });
          return ok(CODES.OK, {
            paired: true,
            reusedExisting,
            sent: false,
            deliveryState: 'bound_not_sent',
            deliveryLabel: '已绑定，未发送',
            bindingId: saved.binding_id,
            revision: saved.revision,
            title: saved.display_title,
            targetThreadShort: shortId(saved.target_thread_id, 8),
            targetWorkspaceShort: saved.target_workspace_short,
          });
        } finally {
          if (!clientOverride) await client.close().catch(() => {});
        }
      }

      if (args.action === 'create_personal') {
        const { accountHash } = await resolveCurrentAccountHash(ws.realPath);
        return await handleCreatePersonalThreadAndOptionallySend({
          db, ws, accountHash, hostId, sessionKey, topicKey: reviewTopicKey,
          newTitle: args.targetTitle || args.topicTitle || args.displayTitle || null,
          pendingTask: null,
          allowedArtifactRoots: args.allowedArtifactRoots || null,
          clientOverride,
        });
      }

      if (args.action === 'pick_review') {
        if (!args.pickerId || (args.choice === undefined && !args.candidateRef)) {
          throw new BridgeError(CODES.INVALID_INPUT, 'pick_review 必须提供 pickerId 与 choice（1–3 或 4）');
        }
        const { accountHash } = await resolveCurrentAccountHash(ws.realPath);
        const sel = selectFromPickerSnapshot({
          db,
          pickerId: args.pickerId,
          menuVersion: args.menuVersion ?? null,
          choice: args.choice ?? null,
          ref: args.candidateRef || null,
          accountHash,
          hostId,
          agySessionKey: sessionKey,
          topicKey: reviewTopicKey,
        });
        if (sel.action === 'create_new') {
          return await handleCreatePersonalThreadAndOptionallySend({
            db, ws, accountHash, hostId, sessionKey, topicKey: reviewTopicKey,
            newTitle: args.targetTitle || args.topicTitle || args.displayTitle || null,
            pendingTask: sel.pendingReview || null,
            allowedArtifactRoots: args.allowedArtifactRoots || null,
            clientOverride,
          });
        }
        const { picked, purpose, pendingReview } = sel;
        const rt = resolveRuntimeCandidate({ workspace: ws.realPath });
        const client = clientOverride || createQueueClient(rt);
        try {
          if (!clientOverride) await client.initialize({ experimentalApi: true });
          const verified = await verifyPersonalTargetThread(client, picked.threadId);
          const cap = await probeQueueCapability({ client, targetThreadId: verified.threadId });
          const targetWs = verified.cwdRaw ? (() => {
            try { return canonicalizeWorkspace(verified.cwdRaw); } catch { return null; }
          })() : null;
          const saved = upsertReviewBinding(db, {
            accountHash,
            hostId,
            agySessionKey: sessionKey,
            sourceWorkspaceKey: ws.workspaceKey,
            topicKey: reviewTopicKey,
            targetWorkspaceKey: targetWs?.workspaceKey || null,
            targetWorkspaceShort: targetWs?.shortName || verified.cwdShort,
            targetWorkspacePath: verified.cwdRaw,
            targetThreadId: verified.threadId,
            deliveryMode: cap.supported ? 'queue_rpc' : 'unavailable',
            status: cap.supported ? 'active' : 'unavailable',
            displayTitle: args.displayTitle || args.topicTitle || verified.titleSanitized,
            designRef: args.designRef || null,
            allowedArtifactRoots: args.allowedArtifactRoots || null,
            lastError: cap.supported ? null : (cap.reason || 'QUEUE_UNSUPPORTED'),
          });
          return ok(CODES.OK, {
            paired: true,
            sent: false,
            deliveryState: 'bound_not_sent',
            deliveryLabel: '已绑定，未发送',
            purpose,
            hasPendingTask: Boolean(pendingReview),
            pendingReview: pendingReview || null,
            bindingId: saved.binding_id,
            revision: saved.revision,
            status: saved.status,
            deliveryMode: saved.delivery_mode,
            title: saved.display_title,
            targetThreadShort: shortId(saved.target_thread_id, 8),
            targetWorkspaceShort: saved.target_workspace_short,
            topicKey: saved.topic_key,
            perTurnReadOnlyEnforced: false,
            note: cap.supported
              ? '已绑定原 Codex 对话（未发送消息）。后续普通审核与出方案将优先无抢占排入该原对话。'
              : '已绑定，但当前运行时暂不支持自动队列投递，不会改投分支。',
          });
        } finally {
          if (!clientOverride) await client.close().catch(() => {});
        }
      }

      if (args.action === 'pair_review') {
        const { accountHash } = await resolveCurrentAccountHash(ws.realPath);
        let resolvedThreadId = null;
        if (args.targetThreadId && String(args.targetThreadId).trim()) {
          resolvedThreadId = String(args.targetThreadId).trim();
        } else if (args.candidateRef) {
          const cand = getCandidate(db, args.candidateRef, accountHash, ws.workspaceKey);
          if (!cand) throw new BridgeError(CODES.CANDIDATE_EXPIRED, '候选句柄无效或已过期，请重新执行 list/recent');
          resolvedThreadId = cand.thread_id;
        } else {
          throw new BridgeError(CODES.INVALID_INPUT, 'pair_review 必须提供 targetThreadId 或 candidateRef');
        }
        const rt = resolveRuntimeCandidate({ workspace: ws.realPath });
        const client = createQueueClient(rt);
        try {
          await client.initialize({ experimentalApi: true });
          const verified = await verifyPersonalTargetThread(client, resolvedThreadId);
          const cap = await probeQueueCapability({ client, targetThreadId: verified.threadId });
          const targetWs = verified.cwdRaw ? (() => {
            try { return canonicalizeWorkspace(verified.cwdRaw); } catch { return null; }
          })() : null;
          const saved = upsertReviewBinding(db, {
            accountHash,
            hostId,
            agySessionKey: sessionKey,
            sourceWorkspaceKey: ws.workspaceKey,
            topicKey: reviewTopicKey,
            targetWorkspaceKey: targetWs?.workspaceKey || null,
            targetWorkspaceShort: targetWs?.shortName || verified.cwdShort,
            targetWorkspacePath: verified.cwdRaw,
            targetThreadId: verified.threadId,
            deliveryMode: cap.supported ? 'queue_rpc' : 'unavailable',
            status: cap.supported ? 'active' : 'unavailable',
            displayTitle: args.displayTitle || args.topicTitle || verified.titleSanitized,
            designRef: args.designRef || null,
            allowedArtifactRoots: args.allowedArtifactRoots || null,
            lastError: cap.supported ? null : (cap.reason || 'QUEUE_UNSUPPORTED'),
          });
          return ok(CODES.OK, {
            paired: true,
            bindingId: saved.binding_id,
            revision: saved.revision,
            status: saved.status,
            deliveryMode: saved.delivery_mode,
            agySessionShort: shortId(sessionKey, 8),
            targetThreadShort: shortId(saved.target_thread_id, 8),
            targetWorkspaceShort: saved.target_workspace_short,
            topicKey: saved.topic_key,
            displayTitle: saved.display_title,
            perTurnReadOnlyEnforced: false,
            note: cap.supported
              ? '已绑定原 Codex 对话（未修改原对话 owner 与配置）。'
              : '已绑定，但当前运行时暂不支持自动队列投递，未新建聊天。',
          });
        } finally {
          await client.close().catch(() => {});
        }
      }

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
        'requestId', 'workspace', 'agySessionKey', 'intent', 'route', 'taskKind',
        'topicId', 'topicTitle', 'topicKey',
        'bindingId', 'explicitIsolation', 'explicitFork', 'parentJobId', 'artifactHash', 'roundLabel',
        'targetCanReadFiles', 'materialRefs',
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
      const { sessionKey } = resolveSessionIdentity(args, { hostMeta, required: true });
      const { accountHash } = await resolveCurrentAccountHash(ws.realPath);
      const db = openStore();
      const hostId = resolveHostId();
      const topicKey = (typeof args.topicKey === 'string' && args.topicKey.trim())
        ? args.topicKey.trim()
        : args.topicId || null;

      // 服务端统一守卫：先检查会话绑定，拦截模型擅自 fork / new / blindReview
      const preRoute = decideRoute({
        db,
        accountHash,
        workspaceKey: ws.workspaceKey,
        sessionKey,
        hostId,
        intent: args.intent,
        route: args.route || 'auto',
        topicId: topicKey,
        topicTitle: args.topicTitle || null,
        bindingId: args.bindingId || null,
        explicitIsolation: args.explicitIsolation === true,
        replyToJobId: args.replyToJobId || null,
        sourceRef: args.sourceRef || null,
        headCommit: ws.headCommit,
        reviewMode: args.reviewMode || null,
        reviewCycleId: args.reviewCycleId || null,
      });

      if (preRoute.route === 'boundReview') {
        const binding = getReviewBindingById(db, preRoute.bindingId);
        const effTaskKind = args.taskKind
          || (args.reviewMode === 'verify' ? 'verify' : (args.intent === 'design' ? 'plan' : 'review'));
        const res = await submitBoundReview({
          requestId: args.requestId,
          workspace: ws.realPath,
          binding,
          intent: args.intent,
          taskKind: effTaskKind,
          handoff: args.handoff,
          sessionKey,
          accountHash,
          hostId,
          reviewMode: args.reviewMode || null,
          designRef: args.designRef || null,
          parentJobId: args.parentJobId || null,
          artifactHash: args.artifactHash || null,
          roundLabel: args.roundLabel || 'R1',
          targetCanReadFiles: args.targetCanReadFiles !== false,
          materialRefs: Array.isArray(args.materialRefs) ? args.materialRefs : [],
          client: clientOverride,
        });
        return ok(res.code, res.data);
      }

      // 严禁日常请求未绑定时擅自走 fork 分支（复现 R2 根因）
      if ((preRoute.route === 'fork' || args.sourceRef) && args.explicitFork !== true) {
        throw new BridgeError(
          CODES.REVIEW_BINDING_REQUIRED,
          '当前 AGY 对话尚未绑定 Codex 对话。禁止擅自创建历史分支；请改用 codex_collab（会展示最近 3 个个人对话与固定 4 新建菜单）'
        );
      }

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
        sessionKey,
        accountHash,
      });
      return ok(res.code, res.data);
    }

    if (name === 'codex_job') {
      rejectUnknownKeys(args, new Set(['action', 'jobId', 'workspace', 'agySessionKey', 'waitMs', 'cursor']));
      const autoWait = args.action === 'wait_auto';
      if (autoWait && (!args.workspace || 'waitMs' in args || 'cursor' in args)) {
        throw new BridgeError(CODES.INVALID_INPUT, 'wait_auto 需要原 workspace，等待预算由宿主管理，不接受 waitMs 或 cursor');
      }
      const ws = args.workspace ? canonicalizeWorkspace(args.workspace) : null;
      const { sessionKey } = resolveSessionIdentity(args, { hostMeta, required: autoWait });
      const { accountHash } = await resolveCurrentAccountHash(ws?.realPath || null);
      const db = openStore();
      const job = getJob(db, args.jobId);
      // 跨账号/跨工作区保护：一律返回 JOB_NOT_FOUND，绝不泄露标题、内容与任务存在性
      if (!job || job.account_hash !== accountHash || (ws && job.workspace_key !== ws.workspaceKey)) {
        throw new BridgeError(CODES.JOB_NOT_FOUND, '未找到指定任务');
      }
      if (job.route === 'boundReview' && job.session_key && sessionKey && job.session_key !== sessionKey) {
        throw new BridgeError(CODES.JOB_NOT_FOUND, '未找到指定任务');
      }

      if (autoWait) {
        if (job.route !== 'boundReview' || job.session_key !== sessionKey) {
          throw new BridgeError(CODES.JOB_NOT_FOUND, '未找到指定回审任务');
        }
        const data = await waitForBoundReviewWindow({job, accountHash, client:clientOverride, signal});
        return ok(CODES.OK, data);
      }
      if (job.route === 'boundReview') {
        if (args.action === 'status') {
          return ok(CODES.OK, formatBoundJobSummary(job, { observationSource: 'cache' }));
        }
        if (args.action === 'wait') {
          const data = await waitForBoundReview({
            jobId: args.jobId,
            waitMs: args.waitMs,
            accountHash,
            client: clientOverride,
          });
          return ok(CODES.OK, data);
        }
        if (args.action === 'result') {
          const data = await pollBoundReviewOnce({
            jobId: args.jobId,
            cursor: args.cursor || 0,
            accountHash,
            client: clientOverride,
            deepScan: (args.cursor || 0) === 0,
          });
          return ok(data.code || CODES.OK, data);
        }
        if (args.action === 'cancel') {
          const data = await cancelBoundReviewJob({
            jobId: args.jobId,
            accountHash,
            client: clientOverride,
          });
          return ok(CODES.OK, data);
        }
        throw new BridgeError(CODES.INVALID_INPUT, `不支持的 action: ${args.action}`);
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
