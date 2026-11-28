// Import posts and metrics from a Buffer CSV export (or any similar CSV).
import { db, nowIso } from './db.js';

export function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((v) => v !== '')) rows.push(row);
  const headers = (rows.shift() || []).map((h) => h.trim());
  return { headers, rows: rows.map((r) => Object.fromEntries(headers.map((h, i) => [h, (r[i] ?? '').trim()]))) };
}

// Our field -> header names commonly seen in Buffer exports and other tools.
const ALIASES = {
  date: ['date', 'sent at', 'sent_at', 'published at', 'publish date', 'posted at', 'scheduled at', 'due at', 'created at', 'timestamp', 'post date', 'date & time', 'date/time'],
  time: ['time', 'post time'],
  text: ['text', 'post', 'content', 'message', 'caption', 'update', 'post text', 'body'],
  channel: ['channel', 'profile', 'account', 'social account', 'page', 'channel name', 'profile name', 'service username', 'username'],
  platform: ['service', 'network', 'platform', 'social network', 'channel type', 'profile service'],
  status: ['status', 'state', 'post status'],
  link: ['link', 'url', 'post link', 'permalink', 'post url', 'service link'],
  media: ['media', 'image', 'images', 'media url', 'image url', 'photo', 'attachment'],
  post_type: ['type', 'post type', 'media type', 'format'],
  reach: ['reach', 'post reach', 'accounts reached'],
  impressions: ['impressions', 'views', 'post impressions', 'plays'],
  likes: ['likes', 'reactions', 'favorites', 'favourites'],
  comments: ['comments', 'replies'],
  shares: ['shares', 'reposts', 'retweets', 'repost'],
  saves: ['saves', 'saved', 'bookmarks'],
  clicks: ['clicks', 'link clicks', 'post clicks', 'url clicks'],
  engagements: ['engagements', 'engagement', 'total engagement', 'interactions', 'total interactions'],
};

export function guessMapping(headers) {
  const norm = (s) => s.toLowerCase().replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ').trim();
  const map = {};
  const used = new Set();
  for (const [field, names] of Object.entries(ALIASES)) {
    const h = headers.find((x) => !used.has(x) && names.includes(norm(x)))
      || headers.find((x) => !used.has(x) && names.some((n) => norm(x).includes(n) && n.length > 3 && !/rate|%/.test(norm(x))));
    if (h) { map[field] = h; used.add(h); }
  }
  return map;
}

const num = (v) => {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[,\s%]/g, ''));
  return Number.isFinite(n) ? Math.round(n) : null;
};

function parseDate(d, t) {
  if (!d) return null;
  const s = t ? `${d} ${t}` : d;
  let dt = new Date(s);
  if (Number.isNaN(dt.getTime())) {
    // dd/mm/yyyy or mm/dd/yyyy with optional time; assume US month-first like Buffer
    const m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})(?:[ T,]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?)?/i);
    if (!m) return null;
    let [, a, b, y, hh = '0', mm = '0', ss = '0', ap] = m;
    if (y.length === 2) y = '20' + y;
    let h = Number(hh);
    if (ap) h = (h % 12) + (/pm/i.test(ap) ? 12 : 0);
    dt = new Date(Number(y), Number(a) - 1, Number(b), h, Number(mm), Number(ss));
  }
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function platformOf(value, channel) {
  const s = `${value || ''} ${channel || ''}`.toLowerCase();
  if (s.includes('insta')) return 'instagram';
  if (s.includes('facebook') || s.includes('fb')) return 'facebook';
  if (s.includes('linkedin')) return 'linkedin';
  if (s.includes('twitter') || /\bx\b/.test(s)) return 'twitter';
  if (s.includes('threads')) return 'threads';
  if (s.includes('tiktok')) return 'tiktok';
  if (s.includes('pinterest')) return 'pinterest';
  return value ? value.toLowerCase() : 'other';
}

/** Whole-word match of a CSV channel label against an account's username or page name. */
export function channelMatches(channel, account) {
  const c = channel.toLowerCase().replace(/\b(instagram|facebook|fb|ig|page|profile)\b/g, ' ');
  const tokens = c.split(/[^\p{L}\p{N}._]+/u).filter(Boolean);
  const user = account.username?.toLowerCase();
  if (user && tokens.includes(user)) return true;
  const name = account.name?.toLowerCase().trim();
  if (!name) return false;
  const squash = (s) => s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return squash(c) === squash(name) || (` ${squash(c)} `).includes(` ${squash(name)} `);
}

/**
 * options: { mapping, defaultChannel, defaultPlatform, accountMap: {channelLabel: accountId}, futureAs: 'scheduled'|'draft' }
 */
export function importRows(rows, options) {
  const m = options.mapping || {};
  const get = (r, f) => (m[f] ? r[m[f]] : undefined);
  const accounts = db.prepare('SELECT * FROM accounts').all();
  const accountMap = options.accountMap || {};
  const insertPost = db.prepare(`INSERT INTO posts(account_id, business_id, platform, channel_label, text, link, media, post_type, status, in_queue,
    scheduled_at, published_at, permalink, source, external_id, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,0,?,?,?,'buffer',?,?,?)`);
  const insertMetrics = db.prepare(`INSERT INTO metrics(post_id, reach, impressions, likes, comments, shares, saves, clicks, engagements, raw)
    VALUES(?,?,?,?,?,?,?,?,?,?)`);
  const dupe = db.prepare("SELECT id FROM posts WHERE source = 'buffer' AND channel_label = ? AND text = ? AND COALESCE(published_at, scheduled_at) = ?");

  const result = { published: 0, scheduled: 0, drafts: 0, skipped: 0, errors: [] };
  db.exec('BEGIN');
  try {
    rows.forEach((r, i) => {
      const text = get(r, 'text') || '';
      const channel = get(r, 'channel') || options.defaultChannel || 'Buffer import';
      const platform = platformOf(get(r, 'platform') || options.defaultPlatform, channel);
      const when = parseDate(get(r, 'date'), get(r, 'time'));
      if (!when && !text) { result.skipped++; return; }
      const statusRaw = (get(r, 'status') || '').toLowerCase();
      const future = when && when.getTime() > Date.now();
      const isSent = /sent|publish|posted|success|complete/.test(statusRaw) || (!statusRaw && !future);
      const isDraft = /draft|idea/.test(statusRaw);

      const accountId = accountMap[channel] ? Number(accountMap[channel])
        : accounts.find((a) => a.platform === platform && channelMatches(channel, a))?.id ?? null;
      const account = accountId ? accounts.find((a) => a.id === accountId) : null;
      const label = account ? `${account.platform === 'facebook' ? 'Facebook' : account.platform === 'instagram' ? 'Instagram' : 'Test'}: ${account.username ? '@' + account.username : account.name}` : channel;
      const mediaUrl = get(r, 'media');
      const media = mediaUrl ? mediaUrl.split(/[\s,|]+/).filter((u) => /^https?:/.test(u)).map((url) => ({ url, type: /\.(mp4|mov|m4v)(\?|$)/i.test(url) ? 'video' : 'image', remote: true })) : [];
      const link = get(r, 'link') || null;
      const typeRaw = (get(r, 'post_type') || '').toLowerCase();
      const postType = /video|reel/.test(typeRaw) ? 'video' : /carousel|album/.test(typeRaw) ? 'carousel' : /image|photo|picture/.test(typeRaw) ? 'image' : /link/.test(typeRaw) ? 'link' : media.length ? 'image' : 'text';

      let status;
      if (isDraft) status = 'draft';
      else if (isSent && !future) status = 'published';
      else if (future && account && options.futureAs !== 'draft') status = 'scheduled';
      else status = 'draft';

      const iso = when ? when.toISOString() : null;
      if (dupe.get(label, text, iso)) { result.skipped++; return; }

      // History for channels that aren't connected can still belong to a business chosen at import time.
      const businessId = account?.business_id ?? (options.businessId ? Number(options.businessId) : null);
      const info = insertPost.run(accountId, businessId, account?.platform || platform, label, text,
        status === 'published' ? null : link, JSON.stringify(media), postType, status,
        status === 'published' ? iso : iso, status === 'published' ? iso : null,
        status === 'published' ? link : null, null, nowIso(), nowIso());
      const postId = Number(info.lastInsertRowid);

      if (status === 'published') {
        const likes = num(get(r, 'likes')), comments = num(get(r, 'comments')), shares = num(get(r, 'shares')),
          saves = num(get(r, 'saves')), clicks = num(get(r, 'clicks'));
        let eng = num(get(r, 'engagements'));
        if (eng == null) eng = (likes || 0) + (comments || 0) + (shares || 0) + (saves || 0) + (clicks || 0);
        insertMetrics.run(postId, num(get(r, 'reach')), num(get(r, 'impressions')), likes ?? 0, comments ?? 0, shares ?? 0,
          saves ?? 0, clicks ?? 0, eng, JSON.stringify({ imported: true }));
        result.published++;
      } else if (status === 'scheduled') result.scheduled++;
      else result.drafts++;
    });
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return result;
}
