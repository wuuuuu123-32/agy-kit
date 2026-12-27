import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { compile, compileFile, validateAgainstWorkspace, RawSpecError } from '../gemlatch-web/relay-raw.mjs';

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-raw-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function expectRawError(fn, expectedCode) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RawSpecError, `expected RawSpecError, got ${err}`);
    if (expectedCode) assert.equal(err.code, expectedCode, `expected ${expectedCode}, got ${err.code}`);
    return true;
  });
}

test('D01 原样保留公式、中文、反斜线、空行、表格、BOM 及 CRLF', () => {
  const body = [
    '请解释量纲与公式 \\frac{Q}{t} 和 {x}，保留反斜线 \\\\n。',
    '',
    '| 量 | 单位 |',
    '|---|---|',
    '| Q | J |',
  ].join('\n');
  const raw = `\uFEFF@@batch physics_demo\r\n@@unit ["u01","out/ch01.md",800,["ref/ch01.md"],["例题","自检"]]\r\n${body.replaceAll('\n', '\r\n')}\r\n`;
  const spec = compile(raw);
  assert.equal(spec.batch_group_id, 'physics_demo');
  assert.equal(spec.units.length, 1);
  assert.equal(spec.units[0].prompt, body + '\n');
  assert.equal(spec.units[0].format, 'md');
});

test('D02 历史 4 份样本（通过 AGY_RAW_REPLAY_DIR 指定）只读往返深度相等且不泄正文', (t) => {
  const histDir = process.env.AGY_RAW_REPLAY_DIR || '';
  if (!histDir) return t.skip('未指定历史样本目录');
  assert.ok(fs.existsSync(histDir),'指定样本目录不可用');
  const files = fs.readdirSync(histDir).filter((n) => /^batch[123].*_spec\.json$/.test(n));
  assert.equal(files.length,4,'历史样本应为四份');
  let totalUnits = 0;
  for (const name of files) {
    const doc = JSON.parse(fs.readFileSync(path.join(histDir, name), 'utf8').replace(/^\uFEFF/, ''));
    const raw =
      '@@batch' +
      (doc.batch_group_id ? ' ' + doc.batch_group_id : '') +
      doc.units
        .map((u) => '\n@@unit ' + JSON.stringify([u.unit_id, u.out_file, u.min_chars, u.context_files, u.required_sections]) + '\n' + u.prompt)
        .join('');
    assert.deepStrictEqual(compile(raw), doc);
    totalUnits += doc.units.length;
  }
  assert.equal(totalUnits, 35);
});

test('D03 拒绝原型 10 例、重名、13 项、超长、非法编码且不回显正文', (t) => {
  const tmp = makeTmp(t);
  const raw = String.raw`@@batch
@@unit ["a","a.md",10,["ref.md"],["例题"]]
SECRET_BODY_DO_NOT_ECHO \frac{Q}{t}。`;
  // 原型 10 类拒绝
  const negs = [
    raw.replace('a.md', '../a.md'),
    raw.replace('a.md', 'D:/a.md'),
    raw.replace('ref.md', '/tmp/x'),
    raw.replace('10', '-1'),
    raw.replace('a.md', 'a.exe'),
    raw.slice(0, raw.lastIndexOf('\n') + 1),
    raw + raw.slice(7),
    raw + '\n@@unit bad',
    raw + '\n@@batch',
    raw.replace('a.md', 'con.md'),
  ];
  for (const s of negs) {
    expectRawError(() => compile(s));
  }
  // 大小写重复 ID
  expectRawError(
    () => compile(`${raw}\n@@unit ["A","b.md",1,["ref.md"],["例题"]]\n正文`),
    'duplicate_unit_id'
  );
  // 13 项超上限
  const thirteen =
    '@@batch' +
    Array.from({ length: 13 }, (_, i) => `\n@@unit ["u${i}","u${i}.md",1,[],["例题"]]\n正文`).join('');
  expectRawError(() => compile(thirteen), 'too_many_units');
  // 超 1 MiB
  expectRawError(
    () => compile(`${raw}\n${'字'.repeat(400000)}`),
    'max_bytes_exceeded'
  );
  // 非法 UTF-8 编码 + 安全行号报错不回显正文
  const badUtf8 = path.join(tmp, 'bad.raw');
  fs.writeFileSync(badUtf8, Buffer.from([0xff, 0xfe, 0x80]));
  const rBad = spawnSync(process.execPath, ['gemlatch-web/relay-raw.mjs', 'check', badUtf8], { encoding: 'utf8', windowsHide: true });
  assert.equal(rBad.status, 1);
  assert.equal(JSON.parse(rBad.stderr).code, 'invalid_encoding');
  const ambig = path.join(tmp, 'ambig.raw');
  fs.writeFileSync(ambig, `${raw}\n@@unit oops\n`);
  const rAmbig = spawnSync(process.execPath, ['gemlatch-web/relay-raw.mjs', 'check', ambig], { encoding: 'utf8', windowsHide: true });
  assert.equal(rAmbig.status, 1);
  const parsed = JSON.parse(rAmbig.stderr);
  assert.equal(parsed.line, 4);
  assert.equal(rAmbig.stderr.includes('SECRET_BODY_DO_NOT_ECHO'), false);
});

test('D04 路径越界联接、已有目标、并发竞态与输入输出重合均拒绝', (t) => {
  const tmp = makeTmp(t);
  const ws = path.join(tmp, 'ws');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(ws);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(ws, 'ref.md'), 'ref');
  fs.writeFileSync(path.join(outside, 'secret.md'), 'secret');
  // 创建目录联接（Windows junction 无需管理员权限）
  const linkDir = path.join(ws, 'link');
  fs.symlinkSync(outside, linkDir, 'junction');
  const rawEscape = `@@batch\n@@unit ["u1","out.md",1,["link/secret.md"],["例题"]]\n正文`;
  const wsRes = validateAgainstWorkspace(compile(rawEscape), ws);
  assert.equal(wsRes.ok, false);
  assert.equal(wsRes.issues[0].code, 'symlink_rejected');

  // 输入输出重合
  const rawOk = `@@batch\n@@unit ["u1","out.md",1,["ref.md"],["例题"]]\n正文`;
  const srcJson = path.join(tmp, 'in.json');
  fs.writeFileSync(srcJson, rawOk);
  expectRawError(() => compileFile(srcJson, srcJson), 'input_output_overlap');

  // 目标已存在
  const dstJson = path.join(tmp, 'out.json');
  fs.writeFileSync(dstJson, '{"keep":true}');
  expectRawError(() => compileFile(srcJson, dstJson), 'target_exists');
  assert.equal(fs.readFileSync(dstJson, 'utf8'), '{"keep":true}');

  // 并发创建目标：原子 linkSync 必须拒绝覆盖且清理自己创建的临时文件
  const raceDst = path.join(tmp, 'race.json');
  expectRawError(
    () =>
      compileFile(srcJson, raceDst, {
        workdir: ws,
        beforePublish: (p) => fs.writeFileSync(p, '{"winner":"other"}'),
      }),
    'target_exists'
  );
  assert.equal(fs.readFileSync(raceDst, 'utf8'), '{"winner":"other"}');
  assert.equal(fs.readdirSync(tmp).some((n) => n.startsWith('.raw-')), false);

  // 输出与参考输入重合
  const overlapSpec = compile(`@@batch\n@@unit ["u1","ref.md",1,["ref.md"],["例题"]]\n正文`);
  const ovRes = validateAgainstWorkspace(overlapSpec, ws);
  assert.equal(ovRes.ok, false);
  assert.ok(ovRes.issues.some((i) => i.code === 'output_overlaps_context'));
});

test('D05 编译后走隔离 host oneshot --dry-run，不注册且不碰 UI', (t) => {
  const tmp = makeTmp(t);
  const ws = path.join(tmp, 'ws');
  const jobs = path.join(tmp, 'jobs');
  const relayRoot = path.join(tmp, 'agy-desktop-dry01');
  fs.mkdirSync(ws);
  fs.mkdirSync(jobs);
  fs.mkdirSync(relayRoot);
  fs.writeFileSync(path.join(ws, 'ref.md'), 'reference');
  const rawFile = path.join(tmp, 'batch.raw');
  const specFile = path.join(tmp, 'spec.json');
  fs.writeFileSync(
    rawFile,
    '@@batch d05_demo\n@@unit ["u1","out/ch1.md",10,["ref.md"],["例题"]]\n解释 \\frac{Q}{t}。\n@@unit ["u2","out/ch2.md",10,["ref.md"],["自检"]]\n自检题。\n'
  );
  const compiled = compileFile(rawFile, specFile, { workdir: ws });
  assert.equal(compiled.ok, true);
  assert.equal(compiled.compiled, 2);
  assert.equal(compiled.sent, false);

  const account = 'a'.repeat(64);
  const env = { ...process.env, AGY_DESKTOP_ROOT: relayRoot };
  const r = spawnSync(
    process.execPath,
    [
      'gemlatch-web/gemlatch-cli.mjs',
      'host',
      'oneshot',
      '--dry-run',
      '--spec',
      specFile,
      '--workdir',
      ws,
      '--jobs-dir',
      jobs,
      '--account-hash',
      account,
    ],
    { encoding: 'utf8', windowsHide: true, env }
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const res = JSON.parse(r.stdout);
  assert.equal(res.ok, true);
  assert.equal(res.dryRun, true);
  assert.equal(res.registered, false);
  assert.equal(res.units, 2);
  assert.deepEqual(fs.readdirSync(jobs), []);
  assert.deepEqual(fs.readdirSync(relayRoot), []);

  // --raw-spec 与 --spec 同时传入必须互斥报错，且单独 --raw-spec 也能 dry-run
  const rConflict = spawnSync(
    process.execPath,
    ['gemlatch-web/gemlatch-cli.mjs', 'host', 'oneshot', '--dry-run', '--spec', specFile, '--raw-spec', rawFile, '--workdir', ws, '--jobs-dir', jobs, '--account-hash', account],
    { encoding: 'utf8', windowsHide: true, env }
  );
  assert.equal(JSON.parse(rConflict.stdout).reason, 'param_conflict');
  const rRawDry = spawnSync(
    process.execPath,
    ['gemlatch-web/gemlatch-cli.mjs', 'host', 'oneshot', '--dry-run', '--raw-spec', rawFile, '--workdir', ws, '--jobs-dir', jobs, '--account-hash', account],
    { encoding: 'utf8', windowsHide: true, env }
  );
  assert.equal(rRawDry.status, 0, rRawDry.stdout + rRawDry.stderr);
  const rawDry = JSON.parse(rRawDry.stdout);
  assert.equal(rawDry.dryRun, true);
  assert.equal(rawDry.registered, false);
  assert.equal(rawDry.units, 2);
});
