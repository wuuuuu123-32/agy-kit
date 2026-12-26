// 本机可信账号作用域自动解析（零外部依赖、只读、零凭据/keystore/邮箱读取）。
// 仅在未显式传入 AGY_ACCOUNT_HASH 时，结合当前 Windows 用户 SID 与唯一 Gemini Desktop 本地配置目录名
// 生成稳定的 64 位十六进制 SHA-256 隔离标识；多账号或显式非法值一律 fail-closed 拒绝。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const HEX64_RE = /^[a-f0-9]{64}$/i;
const WIN_SID_RE = /^S-1-\d+(?:-\d+)+$/;

function defaultSidProvider() {
  if (process.platform !== 'win32') return '';
  const r = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  ], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  if (r.status !== 0) return '';
  return String(r.stdout || '').trim();
}

function normKey(p) {
  return path.resolve(p).replaceAll('\\', '/').toLowerCase();
}

export function resolveTrustedAccountHash({
  explicit = '',
  specAccount = '',
  env = process.env,
  localAppData = '',
  sidProvider = null,
} = {}) {
  const candidates = [
    { val: String(explicit || '').trim(), src: 'explicit' },
    { val: String(specAccount || '').trim(), src: 'spec' },
    { val: String(env?.AGY_ACCOUNT_HASH || '').trim(), src: 'env' },
  ];
  for (const c of candidates) {
    if (!c.val) continue;
    if (!HEX64_RE.test(c.val)) {
      const err = new Error('account_hash_required');
      err.code = 'account_hash_required';
      throw err;
    }
    return { accountHash: c.val.toLowerCase(), source: c.src };
  }

  if (env?.AGY_DISABLE_AUTO_ACCOUNT === '1') {
    const err = new Error('account_hash_required');
    err.code = 'account_hash_required';
    throw err;
  }

  const getSid = typeof sidProvider === 'function' ? sidProvider : defaultSidProvider;
  const sid = String(getSid() || '').trim();
  if (!WIN_SID_RE.test(sid)) {
    const err = new Error('account_sid_unavailable');
    err.code = 'account_sid_unavailable';
    throw err;
  }

  const baseAppData = String(localAppData || env?.LOCALAPPDATA || '').trim();
  if (!baseAppData) {
    const err = new Error('account_profile_missing');
    err.code = 'account_profile_missing';
    throw err;
  }
  const dataDir = path.join(baseAppData, 'Google', 'Gemini', 'Config', 'Data');
  let entries;
  try {
    if (!fs.existsSync(dataDir) || !fs.lstatSync(dataDir).isDirectory()) {
      const err = new Error('account_profile_missing');
      err.code = 'account_profile_missing';
      throw err;
    }
    entries = fs.readdirSync(dataDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch (e) {
    if (e?.code === 'account_profile_missing') throw e;
    const err = new Error('account_profile_missing');
    err.code = 'account_profile_missing';
    throw err;
  }
  if (entries.length === 0) {
    const err = new Error('account_profile_missing');
    err.code = 'account_profile_missing';
    throw err;
  }
  if (entries.length > 1) {
    const err = new Error('account_ambiguous');
    err.code = 'account_ambiguous';
    throw err;
  }

  const digest = createHash('sha256')
    .update(JSON.stringify(['agy.relay.local_account.v1', sid, normKey(dataDir), entries[0].name]))
    .digest('hex');
  return { accountHash: digest, source: 'win_sid+gemini_profile' };
}
