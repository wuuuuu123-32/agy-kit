import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeTargetDigest, saveReceipt } from '../skills/autonomous-verify-loop/scripts/receipts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '../skills/autonomous-verify-loop/scripts/auto-verify.mjs');

function runCli(args, envExtra = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args, '--json'], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...envExtra },
  });
  let json = null;
  try { json = JSON.parse(res.stdout); } catch {}
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function hasPyMuPdf() {
  const r = spawnSync('python', ['-c', 'import fitz'], { windowsHide: true, timeout: 5000 });
  return !r.error && r.status === 0;
}

function findFfmpeg() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) return process.env.FFMPEG_PATH;
  const r = spawnSync('ffmpeg', ['-version'], { windowsHide: true, timeout: 5000 });
  return (!r.error && r.status === 0) ? 'ffmpeg' : null;
}

test('T15: daily-pack mode fails closed when only README.md exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-t15-'));
  fs.writeFileSync(path.join(dir, 'README.md'), '# hello');
  try {
    const r = runCli(['study', '--dir', dir, '--mode', 'daily-pack', '--no-receipt']);
    assert.equal(r.status, 1);
    assert.ok(r.json.hardFailures.some(f => f.code === 'day_pack_structure'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('T16: manifest detects deleted whole day D2 and missing required question ID', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-t16-'));
  const d1 = path.join(dir, 'D1-12.25');
  fs.mkdirSync(d1, { recursive: true });
  fs.writeFileSync(path.join(d1, '1-计划.md'), '大块安排：今天只做三件大事，核心是啃透基本概念与例题。');
  fs.writeFileSync(path.join(d1, '2-讲义.md'), '目标与破局：详细推导步骤内容'.repeat(10));
  fs.writeFileSync(path.join(d1, '3-习题.md'), 'Q01：设随机变量 X 服从指数分布，求期望与方差。');
  fs.writeFileSync(path.join(d1, '4-答案.md'), 'Q01 详解：一步一步完整推导到底，不含跳步省略。');
  const manifestPath = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({
    profile: 'daily-study-pack', expectedDays: [1, 2], requiredSlots: [1, 2, 3, 4],
    requiredFormats: ['md'], requiredQuestionIds: ['Q01', 'Q02'],
  }));
  try {
    const r = runCli(['study', '--dir', dir, '--manifest', manifestPath, '--no-receipt']);
    assert.equal(r.status, 1);
    assert.ok(r.json.hardFailures.some(f => f.message.includes('D2')));
    assert.ok(r.json.hardFailures.some(f => f.message.includes('Q02')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('T17: rejects baseline resolving to exact same directory as target', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-t17-'));
  fs.writeFileSync(path.join(dir, '2-讲义.md'), '# 1. 概念\n正文内容非常完整详细。');
  try {
    const r = runCli(['study', '--dir', dir, '--baseline', dir, '--no-receipt']);
    assert.equal(r.status, 1);
    assert.ok(r.json.hardFailures.some(f => f.code === 'baseline_diff' && f.message.includes('相同')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('T18: inline verify:shrink-ok CANNOT waive regression; external policy CAN waive', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'av-t18-'));
  const baseDir = path.join(root, 'base');
  const curDir = path.join(root, 'cur');
  fs.mkdirSync(baseDir);
  fs.mkdirSync(curDir);
  fs.writeFileSync(path.join(baseDir, '2-讲义.md'), '# 第一节\n' + '详细推导步骤'.repeat(120) + '\n# 第二节\n' + '具体数字热身'.repeat(120));
  fs.writeFileSync(path.join(curDir, '2-讲义.md'), '<!-- verify:shrink-ok -->\n<!-- verify:removed 第二节 -->\n# 第一节\n极短正文。');
  const policyPath = path.join(root, 'policy.json');
  fs.writeFileSync(policyPath, JSON.stringify({
    exemptions: [
      { rule: 'baseline_heading_removed', target: '第二节', reason: '考纲已明确删去第二节' },
      { rule: 'baseline_section_hollowed', target: '第一节', reason: '保留提纲版' },
      { rule: 'baseline_shrink', target: '*', reason: '用户确认裁剪' },
    ],
  }));
  try {
    const rFail = runCli(['study', '--dir', curDir, '--baseline', baseDir, '--no-receipt']);
    assert.equal(rFail.status, 1);
    assert.ok(rFail.json.warnings.some(w => w.code === 'inline_exemption_notice'));

    const rPass = runCli(['study', '--dir', curDir, '--baseline', baseDir, '--allow-exemptions', policyPath, '--no-receipt']);
    assert.equal(rPass.status, 0, JSON.stringify(rPass.json, null, 2));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('T19 & V209: fake/corrupt PDF with %PDF-, /Type /Page, %%EOF fails real PyMuPDF parser; real PDF passes', (t) => {
  if (!hasPyMuPdf()) { t.skip('PyMuPDF(fitz) not installed in python'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-v209-'));
  const fakePdf = path.join(dir, 'corrupt_with_markers.pdf');
  fs.writeFileSync(fakePdf, '%PDF-1.4\n/Type /Page\nGARBAGE CORRUPT BYTES ' + 'X'.repeat(3000) + '\n%%EOF\n', 'latin1');
  try {
    const rBad = runCli(['study', '--dir', dir, '--no-receipt']);
    assert.equal(rBad.status, 1);
    assert.ok(rBad.json.hardFailures.some(f => f.code === 'pdf_integrity'));

    fs.unlinkSync(fakePdf);
    const validPdf = path.join(dir, 'real_valid.pdf');
    const gen = spawnSync('python', ['-c', 'import fitz, sys; d=fitz.open(); d.new_page().insert_text((72,72),"OK"); d.save(sys.argv[1]); d.close()', validPdf], { windowsHide: true });
    assert.equal(gen.status, 0);
    const rGood = runCli(['study', '--dir', dir, '--no-receipt']);
    assert.equal(rGood.status, 0, JSON.stringify(rGood.json, null, 2));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('T20: handles paths with Chinese, spaces, and [brackets]', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'av-t20-'));
  const tricky = path.join(root, '课程 [2026] 概率论 冲刺');
  const d1 = path.join(tricky, 'D1-12.25');
  fs.mkdirSync(d1, { recursive: true });
  fs.writeFileSync(path.join(d1, '1-今日计划.md'), '今日三大块安排：啃讲义、写作业、闭卷自测，不切碎分钟。');
  fs.writeFileSync(path.join(d1, '2-概率论讲义.md'), '# 分布律\n目标与破局：详细展开推导。' + '步'.repeat(50));
  fs.writeFileSync(path.join(d1, '3-今日习题.md'), '第1题：设随机变量 X 服从参数为 2 的指数分布，求 P(X > 1) 与期望 E(X)。');
  fs.writeFileSync(path.join(d1, '4-今日答案.md'), '第1题详解：先写出密度函数 f(x)=2e^{-2x} (x>=0)，再逐步积分得到结果，全程无跳步。');
  try {
    const r = runCli(['study', '--dir', tricky, '--no-receipt']);
    assert.equal(r.status, 0, JSON.stringify(r.json, null, 2));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('T12 & T13: ship verify-remote exit 2 when no upstream, exit 1 when behind remote', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'av-git-'));
  const bare = path.join(root, 'remote.git');
  const localA = path.join(root, 'localA');
  const localB = path.join(root, 'localB');
  try {
    execFileSync('git', ['init', '--bare', bare], { windowsHide: true });
    execFileSync('git', ['init', localA], { windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: localA, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: localA, windowsHide: true });
    fs.writeFileSync(path.join(localA, 'a.txt'), 'v1');
    execFileSync('git', ['add', '.'], { cwd: localA, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: localA, windowsHide: true });

    const rNoUp = runCli(['ship', 'verify-remote', '--repo', localA, '--no-receipt']);
    assert.equal(rNoUp.status, 2);

    const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: localA, encoding: 'utf8', windowsHide: true }).trim();
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: localA, windowsHide: true });
    execFileSync('git', ['push', '-u', 'origin', branch], { cwd: localA, windowsHide: true });

    execFileSync('git', ['clone', bare, localB], { windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: localB, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: localB, windowsHide: true });
    fs.writeFileSync(path.join(localB, 'b.txt'), 'v2');
    execFileSync('git', ['add', '.'], { cwd: localB, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'remote ahead'], { cwd: localB, windowsHide: true });
    execFileSync('git', ['push', 'origin', branch], { cwd: localB, windowsHide: true });

    const rBehind = runCli(['ship', 'verify-remote', '--repo', localA, '--no-receipt']);
    assert.equal(rBehind.status, 1);
    assert.ok(rBehind.json.hardFailures.some(f => f.code === 'git_remote_sync'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('T14: ship verify-install catches drift and normalizes CRLF/LF on text files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'av-t14-'));
  const repo = path.join(root, 'repo');
  const inst = path.join(root, 'inst');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(inst, 'scripts'), { recursive: true });
  for (const rel of [
    'skills/autonomous-verify-loop/SKILL.md', 'skills/autonomous-verify-loop/scripts/auto-verify.mjs',
    'skills/autonomous-verify-loop/scripts/receipts.mjs', 'plugins/quality-gate/plugin.json',
    'plugins/quality-gate/hooks.json', 'plugins/quality-gate/scripts/hook.mjs',
  ]) {
    const p = path.join(inst, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, rel.endsWith('.json') ? '{}' : 'ok');
  }
  fs.writeFileSync(path.join(repo, 'scripts', 'foo.mjs'), 'line1\nline2\n');
  fs.writeFileSync(path.join(inst, 'scripts', 'foo.mjs'), 'line1\r\nline2\r\n');
  const mPath = path.join(root, 'deploy.json');
  fs.writeFileSync(mPath, JSON.stringify({ files: [{ src: 'scripts/foo.mjs', dst: 'scripts/foo.mjs' }] }));
  try {
    assert.equal(runCli(['ship', 'verify-install', '--repo', repo, '--installed', inst, '--manifest', mPath, '--no-receipt']).status, 0);
    const native = path.join(inst, '.state', 'agy-install-manifest.json');
    fs.mkdirSync(path.dirname(native));
    const check = () => runCli(['ship', 'verify-install', '--repo', repo, '--installed', inst, '--no-receipt']);
    const manifest = { files: { 'scripts/foo.mjs': 'a'.repeat(64) }, install_ready: true };
    fs.writeFileSync(native, JSON.stringify(manifest));
    assert.equal(check().status, 0);
    fs.renameSync(path.join(inst, 'scripts/foo.mjs'), path.join(inst, 'scripts/foo.off'));
    const removed = check();
    assert.equal(removed.status, 1);
    assert.equal(removed.json.metrics.missing, 1);
    fs.writeFileSync(native, '{');
    assert.equal(check().status, 2);
    fs.writeFileSync(native, JSON.stringify({ files: {} }));
    assert.equal(check().status, 2);
    fs.writeFileSync(native, JSON.stringify({ ...manifest, install_ready: false }));
    fs.renameSync(path.join(inst, 'scripts/foo.off'), path.join(inst, 'scripts/foo.mjs'));
    assert.equal(check().status, 1);
    fs.writeFileSync(path.join(inst, 'scripts', 'foo.mjs'), 'drifted!\n');
    assert.equal(runCli(['ship', 'verify-install', '--repo', repo, '--installed', inst, '--manifest', mPath, '--no-receipt']).status, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('T21 & T22: audio missing ffmpeg -> exit 2; sleep profile allows 8s pause -> exit 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-t21-'));
  const fakeMp3 = path.join(dir, 'sample.mp3');
  fs.writeFileSync(fakeMp3, Buffer.alloc(2048, 0xaa));
  try {
    const rEnv = runCli(['audio', '--file', fakeMp3, '--ffmpeg', path.join(dir, 'missing.exe'), '--no-receipt']);
    assert.equal(rEnv.status, 2);
    assert.equal(rEnv.json.status, 'env_error');

    const ff = findFfmpeg();
    if (ff) {
      const wav = path.join(dir, 'sleep_pause.wav');
      const gen = spawnSync(ff, [
        '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=8',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1', wav,
      ], { windowsHide: true });
      assert.equal(gen.status, 0);
      const rSleep = runCli(['audio', '--file', wav, '--profile', 'sleep', '--no-receipt']);
      assert.equal(rSleep.status, 0, JSON.stringify(rSleep.json, null, 2));
      assert.equal(rSleep.json.checks.find(c => c.id === 'audio_pacing').status, 'pass');
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('T23 & T24: pc-migrate classifies UNC shortcut as unknown_access and isolates historical crashes via --since', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-t23-'));
  const lnk = path.join(dir, 'netshare.lnk');
  spawnSync('powershell.exe', [
    '-NoProfile', '-Command',
    `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${lnk}'); $s.TargetPath='\\\\127.0.0.1\\share\\app.exe'; $s.Save()`,
  ], { windowsHide: true });
  try {
    const r = runCli(['pc-migrate', '--scan-dir', dir, '--since', '2099-01-01T00:00:00Z', '--no-receipt']);
    assert.equal(r.status, 0, JSON.stringify(r.json, null, 2));
    assert.equal(r.json.metrics.unknownAccessTotal, 1);
    assert.equal(r.json.metrics.brokenTotal, 0);
    assert.equal(r.json.metrics.newCrashesSinceBaseline, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('T25: hygiene never flags 0-turn subagent sessions as garbage', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'av-t25-'));
  const brain = path.join(root, 'brain');
  const cfg = path.join(root, 'cfg');
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, 'GEMINI.md'), '# small');
  for (let i = 0; i < 60; i++) {
    const logDir = path.join(brain, `sub-${i}`, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), '{"type":"SYSTEM_MESSAGE"}\n');
  }
  try {
    const r = runCli(['hygiene', '--brain', brain, '--config', cfg, '--no-receipt']);
    assert.equal(r.status, 0);
    assert.equal(r.json.checks.find(c => c.id === 'session_inventory').status, 'pass');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('V203 & V206: full streaming SHA-256 catches 3MiB middle-byte mutation (same size & mtime); out-of-order stale run refused', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'av-v203-'));
  const big = path.join(root, 'big.bin');
  const buf = Buffer.alloc(3 * 1024 * 1024, 0x11);
  fs.writeFileSync(big, buf);
  const st0 = fs.statSync(big);
  const d1 = computeTargetDigest(big);

  buf[1500000] = 0x22;
  fs.writeFileSync(big, buf);
  fs.utimesSync(big, st0.atime, st0.mtime);
  const d2 = computeTargetDigest(big);
  assert.notEqual(d1.digest, d2.digest);

  const rdir = path.join(root, 'receipts');
  const newer = saveReceipt({ conversationId: 'c1', checker: 'study', target: big, policyDigest: 'p1', startedAtMs: 2000, exitCode: 1, status: 'failed' }, { receiptDir: rdir });
  assert.equal(newer.skippedStaleRace, false);
  const older = saveReceipt({ conversationId: 'c1', checker: 'study', target: big, policyDigest: 'p1', startedAtMs: 1000, exitCode: 0, status: 'passed' }, { receiptDir: rdir });
  assert.equal(older.skippedStaleRace, true);
  assert.equal(older.receipt.status, 'failed');

  fs.rmSync(root, { recursive: true, force: true });
});

test('ship preflight 与规则同步共用 15000 字节硬边界', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'av-rule-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  for (const [size, expected] of [[14999, 0], [15000, 1]]) {
    fs.writeFileSync(path.join(root, 'GEMINI.md'), Buffer.alloc(size, 65));
    const r = runCli(['ship', 'preflight', '--repo', root, '--installed', root, '--no-receipt']);
    assert.equal(r.json.metrics.geminiMdBytes, size);
    assert.equal(r.status, expected, String(size));
  }
});
