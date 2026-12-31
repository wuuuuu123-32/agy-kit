import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';

import {
  scope as hostScope,
  withInlineMonitor,
  serve as hostServe,
  plan as hostPlan,
  control as hostControl,
  status as hostStatus,
  waitResult as hostWaitResult,
  collect as hostCollect,
  hostEvents as hostGetEvents,
} from '../gemlatch-web/relay-host.mjs';
import { locations, load } from '../gemlatch-web/relay-scan.mjs';
import { journal } from '../gemlatch-web/relay-journal.mjs';

const ACCT = 'c'.repeat(64);
const BINDING = 'b'.repeat(64);
const CONV_HASH = '1'.repeat(64);
const ACCT_UI_HASH = '2'.repeat(64);

// 仅用于本文件串行模拟场景，宿主进程和文件操作另有真实时间覆盖。
async function runWithVirtualClock(t, scenario) {
  const clock = t.mock.timers;
  clock.enable({apis:['Date','setTimeout'], now:Date.now()});
  try {
    syncBuiltinESMExports(); // 同步 node:timers/promises 具名导入
    let done = false;
    const run = Promise.resolve().then(() => scenario(t));
    run.then(() => {done = true;}, () => {done = true;});
    for (let ticks = 0; !done; ticks++) {
      await new Promise(resolve => setImmediate(resolve));
      if (done) break;
      assert.ok(ticks < 3600, '模拟时间超过 360 秒，检查异步等待和退出条件');
      clock.tick(100);
    }
    return await run;
  } finally {
    clock.reset();
    syncBuiltinESMExports();
  }
}

function virtualTest(name, scenario) {
  test(name, t => runWithVirtualClock(t, scenario));
}

for (const mode of ['完成','抛错','超时']) {
  test('模拟时钟还原 Date、全局定时器和具名导入：' + mode, async t => {
    const original = {Date, setTimeout, delay};
    const run = runWithVirtualClock(t, async () => {
      const start = Date.now();
      await delay(200);
      assert.equal(Date.now() - start, 200);
      if (mode === '抛错') throw Error('scenario_failure');
      if (mode === '超时') await delay(360000);
    });
    if (mode === '完成') await run;
    else await assert.rejects(run, mode === '抛错' ? /scenario_failure/ : /模拟时间超过 360 秒/);
    assert.equal(Date, original.Date);
    assert.equal(setTimeout, original.setTimeout);
    assert.equal(delay, original.delay);
  });
}

function makeEnv(t) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'relay-cont-'));
  const jobs = join(dir, 'jobs');
  const root = join(dir, 'agy-desktop-conttest');
  const work = join(dir, 'work');
  for (const d of [jobs, root, work]) fs.mkdirSync(d, { recursive: true });
  const sc = hostScope(jobs, root, work, ACCT);
  const writeUnitOutput = (jobId, unitId, text = '# Done\n\nValid synthetic unit deliverable content.') => {
    const loc = locations(jobId, jobs, root);
    const { m } = load(loc);
    const u = m.units.find((x) => x.unit_id === unitId);
    const uDir = join(loc.dir, 'units', unitId);
    const token = fs.readFileSync(join(uDir, 'request.txt'), 'utf8').match(/"token"\s*:\s*"([^"]+)"/)[1];
    fs.writeFileSync(join(uDir, 'output', u.artifact), text, 'utf8');
    fs.writeFileSync(join(uDir, 'output', 'DONE.json'), JSON.stringify({
      schema: 'agy.desktop.done.v2',
      job_id: jobId,
      unit_id: unitId,
      attempt: u.attempt,
      token,
      status: 'ok',
      artifact: u.artifact,
    }), 'utf8');
  };
  const sessionMeta = {
    windowId: '12345',
    pid: 9999,
    appInstance: '9999:100',
    conversationHash: CONV_HASH,
    accountUiHash: ACCT_UI_HASH,
    rootChip: 'agy-desktop-conttest',
  };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }));
  return { dir, jobs, root, work, sc, writeUnitOutput, sessionMeta };
}

function makeEvidence(job, round, overrides = {}) {
  const now = Date.now();
  return {
    job,
    round,
    binding: BINDING,
    at: now,
    messageDigest: 'err-digest-1',
    domTextDigest: 'dom-digest-1',
    auto: true,
    focusAllowed: true,
    unlocked: true,
    userIdle: true,
    sameAccount: true,
    sameWindow: true,
    sameConversation: true,
    explicitDisconnect: true,
    silentStall: false,
    draftEmpty: true,
    noNewMessages: true,
    notGenerating: true,
    remainingConfirmed: true,
    quietOff: true,
    observerHealthy: true,
    ...overrides,
  };
}

function forceStall(jobs, root, jobId, patch = {}) {
  const loc = locations(jobId, jobs, root);
  const jr = journal(loc.db, jobId);
  try {
    const s = jr.read();
    const past = Date.now() - 350000;
    const dbW = new DatabaseSync(loc.db);
    try {
      dbW.prepare('UPDATE state SET body=? WHERE id=1').run(JSON.stringify({
        ...s,
        sentAt: Math.min(s.sentAt || past, past),
        progress: s.progress != null ? Math.min(s.progress, past) : null,
        continuedAt: s.continuedAt != null ? past : null,
        endAt: past + 1000,
        state: 'check_stall',
        ...patch,
      }));
    } finally {
      dbW.close();
    }
  } finally {
    jr.close();
  }
}

function makeUnits(count) {
  return Array.from({ length: count }, (_, i) => ({
    unit_id: `u${i + 1}`,
    format: 'md',
    out_file: `${i + 1}.md`,
    prompt: `unit ${i + 1}`,
    min_chars: 10,
  }));
}

virtualTest('断联续跑-01) 任意进度（1/4 缺 3 份）+ 用户正在操作（userIdle=false）-> 照常续发 1 次并收齐回写', async (t) => {
  const { jobs, root, work, sc, writeUnitOutput, sessionMeta } = makeEnv(t);
  let sentCount = 0;
  let probeCall = 0;
  const ac = new AbortController();
  const serving = hostServe(sc, {
    signal: ac.signal,
    autoContinue: true,
    continueCooldownMs: 0,
    prefsReader: () => ({ quietOn: false, noFocus: false, noPopup: false, autoAllowed: true }),
    continueDelay: async () => {},
    probeFactory: (snap) => async () => {
      probeCall++;
      const now = Date.now();
      return makeEvidence(snap.job, snap.round, {
        at: probeCall % 2 === 1 ? now - 3000 : now,
        userIdle: false,
      });
    },
    transportFactory: () => ({
      confirmStillSafe: async () => true,
      sendLiteralOnce: async (lit) => {
        assert.equal(lit, '继续');
        sentCount++;
        return { confirmedNewTurn: true };
      },
    }),
  });
  try {
    await delay(300);
    const p = await hostPlan(sc, { units: makeUnits(4) });
    const id = p.job;
    hostControl(sc, id, 'sent', BINDING, sessionMeta);
    writeUnitOutput(id, 'u1');
    for (let i = 0; i < 30; i++) {
      if (hostStatus(sc, id).formatOk === 1) break;
      await delay(300);
    }
    assert.equal(hostStatus(sc, id).formatOk, 1);

    forceStall(jobs, root, id);
    for (let i = 0; i < 30; i++) {
      if (hostStatus(sc, id).autoContinueStatus === 'accepted') break;
      await delay(300);
    }
    assert.equal(sentCount, 1);
    const st = hostStatus(sc, id);
    assert.equal(st.autoContinueStatus, 'accepted');
    assert.equal(st.continueCount, 1);
    assert.equal(st.state, 'watch');

    writeUnitOutput(id, 'u2');
    writeUnitOutput(id, 'u3');
    writeUnitOutput(id, 'u4');
    const ready = await hostWaitResult(sc, id, 20000);
    assert.equal(ready.state, 'format_ready');
    assert.equal(ready.formatOk, 4);
    assert.equal(sentCount, 1);

    const col = await hostCollect(sc, id);
    assert.equal(col.verified, 4);
    for (let i = 1; i <= 4; i++) assert.ok(fs.existsSync(join(work, `${i}.md`)));
    const ev = hostGetEvents(sc, 10);
    assert.ok(ev.events.some((e) => e.kind === 'auto_continue_accepted'));
  } finally {
    ac.abort();
    await serving.catch(() => {});
  }
});

virtualTest('断联续跑-02) 多轮续跑与无进展止损：有进展允许连续续跑，零进展立刻停手防死循环', async (t) => {
  const { jobs, root, sc, writeUnitOutput, sessionMeta } = makeEnv(t);
  let sentCount = 0;
  let probeCall = 0;
  const ac = new AbortController();
  const serving = hostServe(sc, {
    signal: ac.signal,
    autoContinue: true,
    continueCooldownMs: 0,
    prefsReader: () => ({ quietOn: false, noFocus: false, noPopup: false, autoAllowed: true }),
    continueDelay: async () => {},
    probeFactory: (snap) => async () => {
      probeCall++;
      const now = Date.now();
      return makeEvidence(snap.job, snap.round, {
        at: probeCall % 2 === 1 ? now - 3000 : now,
        userIdle: false,
      });
    },
    transportFactory: () => ({
      confirmStillSafe: async () => true,
      sendLiteralOnce: async (lit) => {
        assert.equal(lit, '继续');
        sentCount++;
        return { confirmedNewTurn: true };
      },
    }),
  });
  try {
    await delay(250);
    const p = await hostPlan(sc, { units: makeUnits(4) });
    const id = p.job;
    hostControl(sc, id, 'sent', BINDING, sessionMeta);

    // 1/4 -> 续第 1 次
    writeUnitOutput(id, 'u1');
    for (let i = 0; i < 30; i++) {
      if (hostStatus(sc, id).formatOk === 1) break;
      await delay(250);
    }
    forceStall(jobs, root, id);
    for (let i = 0; i < 30; i++) {
      if (hostStatus(sc, id).continueCount === 1) break;
      await delay(250);
    }
    assert.equal(sentCount, 1);

    // 写入 u2 (2/4 产生进展) -> 再次停滞 -> 续第 2 次
    writeUnitOutput(id, 'u2');
    for (let i = 0; i < 30; i++) {
      if (hostStatus(sc, id).formatOk === 2) break;
      await delay(250);
    }
    forceStall(jobs, root, id);
    for (let i = 0; i < 30; i++) {
      if (hostStatus(sc, id).continueCount === 2) break;
      await delay(250);
    }
    assert.equal(sentCount, 2);

    // 写入 u3 (3/4 产生进展) -> 再次停滞 -> 续第 3 次
    writeUnitOutput(id, 'u3');
    for (let i = 0; i < 30; i++) {
      if (hostStatus(sc, id).formatOk === 3) break;
      await delay(250);
    }
    forceStall(jobs, root, id);
    for (let i = 0; i < 30; i++) {
      if (hostStatus(sc, id).continueCount === 3) break;
      await delay(250);
    }
    assert.equal(sentCount, 3);

    // 无新文件产出，再次停滞 -> 必须停手为 resume_unresolved，不再发第 4 次
    forceStall(jobs, root, id);
    for (let i = 0; i < 20; i++) {
      if (hostStatus(sc, id).state === 'resume_unresolved') break;
      await delay(250);
    }
    const st = hostStatus(sc, id);
    assert.equal(st.state, 'resume_unresolved');
    await delay(1500);
    assert.equal(sentCount, 3);
  } finally {
    ac.abort();
    await serving.catch(() => {});
  }
});

virtualTest('断联续跑-03) 早期 0/4 断联也能自动续跑', async (t) => {
  const { jobs, root, sc, sessionMeta } = makeEnv(t);
  let sentCount = 0;
  let probeCall = 0;
  const ac = new AbortController();
  const serving = hostServe(sc, {
    signal: ac.signal,
    autoContinue: true,
    continueCooldownMs: 0,
    prefsReader: () => ({ quietOn: false, noFocus: false, noPopup: false, autoAllowed: true }),
    continueDelay: async () => {},
    probeFactory: (snap) => async () => {
      probeCall++;
      const now = Date.now();
      return makeEvidence(snap.job, snap.round, {
        at: probeCall % 2 === 1 ? now - 3000 : now,
        userIdle: false,
      });
    },
    transportFactory: () => ({
      confirmStillSafe: async () => true,
      sendLiteralOnce: async (lit) => {
        assert.equal(lit, '继续');
        sentCount++;
        return { confirmedNewTurn: true };
      },
    }),
  });
  try {
    await delay(250);
    const p = await hostPlan(sc, { units: makeUnits(4) });
    const id = p.job;
    hostControl(sc, id, 'sent', BINDING, sessionMeta);
    forceStall(jobs, root, id);
    for (let i = 0; i < 30; i++) {
      if (hostStatus(sc, id).autoContinueStatus === 'accepted') break;
      await delay(250);
    }
    assert.equal(sentCount, 1);
    assert.equal(hostStatus(sc, id).formatOk, 0);
    assert.equal(hostStatus(sc, id).continueCount, 1);
  } finally {
    ac.abort();
    await serving.catch(() => {});
  }
});

virtualTest('断联续跑-04) 静默停滞（无报错条 explicitDisconnect=false，仅 silentStall=true + domTextDigest 稳定）也能续跑', async (t) => {
  const { jobs, root, sc, sessionMeta } = makeEnv(t);
  let sentCount = 0;
  let probeCall = 0;
  const ac = new AbortController();
  const serving = hostServe(sc, {
    signal: ac.signal,
    autoContinue: true,
    continueCooldownMs: 0,
    prefsReader: () => ({ quietOn: false, noFocus: false, noPopup: false, autoAllowed: true }),
    continueDelay: async () => {},
    probeFactory: (snap) => async () => {
      probeCall++;
      const now = Date.now();
      return makeEvidence(snap.job, snap.round, {
        at: probeCall % 2 === 1 ? now - 3000 : now,
        messageDigest: '',
        domTextDigest: 'stable-dom-sha',
        explicitDisconnect: false,
        silentStall: true,
        userIdle: false,
      });
    },
    transportFactory: () => ({
      confirmStillSafe: async () => true,
      sendLiteralOnce: async (lit) => {
        assert.equal(lit, '继续');
        sentCount++;
        return { confirmedNewTurn: true };
      },
    }),
  });
  try {
    await delay(250);
    const p = await hostPlan(sc, { units: makeUnits(4) });
    const id = p.job;
    hostControl(sc, id, 'sent', BINDING, sessionMeta);
    forceStall(jobs, root, id);
    for (let i = 0; i < 30; i++) {
      if (hostStatus(sc, id).autoContinueStatus === 'accepted') break;
      await delay(250);
    }
    assert.equal(sentCount, 1);
    assert.equal(hostStatus(sc, id).autoContinueStatus, 'accepted');
  } finally {
    ac.abort();
    await serving.catch(() => {});
  }
});

virtualTest('断联续跑-05) 核心安全底线负向矩阵：草稿非空 / 会话漂移 / 账号漂移 / 新消息 / 免打扰 均 0 发送', async (t) => {
  const cases = [
    ['draft_non_empty', { draftEmpty: false }, { quietOn: false, noFocus: false, noPopup: false, autoAllowed: true }],
    ['conv_drift', { sameConversation: false }, { quietOn: false, noFocus: false, noPopup: false, autoAllowed: true }],
    ['acct_drift', { sameAccount: false }, { quietOn: false, noFocus: false, noPopup: false, autoAllowed: true }],
    ['new_message', { noNewMessages: false }, { quietOn: false, noFocus: false, noPopup: false, autoAllowed: true }],
    ['quiet_on', {}, { quietOn: true, noFocus: true, noPopup: true, autoAllowed: false }],
  ];
  for (const [name, evPatch, prefs] of cases) {
    const { jobs, root, sc, writeUnitOutput, sessionMeta } = makeEnv(t);
    let sentCount = 0;
    let probes = 0;
    const ac = new AbortController();
    const serving = hostServe(sc, {
      signal: ac.signal,
      autoContinue: true,
      continueCooldownMs: 0,
      prefsReader: () => prefs,
      continueDelay: async () => {},
      probeFactory: (snap) => async () => {
        probes++;
        return makeEvidence(snap.job, snap.round, { at: Date.now() - 3000, ...evPatch });
      },
      transportFactory: () => ({
        confirmStillSafe: async () => true,
        sendLiteralOnce: async () => { sentCount++; return { confirmedNewTurn: true }; },
      }),
    });
    try {
      await delay(250);
      const p = await hostPlan(sc, { units: makeUnits(2) });
      hostControl(sc, p.job, 'sent', BINDING, sessionMeta);
      writeUnitOutput(p.job, 'u1');
      for (let i = 0; i < 30; i++) {
        if (hostStatus(sc, p.job).formatOk === 1) break;
        await delay(250);
      }
      forceStall(jobs, root, p.job);
      for (let i = 0; i < 20; i++) {
        if (hostStatus(sc, p.job).autoContinueStatus === 'held') break;
        await delay(250);
      }
      assert.equal(sentCount, 0, name);
      assert.equal(hostStatus(sc, p.job).autoContinueStatus, 'held', name);
      if (name === 'quiet_on') assert.equal(probes, 0, '免打扰必须 0 探测');
    } finally {
      ac.abort();
      await serving.catch(() => {});
    }
  }
});

virtualTest('断联续跑-06) 发送结果不明永久冻结 send_unknown，绝不重发', async (t) => {
  const { jobs, root, sc, writeUnitOutput, sessionMeta } = makeEnv(t);
  let sentCount = 0;
  let probeCall = 0;
  const ac = new AbortController();
  const serving = hostServe(sc, {
    signal: ac.signal,
    autoContinue: true,
    continueCooldownMs: 0,
    prefsReader: () => ({ quietOn: false, noFocus: false, noPopup: false, autoAllowed: true }),
    continueDelay: async () => {},
    probeFactory: (snap) => async () => {
      probeCall++;
      const now = Date.now();
      return makeEvidence(snap.job, snap.round, { at: probeCall % 2 === 1 ? now - 3000 : now });
    },
    transportFactory: () => ({
      confirmStillSafe: async () => true,
      sendLiteralOnce: async () => { sentCount++; return { confirmedNewTurn: false }; },
    }),
  });
  try {
    await delay(250);
    const p = await hostPlan(sc, { units: makeUnits(2) });
    hostControl(sc, p.job, 'sent', BINDING, sessionMeta);
    writeUnitOutput(p.job, 'u1');
    for (let i = 0; i < 30; i++) {
      if (hostStatus(sc, p.job).formatOk === 1) break;
      await delay(250);
    }
    forceStall(jobs, root, p.job);
    for (let i = 0; i < 20; i++) {
      if (hostStatus(sc, p.job).autoContinueStatus === 'unknown') break;
      await delay(250);
    }
    assert.equal(sentCount, 1);
    const st = hostStatus(sc, p.job);
    assert.equal(st.state, 'send_unknown');
    assert.equal(st.autoContinueStatus, 'unknown');
    await delay(2200);
    assert.equal(sentCount, 1);
  } finally {
    ac.abort();
    await serving.catch(() => {});
  }
});

virtualTest('后台等待不会因生成中、最小化或单份缺标题中断，迟到的结果照常接收', async (t) => {
  const { jobs, root, sc, sessionMeta, writeUnitOutput }=makeEnv(t);
  const ac=new AbortController();
  let sends=0;
  const serving=hostServe(sc,{
    signal:ac.signal,autoContinue:true,
    prefsReader:()=>({quietOn:false,noFocus:false,noPopup:false,autoAllowed:true}),
    probeFactory:s=>async()=>makeEvidence(s.job,s.round,{notGenerating:false,generating:true}),
    transportFactory:()=>({sendLiteralOnce:async()=>{sends++;}}),
  });
  try {
    const units=makeUnits(2);
    units[0].required_sections=['考前1小时'];
    const {job}=await hostPlan(sc,{units});
    hostControl(sc,job,'sent',BINDING,sessionMeta);
    forceStall(jobs,root,job);
    const result=hostWaitResult(sc,job,30000);
    await delay(3000);
    assert.equal(hostStatus(sc,job).holdReason,'generating');
    writeUnitOutput(job,'u1','# 待审核\n\nThis draft is missing a section.');
    for(let i=0;i<35&&!hostStatus(sc,job).failed;i++)await delay(250);
    assert.equal(hostStatus(sc,job).failed,1);
    assert.equal(hostStatus(sc,job).state,'watch');
    await delay(1800);
    writeUnitOutput(job,'u1','# 考前 1 小时\n\nThis is now complete.');
    writeUnitOutput(job,'u2');
    assert.equal((await result).state,'format_ready');
    assert.equal(sends,0);
  } finally {ac.abort();await serving;}
});

virtualTest('续发复查期间结果到达，不发送、不误报未知，继续验收',async t=>{
  const {jobs,root,sc,sessionMeta,writeUnitOutput}=makeEnv(t);
  const ac=new AbortController();
  let sent=0,probes=0,checked=false;
  const serving=hostServe(sc,{
    signal:ac.signal,autoContinue:true,
    prefsReader:()=>({quietOn:false,noFocus:false,noPopup:false,autoAllowed:true}),
    continueDelay:async()=>{},
    probeFactory:s=>async()=>makeEvidence(s.job,s.round,{at:Date.now()-(++probes%2?3000:0)}),
    transportFactory:s=>({
      confirmStillSafe:async()=>{checked=true;writeUnitOutput(s.job,'u1');return true;},
      sendLiteralOnce:async()=>{sent++;return {confirmedNewTurn:true};},
    }),
  });
  try{
    const {job}=await hostPlan(sc,{units:makeUnits(1)});
    hostControl(sc,job,'sent',BINDING,sessionMeta);
    forceStall(jobs,root,job);
    const result=await hostWaitResult(sc,job,18000);
    assert.equal(checked,true);
    assert.equal(sent,0);
    assert.equal(result.state,'format_ready');
    assert.equal(result.intent,null);
  }finally{ac.abort();await serving;}
});

test('单命令观察严格隔离，超时可手动恢复，禁止代管无关任务',async t=>{
  const {sc,writeUnitOutput}=makeEnv(t);
  const result=await withInlineMonitor(sc,{},async local=>{
    const plan=await hostPlan(local,{units:makeUnits(2)});
    assert.ok(plan.job);
    assert.equal(hostStatus(sc).reason,'inline_host_busy');
    await assert.rejects(hostPlan(sc,{units:makeUnits(1)}),/inline_host_busy/);
    await assert.rejects(hostPlan(local,{units:makeUnits(1)}),/inline_host_busy/);
    const row=hostStatus(local,plan.job);
    assert.ok(row.managed);
    hostControl(local,plan.job,'sent',BINDING);
    writeUnitOutput(plan.job,'u1');
    return hostWaitResult(local,plan.job,300);
  });
  assert.ok(result.inlineEnded);
  assert.equal(result.state,'wait_timeout');
  assert.equal(result.managed,false);
  assert.equal(hostStatus(sc).host,'offline');
  await assert.rejects(withInlineMonitor(sc,{},()=>assert.fail()),/existing_jobs_require_host/);
  await assert.rejects(withInlineMonitor(sc,{job:result.job,autoContinue:true},()=>assert.fail()),/resume_read_only/);
  writeUnitOutput(result.job,'u2');
  const r=await withInlineMonitor(sc,{job:result.job},local=>hostWaitResult(local,result.job,18000));
  assert.equal(r.state,'format_ready');
  assert.equal(r.monitor,'offline');
  assert.equal(hostStatus(sc).host,'offline');
  assert.equal((await hostCollect(sc,result.job)).verified,2);
});

test('单命令发生异常时释放租约，不能抢占已有独立监控',async t=>{
  const {sc}=makeEnv(t);
  await assert.rejects(withInlineMonitor(sc,{},()=>{throw Error('test_failure');}),/test_failure/);
  assert.equal(hostStatus(sc).host,'offline');
  const ac=new AbortController();
  const p=hostServe(sc,{signal:ac.signal});
  try{
    await assert.rejects(withInlineMonitor(sc,{},()=>assert.fail()),/host_busy/);
    assert.equal(hostStatus(sc).host,'live');
  }finally{ac.abort();await p;}
});
