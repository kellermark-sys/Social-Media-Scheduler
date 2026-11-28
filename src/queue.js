// Buffer-style posting schedule: each account has weekly time slots; "Add to queue"
// puts a post in the next open slot.
import { db } from './db.js';

export const DEFAULT_TIMES = ['09:00', '12:30', '17:00'];

export function slotsFor(accountId) {
  return db.prepare('SELECT weekday, time FROM schedule_slots WHERE account_id = ? ORDER BY weekday, time').all(accountId);
}

export function setSlots(accountId, slots) {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM schedule_slots WHERE account_id = ?').run(accountId);
    const ins = db.prepare('INSERT OR IGNORE INTO schedule_slots(account_id, weekday, time) VALUES(?, ?, ?)');
    for (const s of slots) {
      if (/^\d{2}:\d{2}$/.test(s.time) && s.weekday >= 0 && s.weekday <= 6) ins.run(accountId, s.weekday, s.time);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function seedDefaultSlots(accountId) {
  if (slotsFor(accountId).length) return;
  const slots = [];
  for (let d = 0; d < 7; d++) for (const time of DEFAULT_TIMES) slots.push({ weekday: d, time });
  setSlots(accountId, slots);
}

/** Next free slot (as a Date) for an account, after `after`, skipping slots already taken. */
export function nextSlot(accountId, after = new Date(), extraTaken = []) {
  const slots = slotsFor(accountId);
  if (!slots.length) return null;
  const taken = new Set(
    db.prepare("SELECT scheduled_at FROM posts WHERE account_id = ? AND status IN ('scheduled','publishing') AND scheduled_at > ?")
      .all(accountId, after.toISOString())
      .map((r) => new Date(r.scheduled_at).getTime()),
  );
  for (const t of extraTaken) taken.add(new Date(t).getTime());
  const start = new Date(after.getTime() + 60_000);
  for (let day = 0; day < 366; day++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + day);
    for (const s of slots.filter((x) => x.weekday === d.getDay())) {
      const [h, m] = s.time.split(':').map(Number);
      const when = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m, 0, 0);
      if (when > start && !taken.has(when.getTime())) return when;
    }
  }
  return null;
}
