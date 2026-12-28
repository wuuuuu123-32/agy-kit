// Stage 5 (Unit H)：只读控制中心（H1 优先级文字概览 + H2 条件性 MCP Apps 只读安全卡片）
// 严禁：写入工作库、创建新线程、发起模型生成、自动查询额度、调用 resume 或会推广产物的 inspectDesktopRelayJob。
import { showSnapshot } from './snapshot.mjs';
import { envelope, redactText } from './redact.mjs';

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const DEFAULT_CAPABILITIES_GUIDE = Object.freeze([
  { name: '查进度与待办', owner: 'agy-workflow', say: '现在有哪些事等我？', installed: true, loaded: 'unknown', invoked: false },
  { name: '暂停与续作', owner: 'agy-workflow', say: '先暂停这里，去排查另一个问题', installed: true, loaded: 'unknown', invoked: false },
  { name: '查额度（显式）', owner: 'tandem-codex', say: '查一下额度', installed: true, loaded: 'unknown', invoked: false },
  { name: '跨会话记忆检索', owner: 'personal-memory', say: '以前是怎么约定的？', installed: true, loaded: 'unknown', invoked: false },
  { name: '规则纠正提案', owner: 'agy-workflow', say: '以后更新说明带上我怎么用', installed: true, loaded: 'unknown', invoked: false },
]);

export function buildControlCenterSnapshot(input = {}, opts = {}) {
  // 仅消费只读 showSnapshot，绝不调用 resume / inspectDesktopRelayJob / queryCodexQuota
  // 先对完整记录分组。简版只在 CLI 输出时裁剪，不能在排序前丢弃告警。
  const base = showSnapshot({ ...input, short: false }, opts);
  const data = base.data || { asOf: Date.now(), scope: null, tasks: [], sources: [], unknowns: [] };
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];

  const groups = {
    awaitingUser: [],
    needsAttention: [],
    inProgress: [],
    resumable: [],
    recentlyDone: [],
    cancelled: [],
  };

  for (const t of tasks) {
    const hasAwaitingJob = Array.isArray(t.jobs) && t.jobs.some((j) => j.state === 'queued' && j.backend === 'desktop');
    if (t.state === 'cancelled') groups.cancelled.push(t);
    else if (hasAwaitingJob) groups.awaitingUser.push(t);
    else if (t.state === 'blocked' || (Array.isArray(t.attention) && t.attention.length > 0)) groups.needsAttention.push(t);
    else if (t.state === 'active' || t.state === 'waiting') groups.inProgress.push(t);
    else if (t.state === 'paused') groups.resumable.push(t);
    else if (t.state === 'done') groups.recentlyDone.push(t);
    else groups.needsAttention.push(t);
  }

  // 可选：经授权脱敏的外部/私有摘要（绝不硬编码读取私有库）
  const extraAwaiting = Array.isArray(opts.pendingProposals) ? opts.pendingProposals.length : 0;
  const privateSummaries = Array.isArray(opts.privateSummaries) ? opts.privateSummaries.map((s) => redactText(String(s)).slice(0, 120)) : [];

  const notes = [];
  const lastRecordAt = Math.max(0, ...tasks.map(t => Number(t.updatedAt) || 0));
  if (!base.ok) notes.push(base.code === 'WORKSPACE_MISMATCH'
    ? '工作区与任务索引不匹配，未读取记录。' : '当前工作库无法核实，未修改记录。');
  else if (!tasks.length && !extraAwaiting && !privateSummaries.length && !data.unknowns.length) {
    notes.push(data.summary || '当前工作区暂无任务记录。');
  }
  if (lastRecordAt) notes.push('本地记录更新至 ' + new Date(lastRecordAt).toLocaleString('zh-CN') + '。');
  if (data.truncated) notes.push('仅核对优先级最高的 50 项，请按任务编号查其余记录。');
  if (data.unknowns.length || data.sources.some(s => ['degraded', 'unknown'].includes(s.status))) {
    if (base.ok) notes.push('部分记录或外部来源无法核实，请复查原单。');
  }
  const lines = [];
  if (groups.awaitingUser.length || extraAwaiting) {
    lines.push(`**等你处理 ${groups.awaitingUser.length + extraAwaiting} 件**　${groups.awaitingUser.slice(0, 3).map((t) => t.summary).concat(extraAwaiting ? [`${extraAwaiting} 条规则提案待确认`] : []).join('；')}`);
  }
  if (groups.needsAttention.length) {
    lines.push(`**阻塞或需核对 ${groups.needsAttention.length} 件**　${groups.needsAttention.slice(0, 3).map((t) => t.summary).join('；')}`);
  }
  if (groups.inProgress.length) {
    lines.push(`**进行中 ${groups.inProgress.length} 件**　${groups.inProgress.slice(0, 3).map((t) => t.summary).join('；')}`);
  }
  if (groups.resumable.length) {
    lines.push(`**可继续 ${groups.resumable.length} 件**　${groups.resumable.slice(0, 3).map((t) => t.summary).join('；')}`);
  }
  if (groups.recentlyDone.length) {
    lines.push(`**最近完成 ${groups.recentlyDone.length} 件**　${groups.recentlyDone.slice(0, 2).map((t) => t.title).join('、')}`);
  }
  for (const ps of privateSummaries.slice(0, 3)) {
    lines.push(`**授权摘要**　${ps}`);
  }
  if (groups.cancelled.length) lines.push(`**已取消 ${groups.cancelled.length} 件**　${groups.cancelled.slice(0, 2).map(t => t.title).join('、')}`);
  lines.push(...notes);
  lines.push('**额度**　尚未查询。需要时说“查一下额度”。');

  const controlCenterText = lines.join('\n');
  return envelope({
    ok: base.ok,
    code: base.code,
    data: {
      asOf: data.asOf,
      lastRecordAt: lastRecordAt || null,
      truncated: Boolean(data.truncated),
      notes,
      scope: data.scope,
      readOnly: true,
      writes: 0,
      newThreads: 0,
      generations: 0,
      quotaAutoQueried: false,
      quotaText: '尚未查询。需要时说“查一下额度”。',
      sources: data.sources,
      unknowns: data.unknowns,
      groups,
      controlCenterText,
      capabilitiesGuide: opts.includeGuide ? DEFAULT_CAPABILITIES_GUIDE : null,
      tasks,
    },
  });
}

function clientSupportsMcpUi(clientCapabilities, uiEnabled) {
  if (!uiEnabled) return { ok: false, reason: 'ui_disabled' };
  if (!clientCapabilities || typeof clientCapabilities !== 'object') return { ok: false, reason: 'missing_client_capabilities' };
  const ext = clientCapabilities.extensions;
  if (ext && typeof ext === 'object' && ext['io.modelcontextprotocol/ui']) return { ok: true, reason: null };
  if (clientCapabilities.ui === true) return { ok: true, reason: null };
  return { ok: false, reason: 'ui_extension_not_declared' };
}

/**
 * H2 条件性只读卡片渲染：
 * - 不支持 UI 或禁用时回退 H1 等效纯文字；
 * - 支持时生成严格 CSP、零外链、零自动轮询、全部动态字段经 escapeHtml 与 textContent 纯文本渲染的 HTML 卡片；
 * - 卡片内嵌 JSON 数据与 H1 文字来源为同一对象，保证 100% 一致。
 */
export function renderControlCenterView(snapshotResult, { clientCapabilities = null, uiEnabled = true } = {}) {
  const data = snapshotResult?.data || {};
  const text = String(data.controlCenterText || '当前工作区暂无任务记录。');
  const support = clientSupportsMcpUi(clientCapabilities, uiEnabled);
  if (!support.ok) {
    return {
      mode: 'text',
      uiSupported: false,
      fallbackReason: support.reason,
      text,
      html: null,
      data,
    };
  }

  const safeDataJson = JSON.stringify({
    asOf: data.asOf,
    scope: data.scope,
    readOnly: true,
    quotaText: data.quotaText,
    groups: Object.fromEntries(Object.entries(data.groups || {}).map(([k, list]) => [
      k,
      (Array.isArray(list) ? list : []).map((t) => ({ taskId: t.taskId, title: t.title, state: t.state, summary: t.summary })),
    ])),
  }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');

  const sectionHtml = (label, list) => {
    const items = Array.isArray(list) ? list : [];
    if (!items.length) return '';
    const rows = items.map((t) =>
      `<li class="item"><span class="title">${escapeHtml(t.taskId)}</span> <span class="summary">${escapeHtml(t.summary || t.title)}</span></li>`
    ).join('');
    return `<section><h3>${escapeHtml(label)} (${items.length})</h3><ul>${rows}</ul></section>`;
  };

  const g = data.groups || {};
  const html = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; img-src \'none\'; connect-src \'none\'; frame-src \'none\';">',
    '<title>AGY 只读控制中心</title>',
    '<style>body{font-family:system-ui,sans-serif;margin:12px;color:#222}h3{margin:10px 0 4px;font-size:14px}ul{margin:0;padding-left:18px}.item{margin:4px 0;word-break:break-word}.meta{font-size:12px;color:#666}</style>',
    '</head>',
    '<body>',
    '<main id="cc-root">',
    '<h2>AGY 任务概览（只读快照）</h2>',
    `<div class="meta">仅本地只读展示 · 零写入 · 额度：${escapeHtml(data.quotaText || '尚未查询')}</div>`,
    sectionHtml('等你处理', g.awaitingUser),
    sectionHtml('阻塞或需核对', g.needsAttention),
    sectionHtml('进行中', g.inProgress),
    sectionHtml('可继续', g.resumable),
    sectionHtml('最近完成', g.recentlyDone),
    sectionHtml('已取消', g.cancelled),
    ...(data.notes || []).map(note => `<p class="meta">${escapeHtml(note)}</p>`),
    '<button type="button" data-copy="现在有哪些事等我？">复制查询说法</button>',
    '</main>',
    `<script type="application/json" id="cc-data">${safeDataJson}</script>`,
    '<script>(function(){var btn=document.querySelector("[data-copy]");if(btn){btn.addEventListener("click",function(){if(navigator.clipboard){navigator.clipboard.writeText(btn.getAttribute("data-copy")||"");}});}})();</script>',
    '</body>',
    '</html>',
  ].join('\n');

  return {
    mode: 'card',
    uiSupported: true,
    fallbackReason: null,
    text,
    html,
    data,
  };
}

export function buildControlCenterMcpResource(snapshotResult, opts = {}) {
  const view = renderControlCenterView(snapshotResult, opts);
  if (!view.uiSupported) {
    return {
      ok: true,
      mode: 'text',
      contents: [{ uri: 'ui://agy-control-center/summary.txt', mimeType: 'text/plain', text: view.text }],
    };
  }
  return {
    ok: true,
    mode: 'card',
    contents: [{
      uri: 'ui://agy-control-center/card.html',
      mimeType: 'text/html;profile=mcp-app',
      text: view.html,
      _meta: { ui: { prefersBorder: false } },
    }],
  };
}
