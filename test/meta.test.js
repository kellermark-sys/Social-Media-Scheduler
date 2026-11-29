// Meta adapter tests with a mocked fetch: no network calls are made.
import './setup.js';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { UPLOAD_DIR } from '../src/db.js';
import * as meta from '../src/meta.js';

let calls, routes;
const realFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  routes = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    let body = init.body;
    if (body instanceof URLSearchParams) body = Object.fromEntries(body);
    else if (body instanceof FormData) body = Object.fromEntries([...body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : '[file]']));
    const call = { method: init.method || 'GET', host: u.host, path: u.pathname.replace(/^\/v[\d.]+\//, ''), query: Object.fromEntries(u.searchParams), body };
    calls.push(call);
    const r = routes.find((x) => x.method === call.method && (typeof x.path === 'string' ? x.path === call.path : x.path.test(call.path)) && (!x.when || x.when(call)));
    if (!r) return new Response(JSON.stringify({ error: { message: `no mock for ${call.method} ${call.path}`, code: 100 } }), { status: 400 });
    const out = typeof r.reply === 'function' ? r.reply(call) : r.reply;
    return new Response(JSON.stringify(out), { status: out?.error ? 400 : 200, headers: { 'content-type': 'application/json' } });
  };
});
afterEach(() => { globalThis.fetch = realFetch; });

const on = (method, p, reply, when) => routes.push({ method, path: p, reply, when });
const fb = { platform: 'facebook', external_id: 'PAGE1', page_id: 'PAGE1', access_token: 'PT' };
const ig = { platform: 'instagram', external_id: 'IG1', page_id: 'PAGE1', access_token: 'PT' };
const img = () => {
  const f = `t_${Math.random().toString(36).slice(2)}.jpg`;
  fs.writeFileSync(path.join(UPLOAD_DIR, f), 'fakejpeg');
  return { file: f, type: 'image' };
};

test('Facebook text+link post goes to /feed', async () => {
  on('POST', 'PAGE1/feed', { id: 'PAGE1_1' });
  on('GET', 'PAGE1_1', { permalink_url: 'https://fb.com/p/1' });
  const r = await meta.publishFacebook(fb, { text: 'Hi', link: 'https://example.com', media: '[]' });
  assert.deepEqual(r, { external_id: 'PAGE1_1', permalink: 'https://fb.com/p/1' });
  assert.equal(calls[0].body.message, 'Hi');
  assert.equal(calls[0].body.link, 'https://example.com');
  assert.equal(calls[0].body.access_token, 'PT');
});

test('Facebook multi-photo post uploads unpublished photos then attaches them', async () => {
  let n = 0;
  on('POST', 'PAGE1/photos', () => ({ id: `PH${++n}` }));
  on('POST', 'PAGE1/feed', { id: 'PAGE1_2' });
  on('GET', 'PAGE1_2', { permalink_url: 'x' });
  await meta.publishFacebook(fb, { text: 'Album', media: JSON.stringify([img(), img()]) });
  const feed = calls.find((c) => c.path === 'PAGE1/feed');
  assert.equal(calls.filter((c) => c.path === 'PAGE1/photos').every((c) => c.body.published === 'false'), true);
  assert.equal(feed.body['attached_media[0]'], JSON.stringify({ media_fbid: 'PH1' }));
  assert.equal(feed.body['attached_media[1]'], JSON.stringify({ media_fbid: 'PH2' }));
});

test('Facebook video uses the graph-video host', async () => {
  on('POST', 'PAGE1/videos', { id: 'V1', post_id: 'PAGE1_3' });
  on('GET', 'PAGE1_3', { permalink_url: 'v' });
  const f = img(); f.type = 'video';
  const r = await meta.publishFacebook(fb, { text: 'Vid', media: JSON.stringify([f]) });
  assert.equal(r.external_id, 'PAGE1_3');
  assert.equal(calls[0].host, 'graph-video.facebook.com');
});

test('Instagram single image: hosts image via the Page, creates container, waits, publishes', async () => {
  on('POST', 'PAGE1/photos', { id: 'TMP1' });
  on('GET', 'TMP1', { images: [{ width: 320, source: 'https://cdn/small.jpg' }, { width: 1080, source: 'https://cdn/big.jpg' }] });
  on('POST', 'IG1/media', { id: 'C1' });
  on('GET', 'C1', { status_code: 'FINISHED' });
  on('POST', 'IG1/media_publish', { id: 'M1' });
  on('GET', 'M1', { permalink: 'https://instagram.com/p/abc' });
  const r = await meta.publishInstagram(ig, { text: 'Caption #x', media: JSON.stringify([img()]) });
  assert.deepEqual(r, { external_id: 'M1', permalink: 'https://instagram.com/p/abc' });
  const container = calls.find((c) => c.path === 'IG1/media');
  assert.equal(container.body.image_url, 'https://cdn/big.jpg', 'uses the largest hosted rendition');
  assert.equal(container.body.caption, 'Caption #x');
  assert.equal(calls.find((c) => c.path === 'PAGE1/photos').body.temporary, 'true');
  assert.equal(calls.find((c) => c.path === 'IG1/media_publish').body.creation_id, 'C1');
});

test('Instagram carousel creates child containers and a CAROUSEL parent', async () => {
  let n = 0;
  on('POST', 'IG1/media', (c) => (c.body.media_type === 'CAROUSEL' ? { id: 'PARENT' } : { id: `CH${++n}` }));
  on('GET', /^(CH\d|PARENT)$/, { status_code: 'FINISHED' });
  on('POST', 'IG1/media_publish', { id: 'M2' });
  on('GET', 'M2', { permalink: 'p' });
  const media = [{ url: 'https://a/1.jpg', type: 'image', remote: true }, { url: 'https://a/2.jpg', type: 'image', remote: true }];
  await meta.publishInstagram(ig, { text: 'Two', media: JSON.stringify(media) });
  const parent = calls.find((c) => c.body?.media_type === 'CAROUSEL');
  assert.equal(parent.body.children, 'CH1,CH2');
  assert.equal(parent.body.caption, 'Two');
  assert.ok(calls.filter((c) => c.body?.is_carousel_item === 'true').length === 2);
});

test('Instagram rejects posts with no media and surfaces Meta error messages', async () => {
  await assert.rejects(meta.publishInstagram(ig, { text: 'x', media: '[]' }), /at least one image/);
  on('POST', 'IG1/media', { error: { message: 'Invalid image', error_user_msg: 'The image is too small', code: 36003 } });
  await assert.rejects(meta.publishInstagram(ig, { text: 'x', media: JSON.stringify([{ url: 'https://a/1.jpg', remote: true }]) }), /The image is too small \(code 36003\)/);
});

test('Instagram container ERROR status fails the publish', async () => {
  on('POST', 'IG1/media', { id: 'C9' });
  on('GET', 'C9', { status_code: 'ERROR', status: 'Unsupported format' });
  await assert.rejects(meta.publishInstagram(ig, { text: '', media: JSON.stringify([{ url: 'https://a/1.jpg', remote: true }]) }), /Unsupported format/);
});

test('Insights fall back to one metric at a time when Meta rejects a deprecated metric', async () => {
  on('GET', 'M5', { like_count: 10, comments_count: 2, permalink: 'p5' });
  on('GET', 'M5/insights', (c) => {
    const ms = c.query.metric.split(',');
    if (ms.length > 1 || ms[0] === 'impressions') return { error: { message: 'metric deprecated', code: 100 } };
    const v = { reach: 500, views: 800, saved: 4, shares: 3, total_interactions: 19 }[ms[0]];
    return { data: [{ name: ms[0], values: [{ value: v }] }] };
  });
  const m = await meta.instagramPostMetrics(ig, 'M5');
  assert.equal(m.reach, 500);
  assert.equal(m.impressions, 800);
  assert.equal(m.saves, 4);
  assert.equal(m.shares, 3);
  assert.equal(m.engagements, 19);
  assert.equal(m.likes, 10);
});

test('Facebook metrics combine post fields and insights', async () => {
  on('GET', 'PAGE1_7', { permalink_url: 'u', shares: { count: 4 }, reactions: { summary: { total_count: 20 } }, comments: { summary: { total_count: 6 } } });
  on('GET', 'PAGE1_7/insights', { data: [{ name: 'post_impressions_unique', values: [{ value: 700 }] }, { name: 'post_clicks', values: [{ value: 9 }] }, { name: 'post_impressions', values: [{ value: 1000 }] }] });
  const m = await meta.facebookPostMetrics(fb, 'PAGE1_7');
  assert.equal(m.reach, 700);
  assert.equal(m.impressions, 1000);
  assert.equal(m.engagements, 20 + 6 + 4 + 9);
});

test('Facebook metrics still work without pages_read_user_content, using Insights for the counts', async () => {
  const denied = { error: { message: "(#10) This endpoint requires the 'pages_read_user_content' permission", code: 10 } };
  on('GET', 'PAGE1_8', denied, (c) => c.query.fields.includes('reactions'));
  on('GET', 'PAGE1_8', { permalink_url: 'u8', shares: { count: 2 } });
  on('GET', 'PAGE1_8/insights', { error: { message: 'invalid metric', code: 100 } }, (c) => c.query.metric.includes(','));
  on('GET', 'PAGE1_8/insights', { error: { message: 'deprecated', code: 100 } }, (c) => c.query.metric === 'post_impressions');
  on('GET', 'PAGE1_8/insights', (c) => ({ data: [{
    post_media_view: { name: 'post_media_view', values: [{ value: 1500 }] },
    post_total_media_view_unique: { name: 'post_total_media_view_unique', values: [{ value: 900 }] },
    post_clicks: { name: 'post_clicks', values: [{ value: 5 }] },
    post_reactions_by_type_total: { name: 'post_reactions_by_type_total', values: [{ value: { like: 12, love: 3 } }] },
    post_activity_by_action_type: { name: 'post_activity_by_action_type', values: [{ value: { like: 15, comment: 4, share: 2 } }] },
  }[c.query.metric]].filter(Boolean) }));
  const m = await meta.facebookPostMetrics(fb, 'PAGE1_8');
  assert.equal(m.permalink, 'u8');
  assert.equal(m.reach, 900);
  assert.equal(m.impressions, 1500);
  assert.equal(m.likes, 15);
  assert.equal(m.comments, 4);
  assert.equal(m.shares, 2);
  assert.equal(m.engagements, 15 + 4 + 2 + 5);
});

test('Facebook metrics report the permission error when nothing at all can be read', async () => {
  on('GET', 'PAGE1_9', { error: { message: "(#10) This endpoint requires the 'pages_read_user_content' permission", code: 10 } });
  on('GET', 'PAGE1_9/insights', { error: { message: 'no access', code: 10 } });
  await assert.rejects(meta.facebookPostMetrics(fb, 'PAGE1_9'), /pages_read_user_content/);
});

test('discoverAccounts returns Pages and their linked Instagram accounts, following paging', async () => {
  on('GET', 'me/accounts', { data: [{ id: 'P1', name: 'Page One', access_token: 'T1', instagram_business_account: { id: 'I1', username: 'one' } }], paging: { next: 'https://graph.facebook.com/v23.0/me/accounts2' } });
  on('GET', 'me/accounts2', { data: [{ id: 'P2', name: 'Page Two', access_token: 'T2' }] });
  const list = await meta.discoverAccounts('UT');
  assert.deepEqual(list.map((a) => `${a.platform}:${a.external_id}:${a.access_token}`), ['facebook:P1:T1', 'instagram:I1:T1', 'facebook:P2:T2']);
  assert.equal(list[1].page_id, 'P1');
});
