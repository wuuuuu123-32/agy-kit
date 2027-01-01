import os from 'node:os';
import path from 'node:path';

export const BRIDGE_VERSION = '2.0.0';
export const CLIENT_NAME = 'agy-codex-bridge';

export const DEFAULTS = Object.freeze({
  model: 'gpt-6.3-astra',
  effort: 'high',
  route: 'auto',
  contextMode: 'evidence',
  maxConcurrent: 1,
  maxConsultTurns: 1,
  maxDiscussTurns: 2,
  maxEvidenceBytes: 49152,
  resultRetentionDays: 7,
  rolloverTurnThreshold: 12,
  candidateTtlMs: 30 * 60 * 1000,
  pickerTtlMs: 10 * 60 * 1000,
  pickerPageSize: 3,
  pickerNewOptionNumber: 4,
  pendingCreateTtlMs: 30 * 60 * 1000,
  queuePollIntervalMs: 2000,
  queueSettleGraceMs: 20000,
  boundReviewWaitBudgetMs: 5 * 60 * 1000,
  boundTurnWaitBudgetMs: 20 * 60 * 1000,
  boundReviewBackoffScheduleMs: Object.freeze([2000, 3000, 5000, 8000, 10000]),
  boundReviewMaxTurnScanPages: 4,
  probeCacheTtlMs: 5 * 60 * 1000,
  maxWaitMs: 20000,
  defaultWaitMs: 15000,
  maxPageChars: 12000,
  workerHeartbeatMs: 2000,
  workerLeaseMs: 15000,
  rpcTimeoutMs: 30000,
  turnExecutionTimeoutMs: 10 * 60 * 1000,
  duplicateWindowMs: 60 * 1000,
});

export const INTENTS = Object.freeze([
  'design',
  'diagnose',
  'independent',
  'blindReview',
  'followup',
  'discuss',
]);

export const PURPOSES = Object.freeze([
  'production',
  'review',
  'independent',
  'e2e',
]);

export const REVIEW_MODES = Object.freeze(['verify']);

export const TASK_KINDS = Object.freeze([
  'review',
  'plan',
  'followup',
  'verify',
  'diagnose',
  'discuss',
]);

export const AUTO_ARCHIVE_SELF_TEST_DEFAULT = false;

export const ROUTES = Object.freeze(['auto', 'new', 'resume', 'fork', 'boundReview']);

export const REVIEW_BINDING_STATUSES = Object.freeze([
  'pending',
  'active',
  'paused',
  'revoked',
  'unavailable',
]);

export const DELIVERY_MODES = Object.freeze([
  'queue_rpc',
  'manual_handoff',
  'unavailable',
]);

export const REVIEW_DELIVERY_STATES = Object.freeze([
  'unpaired',
  'queued',
  'submitting',
  'delivered_queued',
  'reviewing',
  'verifying',
  'returned',
  'paused',
  'insufficient_material',
  'delivery_unknown',
  'target_unavailable',
  'cancelled',
]);

export const JOB_STATES = Object.freeze([
  'queued',
  'preparing',
  'submitting',
  'running',
  'cancelling',
  'completed',
  'interrupted',
  'uncertain',
  'delivery_unknown',
  'failed',
  'needs_selection',
]);

export const TERMINAL_JOB_STATES = new Set([
  'completed',
  'interrupted',
  'failed',
  'needs_selection',
]);

export const ACTIVE_JOB_STATES = new Set([
  'queued',
  'preparing',
  'submitting',
  'running',
  'cancelling',
]);

export const EFFORT_VALUES = Object.freeze([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
]);

export const HISTORY_SOURCE_KINDS = Object.freeze([
  'vscode',
  'appServer',
  'cli',
  'exec',
]);

export function resolveBridgeHome() {
  const override = process.env.AGY_CODEX_BRIDGE_DIR;
  if (override && override.trim()) {
    return path.resolve(override.trim());
  }
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'agy-kit', 'codex-bridge');
}

export function resolveBridgePaths() {
  const home = resolveBridgeHome();
  return {
    home,
    dbPath: path.join(home, 'bridge.sqlite'),
    runtimePath: path.join(home, 'runtime.json'),
    saltPath: path.join(home, 'salt.key'),
    masterKeyPath: path.join(home, 'master.dpapi'),
    resultsDir: path.join(home, 'results'),
    scratchCwd: path.join(home, 'scratch-cwd'),
    logsDir: path.join(home, 'logs'),
    probeCachePath: path.join(home, 'probe-cache.json'),
  };
}

export function resolveCodexHome() {
  if (process.env.CODEX_HOME && process.env.CODEX_HOME.trim()) {
    return path.resolve(process.env.CODEX_HOME.trim());
  }
  return path.join(os.homedir(), '.codex');
}
