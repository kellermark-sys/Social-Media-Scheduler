import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = process.env.SMS_DATA_DIR || path.resolve('data');
export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL,            -- facebook | instagram | test
  external_id TEXT NOT NULL,
  name TEXT,
  username TEXT,
  avatar_url TEXT,
  access_token TEXT,
  page_id TEXT,                      -- instagram: the linked Facebook Page id
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(platform, external_id)
);

CREATE TABLE IF NOT EXISTS schedule_slots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  weekday INTEGER NOT NULL,          -- 0 = Sunday
  time TEXT NOT NULL,                -- HH:MM local time
  UNIQUE(account_id, weekday, time)
);

CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT,
  account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  platform TEXT,
  channel_label TEXT,
  text TEXT NOT NULL DEFAULT '',
  link TEXT,
  media TEXT NOT NULL DEFAULT '[]',  -- JSON array of {file, type, url}
  post_type TEXT,                    -- text | link | image | carousel | video
  status TEXT NOT NULL,              -- draft | scheduled | publishing | published | failed
  in_queue INTEGER NOT NULL DEFAULT 0,
  scheduled_at TEXT,
  published_at TEXT,
  external_id TEXT,
  permalink TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'app', -- app | synced | buffer
  tags TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_posts_status_time ON posts(status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_posts_published ON posts(published_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_posts_external ON posts(platform, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS metrics (
  post_id INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  reach INTEGER, impressions INTEGER, likes INTEGER, comments INTEGER,
  shares INTEGER, saves INTEGER, clicks INTEGER, engagements INTEGER,
  raw TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS follower_snapshots (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  followers INTEGER,
  PRIMARY KEY(account_id, date)
);

CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  level TEXT NOT NULL,
  message TEXT NOT NULL
);
`);

// ---------- Businesses (added in v1.1; migrations are idempotent) ----------
db.exec(`
CREATE TABLE IF NOT EXISTS businesses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  -- Design kit (kept lean: things that speed up writing posts)
  voice TEXT NOT NULL DEFAULT '',             -- brand voice / guidelines notes
  footer TEXT NOT NULL DEFAULT '',            -- caption footer / signature
  hashtag_groups TEXT NOT NULL DEFAULT '[]',  -- JSON [{name, tags}]
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS business_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  file TEXT NOT NULL,
  type TEXT NOT NULL,                          -- image | video
  name TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`);

function addColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}
addColumn('accounts', 'business_id', 'business_id INTEGER REFERENCES businesses(id) ON DELETE SET NULL');
addColumn('posts', 'business_id', 'business_id INTEGER REFERENCES businesses(id) ON DELETE SET NULL');
// Personal channels are hidden everywhere and never posted to.
addColumn('accounts', 'personal', 'personal INTEGER NOT NULL DEFAULT 0');
db.exec(`
-- A business has at most one channel per network (one Facebook Page, one Instagram account).
CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_business_platform ON accounts(business_id, platform) WHERE business_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_posts_business ON posts(business_id);
UPDATE posts SET business_id = (SELECT business_id FROM accounts a WHERE a.id = posts.account_id)
  WHERE business_id IS NULL AND account_id IS NOT NULL;
`);

const DEFAULTS = {
  graph_version: 'v23.0',
  meta_app_id: '',
  meta_app_secret: '',
  late_window_hours: '12',
  metrics_days: '90',
  metrics_interval_hours: '6',
};

export function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : DEFAULTS[key] ?? null;
}

export function setSetting(key, value) {
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value == null ? null : String(value));
}

export function allSettings() {
  const out = { ...DEFAULTS };
  for (const r of db.prepare('SELECT key, value FROM settings').all()) out[r.key] = r.value;
  return out;
}

export function log(level, message) {
  db.prepare('INSERT INTO activity_log(level, message) VALUES(?, ?)').run(level, String(message).slice(0, 2000));
  db.exec("DELETE FROM activity_log WHERE id NOT IN (SELECT id FROM activity_log ORDER BY id DESC LIMIT 500)");
  (level === 'error' ? console.error : console.log)(`[${level}] ${message}`);
}

export const nowIso = () => new Date().toISOString();
