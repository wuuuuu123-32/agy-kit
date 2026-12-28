// H1：读取本地任务快照。只暴露展示所需字段，不启动外部通道，不跑恢复或推广流程。
import { parseJsonSafe, withReadOnlyWorkDb } from './db.mjs';
import { createRequestObserver, scopedKey } from './evidence.mjs';
import { resolveTrustedScope } from './scope.mjs';
import { reconcileTask } from './reconcile.mjs';
import { envelope, redactText } from './redact.mjs';
import { readCodexBridgeReceipt, readDesktopRelayReceipt } from './adapters.mjs';

const labels = { active: '进行中', waiting: '等待中', paused: '已暂停', blocked: '受阻',
  done: '已结束', cancelled: '已取消' };
const short = text => redactText(String(text || '')).replace(/[\r\n\t]+/g, ' ').slice(0, 120);

function batchLoadTaskRelations(db, taskIds) {
  const evidenceByTask = new Map();
  const jobRefsByTask = new Map();
  for (const tid of taskIds) {
    evidenceByTask.set(tid, []);
    jobRefsByTask.set(tid, []);
  }
  if (!taskIds.length) return { evidenceByTask, jobRefsByTask };
  const placeholders = taskIds.map(() => '?').join(',');
  const evRows = db.prepare(`SELECT task_id, ref, digest FROM task_evidence WHERE task_id IN (${placeholders})`).all(...taskIds);
  for (const e of evRows) {
    evidenceByTask.get(e.task_id)?.push({ ref: e.ref, digest: e.digest });
  }
  const jobRows = db.prepare(`SELECT task_id, backend, job_id AS jobId, request_id AS requestId, state, payload_json, updated_at AS updatedAt
    FROM task_job_refs WHERE task_id IN (${placeholders}) ORDER BY updated_at DESC`).all(...taskIds);
  for (const j of jobRows) {
    const payload = parseJsonSafe(j.payload_json, null);
    jobRefsByTask.get(j.task_id)?.push({ ...j, payload, accountHash: payload?.accountHash || null });
  }
  return { evidenceByTask, jobRefsByTask };
}

function describeTask(db, row, workspaceRoot, externalReceipts = null, observer = null, relations = null) {
  const id = row.task_id;
  const evidence = relations ? (relations.evidenceByTask.get(id) || [])
    : db.prepare('SELECT ref,digest FROM task_evidence WHERE task_id=?').all(id);
  const jobRefs = relations ? (relations.jobRefsByTask.get(id) || [])
    : db.prepare(`SELECT backend,job_id AS jobId,request_id AS requestId,state,payload_json,updated_at AS updatedAt
    FROM task_job_refs WHERE task_id=? ORDER BY updated_at DESC`).all(id)
    .map(j => {
      const payload = parseJsonSafe(j.payload_json, null);
      return { ...j, payload, accountHash: payload?.accountHash || null };
    });
  const status = reconcileTask(
    { workspaceKey: row.workspace_key, evidence, jobRefs },
    { workspaceRoot, receipts: externalReceipts || undefined, observer },
  );
  const attention = [];
  if (status.completed.length) attention.push(status.completed.length + ' 单完成待取回');
  if (status.uncertain.length) attention.push(status.uncertain.length + ' 单状态待核');
  if (status.failed.length) attention.push(status.failed.length + ' 单异常或已停止');
  if (status.recheck.length) attention.push(status.recheck.length + ' 份文件有变化');
  if (status.missing.length) attention.push(status.missing.length + ' 份文件缺失');
  if (status.unknown.length) attention.push(status.unknown.length + ' 项版本无法核实');
  const title = short(row.title || id);
  const next = short(row.next_action);
  const backends = [...new Set(status.jobs.map(j => short(j.backend)))];
  const message = [title, labels[row.state] || '状态未知'];
  if (backends.length) message.push(backends.join('、'));
  if (status.active.length) message.push('上次记录有 ' + status.active.length + ' 单在途');
  if (status.retrieved.length) message.push('已取回 ' + status.retrieved.length + ' 单');
  const jobDetails = status.jobs.map((j, i) => {
    const extKey = `desktop:${jobRefs[i].jobId}`;
    const ext = externalReceipts && jobRefs[i].backend === 'desktop' ? externalReceipts[extKey] : null;
    if (ext && (ext.monitor === 'stale' || ext.watchState === 'observer_error')) {
      attention.push(`监控异常(${ext.monitor}/${ext.watchState || 'unknown'})`);
    }
    if (ext && ext.hostStatus === 'offline' && !['completed', 'retrieved'].includes(j.state)) {
      attention.push('托管宿主离线');
    }
    if (ext && ext.pendingOutboxCount > 0) {
      attention.push(`待读通知 ${ext.pendingOutboxCount} 条${ext.latestNoticeKind ? '(' + ext.latestNoticeKind + ')' : ''}`);
    }
    return {
      backend: short(j.backend),
      state: j.state,
      observedAt: jobRefs[i].updatedAt,
      ...(ext ? {
        receivedUnits: ext.receivedUnits ?? null,
        formatOkUnits: ext.formatOkUnits ?? null,
        promotedUnits: ext.promotedUnits ?? null,
        retrievedUnits: ext.retrievedUnits ?? null,
        contentVerified: Boolean(ext.contentVerified),
        monitor: ext.monitor || 'none',
        watchState: ext.watchState || null,
        hostStatus: ext.hostStatus || null,
        hostManaged: Boolean(ext.hostManaged),
        pendingOutboxCount: ext.pendingOutboxCount || 0,
      } : {}),
    };
  });
  if (row.state === 'blocked' && !attention.length) attention.push('等待核实');
  message.push(...attention);
  if (next && !attention.length && !['done','cancelled'].includes(row.state)) message.push('下一步 ' + next);
  return {
    taskId: short(id), title, state: row.state, next, revision: row.revision, updatedAt: row.updated_at,
    attention, summary: message.join(' · '),
    jobs: jobDetails,
    checks: Object.fromEntries(['reuse','recheck','missing','unknown'].map(k => [k, status[k].length])),
  };
}

function collectExternalReceipts(db, rows, { bridgeDbPath, relayJobsDir, accountHash, workspaceRoot, scope, asOf, relations = null }) {
  const receipts = {};
  const sources = [];
  const unknowns = [];
  let queriedExternal = false;
  if (!bridgeDbPath && !relayJobsDir) return { receipts: null, sources, unknowns, queriedExternal };

  const allRefs = [];
  if (relations) {
    for (const r of rows) {
      for (const j of relations.jobRefsByTask.get(r.task_id) || []) allRefs.push(j);
    }
  } else {
    const taskIds = rows.map(r => r.task_id);
    for (const tid of taskIds) {
      try {
        const refs = db.prepare('SELECT backend,job_id AS jobId,payload_json FROM task_job_refs WHERE task_id=?').all(tid);
        for (const r of refs) allRefs.push(r);
      } catch {}
    }
  }

  if (bridgeDbPath) {
    queriedExternal = true;
    try {
      const codexJobs = allRefs.filter(r => r.backend === 'codex');
      let status = 'local';
      let reason = null;
      let observedAt = asOf;
      let anyMismatch = false;
      for (const j of codexJobs) {
        const res = readCodexBridgeReceipt({ bridgeDbPath, jobId: j.jobId, accountHash: accountHash || null, workspaceKey: scope });
        if (res.status === 'absent') { status = 'absent'; break; }
        if (res.status === 'degraded') { status = 'degraded'; reason = res.reason || 'bridge_read_error'; continue; }
        if (res.status === 'account_mismatch' || res.status === 'workspace_mismatch') {
          anyMismatch = true;
          reason = res.receipt?.reason || res.status;
          receipts[`codex:${j.jobId}`] = res.receipt;
          continue;
        }
        if (res.status === 'observed' && res.receipt) {
          const acct = res.receipt.accountHash;
          receipts[`codex:${j.jobId}`] = res.receipt;
          if (acct) receipts[`codex:${acct}:${j.jobId}`] = res.receipt;
        }
      }
      if (anyMismatch && status === 'local') status = 'degraded';
      if (codexJobs.length === 0) {
        const probe = readCodexBridgeReceipt({ bridgeDbPath, jobId: '__probe_none__' });
        if (probe.status === 'absent') status = 'absent';
        else if (probe.status === 'degraded') { status = 'degraded'; reason = probe.reason || 'bridge_read_error'; }
      }
      sources.push({ name: 'codex-bridge', status, observedAt, ...(reason ? { reason } : {}) });
    } catch {
      sources.push({ name: 'codex-bridge', status: 'degraded', observedAt: asOf, reason: 'adapter_exception' });
      unknowns.push('Codex 桥接库只读查询异常，已降级为本地记录');
    }
  }

  if (relayJobsDir) {
    queriedExternal = true;
    try {
      const desktopJobs = allRefs.filter(r => r.backend === 'desktop');
      let status = 'local';
      let reason = null;
      for (const j of desktopJobs) {
        const res = readDesktopRelayReceipt({ jobsDir: relayJobsDir, jobId: j.jobId, accountHash: accountHash || null, workspaceRoot: workspaceRoot || '' });
        if (res.status === 'absent') continue;
        if (res.status === 'account_mismatch') {
          status = 'degraded';
          reason = 'ACCOUNT_MISMATCH';
          receipts[`desktop:${j.jobId}`] = res.receipt;
          continue;
        }
        if (res.status === 'degraded') { status = 'degraded'; reason = res.reason || 'relay_read_error'; continue; }
        if (res.status === 'observed' && res.receipt) {
          receipts[`desktop:${j.jobId}`] = res.receipt;
        }
      }
      sources.push({ name: 'desktop-relay', status, observedAt: asOf, ...(reason ? { reason } : {}) });
    } catch {
      sources.push({ name: 'desktop-relay', status: 'degraded', observedAt: asOf, reason: 'adapter_exception' });
      unknowns.push('桌面接力元数据只读查询异常，已降级为本地记录');
    }
  }

  return { receipts: Object.keys(receipts).length ? receipts : null, sources, unknowns, queriedExternal };
}

export function showSnapshot(input = {}, opts = {}) {
  const scope = scopedKey(input);
  if (!scope) return envelope({ ok: false, code: 'WORKSPACE_MISMATCH' });
  let trustedWs = null;
  if (input.workspace && input.allBranches !== true) {
    try {
      const cand = resolveTrustedScope(input.workspace, input.workspaceKey || '', { requireVerified: false });
      if (cand.probeStatus === 'git_ok' || cand.nonGitConfirmed) trustedWs = cand;
    } catch (err) {
      if (err?.code === 'WORKSPACE_MISMATCH') return envelope({ ok: false, code: 'WORKSPACE_MISMATCH' });
    }
  }
  const asOf = Date.now();
  const data = { asOf, scope: short(scope), tasks: [], sources: [], unknowns: [],
    summary: input.taskId ? '当前工作区未找到指定任务。' : '当前工作区暂无任务记录。' };
  try {
    return withReadOnlyWorkDb(opts.dbPath, db => {
      if (!db) return envelope({ data: { ...data, sources: [{ name: 'work', status: 'absent' }] } });
      const rawRows = input.taskId
        ? db.prepare('SELECT * FROM tasks WHERE workspace_key=? AND task_id=?').all(scope, String(input.taskId))
        : db.prepare(`SELECT * FROM tasks WHERE workspace_key=? ORDER BY
            CASE WHEN state='blocked' THEN 0 WHEN state IN ('done','cancelled') THEN 2 ELSE 1 END,
            updated_at DESC LIMIT 51`).all(scope);
      const rows = trustedWs
        ? rawRows.filter((r) => {
            if (Boolean(r.is_git) !== trustedWs.isGit || (r.git_branch || null) !== (trustedWs.gitBranch || null)) {
              return false;
            }
            const cur = parseJsonSafe(r.cursor_json, null);
            if (cur && typeof cur.rootStamp === 'string' && cur.rootStamp.length > 0 && cur.rootStamp !== trustedWs.rootStamp) {
              return false;
            }
            return true;
          })
        : rawRows;
      data.sources.push({ name: 'work', status: 'local', observedAt: asOf });
      data.truncated = rows.length > 50;
      const slice = rows.slice(0, 50);
      const relations = batchLoadTaskRelations(db, slice.map(r => r.task_id));
      const ext = collectExternalReceipts(db, slice, {
        bridgeDbPath: opts.bridgeDbPath || input.bridgeDbPath || '',
        relayJobsDir: opts.relayJobsDir || input.relayJobsDir || '',
        accountHash: input.accountHash || opts.accountHash || null,
        workspaceRoot: input.workspace || (!input.workspaceKey && process.cwd()) || '',
        scope,
        asOf,
        relations,
      });
      data.sources.push(...ext.sources);
      data.unknowns.push(...ext.unknowns);

      const wsRoot = input.workspace || (!input.workspaceKey && process.cwd()) || '';
      const observer = wsRoot ? createRequestObserver(wsRoot) : null;
      for (const row of slice) {
        try {
          const item = describeTask(db, row, wsRoot, ext.receipts, observer, relations);
          if (input.verify === true) {
            const st = observer?.stats || { requests: 0, reads: 0, hits: 0, missing: 0, unknown: 0 };
            item.verification = {
              basis: ext.queriedExternal ? 'files_and_external' : 'files_and_local_records',
              filesChecked: Boolean(wsRoot),
              externalChecked: ext.queriedExternal,
              fileRequests: st.requests,
              filesRead: st.reads,
              cacheHits: st.hits,
              completedJobs: item.jobs.filter(j => j.state === 'completed').length,
              retrievedJobs: item.jobs.filter(j => j.state === 'retrieved').length,
              validatedJobs: item.jobs.filter(j => j.state === 'validated').length,
              adoptedJobs: item.jobs.filter(j => j.state === 'adopted').length,
              uncertainJobs: item.jobs.filter(j => j.state === 'uncertain').length,
            };
          }
          data.tasks.push(item);
        } catch { data.unknowns.push('有一条任务记录无法核实'); }
      }
      data.tasks.sort((a,b) => Number(!!b.attention.length) - Number(!!a.attention.length));
      const compact = input.short === true;
      const lines = data.tasks.slice(0,5).map(t => compact ? `[${t.taskId}] ${t.summary}` : t.summary);
      if (data.tasks.length) {
        const last = Math.max(...data.tasks.map(t => t.updatedAt));
        lines.push('本地记录更新至 ' + new Date(last).toLocaleString('zh-CN') + (ext.queriedExternal ? '，已只读核对登记的外部来源。' : '，未查询外部服务。'));
      }
      if (data.truncated || data.tasks.length > 5) lines.push('仅展示前五项，可按任务编号查看。');
      if (data.unknowns.length) lines.push('有 ' + data.unknowns.length + ' 条任务详情无法读取。');
      if (lines.length) data.summary = lines.join('\n');
      if (compact) {
        data.scanned = slice.length;
        data.needsAttention = data.tasks.filter(t => t.attention.length).length;
        data.tasks = data.tasks.slice(0, 5).map(({ taskId, state, revision, verification }) =>
          input.verify === true && verification ? { taskId, state, revision, verification } : { taskId, state, revision });
        data.truncated ||= slice.length > 5;
      }
      return envelope({ data });
    });
  } catch (err) {
    return envelope({ ok: false, code: err.code === 'SCHEMA_UNSUPPORTED' ? err.code : 'SNAPSHOT_UNAVAILABLE',
      data: { ...data, tasks: [], sources: [{ name: 'work', status: 'unknown' }],
        summary: '当前工作库无法核实，未修改记录。' } });
  }
}
