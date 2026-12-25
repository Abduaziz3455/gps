// Transport: one truck. What it does now, one of its days (figures, a coloured strip, the way on a map, trips and stops
// in words), and its last 14 days. Without a truck in the address: all of them (trucks.js).
/* global L */
import { get, state } from '../api.js';
import { $, addDays, dayLabel, dur, esc, hm, html, icon, isDay, num, setHtml, shortDay, toastError, today, when } from '../ui.js';
import { createMap } from '../map.js';
import { barChart, responsive } from '../charts.js';
import { art, patch, plate } from '../art.js';
import { redraw, statusText } from '../fleet.js';
import { dayPicker } from '../daypick.js';
import { dayParts, dayRuns, reportParts } from '../day.js';
import { closePanelOf, distanceM, inYard, nameAt, placeAt, placePanel, shortAddress, whereText, yards } from '../places.js';
import { latin } from '../latin.js';
import trucks from './trucks.js';

const MIN = 60e3, HOUR = 3600e3;
const QUIET_MS = 10 * MIN; // a signal older than this: the page says when it came
const REFRESH_MS = 2 * MIN; // today goes on while the page is open

const dayStart = (day) => Date.parse(`${day}T00:00:00+05:00`);
/** The yard a point is in; standing, also on its street or by its gate (as in src/trips.js). */
function yardAt(lat, lng, standing) {
  for (const y of yards()) if (distanceM(lat, lng, y.lat, y.lng) <= (!standing ? y.radiusM : y.main ? 500 : y.radiusM + 100)) return y.name;
  return null;
}

/** The period's averages, by the same rules as the Tahlil page. Null: the numbers couldn't be loaded. */
function averages(s) {
  if (!s) return '';
  const over = s.fuelNorm && s.fuelPer100 != null && s.fuelPer100 > s.fuelNorm * 1.15;
  return html`<span id="tileUse" title="Kamida 1 reys yoki 5 km bo'lgan kunlar"><b>${s.activeDays}</b>kun ishladi (${s.utilization ?? '—'}%)</span>
    ${s.fuelPer100 != null ? html`<span id="tileFuel100"><b class="${over ? 'over' : ''}">${num(s.fuelPer100, 1)}</b>L/100 km${s.fuelNorm ? `, norma ${num(s.fuelNorm, 1)}` : ''}</span>` : ''}`;
}

export default {
  async render(main, { params, query }) {
    const id = Number(params[0]);
    if (!id || !state.vehicles.has(id)) return trucks.render(main, { query });
    const me = () => state.vehicles.get(id) || v0;
    const v0 = state.vehicles.get(id);
    let day = isDay(query.day) && query.day <= today() ? query.day : today();
    const all = [...state.vehicles.values()].sort((a, b) => a.label.localeCompare(b.label));

    setHtml(main, html`
      <div class="page tp">
        <section class="card tp-head" id="infoCard"></section>
        <section class="card tp-day"><div class="tp-day-top"><div id="dayBox"></div><div class="tp-nums" id="dayNums"></div></div>
          <div class="tp-strip" id="stripCard" hidden></div></section>
        <div class="tp-main">
          <section class="card map-card tp-map" id="vmapCard"><div class="vmap" id="vmap"></div></section>
          <section class="card tp-log"><div class="card-head"><h2>Kun davomida</h2></div><div id="timeline"></div></section>
        </div>
        <div class="tp-main">
          <section class="card" id="chCard"><div class="card-head"><h2>Oxirgi 14 kun</h2><span class="spacer"></span><a class="small" href="#/reyslar?vehicle=${id}" id="vTrips">Reyslar ro'yxati</a>
            <div class="seg" id="chWhat"><button type="button" data-v="km" aria-pressed="true">Km</button><button type="button" data-v="trips" aria-pressed="false">Reys</button></div></div>
            <div class="card-body"><div id="ch14"></div><div class="sum" id="avgTiles"></div></div></section>
          <section class="card" id="placesCard" hidden></section>
        </div>
      </div>`);

    const { map, destroy } = createMap($('#vmap', main), { zoom: 12 });
    const wayLayer = L.layerGroup().addTo(map);
    const stopsLayer = L.layerGroup().addTo(map);
    let disposeChart = null;
    let what = 'km';
    let data = null; // the day as loaded: track, events, days, summary, trips, report

    // --- the truck now ---
    const chooser = html`<select id="vSel" aria-label="Boshqa mashina" title="Boshqa mashina">${all.map((v) => html`<option value="${v.id}" ${v.id === id ? 'selected' : ''}>${v.label}</option>`)}</select>`;
    setHtml($('#infoCard', main), html`<div class="tk-pic" id="tpPic"></div><div class="tp-id"><span class="tp-plate"><span id="tpPlate"></span>${icon('down', 'tp-more')}${chooser}</span><div class="tp-now" id="tpNow"></div></div>
      ${v0.cameraOnly ? '' : html`<a class="btn btn-primary" id="liveLink" href="#/xarita?v=${id}">${icon('map')}<span>Jonli xaritada</span></a>`}`);
    function renderNow() {
      const v = me();
      const quiet = v.recordTime && Date.now() - v.recordTime > QUIET_MS;
      $('#tpPic', main).className = `tk-pic ${v.cameraOnly ? '' : v.status}`;
      redraw($('#tpPic', main), art(v.type, v.cameraOnly ? 'stopped' : v.status));
      redraw($('#tpPlate', main), plate(v.label, 'large'));
      redraw($('#tpNow', main), html`${v.cameraOnly ? html`<span class="pill">Faqat kamera</span><span>GPS trekeri yo'q: reyslar darvoza kameralari bo'yicha hisoblanadi</span>` : html`
        <span class="status ${v.status}">${statusText(v)}</span><span title="${v.address || ''}">${icon('pin')} ${whereText(v) || "Joy noma'lum"}</span>
        ${quiet ? html`<span>${icon('clock')} Oxirgi signal ${when(v.recordTime)}</span>` : ''}`}
        ${v.driver ? html`<span>${icon('user')} Haydovchi: ${v.driver}</span>` : ''}
        ${v.gpsName && v.gpsName !== v.label && !v.cameraOnly ? html`<span>GPS'da: ${v.gpsName}</span>` : ''}
        ${v.plate && v.plate !== v.label ? html`<span>Raqami: ${v.plate}</span>` : ''}`);
    }

    // --- the day ---
    const until = () => Math.min(dayStart(day) + 24 * HOUR, Date.now());
    /** Its parts: from the positions, or from GoGPS's report when there are none that old. */
    const parts = () => (data.track.points.length > 1 ? dayParts(data.track.points, data.track.stops, { from: dayStart(day), to: until(), yardAt }) : reportParts(data.report || {}));

    /** Where a stop was: a place's name, or its street from GoGPS's report. */
    function stopName(s) {
      const named = s.lat != null && nameAt(s.lat, s.lng);
      if (named) return named;
      if (s.address) return shortAddress(s.address);
      const end = s.end ?? until();
      const over = (x) => Math.min(end, x.end || end) - Math.max(s.start, x.start);
      const same = (data.report?.stops || []).filter((x) => x.address && over(x) > 0).sort((a, b) => over(b) - over(a))[0];
      return same ? shortAddress(same.address) : null;
    }

    function renderNums() {
      const d = data.days.find((x) => x.day === day) || {};
      const f = (name, tone, value, unit, label, title = '') => html`<div class="tp-num" title="${title}">${patch(name, tone)}<span><b>${value}${unit ? html`<small>${unit}</small>` : ''}</b><span>${label}</span></span></div>`;
      const idle = d.engineHours && d.idleHours ? Math.min(100, Math.round((d.idleHours / d.engineHours) * 100)) : null;
      setHtml($('#dayNums', main), html`${f('pin', 'green', d.trips ?? 0, '', 'Reys', d.firstOut ? `Birinchi chiqish ${hm(d.firstOut)}` : '')}
        ${f('route', 'blue', num(d.km, 1), 'km', 'Yurgan masofa', [d.maxSpeed ? `Eng yuqori tezlik ${Math.round(d.maxSpeed)} km/soat` : '', d.odometer ? `Probeg ${num(d.odometer)} km` : ''].filter(Boolean).join(', '))}
        ${d.engineHours ? f('truck', 'blue', num(d.engineHours, 1), 'soat', 'Motor ishladi') : ''}
        ${idle != null ? f('clock', 'amber', num(d.idleHours, 1), 'soat', `Salt ishladi, ${idle}%`, "Motor yoniq, mashina joyida turgan vaqt") : ''}
        ${d.fuelUsed != null ? f('fuel', 'violet', num(d.fuelUsed, 1), 'L', "Yoqilg'i sarfi", d.refuelL ? `Quyildi ${num(d.refuelL)} L` : '') : ''}`);
    }

    /** The day on one line. From 6 to 20 o'clock, or as much longer as the truck worked. */
    function renderStrip(ps) {
      const box = $('#stripCard', main);
      box.hidden = !ps.length;
      if (!ps.length) return;
      const work = ps.filter((p) => p.kind === 'go' || p.kind === 'stop');
      const h = (t) => (t - dayStart(day)) / HOUR;
      let a = Math.min(6, Math.floor(h(work[0]?.start ?? Infinity))), b = Math.max(20, Math.ceil(h(work.at(-1)?.end ?? 0)));
      const step = b - a <= 14 ? 2 : 4;
      a = Math.max(0, Math.floor(a / step) * step); b = Math.min(24, Math.ceil(b / step) * step);
      const x = (t) => Math.min(100, Math.max(0, ((h(t) - a) / (b - a)) * 100));
      const seen = ps.filter((p) => p.kind !== 'none' && x(p.end) > x(p.start));
      const name = (p) => (p.kind === 'yard' ? p.name : p.kind === 'stop' ? stopName(p.stop) || "Noma'lum joy" : "Yo'lda");
      /** How long in all, the whole day through (the line may begin at 6). */
      const key = (kind, text) => { const ms = ps.reduce((sum, p) => sum + (p.kind === kind ? p.end - p.start : 0), 0); return ms >= MIN ? html`<span class="k ${kind}" title="Kun boshidan (00:00)">${text} <b>${dur(ms / 1000)}</b></span>` : ''; };
      setHtml(box, html`<div class="strip">${seen.map((p) => {
        const w = x(p.end) - x(p.start);
        return html`<i class="${p.kind}" style="left:${x(p.start).toFixed(2)}%;width:${w.toFixed(2)}%" title="${name(p)}, ${hm(p.start)}–${hm(p.end)} (${dur((p.end - p.start) / 1000)})">${p.kind !== 'go' && w > 6 ? html`<span>${name(p)}</span>` : ''}</i>`;
      })}${day === today() ? html`<em style="left:${x(Date.now()).toFixed(2)}%" title="Hozir ${hm(Date.now())}"></em>` : ''}</div>
        <div class="strip-hours">${Array.from({ length: (b - a) / step + 1 }, (_, i) => a + i * step).map((k) => html`<span style="left:${((k - a) / (b - a)) * 100}%">${String(k).padStart(2, '0')}:00</span>`)}</div>
        <div class="strip-key">${key('yard', 'Hovlida')}${key('go', "Yo'lda")}${key('stop', 'Manzilda')}</div>`);
    }

    /** What the day was made of, the newest first: stays in the yards, trips with where they went, fuel, alerts. */
    function renderLog(ps) {
      const box = $('#timeline', main);
      const runs = dayRuns(ps);
      const now = day === today();
      const photos = data.events.gate.filter((g) => g.status !== 'vetoed');
      const photo = (dir, t) => {
        const g = photos.filter((x) => x.direction === dir && !x.used && Math.abs(x.t - t) < 20 * MIN).sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))[0];
        if (g) g.used = true;
        return g ? pictureLink(g) : '';
      };
      const items = runs.map((r, i) => {
        const long = dur((r.end - r.start) / 1000), last = now && i === runs.length - 1 && Date.now() - r.end < 5 * MIN;
        if (r.kind === 'yard') return { t: r.start, cls: 'yard', now: last, title: r.name, sub: last ? `Shu yerda, ${long}` : `${long} turdi`, side: i ? photo('in', r.start) : '' };
        // Where it went: the named places it stood at, or the longest stop.
        const stops = r.stops.map((p) => ({ name: stopName(p.stop), place: p.stop.lat != null ? placeAt(p.stop.lat, p.stop.lng) : null, start: p.start, end: p.end }));
        const named = [...new Set(stops.filter((s) => s.place?.countsTrip).map((s) => s.name))];
        const longest = [...stops].sort((a, b) => (b.end - b.start) - (a.end - a.start))[0];
        const from = runs[i - 1]?.name, to = runs[i + 1]?.name;
        const to2 = named.length ? named.slice(0, 2).join(', ') + (named.length > 2 ? ` va yana ${named.length - 2} joy` : '') : longest ? longest.name || "Noma'lum joy" : from && to && from !== to ? `${from} dan ${to} ga` : last ? '' : "To'xtamay aylandi";
        const on = last && ps.at(-1).kind === 'go';
        const trip = data.trips.find((x) => x.km != null && Math.abs((x.startT ?? x.endT) - (x.startT ? r.start : r.end)) < 10 * MIN && x.endT != null && Math.abs(x.endT - r.end) < 10 * MIN);
        const stood = stops.reduce((s, x) => s + x.end - x.start, 0);
        const km = trip?.km ?? r.m / 1000;
        return {
          t: r.start, cls: 'go', now: last, title: [to2, last ? (on ? "hozir yo'lda" : 'hozir shu yerda') : ''].filter(Boolean).join(', ').replace(/^h/, 'H'),
          sub: [stood ? `${dur(stood / 1000)} turdi` : '', km >= 0.5 ? `${num(km, 1)} km` : '', long].filter(Boolean).join(', '), side: i ? photo('out', r.start) : '',
          more: stops.length > 1 ? stops.map((s) => html`<li><time>${hm(s.start)}</time>${s.name || "Noma'lum joy"}, ${dur((s.end - s.start) / 1000)}</li>`) : null,
        };
      });
      for (const f of data.events.fuel) items.push({ t: f.t, cls: f.kind === 'refuel' ? 'fuel' : 'bad', title: f.kind === 'refuel' ? `Yoqilg'i quyildi: ${Math.round(f.litres)} L` : `Yoqilg'i to'kildi: ${Math.round(f.litres)} L` });
      const drained = (t) => data.events.fuel.some((f) => f.kind === 'drain' && Math.abs(f.t - t) < HOUR);
      for (const a of data.events.alerts) if (!(/to'kil/i.test(a.title) && drained(a.t))) items.push({ t: a.t, cls: 'warn', title: a.title.replace(`: ${v0.label}`, ''), sub: latin(a.body) });
      for (const g of photos) if (!g.used) items.push({ t: g.t, cls: 'yard', title: `Kamera: ${g.direction === 'in' ? 'kirdi' : 'chiqdi'}`, side: pictureLink(g) });
      for (const g of photos) delete g.used;
      items.sort((a, b) => b.t - a.t);
      const open = [...box.querySelectorAll('details[open]')].map((d) => d.dataset.t);
      redraw(box, items.length ? html`<ol class="day-log">${items.map((x) => html`<li class="${x.cls} ${x.now ? 'now' : ''}"><time>${x.t <= dayStart(day) ? '00:00' : hm(x.t)}</time><div><b>${x.title}</b>${x.sub ? html`<span>${x.sub}</span>` : ''}
        ${x.more ? html`<details data-t="${x.t}"><summary>${x.more.length} joyda to'xtadi</summary><ul>${x.more}</ul></details>` : ''}</div>${x.side || ''}</li>`)}</ol>` : html`<div class="empty">${dayLabel(day)}: ma'lumot yo'q</div>`);
      for (const t of open) box.querySelector(`details[data-t="${t}"]`)?.setAttribute('open', '');
    }
    const pictureLink = (g) => html`<a class="round-btn soft" href="#/darvoza?event=${g.id}" title="Darvoza rasmi" aria-label="Darvoza rasmi, ${hm(g.t)}">${icon('camera')}</a>`;

    // --- the map ---
    /** "10:05–10:40 (35 daq)". A stop still going on when the day's samples end only runs until "now" on today's page. */
    function stopSpan(s) {
      const open = !s.end && day === today();
      const end = s.end || (open ? Date.now() : data.track.points.at(-1)?.[0] || s.start);
      return `${hm(s.start)}–${open ? 'hozir' : hm(end)} (${dur((end - s.start) / 1000)})`;
    }
    /** The owner marks a stop as a place, or changes the place it is already in. The yard already has a name. */
    function openPanel(s) {
      const place = placeAt(s.lat, s.lng);
      placePanel({ host: $('#vmapCard', main), map, lat: place?.lat ?? s.lat, lng: place?.lng ?? s.lng, place, note: `To'xtash ${stopSpan(s)}` });
    }
    function drawStops() {
      stopsLayer.clearLayers();
      for (const s of data?.track.stops || []) {
        const where = nameAt(s.lat, s.lng);
        const canMark = state.isOwner && !inYard(s.lat, s.lng);
        const m = L.marker([s.lat, s.lng], { icon: L.divIcon({ className: '', html: '<div class="stop-marker"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }) })
          .bindTooltip(`To'xtash ${stopSpan(s)}${where ? ` · ${esc(where)}` : ''}${canMark ? `<br><span class="small">Bosing: ${where ? 'joyni tahrirlash' : 'joy sifatida belgilash'}</span>` : ''}`)
          .addTo(stopsLayer);
        if (canMark) m.on('click', () => openPanel(s));
      }
    }
    function drawWay(move) {
      wayLayer.clearLayers();
      const { points } = data.track;
      const pts = points.map((p) => [p[1], p[2]]);
      if (pts.length > 1) {
        const dot = (at, fillColor, text) => L.circleMarker(at, { radius: 6, color: '#fff', weight: 2, fillColor, fillOpacity: 1 }).bindTooltip(text).addTo(wayLayer);
        L.polyline(pts, { color: '#2a78d6', weight: 4, opacity: 0.85 }).addTo(wayLayer);
        dot(pts[0], '#0ca30c', `Boshlanish ${hm(points[0][0])}`);
        dot(pts.at(-1), '#d03b3b', `Oxirgi nuqta ${hm(points.at(-1)[0])}`);
        if (move) map.fitBounds(L.latLngBounds(pts), { padding: [30, 30] });
      } else if (move && me().lat != null) map.setView([me().lat, me().lng], 14);
      drawStops();
    }

    // --- 14 days ---
    function renderChart() {
      disposeChart?.();
      const km = what === 'km', box = $('#ch14', main);
      disposeChart = responsive(box, () => barChart(box, data.days.map((x) => ({ label: shortDay(x.day), value: km ? Math.round(x.km) : x.trips, on: x.day === day, tip: `<b>${esc(dayLabel(x.day))}</b>: ${km ? `${num(x.km, 1)} km` : `${x.trips} reys`}` })),
        { height: 180, unit: km ? 'km' : 'reys', whole: !km, valueLabels: true, onPick: (i) => { const to = data.days[i].day; if (to !== day) { setDay(to); day = to; load(); } } }));
    }
    async function renderPlaces() {
      const box = $('#placesCard', main);
      if (!state.places.length) { box.hidden = true; return; }
      const asked = day;
      const list = await get(`/api/vehicles/${id}/places?from=${addDays(day, -13)}&to=${day}`).catch(() => null);
      if (!list || asked !== day || !box.isConnected) return;
      box.hidden = false;
      const most = Math.max(1, ...list.map((p) => p.trips));
      setHtml(box, html`<div class="card-head"><h2>Ko'p boradigan joylar</h2><span class="spacer"></span><a class="small" href="#/joylar">Barchasi</a></div>
        ${list.length ? html`<div class="bars">${list.slice(0, 7).map((p) => html`<a href="#/joylar?place=${p.id}" title="Oxirgi marta ${when(p.lastAt)}"><span>${p.name}</span><i><u style="width:${(p.trips / most) * 100}%"></u></i><b>${p.trips}</b></a>`)}</div>` : html`<div class="empty">Belgilangan joylarga bormagan</div>`}`);
    }

    // --- loading ---
    let turn = 0;
    /** `quiet`: today goes on; the map stays where the user left it. */
    async function load(quiet = false) {
      const mine = ++turn;
      const asked = day;
      const from14 = addDays(day, -13);
      if (!quiet) {
        history.replaceState(null, '', `#/transport/${id}?day=${day}`);
        data = null;
        closePanelOf(map);
        wayLayer.clearLayers(); stopsLayer.clearLayers();
        redraw($('#timeline', main), html`<div class="empty">Yuklanmoqda…</div>`);
      }
      const extra = (p) => p.catch(() => null); // the page works without it
      try {
        const [track, events, days, summary, trips] = await Promise.all([
          get(`/api/vehicles/${id}/track?day=${asked}`),
          get(`/api/vehicles/${id}/events?from=${asked}&to=${asked}`),
          get(`/api/vehicles/${id}/days?from=${from14}&to=${asked}`),
          extra(get(`/api/vehicles/${id}/summary?from=${from14}&to=${asked}`)),
          extra(get(`/api/trips?from=${addDays(asked, -1)}&to=${asked}&vehicle=${id}&all=1`)),
        ]);
        if (mine !== turn || !main.isConnected) return;
        data = { track, events, days, summary, trips: trips?.trips || [], report: quiet ? data?.report : null };
      } catch (e) {
        if (mine !== turn) return;
        if (!quiet) { toastError(e); redraw($('#timeline', main), html`<div class="empty">Yuklab bo'lmadi</div>`); }
        return;
      }
      const ps = parts();
      renderNums();
      renderStrip(ps);
      if (ps.length || data.events.fuel.length || data.events.gate.length) renderLog(ps);
      drawWay(!quiet);
      if (!quiet) { renderChart(); setHtml($('#avgTiles', main), averages(data.summary)); renderPlaces(); }
      // GoGPS's own report, slower and not always there: the streets of the stops, and the days before our positions.
      const report = await extra(get(`/api/vehicles/${id}/stops?day=${asked}`));
      if (mine !== turn || !main.isConnected) return;
      if (report) data.report = report;
      const again = parts();
      renderStrip(again);
      renderLog(again);
    }

    const setDay = dayPicker($('#dayBox', main), { value: day, ids: ['vDay', 'prevDay', 'nextDay'], onChange: (d) => { day = d; load(); } });
    $('#vSel', main).onchange = (e) => { location.hash = `#/transport/${e.target.value}?day=${day}`; };
    $('#chWhat', main).addEventListener('click', (e) => {
      const b = e.target.closest('[data-v]');
      if (!b || !data) return;
      what = b.dataset.v;
      for (const x of $('#chWhat', main).children) x.setAttribute('aria-pressed', String(x === b));
      renderChart();
    });
    const off = state.on('vehicles:changed', (ids) => { if (!ids || ids.includes(id)) renderNow(); });
    // A place changed: new names and counts, without moving the map or reloading the day.
    const offPlaces = state.on('places:changed', () => {
      renderNow();
      if (!data) return;
      drawStops(); renderPlaces();
      const ps = parts();
      renderStrip(ps); renderLog(ps);
    });
    const every = setInterval(() => { renderNow(); if (data && day === today() && !document.hidden) load(true); }, REFRESH_MS);
    renderNow();
    await load();
    return () => { turn++; off(); offPlaces(); clearInterval(every); disposeChart?.(); destroy(); };
  },
};
