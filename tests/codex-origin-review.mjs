import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-origin-review-test-'));
const tmpBridgeDir = path.join(tmpBase, 'bridge');
const tmpWsDir = path.join(tmpBase, 'workspace');
fs.mkdirSync(tmpBridgeDir, { recursive: true });
fs.mkdirSync(tmpWsDir, { recursive: true });
process.env.AGY_CODEX_BRIDGE_DIR = tmpBridgeDir;
process.env.AGY_CODEX_HOST_ID = 'host-test-01';

const {
  closeStore,
  openStore,
  upsertReviewBinding,
  updateReviewBinding,
  getReviewBindingById,
  createTopic,
  getJob,
  updateJob,
} = await import('../plugins/tandem-codex/scripts/bridge/store.mjs');
const {
  listRecentPersonalThreads,
  matchPersonalThreadByTitle,
  normalizeMatchTitle,
  createAndVerifyPersonalThread,
  selectFromPickerSnapshot,
  cancelPickerSnapshot,
  verifyPersonalTargetThread,
} = await import('../plugins/tandem-codex/scripts/bridge/review-picker.mjs');
const {
  buildBoundReviewPrompt,
  cancelBoundReviewJob,
  matchTurnByClientMessageId,
  pollBoundReviewOnce,
  submitBoundReview,
} = await import('../plugins/tandem-codex/scripts/bridge/review-queue.mjs');
const { decideRoute } = await import('../plugins/tandem-codex/scripts/bridge/routing.mjs');
const { canonicalizeWorkspace } = await import('../plugins/tandem-codex/scripts/bridge/evidence.mjs');
const { executeCodexBridgeTool } = await import('../plugins/tandem-codex/scripts/bridge/tools.mjs');
const { CODES } = await import('../plugins/tandem-codex/scripts/bridge/errors.mjs');

function makeFakeQueueClient(initialThreads = []) {
  const calls = [];
  const threads = new Map(initialThreads.map((t) => [t.id, structuredClone(t)]));
  const queues = new Map();
  let nextSubId = 1;
  let forceQueueAddError = null;
  let forceMissingReceipt = false;

  const client = {
    calls,
    threads,
    queues,
    setForceQueueAddError(err) { forceQueueAddError = err; },
    setForceMissingReceipt(v) { forceMissingReceipt = v; },
    async call(method, params = {}) {
      calls.push({ method, params: structuredClone(params) });
      if (method === 'thread/list') {
        return { data: [...threads.values()], nextCursor: null };
      }
      if (method === 'thread/read') {
        const th = threads.get(params.threadId);
        if (!th) throw new Error('thread not found');
        return { thread: structuredClone(th) };
      }
      if (method === 'thread/queue/list') {
        return { data: structuredClone(queues.get(params.threadId) || []), nextCursor: null };
      }
      if (method === 'thread/queue/add') {
        if (forceQueueAddError) throw forceQueueAddError;
        const arr = queues.get(params.threadId) || [];
        const item = {
          id: `qsub-${nextSubId++}`,
          clientUserMessageId: params.clientUserMessageId,
          input: params.input,
        };
        arr.push(item);
        queues.set(params.threadId, arr);
        if (forceMissingReceipt) return {};
        return { queuedSubmission: structuredClone(item) };
      }
      if (method === 'thread/queue/delete') {
        const arr = queues.get(params.threadId) || [];
        const idx = arr.findIndex((x) => x.id === params.queuedSubmissionId);
        if (idx >= 0) {
          arr.splice(idx, 1);
          queues.set(params.threadId, arr);
          return { deleted: true };
        }
        return { deleted: false };
      }
      if (method === 'thread/turns/list') {
        const th = threads.get(params.threadId);
        return { data: structuredClone(th?.turns || []), nextCursor: null };
      }
      throw new Error(`unexpected method: ${method}`);
    },
  };
  return client;
}

test.after(() => {
  closeStore();
  try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
});

test('1. 无 ID 最近对话选择器：过滤桥接线程、稳定排序、分页搜索、同名短尾号', async () => {
  const db = openStore();
  const ws = canonicalizeWorkspace(tmpWsDir);
  createTopic(db, {
    accountHash: 'acct-1',
    workspaceKey: ws.workspaceKey,
    bridgeThreadId: 'th-bridge-db',
    owner: 'bridge',
  });
  const now = Math.floor(Date.now() / 1000);
  const client = makeFakeQueueClient([
    { id: 'th-bridge-db', name: '普通名字但库里是桥接', cwd: 'E:\\Codex', recencyAt: now, source: 'vscode', archived: false },
    { id: 'th-bridge-prefix', name: '[AGY·盲审] Codex · 原型', cwd: 'E:\\Codex', recencyAt: now, source: 'vscode', archived: false },
    { id: 'th-bridge-scratch', name: 'Scratch', cwd: path.join(tmpBridgeDir, 'scratch-cwd'), recencyAt: now, source: 'vscode', archived: false },
    { id: 'th-p1', name: '本地画图界面设计', cwd: 'E:\\Codex', recencyAt: now - 300, source: 'vscode', archived: false },
    { id: 'th-p2', name: '生图模型选型', cwd: 'E:\\Codex', recencyAt: now - 600, source: 'vscode', archived: false },
    { id: 'th-p3', name: '生图模型选型', cwd: 'E:\\Codex', recencyAt: now - 600, source: 'vscode', archived: false },
    { id: 'th-p4', name: '较早对话', cwd: 'E:\\agy', recencyAt: now - 3600, source: 'vscode', archived: false },
  ]);

  const page1 = await listRecentPersonalThreads({
    client, db, accountHash: 'acct-1', hostId: 'host-test-01',
    agySessionKey: 'agy-sess-1', workspaceKey: ws.workspaceKey, page: 1, pageSize: 3,
  });
  assert.equal(page1.totalCount, 4);
  assert.equal(page1.hasNext, true);
  assert.equal(page1.items.length, 3);
  assert.equal(page1.items[0].title, '本地画图界面设计');
  // 同一时间稳定按 id 升序
  assert.equal(page1.items[1].threadShort, 'th-p2');
  assert.equal(page1.items[2].threadShort, 'th-p3');
  assert.match(page1.promptText, /#th-p2/);
  assert.match(page1.promptText, /#th-p3/);

  // 确认未逐条调用 thread/read 拉正文
  assert.equal(client.calls.filter((c) => c.method === 'thread/read').length, 0);

  // 搜索与翻页
  const searched = await listRecentPersonalThreads({
    client, db, accountHash: 'acct-1', hostId: 'host-test-01',
    agySessionKey: 'agy-sess-1', workspaceKey: ws.workspaceKey, query: '画图',
  });
  assert.equal(searched.totalCount, 1);
  assert.equal(searched.items[0].title, '本地画图界面设计');
});

test('2. 快照防错选：列表重排仍命中刚才第 2 项；跨会话/过期/重复/取消均拦截', async () => {
  const db = openStore();
  const ws = canonicalizeWorkspace(tmpWsDir);
  const now = Math.floor(Date.now() / 1000);
  const client = makeFakeQueueClient([
    { id: 'th-a', name: '第一条', cwd: 'E:\\Codex', recencyAt: now - 10, source: 'vscode', archived: false },
    { id: 'th-b', name: '第二条', cwd: 'E:\\Codex', recencyAt: now - 20, source: 'vscode', archived: false },
  ]);

  const snap = await listRecentPersonalThreads({
    client, db, accountHash: 'acct-1', hostId: 'host-test-01',
    agySessionKey: 'agy-sess-2', workspaceKey: ws.workspaceKey, menuVersion: 1,
  });
  // 模拟列出菜单后收到新消息导致顺序重排
  client.threads.set('th-c', { id: 'th-c', name: '最新插队', cwd: 'E:\\Codex', recencyAt: now, source: 'vscode', archived: false });

  // 跨会话消费被拒绝
  assert.throws(
    () => selectFromPickerSnapshot({
      db, pickerId: snap.pickerId, menuVersion: 1, choice: 2,
      accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'other-sess',
    }),
    (e) => e.code === CODES.PICKER_INVALID_CHOICE
  );

  // 正确会话选 "2" -> 仍命中快照里的 th-b，不受 th-c 插队影响
  const res = selectFromPickerSnapshot({
    db, pickerId: snap.pickerId, menuVersion: 1, choice: 2,
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-sess-2',
  });
  assert.equal(res.picked.threadId, 'th-b');

  // 单次消费：再次回复 "2" 被拒绝
  assert.throws(
    () => selectFromPickerSnapshot({
      db, pickerId: snap.pickerId, menuVersion: 1, choice: 2,
      accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-sess-2',
    }),
    (e) => e.code === CODES.PICKER_EXPIRED
  );

  // 取消菜单与过期菜单
  const snap2 = await listRecentPersonalThreads({
    client, db, accountHash: 'acct-1', hostId: 'host-test-01',
    agySessionKey: 'agy-sess-2', workspaceKey: ws.workspaceKey, menuVersion: 2,
  });
  cancelPickerSnapshot({
    db, pickerId: snap2.pickerId, accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-sess-2',
  });
  assert.throws(
    () => selectFromPickerSnapshot({
      db, pickerId: snap2.pickerId, menuVersion: 2, choice: 1,
      accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-sess-2',
    }),
    (e) => e.code === CODES.PICKER_EXPIRED
  );

  const snap3 = await listRecentPersonalThreads({
    client, db, accountHash: 'acct-1', hostId: 'host-test-01',
    agySessionKey: 'agy-sess-2', workspaceKey: ws.workspaceKey, menuVersion: 3,
  });
  assert.throws(
    () => selectFromPickerSnapshot({
      db, pickerId: snap3.pickerId, menuVersion: 3, choice: 1,
      accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-sess-2',
      nowMs: Date.now() + 20 * 60 * 1000,
    }),
    (e) => e.code === CODES.PICKER_EXPIRED
  );
});

test('3. 路由守卫：已绑定会话拦截擅自 blindReview；明确隔离不污染绑定', () => {
  const db = openStore();
  const ws = canonicalizeWorkspace(tmpWsDir);
  const binding = upsertReviewBinding(db, {
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-proto',
    sourceWorkspaceKey: ws.workspaceKey, topicKey: 'local-draw/mobile-prototype',
    targetThreadId: 'th-origin-design', displayTitle: '本地画图 · 移动原型',
  });

  // 复现根因：模型擅自把普通审核改成 blindReview + new（无 explicitIsolation）
  assert.throws(
    () => decideRoute({
      db, accountHash: 'acct-1', hostId: 'host-test-01', workspaceKey: ws.workspaceKey,
      sessionKey: 'agy-proto', intent: 'blindReview', route: 'new',
    }),
    (e) => e.code === CODES.REVIEW_BINDING_REQUIRED
  );

  // 普通审核 auto 命中原设计对话绑定
  const autoRoute = decideRoute({
    db, accountHash: 'acct-1', hostId: 'host-test-01', workspaceKey: ws.workspaceKey,
    sessionKey: 'agy-proto', intent: 'followup', route: 'auto', reviewMode: 'verify',
  });
  assert.equal(autoRoute.route, 'boundReview');
  assert.equal(autoRoute.bindingId, binding.binding_id);
  assert.equal(autoRoute.targetThreadId, 'th-origin-design');

  // 明确要求独立盲审：放行新建且不改变原绑定
  const blindRoute = decideRoute({
    db, accountHash: 'acct-1', hostId: 'host-test-01', workspaceKey: ws.workspaceKey,
    sessionKey: 'agy-proto', intent: 'blindReview', route: 'new', explicitIsolation: true,
  });
  assert.equal(blindRoute.route, 'new');
  assert.equal(getReviewBindingById(db, binding.binding_id).status, 'active');

  // 另一个会话不自动继承绑定
  const otherRoute = decideRoute({
    db, accountHash: 'acct-1', hostId: 'host-test-01', workspaceKey: ws.workspaceKey,
    sessionKey: 'agy-other', intent: 'design', route: 'auto',
  });
  assert.equal(otherRoute.route, 'new');
});

test('4. 单次投递、幂等、并发串行保护、delivery_unknown 禁重投', async () => {
  const db = openStore();
  const ws = canonicalizeWorkspace(tmpWsDir);
  const binding = upsertReviewBinding(db, {
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-send',
    sourceWorkspaceKey: ws.workspaceKey, topicKey: 'proto-send',
    targetThreadId: 'th-send-1', displayTitle: '原型回审',
  });
  const client = makeFakeQueueClient([
    { id: 'th-send-1', name: '原设计', cwd: 'E:\\Codex', source: 'vscode', archived: false, turns: [] },
  ]);

  const r1 = await submitBoundReview({
    requestId: 'req-uuid-1', workspace: ws.realPath, binding, intent: 'followup',
    handoff: { goal: '验收 v1', facts: ['已跑测试'] },
    sessionKey: 'agy-send', accountHash: 'acct-1', hostId: 'host-test-01', client,
  });
  assert.equal(r1.code, CODES.ACCEPTED);
  assert.equal(r1.data.deliveryState, 'delivered_queued');

  // 相同 requestId 重试 -> 幂等去重，不再调 thread/queue/add
  const addCallsBefore = client.calls.filter((c) => c.method === 'thread/queue/add').length;
  const r1Dup = await submitBoundReview({
    requestId: 'req-uuid-1', workspace: ws.realPath, binding, intent: 'followup',
    handoff: { goal: '验收 v1', facts: ['已跑测试'] },
    sessionKey: 'agy-send', accountHash: 'acct-1', hostId: 'host-test-01', client,
  });
  assert.equal(r1Dup.deduplicated, true);
  assert.equal(client.calls.filter((c) => c.method === 'thread/queue/add').length, addCallsBefore);

  // 另一新请求在上一单未完成时被串行保护拦截
  await assert.rejects(
    () => submitBoundReview({
      requestId: 'req-uuid-2', workspace: ws.realPath, binding, intent: 'followup',
      handoff: { goal: '验收 v2' },
      sessionKey: 'agy-send', accountHash: 'acct-1', hostId: 'host-test-01', client,
    }),
    (e) => e.code === CODES.THREAD_BUSY
  );

  // 安全取消排队中的消息 -> 调 thread/queue/delete，不调 turn/interrupt
  const cancelled = await cancelBoundReviewJob({ jobId: r1.data.jobId, accountHash: 'acct-1', client });
  assert.equal(cancelled.deliveryState, 'cancelled');
  assert.equal(client.calls.some((c) => c.method === 'thread/queue/delete'), true);
  assert.equal(client.calls.some((c) => c.method === 'turn/interrupt'), false);

  // 投递缺回执且查不到 -> delivery_unknown（禁重投）
  client.setForceMissingReceipt(false);
  client.setForceQueueAddError(new Error('network timeout'));
  const rUnknown = await submitBoundReview({
    requestId: 'req-uuid-3', workspace: ws.realPath, binding, intent: 'followup',
    handoff: { goal: '超时测试' },
    sessionKey: 'agy-send', accountHash: 'acct-1', hostId: 'host-test-01', client,
  });
  assert.equal(rUnknown.code, CODES.DELIVERY_UNKNOWN);
  assert.equal(rUnknown.data.state, 'delivery_unknown');
  assert.equal(client.calls.filter((c) => c.method === 'thread/queue/add' && c.params.clientUserMessageId === 'req-uuid-3').length, 1);

  // 确认全程未调用 thread/start / thread/fork / thread/resume
  for (const m of ['thread/start', 'thread/fork', 'thread/resume', 'turn/interrupt']) {
    assert.equal(client.calls.some((c) => c.method === m), false, `should not call ${m}`);
  }
});

test('5. 精确回执与防混入：按 clientId 定位轮次；混入用户发言立即阻断回传', async () => {
  const turns = [
    {
      id: 'turn-other',
      status: 'completed',
      items: [
        { type: 'userMessage', id: 'u-other', clientId: 'user-personal-msg' },
        { type: 'agentMessage', id: 'a-other', phase: 'final_answer', text: '个人隐私回答' },
      ],
    },
    {
      id: 'turn-review',
      status: 'completed',
      items: [
        { type: 'userMessage', id: 'u-rev', clientId: 'req-exact-1' },
        { type: 'agentMessage', id: 'a-comm', phase: 'commentary', text: '中间进度' },
        { type: 'agentMessage', id: 'a-final', phase: 'final_answer', text: '建议交付：无阻断项' },
      ],
    },
  ];
  const hit = matchTurnByClientMessageId(turns, 'req-exact-1', 'th-1');
  assert.equal(hit.status, 'completed');
  assert.equal(hit.text, '建议交付：无阻断项');
  assert.equal(hit.turnId, 'turn-review');

  // 混入用户其他发言 -> mixed_user_turn
  const mixedTurns = [
    {
      id: 'turn-mixed',
      status: 'completed',
      items: [
        { type: 'userMessage', id: 'u-1', clientId: 'req-mixed-1' },
        { type: 'userMessage', id: 'u-2', clientId: 'personal-msg-mid-turn' },
        { type: 'agentMessage', id: 'a-1', phase: 'final_answer', text: '混合回复' },
      ],
    },
  ];
  const mixedHit = matchTurnByClientMessageId(mixedTurns, 'req-mixed-1', 'th-1');
  assert.equal(mixedHit.status, 'mixed_user_turn');

  // 端到端 pollBoundReviewOnce 写入 mixed_turn_detected 且不回传正文
  const db = openStore();
  const ws = canonicalizeWorkspace(tmpWsDir);
  const binding = upsertReviewBinding(db, {
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-mix',
    sourceWorkspaceKey: ws.workspaceKey, topicKey: 'mix-test',
    targetThreadId: 'th-mix', displayTitle: '混入测试',
  });
  const client = makeFakeQueueClient([
    { id: 'th-mix', name: '混入测试', cwd: 'E:\\Codex', source: 'vscode', archived: false, turns: mixedTurns },
  ]);
  const sub = await submitBoundReview({
    requestId: 'req-mixed-1', workspace: ws.realPath, binding, intent: 'followup',
    handoff: { goal: '检查混入保护' },
    sessionKey: 'agy-mix', accountHash: 'acct-1', hostId: 'host-test-01', client,
  });
  // 模拟队列已被桌面端取走进入 mixed turn
  client.queues.set('th-mix', []);
  const polled = await pollBoundReviewOnce({ jobId: sub.data.jobId, accountHash: 'acct-1', client });
  assert.equal(polled.code, CODES.MIXED_USER_TURN);
  assert.equal(polled.mixedTurnDetected, true);
  assert.equal(polled.result, null);
});

test('6. 解绑/暂停/开关/材料不足提示 & 公共源码无硬编码目标 ID', async () => {
  const db = openStore();
  const ws = canonicalizeWorkspace(tmpWsDir);
  const b1 = upsertReviewBinding(db, {
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-life',
    sourceWorkspaceKey: ws.workspaceKey, topicKey: 'life',
    targetThreadId: 'th-old', displayTitle: '旧目标',
  });
  updateReviewBinding(db, b1.binding_id, { status: 'paused' });
  const client = makeFakeQueueClient([]);
  await assert.rejects(
    () => submitBoundReview({
      requestId: 'req-paused', workspace: ws.realPath, binding: getReviewBindingById(db, b1.binding_id),
      intent: 'followup', handoff: { goal: '暂停测试' },
      sessionKey: 'agy-life', accountHash: 'acct-1', hostId: 'host-test-01', client,
    }),
    (e) => e.code === CODES.REVIEW_PAUSED
  );

  // 换绑递增 revision，旧绑定置 revoked
  const b2 = upsertReviewBinding(db, {
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-life',
    sourceWorkspaceKey: ws.workspaceKey, topicKey: 'life',
    targetThreadId: 'th-new', displayTitle: '新目标',
  });
  assert.equal(getReviewBindingById(db, b1.binding_id).status, 'revoked');
  assert.equal(b2.revision, 2);

  // 运行中取消绝不调用 turn/interrupt
  const runningJob = updateJob(db, (() => {
    const jid = 'job-run-test';
    db.prepare(`
      INSERT INTO jobs (job_id, account_hash, workspace_key, request_id, payload_hash, intent, route, client_user_message_id, state, target_thread_id, created_at, updated_at)
      VALUES (?, 'acct-1', ?, 'req-run-1', 'h', 'followup', 'boundReview', 'req-run-1', 'running', 'th-new', ?, ?)
    `).run(jid, ws.workspaceKey, Date.now(), Date.now());
    return jid;
  })(), {});
  const cRun = await cancelBoundReviewJob({ jobId: runningJob.job_id, accountHash: 'acct-1', client });
  assert.equal(cRun.state, 'interrupted');
  assert.equal(client.calls.some((c) => c.method === 'turn/interrupt'), false);

  // 真实 0.177.4 回归：远端 turn 瞬态报告 interrupted 后恢复 completed，只读 result 须能补取最终结论
  const transBinding = upsertReviewBinding(db, {
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-trans',
    sourceWorkspaceKey: ws.workspaceKey, topicKey: 'trans',
    targetThreadId: 'th-trans', displayTitle: '瞬态恢复',
  });
  const transClient = makeFakeQueueClient([
    {
      id: 'th-trans', name: '瞬态恢复', cwd: 'E:\\Codex', source: 'vscode', archived: false,
      turns: [{
        id: 't-trans-1', status: 'interrupted',
        items: [{ type: 'userMessage', id: 'u-t1', clientId: 'req-trans-1' }],
      }],
    },
  ]);
  const tSub = await submitBoundReview({
    requestId: 'req-trans-1', workspace: ws.realPath, binding: transBinding, intent: 'followup',
    handoff: { goal: '瞬态测试' }, sessionKey: 'agy-trans', accountHash: 'acct-1', hostId: 'host-test-01', client: transClient,
  });
  transClient.queues.set('th-trans', []);
  const p1 = await pollBoundReviewOnce({ jobId: tSub.data.jobId, accountHash: 'acct-1', client: transClient });
  assert.equal(p1.state, 'interrupted');
  assert.equal(p1.phase, 'origin_turn_interrupted');
  transClient.threads.get('th-trans').turns = [{
    id: 't-trans-1', status: 'completed',
    items: [
      { type: 'userMessage', id: 'u-t1', clientId: 'req-trans-1' },
      { type: 'agentMessage', id: 'a-t1', phase: 'final_answer', text: '补取成功' },
    ],
  }];
  const p2 = await pollBoundReviewOnce({ jobId: tSub.data.jobId, accountHash: 'acct-1', client: transClient });
  assert.equal(p2.state, 'completed');
  assert.equal(p2.deliveryState, 'returned');
  assert.equal(p2.result.text, '补取成功');

  // 证据不足提示
  const promptNoFiles = buildBoundReviewPrompt({
    displayTitle: '测试', roundLabel: 'R1', sanitized: { goal: '视觉核对' }, targetCanReadFiles: false,
  });
  assert.match(promptNoFiles, /未附带内容请标为未验证/);

  // 开关关闭阻断
  process.env.AGY_CODEX_BOUND_REVIEW = '0';
  try {
    await assert.rejects(
      () => submitBoundReview({
        requestId: 'req-off', workspace: ws.realPath, binding: b2,
        intent: 'followup', handoff: { goal: '关开关' },
        sessionKey: 'agy-life', accountHash: 'acct-1', hostId: 'host-test-01', client,
      }),
      (e) => e.code === CODES.QUEUE_UNSUPPORTED
    );
  } finally {
    delete process.env.AGY_CODEX_BOUND_REVIEW;
  }

  // 归档目标拒绝绑定
  client.threads.set('th-arch', { id: 'th-arch', name: '归档', cwd: 'E:\\Codex', archived: true, modelProvider: 'openai' });
  await assert.rejects(
    () => verifyPersonalTargetThread(client, 'th-arch'),
    (e) => e.code === CODES.TARGET_UNAVAILABLE
  );

  // 公共插件源码不含特定历史会话 ID（以单向 SHA-256 指纹比对，避免在测试文件中明文存放真实 UUID）
  const forbiddenIdHashes = new Set([
    '4ae9fc3229475ff64a8b9677cda115f331a8e01cb4a40f5a605bbb712e17685a',
    '584207eb1c86a0bf8c42185630ad043277a51f09dd01c8f428186ae06812ea70',
    '0472b894faafaaab78a5c5ef79e68ae8abab13db8e98cfd0385a1effcf3a82ef',
  ]);
  const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
  const bridgeDir = path.resolve('plugins/tandem-codex');
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (/\.(mjs|js|json|md)$/i.test(ent.name)) {
        const text = fs.readFileSync(full, 'utf8');
        const matches = text.match(uuidRe) || [];
        for (const m of matches) {
          const digest = crypto.createHash('sha256').update(m.toLowerCase()).digest('hex');
          assert.equal(forbiddenIdHashes.has(digest), false, `hardcoded session ID found in ${full}`);
        }
      }
    }
  }
  walk(bridgeDir);
});

test('7. 会话身份稳定性：拒绝缺失、sess_* 临时值、跨会话 _meta 冲突与跨会话 bindingId/jobId', async () => {
  const savedEnv = process.env.ANTIGRAVITY_CONVERSATION_ID;
  delete process.env.ANTIGRAVITY_CONVERSATION_ID;
  try {
    const rMissCollab = await executeCodexBridgeTool('codex_collab', {
      action: 'status',
      workspace: tmpWsDir,
    });
    assert.equal(rMissCollab.ok, false);
    assert.equal(rMissCollab.code, CODES.SESSION_IDENTITY_MISSING);

    const rEphem = await executeCodexBridgeTool('codex_collab', {
      action: 'status',
      workspace: tmpWsDir,
      agySessionKey: 'sess_AbC12345',
    });
    assert.equal(rEphem.ok, false);
    assert.equal(rEphem.code, CODES.SESSION_IDENTITY_MISSING);

    const rMismatch = await executeCodexBridgeTool('codex_collab', {
      action: 'status',
      workspace: tmpWsDir,
      agySessionKey: '11111111-1111-4111-8111-111111111111',
    }, { hostMeta: { conversationId: '22222222-2222-4222-8222-222222222222' } });
    assert.equal(rMismatch.ok, false);
    assert.equal(rMismatch.code, CODES.SESSION_IDENTITY_MISMATCH);

    const stMiss = await executeCodexBridgeTool('codex_status', { scope: 'local' });
    assert.equal(stMiss.ok, true);
    assert.equal(stMiss.data.sessionIdentity.present, false);
    const stMeta = await executeCodexBridgeTool('codex_status', { scope: 'local' }, {
      hostMeta: { conversationId: '33333333-3333-4333-8333-333333333333' },
    });
    assert.equal(stMeta.data.sessionIdentity.present, true);
    assert.equal(stMeta.data.sessionIdentity.source, 'host_meta');

    const db = openStore();
    const ws = canonicalizeWorkspace(tmpWsDir);
    const bA = upsertReviewBinding(db, {
      accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'conv-owner-A',
      sourceWorkspaceKey: ws.workspaceKey, topicKey: 'default',
      targetThreadId: 'th-owner-A', displayTitle: 'A 的目标',
    });
    assert.throws(
      () => decideRoute({
        db, accountHash: 'acct-1', hostId: 'host-test-01', workspaceKey: ws.workspaceKey,
        sessionKey: 'conv-other-B', intent: 'followup', route: 'boundReview', bindingId: bA.binding_id,
      }),
      (e) => e.code === CODES.SESSION_IDENTITY_MISMATCH
    );
  } finally {
    if (savedEnv !== undefined) process.env.ANTIGRAVITY_CONVERSATION_ID = savedEnv;
  }
});

test('8. 标题规范化与唯一性判定：全半角/大小写/多空格、跨页重名、部分匹配、零命中、不完整搜索、查询失败', async () => {
  assert.equal(normalizeMatchTitle('  本地画图　V2.0  '), normalizeMatchTitle('本地画图 v2.0'));
  assert.notEqual(normalizeMatchTitle('本地画图 v2.0'), normalizeMatchTitle('本地画图 v2.1'));

  const db = openStore();
  const ws = canonicalizeWorkspace(tmpWsDir);
  const now = Math.floor(Date.now() / 1000);

  let failList = false;
  let forceTruncated = false;
  const dataset = [
    { id: 'th-exact-1', name: '测试设计甲', cwd: 'E:\\ProjA', recencyAt: now - 10, source: 'vscode', archived: false },
    { id: 'th-exact-2', name: '  测试设计甲 ', cwd: 'E:\\ProjB', recencyAt: now - 500, source: 'vscode', archived: false },
    { id: 'th-uniq', name: '本地画图  Design v2.0', cwd: 'E:\\Draw', recencyAt: now - 100, source: 'vscode', archived: false },
    { id: 'th-partial-only', name: '本地画图设计备忘', cwd: 'E:\\Draw', recencyAt: now - 200, source: 'vscode', archived: false },
    { id: 'th-dir-only', name: '无关标题', cwd: 'E:\\特殊目录关键词', recencyAt: now - 300, source: 'vscode', archived: false },
    { id: 'th-subagent', name: '唯一子代理', cwd: 'E:\\ProjA', recencyAt: now - 5, source: 'subAgentReview', archived: false },
  ];
  const fakePaged = {
    async call(method, params = {}) {
      if (method === 'thread/list') {
        if (failList) throw new Error('rpc list failed');
        const idx = params.cursor ? Number(params.cursor) : 0;
        const pageRows = params.searchTerm
          ? dataset.filter((t) => normalizeMatchTitle(t.name).includes(normalizeMatchTitle(params.searchTerm)))
          : dataset.slice(idx, idx + 2);
        if (params.searchTerm) {
          return { data: pageRows, nextCursor: forceTruncated ? 'more' : null };
        }
        const next = idx + 2 < dataset.length ? String(idx + 2) : null;
        return { data: pageRows, nextCursor: next };
      }
      throw new Error(`unexpected ${method}`);
    },
  };

  const uniq = await matchPersonalThreadByTitle({
    client: fakePaged, db, queryTitle: '本地画图　design V2.0',
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-m1', workspaceKey: ws.workspaceKey,
  });
  assert.equal(uniq.status, 'unique_exact');
  assert.equal(uniq.match.threadId, 'th-uniq');

  const dup = await matchPersonalThreadByTitle({
    client: fakePaged, db, queryTitle: '测试设计甲',
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-m1', workspaceKey: ws.workspaceKey,
  });
  assert.equal(dup.status, 'ambiguous_exact');
  assert.equal(dup.code, CODES.TITLE_AMBIGUOUS);
  assert.equal(dup.menu.items.length, 2);
  assert.match(dup.menu.promptText, /4\s+新开 Codex 对话并绑定/);
  assert.match(dup.menu.promptText, /#xact-1/);
  assert.match(dup.menu.promptText, /#xact-2/);

  forceTruncated = true;
  const incomp = await matchPersonalThreadByTitle({
    client: fakePaged, db, queryTitle: '本地画图 Design v2.0',
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-m1', workspaceKey: ws.workspaceKey, maxPages: 1,
  });
  forceTruncated = false;
  assert.equal(incomp.status, 'search_incomplete');
  assert.equal(incomp.code, CODES.SEARCH_INCOMPLETE);

  const partial = await matchPersonalThreadByTitle({
    client: fakePaged, db, queryTitle: '设计备忘',
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-m1', workspaceKey: ws.workspaceKey,
  });
  assert.equal(partial.status, 'partial_only');
  assert.equal(partial.menu.items.length, 1);
  assert.equal(partial.menu.newOptionNumber, 4);

  const dirOnly = await matchPersonalThreadByTitle({
    client: fakePaged, db, queryTitle: '特殊目录关键词',
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-m1', workspaceKey: ws.workspaceKey,
  });
  assert.equal(dirOnly.status, 'not_found');
  assert.equal(dirOnly.code, CODES.TITLE_NOT_FOUND);
  assert.equal(dirOnly.menu.newOptionNumber, 4);

  const subFiltered = await matchPersonalThreadByTitle({
    client: fakePaged, db, queryTitle: '唯一子代理',
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-m1', workspaceKey: ws.workspaceKey,
  });
  assert.equal(subFiltered.status, 'not_found');

  failList = true;
  await assert.rejects(
    () => matchPersonalThreadByTitle({
      client: fakePaged, db, queryTitle: '测试设计甲',
      accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-m1', workspaceKey: ws.workspaceKey,
    }),
    (e) => e.code === CODES.QUERY_FAILED
  );
});

test('9. 固定选项 4 新建（0/1/2 条候选也不改编号）+ 待办恢复 + 翻页失效', async () => {
  const db = openStore();
  const ws = canonicalizeWorkspace(tmpWsDir);
  const now = Math.floor(Date.now() / 1000);

  const emptyClient = makeFakeQueueClient([]);
  const m0 = await listRecentPersonalThreads({
    client: emptyClient, db, accountHash: 'acct-1', hostId: 'host-test-01',
    agySessionKey: 'agy-opt4-0', workspaceKey: ws.workspaceKey,
    pendingReview: { requestId: 'req-p0', taskKind: 'plan', handoff: { goal: '出方案' } },
  });
  assert.equal(m0.items.length, 0);
  assert.equal(m0.newOptionNumber, 4);
  assert.match(m0.promptText, /4\s+新开 Codex 对话并绑定/);
  const sel0 = selectFromPickerSnapshot({
    db, pickerId: m0.pickerId, menuVersion: m0.menuVersion, choice: 4,
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-opt4-0',
  });
  assert.equal(sel0.action, 'create_new');
  assert.equal(sel0.pendingReview.requestId, 'req-p0');

  const twoClient = makeFakeQueueClient([
    { id: 'th-1', name: '甲', cwd: 'E:\\P', recencyAt: now - 10, source: 'vscode', archived: false },
    { id: 'th-2', name: '乙', cwd: 'E:\\P', recencyAt: now - 20, source: 'vscode', archived: false },
  ]);
  const m2 = await listRecentPersonalThreads({
    client: twoClient, db, accountHash: 'acct-1', hostId: 'host-test-01',
    agySessionKey: 'agy-opt4-2', workspaceKey: ws.workspaceKey,
  });
  assert.equal(m2.items.length, 2);
  assert.throws(
    () => selectFromPickerSnapshot({
      db, pickerId: m2.pickerId, menuVersion: m2.menuVersion, choice: 3,
      accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-opt4-2',
    }),
    (e) => e.code === CODES.PICKER_INVALID_CHOICE
  );
  const m2Next = await listRecentPersonalThreads({
    client: twoClient, db, accountHash: 'acct-1', hostId: 'host-test-01',
    agySessionKey: 'agy-opt4-2', workspaceKey: ws.workspaceKey, menuVersion: 2,
  });
  assert.throws(
    () => selectFromPickerSnapshot({
      db, pickerId: m2.pickerId, menuVersion: 1, choice: 1,
      accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-opt4-2',
    }),
    (e) => e.code === CODES.PICKER_EXPIRED
  );
  const selNew = selectFromPickerSnapshot({
    db, pickerId: m2Next.pickerId, menuVersion: 2, choice: 4,
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-opt4-2',
  });
  assert.equal(selNew.action, 'create_new');
});

test('10. 服务端强制路由：已绑定拦截 fork/new/sourceRef/旧 topic；出方案不套审核模板；越界范围与过期修订号拦截', async () => {
  const db = openStore();
  const ws = canonicalizeWorkspace(tmpWsDir);
  const b = upsertReviewBinding(db, {
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-guard-r2',
    sourceWorkspaceKey: ws.workspaceKey, topicKey: 'default',
    targetThreadId: 'th-design-a', displayTitle: '测试设计甲',
    allowedArtifactRoots: [tmpWsDir],
  });

  const forced = decideRoute({
    db, accountHash: 'acct-1', hostId: 'host-test-01', workspaceKey: 'different-workspace-key',
    sessionKey: 'agy-guard-r2', intent: 'design', route: 'fork',
    sourceRef: 'cand_fake', topicId: 'some-other-topic', replyToJobId: 'job_old',
  });
  assert.equal(forced.route, 'boundReview');
  assert.equal(forced.bindingId, b.binding_id);
  assert.equal(forced.targetThreadId, 'th-design-a');

  const planPrompt = buildBoundReviewPrompt({
    displayTitle: '测试设计甲', roundLabel: 'R1', taskKind: 'plan',
    sanitized: { goal: '出下一阶段安排', constraints: ['先保稳定性'], facts: ['R1 已通过'] },
  });
  assert.match(planPrompt, /实施计划/);
  assert.match(planPrompt, /验收条件/);
  assert.doesNotMatch(planPrompt, /是否建议交付/);

  const client = makeFakeQueueClient([
    { id: 'th-design-a', name: '测试设计甲', cwd: tmpWsDir, source: 'vscode', archived: false, turns: [] },
  ]);
  await assert.rejects(
    () => submitBoundReview({
      requestId: 'req-scope-1', workspace: ws.realPath, binding: b, intent: 'followup',
      handoff: { goal: '检查越界材料' }, sessionKey: 'agy-guard-r2',
      accountHash: 'acct-1', hostId: 'host-test-01',
      materialRefs: [path.join(path.dirname(tmpWsDir), 'outside-secret.md')],
      client,
    }),
    (e) => e.code === CODES.SCOPE_EXPAND_CONFIRMATION_REQUIRED
  );

  upsertReviewBinding(db, {
    accountHash: 'acct-1', hostId: 'host-test-01', agySessionKey: 'agy-guard-r2',
    sourceWorkspaceKey: ws.workspaceKey, topicKey: 'default',
    targetThreadId: 'th-design-b', displayTitle: '测试设计乙',
  });
  await assert.rejects(
    () => submitBoundReview({
      requestId: 'req-stale-1', workspace: ws.realPath, binding: b, intent: 'followup',
      handoff: { goal: '发往已失效旧绑定' }, sessionKey: 'agy-guard-r2',
      accountHash: 'acct-1', hostId: 'host-test-01', client,
    }),
    (e) => e.code === CODES.BINDING_STALE
  );
});

test('11. 显式新建个人对话：无 [AGY] 前缀、不设只读锁、空白需首条不发占位、带任务仅发一次、重试幂等找回', async () => {
  const ws = canonicalizeWorkspace(tmpWsDir);
  function makePersonalClient({ persistBlank = true } = {}) {
    const calls = [];
    const threads = new Map();
    let seq = 1;
    return {
      calls,
      threads,
      async call(method, params = {}) {
        calls.push({ method, params: structuredClone(params) });
        if (method === 'thread/start') {
          const id = `th-new-${seq++}`;
          threads.set(id, {
            id, name: '', cwd: params.cwd, archived: false, ephemeral: Boolean(params.ephemeral),
            modelProvider: params.modelProvider || 'openai', source: 'vscode', turns: [],
            _persisted: persistBlank,
          });
          return { thread: { id } };
        }
        if (method === 'thread/name/set') {
          const th = threads.get(params.threadId);
          if (th) th.name = params.name;
          return {};
        }
        if (method === 'turn/start') {
          const th = threads.get(params.threadId);
          const turnId = `turn-init-${seq++}`;
          th._persisted = true;
          th.turns.push({
            id: turnId, status: 'completed',
            items: [
              { type: 'userMessage', id: `u-${turnId}`, clientId: params.clientUserMessageId },
              { type: 'agentMessage', id: `a-${turnId}`, phase: 'final_answer', text: '这是第一阶段安排：1. 验证；2. 交付' },
            ],
          });
          return { turn: { id: turnId, status: 'completed' } };
        }
        if (method === 'thread/read') {
          const th = threads.get(params.threadId);
          if (!th || !th._persisted) throw new Error('not found');
          return { thread: structuredClone(th) };
        }
        if (method === 'thread/list') {
          const rows = [...threads.values()].filter((t) => t._persisted && !t.archived);
          if (params.includedThreadIds) {
            return { data: rows.filter((t) => params.includedThreadIds.includes(t.id)), nextCursor: null };
          }
          return { data: rows, nextCursor: null };
        }
        if (method === 'thread/queue/list') return { data: [], nextCursor: null };
        if (method === 'thread/turns/list') {
          const th = threads.get(params.threadId);
          return { data: structuredClone(th?.turns || []), nextCursor: null };
        }
        throw new Error(`unexpected ${method}`);
      },
    };
  }

  const c0 = makePersonalClient();
  await assert.rejects(
    () => createAndVerifyPersonalThread({ client: c0, workspaceRealPath: ws.realPath, title: '[AGY] 错误标题' }),
    (e) => e.code === CODES.INVALID_INPUT
  );

  const cNoPersist = makePersonalClient({ persistBlank: false });
  const np = await createAndVerifyPersonalThread({
    client: cNoPersist, workspaceRealPath: ws.realPath, title: '空白测试', initialPromptText: null,
  });
  assert.equal(np.discoverable, false);
  assert.equal(cNoPersist.calls.some((c) => c.method === 'turn/start'), false);
  const startCall = cNoPersist.calls.find((c) => c.method === 'thread/start');
  assert.equal(startCall.params.ephemeral, false);
  assert.equal(startCall.params.sandbox, undefined);
  assert.equal(startCall.params.approvalPolicy, undefined);

  const fakeServerPath = path.resolve('tests/codex-bridge-fake-server.mjs');
  const prevBin = process.env.AGY_CODEX_BIN;
  const prevScenario = process.env.FAKE_CODEX_SCENARIO;
  process.env.AGY_CODEX_BIN = fakeServerPath;
  process.env.FAKE_CODEX_SCENARIO = JSON.stringify({
    authType: 'chatgpt',
    models: [{ id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', supportedReasoningEfforts: ['high', 'medium'] }],
    policy: { verified: true },
  });
  try {
    const rBlankFail = await executeCodexBridgeTool('codex_collab', {
      action: 'create_and_bind',
      workspace: ws.realPath,
      agySessionKey: 'conv-create-blank-nopersist',
      newTitle: '空白测试会话',
    }, { clientOverride: makePersonalClient({ persistBlank: false }) });
    assert.equal(rBlankFail.ok, false);
    assert.equal(rBlankFail.code, CODES.PERSONAL_THREAD_REQUIRES_FIRST_MESSAGE);
    assert.equal(rBlankFail.data.paired, false);
    assert.equal(rBlankFail.data.sent, false);

    const cWithTask = makePersonalClient({ persistBlank: false });
    const rCreateSend = await executeCodexBridgeTool('codex_collab', {
      action: 'create_bind_and_send',
      workspace: ws.realPath,
      agySessionKey: 'conv-create-with-task',
      newTitle: '图库改版',
      requestId: 'req-create-plan-1',
      taskKind: 'plan',
      waitMs: 0,
      handoff: { goal: '请出下一阶段安排' },
    }, { clientOverride: cWithTask });
    assert.equal(rCreateSend.ok, true);
    assert.equal(rCreateSend.data.paired, true);
    assert.equal(rCreateSend.data.sent, true);
    assert.equal(rCreateSend.data.deliveryLabel, '已收到实施安排');
    assert.equal(cWithTask.calls.filter((c) => c.method === 'thread/start').length, 1);
    assert.equal(cWithTask.calls.filter((c) => c.method === 'turn/start').length, 1);
    assert.equal(cWithTask.calls.filter((c) => c.method === 'thread/queue/add').length, 0);

    // 同一 requestId 重试 -> 幂等找回同一线程，绝不创建第二个！
    const rRetry = await executeCodexBridgeTool('codex_collab', {
      action: 'create_bind_and_send',
      workspace: ws.realPath,
      agySessionKey: 'conv-create-with-task',
      newTitle: '图库改版',
      requestId: 'req-create-plan-1',
      taskKind: 'plan',
      waitMs: 0,
      handoff: { goal: '请出下一阶段安排' },
    }, { clientOverride: cWithTask });
    assert.equal(rRetry.ok, true);
    assert.equal(rRetry.data.recovered, true);
    assert.equal(cWithTask.calls.filter((c) => c.method === 'thread/start').length, 1);
  } finally {
    if (prevBin === undefined) delete process.env.AGY_CODEX_BIN; else process.env.AGY_CODEX_BIN = prevBin;
    if (prevScenario === undefined) delete process.env.FAKE_CODEX_SCENARIO; else process.env.FAKE_CODEX_SCENARIO = prevScenario;
  }
});

test('12. codex_collab 端到端模拟：A 绑定续发复现旧问题、B 未绑定弹菜单并选 2 自动续发、互不干扰', async () => {
  const ws = canonicalizeWorkspace(tmpWsDir);
  const fakeServerPath = path.resolve('tests/codex-bridge-fake-server.mjs');
  const prevBin = process.env.AGY_CODEX_BIN;
  const prevScenario = process.env.FAKE_CODEX_SCENARIO;
  process.env.AGY_CODEX_BIN = fakeServerPath;
  process.env.FAKE_CODEX_SCENARIO = JSON.stringify({
    authType: 'chatgpt',
    models: [{ id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', supportedReasoningEfforts: ['high', 'medium'] }],
    policy: { verified: true },
  });
  const now = Math.floor(Date.now() / 1000);
  const client = makeFakeQueueClient([
    { id: 'th-a-design', name: '测试设计甲', cwd: tmpWsDir, recencyAt: now - 10, source: 'vscode', archived: false, turns: [] },
    { id: 'th-b-other', name: '图库备选', cwd: tmpWsDir, recencyAt: now - 20, source: 'vscode', archived: false, turns: [] },
  ]);

  try {
    const a1 = await executeCodexBridgeTool('codex_collab', {
      action: 'bind_and_send',
      workspace: ws.realPath,
      agySessionKey: 'conv-e2e-AAA',
      targetTitle: '测试设计甲',
      requestId: 'req-e2e-a1',
      taskKind: 'review',
      handoff: { goal: '交付审核 R1' },
    }, { clientOverride: client });
    assert.equal(a1.ok, true);
    assert.equal(a1.data.paired, true);
    assert.equal(a1.data.sent, true);
    assert.equal(a1.data.deliveryLabel, '已排队，等待当前轮结束');

    const db = openStore();
    updateJob(db, a1.data.job.jobId, { state: 'completed', delivery_state: 'returned' });

    const a2 = await executeCodexBridgeTool('codex_collab', {
      action: 'auto',
      workspace: ws.realPath,
      agySessionKey: 'conv-e2e-AAA',
      requestId: 'req-e2e-a2',
      taskKind: 'review',
      handoff: { goal: '交付绑定的codex对话审核' },
    }, { clientOverride: client });
    assert.equal(a2.ok, true);
    assert.equal(a2.data.targetThreadShort, a1.data.targetThreadShort);
    assert.equal(client.calls.filter((c) => c.method === 'thread/queue/add').length, 2);

    updateJob(db, a2.data.job.jobId, { state: 'completed', delivery_state: 'returned' });
    const a3 = await executeCodexBridgeTool('codex_consult', {
      requestId: 'req-e2e-a3',
      workspace: ws.realPath,
      agySessionKey: 'conv-e2e-AAA',
      intent: 'design',
      route: 'fork',
      sourceRef: 'cand_fake_blocked',
      handoff: { goal: '出下一步安排' },
    }, { clientOverride: client });
    assert.equal(a3.ok, true);
    assert.equal(a3.data.route, 'boundReview');
    assert.equal(a3.data.targetThreadShort, a1.data.targetThreadShort);

    const addsBeforeB = client.calls.filter((c) => c.method === 'thread/queue/add').length;
    const b1 = await executeCodexBridgeTool('codex_collab', {
      action: 'auto',
      workspace: ws.realPath,
      agySessionKey: 'conv-e2e-BBB',
      requestId: 'req-e2e-b1',
      taskKind: 'plan',
      handoff: { goal: '帮我找 Codex 出个方案' },
    }, { clientOverride: client });
    assert.equal(b1.ok, true);
    assert.equal(b1.code, CODES.NEEDS_SELECTION);
    assert.equal(b1.data.sent, false);
    assert.equal(b1.data.createdCount, 0);
    assert.equal(b1.data.newOptionNumber, 4);
    assert.equal(client.calls.filter((c) => c.method === 'thread/queue/add').length, addsBeforeB);

    const bBlocked = await executeCodexBridgeTool('codex_consult', {
      requestId: 'req-e2e-b-fork',
      workspace: ws.realPath,
      agySessionKey: 'conv-e2e-BBB',
      intent: 'design',
      route: 'fork',
      sourceRef: 'cand_none',
      handoff: { goal: '误走 fork' },
    }, { clientOverride: client });
    assert.equal(bBlocked.ok, false);

    const b2 = await executeCodexBridgeTool('codex_collab', {
      action: 'pick',
      workspace: ws.realPath,
      agySessionKey: 'conv-e2e-BBB',
      pickerId: b1.data.pickerId,
      menuVersion: b1.data.menuVersion,
      choice: 2,
    }, { clientOverride: client });
    assert.equal(b2.ok, true);
    assert.equal(b2.data.paired, true);
    assert.equal(b2.data.sent, true);
    assert.equal(b2.data.title, '图库备选');

    const aStatus = await executeCodexBridgeTool('codex_collab', {
      action: 'status',
      workspace: ws.realPath,
      agySessionKey: 'conv-e2e-AAA',
    });
    assert.equal(aStatus.data.bound, true);
    assert.equal(aStatus.data.binding.title, '测试设计甲');

    const crossRead = await executeCodexBridgeTool('codex_job', {
      action: 'status',
      jobId: b2.data.job.jobId,
      agySessionKey: 'conv-e2e-AAA',
    });
    assert.equal(crossRead.ok, false);
    assert.equal(crossRead.code, CODES.JOB_NOT_FOUND);

    const bUnbind = await executeCodexBridgeTool('codex_collab', {
      action: 'unbind',
      workspace: ws.realPath,
      agySessionKey: 'conv-e2e-BBB',
    });
    assert.equal(bUnbind.ok, true);
    assert.equal((await executeCodexBridgeTool('codex_collab', { action: 'status', workspace: ws.realPath, agySessionKey: 'conv-e2e-BBB' })).data.bound, false);
    assert.equal((await executeCodexBridgeTool('codex_collab', { action: 'status', workspace: ws.realPath, agySessionKey: 'conv-e2e-AAA' })).data.bound, true);
  } finally {
    if (prevBin === undefined) delete process.env.AGY_CODEX_BIN; else process.env.AGY_CODEX_BIN = prevBin;
    if (prevScenario === undefined) delete process.env.FAKE_CODEX_SCENARIO; else process.env.FAKE_CODEX_SCENARIO = prevScenario;
  }
});
