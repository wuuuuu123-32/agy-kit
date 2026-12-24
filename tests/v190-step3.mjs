import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { dashboard, html } = require('../scripts/bench/agy-dashboard.cjs');
const HOOK_PATH = path.resolve('plugins/token-guard/scripts/hook.mjs');

function makeTmp(t, prefix = 'agy-v190-s3-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function runHook(payload) {
  return JSON.parse(
    execFileSync(process.execPath, [HOOK_PATH], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      windowsHide: true,
    })
  );
}

test('token-guard 热态保模提醒带出 warmModel 并追踪切模归零（仅检测与建议）', (t) => {
  const d = makeTmp(t);
  const log = path.join(d, 'transcript.jsonl');
  const convId = 'conv-cache-aware';
  const baseTs = Date.now() - 20_000;
  const rows = [
    { type: 'PLANNER_RESPONSE', created_at: new Date(baseTs).toISOString(), input_tokens: 5000, cache_read_tokens: 115000, model: 'gemini-3-pro', content: '私有正文禁止落盘' },
    { type: 'PLANNER_RESPONSE', created_at: new Date(baseTs + 10_000).toISOString(), input_tokens: 4000, cache_read_tokens: 120000, model: 'gemini-3-pro', content: '私有正文2' },
  ];
  fs.writeFileSync(log, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const payload = { hookEventName: 'PreInvocation', invocationNum: 0, transcriptPath: log, artifactDirectoryPath: d, conversationId: convId };
  const r1 = runHook(payload);
  const msg1 = r1.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || '';
  assert.match(msg1, /保留上下文和模型\(gemini-3-pro\)/);

  const scratch = path.join(d, 'scratch');
  const statePath = path.join(scratch, fs.readdirSync(scratch)[0]);
  const s1 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(s1.lastModel, 'gemini-3-pro');
  assert.equal(s1.warmModel, 'gemini-3-pro');
  assert.equal(s1.modelSwitchDrops, 0);
  assert.equal(s1.capabilityMode, 'detect_and_advise_only');
  assert.equal(fs.readFileSync(statePath, 'utf8').includes('私有正文'), false);

  // 追加高上下文切模且 cache_read_tokens = 0（间隔 < 120s）
  const dropRow = {
    type: 'PLANNER_RESPONSE',
    created_at: new Date(baseTs + 15_000).toISOString(),
    input_tokens: 128000,
    cache_read_tokens: 0,
    model: 'gemini-3-flash',
    content: '私有正文3',
  };
  fs.appendFileSync(log, JSON.stringify(dropRow) + '\n', 'utf8');
  const r2 = runHook(payload);
  const msg2 = r2.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || '';
  assert.match(msg2, /切模/);
  assert.match(msg2, /gemini-3-pro->gemini-3-flash/);
  assert.match(msg2, /仅做检测与建议|仅检测与建议/);

  const s2 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(s2.modelSwitchDrops, 1);
  assert.equal(s2.lastDropReason, 'gemini-3-pro->gemini-3-flash');

  // 重复调用无新变化必须去重且不重写 state
  const mtimeBefore = fs.statSync(statePath).mtimeMs;
  const r3 = runHook(payload);
  assert.deepEqual(r3, {});
  assert.equal(fs.statSync(statePath).mtimeMs, mtimeBefore);

  // 压缩重置清空 warmModel，保留累计统计
  const compactRow = {
    type: 'PLANNER_RESPONSE',
    created_at: new Date(baseTs + 18_000).toISOString(),
    input_tokens: 20000,
    cache_read_tokens: 0,
    model: 'gemini-3-flash',
  };
  fs.appendFileSync(log, JSON.stringify(compactRow) + '\n', 'utf8');
  runHook(payload);
  const s3 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(s3.warmModel, '');
  assert.equal(s3.modelSwitchDrops, 1);
});

test('agy-dashboard 支持并行多工具返回匹配、标准化失效率与切模归因', async (t) => {
  const d = makeTmp(t);
  const logDir = path.join(d, 'private-session-name', '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const t0 = Date.parse('2026-12-20T02:00:00Z');
  const step = (offsetSec, obj) => JSON.stringify({ created_at: new Date(t0 + offsetSec * 1000).toISOString(), ...obj });
  const lines = [
    step(0, { type: 'USER_INPUT', step_index: 0, content: 'private-user-prompt' }),
    step(1, {
      type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 10000, cache_read_tokens: 90000, output_tokens: 50,
      model: 'gemini-3-pro',
      tool_calls: [{ name: 'read_file' }, { name: 'read_file' }, { name: 'run_command' }, { name: 'edit_file' }],
    }),
    step(2, { type: 'GENERIC', step_index: 2, content: 'aaaa' }),
    step(3, { type: 'GENERIC', step_index: 3, content: 'bbbbbbbb' }),
    step(4, { type: 'GENERIC', step_index: 4, content: 'cccc' }),
    step(5, { type: 'GENERIC', step_index: 5, content: 'dddd' }),
    // 同模型保持（未归零）
    step(10, { type: 'PLANNER_RESPONSE', step_index: 6, input_tokens: 5000, cache_read_tokens: 95000, output_tokens: 20, model: 'gemini-3-pro' }),
    // 轮内切模型且归零 -> mid_turn_auto_or_routing
    step(20, { type: 'PLANNER_RESPONSE', step_index: 7, input_tokens: 100000, cache_read_tokens: 0, output_tokens: 20, model: 'gemini-3-flash' }),
    // 新轮次切模型且归零 -> new_user_turn
    step(25, { type: 'USER_INPUT', step_index: 8, content: 'private-user-2' }),
    step(30, {
      type: 'PLANNER_RESPONSE', step_index: 9, input_tokens: 100000, cache_read_tokens: 0, output_tokens: 20,
      model: 'gemini-3-pro',
      tool_calls: [{ name: 'invoke_subagent' }],
    }),
    step(31, { type: 'GENERIC', step_index: 10, content: 'subagent-ok' }),
    // 委派后切模型且归零 -> after_delegation
    step(40, { type: 'PLANNER_RESPONSE', step_index: 11, input_tokens: 100000, cache_read_tokens: 0, output_tokens: 20, model: 'gemini-3-flash' }),
  ];
  fs.writeFileSync(path.join(logDir, 'transcript_full.jsonl'), lines.join('\n') + '\n', 'utf8');

  const data = await dashboard(d, '2026-12-20', '2026-12-21');
  assert.equal(data.diagnostics.tool_matching.calls, 5);
  assert.equal(data.diagnostics.tool_matching.matched, 5);
  assert.equal(data.diagnostics.tool_matching.coverage_ratio, 1);

  const cr = data.diagnostics.cache_retention;
  assert.equal(cr.same_model_eligible, 1);
  assert.equal(cr.same_model_drops, 0);
  assert.equal(cr.same_model_drop_rate, 0);
  assert.equal(cr.switched_model_eligible, 3);
  assert.equal(cr.switched_model_drops, 3);
  assert.equal(cr.switched_model_drop_rate, 1);
  assert.deepEqual(cr.switch_causes, {
    after_delegation: 1,
    new_user_turn: 1,
    mid_turn_auto_or_routing: 1,
  });

  const rendered = html(data);
  assert.match(rendered, /同模型失效率/);
  assert.match(rendered, /工具返回匹配覆盖率 100\.00%/);
  assert.equal((rendered + JSON.stringify(data)).includes('private-'), false);
});
