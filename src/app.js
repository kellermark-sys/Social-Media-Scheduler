import express from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { db, UPLOAD_DIR, allSettings, setSetting, getSetting, log, nowIso } from './db.js';
import * as meta from './meta.js';
import * as engine from './engine.js';
import { slotsFor, setSlots, seedDefaultSlots, nextSlot } from './queue.js';
import { parseCsv, guessMapping, importRows } from './importer.js';
import { buildReport, reportCsv } from './reports.js';
import * as biz from './businesses.js';
import { encrypt, setSecretSetting, migrateSecrets } from './secrets.js';

export function createApp({ port = 3123, httpsPort = null } = {}) {
  // Facebook only accepts https redirect URLs, so the login callback goes to the HTTPS listener,
  // which then sends the browser back to the normal address.
  const redirectUri = httpsPort ? `https://localhost:${httpsPort}/auth/meta/callback` : `http://localhost:${port}/auth/meta/callback`;
  const appUrl = httpsPort ? `http://localhost:${port}` : '';
  migrateSecrets();
  const app = express();
  app.use(localOnlyGuard);
  app.use(express.json({ limit: '5mb' }));
  app.use(express.static(path.resolve('public')));
  app.use('/uploads', express.static(UPLOAD_DIR));
  app.use('/vendor/chart.js', express.static(path.resolve('node_modules/chart.js/dist')));

  const upload = multer({
    storage: multer.diskStorage({
      destination: UPLOAD_DIR,
      filename: (_req, file, cb) => cb(null, `${Date.now()}_${crypto.randomBytes(4).toString('hex')}${path.extname(file.originalname).toLowerCase()}`),
    }),
    limits: { fileSize: 1024 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => cb(null, /^(image|video)\//.test(file.mimetype)),
  });
  const csvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

  // Run inside .then() so errors thrown synchronously are caught too and returned as JSON.
  const wrap = (fn) => (req, res) => Promise.resolve().then(() => fn(req, res)).catch((e) => {
    res.status(e.status || 400).json({ error: e.message });
  });
  const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

  const publicAccount = (a) => ({
    id: a.id, platform: a.platform, external_id: a.external_id, name: a.name, username: a.username,
    avatar_url: a.avatar_url, active: !!a.active, personal: !!a.personal, label: engine.labelFor(a), business_id: a.business_id ?? null,
  });
  // Posts on personal channels are hidden from every list and count.
  const NOT_PERSONAL = '(p.account_id IS NULL OR p.account_id NOT IN (SELECT id FROM accounts WHERE personal = 1))';
  const getAccount = (id) => db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  const getPost = (id) => db.prepare(`SELECT p.*, m.reach, m.impressions, m.likes, m.comments, m.shares, m.saves, m.clicks, m.engagements
    FROM posts p LEFT JOIN metrics m ON m.post_id = p.id WHERE p.id = ?`).get(id);
  const shapePost = (p) => p && ({ ...p, media: JSON.parse(p.media || '[]'), in_queue: !!p.in_queue });

  function upsertAccount(a) {
    db.prepare(`INSERT INTO accounts(platform, external_id, name, username, avatar_url, access_token, page_id)
      VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(platform, external_id) DO UPDATE SET name=excluded.name, username=excluded.username,
        avatar_url=excluded.avatar_url, access_token=excluded.access_token, page_id=excluded.page_id`)
      .run(a.platform, a.external_id, a.name, a.username, a.avatar_url, encrypt(a.access_token), a.page_id);
    const row = db.prepare('SELECT * FROM accounts WHERE platform = ? AND external_id = ?').get(a.platform, a.external_id);
    seedDefaultSlots(row.id);
    return row;
  }

  // ---------- Status ----------
  app.get('/api/status', (_req, res) => {
    const counts = Object.fromEntries(db.prepare(`SELECT status, COUNT(*) n FROM posts p WHERE ${NOT_PERSONAL} GROUP BY status`).all().map((r) => [r.status, r.n]));
    res.json({ counts, metrics_last_run: getSetting('metrics_last_run'), now: nowIso() });
  });
  app.get('/api/log', (_req, res) => res.json(db.prepare('SELECT * FROM activity_log ORDER BY id DESC LIMIT 100').all()));

  // ---------- Settings ----------
  app.get('/api/settings', (_req, res) => {
    const s = allSettings();
    // Send only what the Settings page shows. Never the secret, and never the in-progress login code.
    const visible = ['graph_version', 'meta_app_id', 'late_window_hours', 'metrics_days', 'metrics_interval_hours', 'metrics_last_run'];
    res.json({ ...Object.fromEntries(visible.map((k) => [k, s[k]])), meta_app_secret: s.meta_app_secret ? '••••••••' : '',
      redirect_uri: redirectUri, secure_url: httpsPort ? `https://localhost:${httpsPort}` : null });
  });
  app.put('/api/settings', wrap((req, res) => {
    const allowed = ['graph_version', 'meta_app_id', 'meta_app_secret', 'late_window_hours', 'metrics_days', 'metrics_interval_hours'];
    for (const k of allowed) {
      if (!(k in req.body)) continue;
      if (k === 'meta_app_secret') {
        if (!/^•+$/.test(req.body[k])) setSecretSetting(k, String(req.body[k]).trim());
        continue;
      }
      setSetting(k, String(req.body[k]).trim());
    }
    res.json({ ok: true });
  }));

  // ---------- Accounts ----------
  app.get('/api/accounts', (_req, res) => res.json(db.prepare('SELECT * FROM accounts ORDER BY platform, name').all().map(publicAccount)));

  app.post('/api/accounts/meta-token', wrap(async (req, res) => {
    const token = (req.body.token || '').trim();
    if (!token) throw bad('Paste a Meta user access token.');
    const long = await meta.exchangeLongLived(token);
    const found = await meta.discoverAccounts(long);
    if (!found.length) throw bad('No Facebook Pages were found for this token. Make sure you granted access to your Page(s).');
    const rows = found.map(upsertAccount);
    const grouped = biz.groupDiscovered(rows);
    log('info', `Connected ${rows.length} Meta account(s), created ${grouped.created} business(es)`);
    res.json(rows.map((r) => publicAccount(getAccount(r.id))));
  }));

  app.post('/api/accounts/test', wrap((req, res) => {
    const name = (req.body.name || 'Test account').trim();
    const row = upsertAccount({ platform: 'test', external_id: crypto.randomUUID(), name, username: null, avatar_url: null, access_token: null, page_id: null });
    if (req.body.business_id) biz.assignAccount(row.id, Number(req.body.business_id));
    res.json(publicAccount(getAccount(row.id)));
  }));

  app.patch('/api/accounts/:id', wrap((req, res) => {
    const a = getAccount(req.params.id);
    if (!a) throw bad('Account not found', 404);
    if ('active' in req.body) db.prepare('UPDATE accounts SET active = ? WHERE id = ?').run(req.body.active ? 1 : 0, a.id);
    let unscheduled = 0;
    if ('personal' in req.body) {
      ({ unscheduled } = biz.setPersonal(a.id, !!req.body.personal));
      log('info', req.body.personal
        ? `Marked ${engine.labelFor(a)} as personal${unscheduled ? `; ${unscheduled} scheduled post(s) moved to drafts` : ''}`
        : `${engine.labelFor(a)} is no longer personal`);
    }
    if ('business_id' in req.body) biz.assignAccount(a.id, req.body.business_id ? Number(req.body.business_id) : null);
    res.json({ ...publicAccount(getAccount(a.id)), unscheduled });
  }));

  // ---------- Businesses & design kits ----------
  app.get('/api/businesses', (_req, res) => res.json(biz.listBusinesses()));
  app.post('/api/businesses', wrap((req, res) => res.json(biz.shapeBusiness(biz.createBusiness(req.body.name)))));
  app.get('/api/businesses/:id', wrap((req, res) => {
    const b = biz.getBusiness(req.params.id);
    if (!b) throw bad('Business not found', 404);
    res.json(biz.shapeBusiness(b));
  }));
  app.put('/api/businesses/:id', wrap((req, res) => res.json(biz.shapeBusiness(biz.updateBusiness(Number(req.params.id), req.body)))));
  app.delete('/api/businesses/:id', wrap((req, res) => {
    if (!biz.getBusiness(req.params.id)) throw bad('Business not found', 404);
    biz.deleteBusiness(Number(req.params.id));
    res.json({ ok: true });
  }));
  app.post('/api/businesses/:id/assets', upload.array('files', 25), wrap((req, res) => {
    if (!req.files?.length) throw bad('Choose images or videos to add.');
    res.json(biz.addAssets(Number(req.params.id), req.files));
  }));
  app.delete('/api/businesses/:id/assets/:assetId', wrap((req, res) => {
    biz.deleteAsset(Number(req.params.id), Number(req.params.assetId));
    res.json({ ok: true });
  }));

  app.delete('/api/accounts/:id', wrap((req, res) => {
    db.prepare("DELETE FROM posts WHERE account_id = ? AND status IN ('scheduled','draft','failed')").run(req.params.id);
    db.prepare('DELETE FROM accounts WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  }));

  app.get('/api/accounts/:id/slots', (req, res) => res.json(slotsFor(req.params.id)));
  app.put('/api/accounts/:id/slots', wrap((req, res) => {
    if (!getAccount(req.params.id)) throw bad('Account not found', 404);
    setSlots(req.params.id, req.body.slots || []);
    res.json(slotsFor(req.params.id));
  }));

  // OAuth (Facebook Login). Localhost redirects work while the Meta app is in development mode.
  app.get('/auth/meta/start', (req, res) => {
    const id = getSetting('meta_app_id');
    if (!id || !getSetting('meta_app_secret')) return res.redirect('/#/settings?error=Add+your+Meta+App+ID+and+App+Secret+first');
    const state = crypto.randomBytes(12).toString('hex');
    setSetting('oauth_state', state);
    const u = new URL(`https://www.facebook.com/${getSetting('graph_version')}/dialog/oauth`);
    u.searchParams.set('client_id', id);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('scope', meta.META_SCOPES.join(','));
    u.searchParams.set('state', state);
    res.redirect(u.toString());
  });
  app.get('/auth/meta/callback', async (req, res) => {
    try {
      if (req.query.error) throw new Error(req.query.error_description || req.query.error);
      if (!req.query.state || req.query.state !== getSetting('oauth_state')) throw new Error('Login state mismatch; please try again.');
      setSetting('oauth_state', '');
      const short = await meta.codeToToken(req.query.code, redirectUri);
      const found = await meta.discoverAccounts(await meta.exchangeLongLived(short));
      biz.groupDiscovered(found.map(upsertAccount));
      log('info', `Connected ${found.length} Meta account(s) via login`);
      res.redirect(`${appUrl}/#/accounts?connected=${found.length}`);
    } catch (e) {
      log('error', `Meta login: ${e.message}`);
      res.redirect(`${appUrl}/#/accounts?error=${encodeURIComponent(e.message)}`);
    }
  });

  // ---------- Media ----------
  app.post('/api/media', upload.array('files', 10), (req, res) => {
    res.json((req.files || []).map((f) => ({
      file: f.filename, type: f.mimetype.startsWith('video/') ? 'video' : 'image', name: f.originalname, size: f.size,
    })));
  });

  // ---------- Posts ----------
  app.get('/api/posts', (req, res) => {
    const where = [NOT_PERSONAL], args = [];
    if (req.query.status) {
      const list = String(req.query.status).split(',');
      where.push(`p.status IN (${list.map(() => '?').join(',')})`); args.push(...list);
    }
    if (req.query.account) { where.push('p.account_id = ?'); args.push(req.query.account); }
    if (req.query.business) { where.push('p.business_id = ?'); args.push(req.query.business); }
    if (req.query.from) { where.push('COALESCE(p.published_at, p.scheduled_at) >= ?'); args.push(req.query.from); }
    if (req.query.to) { where.push('COALESCE(p.published_at, p.scheduled_at) < ?'); args.push(req.query.to); }
    if (req.query.q) { where.push('p.text LIKE ?'); args.push(`%${req.query.q}%`); }
    const order = req.query.status === 'published' ? 'p.published_at DESC' : "COALESCE(p.scheduled_at, p.updated_at) ASC";
    const limit = Math.min(Number(req.query.limit) || 500, 5000);
    const rows = db.prepare(`SELECT p.*, m.reach, m.impressions, m.likes, m.comments, m.shares, m.saves, m.clicks, m.engagements
      FROM posts p LEFT JOIN metrics m ON m.post_id = p.id WHERE ${where.join(' AND ')}
      ORDER BY ${order} LIMIT ${limit}`).all(...args);
    res.json(rows.map(shapePost));
  });

  app.get('/api/posts/:id', (req, res) => {
    const p = getPost(req.params.id);
    if (!p) return res.status(404).json({ error: 'Not found' });
    res.json(shapePost(p));
  });

  function cleanMedia(media) {
    if (!Array.isArray(media)) return [];
    return media.slice(0, 10).map((m) => (m.remote ? { url: String(m.url), type: m.type === 'video' ? 'video' : 'image', remote: true }
      : { file: path.basename(String(m.file)), type: m.type === 'video' ? 'video' : 'image' }))
      .filter((m) => m.remote || fs.existsSync(path.join(UPLOAD_DIR, m.file)));
  }

  /** Resolve the requested timing into {status, scheduled_at, in_queue} for one account. */
  function timing(body, accountId, takenInBatch) {
    const mode = body.mode || 'schedule';
    if (mode === 'draft') return { status: 'draft', scheduled_at: body.scheduled_at || null, in_queue: 0 };
    if (mode === 'now') return { status: 'scheduled', scheduled_at: nowIso(), in_queue: 0, now: true };
    if (mode === 'queue') {
      const when = nextSlot(accountId, new Date(), takenInBatch);
      if (!when) throw bad('This account has no posting schedule. Add time slots under Accounts, or pick a custom time.');
      return { status: 'scheduled', scheduled_at: when.toISOString(), in_queue: 1 };
    }
    const when = new Date(body.scheduled_at);
    if (Number.isNaN(when.getTime())) throw bad('Pick a date and time to schedule this post.');
    if (when.getTime() < Date.now() - 60_000) throw bad('That time is in the past.');
    return { status: 'scheduled', scheduled_at: when.toISOString(), in_queue: 0 };
  }

  app.post('/api/posts', wrap(async (req, res) => {
    const b = req.body;
    const ids = (b.account_ids || []).map(Number);
    if (!ids.length) throw bad('Select at least one account.');
    const media = cleanMedia(b.media);
    const text = String(b.text || '');
    const link = b.link ? String(b.link).trim() : null;
    if (!text.trim() && !media.length && !link) throw bad('Write something or add media.');
    const groupId = crypto.randomUUID();
    const created = [];
    const plans = [];
    for (const id of ids) {
      const a = getAccount(id);
      if (!a) throw bad(`Account ${id} not found`);
      if (a.personal) throw bad(`${engine.labelFor(a)} is marked personal, so posts can't be scheduled there.`);
      const draft = { text, link, media: JSON.stringify(media) };
      const t = timing(b, id, []);
      if (t.status !== 'draft') {
        const problems = engine.validateForAccount(a, draft);
        if (problems.length) throw bad(`${engine.labelFor(a)}: ${problems.join(' ')}`);
      }
      plans.push({ a, t, draft });
    }
    db.exec('BEGIN');
    try {
      for (const { a, t, draft } of plans) {
        const info = db.prepare(`INSERT INTO posts(group_id, account_id, business_id, platform, channel_label, text, link, media, post_type, status, in_queue, scheduled_at, tags)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(groupId, a.id, a.business_id ?? null, a.platform, engine.labelFor(a), text, link, draft.media,
          engine.postTypeOf(draft), t.status, t.in_queue, t.scheduled_at, b.tags || null);
        created.push({ id: Number(info.lastInsertRowid), now: t.now });
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    for (const c of created) if (c.now) await engine.publishPost(c.id);
    res.json(created.map((c) => shapePost(getPost(c.id))));
  }));

  app.put('/api/posts/:id', wrap(async (req, res) => {
    const p = getPost(req.params.id);
    if (!p) throw bad('Not found', 404);
    if (['published', 'publishing'].includes(p.status)) throw bad('Published posts cannot be edited here.');
    const b = req.body;
    const accountId = b.account_id ? Number(b.account_id) : p.account_id;
    const a = getAccount(accountId);
    if (!a) throw bad('Pick an account for this post.');
    if (a.personal) throw bad(`${engine.labelFor(a)} is marked personal, so posts can't be scheduled there.`);
    const media = 'media' in b ? cleanMedia(b.media) : JSON.parse(p.media);
    const draft = { text: 'text' in b ? String(b.text) : p.text, link: 'link' in b ? (b.link || null) : p.link, media: JSON.stringify(media) };
    const t = b.mode ? timing(b, accountId, []) : { status: p.status === 'failed' ? 'failed' : p.status, scheduled_at: p.scheduled_at, in_queue: p.in_queue };
    if (t.status !== 'draft') {
      const problems = engine.validateForAccount(a, draft);
      if (problems.length) throw bad(problems.join(' '));
    }
    db.prepare(`UPDATE posts SET account_id=?, business_id=?, platform=?, channel_label=?, text=?, link=?, media=?, post_type=?, status=?, in_queue=?,
      scheduled_at=?, error=NULL, tags=COALESCE(?, tags), updated_at=? WHERE id=?`)
      .run(a.id, a.business_id ?? null, a.platform, engine.labelFor(a), draft.text, draft.link, draft.media, engine.postTypeOf(draft), t.status,
        t.in_queue ? 1 : 0, t.scheduled_at, b.tags ?? null, nowIso(), p.id);
    if (t.now) await engine.publishPost(p.id);
    res.json(shapePost(getPost(p.id)));
  }));

  app.post('/api/posts/:id/publish', wrap(async (req, res) => {
    const p = getPost(req.params.id);
    if (!p) throw bad('Not found', 404);
    if (!p.account_id) throw bad('Assign an account to this post first.');
    if (p.status === 'published') throw bad('Already published.');
    await engine.publishPost(p.id);
    res.json(shapePost(getPost(p.id)));
  }));

  app.post('/api/posts/:id/duplicate', wrap((req, res) => {
    const p = getPost(req.params.id);
    if (!p) throw bad('Not found', 404);
    const owner = p.account_id ? getAccount(p.account_id) : null;
    const info = db.prepare(`INSERT INTO posts(account_id, business_id, platform, channel_label, text, link, media, post_type, status)
      VALUES(?,?,?,?,?,?,?,?,'draft')`).run(p.account_id, owner ? owner.business_id ?? null : p.business_id, p.platform, p.channel_label, p.text, p.link, p.media, p.post_type);
    res.json(shapePost(getPost(Number(info.lastInsertRowid))));
  }));

  app.delete('/api/posts/:id', wrap((req, res) => {
    const p = getPost(req.params.id);
    if (!p) throw bad('Not found', 404);
    if (p.status === 'publishing') throw bad('This post is publishing right now.');
    db.prepare('DELETE FROM posts WHERE id = ?').run(p.id);
    res.json({ ok: true });
  }));

  /** Re-pack queued posts for an account into its slots (e.g. after changing the schedule). */
  app.post('/api/accounts/:id/reshuffle', wrap((req, res) => {
    const posts = db.prepare("SELECT id FROM posts WHERE account_id = ? AND status = 'scheduled' AND in_queue = 1 ORDER BY scheduled_at").all(req.params.id);
    db.prepare("UPDATE posts SET scheduled_at = '9999-12-31T00:00:00.000Z' WHERE account_id = ? AND status = 'scheduled' AND in_queue = 1").run(req.params.id);
    const taken = [];
    for (const p of posts) {
      const when = nextSlot(Number(req.params.id), new Date(), taken);
      if (!when) throw bad('No posting schedule for this account.');
      taken.push(when);
      db.prepare('UPDATE posts SET scheduled_at = ?, updated_at = ? WHERE id = ?').run(when.toISOString(), nowIso(), p.id);
    }
    res.json({ moved: posts.length });
  }));

  // ---------- Metrics / sync ----------
  app.post('/api/metrics/refresh', wrap(async (_req, res) => res.json(await engine.refreshMetrics())));
  app.post('/api/sync-history', wrap(async (req, res) => {
    const r = await engine.syncHistory({ days: req.body?.days });
    const m = await engine.refreshMetrics({ days: req.body?.days });
    res.json({ ...r, metrics: m });
  }));

  // ---------- Reports ----------
  app.get('/api/reports', (req, res) => res.json(buildReport(req.query)));
  app.get('/api/reports/export.csv', (req, res) => {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="social-report.csv"');
    res.send(reportCsv(req.query));
  });

  // ---------- Import ----------
  app.post('/api/import/preview', csvUpload.single('file'), wrap((req, res) => {
    if (!req.file) throw bad('Choose a CSV file.');
    const { headers, rows } = parseCsv(req.file.buffer.toString('utf8'));
    if (!headers.length) throw bad('That file has no header row.');
    const token = crypto.randomUUID();
    pendingImports.set(token, rows);
    setTimeout(() => pendingImports.delete(token), 30 * 60_000).unref();
    const mapping = guessMapping(headers);
    const channels = mapping.channel ? [...new Set(rows.map((r) => r[mapping.channel]).filter(Boolean))] : [];
    res.json({ token, headers, mapping, total: rows.length, sample: rows.slice(0, 5), channels });
  }));
  app.post('/api/import/commit', wrap((req, res) => {
    const rows = pendingImports.get(req.body.token);
    if (!rows) throw bad('Upload the file again (the preview expired).');
    const result = importRows(rows, req.body);
    pendingImports.delete(req.body.token);
    log('info', `Buffer import: ${JSON.stringify(result)}`);
    res.json(result);
  }));

  return app;
}

const pendingImports = new Map();

// ---------- Protection from other websites ----------
// The app runs on your computer, but any web page you visit could try to talk to it.
//  1. Host check: only answer requests addressed to localhost. This defeats "DNS rebinding",
//     where an attacker's domain is made to point at 127.0.0.1 so their page can read the app.
//  2. Origin check: anything that changes data (POST/PUT/PATCH/DELETE) must come from the app's
//     own pages. Browsers always label cross-site requests, so another site can't, e.g.,
//     make a queued post publish early.
//  3. No framing: other sites can't load the app invisibly and trick you into clicking.
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function hostOf(value, withScheme) {
  try { return withScheme ? new URL(value) : new URL(`http://${value}`); } catch { return null; }
}

export function localOnlyGuard(req, res, next) {
  const host = hostOf(req.headers.host || '');
  if (!host || !LOCAL_HOSTNAMES.has(host.hostname)) {
    return res.status(403).type('text/plain').send('Blocked: this app only answers on localhost.');
  }
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');

  if (!SAFE_METHODS.has(req.method)) {
    const origin = req.headers.origin;
    const fetchSite = req.headers['sec-fetch-site'];
    const fromOtherOrigin = origin != null && hostOf(origin, true)?.host !== host.host;
    const fromOtherSite = fetchSite != null && fetchSite !== 'same-origin' && fetchSite !== 'none';
    if (fromOtherOrigin || fromOtherSite) {
      return res.status(403).json({ error: 'Blocked: this request came from another website.' });
    }
  }
  next();
}
