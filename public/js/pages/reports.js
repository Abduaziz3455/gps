// Hisobot > Mashinalar: what each truck did over some days (dispatchers too), totals, CSV and print.
// Also what the section's other tabs share: the bar over them (tabs, dates, CSV, print), the dates, a truck in a table.
import { get, qs, state } from '../api.js';
import { $, html, setHtml, icon, num, today, isDay, addDays, dayLabel, shortDay, toastError, downloadCsv, sortRows, when } from '../ui.js';
import { art, fig, plate } from '../art.js';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// --- the section's tabs ----------------------------------------------------------------------------

const REPORT_TABS = [
  { path: 'tahlil', label: 'Umumiy', owner: true },
  { path: 'hisobot', label: 'Mashinalar' },
  { path: 'joylar', label: 'Joylar' },
];
const TRIP_TABS = [
  { path: 'reyslar', label: 'Reyslar' },
  { path: 'darvoza', label: 'Darvoza' },
];

/** The tabs of the section `active` is in: Hisobot, or Reyslar with the gate. Each tab stays its own page with its own address. */
export function pageTabs(active) {
  const trips = TRIP_TABS.some((t) => t.path === active);
  return html`<nav class="tabs no-print" aria-label="${trips ? "Reyslar bo'limlari" : "Hisobot bo'limlari"}">${(trips ? TRIP_TABS : REPORT_TABS).filter((t) => !t.owner || state.isOwner)
    .map((t) => html`<a href="#/${t.path}" aria-current="${t.path === active ? 'page' : 'false'}">${t.label}</a>`)}</nav>`;
}

/** The top of each tab: where you are in the section, the days it covers, CSV and print. `ids`: of the dates, CSV, print. */
export const reportBar = (active, [range, csv, print]) => html`<div class="bar no-print">${pageTabs(active)}<span class="spacer"></span><div class="rp-tools"><details class="range" id="${range}"></details>
  <button class="icon-btn boxed" type="button" id="${csv}" title="Jadval fayli (CSV)" aria-label="Jadval fayli (CSV)">${icon('download')}</button>${print ? html`<button class="icon-btn boxed" type="button" id="${print}" title="Chop etish" aria-label="Chop etish">${icon('print')}</button>` : ''}</div></div>`;

/** A truck in a table: its picture and plate. */
export const truckCell = (v, cls = '') => html`<span class="cell-truck">${art(v.type, cls)}${plate(v.label)}</span>`;

// --- date range ----------------------------------------------------------------------------------

export const PRESET_LABELS = { today: 'Bugun', yesterday: 'Kecha', d7: '7 kun', d30: '30 kun', month: 'Bu oy', lastMonth: "O'tgan oy" };

export const PRESETS = ['today', 'yesterday', 'd7', 'd30', 'month', 'lastMonth'];

export function presetRange(key, t = today()) {
  switch (key) {
    case 'today': return { from: t, to: t };
    case 'yesterday': { const y = addDays(t, -1); return { from: y, to: y }; }
    case 'd7': return { from: addDays(t, -6), to: t };
    case 'd30': return { from: addDays(t, -29), to: t };
    case 'month': return { from: `${t.slice(0, 8)}01`, to: t };
    case 'lastMonth': { const end = addDays(`${t.slice(0, 8)}01`, -1); return { from: `${end.slice(0, 8)}01`, to: end }; }
    default: return { from: t, to: t };
  }
}

/** Range from the URL query (?from=&to=), or the default preset. */
export function rangeFromQuery(query, def) {
  const { from, to } = query || {};
  if (isDay(from) && isDay(to) && from <= to) return { from, to };
  return presetRange(def);
}

/** Rewrite the page's query without re-rendering (replaceState does not fire hashchange). */
export function replaceQuery(path, params) {
  const q = qs(params);
  history.replaceState(history.state, '', `#/${path}${q ? `?${q}` : ''}`);
}

export const rangeText = (r) => (r.from === r.to ? dayLabel(r.from, true) : `${dayLabel(r.from, r.from.slice(0, 4) !== r.to.slice(0, 4))} – ${dayLabel(r.to, true)}`);

/** "7 kun: 15–21-dekabr", "Bugun, 21-dekabr", "30 kun: 22.11 – 21.12", "1-noyabr – 15-dekabr". */
function rangeName(r, key) {
  const [a, b] = [r.from, r.to], days = a === b ? dayLabel(a, a.slice(0, 4) !== today().slice(0, 4))
    : a.slice(0, 7) === b.slice(0, 7) ? `${Number(a.slice(8))}–${dayLabel(b, b.slice(0, 4) !== today().slice(0, 4))}` : key ? `${shortDay(a)} – ${shortDay(b)}` : rangeText(r).replace(` ${today().slice(0, 4)}`, '');
  return key ? `${PRESET_LABELS[key]}${a === b ? ',' : ':'} ${days}` : days;
}

/** The days of a report, on a button: it opens the usual spans and two dates of one's own. `host`: a <details>. */
export function rangeControl(host, { presets, value, onChange }) {
  let cur = { ...value };
  setHtml(host, html`<summary class="btn datebtn" aria-label="Davr">${icon('calendar')}<span class="range-name"></span>${icon('down')}</summary>
    <div class="range-pop"><div class="range-keys" role="group" aria-label="Davr">${presets.map((k) => html`<button type="button" data-p="${k}" aria-pressed="false">${PRESET_LABELS[k]}</button>`)}</div>
      <div class="range-dates"><label><span>Dan</span><input type="date" data-from aria-label="Boshlanish sanasi" /></label><label><span>Gacha</span><input type="date" data-to aria-label="Tugash sanasi" /></label></div></div>`);
  const fromEl = $('[data-from]', host), toEl = $('[data-to]', host);
  const sync = () => {
    const t = today();
    fromEl.value = cur.from; toEl.value = cur.to;
    fromEl.max = toEl.max = t;
    const match = presets.find((k) => { const p = presetRange(k, t); return p.from === cur.from && p.to === cur.to; });
    $('.range-name', host).textContent = rangeName(cur, match);
    for (const b of host.querySelectorAll('[data-p]')) b.setAttribute('aria-pressed', String(b.dataset.p === match));
  };
  const set = (r) => {
    if (r.from === cur.from && r.to === cur.to) return;
    cur = r; sync(); onChange({ ...cur });
  };
  const close = () => { host.open = false; };
  host.addEventListener('click', (e) => {
    const b = e.target.closest('[data-p]');
    if (!b) return;
    close();
    $('summary', host).focus({ preventScroll: true });
    set(presetRange(b.dataset.p));
  });
  // Pressing anywhere else puts it away; the listeners go with the page.
  const outside = (e) => { if (!host.isConnected) document.removeEventListener('pointerdown', outside, true); else if (!host.contains(e.target)) close(); };
  document.addEventListener('pointerdown', outside, true);
  host.addEventListener('keydown', (e) => { if (e.key === 'Escape' && host.open) { close(); $('summary', host).focus(); } });
  const onDate = (which) => () => {
    let { from, to } = { from: fromEl.value, to: toEl.value };
    if (!DAY_RE.test(from) || !DAY_RE.test(to)) return;
    if (from > to) { if (which === 'from') to = from; else from = to; }
    set({ from, to });
    sync();
  };
  fromEl.addEventListener('change', onDate('from'));
  toEl.addEventListener('change', onDate('to'));
  sync();
}

// --- per-vehicle table -----------------------------------------------------------------------------

/** Why a truck has no engine hours (src/analytics.js, ALWAYS_ON_S). */
const NO_ENGINE = "Noma'lum: bu mashinaning GPS qurilmasi motorni doim yoniq deb ko'rsatadi";

/** `more`: behind the "Yana ustunlar" button (on a phone in the "Tartib" list, in the CSV always). */
export const VCOLS = [
  { key: 'label', label: 'Mashina', text: true },
  { key: 'trips', label: 'Reys', d: 0, title: "Hovlidan chiqib, obyektda to'xtagan reyslar (GPS)" },
  { key: 'km', label: 'Km', d: 1 },
  { key: 'engineHours', label: 'Motosoat', d: 1, unknown: NO_ENGINE, more: true },
  { key: 'idleShare', label: 'Salt %', d: 0, title: "Motor yoqilgan, mashina turgan vaqt: motor vaqtining necha foizi" },
  { key: 'fuelUsed', label: "Yoqilg'i L", d: 1, more: true },
  { key: 'fuelPer100', label: 'L/100 km', d: 1 },
  { key: 'refuelL', label: 'Quyildi L', d: 1, more: true },
  { key: 'drainL', label: "To'kildi L", d: 1 },
  { key: 'maxSpeed', label: 'Max km/s', d: 0, title: 'Eng yuqori tezlik, km/soat', more: true },
  { key: 'turnaroundMin', label: 'Aylanish daq', d: 0, title: "O'rtacha aylanish vaqti: hovlidan chiqqandan hovliga qaytguncha (ikkala hovli, GPS), daqiqa", more: true },
  { key: 'activeDays', label: 'Faol kunlar', d: 0, title: "Kamida 1 reys yoki 5 km bo'lgan kunlar", more: true },
];

const overNorm = (r) => r.fuelNorm && r.fuelPer100 != null && r.fuelPer100 > r.fuelNorm * 1.15;
const sum = (rows, k) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);

/** Fleet totals for the footer; shares and averages are weighted, not summed. */
export function vehicleTotals(rows) {
  const eh = sum(rows, 'engineHours');
  const idleW = rows.reduce((a, r) => a + (r.idleShare != null ? r.idleShare * (r.engineHours || 0) : 0), 0);
  const fuelRows = rows.filter((r) => r.fuelUsed != null);
  const fuelKm = sum(fuelRows.filter((r) => r.km), 'km');
  const fuel = sum(fuelRows.filter((r) => r.km), 'fuelUsed');
  // Turnaround is the cameras' (exit to next entry): weighted by the exits it was measured on, not by GPS reys.
  const ta = rows.filter((r) => r.turnaroundMin != null && r.turnaroundN);
  const taN = sum(ta, 'turnaroundN');
  const speeds = rows.map((r) => r.maxSpeed).filter((x) => x != null);
  return {
    trips: sum(rows, 'trips'), km: r1(sum(rows, 'km')), engineHours: r1(eh), idleShare: eh ? Math.round(idleW / eh) : null,
    fuelTrucks: fuelRows.length, fuelUsed: fuelRows.length ? r1(sum(fuelRows, 'fuelUsed')) : null, fuelPer100: fuelKm ? r1((fuel / fuelKm) * 100) : null,
    refuelL: r1(sum(rows, 'refuelL')), drainL: r1(sum(rows, 'drainL')), maxSpeed: speeds.length ? Math.max(...speeds) : null,
    turnaroundMin: taN ? Math.round(ta.reduce((a, r) => a + r.turnaroundMin * r.turnaroundN, 0) / taN) : null,
    activeDays: sum(rows, 'activeDays'), days: rows.length ? (rows[0].days || 0) * rows.length : 0,
  };
}

const WIDE = 'hisobotUstunlar';
const saved = () => { try { return localStorage.getItem(WIDE); } catch { return null; } };

/**
 * Sortable per-vehicle table inside `host`. Header click sorts (aria-sort), row click opens the vehicle.
 * `sortBy`: the column to start with; `button`: shows and hides the columns marked `more`, as this browser had it last.
 * Returns { set(rows), rows(), csv(name) }.
 */
export function vehicleTable(host, { emptyText = "Bu oraliqda ma'lumot yo'q", sortBy, button } = {}) {
  let data = [];
  const first = VCOLS.find((c) => c.key === sortBy);
  const by = (key) => ({ key, dir: key === 'label' ? 'asc' : 'desc' });
  let sort = by(first ? first.key : 'trips');
  let wide = !button || !!first?.more || saved() === '1';
  const cols = () => (wide ? VCOLS : VCOLS.filter((c) => !c.more));

  const cell = (c, r) => {
    if (c.key === 'label') return html`<td title="${r.gpsName && r.gpsName !== r.label ? `GPS'da: ${r.gpsName}` : null}">${truckCell(r)}</td>`;
    if (c.key === 'activeDays') return html`<td class="num">${num(r.activeDays)}<span class="muted">/${num(r.days)}</span></td>`;
    const v = r[c.key];
    let cls = 'num', title = '';
    if (c.key === 'fuelPer100' && overNorm(r)) { cls += ' warn-cell'; title = `Norma: ${num(r.fuelNorm, 1)} L/100 km (+${Math.round((r.fuelPer100 / r.fuelNorm - 1) * 100)}%)`; }
    if (c.key === 'drainL' && v > 0) { cls += ' warn-cell'; title = "Yoqilg'i to'kilgan"; }
    if (!v) cls += ' zero';
    // Nothing known, nothing poured in or drained: an empty cell, so that what did happen stands out.
    const none = v == null || (!v && ['refuelL', 'drainL'].includes(c.key));
    if (v == null && c.unknown) return html`<td class="${cls}" title="${c.unknown}">—</td>`;
    return html`<td class="${cls}" title="${title || null}">${none ? '' : num(v, v ? c.d : 0)}</td>`;
  };

  /** On a phone a truck is one line: the figure the list is sorted by, and its reys and km. */
  const short = (r) => {
    const c = VCOLS.find((x) => x.key === sort.key);
    const own = !['label', 'trips', 'km'].includes(c.key);
    const bad = (c.key === 'fuelPer100' && overNorm(r)) || (c.key === 'drainL' && r.drainL > 0);
    return html`<td class="m-only"><b class="${bad ? 'warn-cell' : ''}">${own ? num(r[c.key], c.d) : r.trips}</b> ${own ? c.label : 'reys'}<span>${own ? `${r.trips} reys, ` : ''}${num(r.km)} km</span></td>`;
  };

  const draw = () => {
    if (!data.length) { setHtml(host, html`<div class="empty">${emptyText}</div>`); return; }
    const rows = sortRows(data, sort.key, sort.dir);
    const t = vehicleTotals(data);
    const ariaSort = (c) => (c.key === sort.key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
    setHtml(host, html`<label class="m-only rp-sort"><span>Tartib</span><select aria-label="Tartib">${VCOLS.map((c) => html`<option value="${c.key}" ${c.key === sort.key ? 'selected' : ''}>${c.label}</option>`)}</select></label>
      <div class="table-wrap"><table class="table vtable as-rows">
      <thead><tr>${cols().map((c) => html`<th class="sortable${c.text ? '' : ' num'}" data-k="${c.key}" aria-sort="${ariaSort(c)}" tabindex="0" scope="col" title="${c.title || null}">${c.label}</th>`)}</tr></thead>
      <tbody>${rows.map((r) => html`<tr class="clickable" data-id="${r.id}" tabindex="0">${cols().map((c) => cell(c, r))}${short(r)}</tr>`)}</tbody>
      <tfoot><tr>${cols().map((c) => {
        if (c.key === 'label') return html`<td>Jami: ${rows.length} ta</td>`;
        if (c.key === 'activeDays') return html`<td class="num">${num(t.activeDays)}<span class="muted">/${num(t.days)}</span></td>`;
        return html`<td class="num">${num(t[c.key], c.d)}</td>`;
      })}</tr></tfoot>
    </table></div>`);
  };

  const toggle = (key) => {
    if (sort.key === key) sort.dir = sort.dir === 'asc' ? 'desc' : 'asc';
    else sort = by(key);
    draw();
    host.querySelector(`th[data-k="${key}"]`)?.focus();
  };
  const open = (tr) => { location.hash = `#/transport/${tr.dataset.id}`; };
  host.addEventListener('click', (e) => {
    const th = e.target.closest('th.sortable');
    if (th) return toggle(th.dataset.k);
    const tr = e.target.closest('tbody tr[data-id]');
    if (tr) open(tr);
    return undefined;
  });
  host.addEventListener('change', (e) => { if (e.target.closest('.rp-sort')) { sort = by(e.target.value); draw(); } });
  host.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const th = e.target.closest('th.sortable');
    const tr = e.target.closest('tbody tr[data-id]');
    if (th) { e.preventDefault(); toggle(th.dataset.k); } else if (tr && e.key === 'Enter') open(tr);
  });

  const name = () => { setHtml(button, html`${wide ? 'Kamroq ustun' : 'Yana ustunlar'} ${icon('down')}`); button.setAttribute('aria-expanded', String(wide)); };
  if (button) name();
  button?.addEventListener('click', () => {
    wide = !wide;
    try { localStorage.setItem(WIDE, wide ? '1' : ''); } catch { /* no storage: as it opens */ }
    if (!wide && VCOLS.find((c) => c.key === sort.key).more) sort = by('trips'); // never sorted by what can't be seen
    name();
    draw();
  });

  return {
    set(rows) { data = rows || []; draw(); },
    rows: () => data,
    csv(name) {
      const dec = (v, d) => (v == null ? '' : d ? String(v).replace('.', ',') : String(v));
      const header = ['Mashina', 'GPS nomi', ...VCOLS.slice(1).map((c) => c.label), "L/100 km normasi"];
      const rows = sortRows(data, sort.key, sort.dir).map((r) => [r.label, r.gpsName, ...VCOLS.slice(1).map((c) => (c.key === 'activeDays' ? `${r.activeDays}/${r.days}` : dec(r[c.key], c.d))), dec(r.fuelNorm, 1)]);
      const t = vehicleTotals(data);
      rows.push(['Jami', '', ...VCOLS.slice(1).map((c) => (c.key === 'activeDays' ? `${t.activeDays}/${t.days}` : dec(t[c.key], c.d))), '']);
      downloadCsv(name, header, rows);
    },
  };
}

// --- page ------------------------------------------------------------------------------------------

export default {
  async render(main, { query }) {
    let range = rangeFromQuery(query, 'today');
    let seq = 0;
    let alive = true;

    setHtml(main, html`<div class="page">
      ${reportBar('hisobot', ['repRange', 'repCsv', 'repPrint'])}
      <div class="print-only"><h2 id="repTitle"></h2><div class="small muted" id="repMade"></div></div>
      <section class="card figs-card"><div class="figs" id="repSum"></div><button class="btn btn-sm no-print" type="button" id="repMore" aria-controls="repTable"></button></section>
      <section class="card"><div id="repTable"><div class="empty">Yuklanmoqda…</div></div></section>
      <p class="small muted no-print" style="margin:0">Qizil: yoqilg'i to'kilgan yoki sarfi normadan 15% dan ko'p.</p>
    </div>`);

    const tableHost = $('#repTable', main);
    const table = vehicleTable(tableHost, { sortBy: query.sort, button: $('#repMore', main) });

    const load = async () => {
      const my = ++seq;
      $('#repTitle', main).textContent = `Hisobot: ${rangeText(range)}`;
      tableHost.classList.add('is-loading');
      try {
        const rows = await get(`/api/reports/vehicles?${qs(range)}`);
        if (!alive || my !== seq) return;
        table.set(rows);
        const t = vehicleTotals(rows);
        setHtml($('#repSum', main), html`${fig('pin', 'green', num(t.trips), '', 'Reys')}${fig('truck', 'blue', rows.filter((r) => r.trips || r.km >= 5).length, '', 'Mashina ishladi')}${fig('route', 'blue', num(t.km), 'km', 'Yurgan masofa')}
          ${t.fuelUsed ? fig('fuel', 'violet', num(t.fuelUsed), 'L', `Yoqilg'i, ${t.fuelTrucks} mashina`) : ''}${t.fuelPer100 ? fig('fuel', 'violet', num(t.fuelPer100, 1), 'L/100 km', "O'rtacha sarf") : ''}`);
        $('#repMade', main).textContent = `Tuzildi: ${when(Date.now())} · ${rows.length} ta mashina`;
      } catch (e) {
        if (alive && my === seq) toastError(e);
      } finally {
        if (my === seq) tableHost.classList.remove('is-loading');
      }
    };

    rangeControl($('#repRange', main), {
      presets: PRESETS,
      value: range,
      onChange: (r) => { range = r; replaceQuery('hisobot', range); load(); },
    });
    $('#repCsv', main).addEventListener('click', () => {
      if (!table.rows().length) return toastError(new Error("Eksport uchun ma'lumot yo'q"));
      return table.csv(`hisobot_${range.from}_${range.to}.csv`);
    });
    $('#repPrint', main).addEventListener('click', () => window.print());

    await load();
    return () => { alive = false; };
  },
};
