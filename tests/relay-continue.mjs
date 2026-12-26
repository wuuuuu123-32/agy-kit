import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

import {
  scope as hostScope,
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
    auto: true,
    focusAllowed: true,
    unlocked: true,
    userIdle: true,
    sameAccount: true,
    sameWindow: true,
    sameConversation: true,
    explicitDisconnect: true,
    draftEmpty: true,
    noNewMessages: true,
    notGenerating: true,
    remainingConfirmed: true,
    quietOff: true,
    observerHealthy: true,
    ...overrides,
  };
}

function forceStall(jobs, root, jobId) {
  const loc = locations(jobId, jobs, root);
  const jr = journal(loc.db, jobId);
  try {
    const s = jr.read();
    const past = Date.now() - 350000;
    const dbW = new DatabaseSync(loc.db);
    try {
      dbW.prepare('UPDATE state SET body=? WHERE id=1').run(JSON.stringify({
        ...s,
        sentAt: past,
        progress: past,
        endAt: past + 1000,
        onlyLast: true,
        state: 'check_stall',
      }));
    } finally {
      dbW.close();
    }
  } finally {
    jr.close();
  }
}

test('断联续跑-01) 只缺末份 + 全部 14 门控通过 -> 仅发 1 次“继续”，waitResult 不提前退出，收齐后显式回写', async (t) => {
  const { jobs, root, work, sc, writeUnitOutput, sessionMeta } = makeEnv(t);
  let sentCount = 0;
  let probeCall = 0;
  const ac = new AbortController();
  const serving = hostServe(sc, {
    signal: ac.signal,
    autoContinue: true,
    prefsReader: () => ({ quietOn: false, noFocus: false, noPopup: false, autoAllowed: true }),
    continueDelay: async () => {},
    probeFactory: (snap) => async () => {
      probeCall++;
      const now = Date.now();
      // 让两次探测满足 b.at - a.at >= 5000（模拟时钟偏移）
      return makeEvidence(snap.job, snap.round, { at: probeCall === 1 ? now - 6000 : now });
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
    const p = await hostPlan(sc, {
      units: [
        { unit_id: 'u1', format: 'md', out_file: '1.md', prompt: 'one', min_chars: 10 },
        { unit_id: 'u2', format: 'md', out_file: '2.md', prompt: 'two', min_chars: 10 },
      ],
    });
    const id = p.job;
    hostControl(sc, id, 'sent', BINDING, sessionMeta);
    writeUnitOutput(id, 'u1');
    // 等待宿主扫出 1/2
    for (let i = 0; i < 30; i++) {
      if (hostStatus(sc, id).formatOk === 1) break;
      await delay(300);
    }
    assert.equal(hostStatus(sc, id).formatOk, 1);

    // 模拟断联停滞
    forceStall(jobs, root, id);
    // 等待自动续跑发生
    for (let i = 0; i < 30; i++) {
      const s = hostStatus(sc, id);
      if (s.autoContinueStatus === 'accepted') break;
      await delay(300);
    }
    assert.equal(sentCount, 1);
    const st = hostStatus(sc, id);
    assert.equal(st.autoContinueStatus, 'accepted');
    assert.equal(st.state, 'watch');

    // 写入迟到的第 2 份 -> waitResult 无缝等至 format_ready
    writeUnitOutput(id, 'u2');
    const ready = await hostWaitResult(sc, id, 20000);
    assert.equal(ready.state, 'format_ready');
    assert.equal(ready.formatOk, 2);
    assert.equal(sentCount, 1);

    const col = await hostCollect(sc, id);
    assert.equal(col.verified, 2);
    assert.ok(fs.existsSync(join(work, '1.md')));
    assert.ok(fs.existsSync(join(work, '2.md')));
    const ev = hostGetEvents(sc, 10);
    assert.ok(ev.events.some((e) => e.kind === 'auto_continue_accepted'));
  } finally {
    ac.abort();
    await serving.catch(() => {});
  }
});

test('断联续跑-02) 负向门控矩阵：草稿非空 / 会话漂移 / 账号漂移 / 用户活跃 / 新消息 / 免打扰 均 0 发送', async (t) => {
  const cases = [
    ['draft_non_empty', { draftEmpty: false }, { quietOn: false, noFocus: false, noPopup: false, autoAllowed: true }],
    ['conv_drift', { sameConversation: false }, { quietOn: false, noFocus: false, noPopup: false, autoAllowed: true }],
    ['acct_drift', { sameAccount: false }, { quietOn: false, noFocus: false, noPopup: false, autoAllowed: true }],
    ['user_active', { userIdle: false }, { quietOn: false, noFocus: false, noPopup: false, autoAllowed: true }],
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
      prefsReader: () => prefs,
      continueDelay: async () => {},
      probeFactory: (snap) => async () => {
        probes++;
        return makeEvidence(snap.job, snap.round, { at: Date.now() - 6000, ...evPatch });
      },
      transportFactory: () => ({
        confirmStillSafe: async () => true,
        sendLiteralOnce: async () => { sentCount++; return { confirmedNewTurn: true }; },
      }),
    });
    try {
      await delay(250);
      const p = await hostPlan(sc, {
        units: [
          { unit_id: 'u1', format: 'md', out_file: '1.md', prompt: 'one', min_chars: 10 },
          { unit_id: 'u2', format: 'md', out_file: '2.md', prompt: 'two', min_chars: 10 },
        ],
      });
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

test('断联续跑-03) 发送结果不明永久冻结 send_unknown，绝不重发', async (t) => {
  const { jobs, root, sc, writeUnitOutput, sessionMeta } = makeEnv(t);
  let sentCount = 0;
  let probeCall = 0;
  const ac = new AbortController();
  const serving = hostServe(sc, {
    signal: ac.signal,
    autoContinue: true,
    prefsReader: () => ({ quietOn: false, noFocus: false, noPopup: false, autoAllowed: true }),
    continueDelay: async () => {},
    probeFactory: (snap) => async () => {
      probeCall++;
      const now = Date.now();
      return makeEvidence(snap.job, snap.round, { at: probeCall === 1 ? now - 6000 : now });
    },
    transportFactory: () => ({
      confirmStillSafe: async () => true,
      sendLiteralOnce: async () => { sentCount++; return { confirmedNewTurn: false }; },
    }),
  });
  try {
    await delay(250);
    const p = await hostPlan(sc, {
      units: [
        { unit_id: 'u1', format: 'md', out_file: '1.md', prompt: 'one', min_chars: 10 },
        { unit_id: 'u2', format: 'md', out_file: '2.md', prompt: 'two', min_chars: 10 },
      ],
    });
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
    // 多等 2 秒确认绝不会发第 2 次
    await delay(2200);
    assert.equal(sentCount, 1);
  } finally {
    ac.abort();
    await serving.catch(() => {});
  }
});
