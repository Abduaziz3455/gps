// What an alert says, in the words both the site's Ogohlantirishlar and the mini app's use: its kind, when, where, and the
// one figure that tells how bad it is; and a list of them by kind, in it by truck.
import { state } from './api.js';
import { hm, dur, num, today, dayOf, addDays, dayLabel, when } from './ui.js';
import { shortAddress } from './places.js';
import { latin } from './latin.js';

/** Icon, colour, name and why, in the order they matter. Speed is no longer raised; old ones stay readable. */
export const KINDS = {
  fuel_drain: ['fuel', 'red', "Yoqilg'i to'kildi", 'Bakdan birdan kamaygan'],
  unknown_stop: ['pin', 'amber', 'Notanish joyda turdi', "Nomlanmagan joyda uzoq to'xtagan"],
  no_signal: ['eyeOff', 'grey', "GPS signali yo'q", 'Treker javob bermay qolgan'],
  long_stop: ['clock', 'blue', 'Uzoq turib qoldi', 'Ish vaqtida hovlidan tashqarida'],
  system: ['settings', 'violet', 'Tizim', 'Dastur va qurilmalar'],
  speeding: ['speed', 'amber', 'Tezlik', 'Eski ogohlantirishlar'],
};
export const kindOf = (a) => (KINDS[a.type] ? a.type : 'system');

const dayTime = (t) => { const d = dayOf(t); return d === today() ? `Bugun ${hm(t)}` : d === addDays(today(), -1) ? `Kecha ${hm(t)}` : `${dayLabel(d, d.slice(0, 4) !== today().slice(0, 4))} ${hm(t)}`; };
/** When it was (a stop: when the truck stopped there), where, and the one figure that says how bad it is. */
export const since = (a) => a.data?.since || a.t;
function where(a) {
  const d = a.data || {};
  if (d.near?.m === 0) return d.near.name;
  const named = d.address ? shortAddress(d.address) : d.near ? `${d.near.name} yaqinida` : '';
  return named || shortAddress((/ · (.+)$/.exec(a.body || '') || [])[1] || '');
}
export function figure(a) {
  const d = a.data || {};
  if (a.type === 'fuel_drain') return d.litres ? `−${num(d.litres)} L` : (/^[−-][\d.,]+ L/.exec(a.body || '') || [''])[0];
  if (a.type === 'unknown_stop' && d.since) return dur(((d.leftAt || Date.now()) - d.since) / 1000);
  if (a.type === 'no_signal') { const v = state.vehicles.get(a.vehicleId); return v?.status === 'offline' && v.recordTime && !a.ackedAt ? dur((Date.now() - v.recordTime) / 1000) : ''; }
  if (a.type === 'long_stop') return dur(60 * Number((/^(\d+) daq/.exec(a.body || '') || [])[1] ?? NaN)).replace('—', '');
  return '';
}
/** A line of its own for what the figure and the place don't cover (the system's messages, anything without a truck). */
export const plain = (a) => !a.vehicleId || !KINDS[a.type] || a.type === 'speeding' || a.type === 'system';
/** Is it over? A truck still at the spot; a tracker that answers again. */
export const still = (a) => a.type === 'unknown_stop' && a.data?.since && !a.data.leftAt && !a.ackedAt;
/** Needs someone now: fuel drained, a serious fault, a truck still standing where nothing is named. Seen or over: no more. */
export const urgent = (a) => !a.ackedAt && (a.severity === 'critical' || !!still(a));
/** What happened, in a list of several kinds. */
export const what = (a) => (still(a) ? 'Notanish joyda turibdi' : KINDS[kindOf(a)][2]);
export const signalBack = (a) => { const v = state.vehicles.get(a.vehicleId); return a.type === 'no_signal' && !a.ackedAt && !!v?.inGps && v.status !== 'offline'; };

/** Who saw it, or that it was over before anyone did. */
export const closed = (a) => (a.auto ? `Tugadi: ${when(a.ackedAt)}` : `Ko'rdi: ${a.ackedBy || '—'}, ${when(a.ackedAt)}`);

export const line = (a) => (plain(a) ? [dayTime(a.t), latin(a.body)] : [dayTime(since(a)), where(a)]).filter(Boolean).join(', ');

/** One kind's alerts by truck, newest first: a list for each truck, and one for each that isn't about a truck. */
export function byTruck(list) {
  const of = new Map();
  for (const a of list) { const k = plain(a) ? `a${a.id}` : a.vehicleId; of.set(k, [...(of.get(k) || []), a]); }
  return [...of.values()];
}
/** [[kind, its alerts]] in the order they matter. */
export const byKind = (list) => Object.keys(KINDS).map((k) => [k, list.filter((a) => kindOf(a) === k)]).filter(([, l]) => l.length);
/** What needs someone now, the newest first: [[kind, a truck's alerts]]. */
export const urgentRows = (list) => byKind(list).flatMap(([k, l]) => byTruck(l).map((r) => [k, r])).sort((a, b) => b[1][0].t - a[1][0].t);
/** The newest of a truck's several, as the end of a sentence. */
export const latest = (a) => `Oxirgisi: ${line(a).replace(/^[BK]/, (c) => c.toLowerCase())}`;
