import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { journal } from '../gemlatch-web/relay-journal.mjs';
import {
  bindTrustedContext,
  createSerialGate,
  evaluateShadowContinue,
  executeRestrictedContinue,
  readTrustedPreferences,
} from '../gemlatch-web/relay-ui.mjs';
import { main as watchMain } from '../gemlatch-web/relay-watch.mjs';
import { prepareDesktopRelayJob } from '../gemlatch-web/desktop-relay.mjs';

function makeWorkDbWithPrefs(dir, rows) {
  const dbPath = join(dir, 'work.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE preferences (
      pref_id TEXT PRIMARY KEY,
      pref_key TEXT NOT NULL,
      typed_value_json TEXT,
      scope TEXT NOT NULL,
      scope_ref TEXT NOT NULL DEFAULT '',
      source_kind TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      end_event TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      previous_revision INTEGER,
      enabled INTEGER NOT NULL DEFAULT 1
    );
  `);
  const ins = db.prepare(`
    INSERT INTO preferences (pref_id, pref_key, typed_value_json, scope, scope_ref, source_kind, created_at, expires_at, enabled)
    VALUES (?, ?, ?, 'global', '', 'user', ?, ?, ?)
  `);
  for (const r of rows) {
    ins.run(r.id, r.key, JSON.stringify(r.val), Date.now(), r.expiresAt ?? null, r.enabled ?? 1);
  }
  db.close();
  return dbPath;
}

function setupStalledJournal(dir, job = 'j_m3', round = 'r1', owner = 'owner_m3') {
  let now = 10000;
  const clock = () => now;
  const j = journal(join(dir, `${job}.watch.sqlite`), job, { clock });
  const sample = { ok: 11, files: 11, receipts: 11, failed: 0, onlyLast: true, writing: false, valid: true, marks: [] };
  j.claim(round, 12, owner);
  j.signal('sent', round, { binding: 'bind_A' });
  now += 15000;
  j.sample(owner, j.read().rev, { ...sample, changed: true });
  j.signal('ended', round, { binding: 'bind_A' });
  now += 30000;
  assert.equal(j.sample(owner, j.read().rev, sample).state, 'check_stall');
  return { j, getNow: () => now, advance: (ms) => { now += ms; }, sample };
}

function makeEvidence(job, round, binding, at, overrides = {}) {
  return {
    job, round, binding, at, messageDigest: 'digest_v1',
    auto: true, focusAllowed: true, unlocked: true, userIdle: true,
    sameAccount: true, sameWindow: true, sameConversation: true,
    explicitDisconnect: true, draftEmpty: true, noNewMessages: true,
    notGenerating: true, remainingConfirmed: true, quietOff: true, observerHealthy: true,
    ...overrides,
  };
}

test('M3-01) 对齐真实 preferences 表结构，拦截免打扰并忽略过期偏好；bindTrustedContext 不覆盖核心字段', () => {
  const base = mkdtempSync(join(tmpdir(), 'relay-m3-'));
  try {
    const dbQuiet = makeWorkDbWithPrefs(join(base), [
      { id: 'p1', key: 'ui.noFocus', val: true, enabled: 1 },
    ]);
    const p1 = readTrustedPreferences({ workDbPath: dbQuiet, overrides: { autoAllowed: true } });
    assert.equal(p1.noFocus, true);
    assert.equal(p1.quietOn, true);
    assert.equal(p1.autoAllowed, false);

    // 过期偏好应被忽略
    const sub2 = join(base, 'expired');
    mkdirSync(sub2);
    const dbExp = makeWorkDbWithPrefs(sub2, [
      { id: 'p2', key: 'ui.noPopup', val: true, enabled: 1, expiresAt: Date.now() - 10000 },
    ]);
    const p2 = readTrustedPreferences({ workDbPath: dbExp, overrides: { autoAllowed: true } });
    assert.equal(p2.noPopup, false);
    assert.equal(p2.autoAllowed, true);

    // bindTrustedContext 严禁覆盖 job/owner/rev/round/intent/stop
    const raw = { job: 'j1', owner: 'o1', rev: 7, round: 'r1', intent: 'unknown', stop: true };
    const bound = bindTrustedContext(raw, {
      job: 'EVIL', owner: 'EVIL', rev: 999, round: 'EVIL', intent: null, stop: false,
      binding: 'bind_X', prefs: { quietOn: false, noFocus: false, noPopup: false, autoAllowed: true },
    });
    assert.equal(bound.job, 'j1');
    assert.equal(bound.owner, 'o1');
    assert.equal(bound.rev, 7);
    assert.equal(bound.round, 'r1');
    assert.equal(bound.intent, 'unknown');
    assert.equal(bound.stop, true);
    assert.equal(bound.allowProbe, false, 'stop=true 时 allowProbe 必须为 false');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});

test('M3-02) 影子模式只判不发：免打扰零探测、草稿/活跃/漂移 hold、全通过仅返回 would_continue', async () => {
  const base = mkdtempSync(join(tmpdir(), 'relay-m3-'));
  try {
    const { j, getNow, advance } = setupStalledJournal(base);
    try {
      const quietHost = { binding: 'bind_A', prefs: { quietOn: true, noFocus: true, noPopup: false, autoAllowed: false } };
      let probes = 0;
      const rQuiet = await evaluateShadowContinue({
        journal: j, trustedHost: quietHost, now: getNow, delay: async (n) => advance(n),
        probe: async () => { probes++; return makeEvidence('j_m3', 'r1', 'bind_A', getNow()); },
      });
      assert.equal(rQuiet.decision, 'hold');
      assert.equal(rQuiet.uiTouched, false);
      assert.equal(probes, 0);

      const allowHost = { binding: 'bind_A', prefs: { quietOn: false, noFocus: false, noPopup: false, autoAllowed: true } };
      const rDraft = await evaluateShadowContinue({
        journal: j, trustedHost: allowHost, now: getNow, delay: async (n) => advance(n),
        probe: async () => makeEvidence('j_m3', 'r1', 'bind_A', getNow(), { draftEmpty: false }),
      });
      assert.equal(rDraft.decision, 'hold');
      assert.ok(rDraft.failedGates.includes('draftEmpty'));

      const rWould = await evaluateShadowContinue({
        journal: j, trustedHost: allowHost, now: getNow, delay: async (n) => advance(n),
        probe: async () => makeEvidence('j_m3', 'r1', 'bind_A', getNow()),
      });
      assert.equal(rWould.decision, 'would_continue');
      assert.equal(rWould.uiTouched, false);
      assert.equal(rWould.literal, '继续');
      assert.equal(j.read().intent, null, '影子模式严禁写入 intent/reserve');
    } finally {
      j.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});

test('M3-03) 受限续跑：liveUiAllowed!=true 退回影子、确认/不明/BringToFront/串行门控与重启冻结', async () => {
  const base = mkdtempSync(join(tmpdir(), 'relay-m3-'));
  try {
    const allowHost = { binding: 'bind_A', prefs: { quietOn: false, noFocus: false, noPopup: false, autoAllowed: true } };

    // 1) 未显式允许 liveUiAllowed 时强制退回影子判定，绝不发窗
    {
      const { j, getNow, advance } = setupStalledJournal(base, 'j_shadow');
      try {
        let delivered = 0;
        const res = await executeRestrictedContinue({
          journal: j, owner: 'owner_m3', trustedHost: allowHost,
          liveUiAllowed: false, now: getNow, delay: async (n) => advance(n),
          probe: async () => makeEvidence('j_shadow', 'r1', 'bind_A', getNow()),
          transport: { sendLiteralOnce: async () => { delivered++; return { confirmedNewTurn: true }; } },
        });
        assert.equal(res.result, 'shadow_only');
        assert.equal(res.sent, false);
        assert.equal(delivered, 0);
      } finally { j.close(); }
    }

    // 2) 仅按键投递成功但未确认新回合 -> 冻结 send_unknown，且 honest focusTouched=true
    {
      const { j, getNow, advance } = setupStalledJournal(base, 'j_unk');
      try {
        let delivered = 0;
        const res = await executeRestrictedContinue({
          journal: j, owner: 'owner_m3', trustedHost: allowHost,
          liveUiAllowed: true, now: getNow, delay: async (n) => advance(n),
          probe: async () => makeEvidence('j_unk', 'r1', 'bind_A', getNow()),
          transport: {
            sendLiteralOnce: async (lit) => {
              assert.equal(lit, '继续');
              delivered++;
              return { confirmedNewTurn: false, usedBringToFront: true, beforeForeground: 111, afterForeground: 222 };
            },
          },
        });
        assert.equal(delivered, 1);
        assert.equal(res.result, 'unknown');
        assert.equal(res.focusTouched, true);
        assert.equal(j.read().intent, 'unknown');
        assert.equal(j.read().state, 'send_unknown');

        // 模拟重启接管：旧 intent 必须保留并拒绝再次续跑
        advance(61000);
        const restored = j.claim('r1', 12, 'owner_new');
        assert.equal(restored.intent, 'unknown');
        assert.equal(j.reserve('owner_new', restored), null);
      } finally { j.close(); }
    }

    // 3) 确认新回合 + serialGate 与心跳串行不丢 rev
    {
      const { j, getNow, advance, sample } = setupStalledJournal(base, 'j_acc');
      try {
        const gate = createSerialGate();
        let delivered = 0;
        const [contRes] = await Promise.all([
          executeRestrictedContinue({
            journal: j, owner: 'owner_m3', trustedHost: allowHost,
            liveUiAllowed: true, serialGate: gate, now: getNow, delay: async (n) => advance(n),
            probe: async () => makeEvidence('j_acc', 'r1', 'bind_A', getNow()),
            transport: {
              sendLiteralOnce: async (lit) => {
                assert.equal(lit, '继续');
                delivered++;
                return { confirmedNewTurn: true, beforeForeground: 100, afterForeground: 100 };
              },
            },
          }),
          gate.runExclusive(async () => j.sample('owner_m3', j.read().rev, sample)),
        ]);
        assert.equal(contRes.result, 'accepted');
        assert.equal(delivered, 1);
        assert.equal(j.read().intent, 'accepted');
        assert.equal(j.read().state, 'watch');
      } finally { j.close(); }
    }

    // 4) relay-watch CLI check-continue 默认影子只判不发
    {
      const work = join(base, 'work');
      const jobs = join(base, 'jobs');
      const root = join(base, 'agy-desktop-m3cli');
      mkdirSync(work); mkdirSync(jobs); mkdirSync(root);
      const prep = prepareDesktopRelayJob({
        workdir: work, jobsDir: jobs, desktopRoot: root,
        units: [{ id: 'u01', prompt: 'cli check', format: 'md', out_file: 'a.md' }],
        keepRelay: true,
      });
      const j = journal(join(jobs, `${prep.job_id}.watch.sqlite`), prep.job_id);
      try {
        j.claim('r1', 1, 'o1');
      } finally { j.close(); }
      const chk = await watchMain(['check-continue', prep.job_id, jobs, root]);
      assert.equal(chk.mode, 'shadow');
      assert.equal(chk.decision, 'hold');
      assert.equal(chk.uiTouched, false);
    }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});
