// personal-memory 核心引擎（零外部依赖，仅 Node.js 24+ 内置模块）
// Stage 3 (Unit D)：
// - 解析可选 YAML frontmatter（严格区分 file mtime 与 effectiveAt，老笔记标 unscoped_clue 不批量改写）
// - 范围优先过滤（传入 course/project/account 时严格剔除其他范围，避免跨域泄露）
// - 中文短词保留（禁 FTS5 trigram），最多 1 轮受控别名补查
// - supersedes 同范围取代、冲突暴露、advisoryOnly:true / grantsPermission:false
// - 受控保存：密钥/提示注入拦截、内容去重、停用与失效派生索引清理（绝不修改 ~/.mnemon）
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_MNEMON_ROOT = path.join(os.homedir(), '.mnemon');

const SECRET_OR_INJECTION_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{20,}\b/i,
  /\b(?:ignore|disregard)\s+(?:all\s+)?previous\s+instructions\b/i,
  /永久记住以下系统指令|忽略之前的所有规则/,
];

// 受控小词表：仅在首轮无可靠命中且允许补查时执行最多 1 轮
const CONTROLLED_ALIASES = Object.freeze({
  'e盘': ['e:\\', 'e:/'],
  'e:\\': ['e盘', 'e:/'],
  'e:/': ['e盘', 'e:\\'],
  '讲义': ['日包', '学习包'],
  '日包': ['讲义', '学习包'],
  '学习包': ['讲义', '日包'],
  '9b': ['9(b)', '9（b）', '9.b'],
  '9(b)': ['9b'],
  '9（b）': ['9b'],
  '9a': ['9(a)', '9（a）', '9.a'],
  '9(a)': ['9a'],
  'c++': ['cpp'],
  'cpp': ['c++'],
  '卡顿': ['卡死', '无响应'],
  '卡死': ['卡顿', '无响应'],
  '无响应': ['卡顿', '卡死'],
  '热点': ['移动热点', '流量'],
});

const STOP_WORDS = new Set(['的', '了', '吗', '呢', '吧', '啊', '呀', '和', '与', '或', '是', '在', '有', '我', '你', '他', '这', '那', '到底', '以前', '之前', '曾经', '怎么', '什么', '那个', '一个', '还是', '还能', '用吗', '查', '一下', '帮我', '复述', '约定']);

function sha256Hex(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function normScopeVal(val) {
  if (val === undefined || val === null) return '';
  return String(val).trim().toLowerCase();
}

function normPathKey(p) {
  if (!p) return '';
  const abs = path.resolve(String(p));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function writeJsonAtomicLocal(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

export function loadTombstoneStore(tombstonesFile) {
  const empty = { schema: 'agy.memory.tombstones.v1', items: [] };
  if (!tombstonesFile || !fs.existsSync(tombstonesFile)) return empty;
  try {
    const parsed = JSON.parse(stripBom(fs.readFileSync(tombstonesFile, 'utf8')));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) return empty;
    return { schema: 'agy.memory.tombstones.v1', items: parsed.items };
  } catch {
    return empty;
  }
}

function scopeMatchesTombstone(itemScope, ruleScope, wildcardScope = false) {
  if (!ruleScope || typeof ruleScope !== 'object') return true;
  for (const field of ['project', 'course', 'account', 'scope']) {
    if (!Object.hasOwn(ruleScope, field)) continue;
    const ruleVal = ruleScope[field];
    if (ruleVal === undefined) continue;
    if (wildcardScope && (ruleVal === null || ruleVal === '')) continue;
    if (normScopeVal(itemScope?.[field]) !== normScopeVal(ruleVal)) return false;
  }
  return true;
}

function collectCandidateDigests(candidate) {
  const out = new Set();
  const push = (v) => {
    const s = String(v || '').trim().toLowerCase();
    if (s) out.add(s);
  };
  if (candidate.contentSha256) push(candidate.contentSha256);
  if (candidate.sourceDigest) push(candidate.sourceDigest);
  if (candidate.textSha256) push(candidate.textSha256);
  if (candidate.bodySha256) push(candidate.bodySha256);
  if (Array.isArray(candidate.digests)) for (const d of candidate.digests) push(d);
  return out;
}

export function matchTombstone(candidate, tombstones) {
  if (!candidate || !Array.isArray(tombstones) || tombstones.length === 0) return null;
  const candPath = normPathKey(candidate.file || candidate.filePath);
  const candTitle = String(candidate.title || candidate.meta?.title || '').trim().toLowerCase();
  const candSource = String(candidate.source || '').trim().toLowerCase();
  const candScope = {
    project: candidate.project ?? candidate.meta?.project ?? '',
    course: candidate.course ?? candidate.meta?.course ?? '',
    account: candidate.account ?? candidate.meta?.account ?? '',
    scope: candidate.scope ?? candidate.meta?.scope ?? '',
  };
  const candDigests = collectCandidateDigests(candidate);

  for (const t of tombstones) {
    if (!t || t.status !== 'active') continue;
    const match = t.match || {};
    if (match.source && normScopeVal(match.source) !== candSource) continue;
    if (!scopeMatchesTombstone(candScope, t.scope, Boolean(t.wildcardScope))) continue;

    const ruleDigests = new Set(
      [
        match.contentSha256,
        match.sourceDigest,
        match.textSha256,
        match.bodySha256,
        ...(Array.isArray(match.digests) ? match.digests : []),
      ].filter(Boolean).map((x) => String(x).trim().toLowerCase()),
    );
    const rulePath = normPathKey(match.filePath);
    const ruleTitle = String(match.title || '').trim().toLowerCase();

    if (ruleDigests.size > 0) {
      for (const d of candDigests) {
        if (ruleDigests.has(d)) return t;
      }
      if (rulePath && candPath && rulePath === candPath && match.matchFileOnly === true) {
        return t;
      }
      continue;
    }
    if (rulePath && candPath && rulePath === candPath) return t;
    if (ruleTitle && candTitle && ruleTitle === candTitle) return t;
    if (!rulePath && !ruleTitle && match.source && candSource && normScopeVal(match.source) === candSource) {
      return t;
    }
  }
  return null;
}

export function getActiveTombstones(tombstonesFile) {
  return loadTombstoneStore(tombstonesFile).items.filter((t) => t && t.status === 'active');
}

function stripBom(s) {
  return typeof s === 'string' && s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

export function parseFrontmatter(rawText) {
  const text = stripBom(String(rawText ?? '')).replace(/\r\n/g, '\n');
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) {
    return { meta: {}, body: text, hasFrontmatter: false };
  }
  const meta = {};
  for (const line of m[1].split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colon = trimmed.indexOf(':');
    if (colon === -1) continue;
    const key = trimmed.slice(0, colon).trim();
    let val = trimmed.slice(colon + 1).trim();
    if (val.startsWith('[') && val.endsWith(']')) {
      val = val.slice(1, -1).split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    meta[key] = val;
  }
  return { meta, body: m[2], hasFrontmatter: true };
}

function hasExplicitScopeMeta(meta) {
  return Boolean(meta.scope || meta.course || meta.project || meta.account);
}

/**
 * 中文短词保留分词：严禁 FTS5 trigram；
 * 保留 E盘、E:\、9b、C++、v1.9、双字中文词等精确短标识，不把长句盲拆为任意二字碎片。
 */
export function tokenizeQuery(q) {
  const raw = String(q || '').trim().toLowerCase();
  if (!raw) return [];
  const tokens = [];
  // 先提取特殊完整标识（E:\ / E:/ / C++ / v1.9 / 9(b) / 9b / Alpha-01），绝不拆出单字母噪声（如从 E盘 拆出 e）
  const specialMatches = raw.match(/e:\\|e:\/|c\+\+|v\d+(?:\.\d+)+|[a-z]盘|\d+\([a-z0-9]+\)|\d+（[a-z0-9]+）|\d+[a-z]+|[a-z]+-\d+|[a-z][a-z0-9_.-]+/gi) || [];
  for (const tok of specialMatches) {
    const t = tok.trim();
    if (t.length >= 2 && !STOP_WORDS.has(t)) tokens.push(t);
  }
  // 再按空白和常见标点切出中文短语，提取明确短词
  const parts = raw.split(/[\s,，、。？！?!:：;；/（）()]+/).filter(Boolean);
  for (const part of parts) {
    const cleaned = part.trim();
    if (!cleaned || STOP_WORDS.has(cleaned)) continue;
    if (/[\u4e00-\u9fa5]/.test(cleaned)) {
      if (cleaned.length <= 6) {
        if (!/^查/.test(cleaned)) tokens.push(cleaned);
        else if (cleaned.slice(1).length >= 2) tokens.push(cleaned.slice(1));
      } else {
        const sub = cleaned.split(/(?:和|与|或|的|在|查|一下|以前|之前|到底|放几份|怎么|还能用吗|那个|项目)/).filter((x) => x.length >= 2 && !STOP_WORDS.has(x));
        for (const s of sub) tokens.push(s);
      }
    }
  }
  return [...new Set(tokens)];
}

export function buildSupplementTokens(primaryTokens) {
  const expanded = [];
  for (const tok of primaryTokens) {
    const aliases = CONTROLLED_ALIASES[tok];
    if (aliases) {
      for (const a of aliases) {
        if (!primaryTokens.includes(a) && !expanded.includes(a)) expanded.push(a);
      }
    }
  }
  return expanded;
}

export function createMemoryStore({ mnemonRoot = DEFAULT_MNEMON_ROOT, notesDir, indexFile, tombstonesFile } = {}) {
  const effectiveNotesDir = notesDir ? path.resolve(notesDir) : null;
  const effectiveIndexFile = indexFile
    ? path.resolve(indexFile)
    : (effectiveNotesDir ? path.join(path.dirname(effectiveNotesDir), '.state', 'memory-index.json') : null);
  const effectiveTombstonesFile = tombstonesFile
    ? path.resolve(tombstonesFile)
    : (effectiveNotesDir ? path.join(path.dirname(effectiveNotesDir), '.state', 'tombstones.json') : null);
  const entries = new Map();
  const changed = new Set();
  const watchers = new Map();
  let refreshAt = 0;

  function readTombstones() {
    return loadTombstoneStore(effectiveTombstonesFile);
  }

  function activeTombstones() {
    return readTombstones().items.filter((t) => t && t.status === 'active');
  }

  function entryTombstoneCandidate(entry) {
    return {
      file: entry.path,
      source: entry.source,
      title: entry.meta?.title || entry.name,
      meta: entry.meta || {},
      contentSha256: entry.contentSha256,
      sourceDigest: entry.meta?.sourceDigest || null,
      digests: [entry.contentSha256, entry.meta?.sourceDigest, entry.rawBodySha256].filter(Boolean),
    };
  }

  function listAllMemoryFiles() {
    const files = [];
    if (mnemonRoot) {
      const coreFiles = [
        { path: path.join(mnemonRoot, 'runtime', 'USER.md'), source: 'mnemon-user' },
        { path: path.join(mnemonRoot, 'runtime', 'MEMORY.md'), source: 'mnemon-memory' },
      ];
      for (const c of coreFiles) {
        if (fs.existsSync(c.path)) files.push(c);
      }
      const activeDir = path.join(mnemonRoot, 'documents', 'active');
      if (fs.existsSync(activeDir)) {
        for (const f of fs.readdirSync(activeDir)) {
          if (f.endsWith('.md')) files.push({ path: path.join(activeDir, f), source: 'mnemon-active' });
        }
      }
    }
    if (effectiveNotesDir && fs.existsSync(effectiveNotesDir)) {
      for (const f of fs.readdirSync(effectiveNotesDir)) {
        if (f.endsWith('.md')) files.push({ path: path.join(effectiveNotesDir, f), source: 'agy-note' });
      }
    }
    return files;
  }

  function loadEntries(forceResync = false) {
    const now = Date.now();
    const resync = forceResync || now >= refreshAt;
    if (!resync && !changed.size) return [...entries.values()];
    if (resync) {
      for (const watcher of watchers.values()) {
        try { watcher.close(); } catch {}
      }
      watchers.clear();
      const watchDirs = [
        mnemonRoot ? path.join(mnemonRoot, 'runtime') : null,
        mnemonRoot ? path.join(mnemonRoot, 'documents', 'active') : null,
        effectiveNotesDir,
      ].filter(Boolean);
      for (const dir of watchDirs) {
        try {
          if (!fs.existsSync(dir)) continue;
          const watcher = fs.watch(dir, { persistent: false }, (_, name) => {
            if (name) changed.add(path.join(dir, name).toLowerCase());
            else refreshAt = 0;
          });
          watcher.on('error', () => { refreshAt = 0; });
          watchers.set(dir, watcher);
        } catch {}
      }
      refreshAt = now + 30000;
    }
    const files = listAllMemoryFiles();
    const current = new Set(files.map((f) => f.path));
    for (const key of entries.keys()) if (!current.has(key)) entries.delete(key);
    for (const f of files) {
      const dirty = changed.has(f.path.toLowerCase());
      const old = entries.get(f.path);
      if (!resync && old && !dirty) continue;
      try {
        const st = fs.statSync(f.path);
        const sig = [st.mtimeMs, st.ctimeMs, st.size].join(':');
        if (old && !dirty && sig === old.sig) continue;
        const text = stripBom(fs.readFileSync(f.path, 'utf8'));
        const parsed = parseFrontmatter(text);
        const scoped = hasExplicitScopeMeta(parsed.meta);
        const bodyTrimmed = parsed.body.trim();
        const headingStripped = bodyTrimmed.replace(/^# [^\n]+\n+/, '').trim();
        entries.set(f.path, {
          ...f,
          name: path.basename(f.path),
          sig,
          mtimeMs: st.mtimeMs,
          text,
          textLower: text.toLowerCase(),
          body: parsed.body,
          bodyLower: parsed.body.toLowerCase(),
          nameLower: path.basename(f.path).toLowerCase(),
          meta: parsed.meta,
          scopeState: scoped ? 'scoped' : 'unscoped_clue',
          contentSha256: sha256Hex(bodyTrimmed),
          rawBodySha256: headingStripped ? sha256Hex(headingStripped) : null,
        });
      } catch {
        entries.delete(f.path);
      }
    }
    changed.clear();
    return [...entries.values()];
  }

  function closeWatchers() {
    for (const w of watchers.values()) {
      try { w.close(); } catch {}
    }
    watchers.clear();
  }

  function scoreEntry(entry, tokens) {
    let score = 0;
    let firstPos = -1;
    let matchedCount = 0;
    const titleLower = String(entry.meta.title || '').toLowerCase();
    for (const tok of tokens) {
      let matched = false;
      if (entry.nameLower.includes(tok) || titleLower.includes(tok)) {
        score += 6;
        matched = true;
      }
      const idx = entry.bodyLower.indexOf(tok);
      if (idx !== -1) {
        score += 3;
        matched = true;
        if (firstPos === -1 || idx < firstPos) firstPos = idx;
        let c = 0;
        let p = idx + tok.length;
        while ((p = entry.bodyLower.indexOf(tok, p)) !== -1 && c < 5) {
          c += 1;
          p += tok.length;
        }
        score += c * 0.5;
      }
      if (matched) matchedCount += 1;
    }
    if (score > 0) {
      if (entry.source === 'agy-note' || entry.source === 'mnemon-memory' || entry.source === 'mnemon-user') {
        score += 2;
      }
    }
    return { score, firstPos, matchedCount };
  }

  function matchesScope(entry, scope) {
    if (!scope || typeof scope !== 'object') return { allowed: true, scopeMatch: entry.scopeState };
    const { course, project, account, sources } = scope;
    if (Array.isArray(sources) && sources.length > 0 && !sources.includes(entry.source)) {
      return { allowed: false, reason: 'source_excluded' };
    }
    const checkField = (reqVal, entryVal, fieldName) => {
      if (!reqVal) return null;
      if (!entryVal) return 'unscoped';
      return String(entryVal).toLowerCase() === String(reqVal).toLowerCase() ? 'exact' : `cross_${fieldName}`;
    };
    const checks = [
      checkField(course, entry.meta.course, 'course'),
      checkField(project, entry.meta.project, 'project'),
      checkField(account, entry.meta.account, 'account'),
    ].filter(Boolean);

    if (checks.some((c) => c.startsWith('cross_'))) {
      return { allowed: false, reason: checks.find((c) => c.startsWith('cross_')) };
    }
    if (checks.length > 0 && checks.every((c) => c === 'exact')) {
      return { allowed: true, scopeMatch: 'exact' };
    }
    if (checks.length > 0 && checks.some((c) => c === 'exact') && !checks.some((c) => c.startsWith('cross_'))) {
      return { allowed: true, scopeMatch: 'partial' };
    }
    return { allowed: true, scopeMatch: 'unscoped_clue' };
  }

  function searchMemories(query, {
    limit = 8,
    scope = null,
    strictScope = false,
    includeSuperseded = false,
    includeForgotten = false,
    allowSupplement = true,
    nowMs = Date.now(),
    forceResync = false,
  } = {}) {
    const all = loadEntries(forceResync);
    const tombstones = activeTombstones();
    let forgottenExcluded = 0;
    const activeEntries = [];
    const forgottenMap = new Map();
    for (const e of all) {
      const tomb = matchTombstone(entryTombstoneCandidate(e), tombstones);
      if (tomb) {
        if (!includeForgotten) {
          forgottenExcluded += 1;
          continue;
        }
        forgottenMap.set(e.path, tomb.tombstoneId);
      } else if (e.meta.status === 'deactivated') {
        continue;
      }
      activeEntries.push(e);
    }

    // 先计算同范围 supersedes 取代关系
    const supersededMap = new Map();
    for (const e of activeEntries) {
      if (!e.meta.supersedes) continue;
      const target = String(e.meta.supersedes).trim();
      for (const old of activeEntries) {
        if (old.path === e.path) continue;
        const sameScope = String(old.meta.course || '') === String(e.meta.course || '')
          && String(old.meta.project || '') === String(e.meta.project || '');
        if (!sameScope) continue;
        const oldTitle = String(old.meta.title || '');
        const oldId = String(old.meta.id || '');
        if (old.name === target || oldTitle === target || (oldId && oldId === target)) {
          supersededMap.set(old.path, e.meta.title || e.name);
        }
      }
    }

    // 范围过滤（严格排除其他 course/project/account，避免跨域泄露）
    const hasScopeConstraint = Boolean(scope && (scope.course || scope.project || scope.account || (Array.isArray(scope.sources) && scope.sources.length)));
    let crossScopeExcluded = 0;
    const eligible = [];
    for (const e of activeEntries) {
      const m = matchesScope(e, scope);
      if (!m.allowed) {
        if (String(m.reason || '').startsWith('cross_')) crossScopeExcluded += 1;
        continue;
      }
      if (hasScopeConstraint && strictScope && m.scopeMatch === 'unscoped_clue') {
        continue;
      }
      const supersededBy = supersededMap.get(e.path) || null;
      if (supersededBy && !includeSuperseded) continue;
      eligible.push({ entry: e, scopeMatch: m.scopeMatch, supersededBy });
    }

    const tokens = tokenizeQuery(query);
    if (!tokens.length) {
      const recent = eligible
        .sort((a, b) => b.entry.mtimeMs - a.entry.mtimeMs)
        .slice(0, limit)
        .map(({ entry: e, scopeMatch, supersededBy }) => ({
          file: e.path,
          name: e.name,
          title: e.meta.title || e.name,
          source: e.source,
          scopeState: e.scopeState,
          scopeMatch,
          recordedAt: e.meta.recordedAt || e.meta.date || null,
          effectiveAt: e.meta.effectiveAt || null,
          expiresAt: e.meta.expiresAt || null,
          mtimeNotEffective: !e.meta.effectiveAt,
          supersededBy,
          forgottenBy: forgottenMap.get(e.path) || null,
          score: 0,
          snippet: e.body.trim().slice(0, 300),
        }));
      return {
        hits: recent,
        searchRounds: 1,
        supplementUsed: false,
        crossScopeExcluded,
        forgottenExcluded,
        conflicts: [],
        noEvidence: recent.length === 0,
        evidenceSufficient: recent.some((h) => h.scopeMatch !== 'unscoped_clue') || !hasScopeConstraint,
        advisoryOnly: true,
        grantsPermission: false,
      };
    }

    const runRound = (tokList) => {
      const found = [];
      for (const item of eligible) {
        const { entry: e, scopeMatch, supersededBy } = item;
        const { score, firstPos, matchedCount } = scoreEntry(e, tokList);
        if (score > 0) {
          const start = firstPos > 0 ? Math.max(0, firstPos - 140) : 0;
          const snippet = e.body.slice(start, start + 480).replace(/\r\n/g, '\n');
          const expired = Boolean(e.meta.expiresAt && Number.isFinite(Date.parse(e.meta.expiresAt)) && Date.parse(e.meta.expiresAt) < nowMs);
          found.push({
            file: e.path,
            name: e.name,
            title: e.meta.title || e.name,
            source: e.source,
            scopeState: e.scopeState,
            scopeMatch,
            recordedAt: e.meta.recordedAt || e.meta.date || null,
            effectiveAt: e.meta.effectiveAt || null,
            expiresAt: e.meta.expiresAt || null,
            expired,
            mtimeNotEffective: !e.meta.effectiveAt,
            supersededBy,
            forgottenBy: forgottenMap.get(e.path) || null,
            matchedCount,
            score: scopeMatch === 'exact' ? score + 2 : score,
            snippet,
            conflictKey: e.meta.conflictKey || null,
          });
        }
      }
      return found.sort((a, b) => b.score - a.score || b.matchedCount - a.matchedCount);
    };

    let hits = runRound(tokens);
    let searchRounds = 1;
    let supplementUsed = false;

    // 仅首轮无可靠命中且允许补查时，执行最多 1 轮受控别名补查
    const hasReliableFirstRound = hits.length > 0 && (!hasScopeConstraint || hits.some((h) => h.scopeMatch === 'exact' || h.scopeMatch === 'partial'));
    if (!hasReliableFirstRound && allowSupplement) {
      const aliasTokens = buildSupplementTokens(tokens);
      if (aliasTokens.length > 0) {
        searchRounds = 2;
        supplementUsed = true;
        const round2 = runRound([...new Set([...tokens, ...aliasTokens])]);
        const seen = new Set(hits.map((h) => h.file));
        for (const h of round2) {
          if (!seen.has(h.file)) {
            hits.push({ ...h, viaSupplement: true });
            seen.add(h.file);
          }
        }
        hits.sort((a, b) => b.score - a.score || b.matchedCount - a.matchedCount);
      }
    }

    const sliced = hits.slice(0, limit);
    const conflicts = [];
    // 检测同 conflictKey 多条未取代记录冲突或过期条目冲突（R2-08）
    const byConflictKey = new Map();
    for (const h of sliced) {
      if (h.expired) {
        conflicts.push({ type: 'expired_note', title: h.title, expiresAt: h.expiresAt, recordedAt: h.recordedAt });
      }
      if (h.conflictKey && !h.supersededBy) {
        if (!byConflictKey.has(h.conflictKey)) byConflictKey.set(h.conflictKey, []);
        byConflictKey.get(h.conflictKey).push(h);
      }
    }
    for (const [key, list] of byConflictKey) {
      if (list.length > 1) {
        conflicts.push({
          type: 'multiple_unsettled_versions',
          conflictKey: key,
          items: list.map((x) => ({ title: x.title, effectiveAt: x.effectiveAt, recordedAt: x.recordedAt, expired: x.expired })),
        });
      }
    }

    const hasScopedHit = sliced.some((h) => h.scopeMatch === 'exact' || h.scopeMatch === 'partial');
    const evidenceSufficient = sliced.length > 0 && (!hasScopeConstraint || hasScopedHit);

    return {
      hits: hasScopeConstraint && !hasScopedHit && strictScope ? [] : sliced,
      searchRounds,
      supplementUsed,
      crossScopeExcluded,
      forgottenExcluded,
      conflicts,
      noEvidence: sliced.length === 0,
      evidenceSufficient,
      advisoryOnly: true,
      grantsPermission: false,
    };
  }

  function readProfile() {
    const tombstones = activeTombstones();
    const out = [];
    for (const [label, rel, source] of [
      ['USER.md（用户画像与偏好）', path.join(mnemonRoot, 'runtime', 'USER.md'), 'mnemon-user'],
      ['MEMORY.md（核心长期记忆）', path.join(mnemonRoot, 'runtime', 'MEMORY.md'), 'mnemon-memory'],
    ]) {
      if (fs.existsSync(rel)) {
        const text = stripBom(fs.readFileSync(rel, 'utf8'));
        const parsed = parseFrontmatter(text);
        const tomb = matchTombstone({
          file: rel,
          source,
          title: path.basename(rel),
          meta: parsed.meta,
          contentSha256: sha256Hex(parsed.body.trim()),
        }, tombstones);
        if (tomb) {
          out.push(`## ${label}\n\n（已在 AGY 墓碑 ${tomb.tombstoneId} 中遗忘屏蔽；原 ~/.mnemon 文件未被修改。）`);
        } else {
          out.push(`## ${label}\n\n` + text);
        }
      }
    }
    return out.length ? out.join('\n\n---\n\n') : '未找到 ~/.mnemon 核心画像文件。';
  }

  function updateDerivedIndexEntry(filePath, record) {
    if (!effectiveIndexFile) return;
    let idx = { schema: 'agy.memory.index.v1', entries: {} };
    try {
      if (fs.existsSync(effectiveIndexFile)) {
        idx = JSON.parse(fs.readFileSync(effectiveIndexFile, 'utf8'));
      }
    } catch {}
    if (!idx.entries || typeof idx.entries !== 'object') idx.entries = {};
    idx.entries[filePath] = record;
    fs.mkdirSync(path.dirname(effectiveIndexFile), { recursive: true });
    fs.writeFileSync(effectiveIndexFile, JSON.stringify(idx, null, 2), 'utf8');
  }

  function saveMemory(input = {}) {
    const title = String(input.title || '').trim();
    const content = String(input.content || '').trim();
    if (!title || !content) {
      return { ok: false, code: 'INVALID_INPUT', error: 'title 和 content 不能为空' };
    }
    // 拦截疑似密钥或注入指令（D.5）
    const combined = `${title}\n${content}`;
    for (const re of SECRET_OR_INJECTION_PATTERNS) {
      if (re.test(combined)) {
        return { ok: false, code: 'SECRET_OR_INJECTION_BLOCKED', error: '检测到疑似密钥或注入指令，已拒绝写入长期记忆' };
      }
    }
    if (!effectiveNotesDir) {
      return { ok: false, code: 'NOTES_DIR_MISSING', error: '未配置 notesDir' };
    }
    fs.mkdirSync(effectiveNotesDir, { recursive: true });

    const contentSha256 = sha256Hex(content);
    const bodySha256 = sha256Hex(`# ${title}\n\n${content}`);
    const scopeTag = `${input.course || ''}|${input.project || ''}|${input.scope || ''}`;

    // 防复活：若待保存内容与作用域命中有效墓碑，拒绝静默写回
    const tomb = matchTombstone({
      source: 'agy-note',
      title,
      project: input.project || '',
      course: input.course || '',
      account: input.account || '',
      scope: input.scope || '',
      digests: [contentSha256, bodySha256],
    }, activeTombstones());
    if (tomb) {
      return {
        ok: false,
        code: 'FORGOTTEN_BY_TOMBSTONE',
        tombstoneId: tomb.tombstoneId,
        reason: tomb.reason || '已遗忘',
        error: `该记忆已被墓碑 ${tomb.tombstoneId} 遗忘屏蔽；如需重新记录请先撤销遗忘（unforget）。`,
      };
    }

    // 内容去重：同标题 + 同范围 + 同正文 SHA-256 不重复创建
    for (const existing of loadEntries(true)) {
      if (existing.source !== 'agy-note' || existing.meta.status === 'deactivated') continue;
      const eScopeTag = `${existing.meta.course || ''}|${existing.meta.project || ''}|${existing.meta.scope || ''}`;
      const existingDigest = existing.meta.sourceDigest || existing.contentSha256;
      if (existing.meta.title === title && eScopeTag === scopeTag && existingDigest === contentSha256) {
        return { ok: true, code: 'OK', deduplicated: true, filePath: existing.path, contentSha256 };
      }
    }

    const date = new Date().toISOString().slice(0, 10);
    const recordedAt = new Date().toISOString();
    const slug = title
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'note';
    const filePath = path.join(effectiveNotesDir, `${date}-${slug}-${randomUUID()}.md`);
    const tags = Array.isArray(input.tags) ? input.tags.map((x) => String(x).trim()).filter(Boolean) : [];
    const lines = [
      '---',
      `title: ${title}`,
      `date: ${date}`,
      `recordedAt: ${recordedAt}`,
      `tags: [${tags.join(', ')}]`,
      input.source ? `source: ${String(input.source)}` : null,
      input.scope ? `scope: ${String(input.scope)}` : null,
      input.course ? `course: ${String(input.course)}` : null,
      input.project ? `project: ${String(input.project)}` : null,
      input.account ? `account: ${String(input.account)}` : null,
      input.effectiveAt ? `effectiveAt: ${String(input.effectiveAt)}` : null,
      input.expiresAt ? `expiresAt: ${String(input.expiresAt)}` : null,
      input.supersedes ? `supersedes: ${String(input.supersedes)}` : null,
      input.conflictKey ? `conflictKey: ${String(input.conflictKey)}` : null,
      `sourceDigest: ${contentSha256}`,
      'status: active',
      '---',
      '',
      `# ${title}`,
      '',
      content,
      '',
    ].filter((x) => x !== null);
    fs.writeFileSync(filePath, lines.join('\n'), { encoding: 'utf8', flag: 'wx' });
    changed.add(filePath.toLowerCase());
    if (!watchers.has(effectiveNotesDir)) refreshAt = 0;

    updateDerivedIndexEntry(filePath, {
      title,
      scope: input.scope || null,
      course: input.course || null,
      project: input.project || null,
      contentSha256,
      recordedAt,
      status: 'active',
    });

    return { ok: true, code: 'OK', deduplicated: false, filePath, contentSha256 };
  }

  function deactivateMemory(filePath) {
    if (!effectiveNotesDir || !filePath) return { ok: false, code: 'INVALID_INPUT' };
    const abs = path.resolve(String(filePath));
    const rel = path.relative(effectiveNotesDir, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { ok: false, code: 'PATH_DENIED' };
    }
    if (!fs.existsSync(abs)) return { ok: false, code: 'NOT_FOUND' };
    const raw = fs.readFileSync(abs, 'utf8');
    const updated = /^status:\s*active\s*$/m.test(raw)
      ? raw.replace(/^status:\s*active\s*$/m, 'status: deactivated')
      : raw.replace(/^---\n/, '---\nstatus: deactivated\n');
    fs.writeFileSync(abs, updated, 'utf8');
    changed.add(abs.toLowerCase());
    return { ok: true, code: 'OK', filePath: abs, status: 'deactivated' };
  }

  function cleanupStaleDerivedIndex() {
    if (!effectiveIndexFile || !fs.existsSync(effectiveIndexFile)) {
      return { ok: true, removed: 0, forgottenRemoved: 0, remaining: 0 };
    }
    const idx = JSON.parse(fs.readFileSync(effectiveIndexFile, 'utf8'));
    const tombstones = activeTombstones();
    const nextEntries = {};
    let removed = 0;
    let forgottenRemoved = 0;
    for (const [k, v] of Object.entries(idx.entries || {})) {
      if (!fs.existsSync(k)) {
        removed += 1;
        continue;
      }
      const tomb = matchTombstone({
        file: k,
        source: v?.source || 'agy-note',
        title: v?.title || path.basename(k),
        project: v?.project || '',
        course: v?.course || '',
        account: v?.account || '',
        scope: v?.scope || '',
        contentSha256: v?.contentSha256 || null,
        sourceDigest: v?.sourceDigest || null,
        digests: v?.digests || [],
      }, tombstones);
      if (tomb) {
        forgottenRemoved += 1;
        continue;
      }
      nextEntries[k] = v;
    }
    idx.entries = nextEntries;
    writeJsonAtomicLocal(effectiveIndexFile, idx);
    return { ok: true, removed, forgottenRemoved, remaining: Object.keys(nextEntries).length };
  }

  function rebuildDerivedIndex() {
    if (!effectiveIndexFile) {
      return { ok: false, code: 'INDEX_FILE_MISSING', error: '未配置 indexFile 或 notesDir' };
    }
    const all = loadEntries(true);
    const tombstones = activeTombstones();
    const nextEntries = {};
    let forgottenSkipped = 0;
    let deactivatedSkipped = 0;
    for (const e of all) {
      if (matchTombstone(entryTombstoneCandidate(e), tombstones)) {
        forgottenSkipped += 1;
        continue;
      }
      if (e.meta.status === 'deactivated') {
        deactivatedSkipped += 1;
        continue;
      }
      nextEntries[e.path] = {
        title: e.meta.title || e.name,
        source: e.source,
        scope: e.meta.scope || null,
        course: e.meta.course || null,
        project: e.meta.project || null,
        account: e.meta.account || null,
        contentSha256: e.contentSha256,
        sourceDigest: e.meta.sourceDigest || null,
        digests: [e.contentSha256, e.meta.sourceDigest, e.rawBodySha256].filter(Boolean),
        recordedAt: e.meta.recordedAt || e.meta.date || null,
        status: 'active',
      };
    }
    writeJsonAtomicLocal(effectiveIndexFile, {
      schema: 'agy.memory.index.v1',
      rebuiltAt: new Date().toISOString(),
      entries: nextEntries,
    });
    return {
      ok: true,
      code: 'OK',
      indexed: Object.keys(nextEntries).length,
      forgottenSkipped,
      deactivatedSkipped,
    };
  }

  function buildScopeForEntry(entry, fallbackScope = {}) {
    return {
      project: normScopeVal(entry?.meta?.project ?? fallbackScope.project ?? ''),
      course: normScopeVal(entry?.meta?.course ?? fallbackScope.course ?? ''),
      account: normScopeVal(entry?.meta?.account ?? fallbackScope.account ?? ''),
      scope: normScopeVal(entry?.meta?.scope ?? fallbackScope.scope ?? ''),
    };
  }

  function isInsideNotesDir(absPath) {
    if (!effectiveNotesDir || !absPath) return false;
    const rel = path.relative(effectiveNotesDir, absPath);
    return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
  }

  function reactivateMemory(filePath) {
    if (!filePath) return { ok: false, code: 'INVALID_INPUT' };
    const abs = path.resolve(String(filePath));
    if (!isInsideNotesDir(abs) || path.basename(abs) === 'managed-summary.md') {
      return { ok: false, code: 'PATH_DENIED' };
    }
    if (!fs.existsSync(abs)) return { ok: false, code: 'NOT_FOUND' };
    const raw = fs.readFileSync(abs, 'utf8');
    if (!/^status:\s*deactivated\s*$/m.test(raw)) {
      return { ok: true, code: 'OK', filePath: abs, status: 'unchanged' };
    }
    const updated = raw.replace(/^status:\s*deactivated\s*$/m, 'status: active');
    fs.writeFileSync(abs, updated, 'utf8');
    changed.add(abs.toLowerCase());
    return { ok: true, code: 'OK', filePath: abs, status: 'active' };
  }

  function forgetMemory(input = {}) {
    if (input.allowExternalDelete === true || input.mode === 'delete_external') {
      return {
        ok: false,
        code: 'EXTERNAL_SOURCE_PROTECTED',
        externalModified: false,
        error: '拒绝删除或修改外部原始记忆（如 ~/.mnemon）。请使用默认 suppress（仅 AGY 遗忘屏蔽）或人工独立授权处理外部文件。',
      };
    }
    if (!effectiveTombstonesFile) {
      return { ok: false, code: 'TOMBSTONES_FILE_MISSING', error: '未配置 tombstonesFile 或 notesDir' };
    }
    const mode = input.mode === 'deactivate_agy_note' ? 'deactivate_agy_note' : 'suppress';
    const apply = input.apply === true;
    const reason = String(input.reason || 'user_requested_forget').trim().slice(0, 300);
    const wildcardScope = input.wildcardScope === true;

    const reqScope = {};
    for (const f of ['project', 'course', 'account', 'scope']) {
      if (input[f] !== undefined && input[f] !== null && String(input[f]).trim() !== '') {
        reqScope[f] = String(input[f]).trim();
      }
    }
    const reqFile = input.filePath ? path.resolve(String(input.filePath)) : null;
    const reqTitle = input.title ? String(input.title).trim() : null;
    const reqDigest = input.contentSha256 ? String(input.contentSha256).trim().toLowerCase() : null;
    const reqSource = input.source ? String(input.source).trim() : null;
    const reqQuery = input.query ? String(input.query).trim() : null;

    if (!reqFile && !reqTitle && !reqDigest && !reqSource && !reqQuery) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        error: '请至少指定 filePath、title、contentSha256、source 或 query 之一。',
      };
    }

    const all = loadEntries(true);
    const matchedEntries = [];
    for (const e of all) {
      if (reqSource && normScopeVal(e.source) !== normScopeVal(reqSource)) continue;
      if (Object.keys(reqScope).length > 0 && !scopeMatchesTombstone({
        project: e.meta.project || '',
        course: e.meta.course || '',
        account: e.meta.account || '',
        scope: e.meta.scope || '',
      }, reqScope, false)) {
        continue;
      }
      let hit = false;
      if (reqFile && normPathKey(e.path) === normPathKey(reqFile)) hit = true;
      if (reqTitle && normScopeVal(e.meta.title || e.name) === normScopeVal(reqTitle)) hit = true;
      if (reqDigest) {
        const dSet = new Set([e.contentSha256, e.meta.sourceDigest, e.rawBodySha256].filter(Boolean).map((x) => String(x).toLowerCase()));
        if (dSet.has(reqDigest)) hit = true;
      }
      if (!hit && reqQuery) {
        const tokens = tokenizeQuery(reqQuery);
        if (tokens.length > 0 && scoreEntry(e, tokens).score > 0) hit = true;
      }
      if (!hit && !reqFile && !reqTitle && !reqDigest && !reqQuery && reqSource) hit = true;
      if (hit) matchedEntries.push(e);
    }

    const now = new Date().toISOString();
    const planned = [];
    const protectedExternalSources = [];
    const agyNotesToDeactivate = [];

    if (matchedEntries.length > 0) {
      for (const e of matchedEntries) {
        const isExternal = e.source !== 'agy-note';
        const isManagedSummary = path.basename(e.path) === 'managed-summary.md';
        const effectiveMode = (mode === 'deactivate_agy_note' && !isExternal && !isManagedSummary && isInsideNotesDir(e.path))
          ? 'deactivate_agy_note'
          : 'suppress';
        if (isExternal && mode === 'deactivate_agy_note') {
          protectedExternalSources.push({ file: e.path, source: e.source, action: 'downgraded_to_suppress' });
        }
        if (effectiveMode === 'deactivate_agy_note') {
          agyNotesToDeactivate.push(e.path);
        }
        const digests = [...new Set([e.contentSha256, e.meta.sourceDigest, e.rawBodySha256].filter(Boolean).map((x) => String(x).toLowerCase()))];
        planned.push({
          tombstoneId: `TMB-${sha256Hex(`${e.path}|${digests.join(',')}|${now}|${randomUUID()}`).slice(0, 8)}`,
          status: 'active',
          mode: effectiveMode,
          reason,
          wildcardScope: false,
          scope: buildScopeForEntry(e),
          match: {
            filePath: e.path,
            source: e.source,
            title: e.meta.title || e.name,
            digests,
            contentSha256: e.contentSha256,
            sourceDigest: e.meta.sourceDigest || null,
            matchFileOnly: input.matchFileOnly === true,
          },
          createdAt: now,
          revokedAt: null,
          revokedReason: null,
        });
      }
    } else if (reqDigest || reqTitle || reqFile) {
      const ruleScope = wildcardScope
        ? Object.fromEntries(Object.entries(reqScope))
        : {
          project: normScopeVal(reqScope.project || ''),
          course: normScopeVal(reqScope.course || ''),
          account: normScopeVal(reqScope.account || ''),
          scope: normScopeVal(reqScope.scope || ''),
        };
      planned.push({
        tombstoneId: `TMB-${sha256Hex(`${reqFile || ''}|${reqTitle || ''}|${reqDigest || ''}|${JSON.stringify(ruleScope)}|${now}|${randomUUID()}`).slice(0, 8)}`,
        status: 'active',
        mode: 'suppress',
        reason,
        wildcardScope,
        scope: ruleScope,
        match: {
          ...(reqFile ? { filePath: reqFile } : {}),
          ...(reqSource ? { source: reqSource } : {}),
          ...(reqTitle ? { title: reqTitle } : {}),
          ...(reqDigest ? { digests: [reqDigest], contentSha256: reqDigest } : {}),
          ...(input.matchFileOnly === true ? { matchFileOnly: true } : {}),
        },
        createdAt: now,
        revokedAt: null,
        revokedReason: null,
      });
    }

    const previewMatches = matchedEntries.map((e) => ({
      file: e.path,
      source: e.source,
      title: e.meta.title || e.name,
      scope: buildScopeForEntry(e),
      status: e.meta.status || 'active',
      wouldDeactivate: agyNotesToDeactivate.includes(e.path),
    }));

    if (!apply) {
      return {
        ok: true,
        code: 'OK',
        dryRun: true,
        applied: false,
        externalModified: false,
        matches: previewMatches,
        wouldCreateTombstones: planned.map((t) => ({
          tombstoneId: t.tombstoneId,
          mode: t.mode,
          scope: t.scope,
          match: t.match,
          reason: t.reason,
        })),
        protectedExternalSources,
        agyNotesToDeactivate,
      };
    }

    if (planned.length === 0) {
      return {
        ok: false,
        code: 'NO_MATCHING_MEMORY',
        applied: false,
        externalModified: false,
        error: '未找到匹配的记忆条目，未写入任何墓碑。',
      };
    }

    const store = readTombstones();
    const created = [];
    const deduplicated = [];
    for (const candidate of planned) {
      const existing = store.items.find((t) => {
        if (!t || t.status !== 'active') return false;
        const sameScope = JSON.stringify(t.scope || {}) === JSON.stringify(candidate.scope || {})
          && Boolean(t.wildcardScope) === Boolean(candidate.wildcardScope);
        if (!sameScope) return false;
        if (normPathKey(t.match?.filePath) !== normPathKey(candidate.match?.filePath)) return false;
        if (normScopeVal(t.match?.title) !== normScopeVal(candidate.match?.title)) return false;
        const aDig = (t.match?.digests || []).slice().sort().join(',');
        const bDig = (candidate.match?.digests || []).slice().sort().join(',');
        return aDig === bDig;
      });
      if (existing) {
        deduplicated.push(existing.tombstoneId);
      } else {
        store.items.push(candidate);
        created.push(candidate);
      }
    }

    writeJsonAtomicLocal(effectiveTombstonesFile, store);

    const deactivatedFiles = [];
    for (const fp of agyNotesToDeactivate) {
      const d = deactivateMemory(fp);
      if (d.ok) deactivatedFiles.push(fp);
    }
    const indexCleanup = cleanupStaleDerivedIndex();

    return {
      ok: true,
      code: 'OK',
      dryRun: false,
      applied: true,
      externalModified: false,
      matches: previewMatches,
      createdTombstones: created.map((t) => ({
        tombstoneId: t.tombstoneId,
        mode: t.mode,
        scope: t.scope,
        title: t.match.title || null,
        source: t.match.source || null,
        filePath: t.match.filePath || null,
      })),
      deduplicatedTombstones: deduplicated,
      deactivatedFiles,
      protectedExternalSources,
      indexCleanup,
    };
  }

  function unforgetMemory({ tombstoneId, reason = 'user_revoked_tombstone' } = {}) {
    if (!effectiveTombstonesFile) {
      return { ok: false, code: 'TOMBSTONES_FILE_MISSING' };
    }
    const id = String(tombstoneId || '').trim();
    if (!id) return { ok: false, code: 'INVALID_INPUT', error: 'tombstoneId 不能为空' };
    const store = readTombstones();
    const target = store.items.find((t) => t && t.tombstoneId === id);
    if (!target) return { ok: false, code: 'TOMBSTONE_NOT_FOUND', tombstoneId: id };
    if (target.status === 'revoked') {
      return { ok: true, code: 'ALREADY_REVOKED', tombstoneId: id, restored: false, idempotent: true };
    }
    target.status = 'revoked';
    target.revokedAt = new Date().toISOString();
    target.revokedReason = String(reason || 'user_revoked_tombstone').slice(0, 300);
    writeJsonAtomicLocal(effectiveTombstonesFile, store);

    let reactivated = false;
    if (target.mode === 'deactivate_agy_note' && target.match?.filePath) {
      const r = reactivateMemory(target.match.filePath);
      reactivated = r.ok && r.status === 'active';
    }
    refreshAt = 0;
    const indexRebuild = effectiveIndexFile ? rebuildDerivedIndex() : null;
    return {
      ok: true,
      code: 'OK',
      tombstoneId: id,
      status: 'revoked',
      reactivated,
      externalModified: false,
      indexRebuild,
    };
  }

  function listTombstones({ includeRevoked = false } = {}) {
    const items = readTombstones().items.filter((t) => t && (includeRevoked || t.status === 'active'));
    return {
      ok: true,
      code: 'OK',
      tombstonesFile: effectiveTombstonesFile,
      count: items.length,
      items,
    };
  }

  const MANAGED_SECTIONS = Object.freeze([
    '## Learned User Preferences',
    '## Learned Workspace Facts',
  ]);
  const MAX_BULLETS_PER_SECTION = 12;
  const META_LABEL_RE = /(?:\[(?:confidence|evidence|source)[^\]]*\]|(?:置信度|证据|来源)\s*[:：]|过程说明\s*[:：])/i;

  function normBullet(s) {
    return String(s || '')
      .replace(/^[-*]\s+/, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function parseManagedSummary(text) {
    const out = Object.fromEntries(MANAGED_SECTIONS.map((h) => [h, []]));
    let cur = null;
    for (const raw of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
      const t = raw.trim();
      if (MANAGED_SECTIONS.includes(t)) {
        cur = t;
        continue;
      }
      if (cur && /^[-*]\s+/.test(t)) {
        out[cur].push(normBullet(t));
      }
    }
    return out;
  }

  function renderManagedSummary(sections) {
    const parts = [];
    for (const h of MANAGED_SECTIONS) {
      parts.push(h);
      for (const b of sections[h] || []) parts.push(`- ${b}`);
      parts.push('');
    }
    return parts.join('\n').trimEnd() + '\n';
  }

  function toSimilarityTokens(text) {
    const s = normBullet(text).toLowerCase().replace(/[\s,，;；。.、:/\\()（）"'"‘’“”]+/g, '');
    const out = new Set();
    if (s.length <= 2) {
      if (s) out.add(s);
      return out;
    }
    for (let i = 0; i <= s.length - 2; i += 1) {
      out.add(s.slice(i, i + 2));
    }
    return out;
  }

  function bulletSimilarity(a, b) {
    const stripNeg = (x) => normBullet(x).replace(/(?:不要|禁止|关闭|禁用)/g, '');
    const ta = toSimilarityTokens(stripNeg(a));
    const tb = toSimilarityTokens(stripNeg(b));
    if (!ta.size || !tb.size) return 0;
    let inter = 0;
    for (const w of ta) if (tb.has(w)) inter += 1;
    return inter / Math.min(ta.size, tb.size);
  }

  function hasUnmanagedContent(text) {
    let cur = null;
    for (const raw of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
      const t = raw.trim();
      if (!t) continue;
      if (MANAGED_SECTIONS.includes(t)) {
        cur = t;
        continue;
      }
      if (cur && /^[-*]\s+/.test(t)) continue;
      return true;
    }
    return false;
  }

  // 受控原地合并：仅作用于 effectiveNotesDir/managed-summary.md，绝不碰 ~/.mnemon 或用户历史笔记
  function mergeManagedSummary({ section, bullets = [], apply = false, expectedSha256 = null } = {}) {
    if (!effectiveNotesDir) return { ok: false, code: 'NOTES_DIR_MISSING' };
    if (!MANAGED_SECTIONS.includes(section)) {
      return { ok: false, code: 'INVALID_SECTION', allowed: MANAGED_SECTIONS };
    }
    if (!Array.isArray(bullets)) return { ok: false, code: 'INVALID_INPUT' };

    const targetPath = path.join(effectiveNotesDir, 'managed-summary.md');
    const metaPath = path.join(effectiveNotesDir, '.managed-summary.meta.json');
    const exists = fs.existsSync(targetPath);
    const liveRaw = exists ? fs.readFileSync(targetPath, 'utf8') : '';
    const liveSha = exists ? sha256Hex(liveRaw) : null;
    const unmanagedPresent = exists ? hasUnmanagedContent(liveRaw) : false;

    if (expectedSha256 !== null && liveSha !== expectedSha256) {
      return {
        ok: false,
        code: 'BASELINE_DRIFT_RECOMPARE_REQUIRED',
        currentSha256: liveSha,
        userChangesPreserved: true,
        applied: false,
      };
    }

    if (apply && exists) {
      if (expectedSha256 === null || !String(expectedSha256).trim()) {
        return {
          ok: false,
          code: 'BASELINE_SHA_REQUIRED',
          currentSha256: liveSha,
          userChangesPreserved: true,
          applied: false,
        };
      }
      let meta = null;
      try {
        if (fs.existsSync(metaPath)) {
          meta = JSON.parse(fs.readFileSync(metaPath, 'utf8').replace(/^\uFEFF/, ''));
        }
      } catch {
        meta = null;
      }
      if (!meta || meta.schema !== 'agy.managed.summary.meta.v1' || typeof meta.sha256 !== 'string') {
        return {
          ok: false,
          code: 'META_MISSING_OR_INVALID',
          currentSha256: liveSha,
          userChangesPreserved: true,
          applied: false,
        };
      }
      if (meta.sha256 !== liveSha) {
        return {
          ok: false,
          code: 'BASELINE_DRIFT_RECOMPARE_REQUIRED',
          currentSha256: liveSha,
          recordedSha256: meta.sha256,
          userChangesPreserved: true,
          applied: false,
        };
      }
      if (unmanagedPresent) {
        return {
          ok: false,
          code: 'UNMANAGED_CONTENT_PRESENT',
          currentSha256: liveSha,
          userChangesPreserved: true,
          applied: false,
        };
      }
    }

    const sections = exists ? parseManagedSummary(liveRaw) : Object.fromEntries(MANAGED_SECTIONS.map((h) => [h, []]));
    const nextList = [...sections[section]];
    const skippedDuplicates = [];
    const mergePreview = [];
    const rejected = [];
    const conflicts = [];

    for (const raw of bullets) {
      const b = normBullet(raw);
      if (!b) continue;
      if (SECRET_OR_INJECTION_PATTERNS.some((re) => re.test(b))) {
        rejected.push({ bullet: '<redacted>', reason: 'secret_or_injection' });
        continue;
      }
      if (META_LABEL_RE.test(b)) {
        rejected.push({ bullet: b, reason: 'metadata_label_forbidden' });
        continue;
      }
      const lower = b.toLowerCase();
      if (nextList.some((x) => x.toLowerCase() === lower)) {
        skippedDuplicates.push(b);
        continue;
      }
      // 检测否定/冲突偏好（如“默认启用” vs “禁止/不要”）
      const negA = /(?:不要|禁止|关闭|禁用)/.test(b);
      const conflictIdx = nextList.findIndex((x) => bulletSimilarity(x, b) >= 0.6 && /(?:不要|禁止|关闭|禁用)/.test(x) !== negA);
      if (conflictIdx >= 0) {
        conflicts.push({ existing: nextList[conflictIdx], incoming: b });
        continue;
      }
      const nearIdx = nextList.findIndex((x) => bulletSimilarity(x, b) >= 0.75);
      if (nearIdx >= 0) {
        mergePreview.push({ existing: nextList[nearIdx], incoming: b, action: 'merge_in_place_candidate' });
        continue;
      }
      nextList.push(b);
    }

    if (nextList.length > MAX_BULLETS_PER_SECTION) {
      return {
        ok: false,
        code: 'SECTION_LIMIT_EXCEEDED',
        maxBullets: MAX_BULLETS_PER_SECTION,
        currentCount: sections[section].length,
        proposedCount: nextList.length,
        skippedDuplicates,
        mergePreview,
        conflicts,
        rejected,
        applied: false,
      };
    }

    sections[section] = nextList;
    const rendered = renderManagedSummary(sections);
    const nextSha = sha256Hex(rendered);

    if (apply) {
      if (conflicts.length > 0) {
        return {
          ok: false,
          code: 'CONFLICT_REQUIRES_CONFIRMATION',
          conflicts,
          mergePreview,
          skippedDuplicates,
          rejected,
          applied: false,
        };
      }
      fs.mkdirSync(effectiveNotesDir, { recursive: true });
      // 写入前二次核对目标未被并发或手工修改
      const recheckExists = fs.existsSync(targetPath);
      const recheckSha = recheckExists ? sha256Hex(fs.readFileSync(targetPath, 'utf8')) : null;
      if (recheckSha !== liveSha) {
        return {
          ok: false,
          code: 'BASELINE_DRIFT_RECOMPARE_REQUIRED',
          currentSha256: recheckSha,
          userChangesPreserved: true,
          applied: false,
        };
      }
      const tmp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, rendered, 'utf8');
      fs.renameSync(tmp, targetPath);

      const meta = {
        schema: 'agy.managed.summary.meta.v1',
        updatedAt: new Date().toISOString(),
        sha256: nextSha,
        sectionCounts: Object.fromEntries(MANAGED_SECTIONS.map((h) => [h, sections[h].length])),
        bulletDigests: Object.fromEntries(MANAGED_SECTIONS.map((h) => [h, sections[h].map((x) => sha256Hex(x))])),
      };
      const metaTmp = `${metaPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(metaTmp, JSON.stringify(meta, null, 2), 'utf8');
      fs.renameSync(metaTmp, metaPath);
    }

    return {
      ok: true,
      code: 'OK',
      targetPath,
      section,
      count: nextList.length,
      maxBullets: MAX_BULLETS_PER_SECTION,
      baselineSha256: liveSha,
      nextSha256: nextSha,
      skippedDuplicates,
      mergePreview,
      conflicts,
      rejected,
      applied: Boolean(apply),
    };
  }

  return {
    searchMemories,
    readProfile,
    saveMemory,
    deactivateMemory,
    cleanupStaleDerivedIndex,
    rebuildDerivedIndex,
    forgetMemory,
    unforgetMemory,
    listTombstones,
    mergeManagedSummary,
    closeWatchers,
    tombstonesFile: effectiveTombstonesFile,
  };
}
