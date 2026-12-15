/**
 * Antigravity token-guard 生命周期 Hook（轻量同步，零外部依赖，异常均 fail-open 输出 {}）：
 * 1) PreToolUse (run_command): 严格白名单匹配只读高频开发命令并前置 rtk 压缩。
 * 2) PreInvocation (invocationNum === 0): 倒序扫描 transcript 尾部估算当前上下文体量，
 *    跨过 160K / 260K / 400K 阈值时仅向用户界面注入 0-Token user_markdown /compact 预警。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const RTK_BIN =
  process.env.RTK_BIN ||
  path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'rtk.exe' : 'rtk');

const UNSAFE_SHELL_CHARS = /[;|&><$`\r\n]/;
const READONLY_DEV_PATTERNS = [
  /^git\s+(?:(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?)(?:status|diff|log|show|branch)(?:\s|$)/,
  /^(?:pytest|ruff\s+check|tsc\s+--noEmit|eslint|cargo\s+(?:check|test|clippy))(?:\s|$)/,
  /^gh\s+(?:pr|issue|run)\s+(?:list|view|status|checks|diff)(?:\s|$)/,
];

const THRESHOLDS = [160000, 260000, 400000];
const RESET_BELOW_TOKENS = 100000;
const TAIL_READ_BYTES = 65536;

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
  });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function handlePreToolUse(input) {
  if (input?.toolCall?.name !== 'run_command') return { decision: 'allow' };
  const raw = input?.toolCall?.args?.CommandLine;
  if (typeof raw !== 'string') return { decision: 'allow' };
  const trimmed = raw.trim();
  if (!trimmed) return { decision: 'allow' };
  if (/^rtk(?:\s|$)/i.test(trimmed)) return { decision: 'allow' };
  if (UNSAFE_SHELL_CHARS.test(trimmed)) return { decision: 'allow' };
  if (!fs.existsSync(RTK_BIN)) return { decision: 'allow' };

  const matched = READONLY_DEV_PATTERNS.some((re) => re.test(trimmed));
  if (!matched) return { decision: 'allow' };

  return {
    decision: 'allow',
    overwrite: {
      CommandLine: `rtk ${trimmed}`,
    },
  };
}

function readLatestPlannerMetrics(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return null;
  if (!fs.existsSync(transcriptPath)) return null;

  const stat = fs.statSync(transcriptPath);
  if (!stat.size) return null;

  const readLen = Math.min(stat.size, TAIL_READ_BYTES);
  const startPos = stat.size - readLen;
  const buf = Buffer.allocUnsafe(readLen);
  const fd = fs.openSync(transcriptPath, 'r');
  try {
    fs.readSync(fd, buf, 0, readLen, startPos);
  } finally {
    fs.closeSync(fd);
  }

  let text = buf.toString('utf8');
  if (startPos > 0) {
    const firstNl = text.indexOf('\n');
    if (firstNl !== -1) text = text.slice(firstNl + 1);
  }

  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.type === 'PLANNER_RESPONSE') {
        const totalTokens =
          (Number(entry.input_tokens) || 0) + (Number(entry.cache_read_tokens) || 0);
        return {
          totalTokens,
          stepIndex: entry.step_index ?? null,
        };
      }
    } catch {
      // Ignore partial or malformed line
    }
  }
  return null;
}

function formatAlertMarkdown(totalTokens, threshold, stepIndex) {
  const kTokens = Math.round(totalTokens / 1000);
  const tierLabel =
    threshold >= 400000
      ? '重度膨胀（建议立即执行 `/compact` 或开启新会话）'
      : threshold >= 260000
        ? '较高负载（建议本阶段收尾后执行 `/compact`）'
        : '中度累积（若当前子阶段已结束，建议执行 `/compact` 释放缓存读取开销）';
  return `> 💡 **上下文提示**（Token Guard）：当前单轮上下文约 **~${kTokens}K tokens**（第 ${stepIndex} 步），已达 **${Math.round(threshold / 1000)}K** 阈值——${tierLabel}。`;
}

function handlePreInvocation(input) {
  if (Number(input?.invocationNum) !== 0) return {};

  const metrics = readLatestPlannerMetrics(input?.transcriptPath);
  if (!metrics) return {};

  const { totalTokens } = metrics;
  const stepIndex = metrics.stepIndex ?? input?.initialNumSteps ?? 0;

  const stateFile = input?.artifactDirectoryPath
    ? path.join(input.artifactDirectoryPath, 'scratch', '.token_guard_state.json')
    : path.join(process.env.PLUGIN_DATA || path.join(PLUGIN_ROOT, '.state'), '.token_guard_state.json');

  const convKey = String(input?.conversationId || 'default');
  const allState = readJson(stateFile, {});
  const convState =
    allState[convKey] && typeof allState[convKey] === 'object' ? allState[convKey] : { alertedBuckets: [] };
  const alerted = Array.isArray(convState.alertedBuckets) ? convState.alertedBuckets : [];

  if (totalTokens < RESET_BELOW_TOKENS) {
    if (alerted.length > 0) {
      allState[convKey] = { alertedBuckets: [], lastTokens: totalTokens };
      writeJsonAtomic(stateFile, allState);
    }
    return {};
  }

  const crossed = THRESHOLDS.filter((t) => totalTokens >= t);
  const unalerted = crossed.filter((t) => !alerted.includes(t));
  if (unalerted.length === 0) return {};

  const maxNewBucket = unalerted[unalerted.length - 1];
  const mergedAlerts = Array.from(new Set([...alerted, ...crossed])).sort((a, b) => a - b);
  allState[convKey] = {
    alertedBuckets: mergedAlerts,
    lastTokens: totalTokens,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(stateFile, allState);

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: '',
          metadata: {
            user_markdown: formatAlertMarkdown(totalTokens, maxNewBucket, stepIndex),
          },
        },
      },
    ],
  };
}

async function main() {
  let event = '';
  try {
    const raw = await readStdin();
    if (!raw.trim()) {
      process.stdout.write('{}');
      return;
    }

    const input = JSON.parse(raw);
    event = input?.hookEventName || '';

    let out = {};
    if (event === 'PreToolUse') {
      out = handlePreToolUse(input);
    } else if (event === 'PreInvocation') {
      out = handlePreInvocation(input);
    }

    process.stdout.write(JSON.stringify(out));
  } catch {
    process.stdout.write(event === 'PreToolUse' ? '{"decision":"allow"}' : '{}');
  }
}

main();
