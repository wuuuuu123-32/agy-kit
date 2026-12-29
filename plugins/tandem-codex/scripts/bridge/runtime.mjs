import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DEFAULTS, resolveBridgePaths, resolveCodexHome } from './constants.mjs';
import { BridgeError, CODES } from './errors.mjs';
import { fileSha256Hex, saltedHash, sha256Hex } from './crypto.mjs';
import {
  buildIsolationCliArgs,
  verifyAccountAndProvider,
  verifyIsolationState,
  assertIsolationVerified,
} from './policy.mjs';
import { CodexRpcClient } from './rpc.mjs';
import { getProcessBuildInfo } from './build-info.mjs';

function isInsideRepoDir(candidatePath, workspace) {
  if (!workspace || !candidatePath) return false;
  try {
    const normCand = path.resolve(candidatePath).toLowerCase();
    const normWs = path.resolve(workspace).toLowerCase().replace(/[\\/]+$/, '') + path.sep;
    return normCand.startsWith(normWs);
  } catch {
    return false;
  }
}

function readJsonIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function getBinaryVersion(binPath) {
  if (/\.(?:m|c)?js$/i.test(binPath)) {
    return 'fake-server-js';
  }
  const res = spawnSync(binPath, ['--version'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
    shell: false,
  });
  if (res.status !== 0) return null;
  const m = /(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.]+)?)/.exec((res.stdout || '').trim());
  return m ? m[1] : (res.stdout || '').trim().slice(0, 40);
}

function discoverCandidatesFromSystem(workspace) {
  const candidates = [];
  const seen = new Set();
  const pushCand = (source, filePath) => {
    if (!filePath || typeof filePath !== 'string') return;
    const resolved = path.resolve(filePath.trim());
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    if (!fs.existsSync(resolved)) return;
    if (isInsideRepoDir(resolved, workspace)) return;
    seen.add(key);
    candidates.push({ source, path: resolved });
  };

  if (process.env.AGY_CODEX_BIN) {
    pushCand('env', process.env.AGY_CODEX_BIN);
  }

  if (process.platform === 'win32') {
    // 1. 当前运行中的 Codex 进程 Path（仅取 Path，不读命令行或令牌）
    const procRes = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-Process -Name Codex -ErrorAction SilentlyContinue | ForEach-Object { $_.Path } | Where-Object { $_ } | Select-Object -Unique'],
      { encoding: 'utf8', windowsHide: true, timeout: 4000 }
    );
    if (procRes.status === 0 && procRes.stdout) {
      for (const line of procRes.stdout.split(/\r?\n/)) {
        if (line.trim()) pushCand('running_process', line.trim());
      }
    }

    // 2. CodexRollback 目录中的原生二进制
    const rollbackRoot = path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
      'CodexRollback'
    );
    if (fs.existsSync(rollbackRoot)) {
      try {
        for (const verDir of fs.readdirSync(rollbackRoot).sort().reverse()) {
          const exe = path.join(
            rollbackRoot,
            verDir,
            'node_modules',
            '@openai',
            'codex-win32-x64',
            'vendor',
            'x86_64-pc-windows-msvc',
            'bin',
            'codex.exe'
          );
          pushCand('rollback', exe);
        }
      } catch {}
    }

    // 3. 官方 OpenAI.Codex Appx 包内原生 exe（不因版本更高就替换用户已锁定版本）
    const appxRes = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-AppxPackage OpenAI.Codex -ErrorAction SilentlyContinue | ForEach-Object { $_.InstallLocation }'],
      { encoding: 'utf8', windowsHide: true, timeout: 4000 }
    );
    if (appxRes.status === 0 && appxRes.stdout) {
      for (const loc of appxRes.stdout.split(/\r?\n/)) {
        if (loc.trim()) {
          pushCand('appx', path.join(loc.trim(), 'app', 'resources', 'codex.exe'));
        }
      }
    }

    // 4. 官方 npm 原生二进制（避免裸 codex.cmd）
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const npmExe = path.join(
      appData,
      'npm',
      'node_modules',
      '@openai',
      'codex',
      'node_modules',
      '@openai',
      'codex-win32-x64',
      'vendor',
      'x86_64-pc-windows-msvc',
      'bin',
      'codex.exe'
    );
    pushCand('npm_native', npmExe);
  }

  return candidates;
}

export function loadPinnedRuntime() {
  const { runtimePath } = resolveBridgePaths();
  return readJsonIfExists(runtimePath);
}

export function savePinnedRuntime(info) {
  const { runtimePath } = resolveBridgePaths();
  writeJsonAtomic(runtimePath, info);
}

export function ensureScratchCwd() {
  const { scratchCwd } = resolveBridgePaths();
  fs.mkdirSync(scratchCwd, { recursive: true });
  return scratchCwd;
}

export function resolveRuntimeCandidate({ workspace = null, allowEnvOverride = true } = {}) {
  if (allowEnvOverride && process.env.AGY_CODEX_BIN) {
    const envBin = path.resolve(process.env.AGY_CODEX_BIN.trim());
    if (!fs.existsSync(envBin)) {
      throw new BridgeError(CODES.BINARY_UNAVAILABLE, '环境变量指定的 Codex 入口不存在');
    }
    if (isInsideRepoDir(envBin, workspace) && !/\.(?:m|c)?js$/i.test(envBin)) {
      throw new BridgeError(CODES.BINARY_UNAVAILABLE, '拒绝执行工作仓库内的同名 Codex 程序');
    }
    return {
      source: 'env',
      path: envBin,
      sha256: fileSha256Hex(envBin),
      version: getBinaryVersion(envBin),
      pinned: false,
    };
  }

  const pinned = loadPinnedRuntime();
  if (pinned && pinned.path) {
    if (!fs.existsSync(pinned.path)) {
      const cands = discoverCandidatesFromSystem(workspace).map((c) => ({
        source: c.source,
        version: getBinaryVersion(c.path),
      }));
      throw new BridgeError(
        CODES.BINARY_UNAVAILABLE,
        '已锁定的 Codex 入口已不存在，请重新探测并确认新入口',
        { pinnedVersion: pinned.version || null, candidates: cands }
      );
    }
    if (isInsideRepoDir(pinned.path, workspace)) {
      throw new BridgeError(CODES.BINARY_UNAVAILABLE, '拒绝执行工作仓库内的同名 Codex 程序');
    }
    const sha256 = fileSha256Hex(pinned.path);
    const changed = Boolean(pinned.sha256 && sha256 !== pinned.sha256);
    return {
      source: pinned.source || 'pinned',
      path: pinned.path,
      sha256,
      version: getBinaryVersion(pinned.path) || pinned.version || null,
      pinned: true,
      fingerprintChanged: changed,
    };
  }

  const discovered = discoverCandidatesFromSystem(workspace);
  if (discovered.length === 0) {
    throw new BridgeError(CODES.BINARY_UNAVAILABLE, '未找到可用的官方 Codex 可执行入口');
  }
  const first = discovered[0];
  return {
    source: first.source,
    path: first.path,
    sha256: fileSha256Hex(first.path),
    version: getBinaryVersion(first.path),
    pinned: false,
    candidates: discovered.map((c) => ({ source: c.source, version: getBinaryVersion(c.path) })),
  };
}

export async function listAllModels(client) {
  const models = [];
  let cursor = null;
  for (let i = 0; i < 20; i += 1) {
    const params = { includeHidden: true, limit: 100 };
    if (cursor) params.cursor = cursor;
    const resp = await client.call('model/list', params);
    const items = Array.isArray(resp?.data)
      ? resp.data
      : Array.isArray(resp?.models) ? resp.models : [];
    for (const m of items) models.push(m);
    if (!resp?.nextCursor) break;
    cursor = resp.nextCursor;
  }
  return models;
}

export function validateModelAndEffort(models, targetModel, targetEffort) {
  const match = (models || []).find(
    (m) => m && (m.id === targetModel || m.model === targetModel)
  );
  if (!match) {
    const available = (models || [])
      .filter((m) => m && !m.hidden)
      .map((m) => m.id || m.model)
      .filter(Boolean)
      .slice(0, 12);
    throw new BridgeError(
      CODES.MODEL_UNAVAILABLE,
      `当前入口未列出目标模型 ${targetModel}`,
      { requestedModel: targetModel, availableModels: available }
    );
  }
  const supported = Array.isArray(match.supportedReasoningEfforts)
    ? match.supportedReasoningEfforts
        .map((e) => (typeof e === 'string' ? e : e?.reasoningEffort))
        .filter(Boolean)
    : [];
  if (targetEffort && !supported.includes(targetEffort)) {
    throw new BridgeError(
      CODES.EFFORT_UNAVAILABLE,
      `模型 ${targetModel} 不支持思考强度 ${targetEffort}`,
      { requestedModel: targetModel, requestedEffort: targetEffort, supportedEfforts: supported }
    );
  }
  return {
    model: match.id || match.model,
    displayName: match.displayName || match.id || match.model,
    supportedEfforts: supported,
  };
}

function getConfigFingerprint() {
  const cfgPath = path.join(resolveCodexHome(), 'config.toml');
  if (!fs.existsSync(cfgPath)) return 'none';
  try {
    return fileSha256Hex(cfgPath);
  } catch {
    return 'unreadable';
  }
}

export function createConnectedClient(runtime) {
  const cwd = ensureScratchCwd();
  const isFakeJs = /\.(?:m|c)?js$/i.test(runtime.path);
  const args = isFakeJs ? ['app-server', '--listen', 'stdio://'] : buildIsolationCliArgs();
  return new CodexRpcClient({
    binary: runtime.path,
    args,
    cwd,
  });
}

/**
 * 轻量只读/队列联动客户端：仅用于 thread/list、thread/read、thread/turns/list 及 thread/queue/*。
 * 不修改全局 config.toml，不调用 thread/resume / thread/start / turn/start / turn/interrupt。
 */
export function createQueueClient(runtime) {
  const cwd = ensureScratchCwd();
  return new CodexRpcClient({
    binary: runtime.path,
    args: ['app-server', '--listen', 'stdio://'],
    cwd,
  });
}

function getAuthFingerprint() {
  const parts = [];
  if (process.env.FAKE_CODEX_SCENARIO) {
    parts.push(`fake:${sha256Hex(process.env.FAKE_CODEX_SCENARIO).slice(0, 16)}`);
  }
  const authPath = path.join(resolveCodexHome(), 'auth.json');
  try {
    const st = fs.statSync(authPath);
    parts.push(`auth:${st.size}:${Math.trunc(st.mtimeMs)}`);
  } catch {
    parts.push('auth:missing');
  }
  return parts.join('|');
}

export async function runProbe({ workspace = null, targetModel = DEFAULTS.model, targetEffort = DEFAULTS.effort, useCache = true } = {}) {
  const runtime = resolveRuntimeCandidate({ workspace });
  const cfgHash = getConfigFingerprint();
  const authFp = getAuthFingerprint();
  const { probeCachePath } = resolveBridgePaths();
  const cacheKey = sha256Hex(`${runtime.sha256}|${cfgHash}|${authFp}`);

  if (useCache && !runtime.fingerprintChanged) {
    const cached = readJsonIfExists(probeCachePath);
    if (
      cached &&
      cached.cacheKey === cacheKey &&
      typeof cached.checkedAt === 'number' &&
      Date.now() - cached.checkedAt < DEFAULTS.probeCacheTtlMs
    ) {
      const modelCheck = validateModelAndEffort(cached.models, targetModel, targetEffort);
      return {
        runtime: {
          source: runtime.source,
          version: runtime.version,
          sha256Short: runtime.sha256.slice(0, 12),
          pinned: runtime.pinned,
          cached: true,
        },
        authType: cached.authType,
        planType: cached.planType,
        accountHash: cached.accountHash,
        identityStrength: cached.identityStrength || 'strong',
        policy: cached.policy,
        modelCheck,
        models: cached.models,
      };
    }
  }

  const client = createConnectedClient(runtime);
  try {
    await client.initialize();
    const accountResp = await client.call('account/read', { refreshToken: false });
    const account = verifyAccountAndProvider(accountResp);
    const models = await listAllModels(client);

    const configResp = await client.call('config/read', { includeLayers: false });
    const mcpResp = await client.call('mcpServerStatus/list', { limit: 50 }).catch(() => ({ data: [] }));
    const appsResp = await client.call('app/installed', {}).catch(() => ({ apps: [] }));
    const policy = verifyIsolationState({ configResp, mcpResp, appsResp });
    assertIsolationVerified(policy);

    const modelCheck = validateModelAndEffort(models, targetModel, targetEffort);
    const identityStrength = account.userId ? 'strong' : 'weak';
    const accountIdSeed = account.userId || `${account.authType}:${account.workspaceName || 'default'}`;
    const accountHash = saltedHash(`acct:${account.authType}:${accountIdSeed}`);
    const prevCached = readJsonIfExists(probeCachePath);
    const accountChanged = Boolean(prevCached?.accountHash && prevCached.accountHash !== accountHash);

    // 首次确认可用且非 env 临时二进制时固定入口路径与指纹
    if (!process.env.AGY_CODEX_BIN && (!runtime.pinned || runtime.fingerprintChanged)) {
      savePinnedRuntime({
        source: runtime.source,
        path: runtime.path,
        version: runtime.version,
        sha256: runtime.sha256,
        pinnedAt: new Date().toISOString(),
      });
    }

    const compactModels = models.map((m) => ({
      id: m.id || m.model,
      displayName: m.displayName || m.id || m.model,
      hidden: Boolean(m.hidden),
      supportedReasoningEfforts: Array.isArray(m.supportedReasoningEfforts)
        ? m.supportedReasoningEfforts.map((e) => (typeof e === 'string' ? e : e?.reasoningEffort)).filter(Boolean)
        : [],
    }));

    writeJsonAtomic(probeCachePath, {
      cacheKey,
      checkedAt: Date.now(),
      authType: account.authType,
      planType: account.planType,
      accountHash,
      identityStrength,
      accountChanged,
      policy,
      models: compactModels,
    });

    return {
      runtime: {
        source: runtime.source,
        version: runtime.version,
        sha256Short: runtime.sha256.slice(0, 12),
        pinned: true,
        cached: false,
      },
      authType: account.authType,
      planType: account.planType,
      accountHash,
      identityStrength,
      accountChanged,
      policy,
      modelCheck,
      models: compactModels,
    };
  } finally {
    await client.close();
  }
}

export function getLocalRuntimeStatus({ workspace = null } = {}) {
  const pinned = loadPinnedRuntime();
  const processBuild = getProcessBuildInfo();
  if (pinned) {
    const exists = fs.existsSync(pinned.path);
    const shaMatches = exists ? fileSha256Hex(pinned.path) === pinned.sha256 : false;
    return {
      pinned: true,
      source: pinned.source || 'pinned',
      version: pinned.version || null,
      sha256Short: pinned.sha256 ? String(pinned.sha256).slice(0, 12) : null,
      exists,
      shaMatches,
      envOverride: Boolean(process.env.AGY_CODEX_BIN),
      insideRepo: isInsideRepoDir(pinned.path, workspace),
      processBuild,
    };
  }
  return {
    pinned: false,
    source: null,
    version: null,
    sha256Short: null,
    exists: false,
    shaMatches: false,
    envOverride: Boolean(process.env.AGY_CODEX_BIN),
    insideRepo: false,
    processBuild,
  };
}
