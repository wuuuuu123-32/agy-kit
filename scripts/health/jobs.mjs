// 只读汇总本机作业。只返回分组计数和已知耗时，不返回标识、路径、任务正文或账号。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withReadOnlySqliteSafe } from '../work/db.mjs';

function plain(file, directory = false) {
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink() || path.relative(path.resolve(file), fs.realpathSync.native(file)) ||
      !(directory ? st.isDirectory() : st.isFile() && st.nlink === 1 && st.size <= 1024 * 1024)) {
    throw Error('unsafe_metadata');
  }
  return st;
}

function json(file) {
  plain(file);
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function empty() {
  return {total:0, completed:0, failed:0, pending:0, uncertain:0, durations:[]};
}

function record(bucket, kind, duration) {
  bucket.total++;
  bucket[kind]++;
  if (kind === 'completed' && Number.isSafeInteger(duration) && duration >= 0) bucket.durations.push(duration);
}

function summarize(bucket) {
  if (!bucket) return null;
  const {durations, ...counts} = bucket;
  durations.sort((a,b)=>a-b);
  const mid = Math.floor(durations.length / 2);
  const p50Ms = !durations.length ? null : durations.length % 2 ? durations[mid]
    : (durations[mid-1] + durations[mid]) / 2;
  return {...counts, completedPct:bucket.total ? Math.round(1000 * bucket.completed / bucket.total) / 10 : null,
    durationSamples:durations.length, p50Ms};
}

function outcome(m, desktop) {
  if (['send_unknown','needs_review'].includes(m.stage) ||
      ['send_unknown','background_send_unknown','needs_review','partial','delivery_unknown'].includes(m.status)) {
    return 'uncertain';
  }
  if (['failed','runner_exception','no_progress_timeout'].includes(m.status) || /_failed$/.test(m.status)) return 'failed';
  if (desktop ? m.status === 'verified' && m.units.every(u => u.status === 'verified')
    : ['verified','content_approved'].includes(m.stage) || m.status === 'completed') return 'completed';
  return ['awaiting_user','observing','prepared','queued','running','generating','submitting','sent'].includes(m.status)
    ? 'pending' : 'uncertain';
}

function bridgeStats(home, cutoff, now) {
  if (!home) return null;
  const file = path.join(home, 'bridge.sqlite');
  try {
    plain(home, true);
    for (const suffix of ['', '-wal', '-shm']) {
      const st = fs.lstatSync(file + suffix, {throwIfNoEntry:false});
      if (st && (!st.isFile() || st.nlink !== 1)) return null;
    }
    return withReadOnlySqliteSafe(file, db => {
      if (!db) return null;
      const bucket = empty();
      const rows = db.prepare(`SELECT state, started_at, completed_at FROM jobs
        WHERE typeof(updated_at)='integer' AND updated_at BETWEEN ? AND ?
        AND purpose IN ('production','review','independent') AND COALESCE(test_run_id,'')=''`).iterate(cutoff, now);
      for (const r of rows) {
        const kind = r.state === 'completed' ? 'completed' : r.state === 'failed' ? 'failed'
          : ['queued','running','preparing','submitting','cancelling'].includes(r.state) ? 'pending' : 'uncertain';
        const timed = Number.isSafeInteger(r.started_at) && r.started_at > 0 &&
          Number.isSafeInteger(r.completed_at) && r.completed_at >= r.started_at && r.completed_at <= now;
        record(bucket, kind, timed ? r.completed_at - r.started_at : null);
      }
      return summarize(bucket);
    });
  } catch { return null; } // 缺失、切换中和旧版表结构均不推断为零
}

export function isDefaultHome(home) {
  return path.relative(path.join(os.homedir(), '.gemini'), path.resolve(home)) === '';
}

// 先做词法检查，随后逐级拦截目录链接，避免在检查之前读取隔离根外的作业。
function inRoot(home, file) {
  const rel = path.relative(home,file);
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) return false;
  try {
    let cur = path.resolve(home);
    for (const part of ['', ...rel.split(path.sep)]) {
      if (part) cur = path.join(cur,part);
      const st = fs.lstatSync(cur,{throwIfNoEntry:false});
      if (!st) break;
      if (st.isSymbolicLink()) return false;
    }
    return true;
  } catch { return false; }
}

export function scopedHealthEnv(home, env) {
  if (isDefaultHome(home)) return env;
  const scoped = {};
  for (const key of ['AGY_GEMLATCH_CONFIG','AGY_JOBS_DIR','AGY_CODEX_BRIDGE_DIR','LOCALAPPDATA',
    'AGY_WORK_DB','AGY_WORK_HOME','AGY_DESKTOP_ROOT','AGY_MAILBOX_NOTIFY_DIR']) {
    const file = env[key];
    if (typeof file === 'string' && path.isAbsolute(file) && inRoot(home,file)) scoped[key] = file;
  }
  return scoped;
}

// 与 handoff.resolveDefaultJobsDir 同步，核心安装无需加载可选 GemLatch 模块。
function jobDirectories(home,workspace,env) {
  if (env.AGY_JOBS_DIR?.trim()) return [path.resolve(env.AGY_JOBS_DIR)];
  const gl = path.join(home,'config','skills','gemlatch-web');
  const cfg = env.AGY_GEMLATCH_CONFIG || path.join(gl,'scripts','config.json');
  let primary = path.join(workspace,'.gemini-handoff','_jobs');
  if ((isDefaultHome(home) || inRoot(home,cfg)) && fs.existsSync(cfg)) {
    try {
      const key = json(cfg)?.keyFile;
      if (typeof key === 'string' && key.trim()) primary = path.resolve(path.dirname(key),'jobs');
    } catch { /* 与接力入口一致，配置无效时回退到工作区。 */ }
  }
  return new Set([primary, path.join(home,'antigravity','plugin_data','gemlatch-jobs'), path.join(gl,'.jobs')]);
}

function summarizeRecord(m, file, now) {
  const desktop = /^dr_/i.test(file);
  if (typeof m?.job_id !== 'string' || m.job_id + '.json' !== file ||
      (!desktop && (m.backend === 'desktop' || m.schema === 'agy.desktop.job.v2')) ||
      (desktop && (m.schema !== 'agy.desktop.job.v2' || m.backend !== 'desktop' ||
        !Array.isArray(m.units) || !m.units.length || m.units.length>12))) return null;
  const stamp = m.updated_at ?? m.created_at;
  const at = typeof stamp === 'string' ? Date.parse(stamp) : NaN;
  const created = m.created_at == null ? null : typeof m.created_at === 'string' ? Date.parse(m.created_at) : NaN;
  if (!Number.isFinite(at) || at > now || (created !== null && (!Number.isFinite(created) || created > at))) return null;
  return {desktop, kind:outcome(m,desktop), at, duration:m.duration_ms, units:desktop ? m.units.length : 0};
}

export function scanJobStats(geminiHome, workspace, cutoff, env = process.env, now = Date.now()) {
  const live = isDefaultHome(geminiHome);
  const local = scopedHealthEnv(geminiHome,env);
  let skipped = 0, sources = 0, syntheticExcluded = 0, duplicates = 0;
  const seen = new Map();
  for (const dir of jobDirectories(geminiHome,workspace,local)) {
    if ((!live && !inRoot(geminiHome,dir)) || !fs.existsSync(dir)) continue;
    try {
      plain(dir,true);
      const files = fs.readdirSync(dir, {withFileTypes: true});
      sources++;
      for (const entry of files) {
        if (entry.isDirectory()) continue;
        const f = entry.name;
        if (!/^(dr|gl)_\d{8}_\d{6}_[a-f0-9]{6}\.json$/i.test(f)) continue;
        try {
          const m = json(path.join(dir,f));
          if (m?.status === 'dry_run' || m?.dry_run || m?.dryRun || m?.is_synthetic || m?.synthetic ||
              m?.fixture || m?.test_run_id || ['test','e2e'].includes(m?.purpose)) {syntheticExcluded++; continue;}
          const row = summarizeRecord(m,f,now);
          if (!row) {skipped++; continue;}
          if (row.at < cutoff) continue;
          const id = f.toLowerCase(), prior = seen.get(id);
          if (prior) {
            duplicates++;
            if (prior.at > row.at) continue;
            if (prior.at === row.at) {
              // 同时刻冲突不能靠扫描顺序判定完成。
              if (prior.kind !== row.kind || prior.units !== row.units) prior.kind = 'uncertain';
              if (prior.duration !== row.duration) prior.duration = null;
              continue;
            }
          }
          seen.set(id,row);
        } catch { skipped++; }
      }
    } catch { skipped++; }
  }
  const desktop = {...empty(), units:0, batches:0}, web = empty();
  let lastWeb = 0;
  for (const job of seen.values()) {
    record(job.desktop ? desktop : web, job.kind, job.duration);
    if (job.desktop) {desktop.units += job.units; if (job.units>1) desktop.batches++;}
    else lastWeb = Math.max(lastWeb,job.at);
  }
  const appData = local.LOCALAPPDATA || (live && path.join(os.homedir(),'AppData','Local'));
  const bridge = local.AGY_CODEX_BRIDGE_DIR?.trim() || (appData && path.join(appData,'agy-kit','codex-bridge'));
  return {syntheticExcluded,lastWeb, stats:{
    desktop:sources ? summarize(desktop) : null, web:sources ? summarize(web) : null,
    codex:bridge && (live || inRoot(geminiHome,bridge)) ? bridgeStats(bridge,cutoff,now) : null,
    sources, skipped, duplicates,
  }};
}
