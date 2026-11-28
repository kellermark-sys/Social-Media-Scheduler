import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import { DATA_DIR } from '../src/db.js';
import { ensureCert, certPaths } from '../src/tls.js';
import { createApp } from '../src/app.js';

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const getHttps = (port, path) => new Promise((resolve, reject) => {
  const req = https.get({ host: 'localhost', port, path, rejectUnauthorized: false }, (res) => {
    const cert = res.socket.getPeerCertificate();
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, cert }));
  });
  req.on('error', reject);
});

test('creates a localhost certificate once and reuses it', { timeout: 90_000 }, () => {
  const first = ensureCert(DATA_DIR);
  assert.ok(first, 'certificate was created');
  const p = certPaths(DATA_DIR);
  const file = fs.existsSync(p.pfx) ? p.pfx : p.cert;
  const before = fs.statSync(file).mtimeMs;
  const second = ensureCert(DATA_DIR);
  assert.ok(second);
  assert.equal(fs.statSync(file).mtimeMs, before, 'not regenerated on the next start');
});

test('the app serves over HTTPS for localhost, and Facebook gets an https callback URL', { timeout: 90_000 }, async () => {
  const tls = ensureCert(DATA_DIR);
  const app = createApp({ port: 3123, httpsPort: 3443 });
  const server = https.createServer(tls, app);
  const port = await listen(server);
  try {
    const page = await getHttps(port, '/');
    assert.equal(page.status, 200);
    assert.match(page.body, /<title>Social Media Scheduler<\/title>/);
    assert.equal(page.cert.subject.CN, 'localhost');
    assert.match(page.cert.subjectaltname, /DNS:localhost/);

    const settings = JSON.parse((await getHttps(port, '/api/settings')).body);
    assert.equal(settings.redirect_uri, 'https://localhost:3443/auth/meta/callback');
    assert.equal(settings.secure_url, 'https://localhost:3443');

    // A failed login comes back to the normal http address, not the https one.
    const cb = await getHttps(port, '/auth/meta/callback?error=access_denied&error_description=User%20cancelled');
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.location, 'http://localhost:3123/#/accounts?error=User%20cancelled');
  } finally {
    server.close();
  }
});

test('the login redirect sends Facebook the https callback URL', async () => {
  const app = createApp({ port: 3123, httpsPort: 3443 });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fetch(`${base}/api/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ meta_app_id: '42', meta_app_secret: 's' }) });
    const res = await fetch(`${base}/auth/meta/start`, { redirect: 'manual' });
    const to = new URL(res.headers.get('location'));
    assert.equal(to.host, 'www.facebook.com');
    assert.equal(to.searchParams.get('redirect_uri'), 'https://localhost:3443/auth/meta/callback');
    assert.equal(to.searchParams.get('client_id'), '42');
  } finally {
    server.close();
  }
});

test('without HTTPS the app falls back to the http callback', async () => {
  const app = createApp({ port: 3123 });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const s = await (await fetch(`http://127.0.0.1:${server.address().port}/api/settings`)).json();
    assert.equal(s.redirect_uri, 'http://localhost:3123/auth/meta/callback');
    assert.equal(s.secure_url, null);
  } finally {
    server.close();
  }
});
