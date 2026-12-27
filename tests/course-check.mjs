import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildBaseline, evaluateCourseCheck, scanCourseWorkspace } from '../scripts/course-check.mjs';

function makeCourse(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-course-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '_src'));
  fs.mkdirSync(path.join(root, '_ref'));
  fs.mkdirSync(path.join(root, '_tpl'));
  fs.mkdirSync(path.join(root, 'past-exams'));
  fs.mkdirSync(path.join(root, 'D1-intro'));
  fs.writeFileSync(path.join(root, '_src', 'ch01.md'), '# ch01');
  fs.writeFileSync(path.join(root, '_src', 'ch02.md'), '# ch02');
  fs.writeFileSync(path.join(root, '_ref', 'r1.md'), 'ref1');
  fs.writeFileSync(path.join(root, '_tpl', 'main.css'), 'body{}');
  fs.writeFileSync(path.join(root, 'ch01.pdf'), 'PDF1');
  fs.writeFileSync(path.join(root, 'ch02.pdf'), 'PDF2');
  fs.writeFileSync(path.join(root, 'D1-intro', 'ch01.pdf'), 'PDF1-DUP-NAME');
  fs.writeFileSync(path.join(root, 'past-exams', '2024.pdf'), 'UNCOVERED');
  const manifest = {
    schema: 'agy.course.manifest.v1',
    rubric_version: 'v1',
    builder_version: 'v1',
    templates: ['_tpl/main.css'],
    config: [],
    units: [
      { id: 'u1', src: '_src/ch01.md', out: 'ch01.pdf', refs: ['_ref/r1.md'] },
      { id: 'u2', src: '_src/ch02.md', out: 'ch02.pdf', refs: [] },
    ],
  };
  return { root, manifest };
}

test('E01 无计划清单时只列集合，不判全部完成', (t) => {
  const { root } = makeCourse(t);
  const r = evaluateCourseCheck(root);
  assert.equal(r.mode, 'inventory');
  assert.equal(r.complete, null);
  assert.equal(r.review, 'unknown');
  assert.equal(r.counts.src, 2);
  assert.equal(r.counts.pdf, 3);
  assert.equal(r.counts.uncovered, 2); // _tpl/ and past-exams/
  assert.equal(r.baselineUpdated, false);
});

test('E02 新增源、删 PDF、改参考与同名干扰准确报告差异且退出码非零', (t) => {
  const { root, manifest } = makeCourse(t);
  const scan0 = scanCourseWorkspace(root, { extraRelFiles: ['_tpl/main.css'] });
  const base = buildBaseline(scan0, { ...manifest, config: [], problems: [] });

  // 删除前根 ch01.pdf 与 D1-intro/ch01.pdf 构成同名组
  const rBefore = evaluateCourseCheck(root, { manifest, baseline: base });
  assert.equal(rBefore.counts.sameNameGroups, 1);

  // 制造变化：新增源、删除 PDF、改参考（同名 D1-intro/ch01.pdf 不得被误配成 ch01.pdf）
  fs.writeFileSync(path.join(root, '_src', 'ch03.md'), '# ch03');
  fs.unlinkSync(path.join(root, 'ch01.pdf'));
  fs.writeFileSync(path.join(root, '_ref', 'r1.md'), 'ref1-updated');

  const r = evaluateCourseCheck(root, { manifest, baseline: base });
  assert.equal(r.ok, false);
  assert.equal(r.counts.missing, 1);
  assert.ok(r.counts.orphan >= 1); // D1-intro/ch01.pdf 未在清单中
  const u1 = r.units.find((u) => u.id === 'u1');
  assert.ok(u1.reasons.includes('missing_out'));
  const mPath = path.join(root, 'manifest.json');
  const bPath = path.join(root, 'baseline.json');
  fs.writeFileSync(mPath, JSON.stringify(manifest));
  fs.writeFileSync(bPath, JSON.stringify(base));
  const cli = spawnSync(process.execPath, ['scripts/course-check.mjs', '--root', root, '--manifest', mPath, '--baseline', bPath], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(cli.status, 2);
  assert.ok(Buffer.byteLength(cli.stdout, 'utf8') <= 1024);
  assert.equal(JSON.parse(cli.stdout).baselineUpdated, false);
});

test('E03 共享模板、单题源稿与验收规则变动按依赖触发复核/重建', (t) => {
  const { root, manifest } = makeCourse(t);
  const scan0 = scanCourseWorkspace(root, { extraRelFiles: ['_tpl/main.css'] });
  const base = buildBaseline(scan0, { ...manifest, config: [], problems: [] });

  // 共享模板变化 → 所有单元均 needs_rebuild
  fs.writeFileSync(path.join(root, '_tpl', 'main.css'), 'body{color:black}');
  const rTpl = evaluateCourseCheck(root, { manifest, baseline: base });
  assert.equal(rTpl.counts.needsRebuild, 2);

  // 恢复模板，仅改 u2 源稿 → 仅 u2 needs_rebuild
  fs.writeFileSync(path.join(root, '_tpl', 'main.css'), 'body{}');
  fs.writeFileSync(path.join(root, '_src', 'ch02.md'), '# ch02 v2');
  const rSrc = evaluateCourseCheck(root, { manifest, baseline: base });
  assert.equal(rSrc.units.find((u) => u.id === 'u1').action, 'unchanged');
  assert.equal(rSrc.units.find((u) => u.id === 'u2').action, 'needs_rebuild');

  // 验收规则版本变化 → 所有单元 needs_review
  fs.writeFileSync(path.join(root, '_src', 'ch02.md'), '# ch02');
  const rRub = evaluateCourseCheck(root, { manifest: { ...manifest, rubric_version: 'v2' }, baseline: base });
  assert.equal(rRub.counts.needsReview, 2);
  assert.ok(rRub.units.every((u) => u.reasons.includes('rubric_changed')));

  // 无基线（未知依赖）保守标 needs_review
  const rNoBase = evaluateCourseCheck(root, { manifest });
  assert.equal(rNoBase.counts.needsReview, 2);
  assert.ok(rNoBase.units.every((u) => u.reasons.includes('unknown_dep')));
});

test('E04 保护手改 PDF 并拒绝越界链接', (t) => {
  const { root, manifest } = makeCourse(t);
  const scan0 = scanCourseWorkspace(root, { extraRelFiles: ['_tpl/main.css'] });
  const base = buildBaseline(scan0, { ...manifest, config: [], problems: [] });

  // 手改 ch01.pdf，但源稿与模板未动 → manual_edit_protected 且不覆盖
  fs.writeFileSync(path.join(root, 'ch01.pdf'), 'PDF1-MANUAL-EDIT');
  const r = evaluateCourseCheck(root, { manifest, baseline: base });
  assert.equal(r.counts.manualEdit, 1);
  assert.equal(r.units.find((u) => u.id === 'u1').manualEdit, true);
  assert.equal(fs.readFileSync(path.join(root, 'ch01.pdf'), 'utf8'), 'PDF1-MANUAL-EDIT');

  // 越界目录联接被拦截
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-course-ext-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'leak.pdf'), 'x');
  fs.symlinkSync(outside, path.join(root, 'D2-link'), 'junction');
  const rLink = evaluateCourseCheck(root, { manifest, baseline: base });
  assert.equal(rLink.ok, false);
  assert.ok(rLink.issues.some((i) => i.code === 'symlink_escape'));
});

test('E05 开发回归：agy-brief 保留真实失败退出码与诊断', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-e05-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const log = path.join(tmp, 'test.log');
  fs.writeFileSync(
    log,
    [
      '✔ handles fail word in passing test (1.2ms)',
      '✖ real failure in shared module (3.4ms)',
      'AssertionError: expected 1 to equal 2',
      'ℹ tests 2',
      'ℹ suites 0',
      'ℹ pass 1',
      'ℹ fail 1',
      'ℹ cancelled 0',
      'ℹ skipped 0',
      'ℹ todo 0',
      'ℹ duration_ms 12.5',
    ].join('\n')
  );
  const r = spawnSync(process.execPath, ['scripts/agy-brief.mjs', log, '--exit', '1'], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /real failure|AssertionError/);
});

test('E06 排障只读脱敏：私人路径脱敏、无修复删除动作', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-e06-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const log = path.join(tmp, 'app.log');
  fs.writeFileSync(log, 'ERROR at C:\\Users\\AliceSecret\\private\\file.txt for alice@example.com\n', 'utf8');
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/diagnose.ps1', '-Hours', '1', '-LogFile', log, '-Redact'],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(r.status, 0, r.stderr);
  const json = JSON.parse(r.stdout);
  assert.equal(json.readOnly, true);
  assert.equal(r.stdout.includes('AliceSecret'), false);
  assert.equal(r.stdout.includes('alice@example.com'), false);
  assert.match(json.log[0], /<path>/);
  assert.match(json.log[0], /<email>/);
  assert.ok(['ok', 'unknown'].includes(json.eventStatus));
});
