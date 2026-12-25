// The fleet as people look for it: status counts, the order of a list, a truck by its plate.
import { state } from './api.js';
import { html, ago, num } from './ui.js';

export const ORDER = { moving: 0, idle: 1, stopped: 2, offline: 3 };
/** The statuses in words short enough for four in a row. */
export const SHORT = { moving: 'Harakatda', idle: 'Salt', stopped: "To'xtagan", offline: "Signal yo'q" };

/** "39 km/soat"; standing at a traffic light it is on the road, not at "0 km/soat". */
export const speedText = (v) => (v.speed >= 1 ? `${num(v.speed)} km/soat` : "yo'lda");

/** What a truck is doing, in a few words: "39 km/soat", "To'xtagan", "Signal yo'q: 2 soat". */
export const statusText = (v) => (v.status === 'moving' ? speedText(v)
  : v.status === 'offline' && v.recordTime ? `${SHORT.offline}: ${ago(v.recordTime).replace(/ oldin$/, '')}` : SHORT[v.status]);

/** Trucks by status: those GoGPS tracks (not camera-only ones, nor ones removed from GoGPS). */
export function statusCounts() {
  const c = { moving: 0, idle: 0, stopped: 0, offline: 0 };
  for (const v of state.vehicles.values()) if (v.inGps && c[v.status] !== undefined) c[v.status]++;
  return c;
}

/** Today so far: reys, and how many trucks have worked (a reys or 5 km, as in the reports). */
export function doneToday() {
  let trips = 0, worked = 0;
  for (const v of state.vehicles.values()) {
    if (!v.inGps || !v.today) continue;
    trips += v.today.trips;
    if (v.today.trips > 0 || v.today.km >= 5) worked++;
  }
  return { trips, worked };
}

/** Today's reys against the usual number by this hour; nothing while none are usual yet (early morning, a new system). */
export const usualText = (day) => (day?.usualTrips ? `odatda shu paytda ${day.usualTrips}` : '');

/** Today's sites for a small list: the `n` busiest, and how many reys went to the rest. */
export function topSites(sites, n) {
  if (sites.length <= n) return { top: sites, more: 0, rest: 0 };
  const rest = sites.slice(n - 1);
  return { top: sites.slice(0, n - 1), more: rest.length, rest: rest.reduce((a, s) => a + s.trips, 0) };
}

/** Working trucks first, the fastest on top; then by name. */
export const byStatus = (a, b) => ORDER[a.status] - ORDER[b.status] || (b.speed || 0) - (a.speed || 0) || a.label.localeCompare(b.label);

/** `text` as typed: part of the plate or the name, spaces and case aside. */
export function isNamed(v, text) {
  const q = text.trim().toLowerCase().replace(/\s+/g, '');
  return !q || `${v.label} ${v.gpsName || ''} ${v.plate || ''}`.toLowerCase().replace(/\s+/g, '').includes(q);
}

/** A button for all of them and one per status, with how many there are; the chosen one pressed. */
export const statusChips = (current, all) => {
  const c = statusCounts();
  return html`<button class="chip" type="button" data-f="" aria-pressed="${!current}">Hammasi<b>${all}</b></button>${Object.keys(ORDER).map((k) => html`<button class="chip" type="button" data-f="${k}" aria-pressed="${current === k}"><span class="status ${k}">${SHORT[k]}</span><b>${c[k]}</b></button>`)}`;
};

/** Draw `markup` into `box` only when it changed; the keyboard stays on the link or button it was on. */
export function redraw(box, markup) {
  const next = String(markup);
  if (box.shown === next) return;
  const on = box.contains(document.activeElement) ? document.activeElement : null;
  const again = on && ['id', 'href', 'data-id', 'data-ack', 'data-f'].map((a) => on.hasAttribute(a) && `[${a}="${CSS.escape(on.getAttribute(a))}"]`).find(Boolean);
  box.shown = next;
  box.innerHTML = next;
  if (again) box.querySelector(again)?.focus({ preventScroll: true });
}
