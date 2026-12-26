import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import {
  collectDesktopRelayJob,
  inspectDesktopRelayJob,
  peekDesktopRelayJob,
  prepareDesktopRelayJob,
  readDesktopRelayUnit,
} from '../gemlatch-web/desktop-relay.mjs';
import { resolveRelayRoute, route } from '../gemlatch-web/desktop.mjs';
import { runCli } from '../gemlatch-web/gemlatch-cli.mjs';
import { inspectJobStatus, readJobResult } from '../gemlatch-web/handoff.mjs';
import { handleRequest } from '../gemlatch-web/mcp-server.mjs';
import { readDesktopRelayReceipt } from '../scripts/work/adapters.mjs';
import { journal } from '../gemlatch-web/relay-journal.mjs';
import { locations, load } from '../gemlatch-web/relay-scan.mjs';
import { main as watchMain } from '../gemlatch-web/relay-watch.mjs';

const sha = (buf) => createHash('sha256').update(buf).digest('hex');

function makeEnv() {
  const base = mkdtempSync(join(tmpdir(), 'relay-m1-'));
  const work = join(base, 'work');
  const jobs = join(base, 'jobs');
  const root = join(base, 'agy-desktop-m1test');
  mkdirSync(work, { recursive: true });
  mkdirSync(jobs, { recursive: true });
  mkdirSync(root, { recursive: true });
  return { base, work, jobs, root };
}

function tokenFromRequest(relayDir, unitId) {
  const txt = readFileSync(join(relayDir, 'units', unitId, 'request.txt'), 'utf8');
  const m = txt.match(/"token"\s*:\s*"([^"]+)"/);
  assert.ok(m, `token missing for ${unitId}`);
  return m[1];
}

function writeUnitDone(relayDir, jobId, unitId, attempt, token, artifact, body) {
  const outDir = join(relayDir, 'units', unitId, 'output');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, artifact), body, 'utf8');
  writeFileSync(
    join(outDir, 'DONE.json'),
    JSON.stringify({
      schema: 'agy.desktop.done.v2',
      job_id: jobId,
      unit_id: unitId,
      attempt,
      token,
      status: 'ok',
      artifact,
    }),
    'utf8'
  );
}

function dirSnapshot(dir) {
  const out = {};
  const walk = (cur) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[full] = sha(readFileSync(full));
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

test('M1-01) resolveRelayRoute / watch 路由默认 desktop v2，禁止静默回退 Web', async () => {
  const savedRoot = process.env.AGY_DESKTOP_ROOT;
  try {
    // 兼容旧契约：未带 watch 时 route({}) 仍返回 'web'
    assert.equal(route({}), 'web');

    delete process.env.AGY_DESKTOP_ROOT;
    assert.equal(resolveRelayRoute({ watch: true }).code, 'desktop_root_missing');
    assert.throws(() => route({ watch: true }), /desktop_root_missing/);

    const env = makeEnv();
    try {
      process.env.AGY_DESKTOP_ROOT = env.root;
      assert.equal(resolveRelayRoute({ watch: true }).backend, 'desktop');
      assert.equal(route({ watch: true }), 'desktop');
      assert.equal(resolveRelayRoute({ watch: true, localOnly: true }).code, 'local_only_blocked');
      assert.equal(resolveRelayRoute({ watch: true, template: 'recon' }).code, 'param_conflict');
      assert.equal(resolveRelayRoute({ watch: true, backend: 'web' }).code, 'web_unauthorized');

      // CLI batch plan 在未传 --backend 且缺根时不得静默走 Web
      delete process.env.AGY_DESKTOP_ROOT;
      const specFile = join(env.base, 'spec.json');
      writeFileSync(specFile, JSON.stringify({ units: [{ id: 'u01', prompt: 'hello', format: 'md', out_file: 'a.md' }] }));
      const blocked = await runCli(['batch', 'plan', '--spec', specFile, '--workdir', env.work, '--jobs-dir', env.jobs, '--watch']);
      assert.equal(blocked.ok, false);
      assert.equal(blocked.status, 'desktop_root_missing');

      // MCP 工具数维持 6 个
      const tools = await handleRequest({ id: 1, method: 'tools/list' });
      assert.equal(tools.result.tools.length, 6);
    } finally {
      rmSync(env.base, { recursive: true, force: true });
    }
  } finally {
    if (savedRoot === undefined) delete process.env.AGY_DESKTOP_ROOT;
    else process.env.AGY_DESKTOP_ROOT = savedRoot;
  }
});

test('M1-02) status / batch status / handoff / adapters 连续 20 次查询严格纯只读，且正确识别 units/<id>/output/result.<fmt>', async () => {
  const env = makeEnv();
  const savedRoot = process.env.AGY_DESKTOP_ROOT;
  try {
    process.env.AGY_DESKTOP_ROOT = env.root;
    const prep = prepareDesktopRelayJob({
      workdir: env.work,
      jobsDir: env.jobs,
      desktopRoot: env.root,
      units: [
        { id: 'u01', prompt: 'unit 1', format: 'md', out_file: 'out/1.md', min_chars: 10 },
        { id: 'u02', prompt: 'unit 2', format: 'md', out_file: 'out/2.md', min_chars: 10 },
      ],
      keepRelay: true,
    });
    const tok1 = tokenFromRequest(prep.relay_dir, 'u01');
    writeUnitDone(prep.relay_dir, prep.job_id, 'u01', 1, tok1, 'result.md', '这是一份足够长的模拟 Markdown 内容。');

    const beforeJobs = dirSnapshot(env.jobs);
    const beforeWork = dirSnapshot(env.work);
    const beforeRelay = dirSnapshot(prep.relay_dir);

    for (let i = 0; i < 20; i++) {
      const s1 = await runCli(['status', prep.job_id, '--jobs-dir', env.jobs]);
      assert.equal(s1.readOnly, true);
      assert.equal(s1.received_units, 1);
      assert.equal(s1.promoted_units, 0);
      assert.equal(s1.content_verified, false);

      const s2 = await runCli(['batch', 'status', '--job', prep.job_id, '--jobs-dir', env.jobs]);
      assert.equal(s2.readOnly, true);
      assert.equal(s2.received_units, 1);
      assert.equal(s2.observing_units, 1);

      const s3 = inspectJobStatus(prep.job_id, env.jobs);
      assert.equal(s3.readOnly, true);
      assert.equal(s3.received_units, 1);

      const s4 = readDesktopRelayReceipt({ jobsDir: env.jobs, jobId: prep.job_id });
      assert.equal(s4.status, 'observed');
      assert.equal(s4.receipt.receivedUnits, 1);
      assert.equal(s4.receipt.promotedUnits, 0);
      assert.equal(s4.receipt.contentVerified, false);
      assert.match(s4.receipt.summary, /收到 1/);
    }

    assert.deepEqual(dirSnapshot(env.jobs), beforeJobs);
    assert.deepEqual(dirSnapshot(env.work), beforeWork);
    assert.deepEqual(dirSnapshot(prep.relay_dir), beforeRelay);
    assert.equal(existsSync(join(env.work, 'out', '1.md')), false);

    // 显式 collect 后才回写；read 默认只读，不自动标记 read_confirmed
    const col = await runCli(['collect', prep.job_id, '--jobs-dir', env.jobs]);
    assert.equal(col.status, 'partial');
    assert.equal(col.verified_units, 1);
    assert.equal(col.promoted_units, 1);
    assert.equal(existsSync(join(env.work, 'out', '1.md')), true);
    const metaBeforeRead = sha(readFileSync(join(env.jobs, `${prep.job_id}.json`)));
    const readRes = readJobResult(prep.job_id, env.jobs, { unitId: 'u01' });
    assert.equal(readRes.ok, true);
    assert.equal(readRes.readOnly, true);
    assert.equal(sha(readFileSync(join(env.jobs, `${prep.job_id}.json`))), metaBeforeRead);
  } finally {
    if (savedRoot === undefined) delete process.env.AGY_DESKTOP_ROOT;
    else process.env.AGY_DESKTOP_ROOT = savedRoot;
    rmSync(env.base, { recursive: true, force: true });
  }
});

test('M1-03) 跨进程并发双提交原子去重，且不同账号互相隔离', async () => {
  const env = makeEnv();
  try {
    const script = `
      import { prepareDesktopRelayJob } from './gemlatch-web/desktop-relay.mjs';
      const [work, jobs, root, acct] = process.argv.slice(1);
      const r = prepareDesktopRelayJob({
        workdir: work, jobsDir: jobs, desktopRoot: root, accountHash: acct,
        units: [{ id: 'u01', prompt: 'same prompt', format: 'md', out_file: 'out/same.md' }],
      });
      console.log(JSON.stringify({ job_id: r.job_id, reused: r.reused }));
    `;
    const runOne = (acct) => new Promise((resolve, reject) => {
      const c = spawn(process.execPath, ['--input-type=module', '-e', script, env.work, env.jobs, env.root, acct], {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '', err = '';
      c.stdout.on('data', (d) => { out += d; });
      c.stderr.on('data', (d) => { err += d; });
      c.on('close', (code) => {
        if (code !== 0) reject(new Error(err || out));
        else resolve(JSON.parse(out.trim()));
      });
    });

    const [a, b, otherAcct] = await Promise.all([
      runOne('acct_A'),
      runOne('acct_A'),
      runOne('acct_B'),
    ]);
    assert.equal(a.job_id, b.job_id);
    assert.equal(Number(a.reused) + Number(b.reused), 1);
    assert.notEqual(otherAcct.job_id, a.job_id);
    assert.equal(otherAcct.reused, false);
  } finally {
    rmSync(env.base, { recursive: true, force: true });
  }
});

test('M1-04) 崩溃回放不二次覆盖、用户改稿阻断、活跃观察者延迟清理', async () => {
  const env = makeEnv();
  try {
    const prep = prepareDesktopRelayJob({
      workdir: env.work,
      jobsDir: env.jobs,
      desktopRoot: env.root,
      units: [{ id: 'u01', prompt: 'crash test', format: 'md', out_file: 'out/target.md', min_chars: 10 }],
    });
    const body = '这是崩溃回放验证使用的完整长文本内容。';
    const expectedSha = sha(Buffer.from(body, 'utf8'));
    const tok = tokenFromRequest(prep.relay_dir, 'u01');
    writeUnitDone(prep.relay_dir, prep.job_id, 'u01', 1, tok, 'result.md', body);

    // 模拟崩溃：替换已完成，meta 中仍有 pending_promote 且未标记 verified
    mkdirSync(join(env.work, 'out'), { recursive: true });
    writeFileSync(join(env.work, 'out', 'target.md'), body, 'utf8');
    const metaPath = join(env.jobs, `${prep.job_id}.json`);
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    meta.units[0].pending_promote = {
      expected_sha256: expectedSha,
      dest_path: join(env.work, 'out', 'target.md'),
      at: new Date().toISOString(),
    };
    writeFileSync(metaPath, JSON.stringify(meta, null, 2));

    // 启动活跃观察者（模拟观察者仍在线）-> collect 完成回写但不提前删目录
    const loc = locations(prep.job_id, env.jobs, env.root);
    const { round } = load(loc);
    const j = journal(loc.db, prep.job_id);
    j.claim(round, 1, 'live-owner');
    j.close();

    const col = collectDesktopRelayJob(prep.job_id, env.jobs, { stableWindowMs: 20 });
    assert.equal(col.status, 'verified');
    assert.equal(col.units[0].result_digest, expectedSha);
    assert.equal(col.relay_cleaned, false, '活跃观察者存在时必须延迟清理');
    assert.equal(existsSync(prep.relay_dir), true);

    // 另一个任务：模拟用户手动改稿 -> 必须阻断为 destination_modified_conflict
    const prep2 = prepareDesktopRelayJob({
      workdir: env.work,
      jobsDir: env.jobs,
      desktopRoot: env.root,
      units: [{ id: 'u01', prompt: 'conflict test', format: 'md', out_file: 'out/user.md', min_chars: 10 }],
    });
    const tok2 = tokenFromRequest(prep2.relay_dir, 'u01');
    writeUnitDone(prep2.relay_dir, prep2.job_id, 'u01', 1, tok2, 'result.md', '这是新生成的候选长文本，不得覆盖用户改稿。');
    writeFileSync(join(env.work, 'out', 'user.md'), '用户手动修改过的内容', 'utf8');
    const col2 = collectDesktopRelayJob(prep2.job_id, env.jobs, { stableWindowMs: 20 });
    assert.equal(col2.status, 'needs_review');
    assert.equal(col2.units[0].last_reason, 'destination_modified_conflict');
    assert.equal(readFileSync(join(env.work, 'out', 'user.md'), 'utf8'), '用户手动修改过的内容');
  } finally {
    rmSync(env.base, { recursive: true, force: true });
  }
});

test('M1-05) 失败单元补单保留原始要求与输入摘要，归档旧 DONE/产物并重绑监控日志轮次', () => {
  const env = makeEnv();
  try {
    writeFileSync(join(env.work, 'input.md'), '核心输入材料', 'utf8');
    const prep = prepareDesktopRelayJob({
      workdir: env.work,
      jobsDir: env.jobs,
      desktopRoot: env.root,
      units: [
        { id: 'u01', prompt: '第一份正常要求', format: 'md', out_file: 'out/1.md', min_chars: 10 },
        { id: 'u02', prompt: '第二份原始核心要求-不可丢失', format: 'md', out_file: 'out/2.md', min_chars: 20, context_files: ['input.md'] },
      ],
      keepRelay: true,
    });
    const loc = locations(prep.job_id, env.jobs, env.root);
    const { round: round1 } = load(loc);
    const j = journal(loc.db, prep.job_id);
    j.claim(round1, 2, 'owner1');
    j.close();

    writeUnitDone(prep.relay_dir, prep.job_id, 'u01', 1, tokenFromRequest(prep.relay_dir, 'u01'), 'result.md', '第一份足够长的有效 Markdown 文档。');
    writeUnitDone(prep.relay_dir, prep.job_id, 'u02', 1, tokenFromRequest(prep.relay_dir, 'u02'), 'result.md', '太短');

    const partial = inspectDesktopRelayJob(prep.job_id, env.jobs, { stableWindowMs: 20, autoPrepareResume: true });
    assert.equal(partial.status, 'partial');
    assert.equal(partial.verified_units, 1);
    assert.equal(partial.failed_units, 1);

    // 旧 DONE 与旧产物已归档失效
    assert.equal(existsSync(join(prep.relay_dir, 'units', 'u02', 'output', 'DONE.json')), false);
    assert.equal(existsSync(join(prep.relay_dir, 'units', 'u02', 'output', 'result.md')), false);
    assert.equal(existsSync(join(prep.relay_dir, 'units', 'u02', 'output', 'archive-attempt-1', 'DONE.json')), true);
    assert.equal(existsSync(join(prep.relay_dir, 'units', 'u02', 'output', 'archive-attempt-1', 'result.md')), true);

    // 新 request.txt 完整保留原始需求与材料 SHA-256 清单
    const newReq = readFileSync(join(prep.relay_dir, 'units', 'u02', 'request.txt'), 'utf8');
    assert.match(newReq, /第二份原始核心要求-不可丢失/);
    assert.match(newReq, /input\/1-input\.md \(sha256=/);
    assert.match(newReq, /min_chars_not_met/);

    // 监控日志已重绑到新轮次，且历史事件保留
    const { round: round2 } = load(loc);
    assert.notEqual(round2, round1);
    const j2 = journal(loc.db, prep.job_id, { readOnly: true });
    assert.equal(j2.read().round, round2);
    assert.ok(j2.events().some((e) => e.kind === 'round_rebound'));
    j2.close();

    // 使用新 token 完成 u02
    const tok2 = tokenFromRequest(prep.relay_dir, 'u02');
    writeUnitDone(prep.relay_dir, prep.job_id, 'u02', 2, tok2, 'result.md', '这是第二份重试后补齐的完整有效 Markdown 长文本内容。');
    const done = collectDesktopRelayJob(prep.job_id, env.jobs, { stableWindowMs: 20 });
    assert.equal(done.status, 'verified');
    assert.equal(done.verified_units, 2);

    // readDesktopRelayUnit 显式 confirmRead 才标记 read_confirmed
    const readConf = readDesktopRelayUnit(prep.job_id, env.jobs, { unitId: 'u02', confirmRead: true });
    assert.equal(readConf.ok, true);
    assert.equal(readConf.readOnly, false);
    const finalStatus = peekDesktopRelayJob(prep.job_id, env.jobs);
    assert.equal(finalStatus.retrieved_units, 2);
  } finally {
    rmSync(env.base, { recursive: true, force: true });
  }
});
