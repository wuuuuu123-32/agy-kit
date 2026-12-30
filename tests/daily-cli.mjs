import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync, execFileSync } from 'node:child_process';
import { startTask, detectWorkspaceMeta } from '../scripts/work/tasks.mjs';
import { showSnapshot } from '../scripts/work/snapshot.mjs';
import { gitContext } from '../scripts/work/git-context.mjs';
import { buildControlCenterSnapshot, renderControlCenterView } from '../scripts/work/control-center.mjs';
import { explainTaskEffective } from '../scripts/work/verify.mjs';

function setup(t) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agy daily-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 4 }));
  const dbPath = path.join(workspace, 'work.sqlite');
  const opts = { dbPath, configPath: path.join(workspace, 'absent') };
  function run(cli, argv, input = '', expected = 0) {
    const result = spawnSync(process.execPath, [path.resolve(cli), ...argv], {
      cwd: workspace, encoding: 'utf8', input, windowsHide: true, timeout: 10000,
      env: { ...process.env, AGY_WORK_DB: dbPath, AGY_WORK_HOME: workspace, AGY_RESUME_HOME: workspace },
    });
    assert.equal(result.status, expected, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { workspace, opts, run };
}

test('批量精读真实 CLI 先帮助、限制标准输入、部分失败非零且不生成读取状态', t=>{
  const {workspace}=setup(t);
  const call=(input,args=['--batch','--stdin','--json'],expected=0)=>{
    const r=spawnSync(process.execPath,[path.resolve('scripts/agy-read.mjs'),...args],{
      cwd:workspace,encoding:'utf8',windowsHide:true,timeout:10000,input,
      env:{...process.env,TMP:workspace,TEMP:workspace,TMPDIR:workspace},
    });
    assert.equal(r.status,expected,r.stderr);
    return JSON.parse(r.stdout);
  };
  const sample=call('{',['--batch','--help']).batchExample;
  fs.mkdirSync(path.join(workspace,'scripts'));
  fs.writeFileSync(path.join(workspace,sample.items[0].file),'中文');
  assert.equal(call(JSON.stringify(sample)).items[0].text,'1: 中文');
  assert.deepEqual(fs.readdirSync(workspace),['scripts']);
  const mixed={items:[...sample.items,{id:'missing',file:'missing',mode:'outline'}]};
  const result=call(JSON.stringify(mixed),undefined,1);
  assert.equal(result.ok,false);
  assert.equal(result.items[0].text,'1: 中文');
  assert.equal(result.items[1].error,'file_not_found');
  assert.equal(call(' '.repeat(65537),undefined,2).error,'batch_input_too_large');
  assert.equal(call('{',undefined,2).error,'invalid_batch');
  assert.equal(call('', ['--batch','--json'],2).error,'invalid_argument');
  assert.equal(call('{}', ['--batch','--stdin','--json','--state-dir','.'],2).error,'invalid_argument');
});

test('帮助在命令执行前返回，无需 Git、工作库、网页账户或标准输入', t => {
  const { workspace, run } = setup(t);
  for (const [cli, args] of [
    ['scripts/agy-work.mjs', ['task', 'clear', '--stdin']],
    ['scripts/agy-health.mjs', ['--effective']],
    ['scripts/agy-read.mjs', []],
    ['scripts/agy-map.mjs', []],
    ['scripts/agy-brief.mjs', []],
    ['scripts/agy-regress.mjs', ['--run']],
    ['scripts/agy-resume.mjs', ['clear']],
    ['gemlatch-web/gemlatch-cli.mjs', ['delegate']],
  ]) {
    const result = run(cli, [...args, '--help'], '{');
    assert.ok(result.usage || result.data?.usage);
  }
  assert.deepEqual(fs.readdirSync(workspace), []);
});

test('无效参数不执行操作，显式 false 不启用布尔开关', t => {
  const { run, workspace } = setup(t);
  const cli = 'scripts/agy-work.mjs';
  for (const flags of [['--db'], ['--workspace'], ['--activate', 'maybe'], ['--stdin']]) {
    assert.equal(run(cli, ['task', 'start', ...flags], '[]', 1).code, 'INVALID_INPUT');
  }
  assert.equal(run(cli, ['task', 'pickup', '--workspace', workspace, '--observeJobs', 'false'], '', 1).code, 'NO_HISTORY');
  assert.deepEqual(fs.readdirSync(workspace), []);
});

test('PowerShell BOM 管道下允许提问，产物索引只登记一次', t => {
  const { workspace } = setup(t);
  const cfg = path.join(workspace, 'fixture.json');
  fs.writeFileSync(cfg, JSON.stringify({ questionTimeoutMs: 0, approvalTimeoutMs: 0, notifySubagents: false }));
  function hook(file, payload) {
    const r = spawnSync(process.execPath, [path.resolve(file)], {
      input: '\uFEFF' + JSON.stringify(payload), encoding: 'utf8', windowsHide: true, timeout: 10000,
      env: { ...process.env, PLUGIN_DATA: workspace, AGY_MAILBOX_NOTIFY_DIR: workspace, AGY_MAILBOX_NOTIFY_CONFIG: cfg },
    });
    assert.equal(r.status, 0);
    return JSON.parse(r.stdout);
  }
  assert.deepEqual(hook('plugins/mailbox-notify/scripts/hook.mjs', {
    hookEventName: 'PreToolUse', toolCall: { name: 'ask_question' },
  }), { decision: 'allow' });
  assert.deepEqual(hook('plugins/open-artifacts/scripts/track-hook.mjs', {
    hookEventName: 'PostToolUse', toolCall: { name: 'write_file', args: { path: 'result.txt' } },
  }), {});
  assert.equal(JSON.parse(fs.readFileSync(path.join(workspace, 'artifacts-index.jsonl'), 'utf8')).path, 'result.txt');
});

test('简版快照优先显示受阻项，保留编号、范围和未展开提示，完整模式仍可查', t => {
  const { workspace, opts, run } = setup(t);
  for (let i = 0; i < 9; i++) {
    assert.ok(startTask({ workspace, taskId: 'T-' + i, title: '任务' + i, state: i ? 'active' : 'blocked' }, opts).ok);
  }
  const before = fs.readFileSync(opts.dbPath);
  const cli = 'scripts/agy-work.mjs';
  const brief = run(cli, ['snapshot', 'show', '--short']).data;
  assert.equal(brief.scanned, 9);
  assert.equal(brief.needsAttention, 1);
  assert.equal(brief.tasks.length, 5);
  assert.equal(brief.truncated, true);
  assert.match(brief.summary, /^\[T-0\].*等待核实/);
  const full = run(cli, ['snapshot', 'show', '--short', 'false']).data;
  assert.equal(full.tasks.length, 9);
  const single = run(cli, ['snapshot', 'show', '--short', 'T-1']).data;
  assert.deepEqual(single.tasks.map(t => t.taskId), ['T-1']);
  const other = path.join(workspace, 'other database.sqlite');
  assert.equal(run(cli, ['snapshot', 'show', '--db=' + other]).data.tasks.length, 0);
  assert.ok(!fs.existsSync(other));
  assert.equal(run(cli, ['task', 'clear', 'T-1'], '', 1).code, 'INVALID_INPUT');
  assert.equal(run(cli, ['task', 'clear', '--workspace', workspace], '', 1).code, 'INVALID_INPUT');
  assert.equal(run(cli, ['task', 'clear', '--db='], '', 1).code, 'INVALID_INPUT');
  assert.ok(JSON.stringify(brief).length < JSON.stringify(full).length);
  assert.match(showSnapshot({ workspace, taskId: 'absent' }, opts).data.summary, /未找到指定任务/);
  assert.deepEqual(fs.readFileSync(opts.dbPath), before);
});

test('Git 子目录保留工作区身份，分支名和分离 HEAD 保持兼容', t => {
  const { workspace } = setup(t);
  const git = (...args) => execFileSync('git', args, { cwd: workspace, windowsHide: true, stdio: 'pipe', encoding: 'utf8' }).trim();
  const sub = path.join(workspace, 'sub');
  fs.mkdirSync(sub);
  assert.equal(detectWorkspaceMeta(sub).isGit, false);
  git('init', '-b', 'feat/日常');
  git('-c', 'user.name=test', '-c', 'user.email=test.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'test');
  const head = git('rev-parse', 'HEAD');
  assert.equal(detectWorkspaceMeta(sub).gitBranch, 'feat/日常');
  assert.equal(detectWorkspaceMeta(sub).gitHead, head);
  assert.equal(fs.realpathSync(gitContext(sub).repo), fs.realpathSync(path.join(workspace, '.git')));
  git('switch', '--detach');
  assert.equal(detectWorkspaceMeta(sub).gitBranch, '@' + head.slice(0, 8));
});

test('控制中心按完整数据分组，简版保留计数、取消状态和记录时间', t => {
  const { workspace, opts, run } = setup(t);
  for (let i = 0; i < 8; i++) {
    assert.ok(startTask({ workspace, taskId: 'X-' + i, title: '样例' + i,
      state: i === 0 ? 'cancelled' : i === 1 ? 'done' : 'active' }, opts).ok);
  }
  const full = buildControlCenterSnapshot({ workspace }, opts);
  const small = run('scripts/agy-work.mjs', ['snapshot', 'control-center', '--short']);
  assert.deepEqual(small.data.counts, { awaitingUser: 0, needsAttention: 0, inProgress: 6, resumable: 0, recentlyDone: 1, cancelled: 1 });
  assert.equal(small.data.controlCenterText, full.data.controlCenterText);
  assert.match(small.data.controlCenterText, /已取消 1 件.*样例0/);
  assert.match(small.data.controlCenterText, /本地记录更新至/);
  assert.equal(small.data.lastRecordAt, Math.max(...full.data.tasks.map(t => t.updatedAt)));
  assert.ok(!('tasks' in small.data) && !('groups' in small.data));
});

test('异常工作库与工作区不匹配不能显示为空记录', t => {
  const { workspace, opts } = setup(t);
  fs.writeFileSync(opts.dbPath, 'broken');
  for (const args of [{ workspace }, { workspace, workspaceKey: 'other' }]) {
    const report = buildControlCenterSnapshot(args, opts);
    assert.equal(report.ok, false);
    const view = renderControlCenterView(report, { clientCapabilities: { ui: true } });
    for (const s of [view.text, view.html]) {
      assert.match(s, /无法核实|不匹配/);
      assert.doesNotMatch(s, /暂无任务记录/);
    }
  }
  assert.equal(fs.readFileSync(opts.dbPath, 'utf8'), 'broken');
});

test('生效证据缺失时不推断已安装、已派单或已采纳，不改工作库', t => {
  const { workspace, opts } = setup(t);
  const taskId = 'fixture';
  const probes = { hostProbes: [{ sessionId: 'one', buildId: 'v' }] };
  const unknown = explainTaskEffective({ ...probes, taskId, dbPath: opts.dbPath });
  assert.equal(unknown.data.loadedStatus, 'unknown');
  assert.equal(unknown.data.installedMatch, null);
  assert.match(unknown.data.oneLine, /缺少可比对/);
  assert.deepEqual(fs.readdirSync(workspace), []);
  assert.ok(startTask({ workspace, taskId, title: '示例' }, opts).ok);
  const before = fs.readdirSync(workspace);
  const matched = { ...probes, taskId, dbPath: opts.dbPath, codeBuildId: 'v', installedBuildId: 'v' };
  assert.match(explainTaskEffective(matched).data.oneLine, /缺少本次调用记录/);
  assert.deepEqual(fs.readdirSync(workspace), before);
  const guessed = explainTaskEffective({ ...matched, taskEvidence: {
    invocation: { status: 'skipped' }, result: { completed: true, retrieved: true, adopted: true, proven: true },
  } });
  assert.notEqual(guessed.data.highestProvenLayer, 'L5_result');
  const broken = path.join(workspace, 'other.db');
  fs.writeFileSync(broken, 'bad');
  assert.match(explainTaskEffective({ ...matched, dbPath: broken }).data.oneLine, /无法核实/);
  assert.equal(fs.readFileSync(broken, 'utf8'), 'bad');
});

test('体检精简回执隐藏本地路径，损坏清单显示异常', t => {
  const { workspace, run } = setup(t);
  const dir = path.join(workspace, 'config', '.state');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agy-install-manifest.json'), '{');
  const args = ['--skip-version', '--effective', '--gemini-home', workspace];
  const brief = run('scripts/agy-health.mjs', [...args, '--short']);
  const full = run('scripts/agy-health.mjs', args);
  assert.equal(brief.bundle.status, 'invalid_manifest');
  assert.equal(brief.checks.versions, 'skipped');
  assert.equal(brief.bundle.ready, false);
  assert.equal(brief.modules.total, full.effective.modules.length);
  assert.notEqual(brief.overall_status, 'ok');
  assert.ok(!JSON.stringify(brief).includes(path.basename(workspace)));
});

test('M1 分层帮助、示例覆盖、前置旗标与无副作用错参恢复', async t => {
  const { workspace, run } = setup(t);
  const { WORK_GROUPS } = await import('../scripts/cli/help.mjs');
  const cli = 'scripts/agy-work.mjs';

  // 1) 三层帮助：根 -> 组 -> 具体操作
  const rootHelp = run(cli, ['--help']);
  assert.ok(rootHelp.data.groups.task && rootHelp.data.groups.snapshot && rootHelp.data.examples.length >= 1);

  const taskHelp = run(cli, ['task', '--help']);
  assert.equal(taskHelp.data.group, 'task');
  assert.ok(taskHelp.data.actions.pickup && taskHelp.data.actions.clear);

  const pickupHelp = run(cli, ['--short', 'task', 'pickup', '--help']);
  assert.equal(pickupHelp.data.group, 'task');
  assert.equal(pickupHelp.data.action, 'pickup');
  assert.ok(Array.isArray(pickupHelp.data.examples) && pickupHelp.data.examples.length >= 1);

  const clearHelp = run(cli, ['task', 'clear', '--help']);
  assert.equal(clearHelp.data.group, 'task');
  assert.equal(clearHelp.data.action, 'clear');
  assert.ok(clearHelp.data.risk);

  // 2) 全部公开操作均具备至少一条示例，且不得包含会触发 SCOPE_REQUIRED/INVALID_INPUT 的相对 --workspace .
  for (const [g, spec] of Object.entries(WORK_GROUPS)) {
    for (const [a, meta] of Object.entries(spec.actions)) {
      assert.ok(Array.isArray(meta.examples) && meta.examples.length >= 1, `缺少示例: ${g} ${a}`);
      assert.ok(meta.usage && meta.summary, `缺少 usage/summary: ${g} ${a}`);
      for (const ex of meta.examples) {
        assert.doesNotMatch(ex, /--workspace\s+\.(?:\s|$)/, `示例不应使用相对路径 --workspace .: ${g} ${a} -> ${ex}`);
      }
    }
  }

  // 3) 错参立即失败并给出单条正确示例（不倾倒整份帮助文档）
  const badFlags = run(cli, ['task', 'pickup', '--unknown-flag'], '', 1);
  assert.equal(badFlags.code, 'INVALID_INPUT');
  assert.match(badFlags.data.example, /task pickup/);
  assert.ok(!('groups' in badFlags.data) && !('actions' in badFlags.data));

  const badConflict = run(cli, ['task', 'pickup', '--workspace', workspace, '--stdin'], JSON.stringify({ workspace: 'C:/other' }), 1);
  assert.equal(badConflict.code, 'INVALID_INPUT');
  assert.match(badConflict.data.example, /task pickup/);

  const badCourse = run('scripts/course-check.mjs', ['--help']);
  assert.equal(badCourse.ok, true);
  assert.ok(badCourse.examples.length >= 1);

  const badPageQa = run('scripts/page-qa.mjs', ['--help']);
  assert.equal(badPageQa.ok, true);
  assert.ok(badPageQa.examples.length >= 1);

  // 3b) R5: 从错误返回值直接提取真实 example，并在隔离工作区（含空格路径）实际执行通过
  const tokenizeReturnedExample = (example) => {
    const tokens = [];
    const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
    let m;
    while ((m = re.exec(example)) !== null) tokens.push(m[1] ?? m[2] ?? m[3]);
    assert.equal(tokens[0], 'node');
    assert.equal(tokens[1], 'scripts/agy-work.mjs');
    return tokens.slice(2);
  };

  const badAction = run(cli, ['task', 'fakeoperation'], '', 1);
  assert.equal(badAction.code, 'UNKNOWN_ACTION');
  assert.match(badAction.data.example, /task --help/);
  assert.equal(run(cli, tokenizeReturnedExample(badAction.data.example)).ok, true);

  for (const group of ['prefs', 'review', 'proposal', 'trace', 'verify', 'snapshot']) {
    const unknown = run(cli, [group, 'fakeoperation'], '', 1);
    assert.equal(unknown.data.example, 'node scripts/agy-work.mjs ' + group + ' --help');
  }
  assert.equal(run(cli, ['--short', 'false', 'task', 'pickup', '--help']).data.action, 'pickup');
  assert.equal(run(cli, ['constructor', '--help']).data.example, 'node scripts/agy-work.mjs --help');
  assert.equal(run(cli, ['task', 'constructor', '--help']).data.example, 'node scripts/agy-work.mjs task --help');
  const bookmark = run(cli, ['task', 'bookmark', '--help']);
  assert.match(bookmark.data.summary, /内部交付书签/);
  assert.doesNotMatch(bookmark.data.examples[0], /--conversationId|task bookmark/);
  const readMarker = tokenizeReturnedExample(bookmark.data.examples[0]);
  assert.deepEqual(readMarker.slice(0, 2), ['task', 'pickup']);
  assert.equal(run(cli, readMarker, '', 1).code, 'NO_HISTORY');

  const badPickup = run(cli, ['task', 'pickup', '--workspace'], '', 1);
  assert.equal(badPickup.code, 'INVALID_INPUT');
  assert.match(badPickup.data.example, /--workspace\s+"[^"]+"/);
  const pickupFixed = run(cli, tokenizeReturnedExample(badPickup.data.example), '', 1);
  assert.equal(pickupFixed.code, 'NO_HISTORY');

  const missInboxWs = run(cli, ['snapshot', 'inbox'], '', 1);
  assert.equal(missInboxWs.code, 'SCOPE_REQUIRED');
  assert.match(missInboxWs.data.example, /snapshot inbox --workspace\s+"[^"]+"/);
  assert.equal(run(cli, tokenizeReturnedExample(missInboxWs.data.example)).ok, true);

  const relInboxWs = run(cli, ['snapshot', 'inbox', '--workspace', '.', '--short'], '', 1);
  assert.equal(relInboxWs.code, 'SCOPE_REQUIRED');
  assert.equal(run(cli, tokenizeReturnedExample(relInboxWs.data.example)).ok, true);

  const badList = run(cli, ['task', 'list', '--workspace'], '', 1);
  assert.equal(run(cli, tokenizeReturnedExample(badList.data.example)).ok, true);

  const prefsHelp = run(cli, ['prefs', 'list', '--stdin'], '{bad', 1);
  assert.equal(run(cli, tokenizeReturnedExample(prefsHelp.data.example)).ok, true);

  const proposalHelp = run(cli, ['proposal', 'list', '--stdin'], '{bad', 1);
  assert.equal(run(cli, tokenizeReturnedExample(proposalHelp.data.example)).ok, true);

  // 3c) R6: 危险操作帮助示例不得自带确认写入字段
  for (const [g, a] of [['task', 'clear'], ['task', 'abandon-return'], ['task', 'rebind-return'], ['proposal', 'apply']]) {
    const exText = JSON.stringify(WORK_GROUPS[g].actions[a].examples);
    assert.doesNotMatch(exText, /confirmClearAll|confirmAbandon|confirmRebindFocus|userConfirmed/);
  }

  // 4) 整个过程无任何数据库或文件写入副作用
  assert.deepEqual(fs.readdirSync(workspace), []);
});
