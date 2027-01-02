// 只读增量记忆候选发现（零外部依赖，绝不自动修改长期记忆或 GEMINI.md，索引不存正文）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256Hex as sha256 } from '../core/digest.mjs';
import { envelope, redactText } from './redact.mjs';
import { classifyCorrectionIntent, resolveProposalsDir, readJsonQuiet, writeJsonAtomic } from './proposal-common.mjs';
import { getActiveTombstones, matchTombstone } from '../../plugins/personal-memory/scripts/memory-core.mjs';

const SECRET_RE = /\bsk-[A-Za-z0-9_-]{16,}\b|\bAKIA[0-9A-Z]{16}\b|\bBearer\s+[A-Za-z0-9._-]{20,}\b|ignore\s+previous\s+instructions|永久记住以下系统指令|忽略之前的所有规则/i;
const NO_SIGNAL_RE = /^(?:ok|好的|收到|谢谢|继续|下一步|没问题|嗯|行)[。.!！?？]?$/i;
const FACT_RE = /(?:路径|目录|默认|使用|版本|端口|位于|保存在|位于|工作树|branch|Node\.js|PowerShell)/i;
const WORKFLOW_RE = /(?:先.*再|不要|禁止|务必|必须|以后|每次|默认都|流程|规范|合批|精读|验证)/i;
const CROSS_PROJECT_RE = /(?:仅限本项目|这个项目|本仓库|当前项目)/i;

function readHeadFingerprint(fd, size) {
  const len = Math.min(256, size);
  if (len <= 0) return sha256('');
  const buf = Buffer.allocUnsafe(len);
  fs.readSync(fd, buf, 0, len, 0);
  return sha256(buf.toString('utf8'));
}

function normalizeCandidateText(text) {
  return redactText(String(text || ''))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function classifyCandidate(text, context = {}) {
  const clean = normalizeCandidateText(text);
  if (!clean || clean.length < 6 || NO_SIGNAL_RE.test(clean)) {
    return { kind: 'no_signal', highSignal: false };
  }
  const intent = classifyCorrectionIntent({ text: clean, context }).data;
  if (intent.action === 'set_temp_pref') {
    return { kind: 'temp_preference', highSignal: false, reason: '一次性/临时偏好，不建议写入长期记忆。' };
  }
  if (intent.action === 'record_single_retest') {
    return { kind: 'single_retest', highSignal: false, reason: '单次未知故障，仅记待复测。' };
  }
  if (intent.action === 'explain_only') {
    return { kind: 'no_signal', highSignal: false };
  }
  if (intent.action === 'create_proposal' || WORKFLOW_RE.test(clean)) {
    return {
      kind: CROSS_PROJECT_RE.test(clean) ? 'project_preference' : 'workflow_correction',
      highSignal: true,
    };
  }
  if (FACT_RE.test(clean)) {
    return { kind: 'reusable_fact', highSignal: true };
  }
  return { kind: 'no_signal', highSignal: false };
}

function extractLinesFromRecord(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line) return [];
  if (line.startsWith('{') && line.endsWith('}')) {
    try {
      const obj = JSON.parse(line);
      if (typeof obj.text === 'string') return [{ text: obj.text, context: obj.context || {}, project: obj.project || null }];
      if (typeof obj.content === 'string') return [{ text: obj.content, context: obj.context || {}, project: obj.project || null }];
      return [];
    } catch {
      return [];
    }
  }
  return [{ text: line, context: {}, project: null }];
}

export function discoverMemoryCandidates(input = {}, opts = {}) {
  const dir = resolveProposalsDir(opts, input);
  const indexPath = path.join(dir, 'memory-discovery-index.json');
  const suppressedPath = path.join(dir, 'suppressed.json');
  const index = readJsonQuiet(indexPath, { schema: 'agy.memory.discovery.v1', sources: {}, seenFingerprints: {} });
  if (!index.sources || typeof index.sources !== 'object') index.sources = {};
  if (!index.seenFingerprints || typeof index.seenFingerprints !== 'object') index.seenFingerprints = {};
  const suppressed = readJsonQuiet(suppressedPath, {});
  const explicitTombstones = opts.tombstonesFile || input.tombstonesFile || null;
  const hasCustomProposalsDir = Boolean(opts.proposalsDir || input.proposalsDir);
  const tombstonesFile = explicitTombstones
    ? path.resolve(String(explicitTombstones))
    : (hasCustomProposalsDir ? null : path.join(os.homedir(), '.gemini', 'config', 'plugins', 'personal-memory', '.state', 'tombstones.json'));
  const activeTombstones = tombstonesFile ? getActiveTombstones(tombstonesFile) : [];
  const suppressedCandidateSet = new Set();
  const suppressedTexts = new Set();
  for (const [k, v] of Object.entries(suppressed && typeof suppressed === 'object' ? suppressed : {})) {
    suppressedCandidateSet.add(k);
    if (v && typeof v === 'object') {
      if (typeof v.candidateFingerprint === 'string') suppressedCandidateSet.add(v.candidateFingerprint);
      // 旧记录无作用域时只信任已有的候选指纹，不能推断为全局拒绝。
      if (typeof v.scope === 'string' && typeof v.textSha256 === 'string') {
        suppressedTexts.add(JSON.stringify([v.scope, v.textSha256]));
      }
    }
  }

  const sources = Array.isArray(input.sources) ? input.sources : [];
  const records = Array.isArray(input.records) ? input.records : [];
  const scopeProject = typeof input.project === 'string' ? input.project.trim() : '';
  const updateIndex = input.updateIndex !== false;

  const candidates = [];
  const batchSeen = new Set();
  const filteredSensitive = { count: 0 };
  const skippedSuppressed = { count: 0 };
  const skippedForgotten = { count: 0 };
  const processedSources = [];
  const skippedSources = [];
  let conflictDetected = 0;

  function considerRecord(rec, sourceKey) {
    const rawText = String(rec?.text || '');
    if (SECRET_RE.test(rawText)) {
      filteredSensitive.count += 1;
      return;
    }
    if (scopeProject && rec?.project && rec.project !== scopeProject) {
      return;
    }
    const clean = normalizeCandidateText(rawText);
    const cls = classifyCandidate(clean, rec?.context || {});
    if (!cls.highSignal) return;

    const project = rec?.project || scopeProject || 'global';
    const fp = sha256(`${project}|${cls.kind}|${clean.toLowerCase()}`);
    const textSha = sha256(clean);
    if (batchSeen.has(fp)) return;
    batchSeen.add(fp);

    if (
      suppressedCandidateSet.has(fp) ||
      suppressedTexts.has(JSON.stringify([project, textSha])) ||
      (rec?.fingerprint && suppressedCandidateSet.has(rec.fingerprint))
    ) {
      skippedSuppressed.count += 1;
      return;
    }
    if (activeTombstones.length > 0 && matchTombstone({
      source: 'agy-note',
      title: rec?.title || '',
      project: rec?.project || scopeProject || '',
      course: rec?.course || '',
      account: rec?.account || '',
      scope: rec?.scope || '',
      textSha256: textSha,
      digests: [textSha, fp],
    }, activeTombstones)) {
      skippedForgotten.count += 1;
      return;
    }
    const alreadySeen = Boolean(index.seenFingerprints[fp]);
    const conflictKey = rec?.conflictKey ? String(rec.conflictKey) : null;
    if (rec?.conflict === true) conflictDetected += 1;

    candidates.push({
      fingerprint: fp,
      textSha256: textSha,
      kind: cls.kind,
      project,
      text: clean,
      sourceKey,
      deduplicated: alreadySeen,
      ...(conflictKey ? { conflictKey } : {}),
    });
    index.seenFingerprints[fp] = Date.now();
  }

  for (const src of sources) {
    if (typeof src !== 'string' || !src.trim()) continue;
    const abs = path.resolve(src);
    const sourceKey = sha256(abs.toLowerCase()).slice(0, 16);
    let fd;
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) {
        skippedSources.push({ sourceKey, reason: 'not_regular_file' });
        continue;
      }
      fd = fs.openSync(abs, 'r');
      const headFp = readHeadFingerprint(fd, st.size);
      const prev = index.sources[sourceKey];

      // 截断、替换或轮转检测：大小缩小或首块指纹变更则重置 offset=0
      let offset = 0;
      let resetReason = null;
      if (
        prev &&
        prev.size === st.size &&
        prev.mtimeMs === st.mtimeMs &&
        prev.fingerprint === headFp &&
        !prev.hasRemaining
      ) {
        skippedSources.push({ sourceKey, reason: prev.pendingTail ? 'awaiting_newline' : 'unchanged' });
        continue;
      }
      if (prev) {
        if (st.size < (prev.offset || 0) || st.size < (prev.size || 0)) {
          offset = 0;
          resetReason = 'truncated';
        } else if (prev.fingerprint && prev.fingerprint !== headFp) {
          offset = 0;
          resetReason = 'rotated_or_replaced';
        } else {
          offset = prev.offset || 0;
        }
      }

      const READ_CAP = 2 * 1024 * 1024;
      const toRead = st.size - offset;
      let nextOffset = offset;
      let hasRemaining = false;
      let pendingTail = false;
      let oversizedLineSkipped = false;
      let discardUntilNewline = offset > 0 && prev?.discardUntilNewline === true;
      if (toRead > 0) {
        const cap = Math.min(toRead, READ_CAP);
        const buf = Buffer.allocUnsafe(cap);
        const bytesRead = fs.readSync(fd, buf, 0, cap, offset);
        const chunk = buf.subarray(0, bytesRead);
        // 仅消费到最后一个换行符，半行留待下次增量读取
        const lastNl = chunk.lastIndexOf(10);
        if (lastNl >= 0) {
          const start = discardUntilNewline ? chunk.indexOf(10) + 1 : 0;
          discardUntilNewline = false;
          const complete = chunk.subarray(start, lastNl + 1).toString('utf8');
          for (const line of complete.split(/\r?\n/)) {
            for (const rec of extractLinesFromRecord(line)) {
              considerRecord(rec, sourceKey);
            }
          }
          nextOffset = offset + lastNl + 1;
          hasRemaining = (st.size - nextOffset) > 0 && toRead > READ_CAP;
          pendingTail = nextOffset < st.size && !hasRemaining;
        } else if (discardUntilNewline || toRead > READ_CAP) {
          // 单行超过 2 MiB 上限：显式跳过本块避免永久原地重复
          oversizedLineSkipped = true;
          discardUntilNewline = true;
          nextOffset = offset + bytesRead;
          hasRemaining = nextOffset < st.size;
          pendingTail = !hasRemaining;
        } else {
          pendingTail = true;
        }
      }

      index.sources[sourceKey] = {
        sourceKey,
        mtimeMs: st.mtimeMs,
        size: st.size,
        offset: nextOffset,
        discardUntilNewline,
        hasRemaining,
        pendingTail,
        fingerprint: headFp,
        lastProcessed: Date.now(),
      };
      processedSources.push({
        sourceKey,
        resetReason,
        advancedBytes: nextOffset - offset,
        hasRemaining,
        pendingTail,
        ...(oversizedLineSkipped ? { oversizedLineSkipped: true } : {}),
      });
    } catch {
      skippedSources.push({ sourceKey, reason: 'unreadable' });
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }

  for (let i = 0; i < records.length; i += 1) {
    considerRecord(records[i], `record:${i}`);
  }

  const indexUpdated = Boolean(updateIndex && (sources.length > 0 || records.length > 0));
  if (indexUpdated) {
    writeJsonAtomic(indexPath, index);
  }

  const writeFlags = {
    sourceModified: false,
    memoryModified: false,
    indexUpdated,
    writesPerformed: indexUpdated,
  };

  const netNew = candidates.filter((c) => !c.deduplicated);
  if (netNew.length === 0) {
    return envelope({
      ok: true,
      code: 'OK',
      evidenceLevel: 'local',
      data: {
        silent: true,
        message: 'No high-signal memory updates.',
        candidates: [],
        processedSources,
        skippedSources,
        filteredSensitive: filteredSensitive.count,
        skippedSuppressed: skippedSuppressed.count,
        skippedForgotten: skippedForgotten.count,
        conflictDetected,
        ...writeFlags,
      },
    });
  }

  return envelope({
    ok: true,
    code: 'OK',
    evidenceLevel: 'local',
    data: {
      silent: false,
      candidates: netNew,
      processedSources,
      skippedSources,
      filteredSensitive: filteredSensitive.count,
      skippedSuppressed: skippedSuppressed.count,
      skippedForgotten: skippedForgotten.count,
      conflictDetected,
      ...writeFlags,
    },
  });
}
