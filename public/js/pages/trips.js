// Hisobot > Reyslar: one row per trip. Left the yard, where it went, when it came back, km, fuel. A row opens its photos and stops.
import { get, qs, state } from '../api.js';
import { $, $$, html, setHtml, icon, num, dur, hm, hms, when, dayLabel, modal, lightbox, toastError, downloadCsv, debounce } from '../ui.js';
import { shortAddress } from '../places.js';
import { PRESETS, rangeControl, rangeFromQuery, rangeText, replaceQuery, reportBar, truckCell } from './reports.js';

const SRC = { gps: 'GPS bo\'yicha', camera: 'Kamera bo\'yicha' };

const destText = (d) => (d ? d.name || shortAddress(d.address) || "Manzil noma'lum" : '');
const kmText = (t) => (t.km == null ? '—' : `${t.kmSrc === 'positions' ? '≈' : ''}${num(t.km, 1)}`);

export default {
  async render(main, { query }) {
    let range = rangeFromQuery(query, 'today');
    let vehicle = Number(query.vehicle) || null;
    let place = Number(query.place) || null;
    let near = query.near === '1';
    let data = { trips: [], totals: {}, destinations: [], nearCount: 0 };
    let seq = 0, alive = true;

    /** A choice on a chip: the browser's own list lies over it, unseen. */
    const pick = (id, ic, name) => html`<label class="chip chip-pick">${icon(ic)}<span></span>${icon('down')}<select id="${id}" aria-label="${name}"></select></label>`;
    setHtml(main, html`<div class="page">
      ${reportBar('reyslar', ['trRange', 'trCsv', 'trPrint'])}
      <div class="print-only"><h2 id="trTitle"></h2><div class="small muted" id="trMade"></div></div>
      <div class="bar"><div class="sum" id="trSum"></div><span class="spacer"></span>
        <div class="chips no-print">${pick('trVehicle', 'truck', 'Mashina')}${pick('trPlace', 'pin', 'Joy')}<button class="chip" type="button" id="trNear" title="Hovli yonida qolgan va hovlidan hovliga o'tganlar ham"></button></div></div>
      <section class="card"><div id="trTable"><div class="empty">Yuklanmoqda…</div></div></section>
      <section class="card no-print" id="trDest" hidden></section>
      <p class="small muted no-print" style="margin:0">Bu yerda reys: hovlidan chiqib, hovliga qaytguncha. Boshqa sahifalarda reys nomi berilgan joyga borish, shuning uchun soni farq qilishi mumkin. ≈ taxminiy masofa: GPS hisoboti hali kelmagan.</p>
    </div>`);

    const table = $('#trTable', main);

    const remember = () => replaceQuery('reyslar', { ...range, vehicle, place, near: near ? 1 : null });

    const drawFilters = () => {
      const vs = [...state.vehicles.values()].sort((a, b) => a.label.localeCompare(b.label));
      setHtml($('#trVehicle', main), html`<option value="">Hamma mashina</option>${vs.map((v) => html`<option value="${v.id}" ${v.id === vehicle ? 'selected' : ''}>${v.label}</option>`)}`);
      setHtml($('#trPlace', main), html`<option value="">Hamma joy</option>${state.places.map((p) => html`<option value="${p.id}" ${p.id === place ? 'selected' : ''}>${p.name}</option>`)}`);
      for (const sel of $$('.chip-pick select', main)) { sel.parentElement.querySelector('span:not(.i)').textContent = sel.selectedOptions[0].textContent; sel.parentElement.classList.toggle('on', !!sel.value); }
      $('#trNear', main).setAttribute('aria-pressed', String(near));
    };

    const manyDays = () => range.from !== range.to;
    const startCell = (t) => (t.startT ? html`<span title="${SRC[t.startSrc] || ''}">${hm(t.startT)}</span>` : html`<span class="muted">qayd etilmagan</span>`);
    const sameDay = (t) => t.day === new Date(t.endT).toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
    const onRoad = html`<span class="pill good">Yo'lda</span>`;
    const endCell = (t) => {
      if (t.endT) return html`<span title="${SRC[t.endSrc] || ''}">${sameDay(t) ? hm(t.endT) : when(t.endT)}</span>`;
      return t.state === 'open' ? onRoad : html`<span class="muted">qayd etilmagan</span>`;
    };
    const destCell = (t) => {
      if (t.near) return html`<span class="pill">${t.betweenYards ? 'Hovlidan hovliga' : 'Hovli yonida'}</span>`;
      if (!t.destination) return t.state === 'done' ? html`<span class="muted">to'xtamagan</span>` : '';
      return t.destination.name ? html`<b>${t.destination.name}</b>` : html`<span>${destText(t.destination)}</span>`;
    };
    /** On a phone: the truck and its times on one line, where it went and how long under them. */
    const phoneCell = (t) => html`<td class="m-only"><span class="tr-times">${t.startT ? hm(t.startT) : '—'}${t.state === 'open' ? onRoad : ` – ${t.endT ? hm(t.endT) : '—'}`}</span>
      <span class="tr-dest">${destCell(t)}</span><span class="muted">${[manyDays() ? dayLabel(t.day) : '', t.durationS != null ? dur(t.durationS) : '', t.km != null ? `${kmText(t)} km` : ''].filter(Boolean).join(', ')}</span></td>`;

    const draw = () => {
      const { trips, totals: x, destinations, nearCount } = data;
      setHtml($('#trSum', main), html`<span><b id="trCount">${x.trips ?? 0}</b>reys</span><span><b>${x.vehicles ?? 0}</b>mashina</span><span><b>${num(x.km ?? 0)}</b>km</span>${x.avgDurationS != null ? html`<span title="${x.complete} ta to'liq reys bo'yicha"><b>${dur(x.avgDurationS)}</b>o'rtacha reys</span>` : ''}${x.fuelUsed ? html`<span title="Yoqilg'i datchigi bor mashinalar"><b>${num(x.fuelUsed)}</b>L yoqilg'i</span>` : ''}`);
      setHtml($('#trNear', main), html`Hovli yonidagilar<b>${nearCount}</b>`);
      setHtml(table, trips.length ? html`<div class="table-wrap"><table class="table as-rows" id="trRows">
        <thead><tr><th>Mashina</th>${manyDays() ? html`<th>Kun</th>` : ''}<th>Chiqdi</th><th>Qaytdi</th><th>Qayerga</th><th class="num">Turdi</th><th class="num">Davomi</th><th class="num">Km</th><th class="num">Yoqilg'i, L</th></tr></thead>
        <tbody>${trips.map((t) => html`<tr class="clickable${t.near ? ' muted' : ''}" data-id="${t.id}" data-state="${t.state}" tabindex="0">
          <td>${truckCell(t, t.state === 'open' ? 'moving' : '')}</td>
          ${manyDays() ? html`<td class="nowrap">${dayLabel(t.day)}</td>` : ''}
          <td class="nowrap">${startCell(t)}</td><td class="nowrap">${endCell(t)}</td><td>${destCell(t)}</td>
          <td class="num nowrap">${t.destination && !t.near ? dur(t.destination.seconds) : ''}</td>
          <td class="num nowrap">${t.durationS != null ? dur(t.durationS) : ''}</td>
          <td class="num">${t.km == null ? '' : kmText(t)}</td>
          <td class="num${t.drainL > 0 ? ' warn-cell' : ''}" title="${t.drainL > 0 ? `Yoqilg'i to'kilgan: ${num(t.drainL, 1)} L` : null}">${t.fuelUsed != null ? num(t.fuelUsed, 1) : ''}</td>${phoneCell(t)}</tr>`)}</tbody>
      </table></div>${data.truncated ? html`<div class="small muted card-body">Ro'yxat juda uzun: faqat oxirgilari ko'rsatildi. Oraliqni qisqartiring.</div>` : ''}`
        : html`<div class="empty">${rangeText(range)}: reys yo'q</div>`);
      const box = $('#trDest', main);
      box.hidden = !destinations.length;
      if (destinations.length) {
        const most = Math.max(...destinations.map((d) => d.trips));
        setHtml(box, html`<div class="card-head"><h2>Qayerga ko'p borilgan</h2></div>
          <div class="table-wrap"><table class="table as-rows"><thead><tr><th>Joy</th><th aria-hidden="true"></th><th class="num">Reys</th><th class="num">Mashina</th><th class="num">O'rtacha km</th><th class="num">O'rtacha turish</th></tr></thead>
          <tbody>${destinations.map((d) => html`<tr><td>${d.name ? html`<b>${d.name}</b>` : shortAddress(d.address) || "Manzil noma'lum"}</td><td class="cell-bar"><i><u style="width:${(d.trips / most) * 100}%"></u></i></td><td class="num">${d.trips}</td><td class="num">${d.vehicles}</td><td class="num">${num(d.avgKm, 1)}</td><td class="num nowrap">${dur(d.avgStayMin * 60)}</td>
            <td class="m-only"><b>${d.trips}</b> reys<span>${num(d.avgKm, 1)} km, ${dur(d.avgStayMin * 60)}</span></td></tr>`)}</tbody></table></div>`);
      }
    };

    const load = async () => {
      const my = ++seq;
      $('#trTitle', main).textContent = `Reyslar: ${rangeText(range)}`;
      table.classList.add('is-loading');
      try {
        const r = await get(`/api/trips?${qs({ ...range, vehicle, place, near: near ? 1 : null })}`);
        if (!alive || my !== seq) return;
        data = r;
        draw();
        $('#trMade', main).textContent = `Tuzildi: ${when(Date.now())} · ${r.totals.trips} ta reys`;
      } catch (e) {
        if (alive && my === seq) toastError(e);
      } finally {
        if (my === seq) table.classList.remove('is-loading');
      }
    };

    const openTrip = async (id) => {
      const t = data.trips.find((x) => x.id === id);
      if (!t) return;
      const events = await Promise.all([t.outEventId, t.inEventId].map((e) => (e ? get(`/api/gate-events/${e}`).catch(() => null) : null)));
      const [evOut, evIn] = events;
      const side = (title, ev) => (ev ? html`<div><h4 class="tr-side">${title} · ${hms(ev.t)}</h4><div class="photos">${ev.photos.map((p) => html`<figure><img src="${p.url}" alt="${p.name}"><figcaption>${p.name}</figcaption></figure>`)}</div></div>`
        : html`<div><h4 class="tr-side">${title}</h4><div class="empty small">Kamera yozuvi yo'q</div></div>`);
      const stops = t.stops.filter((s) => !s.atYard);
      const day = t.day;
      const m = modal({
        title: `${t.label}: ${dayLabel(day)}`,
        body: html`
          <dl class="kv">
            <dt>Chiqdi</dt><dd>${t.startT ? html`${when(t.startT)} <span class="muted small">${SRC[t.startSrc] || ''}</span>` : 'qayd etilmagan'}</dd>
            <dt>Qaytdi</dt><dd>${t.endT ? html`${when(t.endT)} <span class="muted small">${SRC[t.endSrc] || ''}</span>` : t.state === 'open' ? "Hali yo'lda" : 'qayd etilmagan'}</dd>
            ${t.durationS != null ? html`<dt>Vaqt</dt><dd>${dur(t.durationS)}</dd>` : ''}
            <dt>Masofa</dt><dd>${t.km != null ? html`${kmText(t)} km${t.kmSrc === 'positions' ? html` <span class="muted small">taxminiy</span>` : ''}` : "ma'lumot yo'q"}</dd>
            ${t.fuelUsed != null ? html`<dt>Yoqilg'i</dt><dd>${num(t.fuelUsed, 1)} L</dd>` : ''}
            ${t.refuelL > 0 ? html`<dt>Quyildi</dt><dd>${num(t.refuelL, 1)} L</dd>` : ''}
            ${t.drainL > 0 ? html`<dt>To'kildi</dt><dd class="warn-cell">${num(t.drainL, 1)} L</dd>` : ''}
            ${t.near ? html`<dt>Eslatma</dt><dd>${t.betweenYards ? "Bir hovlidan ikkinchisiga o'tgan" : 'Hovli yonida qolgan'}: yetkazib berish emas</dd>` : ''}
          </dl>
          ${stops.length ? html`<h4 class="tr-side">To'xtashlar</h4><div class="table-wrap"><table class="table" id="trStops"><tbody>${stops.map((s) => html`<tr><td class="nowrap">${hm(s.startT)}–${hm(s.endT)}</td><td class="num nowrap">${dur(s.seconds)}</td><td>${s.place ? html`<b>${s.place.name}</b>` : shortAddress(s.address) || "Manzil noma'lum"}</td></tr>`)}</tbody></table></div>` : ''}
          <div class="grid grid-2 tr-photos">${side('Chiqish kamerasi', evOut)}${side('Kirish kamerasi', evIn)}</div>`,
        foot: html`<a class="btn" href="#/transport/${t.vehicleId}?day=${day}">${icon('map')}<span>Xaritada ko'rish</span></a><span style="flex:1"></span><button class="btn" data-close>Yopish</button>`,
      });
      $$('.photos img', m.el).forEach((img) => img.addEventListener('click', () => lightbox(img.src)));
      $$('a.btn', m.el).forEach((a) => a.addEventListener('click', () => m.close()));
    };

    rangeControl($('#trRange', main), {
      presets: PRESETS,
      value: range,
      onChange: (r) => { range = r; remember(); load(); },
    });
    $('#trVehicle', main).addEventListener('change', (e) => { vehicle = Number(e.target.value) || null; remember(); drawFilters(); load(); });
    $('#trPlace', main).addEventListener('change', (e) => { place = Number(e.target.value) || null; remember(); drawFilters(); load(); });
    $('#trNear', main).addEventListener('click', () => { near = !near; remember(); drawFilters(); load(); });
    $('#trPrint', main).addEventListener('click', () => window.print());
    $('#trCsv', main).addEventListener('click', () => {
      if (!data.trips.length) return toastError(new Error("Eksport uchun ma'lumot yo'q"));
      const dec = (v) => (v == null ? '' : String(v).replace('.', ','));
      return downloadCsv(`reyslar_${range.from}_${range.to}.csv`,
        ['Kun', 'Mashina', 'GPS nomi', 'Chiqdi', 'Qaytdi', 'Vaqt, daq', 'Km', "Yoqilg'i, L", 'Quyildi, L', "To'kildi, L", 'Qayerga', 'Turish, daq', 'Holat'],
        data.trips.map((t) => [t.day, t.label, t.gpsName, t.startT ? when(t.startT) : '', t.endT ? when(t.endT) : '', t.durationS != null ? Math.round(t.durationS / 60) : '', dec(t.km), dec(t.fuelUsed), dec(t.refuelL), dec(t.drainL),
          destText(t.destination), t.destination ? Math.round(t.destination.seconds / 60) : '', t.near ? (t.betweenYards ? 'Hovlidan hovliga' : 'Hovli yonida') : { done: "To'liq", open: "Yo'lda", no_exit: 'Chiqishi qayd etilmagan', no_return: 'Qaytishi qayd etilmagan' }[t.state]]));
    });
    const onRow = (e) => { const r = e.target.closest('tr[data-id]'); if (r) openTrip(Number(r.dataset.id)).catch(toastError); };
    table.addEventListener('click', onRow);
    table.addEventListener('keydown', (e) => { if (e.key === 'Enter') onRow(e); });

    const soon = debounce(() => { if (alive) load(); }, 1500);
    const offs = [state.on('trips', soon), state.on('places:changed', () => { drawFilters(); soon(); }), state.on('vehicles', () => drawFilters())];
    drawFilters();
    await load();
    return () => { alive = false; offs.forEach((o) => o()); };
  },
};
