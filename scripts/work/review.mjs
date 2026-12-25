// ② Codex 持续复核与原设计者增量验收（零外部依赖，仅在显式调用时整理判据与证据回映）
import { createHash, randomUUID } from 'node:crypto';
import { ensureWritableDb, parseJsonSafe, withWorkDb } from './db.mjs';
import { envelope, isModuleEnabled, redactObject, redactText } from './redact.mjs';

const VALID_VERDICTS = new Set(['pass', 'fail', 'insufficient', 'not_applicable']);

export function saveDesignRef(input = {}, opts = {}) {
  if (!isModuleEnabled('review', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'review' } });
  }
  const designRef = input.designRef ? String(input.designRef) : `D-${randomUUID().slice(0, 8)}`;
  const criteria = Array.isArray(input.criteria) ? input.criteria : [];
  const normalized = criteria.map((c, idx) => ({
    id: String(c.id || `R${idx + 1}`),
    text: redactText(c.text || ''),
    origin: ['user', 'accepted_design', 'agy_suggestion'].includes(c.origin) ? c.origin : 'accepted_design',
  }));
  const answerDigest = input.answerDigest
    ? String(input.answerDigest)
    : (input.answerText ? createHash('sha256').update(String(input.answerText)).digest('hex') : null);

  return withWorkDb({ create: true, dbPath: opts.dbPath }, (db) => {
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    db.prepare(`
      INSERT INTO review_designs (
        design_ref, task_id, design_job_id, topic_id, thread_id, turn_id,
        answer_digest, baseline, criteria_version, criteria_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(design_ref) DO UPDATE SET
        task_id = excluded.task_id,
        design_job_id = excluded.design_job_id,
        topic_id = excluded.topic_id,
        thread_id = excluded.thread_id,
        turn_id = excluded.turn_id,
        answer_digest = excluded.answer_digest,
        baseline = excluded.baseline,
        criteria_version = excluded.criteria_version,
        criteria_json = excluded.criteria_json
    `).run(
      designRef,
      input.taskId || null,
      input.designJobId || null,
      input.topicId || null,
      input.threadId || null,
      input.turnId || null,
      answerDigest,
      input.baseline || null,
      input.criteriaVersion || 'v1',
      JSON.stringify(normalized),
      Date.now()
    );

    return envelope({
      ok: true,
      code: 'OK',
      data: {
        designRef,
        taskId: input.taskId || null,
        designJobId: input.designJobId || null,
        topicId: input.topicId || null,
        baseline: input.baseline || null,
        criteriaVersion: input.criteriaVersion || 'v1',
        criteria: normalized,
      },
    });
  });
}

export function collectChangeSet(input = {}) {
  const maxBytes = Number(input.maxBytes) > 0 ? Number(input.maxBytes) : 24576;
  const files = Array.isArray(input.files) ? input.files.map((f) => redactText(f)) : [];
  const tests = Array.isArray(input.tests) ? input.tests.map((t) => redactObject(t)) : [];
  const failures = Array.isArray(input.failures) ? input.failures.map((x) => redactText(x)) : [];
  const unverified = Array.isArray(input.unverified) ? input.unverified.map((x) => redactText(x)) : [];
  const omitted = [];

  let payload = { files, tests, failures, unverified };
  while (Buffer.byteLength(JSON.stringify(payload), 'utf8') > maxBytes && payload.failures.length > 0) {
    omitted.push({ field: 'failures', item: payload.failures.pop() });
  }
  while (Buffer.byteLength(JSON.stringify(payload), 'utf8') > maxBytes && payload.tests.length > 0) {
    omitted.push({ field: 'tests', item: payload.tests.pop() });
  }

  return envelope({
    ok: true,
    code: 'OK',
    data: {
      baseline: input.baseline || null,
      ...payload,
      omitted,
      truncated: omitted.length > 0,
    },
  });
}

/**
 * 将 Codex 返回的逐条判定回映到本地可核验证据：
 * - 缺乏可核验证据（例如只有 AGY 自述、没有测试/日志/回执编号）的 pass 强制降级为 insufficient！
 */
export function verifyReviewChecks(input = {}, opts = {}) {
  const localEvidenceIds = new Set(
    (Array.isArray(input.localEvidence) ? input.localEvidence : [])
      .filter((e) => e && e.id && e.kind !== 'self_claim' && e.verified !== false)
      .map((e) => String(e.id))
  );
  const rawChecks = Array.isArray(input.checks) ? input.checks : [];
  const results = [];
  const verdicts = {};
  const unresolved = [];
  let downgraded = 0;

  for (const c of rawChecks) {
    const id = String(c.id || '');
    const claimed = VALID_VERDICTS.has(c.verdict) ? c.verdict : 'insufficient';
    const refs = Array.isArray(c.evidence) ? c.evidence.map(String) : [];
    const matchedRefs = refs.filter((r) => localEvidenceIds.has(r));

    let finalVerdict = claimed;
    let reason = redactText(c.reason || '');
    let next = c.next ? redactText(c.next) : null;

    if (claimed === 'pass' && matchedRefs.length === 0) {
      finalVerdict = 'insufficient';
      downgraded += 1;
      reason = reason
        ? `${reason}（缺可核验本地证据，已由 pass 降级为 insufficient）`
        : '缺乏可核验本地实测证据，已由 pass 降级为 insufficient';
      next = next || `请补充 ${id} 的真实测试回执或运行证据`;
    }

    if (finalVerdict === 'fail' || finalVerdict === 'insufficient') {
      unresolved.push(id);
    }
    verdicts[id] = finalVerdict;
    results.push({
      id,
      claimedVerdict: claimed,
      verdict: finalVerdict,
      evidence: matchedRefs,
      reason,
      next,
    });
  }

  let designInfo = null;
  if (input.designRef) {
    designInfo = withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
      if (!db) return null;
      const row = db.prepare('SELECT * FROM review_designs WHERE design_ref = ?').get(String(input.designRef));
      if (!row) return null;
      return {
        designRef: row.design_ref,
        designJobId: row.design_job_id,
        baseline: row.baseline,
        criteria: parseJsonSafe(row.criteria_json, []),
      };
    });
  }

  return envelope({
    ok: true,
    code: 'OK',
    data: {
      designRef: input.designRef || null,
      reviewCycleId: input.reviewCycleId || null,
      designFound: Boolean(designInfo),
      verdicts,
      checks: results,
      unresolved,
      downgradedCount: downgraded,
      starts: Number(input.starts ?? 1),
    },
  });
}

export function handleReviewCommand(action, payload = {}, opts = {}) {
  switch (action) {
    case 'plan': return saveDesignRef(payload, opts);
    case 'collect': return collectChangeSet(payload);
    case 'verify': return verifyReviewChecks(payload, opts);
    default: return envelope({ ok: false, code: 'UNKNOWN_ACTION', data: { module: 'review', action } });
  }
}
