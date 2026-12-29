import fs from 'node:fs';
import path from 'node:path';
import { resolveBridgePaths } from './constants.mjs';

export const CODES = Object.freeze({
  OK: 'OK',
  ACCEPTED: 'ACCEPTED',
  INVALID_INPUT: 'INVALID_INPUT',
  BINARY_UNAVAILABLE: 'BINARY_UNAVAILABLE',
  AUTH_MISMATCH: 'AUTH_MISMATCH',
  PROVIDER_MISMATCH: 'PROVIDER_MISMATCH',
  MODEL_UNAVAILABLE: 'MODEL_UNAVAILABLE',
  EFFORT_UNAVAILABLE: 'EFFORT_UNAVAILABLE',
  POLICY_UNVERIFIED: 'POLICY_UNVERIFIED',
  PATH_DENIED: 'PATH_DENIED',
  REQUEST_CONFLICT: 'REQUEST_CONFLICT',
  NEEDS_SELECTION: 'NEEDS_SELECTION',
  THREAD_BUSY: 'THREAD_BUSY',
  THREAD_CHANGED: 'THREAD_CHANGED',
  ACCOUNT_MISMATCH: 'ACCOUNT_MISMATCH',
  NO_COMPLETED_ANCHOR: 'NO_COMPLETED_ANCHOR',
  ANSWER_UNCERTAIN: 'ANSWER_UNCERTAIN',
  MODEL_REROUTED: 'MODEL_REROUTED',
  NEEDS_INPUT: 'NEEDS_INPUT',
  DISCUSS_LIMIT_REACHED: 'DISCUSS_LIMIT_REACHED',
  JOB_NOT_FOUND: 'JOB_NOT_FOUND',
  CANDIDATE_EXPIRED: 'CANDIDATE_EXPIRED',
  REVIEW_NOT_BOUND: 'REVIEW_NOT_BOUND',
  REVIEW_PAUSED: 'REVIEW_PAUSED',
  REVIEW_BINDING_REQUIRED: 'REVIEW_BINDING_REQUIRED',
  DELIVERY_UNKNOWN: 'DELIVERY_UNKNOWN',
  TARGET_UNAVAILABLE: 'TARGET_UNAVAILABLE',
  PICKER_EXPIRED: 'PICKER_EXPIRED',
  PICKER_INVALID_CHOICE: 'PICKER_INVALID_CHOICE',
  MIXED_USER_TURN: 'MIXED_USER_TURN',
  QUEUE_UNSUPPORTED: 'QUEUE_UNSUPPORTED',
  SESSION_IDENTITY_MISSING: 'SESSION_IDENTITY_MISSING',
  SESSION_IDENTITY_MISMATCH: 'SESSION_IDENTITY_MISMATCH',
  TITLE_AMBIGUOUS: 'TITLE_AMBIGUOUS',
  TITLE_NOT_FOUND: 'TITLE_NOT_FOUND',
  SEARCH_INCOMPLETE: 'SEARCH_INCOMPLETE',
  QUERY_FAILED: 'QUERY_FAILED',
  PERSONAL_THREAD_REQUIRES_FIRST_MESSAGE: 'PERSONAL_THREAD_REQUIRES_FIRST_MESSAGE',
  CREATE_UNCERTAIN: 'CREATE_UNCERTAIN',
  SCOPE_EXPAND_CONFIRMATION_REQUIRED: 'SCOPE_EXPAND_CONFIRMATION_REQUIRED',
  BINDING_STALE: 'BINDING_STALE',
  RPC_ERROR: 'RPC_ERROR',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
});

export class BridgeError extends Error {
  constructor(code, message, data = undefined) {
    super(message);
    this.name = 'BridgeError';
    this.code = code || CODES.INTERNAL_ERROR;
    this.data = data;
  }
}

export function ok(code, data = {}) {
  return { ok: true, code: code || CODES.OK, data };
}

export function fail(code, message, data = undefined) {
  return {
    ok: false,
    code: code || CODES.INTERNAL_ERROR,
    data: {
      message: String(message || '操作失败'),
      ...(data && typeof data === 'object' ? data : {}),
    },
  };
}

export function toFailureResponse(err) {
  if (err instanceof BridgeError) {
    return fail(err.code, err.message, err.data);
  }
  const msg = err && typeof err.message === 'string'
    ? redactLogText(err.message).slice(0, 240)
    : '内部错误';
  return fail(CODES.INTERNAL_ERROR, msg);
}

const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{16,}/g,
  /Bearer\s+[A-Za-z0-9._\-+=/]{16,}/gi,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  /(?:api[_-]?key|secret|token|password)\s*[:=]\s*['"]?[^\s'",;]{8,}/gi,
];

export function redactLogText(text) {
  if (typeof text !== 'string') return '';
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }
  return out;
}

export function appendAuditLog(entry) {
  try {
    const { logsDir } = resolveBridgePaths();
    fs.mkdirSync(logsDir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const file = path.join(logsDir, `bridge-${day}.jsonl`);
    // 白名单字段，绝不写入提示词、正文、个人路径、账号、邮箱、令牌或原始 stderr
    const safe = {
      ts: new Date().toISOString(),
      event: typeof entry.event === 'string' ? entry.event.slice(0, 64) : 'event',
      jobId: typeof entry.jobId === 'string' ? entry.jobId.slice(0, 64) : undefined,
      topicId: typeof entry.topicId === 'string' ? entry.topicId.slice(0, 64) : undefined,
      state: typeof entry.state === 'string' ? entry.state.slice(0, 32) : undefined,
      code: typeof entry.code === 'string' ? entry.code.slice(0, 48) : undefined,
      route: typeof entry.route === 'string' ? entry.route.slice(0, 24) : undefined,
      durationMs: typeof entry.durationMs === 'number' ? Math.round(entry.durationMs) : undefined,
      binVersion: typeof entry.binVersion === 'string' ? entry.binVersion.slice(0, 32) : undefined,
      errorClass: typeof entry.errorClass === 'string' ? entry.errorClass.slice(0, 48) : undefined,
    };
    fs.appendFileSync(file, JSON.stringify(safe) + '\n', { encoding: 'utf8' });
  } catch {
    // 日志失败不阻塞主流程
  }
}

export function shortId(id, len = 8) {
  if (typeof id !== 'string' || !id) return null;
  if (id.length <= len) return id;
  if (id.length > 10 && len >= 8) {
    return `${id.slice(0, 4)}..${id.slice(-4)}`;
  }
  return id.slice(0, len);
}
