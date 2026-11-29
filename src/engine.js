// Background work: publish due posts, refresh metrics, snapshot followers, sync history.
import { db, getSetting, log, nowIso } from './db.js';
import * as meta from './meta.js';
import { withToken } from './secrets.js';

// Accounts are loaded with their access token decrypted, only here where Meta is called.
const getAccount = (id) => withToken(db.prepare('SELECT * FROM accounts WHERE id = ?').get(id));

export function postTypeOf(post) {
  const media = JSON.parse(post.media || '[]');
  if (media.length > 1) return 'carousel';
  if (media.length === 1) return media[0].type === 'video' ? 'video' : 'image';
  return post.link ? 'link' : 'text';
}

export function validateForAccount(account, post) {
  const media = JSON.parse(post.media || '[]');
  const problems = [];
  if (account.platform === 'instagram') {
    if (!media.length) problems.push('Instagram needs at least one image or video.');
    if (media.length > 10) problems.push('Instagram allows at most 10 items in a carousel.');
    if ((post.text || '').length > 2200) problems.push('Instagram captions are limited to 2,200 characters.');
    if (((post.text || '').match(/#[\p{L}\p{N}_]+/gu) || []).length > 30) problems.push('Instagram allows at most 30 hashtags.');
  }
  if (account.platform === 'facebook') {
    if (!post.text && !media.length && !post.link) problems.push('Facebook posts need text, a link or media.');
    if (media.length > 1 && media.some((m) => m.type === 'video')) problems.push('Facebook multi-media posts support photos only.');
    if ((post.text || '').length > 63206) problems.push('Facebook posts are limited to 63,206 characters.');
  }
  return problems;
}

async function publishOne(post) {
  const account = getAccount(post.account_id);
  if (!account) throw new Error('The account for this post was removed.');
  if (!account.active) throw new Error('The account for this post is paused.');
  const problems = validateForAccount(account, post);
  if (problems.length) throw new Error(problems.join(' '));
  if (account.platform === 'facebook') return meta.publishFacebook(account, post);
  if (account.platform === 'instagram') return meta.publishInstagram(account, post);
  if (account.platform === 'test') return { external_id: `test_${post.id}_${Date.now()}`, permalink: null };
  throw new Error(`Unsupported platform ${account.platform}`);
}

export async function publishPost(postId) {
  const claimed = db.prepare(
    `UPDATE posts SET status = 'publishing', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status IN ('scheduled','failed','draft')
      AND (account_id IS NULL OR account_id NOT IN (SELECT id FROM accounts WHERE personal = 1))`, // never post to a personal channel
  ).run(nowIso(), postId);
  if (!claimed.changes) return;
  const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(postId);
  try {
    const r = await publishOne(post);
    db.prepare("UPDATE posts SET status = 'published', published_at = ?, external_id = ?, permalink = ?, error = NULL, updated_at = ? WHERE id = ?")
      .run(nowIso(), r.external_id, r.permalink, nowIso(), postId);
    log('info', `Published post #${postId} to ${post.channel_label}`);
  } catch (e) {
    db.prepare("UPDATE posts SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").run(e.message, nowIso(), postId);
    log('error', `Post #${postId} to ${post.channel_label} failed: ${e.message}`);
  }
}

let ticking = false;
export async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const lateMs = Number(getSetting('late_window_hours') || 12) * 3600_000;
    const due = db.prepare("SELECT id, scheduled_at FROM posts WHERE status = 'scheduled' AND scheduled_at <= ? ORDER BY scheduled_at").all(nowIso());
    for (const p of due) {
      if (Date.now() - new Date(p.scheduled_at).getTime() > lateMs) {
        db.prepare("UPDATE posts SET status = 'failed', error = ?, updated_at = ? WHERE id = ?")
          .run('Missed: the app was not running at the scheduled time. Reschedule or click Retry to post now.', nowIso(), p.id);
        log('warn', `Post #${p.id} missed its time slot`);
        continue;
      }
      await publishPost(p.id);
    }
  } finally {
    ticking = false;
  }
}

/** Posts left in "publishing" by a crash may or may not have gone out; let the user decide. */
export function recoverInterrupted() {
  db.prepare("UPDATE posts SET status = 'failed', error = 'Interrupted while publishing (app closed). Check the platform before retrying.' WHERE status = 'publishing'").run();
}

// ---------- Metrics ----------

function saveMetrics(postId, m) {
  db.prepare(`INSERT INTO metrics(post_id, reach, impressions, likes, comments, shares, saves, clicks, engagements, raw, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(post_id) DO UPDATE SET reach=excluded.reach, impressions=excluded.impressions, likes=excluded.likes,
      comments=excluded.comments, shares=excluded.shares, saves=excluded.saves, clicks=excluded.clicks,
      engagements=excluded.engagements, raw=excluded.raw, updated_at=excluded.updated_at`)
    .run(postId, m.reach ?? null, m.impressions ?? null, m.likes ?? 0, m.comments ?? 0, m.shares ?? 0, m.saves ?? 0,
      m.clicks ?? 0, m.engagements ?? 0, JSON.stringify(m.raw || {}), nowIso());
  if (m.permalink) db.prepare('UPDATE posts SET permalink = COALESCE(permalink, ?) WHERE id = ?').run(m.permalink, postId);
}

function testMetrics(post) {
  // Deterministic fake numbers so the simulated account has something to report on.
  let h = 0;
  for (const c of String(post.id) + post.text) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const reach = 200 + (h % 1800);
  const likes = Math.round(reach * (0.02 + (h % 7) / 100));
  const comments = Math.round(likes / 6);
  const shares = Math.round(likes / 9);
  const saves = Math.round(likes / 5);
  const clicks = Math.round(reach * 0.01);
  return { reach, impressions: Math.round(reach * 1.4), likes, comments, shares, saves, clicks, engagements: likes + comments + shares + saves + clicks };
}

export async function refreshMetrics({ days } = {}) {
  const since = new Date(Date.now() - Number(days || getSetting('metrics_days') || 90) * 86400_000).toISOString();
  const posts = db.prepare(`SELECT p.*, a.platform AS a_platform FROM posts p JOIN accounts a ON a.id = p.account_id
    WHERE p.status = 'published' AND p.external_id IS NOT NULL AND p.published_at >= ? AND a.active = 1 AND a.personal = 0`).all(since);
  let ok = 0, failed = 0;
  for (const p of posts) {
    try {
      const account = getAccount(p.account_id);
      let m;
      if (account.platform === 'facebook') m = await meta.facebookPostMetrics(account, p.external_id);
      else if (account.platform === 'instagram') m = await meta.instagramPostMetrics(account, p.external_id);
      else m = testMetrics(p);
      saveMetrics(p.id, m);
      ok++;
    } catch (e) {
      failed++;
      if (failed <= 3) log('warn', `Metrics for post #${p.id}: ${e.message}`);
    }
  }
  await snapshotFollowers();
  setLast('metrics_last_run');
  log('info', `Metrics refreshed for ${ok} posts${failed ? `, ${failed} failed` : ''}`);
  return { ok, failed };
}

export async function snapshotFollowers() {
  const today = new Date().toLocaleDateString('en-CA');
  for (const a of db.prepare('SELECT * FROM accounts WHERE active = 1 AND personal = 0').all()) {
    try {
      let n;
      if (a.platform === 'test') {
        const prev = db.prepare('SELECT followers FROM follower_snapshots WHERE account_id = ? ORDER BY date DESC LIMIT 1').get(a.id);
        n = (prev?.followers ?? 1000) + Math.floor(Math.random() * 12);
      } else n = await meta.followerCount(withToken(a));
      if (n != null) {
        db.prepare('INSERT INTO follower_snapshots(account_id, date, followers) VALUES(?,?,?) ON CONFLICT(account_id, date) DO UPDATE SET followers = excluded.followers')
          .run(a.id, today, n);
      }
    } catch (e) {
      log('warn', `Follower count for ${a.name}: ${e.message}`);
    }
  }
}

/** Pull posts published outside this app (e.g. directly or via Buffer) so reports are complete. */
export async function syncHistory({ days } = {}) {
  const since = new Date(Date.now() - Number(days || getSetting('metrics_days') || 90) * 86400_000).toISOString();
  let added = 0;
  for (const a of db.prepare("SELECT * FROM accounts WHERE active = 1 AND personal = 0 AND platform IN ('facebook','instagram')").all()) {
    try {
      for await (const p of meta.recentPosts(withToken(a), since)) {
        const exists = db.prepare('SELECT id FROM posts WHERE platform = ? AND external_id = ?').get(a.platform, p.id);
        if (exists) continue;
        const type = a.platform === 'instagram'
          ? ({ CAROUSEL_ALBUM: 'carousel', VIDEO: 'video', IMAGE: 'image' }[p.media_type] || 'image')
          : (p.attachments?.data?.[0]?.media_type === 'video' ? 'video' : p.attachments?.data?.[0]?.media_type === 'photo' ? 'image' : p.attachments?.data?.[0]?.media_type === 'album' ? 'carousel' : p.attachments?.data?.[0]?.media_type === 'link' ? 'link' : 'text');
        const media = p.media_url || p.thumbnail_url ? [{ url: p.thumbnail_url || p.media_url, type: p.media_type === 'VIDEO' ? 'video' : 'image', remote: true }] : [];
        db.prepare(`INSERT INTO posts(account_id, business_id, platform, channel_label, text, media, post_type, status, published_at, scheduled_at, external_id, permalink, source)
          VALUES(?,?,?,?,?,?,?, 'published', ?, ?, ?, ?, 'synced')`)
          .run(a.id, a.business_id ?? null, a.platform, labelFor(a), p.message || p.caption || '', JSON.stringify(media), type,
            new Date(p.created_time || p.timestamp).toISOString(), new Date(p.created_time || p.timestamp).toISOString(), p.id, p.permalink_url || p.permalink || null);
        added++;
      }
    } catch (e) {
      log('warn', `History sync for ${a.name}: ${e.message}`);
    }
  }
  log('info', `History sync added ${added} posts`);
  return { added };
}

export const labelFor = (a) => `${a.platform === 'facebook' ? 'Facebook' : a.platform === 'instagram' ? 'Instagram' : 'Test'}: ${a.username ? '@' + a.username : a.name}`;

function setLast(key) {
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, nowIso());
}

let started = false;
export function start() {
  if (started) return;
  started = true;
  recoverInterrupted();
  setInterval(() => tick().catch((e) => log('error', `Scheduler: ${e.message}`)), 20_000);
  setTimeout(() => tick().catch(() => {}), 2000);
  const maybeMetrics = () => {
    const last = getSetting('metrics_last_run');
    const every = Number(getSetting('metrics_interval_hours') || 6) * 3600_000;
    if (!last || Date.now() - new Date(last).getTime() > every) {
      refreshMetrics().catch((e) => log('error', `Metrics: ${e.message}`));
    }
  };
  setInterval(maybeMetrics, 10 * 60_000);
  setTimeout(maybeMetrics, 15_000);
}
