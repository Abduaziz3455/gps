// Mashina: one truck now (status, where, signal) and its day: numbers, track, trips, passes, fuel.
/* global L */
import { get, qs, state } from '../../api.js';
import { html, icon, setHtml, num, hm, dur, today, addDays, debounce, toastError } from '../../ui.js';
import { createMap, VehicleLayer } from '../../map.js';
import { loadLeaflet } from '../leaflet.js';
import { eventRow, shortAddress, truckHead, seg, wireSeg, timeRange, figures, patch, empty, keep, last } from '../parts.js';
import * as tg from '../telegram.js';

const DAY = 864e5, GAP = 10 * 60e3;
/** The day from midnight to midnight: when it drove, when it stood, when there was no signal. */
function dayStrip(track, day) {
  const start = Date.parse(`${day}T00:00:00+05:00`), pts = track.points;
  if (pts.length < 2) return '';
  const parts = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1][0], b = pts[i][0];
    if (b - a > GAP) continue; // silence is not driving
    const kind = pts[i - 1][4] === 'm' ? 'moving' : 'stopped', prev = parts.at(-1);
    if (prev && prev.kind === kind && prev.to === a) prev.to = b; else parts.push({ kind, from: a, to: b });
  }
  const pc = (ms) => ((ms / DAY) * 100).toFixed(2);
  const drove = parts.filter((p) => p.kind === 'moving').reduce((n, p) => n + p.to - p.from, 0) / 1000;
  return html`<section class="tg-card tg-day" role="img" aria-label="Kun davomida yurgan vaqti: ${dur(drove)}">
    <div class="tg-day-strip">${parts.map((p) => html`<i class="${p.kind}" title="${timeRange(p.from, p.to)}" style="left:${pc(p.from - start)}%;width:${pc(p.to - p.from)}%"></i>`)}</div>
    <div class="tg-day-axis">${[0, 6, 12, 18, 24].map((h) => html`<span>${h}</span>`)}</div>
    <div class="tg-day-key"><span class="status moving">Yurgan ${dur(drove)}</span><span class="status stopped">Turgan</span></div></section>`;
}

export default {
  async render(host, { params, query, setTitle }) {
    const id = Number(params[0]);
    let day = query.day === 'kecha' ? addDays(today(), -1) : today();
    const live = () => state.vehicles.get(id);
    if (!live()) {
      setHtml(host, empty("Bu transport ro'yxatda yo'q"));
      return null;
    }
    setTitle(live().label);

    setHtml(host, html`
      <section class="tg-card" data-now></section>
      ${seg([{ id: 'bugun', label: 'Bugun' }, { id: 'kecha', label: 'Kecha' }], day === today() ? 'bugun' : 'kecha')}
      <div data-nums></div>
      <div data-strip></div>
      <div class="tg-minimap" data-map></div>
      <div class="tg-body" data-day></div>`);
    const $ = (s) => host.querySelector(s);

    const drawNow = () => {
      const v = live();
      if (!v) return;
      setHtml($('[data-now]'), html`
        ${truckHead(v, v.lat != null ? html`<button class="btn" type="button" data-nav>Yo'l</button>` : '')}`);
    };

    // The map: the day's track, its stops, and the truck where it is now.
    drawNow();
    await loadLeaflet();
    if (!host.isConnected) return null; // left meanwhile
    const { map, destroy } = createMap($('[data-map]'), { editPlaces: false, zoom: 13 });
    const trackLayer = L.layerGroup().addTo(map);
    const layer = new VehicleLayer(map, { filter: (v) => v.id === id });
    layer.select(id);

    let fitted = null; // the day the map was last fitted to: news must not move a map someone is looking at
    const load = async () => {
      const asked = day, range = qs({ from: day, to: day });
      const answer = await Promise.all([
        get(`/api/vehicles/${id}/days?${range}`),
        get(`/api/vehicles/${id}/track?${qs({ day })}`),
        get(`/api/trips?${qs({ from: day, to: day, vehicle: id })}`),
        get(`/api/vehicles/${id}/events?${range}`),
      ]);
      keep(`v:${id}:${asked}`, answer);
      if (asked === day && host.isConnected) draw();
    };
    const draw = () => {
      const [days, track, trips, events] = last(`v:${id}:${day}`);
      const d = days.find((x) => x.day === day) || {};
      setHtml($('[data-nums]'), figures([
        ['Reys', d.trips ?? 0, '', 'pin', 'green'],
        ['Masofa', num(d.km ?? 0), 'km', 'route', 'blue'],
        // null: its GPS device says the engine is always on (src/analytics.js), so its hours aren't known.
        d.engineHours !== null && ['Motor', num(d.engineHours ?? 0, 1), 'soat', 'clock', 'violet'],
        d.fuelUsed != null && ['Sarf', num(d.fuelUsed), 'L', 'fuel', 'amber'],
        d.refuelL > 0 && ['Quyildi', num(d.refuelL), 'L', 'fuel', 'green'],
        d.drainL > 0 && ["To'kildi", num(d.drainL), 'L', 'alert', 'red'],
      ]));
      setHtml($('[data-strip]'), dayStrip(track, day));

      trackLayer.clearLayers();
      const pts = track.points.map((p) => [p[1], p[2]]);
      if (pts.length > 1) L.polyline(pts, { color: '#2a78d6', weight: 4, opacity: 0.85 }).addTo(trackLayer);
      for (const s of track.stops) {
        L.marker([s.lat, s.lng], { icon: L.divIcon({ className: '', html: '<div class="stop-marker"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }), keyboard: false })
          .bindTooltip(`${timeRange(s.start, s.end)} · ${dur(((s.end || Date.now()) - s.start) / 1000)}`).addTo(trackLayer);
      }
      layer.sync();
      const v = live();
      const all = v?.lat != null && day === today() ? [...pts, [v.lat, v.lng]] : pts;
      if (fitted === day) { /* as the person left it */ } else if (all.length) map.fitBounds(L.latLngBounds(all), { padding: [24, 24], maxZoom: 15, animate: false });
      else if (v?.lat != null) map.setView([v.lat, v.lng], 14);
      fitted = day;

      const tripRow = (t) => {
        const to = t.destination ? t.destination.name || shortAddress(t.destination.address || '') || 'Nomsiz joy' : '';
        return html`<div class="tg-trip">${patch('pin', t.state === 'open' ? 'blue' : 'green')}
          <span class="tg-row-main"><span>${to || html`<span class="muted">${t.near ? 'zavod yonida' : 'manzil aniqlanmadi'}</span>`}</span>
            <span class="small muted">${t.startT ? hm(t.startT) : '?'}–${t.endT ? hm(t.endT) : t.state === 'open' ? html`<span class="pill info">yo'lda</span>` : '?'}${[t.km != null && `${num(t.km, 1)} km`, t.durationS && dur(t.durationS), t.fuelUsed != null && `${num(t.fuelUsed)} L`].filter(Boolean).map((x) => ` · ${x}`)}</span></span>
          ${t.outEventId ? html`<a class="tg-trip-ev" href="#/e/${t.outEventId}" aria-label="Chiqish rasmi">${icon('camera')}</a>` : ''}
        </div>`;
      };
      const passes = events.gate.filter((g) => g.status !== 'vetoed');
      const part = (title, rows) => (rows.length ? html`<section class="tg-section"><h2 class="tg-h">${title}</h2><div class="tg-list">${rows}</div></section>` : '');
      setHtml($('[data-day]'), html`
        ${trips.trips.length ? part('Reyslar', trips.trips.map(tripRow)) : empty("Reys yo'q")}
        ${part("Yoqilg'i", events.fuel.map((f) => html`<div class="tg-trip">${patch('fuel', f.kind === 'drain' ? 'red' : 'green')}
          <span class="tg-row-main">${f.kind === 'drain' ? html`<b class="bad-text">To'kildi ${num(f.litres)} L</b>` : html`<b>Quyildi ${num(f.litres)} L</b>`}</span><span class="tg-row-side tg-time">${hm(f.t)}</span></div>`))}
        ${part("Darvozadan o'tishlar", passes.map((g) => eventRow(g, { known: true })))}`);
    };

    const open = () => { if (last(`v:${id}:${day}`)) draw(); else $('[data-day]').replaceChildren(); return load(); };

    wireSeg(host, (v) => {
      day = v === 'kecha' ? addDays(today(), -1) : today();
      history.replaceState(null, '', `#/v/${id}${v === 'kecha' ? '?day=kecha' : ''}`);
      open().catch(toastError);
    });
    host.addEventListener('click', (e) => {
      const v = live();
      if (e.target.closest('[data-nav]') && v?.lat != null) tg.openMaps(v);
    });

    const reload = debounce(() => { if (day === today()) load().catch(() => {}); }, 1500);
    const offs = [
      state.on('vehicles:changed', (ids) => { if (!ids || ids.includes(id)) { drawNow(); layer.sync([id]); } }),
      state.on('trips', reload),
      state.on('woke', reload),
      state.on('gate', (ev) => { if (ev.vehicleId === id) reload(); }),
      state.on('gate:update', (ev) => { if (ev.vehicleId === id) reload(); }),
    ];
    const done = () => { offs.forEach((off) => off()); destroy(); };
    if (last(`v:${id}:${day}`)) open().catch(() => {}); // the last answer is on screen already
    else try { await open(); } catch (e) { done(); throw e; }
    return done;
  },
};
