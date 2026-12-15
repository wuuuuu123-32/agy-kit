/**
 * open-artifacts MCP App Server (v1.3.0 — 极速优化版)
 *
 * 性能优化：
 *   1. 长连接只读 SQLite（busy_timeout=1000）+ mtime/WAL 缓存，重复查询 < 1ms
 *   2. projects / artifacts-index / transcript 全部按文件 (mtimeMs, size) 增量缓存，避免每次全量读盘
 *   3. resources/read 实时把当前快照安全内联进 window.__INITIAL_DATA__，iframe 首帧 0ms 瞬出界面（不等二次 RPC 往返）
 *   4. 记录轻量性能日志到 perf.log，便于精确观测真实耗时
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.PLUGIN_DATA || path.join(PLUGIN_ROOT, '.data');
const INDEX_FILE = path.join(DATA_DIR, 'artifacts-index.jsonl');
const PREFS_FILE = path.join(DATA_DIR, 'prefs.json');
const PERF_LOG = path.join(DATA_DIR, 'perf.log');
const APP_HTML_PATH = path.join(PLUGIN_ROOT, 'ui', 'app.html');
const APP_URI = 'ui://open-artifacts/app.html';

const AGY_DATA_ROOT = path.join(os.homedir(), '.gemini', 'antigravity');
const BRAIN_ROOT = path.join(AGY_DATA_ROOT, 'brain');
const SUMMARIES_DB = path.join(AGY_DATA_ROOT, 'conversation_summaries.db');
const SUMMARIES_WAL = `${SUMMARIES_DB}-wal`;
const PROJECTS_DIR = path.join(os.homedir(), '.gemini', 'config', 'projects');
const BLENDER_ROOT = process.env.AGY_BLENDER_ROOT || process.env.DSH_ARTIFACT_ROOT || path.join(os.homedir(), 'AgentArtifacts', 'blender');
const DEFAULT_WORKSPACE = process.env.AGY_DEFAULT_WORKSPACE || process.cwd();

// ── 轻量内存缓存（按文件 mtime+size 自动失效） ──
const cache = {
  htmlMtime: 0,
  htmlText: '',
  projectsAt: 0,
  projectsMap: new Map(),
  dbSig: '',
  convs: [],
  indexSig: '',
  indexEntries: [],
  transcriptByConv: new Map(), // convId -> { sig, files, minTs, maxTs }
};

let sharedDb = null;

function perfLog(tag, ms, extra = '') {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(PERF_LOG, `[${new Date().toISOString()}] ${tag} ${ms.toFixed(1)}ms ${extra}\n`, 'utf8');
  } catch {}
}

function normWin(p) {
  return path.resolve(p).replace(/\//g, '\\');
}

function fileUriToPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  if (!uri.startsWith('file://')) return uri;
  try {
    let raw = decodeURIComponent(uri.replace(/^file:\/+/i, ''));
    if (/^[a-zA-Z]:/.test(raw)) raw = raw[0].toUpperCase() + raw.slice(1);
    return normWin(raw);
  } catch {
    return '';
  }
}

function safeStatSig(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'none';
  }
}

function readPrefs() {
  try {
    const p = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8'));
    return { autoOpenSingle: p?.autoOpenSingle !== false };
  } catch {
    return { autoOpenSingle: true };
  }
}

function writePrefs(patch) {
  const next = { ...readPrefs(), ...patch };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(PREFS_FILE, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function readIndexLines() {
  const sig = safeStatSig(INDEX_FILE);
  if (sig === 'none') {
    cache.indexSig = 'none';
    cache.indexEntries = [];
    return [];
  }
  if (cache.indexSig === sig) return cache.indexEntries;
  const lines = fs.readFileSync(INDEX_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
  const out = [];
  for (const l of lines) {
    try { out.push(JSON.parse(l)); } catch {}
  }
  cache.indexSig = sig;
  cache.indexEntries = out;
  return out;
}

function loadProjectsMap() {
  const now = Date.now();
  if (now - cache.projectsAt < 10000 && cache.projectsMap.size > 0) {
    return cache.projectsMap;
  }
  const map = new Map();
  if (fs.existsSync(PROJECTS_DIR)) {
    for (const f of fs.readdirSync(PROJECTS_DIR)) {
      if (!f.endsWith('.json')) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(PROJECTS_DIR, f), 'utf8'));
        if (!j || !j.id) continue;
        const firstUri = j.projectResources?.resources?.[0]?.folderUri || '';
        map.set(j.id, {
          id: j.id,
          name: j.name || j.id,
          workspace: fileUriToPath(firstUri),
        });
      } catch {}
    }
  }
  cache.projectsAt = now;
  cache.projectsMap = map;
  return map;
}

function getSharedDb() {
  if (sharedDb) return sharedDb;
  if (!fs.existsSync(SUMMARIES_DB)) return null;
  const db = new DatabaseSync(SUMMARIES_DB, { readOnly: true });
  try { db.exec('PRAGMA busy_timeout = 1000;'); } catch {}
  sharedDb = db;
  return sharedDb;
}

function loadAuthoritativeConversations(limit = 40) {
  const sig = `${safeStatSig(SUMMARIES_DB)}|${safeStatSig(SUMMARIES_WAL)}`;
  if (cache.dbSig === sig && cache.convs.length > 0) {
    return cache.convs;
  }
  const projects = loadProjectsMap();
  try {
    const db = getSharedDb();
    if (!db) return [];
    const rows = db.prepare(`
      SELECT conversation_id, title, preview, last_modified_time, workspace_uris, project_id
      FROM conversation_summaries
      WHERE (parent_conversation_id = '' OR parent_conversation_id IS NULL)
        AND (nesting_depth = 0 OR nesting_depth IS NULL)
        AND (title != '' OR preview != '')
      ORDER BY last_modified_time DESC
      LIMIT ?
    `).all(limit);

    const list = rows.map((r) => {
      const proj = projects.get(r.project_id);
      let ws = proj?.workspace || '';
      if (!ws && r.workspace_uris) {
        try {
          const uris = JSON.parse(r.workspace_uris);
          if (Array.isArray(uris) && uris[0]) ws = fileUriToPath(uris[0]);
        } catch {}
      }
      const mtime = Date.parse(String(r.last_modified_time || '').replace(' ', 'T')) || 0;
      const dt = mtime
        ? new Date(mtime).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
        : '';
      const rawTitle = String(r.title || r.preview || r.conversation_id.slice(0, 8)).replace(/\s+/g, ' ').trim();
      const shortTitle = rawTitle.length > 48 ? rawTitle.slice(0, 48) + '…' : rawTitle;
      return {
        id: r.conversation_id,
        title: shortTitle,
        projectId: r.project_id || '',
        projectName: proj?.name || (ws ? path.basename(ws) : '未分类'),
        workspace: ws,
        mtime,
        timeText: dt,
      };
    });
    cache.dbSig = sig;
    cache.convs = list;
    return list;
  } catch (e) {
    // 发生连接异常时重置句柄下次重连
    try { sharedDb?.close(); } catch {}
    sharedDb = null;
    console.error('[open-artifacts] sqlite read error:', e?.message || e);
    return cache.convs;
  }
}

function findLatestConversationId(convs) {
  if (process.env.ANTIGRAVITY_CONVERSATION_ID) return process.env.ANTIGRAVITY_CONVERSATION_ID;
  if (convs && convs.length) return convs[0].id;
  return '';
}

function scanTranscriptWrites(convId) {
  if (!convId) return { files: [], minTs: Infinity, maxTs: 0 };
  const tPath = path.join(BRAIN_ROOT, convId, '.system_generated', 'logs', 'transcript.jsonl');
  const sig = safeStatSig(tPath);
  if (sig === 'none') return { files: [], minTs: Infinity, maxTs: 0 };

  const cached = cache.transcriptByConv.get(convId);
  if (cached && cached.sig === sig) return cached;

  const stat = fs.statSync(tPath);
  const files = [];
  // 防超大 transcript 拖慢：超过 8MB 仅扫描末尾 4MB（近期写入全在末尾，完整历史由 Hook 索引补齐）
  let raw = '';
  if (stat.size > 8 * 1024 * 1024) {
    const fd = fs.openSync(tPath, 'r');
    const len = 4 * 1024 * 1024;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, stat.size - len);
    fs.closeSync(fd);
    raw = buf.toString('utf8');
  } else {
    raw = fs.readFileSync(tPath, 'utf8');
  }

  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    if (!line.includes('write_file') && !line.includes('edit_file')) continue;
    const re = /"Path"\s*:\s*"((?:[^"\\]|\\.)+)"/g;
    let m;
    while ((m = re.exec(line)) !== null) {
      try {
        const p = JSON.parse(`"${m[1]}"`);
        if (p && !p.includes('\\.system_generated\\') && !p.includes('/.system_generated/')) {
          files.push(p);
        }
      } catch {}
    }
  }
  const res = { sig, files, minTs: stat.birthtimeMs || stat.mtimeMs - 600000, maxTs: stat.mtimeMs };
  cache.transcriptByConv.set(convId, res);
  if (cache.transcriptByConv.size > 30) {
    const firstKey = cache.transcriptByConv.keys().next().value;
    cache.transcriptByConv.delete(firstKey);
  }
  return res;
}

function collectArtifacts(convIdInput, workspaceHint, cachedConvs = null) {
  const convs = cachedConvs || loadAuthoritativeConversations(40);
  const convId = convIdInput || findLatestConversationId(convs);
  const convMeta = convs.find((c) => c.id === convId) || null;
  const entries = readIndexLines().filter((e) => !convId || e.conversationId === convId);
  const tScan = scanTranscriptWrites(convId);

  let cwd = workspaceHint || convMeta?.workspace || '';
  let minTs = tScan.minTs;
  let maxTs = tScan.maxTs;
  const allFiles = new Set();

  for (const e of entries) {
    if (e.cwd && !cwd) cwd = e.cwd;
    if (e.ts < minTs) minTs = e.ts;
    if (e.ts > maxTs) maxTs = e.ts;
    if (e.path) allFiles.add(normWin(e.path));
  }
  for (const f of tScan.files) {
    allFiles.add(normWin(f));
  }
  if (!cwd && fs.existsSync(DEFAULT_WORKSPACE)) cwd = DEFAULT_WORKSPACE;

  const cwdNorm = cwd ? normWin(cwd).toLowerCase() : '';
  const brainConvDir = convId ? normWin(path.join(BRAIN_ROOT, convId)) : '';
  const groups = new Map();

  function addGroup(dirPath, label, filePath, kind) {
    const key = dirPath.toLowerCase();
    if (!groups.has(key)) {
      groups.set(key, { dir: dirPath, label, kind, files: new Set() });
    }
    if (filePath) groups.get(key).files.add(filePath);
  }

  for (const fp of allFiles) {
    if (!fs.existsSync(fp)) continue;
    const fpLower = fp.toLowerCase();
    if (brainConvDir && fpLower.startsWith(brainConvDir.toLowerCase() + '\\')) {
      addGroup(brainConvDir, 'AGY 对话产物 (brain)', fp, 'brain');
      continue;
    }
    if (cwdNorm && fpLower.startsWith(cwdNorm + '\\')) {
      const rel = fp.slice(cwdNorm.length + 1);
      const segs = rel.split('\\');
      if (segs.length >= 2) {
        const topDir = path.join(normWin(cwd), segs[0]);
        addGroup(topDir, segs[0], fp, 'workspace-sub');
      } else {
        addGroup(normWin(cwd), '工作区根目录', fp, 'workspace-root');
      }
    } else {
      const parent = path.dirname(fp);
      addGroup(parent, path.basename(parent), fp, 'external');
    }
  }

  const blenderCandidates = [];
  if (fs.existsSync(BLENDER_ROOT) && maxTs > 0) {
    const winStart = (Number.isFinite(minTs) ? minTs : maxTs - 1800000) - 5 * 60 * 1000;
    const winEnd = maxTs + 5 * 60 * 1000;
    try {
      for (const d of fs.readdirSync(BLENDER_ROOT, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const full = path.join(BLENDER_ROOT, d.name);
        const mt = fs.statSync(full).mtimeMs;
        if (mt >= winStart && mt <= winEnd) {
          blenderCandidates.push({
            dir: normWin(full),
            label: `${d.name}（Blender 产物）`,
            kind: 'blender-inferred',
            fileCount: 0,
            files: [],
          });
        }
      }
    } catch {}
  }

  const dirs = [...groups.values()]
    .map((g) => ({
      dir: g.dir,
      label: g.label,
      kind: g.kind,
      fileCount: g.files.size,
      files: [...g.files].slice(0, 30),
    }))
    .sort((a, b) => {
      const rank = (k) => (k === 'workspace-sub' ? 0 : k === 'blender-inferred' ? 1 : k === 'workspace-root' ? 2 : k === 'external' ? 3 : 4);
      const r = rank(a.kind) - rank(b.kind);
      return r !== 0 ? r : b.fileCount - a.fileCount;
    });

  return {
    conversationId: convId,
    conversationTitle: convMeta?.title || convId.slice(0, 8),
    projectName: convMeta?.projectName || '',
    cwd: cwd ? normWin(cwd) : '',
    brainDir: brainConvDir && fs.existsSync(brainConvDir) ? brainConvDir : '',
    blenderRoot: fs.existsSync(BLENDER_ROOT) ? normWin(BLENDER_ROOT) : '',
    dirs: [...dirs, ...blenderCandidates],
    prefs: readPrefs(),
  };
}

function buildPanelState(convIdInput, workspaceHint) {
  const t0 = performance.now();
  const convs = loadAuthoritativeConversations(40);
  const info = collectArtifacts(convIdInput, workspaceHint, convs);
  const serverMs = Math.round((performance.now() - t0) * 10) / 10;
  return {
    ...info,
    serverMs,
    conversations: convs.map((c) => ({
      id: c.id,
      title: c.title,
      projectName: c.projectName,
      workspace: c.workspace,
      timeText: c.timeText,
    })),
  };
}

function readCachedHtml() {
  const st = fs.statSync(APP_HTML_PATH);
  if (cache.htmlMtime !== st.mtimeMs || !cache.htmlText) {
    cache.htmlText = fs.readFileSync(APP_HTML_PATH, 'utf8');
    cache.htmlMtime = st.mtimeMs;
  }
  return cache.htmlText;
}

function safeInlineJson(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function renderHtmlWithBootstrap() {
  const t0 = performance.now();
  const html = readCachedHtml();
  const initialState = buildPanelState();
  const bootTag = `<script>window.__INITIAL_DATA__=${safeInlineJson(initialState)};</script>`;
  const out = html.includes('<!--__BOOTSTRAP__-->')
    ? html.replace('<!--__BOOTSTRAP__-->', bootTag)
    : html.replace('</body>', `${bootTag}</body>`);
  perfLog('resources/read', performance.now() - t0, `bytes=${out.length} dirs=${initialState.dirs.length}`);
  return out;
}

function openInExplorer(dirPath) {
  const target = normWin(dirPath);
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    throw new Error(`目录不存在: ${target}`);
  }
  const child = spawn('explorer.exe', [target], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
  return target;
}

const TOOLS = [
  {
    name: 'artifacts_panel',
    title: '产物文件夹',
    description: '打开「产物文件夹」可视化面板：与左侧对话列表完全同步，单目录自动打开、多目录卡片选择。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: '可选，会话 ID；不填自动取当前/最近活跃会话' },
        workspace: { type: 'string', description: '可选，工作区根目录提示' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '产物文件夹' },
          { type: 'global', title: '产物文件夹' },
        ],
      },
    },
  },
  {
    name: 'list_artifacts',
    description: '列出当前（或指定）Antigravity 会话真正写入过的产物目录与文件清单，并附带 AGY brain 产物目录及 Blender 时间窗候选。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: '可选，会话 ID；不填则自动取当前或最近活跃会话' },
        workspace: { type: 'string', description: '可选，工作区根目录提示' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'open_artifacts',
    description: '用 Windows 资源管理器打开本会话产出文件的目录（支持中文路径）。若只有 1 个产物目录则直接打开；有多个时可通过 index（1 基）或 path/preset（brain / blender / workspace）指定打开。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: '可选，会话 ID；不填自动取当前或最近会话' },
        workspace: { type: 'string', description: '可选，工作区根目录提示' },
        index: { type: 'integer', description: '可选，当存在多个候选目录时指定第几个（从 1 开始）' },
        preset: { type: 'string', enum: ['brain', 'blender', 'workspace'], description: '可选，快捷打开：brain=当前会话 AGY 产物目录，blender=Blender 产物根目录，workspace=工作区根目录' },
        path: { type: 'string', description: '可选，直接指定要打开的已存在目录' },
        dryRun: { type: 'boolean', description: '为 true 时只返回将要打开的路径，不真正弹窗' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'app_get_state',
    description: 'App-only: 刷新会话列表与产物目录清单',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        workspace: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_open_dir',
    description: 'App-only: 用 Windows 资源管理器打开指定目录',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_create_dir',
    description: 'App-only: 在工作区新建子目录并用资源管理器打开',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        workspace: { type: 'string' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_set_pref',
    description: 'App-only: 保存面板偏好设置',
    inputSchema: {
      type: 'object',
      properties: { autoOpenSingle: { type: 'boolean' } },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
];

function handleToolCall(name, args = {}) {
  const t0 = performance.now();
  if (name === 'artifacts_panel' || name === 'app_get_state') {
    const state = buildPanelState(args.conversationId, args.workspace);
    perfLog(`tools/call:${name}`, performance.now() - t0, `conv=${state.conversationId.slice(0, 8)} dirs=${state.dirs.length}`);
    const primary = state.dirs.filter((d) => d.kind !== 'brain');
    const summary = primary.length
      ? `对话「${state.conversationTitle}」检测到 ${primary.length} 个产物目录：\n`
        + primary.map((d, i) => `${i + 1}. ${d.label} — ${d.dir} (${d.fileCount} 个文件)`).join('\n')
      : `对话「${state.conversationTitle}」暂未检测到产出目录（工作区：${state.cwd || '未知'}）。`;
    return {
      content: [{ type: 'text', text: summary }],
      structuredContent: state,
    };
  }

  if (name === 'app_open_dir') {
    const opened = openInExplorer(args.path);
    return { content: [{ type: 'text', text: `✅ 已打开文件夹：${opened}` }] };
  }

  if (name === 'app_create_dir') {
    const safeName = String(args.name || '').trim().replace(/[<>:"/\\|?*]+/g, '-');
    if (!safeName || safeName === '.' || safeName === '..') {
      return { isError: true, content: [{ type: 'text', text: '目录名不合法' }] };
    }
    const base = args.workspace && fs.existsSync(args.workspace) ? args.workspace : DEFAULT_WORKSPACE;
    const full = normWin(path.join(base, safeName));
    fs.mkdirSync(full, { recursive: true });
    openInExplorer(full);
    return { content: [{ type: 'text', text: `✅ 已新建并打开：${full}` }] };
  }

  if (name === 'app_set_pref') {
    const prefs = writePrefs({ autoOpenSingle: Boolean(args.autoOpenSingle) });
    return { content: [{ type: 'text', text: JSON.stringify(prefs) }], structuredContent: prefs };
  }

  if (name === 'list_artifacts') {
    const info = collectArtifacts(args.conversationId, args.workspace);
    const lines = [
      `对话: ${info.conversationTitle} (${info.conversationId.slice(0, 8)})`,
      info.cwd ? `工作区: ${info.cwd}` : '',
      info.brainDir ? `AGY 产物目录: ${info.brainDir}` : '',
      info.dirs.length
        ? '产物目录清单:\n' + info.dirs.map((d, i) => `  ${i + 1}. [${d.label}] ${d.dir} (${d.fileCount} 个文件)`).join('\n')
        : '本会话暂未检测到直接写入的产物目录。',
    ].filter(Boolean);
    return { content: [{ type: 'text', text: lines.join('\n') + '\n\n' + JSON.stringify(info, null, 2) }] };
  }

  if (name === 'open_artifacts') {
    const info = collectArtifacts(args.conversationId, args.workspace);
    let targetDir = '';
    if (args.preset === 'brain') targetDir = info.brainDir;
    else if (args.preset === 'blender') targetDir = info.blenderRoot || BLENDER_ROOT;
    else if (args.preset === 'workspace') targetDir = info.cwd || args.workspace || '';
    else if (args.path) targetDir = args.path;
    else if (typeof args.index === 'number' && info.dirs[args.index - 1]) targetDir = info.dirs[args.index - 1].dir;
    else {
      const wsSubs = info.dirs.filter((d) => d.kind === 'workspace-sub' || d.kind === 'blender-inferred');
      const primary = wsSubs.length ? wsSubs : info.dirs.filter((d) => d.kind !== 'brain');
      if (primary.length === 1) targetDir = primary[0].dir;
      else if (primary.length > 1) {
        const list = primary.map((d, i) => `${i + 1}. ${d.label} — ${d.dir} (${d.fileCount} 个文件)`).join('\n');
        return {
          content: [{ type: 'text', text: `本会话找到多个产物目录，请传入 index 指定打开哪一个：\n${list}` }],
        };
      } else if (info.brainDir) {
        targetDir = info.brainDir;
      } else if (info.cwd) {
        targetDir = info.cwd;
      }
    }

    if (!targetDir || !fs.existsSync(targetDir)) {
      return {
        isError: true,
        content: [{ type: 'text', text: `未找到可打开的产物目录（会话=${info.conversationTitle || '未知'}）。` }],
      };
    }

    if (args.dryRun) {
      return { content: [{ type: 'text', text: `[dryRun] 将用资源管理器打开: ${normWin(targetDir)}` }] };
    }
    const opened = openInExplorer(targetDir);
    return { content: [{ type: 'text', text: `✅ 已用 Windows 资源管理器打开产物目录: ${opened}` }] };
  }

  return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function handleMessage(raw) {
  let req;
  try { req = JSON.parse(raw); } catch { return; }
  const { id, method, params } = req;

  if (method === 'initialize') {
    // 异步预热缓存，不阻塞 initialize 回复
    setImmediate(() => {
      try { readCachedHtml(); loadAuthoritativeConversations(40); } catch {}
    });
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'open-artifacts-mcp', version: '1.3.0' },
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || id === undefined) return;
  if (method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return; }
  if (method === 'resources/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        resources: [
          {
            uri: APP_URI,
            name: '产物文件夹',
            description: '查看并一键打开当前会话产物目录的交互界面',
            mimeType: 'text/html;profile=mcp-app',
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      },
    });
    return;
  }
  if (method === 'resources/read') {
    const uri = params?.uri;
    if (uri !== APP_URI) {
      send({ jsonrpc: '2.0', id, error: { code: -32002, message: `Resource not found: ${uri}` } });
      return;
    }
    const html = renderHtmlWithBootstrap();
    send({
      jsonrpc: '2.0',
      id,
      result: {
        contents: [
          {
            uri: APP_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: html,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      },
    });
    return;
  }
  if (method === 'tools/list') { send({ jsonrpc: '2.0', id, result: { tools: TOOLS } }); return; }
  if (method === 'tools/call') {
    try {
      const res = handleToolCall(params?.name, params?.arguments || {});
      send({ jsonrpc: '2.0', id, result: res });
    } catch (e) {
      send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: String(e?.message || e) }] },
      });
    }
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  while (buf.length > 0) {
    if (buf.startsWith('Content-Length:')) {
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const m = buf.slice(0, headerEnd).match(/Content-Length:\s*(\d+)/i);
      const len = m ? parseInt(m[1], 10) : 0;
      const total = headerEnd + 4 + len;
      if (Buffer.byteLength(buf, 'utf8') < total) return;
      const body = buf.slice(headerEnd + 4, total);
      buf = buf.slice(total);
      handleMessage(body);
    } else {
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) handleMessage(line);
    }
  }
});
