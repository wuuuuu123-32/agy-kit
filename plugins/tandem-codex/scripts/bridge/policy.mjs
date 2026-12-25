import fs from 'node:fs';
import path from 'node:path';
import { resolveCodexHome } from './constants.mjs';
import { BridgeError, CODES } from './errors.mjs';

const OFFICIAL_CHATGPT_HOSTS = new Set([
  'chatgpt.com',
  'api.openai.com',
]);

/**
 * 只读解析用户 ~/.codex/config.toml 中实际存在的 [mcp_servers.<name>] 键名。
 * 绝不给不存在的 MCP server 传入 enabled=false（否则 Codex 0.177.4 会报 invalid transport 退出 1）。
 */
export function readDeclaredMcpServerNames(codexHome = resolveCodexHome()) {
  const cfgPath = path.join(codexHome, 'config.toml');
  const names = new Set();
  if (!fs.existsSync(cfgPath)) return [];
  let raw = '';
  try {
    raw = fs.readFileSync(cfgPath, 'utf8');
  } catch {
    return [];
  }
  for (const line of raw.split(/\r?\n/)) {
    const m = /^\s*\[\s*mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*(?:\.[^\]]+)?\]/.exec(line);
    if (m) {
      const name = m[1] || m[2] || m[3];
      if (name) names.add(name);
    }
  }
  return [...names].sort();
}

function formatTomlKey(name) {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

export function buildIsolationCliArgs(codexHome = resolveCodexHome()) {
  const args = [
    '-c', 'web_search="disabled"',
    '-c', 'notify=[]',
    '-c', 'features.shell_tool=false',
    '-c', 'features.memories=false',
    '-c', 'features.apps=false',
    '-c', 'features.plugins=false',
  ];
  for (const name of readDeclaredMcpServerNames(codexHome)) {
    args.push('-c', `mcp_servers.${formatTomlKey(name)}.enabled=false`);
  }
  args.push('app-server', '--listen', 'stdio://');
  return args;
}

export function buildThreadPolicyParams({ cwd, model, effort }) {
  return {
    cwd,
    model,
    modelProvider: 'openai',
    approvalPolicy: 'never',
    sandbox: 'read-only',
    config: {
      model_reasoning_effort: effort,
      web_search: 'disabled',
      features: {
        shell_tool: false,
        memories: false,
        apps: false,
        plugins: false,
      },
    },
  };
}

export function buildTurnStartParams({ threadId, clientUserMessageId, model, effort, promptText }) {
  return {
    threadId,
    clientUserMessageId,
    model,
    effort,
    approvalPolicy: 'never',
    sandboxPolicy: {
      type: 'readOnly',
      networkAccess: false,
    },
    input: [
      {
        type: 'text',
        text: promptText,
      },
    ],
  };
}

export function isOfficialEndpoint(urlStr) {
  if (!urlStr) return true;
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'https:') return false;
    return OFFICIAL_CHATGPT_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function verifyIsolationState({ configResp, mcpResp, appsResp }) {
  const issues = [];
  const cfg = configResp?.config || configResp || {};

  if (cfg.web_search !== 'disabled') {
    issues.push(`web_search=${String(cfg.web_search ?? 'unset')}`);
  }
  const features = cfg.features || {};
  if (features.shell_tool !== false) {
    issues.push(`features.shell_tool=${String(features.shell_tool ?? 'unset')}`);
  }
  if (features.memories === true) {
    issues.push('features.memories=true');
  }
  if (features.apps === true) {
    issues.push('features.apps=true');
  }
  if (features.plugins === true) {
    issues.push('features.plugins=true');
  }
  if (Array.isArray(cfg.notify) && cfg.notify.length > 0) {
    issues.push('notify_enabled');
  }

  // 检查上游地址覆盖（防止第三方代理/中转）
  if (cfg.model_provider && cfg.model_provider !== 'openai') {
    issues.push(`model_provider=${cfg.model_provider}`);
  }
  if (cfg.openai_base_url && !isOfficialEndpoint(cfg.openai_base_url)) {
    issues.push('openai_base_url_non_official');
  }
  if (cfg.chatgpt_base_url && !isOfficialEndpoint(cfg.chatgpt_base_url)) {
    issues.push('chatgpt_base_url_non_official');
  }

  // 核验活跃 MCP 工具总数为 0
  let activeMcpTools = 0;
  const mcpServers = Array.isArray(mcpResp?.data) ? mcpResp.data : [];
  for (const srv of mcpServers) {
    const toolCount = srv && srv.tools && typeof srv.tools === 'object'
      ? Object.keys(srv.tools).length
      : 0;
    if (toolCount > 0) {
      activeMcpTools += toolCount;
      issues.push(`mcp:${String(srv.name || 'unknown')}:${toolCount}`);
    }
  }

  // 核验启用 App 数为 0
  let enabledApps = 0;
  const apps = Array.isArray(appsResp?.apps) ? appsResp.apps : [];
  for (const app of apps) {
    if (app && app.enabled) {
      enabledApps += 1;
      issues.push(`app:${String(app.id || 'unknown')}`);
    }
  }

  return {
    verified: issues.length === 0,
    activeMcpTools,
    enabledApps,
    issues,
  };
}

export function assertIsolationVerified(check) {
  if (!check || !check.verified) {
    throw new BridgeError(
      CODES.POLICY_UNVERIFIED,
      '无法核验只读无副作用隔离策略，已阻断发单',
      { issues: check?.issues || ['missing_policy_check'] }
    );
  }
}

export function verifyAccountAndProvider(accountResp) {
  const acctType = accountResp?.account?.type || accountResp?.type || null;
  if (acctType !== 'chatgpt') {
    throw new BridgeError(
      CODES.AUTH_MISMATCH,
      `当前 Codex 登录通道为 ${acctType || 'unknown'}，仅允许官方 chatgpt 登录通道`,
      { authType: acctType || 'unknown' }
    );
  }
  return {
    authType: acctType,
    planType: accountResp?.account?.planType || null,
    userId: accountResp?.userId || null,
    workspaceName: accountResp?.account?.workspaceName || null,
  };
}

export function verifyThreadResponsePolicy(resp, expected) {
  const issues = [];
  if (resp?.modelProvider && resp.modelProvider !== 'openai') {
    issues.push(`modelProvider=${resp.modelProvider}`);
  }
  const sandboxType = typeof resp?.sandbox === 'string'
    ? resp.sandbox
    : resp?.sandbox?.type || null;
  if (sandboxType && sandboxType !== 'read-only' && sandboxType !== 'readOnly') {
    issues.push(`sandbox=${sandboxType}`);
  }
  if (resp?.approvalPolicy && resp.approvalPolicy !== 'never') {
    issues.push(`approvalPolicy=${resp.approvalPolicy}`);
  }
  if (issues.length > 0) {
    throw new BridgeError(
      CODES.POLICY_UNVERIFIED,
      '服务端返回的线程安全策略不符合只读约束，已中止发单',
      { issues }
    );
  }
  return {
    model: resp?.model || null,
    modelProvider: resp?.modelProvider || null,
    reasoningEffort: resp?.reasoningEffort || null,
    sandbox: sandboxType,
    approvalPolicy: resp?.approvalPolicy || null,
    cwd: resp?.cwd || null,
    requestedModel: expected?.model || null,
    requestedEffort: expected?.effort || null,
  };
}
