'use strict';
/**
 * Days off (holidays), set by an admin with /dam: on them no scheduled report goes out, and no report is sent about
 * them (src/telegram/index.js, schedule). Alerts and the commands work as on any day. Kept in kv `holidays` as
 * [{from, to}], both days included, sorted, never touching each other.
 */
const T = require('./time');

const KEY = 'holidays';
const MAX_DAYS = 31; // longer is a slip of the hand (04.01-31.12): it would silence the reports for months
const RANGE_RE = /^(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?(?:\s*[-–—]\s*(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?)?$/;

class Holidays {
  constructor(h) { this.h = h; }

  list() { return this.h.kvGet(KEY, []); }

  /** The periods not over yet. */
  coming(today = T.today()) { return this.list().filter((p) => p.to >= today); }

  isOff(day) { return this.list().some((p) => day >= p.from && day <= p.to); }

  /** Adds a period; ones it overlaps or continues become one with it. @returns {{from: string, to: string}} as kept */
  add({ from, to }) {
    const rest = [];
    for (const p of this.list()) {
      if (p.to < T.addDays(from, -1) || p.from > T.addDays(to, 1)) { rest.push(p); continue; }
      if (p.from < from) from = p.from;
      if (p.to > to) to = p.to;
    }
    this.h.kvSet(KEY, [...rest, { from, to }].sort((a, b) => (a.from < b.from ? -1 : 1)));
    return { from, to };
  }

  /** Cancels the periods not over yet: past ones stay, the month's report looks back over them. @returns {object[]} */
  cancel(today = T.today()) {
    const gone = this.coming(today);
    this.h.kvSet(KEY, this.list().flatMap((p) => {
      if (p.to < today) return [p];
      return p.from < today ? [{ from: p.from, to: T.addDays(today, -1) }] : []; // the part that has passed
    }));
    return gone;
  }
}

/**
 * "31.12-04.01", "21.03", "31.12.2026-04.01.2027" → {from, to}; null when it isn't that, isn't a real date, is over or
 * is longer than MAX_DAYS. Without a year it is the period going on now or the next one to come.
 */
function parseRange(text, today = T.today()) {
  const m = RANGE_RE.exec(String(text).trim());
  if (!m) return null;
  const [, d1, m1, y1, d2 = d1, m2 = m1, y2 = m[4] ? undefined : y1] = m;
  const iso = (y, mo, d) => `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
  const md = (mo, d) => iso('', mo, d);
  const over = md(m2, d2) < md(m1, d1) ? 1 : 0; // it goes over the New Year
  const now = Number(today.slice(0, 4));
  const starts = y1 ? [Number(y1)] : y2 ? [Number(y2) - over] : [now - 1, now, now + 1];
  for (const y of starts) {
    const from = iso(y, m1, d1), to = iso(y2 || y + over, m2, d2);
    if (T.isDay(from) && T.isDay(to) && from <= to && to >= today && to < T.addDays(from, MAX_DAYS)) return { from, to };
  }
  return null;
}

/** "31.12.2026 – 04.01.2027 (5 kun)". */
function rangeText({ from, to }) {
  const d = (s) => `${s.slice(8, 10)}.${s.slice(5, 7)}.${s.slice(0, 4)}`;
  return from === to ? `${d(from)} (1 kun)` : `${d(from)} – ${d(to)} (${T.daysBetween(from, to).length} kun)`;
}

module.exports = { Holidays, parseRange, rangeText, MAX_DAYS };
