import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SYNC_SCRIPT = path.join(ROOT, 'plugins', 'personal-skills', 'sync-skills.mjs');
const REAL_ADAPT = path.join(ROOT, 'plugins', 'personal-skills', 'skill-adaptations.json');

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sync-test-'));
}

function writeUtf8(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}

function sha256(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function runSync(args, env = {}) {
  return spawnSync(process.execPath, [SYNC_SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function mkBaseFixture() {
  const dir = mkTmp();
  const srcA = path.join(dir, 'src-a');
  const srcB = path.join(dir, 'src-b');
  const skillsRoot = path.join(dir, 'installed-skills');
  const stateFile = path.join(dir, '.sync-state.json');
  const mapFile = path.join(dir, 'skills-map.json');
  const adaptFile = path.join(dir, 'skill-adaptations.json');

  writeUtf8(path.join(srcA, 'SKILL.md'), '---\nname: alpha\ndescription: orig alpha\n---\n\nLine 1.\nAnchor ONE.\nPlain text.\n');
  writeUtf8(path.join(srcA, 'scripts', 'helper.py'), 'print(1)\n');
  writeUtf8(path.join(srcB, 'SKILL.md'), '---\nname: beta\ndescription: orig beta\n---\n\nBeta body.\nAnchor TWO.\n');
  writeUtf8(mapFile, JSON.stringify({ alpha: srcA, beta: srcB }));
  writeUtf8(adaptFile, JSON.stringify({
    schemaVersion: 1,
    skills: {
      alpha: {
        description: { mode: 'replace', expected: 'orig alpha', value: 'new alpha' },
        noteMode: 'none',
        replacements: [{ id: 'r1', from: 'Anchor ONE.', to: 'AGY ONE.' }],
      },
      beta: {
        description: { mode: 'preserve-source' },
        noteMode: 'none',
        replacements: [{ id: 'r2', from: 'Anchor TWO.', to: 'AGY TWO.' }],
      },
    },
  }));
  return { dir, srcA, srcB, skillsRoot, stateFile, mapFile, adaptFile };
}

test('S01: live study-pack & daily-study-pack rebuild matches installed bytes if sources exist', (t) => {
  const dshStudy = 'E:\\dsh\\config\\study-pack\\SKILL.md';
  const dshDaily = 'E:\\dsh\\config\\daily-study-pack\\SKILL.md';
  const home = os.homedir();
  const agyStudy = path.join(home, '.gemini', 'config', 'plugins', 'personal-skills', 'skills', 'study-pack', 'SKILL.md');
  const agyDaily = path.join(home, '.gemini', 'config', 'plugins', 'personal-skills', 'skills', 'daily-study-pack', 'SKILL.md');
  if (![dshStudy, dshDaily, agyStudy, agyDaily].every((p) => fs.existsSync(p))) {
    t.skip('Local DSH/AGY live study-pack files not present');
    return;
  }
  const dir = mkTmp();
  try {
    const mapFile = path.join(dir, 'map.json');
    const stateFile = path.join(dir, 'state.json');
    const skillsRoot = path.join(dir, 'skills');
    writeUtf8(mapFile, JSON.stringify({
      'study-pack': path.dirname(dshStudy),
      'daily-study-pack': path.dirname(dshDaily),
    }));
    // Fresh build matches live AGY content (LF-normalized; DSH study-pack uses CRLF while live AGY uses LF)
    const r = runSync(['--apply', '--map', mapFile, '--adaptations', REAL_ADAPT, '--state-file', stateFile, '--skills-root', skillsRoot]);
    assert.equal(r.status, 0, r.stderr);
    const norm = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
    assert.equal(norm(path.join(skillsRoot, 'study-pack', 'SKILL.md')), norm(agyStudy), 'study-pack content mismatch vs live AGY');
    assert.equal(norm(path.join(skillsRoot, 'daily-study-pack', 'SKILL.md')), norm(agyDaily), 'daily-study-pack content mismatch vs live AGY');
    assert.equal(sha256(path.join(skillsRoot, 'daily-study-pack', 'SKILL.md')), sha256(agyDaily), 'daily-study-pack byte mismatch vs live AGY');

    // Adopting a copy of live AGY files inherits LF and produces zero-diff exit 0 check
    const adoptRoot = path.join(dir, 'adopt-skills');
    const adoptState = path.join(dir, 'adopt-state.json');
    fs.mkdirSync(path.join(adoptRoot, 'study-pack'), { recursive: true });
    fs.mkdirSync(path.join(adoptRoot, 'daily-study-pack'), { recursive: true });
    fs.copyFileSync(agyStudy, path.join(adoptRoot, 'study-pack', 'SKILL.md'));
    fs.copyFileSync(agyDaily, path.join(adoptRoot, 'daily-study-pack', 'SKILL.md'));
    const rAdopt = runSync(['--apply', '--map', mapFile, '--adaptations', REAL_ADAPT, '--state-file', adoptState, '--skills-root', adoptRoot]);
    assert.equal(rAdopt.status, 0, rAdopt.stderr);
    assert.equal(sha256(path.join(adoptRoot, 'study-pack', 'SKILL.md')), sha256(agyStudy), 'study-pack adopt altered bytes');
    assert.equal(sha256(path.join(adoptRoot, 'daily-study-pack', 'SKILL.md')), sha256(agyDaily), 'daily-study-pack adopt altered bytes');
    const rCheck = runSync(['--check', '--map', mapFile, '--adaptations', REAL_ADAPT, '--state-file', adoptState, '--skills-root', adoptRoot]);
    assert.equal(rCheck.status, 0, rCheck.stdout + rCheck.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S02+S09+S10: apply, description override, idempotency, and zero-write --check', () => {
  const f = mkBaseFixture();
  try {
    // --check with pending changes returns exit 2 and writes NOTHING
    const c1 = runSync(['--check', '--map', f.mapFile, '--adaptations', f.adaptFile, '--state-file', f.stateFile, '--skills-root', f.skillsRoot]);
    assert.equal(c1.status, 2, c1.stdout + c1.stderr);
    assert.equal(fs.existsSync(f.skillsRoot), false);
    assert.equal(fs.existsSync(f.stateFile), false);

    // --apply creates files, junctions, and state
    const a1 = runSync(['--apply', '--map', f.mapFile, '--adaptations', f.adaptFile, '--state-file', f.stateFile, '--skills-root', f.skillsRoot]);
    assert.equal(a1.status, 0, a1.stderr);
    const outA = fs.readFileSync(path.join(f.skillsRoot, 'alpha', 'SKILL.md'), 'utf8');
    assert.match(outA, /^description: new alpha$/m);
    assert.match(outA, /AGY ONE\./);
    assert.ok(fs.lstatSync(path.join(f.skillsRoot, 'alpha', 'scripts')).isSymbolicLink());

    // second --check returns exit 0, second --apply is idempotent
    const c2 = runSync(['--check', '--map', f.mapFile, '--adaptations', f.adaptFile, '--state-file', f.stateFile, '--skills-root', f.skillsRoot]);
    assert.equal(c2.status, 0, c2.stdout + c2.stderr);
    const before = sha256(path.join(f.skillsRoot, 'alpha', 'SKILL.md'));
    const a2 = runSync(['--apply', '--map', f.mapFile, '--adaptations', f.adaptFile, '--state-file', f.stateFile, '--skills-root', f.skillsRoot]);
    assert.equal(a2.status, 0, a2.stderr);
    assert.equal(sha256(path.join(f.skillsRoot, 'alpha', 'SKILL.md')), before);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('S03+S04+S05+S11: missing/duplicate/overlapping anchors fail-closed with zero writes across batch', () => {
  const f = mkBaseFixture();
  try {
    // S03: missing anchor in alpha, beta is valid -> neither written
    writeUtf8(path.join(f.srcA, 'SKILL.md'), '---\nname: alpha\ndescription: orig alpha\n---\n\nNO ANCHOR.\n');
    let r = runSync(['--apply', '--map', f.mapFile, '--adaptations', f.adaptFile, '--state-file', f.stateFile, '--skills-root', f.skillsRoot]);
    assert.equal(r.status, 3);
    assert.equal(fs.existsSync(path.join(f.skillsRoot, 'beta', 'SKILL.md')), false);

    // S04: duplicate anchor
    writeUtf8(path.join(f.srcA, 'SKILL.md'), '---\nname: alpha\ndescription: orig alpha\n---\n\nAnchor ONE. Anchor ONE.\n');
    r = runSync(['--apply', '--map', f.mapFile, '--adaptations', f.adaptFile, '--state-file', f.stateFile, '--skills-root', f.skillsRoot]);
    assert.equal(r.status, 3);

    // S05: overlapping replacements
    writeUtf8(path.join(f.srcA, 'SKILL.md'), '---\nname: alpha\ndescription: orig alpha\n---\n\nAnchor ONE.\n');
    writeUtf8(f.adaptFile, JSON.stringify({
      schemaVersion: 1,
      skills: {
        alpha: {
          description: { mode: 'preserve-source' },
          noteMode: 'none',
          replacements: [
            { id: 'x1', from: 'Anchor ONE', to: 'X' },
            { id: 'x2', from: 'ONE.', to: 'Y' },
          ],
        },
      },
    }));
    r = runSync(['--apply', '--map', f.mapFile, '--adaptations', f.adaptFile, '--state-file', f.stateFile, '--skills-root', f.skillsRoot]);
    assert.equal(r.status, 3);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('S06+S07+S08+S14+S15: adopt matching, refuse overwrite on drift/manual edit, inherit source update', () => {
  const f = mkBaseFixture();
  try {
    // S06: target exists without state and differs -> refuse
    const alphaDst = path.join(f.skillsRoot, 'alpha', 'SKILL.md');
    writeUtf8(alphaDst, 'custom manual content\n');
    let r = runSync(['--apply', '--only', 'alpha', '--map', f.mapFile, '--adaptations', f.adaptFile, '--state-file', f.stateFile, '--skills-root', f.skillsRoot]);
    assert.equal(r.status, 3);
    assert.equal(fs.readFileSync(alphaDst, 'utf8'), 'custom manual content\n');

    // S14: target exists without state and matches candidate -> adopt silently
    const expected = '---\nname: alpha\ndescription: new alpha\n---\n\nLine 1.\nAGY ONE.\nPlain text.\n';
    writeUtf8(alphaDst, expected);
    r = runSync(['--apply', '--only', 'alpha', '--map', f.mapFile, '--adaptations', f.adaptFile, '--state-file', f.stateFile, '--skills-root', f.skillsRoot]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(f.stateFile));

    // S08: DSH updates unadapted line -> cleanly inherited
    writeUtf8(path.join(f.srcA, 'SKILL.md'), '---\nname: alpha\ndescription: orig alpha\n---\n\nLine 1.\nAnchor ONE.\nPlain text UPDATED.\n');
    r = runSync(['--apply', '--only', 'alpha', '--map', f.mapFile, '--adaptations', f.adaptFile, '--state-file', f.stateFile, '--skills-root', f.skillsRoot]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(fs.readFileSync(alphaDst, 'utf8'), /Plain text UPDATED\./);
    assert.match(fs.readFileSync(alphaDst, 'utf8'), /AGY ONE\./);

    // S15: state stale while target already matches new candidate -> recover state
    const st = JSON.parse(fs.readFileSync(f.stateFile, 'utf8'));
    st.skills.alpha.generatedSha256 = 'stale';
    writeUtf8(f.stateFile, JSON.stringify(st));
    r = runSync(['--apply', '--only', 'alpha', '--map', f.mapFile, '--adaptations', f.adaptFile, '--state-file', f.stateFile, '--skills-root', f.skillsRoot]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(fs.readFileSync(f.stateFile, 'utf8')).skills.alpha.generatedSha256, sha256(alphaDst));

    // S07: manual edit on installed target -> refuse overwrite
    writeUtf8(alphaDst, fs.readFileSync(alphaDst, 'utf8') + '\nMANUAL EDIT\n');
    r = runSync(['--apply', '--only', 'alpha', '--map', f.mapFile, '--adaptations', f.adaptFile, '--state-file', f.stateFile, '--skills-root', f.skillsRoot]);
    assert.equal(r.status, 3);
    assert.match(fs.readFileSync(alphaDst, 'utf8'), /MANUAL EDIT/);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('S12+S13: bad/regular-dir junction refused, and codex-delegate default behavior preserved', () => {
  const f = mkBaseFixture();
  try {
    // S12: regular dir occupying scripts/ junction slot
    fs.mkdirSync(path.join(f.skillsRoot, 'alpha', 'scripts'), { recursive: true });
    writeUtf8(path.join(f.skillsRoot, 'alpha', 'scripts', 'keep.txt'), 'keep');
    const rBad = runSync(['--apply', '--only', 'alpha', '--map', f.mapFile, '--adaptations', f.adaptFile, '--state-file', f.stateFile, '--skills-root', f.skillsRoot]);
    assert.equal(rBad.status, 3);
    assert.equal(fs.readFileSync(path.join(f.skillsRoot, 'alpha', 'scripts', 'keep.txt'), 'utf8'), 'keep');

    // S13: codex-delegate uses real adaptations config (description override + default note)
    const cdSrc = path.join(f.dir, 'cd-src');
    writeUtf8(path.join(cdSrc, 'SKILL.md'), '---\nname: codex-delegate\ndescription: old desc\n---\n\nBody.\n');
    const cdMap = path.join(f.dir, 'cd-map.json');
    writeUtf8(cdMap, JSON.stringify({ 'codex-delegate': cdSrc }));
    const rCd = runSync(['--apply', '--map', cdMap, '--adaptations', REAL_ADAPT, '--state-file', f.stateFile, '--skills-root', f.skillsRoot]);
    assert.equal(rCd.status, 0, rCd.stderr);
    const cdOut = fs.readFileSync(path.join(f.skillsRoot, 'codex-delegate', 'SKILL.md'), 'utf8');
    assert.match(cdOut, /优先使用 Antigravity 原生 invoke_subagent/);
    assert.match(cdOut, /\[Antigravity 适配提示\]/);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('S12b: junction pointing to wrong target is refused without touching target', () => {
  const f = mkBaseFixture();
  const wrongTarget = path.join(f.dir, 'wrong-scripts');
  try {
    fs.mkdirSync(wrongTarget, { recursive: true });
    fs.mkdirSync(path.join(f.skillsRoot, 'alpha'), { recursive: true });
    const jDst = path.join(f.skillsRoot, 'alpha', 'scripts');
    if (process.platform === 'win32') {
      execFileSync('cmd', ['/c', 'mklink', '/J', jDst, wrongTarget], { stdio: 'ignore' });
    } else {
      fs.symlinkSync(wrongTarget, jDst, 'dir');
    }
    const r = runSync(['--apply', '--only', 'alpha', '--map', f.mapFile, '--adaptations', f.adaptFile, '--state-file', f.stateFile, '--skills-root', f.skillsRoot]);
    assert.equal(r.status, 3);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});
