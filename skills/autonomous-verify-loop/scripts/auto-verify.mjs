#!/usr/bin/env node
/**
 * auto-verify.mjs (v2.1.0) — Fail-Closed L2 Mechanical Verifier & Unified Orchestrator
 *
 * Subcommands:
 *   study      --dir <path> [--mode daily-pack] [--manifest <json>] [--baseline <old>] [--allow-exemptions <json>]
 *   ship       <preflight|verify-install|verify-remote> [--repo <path>] [--installed <dir>] [--manifest <json>] [--expect-license mitnc]
 *   audio      --file <audio> [--transcript <srt|vtt|txt>] [--profile sleep|lecture] [--ffmpeg <path>] [--strict-dedup]
 *   pc-migrate [--scan-dir <dir>] [--since <ISO>] [--save-snapshot <json>] [--baseline-snapshot <json>]
 *   hygiene    [--brain <dir>] [--config <dir>]
 *   register   --checker <c> --target <path> [--task <id>]
 *   clear-task --task <id>
 *
 * Exit codes: 0 = passed, 1 = failed (artifact defect), 2 = env_error (missing dependency/args/remote unreachable).
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canonicalPath,
  clearTask,
  computeDependenciesDigest,
  computeReceiptKey,
  computeTargetDigest,
  registerRequiredCheck,
  saveReceipt,
} from './receipts.mjs';

export const CHECKER_VERSION = '2.1.0';
const HOME = os.homedir();
const DEFAULT_CONFIG = path.join(HOME, '.gemini', 'config');
const DEFAULT_BRAIN = path.join(HOME, '.gemini', 'antigravity', 'brain');
const TEXT_EXTS = new Set(['.mjs', '.js', '.cjs', '.ps1', '.md', '.json', '.txt', '.html', '.htm', '.css', '.py', '.yml', '.yaml']);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[k] = true;
      } else {
        flags[k] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { cmd: positional[0], sub: positional[1], positional, flags };
}

function sha256File(filePath, normalizeText = false) {
  const h = createHash('sha256');
  const buf = fs.readFileSync(filePath);
  if (normalizeText && TEXT_EXTS.has(path.extname(filePath).toLowerCase())) {
    const str = buf.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    h.update(str, 'utf8');
  } else {
    h.update(buf);
  }
  return h.digest('hex');
}

function walkFiles(dir, ignoreDirs = new Set(['node_modules', '.git', '_build', '_preview', '_scripts', '.tmp'])) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  const st = fs.statSync(dir);
  if (st.isFile()) return [dir];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      results.push(...walkFiles(full, ignoreDirs));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function makeReport(checker, target, policyObj = {}, depFiles = []) {
  const canonTarget = target ? canonicalPath(target) : '';
  const startedAtMs = Date.now();
  const beforeTarget = canonTarget && fs.existsSync(canonTarget) ? computeTargetDigest(canonTarget) : null;
  const depInfo = computeDependenciesDigest(depFiles);
  const policyMaterial = { ...policyObj, dependencyDigest: depInfo.digest || depInfo.status };
  return {
    schemaVersion: 2,
    checker,
    checkerVersion: CHECKER_VERSION,
    target: canonTarget,
    taskId: policyObj.taskId || 'default',
    startedAtMs,
    _beforeDigest: beforeTarget ? beforeTarget.digest : null,
    _depFiles: depInfo.files,
    _depDigest: depInfo.digest,
    timestamp: new Date().toISOString(),
    execution: 'completed',
    assessment: 'clean',
    exitCode: 0,
    status: 'passed',
    checks: [],
    hardFailures: [],
    warnings: [],
    skips: [],
    metrics: {},
    policyDigest: `sha256:${createHash('sha256').update(JSON.stringify(policyMaterial)).digest('hex').slice(0, 16)}`,
    receiptPath: null,
  };
}

function addCheck(report, id, status, summary, details = []) {
  report.checks.push({ id, status, summary, count: details.length });
  if (status === 'env_error') {
    report.exitCode = 2;
    report.status = 'env_error';
    report.assessment = 'env_error';
    if (details.length) report.hardFailures.push(...details.map(d => typeof d === 'string' ? { code: id, message: d } : { code: id, ...d }));
    else report.hardFailures.push({ code: id, message: summary });
  } else if (status === 'fail') {
    if (report.exitCode !== 2) {
      report.exitCode = 1;
      report.status = 'failed';
      report.assessment = 'issues_found';
    }
    if (details.length) report.hardFailures.push(...details.map(d => typeof d === 'string' ? { code: id, message: d } : { code: id, ...d }));
    else report.hardFailures.push({ code: id, message: summary });
  } else if (status === 'warn') {
    if (report.assessment === 'clean') report.assessment = 'warnings_found';
    if (details.length) report.warnings.push(...details.map(d => typeof d === 'string' ? { code: id, message: d } : { code: id, ...d }));
    else report.warnings.push({ code: id, message: summary });
  } else if (status === 'skip') {
    report.skips.push({ code: id, reason: summary });
  }
}

function finalizeAndEmit(report, flags, receiptTarget = null) {
  const tgt = receiptTarget || report.target;
  const convId = flags['conversation-id'] || process.env.ANTIGRAVITY_CONVERSATION_ID || null;
  const shouldRecordReceipt = !flags['no-receipt'] && Boolean(convId) && Boolean(tgt);

  let finalDigestObj = null;
  if (tgt && fs.existsSync(tgt) && report.checker !== 'pc-migrate') {
    finalDigestObj = computeTargetDigest(tgt, { receiptDir: flags['receipt-dir'] });
    if (report._beforeDigest && finalDigestObj.digest && report._beforeDigest !== finalDigestObj.digest && report.exitCode === 0) {
      addCheck(report, 'changed_during_check', 'env_error', '校验执行期间目标文件发生变化，拒绝签发有效通过回执');
    }
  }

  if (shouldRecordReceipt) {
    const dg = finalDigestObj || computeTargetDigest(tgt, { receiptDir: flags['receipt-dir'] });
    const receiptKey = computeReceiptKey(report.checker, tgt, report.policyDigest);
    try {
      const saved = saveReceipt({
        conversationId: convId,
        taskId: report.taskId,
        checker: report.checker,
        checkerVersion: CHECKER_VERSION,
        target: canonicalPath(tgt),
        receiptKey,
        startedAtMs: report.startedAtMs,
        inputDigest: dg.digest,
        inputDigestStatus: dg.status,
        dependencyFiles: report._depFiles,
        dependencyDigest: report._depDigest,
        policyDigest: report.policyDigest,
        exitCode: report.exitCode,
        status: report.status,
        checkedFiles: dg.fileCount,
        hardFailures: report.hardFailures.slice(0, 20),
        warnings: report.warnings.slice(0, 20),
        skips: report.skips,
      }, { receiptDir: flags['receipt-dir'] });
      report.receiptPath = saved.filePath;
    } catch {}
  }

  delete report._beforeDigest;
  delete report._depFiles;
  delete report._depDigest;

  if (flags.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    const tag = report.status === 'passed' ? 'PASS' : report.status === 'env_error' ? 'ENV_ERR' : 'FAIL';
    console.log(`[auto-verify:${report.checker}] ${tag} (exit=${report.exitCode}, assessment=${report.assessment}) | checks=${report.checks.length} hardFail=${report.hardFailures.length} warn=${report.warnings.length}`);
    for (const c of report.checks) {
      const st = c.status === 'pass' ? 'OK  ' : c.status === 'warn' ? 'WARN' : c.status === 'skip' ? 'SKIP' : c.status === 'env_error' ? 'ENV ' : 'FAIL';
      console.log(`  [${st}] ${c.id}: ${c.summary}`);
    }
    if (report.hardFailures.length) {
      console.log('--- Hard Failures ---');
      for (const f of report.hardFailures.slice(0, 25)) {
        const loc = f.file ? `${f.file}${f.line ? ':' + f.line : ''}: ` : '';
        console.log(`  - [${f.code}] ${loc}${f.message}`);
      }
    }
    if (report.warnings.length) {
      console.log('--- Warnings (Review Clues) ---');
      for (const w of report.warnings.slice(0, 15)) {
        const loc = w.file ? `${w.file}${w.line ? ':' + w.line : ''}: ` : '';
        console.log(`  - [${w.code}] ${loc}${w.message}`);
      }
    }
  }
  process.exit(report.exitCode);
}

/* ============================================================================
 * 1. STUDY CHECK
 * ==========================================================================*/
const BANNED_SKIP_PATTERNS = [
  '显然可得', '显然有', '易得', '不难看出', '不难发现',
  '由定理直接得', '由公式直接得', '读者自证', '证明略', '推导略', '计算略', '如你所知', '众所周知',
];
const MOTIVATION_MARKERS = ['目标', '死胡同', '破局', '为什么', '动机', '直觉', '卡在哪'];

function validatePdfsReal(pdfFiles) {
  if (!pdfFiles.length) return { envOk: true, results: new Map() };
  const pyCode = `
import json, sys
try:
    import fitz
except Exception as e:
    print(json.dumps({"env_error": f"PyMuPDF(fitz) unavailable: {e}"}))
    sys.exit(2)
paths = json.loads(sys.stdin.read())
out = {}
for p in paths:
    try:
        doc = fitz.open(p)
        pages = len(doc)
        if pages <= 0:
            out[p] = {"ok": False, "reason": "PDF 页数为 0"}
        else:
            _ = doc[0].rect
            out[p] = {"ok": True, "pages": pages}
        doc.close()
    except Exception as e:
        out[p] = {"ok": False, "reason": f"PDF 解析失败: {str(e)[:120]}"}
print(json.dumps({"results": out}, ensure_ascii=False))
`;
  const r = spawnSync('python', ['-c', pyCode], {
    input: JSON.stringify(pdfFiles),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error || r.status === 2) {
    return { envOk: false, error: `真实 PDF 解析器不可用（${(r.error && r.error.message) || r.stdout || r.stderr}）`, results: new Map() };
  }
  try {
    const parsed = JSON.parse((r.stdout || '').trim());
    if (parsed.env_error) return { envOk: false, error: parsed.env_error, results: new Map() };
    return { envOk: true, results: new Map(Object.entries(parsed.results || {})) };
  } catch (e) {
    return { envOk: false, error: `PDF 解析器回执解析失败: ${e.message}`, results: new Map() };
  }
}

function stripFencedCode(md) {
  return md.replace(/```[\s\S]*?```/g, (m) => m.replace(/[^\n]/g, ' '));
}

function extractSectionsAndMetrics(files) {
  const sections = new Map();
  const headings = [];
  let nonWsChars = 0;
  let mathTokens = 0;
  for (const f of files) {
    const ext = path.extname(f).toLowerCase();
    if (ext !== '.md' && ext !== '.html' && ext !== '.htm') continue;
    const raw = fs.readFileSync(f, 'utf8');
    const cleaned = ext === '.md'
      ? stripFencedCode(raw)
      : raw.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '');
    nonWsChars += cleaned.replace(/\s+/g, '').length;
    const mathMatches = cleaned.match(/\$\$[\s\S]*?\$\$|\$[^$\n]+\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g);
    mathTokens += mathMatches ? mathMatches.length : 0;

    if (ext === '.md') {
      const lines = cleaned.split(/\r?\n/);
      let curH = null;
      let curLen = 0;
      for (const l of lines) {
        const hm = l.match(/^#{1,3}\s+(.+)$/);
        if (hm) {
          if (curH !== null) sections.set(curH, (sections.get(curH) || 0) + curLen);
          curH = hm[1].trim();
          headings.push(curH);
          curLen = 0;
        } else if (curH !== null) {
          curLen += l.replace(/\s+/g, '').length;
        }
      }
      if (curH !== null) sections.set(curH, (sections.get(curH) || 0) + curLen);
    } else {
      const parts = cleaned.split(/(<h[1-3][^>]*>[\s\S]*?<\/h[1-3]>)/gi);
      let curH = null;
      for (const part of parts) {
        const hm = part.match(/^<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>$/i);
        if (hm) {
          curH = hm[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
          if (curH) headings.push(curH);
        } else if (curH) {
          sections.set(curH, (sections.get(curH) || 0) + part.replace(/<[^>]+>/g, '').replace(/\s+/g, '').length);
        }
      }
    }
  }
  return { headings, sections, nonWsChars, mathTokens };
}

function loadExternalExemptions(flags) {
  if (!flags['allow-exemptions']) return { loaded: false, rules: [] };
  const p = path.resolve(flags['allow-exemptions']);
  if (!fs.existsSync(p)) return { loaded: false, error: `外部豁免策略文件不存在: ${p}` };
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!Array.isArray(data.exemptions)) return { loaded: false, error: '外部豁免策略缺少 exemptions 数组' };
    return { loaded: true, rules: data.exemptions };
  } catch (e) {
    return { loaded: false, error: `外部豁免策略解析失败: ${e.message}` };
  }
}

function runStudyCheck(flags) {
  const targetDir = flags.dir ? path.resolve(flags.dir) : process.cwd();
  const depFiles = [flags.manifest, flags.baseline, flags['allow-exemptions']].filter(Boolean);
  const report = makeReport('study', targetDir, {
    taskId: flags.task || 'default',
    mode: flags.mode || 'auto',
    hasManifest: Boolean(flags.manifest),
    hasBaseline: Boolean(flags.baseline),
    hasExemptions: Boolean(flags['allow-exemptions']),
  }, depFiles);

  if (!fs.existsSync(targetDir)) {
    addCheck(report, 'target_exists', 'env_error', `目标路径不存在: ${targetDir}`);
    return finalizeAndEmit(report, flags, targetDir);
  }

  const extEx = loadExternalExemptions(flags);
  if (extEx.error) {
    addCheck(report, 'exemption_policy', 'env_error', extEx.error);
    return finalizeAndEmit(report, flags, targetDir);
  }
  const hasExternalExemption = (ruleId, targetKey) =>
    extEx.rules.some(r => r.rule === ruleId && (!r.target || r.target === targetKey) && Boolean(r.reason));

  const allFiles = walkFiles(targetDir);
  const textFiles = allFiles.filter(f => /\.(md|html|htm)$/i.test(f));
  const pdfFiles = allFiles.filter(f => /\.pdf$/i.test(f));
  report.metrics = { totalFiles: allFiles.length, textFiles: textFiles.length, pdfFiles: pdfFiles.length };

  if (textFiles.length === 0 && pdfFiles.length === 0) {
    addCheck(report, 'zero_match_guard', 'fail', '未扫描到任何 .md/.html/.pdf 学习文件（禁止零匹配静默通过）');
    return finalizeAndEmit(report, flags, targetDir);
  }
  addCheck(report, 'zero_match_guard', 'pass', `共扫描 ${textFiles.length} 份文本/HTML + ${pdfFiles.length} 份 PDF`);

  let manifest = null;
  if (flags.manifest) {
    const mp = path.resolve(flags.manifest);
    if (!fs.existsSync(mp)) { addCheck(report, 'manifest_load', 'env_error', `交付清单不存在: ${mp}`); return finalizeAndEmit(report, flags, targetDir); }
    try { manifest = JSON.parse(fs.readFileSync(mp, 'utf8')); } catch (e) { addCheck(report, 'manifest_load', 'env_error', `交付清单解析失败: ${e.message}`); return finalizeAndEmit(report, flags, targetDir); }
  }

  const targetStat = fs.statSync(targetDir);
  const dayDirs = [];
  if (targetStat.isDirectory()) {
    if (/^D\d+[-_]/i.test(path.basename(targetDir))) dayDirs.push(targetDir);
    else {
      for (const e of fs.readdirSync(targetDir, { withFileTypes: true })) {
        if (e.isDirectory() && /^D\d+[-_]/i.test(e.name)) dayDirs.push(path.join(targetDir, e.name));
      }
    }
  }

  let pdfValidationMap = new Map();
  if (pdfFiles.length > 0) {
    const pv = validatePdfsReal(pdfFiles);
    if (!pv.envOk) addCheck(report, 'pdf_integrity', 'env_error', pv.error);
    else {
      pdfValidationMap = pv.results;
      const pdfErrs = [];
      for (const pf of pdfFiles) {
        const res = pdfValidationMap.get(pf);
        if (!res || !res.ok) pdfErrs.push({ file: path.relative(targetDir, pf) || path.basename(pf), message: (res && res.reason) || 'PDF 解析异常' });
      }
      addCheck(report, 'pdf_integrity', pdfErrs.length ? 'fail' : 'pass',
        pdfErrs.length ? `${pdfErrs.length}/${pdfFiles.length} 份 PDF 经 PyMuPDF 解析失败` : `${pdfFiles.length} 份 PDF 均通过 PyMuPDF 真实页树解析`, pdfErrs);
    }
  }

  if (manifest) {
    const mErrs = [];
    const expectedDays = Array.isArray(manifest.expectedDays) ? manifest.expectedDays : [];
    const requiredSlots = Array.isArray(manifest.requiredSlots) ? manifest.requiredSlots : [1, 2, 3, 4];
    const requiredFormats = Array.isArray(manifest.requiredFormats) ? manifest.requiredFormats.map(x => x.toLowerCase()) : ['md', 'html', 'pdf'];
    const dayByNum = new Map();
    for (const dd of dayDirs) {
      const m = path.basename(dd).match(/^D0*(\d+)[-_]/i);
      if (m) dayByNum.set(Number(m[1]), dd);
    }
    for (const dNum of expectedDays) {
      const dd = dayByNum.get(Number(dNum));
      if (!dd) { mErrs.push(`清单要求 D${dNum} 目录，但磁盘缺失`); continue; }
      const entries = fs.readdirSync(dd);
      for (const slot of requiredSlots) {
        const matched = entries.filter(n => new RegExp(`^${slot}[-_]`, 'i').test(n) && requiredFormats.includes(path.extname(n).slice(1).toLowerCase()));
        if (!matched.length) mErrs.push(`${path.basename(dd)}: 缺失 ${slot} 号文件（要求格式: ${requiredFormats.join('/')}）`);
      }
    }
    for (const rf of manifest.requiredFiles || []) {
      if (!fs.existsSync(path.join(targetDir, rf))) mErrs.push(`清单要求必需文件缺失: ${rf}`);
    }
    if (Array.isArray(manifest.requiredQuestionIds) && manifest.requiredQuestionIds.length) {
      const qFiles = textFiles.filter(f => /^[34][-_]|习题|作业|答案/.test(path.basename(f)));
      const corpus = (qFiles.length ? qFiles : textFiles).map(f => fs.readFileSync(f, 'utf8')).join('\n');
      for (const qid of manifest.requiredQuestionIds) {
        if (!corpus.includes(qid)) mErrs.push(`题目/解答文件缺失必需题号: ${qid}`);
      }
    }
    addCheck(report, 'manifest_completeness', mErrs.length ? 'fail' : 'pass',
      mErrs.length ? `交付清单核验发现 ${mErrs.length} 处缺失` : '交付清单全部必选项核验通过', mErrs);
  } else if (flags.mode === 'daily-pack') {
    if (dayDirs.length === 0) addCheck(report, 'day_pack_structure', 'fail', 'daily-pack 模式下未发现任何 D<n>-* 日期目录');
    else addCheck(report, 'manifest_completeness', 'warn', '未传 --manifest：当前仅做现存日期包结构诊断，无法证明未发生整天目录遗漏');
  }

  if (dayDirs.length > 0) {
    const structErrs = [];
    for (const dd of dayDirs) {
      const base = path.basename(dd);
      const entries = fs.readdirSync(dd).filter(n => !n.startsWith('.'));
      for (const n of entries) {
        if (/^0[-_]|先看这页/.test(n)) structErrs.push({ file: `${base}/${n}`, message: '禁止建立「0-先看这页」文件' });
      }
      for (const [slot, label] of [['1', '今日计划'], ['2', '主题讲义'], ['3', '今日习题/模拟卷'], ['4', '作业详解与答案']]) {
        const slotFiles = entries.filter(n => new RegExp(`^${slot}[-_].+\\.(pdf|html|htm|md)$`, 'i').test(n));
        if (!slotFiles.length) structErrs.push({ file: base, message: `缺失 ${slot} 号文件（${label}）` });
        else {
          const allEmpty = slotFiles.every(n => {
            const full = path.join(dd, n);
            if (!fs.statSync(full).isFile()) return true;
            if (/\.pdf$/i.test(n)) return !(pdfValidationMap.get(full)?.ok);
            return fs.readFileSync(full, 'utf8').replace(/\s+/g, '').length < 20;
          });
          if (allEmpty) structErrs.push({ file: base, message: `${slot} 号文件存在但均为空壳/损坏` });
        }
      }
    }
    addCheck(report, 'day_pack_structure', structErrs.length ? 'fail' : 'pass',
      structErrs.length ? `${dayDirs.length} 个日期包存在 ${structErrs.length} 处结构硬伤` : `${dayDirs.length} 个日期包 1→2→3→4 结构完整且无 0-先看这页`, structErrs);
  } else if (flags.mode !== 'daily-pack') {
    addCheck(report, 'day_pack_structure', 'skip', '非 D<n>-* 日期分包目录');
  }

  const hardAssetErrs = [];
  const clueWarns = [];
  const inlineExWarns = [];

  for (const f of textFiles) {
    const rel = path.relative(targetDir, f) || path.basename(f);
    const raw = fs.readFileSync(f, 'utf8');
    const noCode = stripFencedCode(raw);
    const lines = noCode.split(/\r?\n/);
    const dayMatch = rel.match(/(?:^|[\\/])(D0*\d+)[-_]/i);
    const curDayNum = dayMatch ? Number(dayMatch[1].replace(/^D0*/i, '')) : null;
    const baseName = path.basename(f);

    if (/verify:(?:shrink-ok|removed)/i.test(raw)) inlineExWarns.push({ file: rel, message: '正文内出现 verify:shrink-ok / verify:removed（已忽略，仅认外部 --allow-exemptions 策略）' });
    const ddCount = (noCode.match(/\$\$/g) || []).length;
    if (ddCount % 2 !== 0) hardAssetErrs.push({ file: rel, message: `块级公式 $$ 数量为奇数（${ddCount}）` });

    lines.forEach((line, idx) => {
      const t = line.trim();
      if (!t || t.startsWith('>')) return;
      if (/<!--\s*TODO\b|\[待补充\]|【待补充】|TODO_PLACEHOLDER/.test(t)) hardAssetErrs.push({ file: rel, line: idx + 1, message: `未完成模板占位符 -> "${t.slice(0, 80)}"` });
    });

    if (/\.html?$/i.test(f)) {
      for (const m of raw.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) {
        const src = m[1].trim();
        if (/^(https?:|data:|file:|blob:)/i.test(src)) continue;
        let cleanSrc = src.split(/[?#]/)[0];
        try { cleanSrc = decodeURIComponent(cleanSrc); } catch {}
        if (!fs.existsSync(path.resolve(path.dirname(f), cleanSrc))) hardAssetErrs.push({ file: rel, message: `配图缺失 <img src="${src}">` });
      }
    }

    if (curDayNum !== null) {
      lines.forEach((line, idx) => {
        for (const m of line.matchAll(/(?:详见|请翻看|见|回看|打开)\s*(?:D0*(\d+)[-_]|第\s*(\d+)\s*天)/gi)) {
          const refNum = Number(m[1] || m[2]);
          if (refNum && refNum !== curDayNum) clueWarns.push({ file: rel, line: idx + 1, message: `疑似跨日依赖 D${refNum}` });
        }
      });
    }
    if (/^1[-_]|计划/.test(baseName)) {
      const norm = noCode.replace(/：/g, ':').replace(/[—–~至]/g, '-');
      const timeSlots = norm.match(/\b\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}\b/g) || [];
      if (timeSlots.length >= 3) clueWarns.push({ file: rel, message: `检测到 ${timeSlots.length} 处精确时间格，建议改为大块安排` });
    }
    if (/^[24][-_]|讲义|详解|答案|lecture/i.test(baseName) || textFiles.length <= 3) {
      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('>')) return;
        for (const phrase of BANNED_SKIP_PATTERNS) {
          if (trimmed.includes(phrase)) clueWarns.push({ file: rel, line: idx + 1, message: `疑似跳步词「${phrase}」` });
        }
      });
    }
    if ((/^2[-_]|讲义|lecture/i.test(baseName)) && noCode.replace(/\s+/g, '').length >= 2500) {
      const hitCount = MOTIVATION_MARKERS.reduce((acc, m) => acc + (noCode.includes(m) ? 1 : 0), 0);
      if (hitCount < 2) clueWarns.push({ file: rel, message: '长讲义动机标记偏少，建议复核是否缺动机链条' });
    }
  }

  addCheck(report, 'latex_and_assets', hardAssetErrs.length ? 'fail' : 'pass',
    hardAssetErrs.length ? `发现 ${hardAssetErrs.length} 处公式未闭合/缺图/未完成占位符` : '公式闭合、本地配图与占位符硬门禁通过', hardAssetErrs);
  if (inlineExWarns.length) addCheck(report, 'inline_exemption_notice', 'warn', `检出 ${inlineExWarns.length} 处正文内联豁免标记（已忽略）`, inlineExWarns);
  addCheck(report, 'pedagogical_clues', clueWarns.length ? 'warn' : 'pass', `启发式复核线索 ${clueWarns.length} 条`, clueWarns);

  if (flags.baseline) {
    const baseCanon = canonicalPath(flags.baseline);
    const tgtCanon = canonicalPath(targetDir);
    if (!fs.existsSync(baseCanon)) addCheck(report, 'baseline_diff', 'env_error', `基线路径不存在: ${baseCanon}`);
    else if (baseCanon.toLowerCase() === tgtCanon.toLowerCase()) addCheck(report, 'baseline_diff', 'fail', '基线路径与目标路径解析后相同（拒绝自对比假通过）');
    else {
      const baseFiles = walkFiles(baseCanon).filter(f => /\.(md|html|htm)$/i.test(f));
      const baseM = extractSectionsAndMetrics(baseFiles);
      const curM = extractSectionsAndMetrics(textFiles);
      if (baseM.nonWsChars === 0) addCheck(report, 'baseline_diff', 'fail', '基线未提取到任何有效正文（fail-closed）');
      else {
        const diffErrs = [];
        const curHeadingSet = new Set(curM.headings);
        for (const h of baseM.headings) {
          if (!curHeadingSet.has(h) && !hasExternalExemption('baseline_heading_removed', h)) diffErrs.push(`基线标题丢失（且无外部策略豁免）: "${h}"`);
          else if (curHeadingSet.has(h)) {
            const bLen = baseM.sections.get(h) || 0;
            const cLen = curM.sections.get(h) || 0;
            if (bLen >= 100 && cLen < bLen * 0.35 && !hasExternalExemption('baseline_section_hollowed', h)) diffErrs.push(`标题 "${h}" 虽保留但正文被掏空（${bLen} -> ${cLen} 字）`);
          }
        }
        const charRatio = curM.nonWsChars / baseM.nonWsChars;
        if (charRatio < 0.75 && !hasExternalExemption('baseline_shrink', '*')) diffErrs.push(`总正文缩水至基线的 ${(charRatio * 100).toFixed(1)}%（无外部策略豁免）`);
        if (baseM.mathTokens >= 5 && (curM.mathTokens / baseM.mathTokens) < 0.70 && !hasExternalExemption('baseline_math_drop', '*')) diffErrs.push(`公式数量骤降（${baseM.mathTokens} -> ${curM.mathTokens}）`);
        addCheck(report, 'baseline_diff', diffErrs.length ? 'fail' : 'pass',
          diffErrs.length ? `相对基线存在 ${diffErrs.length} 处内容丢失/掏空/缩水回归` : `相对基线完整（正文 ${(charRatio * 100).toFixed(1)}%）`, diffErrs);
      }
    }
  }

  return finalizeAndEmit(report, flags, targetDir);
}

/* ============================================================================
 * 2. SHIP CHECK
 * ==========================================================================*/
function runGitSafe(repo, args) {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (r.error) return { ok: false, error: r.error.message, stdout: '', stderr: '' };
  if (r.status !== 0) return { ok: false, error: (r.stderr || r.stdout || `exit ${r.status}`).trim(), stdout: r.stdout || '', stderr: r.stderr || '' };
  return { ok: true, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

function runShipCheck(sub, flags) {
  const stage = sub || 'preflight';
  if (!['preflight', 'verify-install', 'verify-remote'].includes(stage)) {
    console.error('Usage: auto-verify.mjs ship <preflight|verify-install|verify-remote> [--repo <path>] [options]');
    process.exit(2);
  }
  const repo = path.resolve(flags.repo || process.cwd());
  const installed = path.resolve(flags.installed || DEFAULT_CONFIG);
  const depFiles = [flags.manifest].filter(Boolean);
  const report = makeReport(`ship:${stage}`, repo, {
    taskId: flags.task || 'default',
    stage,
    installed,
    expectLicense: flags['expect-license'] || null,
    requireClean: Boolean(flags['require-clean']),
  }, depFiles);

  if (!fs.existsSync(repo) || !fs.existsSync(path.join(repo, '.git'))) {
    addCheck(report, 'git_repo', 'env_error', `目标目录不是有效 Git 仓库: ${repo}`);
    return finalizeAndEmit(report, flags, repo);
  }

  if (stage === 'preflight') {
    const st = runGitSafe(repo, ['status', '--porcelain']);
    if (!st.ok) addCheck(report, 'git_status', 'env_error', `git status 执行失败: ${st.error}`);
    else if (st.stdout) {
      const lines = st.stdout.split(/\r?\n/).filter(Boolean);
      addCheck(report, 'git_worktree', flags['require-clean'] ? 'fail' : 'warn', `工作区有 ${lines.length} 处未提交改动`, lines.map(l => `改动: ${l}`));
    } else addCheck(report, 'git_worktree', 'pass', 'Git 工作区干净');

    if (flags['expect-license'] === 'mitnc') {
      const licPath = path.join(repo, 'LICENSE');
      if (!fs.existsSync(licPath)) addCheck(report, 'license_mitnc', 'fail', '缺少 LICENSE 文件');
      else {
        const lic = fs.readFileSync(licPath, 'utf8');
        const hasMit = /Permission is hereby granted,\s*free of charge/i.test(lic) && /WITHOUT WARRANTY OF ANY KIND/i.test(lic);
        const hasNoClaude = /Anthropic/i.test(lic) && /Claude/i.test(lic) && /MITNC|NO CLAUDE/i.test(lic);
        addCheck(report, 'license_mitnc', (hasMit && hasNoClaude) ? 'pass' : 'fail',
          (hasMit && hasNoClaude) ? 'LICENSE 通过标准 MIT + Anthropic/Claude 排除条款核验' : 'LICENSE 缺少标准条款');
      }
    }

    const geminiMd = path.join(installed, 'GEMINI.md');
    if (fs.existsSync(geminiMd)) {
      const bytes = fs.statSync(geminiMd).size;
      report.metrics.geminiMdBytes = bytes;
      if (bytes >= 24000) addCheck(report, 'gemini_md_budget', 'fail', `GEMINI.md 已达 ${bytes} bytes (>= 24000 截断红线)`);
      else if (bytes >= 15000) addCheck(report, 'gemini_md_budget', 'warn', `GEMINI.md 为 ${bytes} bytes (>= 15000 警戒线)`);
      else addCheck(report, 'gemini_md_budget', 'pass', `GEMINI.md 为 ${bytes} bytes (< 15000 安全)`);
    }
    return finalizeAndEmit(report, flags, repo);
  }

  if (stage === 'verify-install') {
    const missing = [];
    const mismatched = [];
    let managed = 0;
    const compareFile = (srcFile, dstFile, label) => {
      managed++;
      if (!fs.existsSync(srcFile)) { missing.push(`源缺失: ${label}`); return; }
      if (!fs.existsSync(dstFile)) { missing.push(`本机未装: ${label}`); return; }
      if (sha256File(srcFile, true) !== sha256File(dstFile, true)) mismatched.push(`内容漂移: ${label}`);
    };

    const nativePath = path.join(installed, '.state', 'agy-install-manifest.json');
    if (flags.manifest || fs.existsSync(nativePath)) {
      const mp = flags.manifest ? path.resolve(flags.manifest) : nativePath;
      try {
        const m = JSON.parse(fs.readFileSync(mp, 'utf8').replace(/^\uFEFF/, ''));
        // 兼容显式部署对照表与安装器生成的受管路径表。两者都以源文件为准，保留换行归一化。
        const explicitPairs = Array.isArray(m.files);
        const items = explicitPairs ? m.files : Object.keys(m.files || {}).map(dst => {
          if (!/^(scripts|skills|plugins)\//.test(dst) || !/^[a-f0-9]{64}$/i.test(m.files[dst])) throw Error();
          const src = dst === 'skills/gemlatch-web/SKILL.md' ? 'gemlatch-web/skill/SKILL.md'
            : dst.replace(/^skills\/gemlatch-web\/scripts\//, 'gemlatch-web/');
          return { src, dst };
        });
        const safeRel = p => typeof p === 'string' && p.length > 0 && !path.isAbsolute(p) &&
          !/[:\x00-\x1f]/.test(p) && !p.split(/[\\/]/).includes('..');
        if (!items.length || items.some(item => !safeRel(item?.src) || !safeRel(item?.dst))) throw Error();
        if (m.install_ready === false || m.drifted_skipped?.length) mismatched.push('安装器报告存在未解决的版本差异');
        for (const { src, dst } of items) compareFile(path.resolve(repo, src), path.resolve(installed, dst), dst);
        // 核对单源 required-files.json 中的插件依赖闭环（防止文件与清单条目同时丢失被漏报）
        if (!explicitPairs) {
          const reqPath = [
            path.join(repo, 'scripts', 'core', 'required-files.json'),
            path.join(installed, 'scripts', 'core', 'required-files.json'),
          ].find((p) => fs.existsSync(p));
          if (reqPath) {
            try {
              const reqSpec = JSON.parse(fs.readFileSync(reqPath, 'utf8').replace(/^\uFEFF/, ''));
              const pluginMap = reqSpec?.plugins && typeof reqSpec.plugins === 'object' ? reqSpec.plugins : {};
              const selected = Array.isArray(m.selected_plugins)
                ? m.selected_plugins
                : [...new Set(Object.keys(m.files || {}).map((k) => /^plugins\/([^/]+)\//.exec(k)?.[1]).filter(Boolean))];
              const seen = new Set(items.map((it) => it.dst));
              for (const pName of selected) {
                for (const rel of (pluginMap[pName] || [])) {
                  if (seen.has(rel) || !safeRel(rel)) continue;
                  seen.add(rel);
                  const dstFile = path.resolve(installed, rel);
                  if (!fs.existsSync(dstFile)) missing.push(`必需插件依赖缺失: ${rel}`);
                }
              }
            } catch {}
          }
        }
      } catch {
        addCheck(report, 'deploy_manifest', 'env_error', '无法读取有效部署清单或受管文件，请先核对目录与清单格式');
        return finalizeAndEmit(report, flags, repo);
      }
    } else {
      if (fs.existsSync(path.join(repo, 'scripts')) && fs.existsSync(path.join(installed, 'scripts'))) {
        for (const sf of walkFiles(path.join(repo, 'scripts'))) {
          if (/\.(bak|tmp|log)$/i.test(sf)) continue;
          const rel = path.relative(path.join(repo, 'scripts'), sf);
          if (rel === 'install-token-tools.ps1' || rel === 'agy-regress.mjs') continue;
          const dst = path.join(installed, 'scripts', rel);
          compareFile(sf, dst, `scripts/${rel}`);
        }
      }
      if (fs.existsSync(path.join(repo, 'skills'))) {
        for (const sdir of fs.readdirSync(path.join(repo, 'skills'), { withFileTypes: true })) {
          if (!sdir.isDirectory()) continue;
          for (const sf of walkFiles(path.join(repo, 'skills', sdir.name))) {
            const rel = path.relative(path.join(repo, 'skills', sdir.name), sf);
            compareFile(sf, path.join(installed, 'skills', sdir.name, rel), `skills/${sdir.name}/${rel}`);
          }
        }
      }
      if (fs.existsSync(path.join(repo, 'gemlatch-web', 'skill'))) {
        for (const sf of walkFiles(path.join(repo, 'gemlatch-web', 'skill'))) {
          const rel = path.relative(path.join(repo, 'gemlatch-web', 'skill'), sf);
          compareFile(sf, path.join(installed, 'skills', 'gemlatch-web', rel), `skills/gemlatch-web/${rel}`);
        }
      }
      if (fs.existsSync(path.join(repo, 'plugins'))) {
        for (const pdir of fs.readdirSync(path.join(repo, 'plugins'), { withFileTypes: true })) {
          if (!pdir.isDirectory()) continue;
          const dstPlugin = path.join(installed, 'plugins', pdir.name);
          if (!fs.existsSync(dstPlugin)) continue;
          for (const sf of walkFiles(path.join(repo, 'plugins', pdir.name))) {
            const rel = path.relative(path.join(repo, 'plugins', pdir.name), sf);
            if (/mcp_config\.json$|notes[\\/]|skills-map\.json$/i.test(rel)) continue;
            const dst = path.join(dstPlugin, rel);
            if (fs.existsSync(dst)) compareFile(sf, dst, `plugins/${pdir.name}/${rel}`);
          }
        }
      }
    }

    const localIntegrityErrs = [];
    for (const [label, p] of [
      ['autonomous-verify-loop/SKILL.md', path.join(installed, 'skills', 'autonomous-verify-loop', 'SKILL.md')],
      ['autonomous-verify-loop/scripts/auto-verify.mjs', path.join(installed, 'skills', 'autonomous-verify-loop', 'scripts', 'auto-verify.mjs')],
      ['autonomous-verify-loop/scripts/receipts.mjs', path.join(installed, 'skills', 'autonomous-verify-loop', 'scripts', 'receipts.mjs')],
      ['quality-gate/plugin.json', path.join(installed, 'plugins', 'quality-gate', 'plugin.json')],
      ['quality-gate/hooks.json', path.join(installed, 'plugins', 'quality-gate', 'hooks.json')],
      ['quality-gate/scripts/hook.mjs', path.join(installed, 'plugins', 'quality-gate', 'scripts', 'hook.mjs')],
    ]) {
      if (!fs.existsSync(p)) localIntegrityErrs.push(`缺失: ${label}`);
      else if (p.endsWith('.json')) {
        try { JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { localIntegrityErrs.push(`JSON 损坏 (${label}): ${e.message}`); }
      }
    }

    report.metrics = { managed, checked: managed, missing: missing.length, mismatched: mismatched.length, activePath: installed };
    const errs = [...missing, ...mismatched];
    addCheck(report, 'install_drift', errs.length ? 'fail' : (managed ? 'pass' : 'skip'),
      errs.length ? `受管 ${managed} 项发现缺失 ${missing.length}、漂移 ${mismatched.length}` : (managed ? `受管 ${managed} 文件 100% 一致（${installed}）` : '无可比对受管文件'), errs);
    addCheck(report, 'verifier_components_integrity', localIntegrityErrs.length ? 'fail' : 'pass',
      localIntegrityErrs.length ? `核心验证组件异常 ${localIntegrityErrs.length} 处` : 'autonomous-verify-loop 与 quality-gate 组件完整', localIntegrityErrs);
    return finalizeAndEmit(report, flags, repo);
  }

  if (stage === 'verify-remote') {
    const headRef = runGitSafe(repo, ['symbolic-ref', '--short', 'HEAD']);
    if (!headRef.ok) { addCheck(report, 'git_branch', 'fail', '当前处于 detached HEAD'); return finalizeAndEmit(report, flags, repo); }
    const branch = flags.branch || headRef.stdout;
    const remote = flags.remote || 'origin';
    const upstream = runGitSafe(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
    if (!upstream.ok) { addCheck(report, 'git_upstream', 'env_error', `当前分支 ${branch} 未配置 upstream`); return finalizeAndEmit(report, flags, repo); }
    const lsRemote = runGitSafe(repo, ['ls-remote', '--heads', remote, `refs/heads/${branch}`]);
    if (!lsRemote.ok) { addCheck(report, 'git_remote_reachable', 'env_error', `远端 ${remote} 不可达: ${lsRemote.error}`); return finalizeAndEmit(report, flags, repo); }
    const remoteSha = (lsRemote.stdout.split(/\s+/)[0] || '').trim();
    const localShaRes = runGitSafe(repo, ['rev-parse', 'HEAD']);
    const localSha = localShaRes.ok ? localShaRes.stdout : '';
    const abRes = runGitSafe(repo, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
    const [ahead, behind] = abRes.ok ? abRes.stdout.split(/\s+/).map(Number) : [NaN, NaN];
    report.metrics = { branch, remote, upstream: upstream.stdout, localSha, remoteSha, ahead, behind };

    if (!remoteSha) addCheck(report, 'git_remote_sync', 'fail', `远端 ${remote} 不存在分支 ${branch}`);
    else if (localSha !== remoteSha) addCheck(report, 'git_remote_sync', 'fail', `本地 HEAD (${localSha.slice(0, 8)}) 与实时远端 (${remoteSha.slice(0, 8)}) 不一致（ahead=${ahead}, behind=${behind}）`);
    else if (behind > 0) addCheck(report, 'git_remote_sync', 'fail', `本地落后 upstream ${behind} 个提交`);
    else addCheck(report, 'git_remote_sync', 'pass', `本地 HEAD 与实时远端 ${remote}/${branch} 完全一致（${localSha.slice(0, 8)}）`);
    return finalizeAndEmit(report, flags, repo);
  }
}

/* ============================================================================
 * 3. AUDIO CHECK
 * ==========================================================================*/
function resolveFfmpeg(flags) {
  if (flags.ffmpeg) return fs.existsSync(flags.ffmpeg) ? flags.ffmpeg : null;
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) return process.env.FFMPEG_PATH;
  const probe = spawnSync('ffmpeg', ['-version'], { windowsHide: true, timeout: 5000 });
  return (!probe.error && probe.status === 0) ? 'ffmpeg' : null;
}

function parseSubtitleCues(raw, ext) {
  if (ext === '.srt' || ext === '.vtt') {
    const blocks = raw.replace(/^\uFEFF/, '').split(/\r?\n\r?\n+/);
    const cues = [];
    for (const b of blocks) {
      const lines = b.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      const tIdx = lines.findIndex(l => l.includes('-->'));
      if (tIdx === -1) continue;
      const start = lines[tIdx].split('-->')[0].trim();
      const text = lines.slice(tIdx + 1).join(' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (cues.length && cues[cues.length - 1].text === text) continue;
      cues.push({ start, text });
    }
    return cues;
  }
  return [{ start: '00:00:00', text: raw.replace(/\s+/g, ' ').trim() }];
}

function detectDuplicatePhrases(cues) {
  const hits = [];
  const re = /([\u4e00-\u9fa5A-Za-z]{2,12})[\s,，。、!！?？]{0,2}\1/g;
  const NATURAL = /^(慢慢|刚刚|往往|常常|渐渐|好好|看看|想想|说说|试试|等等|哈哈|呵呵|学习|研究|讨论|检查|考虑|休息|活动|安排|清理|整理|打扫)$/;
  for (const c of cues) {
    for (const m of c.text.matchAll(re)) {
      const p = m[1];
      if (/^(.)\1+$/.test(p) || /^\d+$/.test(p) || NATURAL.test(p)) continue;
      hits.push(`[${c.start}] 疑似连读重复「${m[0]}」`);
    }
  }
  return hits;
}

function runAudioCheck(flags) {
  const target = flags.file || flags.transcript || '';
  const profile = flags.profile || 'sleep';
  const depFiles = flags.file && flags.transcript ? [flags.transcript] : [];
  const report = makeReport('audio', target, {
    taskId: flags.task || 'default',
    profile,
    strictDedup: Boolean(flags['strict-dedup']),
  }, depFiles);

  if (!flags.file && !flags.transcript) {
    addCheck(report, 'args', 'env_error', 'Usage: auto-verify.mjs audio --file <audio_path> [--transcript <srt|vtt|txt>] [--profile sleep|lecture]');
    return finalizeAndEmit(report, flags);
  }

  if (flags.file) {
    const audioPath = path.resolve(flags.file);
    if (!fs.existsSync(audioPath)) { addCheck(report, 'audio_exists', 'fail', `音频文件不存在: ${audioPath}`); return finalizeAndEmit(report, flags, audioPath); }
    if (fs.statSync(audioPath).size < 1024) { addCheck(report, 'audio_exists', 'fail', '音频文件过小'); return finalizeAndEmit(report, flags, audioPath); }

    const ffmpeg = resolveFfmpeg(flags);
    if (!ffmpeg) { addCheck(report, 'ffmpeg_env', 'env_error', '未找到可用的 ffmpeg（请加入 PATH 或设置 FFMPEG_PATH / --ffmpeg）'); return finalizeAndEmit(report, flags, audioPath); }

    const r = spawnSync(ffmpeg, [
      '-v', 'info', '-xerror', '-i', audioPath,
      '-af', 'silencedetect=noise=-35dB:d=0.18,volumedetect', '-f', 'null', '-',
    ], { encoding: 'utf8', windowsHide: true, timeout: 90000, maxBuffer: 32 * 1024 * 1024 });

    if (r.error) { addCheck(report, 'ffmpeg_exec', 'env_error', `ffmpeg 异常/超时: ${r.error.message}`); return finalizeAndEmit(report, flags, audioPath); }
    const out = (r.stderr || '') + '\n' + (r.stdout || '');
    if (r.status !== 0) { addCheck(report, 'audio_full_decode', 'fail', `完整解码失败（exit=${r.status}）`); return finalizeAndEmit(report, flags, audioPath); }

    const durM = out.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (!durM) { addCheck(report, 'audio_full_decode', 'fail', '缺失有效音轨或时长'); return finalizeAndEmit(report, flags, audioPath); }
    const durationSec = Number(durM[1]) * 3600 + Number(durM[2]) * 60 + Number(durM[3]);
    const meanM = out.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
    const maxM = out.match(/max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
    const silences = [...out.matchAll(/silence_duration:\s*(\d+(?:\.\d+)?)/g)].map(m => Number(m[1]));
    const totalSilence = silences.reduce((a, b) => a + b, 0);
    const maxSilence = silences.length ? Math.max(...silences) : 0;
    const silenceRatio = durationSec > 0 ? totalSilence / durationSec : 0;

    report.metrics.audio = {
      profile,
      durationSec: Number(durationSec.toFixed(2)),
      meanVolumeDb: meanM ? Number(meanM[1]) : null,
      maxVolumeDb: maxM ? Number(maxM[1]) : null,
      silenceCount: silences.length,
      silenceRatioPct: Number((silenceRatio * 100).toFixed(1)),
      maxSilenceSec: Number(maxSilence.toFixed(2)),
    };

    addCheck(report, 'audio_full_decode', durationSec > 0.5 ? 'pass' : 'fail', `完整解码通过，有效时长 ${durationSec.toFixed(1)}s`);
    if (meanM && Number(meanM[1]) < -55) addCheck(report, 'audio_signal', 'fail', `平均音量过低（${meanM[1]} dB < -55 dB）`);
    else {
      const lw = (maxM && Number(maxM[1]) >= -0.05) ? [`峰值达 ${maxM[1]} dB，建议复核削波`] : [];
      addCheck(report, 'audio_loudness', lw.length ? 'warn' : 'pass', lw.length ? lw[0] : `响度正常（mean=${meanM ? meanM[1] : '?'} dB）`, lw);
    }

    const maxAllowedSilence = profile === 'sleep' ? 15.0 : 6.5;
    const pw = [];
    if (maxSilence > maxAllowedSilence) pw.push(`长静默 ${maxSilence.toFixed(2)}s > ${maxAllowedSilence}s（profile=${profile}）`);
    if (profile === 'lecture' && durationSec >= 30 && silenceRatio < 0.03) pw.push(`停顿占比 ${(silenceRatio * 100).toFixed(1)}% (<3%)`);
    addCheck(report, 'audio_pacing', pw.length ? 'warn' : 'pass', pw.length ? pw.join('；') : `停顿正常（最长 ${maxSilence.toFixed(2)}s，profile=${profile}）`, pw);
  } else {
    addCheck(report, 'audio_full_decode', 'skip', '未传 --file，仅执行转写复核');
  }

  if (flags.transcript) {
    const trPath = path.resolve(flags.transcript);
    if (!fs.existsSync(trPath)) addCheck(report, 'transcript_dedup', 'env_error', `转写文件不存在: ${trPath}`);
    else {
      const cues = parseSubtitleCues(fs.readFileSync(trPath, 'utf8'), path.extname(trPath).toLowerCase());
      if (!cues.length) addCheck(report, 'transcript_dedup', 'fail', '转写文件未解析到有效文本');
      else {
        const dups = detectDuplicatePhrases(cues);
        addCheck(report, 'transcript_dedup', dups.length ? (flags['strict-dedup'] ? 'fail' : 'warn') : 'pass',
          dups.length ? `检出 ${dups.length} 处疑似连读重复` : '未检出相邻连读重复', dups);
      }
    }
  } else {
    addCheck(report, 'transcript_dedup', 'skip', '未传 --transcript');
  }

  return finalizeAndEmit(report, flags, target);
}

/* ============================================================================
 * 4. PC-MIGRATE DIAGNOSTIC
 * ==========================================================================*/
function runPcMigrateCheck(flags) {
  const report = makeReport('pc-migrate', HOME, {
    taskId: flags.task || 'default',
    since: flags.since || null,
    baselineSnapshot: flags['baseline-snapshot'] || null,
  }, [flags['baseline-snapshot']].filter(Boolean));

  const customDirs = flags['scan-dir'] ? [path.resolve(flags['scan-dir'])] : [];
  const dirsJson = JSON.stringify(customDirs).replace(/'/g, "''");

  const psScript = `
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'SilentlyContinue'
$drives = @(Get-PSDrive -PSProvider FileSystem | ForEach-Object { $_.Name })
$driveSet = @{}
foreach ($d in $drives) { $driveSet[$d.ToUpper()] = $true }
$shell = New-Object -ComObject WScript.Shell
$custom = '${dirsJson}' | ConvertFrom-Json
if ($custom -and $custom.Count -gt 0) {
  $lnkDirs = @($custom | Where-Object { Test-Path -LiteralPath $_ })
} else {
  $lnkDirs = @(
    [Environment]::GetFolderPath('Desktop'),
    [Environment]::GetFolderPath('CommonDesktopDirectory'),
    [Environment]::GetFolderPath('StartMenu'),
    [Environment]::GetFolderPath('CommonStartMenu')
  ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -Unique
}

$valid = 0
$broken = @()
$unknown = @()

foreach ($dir in $lnkDirs) {
  Get-ChildItem -LiteralPath $dir -Filter '*.lnk' -Recurse -File | ForEach-Object {
    $lnkPath = $_.FullName
    try {
      $sc = $shell.CreateShortcut($lnkPath)
      $t = $sc.TargetPath
      $wd = $sc.WorkingDirectory
      $arg = $sc.Arguments
      if (-not $t) { return }
      if ($t -match '^\\\\\\\\') { $unknown += [PSCustomObject]@{ lnk = $lnkPath; target = $t; reason = 'network_unc_skipped' }; return }
      if ($t -notmatch '^[A-Za-z]:\\\\') { $unknown += [PSCustomObject]@{ lnk = $lnkPath; target = $t; reason = 'special_shell_target' }; return }
      $exists = $false
      try { $exists = Test-Path -LiteralPath $t -ErrorAction Stop } catch { $unknown += [PSCustomObject]@{ lnk = $lnkPath; target = $t; reason = 'access_denied' }; return }
      if (-not $exists) { $broken += [PSCustomObject]@{ lnk = $lnkPath; target = $t; issue = 'missing_target' }; return }
      if ($wd -and $wd -match '^[A-Za-z]:\\\\' -and -not (Test-Path -LiteralPath $wd)) { $broken += [PSCustomObject]@{ lnk = $lnkPath; target = $t; issue = "missing_workdir:$wd" }; return }
      if ($arg) {
        foreach ($m in [regex]::Matches($arg, '([A-Za-z]):\\\\')) {
          $drv = $m.Groups[1].Value.ToUpper()
          if (-not $driveSet.ContainsKey($drv)) { $broken += [PSCustomObject]@{ lnk = $lnkPath; target = $t; issue = "missing_drive_in_args:$($drv):\\" }; return }
        }
      }
      $valid++
    } catch {
      $unknown += [PSCustomObject]@{ lnk = $lnkPath; target = ''; reason = 'shortcut_parse_error' }
    }
  }
}

$werHits = @()
foreach ($wdir in @('C:\\Windows\\Minidump', 'C:\\ProgramData\\Microsoft\\Windows\\WER\\ReportArchive', 'C:\\ProgramData\\Microsoft\\Windows\\WER\\ReportQueue')) {
  if (Test-Path -LiteralPath $wdir) {
    Get-ChildItem -LiteralPath $wdir | Where-Object { $_.Name -match 'BlueScreen|Kernel|LiveKernel|\\.dmp$' } | Sort-Object LastWriteTime -Descending | Select-Object -First 30 | ForEach-Object {
      $werHits += [PSCustomObject]@{ name = $_.Name; time = $_.LastWriteTime.ToString('o'); path = $_.FullName }
    }
  }
}

[PSCustomObject]@{
  capturedAt = (Get-Date).ToString('o')
  existingDrives = $drives
  validShortcuts = $valid
  brokenShortcuts = $broken
  unknownAccessShortcuts = $unknown
  werCrashArtifacts = $werHits
} | ConvertTo-Json -Depth 5 -Compress
`;

  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', psScript], { encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    addCheck(report, 'pc_migrate_scan', 'env_error', `只读扫描失败: ${(r.error && r.error.message) || r.stderr}`);
    return finalizeAndEmit(report, flags, HOME);
  }
  const data = JSON.parse((r.stdout || '').trim());
  const brokenList = Array.isArray(data.brokenShortcuts) ? data.brokenShortcuts : (data.brokenShortcuts ? [data.brokenShortcuts] : []);
  const unknownList = Array.isArray(data.unknownAccessShortcuts) ? data.unknownAccessShortcuts : (data.unknownAccessShortcuts ? [data.unknownAccessShortcuts] : []);
  const werList = Array.isArray(data.werCrashArtifacts) ? data.werCrashArtifacts : (data.werCrashArtifacts ? [data.werCrashArtifacts] : []);

  if (flags['save-snapshot']) {
    const sp = path.resolve(flags['save-snapshot']);
    fs.mkdirSync(path.dirname(sp), { recursive: true });
    fs.writeFileSync(sp, JSON.stringify({ ...data, brokenShortcuts: brokenList, unknownAccessShortcuts: unknownList, werCrashArtifacts: werList }, null, 2), 'utf8');
  }

  const sinceMs = flags.since ? Date.parse(flags.since) : NaN;
  const newCrashes = Number.isFinite(sinceMs) ? werList.filter(w => Date.parse(w.time) >= sinceMs) : [];
  const histCrashes = Number.isFinite(sinceMs) ? werList.filter(w => Date.parse(w.time) < sinceMs) : werList;

  report.metrics = {
    existingDrives: data.existingDrives,
    validShortcuts: data.validShortcuts,
    brokenTotal: brokenList.length,
    unknownAccessTotal: unknownList.length,
    newCrashesSinceBaseline: newCrashes.length,
    historicalCrashes: histCrashes.length,
  };

  if (flags['baseline-snapshot']) {
    const bp = path.resolve(flags['baseline-snapshot']);
    if (!fs.existsSync(bp)) addCheck(report, 'migration_diff', 'env_error', `基线快照不存在: ${bp}`);
    else {
      const base = JSON.parse(fs.readFileSync(bp, 'utf8'));
      const baseBrokenSet = new Set((base.brokenShortcuts || []).map(b => b.lnk.toLowerCase()));
      const curBrokenSet = new Set(brokenList.map(b => b.lnk.toLowerCase()));
      const newlyBroken = brokenList.filter(b => !baseBrokenSet.has(b.lnk.toLowerCase()));
      const recovered = (base.brokenShortcuts || []).filter(b => !curBrokenSet.has(b.lnk.toLowerCase()));
      report.metrics.diff = { newlyBroken: newlyBroken.length, recovered: recovered.length };
      addCheck(report, 'migration_diff', newlyBroken.length ? 'fail' : 'pass',
        `相对迁移前快照：新增失效 ${newlyBroken.length}、已恢复 ${recovered.length}`,
        newlyBroken.map(b => `新增失效: ${b.lnk} -> ${b.target}`));
    }
  }

  addCheck(report, 'shortcut_ground_truth', brokenList.length ? 'warn' : 'pass',
    `实测快捷方式：有效 ${data.validShortcuts}、失效 ${brokenList.length}、未知/网络/无权限 ${unknownList.length}`,
    brokenList.slice(0, 25).map(b => `失效 [${b.issue}]: ${b.lnk} -> ${b.target}`));
  if (Number.isFinite(sinceMs)) addCheck(report, 'wer_minidump_since', newCrashes.length ? 'warn' : 'pass', `自 ${flags.since} 起新增崩溃 ${newCrashes.length} 条（历史旧档案 ${histCrashes.length} 条已隔离）`, newCrashes.map(c => `[${c.time}] ${c.name}`));
  else addCheck(report, 'wer_minidump_evidence', 'pass', `历史崩溃档案 ${werList.length} 条`);

  return finalizeAndEmit(report, flags, HOME);
}

/* ============================================================================
 * 5. HYGIENE
 * ==========================================================================*/
function runHygieneCheck(flags) {
  const configDir = path.resolve(flags.config || DEFAULT_CONFIG);
  const brainDir = path.resolve(flags.brain || DEFAULT_BRAIN);
  const report = makeReport('hygiene', configDir, { brainDir });

  const healthScript = path.join(configDir, 'scripts', 'agy-health.mjs');
  if (fs.existsSync(healthScript)) {
    const h = spawnSync(process.execPath, [healthScript, '--effective'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    addCheck(report, 'agy_health_delegate', (!h.error && h.status === 0) ? 'pass' : 'warn',
      (!h.error && h.status === 0) ? '已委托 agy-health.mjs --effective 核验（正常）' : `agy-health.mjs 返回状态 ${h.status}`);
  } else {
    addCheck(report, 'agy_health_delegate', 'skip', '未找到 agy-health.mjs');
  }

  let totalConvs = 0;
  let subagentOrBgConvs = 0;
  const bigLogs = [];
  if (fs.existsSync(brainDir)) {
    for (const d of fs.readdirSync(brainDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const tpath = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (fs.existsSync(tpath)) {
        totalConvs++;
        const raw = fs.readFileSync(tpath, 'utf8');
        if (!/"type"\s*:\s*"USER_INPUT"|"role"\s*:\s*"user"/.test(raw)) subagentOrBgConvs++;
      }
      const taskDir = path.join(brainDir, d.name, '.system_generated', 'tasks');
      if (fs.existsSync(taskDir)) {
        for (const f of fs.readdirSync(taskDir)) {
          const sz = fs.statSync(path.join(taskDir, f)).size;
          if (sz > 5 * 1024 * 1024) bigLogs.push(`${d.name}/${f} (${(sz / 1024 / 1024).toFixed(2)} MB)`);
        }
      }
    }
  }
  report.metrics.sessions = { totalConvs, subagentOrBackgroundConvs: subagentOrBgConvs, bigLogsCount: bigLogs.length };
  addCheck(report, 'session_inventory', 'pass', `会话目录 ${totalConvs} 个（含 ${subagentOrBgConvs} 个正常子代理/后台会话记录）`);
  addCheck(report, 'oversized_task_logs', bigLogs.length ? 'warn' : 'pass', bigLogs.length ? `存在 ${bigLogs.length} 个 >5 MB 日志` : '无超大日志', bigLogs);

  const relayRoot = process.env.AGY_DESKTOP_ROOT || '';
  addCheck(report, 'relay_off_c_drive', (relayRoot && /^C:/i.test(relayRoot)) ? 'fail' : 'pass',
    (relayRoot && /^C:/i.test(relayRoot)) ? `AGY_DESKTOP_ROOT 指向 C 盘: ${relayRoot}` : `接力根目录未占 C 盘（env=${relayRoot || '未设'}）`);

  const geminiMd = path.join(configDir, 'GEMINI.md');
  if (fs.existsSync(geminiMd)) {
    const bytes = fs.statSync(geminiMd).size;
    report.metrics.geminiMdBytes = bytes;
    addCheck(report, 'gemini_md_budget', bytes >= 24000 ? 'fail' : bytes >= 15000 ? 'warn' : 'pass', `GEMINI.md 当前 ${bytes} bytes（警戒 15000 / 截断 24000）`);
  }

  const df = spawnSync('powershell.exe', ['-NoProfile', '-Command', '[math]::Round((Get-PSDrive C).Free / 1GB, 2)'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  if (!df.error && df.status === 0 && df.stdout.trim()) {
    const freeGB = Number(df.stdout.trim());
    report.metrics.cDriveFreeGB = freeGB;
    addCheck(report, 'c_drive_free_space', freeGB < 10 ? 'fail' : freeGB < 25 ? 'warn' : 'pass', `C 盘剩余空间 ${freeGB} GB`);
  }

  return finalizeAndEmit(report, flags, configDir);
}

/* ============================================================================
 * Main dispatch
 * ==========================================================================*/
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { cmd, sub, flags } = parseArgs(process.argv.slice(2));
  const convId = flags['conversation-id'] || process.env.ANTIGRAVITY_CONVERSATION_ID || null;
  switch (cmd) {
    case 'study': runStudyCheck(flags); break;
    case 'ship': runShipCheck(sub, flags); break;
    case 'audio': runAudioCheck(flags); break;
    case 'pc-migrate': runPcMigrateCheck(flags); break;
    case 'hygiene': runHygieneCheck(flags); break;
    case 'register': {
      if (!convId || !flags.checker || !flags.target) {
        console.error('Usage: auto-verify.mjs register --checker <study|audio|ship:...> --target <path> [--task <id>] [--conversation-id <id>]');
        process.exit(2);
      }
      let p;
      try {
        p = registerRequiredCheck(convId, { taskId: flags.task || 'default', checker: flags.checker, target: flags.target, policyDigest: flags['policy-digest'] || null }, { receiptDir: flags['receipt-dir'] });
      } catch {
        console.error('登记失败，请检查回执目录和原登记表。');
        process.exit(2);
      }
      console.log(JSON.stringify({ ok: true, registry: p }));
      process.exit(0);
    }
    case 'clear-task': {
      if (!convId || !flags.task) {
        console.error('Usage: auto-verify.mjs clear-task --task <id> [--conversation-id <id>]');
        process.exit(2);
      }
      try { clearTask(convId, flags.task, { receiptDir: flags['receipt-dir'] }); }
      catch {
        console.error('清除失败，请检查回执目录和原登记表。');
        process.exit(2);
      }
      console.log(JSON.stringify({ ok: true, cleared: flags.task }));
      process.exit(0);
    }
    default:
      console.error('Usage: node auto-verify.mjs <study|ship <preflight|verify-install|verify-remote>|audio|pc-migrate|hygiene|register|clear-task> [options]');
      process.exit(2);
  }
}
