// 提案与候选扫描共用分类及本地文件约定，不导入两个命令入口。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { envelope } from './redact.mjs';

export function resolveProposalsDir(opts = {}, input = {}) {
  if (opts.proposalsDir || input.proposalsDir) return path.resolve(String(opts.proposalsDir || input.proposalsDir));
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(local, 'agy-kit', 'work', 'proposals');
}

export function readJsonQuiet(p, fallback = null) {
  try {
    if (!p || !fs.existsSync(p)) return fallback;
    return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  try { fs.renameSync(tmp, p); } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw err;
  }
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
