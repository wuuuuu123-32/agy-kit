// 纯计算对账。外部完成、取回、内容验收彼此独立。
import { compareEvidence, workspaceKeyFor } from './evidence.mjs';

const stages = ['submitted', 'queued', 'running', 'completed', 'retrieved', 'validated', 'adopted'];
const terminal = new Set(['failed', 'cancelled', 'interrupted', 'discarded']);

export function isRegression(before, after) {
  return (terminal.has(before) && before !== after) ||
    (stages.indexOf(before) >= stages.indexOf('completed') && stages.indexOf(before) > stages.indexOf(after));
}

export function resolveJob(job, receipt) {
  const old = job.state;
  const state = typeof receipt === 'string' ? receipt : receipt?.state ?? receipt?.status;
  const jobAccount = job.accountHash || job.payload?.accountHash || null;
  const receiptAccount = (receipt && typeof receipt === 'object' && receipt.accountHash) ? receipt.accountHash : null;
  if (jobAccount && receiptAccount && String(jobAccount) !== String(receiptAccount)) {
    return 'uncertain';
  }
  const evidence = receipt?.resultDigest || job.payload?.resultDigest;
  const hasDigest = typeof evidence === 'string' && /^[a-f0-9]{64}$/i.test(evidence);
  if (receipt && ((receipt.jobId && receipt.jobId !== job.jobId) ||
      (receipt.backend && receipt.backend !== job.backend) ||
      (job.requestId && receipt.requestId && job.requestId !== receipt.requestId))) return 'uncertain';
  const next = state && !isRegression(old, state) ? state : old;
  if (stages.indexOf(next) >= stages.indexOf('retrieved') && !hasDigest) {
    return old === 'completed' ? 'completed' : 'uncertain';
  }
  return stages.includes(next) || terminal.has(next) ? next : 'uncertain';
}

export function reconcileTask(task, { currentDigests, receipts, workspaceRoot, observer } = {}) {
  const root = workspaceRoot && workspaceKeyFor(workspaceRoot) === task.workspaceKey ? workspaceRoot : null;
  const files = compareEvidence(task.evidence, root, workspaceRoot ? null : currentDigests, observer);
  const result = {
    ...files, active: [], completed: [], retrieved: [], uncertain: [], failed: [], jobs: [],
    readOnlyReconcile: true, overwrites: 0, submits: 0, resubmits: 0,
  };
  for (const job of task.jobRefs) {
    const jobAccount = job.accountHash || job.payload?.accountHash || null;
    const acctKey = jobAccount ? `${job.backend}:${jobAccount}:${job.jobId}` : null;
    const key = job.backend + ':' + job.jobId;
    const bareCount = task.jobRefs.filter(j => j.jobId === job.jobId).length;
    const pairCount = task.jobRefs.filter(j => j.backend === job.backend && j.jobId === job.jobId).length;
    let receipt = null;
    if (receipts) {
      if (acctKey && Object.hasOwn(receipts, acctKey)) {
        receipt = receipts[acctKey];
      } else if (Object.hasOwn(receipts, key)) {
        receipt = pairCount === 1 ? receipts[key] : { state: 'uncertain' };
      } else if (Object.hasOwn(receipts, job.jobId)) {
        receipt = bareCount === 1 ? receipts[job.jobId] : { state: 'uncertain' };
      }
    }
    const state = resolveJob(job, receipt);
    const bucket = terminal.has(state) ? 'failed' : state === 'uncertain' ? 'uncertain'
      : state === 'completed' ? 'completed'
      : stages.indexOf(state) >= stages.indexOf('retrieved') ? 'retrieved' : 'active';
    result[bucket].push(job.jobId);
    result.jobs.push({ backend: job.backend, jobId: job.jobId, state });
  }
  result.needsReview = Boolean(files.unknown.length || files.missing.length || files.recheck.length ||
    result.uncertain.length || result.failed.length || result.completed.length);
  return result;
}
