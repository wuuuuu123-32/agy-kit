import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { continuity } from '../scripts/work/continuity.mjs';
import { brief } from '../scripts/agy-brief.mjs';

function makeTmp(t, prefix = 'agy-f-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function expandRanges(ranges) {
  const out = [];
  for (const r of ranges) {
    const [a, b] = r.split('-').map(Number);
    const end = Number.isFinite(b) ? b : a;
    for (let i = a; i <= end; i++) out.push(i);
  }
  return out;
}

test('F01 唯一保存任务的新会话 pickup 返回卡片并核对文件变化', (t) => {
  const root = makeTmp(t);
  const ws = path.join(root, 'proj');
  const dbPath = path.join(root, 'work.sqlite');
  fs.mkdirSync(ws);
  fs.writeFileSync(path.join(ws, 'doc.md'), 'hello');
  const opts = { dbPath, env: {}, configPath: path.join(root, 'none') };
  const saved = continuity('checkpoint', {
    workspace: ws,
    operationId: 'f01-1',
    title: '讲义一批',
    goal: '完成第一章',
    step: '已出初稿',
    files: ['doc.md'],
    constraints: ['保留原件'],
    next: '核对答案',
  }, opts);
  assert.equal(saved.ok, true);
  const picked = continuity('pickup', { workspace: ws }, opts);
  assert.equal(picked.ok, true);
  assert.equal(picked.data.taskId, saved.data.taskId);
  assert.equal(picked.data.state, 'UNCHANGED');
  assert.equal(picked.data.next, '核对答案');
});

test('F02 多候选、无记录、分支变化与超限文件均不认错也不误报未变化', (t) => {
  const root = makeTmp(t);
  const ws = path.join(root, 'repo');
  const emptyWs = path.join(root, 'empty');
  const dbPath = path.join(root, 'work.sqlite');
  fs.mkdirSync(ws);
  fs.mkdirSync(emptyWs);
  fs.writeFileSync(path.join(ws, 'a.md'), 'a');
  const opts = { dbPath, env: {}, configPath: path.join(root, 'none') };

  // 无记录
  assert.equal(continuity('pickup', { workspace: emptyWs }, opts).code, 'NO_HISTORY');

  // 初始化 git 分支并建任务
  execFileSync('git', ['init', '-b', 'main'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['add', 'a.md'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });

  const t1 = continuity('checkpoint', { workspace: ws, operationId: 'f02-1', title: '任务甲', goal: 'g1', step: 's1', files: ['a.md'] }, opts);
  assert.equal(t1.ok, true);
  const t2 = continuity('checkpoint', { workspace: ws, operationId: 'f02-2', title: '任务乙', goal: 'g2', step: 's2', files: ['a.md'] }, opts);
  assert.equal(t2.ok, true);

  // 多候选必须报 NEEDS_SELECTION
  assert.equal(continuity('pickup', { workspace: ws }, opts).code, 'NEEDS_SELECTION');

  // 分支变化不得沿用旧分支任务
  execFileSync('git', ['checkout', '-b', 'feat-x'], { cwd: ws, stdio: 'ignore' });
  assert.equal(continuity('pickup', { workspace: ws, taskId: t1.data.taskId }, opts).code, 'BRANCH_CHANGED');

  // 超大文件（> 32 MiB）：切回 main，替换超过 32 MiB 文件，pickup 不得报 UNCHANGED
  execFileSync('git', ['checkout', 'main'], { cwd: ws, stdio: 'ignore' });
  const bigWs = path.join(root, 'bigws');
  fs.mkdirSync(bigWs);
  const bigFile = path.join(bigWs, 'huge.bin');
  fs.writeFileSync(bigFile, 'small');
  const tb = continuity('checkpoint', { workspace: bigWs, operationId: 'f02-big', title: '大文件', goal: 'g', step: 's', files: ['huge.bin'] }, opts);
  assert.equal(tb.ok, true);
  const fd = fs.openSync(bigFile, 'w');
  fs.ftruncateSync(fd, 33 * 1024 * 1024);
  fs.closeSync(fd);
  const bigPick = continuity('pickup', { workspace: bigWs, taskId: tb.data.taskId }, opts);
  assert.notEqual(bigPick.data.state, 'UNCHANGED');
  assert.equal(bigPick.data.files.unknown, 1);
});

test('F03 agy-map 未知符号与未跟踪源码返回清晰边界而不误断不存在', (t) => {
  const repo = makeTmp(t);
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'tracked.mjs'), 'export function alpha() { return 1; }\n');
  execFileSync('git', ['add', 'tracked.mjs'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'untracked.mjs'), 'export function beta() { return 2; }\n');

  const mapScript = path.resolve('scripts/agy-map.mjs');
  const miss = spawnSync(process.execPath, [mapScript, 'NO_SUCH_SYMBOL_XYZ'], { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.equal(miss.status, 0, miss.stderr);
  const missJson = JSON.parse(miss.stdout);
  assert.equal(missJson.hits[0].count, 0);
  assert.match(missJson.scope, /仅已跟踪/);

  const unt = spawnSync(process.execPath, [mapScript, '--outline', 'untracked.mjs'], { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.equal(unt.status, 1);
  assert.match(unt.stderr, /已跟踪/);
});

test('F04 多组测试含失败字样成功项与真实失败时统计准确且可按行补读', (t) => {
  const tmp = makeTmp(t);
  const log = path.join(tmp, 'suite.log');
  const rows = [
    ...Array.from({ length: 40 }, (_, i) => `✔ handles fail/error case #${i} (0.5ms)`),
    'ℹ tests 40',
    'ℹ suites 0',
    'ℹ pass 40',
    'ℹ fail 0',
    'ℹ cancelled 0',
    'ℹ skipped 0',
    'ℹ todo 0',
    'ℹ duration_ms 20.1',
    '✖ broken assertion in module B (2.3ms)',
    'AssertionError: expected ok',
    'ℹ tests 2',
    'ℹ suites 0',
    'ℹ pass 1',
    'ℹ fail 1',
    'ℹ cancelled 0',
    'ℹ skipped 0',
    'ℹ todo 0',
    'ℹ duration_ms 9.4',
  ];
  fs.writeFileSync(log, rows.join('\n') + '\n');
  const summary = brief(fs.readFileSync(log, 'utf8'), { budget: 900 });
  assert.match(summary, /tests 42，pass 41，fail 1/);
  assert.match(summary, /broken assertion/);
  const reread = spawnSync(process.execPath, ['scripts/agy-brief.mjs', log, '--lines', '49:50', '--exit', '1'], { encoding: 'utf8', windowsHide: true });
  assert.equal(reread.status, 1);
  assert.match(reread.stdout, /broken assertion/);
});

test('F05 page-qa 完整与短版待审集合相等，文稿变更使旧批准失效', (t) => {
  const tmp = makeTmp(t);
  const pages = path.join(tmp, 'pages');
  const docs = path.join(tmp, 'docs');
  fs.mkdirSync(pages);
  fs.mkdirSync(docs);
  const docFile = path.join(docs, 'ch1.md');
  fs.writeFileSync(docFile, 'version 1');
  const digest1 = createHash('sha256').update('version 1').digest('hex');
  const imgBlob = 'X'.repeat(5000);
  const pageNames = [];
  for (let i = 1; i <= 12; i++) {
    const name = `${i}.png`;
    pageNames.push(name);
    fs.writeFileSync(path.join(pages, name), `${imgBlob}-${i}`);
  }
  const manifestPath = path.join(tmp, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({
    schema: 'agy.qa.manifest.v1',
    items: [{ id: 'u1', doc_path: 'docs/ch1.md', final_digest: digest1, pages: pageNames }],
  }));

  const full = JSON.parse(execFileSync(process.execPath, ['scripts/page-qa.mjs', pages, 'scan', '--manifest', manifestPath], { encoding: 'utf8' }));
  const short = JSON.parse(execFileSync(process.execPath, ['scripts/page-qa.mjs', pages, 'scan', '--manifest', manifestPath, '--short'], { encoding: 'utf8' }));
  assert.deepEqual(
    full.pending.map((p) => p.page),
    expandRanges(short.pending.ranges)
  );
  // 批准全部页
  const approved = JSON.parse(execFileSync(process.execPath, ['scripts/page-qa.mjs', pages, 'approve', '--manifest', manifestPath, '--scan', short.scan_id, '--all-pending'], { encoding: 'utf8' }));
  assert.equal(approved.pending.length, 0);

  // 修改文稿 → 再次 scan 必须 version_mismatch；approve 必须失败
  fs.writeFileSync(docFile, 'version 2');
  const after = spawnSync(process.execPath, ['scripts/page-qa.mjs', pages, 'scan', '--manifest', manifestPath, '--short'], { encoding: 'utf8', windowsHide: true });
  assert.equal(after.status, 2);
  const afterJson = JSON.parse(after.stdout);
  assert.equal(afterJson.version_mismatch, true);
  const badApprove = spawnSync(process.execPath, ['scripts/page-qa.mjs', pages, 'approve', '--manifest', manifestPath, '--scan', afterJson.scan_id, '--all-pending'], { encoding: 'utf8', windowsHide: true });
  assert.notEqual(badApprove.status, 0);
});
