// Xarita: every truck live, a search and status filter, a card for the one tapped. The same trucks as a list are in a
// drawer: a bar at the bottom on a phone that opens over the map's lower half, and a panel beside the map on a wide
// screen. A map group member (viewer) sees the same without figures and truck pages.
/* global L */
import { get, state } from '../../api.js';
import { html, icon, setHtml, num, hm, dur, esc, debounce } from '../../ui.js';
import { nameAt } from '../../places.js';
import { createMap, VehicleLayer } from '../../map.js';
import { loadLeaflet } from '../leaflet.js';
import { vehicleRow, truckHead, statusCounts, SHORT_STATUS, empty, plateKeyOf } from '../parts.js';
import * as tg from '../telegram.js';

const STATUSES = ['moving', 'idle', 'stopped', 'offline'];

export default {
  async render(host, { query, viewer = false }) {
    let status = STATUSES.includes(query.status) ? query.status : '';
    let text = '';
    let selected = null;
    let open = false; // the drawer, on a phone
    let track = null; // today's track of the selected truck, as on the site's map: {id, layer, line, info}

    await loadLeaflet();
    if (!host.isConnected) return null; // another tab was tapped meanwhile
    setHtml(host, html`
      <div class="tg-mapbar">
        <label class="tg-search">${icon('search')}<input type="search" placeholder="Raqam yoki nom" aria-label="Qidirish" enterkeyhint="search"></label>
        ${viewer ? html`<button id="userBtn" class="icon-btn" type="button" aria-label="Ma'lumot">${icon('info')}</button>` : ''}
      </div>
      <div class="tg-chips" data-chips></div>
      <div class="tg-mapwrap"><div class="tg-map" data-map></div>
        <div class="tg-drawer" data-drawer>
          <button class="tg-drawer-head" type="button" data-drawer-toggle aria-expanded="false"><span class="tg-grip"></span><b data-count></b><span class="tg-chev"></span></button>
          <div class="tg-list tg-drawer-list" data-list></div></div>
        <div class="tg-sheet" data-sheet hidden></div></div>`);

    const match = (v) => (!status || v.status === status)
      && (!text || plateKeyOf(v.label).includes(text) || plateKeyOf(v.gpsName || '').includes(text) || plateKeyOf(v.plate || '').includes(text));

    const { map, destroy } = createMap(host.querySelector('[data-map]'), { editPlaces: false });
    const layer = new VehicleLayer(map, { onClick: (id) => select(id), filter: match });
    layer.sync();
    map.attributionControl.setPrefix(false);

    const chips = () => {
      const c = statusCounts();
      setHtml(host.querySelector('[data-chips]'), html`${STATUSES.filter((s) => c[s] || s === status).map((s) => html`<button type="button" class="tg-chip" aria-pressed="${status === s}" data-s="${s}"><span class="status ${s}"></span>${SHORT_STATUS[s]} <b>${c[s]}</b></button>`)}`);
    };

    const sheet = () => {
      const box = host.querySelector('[data-sheet]');
      const v = selected != null ? state.vehicles.get(selected) : null;
      box.hidden = !v;
      host.querySelector('[data-drawer]').classList.toggle('behind', !!v); // the card has the bottom of the map
      if (!v) return;
      setHtml(box, html`
        ${truckHead(v, html`<button class="icon-btn" type="button" data-close aria-label="Yopish">${icon('close')}</button>`)}
        ${viewer ? '' : html`<div class="tg-nums"><span>${icon('pin')}<b>${v.today?.trips ?? 0}</b> reys</span><span>${icon('route')}<b>${num(v.today?.km ?? 0)}</b> km</span>${v.today?.fuelLevel != null ? html`<span>${icon('fuel')}<b>${num(v.today.fuelLevel)}</b> L bakda</span>` : ''}</div>`}
        ${viewer && track?.id === v.id ? html`<div class="small muted">${track.info}</div>` : ''}
        <div class="tg-actions row">${viewer ? html`<button class="btn tg-big" type="button" data-track aria-pressed="${track?.id === v.id}">${track?.id === v.id ? 'Izni yashirish' : 'Bugungi iz'}</button>`
          : html`<a class="btn btn-primary tg-big" href="#/v/${v.id}">Batafsil</a>`}${v.lat != null ? html`<button class="btn tg-big" type="button" data-nav>${icon('target')} Yo'l</button>` : ''}</div>`);
    };

    const list = () => {
      const box = host.querySelector('[data-list]');
      const rows = [...state.vehicles.values()].filter((v) => v.inGps || v.cameraOnly).filter(match)
        .sort((a, b) => STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status) || a.label.localeCompare(b.label));
      setHtml(box, rows.length ? html`${rows.map(vehicleRow)}` : empty('Topilmadi'));
      host.querySelector('[data-count]').textContent = `${rows.length} ta mashina`;
    };

    const setOpen = (on) => {
      const d = host.querySelector('[data-drawer]');
      open = on;
      d.classList.toggle('open', on);
      d.querySelector('[data-drawer-toggle]').setAttribute('aria-expanded', String(on));
    };

    const clearTrack = () => { track?.layer.remove(); track = null; };

    /** Today's way: the line, and the stops of 5 minutes or more (tap one: when, and where). */
    async function toggleTrack(id) {
      if (track?.id === id) { clearTrack(); sheet(); return; }
      clearTrack();
      let t;
      try { t = await get(`/api/vehicles/${id}/track`); } catch { return; }
      if (selected !== id) return;
      const pts = t.points.map((p) => [p[1], p[2]]);
      const layer = L.layerGroup();
      const line = L.polyline(pts, { color: '#2a78d6', weight: 4, opacity: 0.85 }).addTo(layer);
      for (const st of t.stops) {
        const where = nameAt(st.lat, st.lng);
        L.marker([st.lat, st.lng], { icon: L.divIcon({ className: '', html: '<div class="stop-marker"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }) })
          .bindPopup(`<b>To'xtash</b><br>${hm(st.start)}–${st.end ? hm(st.end) : 'hozir'} · ${dur(((st.end || Date.now()) - st.start) / 1000)}${where ? `<br>${esc(where)}` : ''}`).addTo(layer);
      }
      layer.addTo(map);
      const span = pts.length > 1 ? `${hm(t.points[0][0])} dan ${hm(t.points.at(-1)[0])} gacha` : '';
      track = { id, layer, line, info: pts.length > 1 ? `Bugungi iz: ${span}, ${t.stops.length} ta to'xtash (5 daq+)` : "Bugun hali yurmagan: iz yo'q" };
      tg.haptic('light');
      sheet();
      // The card covers the bottom of the map: the track fits above it.
      const card = host.querySelector('[data-sheet]');
      if (pts.length > 1) map.fitBounds(L.latLngBounds(pts), { paddingTopLeft: [30, 30], paddingBottomRight: [30, (card?.offsetHeight || 0) + 20], maxZoom: 16 });
    }

    function select(id) {
      if (track && track.id !== id) clearTrack();
      selected = id;
      layer.select(id);
      tg.haptic('light');
      sheet();
      const v = state.vehicles.get(id);
      if (v?.lat != null) map.panTo([v.lat, v.lng], { animate: true });
    }

    const refilter = () => {
      chips();
      layer.sync();
      list();
      if (selected != null && !match(state.vehicles.get(selected) || {})) { clearTrack(); selected = null; layer.select(null); sheet(); }
    };

    host.addEventListener('click', (e) => {
      const pick = e.target.closest('[data-pick]');
      if (pick) {
        e.preventDefault();
        setOpen(false);
        select(Number(pick.dataset.pick));
        return;
      }
      if (e.target.closest('[data-drawer-toggle]')) { setOpen(!open); tg.haptic('select'); return; }
      const chip = e.target.closest('.tg-chip');
      if (chip) { status = status === chip.dataset.s ? '' : chip.dataset.s; tg.haptic('select'); refilter(); if (status) layer.fit(48); return; } // again: all of them
      if (e.target.closest('[data-close]')) { clearTrack(); selected = null; layer.select(null); sheet(); return; }
      if (e.target.closest('[data-track]')) { toggleTrack(selected); return; }
      if (e.target.closest('[data-nav]')) {
        const v = state.vehicles.get(selected);
        if (v) tg.openMaps(v);
      }
    });
    const input = host.querySelector('input');
    input.addEventListener('input', debounce(() => { 
      text = plateKeyOf(input.value);
      refilter();
      const found = text.length > 1 ? [...state.vehicles.values()].filter((v) => v.lat != null && match(v)) : [];
      if (found.length === 1 && selected !== found[0].id) select(found[0].id); // the only one it can be: straight to it
    }, 200));
    map.on('click', () => { setOpen(false); if (selected != null) { clearTrack(); selected = null; layer.select(null); sheet(); } });

    chips();
    list();
    // The opening view, once the screen has its final size: the yard and the trucks working around it, or the chosen status.
    requestAnimationFrame(() => { map.invalidateSize(); if (status) layer.fit(48, false); else layer.fitWork(40); });

    const offs = [
      state.on('vehicles:changed', (ids) => {
        layer.sync(ids || undefined);
        if (selected != null && (!ids || ids.includes(selected))) sheet();
        // The track grows as the truck moves.
        const v = track && (!ids || ids.includes(track.id)) ? state.vehicles.get(track.id) : null;
        const last = v && track.line.getLatLngs().at(-1);
        if (v?.lat != null && (!last || last.lat !== v.lat || last.lng !== v.lng)) track.line.addLatLng([v.lat, v.lng]);
      }),
      state.on('vehicles:changed', debounce(() => { if (host.isConnected) { chips(); list(); } }, 500)),
    ];
    return () => { offs.forEach((off) => off()); destroy(); };
  },
};
