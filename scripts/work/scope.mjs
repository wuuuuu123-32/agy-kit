// 可信工作区与 Git 身份解析（从 tasks.mjs 抽出并加固，零外部依赖）
// 注意：外部 CLI JSON 绝不能作为已验证 scope 直接传入，必须由本模块构造。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sha256Hex, requireCode } from '../core/digest.mjs';
import { workspaceKeyFor } from './evidence.mjs';

const GIT_HEX_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export function computeRootStamp(realPath) {
  const st = fs.statSync(realPath);
  requireCode(st.isDirectory(), 'SCOPE_UNVERIFIED', '目标路径不是目录');
  return sha256Hex([st.dev, st.ino, st.birthtimeMs].join('|'));
}

/**
 * 严格探测 Git 状态，区分：
 * - git_ok: 正常 Git 仓库（含 worktree / 子目录 / detached HEAD）
 * - non_git_confirmed: 明确确认非 Git 目录
 * - no_commits: 是 Git 仓库但尚无首个提交
 * - git_unavailable: git 命令不可用或超时
 * - permission_denied: 权限不足
 * - unverified: 其他无法确认的探测异常
 */
function hasGitMarkerUpward(startDir) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_CEILING_DIRECTORIES) {
    return 'unknown';
  }
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      fs.lstatSync(path.join(cur, '.git'));
      return 'found';
    } catch (err) {
      if (err?.code === 'EACCES' || err?.code === 'EPERM') return 'permission_denied';
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return 'unknown';
    }
    const parent = path.dirname(cur);
    if (parent === cur) return 'absent';
    cur = parent;
  }
  return 'unknown';
}

export function probeGitContext(dir) {
  const marker = hasGitMarkerUpward(dir);
  if (marker === 'absent') {
    return { status: 'non_git_confirmed', reason: 'no .git marker in ancestors' };
  }
  if (marker === 'permission_denied') {
    return { status: 'permission_denied', reason: 'cannot access .git marker' };
  }
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  const runGit = (args) => execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: 8000,
    env,
  });

  let stdout;
  try {
    stdout = runGit([
      'rev-parse', '--path-format=absolute', '--show-toplevel',
      '--git-common-dir', 'HEAD', '--symbolic-full-name', 'HEAD',
    ]);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { status: 'git_unavailable', reason: 'git executable not found' };
    }
    if (err?.code === 'ETIMEDOUT' || err?.killed) {
      return { status: 'git_unavailable', reason: 'git probe timed out' };
    }
    if (err?.code === 'EACCES' || err?.code === 'EPERM') {
      return { status: 'permission_denied', reason: String(err.code) };
    }
    const stderr = String(err?.stderr || '').trim();
    if (/not a git repository/i.test(stderr)) {
      return { status: 'non_git_confirmed', reason: 'not a git repository' };
    }
    if (/permission denied|access is denied/i.test(stderr)) {
      return { status: 'permission_denied', reason: 'git permission denied' };
    }
    if (/ambiguous argument 'HEAD'|unknown revision|needed a single revision/i.test(stderr)) {
      return { status: 'no_commits', reason: 'repository has no commits yet' };
    }
    return { status: 'unverified', reason: stderr ? stderr.slice(0, 120) : 'git rev-parse failed' };
  }

  const lines = String(stdout || '').trimEnd().split(/\r?\n/);
  const [root, common, head, ref] = lines;
  if (
    lines.length !== 4 ||
    !root ||
    !common ||
    !GIT_HEX_RE.test(head) ||
    !(ref === 'HEAD' || ref.startsWith('refs/heads/'))
  ) {
    return { status: 'unverified', reason: 'unexpected git rev-parse output' };
  }
  const detached = ref === 'HEAD';
  return {
    status: 'git_ok',
    root,
    repo: path.resolve(dir, common),
    head: head.toLowerCase(),
    branch: detached ? `@${head.slice(0, 8).toLowerCase()}` : ref.slice(11),
    rawBranch: detached ? null : ref.slice(11),
    detached,
  };
}

/**
 * 构造可信 scope 对象。
 * 注册目录保持原路径语义（realpath），不擅自扩大到 Git 根。
 * 若显式传入 workspaceKey 与路径推导不一致，抛出 WORKSPACE_MISMATCH。
 */
export function resolveTrustedScope(rawPath = '', explicitKey = '', { requireVerified = true, allowKeyOnlyRead = false } = {}) {
  const hasPath = typeof rawPath === 'string' && rawPath.trim().length > 0;
  const hasKey = typeof explicitKey === 'string' && explicitKey.trim().length > 0;

  if (!hasPath && hasKey) {
    if (!allowKeyOnlyRead) {
      requireCode(false, 'SCOPE_UNVERIFIED', '仅传 workspaceKey 不允许执行需验证身份的操作');
    }
    return {
      workspaceKey: explicitKey.trim(),
      workspaceRef: path.basename(explicitKey.trim()),
      realPath: null,
      rootStamp: null,
      isGit: false,
      gitBranch: null,
      gitHead: null,
      gitRepo: null,
      gitRoot: null,
      detached: false,
      nonGitConfirmed: false,
      probeStatus: 'key_only',
      probeReason: 'no workspace path provided',
      keyOnly: true,
    };
  }

  const abs = hasPath ? path.resolve(rawPath.trim()) : process.cwd();
  let realPath = abs;
  let exists = false;
  let rootStamp = null;
  try {
    realPath = fs.realpathSync(abs);
    const st = fs.statSync(realPath);
    exists = st.isDirectory();
    if (exists) {
      rootStamp = sha256Hex([st.dev, st.ino, st.birthtimeMs].join('|'));
    }
  } catch (err) {
    if (requireVerified) {
      requireCode(false, err?.code === 'ENOENT' ? 'SCOPE_UNVERIFIED' : 'SCOPE_UNVERIFIED', err?.code || 'cannot stat workspace');
    }
  }

  const derivedKey = workspaceKeyFor(realPath);
  if (hasKey && explicitKey.trim() !== derivedKey) {
    requireCode(false, 'WORKSPACE_MISMATCH', '显式 workspaceKey 与工作区路径不匹配');
  }

  let isGit = false;
  let gitBranch = null;
  let gitHead = null;
  let gitRepo = null;
  let gitRoot = null;
  let detached = false;
  let nonGitConfirmed = false;
  let probeStatus = exists ? 'unverified' : 'missing';
  let probeReason = exists ? '' : 'workspace directory does not exist';

  if (exists) {
    const probed = probeGitContext(realPath);
    probeStatus = probed.status;
    probeReason = probed.reason || '';
    if (probed.status === 'git_ok') {
      isGit = true;
      gitBranch = probed.branch;
      gitHead = probed.head;
      gitRepo = probed.repo;
      gitRoot = probed.root;
      detached = probed.detached;
    } else if (probed.status === 'non_git_confirmed') {
      nonGitConfirmed = true;
    } else if (requireVerified) {
      requireCode(false, 'GIT_UNVERIFIED', `无法确认 Git 状态: ${probed.status}${probed.reason ? ` (${probed.reason})` : ''}`);
    }
  }

  return {
    workspaceKey: derivedKey,
    workspaceRef: path.basename(realPath) || derivedKey,
    realPath,
    rootStamp,
    isGit,
    gitBranch,
    gitHead,
    gitRepo,
    gitRoot,
    detached,
    nonGitConfirmed,
    probeStatus,
    probeReason,
    keyOnly: false,
  };
}

/**
 * 兼容旧 detectWorkspaceMeta 签名与返回字段：
 * 保留 detached HEAD 短码显示 (`@<8位>`)，并在 Git 探测失败时不抛错（向后兼容旧测试与只读探测），
 * 但附带 `nonGitConfirmed`、`probeStatus`、`probeReason`、`rootStamp` 供严格调用方核验。
 */
export function detectWorkspaceMeta(rawPath = '', explicitKey = '') {
  if (!rawPath && explicitKey) {
    return {
      workspaceKey: String(explicitKey),
      workspaceRef: path.basename(String(explicitKey)),
      realPath: null,
      rootStamp: null,
      isGit: false,
      gitBranch: null,
      gitHead: null,
      gitRepo: null,
      gitRoot: null,
      detached: false,
      nonGitConfirmed: false,
      probeStatus: 'key_only',
      probeReason: '',
    };
  }
  const abs = rawPath ? path.resolve(String(rawPath)) : process.cwd();
  let realPath = abs;
  let rootStamp = null;
  let exists = false;
  try {
    realPath = fs.realpathSync(abs);
    const st = fs.statSync(realPath);
    if (st.isDirectory()) {
      exists = true;
      rootStamp = sha256Hex([st.dev, st.ino, st.birthtimeMs].join('|'));
    }
  } catch {}

  const wsKey = explicitKey ? String(explicitKey) : workspaceKeyFor(realPath);
  if (explicitKey && rawPath && explicitKey !== workspaceKeyFor(realPath)) {
    // 保持对显式矛盾 key 的可见标记，由严格入口拒绝
    return {
      workspaceKey: String(explicitKey),
      workspaceRef: path.basename(realPath) || wsKey,
      realPath,
      rootStamp,
      isGit: false,
      gitBranch: null,
      gitHead: null,
      gitRepo: null,
      gitRoot: null,
      detached: false,
      nonGitConfirmed: false,
      probeStatus: 'workspace_mismatch',
      probeReason: 'explicit workspaceKey contradicts workspace path',
    };
  }

  let isGit = false;
  let gitBranch = null;
  let gitHead = null;
  let gitRepo = null;
  let gitRoot = null;
  let detached = false;
  let nonGitConfirmed = false;
  let probeStatus = exists ? 'unverified' : 'missing';
  let probeReason = '';

  if (exists) {
    const probed = probeGitContext(realPath);
    probeStatus = probed.status;
    probeReason = probed.reason || '';
    if (probed.status === 'git_ok') {
      isGit = true;
      gitHead = probed.head;
      gitBranch = probed.branch;
      gitRepo = probed.repo;
      gitRoot = probed.root;
      detached = probed.detached;
    } else if (probed.status === 'non_git_confirmed') {
      nonGitConfirmed = true;
    }
  }

  return {
    workspaceKey: wsKey,
    workspaceRef: path.basename(realPath) || wsKey,
    realPath,
    rootStamp,
    isGit,
    gitBranch,
    gitHead,
    gitRepo,
    gitRoot,
    detached,
    nonGitConfirmed,
    probeStatus,
    probeReason,
  };
}

/**
 * 验证可信 scope 结构完整性并返回 SQL 参数三元组 [workspaceKey, isGitInt, gitBranch]。
 */
export function scopeArgs(scope) {
  requireCode(
    scope &&
      typeof scope.workspaceKey === 'string' &&
      scope.workspaceKey.trim() &&
      typeof scope.rootStamp === 'string' &&
      scope.rootStamp.length > 0 &&
      typeof scope.isGit === 'boolean',
    'SCOPE_UNVERIFIED',
  );
  if (scope.isGit) {
    requireCode(
      typeof scope.gitBranch === 'string' &&
        scope.gitBranch.trim() &&
        GIT_HEX_RE.test(scope.gitHead),
      'GIT_UNVERIFIED',
    );
  } else {
    requireCode(
      scope.nonGitConfirmed === true && scope.gitBranch === null && scope.gitHead === null,
      'SCOPE_UNVERIFIED',
    );
  }
  return [scope.workspaceKey, Number(scope.isGit), scope.gitBranch];
}
