import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const RUNNER = path.resolve('scripts/agy-run.ps1');

function makeTmp(t, prefix = 'agy-v190-s5-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function getShells() {
  const shells = ['powershell.exe'];
  const p7 = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (p7.status === 0) shells.push('pwsh');
  return shells;
}

test('静态检查：scripts/agy-run.ps1 已彻底移除 -EncodedCommand', () => {
  const text = fs.readFileSync(RUNNER, 'utf8');
  assert.equal(/-EncodedCommand/i.test(text), false);
  assert.match(text, /CopyToAsync/);
  assert.match(text, /launch_failed/);
  assert.match(text, /timeout/);
});

test('agy-run.ps1 支持 >40K 超长命令、>5000 行流式输出与中文 UTF-8（PS 5.1 + pwsh）', (t) => {
  const d = makeTmp(t);
  const runTmpDir = path.join(os.tmpdir(), 'agy-run');
  for (const sh of getShells()) {
    const beforeScripts = fs.existsSync(runTmpDir) ? fs.readdirSync(runTmpDir).filter((f) => f.endsWith('.ps1')) : [];
    const logLong = path.join(d, `long-${sh}.log`);
    const padFile = path.join(d, `long-cmd-${sh}.txt`);
    const pad = 'x'.repeat(42000);
    fs.writeFileSync(padFile, `$s = '${pad}'; Write-Output ("LEN=" + $s.Length)`, 'utf8');
    // 在进程内读取 >40K 命令并直接调用 & agy-run.ps1 -Command $cmd，避开测试自身 CreateProcessW 命令行限制
    const rLong = spawnSync(
      sh,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `$cmd = [IO.File]::ReadAllText('${padFile.replace(/'/g, "''")}'); & '${RUNNER.replace(/'/g, "''")}' -Command $cmd -LogFile '${logLong.replace(/'/g, "''")}'`],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(rLong.status, 0, `${sh} long cmd failed: ${rLong.stdout}\n${rLong.stderr}`);
    assert.equal(rLong.stdout.includes('VoidTaskResult'), false, `${sh} leaked VoidTaskResult`);
    assert.match(fs.readFileSync(logLong, 'utf8'), /LEN=42000/);

    const afterScripts = fs.existsSync(runTmpDir) ? fs.readdirSync(runTmpDir).filter((f) => f.endsWith('.ps1')) : [];
    assert.equal(afterScripts.length, beforeScripts.length, `${sh} left temp .ps1 behind`);

    const logStream = path.join(d, `stream-${sh}.log`);
    const rStream = spawnSync(
      sh,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', RUNNER, '-Command', '1..5050 | ForEach-Object { Write-Output ("L_" + $_) }', '-Budget', '900', '-LogFile', logStream],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(rStream.status, 0, `${sh} stream failed`);
    const lines = fs.readFileSync(logStream, 'utf8').trim().split(/\r?\n/);
    assert.equal(lines.length, 5050, `${sh} expected 5050 lines, got ${lines.length}`);
    assert.ok(rStream.stdout.length < 2500, `${sh} summary should be bounded`);

    const logCn = path.join(d, `cn-${sh}.log`);
    const rCn = spawnSync(
      sh,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', RUNNER, '-Command', '# 中文注释\nWrite-Output "中文编码正常_通过"', '-LogFile', logCn],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(rCn.status, 0, `${sh} chinese failed`);
    assert.match(fs.readFileSync(logCn, 'utf8'), /中文编码正常_通过/);
  }
});

test('agy-run.ps1 精确区分 exit_code / launch_failed / timeout（禁止自动重跑）', (t) => {
  const d = makeTmp(t);
  const sh = 'powershell.exe';

  const logExit = path.join(d, 'exit.log');
  const rExit = spawnSync(
    sh,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', RUNNER, '-Command', 'Write-Output "FAIL_23"; exit 23', '-LogFile', logExit],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(rExit.status, 23);
  assert.match(rExit.stdout, /status=exit_code/);

  const logLaunch = path.join(d, 'launch.log');
  const rLaunch = spawnSync(
    sh,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', RUNNER, '-Exec', '-FilePath', 'definitely_missing_binary_xyz_999.exe', '-LogFile', logLaunch],
    { encoding: 'utf8', windowsHide: true }
  );
  // 注：ParameterSetName='Exec' 无需 -Exec 开关
  const rLaunch2 = rLaunch.status === 127 ? rLaunch : spawnSync(
    sh,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', RUNNER, '-FilePath', 'definitely_missing_binary_xyz_999.exe', '-LogFile', logLaunch],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(rLaunch2.status, 127, rLaunch2.stdout + rLaunch2.stderr);
  assert.match(fs.readFileSync(logLaunch, 'utf8'), /launch_failed/);
  assert.match(rLaunch2.stdout, /status=launch_failed/);

  const logTo = path.join(d, 'timeout.log');
  const rTo = spawnSync(
    sh,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', RUNNER, '-Command', 'Start-Sleep -Seconds 15; Write-Output "SHOULD_NOT_REACH"', '-TimeoutSec', '2', '-LogFile', logTo],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(rTo.status, 124, rTo.stdout + rTo.stderr);
  assert.match(fs.readFileSync(logTo, 'utf8'), /no auto-rerun/);
  assert.match(rTo.stdout, /status=timeout/);
});
