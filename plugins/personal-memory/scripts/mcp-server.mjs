/**
 * personal-memory MCP Server (零依赖，按需检索，不主动注入旧上下文避免串台)
 * 只读复用 ~/.mnemon (USER.md, MEMORY.md, documents/active/*.md)
 * 新增记忆写入 ~/.gemini/config/plugins/personal-memory/notes/
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const MNEMON_ROOT = path.join(os.homedir(), '.mnemon');
const AGY_NOTES_DIR = path.join(PLUGIN_ROOT, 'notes');

function listAllMemoryFiles() {
  const files = [];
  const coreFiles = [
    { path: path.join(MNEMON_ROOT, 'runtime', 'USER.md'), source: 'mnemon-user' },
    { path: path.join(MNEMON_ROOT, 'runtime', 'MEMORY.md'), source: 'mnemon-memory' },
  ];
  for (const c of coreFiles) {
    if (fs.existsSync(c.path)) files.push(c);
  }
  const activeDir = path.join(MNEMON_ROOT, 'documents', 'active');
  if (fs.existsSync(activeDir)) {
    for (const f of fs.readdirSync(activeDir)) {
      if (f.endsWith('.md')) files.push({ path: path.join(activeDir, f), source: 'mnemon-active' });
    }
  }
  if (fs.existsSync(AGY_NOTES_DIR)) {
    for (const f of fs.readdirSync(AGY_NOTES_DIR)) {
      if (f.endsWith('.md')) files.push({ path: path.join(AGY_NOTES_DIR, f), source: 'agy-note' });
    }
  }
  return files;
}

function tokenizeQuery(q) {
  const raw = String(q || '').trim().toLowerCase();
  if (!raw) return [];
  return [...new Set(raw.split(/[\s,，、/]+/).filter((t) => t.length >= 1))];
}

// 外部改动由目录事件标记，漏报或目录尚未建立时由下一次到期查询补查。
const entries = new Map();
const changed = new Set();
const watchers = new Map();
let refreshAt = 0;
function cachedFiles() {
  const now = Date.now();
  const resync = now >= refreshAt;
  if (!resync && !changed.size) return entries.values();
  if (resync) {
    for (const watcher of watchers.values()) watcher.close();
    watchers.clear();
    for (const dir of [path.join(MNEMON_ROOT,'runtime'), path.join(MNEMON_ROOT,'documents','active'), AGY_NOTES_DIR]) {
      try {
        const watcher = fs.watch(dir, {persistent:false}, (_, name) => {
          if (name) changed.add(path.join(dir, name).toLowerCase());
          else refreshAt = 0;
        });
        watcher.on('error', () => { refreshAt = 0; });
        watchers.set(dir, watcher);
      } catch { /* 目录可能尚未创建 */ }
    }
    refreshAt = now + 30000;
  }
  const files = listAllMemoryFiles();
  const current = new Set(files.map(f => f.path));
  for (const key of entries.keys()) if (!current.has(key)) entries.delete(key);
  for (const f of files) {
    const dirty = changed.has(f.path.toLowerCase());
    const old = entries.get(f.path);
    if (!resync && old && !dirty) continue;
    try {
      const st = fs.statSync(f.path);
      const sig = [st.mtimeMs,st.ctimeMs,st.size].join(':');
      if (old && !dirty && sig === old.sig) continue;
      const text = fs.readFileSync(f.path,'utf8');
      entries.set(f.path, {...f, sig, text, textLower:text.toLowerCase(),
        nameLower:path.basename(f.path).toLowerCase()});
    } catch { entries.delete(f.path); }
  }
  changed.clear();
  return entries.values();
}

function searchMemories(query, limit = 8) {
  const tokens = tokenizeQuery(query);
  if (!tokens.length) {
    return listAllMemoryFiles()
      .map((f) => ({ ...f, mtime: fs.statSync(f.path).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit)
      .map((f) => ({
        file: f.path,
        name: path.basename(f.path),
        source: f.source,
        score: 0,
        snippet: fs.readFileSync(f.path, 'utf8').slice(0, 300),
      }));
  }

  const hits = [];
  for (const f of cachedFiles()) {
    const { nameLower, text, textLower } = f;
    let score = 0;
    let firstPos = -1;
    for (const tok of tokens) {
      if (nameLower.includes(tok)) score += 6;
      const idx = textLower.indexOf(tok);
      if (idx !== -1) {
        score += 3;
        if (firstPos === -1 || idx < firstPos) firstPos = idx;
        // 额外出现加权（封顶）
        let c = 0;
        let p = idx + tok.length;
        while ((p = textLower.indexOf(tok, p)) !== -1 && c < 5) { c++; p += tok.length; }
        score += c * 0.5;
      }
    }
    if (score > 0) {
      if (f.source === 'agy-note' || f.source === 'mnemon-memory' || f.source === 'mnemon-user') score += 2;
      const start = firstPos > 0 ? Math.max(0, firstPos - 140) : 0;
      const snippet = text.slice(start, start + 480).replace(/\r\n/g, '\n');
      hits.push({ file: f.path, name: path.basename(f.path), source: f.source, score, snippet });
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

function readProfile() {
  const out = [];
  for (const [label, rel] of [
    ['USER.md（用户画像与偏好）', path.join(MNEMON_ROOT, 'runtime', 'USER.md')],
    ['MEMORY.md（核心长期记忆）', path.join(MNEMON_ROOT, 'runtime', 'MEMORY.md')],
  ]) {
    if (fs.existsSync(rel)) {
      out.push(`## ${label}\n\n` + fs.readFileSync(rel, 'utf8'));
    }
  }
  return out.length ? out.join('\n\n---\n\n') : '未找到 ~/.mnemon 核心画像文件。';
}

function saveMemory(title, content, tags = []) {
  fs.mkdirSync(AGY_NOTES_DIR, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  const slug = String(title || 'note')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'note';
  const filePath = path.join(AGY_NOTES_DIR, `${date}-${slug}-${randomUUID()}.md`);
  const body = [
    '---',
    `title: ${title}`,
    `date: ${date}`,
    `tags: [${(tags || []).join(', ')}]`,
    '---',
    '',
    `# ${title}`,
    '',
    String(content || '').trim(),
    '',
  ].join('\n');
  fs.writeFileSync(filePath, body, {encoding:'utf8', flag:'wx'});
  changed.add(filePath.toLowerCase());
  if (!watchers.has(AGY_NOTES_DIR)) refreshAt = 0;
  return filePath;
}

const TOOLS = [
  {
    name: 'memory_recall',
    description: '按关键词检索你的跨会话长期记忆库（覆盖原有 ~/.mnemon 的 USER.md、MEMORY.md、数百篇历史排坑文档，以及 AGY 新增笔记）。需要回忆历史配置、踩坑经验、电脑环境或既往项目结论时调用。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词（空格分隔多个词），留空返回最近更新的记忆条目' },
        limit: { type: 'integer', description: '返回条目上限，默认 8' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_profile',
    description: '读取用户核心画像与长期记忆摘要（~/.mnemon/runtime/USER.md 与 MEMORY.md）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'memory_save',
    description: '把一条值得跨会话保留的新经验、环境事实或用户偏好保存为长期记忆笔记（写入 AGY 记忆目录，不破坏原 ~/.mnemon）。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '简短明确的中文标题' },
        content: { type: 'string', description: 'Markdown 正文，写清结论、路径、命令或避坑点' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选标签列表' },
      },
      required: ['title', 'content'],
      additionalProperties: false,
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function handleMessage(raw) {
  let req;
  try { req = JSON.parse(raw); } catch { return; }
  const { id, method, params } = req;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'personal-memory-mcp', version: '1.1.0' },
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || id === undefined) return;
  if (method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return; }
  if (method === 'tools/list') { send({ jsonrpc: '2.0', id, result: { tools: TOOLS } }); return; }
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      if (name === 'memory_recall') {
        const hits = searchMemories(args.query || '', Math.min(20, Math.max(1, Number(args.limit) || 8)));
        const text = hits.length
          ? hits.map((h, i) => `### ${i + 1}. [${h.source}] ${h.name} (score=${h.score})\n路径: ${h.file}\n\`\`\`\n${h.snippet}\n\`\`\``).join('\n\n')
          : '未检索到匹配的历史记忆。';
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
      } else if (name === 'memory_profile') {
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: readProfile() }] } });
      } else if (name === 'memory_save') {
        const saved = saveMemory(args.title, args.content, args.tags);
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `✅ 已保存到长期记忆: ${saved}` }] } });
      } else {
        send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] } });
      }
    } catch (e) {
      send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: String(e?.message || e) }] } });
    }
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
}

import { readMessages } from '../../mcp-frames.mjs';
readMessages(process.stdin, handleMessage);
