// 仅限本仓库。路径只参与依赖路由匹配，执行命令来自固定白名单清单。
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const contracts = ['tests/p1-acceptance.mjs', 'tests/p1-contracts.mjs'];

const groups = [
  {
    name: 'course-and-diagnose',
    files: ['scripts/course-check.mjs', 'scripts/diagnose.ps1', 'tests/course-check.mjs'],
    args: ['--test', 'tests/course-check.mjs', ...contracts],
  },
  {
    name: 'agy-map',
    files: ['scripts/agy-map.mjs', 'tests/agy-map.mjs'],
    args: ['tests/agy-map.mjs', 'scripts/agy-map.mjs'],
    contracts: true,
  },
  {
    name: 'agy-brief',
    files: ['scripts/agy-brief.mjs', 'tests/brief.mjs'],
    args: ['tests/brief.mjs', 'scripts/agy-brief.mjs'],
    contracts: true,
  },
  {
    name: 'verify-and-gate',
    files: [
      'skills/autonomous-verify-loop/SKILL.md',
      'skills/autonomous-verify-loop/scripts/auto-verify.mjs',
      'skills/autonomous-verify-loop/scripts/receipts.mjs',
      'plugins/quality-gate/scripts/hook.mjs',
      'tests/autonomous-verify.mjs',
      'tests/quality-gate.mjs',
    ],
    args: ['--test', 'tests/autonomous-verify.mjs', 'tests/quality-gate.mjs', 'tests/v202-notice.mjs'],
  },
  {
    name: 'agy-read',
    files: ['scripts/agy-read.mjs', 'scripts/core/read-batch.mjs', 'tests/v190-step4.mjs'],
    args: ['--test', 'tests/v190-step4.mjs'],
  },
  {
    name: 'read-benchmark',
    files: ['tests/agy-read-bench.mjs'],
    args: ['tests/agy-read-bench.mjs'],
  },
  {
    name: 'codex-bridge',
    files: [
      'plugins/tandem-codex/scripts/mcp-server.mjs',
      'plugins/tandem-codex/skills/tandem/SKILL.md',
      ...['review-queue','review-picker','tools','jobs','routing','runtime','rpc','worker',
        'quota','evidence','policy','constants','store','errors','crypto','build-info']
        .map(name => 'plugins/tandem-codex/scripts/bridge/' + name + '.mjs'),
      'tests/codex-bridge.mjs','tests/codex-origin-review.mjs','tests/codex-bridge-fake-server.mjs',
      'tests/codex-bridge-acceptance.fixture.json',
    ],
    tests: ['tests/codex-bridge.mjs','tests/codex-origin-review.mjs','tests/v2-links.mjs'],
  },
  {
    name: 'selection-contracts',
    files: ['tests/v202-matrix.mjs'],
    tests: ['tests/v202-matrix.mjs','tests/p1-contracts.mjs'],
  },
  {
    name: 'control-center',
    files: ['scripts/work/control-center.mjs', 'tests/evolution-and-control-center.mjs'],
    args: ['--test', 'tests/evolution-and-control-center.mjs', 'tests/daily-cli.mjs'],
  },
  {
    name: 'memory-and-proposals',
    files: [
      'scripts/work/memory-candidates.mjs', 'scripts/work/memory-staging.mjs', 'scripts/work/proposals.mjs', 'scripts/work/proposal-common.mjs',
      'plugins/personal-memory/rules/AGENTS.md', 'plugins/personal-memory/scripts/memory-core.mjs', 'plugins/personal-memory/scripts/mcp-server.mjs', 'tests/memory-and-quota.mjs',
    ],
    tests: ['tests/memory-and-quota.mjs', 'tests/evolution-and-control-center.mjs', 'tests/daily-cli.mjs'],
  },
  {
    name: 'pair-metrics',
    files: ['scripts/bench/agy-pairs.mjs', 'tests/p1-contracts.mjs'],
    tests: ['tests/p1-contracts.mjs'],
  },
  {
    name: 'work-and-index',
    files: [
      'scripts/work/scope.mjs',
      'scripts/work/index-query.mjs',
      'scripts/work/maintenance.mjs',
      'scripts/work/tasks.mjs',
      'scripts/work/continuity.mjs',
      'scripts/work/snapshot.mjs',
      'scripts/work/evidence.mjs',
      'scripts/work/reconcile.mjs',
      'scripts/work/adapters.mjs',
      'scripts/work/db.mjs',
      'scripts/work/redact.mjs',
      'scripts/work/build-id.mjs',
      'scripts/cli/args.mjs',
      'scripts/cli/help.mjs',
      'scripts/agy-work.mjs',
      'tests/daily-cli.mjs',
      'tests/work-foundation.mjs',
      'tests/continuity.mjs',
      'tests/evolution-and-control-center.mjs',
      'tests/v2-contracts.mjs',
      'tests/v201-regressions.mjs',
    ],
    tests: [
      'tests/daily-cli.mjs',
      'tests/work-foundation.mjs',
      'tests/continuity.mjs',
      'tests/evolution-and-control-center.mjs',
      'tests/v2-contracts.mjs',
      'tests/v201-regressions.mjs',
      'tests/v202-return.mjs',
    ],
  },
  {
    name: 'health-and-evidence',
    files: [
      'scripts/agy-health.mjs',
      'scripts/health/adoption.mjs',
      'scripts/health/format.mjs',
      'scripts/health/jobs.mjs',
      'scripts/health/manifest.mjs',
      'scripts/page-qa.mjs',
      'tests/handoff-health.mjs',
      'tests/v202-health.mjs',
      'tests/v190-step1.mjs',
    ],
    tests: [
      'tests/handoff-health.mjs',
      'tests/daily-cli.mjs',
      'tests/v190-step1.mjs',
      'tests/v2-contracts.mjs',
      'tests/v201-regressions.mjs',
      'tests/v202-health.mjs',
      'tests/v192-reliability-and-recovery.mjs',
    ],
  },
  {
    name: 'relay-monitor',
    files: [
      'gemlatch-web/relay-scan.mjs','gemlatch-web/relay-host.mjs','gemlatch-web/desktop-relay.mjs',
      'gemlatch-web/relay-watch.mjs','gemlatch-web/relay-journal.mjs','gemlatch-web/relay-policy.mjs',
      'tests/relay-host.mjs','tests/relay-continue.mjs','tests/relay-watch.mjs',
      'tests/relay-m1.mjs','tests/relay-m2.mjs','tests/relay-r2.mjs','tests/v202-p2-opt.mjs',
    ],
    tests: [
      'tests/relay-host.mjs','tests/relay-continue.mjs','tests/relay-watch.mjs','tests/relay-m1.mjs',
      'tests/relay-m2.mjs','tests/relay-r2.mjs','tests/v194-desktop-relay.mjs','tests/v202-p2-opt.mjs',
    ],
  },
  {
    name: 'relay-and-receipts',
    files: [
      'gemlatch-web/cli/receipt.mjs',
      'gemlatch-web/relay/meta.mjs',
      'gemlatch-web/gemlatch-cli.mjs',
      'gemlatch-web/desktop-relay.mjs',
      'gemlatch-web/relay-scan.mjs',
      'gemlatch-web/relay-host.mjs',
      'tests/v192-reliability-and-recovery.mjs',
      'tests/v193-batch-and-cleanup.mjs',
      'tests/v194-desktop-relay.mjs',
      'tests/relay-m4.mjs',
    ],
    tests: [
      'tests/v192-reliability-and-recovery.mjs',
      'tests/v193-batch-and-cleanup.mjs',
      'tests/v194-desktop-relay.mjs',
      'tests/relay-m4.mjs',
      'tests/v201-regressions.mjs',
    ],
  },
  {
    name: 'notify-policy',
    files: [
      'plugins/mailbox-notify/scripts/notice-policy.mjs',
      'plugins/mailbox-notify/scripts/digest.mjs',
      'plugins/mailbox-notify/scripts/worker.mjs',
      'plugins/mailbox-notify/scripts/hook.mjs',
      'tests/v202-notice.mjs',
    ],
    tests: ['tests/v2-contracts.mjs', 'tests/v201-regressions.mjs', 'tests/quality-gate.mjs', 'tests/v202-notice.mjs'],
  },
  {
    name: 'docs-only',
    prefixes: ['docs/'],
    files: ['README.md', 'CHANGELOG.md', 'tests/v2-links.mjs', 'skills/autonomous-verify-loop/SKILL.md'],
    tests: ['tests/v2-links.mjs'],
  },
  {
    name: 'managed-rule-sync',
    files: ['rules/GEMINI.example.md','tests/v190-step2.mjs'],
    tests: ['tests/v190-step1.mjs', 'tests/v190-step2.mjs'],
  },
  {
    name: 'runtime-skills-rules',
    files: ['skills/agy-workflow/SKILL.md', 'rules/GEMINI.example.md'],
    tests: ['tests/p1-contracts.mjs', 'tests/v2-links.mjs'],
  },
];

const exactRoutes = new Map();
for (const group of groups) {
  for (const file of group.files || []) {
    if (!exactRoutes.has(file)) exactRoutes.set(file, []);
    exactRoutes.get(file).push(group);
  }
}

function matchGroups(file) {
  const norm = String(file || '').replace(/\\/g, '/');
  if (exactRoutes.has(norm)) return exactRoutes.get(norm);
  // 共享底座、安装器、打包器及未知文件一律返回 null → 触发全量
  if (/^(?:install\.ps1|scripts\/core\/|plugins\/mcp-frames\.mjs|tests\/check\.ps1|scripts\/agy-regress\.mjs)/.test(norm)) {
    return null;
  }
  const byPrefix = groups.filter((g) => (g.prefixes || []).some((p) => norm.startsWith(p)) && /\.(?:md|txt)$/i.test(norm));
  return byPrefix.length ? byPrefix : null;
}

const full = ['powershell.exe', 'pwsh.exe'].map((shell) => [
  shell, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'tests/check.ps1',
]);

export function plan(files, release = false, { fastDual = false } = {}) {
  if (release) return { mode: 'full', reason: 'release', commands: full };
  if (fastDual) {
    return {
      mode: 'fast-dual',
      reason: 'explicit_development_check',
      commands: [full[1], [...full[0], '-HostOnly']],
    };
  }
  if (!files || !files.length) return { mode: 'full', reason: 'no_delta', commands: full };

  const activeSet = new Set();
  for (const f of files) {
    const matched = matchGroups(f);
    if (!matched) {
      return { mode: 'full', reason: 'shared_or_unknown', triggerFile: f, commands: full };
    }
    for (const g of matched) activeSet.add(g);
  }

  const active = groups.filter((g) => activeSet.has(g));
  const mergedTests = new Set();
  const extraCommands = [];
  const seenExtra = new Set();

  for (const g of active) {
    if (Array.isArray(g.tests)) {
      for (const tf of g.tests) mergedTests.add(tf);
    } else if (Array.isArray(g.args)) {
      if (g.args[0] === '--test') {
        for (const tf of g.args.slice(1)) mergedTests.add(tf);
      } else {
        const cmd = ['node', ...g.args];
        const key = JSON.stringify(cmd);
        if (!seenExtra.has(key)) { seenExtra.add(key); extraCommands.push(cmd); }
      }
    }
  }
  if (active.some((g) => g.contracts)) {
    for (const tf of contracts) mergedTests.add(tf);
  }

  const commands = [];
  if (mergedTests.size > 0) {
    commands.push(['node', '--test', ...mergedTests]);
  }
  commands.push(...extraCommands);
  return { mode: 'focused', groups: active.map((g) => g.name), commands };
}

function changes() {
  const files = new Set();
  // --no-renames 会同时列出删除的旧路径和新增的新路径，确保重命名按旧新双路径匹配。
  for (const args of [
    ['diff', '--no-renames', '--name-only', '-z', 'HEAD', '--'],
    ['ls-files', '--others', '--exclude-standard', '-z'],
  ]) {
    const result = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
    if (result.status !== 0) return [];
    for (const f of result.stdout.split('\0')) if (f) files.add(f);
  }
  return [...files];
}

export function execute(selected, run = spawnSync) {
  let exit = 0;
  for (const [command, ...args] of selected.commands) {
    const r = run(command === 'node' ? process.execPath : command, args, {
      cwd: root,
      windowsHide: true,
      stdio: 'inherit',
    });
    const code = r?.error ? 127 : (r?.status === 0 ? 0 : (r?.status ?? 1));
    if (code !== 0 && !exit) exit = code;
  }
  return exit;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const usage = 'agy-regress.mjs [--fast-dual] [--release] [--run]  默认仅输出计划，--run 串行执行；--fast-dual 供日常开发去重（pwsh 7 全量 + PS 5.1 仅宿主），--release 始终强制双 Shell 全量回归。';
  if (args.includes('--help')) console.log(JSON.stringify({ usage }));
  else if (args.some((a) => !['--run', '--release', '--fast-dual'].includes(a))) {
    console.error(`${usage}\n示例：node scripts/agy-regress.mjs --fast-dual --run`);
    process.exitCode = 2;
  } else {
    const selected = plan(changes(), args.includes('--release'), { fastDual: args.includes('--fast-dual') });
    console.log(JSON.stringify(selected));
    if (args.includes('--run')) process.exitCode = execute(selected);
  }
}
