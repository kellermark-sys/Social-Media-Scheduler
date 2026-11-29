// Personal channels: hidden everywhere and never posted to.
import './setup.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db } from '../src/db.js';
import * as engine from '../src/engine.js';
import * as biz from '../src/businesses.js';
import { buildReport } from '../src/reports.js';

let server, base;
before(async () => {
  server = createApp({ port: 0 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function call(method, path, body) {
  const init = { method };
  if (body) { init.body = JSON.stringify(body); init.headers = { 'Content-Type': 'application/json' }; }
  const res = await fetch(base + path, init);
  return { status: res.status, data: await res.json() };
}
const inHours = (h) => new Date(Date.now() + h * 3600_000).toISOString();
const addTest = async (name, business_id) => (await call('POST', '/api/accounts/test', { name, business_id })).data;

test('marking a channel personal hides it and its posts, and turns scheduled posts into drafts', async () => {
  const b = (await call('POST', '/api/businesses', { name: 'Work' })).data;
  const work = await addTest('Work channel', b.id);
  const mine = await addTest('My own profile');
  const scheduled = (await call('POST', '/api/posts', { account_ids: [mine.id], text: 'personal plans', mode: 'schedule', scheduled_at: inHours(3) })).data;
  const workPost = (await call('POST', '/api/posts', { account_ids: [work.id], text: 'work post', mode: 'schedule', scheduled_at: inHours(3) })).data;
  const pubId = Number(db.prepare("INSERT INTO posts(account_id, platform, channel_label, text, status, published_at) VALUES(?, 'test', 'x', 'old personal', 'published', ?)")
    .run(mine.id, new Date().toISOString()).lastInsertRowid);
  db.prepare('INSERT INTO metrics(post_id, reach, engagements) VALUES(?, 5000, 300)').run(pubId);

  const r = await call('PATCH', `/api/accounts/${mine.id}`, { personal: true });
  assert.equal(r.status, 200);
  assert.equal(r.data.personal, true);
  assert.equal(r.data.unscheduled, 1);

  assert.equal(db.prepare('SELECT status FROM posts WHERE id = ?').get(scheduled[0].id).status, 'draft', 'kept, not deleted');

  // Hidden from every list, the counts and reports, but still listed (flagged) for the Channels page.
  const all = (await call('GET', '/api/posts?status=scheduled,draft,published,failed')).data;
  assert.ok(!all.some((p) => p.account_id === mine.id));
  assert.ok(all.some((p) => p.account_id === work.id));
  const report = buildReport({});
  assert.ok(!report.top_posts.some((p) => p.id === pubId));
  assert.ok(!report.channels.includes('x'));
  const accounts = (await call('GET', '/api/accounts')).data;
  assert.equal(accounts.find((a) => a.id === mine.id).personal, true);
  assert.equal(accounts.find((a) => a.id === work.id).personal, false);
  assert.equal(db.prepare('SELECT status FROM posts WHERE id = ?').get(workPost[0].id).status, 'scheduled', 'other channels untouched');
});

test('nothing can be scheduled or published to a personal channel', async () => {
  const mine = await addTest('Private');
  await call('PATCH', `/api/accounts/${mine.id}`, { personal: true });
  const r = await call('POST', '/api/posts', { account_ids: [mine.id], text: 'oops', mode: 'schedule', scheduled_at: inHours(1) });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /personal/);

  // Even a post that was already due is never sent.
  const due = Number(db.prepare("INSERT INTO posts(account_id, platform, channel_label, text, status, scheduled_at) VALUES(?, 'test', 'x', 'due', 'scheduled', ?)")
    .run(mine.id, new Date(Date.now() - 60_000).toISOString()).lastInsertRowid);
  await engine.tick();
  await engine.publishPost(due);
  assert.equal(db.prepare('SELECT status FROM posts WHERE id = ?').get(due).status, 'scheduled');
});

test('a personal channel leaves its business, cannot rejoin one, and comes back when unhidden', async () => {
  const b = (await call('POST', '/api/businesses', { name: 'Side gig' })).data;
  const a = await addTest('Was in business', b.id);
  await call('PATCH', `/api/accounts/${a.id}`, { personal: true });
  assert.equal(db.prepare('SELECT business_id FROM accounts WHERE id = ?').get(a.id).business_id, null);
  const back = await call('PATCH', `/api/accounts/${a.id}`, { business_id: b.id });
  assert.equal(back.status, 400);
  assert.match(back.data.error, /Unhide it/);

  const un = await call('PATCH', `/api/accounts/${a.id}`, { personal: false });
  assert.equal(un.data.personal, false);
  assert.equal((await call('PATCH', `/api/accounts/${a.id}`, { business_id: b.id })).status, 200);
  assert.equal((await call('POST', '/api/posts', { account_ids: [a.id], text: 'hi again', mode: 'schedule', scheduled_at: inHours(1) })).status, 200);
});

test('reconnecting Meta never puts a personal channel back into a business', () => {
  const ins = db.prepare("INSERT INTO accounts(platform, external_id, name, page_id, personal) VALUES(?,?,?,?,?)");
  const fb = Number(ins.run('facebook', 'PERS_FB', 'My Profile Page', 'PERS_FB', 1).lastInsertRowid);
  const ig = Number(ins.run('instagram', 'PERS_IG', 'me', 'PERS_FB', 1).lastInsertRowid);
  const rows = [fb, ig].map((id) => db.prepare('SELECT * FROM accounts WHERE id = ?').get(id));
  assert.equal(biz.groupDiscovered(rows).created, 0);
  assert.equal(db.prepare('SELECT business_id FROM accounts WHERE id = ?').get(fb).business_id, null);
  assert.equal(db.prepare('SELECT business_id FROM accounts WHERE id = ?').get(ig).business_id, null);
});
