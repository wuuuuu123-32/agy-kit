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

export function createMemoryStore({ mnemonRoot = DEFAULT_MNEMON_ROOT, notesDir, indexFile } = {}) {
  const effectiveNotesDir = notesDir ? path.resolve(notesDir) : null;
  const effectiveIndexFile = indexFile
    ? path.resolve(indexFile)
    : (effectiveNotesDir ? path.join(path.dirname(effectiveNotesDir), '.state', 'memory-index.json') : null);
  const entries = new Map();
  const changed = new Set();
  const watchers = new Map();
  let refreshAt = 0;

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
          contentSha256: sha256Hex(parsed.body.trim()),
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
    allowSupplement = true,
    nowMs = Date.now(),
    forceResync = false,
  } = {}) {
    const all = loadEntries(forceResync);
    const activeEntries = all.filter((e) => e.meta.status !== 'deactivated');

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
          score: 0,
          snippet: e.body.trim().slice(0, 300),
        }));
      return {
        hits: recent,
        searchRounds: 1,
        supplementUsed: false,
        crossScopeExcluded,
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
      conflicts,
      noEvidence: sliced.length === 0,
      evidenceSufficient,
      advisoryOnly: true,
      grantsPermission: false,
    };
  }

  function readProfile() {
    const out = [];
    for (const [label, rel] of [
      ['USER.md（用户画像与偏好）', path.join(mnemonRoot, 'runtime', 'USER.md')],
      ['MEMORY.md（核心长期记忆）', path.join(mnemonRoot, 'runtime', 'MEMORY.md')],
    ]) {
      if (fs.existsSync(rel)) {
        out.push(`## ${label}\n\n` + fs.readFileSync(rel, 'utf8'));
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
    const scopeTag = `${input.course || ''}|${input.project || ''}|${input.scope || ''}`;

    // 内容去重：同标题 + 同范围 + 同正文 SHA-256 不重复创建
    for (const existing of loadEntries(true)) {
      if (existing.source !== 'agy-note') continue;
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
      return { ok: true, removed: 0, remaining: 0 };
    }
    const idx = JSON.parse(fs.readFileSync(effectiveIndexFile, 'utf8'));
    const nextEntries = {};
    let removed = 0;
    for (const [k, v] of Object.entries(idx.entries || {})) {
      if (fs.existsSync(k)) nextEntries[k] = v;
      else removed += 1;
    }
    idx.entries = nextEntries;
    fs.writeFileSync(effectiveIndexFile, JSON.stringify(idx, null, 2), 'utf8');
    return { ok: true, removed, remaining: Object.keys(nextEntries).length };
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
    mergeManagedSummary,
    closeWatchers,
  };
}
