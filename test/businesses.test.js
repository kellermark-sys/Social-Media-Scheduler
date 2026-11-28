import './setup.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { db, UPLOAD_DIR } from '../src/db.js';
import { groupDiscovered, assignAccount } from '../src/businesses.js';

let server, base;
before(async () => {
  server = createApp({ port: 0 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function call(method, p, body) {
  const init = { method };
  if (body instanceof FormData) init.body = body;
  else if (body) { init.body = JSON.stringify(body); init.headers = { 'Content-Type': 'application/json' }; }
  const res = await fetch(base + p, init);
  return { status: res.status, data: await res.json() };
}
const meta = (platform, ext, name, extra = {}) => Number(db.prepare(
  'INSERT INTO accounts(platform, external_id, name, username, access_token, page_id) VALUES(?,?,?,?,?,?)',
).run(platform, ext, name, extra.username ?? null, 't', extra.page_id ?? null).lastInsertRowid);
const row = (id) => db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);

test('create, rename and list businesses; names are required', async () => {
  assert.match((await call('POST', '/api/businesses', { name: '  ' })).data.error, /name/);
  const b = (await call('POST', '/api/businesses', { name: 'Corner Cafe' })).data;
  assert.equal(b.name, 'Corner Cafe');
  assert.deepEqual(b.channel_ids, []);
  const r = (await call('PUT', `/api/businesses/${b.id}`, { name: 'Corner Café' })).data;
  assert.equal(r.name, 'Corner Café');
  assert.ok((await call('GET', '/api/businesses')).data.some((x) => x.name === 'Corner Café'));
});

test('a business holds at most one Facebook Page and one Instagram account', async () => {
  const b = (await call('POST', '/api/businesses', { name: 'Limits Co' })).data;
  const fb1 = meta('facebook', 'lim-fb1', 'Page A');
  const fb2 = meta('facebook', 'lim-fb2', 'Page B');
  const ig1 = meta('instagram', 'lim-ig1', 'IG A', { username: 'iga' });
  assert.equal((await call('PATCH', `/api/accounts/${fb1}`, { business_id: b.id })).status, 200);
  assert.equal((await call('PATCH', `/api/accounts/${ig1}`, { business_id: b.id })).status, 200);
  const clash = await call('PATCH', `/api/accounts/${fb2}`, { business_id: b.id });
  assert.equal(clash.status, 400);
  assert.match(clash.data.error, /already has a Facebook Page \(Page A\)/);
  assert.equal(row(fb2).business_id, null);
  // The database enforces it too, not just the API.
  assert.throws(() => db.prepare('UPDATE accounts SET business_id = ? WHERE id = ?').run(b.id, fb2), /UNIQUE/);
  // Freeing the slot lets the other Page in.
  await call('PATCH', `/api/accounts/${fb1}`, { business_id: null });
  assert.equal((await call('PATCH', `/api/accounts/${fb2}`, { business_id: b.id })).status, 200);
  const got = (await call('GET', `/api/businesses/${b.id}`)).data;
  assert.deepEqual(got.channel_ids.sort(), [fb2, ig1].sort());
});

test('connecting Meta groups each Page with its linked Instagram into a business', () => {
  const fb = meta('facebook', 'grp-fb', 'Sunny Bakery');
  const ig = meta('instagram', 'grp-ig', 'sunnybakes', { username: 'sunnybakes', page_id: 'grp-fb' });
  const lone = meta('facebook', 'grp-fb2', 'Side Project');
  const accounts = [row(fb), row(ig), row(lone)];
  const r = groupDiscovered(accounts);
  assert.equal(r.created, 2);
  assert.ok(row(fb).business_id);
  assert.equal(row(ig).business_id, row(fb).business_id, 'Page and its Instagram share a business');
  assert.notEqual(row(lone).business_id, row(fb).business_id);
  assert.equal(db.prepare('SELECT name FROM businesses WHERE id = ?').get(row(fb).business_id).name, 'Sunny Bakery');
  // Reconnecting later doesn't create duplicates or move channels the user rearranged.
  assert.equal(groupDiscovered([row(fb), row(ig), row(lone)]).created, 0);
});

test('groupDiscovered fills a missing Instagram into the Page\'s existing business', () => {
  const fb = meta('facebook', 'fill-fb', 'Fill Page');
  const bizId = Number(db.prepare("INSERT INTO businesses(name) VALUES('Existing')").run().lastInsertRowid);
  assignAccount(fb, bizId);
  const ig = meta('instagram', 'fill-ig', 'fillig', { username: 'fillig', page_id: 'fill-fb' });
  assert.equal(groupDiscovered([row(fb), row(ig)]).created, 0);
  assert.equal(row(ig).business_id, bizId);
});

test('posts carry their business; lists and reports filter by business', async () => {
  const b1 = (await call('POST', '/api/businesses', { name: 'Filter One' })).data;
  const b2 = (await call('POST', '/api/businesses', { name: 'Filter Two' })).data;
  const t1 = (await call('POST', '/api/accounts/test', { name: 'F1 test', business_id: b1.id })).data;
  const t2 = (await call('POST', '/api/accounts/test', { name: 'F2 test', business_id: b2.id })).data;
  assert.equal(t1.business_id, b1.id);
  await call('POST', '/api/posts', { account_ids: [t1.id], text: 'one', mode: 'now' });
  await call('POST', '/api/posts', { account_ids: [t1.id], text: 'one queued', mode: 'queue' });
  await call('POST', '/api/posts', { account_ids: [t2.id], text: 'two', mode: 'now' });
  await call('POST', '/api/metrics/refresh');

  const q1 = (await call('GET', `/api/posts?status=scheduled&business=${b1.id}`)).data;
  assert.deepEqual(q1.map((p) => p.text), ['one queued']);
  const r1 = (await call('GET', `/api/reports?business=${b1.id}`)).data;
  assert.equal(r1.totals.posts, 1);
  assert.equal(r1.top_posts[0].text, 'one');
  assert.equal(r1.followers.length, 1, 'follower growth limited to the business\'s channels');
  const all = (await call('GET', '/api/reports')).data;
  const names = all.by_business.map((g) => g.key);
  assert.ok(names.includes('Filter One') && names.includes('Filter Two'));

  const csv = await fetch(`${base}/api/reports/export.csv?business=${b2.id}`).then((r) => r.text());
  assert.match(csv.split('\r\n')[1], /,Filter Two,/);
});

test('moving a channel moves its pending posts but leaves published history alone', async () => {
  const from = (await call('POST', '/api/businesses', { name: 'Move From' })).data;
  const to = (await call('POST', '/api/businesses', { name: 'Move To' })).data;
  const t = (await call('POST', '/api/accounts/test', { name: 'Mover', business_id: from.id })).data;
  const pub = (await call('POST', '/api/posts', { account_ids: [t.id], text: 'old', mode: 'now' })).data[0];
  const q = (await call('POST', '/api/posts', { account_ids: [t.id], text: 'upcoming', mode: 'queue' })).data[0];
  await call('PATCH', `/api/accounts/${t.id}`, { business_id: to.id });
  const bizOf = (id) => db.prepare('SELECT business_id FROM posts WHERE id = ?').get(id).business_id;
  assert.equal(bizOf(q.id), to.id);
  assert.equal(bizOf(pub.id), from.id);
});

test('a channel\'s first business picks up its earlier, unattributed history', async () => {
  const t = (await call('POST', '/api/accounts/test', { name: 'Early bird' })).data;
  const early = (await call('POST', '/api/posts', { account_ids: [t.id], text: 'before businesses', mode: 'now' })).data[0];
  assert.equal(db.prepare('SELECT business_id FROM posts WHERE id = ?').get(early.id).business_id, null);
  const b = (await call('POST', '/api/businesses', { name: 'Late Setup' })).data;
  await call('PATCH', `/api/accounts/${t.id}`, { business_id: b.id });
  assert.equal(db.prepare('SELECT business_id FROM posts WHERE id = ?').get(early.id).business_id, b.id);
});

test('deleting a business keeps its channels and posts, unassigned', async () => {
  const b = (await call('POST', '/api/businesses', { name: 'Short Lived' })).data;
  const t = (await call('POST', '/api/accounts/test', { name: 'Survivor', business_id: b.id })).data;
  const p = (await call('POST', '/api/posts', { account_ids: [t.id], text: 'still here', mode: 'queue' })).data[0];
  assert.equal((await call('DELETE', `/api/businesses/${b.id}`)).status, 200);
  assert.equal(row(t.id).business_id, null);
  const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(p.id);
  assert.equal(post.status, 'scheduled');
  assert.equal(post.business_id, null);
  assert.equal((await call('GET', `/api/businesses/${b.id}`)).status, 404);
});

test('design kit: hashtag groups are cleaned up, footer and voice saved', async () => {
  const b = (await call('POST', '/api/businesses', { name: 'Kit Co' })).data;
  const r = (await call('PUT', `/api/businesses/${b.id}`, {
    footer: 'Order online, link in bio', voice: 'Warm, playful',
    hashtag_groups: [{ name: 'Coffee', tags: 'coffee, #latte  ##espresso\n#coffee' }, { name: '', tags: '#x' }, { name: 'Empty', tags: '' }],
  })).data;
  assert.equal(r.footer, 'Order online, link in bio');
  assert.equal(r.voice, 'Warm, playful');
  assert.deepEqual(r.hashtag_groups, [{ name: 'Coffee', tags: '#coffee #latte #espresso' }]);
  assert.equal((await call('PUT', `/api/businesses/${b.id}`, { hashtag_groups: 'nope' })).status, 400);
});

test('design kit asset library: upload, attach to a post, delete keeps files posts still use', async () => {
  const b = (await call('POST', '/api/businesses', { name: 'Assets Co' })).data;
  const fd = new FormData();
  fd.append('files', new Blob(['logo'], { type: 'image/png' }), 'logo.png');
  fd.append('files', new Blob(['promo'], { type: 'video/mp4' }), 'promo.mp4');
  fd.append('files', new Blob(['x'], { type: 'text/plain' }), 'notes.txt');
  const added = (await call('POST', `/api/businesses/${b.id}/assets`, fd)).data;
  assert.deepEqual(added.map((a) => a.type), ['image', 'video'], 'non-media files are rejected');
  const [logo, promo] = added;

  const t = (await call('POST', '/api/accounts/test', { name: 'Asset poster', business_id: b.id })).data;
  await call('POST', '/api/posts', { account_ids: [t.id], text: 'with logo', media: [{ file: logo.file, type: 'image' }], mode: 'queue' });

  await call('DELETE', `/api/businesses/${b.id}/assets/${logo.id}`);
  await call('DELETE', `/api/businesses/${b.id}/assets/${promo.id}`);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(fs.existsSync(path.join(UPLOAD_DIR, logo.file)), 'file used by a scheduled post is kept');
  assert.ok(!fs.existsSync(path.join(UPLOAD_DIR, promo.file)), 'unused file is removed');
  assert.equal((await call('GET', `/api/businesses/${b.id}`)).data.assets.length, 0);
  assert.equal((await call('DELETE', `/api/businesses/${b.id}/assets/${logo.id}`)).status, 404);
});

test('Buffer import can put history from unconnected channels under a business', async () => {
  const b = (await call('POST', '/api/businesses', { name: 'Imported Biz' })).data;
  const csv = 'Date,Text,Channel,Likes\n2025-02-01 10:00,LinkedIn history,LinkedIn Acme,7\n';
  const fd = new FormData();
  fd.append('file', new Blob([csv], { type: 'text/csv' }), 'b.csv');
  const pv = (await call('POST', '/api/import/preview', fd)).data;
  await call('POST', '/api/import/commit', { token: pv.token, mapping: pv.mapping, businessId: b.id });
  const r = (await call('GET', `/api/reports?business=${b.id}&from=2025-01-01T00:00:00Z&to=2025-03-01T00:00:00Z`)).data;
  assert.equal(r.totals.posts, 1);
  assert.equal(r.totals.likes, 7);
});
