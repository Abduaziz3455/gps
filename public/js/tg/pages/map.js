// Xarita: every truck live, a search and status filter, a card for the one tapped, or the same trucks as a list.
// A map group member (viewer) gets the list as a drawer over the map instead: a bar at the bottom on a phone that opens
// the list over the lower half, and a panel beside the map on a wide screen. The whole map stays in view.
/* global L */
import { get, state } from '../../api.js';
import { $, html, icon, setHtml, typeIcon, num, ago, hm, dur, esc, STATUS, debounce } from '../../ui.js';
import { nameAt } from '../../places.js';
import { createMap, VehicleLayer } from '../../map.js';
import { vehicleRow, whereText, statusCounts, plateKeyOf } from '../parts.js';
import * as tg from '../telegram.js';

const STATUSES = ['moving', 'idle', 'stopped', 'offline'];

export default {
  async render(host, { query, viewer = false }) {
    let status = STATUSES.includes(query.status) ? query.status : '';
    let text = '';
    const drawer = viewer;
    let view = !drawer && query.view === 'list' ? 'list' : 'map';
    let selected = null;
    let open = false; // the drawer, on a phone
    let track = null; // today's track of the selected truck, as on the site's map: {id, layer, line, info}

    setHtml(host, html`
      <div class="tg-mapbar">
        <label class="tg-search">${icon('search')}<input type="search" placeholder="Raqam yoki nom" aria-label="Qidirish" enterkeyhint="search"></label>
        ${drawer ? '' : html`<div class="seg tg-seg" data-view role="group"><button type="button" data-v="map" aria-pressed="${view === 'map'}">${icon('map')}</button><button type="button" data-v="list" aria-pressed="${view === 'list'}" aria-label="Ro'yxat">${icon('report')}</button></div>`}
      </div>
      <div class="tg-chips" data-chips></div>
      <div class="tg-mapwrap${drawer ? ' has-drawer' : ''}"><div class="tg-map" data-map></div>
        ${drawer ? html`<div class="tg-drawer" data-drawer>
          <button class="tg-drawer-head" type="button" data-drawer-toggle aria-expanded="false"><span class="tg-grip"></span>${icon('truck')}<b data-count></b><span class="tg-chev"></span></button>
          <div class="tg-list tg-drawer-list" data-list></div></div>` : ''}
        <div class="tg-sheet" data-sheet hidden></div></div>
      ${drawer ? '' : html`<div class="tg-list tg-vlist" data-list hidden></div>`}`);

    const match = (v) => (!status || v.status === status)
      && (!text || plateKeyOf(v.label).includes(text) || plateKeyOf(v.gpsName || '').includes(text) || plateKeyOf(v.plate || '').includes(text));

    const { map, destroy } = createMap(host.querySelector('[data-map]'), { editPlaces: false });
    const layer = new VehicleLayer(map, { onClick: (id) => select(id), filter: match });
    layer.sync();

    const chips = () => {
      const c = statusCounts();
      setHtml(host.querySelector('[data-chips]'), html`<button type="button" class="tg-chip" aria-pressed="${!status}" data-s="">Hammasi</button>${STATUSES.map((s) => html`<button type="button" class="tg-chip" aria-pressed="${status === s}" data-s="${s}"><span class="status ${s}"></span>${STATUS[s]} <b>${c[s]}</b></button>`)}`);
    };

    const sheet = () => {
      const box = host.querySelector('[data-sheet]');
      const v = selected != null ? state.vehicles.get(selected) : null;
      box.hidden = !v || view !== 'map';
      host.querySelector('[data-drawer]')?.classList.toggle('behind', !!v); // the card has the bottom of the map
      if (!v) return;
      setHtml(box, html`
        <div class="tg-sheet-head"><span class="tg-veh-icon ${v.status}">${typeIcon(v.type)}</span><div><b class="plate">${v.label}</b><div class="small"><span class="status ${v.status}">${STATUS[v.status]}</span>${v.status === 'moving' ? ` · ${num(v.speed)} km/soat` : ''}</div></div>
          <button class="icon-btn" type="button" data-close aria-label="Yopish">${icon('close')}</button></div>
        <div class="small">${icon('pin')} ${whereText(v) || "Joy noma'lum"}</div>
        <div class="small muted">Signal: ${ago(v.recordTime)}${v.gpsName && v.gpsName !== v.label ? ` · GPS'da: ${v.gpsName}` : ''}</div>
        ${viewer ? '' : html`<div class="tg-facts"><span><b>${v.today?.trips ?? 0}</b> reys</span><span><b>${num(v.today?.km ?? 0)}</b> km</span>${v.today?.fuelLevel != null ? html`<span><b>${num(v.today.fuelLevel)}</b> L bakda</span>` : ''}</div>`}
        ${viewer && track?.id === v.id ? html`<div class="small muted">${track.info}</div>` : ''}
        <div class="tg-actions row">${viewer ? html`<button class="btn tg-big" type="button" data-track aria-pressed="${track?.id === v.id}">${icon('route')} ${track?.id === v.id ? 'Izni yashirish' : 'Bugungi iz'}</button>`
          : html`<a class="btn btn-primary tg-big" href="#/v/${v.id}">Batafsil</a>`}${v.lat != null ? html`<button class="btn tg-big" type="button" data-nav>${icon('pin')} Yo'l</button>` : ''}</div>`);
    };

    const list = () => {
      const box = host.querySelector('[data-list]');
      const rows = [...state.vehicles.values()].filter((v) => v.inGps || v.cameraOnly).filter(match)
        .sort((a, b) => STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status) || a.label.localeCompare(b.label));
      setHtml(box, rows.length ? html`${rows.map((v) => vehicleRow(v, { pick: viewer }))}` : html`<div class="tg-empty">Topilmadi</div>`);
      const count = host.querySelector('[data-count]');
      if (count) count.textContent = `${rows.length} ta mashina`;
    };

    const setOpen = (on) => {
      const d = host.querySelector('[data-drawer]');
      if (!d) return;
      open = on;
      d.classList.toggle('open', on);
      d.querySelector('[data-drawer-toggle]').setAttribute('aria-expanded', String(on));
    };

    const show = () => {
      host.querySelector('.tg-mapwrap').hidden = view !== 'map';
      if (!drawer) host.querySelector('[data-list]').hidden = view !== 'list';
      if (view === 'list' || drawer) list();
      if (view === 'map') { map.invalidateSize(); sheet(); }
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
      if (view === 'list' || drawer) list();
      if (selected != null && !match(state.vehicles.get(selected) || {})) { clearTrack(); selected = null; layer.select(null); sheet(); }
    };

    host.addEventListener('click', (e) => {
      const pick = e.target.closest('[data-pick]');
      if (pick) {
        e.preventDefault();
        setOpen(false);
        view = 'map';
        for (const b of host.querySelectorAll('[data-view] button')) b.setAttribute('aria-pressed', String(b.dataset.v === 'map'));
        show();
        select(Number(pick.dataset.pick));
        return;
      }
      if (e.target.closest('[data-drawer-toggle]')) { setOpen(!open); tg.haptic('select'); return; }
      const chip = e.target.closest('.tg-chip');
      if (chip) { status = chip.dataset.s; tg.haptic('select'); refilter(); if (status && view === 'map') layer.fit(48); return; }
      const vb = e.target.closest('[data-view] button');
      if (vb) { view = vb.dataset.v; for (const b of vb.parentElement.children) b.setAttribute('aria-pressed', String(b === vb)); tg.haptic('select'); show(); return; }
      if (e.target.closest('[data-close]')) { clearTrack(); selected = null; layer.select(null); sheet(); return; }
      if (e.target.closest('[data-track]')) { toggleTrack(selected); return; }
      if (e.target.closest('[data-nav]')) {
        const v = state.vehicles.get(selected);
        if (v) navigate(v);
      }
    });
    const input = host.querySelector('input');
    input.addEventListener('input', debounce(() => { text = plateKeyOf(input.value); refilter(); }, 200));
    map.on('click', () => { setOpen(false); if (selected != null) { clearTrack(); selected = null; layer.select(null); sheet(); } });

    chips();
    show();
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
      state.on('vehicles:changed', debounce(() => { chips(); if (view === 'list' || drawer) list(); }, 500)),
    ];
    return () => { offs.forEach((off) => off()); destroy(); };
  },
};

/** The truck's spot in a maps app: Yandex (most used here) and Google, the person picks. */
function navigate(v) {
  const at = `${v.lat.toFixed(6)},${v.lng.toFixed(6)}`;
  const m = document.createElement('div');
  m.className = 'tg-pick';
  setHtml(m, html`<button class="btn btn-block tg-big" type="button" data-y>Yandex Xaritalar</button><button class="btn btn-block tg-big" type="button" data-g>Google Maps</button><button class="btn btn-ghost btn-block" type="button" data-x>Bekor qilish</button>`);
  const close = () => m.remove();
  m.querySelector('[data-y]').onclick = () => { tg.openLink(`https://yandex.uz/maps/?pt=${v.lng.toFixed(6)},${v.lat.toFixed(6)}&z=16&l=map`); close(); };
  m.querySelector('[data-g]').onclick = () => { tg.openLink(`https://www.google.com/maps/search/?api=1&query=${at}`); close(); };
  m.querySelector('[data-x]').onclick = close;
  $('#modalRoot').append(m);
}
