// End-to-end API tests against a real server on a random port, using simulated "test" accounts.
import './setup.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db } from '../src/db.js';
import * as engine from '../src/engine.js';
import { getSecretSetting } from '../src/secrets.js';

let server, base;
before(async () => {
  server = createApp({ port: 0 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function call(method, path, body) {
  const init = { method };
  if (body instanceof FormData) init.body = body;
  else if (body) { init.body = JSON.stringify(body); init.headers = { 'Content-Type': 'application/json' }; }
  const res = await fetch(base + path, init);
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  return { status: res.status, data };
}
const addTest = async (name) => (await call('POST', '/api/accounts/test', { name })).data;
const inHours = (h) => new Date(Date.now() + h * 3600_000).toISOString();

test('test accounts get a default posting schedule', async () => {
  const a = await addTest('Alpha');
  assert.equal(a.platform, 'test');
  const slots = (await call('GET', `/api/accounts/${a.id}/slots`)).data;
  assert.equal(slots.length, 21);
});

test('scheduling to several accounts creates one post per account in a shared group', async () => {
  const a = await addTest('Multi A');
  const b = await addTest('Multi B');
  const r = await call('POST', '/api/posts', { account_ids: [a.id, b.id], text: 'Hello both', mode: 'schedule', scheduled_at: inHours(2) });
  assert.equal(r.status, 200);
  assert.equal(r.data.length, 2);
  assert.equal(r.data[0].group_id, r.data[1].group_id);
  assert.ok(r.data.every((p) => p.status === 'scheduled'));
});

test('there is no cap on the number of scheduled posts', async () => {
  const a = await addTest('Bulk');
  for (let i = 0; i < 150; i++) {
    const r = await call('POST', '/api/posts', { account_ids: [a.id], text: `Bulk ${i}`, mode: 'queue' });
    assert.equal(r.status, 200, r.data.error);
  }
  const list = (await call('GET', `/api/posts?status=scheduled&account=${a.id}`)).data;
  assert.equal(list.length, 150);
  assert.equal(new Set(list.map((p) => p.scheduled_at)).size, 150, 'each queued post gets its own slot');
  assert.ok(list.every((p) => p.in_queue));
});

test('validation: no accounts, empty post, past time, Instagram without media', async () => {
  const a = await addTest('Val');
  assert.match((await call('POST', '/api/posts', { account_ids: [], text: 'x' })).data.error, /at least one account/);
  assert.match((await call('POST', '/api/posts', { account_ids: [a.id], text: '  ' })).data.error, /Write something/);
  assert.match((await call('POST', '/api/posts', { account_ids: [a.id], text: 'x', mode: 'schedule', scheduled_at: inHours(-2) })).data.error, /past/);
  const ig = db.prepare("INSERT INTO accounts(platform, external_id, name, username, access_token, page_id) VALUES('instagram','IGV','B','b','t','p')").run();
  const r = await call('POST', '/api/posts', { account_ids: [Number(ig.lastInsertRowid)], text: 'no pic', mode: 'schedule', scheduled_at: inHours(1) });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /Instagram needs at least one image/);
});

test('drafts skip platform validation and can later be added to the queue', async () => {
  const ig = Number(db.prepare("INSERT INTO accounts(platform, external_id, name, username, access_token, page_id) VALUES('instagram','IGD','B','bd','t','p')").run().lastInsertRowid);
  const d = (await call('POST', '/api/posts', { account_ids: [ig], text: 'idea', mode: 'draft' })).data[0];
  assert.equal(d.status, 'draft');
  const t = await addTest('Draft target');
  const q = await call('PUT', `/api/posts/${d.id}`, { mode: 'queue', account_id: t.id });
  assert.equal(q.status, 200, q.data.error);
  assert.equal(q.data.status, 'scheduled');
  assert.equal(q.data.account_id, t.id);
});

test('post now publishes immediately to a test account', async () => {
  const a = await addTest('Now');
  const r = await call('POST', '/api/posts', { account_ids: [a.id], text: 'Right now', mode: 'now' });
  assert.equal(r.data[0].status, 'published');
  assert.ok(r.data[0].external_id.startsWith('test_'));
});

test('the scheduler publishes due posts and marks long-missed posts as failed', async () => {
  const a = await addTest('Ticker');
  const ins = db.prepare("INSERT INTO posts(account_id, platform, channel_label, text, status, scheduled_at) VALUES(?, 'test', 'Test: Ticker', ?, 'scheduled', ?)");
  const due = Number(ins.run(a.id, 'due', new Date(Date.now() - 60_000).toISOString()).lastInsertRowid);
  const missed = Number(ins.run(a.id, 'missed', new Date(Date.now() - 48 * 3600_000).toISOString()).lastInsertRowid);
  const future = Number(ins.run(a.id, 'future', inHours(3)).lastInsertRowid);
  await engine.tick();
  const st = (id) => db.prepare('SELECT status, error FROM posts WHERE id = ?').get(id);
  assert.equal(st(due).status, 'published');
  assert.equal(st(missed).status, 'failed');
  assert.match(st(missed).error, /Missed/);
  assert.equal(st(future).status, 'scheduled');

  const retry = await call('POST', `/api/posts/${missed}/publish`);
  assert.equal(retry.data.status, 'published', 'retry publishes a failed post');
});

test('paused accounts fail their posts with a clear error', async () => {
  const a = await addTest('Paused');
  await call('PATCH', `/api/accounts/${a.id}`, { active: false });
  const r = await call('POST', '/api/posts', { account_ids: [a.id], text: 'x', mode: 'now' });
  assert.equal(r.data[0].status, 'failed');
  assert.match(r.data[0].error, /paused/);
});

test('posts interrupted mid-publish are flagged instead of re-sent', () => {
  const id = Number(db.prepare("INSERT INTO posts(text, status) VALUES('mid', 'publishing')").run().lastInsertRowid);
  engine.recoverInterrupted();
  assert.equal(db.prepare('SELECT status FROM posts WHERE id = ?').get(id).status, 'failed');
});

test('published posts cannot be edited; scheduled ones can be edited, duplicated and deleted', async () => {
  const a = await addTest('Edit');
  const pub = (await call('POST', '/api/posts', { account_ids: [a.id], text: 'done', mode: 'now' })).data[0];
  assert.equal((await call('PUT', `/api/posts/${pub.id}`, { text: 'changed' })).status, 400);
  const s = (await call('POST', '/api/posts', { account_ids: [a.id], text: 'v1', mode: 'schedule', scheduled_at: inHours(5) })).data[0];
  const e = await call('PUT', `/api/posts/${s.id}`, { text: 'v2' });
  assert.equal(e.data.text, 'v2');
  assert.equal(e.data.status, 'scheduled');
  const dup = (await call('POST', `/api/posts/${s.id}/duplicate`)).data;
  assert.equal(dup.status, 'draft');
  assert.equal(dup.text, 'v2');
  assert.equal((await call('DELETE', `/api/posts/${s.id}`)).status, 200);
  assert.equal((await call('GET', `/api/posts/${s.id}`)).status, 404);
});

test('changing the schedule and reshuffling re-packs queued posts into the new slots', async () => {
  const a = await addTest('Reshuffle');
  for (let i = 0; i < 3; i++) await call('POST', '/api/posts', { account_ids: [a.id], text: `q${i}`, mode: 'queue' });
  await call('PUT', `/api/accounts/${a.id}/slots`, { slots: [{ weekday: 2, time: '07:45' }] });
  const r = await call('POST', `/api/accounts/${a.id}/reshuffle`);
  assert.equal(r.data.moved, 3);
  const list = (await call('GET', `/api/posts?status=scheduled&account=${a.id}`)).data;
  assert.ok(list.every((p) => new Date(p.scheduled_at).getDay() === 2 && new Date(p.scheduled_at).getHours() === 7));
  assert.equal(new Set(list.map((p) => p.scheduled_at)).size, 3);
  assert.deepEqual(list.map((p) => p.text), ['q0', 'q1', 'q2'], 'queue order is preserved');
});

test('media upload accepts images and rejects other file types', async () => {
  const fd = new FormData();
  fd.append('files', new Blob(['img'], { type: 'image/png' }), 'a.png');
  fd.append('files', new Blob(['exe'], { type: 'application/octet-stream' }), 'b.exe');
  const r = await call('POST', '/api/media', fd);
  assert.equal(r.data.length, 1);
  assert.equal(r.data[0].type, 'image');
  const a = await addTest('Media');
  const p = (await call('POST', '/api/posts', { account_ids: [a.id], text: 'pic', media: [...r.data, { file: '../../etc/passwd', type: 'image' }], mode: 'draft' })).data[0];
  assert.equal(p.media.length, 1, 'unknown or path-traversal files are dropped');
  assert.equal(p.post_type, 'image');
});

test('metrics refresh, reports totals, previous-period comparison and CSV export', async () => {
  const a = await addTest('Reporting');
  for (let i = 0; i < 4; i++) await call('POST', '/api/posts', { account_ids: [a.id], text: `report ${i}`, mode: 'now' });
  const m = await call('POST', '/api/metrics/refresh');
  assert.ok(m.data.ok >= 4);

  const r = (await call('GET', `/api/reports?account=${a.id}`)).data;
  assert.equal(r.totals.posts, 4);
  assert.ok(r.totals.reach > 0 && r.totals.engagements > 0);
  const sum = db.prepare('SELECT SUM(m.engagements) s FROM metrics m JOIN posts p ON p.id = m.post_id WHERE p.account_id = ?').get(a.id).s;
  assert.equal(r.totals.engagements, sum);
  assert.equal(r.daily.length >= 30, true);
  assert.equal(r.daily.reduce((s, d) => s + d.posts, 0), 4);
  assert.equal(r.top_posts.length, 4);
  assert.ok(r.top_posts[0].engagements >= r.top_posts[3].engagements, 'top posts sorted by engagements');
  assert.equal(r.heatmap.length, 7);
  assert.equal(r.heatmap[0].length, 24);
  assert.equal(r.followers.length, 1, 'follower snapshot recorded');
  assert.equal(r.previous.posts, 0);

  const csv = await call('GET', `/api/reports/export.csv?account=${a.id}`);
  const lines = csv.data.split('\r\n');
  assert.match(lines[0], /^published_at,business,channel,platform/);
  assert.equal(lines.length, 5);
});

test('Buffer CSV import through the API: preview guesses mapping, commit imports', async () => {
  const csv = 'Date,Post Text,Channel,Likes,Comments,Reach\n2025-06-01 12:00,"From Buffer, with comma",Instagram mybrand,40,5,1000\n';
  const fd = new FormData();
  fd.append('file', new Blob([csv], { type: 'text/csv' }), 'buffer.csv');
  const pv = (await call('POST', '/api/import/preview', fd)).data;
  assert.equal(pv.total, 1);
  assert.equal(pv.mapping.text, 'Post Text');
  assert.deepEqual(pv.channels, ['Instagram mybrand']);
  const res = (await call('POST', '/api/import/commit', { token: pv.token, mapping: pv.mapping })).data;
  assert.equal(res.published, 1);
  const r = (await call('GET', '/api/reports?from=2025-05-01T00:00:00Z&to=2025-07-01T00:00:00Z')).data;
  assert.equal(r.totals.posts, 1);
  assert.equal(r.totals.likes, 40);
  assert.equal(r.by_channel[0].key, 'Instagram mybrand');
  assert.equal((await call('POST', '/api/import/commit', { token: pv.token, mapping: pv.mapping })).status, 400, 'token is single-use');
});

test('settings never return the app secret', async () => {
  await call('PUT', '/api/settings', { meta_app_id: '123', meta_app_secret: 'supersecret' });
  const s = (await call('GET', '/api/settings')).data;
  assert.equal(s.meta_app_id, '123');
  assert.notEqual(s.meta_app_secret, 'supersecret');
  await call('PUT', '/api/settings', { meta_app_secret: s.meta_app_secret });
  assert.equal(getSecretSetting('meta_app_secret'), 'supersecret', 'masked value does not overwrite');
  db.prepare("DELETE FROM settings WHERE key IN ('meta_app_id','meta_app_secret')").run();
});

test('removing an account deletes its pending posts but keeps published history', async () => {
  const a = await addTest('Remove me');
  await call('POST', '/api/posts', { account_ids: [a.id], text: 'pending', mode: 'queue' });
  const pub = (await call('POST', '/api/posts', { account_ids: [a.id], text: 'history', mode: 'now' })).data[0];
  await call('DELETE', `/api/accounts/${a.id}`);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM posts WHERE text = 'pending' AND channel_label = 'Test: Remove me'").get().n, 0);
  const kept = db.prepare('SELECT * FROM posts WHERE id = ?').get(pub.id);
  assert.equal(kept.status, 'published');
  assert.equal(kept.account_id, null);
});
