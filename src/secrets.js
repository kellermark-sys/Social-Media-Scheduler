// Encryption for secrets at rest (Meta App Secret, Page access tokens, HTTPS certificate password).
//
// Values are encrypted with AES-256-GCM. The AES key lives in data/secret.key, and on Windows the
// key itself is locked with DPAPI to your Windows user account. So copying the data folder (a
// backup, a synced folder) or reading it as another Windows user doesn't reveal the secrets.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { db, DATA_DIR, getSetting, setSetting, log } from './db.js';

const PREFIX = 'enc:v1:';
const KEY_FILE = path.join(DATA_DIR, 'secret.key');
const ENTROPY = 'social-media-scheduler';

export class SecretError extends Error {}

function dpapi(action, inputB64) {
  const script = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$in = [Convert]::FromBase64String($env:SMS_DPAPI_IN)
$e = [Text.Encoding]::UTF8.GetBytes($env:SMS_DPAPI_ENTROPY)
$out = [Security.Cryptography.ProtectedData]::${action}($in, $e, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Convert]::ToBase64String($out)`;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    env: { ...process.env, SMS_DPAPI_IN: inputB64, SMS_DPAPI_ENTROPY: ENTROPY },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  }).toString().trim();
}

function createKey() {
  const key = crypto.randomBytes(32);
  const record = process.platform === 'win32'
    ? { scheme: 'dpapi', blob: dpapi('Protect', key.toString('base64')) }
    // Without DPAPI the best we can do is a key file only your user can read.
    : { scheme: 'file', key: key.toString('base64') };
  fs.writeFileSync(KEY_FILE, JSON.stringify(record), { mode: 0o600 });
  return key;
}

function readKey() {
  const record = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
  if (record.scheme === 'dpapi') return Buffer.from(dpapi('Unprotect', record.blob), 'base64');
  if (record.scheme === 'file') return Buffer.from(record.key, 'base64');
  throw new Error(`Unknown key scheme ${record.scheme}`);
}

let cachedKey = null;
export function getKey() {
  if (cachedKey) return cachedKey;
  if (!fs.existsSync(KEY_FILE)) {
    cachedKey = createKey();
    return cachedKey;
  }
  try {
    cachedKey = readKey();
  } catch (e) {
    // Usually: the data folder was copied to another PC or Windows user. Keep the old key file
    // for reference, start a new one, and ask the user to reconnect (old values can't be read).
    const kept = `${KEY_FILE}.unreadable-${Date.now()}`;
    fs.renameSync(KEY_FILE, kept);
    log('error', `Couldn't unlock saved credentials (${String(e.stderr || e.message).trim().split('\n')[0]}). Reconnect your channels and re-enter the App Secret. Old key kept as ${path.basename(kept)}.`);
    cachedKey = createKey();
  }
  return cachedKey;
}

export const isEncrypted = (v) => typeof v === 'string' && v.startsWith(PREFIX);

export function encrypt(plain) {
  if (plain == null || plain === '' || isEncrypted(plain)) return plain;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

/** Decrypts a stored value. Plain (not yet migrated) values are returned unchanged. */
export function decrypt(stored) {
  if (!isEncrypted(stored)) return stored;
  const raw = Buffer.from(stored.slice(PREFIX.length), 'base64');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    throw new SecretError("A saved credential can't be decrypted (the data folder may have come from another computer or Windows user). Reconnect this channel on the Channels page, and re-enter the App Secret in Settings.");
  }
}

export const getSecretSetting = (key) => decrypt(getSetting(key));
export const setSecretSetting = (key, value) => setSetting(key, value ? encrypt(value) : value);

/** An account row with its access token decrypted, for calling Meta. */
export function withToken(account) {
  return account && { ...account, access_token: account.access_token ? decrypt(account.access_token) : account.access_token };
}

/** Encrypt anything still stored in plain text (databases from before encryption was added). */
export function migrateSecrets() {
  const secret = getSetting('meta_app_secret');
  if (secret && !isEncrypted(secret)) setSecretSetting('meta_app_secret', secret);
  const plain = db.prepare("SELECT id, access_token FROM accounts WHERE access_token IS NOT NULL AND access_token != '' AND access_token NOT LIKE 'enc:v1:%'").all();
  const upd = db.prepare('UPDATE accounts SET access_token = ? WHERE id = ?');
  for (const a of plain) upd.run(encrypt(a.access_token), a.id);
  if (plain.length || (secret && !isEncrypted(secret))) log('info', `Encrypted ${plain.length} saved access token(s)${secret && !isEncrypted(secret) ? ' and the App Secret' : ''}`);
}
