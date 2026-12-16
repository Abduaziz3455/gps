// Pieces several mini app screens draw: a gate pass, an alert, a truck, figures, a period switch.
import { post, state } from '../api.js';
import { html, icon, hm, shortDay, dayOf, dayLabel, today, addDays, when, dur, num, STATUS, ago, toastError } from '../ui.js';
import { nameAt } from '../places.js';
import { art, plate } from './art.js';
import * as tg from './telegram.js';

/** The last answer each screen got. A screen opened again draws it at once, then asks for news. */
const kept = new Map();
export const keep = (key, data) => { kept.set(key, data); return data; };
export const last = (key) => kept.get(key);

export const evLabel = (ev) => ev.vehicleLabel || ev.plateText || ev.plate || "Raqam o'qilmadi";
export const wayWord = (ev) => (ev.direction === 'in' ? 'Kirdi' : 'Chiqdi');
export const empty = (text) => html`<div class="tg-empty">${art('mixer', 'offline')}<span>${text}</span></div>`;

/** A truck's kind, for its picture. */
export const typeOf = (id) => state.vehicles.get(id)?.type;
/** An icon on a soft patch of its colour: blue, green, red, amber, violet, grey. */
export const patch = (name, tone = 'blue') => html`<span class="tg-patch ${tone}">${icon(name)}</span>`;

/** One pass through the gate: which way, who, when; what GPS says only when it is not what one expects. Opens the pass.
 * `known`: on the truck's own page, which needs no plate on every row. */
export function eventRow(ev, { known = false } = {}) {
  const warn = ev.vehicleId && ev.status === 'unconfirmed';
  const before = [known ? '' : wayWord(ev), ev.vehicleId ? '' : 'begona', ev.vehicleId && ev.status === 'pending' ? 'tekshirilmoqda' : ''].filter(Boolean).join(' · ');
  const stay = ev.staySeconds != null ? `ichkarida ${dur(ev.staySeconds)}` : ''; // last: a narrow phone cuts the end
  const notes = [before, warn && html`<span class="warn-text">GPS tasdiqlamadi</span>`, stay].filter(Boolean);
  return html`<a class="tg-row tg-ev" href="#/e/${ev.id}" data-id="${ev.id}">
    ${known ? html`<span class="tg-way ${ev.direction}">${icon(ev.direction)}</span>`
    : html`<span class="tg-pic">${art(ev.vehicleId ? typeOf(ev.vehicleId) : 'unknown', ev.vehicleId ? '' : 'offline')}<span class="tg-way mini ${ev.direction}">${icon(ev.direction)}</span></span>`}
    <span class="tg-row-main">${known ? html`<b>${wayWord(ev)}</b>` : plate(evLabel(ev))}
      ${notes.length ? html`<span class="small muted">${notes.map((n, i) => html`${i ? ' · ' : ''}${n}`)}</span>` : ''}</span>
    <span class="tg-row-side tg-time">${hm(ev.t)}</span>
  </a>`;

}

/** "Bugun", "Kecha", "13-dekabr". */
export const dayName = (day) => (day === today() ? 'Bugun' : day === addDays(today(), -1) ? 'Kecha' : dayLabel(day));

/** Passes under the day they happened on. */
export function eventsByDay(events) {
  const days = new Map();
  for (const ev of events) { const d = dayOf(ev.t); if (!days.has(d)) days.set(d, []); days.get(d).push(ev); }
  return [...days].map(([day, list]) => html`<section class="tg-section"><h2 class="tg-h">${dayName(day)}</h2><div class="tg-list">${list.map((ev) => eventRow(ev))}</div></section>`);
}

const SEV = { critical: 'bad', warning: 'warn', info: '' };
const TONE = { critical: 'red', warning: 'amber', info: 'blue' };
const ALERT_ICON = { fuel_drain: 'fuel', system: 'alert', long_stop: 'clock', unknown_stop: 'pin' };

/** An alert's own words, its times as everywhere else in the app and without the one the line below says anyway. */
const alertText = (a) => (a.body || '').replace(/(\D*?)(\d{4})-(\d\d)-(\d\d) (\d\d:\d\d)/g, (all, before, y, m, d, time) => {
  const day = `${y}-${m}-${d}`;
  if (day === dayOf(a.t) && time === hm(a.t)) return before.replace(/[,·\s]+$/, '');
  return `${before}${day === today() ? '' : `${shortDay(day)} `}${time}`;
});

/** One alert, with its "seen" button while it is open. One about a truck opens the truck. */
export function alertRow(a) {
  const main = html`<b>${a.title}</b>
      ${a.body ? html`<span class="small tg-alert-body">${alertText(a)}</span>` : ''}
      <span class="small muted">${when(a.t)}${a.ackedAt ? html` · ✓ ${a.ackedBy || "o'qildi"}` : ''}</span>`;
  return html`<div class="tg-row tg-alert ${SEV[a.severity] || ''}${a.ackedAt ? ' done' : ''}" data-id="${a.id}">
    ${patch(ALERT_ICON[a.type] || 'info', TONE[a.severity])}
    ${a.vehicleId ? html`<a class="tg-row-main" href="#/v/${a.vehicleId}">${main}</a>` : html`<div class="tg-row-main">${main}</div>`}
    ${a.ackedAt ? '' : html`<button class="tg-ack" type="button" data-ack="${a.id}" aria-label="O'qildi">${icon('check')}</button>`}
  </div>`;
}

/** The "seen" buttons in `root`. */
export function wireAck(root, after) {
  root.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-ack]');
    if (!b) return;
    b.disabled = true;
    try {
      await post(`/api/alerts/${b.dataset.ack}/ack`);
      tg.haptic('success');
      after?.();
    } catch (err) { b.disabled = false; toastError(err); }
  });
}

/** A GPS address without the city and country every one of them ends with (as the bot's reports do). */
export function shortAddress(a = '') {
  for (const tail of [', Ташкент, Узбекистан', ', Узбекистан']) if (a.endsWith(tail) && a.length > tail.length) return a.slice(0, -tail.length);
  return a;
}

/** Where a truck is, in the words people use. */
export const whereText = (v) => (v.lat == null ? '' : nameAt(v.lat, v.lng) || shortAddress(v.address || ''));

const FRESH_MS = 10 * 60e3;
/** Who, doing what, where: the top of a truck's card. How old the signal is only when it is old. */
export function truckHead(v, side = '') {
  const old = v.status === 'offline' || !v.recordTime || Date.now() - v.recordTime > FRESH_MS;
  return html`<div class="tg-truck"><span class="tg-pic big">${art(v.type, v.status)}</span>
      <div class="tg-row-main">${plate(v.label)}<span class="small"><span class="status ${v.status}">${STATUS[v.status] || v.status}</span>${v.status === 'moving' ? ` · ${num(v.speed)} km/soat` : ''}${old && !v.cameraOnly ? html` <span class="muted">· signal ${ago(v.recordTime)}</span>` : ''}</span></div>
      ${side}</div>
    <div class="tg-where">${icon('pin')}<span>${whereText(v) || (v.cameraOnly ? "GPS trekeri yo'q" : "Joy noma'lum")}</span></div>
    ${v.gpsName && v.gpsName !== v.label ? html`<div class="small muted">GPS'da: ${v.gpsName}</div>` : ''}`;
}

/** One truck in the map's list: a tap shows it on the map. Today's figures for those who may see them. */
export function vehicleRow(v) {
  return html`<a class="tg-row tg-veh" href="#/xarita" data-pick="${v.id}">
    <span class="tg-pic">${art(v.type, v.status)}</span>
    <span class="tg-row-main">${plate(v.label)}
      <span class="small muted">${v.status === 'moving' ? `${num(v.speed)} km/soat · ` : v.status === 'offline' ? `${ago(v.recordTime)} · ` : ''}${whereText(v) || STATUS[v.status]}</span></span>
    ${v.today ? html`<span class="tg-row-side small">${v.today.trips ? html`${v.today.trips} reys<br>` : ''}${v.today.km >= 0.5 ? `${num(v.today.km)} km` : ''}</span>` : ''}
  </a>`;
}

/** Status counts of the trucks GoGPS tracks (not camera-only ones, nor ones removed from GoGPS). */
export function statusCounts() {
  const c = { moving: 0, idle: 0, stopped: 0, offline: 0 };
  for (const v of state.vehicles.values()) if (v.inGps && c[v.status] !== undefined) c[v.status]++;
  return c;
}
/** The statuses in words short enough for four in a row on a phone. */
export const SHORT_STATUS = { moving: 'Harakatda', idle: 'Salt', stopped: "To'xtagan", offline: 'Signalsiz' };

/** Figures as tiles: [label, value, unit, icon, tone]. Empty ones are left out. */
export const figures = (list) => html`<div class="tg-tiles">${list.filter(Boolean).map(([label, value, unit = '', name = 'info', tone = 'blue']) => html`<div class="tg-tile">
  ${patch(name, tone)}<b>${value}${unit ? html`<small> ${unit}</small>` : ''}</b><span>${label}</span></div>`)}</div>`;

/** Columns of one thing by hour. `values`: [{label, text, value}], text: what a tap on the column says. The last is now. */
export function columns(values, name) {
  const max = Math.max(1, ...values.map((v) => v.value));
  const said = (v) => `${v.label}: ${v.text}`;
  return html`<div class="tg-cols" role="img" aria-label="${name}. ${values.filter((v) => v.value).map(said).join(', ')}">
    <div class="tg-cols-plot">${values.map((v) => html`<span class="tg-col" data-say="${said(v)}"><i style="height:${v.value ? Math.max(6, Math.round((v.value / max) * 100)) : 0}%"></i></span>`)}</div>
    <div class="tg-cols-axis"><span>${values[0]?.label}</span><span data-said>${name}</span><span>${values.at(-1)?.label}</span></div></div>`;
}
/** A finger or the mouse on a column: its hour and number under the chart. */
export function wireColumns(root) {
  const say = (e) => {
    const col = e.target.closest?.('.tg-col');
    if (!col) return;
    const box = col.closest('.tg-cols');
    for (const c of box.querySelectorAll('.tg-col.on')) c.classList.remove('on');
    col.classList.add('on');
    box.querySelector('[data-said]').textContent = col.dataset.say;
  };
  root.addEventListener('pointerover', say);
  root.addEventListener('click', say);
}

/** Buttons that choose one of `options` [{id, label}]; calls onPick(id). */
export function seg(options, current) {
  return html`<div class="tg-seg" role="group">${options.map((o) => html`<button type="button" data-v="${o.id}" aria-pressed="${o.id === current}">${o.label}</button>`)}</div>`;
}
export function wireSeg(root, onPick) {
  root.addEventListener('click', (e) => {
    const b = e.target.closest('.tg-seg button');
    if (!b || b.getAttribute('aria-pressed') === 'true') return;
    for (const x of b.parentElement.children) x.setAttribute('aria-pressed', String(x === b));
    tg.haptic('select');
    onPick(b.dataset.v, b.parentElement);
  });
}

/** Text for matching plates and names: "85 159 yaa" and "85159YAA" are the same. */
export const plateKeyOf = (s) => String(s || '').toUpperCase().replace(/[^0-9A-ZА-ЯЁЎҚҒҲ]/g, '');

export const timeRange = (a, b) => `${hm(a)}–${b ? hm(b) : '…'}`;
