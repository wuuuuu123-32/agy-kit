// 严格只读的 Antigravity 环境体检脚本：不修改/删除任何文件，不触碰 *.db，不输出敏感密钥。
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import os from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const WARN_RULE_BYTES = 15360; // 15 KB
const CRITICAL_RULE_BYTES = 24576; // 24 KB 截断上限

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

export function runHealthAudit({
  workspace = process.cwd(),
  geminiHome = join(os.homedir(), '.gemini'),
  logMb = 5,
  skipVersion = false,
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

  return {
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
  return lines.join('\n');
}

function parseArgs(argv) {
  const opts = {
    workspace: process.cwd(),
    geminiHome: join(os.homedir(), '.gemini'),
    logMb: 5,
    pretty: false,
    skipVersion: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--pretty') opts.pretty = true;
    else if (a === '--skip-version') opts.skipVersion = true;
    else if (a === '--workspace' && i + 1 < argv.length) opts.workspace = argv[++i];
    else if (a === '--gemini-home' && i + 1 < argv.length) opts.geminiHome = argv[++i];
    else if (a === '--log-mb' && i + 1 < argv.length) opts.logMb = Number(argv[++i]);
    else throw new Error(`未知参数: ${a}`);
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const report = runHealthAudit(opts);
    if (opts.pretty) {
      process.stdout.write(formatPrettyReport(report) + '\n');
    } else {
      process.stdout.write(JSON.stringify(report) + '\n');
    }
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + '\n');
    process.exit(1);
  }
}
