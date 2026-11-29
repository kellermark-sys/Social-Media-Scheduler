// Businesses sit above channels: each has at most one Facebook Page and one Instagram
// account, plus a lean design kit (voice notes, caption footer, hashtag groups, asset library).
import fs from 'node:fs';
import path from 'node:path';
import { db, UPLOAD_DIR } from './db.js';

const PLATFORM_NAME = { facebook: 'Facebook Page', instagram: 'Instagram account', test: 'test channel' };

export class BusinessError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function getBusiness(id) {
  return db.prepare('SELECT * FROM businesses WHERE id = ?').get(id);
}

export function shapeBusiness(b) {
  if (!b) return b;
  return {
    id: b.id,
    name: b.name,
    voice: b.voice,
    footer: b.footer,
    hashtag_groups: JSON.parse(b.hashtag_groups || '[]'),
    created_at: b.created_at,
    channel_ids: db.prepare('SELECT id FROM accounts WHERE business_id = ? ORDER BY platform').all(b.id).map((r) => r.id),
    assets: db.prepare('SELECT id, file, type, name, created_at FROM business_assets WHERE business_id = ? ORDER BY id DESC').all(b.id).map((a) => ({ ...a })),
  };
}

export function listBusinesses() {
  return db.prepare('SELECT * FROM businesses ORDER BY name COLLATE NOCASE').all().map(shapeBusiness);
}

export function createBusiness(name) {
  name = String(name || '').trim();
  if (!name) throw new BusinessError('Give the business a name.');
  const id = Number(db.prepare('INSERT INTO businesses(name) VALUES(?)').run(name).lastInsertRowid);
  return getBusiness(id);
}

function cleanGroups(groups) {
  if (!Array.isArray(groups)) throw new BusinessError('Hashtag groups must be a list.');
  return groups
    .map((g) => ({
      name: String(g?.name || '').trim().slice(0, 60),
      // Normalise to "#tag #tag": accept spaces, commas or newlines, with or without #.
      tags: [...new Set(String(g?.tags || '').split(/[\s,]+/).map((t) => t.replace(/^#+/, '')).filter(Boolean))].map((t) => `#${t}`).join(' '),
    }))
    .filter((g) => g.name && g.tags);
}

export function updateBusiness(id, body) {
  const b = getBusiness(id);
  if (!b) throw new BusinessError('Business not found', 404);
  const name = 'name' in body ? String(body.name || '').trim() : b.name;
  if (!name) throw new BusinessError('Give the business a name.');
  const voice = 'voice' in body ? String(body.voice || '').slice(0, 5000) : b.voice;
  const footer = 'footer' in body ? String(body.footer || '').slice(0, 2000) : b.footer;
  const groups = 'hashtag_groups' in body ? JSON.stringify(cleanGroups(body.hashtag_groups)) : b.hashtag_groups;
  db.prepare('UPDATE businesses SET name = ?, voice = ?, footer = ?, hashtag_groups = ? WHERE id = ?').run(name, voice, footer, groups, id);
  return getBusiness(id);
}

/** Deleting a business keeps its channels and posts; they just become unassigned. */
export function deleteBusiness(id) {
  const assets = db.prepare('SELECT * FROM business_assets WHERE business_id = ?').all(id);
  db.prepare('DELETE FROM businesses WHERE id = ?').run(id);
  for (const a of assets) removeAssetFile(a.file);
}

/** Put a channel in a business (or null to unassign), enforcing one channel per network. */
export function assignAccount(accountId, businessId) {
  const a = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!a) throw new BusinessError('Channel not found', 404);
  if (businessId != null) {
    if (a.personal) throw new BusinessError(`${a.name} is marked personal. Unhide it before adding it to a business.`);
    const b = getBusiness(businessId);
    if (!b) throw new BusinessError('Business not found', 404);
    const clash = db.prepare('SELECT * FROM accounts WHERE business_id = ? AND platform = ? AND id != ?').get(businessId, a.platform, a.id);
    if (clash) throw new BusinessError(`${b.name} already has a ${PLATFORM_NAME[a.platform] || a.platform} (${clash.name}). Remove it from the business first.`);
  }
  db.prepare('UPDATE accounts SET business_id = ? WHERE id = ?').run(businessId ?? null, a.id);
  // Pending posts always move with the channel. Published history moves only if it had no business yet
  // (e.g. posted before businesses were set up); history already credited to another business stays there.
  db.prepare("UPDATE posts SET business_id = ? WHERE account_id = ? AND (status != 'published' OR business_id IS NULL)").run(businessId ?? null, a.id);
  return db.prepare('SELECT * FROM accounts WHERE id = ?').get(a.id);
}

/**
 * Mark a channel personal (hidden everywhere, never posted to) or bring it back.
 * Hiding takes it out of its business and turns its scheduled posts into drafts, which stay
 * hidden with the channel. Returns how many scheduled posts were unscheduled.
 */
export function setPersonal(accountId, personal) {
  const a = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!a) throw new BusinessError('Channel not found', 404);
  if (!personal) {
    db.prepare('UPDATE accounts SET personal = 0 WHERE id = ?').run(a.id);
    return { unscheduled: 0 };
  }
  db.exec('BEGIN');
  try {
    if (a.business_id != null) assignAccount(a.id, null);
    db.prepare('UPDATE accounts SET personal = 1 WHERE id = ?').run(a.id);
    const r = db.prepare("UPDATE posts SET status = 'draft', in_queue = 0, updated_at = ? WHERE account_id = ? AND status = 'scheduled'")
      .run(new Date().toISOString(), a.id);
    db.exec('COMMIT');
    return { unscheduled: Number(r.changes) };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

/**
 * After connecting Meta: a Facebook Page and the Instagram account linked to it usually belong
 * to the same business, so group any unassigned ones into a business named after the Page.
 */
export function groupDiscovered(accounts) {
  const fresh = (id) => db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  const has = (bizId, platform) => !!db.prepare('SELECT 1 FROM accounts WHERE business_id = ? AND platform = ?').get(bizId, platform);
  let created = 0;
  for (const row of accounts.filter((x) => x.platform === 'facebook')) {
    const fb = fresh(row.id);
    if (fb.personal) continue; // reconnecting never pulls a personal channel back into a business
    const igRow = accounts.find((x) => x.platform === 'instagram' && x.page_id === fb.external_id);
    const igFresh = igRow ? fresh(igRow.id) : null;
    const ig = igFresh && !igFresh.personal ? igFresh : null;
    if (fb.business_id && (!ig || ig.business_id)) continue;
    let bizId = fb.business_id || ig?.business_id;
    if (!bizId) { bizId = createBusiness(fb.name || 'My business').id; created++; }
    if (!fb.business_id && !has(bizId, 'facebook')) assignAccount(fb.id, bizId);
    if (ig && !ig.business_id && !has(bizId, 'instagram')) assignAccount(ig.id, bizId);
  }
  return { created };
}

// ---------- Asset library ----------

export function addAssets(businessId, files) {
  if (!getBusiness(businessId)) throw new BusinessError('Business not found', 404);
  const ins = db.prepare('INSERT INTO business_assets(business_id, file, type, name) VALUES(?,?,?,?)');
  return files.map((f) => {
    const type = f.mimetype.startsWith('video/') ? 'video' : 'image';
    const id = Number(ins.run(businessId, f.filename, type, f.originalname).lastInsertRowid);
    return { id, file: f.filename, type, name: f.originalname };
  });
}

function removeAssetFile(file) {
  // Keep the file if any post still uses it; otherwise free the disk space.
  const used = db.prepare('SELECT 1 FROM posts WHERE media LIKE ? LIMIT 1').get(`%"${file}"%`);
  const inOtherAsset = db.prepare('SELECT 1 FROM business_assets WHERE file = ? LIMIT 1').get(file);
  if (!used && !inOtherAsset) fs.rm(path.join(UPLOAD_DIR, path.basename(file)), { force: true }, () => {});
}

export function deleteAsset(businessId, assetId) {
  const a = db.prepare('SELECT * FROM business_assets WHERE id = ? AND business_id = ?').get(assetId, businessId);
  if (!a) throw new BusinessError('Asset not found', 404);
  db.prepare('DELETE FROM business_assets WHERE id = ?').run(a.id);
  removeAssetFile(a.file);
}
