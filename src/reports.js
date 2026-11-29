import { db } from './db.js';

const FIELDS = ['reach', 'impressions', 'likes', 'comments', 'shares', 'saves', 'clicks', 'engagements'];
const localDate = (d) => new Date(d).toLocaleDateString('en-CA'); // YYYY-MM-DD in local time
// Personal channels are left out of every report.
const NOT_PERSONAL = '(p.account_id IS NULL OR p.account_id NOT IN (SELECT id FROM accounts WHERE personal = 1))';

function range(q) {
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * 86400_000);
  return { from, to };
}

function fetchPosts(q, from, to) {
  const where = ["p.status = 'published'", 'p.published_at >= ?', 'p.published_at < ?', NOT_PERSONAL];
  const args = [from.toISOString(), to.toISOString()];
  if (q.account) {
    const ids = String(q.account).split(',').filter(Boolean);
    where.push(`p.account_id IN (${ids.map(() => '?').join(',')})`); args.push(...ids);
  }
  if (q.platform) { where.push('p.platform = ?'); args.push(q.platform); }
  if (q.channel) { where.push('p.channel_label = ?'); args.push(q.channel); }
  if (q.business) { where.push('p.business_id = ?'); args.push(q.business); }
  return db.prepare(`SELECT p.id, p.account_id, p.business_id, b.name AS business_name, p.platform, p.channel_label, p.text, p.post_type, p.published_at, p.permalink, p.media, p.source,
      m.reach, m.impressions, m.likes, m.comments, m.shares, m.saves, m.clicks, m.engagements
    FROM posts p LEFT JOIN metrics m ON m.post_id = p.id LEFT JOIN businesses b ON b.id = p.business_id
    WHERE ${where.join(' AND ')} ORDER BY p.published_at`).all(...args);
}

export function summarize(posts) {
  const t = { posts: posts.length };
  for (const f of FIELDS) t[f] = posts.reduce((s, p) => s + (p[f] || 0), 0);
  const withReach = posts.filter((p) => p.reach);
  const reachSum = withReach.reduce((s, p) => s + p.reach, 0);
  const engOnReach = withReach.reduce((s, p) => s + (p.engagements || 0), 0);
  t.engagement_rate = reachSum ? engOnReach / reachSum : null;
  t.avg_engagements = posts.length ? t.engagements / posts.length : 0;
  t.avg_reach = withReach.length ? reachSum / withReach.length : null;
  return t;
}

function groupBy(posts, key) {
  const m = new Map();
  for (const p of posts) {
    const k = key(p);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(p);
  }
  return [...m.entries()].map(([k, list]) => ({ key: k, ...summarize(list) })).sort((a, b) => b.engagements - a.engagements);
}

export function buildReport(q = {}) {
  const { from, to } = range(q);
  const posts = fetchPosts(q, from, to);
  const span = to.getTime() - from.getTime();
  const prev = fetchPosts(q, new Date(from.getTime() - span), from);

  // Daily series with zero-filled days
  const daily = [];
  const byDay = new Map();
  for (const p of posts) {
    const d = localDate(p.published_at);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(p);
  }
  for (let d = new Date(from.getFullYear(), from.getMonth(), from.getDate()); d < to; d.setDate(d.getDate() + 1)) {
    const k = localDate(d);
    const s = summarize(byDay.get(k) || []);
    daily.push({ date: k, posts: s.posts, reach: s.reach, impressions: s.impressions, engagements: s.engagements });
  }

  // Best time to post: average engagements by weekday x hour (local time)
  const heat = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ n: 0, eng: 0 })));
  for (const p of posts) {
    const d = new Date(p.published_at);
    const c = heat[d.getDay()][d.getHours()];
    c.n++; c.eng += p.engagements || 0;
  }
  const heatmap = heat.map((row) => row.map((c) => ({ posts: c.n, avg_engagements: c.n ? c.eng / c.n : null })));

  // Follower growth
  let accIds = q.account ? String(q.account).split(',').filter(Boolean) : null;
  if (q.business && !accIds) {
    accIds = db.prepare('SELECT id FROM accounts WHERE business_id = ?').all(q.business).map((r) => String(r.id));
  }
  const snaps = db.prepare(`SELECT s.account_id, s.date, s.followers, a.platform, a.name, a.username FROM follower_snapshots s
    JOIN accounts a ON a.id = s.account_id WHERE s.date >= ? AND s.date <= ? AND a.personal = 0 ORDER BY s.date`)
    .all(localDate(from), localDate(to))
    .filter((s) => (!accIds || accIds.includes(String(s.account_id))) && (!q.platform || s.platform === q.platform));
  const followers = Object.values(snaps.reduce((acc, s) => {
    acc[s.account_id] ??= { account_id: s.account_id, label: `${s.platform}: ${s.username ? '@' + s.username : s.name}`, series: [] };
    acc[s.account_id].series.push({ date: s.date, followers: s.followers });
    return acc;
  }, {})).map((f) => ({ ...f, start: f.series[0]?.followers, end: f.series.at(-1)?.followers, change: (f.series.at(-1)?.followers ?? 0) - (f.series[0]?.followers ?? 0) }));

  const top = [...posts].sort((a, b) => (b.engagements || 0) - (a.engagements || 0)).slice(0, 25)
    .map((p) => ({ ...p, media: JSON.parse(p.media || '[]'), engagement_rate: p.reach ? (p.engagements || 0) / p.reach : null }));

  return {
    from: from.toISOString(), to: to.toISOString(),
    totals: summarize(posts),
    previous: summarize(prev),
    daily,
    by_business: groupBy(posts, (p) => p.business_name || 'No business'),
    by_channel: groupBy(posts, (p) => p.channel_label || 'Unknown'),
    by_type: groupBy(posts, (p) => p.post_type || 'other'),
    heatmap,
    followers,
    top_posts: top,
    channels: db.prepare(`SELECT DISTINCT channel_label FROM posts p WHERE status = 'published' AND channel_label IS NOT NULL AND ${NOT_PERSONAL} ORDER BY 1`).all().map((r) => r.channel_label),
  };
}

const csvCell = (v) => {
  if (v == null) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function reportCsv(q = {}) {
  const { from, to } = range(q);
  const posts = fetchPosts(q, from, to);
  const head = ['published_at', 'business', 'channel', 'platform', 'type', 'text', 'permalink', ...FIELDS, 'engagement_rate', 'source'];
  const lines = [head.join(',')];
  for (const p of posts) {
    lines.push([p.published_at, p.business_name, p.channel_label, p.platform, p.post_type, p.text, p.permalink,
      ...FIELDS.map((f) => p[f]), p.reach ? ((p.engagements || 0) / p.reach).toFixed(4) : '', p.source].map(csvCell).join(','));
  }
  return lines.join('\r\n');
}
