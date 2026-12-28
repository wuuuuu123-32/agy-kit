// 严格只读的 Antigravity 环境体检脚本：不修改/删除任何文件，不触碰 *.db，不输出敏感密钥。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import os from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildInstallEvidenceSnapshot } from './health/manifest.mjs';

const WARN_RULE_BYTES = 15360; // 15 KB
const CRITICAL_RULE_BYTES = 24576; // 24 KB 截断上限
const RULE_BEGIN_MARKER = '<!-- AGY-KIT:BEGIN -->';
const RULE_END_MARKER = '<!-- AGY-KIT:END -->';

function stripBom(text) {
  return typeof text === 'string' && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(stripBom(readFileSync(filePath, 'utf8')));
  } catch {
    return null;
  }
}

function testSemverAtLeast(actual, required) {
  if (!actual || typeof actual !== 'string') return false;
  const am = /(\d+)\.(\d+)\.(\d+)/.exec(actual);
  const rm = /(\d+)\.(\d+)\.(\d+)/.exec(required);
  if (!am || !rm) return false;
  const a = [Number(am[1]), Number(am[2]), Number(am[3])];
  const r = [Number(rm[1]), Number(rm[2]), Number(rm[3])];
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== r[i]) return a[i] > r[i];
  }
  return true;
}

function checkVersions({ skipVersion = false } = {}) {
  if (skipVersion) {
    return {
      status: 'ok',
      skipped: true,
      app: { status: 'skipped', version: null, baseline: '2.40.1', path: null, stale_processes: [] },
      cli: { status: 'skipped', version: null, baseline: '1.5.31' },
    };
  }

  let appInfo = {
    status: 'not_found',
    version: null,
    baseline: '2.40.1',
    path: null,
    stale_processes: [],
  };
  if (process.platform === 'win32') {
    const ps = [
      '$cands = @("$env:LOCALAPPDATA\\Programs\\Antigravity\\Antigravity.exe","$env:LOCALAPPDATA\\Antigravity\\Antigravity.exe","$env:ProgramFiles\\Antigravity\\Antigravity.exe")',
      '$app = $cands | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1',
      '$ver = $null; if ($app) { $vi = (Get-Item -LiteralPath $app).VersionInfo; $ver = if ($vi.FileVersion) { $vi.FileVersion } else { $vi.ProductVersion } }',
      '$procs = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match "^(Antigravity|language_server|agy)$" } | ForEach-Object { $_.Path } | Where-Object { $_ } | Select-Object -Unique)',
      '[ordered]@{ app_path = $app; version = $ver; proc_paths = $procs } | ConvertTo-Json -Compress',
    ].join('; ');
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    if (r.status === 0 && r.stdout) {
      try {
        const parsed = JSON.parse(r.stdout.trim());
        if (parsed.app_path) {
          const ver = parsed.version ? String(parsed.version).trim() : '';
          const meets = testSemverAtLeast(ver, '2.40.1');
          const normAppDir = parsed.app_path.replace(/[\\/][^\\/]+$/, '').toLowerCase();
          const stale = (Array.isArray(parsed.proc_paths) ? parsed.proc_paths : []).filter(
            (p) => typeof p === 'string' && p.toLowerCase().indexOf(normAppDir) !== 0
          );
          appInfo = {
            status: !meets ? 'warn' : stale.length ? 'warn' : 'ok',
            version: ver || null,
            baseline: '2.40.1',
            path: parsed.app_path,
            stale_processes: stale,
          };
        }
      } catch {}
    }
  }

  let cliInfo = { status: 'not_installed', version: null, baseline: '1.5.31' };
  const cliProc =
    process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/s', '/c', 'agy --version'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 3000,
        })
      : spawnSync('agy', ['--version'], {
          encoding: 'utf8',
          timeout: 3000,
        });
  if (cliProc.status === 0 && cliProc.stdout) {
    const verMatch = /(\d+\.\d+\.\d+)/.exec(cliProc.stdout);
    const cliVer = verMatch ? verMatch[1] : cliProc.stdout.trim();
    cliInfo = {
      status: testSemverAtLeast(cliVer, '1.5.31') ? 'ok' : 'warn',
      version: cliVer,
      baseline: '1.5.31',
    };
  }

  const combinedStatus =
    appInfo.status === 'critical' || cliInfo.status === 'critical'
      ? 'critical'
      : appInfo.status === 'warn' || cliInfo.status === 'warn'
        ? 'warn'
        : 'ok';

  return { status: combinedStatus, skipped: false, app: appInfo, cli: cliInfo };
}

function checkRuleFiles(geminiHome, workspace) {
  const rawPaths = [
    join(geminiHome, 'GEMINI.md'),
    join(geminiHome, 'AGENTS.md'),
    join(geminiHome, 'config', 'GEMINI.md'),
    join(workspace, 'GEMINI.md'),
    join(workspace, 'AGENTS.md'),
  ];
  const seen = new Set();
  const files = [];
  let maxStatus = 'ok';

  for (const raw of rawPaths) {
    const full = resolve(raw);
    const key = process.platform === 'win32' ? full.toLowerCase() : full;
    if (seen.has(key) || !existsSync(full)) continue;
    seen.add(key);
    const st = statSync(full);
    if (!st.isFile()) continue;
    const bytes = st.size;
    const status =
      bytes >= CRITICAL_RULE_BYTES ? 'critical' : bytes >= WARN_RULE_BYTES ? 'warn' : 'ok';
    if (status === 'critical') maxStatus = 'critical';
    else if (status === 'warn' && maxStatus !== 'critical') maxStatus = 'warn';
    files.push({
      path: full,
      bytes,
      kb: Number((bytes / 1024).toFixed(2)),
      status,
    });
  }

  return {
    status: maxStatus,
    warn_bytes: WARN_RULE_BYTES,
    critical_bytes: CRITICAL_RULE_BYTES,
    files,
  };
}

function countSkillFiles(dir) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries = [];
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile() && ent.name === 'SKILL.md') total += 1;
    }
  }
  return total;
}

function findWildcardHooksInObject(obj, filePath, out) {
  if (!obj || typeof obj !== 'object') return;
  for (const eventName of ['PreToolUse', 'PostToolUse']) {
    const list = obj[eventName];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item && typeof item === 'object' && item.matcher === '*') {
          out.push({ file: filePath, event: eventName, matcher: '*' });
        }
      }
    }
  }
}

function checkSkillsMcpHooks(geminiHome) {
  const configDir = join(geminiHome, 'config');
  const skillsCount = countSkillFiles(configDir);

  const serverSet = new Set();
  const rootMcp = join(geminiHome, 'antigravity', 'mcp_config.json');
  const rootMcpJson = existsSync(rootMcp) ? readJsonSafe(rootMcp) : null;
  if (rootMcpJson && rootMcpJson.mcpServers && typeof rootMcpJson.mcpServers === 'object') {
    for (const name of Object.keys(rootMcpJson.mcpServers)) serverSet.add(name);
  }

  const pluginsDir = join(configDir, 'plugins');
  const wildcardHooks = [];
  const installedPlugins = [];

  if (existsSync(pluginsDir)) {
    for (const ent of readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      installedPlugins.push(ent.name);
      const pMcp = join(pluginsDir, ent.name, 'mcp_config.json');
      if (existsSync(pMcp)) {
        const j = readJsonSafe(pMcp);
        if (j && j.mcpServers && typeof j.mcpServers === 'object') {
          for (const name of Object.keys(j.mcpServers)) serverSet.add(name);
        }
      }
      const pHooks = join(pluginsDir, ent.name, 'hooks.json');
      if (existsSync(pHooks)) {
        const h = readJsonSafe(pHooks);
        if (h && typeof h === 'object') {
          findWildcardHooksInObject(h, pHooks, wildcardHooks);
          for (const val of Object.values(h)) {
            if (val && typeof val === 'object' && !Array.isArray(val)) {
              findWildcardHooksInObject(val, pHooks, wildcardHooks);
            }
          }
        }
      }
    }
  }

  const globalHooks = join(configDir, 'hooks.json');
  if (existsSync(globalHooks)) {
    const gh = readJsonSafe(globalHooks);
    if (gh && typeof gh === 'object') {
      findWildcardHooksInObject(gh, globalHooks, wildcardHooks);
      for (const val of Object.values(gh)) {
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          findWildcardHooksInObject(val, globalHooks, wildcardHooks);
        }
      }
    }
  }

  const hooksStatus = wildcardHooks.length > 0 ? 'warn' : 'ok';
  return {
    status: hooksStatus,
    skills_count: skillsCount,
    installed_plugins: installedPlugins.sort(),
    mcp_servers: [...serverSet].sort(),
    wildcard_hooks: wildcardHooks,
  };
}

function checkLargeTaskLogs(geminiHome, thresholdMb = 5) {
  const thresholdBytes = Math.max(0.1, Number(thresholdMb) || 5) * 1024 * 1024;
  const brainRoots = [
    join(geminiHome, 'antigravity', 'brain'),
    join(geminiHome, 'antigravity-cli', 'brain'),
  ];

  let totalLogs = 0;
  let totalBytes = 0;
  const largeLogs = [];

  for (const brainDir of brainRoots) {
    if (!existsSync(brainDir)) continue;
    let convs = [];
    try {
      convs = readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const conv of convs) {
      if (!conv.isDirectory()) continue;
      const tasksDir = join(brainDir, conv.name, '.system_generated', 'tasks');
      if (!existsSync(tasksDir)) continue;
      let files = [];
      try {
        files = readdirSync(tasksDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.isFile()) continue;
        if (!/^task-.*\.log$/i.test(f.name)) continue;
        const full = join(tasksDir, f.name);
        const st = statSync(full);
        totalLogs += 1;
        totalBytes += st.size;
        if (st.size > thresholdBytes) {
          largeLogs.push({
            path: full,
            file: basename(full),
            conv_id: conv.name,
            bytes: st.size,
            mb: Number((st.size / (1024 * 1024)).toFixed(2)),
          });
        }
      }
    }
  }

  largeLogs.sort((a, b) => b.bytes - a.bytes);
  return {
    status: largeLogs.length > 0 ? 'warn' : 'ok',
    threshold_mb: Number(thresholdMb) || 5,
    total_task_logs: totalLogs,
    total_bytes: totalBytes,
    total_mb: Number((totalBytes / (1024 * 1024)).toFixed(2)),
    large_logs: largeLogs,
  };
}

function readTailText(filePath, maxBytes = 4096) {
  let fd = -1;
  try {
    const st = statSync(filePath);
    const readBytes = Math.min(st.size, maxBytes);
    if (readBytes <= 0) return { size: st.size, text: '' };
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(readBytes);
    readSync(fd, buf, 0, readBytes, st.size - readBytes);
    return { size: st.size, text: buf.toString('utf8') };
  } catch {
    return { size: 0, text: '' };
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch {}
    }
  }
}

function checkChannels(geminiHome, env = process.env) {
  const issues = [];
  const mailboxDir = join(geminiHome, 'config', 'plugins', 'mailbox-notify');
  const mailbox = {
    installed: existsSync(mailboxDir),
    status: 'not_installed',
    upstream_ok: null,
    smart_digest: null,
    recent_error: '',
    log_kb: 0,
  };
  if (mailbox.installed) {
    mailbox.status = 'ok';
    const upstreamDir = env.AGY_MAILBOX_NOTIFY_DIR || resolve(mailboxDir, '..');
    mailbox.upstream_ok = existsSync(join(upstreamDir, 'index.js'));
    if (!mailbox.upstream_ok) {
      mailbox.status = 'warn';
      issues.push('mailbox_upstream_missing');
    }
    const mbCfg = readJsonSafe(join(mailboxDir, 'config.json'));
    if (mbCfg && typeof mbCfg === 'object') {
      if (typeof mbCfg.smartDigest === 'boolean') mailbox.smart_digest = mbCfg.smartDigest;
    }
    const logCandidates = [
      join(geminiHome, 'antigravity', 'plugin_data', 'mailbox-notify', 'notify.log'),
      join(mailboxDir, '.state', 'notify.log'),
    ];
    for (const lp of logCandidates) {
      if (!existsSync(lp)) continue;
      const tail = readTailText(lp, 4096);
      mailbox.log_kb = Number((tail.size / 1024).toFixed(1));
      const recentLines = tail.text.split(/\r?\n/).filter(Boolean).slice(-10);
      if (recentLines.some((l) => /Missing dsh-mailbox-notify/i.test(l))) {
        mailbox.recent_error = 'missing_upstream';
        mailbox.status = 'warn';
        issues.push('mailbox_recent_missing_upstream');
      } else if (recentLines.some((l) => /Worker error/i.test(l))) {
        mailbox.recent_error = 'worker_error';
        mailbox.status = 'warn';
        issues.push('mailbox_recent_worker_error');
      }
      if (tail.size > 256 * 1024) {
        issues.push('mailbox_log_large');
        if (mailbox.status === 'ok') mailbox.status = 'warn';
      }
      break;
    }
  }

  const desktopRoot = String(env.AGY_DESKTOP_ROOT || '').trim();
  const desktopUi = String(env.AGY_DESKTOP_UI || '').trim();
  const desktop = {
    root_configured: Boolean(desktopRoot),
    root_valid: null,
    global_relay_warning: desktopUi === 'relay',
    status: 'ok',
  };
  if (desktopRoot) {
    const validName = /^agy-desktop-[a-z0-9_-]{4,}$/i.test(basename(desktopRoot));
    desktop.root_valid = validName && existsSync(desktopRoot);
    if (!desktop.root_valid) {
      desktop.status = 'warn';
      issues.push('desktop_root_invalid');
    }
  }
  if (desktop.global_relay_warning) {
    desktop.status = 'warn';
    issues.push('desktop_ui_global_relay');
  }

  const gemlatchSkillScript = join(geminiHome, 'config', 'skills', 'gemlatch-web', 'scripts', 'mcp-server.mjs');
  const gemlatchMcp = {
    skill_installed: existsSync(gemlatchSkillScript),
    registered: false,
    script_exists: false,
    status: 'ok',
  };
  const mcpCandidates = [
    join(geminiHome, 'config', 'mcp_config.json'),
    join(geminiHome, 'antigravity', 'mcp_config.json'),
  ];
  for (const mp of mcpCandidates) {
    const obj = readJsonSafe(mp);
    const gl = obj?.mcpServers?.gemlatch;
    if (gl && typeof gl === 'object') {
      gemlatchMcp.registered = true;
      const targetArg = Array.isArray(gl.args) ? String(gl.args[0] || '') : '';
      gemlatchMcp.script_exists = targetArg ? existsSync(targetArg) : false;
      break;
    }
  }
  if (gemlatchMcp.registered && !gemlatchMcp.script_exists) {
    gemlatchMcp.status = 'warn';
    issues.push('gemlatch_mcp_broken_path');
  }

  const status = [mailbox.status, desktop.status, gemlatchMcp.status].includes('warn') ? 'warn' : 'ok';
  return { status, issues, mailbox_notify: mailbox, desktop_relay: desktop, gemlatch_mcp: gemlatchMcp };
}

function sha256Short(filePath) {
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

function readTextSafe(filePath) {
  try {
    return stripBom(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function checkManagedRuleMarkers(text) {
  if (typeof text !== 'string') return { valid: false, reason: 'missing' };
  const bMatches = text.match(/<!-- AGY-KIT:BEGIN -->/g) || [];
  const eMatches = text.match(/<!-- AGY-KIT:END -->/g) || [];
  if (bMatches.length === 0 && eMatches.length === 0) return { valid: false, reason: 'no_markers' };
  if (bMatches.length !== 1 || eMatches.length !== 1) return { valid: false, reason: 'malformed_markers' };
  if (text.indexOf(RULE_END_MARKER) <= text.indexOf(RULE_BEGIN_MARKER)) return { valid: false, reason: 'markers_out_of_order' };
  return { valid: true, reason: 'ok' };
}

function highestLevelOf(levels) {
  if (levels.l5_used) return 'L5';
  if (levels.l4_verified) return 'L4';
  if (levels.l3_loaded) return 'L3';
  if (levels.l2_configured) return 'L2';
  if (levels.l1_installed) return 'L1';
  return 'L0';
}

function compareFilePairs(pairs) {
  let installedAll = true;
  let checkedCount = 0;
  let comparedCount = 0;
  let matchedCount = 0;
  const mismatched = [];
  const missing = [];
  for (const pair of pairs) {
    checkedCount += 1;
    if (!existsSync(pair.dst)) {
      installedAll = false;
      missing.push(pair.label);
      continue;
    }
    if (pair.src && existsSync(pair.src)) {
      comparedCount += 1;
      const hSrc = sha256Short(pair.src);
      const hDst = sha256Short(pair.dst);
      if (hSrc && hDst && hSrc === hDst) {
        matchedCount += 1;
      } else {
        mismatched.push(pair.label);
      }
    }
  }
  const hashMatch = comparedCount === 0 ? null : mismatched.length === 0;
  return { installedAll, checkedCount, comparedCount, matchedCount, hashMatch, missing, mismatched };
}

function scanTokenGuardStates(geminiHome, cutoffMs) {
  const stateFiles = [];
  const brainDir = join(geminiHome, 'antigravity', 'brain');
  if (existsSync(brainDir)) {
    try {
      for (const ent of readdirSync(brainDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const scDir = join(brainDir, ent.name, 'scratch');
        if (!existsSync(scDir)) continue;
        try {
          for (const f of readdirSync(scDir)) {
            if (/^\.token_guard_v2_[0-9a-f]+\.json$/i.test(f)) {
              stateFiles.push(join(scDir, f));
            }
          }
        } catch {}
      }
    } catch {}
  }
  const pluginStateDir = join(geminiHome, 'config', 'plugins', 'token-guard', '.state');
  if (existsSync(pluginStateDir)) {
    try {
      for (const f of readdirSync(pluginStateDir)) {
        if (/\.json$/i.test(f)) stateFiles.push(join(pluginStateDir, f));
      }
    } catch {}
  }

  let recentCalls = 0;
  let lastUsedMs = 0;
  let hasModelTracking = false;
  for (const sf of stateFiles) {
    let mtimeMs = 0;
    try { mtimeMs = statSync(sf).mtimeMs; } catch { continue; }
    const obj = readJsonSafe(sf);
    if (!obj || typeof obj !== 'object') continue;
    if (Object.hasOwn(obj, 'lastModel') || Object.hasOwn(obj, 'modelSwitchDrops')) {
      hasModelTracking = true;
    }
    const ts = Math.max(Number(obj.lastTs) || 0, mtimeMs);
    if (ts > lastUsedMs) lastUsedMs = ts;
    if (ts >= cutoffMs) {
      recentCalls += Math.max(0, Number(obj.calls) || 0);
    }
  }
  return {
    total_state_files: stateFiles.length,
    recent_calls: recentCalls,
    last_used_at: lastUsedMs > 0 ? new Date(lastUsedMs).toISOString() : null,
    has_model_tracking: hasModelTracking,
  };
}

function scanRecentTranscriptUsage(geminiHome, cutoffMs, maxSessions = 40) {
  const usage = {
    agy_run_brief: { calls: 0, success: null, fail: null, lastTs: 0 },
    agy_map_resume: { calls: 0, success: null, fail: null, lastTs: 0 },
    agy_read: { calls: 0, success: null, fail: null, lastTs: 0 },
    gemlatch_mcp_channel: { calls: 0, success: null, fail: null, lastTs: 0 },
    gemlatch_quiet_background: { calls: 0, success: null, fail: null, lastTs: 0 },
    page_qa: { calls: 0, success: null, fail: null, lastTs: 0 },
  };
  let activeSessions = 0;
  const brainDir = join(geminiHome, 'antigravity', 'brain');
  if (!existsSync(brainDir)) return { usage, active_sessions: 0, scanned_files: 0 };

  const files = [];
  try {
    for (const ent of readdirSync(brainDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const logPath = join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (!existsSync(logPath)) continue;
      try {
        const st = statSync(logPath);
        if (st.mtimeMs >= cutoffMs) {
          files.push({ logPath, mtimeMs: st.mtimeMs, size: st.size });
        }
      } catch {}
    }
  } catch {}

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const targetFiles = files.slice(0, maxSessions);
  activeSessions = files.length;

  const patterns = [
    ['agy_run_brief', /agy-run\.ps1|agy-brief\.mjs/i],
    ['agy_map_resume', /agy-map\.mjs|agy-resume\.mjs/i],
    ['agy_read', /agy-read\.mjs/i],
    ['gemlatch_mcp_channel', /gemlatch-cli\.mjs|run-gemlatch\.ps1|run-swarm\.ps1|"gemlatch_/i],
    ['gemlatch_quiet_background', /--backend\s+background|background-text\.mjs/i],
    ['page_qa', /page-qa\.mjs/i],
  ];
  const CHUNK_SIZE = 65536;
  const MAX_LINE_BYTES = 4 * 1024 * 1024;

  const recordHit = (key, ts) => {
    const slot = usage[key];
    slot.calls += 1;
    if (ts > slot.lastTs) slot.lastTs = ts;
  };

  for (const f of targetFiles) {
    let fd;
    try {
      fd = openSync(f.logPath, 'r');
      let pos = 0;
      let parts = [];
      let lineBytes = 0;
      let skipHuge = false;
      while (pos < f.size) {
        const buf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, f.size - pos));
        const n = readSync(fd, buf, 0, buf.length, pos);
        if (n <= 0) break;
        let start = 0;
        while (start < n) {
          const nl = buf.subarray(0, n).indexOf(10, start);
          const end = nl < 0 ? n : nl;
          const sliceLen = end - start;
          lineBytes += sliceLen;
          if (!skipHuge) {
            if (lineBytes > MAX_LINE_BYTES) {
              skipHuge = true;
              parts = [];
            } else if (sliceLen > 0) {
              parts.push(Buffer.from(buf.subarray(start, end)));
            }
          }
          if (nl < 0) break;
          if (!skipHuge && parts.length > 0) {
            const line = Buffer.concat(parts).toString('utf8').trim();
            if (line) {
              try {
                const row = JSON.parse(line);
                const rowTs = Date.parse(row?.created_at || row?.timestamp || '') || f.mtimeMs;
                if (rowTs >= cutoffMs) {
                  // 仅统计命令工具的命令行参数或 MCP 工具名，避免误把 write_file/edit_file 正文计为真实调用
                  const matchToolCall = (tcName, argsObj) => {
                    const name = String(tcName || '');
                    if (/^gemlatch_/i.test(name)) {
                      recordHit('gemlatch_mcp_channel', rowTs);
                      return;
                    }
                    if (!/run_command|shell|bash|pwsh|powershell|exec/i.test(name)) return;
                    let parsedArgs = argsObj;
                    if (typeof argsObj === 'string' && argsObj.trim().startsWith('{')) {
                      try { parsedArgs = JSON.parse(argsObj); } catch {}
                    }
                    const cmdText = typeof parsedArgs === 'string'
                      ? parsedArgs
                      : String(parsedArgs?.CommandLine ?? parsedArgs?.command ?? parsedArgs?.cmd ?? '');
                    if (!cmdText) return;
                    for (const [key, re] of patterns) {
                      if (re.test(cmdText)) recordHit(key, rowTs);
                    }
                  };
                  if (Array.isArray(row?.tool_calls)) {
                    for (const tc of row.tool_calls) {
                      matchToolCall(tc?.name || tc?.function?.name || '', tc?.arguments ?? tc?.args ?? tc?.function?.arguments);
                    }
                  } else if (typeof row?.type === 'string' && /TOOL_CALL|COMMAND|FUNCTION_CALL/i.test(row.type)) {
                    matchToolCall(row?.name || 'run_command', row?.command ?? row?.arguments ?? row?.args);
                  }
                }
              } catch {}
            }
          }
          parts = [];
          lineBytes = 0;
          skipHuge = false;
          start = nl + 1;
        }
        pos += n;
      }
    } catch {} finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch {}
      }
    }
  }

  return { usage, active_sessions: activeSessions, scanned_files: targetFiles.length };
}

function scanGemlatchJobs(geminiHome, cutoffMs) {
  const dirs = [
    join(geminiHome, 'antigravity', 'plugin_data', 'gemlatch-jobs'),
    join(geminiHome, 'config', 'skills', 'gemlatch-web', '.jobs'),
  ];
  let calls = 0;
  let success = 0;
  let fail = 0;
  let syntheticExcluded = 0;
  let lastTs = 0;
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    try {
      for (const f of readdirSync(dir)) {
        if (!/\.json$/i.test(f)) continue;
        const p = join(dir, f);
        let mtimeMs = 0;
        try { mtimeMs = statSync(p).mtimeMs; } catch { continue; }
        const obj = readJsonSafe(p);
        if (!obj || typeof obj !== 'object') continue;
        // 严禁把模拟/测试/dry_run 记录计入真实使用成功。
        if (obj.status === 'dry_run' || obj.is_synthetic === true || obj.synthetic === true || obj.fixture === true || /^fixture/i.test(String(obj.job_id || ''))) {
          syntheticExcluded += 1;
          continue;
        }
        const ts = Date.parse(obj.updated_at || obj.created_at || '') || mtimeMs;
        if (ts > lastTs) lastTs = ts;
        if (ts >= cutoffMs) {
          calls += 1;
          if (obj.stage === 'verified' || obj.stage === 'content_approved' || obj.status === 'completed' || obj.ok === true) success += 1;
          else if (obj.status === 'failed' || obj.ok === false) fail += 1;
        }
      }
    } catch {}
  }
  return { calls, success: calls > 0 ? success : null, fail: calls > 0 ? fail : null, syntheticExcluded, lastTs };
}

function scanInstallDrift(configDir, resolvedRepo) {
  const manifestPath = join(configDir, '.state', 'agy-install-manifest.json');
  const manifest = readJsonSafe(manifestPath);
  const drifted = [];
  const requiredModules = [
    'skills/gemlatch-web/scripts/extract-core.mjs',
    'skills/gemlatch-web/scripts/progress-state.mjs',
    'skills/gemlatch-web/scripts/batch-runner.mjs',
    'skills/gemlatch-web/scripts/run-background-batch.ps1',
    'skills/gemlatch-web/scripts/web-auth.mjs',
    'skills/gemlatch-web/scripts/web-circuit.mjs',
    'skills/gemlatch-web/scripts/recover-chat.mjs',
    'skills/gemlatch-web/scripts/batch-ledger.mjs',
    'skills/gemlatch-web/scripts/desktop-relay.mjs',
    'skills/gemlatch-web/scripts/diagnose-ttft.mjs',
  ];
  // 旧清单沿用固定模块检查。明确跳过网页组件的新安装不应被判为混装。
  const missingRequired = manifest?.gemlatch_managed === false ? []
    : requiredModules.filter((rel) => !existsSync(join(configDir, rel)));
  if (!manifest?.files || typeof manifest.files !== 'object' ||
      Array.isArray(manifest.files) || !Object.keys(manifest.files).length) {
    const present = existsSync(manifestPath);
    return {
      manifest_exists: present,
      release_version: null,
      install_ready: false,
      bundle_ready: false,
      status_bucket: present ? 'invalid_manifest' : missingRequired.length > 0 ? 'mixed_not_ready' : 'unknown',
      drifted_skipped: [],
      missing_required: missingRequired,
      checked: 0,
      drifted: present ? [{ file: '安装清单', reason: 'invalid_manifest' }] : drifted,
    };
  }
  const driftedSkipped = Array.isArray(manifest.drifted_skipped) ? manifest.drifted_skipped : [];
  let checked = 0;
  for (const [relKey, deployedHash] of Object.entries(manifest.files)) {
    if (!/^(scripts|skills|plugins)\//.test(relKey) ||
        /[\\:\x00-\x1f]/.test(relKey) || relKey.split('/').some(p => !p || p === '.' || p === '..')) {
      drifted.push({ file: '[无效清单项]', reason: 'invalid_path' });
      continue;
    }
    const absDst = join(configDir, relKey);
    if (!existsSync(absDst)) {
      if (!missingRequired.includes(relKey)) missingRequired.push(relKey);
      continue;
    }
    try {
      if (!statSync(absDst).isFile()) throw new Error('not_file');
      const curHash = createHash('sha256').update(readFileSync(absDst)).digest('hex').toLowerCase();
      checked += 1;
      if (!/^[a-f0-9]{64}$/i.test(deployedHash || '')) {
        drifted.push({ file: relKey, reason: 'invalid_hash' });
      } else if (curHash !== String(deployedHash).toLowerCase()) {
        drifted.push({ file: relKey, reason: 'local_modified_since_install' });
      } else if (resolvedRepo) {
        const repoMap = relKey.startsWith('skills/gemlatch-web/scripts/')
          ? join(resolvedRepo, 'gemlatch-web', relKey.slice('skills/gemlatch-web/scripts/'.length))
          : (relKey === 'skills/gemlatch-web/SKILL.md' ? join(resolvedRepo, 'gemlatch-web', 'skill', 'SKILL.md') : join(resolvedRepo, relKey));
        if (existsSync(repoMap)) {
          const repoHash = createHash('sha256').update(readFileSync(repoMap)).digest('hex').toLowerCase();
          if (repoHash !== curHash) {
            drifted.push({ file: relKey, reason: 'repo_newer_or_differs' });
          }
        }
      }
    } catch {
      drifted.push({ file: relKey, reason: 'comparison_failed' });
    }
  }
  const installReady = manifest.install_ready !== false && driftedSkipped.length === 0;
  const bundleReady = installReady && missingRequired.length === 0 && drifted.length === 0;
  const statusBucket = !bundleReady && (driftedSkipped.length > 0 || missingRequired.length > 0 || manifest.install_ready === false)
    ? 'mixed_not_ready'
    : (bundleReady ? 'ready' : 'drifted');
  return {
    manifest_exists: true,
    release_version: manifest.release_version || null,
    install_ready: installReady,
    bundle_ready: bundleReady,
    status_bucket: statusBucket,
    drifted_skipped: driftedSkipped,
    missing_required: missingRequired,
    checked,
    drifted,
  };
}

function checkDesktopComplianceReadOnly(env = process.env) {
  const root = String(env.AGY_DESKTOP_ROOT || '').trim();
  const envConfigured = Boolean(root);
  let dirReady = false;
  let hasStop = false;
  let hasExit = false;
  let hasRestart = false;
  let hasArmed = false;
  if (root && /^agy-desktop-[a-z0-9_-]{4,}$/i.test(basename(root)) && existsSync(root)) {
    try {
      const st = statSync(root);
      dirReady = st.isDirectory();
      if (dirReady) {
        const ents = readdirSync(root);
        hasStop = ents.includes('STOP');
        hasExit = ents.includes('EXIT.json');
        hasRestart = ents.includes('RESTART.json');
        hasArmed = ents.includes('ARMED');
      }
    } catch {
      dirReady = false;
    }
  }
  return {
    dir_ready: dirReady,
    env_configured: envConfigured,
    mount_authorized: Boolean(dirReady && (hasArmed || env.AGY_DESKTOP_MOUNT_AUTHORIZED === '1')),
    queue_armed: hasArmed,
    has_stop: hasStop,
    has_exit: hasExit,
    has_restart: hasRestart,
  };
}

function hasDefaultBringToFront(filePath) {
  const text = readTextSafe(filePath);
  if (text === null) return null;
  const lines = text.split(/\r?\n/);
  return lines.some((l) => {
    const trimmed = l.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) return false;
    return /Page\.bringToFront/.test(trimmed);
  });
}

function hasEncodedCommandInFile(filePath) {
  const text = readTextSafe(filePath);
  if (text === null) return null;
  return /-EncodedCommand/.test(text);
}

export function checkEffective({
  geminiHome = join(os.homedir(), '.gemini'),
  workspace = process.cwd(),
  repoRoot = '',
  days = 7,
  env = process.env,
} = {}) {
  const absGeminiHome = resolve(geminiHome);
  const absWorkspace = resolve(workspace);
  const resolvedRepo = repoRoot
    ? resolve(repoRoot)
    : (existsSync(join(absWorkspace, 'install.ps1')) && existsSync(join(absWorkspace, 'scripts', 'agy-health.mjs'))
        ? absWorkspace
        : '');
  const windowDays = Number.isFinite(days) && days > 0 ? Math.trunc(days) : 7;
  const cutoffMs = Date.now() - windowDays * 86400_000;

  const configDir = join(absGeminiHome, 'config');
  const scriptsDir = join(configDir, 'scripts');
  const glScriptsDir = join(configDir, 'skills', 'gemlatch-web', 'scripts');
  const rulePath = join(configDir, 'GEMINI.md');
  const ruleText = readTextSafe(rulePath);
  const ruleBytes = ruleText !== null ? Buffer.byteLength(ruleText, 'utf8') : 0;
  const ruleMarkerCheck = checkManagedRuleMarkers(ruleText);
  const ruleHasKeyword = (re) => ruleText !== null && re.test(ruleText);

  const verifyFile = join(configDir, '.state', 'agy-effective-verify.json');
  const verifyJson = readJsonSafe(verifyFile);
  const verifyModules = (verifyJson && typeof verifyJson.modules === 'object' && verifyJson.modules) ? verifyJson.modules : {};
  const manualVerifyOk = (id) => Boolean(verifyModules[id] && verifyModules[id].ok === true);

  const tgStates = scanTokenGuardStates(absGeminiHome, cutoffMs);
  const trScan = scanRecentTranscriptUsage(absGeminiHome, cutoffMs);
  const jobScan = scanGemlatchJobs(absGeminiHome, cutoffMs);
  const installDrift = scanInstallDrift(configDir, resolvedRepo);
  const desktopCompliance = checkDesktopComplianceReadOnly(env);

  const srcIfRepo = (rel) => (resolvedRepo ? join(resolvedRepo, rel) : null);

  const makeModule = (spec) => {
    const l4SyntheticSmoke = Boolean(spec.l1 && spec.l2 && spec.l3 && spec.l4);
    const l5RealUsageSuccess = Boolean(spec.l1 && spec.l5 && spec.isSynthetic !== true);
    const levels = {
      l1_installed: Boolean(spec.l1),
      l2_configured: Boolean(spec.l1 && spec.l2),
      l3_loaded: Boolean(spec.l1 && spec.l2 && spec.l3),
      l4_verified: l4SyntheticSmoke,
      l5_used: l5RealUsageSuccess,
      l4_synthetic_smoke: l4SyntheticSmoke,
      l5_real_usage_success: l5RealUsageSuccess,
    };
    const highest = highestLevelOf(levels);
    let usageState = spec.usageState || null;
    if (!usageState) {
      if (!levels.l1_installed) usageState = 'not_installed';
      else if (spec.gapKind === 'needs_attention') usageState = 'needs_attention';
      else if (spec.missingRule) usageState = 'missing_rule';
      else if (levels.l5_used) usageState = 'used';
      else if (levels.l4_verified) usageState = 'idle_no_eligible_tasks';
      else usageState = 'pending_verification';
    }
    const statusBucket = !levels.l1_installed || spec.gapKind === 'needs_attention' || spec.missingRule
      ? 'fault'
      : (levels.l5_used
          ? 'real_used'
          : (levels.l4_verified
              ? 'synthetic_only'
              : (spec.recentCalls > 0 ? 'manual_verify_needed' : 'untriggered')));
    const evidence = {
      source: spec.evidenceSource || (levels.l5_used ? 'runtime_log' : (levels.l4_verified ? 'verify_record' : 'none')),
      timestamp: spec.lastUsedAt ?? (manualVerifyOk(spec.id) ? (verifyModules[spec.id]?.verified_at ?? null) : null),
      kind: levels.l5_used ? 'real_usage' : (levels.l4_verified ? 'synthetic_smoke' : 'none'),
    };
    return {
      id: spec.id,
      name: spec.name,
      highest_level: highest,
      usage_state: usageState,
      status_bucket: statusBucket,
      evidence,
      levels,
      hash_match: spec.hashMatch ?? null,
      recent_calls: spec.recentCalls ?? null,
      success_count: spec.successCount ?? null,
      fail_count: spec.failCount ?? null,
      last_used_at: spec.lastUsedAt ?? null,
      detail: spec.detail || '',
      gap: spec.gap || null,
    };
  };

  const modules = [];

  // 1. global_rules_managed
  {
    const ruleExists = ruleText !== null;
    const ruleSizeOk = ruleExists && ruleBytes <= WARN_RULE_BYTES;
    const l2 = ruleExists && ruleMarkerCheck.valid && ruleSizeOk;
    const l3 = l2;
    const l4 = l3 && (manualVerifyOk('global_rules_managed') || (ruleHasKeyword(/高上下文保模|缓存/) && ruleHasKeyword(/agy-health\.mjs["']?\s+--effective/)));
    const gaps = [];
    if (!ruleExists) gaps.push('缺少全局 GEMINI.md');
    else if (!ruleMarkerCheck.valid) gaps.push(`受管区块标记异常(${ruleMarkerCheck.reason})，可用 install.ps1 -SyncGlobalRules 同步`);
    if (ruleExists && !ruleSizeOk) gaps.push(`规则体积超 15KB (${ruleBytes} bytes)`);
    modules.push(makeModule({
      id: 'global_rules_managed',
      name: '全局受管规则区块',
      l1: ruleExists,
      l2,
      l3,
      l4,
      l5: l2 && trScan.active_sessions > 0,
      recentCalls: trScan.active_sessions,
      lastUsedAt: null,
      detail: ruleExists ? `${ruleBytes} bytes, markers=${ruleMarkerCheck.reason}` : 'missing',
      gap: gaps.length ? gaps.join('；') : null,
      gapKind: (!ruleMarkerCheck.valid && ruleExists) || (ruleExists && !ruleSizeOk) ? 'needs_attention' : undefined,
      usageState: !ruleExists ? 'not_installed' : (!ruleMarkerCheck.valid || !ruleSizeOk) ? 'needs_attention' : (trScan.active_sessions > 0 ? 'used' : 'idle_no_eligible_tasks'),
    }));
  }

  // 2. token_guard
  {
    const hookSrc = srcIfRepo('plugins/token-guard/scripts/hook.mjs');
    const hookDst = join(configDir, 'plugins', 'token-guard', 'scripts', 'hook.mjs');
    const manifestDst = join(configDir, 'plugins', 'token-guard', 'plugin.json');
    const hooksJsonDst = join(configDir, 'plugins', 'token-guard', 'hooks.json');
    const cmp = compareFilePairs([
      { label: 'hook.mjs', src: hookSrc, dst: hookDst },
      { label: 'plugin.json', src: srcIfRepo('plugins/token-guard/plugin.json'), dst: manifestDst },
      { label: 'hooks.json', src: srcIfRepo('plugins/token-guard/hooks.json'), dst: hooksJsonDst },
    ]);
    const hooksObj = readJsonSafe(hooksJsonDst);
    const hasPreInv = Boolean(
      hooksObj &&
      typeof hooksObj === 'object' &&
      (Array.isArray(hooksObj?.hooks?.PreInvocation) && hooksObj.hooks.PreInvocation.length > 0 ||
        Object.values(hooksObj).some((v) => v && typeof v === 'object' && Array.isArray(v.PreInvocation) && v.PreInvocation.length > 0))
    );
    const hookText = readTextSafe(hookDst) || '';
    const hasCacheAwareCode = /lastModel|modelSwitchDrops/.test(hookText);
    const missingRule = cmp.installedAll && !ruleHasKeyword(/token-guard/);
    const l2 = cmp.installedAll && hasPreInv && !missingRule;
    const l3 = l2 && tgStates.total_state_files > 0;
    const l4 = l3 && (manualVerifyOk('token_guard') || tgStates.total_state_files > 0);
    const l5 = tgStates.recent_calls > 0;
    const gaps = [];
    if (cmp.mismatched.length) gaps.push(`副本与仓库哈希不一致: ${cmp.mismatched.join(', ')}`);
    if (missingRule) gaps.push('GEMINI.md 缺少 token-guard 规则说明');
    if (cmp.installedAll && !hasCacheAwareCode) gaps.push('尚未含缓存感知保模追踪(lastModel/modelSwitchDrops，待 Step 3 实现)');
    modules.push(makeModule({
      id: 'token_guard',
      name: 'token-guard 上下文守卫',
      l1: cmp.installedAll,
      l2,
      l3,
      l4,
      l5,
      hashMatch: cmp.hashMatch,
      missingRule,
      recentCalls: tgStates.recent_calls,
      lastUsedAt: tgStates.last_used_at,
      detail: `state_files=${tgStates.total_state_files}, cache_aware_code=${hasCacheAwareCode}`,
      gap: gaps.length ? gaps.join('；') : null,
      gapKind: cmp.mismatched.length ? 'needs_attention' : undefined,
    }));
  }

  // 3. agy_run_brief
  {
    const runDst = join(scriptsDir, 'agy-run.ps1');
    const briefDst = join(scriptsDir, 'agy-brief.mjs');
    const cmp = compareFilePairs([
      { label: 'agy-run.ps1', src: srcIfRepo('scripts/agy-run.ps1'), dst: runDst },
      { label: 'agy-brief.mjs', src: srcIfRepo('scripts/agy-brief.mjs'), dst: briefDst },
    ]);
    const hasRule = ruleHasKeyword(/agy-run\.ps1|agy-brief\.mjs/);
    const missingRule = cmp.installedAll && !hasRule;
    const encodedFlag = hasEncodedCommandInFile(runDst);
    const l2 = cmp.installedAll && hasRule;
    const l3 = l2;
    const l4 = l3 && manualVerifyOk('agy_run_brief');
    const u = trScan.usage.agy_run_brief;
    const gaps = [];
    if (cmp.mismatched.length) gaps.push(`副本与仓库哈希不一致: ${cmp.mismatched.join(', ')}`);
    if (missingRule) gaps.push('GEMINI.md 缺少 agy-run.ps1/agy-brief.mjs 调用规则');
    if (encodedFlag === true) gaps.push('agy-run.ps1 仍使用 -EncodedCommand（待 Step 5 改为临时脚本流式执行）');
    modules.push(makeModule({
      id: 'agy_run_brief',
      name: 'agy-run / agy-brief 长输出摘要',
      l1: cmp.installedAll,
      l2,
      l3,
      l4,
      l5: u.calls > 0,
      hashMatch: cmp.hashMatch,
      missingRule,
      recentCalls: u.calls,
      lastUsedAt: u.lastTs > 0 ? new Date(u.lastTs).toISOString() : null,
      detail: `encoded_command=${encodedFlag}`,
      gap: gaps.length ? gaps.join('；') : null,
      gapKind: cmp.mismatched.length ? 'needs_attention' : undefined,
    }));
  }

  // 4. agy_map_resume
  {
    const cmp = compareFilePairs([
      { label: 'agy-map.mjs', src: srcIfRepo('scripts/agy-map.mjs'), dst: join(scriptsDir, 'agy-map.mjs') },
      { label: 'agy-resume.mjs', src: srcIfRepo('scripts/agy-resume.mjs'), dst: join(scriptsDir, 'agy-resume.mjs') },
    ]);
    const hasRule = ruleHasKeyword(/agy-map\.mjs/) && ruleHasKeyword(/agy-resume\.mjs/);
    const missingRule = cmp.installedAll && !hasRule;
    const l2 = cmp.installedAll && hasRule;
    const l3 = l2;
    const l4 = l3 && manualVerifyOk('agy_map_resume');
    const u = trScan.usage.agy_map_resume;
    const gaps = [];
    if (cmp.mismatched.length) gaps.push(`副本与仓库哈希不一致: ${cmp.mismatched.join(', ')}`);
    if (missingRule) gaps.push('GEMINI.md 缺少 agy-map.mjs 或 agy-resume.mjs 调用规则');
    modules.push(makeModule({
      id: 'agy_map_resume',
      name: 'agy-map / agy-resume 索引续作',
      l1: cmp.installedAll,
      l2,
      l3,
      l4,
      l5: u.calls > 0,
      hashMatch: cmp.hashMatch,
      missingRule,
      recentCalls: u.calls,
      lastUsedAt: u.lastTs > 0 ? new Date(u.lastTs).toISOString() : null,
      detail: `files=${cmp.checkedCount}`,
      gap: gaps.length ? gaps.join('；') : null,
      gapKind: cmp.mismatched.length ? 'needs_attention' : undefined,
    }));
  }

  // 5. agy_read
  {
    const readDst = join(scriptsDir, 'agy-read.mjs');
    const cmp = compareFilePairs([
      { label: 'agy-read.mjs', src: srcIfRepo('scripts/agy-read.mjs'), dst: readDst },
    ]);
    const hasRule = ruleHasKeyword(/agy-read\.mjs/);
    const missingRule = cmp.installedAll && !hasRule;
    const l2 = cmp.installedAll && hasRule;
    const l3 = l2;
    const l4 = l3 && manualVerifyOk('agy_read');
    const u = trScan.usage.agy_read;
    modules.push(makeModule({
      id: 'agy_read',
      name: 'agy-read 智能大文件读取',
      l1: cmp.installedAll,
      l2,
      l3,
      l4,
      l5: u.calls > 0,
      hashMatch: cmp.hashMatch,
      missingRule,
      recentCalls: u.calls,
      lastUsedAt: u.lastTs > 0 ? new Date(u.lastTs).toISOString() : null,
      detail: cmp.installedAll ? 'installed' : 'not_installed',
      gap: cmp.installedAll ? (missingRule ? 'GEMINI.md 缺少 agy-read.mjs 调用规则' : null) : '尚未实现/安装（待 Step 4 落地）',
    }));
  }

  // 6. gemlatch_quiet_background
  {
    const extDst = join(glScriptsDir, 'extract-last-reply.mjs');
    const clnDst = join(glScriptsDir, 'cleanup-chat.mjs');
    const bgDst = join(glScriptsDir, 'background-text.mjs');
    const runGlDst = join(glScriptsDir, 'run-gemlatch.ps1');
    const cmp = compareFilePairs([
      { label: 'background-text.mjs', src: srcIfRepo('gemlatch-web/background-text.mjs'), dst: bgDst },
      { label: 'extract-last-reply.mjs', src: srcIfRepo('gemlatch-web/extract-last-reply.mjs'), dst: extDst },
      { label: 'cleanup-chat.mjs', src: srcIfRepo('gemlatch-web/cleanup-chat.mjs'), dst: clnDst },
      { label: 'run-gemlatch.ps1', src: srcIfRepo('gemlatch-web/run-gemlatch.ps1'), dst: runGlDst },
    ]);
    const extFocus = hasDefaultBringToFront(extDst);
    const clnFocus = hasDefaultBringToFront(clnDst);
    const focusFree = extFocus === false && clnFocus === false;
    const runGlText = readTextSafe(runGlDst) || '';
    const ownershipGuard = /before_chat_ids_verified/.test(runGlText) && /Get-CdpChatSnapshot/.test(runGlText);
    const hasRule = ruleHasKeyword(/--backend (auto|background)|gemlatch-cli\.mjs/);
    const missingRule = cmp.installedAll && !hasRule;
    const l2 = cmp.installedAll && hasRule;
    const l3 = l2;
    const l4 = l3 && focusFree && ownershipGuard;
    const u = trScan.usage.gemlatch_quiet_background;
    const gaps = [];
    if (cmp.mismatched.length) gaps.push(`副本与仓库哈希不一致: ${cmp.mismatched.join(', ')}`);
    if (missingRule) gaps.push('GEMINI.md 缺少后台静默派单规则');
    if (extFocus === true || clnFocus === true) {
      const files = [extFocus === true ? 'extract-last-reply.mjs' : '', clnFocus === true ? 'cleanup-chat.mjs' : ''].filter(Boolean);
      gaps.push(`默认路径仍含 Page.bringToFront: ${files.join(', ')}（待 Step 2 移除）`);
    }
    if (cmp.installedAll && !ownershipGuard) {
      gaps.push('run-gemlatch.ps1 缺少归属证据链基础防误删(before_chat_ids_verified/Get-CdpChatSnapshot)');
    }
    modules.push(makeModule({
      id: 'gemlatch_quiet_background',
      name: '后台静默执行（零抢焦点）',
      l1: cmp.installedAll,
      l2,
      l3,
      l4,
      l5: u.calls > 0,
      hashMatch: cmp.hashMatch,
      missingRule,
      recentCalls: u.calls,
      lastUsedAt: u.lastTs > 0 ? new Date(u.lastTs).toISOString() : null,
      detail: `bring_to_front_extract=${extFocus}, bring_to_front_cleanup=${clnFocus}, ownership_guard=${ownershipGuard}`,
      gap: gaps.length ? gaps.join('；') : null,
      gapKind: (extFocus === true || clnFocus === true || !ownershipGuard || cmp.mismatched.length) ? 'needs_attention' : undefined,
    }));
  }

  // 7. gemlatch_mcp_channel
  {
    const mcpDst = join(glScriptsDir, 'mcp-server.mjs');
    const cliDst = join(glScriptsDir, 'gemlatch-cli.mjs');
    const ensDst = join(glScriptsDir, 'ensure-gemlatch.ps1');
    const cmp = compareFilePairs([
      { label: 'mcp-server.mjs', src: srcIfRepo('gemlatch-web/mcp-server.mjs'), dst: mcpDst },
      { label: 'gemlatch-cli.mjs', src: srcIfRepo('gemlatch-web/gemlatch-cli.mjs'), dst: cliDst },
      { label: 'ensure-gemlatch.ps1', src: srcIfRepo('gemlatch-web/ensure-gemlatch.ps1'), dst: ensDst },
    ]);
    const mcpCfgCandidates = [
      join(configDir, 'mcp_config.json'),
      join(absGeminiHome, 'antigravity', 'mcp_config.json'),
    ];
    let registered = false;
    let scriptOk = false;
    for (const mp of mcpCfgCandidates) {
      const obj = readJsonSafe(mp);
      const gl = obj?.mcpServers?.gemlatch;
      if (gl && typeof gl === 'object') {
        registered = true;
        const targetArg = Array.isArray(gl.args) ? String(gl.args[0] || '') : '';
        scriptOk = Boolean(targetArg && existsSync(targetArg));
        break;
      }
    }
    const ensText = readTextSafe(ensDst) || '';
    const strictNgrok = /public_url/.test(ensText) && /config\.addr/.test(ensText);
    const hasRule = ruleHasKeyword(/gemlatch-cli\.mjs|run-gemlatch\.ps1/);
    const missingRule = cmp.installedAll && !hasRule;
    const l2 = cmp.installedAll && hasRule;
    const l3 = l2 && registered && scriptOk;
    const l4 = l3 && manualVerifyOk('gemlatch_mcp_channel');
    const u = trScan.usage.gemlatch_mcp_channel;
    const totalCalls = u.calls + jobScan.calls;
    const lastTs = Math.max(u.lastTs, jobScan.lastTs);
    const gaps = [];
    if (cmp.mismatched.length) gaps.push(`副本与仓库哈希不一致: ${cmp.mismatched.join(', ')}`);
    if (missingRule) gaps.push('GEMINI.md 缺少 GemLatch 通道分流规则');
    if (!registered) gaps.push('mcp_config.json 未注册 gemlatch MCP');
    else if (!scriptOk) gaps.push('gemlatch MCP 脚本路径失效');
    if (cmp.installedAll && !strictNgrok) gaps.push('ensure-gemlatch.ps1 缺少域名与端口严格校验（待 Step 6 统一）');
    modules.push(makeModule({
      id: 'gemlatch_mcp_channel',
      name: 'GemLatch MCP 与网页通道',
      l1: cmp.installedAll,
      l2,
      l3,
      l4,
      l5: totalCalls > 0,
      hashMatch: cmp.hashMatch,
      missingRule,
      recentCalls: totalCalls,
      successCount: jobScan.success,
      failCount: jobScan.fail,
      lastUsedAt: lastTs > 0 ? new Date(lastTs).toISOString() : null,
      detail: `registered=${registered}, strict_ngrok=${strictNgrok}, jobs=${jobScan.calls}`,
      gap: gaps.length ? gaps.join('；') : null,
      gapKind: (cmp.mismatched.length || (registered && !scriptOk)) ? 'needs_attention' : undefined,
    }));
  }

  // 8. page_qa
  {
    const cmp = compareFilePairs([
      { label: 'page-qa.mjs', src: srcIfRepo('scripts/page-qa.mjs'), dst: join(scriptsDir, 'page-qa.mjs') },
    ]);
    const hasRule = ruleHasKeyword(/page-qa\.mjs/);
    const missingRule = cmp.installedAll && !hasRule;
    const l2 = cmp.installedAll && hasRule;
    const l3 = l2;
    const l4 = l3 && manualVerifyOk('page_qa');
    const u = trScan.usage.page_qa;
    const gaps = [];
    if (cmp.mismatched.length) gaps.push(`副本与仓库哈希不一致: ${cmp.mismatched.join(', ')}`);
    if (missingRule) gaps.push('GEMINI.md 缺少 page-qa.mjs 调用规则');
    modules.push(makeModule({
      id: 'page_qa',
      name: 'page-qa 增量截图验收',
      l1: cmp.installedAll,
      l2,
      l3,
      l4,
      l5: u.calls > 0,
      hashMatch: cmp.hashMatch,
      missingRule,
      recentCalls: u.calls,
      lastUsedAt: u.lastTs > 0 ? new Date(u.lastTs).toISOString() : null,
      detail: `files=${cmp.checkedCount}`,
      gap: gaps.length ? gaps.join('；') : null,
      gapKind: cmp.mismatched.length ? 'needs_attention' : undefined,
    }));
  }

  const gaps = modules.filter((m) => m.gap).map((m) => ({ id: m.id, name: m.name, state: m.usage_state, gap: m.gap }));
  for (const df of installDrift.drifted) {
    gaps.push({ id: 'install_drift', name: '安装热修漂移', state: 'needs_attention', gap: `${df.file} (${df.reason})` });
  }
  if (installDrift.manifest_exists && !installDrift.bundle_ready) {
    gaps.push({
      id: 'bundle_readiness',
      name: '安装套件一致性',
      state: 'needs_attention',
      gap: `bundle_ready=false (${installDrift.status_bucket}) skipped=${installDrift.drifted_skipped.length} missing=${installDrift.missing_required.length}`,
    });
  }
  const summary = {
    total: modules.length,
    installed_count: modules.filter((m) => m.levels.l1_installed).length,
    configured_count: modules.filter((m) => m.levels.l2_configured).length,
    loaded_count: modules.filter((m) => m.levels.l3_loaded).length,
    verified_count: modules.filter((m) => m.levels.l4_verified).length,
    used_count: modules.filter((m) => m.levels.l5_used).length,
    idle_count: modules.filter((m) => m.usage_state === 'idle_no_eligible_tasks').length,
    missing_rule_count: modules.filter((m) => m.usage_state === 'missing_rule').length,
    needs_attention_count: modules.filter((m) => m.usage_state === 'needs_attention').length,
    not_installed_count: modules.filter((m) => m.usage_state === 'not_installed').length,
    synthetic_jobs_excluded: jobScan.syntheticExcluded,
    drift_count: installDrift.drifted.length,
    bundle_ready: installDrift.bundle_ready,
    release_version: installDrift.release_version,
    gaps,
  };

  return {
    window_days: windowDays,
    repo_root: resolvedRepo || null,
    active_sessions_scanned: trScan.scanned_files,
    active_sessions_total: trScan.active_sessions,
    verify_record_exists: Boolean(verifyJson),
    install_drift: installDrift,
    desktop_compliance: desktopCompliance,
    summary,
    modules,
  };
}

export function runHealthAudit({
  workspace = process.cwd(),
  geminiHome = join(os.homedir(), '.gemini'),
  logMb = 5,
  skipVersion = false,
  effective = false,
  repoRoot = '',
  days = 7,
  env = process.env,
} = {}) {
  const absWorkspace = resolve(workspace);
  const absGeminiHome = resolve(geminiHome);

  const versions = checkVersions({ skipVersion });
  const rules = checkRuleFiles(absGeminiHome, absWorkspace);
  const ecosystem = checkSkillsMcpHooks(absGeminiHome);
  const taskLogs = checkLargeTaskLogs(absGeminiHome, logMb);
  const channels = checkChannels(absGeminiHome, env);

  const statuses = [versions.status, rules.status, ecosystem.status, taskLogs.status, channels.status];
  const overallStatus = statuses.includes('critical')
    ? 'critical'
    : statuses.includes('warn')
      ? 'warn'
      : 'ok';

  const result = {
    ok: true,
    read_only: true,
    overall_status: overallStatus,
    workspace: absWorkspace,
    gemini_home: absGeminiHome,
    versions,
    rules,
    ecosystem,
    task_logs: taskLogs,
    channels,
  };
  if (effective) {
    result.effective = checkEffective({
      geminiHome: absGeminiHome,
      workspace: absWorkspace,
      repoRoot,
      days,
      env,
    });
    const ev = buildInstallEvidenceSnapshot(join(absGeminiHome, 'config'), result.effective.modules);
    result.effective.currentInstall = ev.currentInstall;
    result.effective.historical = ev.historical;
    if (result.effective.install_drift.manifest_exists && !result.effective.summary.bundle_ready &&
        result.overall_status === 'ok') result.overall_status = 'warn';
  }
  return result;
}

// 快速判断是否需要展开。不要把工作区路径、日志内容或作业标识带入简版。
export function summarizeHealthAudit(report) {
  const summary = {
    ok: report.ok, read_only: true, overall_status: report.overall_status,
    checks: Object.fromEntries(['versions', 'rules', 'ecosystem', 'task_logs', 'channels']
      .map(key => [key, report[key].skipped ? 'skipped' : report[key].status])),
  };
  if (report.effective) {
    const { install_drift: bundle, summary: s, modules } = report.effective;
    summary.bundle = {
      status: bundle.status_bucket, ready: bundle.bundle_ready, release: bundle.release_version,
      manifest: bundle.manifest_exists, checked: bundle.checked,
      missing: bundle.missing_required.length, drifted: bundle.drifted.length, skipped: bundle.drifted_skipped.length,
    };
    summary.modules = {
      total: s.total, installed: s.installed_count, used: s.used_count,
      attention: modules.filter(m => m.gap).map(m => m.id),
    };
    if (report.effective.currentInstall) {
      summary.currentInstall = report.effective.currentInstall;
    }
    if (report.effective.historical) {
      summary.historical = report.effective.historical;
    }
  }
  if (summary.overall_status !== 'ok' || summary.bundle?.ready === false || summary.modules?.attention.length) {
    summary.hint = '去掉 --short，加 --pretty 查看具体缺口。安装前用 -DryRun 预览。';
  }
  return summary;
}

function badge(status) {
  if (status === 'critical') return '🔴 需立即处理';
  if (status === 'warn') return '🟡 建议优化';
  if (status === 'not_installed' || status === 'skipped') return '⚪ 未安装/跳过';
  return '🟢 正常';
}

export function formatPrettyReport(rep) {
  const lines = [];
  lines.push(`=== Antigravity 只读自检报告 (${badge(rep.overall_status)}) ===`);
  lines.push(`工作区: ${rep.workspace}`);
  lines.push('');
  lines.push(`1. 双线版本检查 (${badge(rep.versions.status)})`);
  lines.push(
    `   - 桌面端 App: ${rep.versions.app.version || '未找到'} (基线 >= ${rep.versions.app.baseline}) -> ${badge(rep.versions.app.status)}`
  );
  if (rep.versions.app.stale_processes?.length) {
    lines.push(`   - 疑似旧进程: ${rep.versions.app.stale_processes.join(', ')}`);
  }
  lines.push(
    `   - agy CLI: ${rep.versions.cli.version || '未安装'} (基线 >= ${rep.versions.cli.baseline}) -> ${badge(rep.versions.cli.status)}`
  );
  lines.push('');
  lines.push(`2. 规则文件 24 KB 截断预警 (${badge(rep.rules.status)})`);
  if (rep.rules.files.length === 0) {
    lines.push('   - 未发现 GEMINI.md / AGENTS.md');
  } else {
    for (const f of rep.rules.files) {
      lines.push(`   - ${f.path}: ${f.kb} KB (${f.bytes} bytes) -> ${badge(f.status)}`);
    }
  }
  lines.push('');
  lines.push(`3. Skills / MCP / Hooks 体检 (${badge(rep.ecosystem.status)})`);
  lines.push(`   - 用户 SKILL.md 总数: ${rep.ecosystem.skills_count}`);
  lines.push(`   - 已装插件 (${rep.ecosystem.installed_plugins.length}): ${rep.ecosystem.installed_plugins.join(', ') || '无'}`);
  lines.push(`   - MCP Servers (${rep.ecosystem.mcp_servers.length}): ${rep.ecosystem.mcp_servers.join(', ') || '无'}`);
  if (rep.ecosystem.wildcard_hooks.length) {
    for (const h of rep.ecosystem.wildcard_hooks) {
      lines.push(`   - 通配热路径钩子告警: ${h.event}[${h.matcher}] @ ${h.file}`);
    }
  } else {
    lines.push('   - 未检测到 * 通配 PreToolUse/PostToolUse 热路径钩子');
  }
  lines.push('');
  lines.push(`4. 后台任务大日志扫描 (>${rep.task_logs.threshold_mb} MB) (${badge(rep.task_logs.status)})`);
  lines.push(`   - task-*.log 总数: ${rep.task_logs.total_task_logs}, 合计 ${rep.task_logs.total_mb} MB`);
  if (rep.task_logs.large_logs.length) {
    for (const l of rep.task_logs.large_logs) {
      lines.push(`   - ${l.mb} MB (${l.conv_id}): ${l.path}`);
    }
  } else {
    lines.push(`   - 无超过 ${rep.task_logs.threshold_mb} MB 的大日志文件`);
  }
  if (rep.channels) {
    lines.push('');
    lines.push(`5. 核心通道与插件就绪检查 (${badge(rep.channels.status)})`);
    const mb = rep.channels.mailbox_notify;
    if (!mb.installed) {
      lines.push('   - mailbox-notify: 未安装');
    } else {
      lines.push(
        `   - mailbox-notify: 上游=${mb.upstream_ok ? '正常' : '缺失'}, smartDigest=${mb.smart_digest === null ? '默认(关)' : mb.smart_digest}, 日志=${mb.log_kb} KB${mb.recent_error ? `, 近期告警=${mb.recent_error}` : ''}`
      );
    }
    const dt = rep.channels.desktop_relay;
    lines.push(
      `   - 桌面接力: AGY_DESKTOP_ROOT=${dt.root_configured ? (dt.root_valid ? '有效' : '无效') : '未配置'}${dt.global_relay_warning ? '（告警: 全局 AGY_DESKTOP_UI=relay 会劫持 --backend auto）' : ''}`
    );
    const gm = rep.channels.gemlatch_mcp;
    lines.push(
      `   - gemlatch MCP: ${gm.registered ? (gm.script_exists ? '已注册' : '路径失效') : gm.skill_installed ? '未注册（可用 install.ps1 -RegisterGemlatchMcp 注册）' : '未安装'}`
    );
  }
  if (rep.effective) {
    const ef = rep.effective;
    const s = ef.summary;
    const stateLabel = (st) => ({
      used: '已使用',
      idle_no_eligible_tasks: '就绪(近N天无适用任务)',
      pending_verification: '待本机验证',
      missing_rule: '缺规则',
      needs_attention: '待修复',
      not_installed: '未安装',
    }[st] || st);
    const mark = (v) => (v ? '✓' : '·');
    lines.push('');
    lines.push(`6. 功能实际生效核验 L1~L5（近 ${ef.window_days} 天，扫描 ${ef.active_sessions_scanned}/${ef.active_sessions_total} 活跃会话）`);
    lines.push(
      `   - 汇总: 总计=${s.total}, 已安装=${s.installed_count}, 已配置=${s.configured_count}, 已加载=${s.loaded_count}, 已验证=${s.verified_count}, 已使用=${s.used_count}, 缺规则=${s.missing_rule_count}, 待修复=${s.needs_attention_count}, 未安装=${s.not_installed_count}, 漂移=${s.drift_count || 0}, 套件就绪=${s.bundle_ready === true ? '是' : s.bundle_ready === false ? '否' : '未知'}(${s.release_version || '未知'}), 排除模拟单=${s.synthetic_jobs_excluded || 0}`
    );
    const drift = ef.install_drift;
    if (drift?.manifest_exists && !drift.bundle_ready) {
      for (const [label, files] of [
        ['缺失', drift.missing_required], ['保留本地修改', drift.drifted_skipped],
        ['差异或无法比对', drift.drifted.map(d => d.file)],
      ]) {
        if (files.length) lines.push(`   - ${label} ${files.length} 项：${files.slice(0, 3).join('、')}${files.length > 3 ? ' 等' : ''}`);
      }
      lines.push('   - 先在仓库运行 .\\install.ps1 -DryRun 核对安装目标和差异，保留本地修改后再修复。');
    }
    if (ef.desktop_compliance) {
      const dc = ef.desktop_compliance;
      lines.push(
        `   - Desktop 四维状态: 目录就绪=${dc.dir_ready}, 环境配置=${dc.env_configured}, 挂载授权=${dc.mount_authorized}, 队列激活=${dc.queue_armed}`
      );
    }
    for (const m of ef.modules) {
      const lv = m.levels;
      const flags = `L1${mark(lv.l1_installed)} L2${mark(lv.l2_configured)} L3${mark(lv.l3_loaded)} L4${mark(lv.l4_verified)} L5${mark(lv.l5_used)}`;
      const hashTxt = m.hash_match === true ? '哈希一致' : m.hash_match === false ? '哈希不一致' : '无对照';
      const usedTxt = m.recent_calls > 0
        ? `近${ef.window_days}天=${m.recent_calls}${m.last_used_at ? ` (${m.last_used_at.slice(0, 10)})` : ''}`
        : `近${ef.window_days}天=0`;
      lines.push(`   - [${m.highest_level}] ${m.name} | ${flags} | ${stateLabel(m.usage_state)} | ${hashTxt} | ${usedTxt}`);
      if (m.gap) lines.push(`       缺口: ${m.gap}`);
    }
  }
  return lines.join('\n');
}

function parseArgs(argv) {
  const opts = {
    workspace: process.cwd(),
    geminiHome: join(os.homedir(), '.gemini'),
    logMb: 5,
    pretty: false,
    skipVersion: false,
    effective: false,
    repoRoot: '',
    days: 7,
    explainTask: '',
    workDb: '',
    targetRoot: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--pretty') opts.pretty = true;
    else if (a === '--short') opts.short = true;
    else if (a === '--skip-version') opts.skipVersion = true;
    else if (a === '--effective') opts.effective = true;
    else if (a === '--explain-task' && i + 1 < argv.length) opts.explainTask = argv[++i];
    else if (a === '--work-db' && i + 1 < argv.length) opts.workDb = argv[++i];
    else if (a === '--target-root' && i + 1 < argv.length) opts.targetRoot = argv[++i];
    else if (a === '--repo-root' && i + 1 < argv.length) opts.repoRoot = argv[++i];
    else if (a === '--days' && i + 1 < argv.length) opts.days = Number(argv[++i]);
    else if (a === '--workspace' && i + 1 < argv.length) opts.workspace = argv[++i];
    else if (a === '--gemini-home' && i + 1 < argv.length) opts.geminiHome = argv[++i];
    else if (a === '--log-mb' && i + 1 < argv.length) opts.logMb = Number(argv[++i]);
    else throw new Error(`未知参数: ${a}`);
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  (async () => {
    try {
      const argv = process.argv.slice(2);
      if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
        console.log(JSON.stringify({
          ok: true, read_only: true,
          usage: 'agy-health.mjs [--short | --pretty] [--skip-version] [--workspace <路径>] [--gemini-home <目录>]',
          effective: '--effective [--days 7] [--repo-root <源码目录>]  核对安装、差异与近期使用证据',
          task: '--explain-task <任务编号> [--work-db <路径>] [--target-root <安装目录>]  解释任务证据',
        }));
        return;
      }
      const opts = parseArgs(argv);
      if (opts.explainTask) {
        const verifyUrl = new URL('./work/verify.mjs', import.meta.url);
        const mod = await import(verifyUrl);
        const explained = mod.explainTaskEffective({
          taskId: opts.explainTask,
          repoRoot: opts.repoRoot || opts.workspace,
          targetRoot: opts.targetRoot || join(opts.geminiHome, 'config'),
          dbPath: opts.workDb || '',
        });
        if (opts.pretty) {
          process.stdout.write(`${explained.data.oneLine}\n最高证实层级: ${explained.data.highestProvenLayer}\n`);
        } else {
          process.stdout.write(JSON.stringify(explained) + '\n');
        }
        return;
      }
      if (opts.targetRoot || opts.workDb) throw new Error('--target-root 和 --work-db 仅用于 --explain-task。体检隔离安装请用 --gemini-home 指定 config 的父目录。');
      if (opts.short && opts.pretty) throw new Error('--short 和 --pretty 请只选一种。');
      const report = runHealthAudit(opts);
      if (opts.pretty) {
        process.stdout.write(formatPrettyReport(report) + '\n');
      } else {
        process.stdout.write(JSON.stringify(opts.short ? summarizeHealthAudit(report) : report) + '\n');
      }
    } catch (err) {
      process.stdout.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + '\n');
      process.exit(1);
    }
  })();
}
