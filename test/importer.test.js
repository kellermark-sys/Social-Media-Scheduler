import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import { parseCsv, guessMapping, importRows } from '../src/importer.js';

test('parseCsv handles quotes, escaped quotes, commas, newlines, BOM and CRLF', () => {
  const csv = '﻿Date,Text,Likes\r\n2025-01-02 10:00,"Hello, ""world""\nline 2",1,234\r\n\r\n2025-01-03,plain,5\r\n';
  const { headers, rows } = parseCsv(csv);
  assert.deepEqual(headers, ['Date', 'Text', 'Likes']);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].Text, 'Hello, "world"\nline 2');
  assert.equal(rows[1].Likes, '5');
});

test('guessMapping recognises Buffer-style headers and skips rate columns', () => {
  const m = guessMapping(['Date', 'Post Text', 'Channel', 'Service', 'Impressions', 'Reach', 'Engagement Rate', 'Engagements', 'Likes', 'Comments', 'Shares', 'Link Clicks', 'Saves', 'Post Link']);
  assert.equal(m.date, 'Date');
  assert.equal(m.text, 'Post Text');
  assert.equal(m.channel, 'Channel');
  assert.equal(m.platform, 'Service');
  assert.equal(m.engagements, 'Engagements');
  assert.equal(m.clicks, 'Link Clicks');
  assert.equal(m.link, 'Post Link');
  assert.notEqual(m.engagements, 'Engagement Rate');
});

test('importRows: past rows become published history with metrics, future rows become scheduled or drafts', () => {
  const igId = Number(db.prepare("INSERT INTO accounts(platform, external_id, name, username) VALUES('instagram', 'ig1', 'Brand', 'mybrand')").run().lastInsertRowid);
  const future = new Date(Date.now() + 5 * 86400_000).toISOString();
  const rows = [
    { Date: '2025-03-01 09:00', Text: 'Old post', Channel: 'Instagram @mybrand', Likes: '1,200', Comments: '30', Reach: '9000' },
    { Date: future, Text: 'Upcoming', Channel: 'Instagram @mybrand', Status: 'scheduled' },
    { Date: future, Text: 'Upcoming LinkedIn', Channel: 'LinkedIn Company', Status: 'scheduled' },
    { Date: '2025-03-02', Text: 'An idea', Channel: 'Instagram @mybrand', Status: 'Draft' },
    { Date: '', Text: '' },
  ];
  const mapping = { date: 'Date', text: 'Text', channel: 'Channel', status: 'Status', likes: 'Likes', comments: 'Comments', reach: 'Reach' };
  const r = importRows(rows, { mapping });
  assert.deepEqual(r, { published: 1, scheduled: 1, drafts: 2, skipped: 1, errors: [] });

  const old = db.prepare("SELECT p.*, m.likes, m.reach, m.engagements FROM posts p JOIN metrics m ON m.post_id = p.id WHERE text = 'Old post'").get();
  assert.equal(old.status, 'published');
  assert.equal(old.account_id, igId, 'auto-matched by username');
  assert.equal(old.likes, 1200);
  assert.equal(old.reach, 9000);
  assert.equal(old.engagements, 1230, 'engagements derived when the column is missing');

  const up = db.prepare("SELECT * FROM posts WHERE text = 'Upcoming'").get();
  assert.equal(up.status, 'scheduled');
  const li = db.prepare("SELECT * FROM posts WHERE text = 'Upcoming LinkedIn'").get();
  assert.equal(li.status, 'draft', 'no matching connected account, so it cannot be scheduled');
  assert.equal(li.platform, 'linkedin');

  const again = importRows(rows, { mapping });
  assert.equal(again.skipped, 5, 're-importing the same file adds nothing');
});

test('importRows: futureAs=draft and explicit account mapping', () => {
  const fbId = Number(db.prepare("INSERT INTO accounts(platform, external_id, name) VALUES('facebook', 'fb9', 'Some Page')").run().lastInsertRowid);
  const rows = [{ When: new Date(Date.now() + 86400_000).toISOString(), Body: 'Later', Profile: 'Whatever' }];
  const r = importRows(rows, { mapping: { date: 'When', text: 'Body', channel: 'Profile' }, accountMap: { Whatever: fbId }, futureAs: 'draft' });
  assert.equal(r.drafts, 1);
  const p = db.prepare("SELECT * FROM posts WHERE text = 'Later'").get();
  assert.equal(p.account_id, fbId);
  assert.equal(p.platform, 'facebook');
});

test('importRows parses US-style dates with am/pm', () => {
  importRows([{ d: '03/04/2025 2:15 PM', t: 'US date' }], { mapping: { date: 'd', text: 't' }, defaultChannel: 'X' });
  const p = db.prepare("SELECT * FROM posts WHERE text = 'US date'").get();
  const dt = new Date(p.published_at);
  assert.equal(dt.getMonth(), 2);
  assert.equal(dt.getDate(), 4);
  assert.equal(dt.getHours(), 14);
});

test('channelMatches uses whole words, so short usernames do not match by accident', async () => {
  const { channelMatches } = await import('../src/importer.js');
  assert.equal(channelMatches('Instagram mybrand', { username: 'b', name: 'B' }), false);
  assert.equal(channelMatches('Instagram mybrand', { username: 'mybrand', name: 'My Brand' }), true);
  assert.equal(channelMatches('Instagram @mybrand', { username: 'mybrand' }), true);
  assert.equal(channelMatches('Facebook - Acme Coffee Co', { username: null, name: 'Acme Coffee Co' }), true);
  assert.equal(channelMatches('Facebook - Acme Coffee Company', { username: null, name: 'Acme Coffee Co' }), false);
});
