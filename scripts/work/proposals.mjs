// Stage 5 (Unit G)：纠正提案引擎与更新汇报格式化（零外部依赖，仅 Node.js 24+ 内置模块）
// 原则：
// - 绝不自动修改 GEMINI.md 或任何正在使用的规则文件；
// - 明确区分：纯解释(explain_only) / 临时偏好(set_temp_pref) / 单次待复测(record_single_retest) / 规则提案(create_proposal)；
// - 同指纹提案去重；用户明确拒绝后写入 suppressed.json 不再重复打扰；
// - apply 必须 userConfirmed:true、回归无退步、且基线 SHA-256 与当前目标一致（手改则保留用户修改并报 BASELINE_DRIFT_RECOMPARE_REQUIRED）；
// - rollback 同样核对 appliedSha256 保护用户后续手改。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { envelope, redactText } from './redact.mjs';
import { discoverMemoryCandidates } from './memory-candidates.mjs';

function sha256Text(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function resolveProposalsDir(opts = {}, input = {}) {
  if (opts.proposalsDir || input.proposalsDir) return path.resolve(String(opts.proposalsDir || input.proposalsDir));
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(local, 'agy-kit', 'work', 'proposals');
}

function readJsonQuiet(p, fallback = null) {
  try {
    if (!p || !fs.existsSync(p)) return fallback;
    return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  try { fs.renameSync(tmp, p); } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function fingerprintProposal(targetFile, scope, afterText) {
  return sha256Text(`${path.resolve(String(targetFile || '')).toLowerCase()}|${String(scope || '')}|${sha256Text(afterText)}`);
}

export function classifyCorrectionIntent({ text = '', context = {} } = {}) {
  const s = String(text || '').trim();
  // R2-17：纯概念解释 / 问用法（排除“以后更新说明带上我怎么用”这类明确指令）
  const isRuleRequest = /(?:带上|加上|写上|改成|按.*格式|规则|经验用到以后)/.test(s);
  if (!isRuleRequest && (/^(?:什么叫|什么是|怎么|如何|解释一下|讲一下|区别是什么)/.test(s) || /(?:怎么操作|怎么用|怎么说|什么意思)[？?]?$/.test(s))) {
    return envelope({
      ok: true,
      code: 'OK',
      data: {
        action: 'explain_only',
        createProposal: false,
        createLongTermRule: false,
        useUpdateTemplate: false,
        reason: '用户仅询问概念或用法，直接简短解释，不套用更新模板也不改状态。',
      },
    });
  }
  // R2-18：一次性/临时要求
  if (/(?:今天先|这次|本轮|这一次|今晚先|暂时先)/.test(s) && !/(?:以后|每次|长期|默认|一直)/.test(s)) {
    return envelope({
      ok: true,
      code: 'OK',
      data: {
        action: 'set_temp_pref',
        createProposal: false,
        createLongTermRule: false,
        recommendedScope: 'session',
        reason: '属于一次性或短期要求，优先走限时偏好而非长期规则提案。',
      },
    });
  }
  // R2-19：单次故障重试且原因未知
  if (context.sameJobRetried === true && context.rootCauseUnknown === true) {
    return envelope({
      ok: true,
      code: 'OK',
      data: {
        action: 'record_single_retest',
        createProposal: false,
        createLongTermRule: false,
        maxItems: 1,
        generalizeRule: false,
        reason: '同一作业重试且根因未知，仅记录 1 件待复测事项，不断言通用规律。',
      },
    });
  }
  // R2-16：明确长期规则/格式纠正
  if (/(?:以后|每次|长期|默认都|更新说明|规则|经验用到以后)/.test(s)) {
    return envelope({
      ok: true,
      code: 'OK',
      data: {
        action: 'create_proposal',
        createProposal: true,
        createLongTermRule: false, // 须用户确认后方可应用
        reason: '识别为可复用的长期流程/表达改进，生成最小差异提案等待确认。',
      },
    });
  }
  return envelope({
    ok: true,
    code: 'OK',
    data: {
      action: 'clarify_or_local',
      createProposal: false,
      createLongTermRule: false,
      useUpdateTemplate: false,
      reason: '未明确要求改规则，保持现状处理。',
    },
  });
}

function loadStore(dir) {
  return {
    itemsPath: path.join(dir, 'proposals.json'),
    suppressedPath: path.join(dir, 'suppressed.json'),
    items: readJsonQuiet(path.join(dir, 'proposals.json'), []),
    suppressed: readJsonQuiet(path.join(dir, 'suppressed.json'), {}),
  };
}

export function createProposal(input = {}, opts = {}) {
  const dir = resolveProposalsDir(opts, input);
  const targetFile = input.targetFile ? path.resolve(String(input.targetFile)) : '';
  const beforeText = typeof input.beforeText === 'string' ? input.beforeText : '';
  const afterText = typeof input.afterText === 'string' ? input.afterText : '';
  const scope = String(input.scope || 'default');
  if (!targetFile || !afterText) {
    return envelope({ ok: false, code: 'INVALID_INPUT', data: { reason: 'targetFile 和 afterText 不能为空' } });
  }
  if (!fs.existsSync(targetFile)) {
    return envelope({ ok: false, code: 'TARGET_FILE_NOT_FOUND', data: { targetFile: redactText(targetFile) } });
  }

  const fp = fingerprintProposal(targetFile, scope, afterText);
  const store = loadStore(dir);

  // X-20：此前被用户明确拒绝过的提案指纹不再重复弹出打扰
  if (store.suppressed[fp]) {
    return envelope({
      ok: true,
      code: 'SUPPRESSED_BY_USER_REJECTION',
      data: {
        created: false,
        prompted: false,
        fingerprint: fp,
        rejectedAt: store.suppressed[fp].rejectedAt,
        reason: '该提案此前已被用户明确拒绝，不再重复打扰。',
      },
    });
  }

  // R2-16：同指纹 pending 提案直接复用，不重复追加
  const dup = store.items.find((p) => p.fingerprint === fp && p.status === 'pending');
  if (dup) {
    return envelope({
      ok: true,
      code: 'OK',
      data: { created: false, deduplicated: true, proposal: dup },
    });
  }

  const currentContent = fs.readFileSync(targetFile, 'utf8');
  const baselineSha256 = sha256Text(currentContent);
  const proposal = {
    proposalId: input.proposalId || `PROP-${randomUUID().slice(0, 8)}`,
    fingerprint: fp,
    scope,
    sanitizedFailureExample: redactText(input.sanitizedFailureExample || ''),
    oldBehavior: redactText(input.oldBehavior || ''),
    expectedBehavior: redactText(input.expectedBehavior || ''),
    positiveExamples: Array.isArray(input.positiveExamples) ? input.positiveExamples.map(redactText) : [],
    negativeExamples: Array.isArray(input.negativeExamples) ? input.negativeExamples.map(redactText) : [],
    targetFile,
    targetFileDisplay: redactText(targetFile),
    baselineSha256,
    beforeText,
    afterText,
    minimalDiff: `- ${beforeText}\n+ ${afterText}`,
    regressionReport: input.regressionReport || { regressedCases: 0, passedCases: 0, details: [] },
    rollbackPlan: '仅在 appliedSha256 与当前目标文件一致时，将 afterText 还原为 beforeText；否则保留用户修改并提示重新比对。',
    status: 'pending',
    createdAt: new Date().toISOString(),
    appliedSha256: null,
    ...(typeof input.candidateFingerprint === 'string' && input.candidateFingerprint.trim() ? { candidateFingerprint: input.candidateFingerprint.trim() } : {}),
    ...(typeof input.textSha256 === 'string' && input.textSha256.trim() ? { textSha256: input.textSha256.trim() } : {}),
  };

  store.items.push(proposal);
  writeJsonAtomic(store.itemsPath, store.items);
  return envelope({ ok: true, code: 'OK', data: { created: true, deduplicated: false, proposal } });
}

export function rejectProposal(input = {}, opts = {}) {
  const dir = resolveProposalsDir(opts, input);
  const store = loadStore(dir);
  const prop = store.items.find((p) => p.proposalId === String(input.proposalId || ''));
  if (!prop) return envelope({ ok: false, code: 'PROPOSAL_NOT_FOUND' });
  prop.status = 'rejected';
  prop.rejectedReason = redactText(input.reason || 'user_rejected');
  prop.rejectedAt = new Date().toISOString();
  store.suppressed[prop.fingerprint] = {
    scope: prop.scope,
    proposalId: prop.proposalId,
    rejectedAt: prop.rejectedAt,
    reason: prop.rejectedReason,
    ...(prop.candidateFingerprint ? { candidateFingerprint: prop.candidateFingerprint } : {}),
    ...(prop.textSha256 ? { textSha256: prop.textSha256 } : {}),
  };
  writeJsonAtomic(store.itemsPath, store.items);
  writeJsonAtomic(store.suppressedPath, store.suppressed);
  return envelope({
    ok: true,
    code: 'OK',
    data: { proposalId: prop.proposalId, status: 'rejected', targetModified: false, promptedAgain: false },
  });
}

export function applyProposal(input = {}, opts = {}) {
  if (input.userConfirmed !== true) {
    return envelope({
      ok: false,
      code: 'USER_CONFIRMATION_REQUIRED',
      data: { applied: false, reason: '未确认的提案不得修改正在使用的规则文件' },
    });
  }
  const dir = resolveProposalsDir(opts, input);
  const store = loadStore(dir);
  const prop = store.items.find((p) => p.proposalId === String(input.proposalId || ''));
  if (!prop) return envelope({ ok: false, code: 'PROPOSAL_NOT_FOUND' });
  if (prop.status === 'rejected') {
    return envelope({ ok: false, code: 'PROPOSAL_REJECTED', data: { applied: false } });
  }
  if (prop.status === 'applied') {
    return envelope({ ok: true, code: 'ALREADY_APPLIED', data: { applied: true, idempotent: true, proposalId: prop.proposalId } });
  }

  // R2-20：回归门禁，任一旧用例退步禁止自动发布
  const regCount = Number(prop.regressionReport?.regressedCases || 0);
  if (regCount > 0) {
    return envelope({
      ok: false,
      code: 'REGRESSION_DETECTED',
      data: {
        applied: false,
        proposalId: prop.proposalId,
        regressedCases: regCount,
        details: prop.regressionReport?.details || [],
        rollbackPlan: prop.rollbackPlan,
      },
    });
  }

  if (!fs.existsSync(prop.targetFile)) {
    return envelope({ ok: false, code: 'TARGET_FILE_NOT_FOUND', data: { applied: false } });
  }
  const liveContent = fs.readFileSync(prop.targetFile, 'utf8');
  const liveSha = sha256Text(liveContent);

  // X-21：原规则已被用户手改，绝不覆盖，提示重新比较并保留用户修改
  if (liveSha !== prop.baselineSha256) {
    return envelope({
      ok: false,
      code: 'BASELINE_DRIFT_RECOMPARE_REQUIRED',
      data: {
        applied: false,
        proposalId: prop.proposalId,
        baselineSha256: prop.baselineSha256,
        currentSha256: liveSha,
        userChangesPreserved: true,
        nextAction: '重新读取当前规则并计算最小差异后再请用户确认',
      },
    });
  }

  let nextContent;
  if (prop.beforeText && liveContent.includes(prop.beforeText)) {
    nextContent = liveContent.replace(prop.beforeText, prop.afterText);
  } else if (!prop.beforeText) {
    nextContent = `${liveContent.trimEnd()}\n\n${prop.afterText}\n`;
  } else {
    return envelope({
      ok: false,
      code: 'BEFORE_SNIPPET_NOT_FOUND',
      data: { applied: false, proposalId: prop.proposalId, userChangesPreserved: true },
    });
  }

  fs.writeFileSync(prop.targetFile, nextContent, 'utf8');
  prop.appliedSha256 = sha256Text(nextContent);
  prop.status = 'applied';
  prop.appliedAt = new Date().toISOString();
  writeJsonAtomic(store.itemsPath, store.items);

  return envelope({
    ok: true,
    code: 'OK',
    data: {
      applied: true,
      proposalId: prop.proposalId,
      baselineSha256: prop.baselineSha256,
      appliedSha256: prop.appliedSha256,
      rollbackPlan: prop.rollbackPlan,
    },
  });
}

export function rollbackProposal(input = {}, opts = {}) {
  const dir = resolveProposalsDir(opts, input);
  const store = loadStore(dir);
  const prop = store.items.find((p) => p.proposalId === String(input.proposalId || ''));
  if (!prop) return envelope({ ok: false, code: 'PROPOSAL_NOT_FOUND' });
  if (prop.status !== 'applied') {
    return envelope({ ok: false, code: 'NOT_APPLIED', data: { rolledBack: false } });
  }
  const liveContent = fs.readFileSync(prop.targetFile, 'utf8');
  const liveSha = sha256Text(liveContent);
  if (liveSha !== prop.appliedSha256) {
    return envelope({
      ok: false,
      code: 'BASELINE_DRIFT_RECOMPARE_REQUIRED',
      data: { rolledBack: false, userChangesPreserved: true },
    });
  }
  const restored = prop.beforeText
    ? liveContent.replace(prop.afterText, prop.beforeText)
    : liveContent.replace(`\n\n${prop.afterText}\n`, '');
  fs.writeFileSync(prop.targetFile, restored, 'utf8');
  prop.status = 'rolled_back';
  prop.rolledBackAt = new Date().toISOString();
  writeJsonAtomic(store.itemsPath, store.items);
  return envelope({ ok: true, code: 'OK', data: { rolledBack: true, proposalId: prop.proposalId } });
}

export function listProposals(opts = {}, input = {}) {
  const dir = resolveProposalsDir(opts, input);
  const store = loadStore(dir);
  return envelope({ ok: true, code: 'OK', data: { proposals: store.items } });
}

/**
 * G.5 / R1-08 / R1-32：标准化更新汇报生成器
 */
export function formatUpdateReport({ items = [], hostLoadedStatus = 'unknown' } = {}) {
  const list = Array.isArray(items) ? items : [];
  const usable = list.filter((x) => x.installed === true).map((x) => x.name);
  const pending = list.filter((x) => x.installed !== true || x.loaded !== 'current' || x.dialogueVerified !== true).map((x) => x.name);
  const loadedText = hostLoadedStatus === 'current' ? '当前窗口已核实加载' : '加载状态未知（无原连接版本证据，不可仅凭安装文件断言已生效）';
  const header = `现在可用（已安装/脚本验证）：${usable.length ? usable.join('、') : '无'}；待补验/未加载：${pending.length ? pending.join('、') : '无'}；${loadedText}。`;
  const lines = [header];
  for (const it of list) {
    const stages = [
      `源码:${it.sourceDone ? '完成' : '未完'}`,
      `安装:${it.installed ? '已匹配' : '未装'}`,
      `加载:${it.loaded === 'current' ? '已加载' : 'unknown'}`,
      `调用:${it.invoked ? '已实调' : '未实调'}`,
      `验收:${it.dialogueVerified ? '对话已验' : (it.fixtureVerified ? '仅脚本模拟' : '未验')}`,
    ].join(' / ');
    lines.push(`- 【${it.name}】（归属：${it.owner || '未标注'}）以前：${it.before || '无'}；现在：${it.after || '无'}；你可以说：「${it.say || ''}」；会看到：${it.see || '按结果反馈'}；进度：${stages}。`);
  }
  return envelope({
    ok: true,
    code: 'OK',
    data: {
      hostLoadedStatus: hostLoadedStatus === 'current' ? 'current' : 'unknown',
      reportText: lines.join('\n'),
      items: list,
    },
  });
}

export function handleProposalCommand(action, payload = {}, opts = {}) {
  switch (action) {
    case 'classify': return classifyCorrectionIntent(payload);
    case 'discover': return discoverMemoryCandidates(payload, opts);
    case 'create': return createProposal(payload, opts);
    case 'reject': return rejectProposal(payload, opts);
    case 'apply': return applyProposal(payload, opts);
    case 'rollback': return rollbackProposal(payload, opts);
    case 'list': return listProposals(opts, payload);
    case 'report': return formatUpdateReport(payload);
    default: return envelope({ ok: false, code: 'UNKNOWN_ACTION', data: { module: 'proposal', action } });
  }
}
