// The fleet as people look for it: status counts, the order of a list, a truck by its plate.
import { state } from './api.js';
import { html, ago, num } from './ui.js';

export const ORDER = { moving: 0, idle: 1, stopped: 2, offline: 3 };
/** The statuses in words short enough for four in a row. */
export const SHORT = { moving: 'Harakatda', idle: 'Salt', stopped: "To'xtagan", offline: "Signal yo'q" };

/** What a truck is doing, in a few words: "39 km/soat", "To'xtagan", "Signal yo'q: 2 soat". */
export const statusText = (v) => (v.status === 'moving' ? `${num(v.speed)} km/soat`
  : v.status === 'offline' && v.recordTime ? `${SHORT.offline}: ${ago(v.recordTime).replace(/ oldin$/, '')}` : SHORT[v.status]);

/** Trucks by status: those GoGPS tracks (not camera-only ones, nor ones removed from GoGPS). */
export function statusCounts() {
  const c = { moving: 0, idle: 0, stopped: 0, offline: 0 };
  for (const v of state.vehicles.values()) if (v.inGps && c[v.status] !== undefined) c[v.status]++;
  return c;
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
