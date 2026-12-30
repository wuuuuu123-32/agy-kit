import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

import {
  createHandoffJob,
  ensureGitLocalExclude,
  inspectJobStatus,
  listJobs,
  readJobResult,
  runDoctor,
} from '../gemlatch-web/handoff.mjs';
import { runHealthAudit } from '../scripts/agy-health.mjs';

function makeTmp(t, prefix = 'agy-hh-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('ensureGitLocalExclude 支持普通仓库、worktree(commondir)、幂等与非 git 目录', (t) => {
  const d = makeTmp(t);

  // 1) 普通 git 仓库
  const repo = path.join(d, 'repo');
  const sub = path.join(repo, 'src');
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n', 'utf8');

  const r1 = ensureGitLocalExclude(sub);
  assert.equal(r1.applied, true);
  assert.equal(r1.already_present, false);
  const excludeContent1 = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
  assert.match(excludeContent1, /\.gemini-handoff\//);
  assert.equal(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), 'node_modules/\n');

  // 幂等不重复追加
  const r2 = ensureGitLocalExclude(repo);
  assert.equal(r2.applied, true);
  assert.equal(r2.already_present, true);
  const excludeLines = fs
    .readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim() === '.gemini-handoff/');
  assert.equal(excludeLines.length, 1);

  // 2) worktree (.git 文件 + commondir)
  const commonGit = path.join(d, 'main-git');
  const wtGit = path.join(commonGit, 'worktrees', 'wt1');
  const wtWork = path.join(d, 'wt1');
  fs.mkdirSync(wtGit, { recursive: true });
  fs.mkdirSync(wtWork, { recursive: true });
  fs.writeFileSync(path.join(wtGit, 'commondir'), '../..\n', 'utf8');
  fs.writeFileSync(path.join(wtWork, '.git'), `gitdir: ${wtGit}\n`, 'utf8');

  const rWt = ensureGitLocalExclude(wtWork);
  assert.equal(rWt.applied, true);
  assert.equal(fs.existsSync(path.join(commonGit, 'info', 'exclude')), true);
  assert.match(fs.readFileSync(path.join(commonGit, 'info', 'exclude'), 'utf8'), /\.gemini-handoff\//);

  // 3) 临时目录可能位于真实工作树内。用合成外层仓库验证交接不会越界写入。
  const outer = path.join(d, 'outer');
  const ceiling = path.join(outer, 'limit');
  const nonGit = path.join(ceiling, 'plain-dir');
  const sentinel = path.join(outer, '.git', 'info', 'exclude');
  fs.mkdirSync(path.dirname(sentinel), { recursive: true });
  fs.writeFileSync(sentinel, 'keep\n');
  fs.mkdirSync(nonGit, { recursive: true });
  const previous = process.env.GIT_CEILING_DIRECTORIES;
  try {
    process.env.GIT_CEILING_DIRECTORIES = [d,ceiling].join(path.delimiter);
    const rPlain = ensureGitLocalExclude(nonGit);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep\n');
    assert.equal(rPlain.applied, false);
    assert.equal(rPlain.reason, 'not_git_repo');
    fs.mkdirSync(path.join(nonGit, '.git'));
    assert.equal(ensureGitLocalExclude(nonGit).applied, true);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep\n');
  } finally {
    if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previous;
  }
});

test('createHandoffJob 单路/Swarm 交接生成、台账脱敏与结果截断读取', (t) => {
  const d = makeTmp(t);
  const repo = path.join(d, 'proj');
  const jobsDir = path.join(d, 'jobs');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });

  const secretPromptMarker = 'SECRET_PROMPT_BODY_中文标记_9981';
  const singleMeta = createHandoffJob({
    workdir: repo,
    prompt: `请执行深度分析并输出报告：${secretPromptMarker}`,
    contextFiles: ['docs/a.md', 'src/index.mjs'],
    mode: 'single',
    jobsDir,
  });

  assert.equal(singleMeta.mode, 'single');
  assert.equal(singleMeta.git_excluded, true);
  assert.equal(fs.existsSync(singleMeta.task_file), true);
  assert.match(fs.readFileSync(singleMeta.task_file, 'utf8'), new RegExp(secretPromptMarker));

  const ledgerPath = path.join(jobsDir, `${singleMeta.job_id}.json`);
  const ledgerRaw = fs.readFileSync(ledgerPath, 'utf8');
  assert.equal(ledgerRaw.includes(secretPromptMarker), false, '台账禁止落盘原始提示词');

  // 模拟超长结果并校验截断读取
  const longText = '中文交付正文_'.repeat(50);
  fs.writeFileSync(singleMeta.out_file, longText, 'utf8');
  const st = inspectJobStatus(singleMeta.job_id, jobsDir);
  assert.equal(st.ok, true);
  assert.equal(st.out_file_info.exists, true);
  assert.ok(st.out_file_info.bytes > 0);

  const readRes = readJobResult(singleMeta.job_id, jobsDir, { maxChars: 120 });
  assert.equal(readRes.ok, true);
  assert.equal(readRes.truncated, true);
  assert.equal(readRes.content.length, 120);
  assert.equal(readRes.total_chars, longText.length);

  // Swarm 模式生成 manifest.json 并脱敏落账
  const swarmMarker = 'SWARM_PROMPT_SECRET_7741';
  const swarmMeta = createHandoffJob({
    workdir: repo,
    mode: 'swarm',
    maxParallel: 2,
    tasks: [
      { id: 't1', prompt: `分析模块一 ${swarmMarker}`, template: 'recon', context_files: ['a.md'] },
      { id: 't2', prompt: `复核模块二 ${swarmMarker}`, template: 'review' },
    ],
    jobsDir,
  });

  assert.equal(swarmMeta.mode, 'swarm');
  assert.equal(swarmMeta.task_count, 2);
  assert.equal(swarmMeta.max_parallel, 2);
  assert.ok(swarmMeta.batch_id.startsWith('agy_'));
  assert.equal(fs.existsSync(swarmMeta.manifest_file), true);
  const swarmLedgerRaw = fs.readFileSync(path.join(jobsDir, `${swarmMeta.job_id}.json`), 'utf8');
  assert.equal(swarmLedgerRaw.includes(swarmMarker), false);

  const jobs = listJobs(jobsDir, 10);
  assert.equal(jobs.length, 2);
});

test('runDoctor 离线服务探活、严格脱敏与 runner.lock 独占锁识别', async (t) => {
  const d = makeTmp(t);
  const runtimeDir = path.join(d, '.runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  const keyFile = path.join(runtimeDir, 'secret.key');
  const secretValue = 'TOP_SECRET_KEY_VALUE_DO_NOT_LEAK';
  const fakeNgrok = 'https://private-leak-check.ngrok-free.dev';
  fs.writeFileSync(keyFile, secretValue, 'utf8');

  const cfgPath = path.join(d, 'config.json');
  const lockPath = path.join(runtimeDir, 'runner.lock');

  // Mock HTTP servers (/health, /api/tunnels, /json/version) + TCP proxy
  const proxySrv = net.createServer((sock) => sock.end());
  await new Promise((res) => proxySrv.listen(0, '127.0.0.1', res));
  t.after(() => proxySrv.close());
  const proxyPort = proxySrv.address().port;

  const gwPort = await new Promise((res) => {
    const srv = http.createServer((req, resp) => {
      resp.setHeader('Content-Type', 'application/json');
      if (req.url === '/health') {
        resp.end(JSON.stringify({ status: 'ok', delegate: true, version: '0.7.2', tools: 14, root: d }));
        return;
      }
      if (req.url === '/api/tunnels') {
        resp.end(JSON.stringify({ tunnels: [{ public_url: fakeNgrok, config: { addr: `http://localhost:${gwPort}` } }] }));
        return;
      }
      if (req.url === '/json/version') {
        resp.end(JSON.stringify({ Browser: 'Chrome/132.0.0.0' }));
        return;
      }
      resp.statusCode = 404;
      resp.end('{}');
    });
    t.after(() => srv.close());
    srv.listen(0, '127.0.0.1', () => res(srv.address().port));
  });

  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      keyFile,
      ngrokUrl: fakeNgrok,
      gatewayPort: gwPort,
      cdpPort: gwPort,
      proxyHost: '127.0.0.1',
      proxyPort,
    }),
    'utf8'
  );

  const docIdle = await runDoctor({
    configPath: cfgPath,
    healthUrl: `http://127.0.0.1:${gwPort}/health`,
    tunnelsUrl: `http://127.0.0.1:${gwPort}/api/tunnels`,
    cdpUrl: `http://127.0.0.1:${gwPort}/json/version`,
  });

  assert.equal(docIdle.ok, true);
  assert.equal(docIdle.gateway_version_ok, true);
  assert.equal(docIdle.ngrok_ok, true);
  assert.equal(docIdle.cdp_ok, true);
  assert.equal(docIdle.proxy_ok, true);
  assert.equal(docIdle.runner_lock_state, 'idle');

  const docStr = JSON.stringify(docIdle);
  assert.equal(docStr.includes(secretValue), false, 'doctor 禁止泄露密钥');
  assert.equal(docStr.includes(fakeNgrok), false, 'doctor 禁止泄露 ngrokUrl 原文');

  // 使用真实 PowerShell FileShare.None 锁住 runner.lock，验证 doctor 返回 locked
  const psHold = [
    `$fs = [IO.File]::Open('${lockPath.replaceAll("'", "''")}', 'OpenOrCreate', 'ReadWrite', 'None')`,
    '[Console]::Out.WriteLine("LOCKED")',
    '[Console]::Out.Flush()',
    'Start-Sleep -Seconds 10',
    '$fs.Dispose()',
  ].join('; ');
  const locker = spawn('powershell.exe', ['-NoProfile', '-Command', psHold]);
  t.after(() => {
    try { locker.kill(); } catch {}
  });
  const rl = createInterface({ input: locker.stdout });
  const firstLine = (await once(rl, 'line', { signal: AbortSignal.timeout(5000) }))[0];
  assert.equal(firstLine.trim(), 'LOCKED');

  const docLocked = await runDoctor({
    configPath: cfgPath,
    healthUrl: `http://127.0.0.1:${gwPort}/health`,
    tunnelsUrl: `http://127.0.0.1:${gwPort}/api/tunnels`,
    cdpUrl: `http://127.0.0.1:${gwPort}/json/version`,
  });
  assert.equal(docLocked.runner_lock_state, 'locked');
  locker.kill();
});

test('gemlatch-cli.mjs prepare / delegate --dry-run / jobs / status / read 离线闭环', (t) => {
  const d = makeTmp(t);
  const workdir = path.join(d, 'ws');
  const jobsDir = path.join(d, 'jobs');
  fs.mkdirSync(path.join(workdir, '.git'), { recursive: true });

  const cliPath = path.resolve('gemlatch-web/gemlatch-cli.mjs');
  const runCli = (args) => {
    const r = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', timeout: 8000 });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return JSON.parse(r.stdout);
  };

  const dry = runCli([
    'delegate',
    '--workdir', workdir,
    '--jobs-dir', jobsDir,
    '--prompt', 'CLI_DRY_RUN_中文测试_SECRET',
    '--context-file', 'a.md',
    '--required-section', '一、结论',
    '--dry-run',
  ]);

  assert.equal(dry.ok, true);
  assert.equal(dry.dry_run, true);
  assert.match(dry.command_preview, /run-gemlatch\.ps1/);
  assert.equal(JSON.stringify(dry).includes('CLI_DRY_RUN_中文测试_SECRET'), false);

  const jobId = dry.job.job_id;
  fs.writeFileSync(dry.job.out_file, '交付结果正文内容', 'utf8');

  const jobsRes = runCli(['jobs', '--jobs-dir', jobsDir]);
  assert.equal(jobsRes.ok, true);
  assert.equal(jobsRes.jobs.length, 1);
  assert.equal(jobsRes.jobs[0].job_id, jobId);

  const stRes = runCli(['status', jobId, '--jobs-dir', jobsDir]);
  assert.equal(stRes.ok, true);
  assert.equal(stRes.out_file_info.exists, true);

  const readRes = runCli(['read', jobId, '--jobs-dir', jobsDir]);
  assert.equal(readRes.ok, true);
  assert.equal(readRes.content, '交付结果正文内容');
});

test('gemlatch-web/mcp-server.mjs 支持中文 Content-Length 粘包与 6 工具调用', (t) => {
  const d = makeTmp(t);
  const workdir = path.join(d, 'mcp-ws');
  const jobsDir = path.join(d, 'mcp-jobs');
  fs.mkdirSync(path.join(workdir, '.git'), { recursive: true });

  const frame = (obj) => {
    const s = JSON.stringify(obj);
    return `Content-Length: ${Buffer.byteLength(s)}\r\n\r\n${s}`;
  };

  const chinesePrompt = '中文粘包MCP测试🌱_不落台账';
  const payload =
    frame({ jsonrpc: '2.0', id: '初始化🌱', method: 'initialize', params: {} }) +
    frame({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) +
    frame({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'gemlatch_prepare_handoff',
        arguments: { workdir, jobs_dir: jobsDir, prompt: chinesePrompt },
      },
    }) +
    JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'gemlatch_jobs', arguments: { jobs_dir: jobsDir } },
    }) +
    '\n';

  const r = spawnSync(process.execPath, [path.resolve('gemlatch-web/mcp-server.mjs')], {
    input: payload,
    encoding: 'utf8',
    timeout: 8000,
  });
  assert.equal(r.status, 0, r.stderr);

  const responses = r.stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  assert.equal(responses.length, 4);
  assert.equal(responses[0].id, '初始化🌱');
  assert.equal(responses[1].result.tools.length, 6);

  const prepBody = JSON.parse(responses[2].result.content[0].text);
  assert.equal(prepBody.ok, true);
  assert.equal(prepBody.job.git_excluded, true);

  const jobsBody = JSON.parse(responses[3].result.content[0].text);
  assert.equal(jobsBody.ok, true);
  assert.equal(jobsBody.jobs.length, 1);
  assert.equal(JSON.stringify(jobsBody).includes(chinesePrompt), false);
});

test('scripts/agy-health.mjs 严格只读检测 24KB 截断、通配 Hook、大日志与保护 *.db', (t) => {
  const d = makeTmp(t);
  const gHome = path.join(d, '.gemini');
  const ws = path.join(d, 'ws');
  const convDbDir = path.join(gHome, 'antigravity', 'conversations');
  const brainTasksDir = path.join(gHome, 'antigravity', 'brain', 'conv-heavy-1', '.system_generated', 'tasks');
  const badPluginDir = path.join(gHome, 'config', 'plugins', 'bad-hook');
  const skillDir = path.join(gHome, 'config', 'skills', 'demo');

  fs.mkdirSync(convDbDir, { recursive: true });
  fs.mkdirSync(brainTasksDir, { recursive: true });
  fs.mkdirSync(badPluginDir, { recursive: true });
  fs.mkdirSync(skillDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  // 保护 *.db
  const dbPath = path.join(convDbDir, 'test.db');
  fs.writeFileSync(dbPath, 'SQLITE_MOCK_HEADER', 'utf8');
  const dbStatBefore = fs.statSync(dbPath);

  // 规则体积预警：16KB warn + 25KB critical
  fs.writeFileSync(path.join(gHome, 'config', 'GEMINI.md'), 'A'.repeat(16 * 1024), 'utf8');
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), 'B'.repeat(25 * 1024), 'utf8');

  // Skill、含 env 密钥的 mcp_config.json 与通配 PostToolUse Hook
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# demo\n', 'utf8');
  fs.writeFileSync(
    path.join(gHome, 'antigravity', 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        demo_mcp: { command: 'node', env: { API_SECRET: 'DO_NOT_EMIT_SECRET_999' } },
      },
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(badPluginDir, 'hooks.json'),
    JSON.stringify({ 'bad-hook': { PostToolUse: [{ matcher: '*' }] } }),
    'utf8'
  );

  // 6 MB 大日志
  fs.writeFileSync(path.join(brainTasksDir, 'task-9.log'), Buffer.alloc(6 * 1024 * 1024, 'L'));

  const rep = runHealthAudit({
    workspace: ws,
    geminiHome: gHome,
    logMb: 5,
    skipVersion: true,
  });

  assert.equal(rep.ok, true);
  assert.equal(rep.read_only, true);
  assert.equal(rep.overall_status, 'critical');
  assert.equal(rep.rules.status, 'critical');
  assert.ok(rep.rules.files.some((f) => f.status === 'warn' && f.path.endsWith('GEMINI.md')));
  assert.ok(rep.rules.files.some((f) => f.status === 'critical' && f.path.endsWith('AGENTS.md')));
  assert.equal(rep.ecosystem.status, 'warn');
  assert.equal(rep.ecosystem.skills_count, 1);
  assert.deepEqual(rep.ecosystem.mcp_servers, ['demo_mcp']);
  assert.equal(rep.ecosystem.wildcard_hooks.length, 1);
  assert.equal(rep.task_logs.status, 'warn');
  assert.equal(rep.task_logs.large_logs.length, 1);
  assert.equal(rep.task_logs.large_logs[0].conv_id, 'conv-heavy-1');

  const repStr = JSON.stringify(rep);
  assert.equal(repStr.includes('DO_NOT_EMIT_SECRET_999'), false);

  const dbStatAfter = fs.statSync(dbPath);
  assert.equal(dbStatAfter.size, dbStatBefore.size);
  assert.equal(dbStatAfter.mtimeMs, dbStatBefore.mtimeMs);
});
