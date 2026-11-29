// Minimal Meta Graph API client for Facebook Pages + Instagram professional accounts.
import fs from 'node:fs';
import path from 'node:path';
import { getSetting, UPLOAD_DIR } from './db.js';
import { getSecretSetting } from './secrets.js';

export const META_SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
  'read_insights',
  'instagram_basic',
  'instagram_content_publish',
  'instagram_manage_insights',
  'business_management',
];

const base = (host = 'graph.facebook.com') => `https://${host}/${getSetting('graph_version')}`;

export class GraphError extends Error {
  constructor(message, details) {
    super(message);
    this.details = details;
  }
}

async function handle(res) {
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!res.ok || body.error) {
    const e = body.error || {};
    const msg = e.error_user_msg || e.message || `HTTP ${res.status}`;
    throw new GraphError(`Meta API: ${msg}${e.code ? ` (code ${e.code})` : ''}`, body);
  }
  return body;
}

export async function gget(pathname, params = {}, token) {
  const url = new URL(pathname.startsWith('http') ? pathname : `${base()}/${pathname.replace(/^\//, '')}`);
  for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, v);
  if (token) url.searchParams.set('access_token', token);
  return handle(await fetch(url));
}

export async function gpost(pathname, params = {}, token, host) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null) body.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  if (token) body.set('access_token', token);
  return handle(await fetch(`${base(host)}/${pathname}`, { method: 'POST', body }));
}

async function gpostFile(pathname, params, filePath, token, host) {
  const form = new FormData();
  for (const [k, v] of Object.entries(params)) if (v != null) form.set(k, String(v));
  form.set('access_token', token);
  const buf = await fs.promises.readFile(filePath);
  form.set('source', new Blob([buf]), path.basename(filePath));
  return handle(await fetch(`${base(host)}/${pathname}`, { method: 'POST', body: form }));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const localPath = (m) => path.join(UPLOAD_DIR, path.basename(m.file));

// ---------- Auth / account discovery ----------

export async function exchangeLongLived(shortToken) {
  const id = getSetting('meta_app_id');
  const secret = getSecretSetting('meta_app_secret');
  if (!id || !secret) return shortToken; // can't exchange without app credentials; use as-is
  const r = await gget('oauth/access_token', {
    grant_type: 'fb_exchange_token', client_id: id, client_secret: secret, fb_exchange_token: shortToken,
  });
  return r.access_token;
}

export async function codeToToken(code, redirectUri) {
  const r = await gget('oauth/access_token', {
    client_id: getSetting('meta_app_id'), client_secret: getSecretSetting('meta_app_secret'),
    redirect_uri: redirectUri, code,
  });
  return r.access_token;
}

/** Returns [{platform, external_id, name, username, avatar_url, access_token, page_id}] */
export async function discoverAccounts(userToken) {
  const out = [];
  let next = null;
  let page = await gget('me/accounts', {
    fields: 'id,name,access_token,picture{url},instagram_business_account{id,username,name,profile_picture_url}',
    limit: 100,
  }, userToken);
  for (;;) {
    for (const p of page.data || []) {
      out.push({
        platform: 'facebook', external_id: p.id, name: p.name, username: null,
        avatar_url: p.picture?.data?.url || null, access_token: p.access_token, page_id: p.id,
      });
      const ig = p.instagram_business_account;
      if (ig) {
        out.push({
          platform: 'instagram', external_id: ig.id, name: ig.name || ig.username, username: ig.username,
          avatar_url: ig.profile_picture_url || null, access_token: p.access_token, page_id: p.id,
        });
      }
    }
    next = page.paging?.next;
    if (!next) break;
    page = await gget(next);
  }
  return out;
}

// ---------- Publishing ----------

function isVideo(m) { return m.type === 'video'; }

export async function publishFacebook(account, post) {
  const token = account.access_token;
  const pageId = account.external_id;
  const media = JSON.parse(post.media || '[]');
  const message = post.text || undefined;
  let postId;

  if (media.length === 0) {
    const r = await gpost(`${pageId}/feed`, { message, link: post.link || undefined }, token);
    postId = r.id;
  } else if (media.length === 1 && isVideo(media[0])) {
    const r = await gpostFile(`${pageId}/videos`, { description: message }, localPath(media[0]), token, 'graph-video.facebook.com');
    postId = r.post_id || r.id;
  } else if (media.length === 1) {
    const r = await gpostFile(`${pageId}/photos`, { caption: message }, localPath(media[0]), token);
    postId = r.post_id || r.id;
  } else {
    if (media.some(isVideo)) throw new Error('Facebook multi-media posts support photos only. Post the video separately.');
    const ids = [];
    for (const m of media) {
      const r = await gpostFile(`${pageId}/photos`, { published: 'false' }, localPath(m), token);
      ids.push({ media_fbid: r.id });
    }
    const body = { message };
    ids.forEach((v, i) => { body[`attached_media[${i}]`] = v; });
    const r = await gpost(`${pageId}/feed`, body, token);
    postId = r.id;
  }

  let permalink = null;
  try { permalink = (await gget(postId, { fields: 'permalink_url' }, token)).permalink_url; } catch { /* video ids may not resolve yet */ }
  return { external_id: postId, permalink };
}

// Instagram needs a public URL for images. We host the file temporarily on the linked
// Facebook Page as an unpublished photo and hand Instagram that CDN URL.
async function publicImageUrl(account, m) {
  if (m.url) return m.url;
  const up = await gpostFile(`${account.page_id}/photos`, { published: 'false', temporary: 'true' }, localPath(m), account.access_token);
  const info = await gget(up.id, { fields: 'images' }, account.access_token);
  const best = (info.images || []).sort((a, b) => b.width - a.width)[0];
  if (!best) throw new Error('Could not get a hosted image URL from Facebook for Instagram.');
  return best.source;
}

async function igVideoContainer(account, m, extra) {
  const igId = account.external_id;
  const token = account.access_token;
  const c = await gpost(`${igId}/media`, { media_type: extra.is_carousel_item ? 'VIDEO' : 'REELS', upload_type: 'resumable', ...extra }, token);
  const stat = await fs.promises.stat(localPath(m));
  const buf = await fs.promises.readFile(localPath(m));
  const res = await fetch(c.uri || `https://rupload.facebook.com/ig-api-upload/${getSetting('graph_version')}/${c.id}`, {
    method: 'POST',
    headers: { Authorization: `OAuth ${token}`, offset: '0', file_size: String(stat.size) },
    body: buf,
  });
  await handle(res);
  return c.id;
}

async function waitForContainer(id, token) {
  for (let i = 0; i < 60; i++) {
    const s = await gget(id, { fields: 'status_code,status' }, token);
    if (s.status_code === 'FINISHED') return;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error(`Instagram could not process the media: ${s.status || s.status_code}`);
    await sleep(i < 5 ? 2000 : 5000);
  }
  throw new Error('Timed out waiting for Instagram to process the media.');
}

export async function publishInstagram(account, post) {
  const igId = account.external_id;
  const token = account.access_token;
  const media = JSON.parse(post.media || '[]');
  if (media.length === 0) throw new Error('Instagram posts need at least one image or video.');
  if (media.length > 10) throw new Error('Instagram carousels allow at most 10 items.');
  const caption = post.text || '';
  let creationId;

  if (media.length === 1) {
    if (isVideo(media[0])) creationId = await igVideoContainer(account, media[0], { caption });
    else creationId = (await gpost(`${igId}/media`, { image_url: await publicImageUrl(account, media[0]), caption }, token)).id;
  } else {
    const children = [];
    for (const m of media) {
      if (isVideo(m)) children.push(await igVideoContainer(account, m, { is_carousel_item: 'true' }));
      else children.push((await gpost(`${igId}/media`, { image_url: await publicImageUrl(account, m), is_carousel_item: 'true' }, token)).id);
    }
    for (const c of children) await waitForContainer(c, token);
    creationId = (await gpost(`${igId}/media`, { media_type: 'CAROUSEL', children: children.join(','), caption }, token)).id;
  }

  await waitForContainer(creationId, token);
  const pub = await gpost(`${igId}/media_publish`, { creation_id: creationId }, token);
  let permalink = null;
  try { permalink = (await gget(pub.id, { fields: 'permalink' }, token)).permalink; } catch { /* ignore */ }
  return { external_id: pub.id, permalink };
}

// ---------- Insights ----------

// Meta renames/deprecates metrics regularly, so ask for each candidate and keep what works.
/** Reads insights, one metric at a time if Meta rejects the batch. Object-valued metrics
 *  are summed into `values` and also kept as-is in `breakdowns`. */
async function tryInsights(objectId, metrics, token, extra = {}, breakdowns = {}) {
  const values = {};
  const read = (data) => {
    for (const d of data || []) {
      const v = d.values?.[0]?.value ?? d.total_value?.value;
      if (typeof v === 'number') values[d.name] = v;
      else if (v && typeof v === 'object') {
        breakdowns[d.name] = v;
        values[d.name] = Object.values(v).reduce((a, b) => a + (Number(b) || 0), 0);
      }
    }
  };
  try {
    read((await gget(`${objectId}/insights`, { metric: metrics.join(','), ...extra }, token)).data);
  } catch {
    for (const m of metrics) {
      try { read((await gget(`${objectId}/insights`, { metric: m, ...extra }, token)).data); } catch { /* unsupported */ }
    }
  }
  return values;
}

export async function facebookPostMetrics(account, externalId) {
  const token = account.access_token;
  // Reading reaction and comment counts from the post itself needs the 'pages_read_user_content'
  // permission, which most apps don't have. Without it, fall back to the basic fields and take
  // the counts from Insights, which only needs read_insights.
  let p;
  let fieldsError = null;
  try {
    p = await gget(externalId, {
      fields: 'permalink_url,shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)',
    }, token);
  } catch (e) {
    fieldsError = e;
    p = await gget(externalId, { fields: 'permalink_url,shares' }, token).catch(() => ({}));
  }
  const byType = {};
  const ins = await tryInsights(externalId, [
    'post_impressions', 'post_impressions_unique', 'post_clicks', 'post_media_view', 'post_total_media_view_unique',
    'post_reactions_by_type_total', 'post_activity_by_action_type',
  ], token, {}, byType);
  if (fieldsError && !Object.keys(ins).length) throw fieldsError;
  const activity = byType.post_activity_by_action_type || {};
  const likes = p.reactions?.summary?.total_count ?? ins.post_reactions_by_type_total ?? activity.like ?? 0;
  const comments = p.comments?.summary?.total_count ?? activity.comment ?? 0;
  const shares = p.shares?.count ?? activity.share ?? 0;
  const clicks = ins.post_clicks ?? 0;
  return {
    permalink: p.permalink_url,
    reach: ins.post_impressions_unique ?? ins.post_total_media_view_unique ?? null,
    impressions: ins.post_media_view ?? ins.post_impressions ?? null,
    likes, comments, shares, saves: 0, clicks,
    engagements: likes + comments + shares + clicks,
    raw: { ...ins, ...Object.fromEntries(Object.entries(byType).map(([k, v]) => [`${k}_detail`, v])) },
  };
}

export async function instagramPostMetrics(account, externalId) {
  const token = account.access_token;
  const p = await gget(externalId, { fields: 'like_count,comments_count,permalink,media_product_type' }, token);
  const ins = await tryInsights(externalId, ['reach', 'views', 'saved', 'shares', 'total_interactions', 'impressions'], token);
  const likes = p.like_count ?? 0;
  const comments = p.comments_count ?? 0;
  const shares = ins.shares ?? 0;
  const saves = ins.saved ?? 0;
  return {
    permalink: p.permalink,
    reach: ins.reach ?? null,
    impressions: ins.views ?? ins.impressions ?? null,
    likes, comments, shares, saves, clicks: 0,
    engagements: ins.total_interactions ?? likes + comments + shares + saves,
    raw: { ...ins },
  };
}

export async function followerCount(account) {
  if (account.platform === 'facebook') {
    const r = await gget(account.external_id, { fields: 'followers_count,fan_count' }, account.access_token);
    return r.followers_count ?? r.fan_count ?? null;
  }
  const r = await gget(account.external_id, { fields: 'followers_count' }, account.access_token);
  return r.followers_count ?? null;
}

/** Recent posts made outside this app, so reports cover everything. */
export async function* recentPosts(account, sinceIso) {
  const since = new Date(sinceIso).getTime();
  let page;
  if (account.platform === 'facebook') {
    page = await gget(`${account.external_id}/published_posts`, {
      fields: 'id,message,created_time,permalink_url,attachments{media_type}', limit: 50,
    }, account.access_token);
  } else {
    page = await gget(`${account.external_id}/media`, {
      fields: 'id,caption,timestamp,permalink,media_type,media_url,thumbnail_url', limit: 50,
    }, account.access_token);
  }
  for (;;) {
    for (const p of page.data || []) {
      const t = p.created_time || p.timestamp;
      if (new Date(t).getTime() < since) return;
      yield p;
    }
    if (!page.paging?.next) return;
    page = await gget(page.paging.next);
  }
}
