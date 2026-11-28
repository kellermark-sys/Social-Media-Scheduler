import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import { setSlots, slotsFor, nextSlot, seedDefaultSlots } from '../src/queue.js';

const plain = (id) => slotsFor(id).map((s) => ({ ...s }));
const acct = () => Number(db.prepare("INSERT INTO accounts(platform, external_id, name) VALUES('test', ?, 'Q')").run(String(Math.random())).lastInsertRowid);

test('seedDefaultSlots gives 3 slots a day and does not overwrite custom slots', () => {
  const id = acct();
  seedDefaultSlots(id);
  assert.equal(slotsFor(id).length, 21);
  setSlots(id, [{ weekday: 1, time: '08:00' }]);
  seedDefaultSlots(id);
  assert.deepEqual(plain(id), [{ weekday: 1, time: '08:00' }]);
});

test('setSlots ignores malformed entries', () => {
  const id = acct();
  setSlots(id, [{ weekday: 9, time: '08:00' }, { weekday: 2, time: '8am' }, { weekday: 2, time: '10:15' }]);
  assert.deepEqual(plain(id), [{ weekday: 2, time: '10:15' }]);
});

test('nextSlot returns the next matching weekday/time in local time', () => {
  const id = acct();
  setSlots(id, [{ weekday: 3, time: '14:30' }]); // Wednesdays 2:30pm
  const monday = new Date(2030, 0, 7, 9, 0); // Mon 7 Jan 2030
  const s = nextSlot(id, monday);
  assert.equal(s.getDay(), 3);
  assert.equal(s.getHours(), 14);
  assert.equal(s.getMinutes(), 30);
  assert.equal(s.getDate(), 9);
});

test('nextSlot skips slots that are already taken', () => {
  const id = acct();
  setSlots(id, [{ weekday: 3, time: '14:30' }]);
  const monday = new Date(2030, 0, 7, 9, 0);
  const first = nextSlot(id, monday);
  db.prepare("INSERT INTO posts(account_id, text, status, scheduled_at) VALUES(?, 'x', 'scheduled', ?)").run(id, first.toISOString());
  const second = nextSlot(id, monday);
  assert.equal(second.getDate(), 16, 'should move to the following Wednesday');
  const third = nextSlot(id, monday, [second]);
  assert.equal(third.getDate(), 23, 'extraTaken slots are skipped too');
});

test('nextSlot does not reuse a slot that is less than a minute away', () => {
  const id = acct();
  setSlots(id, [{ weekday: 3, time: '14:30' }]);
  const s = nextSlot(id, new Date(2030, 0, 9, 14, 29, 30));
  assert.equal(s.getDate(), 16);
});

test('nextSlot returns null without a schedule', () => {
  assert.equal(nextSlot(acct()), null);
});
