import './setup.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { db, DATA_DIR, setSetting } from '../src/db.js';
import { encrypt, decrypt, isEncrypted, withToken, migrateSecrets, getSecretSetting, SecretError } from '../src/secrets.js';
import * as engine from '../src/engine.js';
import { certPaths, ensureCert } from '../src/tls.js';

let server, port;
before(async () => {
  server = createApp({ port: 3123 }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  port = server.address().port;
});
after(() => server.close());

/** Raw HTTP so tests can set Host / Origin / Sec-Fetch-Site like a browser would. */
function request(method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port, method, path: p,
      headers: { host: `localhost:${port}`, ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// ---------- encryption at rest ----------

test('encrypt/decrypt round-trips, uses a fresh IV each time, and detects tampering', () => {
  const a = encrypt('EAAB-token');
  const b = encrypt('EAAB-token');
  assert.ok(isEncrypted(a));
  assert.notEqual(a, b, 'same value encrypts differently each time');
  assert.equal(decrypt(a), 'EAAB-token');
  assert.equal(decrypt('plain-legacy-value'), 'plain-legacy-value', 'unmigrated values pass through');
  const raw = Buffer.from(a.slice('enc:v1:'.length), 'base64');
  raw[raw.length - 1] ^= 1;
  assert.throws(() => decrypt('enc:v1:' + raw.toString('base64')), SecretError);
});

test('on Windows the key file holds only a DPAPI-locked key, never the raw key', { skip: process.platform !== 'win32' }, () => {
  encrypt('warm up');
  const rec = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'secret.key'), 'utf8'));
  assert.equal(rec.scheme, 'dpapi');
  assert.equal(rec.key, undefined);
  assert.ok(rec.blob.length > 100);
});

test('plain-text secrets from older versions are encrypted on startup', () => {
  const id = Number(db.prepare("INSERT INTO accounts(platform, external_id, name, access_token) VALUES('facebook','old-1','Old Page','PLAINTOKEN')").run().lastInsertRowid);
  setSetting('meta_app_secret', 'plain-app-secret');
  migrateSecrets();
  const stored = db.prepare('SELECT access_token FROM accounts WHERE id = ?').get(id).access_token;
  assert.ok(isEncrypted(stored));
  assert.ok(!stored.includes('PLAINTOKEN'));
  assert.equal(withToken(db.prepare('SELECT * FROM accounts WHERE id = ?').get(id)).access_token, 'PLAINTOKEN');
  assert.ok(isEncrypted(db.prepare("SELECT value FROM settings WHERE key = 'meta_app_secret'").get().value));
  assert.equal(getSecretSetting('meta_app_secret'), 'plain-app-secret');
  migrateSecrets(); // running again changes nothing
  assert.equal(withToken(db.prepare('SELECT * FROM accounts WHERE id = ?').get(id)).access_token, 'PLAINTOKEN');
});

test('the App Secret saved from Settings is stored encrypted and never sent back', async () => {
  const put = await request('PUT', '/api/settings', { headers: { origin: `http://localhost:${port}` }, body: { meta_app_secret: 'top-secret-value' } });
  assert.equal(put.status, 200);
  const raw = db.prepare("SELECT value FROM settings WHERE key = 'meta_app_secret'").get().value;
  assert.ok(isEncrypted(raw) && !raw.includes('top-secret-value'));
  const got = JSON.parse((await request('GET', '/api/settings')).text);
  assert.equal(got.meta_app_secret, '••••••••');
  assert.ok(!JSON.stringify(got).includes('top-secret-value'));
});

test('the whole database file contains no plain-text token or secret', () => {
  db.prepare("INSERT INTO accounts(platform, external_id, name, access_token) VALUES('instagram','scan-1','Scan', ?)").run(encrypt('FINDME-TOKEN-123'));
  db.exec('PRAGMA wal_checkpoint(FULL)');
  const bytes = fs.readFileSync(path.join(DATA_DIR, 'app.db')).toString('latin1');
  assert.ok(!bytes.includes('FINDME-TOKEN-123'));
  assert.ok(!bytes.includes('top-secret-value'));
});

test('publishing sends Meta the decrypted token', async () => {
  const id = Number(db.prepare("INSERT INTO accounts(platform, external_id, name, access_token, page_id) VALUES('facebook','PUB1','Pub Page', ?, 'PUB1')").run(encrypt('REAL-PAGE-TOKEN')).lastInsertRowid);
  const postId = Number(db.prepare("INSERT INTO posts(account_id, platform, channel_label, text, status, scheduled_at) VALUES(?, 'facebook', 'Facebook: Pub Page', 'hi', 'scheduled', ?)").run(id, new Date().toISOString()).lastInsertRowid);
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    seen.push(init.body instanceof URLSearchParams ? init.body.get('access_token') : u.searchParams.get('access_token'));
    const out = u.pathname.endsWith('/feed') ? { id: 'PUB1_9' } : { permalink_url: 'p' };
    return new Response(JSON.stringify(out), { status: 200 });
  };
  try { await engine.publishPost(postId); } finally { globalThis.fetch = realFetch; }
  assert.equal(db.prepare('SELECT status FROM posts WHERE id = ?').get(postId).status, 'published');
  assert.ok(seen.length && seen.every((t) => t === 'REAL-PAGE-TOKEN'));
});

test('a token that can no longer be decrypted fails the post with a clear "reconnect" message', async () => {
  const bogus = 'enc:v1:' + Buffer.alloc(40, 7).toString('base64');
  const id = Number(db.prepare("INSERT INTO accounts(platform, external_id, name, access_token, page_id) VALUES('facebook','BAD1','Moved Page', ?, 'BAD1')").run(bogus).lastInsertRowid);
  const postId = Number(db.prepare("INSERT INTO posts(account_id, platform, channel_label, text, status, scheduled_at) VALUES(?, 'facebook', 'Facebook: Moved Page', 'x', 'scheduled', ?)").run(id, new Date().toISOString()).lastInsertRowid);
  await engine.publishPost(postId);
  const p = db.prepare('SELECT status, error FROM posts WHERE id = ?').get(postId);
  assert.equal(p.status, 'failed');
  assert.match(p.error, /Reconnect this channel/);
});

test('the HTTPS certificate password is stored encrypted', { skip: process.platform !== 'win32', timeout: 90_000 }, () => {
  assert.ok(ensureCert(DATA_DIR));
  const stored = fs.readFileSync(certPaths(DATA_DIR).pass, 'utf8');
  assert.ok(isEncrypted(stored));
  assert.ok(ensureCert(DATA_DIR), 'and can be read back on the next start');
});

// ---------- blocking other websites ----------

test('requests addressed to anything other than localhost are refused (DNS rebinding)', async () => {
  for (const h of ['evil.example', `evil.example:${port}`, `127.0.0.1.evil.example:${port}`]) {
    const r = await request('GET', '/api/accounts', { headers: { host: h } });
    assert.equal(r.status, 403, h);
  }
  for (const h of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) {
    assert.equal((await request('GET', '/api/status', { headers: { host: h } })).status, 200, h);
  }
});

test('changes coming from another website are refused', async () => {
  const pending = Number(db.prepare("INSERT INTO posts(text, status, scheduled_at) VALUES('keep me', 'scheduled', ?)").run(new Date(Date.now() + 86400_000).toISOString()).lastInsertRowid);
  const attempts = [
    { origin: 'https://evil.example' },
    { origin: 'http://localhost:9999' },               // another local app on a different port
    { origin: 'null' },                                 // sandboxed frame / file:// page
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' },
  ];
  for (const headers of attempts) {
    const r = await request('DELETE', `/api/posts/${pending}`, { headers });
    assert.equal(r.status, 403, JSON.stringify(headers));
    assert.match(r.text, /another website/);
    assert.equal((await request('POST', `/api/posts/${pending}/publish`, { headers })).status, 403);
  }
  assert.equal(db.prepare('SELECT status FROM posts WHERE id = ?').get(pending).status, 'scheduled', 'nothing happened');
});

test('the app\'s own pages can still make changes', async () => {
  const r = await request('POST', '/api/businesses', {
    headers: { origin: `http://localhost:${port}`, 'sec-fetch-site': 'same-origin' }, body: { name: 'Own page' },
  });
  assert.equal(r.status, 200);
  // Tools without a browser (no Origin header) still work, e.g. scripts on this PC.
  assert.equal((await request('POST', '/api/businesses', { body: { name: 'Script' } })).status, 200);
});

test('other sites cannot embed the app in a frame, and Settings no longer leaks the login code', async () => {
  setSetting('oauth_state', 'abc123secretstate');
  const r = await request('GET', '/api/settings');
  assert.equal(r.headers['x-frame-options'], 'DENY');
  assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.ok(!r.text.includes('abc123secretstate'));
  assert.equal(JSON.parse(r.text).oauth_state, undefined);
  const page = await request('GET', '/');
  assert.equal(page.headers['x-frame-options'], 'DENY');
});
