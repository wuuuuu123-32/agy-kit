import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveBridgePaths } from './constants.mjs';

let cachedMasterKey = null;
let cachedMasterKeyHome = null;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function getOrCreateSalt() {
  const { home, saltPath } = resolveBridgePaths();
  ensureDir(home);
  if (fs.existsSync(saltPath)) {
    const raw = fs.readFileSync(saltPath, 'utf8').trim();
    if (/^[a-f0-9]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  }
  const salt = crypto.randomBytes(32);
  fs.writeFileSync(saltPath, salt.toString('hex') + '\n', { encoding: 'utf8', mode: 0o600 });
  return salt;
}

export function saltedHash(value) {
  const salt = getOrCreateSalt();
  return crypto.createHmac('sha256', salt).update(String(value ?? ''), 'utf8').digest('hex');
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function fileSha256Hex(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(64 * 1024);
  try {
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

export function randomToken(prefix = '', bytes = 12) {
  const id = crypto.randomBytes(bytes).toString('base64url');
  return prefix ? `${prefix}_${id}` : id;
}

function dpapiProtect(rawBuf) {
  if (process.platform !== 'win32' || process.env.AGY_CODEX_DISABLE_DPAPI === '1') {
    return null;
  }
  const b64 = rawBuf.toString('base64');
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    '$in = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
    '$out = [System.Security.Cryptography.ProtectedData]::Protect($in, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($out))',
  ].join('; ');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: b64,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  });
  if (res.status !== 0 || !res.stdout || !res.stdout.trim()) return null;
  try {
    return Buffer.from(res.stdout.trim(), 'base64');
  } catch {
    return null;
  }
}

function dpapiUnprotect(encBuf) {
  if (process.platform !== 'win32' || process.env.AGY_CODEX_DISABLE_DPAPI === '1') {
    return null;
  }
  const b64 = encBuf.toString('base64');
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    '$in = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
    '$out = [System.Security.Cryptography.ProtectedData]::Unprotect($in, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($out))',
  ].join('; ');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: b64,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  });
  if (res.status !== 0 || !res.stdout || !res.stdout.trim()) return null;
  try {
    const buf = Buffer.from(res.stdout.trim(), 'base64');
    return buf.length === 32 ? buf : null;
  } catch {
    return null;
  }
}

export function getResultMasterKey() {
  const testKey = process.env.AGY_CODEX_TEST_KEY;
  if (testKey && /^[a-f0-9]{64}$/i.test(testKey.trim())) {
    return Buffer.from(testKey.trim(), 'hex');
  }
  if (process.env.AGY_CODEX_DISABLE_DPAPI === '1') {
    return null;
  }
  const { home, masterKeyPath } = resolveBridgePaths();
  if (cachedMasterKey && cachedMasterKeyHome === home) {
    return cachedMasterKey;
  }
  ensureDir(home);
  if (fs.existsSync(masterKeyPath)) {
    const raw = fs.readFileSync(masterKeyPath);
    const key = dpapiUnprotect(raw);
    if (key) {
      cachedMasterKey = key;
      cachedMasterKeyHome = home;
      return key;
    }
    return null;
  }
  const key = crypto.randomBytes(32);
  const protectedBuf = dpapiProtect(key);
  if (!protectedBuf) return null;
  const tmp = `${masterKeyPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, protectedBuf, { mode: 0o600 });
  fs.renameSync(tmp, masterKeyPath);
  cachedMasterKey = key;
  cachedMasterKeyHome = home;
  return key;
}

export function resetMasterKeyCache() {
  cachedMasterKey = null;
  cachedMasterKeyHome = null;
}

export function saveEncryptedResult(jobId, payloadObj) {
  const key = getResultMasterKey();
  if (!key) {
    return { stored: false, reason: 'no_user_protection' };
  }
  const { resultsDir } = resolveBridgePaths();
  ensureDir(resultsDir);
  const plaintext = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(String(jobId), 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope = Buffer.concat([Buffer.from('AGY1', 'ascii'), iv, tag, encrypted]);
  const target = path.join(resultsDir, `${sanitizeJobFileName(jobId)}.enc`);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, envelope, { mode: 0o600 });
  fs.renameSync(tmp, target);
  return {
    stored: true,
    path: target,
    sha256: sha256Hex(plaintext),
    totalLength: [...String(payloadObj.text ?? '')].length,
  };
}

export function loadEncryptedResult(jobId) {
  const key = getResultMasterKey();
  if (!key) return null;
  const { resultsDir } = resolveBridgePaths();
  const target = path.join(resultsDir, `${sanitizeJobFileName(jobId)}.enc`);
  if (!fs.existsSync(target)) return null;
  const buf = fs.readFileSync(target);
  if (buf.length < 4 + 12 + 16 || buf.subarray(0, 4).toString('ascii') !== 'AGY1') {
    return null;
  }
  const iv = buf.subarray(4, 16);
  const tag = buf.subarray(16, 32);
  const ciphertext = buf.subarray(32);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(String(jobId), 'utf8'));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8'));
  } catch {
    return null;
  }
}

export function deleteEncryptedResult(jobId) {
  const { resultsDir } = resolveBridgePaths();
  const target = path.join(resultsDir, `${sanitizeJobFileName(jobId)}.enc`);
  try {
    if (fs.existsSync(target)) fs.unlinkSync(target);
  } catch {}
}

export function cleanupExpiredResults(retentionDays = 7) {
  const { resultsDir } = resolveBridgePaths();
  if (!fs.existsSync(resultsDir)) return 0;
  const cutoff = Date.now() - Math.max(1, retentionDays) * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const name of fs.readdirSync(resultsDir)) {
    const full = path.join(resultsDir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile() && st.mtimeMs < cutoff) {
        fs.unlinkSync(full);
        removed += 1;
      }
    } catch {}
  }
  return removed;
}

function sanitizeJobFileName(jobId) {
  return String(jobId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
}
