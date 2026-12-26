// ② Codex 持续复核与原设计者增量验收（零外部依赖，仅在显式调用时整理判据与证据回映）
import { createHash, randomUUID } from 'node:crypto';
import { ensureWritableDb, parseJsonSafe, withReadOnlyWorkDb, withWorkDb } from './db.mjs';
import { envelope, isModuleEnabled, redactObject, redactText } from './redact.mjs';
import { checkReceipt, workspaceKeyFor } from './evidence.mjs';

const VALID_VERDICTS = new Set(['pass', 'fail', 'insufficient', 'not_applicable']);

export function saveDesignRef(input = {}, opts = {}) {
  if (!isModuleEnabled('review', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'review' } });
  }
  const designRef = input.designRef ? String(input.designRef) : `D-${randomUUID().slice(0, 8)}`;
  const criteria = Array.isArray(input.criteria) ? input.criteria : [];
  const workspaceKey = input.workspace ? workspaceKeyFor(input.workspace) : null;
  const normalized = criteria.map((c, idx) => ({
    id: String(c.id || `R${idx + 1}`),
    text: redactText(c.text || ''),
    targetRef: c.targetRef || null,
    workspaceKey,
    allowSkip: c.allowSkip === true,
    origin: ['user', 'accepted_design', 'agy_suggestion'].includes(c.origin) ? c.origin : 'accepted_design',
  }));
  if (new Set(normalized.map(c => c.id)).size !== normalized.length ||
      normalized.some(c => !c.id.trim())) return envelope({ ok: false, code: 'INVALID_CRITERIA' });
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
        criteria_json = excluded.criteria_json,
        created_at = excluded.created_at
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

// 判据是核对的全集。缺失和重复均不可默认为通过。
export function verifyReviewChecks(input = {}, opts = {}) {
  if (!isModuleEnabled('review', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'review' } });
  }
  const design = input.designRef && withReadOnlyWorkDb(opts.dbPath, db => {
    const row = db?.prepare('SELECT * FROM review_designs WHERE design_ref = ?').get(String(input.designRef));
    return row && {
      designRef: row.design_ref, createdAt: row.created_at, criteriaVersion: row.criteria_version,
      criteria: parseJsonSafe(row.criteria_json, []),
    };
  });
  const checks = Array.isArray(input.checks) ? input.checks : [];
  const ids = new Set(checks.map(c => String(c?.id ?? '')));
  const criteria = design?.criteria?.length ? design.criteria : Array.from(ids, id => ({ id }));
  const expected = new Set(criteria.map(c => c.id));
  const unexpected = [...ids].filter(id => !expected.has(id));
  const evidence = Array.isArray(input.localEvidence) ? input.localEvidence : [];
  const results = [];
  for (const criterion of criteria) {
    const id = criterion.id;
    const entries = checks.filter(c => String(c?.id ?? '') === id);
    const c = entries.find(x => x?.verdict === 'fail') || entries[0] || {};
    const claimed = VALID_VERDICTS.has(c.verdict) ? c.verdict : 'insufficient';
    const refs = Array.isArray(c.evidence) ? [...new Set(c.evidence.map(String))] : [];
    const matched = refs.filter(ref => {
      const hits = evidence.filter(e => e?.id === ref);
      return hits.length === 1 && checkReceipt(hits[0], criterion, design, input);
    });
    let verdict = claimed;
    let reason = redactText(c.reason || '');
    if (!entries.length) reason = '原设计的这一项未提交检查结果';
    else if (entries.length > 1) {
      verdict = claimed === 'fail' ? 'fail' : 'insufficient';
      reason = '同一判据收到多份结果，请核对';
    } else if (claimed === 'pass' && !matched.length) {
      verdict = 'insufficient';
      reason = '缺少匹配当前文件和本轮判据的本地回执';
    } else if (claimed === 'not_applicable' && (!criterion.allowSkip || !reason.trim())) {
      verdict = 'insufficient';
      reason = '原判据不允许跳过或缺少理由';
    }
    results.push({ id, claimedVerdict: claimed, verdict, evidence: matched, reason,
      next: c.next ? redactText(c.next) : verdict === 'insufficient' ? '补充本项实测依据' : null });
  }
  const count = v => results.filter(c => c.verdict === v).length;
  const passed = count('pass'), failed = count('fail'), insufficient = count('insufficient');
  const notApplicable = count('not_applicable');
  const overall = failed ? 'fail' : !design?.criteria?.length || !passed || insufficient ||
    unexpected.length || expected.size !== criteria.length ? 'insufficient' : 'pass';
  return envelope({ data: {
    designRef: input.designRef || null, reviewCycleId: input.reviewCycleId || null,
    designFound: Boolean(design), overall, required: results.length - notApplicable,
    passed, failed, insufficient, notApplicable, unexpected,
    verdicts: Object.fromEntries(results.map(c => [c.id, c.verdict])), checks: results,
    unresolved: results.filter(c => ['fail', 'insufficient'].includes(c.verdict)).map(c => c.id),
    downgradedCount: results.filter(c => c.claimedVerdict !== c.verdict).length,
    starts: Number.isSafeInteger(input.starts) ? input.starts : null,
  } });
}

export function handleReviewCommand(action, payload = {}, opts = {}) {
  switch (action) {
    case 'plan': return saveDesignRef(payload, opts);
    case 'collect': return collectChangeSet(payload);
    case 'verify': return verifyReviewChecks(payload, opts);
    default: return envelope({ ok: false, code: 'UNKNOWN_ACTION', data: { module: 'review', action } });
  }
}
