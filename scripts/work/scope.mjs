// 可信工作区与 Git 身份解析（从 tasks.mjs 抽出并加固，零外部依赖）
// 注意：外部 CLI JSON 绝不能作为已验证 scope 直接传入，必须由本模块构造。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sha256Hex, requireCode } from '../core/digest.mjs';
import { workspaceKeyFor } from './evidence.mjs';

const GIT_HEX_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export function isValidCalendarDate(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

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
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_CEILING_DIRECTORIES || process.env.GIT_COMMON_DIR) {
    return { status: 'unknown', gitRoot: null, dotGit: null };
  }
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < 64; depth += 1) {
    const dotGit = path.join(cur, '.git');
    try {
      const st = fs.lstatSync(dotGit);
      return { status: 'found', gitRoot: cur, dotGit, isDir: st.isDirectory(), isSymlink: st.isSymbolicLink() };
    } catch (err) {
      if (err?.code === 'EACCES' || err?.code === 'EPERM') return { status: 'permission_denied', gitRoot: null, dotGit: null };
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return { status: 'unknown', gitRoot: null, dotGit: null };
    }
    const parent = path.dirname(cur);
    if (parent === cur) return { status: 'absent', gitRoot: null, dotGit: null };
    cur = parent;
  }
  return { status: 'unknown', gitRoot: null, dotGit: null };
}

function tryFastReadGitContext(marker, dir) {
  if (!marker || marker.status !== 'found' || !marker.isDir || marker.isSymlink) return null;
  try {
    const relFromGit = path.relative(marker.dotGit, path.resolve(dir));
    if (relFromGit === '' || (!relFromGit.startsWith('..') && !path.isAbsolute(relFromGit))) {
      return null;
    }
    if (!fs.existsSync(path.join(marker.dotGit, 'objects')) || !fs.existsSync(path.join(marker.dotGit, 'config'))) {
      return null;
    }
    const cfgPath = path.join(marker.dotGit, 'config');
    const cfgSt = fs.lstatSync(cfgPath);
    if (!cfgSt.isFile() || cfgSt.size > 8192) return null;
    const cfgRaw = fs.readFileSync(cfgPath, 'utf8');
    if (/^\s*(bare\s*=\s*true|worktree\s*=)/im.test(cfgRaw)) return null;
    const headPath = path.join(marker.dotGit, 'HEAD');
    const headSt = fs.lstatSync(headPath);
    if (!headSt.isFile() || headSt.isSymbolicLink() || headSt.size > 512) return null;
    // 确保不是 reftable 或自定义 gitdir 布局
    if (fs.existsSync(path.join(marker.dotGit, 'reftable')) || fs.existsSync(path.join(marker.dotGit, 'commondir'))) {
      return null;
    }
    const headRaw = fs.readFileSync(headPath, 'utf8').trim();
    if (GIT_HEX_RE.test(headRaw)) {
      const head = headRaw.toLowerCase();
      return {
        status: 'git_ok',
        root: marker.gitRoot,
        repo: marker.dotGit,
        head,
        branch: `@${head.slice(0, 8)}`,
        rawBranch: null,
        detached: true,
      };
    }
    const refMatch = /^ref:\s+(refs\/heads\/[^\r\n]+)$/.exec(headRaw);
    if (!refMatch) return null;
    const refName = refMatch[1].trim();
    if (refName.includes('..') || refName.includes('\\')) return null;
    const refPath = path.resolve(marker.dotGit, refName);
    const rel = path.relative(marker.dotGit, refPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const refSt = fs.lstatSync(refPath);
    if (!refSt.isFile() || refSt.isSymbolicLink() || refSt.size > 128) return null;
    const commit = fs.readFileSync(refPath, 'utf8').trim();
    if (!GIT_HEX_RE.test(commit)) return null;
    const branch = refName.slice(11);
    return {
      status: 'git_ok',
      root: marker.gitRoot,
      repo: marker.dotGit,
      head: commit.toLowerCase(),
      branch,
      rawBranch: branch,
      detached: false,
    };
  } catch {
    return null;
  }
}

export function probeGitContext(dir) {
  const marker = hasGitMarkerUpward(dir);
  if (marker.status === 'absent') {
    return { status: 'non_git_confirmed', reason: 'no .git marker in ancestors' };
  }
  if (marker.status === 'permission_denied') {
    return { status: 'permission_denied', reason: 'cannot access .git marker' };
  }
  const fast = tryFastReadGitContext(marker, dir);
  if (fast) return fast;
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  const runGit = (args) => execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', dir, ...args], {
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
