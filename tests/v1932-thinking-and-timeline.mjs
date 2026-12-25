// v1.9.3.2 离线单测：覆盖 prepare-web 思考档位策略与 diagnose-ttft 时间线归类。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeModelButtonText,
  parseButtonThinking,
  resolveThinkingPolicy,
} from '../gemlatch-web/prepare-web.mjs';
import { summarizeTimeline } from '../gemlatch-web/diagnose-ttft.mjs';

test('normalizeModelButtonText 与 parseButtonThinking 准确识别合并文案', () => {
  assert.equal(normalizeModelButtonText('GeminiNeon'), 'Gemini Neon');
  assert.equal(normalizeModelButtonText('GeminiNeonLow'), 'Gemini Neon Low');
  assert.equal(normalizeModelButtonText('GeminiHeliumHigh'), 'Gemini Helium High');
  assert.equal(/\bNeon\b/i.test(normalizeModelButtonText('GeminiNeon')), true);
  assert.equal(parseButtonThinking('GeminiNeonLow'), 'low');
  assert.equal(parseButtonThinking('GeminiHeliumHigh'), 'high');
  assert.equal(parseButtonThinking('GeminiNeon'), null);
});

test('resolveThinkingPolicy 接受 5 种合法策略并拒绝非法值（禁止静默回退 high）', () => {
  assert.equal(resolveThinkingPolicy(undefined), 'high');
  assert.equal(resolveThinkingPolicy(''), 'high');
  assert.equal(resolveThinkingPolicy('HIGH'), 'high');
  assert.equal(resolveThinkingPolicy('Medium'), 'medium');
  assert.equal(resolveThinkingPolicy('low'), 'low');
  assert.equal(resolveThinkingPolicy('auto'), 'auto');
  assert.equal(resolveThinkingPolicy('PRESERVE'), 'preserve');
  assert.throws(() => resolveThinkingPolicy('ultra'), /invalid_thinking_policy/);
  assert.throws(() => resolveThinkingPolicy('off'), /invalid_thinking_policy/);
});

test('parseButtonThinking 准确识别合并与空格标签，歧义或无档位返回 null', () => {
  assert.equal(parseButtonThinking('Neon High'), 'high');
  assert.equal(parseButtonThinking('NeonHigh'), 'high');
  assert.equal(parseButtonThinking('Helium Medium'), 'medium');
  assert.equal(parseButtonThinking('HeliumLow'), 'low');
  assert.equal(parseButtonThinking('Neon Auto'), 'auto');
  assert.equal(parseButtonThinking('Neon'), null);
  assert.equal(parseButtonThinking('High Medium'), null);
});

test('summarizeTimeline 准确归类 S1–S6 情景与负值 post_thinking_gap_ms', () => {
  // S1: 思考主导
  const s1 = summarizeTimeline({
    stream_request_ms: 400,
    stream_response_ms: 1000,
    stream_first_data_ms: 1200,
    thinking_first_seen_ms: 1500,
    thinking_end_ms: 126000,
    first_text_ms: 127000,
    last_text_ms: 129500,
    elapsed_ms: 130000,
  });
  assert.equal(s1.diagnosis_bucket, 'S1_THINKING_DOMINATED');
  assert.equal(s1.dispatch_delay_ms, 400);
  assert.equal(s1.response_headers_wait_ms, 600);
  assert.equal(s1.first_data_wait_ms, 800);
  assert.equal(s1.thinking_visible_ms, 124500);
  assert.equal(s1.post_thinking_gap_ms, 1000);
  assert.equal(s1.text_emit_ms, 2500);

  // S1 思考与正文重叠（允许负值 post_thinking_gap_ms）
  const s1Overlap = summarizeTimeline({
    stream_request_ms: 300,
    stream_response_ms: 900,
    stream_first_data_ms: 1100,
    thinking_first_seen_ms: 1500,
    thinking_end_ms: 42000,
    first_text_ms: 40000,
    last_text_ms: 43000,
    elapsed_ms: 44000,
  });
  assert.equal(s1Overlap.post_thinking_gap_ms, -2000);
  assert.equal(s1Overlap.diagnosis_bucket, 'S1_THINKING_DOMINATED');

  // S2: 发送前延迟
  const s2 = summarizeTimeline({
    stream_request_ms: 110000,
    stream_response_ms: 110800,
    stream_first_data_ms: 111000,
    thinking_first_seen_ms: 112000,
    thinking_end_ms: 120000,
    first_text_ms: 121000,
    last_text_ms: 122000,
    elapsed_ms: 123000,
  });
  assert.equal(s2.diagnosis_bucket, 'S2_PRE_DISPATCH_DELAY');

  // S3: 上游响应头/首包等待
  const s3 = summarizeTimeline({
    stream_request_ms: 300,
    stream_response_ms: 115000,
    stream_first_data_ms: 116000,
    thinking_first_seen_ms: 116500,
    thinking_end_ms: 120000,
    first_text_ms: 121000,
    last_text_ms: 122000,
    elapsed_ms: 123000,
  });
  assert.equal(s3.diagnosis_bucket, 'S3_UPSTREAM_HEADERS_OR_FIRST_DATA_WAIT');

  // S4: 思考结束后正文延迟出现
  const s4 = summarizeTimeline({
    stream_request_ms: 400,
    stream_response_ms: 1000,
    stream_first_data_ms: 1300,
    thinking_first_seen_ms: 2000,
    thinking_end_ms: 12000,
    first_text_ms: 125000,
    last_text_ms: 126000,
    elapsed_ms: 127000,
  });
  assert.equal(s4.diagnosis_bucket, 'S4_POST_THINKING_OR_RENDER_GAP');

  // S5: 未观测到生成请求
  const s5 = summarizeTimeline({
    stream_request_ms: null,
    elapsed_ms: 60000,
  });
  assert.equal(s5.diagnosis_bucket, 'S5_NO_STREAM_REQUEST');

  // S6: 有首包但无思考 UI 且长期无正文
  const s6 = summarizeTimeline({
    stream_request_ms: 300,
    stream_response_ms: 800,
    stream_first_data_ms: 1000,
    thinking_first_seen_ms: null,
    thinking_end_ms: null,
    first_text_ms: 130000,
    last_text_ms: 132000,
    elapsed_ms: 133000,
  });
  assert.equal(s6.diagnosis_bucket, 'S6_SILENT_DATA_WAIT');
});
