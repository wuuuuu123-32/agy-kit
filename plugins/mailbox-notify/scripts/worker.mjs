/**
 * 独立后台发信/超时守护 worker：
 *   - node worker.mjs send <payloadJsonPath>
 *   - node worker.mjs wait <convStateFile> <callId> <timeoutMs>
 * 复用 dsh-mailbox-notify/index.js 导出的 sendMail 与 dropOldMails（可通过 AGY_MAILBOX_NOTIFY_DIR 指定路径）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSqliteNoticeStore, deliverNoticeOnce } from './notice-policy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const STATE_DIR = process.env.PLUGIN_DATA || path.join(PLUGIN_ROOT, '.state');
const LOG_FILE = path.join(STATE_DIR, 'notify.log');

const DEFAULT_LOG_MAX_BYTES = Number(process.env.AGY_NOTIFY_LOG_MAX_BYTES) || 256 * 1024;

export function rotateLogIfNeeded(logFile, maxBytes = DEFAULT_LOG_MAX_BYTES, keepBytes = Math.max(1024, Math.floor(maxBytes / 2))) {
  try {
    const st = fs.statSync(logFile);
    if (!st.isFile() || st.size <= maxBytes) return false;
    const buf = fs.readFileSync(logFile);
    let start = Math.max(0, buf.length - keepBytes);
    if (start > 0) {
      const nl = buf.indexOf(10, start);
      if (nl >= 0 && nl + 1 < buf.length) start = nl + 1;
    }
    fs.copyFileSync(logFile, `${logFile}.1`);
    const tmp = `${logFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, buf.subarray(start));
    fs.renameSync(tmp, logFile);
    return true;
  } catch {
    return false;
  }
}

function log(msg) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`, 'utf8');
    rotateLogIfNeeded(LOG_FILE);
  } catch {}
}

function loadConfig() {
  const upstreamDir = process.env.AGY_MAILBOX_NOTIFY_DIR || path.resolve(PLUGIN_ROOT, '..');
  const candidates = [
    process.env.AGY_MAILBOX_NOTIFY_CONFIG,
    path.join(PLUGIN_ROOT, 'config.json'),
    path.join(upstreamDir, 'config.json'),
  ].filter(Boolean);

  let merged = {
    channel: 'mail',
    cleanupOld: true,
    mailTag: '[agy-notify]',
    link: 'https://antigravity.google.com',
    mailTimeoutMs: 15000,
    timeoutMs: 25000,
    mail: { host: '', port: 465, starttls: false, user: '', pass: '', to: '' },
    imap: { host: 'imap.qq.com', port: 993 },
    ntfy: { topic: '', server: 'https://ntfy.sh' },
  };

  for (const p of candidates.reverse()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        merged = {
          ...merged,
          ...parsed,
          mail: { ...(merged.mail || {}), ...(parsed.mail || {}) },
          imap: { ...(merged.imap || {}), ...(parsed.imap || {}) },
          ntfy: { ...(merged.ntfy || {}), ...(parsed.ntfy || {}) },
        };
      }
    } catch {}
  }
  if (!process.env.AGY_NOTIFY_KEEP_DSH_TAG) {
    merged.mailTag = '[agy-notify]';
  }
  if (!merged.link || merged.link.includes('.ts.net')) {
    merged.link = 'https://antigravity.google.com';
  }
  return merged;
}

function encodeHeaderPart(text) {
  const s = String(text || '').replace(/[\r\n]+/g, ' ').trim();
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  return `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

function buildSubject(tag, rawSubject) {
  const prefix = String(tag || '[agy-notify]').trim();
  const rest = rawSubject.startsWith(prefix) ? rawSubject.slice(prefix.length).trim() : rawSubject;
  return `${prefix} ${encodeHeaderPart(rest)}`;
}

async function deliver(cfg, subject, text, ctx = null) {
  if (process.env.AGY_NOTIFY_DRYRUN === '1') {
    log(`DRYRUN subject="${subject}" text=${JSON.stringify(text)}`);
    return;
  }

  const upstreamDir = process.env.AGY_MAILBOX_NOTIFY_DIR || path.resolve(PLUGIN_ROOT, '..');
  const upstreamEntry = path.join(upstreamDir, 'index.js');
  if (!fs.existsSync(upstreamEntry)) {
    const err = new Error(`Missing dsh-mailbox-notify/index.js at ${upstreamEntry}. Set AGY_MAILBOX_NOTIFY_DIR to your dsh-mailbox-notify directory.`);
    err.deliverySent = false;
    throw err;
  }
  const dshMod = await import(pathToFileURL(upstreamEntry).href);
  const { sendMail, dropOldMails } = dshMod;
  const runChannel = async (channelName, fn) => {
    if (!ctx?.store || !ctx?.event || cfg.channel !== 'both') {
      await fn();
      return;
    }
    const chEvent = { ...ctx.event, episode: `${ctx.event.episode}:${channelName}` };
    await deliverNoticeOnce(chEvent, ctx.store, fn, { observeOnly: cfg.observeOnly === true });
  };

  if (cfg.channel === 'mail' || cfg.channel === 'both') {
    await runChannel('mail', async () => {
      if (cfg.cleanupOld) {
        try {
          const deleted = await dropOldMails(cfg);
          log(`IMAP cleaned old mails: ${deleted}`);
        } catch (e) {
          log(`IMAP cleanup warning: ${e?.message || e}`);
        }
      }
      const mailCfg = { ...cfg.mail, mailTimeoutMs: cfg.mailTimeoutMs ?? cfg.timeoutMs ?? 15000 };
      const encodedSubject = buildSubject(cfg.mailTag, subject);
      try {
        await sendMail(mailCfg, encodedSubject, text);
      } catch (e) {
        if (e && typeof e === 'object' && e.deliverySent !== false) e.deliveryUnknown = true;
        throw e;
      }
      log(`SMTP sent: ${subject}`);
    });
  }

  if ((cfg.channel === 'ntfy' || cfg.channel === 'both') && cfg.ntfy?.topic) {
    await runChannel('ntfy', async () => {
      try {
        const url = `${cfg.ntfy.server || 'https://ntfy.sh'}/${encodeURIComponent(cfg.ntfy.topic)}`;
        const response=await fetch(url, {
          method: 'POST',
          headers: { Title: subject },
          body: text,
        });
        if(!response.ok)throw Error('ntfy '+response.status);
        log(`ntfy sent: ${subject}`);
      } catch (e) {
        log(`ntfy warning: ${e?.message || e}`);
        const reviewErr = Error('通知结果待复核');
        reviewErr.deliveryUnknown = true;
        throw reviewErr;
      }
    });
  }
}

async function runSend(payloadPath) {
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(payloadPath, 'utf8'));
  } catch (e) {
    log(`Failed to read payload ${payloadPath}: ${e?.message || e}`);
    return;
  } finally {
    try { fs.unlinkSync(payloadPath); } catch {}
  }
  const cfg = loadConfig();
  if (cfg.smartDigest === true && (cfg.draft === true || cfg.stopped === true)) return;
  const episode = payload.episode || createHash('sha256').update(JSON.stringify([payload.subject || '', payload.text || ''])).digest('hex').slice(0, 16);
  const event = {
    scope: String(payload.scope || 'mailbox-send'),
    taskId: String(payload.taskId || 'default'),
    source: String(payload.source || 'mailbox-notify:send'),
    kind: String(payload.kind || 'progress'),
    reasonCode: String(payload.reasonCode || 'direct_send'),
    episode: String(episode),
  };
  const store = createSqliteNoticeStore(STATE_DIR);
  try {
    await deliverNoticeOnce(event, store, () => deliver(cfg, payload.subject, payload.text, { store, event }), {
      observeOnly: cfg.observeOnly === true,
    });
  } finally {
    store.close();
  }
}

async function runWait(stateFile, callId, timeoutMsStr) {
  const timeoutMs = Math.max(1000, Number(timeoutMsStr) || 60000);
  await new Promise((r) => setTimeout(r, timeoutMs));

  let state;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return;
  }
  const item = state?.pending?.[callId];
  if (!item) return; // 已在超时前完成或停止

  const cfg = loadConfig();
  if (cfg.smartDigest === true && (cfg.draft === true || cfg.stopped === true)) return;
  const isQuestion = item.kind === 'question';
  const waitedSec = Math.round((Date.now() - (item.startedAt || Date.now())) / 1000);
  const titleSnippet = (state.lastUserInput || '未命名对话').replace(/\s+/g, ' ').slice(0, 36);
  const subject = `${cfg.mailTag} ${isQuestion ? '⏳ 待回答' : '🔐 等审批/长操作'} · ${titleSnippet}`;
  const lines = [
    isQuestion ? '⏳ Agent 正在等你回答问题' : '🔐 工具等待确认或执行已超过阈值',
    `已等待: ${waitedSec} 秒`,
    `会话: ${(state.conversationId || '').slice(0, 8)}`,
    `工作区: ${state.cwd || '(未知)'}`,
    item.detail || '',
    cfg.link ? `远程处理: ${cfg.link}` : '',
  ].filter(Boolean);

  const event = {
    scope: String(state.cwd || 'mailbox-wait'),
    taskId: String(state.conversationId || 'unknown'),
    source: 'mailbox-notify:wait',
    kind: isQuestion ? 'awaiting_user' : 'blocked',
    reasonCode: isQuestion ? 'question_timeout' : 'approval_timeout',
    episode: String(callId),
  };
  const store = createSqliteNoticeStore(STATE_DIR);
  try {
    await deliverNoticeOnce(event, store, () => deliver(cfg, subject, lines.join('\n'), { store, event }), {
      observeOnly: cfg.observeOnly === true,
    });
  } finally {
    store.close();
  }
}

export function formatDigestMail(cfg, n, titles = []) {
  const items = (Array.isArray(titles) ? titles : [])
    .map(t => String(t || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const displayList = items.length ? items : Array.from({ length: n }, () => '未命名对话');
  const uniqueForSubject = [...new Set(displayList)];
  const subjectSummary = uniqueForSubject.length === 1
    ? uniqueForSubject[0]
    : `${uniqueForSubject.slice(0, 2).join('、')}${uniqueForSubject.length > 2 ? ` 等${n}项` : ''}`;
  const subject = `${cfg.mailTag} 完成汇总 · ${n} · ${subjectSummary.slice(0, 60)}`;
  const maxShow = 10;
  const bodyLines = [
    `共 ${n} 项任务完成：`,
    ...displayList.slice(0, maxShow).map((t, i) => `${i + 1}. ${t}`),
    ...(displayList.length > maxShow ? [`... 另有 ${displayList.length - maxShow} 项`] : []),
    '',
    '请在本机查看。',
    ...(cfg.link ? [`远程查看: ${cfg.link}`] : []),
  ];
  return { subject, text: bodyLines.join('\n') };
}

async function digest(mode,id){
  const {inbox}=await import('./digest.mjs');
  const box=inbox(STATE_DIR);
  try{
    if(mode==='read'){if(id)box.read(id);return;}
    if(mode==='counts'){console.log(JSON.stringify(box.counts()));return;}
    let cfg=loadConfig();
    if(mode==='digest'){
      const windowMs=Math.min(600000,Math.max(1000,Number(cfg.digestMs)||30000));
      await new Promise(done=>setTimeout(done,windowMs));
      cfg=loadConfig();
      const delay=Date.parse(cfg.focusUntil)-Date.now();
      if(delay>0 && delay<=86400000){
        await new Promise(done=>setTimeout(done,delay));
        cfg=loadConfig();
      }
    }
    await box.flush(cfg,async (n,titles)=>{
      if(!['mail','both','ntfy'].includes(cfg.channel)||cfg.channel==='ntfy'&&!cfg.ntfy?.topic)throw Error('通知通道未配置');
      const { subject, text } = formatDigestMail(cfg, n, titles);
      await deliver(cfg, subject, text);
    });
  }finally{box.close();}
}

async function main() {
  const [mode, ...args] = process.argv.slice(2);
  if(['digest','flush','counts','read'].includes(mode))await digest(mode,args[0]);
  else if (mode === 'send') await runSend(args[0]);
  else if (mode === 'wait') await runWait(args[0], args[1], args[2]);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((e) => {
    log(`Worker error: ${e?.stack || e?.message || e}`);
  });
}
