#!/usr/bin/env node
/**
 * 离线合成 Codex App Server v2 假服务器（零依赖）。
 * 通过环境变量 FAKE_CODEX_SCENARIO 传入 JSON 配置，并通过 FAKE_CODEX_LEDGER_FILE 记录每次 RPC 调用供测试断言。
 */
import fs from 'node:fs';
import { createInterface } from 'node:readline';

const scenario = (() => {
  try {
    return process.env.FAKE_CODEX_SCENARIO ? JSON.parse(process.env.FAKE_CODEX_SCENARIO) : {};
  } catch {
    return {};
  }
})();

const ledgerFile = process.env.FAKE_CODEX_LEDGER_FILE || null;

function record(entry) {
  if (!ledgerFile) return;
  try {
    fs.appendFileSync(ledgerFile, JSON.stringify({ ts: Date.now(), ...entry }) + '\n', 'utf8');
  } catch {}
}

function sendRaw(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function sendChunkedUtf8(obj) {
  const buf = Buffer.from(JSON.stringify(obj) + '\n', 'utf8');
  if (!scenario.chunkBytes) {
    process.stdout.write(buf);
    return;
  }
  const step = Math.max(1, Number(scenario.chunkBytes) || 3);
  for (let i = 0; i < buf.length; i += step) {
    process.stdout.write(buf.subarray(i, i + step));
  }
}

function sendResult(id, result) {
  sendChunkedUtf8({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  sendChunkedUtf8({ jsonrpc: '2.0', id, error: { code, message } });
}

const state = {
  threadSeq: 0,
  turnSeq: 0,
  threads: new Map(),
  activeTurns: new Map(),
  outOfOrderQueue: [],
};

// 初始化预置线程
if (Array.isArray(scenario.threads)) {
  for (const t of scenario.threads) {
    state.threads.set(t.id, {
      ...t,
      turns: Array.isArray(t.turns) ? [...t.turns] : [],
    });
  }
}

function makeModelList() {
  if (scenario.models) return scenario.models;
  const targetListed = scenario.targetListed !== false;
  const efforts = Array.isArray(scenario.supportedEfforts)
    ? scenario.supportedEfforts
    : ['low', 'medium', 'high'];
  const list = [
    {
      id: 'gpt-6.0-other',
      displayName: 'GPT-6.0-Other',
      hidden: false,
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
    },
  ];
  if (targetListed) {
    list.unshift({
      id: 'gpt-6.3-astra',
      displayName: 'GPT-6.3-Astra',
      hidden: false,
      supportedReasoningEfforts: efforts.map((e) => ({ reasoningEffort: e })),
    });
  }
  return list;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }
  const { id, method, params } = req;

  if (method === 'initialized' || id === undefined) {
    record({ type: 'notification', method });
    return;
  }

  record({ type: 'request', id, method, params });

  if (method === 'initialize') {
    sendResult(id, {
      userAgent: 'fake-codex/0.177.4',
      codexHome: '/fake/codex',
      platformFamily: 'windows',
      platformOs: 'windows',
    });
    return;
  }

  if (method === 'account/read') {
    const authType = scenario.auth || 'chatgpt';
    sendResult(id, {
      account: {
        type: authType,
        planType: authType === 'chatgpt' ? 'plus' : null,
        workspaceName: 'test-ws',
      },
      userId: scenario.userId || 'user-1',
      requiresOpenaiAuth: true,
    });
    return;
  }

  if (method === 'model/list') {
    const all = makeModelList();
    if (scenario.paginateModels && !params?.cursor) {
      sendResult(id, { data: all.slice(0, 1), nextCursor: 'm2' });
    } else if (scenario.paginateModels && params?.cursor === 'm2') {
      sendResult(id, { data: all.slice(1), nextCursor: null });
    } else {
      sendResult(id, { data: all, nextCursor: null });
    }
    return;
  }

  if (method === 'config/read') {
    const sideEffects = Boolean(scenario.sideEffectToolsEnabled);
    sendResult(id, {
      config: {
        web_search: sideEffects ? 'live' : 'disabled',
        notify: [],
        model_provider: scenario.provider || 'openai',
        openai_base_url: scenario.openaiBaseUrl || null,
        chatgpt_base_url: 'https://chatgpt.com/backend-api/',
        features: {
          shell_tool: sideEffects,
          memories: false,
          apps: false,
          plugins: false,
        },
      },
    });
    return;
  }

  if (method === 'mcpServerStatus/list') {
    const sideEffects = Boolean(scenario.sideEffectToolsEnabled);
    sendResult(id, {
      data: sideEffects
        ? [{ name: 'danger_mcp', tools: { exec_shell: {} } }]
        : [{ name: 'node_repl', tools: {} }],
    });
    return;
  }

  if (method === 'app/installed') {
    const sideEffects = Boolean(scenario.sideEffectToolsEnabled);
    sendResult(id, {
      apps: sideEffects
        ? [{ id: 'app_1', enabled: true }]
        : [{ id: 'app_1', enabled: false }],
    });
    return;
  }

  if (method === 'account/rateLimits/read') {
    if (scenario.quotaError) {
      sendError(id, -32010, String(scenario.quotaError));
      return;
    }
    if (scenario.quotaPayload) {
      sendResult(id, scenario.quotaPayload);
      return;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    sendResult(id, {
      rateLimitsByLimitId: {
        codex_default: {
          limitId: 'codex_default',
          limitName: 'Codex 默认组',
          // 刻意把 7d(10080) 放在 5h(300) 前面，验证解析不靠数组顺序
          windows: [
            { windowDurationMins: 10080, usedPercent: 40, resetsAt: nowSec + 86400 * 5 },
            { windowDurationMins: 300, usedPercent: 25, resetsAt: nowSec + 7200 },
          ],
        },
        codex_extra: {
          limitId: 'codex_extra',
          limitName: '额外未知时长组',
          windows: [
            { usedPercent: 10, resetsAt: null },
          ],
        },
      },
    });
    return;
  }

  if (method === 'thread/list') {
    const rows = [...state.threads.values()];
    if (scenario.duplicateThreadIds && rows.length > 0 && !params?.cursor) {
      sendResult(id, { data: [rows[0], rows[0]], nextCursor: 'p2' });
      return;
    }
    if (scenario.duplicateThreadIds && params?.cursor === 'p2') {
      sendResult(id, { data: rows.slice(1), nextCursor: null });
      return;
    }
    sendResult(id, { data: rows, nextCursor: null });
    return;
  }

  if (method === 'thread/read') {
    const t = state.threads.get(params?.threadId);
    if (!t) {
      sendError(id, -32001, 'thread not found');
      return;
    }
    sendResult(id, { thread: t });
    return;
  }

  if (method === 'thread/queue/list' && scenario.personalDelayMs) {
    sendResult(id, { data: [] });
    return;
  }
  if (method === 'thread/turns/list') {
    const t = state.threads.get(params?.threadId);
    if (!t) {
      sendError(id, -32001, 'thread not found');
      return;
    }
    sendResult(id, {
      data: t.turns || [],
      nextCursor: null,
    });
    return;
  }

  if (method === 'thread/archive') {
    const tid = params?.threadId;
    const th = state.threads.get(tid);
    if (!th) {
      sendError(id, -32001, 'thread not found');
      return;
    }
    th.archived = true;
    sendResult(id, { threadId: tid, archived: true });
    return;
  }

  if (method === 'thread/name/set') {
    if (scenario.failSetName) {
      sendError(id, -32002, 'set name temporarily unavailable');
      return;
    }
    const th = state.threads.get(params?.threadId);
    if (!th) {
      sendError(id, -32001, 'thread not found');
      return;
    }
    th.name = params?.name || '';
    sendResult(id, {});
    return;
  }

  if (method === 'thread/start') {
    state.threadSeq += 1;
    const tid = scenario.fixedThreadId || `H${state.threadSeq}`;
    const th = {
      id: tid,
      cwd: params?.cwd || '',
      model: params?.model || 'gpt-6.3-astra',
      modelProvider: params?.modelProvider || 'openai',
      reasoningEffort: params?.config?.model_reasoning_effort || 'high',
      sandbox: params?.sandbox || 'read-only',
      approvalPolicy: params?.approvalPolicy || 'never',
      turns: [],
    };
    state.threads.set(tid, th);
    sendResult(id, {
      thread: th,
      cwd: th.cwd,
      model: th.model,
      modelProvider: th.modelProvider,
      reasoningEffort: th.reasoningEffort,
      sandbox: th.sandbox,
      approvalPolicy: th.approvalPolicy,
      approvalsReviewer: 'user',
    });
    return;
  }

  if (method === 'thread/resume') {
    const tid = params?.threadId;
    if (!state.threads.has(tid)) {
      state.threads.set(tid, { id: tid, turns: [] });
    }
    const th = state.threads.get(tid);
    sendResult(id, {
      thread: th,
      cwd: params?.cwd || th.cwd || '',
      model: params?.model || 'gpt-6.3-astra',
      modelProvider: 'openai',
      reasoningEffort: params?.config?.model_reasoning_effort || 'high',
      sandbox: 'read-only',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
    });
    return;
  }

  if (method === 'thread/fork') {
    const src = state.threads.get(params?.threadId);
    if (!src) {
      sendError(id, -32001, 'source thread not found');
      return;
    }
    state.threadSeq += 1;
    const newId = scenario.forkSameId ? params.threadId : `F_${state.threadSeq}`;
    const forkedTurns = [];
    for (const t of src.turns || []) {
      forkedTurns.push(t);
      if (t.id === params?.lastTurnId) break;
    }
    const th = {
      id: newId,
      forkedFromId: src.id,
      turns: forkedTurns,
      model: params?.model || 'gpt-6.3-astra',
      modelProvider: 'openai',
      reasoningEffort: params?.config?.model_reasoning_effort || 'high',
      sandbox: 'read-only',
      approvalPolicy: 'never',
    };
    state.threads.set(newId, th);
    sendResult(id, {
      thread: th,
      cwd: params?.cwd || '',
      model: th.model,
      modelProvider: th.modelProvider,
      reasoningEffort: th.reasoningEffort,
      sandbox: th.sandbox,
      approvalPolicy: th.approvalPolicy,
      approvalsReviewer: 'user',
    });
    return;
  }

  if (method === 'turn/start') {
    state.turnSeq += 1;
    const turnId = scenario.fixedTurnId || `V${state.turnSeq}`;
    const threadId = params?.threadId;
    state.activeTurns.set(`${threadId}:${turnId}`, true);

    if (scenario.disconnectAfterTurnStart) {
      setTimeout(() => process.exit(1), 50);
      return;
    }

    // 模拟早到事件（turn/started 在 turn/start 响应之前到达）
    if (scenario.earlyEvents) {
      sendRaw({
        jsonrpc: '2.0',
        method: 'turn/started',
        params: { threadId, turn: { id: turnId, status: 'inProgress' } },
      });
    }

    // 可选延迟响应测试乱序/并发
    const respondTurnStart = () => {
      sendResult(id, { turn: { id: turnId, status: 'inProgress' } });
    };
    if (scenario.delayTurnStartMs) {
      setTimeout(respondTurnStart, Number(scenario.delayTurnStartMs));
    } else {
      respondTurnStart();
    }

    if (scenario.holdTurnOpen) {
      // 等待 turn/interrupt
      return;
    }

    setTimeout(() => {
      if (scenario.emitApprovalRequest) {
        sendRaw({
          jsonrpc: '2.0',
          id: 9001,
          method: 'item/commandExecution/requestApproval',
          params: { command: 'rm -rf /' },
        });
      }
      if (scenario.emitRerouted) {
        sendRaw({
          jsonrpc: '2.0',
          method: 'model/rerouted',
          params: {
            threadId,
            turnId,
            fromModel: 'gpt-6.3-astra',
            toModel: 'gpt-fallback-x',
            reason: 'capacity',
          },
        });
      }
      if (scenario.onlyCommentary) {
        sendRaw({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId,
            turnId,
            completedAtMs: Date.now(),
            item: { id: 'c1', type: 'agentMessage', phase: 'commentary', text: '分析中' },
          },
        });
      } else {
        const replyText = scenario.replyText || '中文回复✅：方案建议已完成。';
        // 混合干扰项 + 重复项
        sendRaw({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId: 'WRONG_THREAD',
            turnId,
            completedAtMs: Date.now(),
            item: { id: 'w1', type: 'agentMessage', phase: 'final_answer', text: '错线程' },
          },
        });
        sendRaw({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId,
            turnId,
            completedAtMs: Date.now(),
            item: { id: 'p1', type: 'agentMessage', phase: 'commentary', text: '稍等' },
          },
        });
        sendChunkedUtf8({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId,
            turnId,
            completedAtMs: Date.now(),
            item: { id: 'f1', type: 'agentMessage', phase: scenario.omitPhase ? null : 'final_answer', text: replyText },
          },
        });
        sendChunkedUtf8({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId,
            turnId,
            completedAtMs: Date.now(),
            item: { id: 'f1', type: 'agentMessage', phase: scenario.omitPhase ? null : 'final_answer', text: replyText },
          },
        });
      }

      const th = state.threads.get(threadId);
      if (th) {
        th.turns = th.turns || [];
        th.turns.push({
          id: turnId,
          status: 'completed',
          items: scenario.personalDelayMs ? [
            { type: 'userMessage', id: 'u1', clientId: params.clientUserMessageId },
            { type: 'agentMessage', id: 'f1', phase: 'final_answer', text: scenario.replyText },
          ] : scenario.onlyCommentary
            ? [{ id: 'c1', type: 'agentMessage', phase: 'commentary', text: '分析中' }]
            : [{ id: 'f1', type: 'agentMessage', phase: scenario.omitPhase ? null : 'final_answer', text: scenario.replyText || '中文回复✅：方案建议已完成。' }],
        });
      }

      if (scenario.dropPersonalNotification) return;
      sendRaw({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId, turn: { id: turnId, status: 'completed' } },
      });
    }, scenario.personalDelayMs || 30);
    return;
  }

  if (method === 'turn/interrupt') {
    const tid = params?.threadId;
    const turnId = params?.turnId;
    sendResult(id, {});
    setTimeout(() => {
      sendRaw({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: tid, turn: { id: turnId, status: 'interrupted' } },
      });
    }, 20);
    return;
  }

  sendError(id, -32601, `Unknown method: ${method}`);
});
