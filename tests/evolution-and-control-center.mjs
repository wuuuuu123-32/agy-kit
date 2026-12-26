// Stage 5 综合测试：Unit G（纠正提案引擎、更新汇报）+ Unit H（H1 文字控制中心 & H2 安全只读卡片）+ 联测链路 ②③④⑤
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  classifyCorrectionIntent,
  createProposal,
  rejectProposal,
  applyProposal,
  rollbackProposal,
  formatUpdateReport,
} from '../scripts/work/proposals.mjs';
import {
  buildControlCenterSnapshot,
  renderControlCenterView,
  buildControlCenterMcpResource,
} from '../scripts/work/control-center.mjs';
import { startTask, updateTask, inspectTask } from '../scripts/work/tasks.mjs';
import { saveDesignRef, verifyReviewChecks } from '../scripts/work/review.mjs';
import { buildCodexRetrievedReceipt, readCodexBridgeReceipt, readDesktopRelayReceipt, recordLocalTestReceipt } from '../scripts/work/adapters.mjs';
import { workspaceKeyFor } from '../scripts/work/evidence.mjs';

const hash = (s) => createHash('sha256').update(s).digest('hex');

function makeTmp(t, prefix = 'agy-s5-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('R2-16~R2-19 意图分流：纯解释/临时要求/单次未知故障/长期规则提案', () => {
  const c1 = classifyCorrectionIntent({ text: '什么叫分叉' });
  assert.equal(c1.data.action, 'explain_only');
  assert.equal(c1.data.createProposal, false);
  assert.equal(c1.data.useUpdateTemplate, false);

  const c2 = classifyCorrectionIntent({ text: '今天先不用那个流程' });
  assert.equal(c2.data.action, 'set_temp_pref');
  assert.equal(c2.data.createLongTermRule, false);

  const c3 = classifyCorrectionIntent({ text: '又失败了', context: { sameJobRetried: true, rootCauseUnknown: true } });
  assert.equal(c3.data.action, 'record_single_retest');
  assert.equal(c3.data.maxItems, 1);
  assert.equal(c3.data.generalizeRule, false);

  const c4 = classifyCorrectionIntent({ text: '以后更新说明带上我怎么用' });
  assert.equal(c4.data.action, 'create_proposal');
  assert.equal(c4.data.createProposal, true);
  assert.equal(c4.data.createLongTermRule, false);
});

test('R2-16/R2-20/X-20/X-21 去重、拒绝抑制、回归阻断、手改保护与片段回退', (t) => {
  const dir = makeTmp(t);
  const proposalsDir = path.join(dir, 'proposals');
  const ruleFile = path.join(dir, 'rule.md');
  const original = '# 回复规则\n简短汇报即可。\n';
  fs.writeFileSync(ruleFile, original, 'utf8');

  // R2-16 去重
  const p1 = createProposal({
    targetFile: ruleFile, scope: 'updates', beforeText: '简短汇报即可。', afterText: '汇报带上归属、怎么说和验到哪一步。',
  }, { proposalsDir });
  const pDup = createProposal({
    targetFile: ruleFile, scope: 'updates', beforeText: '简短汇报即可。', afterText: '汇报带上归属、怎么说和验到哪一步。',
  }, { proposalsDir });
  assert.equal(p1.data.created, true);
  assert.equal(pDup.data.deduplicated, true);

  // 未确认不得应用
  assert.equal(applyProposal({ proposalId: p1.data.proposal.proposalId, userConfirmed: false }, { proposalsDir }).code, 'USER_CONFIRMATION_REQUIRED');

  // X-20 拒绝提案：零改动且再次提交同指纹被抑制不再打扰
  const rej = rejectProposal({ proposalId: p1.data.proposal.proposalId, reason: '不需要' }, { proposalsDir });
  assert.equal(rej.data.targetModified, false);
  assert.equal(fs.readFileSync(ruleFile, 'utf8'), original);
  const retrySuppressed = createProposal({
    targetFile: ruleFile, scope: 'updates', beforeText: '简短汇报即可。', afterText: '汇报带上归属、怎么说和验到哪一步。',
  }, { proposalsDir });
  assert.equal(retrySuppressed.code, 'SUPPRESSED_BY_USER_REJECTION');
  assert.equal(retrySuppressed.data.prompted, false);

  // R2-20 回归退步阻断发布
  const pReg = createProposal({
    targetFile: ruleFile, scope: 'updates', beforeText: '简短汇报即可。', afterText: '强制长报告',
    regressionReport: { regressedCases: 1, details: ['R2-17 查概念也被套模板'] },
  }, { proposalsDir });
  const appReg = applyProposal({ proposalId: pReg.data.proposal.proposalId, userConfirmed: true }, { proposalsDir });
  assert.equal(appReg.ok, false);
  assert.equal(appReg.code, 'REGRESSION_DETECTED');
  assert.equal(fs.readFileSync(ruleFile, 'utf8'), original);

  // X-21 链路④：提案产生后原规则被手改 → 拒绝覆盖并保留用户修改
  const pDrift = createProposal({
    targetFile: ruleFile, scope: 'updates', beforeText: '简短汇报即可。', afterText: '新规则候选A。',
  }, { proposalsDir });
  const userEdited = '# 回复规则\n简短汇报即可。\n用户手改补充说明。\n';
  fs.writeFileSync(ruleFile, userEdited, 'utf8');
  const appDrift = applyProposal({ proposalId: pDrift.data.proposal.proposalId, userConfirmed: true }, { proposalsDir });
  assert.equal(appDrift.ok, false);
  assert.equal(appDrift.code, 'BASELINE_DRIFT_RECOMPARE_REQUIRED');
  assert.equal(appDrift.data.userChangesPreserved, true);
  assert.equal(fs.readFileSync(ruleFile, 'utf8'), userEdited);

  // 正常应用 + 片段回退
  const pOk = createProposal({
    targetFile: ruleFile, scope: 'updates', beforeText: '简短汇报即可。', afterText: '汇报带上归属与步骤。',
  }, { proposalsDir });
  assert.equal(applyProposal({ proposalId: pOk.data.proposal.proposalId, userConfirmed: true }, { proposalsDir }).ok, true);
  assert.match(fs.readFileSync(ruleFile, 'utf8'), /汇报带上归属与步骤/);
  assert.equal(rollbackProposal({ proposalId: pOk.data.proposal.proposalId }, { proposalsDir }).ok, true);
  assert.equal(fs.readFileSync(ruleFile, 'utf8'), userEdited);
});

test('R1-08/R1-32 更新汇报明确区分源码/安装/加载/调用/验收五层', () => {
  const rep = formatUpdateReport({
    hostLoadedStatus: 'unknown',
    items: [{
      name: '查进度快照', owner: 'agy-workflow', before: '需翻日志', after: '一句话优先级概览',
      say: '现在有哪些事等我？', see: '只读分组列表', sourceDone: true, installed: true, loaded: 'unknown', invoked: false, fixtureVerified: true, dialogueVerified: false,
    }],
  });
  assert.equal(rep.data.hostLoadedStatus, 'unknown');
  assert.match(rep.data.reportText, /加载状态未知/);
  assert.match(rep.data.reportText, /仅脚本模拟/);
});

test('R1-31/X-22/X-23 + 链路⑤：无库/无UI回退文字、刷新两次零写入、XSS/外链纯文本隔离', (t) => {
  const dir = makeTmp(t);
  // 链路⑤：无工作库不建目录 + 无 UI 回退 H1 文字
  const absentDb = path.join(dir, 'absent', 'work.sqlite');
  const emptyCC = buildControlCenterSnapshot({ workspace: dir }, { dbPath: absentDb });
  assert.equal(emptyCC.ok, true);
  assert.equal(fs.existsSync(path.join(dir, 'absent')), false);
  const textView = renderControlCenterView(emptyCC, { clientCapabilities: {} });
  assert.equal(textView.mode, 'text');
  assert.equal(textView.uiSupported, false);
  assert.match(textView.text, /暂无任务记录/);
  assert.match(textView.text, /尚未查询/);

  // X-22：存在未推广接力候选与待取回 Codex 结果时刷新两次，业务文件/状态/线程/生成数零变化
  const dbPath = path.join(dir, 'work.sqlite');
  const relayJobsDir = path.join(dir, 'relay-jobs');
  const relayDir = path.join(dir, 'relay-dir');
  fs.mkdirSync(relayJobsDir, { recursive: true });
  fs.mkdirSync(relayDir, { recursive: true });
  const metaPath = path.join(relayJobsDir, 'desk-22.json');
  fs.writeFileSync(metaPath, JSON.stringify({
    schema: 'agy.desktop.job.v2', job_id: 'desk-22', mode: 'auto', status: 'awaiting_user', relay_dir: relayDir,
    units: [{ unit_id: 'u1', attempt: 1, format: 'md', status: 'awaiting_user' }],
  }), 'utf8');

  const xssTitle = '<img src=x onerror=alert(1)> https://evil.example/a.js';
  startTask({
    taskId: 'T-22', workspace: dir, title: xssTitle, state: 'active',
    jobRefs: [
      { backend: 'codex', jobId: 'J-22', state: 'completed' },
      { backend: 'desktop', jobId: 'desk-22', state: 'queued' },
    ],
  }, { dbPath });
  const metaBefore = hash(fs.readFileSync(metaPath));
  const taskBefore = inspectTask({ taskId: 'T-22' }, { dbPath });

  const cc1 = buildControlCenterSnapshot({ workspace: dir }, { dbPath, relayJobsDir, includeGuide: true });
  const cc2 = buildControlCenterSnapshot({ workspace: dir }, { dbPath, relayJobsDir, includeGuide: true });
  assert.equal(cc1.data.writes, 0);
  assert.equal(cc1.data.newThreads, 0);
  assert.equal(cc1.data.generations, 0);
  assert.equal(cc1.data.quotaAutoQueried, false);
  assert.equal(cc2.data.groups.awaitingUser.length, 1);
  assert.equal(hash(fs.readFileSync(metaPath)), metaBefore);
  assert.deepEqual(inspectTask({ taskId: 'T-22' }, { dbPath }), taskBefore);

  // X-23：支持 UI 时生成严格 CSP、零外链、转义纯文本 HTML 卡，且与文字快照同数据来源
  const cardRes = buildControlCenterMcpResource(cc2, { clientCapabilities: { extensions: { 'io.modelcontextprotocol/ui': true } } });
  assert.equal(cardRes.mode, 'card');
  const html = cardRes.contents[0].text;
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /connect-src 'none'/);
  assert.doesNotMatch(html, /<img\s+src=x/i);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /setInterval\(/);
  assert.doesNotMatch(html, /<script[^>]+src=/i);
});

test('联测链路②：同请求断线→只读查原单→显式取回→证据不足→只补失败项后通过', async (t) => {
  const dir = makeTmp(t);
  const wsKey = workspaceKeyFor(dir);
  const dbPath = path.join(dir, 'work.sqlite');
  const bridgeDb = path.join(dir, 'bridge.sqlite');
  const bdb = new DatabaseSync(bridgeDb);
  bdb.exec(`CREATE TABLE jobs (job_id TEXT PRIMARY KEY, account_hash TEXT, workspace_key TEXT, request_id TEXT, bridge_thread_id TEXT, turn_id TEXT, state TEXT, code TEXT, requested_model TEXT, requested_effort TEXT, server_model TEXT, server_effort TEXT, evidence_source TEXT, rerouted_to TEXT, model_verified INTEGER, result_stored INTEGER, result_sha256 TEXT, result_total_chars INTEGER, started_at INTEGER, completed_at INTEGER, updated_at INTEGER)`);
  const digest = hash('final-answer');
  bdb.prepare('INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'J-link2', 'acct-1', wsKey, 'req-link2', 'thr-2', 'trn-2', 'completed', 'OK',
    'gpt-6.3-astra', 'high', 'gpt-6.3-astra', 'high', 'serverReported', null, 1, 1, digest, 20, Date.now(), Date.now(), Date.now()
  );
  bdb.close();

  startTask({ taskId: 'T-link2', workspace: dir, title: '链路2', jobRefs: [{ backend: 'codex', jobId: 'J-link2', state: 'running', accountHash: 'acct-1' }] }, { dbPath });
  const rRead = readCodexBridgeReceipt({ bridgeDbPath: bridgeDb, jobId: 'J-link2', accountHash: 'acct-1', workspaceKey: wsKey });
  assert.equal(rRead.receipt.state, 'completed'); // 不自动 retrieved
  const ret = buildCodexRetrievedReceipt({ jobId: 'J-link2', resultSha256: digest, resultTotalChars: 20, accountHash: 'acct-1' });
  updateTask({ taskId: 'T-link2', jobRefs: [ret.data] }, { dbPath });
  assert.equal(inspectTask({ taskId: 'T-link2' }, { dbPath }).data.task.jobRefs[0].state, 'retrieved');

  // 复核：2 项判据，首次 R2 缺本地证据 -> overall=insufficient -> 只补 R2 -> overall=pass
  fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'b.mjs'), 'export const b = 2;\n', 'utf8');
  saveDesignRef({ designRef: 'D-link2', workspace: dir, criteria: [{ id: 'R1', targetRef: 'a.mjs' }, { id: 'R2', targetRef: 'b.mjs' }] }, { dbPath });
  const ev1 = await recordLocalTestReceipt({ workspace: dir, targetRef: 'a.mjs', designRef: 'D-link2', criterionId: 'R1', reviewCycleId: 'c1', id: 'e1' }, () => 0);
  const v1 = verifyReviewChecks({
    workspace: dir, designRef: 'D-link2', reviewCycleId: 'c1',
    localEvidence: [ev1.evidence],
    checks: [ev1.check, { id: 'R2', verdict: 'pass', evidence: ['self-claimed'] }],
  }, { dbPath });
  assert.equal(v1.data.overall, 'insufficient');
  assert.deepEqual(v1.data.unresolved, ['R2']);

  const ev2 = await recordLocalTestReceipt({ workspace: dir, targetRef: 'b.mjs', designRef: 'D-link2', criterionId: 'R2', reviewCycleId: 'c1', id: 'e2' }, () => 0);
  const v2 = verifyReviewChecks({
    workspace: dir, designRef: 'D-link2', reviewCycleId: 'c1',
    localEvidence: [ev1.evidence, ev2.evidence],
    checks: [ev1.check, ev2.check],
  }, { dbPath });
  assert.equal(v2.data.overall, 'pass');
});

test('联测链路③（模拟边界）：Gemini 等启动→部分到件→缺小问阻拦→未完成整体验收', (t) => {
  const dir = makeTmp(t);
  const jobsDir = path.join(dir, 'jobs');
  const relayDir = path.join(dir, 'relay');
  fs.mkdirSync(path.join(relayDir, 'out'), { recursive: true });
  fs.mkdirSync(jobsDir, { recursive: true });
  const metaPath = path.join(jobsDir, 'desk-l3.json');
  fs.writeFileSync(metaPath, JSON.stringify({
    schema: 'agy.desktop.job.v2', job_id: 'desk-l3', mode: 'auto', status: 'awaiting_user', relay_dir: relayDir,
    units: [
      { unit_id: 'u1', attempt: 1, format: 'md', status: 'awaiting_user' },
      { unit_id: 'u2', attempt: 1, format: 'md', status: 'awaiting_user' },
    ],
  }), 'utf8');

  const s0 = readDesktopRelayReceipt({ jobsDir, jobId: 'desk-l3' });
  assert.equal(s0.receipt.rawStatus, 'awaiting_user');
  assert.equal(s0.receipt.overallReady, false);

  // 模拟第 1 份到件但第 2 份未到
  fs.writeFileSync(path.join(relayDir, 'out', 'u1.md'), '# u1 draft\n', 'utf8');
  const s1 = readDesktopRelayReceipt({ jobsDir, jobId: 'desk-l3' });
  assert.equal(s1.receipt.observingUnits, 1);
  assert.equal(s1.receipt.awaitingUnits, 1);
  assert.equal(s1.receipt.overallReady, false);
  assert.equal(s1.receipt.contentVerified, false);
  assert.equal(s1.receipt.autoFallbackToWeb, false);
});
