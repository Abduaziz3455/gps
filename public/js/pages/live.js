// Jonli xarita: the map over the whole page, the trucks in a list on it, a card for the chosen one.
/* global L */
import { get, state } from '../api.js';
import { $, $$, html, setHtml, icon, when, num, hm, today, STATUS, debounce, esc } from '../ui.js';
import { createMap, VehicleLayer } from '../map.js';
import { cameFrom, nameAt, whereText, yards } from '../places.js';
import { art, plate } from '../art.js';
import { ORDER, SHORT, byStatus, redraw, speedText, statusCounts, statusText } from '../fleet.js';

const FILTER_KEY = 'tbb_live_filter';
const QUIET_MS = 10 * 60e3; // a signal older than this: the card says when it came

export default {
  async render(main, { query }) {
    let filter = null;
    try { filter = sessionStorage.getItem(FILTER_KEY) || null; } catch { /* ignore */ }
    let selected = query.v ? Number(query.v) : null;
    let follow = false;
    let track = null;

    main.innerHTML = String(html`
      <div class="live">
        <section class="live-side" aria-label="Transportlar">
          <div class="map-figs" id="fchips"></div>
          <div class="vlist" id="vlist" role="listbox" aria-label="Transportlar ro'yxati"></div>
        </section>
        <section class="map-wrap">
          <div class="map" id="map"></div>
          <div class="map-tools">
            <button class="btn" id="fitBtn" title="Barcha transportlar">${icon('fit')}<span>Hammasi</span></button>
            <button class="btn" id="yardBtn" title="Hovlilar">${icon('home')}<span>Hovli</span></button>
          </div>
          <aside class="drawer" id="drawer" hidden></aside>
        </section>
      </div>`);

    const list = $('#vlist', main);
    const chips = $('#fchips', main);
    const drawer = $('#drawer', main);
    const side = $('.live-side', main);

    const { map, destroy } = createMap($('#map', main), { zoomAt: 'bottomright', calm: matchMedia('(max-width: 699px)').matches });
    /** What the list and the card cover of the map, px from each side: what is looked at goes in the middle of the rest. */
    const covered = () => {
      const m = map.getContainer().getBoundingClientRect(), s = side.getBoundingClientRect(), d = drawer.getBoundingClientRect();
      const over = (r) => r.width && r.top < m.bottom - 20 && r.bottom > m.top + 20;
      return {
        left: over(s) ? s.right - m.left : 0,
        right: over(d) && d.left > m.left + 40 ? m.right - d.left : 0,
        bottom: over(d) && d.left <= m.left + 40 ? Math.max(0, m.bottom - d.top) : 24, // the buttons
      };
    };
    const layer = new VehicleLayer(map, { onClick: (id) => select(id, false), filter: (v) => !filter || v.status === filter, trail: true, onWay, covered });
    const centre = (v, zoom = map.getZoom()) => {
      const c = covered();
      map.setView(map.unproject(map.project([v.lat, v.lng], zoom).add([(c.right - c.left) / 2, (c.bottom - 24) / 2]), zoom), zoom, { animate: true });
    };
    /** A truck was pressed and its way is known: all of it in view, with where it comes from. */
    function onWay(first) {
      renderDrawer(); // first: its height counts for the view
      if (!first) return;
      const v = state.vehicles.get(selected);
      fitted = true; // the opening view would take the map away from it
      if (layer.way.all.length) layer.show(layer.way.all, 16); else if (v?.lat != null) centre(v, Math.max(map.getZoom(), 14));
    }
    layer.sync();
    let fitted = false;

    function renderChips() {
      const c = statusCounts();
      redraw(chips, html`${Object.keys(ORDER).map((k) => html`
        <button class="fchip" data-f="${k}" aria-pressed="${filter === k}" title="${STATUS[k]}"><b>${c[k]}</b><span class="status ${k}">${SHORT[k]}</span></button>`)}`);
    }

    const rowHtml = (v) => html`<button class="vrow truck-row ${v.status}" role="option" data-id="${v.id}" aria-selected="${selected === v.id}">${art(v.type, v.status)}
      <span class="truck-row-main"><span class="vname">${plate(v.label)}</span><span class="vwhere">${whereText(v) || "Joy noma'lum"}</span></span>
      <span class="truck-row-side">${v.status === 'moving' ? (v.speed >= 1 ? html`<b>${num(v.speed)}</b> km/soat` : speedText(v)) : html`<span class="status ${v.status}">${SHORT[v.status]}</span>`}</span></button>`;

    /** Those at work first, then those standing in the yards. No tracker (camera-only, or removed from GoGPS): not on a live map. */
    function renderList() {
      const vs = [...state.vehicles.values()].filter((v) => v.inGps && (!filter || v.status === filter)).sort(byStatus);
      const group = (key, title, trucks) => (trucks.length ? html`<div role="group" aria-labelledby="g-${key}"><h3 id="g-${key}">${title} <span class="count">${trucks.length}</span></h3>${trucks.map(rowHtml)}</div>` : '');
      redraw(list, vs.length ? html`${group('out', 'Hovlidan tashqarida', vs.filter((v) => !v.yard))}${group('yard', html`${icon('home')} Hovlida`, vs.filter((v) => v.yard))}` : html`<div class="empty">Transport topilmadi</div>`);
    }

    function renderDrawer() {
      const v = state.vehicles.get(selected);
      if (!v) { drawer.hidden = true; return; }
      drawer.hidden = false;
      const fuel = v.today.fuelLevel != null ? [v.today.fuelLevel, 'L bakda'] : v.today.fuel != null ? [v.today.fuel, 'L sarfladi'] : null;
      const quiet = v.recordTime && Date.now() - v.recordTime > QUIET_MS;
      redraw(drawer, html`<div class="tk-card">
          <button class="icon-btn tk-close" id="dClose" aria-label="Yopish">${icon('close')}</button>
          <div class="tk-pic ${v.status}">${art(v.type, v.status)}</div>
          <div class="tk-id"><h2>${plate(v.label, 'large')}</h2><span class="status ${v.status}">${statusText(v)}</span></div>
          ${v.driver ? html`<p class="tk-where tk-driver" title="Haydovchi">${icon('user')}<span>${v.driver}</span></p>` : ''}
          <p class="tk-where" title="${v.address || ''}">${icon('pin')}<span>${whereText(v) || "Joy noma'lum"}${quiet ? html`<small>Oxirgi signal: ${when(v.recordTime)}</small>` : ''}</span></p>
          ${layer.way.from ? html`<p class="tk-where tk-from">${icon('route')}<span>${cameFrom(layer.way.from)}</span></p>` : ''}
          <div class="tk-nums"><span><b>${v.today.trips}</b>reys</span><span><b>${num(v.today.km)}</b>km</span>${fuel ? html`<span><b>${num(fuel[0])}</b>${fuel[1]}</span>` : ''}</div>
          <div class="tk-acts">
            <button class="btn" id="dFollow" aria-pressed="${follow}">${icon('target')}<span>${follow ? 'Kuzatilmoqda' : 'Kuzatish'}</span></button>
            <button class="btn" id="dTrack" aria-pressed="${!!track}">${icon('route')}<span>${track ? 'Izni yashirish' : 'Bugungi iz'}</span></button>
            <a class="btn btn-primary" href="#/transport/${v.id}">Mashina sahifasi</a>
          </div>
          ${track ? html`<p id="trackInfo" class="small muted">${track.info}</p>` : ''}
        </div>`);
    }

    drawer.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (b?.id === 'dClose') select(null);
      if (b?.id === 'dTrack') toggleTrack(selected);
      if (b?.id === 'dFollow') {
        follow = !follow;
        const v = state.vehicles.get(selected);
        if (follow && v?.lat != null) centre(v);
        renderDrawer();
      }
    });

    async function toggleTrack(id) {
      if (track) { track.layer.remove(); track = null; renderDrawer(); return; }
      try {
        const t = await get(`/api/vehicles/${id}/track?day=${today()}`);
        if (selected !== id || !map.getPane('mapPane')?.isConnected) return; // another truck, or left meanwhile
        const g = L.layerGroup();
        const pts = t.points.map((p) => [p[1], p[2]]);
        if (pts.length > 1) L.polyline(pts, { color: '#2a78d6', weight: 4, opacity: 0.85 }).addTo(g);
        for (const s of t.stops) {
          L.marker([s.lat, s.lng], { icon: L.divIcon({ className: '', html: '<div class="stop-marker"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }) })
            .bindTooltip(`To'xtash: ${hm(s.start)}–${s.end ? hm(s.end) : 'hozir'}${nameAt(s.lat, s.lng) ? ` · ${esc(nameAt(s.lat, s.lng))}` : ''}`).addTo(g);
        }
        g.addTo(map);
        track = { layer: g, vehicle: id, info: pts.length > 1 ? `Bugun ${t.stops.length} marta to'xtadi (5 daqiqadan uzoq)` : "Bugun uchun iz yo'q" };
        renderDrawer();
        if (pts.length > 1) layer.show(pts);
      } catch { track = null; renderDrawer(); }
    }

    function select(id, fromList = true) {
      if (track && track.vehicle !== id) { track.layer.remove(); track = null; }
      selected = id;
      follow = false;
      layer.select(id);
      renderList();
      if (!fromList) $(`.vrow[data-id="${id}"]`, list)?.scrollIntoView({ block: 'nearest' });
      history.replaceState(null, '', id ? `#/xarita?v=${id}` : '#/xarita');
      renderDrawer();
    }

    chips.addEventListener('click', (e) => {
      const b = e.target.closest('.fchip');
      if (!b) return;
      filter = filter === b.dataset.f ? null : b.dataset.f;
      try { if (filter) sessionStorage.setItem(FILTER_KEY, filter); else sessionStorage.removeItem(FILTER_KEY); } catch { /* ignore */ }
      renderChips(); renderList(); layer.sync();
    });
    list.addEventListener('click', (e) => { const r = e.target.closest('.vrow'); if (r) select(Number(r.dataset.id)); });
    $('#fitBtn', main).onclick = () => layer.fit();
    // Every yard in view: the main one and the places marked as yards (TBB Hovli-2, 3.8 km away). One yard: close up.
    $('#yardBtn', main).onclick = () => {
      const ys = yards();
      if (ys.length < 2) { const y = state.me.yard; centre(y, 17); return; }
      layer.show(ys.flatMap((y) => { const b = L.latLng(y.lat, y.lng).toBounds(2 * y.radiusM); return [b.getSouthWest(), b.getNorthEast()]; }), 17);
    };

    const refreshRows = debounce(() => { renderChips(); renderList(); if (selected) renderDrawer(); }, 300);
    const off = state.on('vehicles:changed', (ids) => {
      layer.sync(ids || null);
      if (!fitted && layer.markers.size) { layer.fitWork(); fitted = true; }
      if (follow && selected && (!ids || ids.includes(selected))) {
        const v = state.vehicles.get(selected);
        if (v?.lat != null) centre(v);
      }
      refreshRows();
    });
    const offPlaces = state.on('places:changed', refreshRows);
    // Ages ("3 daq") tick even without new data.
    const tick = setInterval(() => { if (selected) renderDrawer(); }, 30e3);

    renderChips();
    renderList();
    if (selected) select(selected, true);
    else if (layer.markers.size) { layer.fitWork(); fitted = true; }

    return () => { off(); offPlaces(); clearInterval(tick); destroy(); };
  },
};
