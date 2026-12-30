import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readSmartFile } from '../scripts/agy-read.mjs';

function makeTmp(t, prefix = 'agy-v190-s4-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('agy-read outline / symbol（单命中、歧义、降级）/ search / range / if-unchanged', async (t) => {
  const d = makeTmp(t);
  const st = path.join(d, 'state');
  const sample = path.join(d, 'sample.mjs');
  const longLines = Array.from({ length: 230 }, (_, i) => `  const x${i} = ${i};`).join('\n');
  const src = [
    'export function alpha(a) {',
    '  return a + 1;',
    '}',
    'export function dup() {',
    '  return 1;',
    '}',
    'function dup() {',
    '  return 2;',
    '}',
    'export function hugeFn() {',
    longLines,
    '  return 0;',
    '}',
    '// needle-marker line',
  ].join('\n');
  fs.writeFileSync(sample, src, 'utf8');

  const outRes = await readSmartFile({ workspace: d, file: 'sample.mjs', mode: 'outline', stateDir: st });
  assert.equal(outRes.ok, true);
  assert.match(outRes.text, /1: export function alpha/);

  const symOk = await readSmartFile({ workspace: d, file: 'sample.mjs', mode: 'symbol', symbol: 'alpha', stateDir: st });
  assert.equal(symOk.ok, true);
  assert.equal(symOk.found, true);
  assert.equal(symOk.ambiguous, false);
  assert.equal(symOk.degraded, false);
  assert.match(symOk.text, /return a \+ 1/);

  const symDup = await readSmartFile({ workspace: d, file: 'sample.mjs', mode: 'symbol', symbol: 'dup', stateDir: st });
  assert.equal(symDup.ok, true);
  assert.equal(symDup.ambiguous, true);
  assert.equal(symDup.candidates, 2);

  const symHuge = await readSmartFile({ workspace: d, file: 'sample.mjs', mode: 'symbol', symbol: 'hugeFn', stateDir: st });
  assert.equal(symHuge.ok, true);
  assert.equal(symHuge.degraded, true);
  assert.match(symHuge.text, /degraded/);

  const srch = await readSmartFile({ workspace: d, file: 'sample.mjs', mode: 'search', pattern: 'needle-marker', context: 1, stateDir: st });
  assert.equal(srch.ok, true);
  assert.equal(srch.total_matches, 1);
  assert.match(srch.text, /needle-marker/);

  const rng = await readSmartFile({ workspace: d, file: 'sample.mjs', mode: 'range', range: '1:10', budget: 500, stateDir: st });
  assert.equal(rng.ok, true);
  assert.match(rng.text, /1: export function alpha/);

  // --if-unchanged 拦截重复读取
  const first = await readSmartFile({ workspace: d, file: 'sample.mjs', mode: 'range', range: '1:3', ifUnchanged: true, stateDir: st });
  assert.equal(first.unchanged, false);
  const second = await readSmartFile({ workspace: d, file: 'sample.mjs', mode: 'range', range: '1:3', ifUnchanged: true, stateDir: st });
  assert.equal(second.unchanged, true);
  assert.match(second.text, /UNCHANGED/);

  fs.appendFileSync(sample, '\n// changed\n', 'utf8');
  const third = await readSmartFile({ workspace: d, file: 'sample.mjs', mode: 'range', range: '1:3', ifUnchanged: true, stateDir: st });
  assert.equal(third.unchanged, false);
});

test('agy-read diff 模式（Git 仓库内精确输出修改）与安全边界拦截', async (t) => {
  const d = makeTmp(t);
  const outside = makeTmp(t, 'agy-out-');
  const st = path.join(d, 'state');

  fs.writeFileSync(path.join(outside, 'secret.txt'), 'NO', 'utf8');
  fs.writeFileSync(path.join(d, '.env'), 'SECRET=1', 'utf8');
  fs.writeFileSync(path.join(d, 'key.pem'), 'KEY', 'utf8');
  fs.mkdirSync(path.join(d, 'gemlatch-web'), { recursive: true });
  fs.writeFileSync(path.join(d, 'gemlatch-web', 'config.json'), '{}', 'utf8');
  fs.writeFileSync(path.join(d, 'bin.dat'), Buffer.from([0x61, 0x00, 0x62]));

  const escRes = await readSmartFile({ workspace: d, file: path.join(outside, 'secret.txt'), stateDir: st });
  assert.equal(escRes.ok, false);
  assert.equal(escRes.error, 'path_outside_workspace');

  const dotDotRes = await readSmartFile({ workspace: d, file: '../outside.txt', stateDir: st });
  assert.equal(dotDotRes.ok, false);
  assert.equal(dotDotRes.error, 'path_outside_workspace');

  for (const sens of ['.env', 'key.pem', 'gemlatch-web/config.json']) {
    const r = await readSmartFile({ workspace: d, file: sens, stateDir: st });
    assert.equal(r.ok, false, sens);
    assert.equal(r.error, 'sensitive_file_blocked', sens);
  }

  const binRes = await readSmartFile({ workspace: d, file: 'bin.dat', stateDir: st });
  assert.equal(binRes.ok, false);
  assert.equal(binRes.error, 'binary_file_blocked');

  // Git diff 测试
  const repo = path.join(d, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init'], { cwd: repo, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, windowsHide: true });
  const target = path.join(repo, 'app.js');
  fs.writeFileSync(target, 'const a = 1;\nconst b = 2;\n', 'utf8');
  execFileSync('git', ['add', 'app.js'], { cwd: repo, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, windowsHide: true });
  fs.writeFileSync(target, 'const a = 1;\nconst b = 42;\n', 'utf8');

  const diffRes = await readSmartFile({ workspace: repo, file: 'app.js', mode: 'diff', stateDir: st });
  assert.equal(diffRes.ok, true);
  assert.equal(diffRes.source, 'git');
  assert.equal(diffRes.changed, true);
  assert.match(diffRes.text, /\+const b = 42;/);
  const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' });
  const diff = file => readSmartFile({ workspace: repo, file, mode: 'diff', stateDir: st, ifUnchanged: true });
  git('add', 'app.js');
  const staged = await diff('app.js');
  assert.ok(staged.staged && !staged.unstaged);
  fs.writeFileSync(target, 'const b = 99;\n');
  const both = await diff('app.js');
  assert.ok(both.staged && both.unstaged);
  assert.match(both.text, /已暂存[\s\S]*42[\s\S]*未暂存[\s\S]*99/);
  fs.writeFileSync(path.join(repo, 'untracked.js'), 'test');
  assert.equal((await diff('untracked.js')).reason, 'untracked');
});

test('搜索尊重零上下文、视图缓存和实际截断位置，续读指令可执行', async t => {
  const workspace = makeTmp(t);
  const file = 'lines.txt', stateDir = path.join(workspace, 'state');
  fs.writeFileSync(path.join(workspace, file), ['one', 'hit', 'three', ...Array(3000).fill('hit repeated')].join('\n'));
  const opts = { workspace, stateDir, file, mode: 'search', pattern: 'hit', context: 0, budget: 500, ifUnchanged: true };
  const first = await readSmartFile(opts);
  assert.equal(first.total_matches, 3001);
  assert.equal(first.total_ranges, 2);
  assert.doesNotMatch(first.text, /one|three/);
  const end = Number([...first.text.matchAll(/^(\d+): /gm)].at(-1)[1]);
  assert.ok(first.text.includes('--range ' + (end + 1) + ':3003'));
  assert.ok((await readSmartFile(opts)).unchanged);
  assert.match((await readSmartFile({ ...opts, context: 1 })).text, /one/);
  assert.equal((await readSmartFile({ ...opts, budget: 1000 })).unchanged, false);
  assert.equal((await readSmartFile({ ...opts, mode: 'range', range: '7:2' })).error, 'invalid_range');
  const cli = path.resolve('scripts/agy-read.mjs');
  const generated = first.text.match(/--mode range [^\n]+?(?= 续读)/)[0].split(' ');
  const page = execFileSync(process.execPath, [cli, file, ...generated, '--state-dir', stateDir], {
    cwd: workspace, windowsHide: true, encoding: 'utf8',
  });
  assert.ok(page.startsWith((end + 1) + ': hit repeated'));
  for (const args of [['--range', '2:2'], ['2:2']]) {
    const out = execFileSync(process.execPath, [cli, file, '--mode', 'range', ...args, '--state-dir', stateDir], {
      cwd: workspace, windowsHide: true, encoding: 'utf8',
    });
    assert.equal(out.trim(), '2: hit');
  }
});

test('大纲、范围与符号的实际续读参数不跳行，超长单行不误导', async t => {
  const workspace = makeTmp(t), file = 'next.mjs', stateDir = path.join(workspace, 'state');
  const opts = { workspace, file, stateDir, budget: 500 };
  const lines = ['function start() {', ...Array.from({length: 100}, (_,i) => 'function more' + i + '() {}'), '}'];
  fs.writeFileSync(path.join(workspace, file), lines.join('\n'));
  for (const view of [{mode:'outline'}, {mode:'range',range:'1:102'}, {mode:'symbol',symbol:'start'}]) {
    const r = await readSmartFile({...opts,...view});
    const args = r.text.match(/--mode range [^\n]+?(?= 续读)/)[0].split(' ');
    const pos = Number([...r.text.matchAll(/^(\d+): /gm)].at(-1)[1]);
    const actual = execFileSync(process.execPath, [path.resolve('scripts/agy-read.mjs'), file, ...args, '--state-dir', stateDir],
      {cwd:workspace,windowsHide:true,encoding:'utf8'});
    assert.ok(actual.startsWith((pos+1) + ': ' + lines[pos]), view.mode);
  }
  fs.writeFileSync(path.join(workspace, file), 'function start() {' + ' '.repeat(750) + '}\n');
  const long = await readSmartFile({...opts,mode:'symbol',symbol:'start'});
  assert.match(long.text, /增大 --budget/);
  assert.doesNotMatch(long.text, /--range 2:/);
});

test('非 Git 基线检测超出预览范围的等长尾部修改', async t => {
  const workspace = makeTmp(t);
  const file = 'sample.txt', stateDir = path.join(workspace, 'state');
  const read = () => readSmartFile({ workspace, stateDir, file, mode: 'diff' });
  const put = end => fs.writeFileSync(path.join(workspace, file), 'x'.repeat(140000) + end);
  put('a');
  assert.equal((await read()).reason, 'no_diff_baseline');
  put('b');
  const res = await read();
  assert.ok(res.changed && res.truncated);
  assert.equal((await read()).changed, false);
});

test('agy-read 基准回放：对 scripts/agy-health.mjs 节省 ≥50% 字符', async (t) => {
  const d = makeTmp(t);
  const fullLen = fs.readFileSync(path.resolve('scripts/agy-health.mjs'), 'utf8').length;
  const outRes = await readSmartFile({
    workspace: process.cwd(),
    file: 'scripts/agy-health.mjs',
    mode: 'outline',
    stateDir: d,
  });
  assert.equal(outRes.ok, true);
  const savings = 1 - outRes.text.length / fullLen;
  assert.ok(savings >= 0.5, `expected >=50% savings, got ${(savings * 100).toFixed(1)}%`);

  const symRes = await readSmartFile({
    workspace: process.cwd(),
    file: 'scripts/agy-health.mjs',
    mode: 'symbol',
    symbol: 'checkEffective',
    stateDir: d,
  });
  assert.equal(symRes.ok, true);
  assert.equal(symRes.found, true);
  assert.ok(symRes.text.length < fullLen * 0.5);
});
