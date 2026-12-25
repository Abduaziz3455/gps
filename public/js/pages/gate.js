// Reyslar > Darvoza: what went through the gates on a day, at both yards. Our trucks' passes come from GPS, so they are there with
// the cameras idle too; a camera's photo is an extra, and so are the vehicles that aren't ours, which only it sees.
// Beside them: who stands in which yard now, and the last photos. A photo opens what the camera saw, to correct or hide it.
import { get, patch as send, qs, state } from '../api.js';
import { $, $$, html, setHtml, icon, hm, hms, when, dur, num, today, isDay, dayLabel, dayOf, GATE_STATUS, modal, lightbox, toast, toastError, debounce } from '../ui.js';
import { art, patch, plate } from '../art.js';
import { shortAddress } from '../places.js';
import { redraw } from '../fleet.js';
import { yardBoxes } from '../yard.js';
import { dayPicker } from '../daypick.js';
import { pageTabs, replaceQuery } from './reports.js';

const HOW = {
  plate: "Raqam bo'yicha", alias: 'Biriktirilgan haqiqiy raqam', similar: "O'xshash raqam (GPS'dagi nomi farq qiladi)",
  learned: "O'rganilgan: GPS chiqish vaqtlari mos keldi", gps: "GPS bo'yicha (raqam o'qilmagan)", manual: "Qo'lda biriktirilgan", link: "Raqam rahbar tomonidan biriktirilgan",
};
const KINDS = {
  '': ['Hammasi'], out: ['Chiqdi', 'out'], in: ['Kirdi', 'in'], outside: ['Begona'],
  other: ['Boshqa', '', "Hovlidan hovliga o'tishlar va kamera ko'rgan, lekin reys bo'lmagan o'tishlar"],
};
const PAGE = matchMedia('(max-width: 699px)').matches ? 20 : 60;
const HM = (s) => String(s || '').toUpperCase().replace(/\s/g, '');

export default {
  async render(main, { query }) {
    let day = isDay(query.day) && query.day <= today() ? query.day : today();
    let kind = query.tur in KINDS ? query.tur : '';
    let text = '', hidden = false;
    let passes = null, shown = PAGE, known = null;
    setHtml(main, html`
      <div class="page">
        <div class="bar no-print">${pageTabs('darvoza')}<span class="spacer"></span><div id="gDayBox"></div></div>
        <div class="bar"><div class="chips" id="gChips" role="group" aria-label="Turi"></div><span class="spacer"></span>
          <button class="chip" type="button" id="gMore" aria-expanded="false" aria-controls="gExtra">Yana ${icon('down')}</button></div>
        <div class="bar" id="gExtra" hidden><label class="search">${icon('search')}<input type="search" id="gPlate" placeholder="Raqam, begonalar ham" aria-label="Raqam bo'yicha qidirish" autocomplete="off" /></label>
          <label class="check"><input type="checkbox" id="gAll" /> Yashirilganlar ham</label></div>
        <div class="gt">
          <section class="card"><div class="passes" id="feed"><div class="empty">Yuklanmoqda…</div></div><button class="btn btn-ghost more" type="button" id="moreBtn" hidden>Yana ko'rsatish</button></section>
          <aside class="gt-side">
            <section class="card"><div class="card-head"><h2>Hozir hovlida</h2><span class="count" id="insideCount"></span></div><div id="inside"></div></section>
            <section class="card" id="camCard" hidden><div class="card-head"><h2>Kameralar</h2><span class="muted small">asosiy hovli, oxirgi rasm</span></div><div class="cams" id="cams"></div></section>
          </aside>
        </div>
      </div>`);
    const feed = $('#feed', main);

    // --- the passes ---
    /** What there is to say about a pass beside its truck, way and yard. */
    function about(p) {
      const ev = p.event;
      if (ev?.status === 'vetoed') return `Yashirilgan${ev.note ? `: ${ev.note}` : ''}`;
      if (p.kind === 'outside') return ['Begona mashina', ev.staySeconds ? `ichkarida ${dur(ev.staySeconds)}` : '', ev.plateValid ? '' : ev.note].filter(Boolean).join(', ');
      if (p.moved) return "Hovlidan hovliga o'tdi";
      if (p.kind === 'other') return [GATE_STATUS[ev.status]?.[0], ev.note].filter(Boolean).join('. ');
      if (p.dir === 'out') return p.stayS ? `Hovlida ${dur(p.stayS)} turdi` : 'Hovlidan chiqdi';
      const from = p.place || shortAddress(p.address || '');
      return [from ? `${from}'dan` : '', p.tripS ? `reys ${dur(p.tripS)}${p.km ? `, ${num(p.km, 1)} km` : ''}` : "chiqishi ko'rinmagan"].filter(Boolean).join(', ').replace(/^c/, 'C').replace(/^r/, 'R');
    }
    function rowHtml(p) {
      const ev = p.event, photo = ev?.photos[0];
      const inner = html`<time title="${hms(p.t)}">${hm(p.t)}</time>${patch(p.dir, p.dir === 'in' ? 'green' : 'blue')}${art(p.type, p.kind === 'outside' ? 'offline' : 'stopped')}
        <span class="pass-main"><span>${p.label ? plate(p.label) : html`<b class="plate">Raqam o'qilmadi</b>`}<b class="pass-dir">${p.dir === 'in' ? 'Kirdi' : 'Chiqdi'}</b></span><span class="pass-about">${about(p)}</span></span>
        <span class="pass-yard">${p.yard ? html`${icon('home')} ${p.yard}` : ''}</span>${photo ? html`<img loading="lazy" alt="Kamera rasmi" src="${photo.url}">` : html`<span class="no-photo"></span>`}`;
      const cls = `pass ${p.kind} ${ev?.status === 'vetoed' ? 'vetoed' : ''} ${known && !known.has(p.key) ? 'new' : ''}`;
      return ev ? html`<a class="${cls}" href="#/darvoza?event=${ev.id}" data-id="${ev.id}">${inner}</a>` : html`<a class="${cls}" href="#/transport/${p.vehicleId}?day=${day}">${inner}</a>`;
    }
    const named = () => { const q = HM(text); return passes.filter((p) => !q || HM(p.label).includes(q) || HM(p.event?.plate).includes(q) || HM(p.event?.plateRaw).includes(q)); };
    function draw() {
      if (!passes) return;
      const all = named();
      const n = (k) => all.filter((p) => !k || p.kind === k).length;
      redraw($('#gChips', main), html`${Object.entries(KINDS).filter(([k]) => k !== 'other' || n(k) || kind === k).map(([k, [name, ic, title]]) => html`<button class="chip" type="button" data-f="${k}" aria-pressed="${kind === k}" title="${title || ''}">${ic ? icon(ic) : ''}${name}<b>${n(k)}</b></button>`)}`);
      const list = all.filter((p) => !kind || p.kind === kind);
      redraw(feed, list.length ? html`${list.slice(0, shown).map(rowHtml)}` : html`<div class="empty">${dayLabel(day)}: ${text || kind ? "bunday o'tish yo'q" : "o'tishlar yo'q"}</div>`);
      $('#moreBtn', main).hidden = list.length <= shown;
    }
    async function load() {
      const asked = day;
      try {
        const r = await get(`/api/passes?${qs({ day, all: hidden ? '1' : '' })}`);
        if (asked !== day || !main.isConnected) return;
        const before = passes && new Set(passes.map((p) => p.key));
        known = day === today() ? before : null; // those that have just come in light up
        passes = r.passes;
        draw();
      } catch (e) {
        if (!passes) { setHtml(feed, html`<div class="empty">Yuklab bo'lmadi</div>`); toastError(e); }
      }
    }
    const reload = () => { passes = null; known = null; shown = PAGE; return load(); };

    // --- now ---
    let yard = null;
    const drawYard = () => {
      if (!yard) return;
      const { count, markup } = yardBoxes(yard);
      $('#insideCount', main).textContent = count || '';
      redraw($('#inside', main), markup);
    };
    async function loadSide() {
      try {
        const [y, lastIn, lastOut] = await Promise.all([get('/api/yard'), get('/api/gate-events?direction=in&limit=1'), get('/api/gate-events?direction=out&limit=1')]);
        if (!main.isConnected) return;
        yard = y;
        drawYard();
        const cams = [lastIn[0], lastOut[0]].filter((e) => e?.photos.length);
        $('#camCard', main).hidden = !cams.length;
        redraw($('#cams', main), html`${cams.map((e) => html`<a href="#/darvoza?event=${e.id}" data-id="${e.id}"><img src="${e.photos[0].url}" alt=""><span><b>${e.direction === 'in' ? 'Kirish' : 'Chiqish'}</b> ${when(e.t)}${e.vehicleLabel || e.plateText ? `, ${e.vehicleLabel || e.plateText}` : ''}</span></a>`)}`);
      } catch { /* extra: the passes are there without it */ }
    }

    // --- one photo event ---
    async function openEvent(id) {
      let ev;
      try { ev = await get(`/api/gate-events/${id}`); } catch (e) { return toastError(e); }
      const [stText, stCls] = GATE_STATUS[ev.status] || [ev.status, ''];
      const vehicles = [...state.vehicles.values()].sort((a, b) => a.label.localeCompare(b.label));
      const body = html`
        <div class="photos">${ev.photos.length ? ev.photos.map((p) => html`<figure><img src="${p.url}" alt="${p.name}"><figcaption>${p.name}</figcaption></figure>`) : html`<div class="empty">Rasm yo'q</div>`}</div>
        <dl class="kv">
          <dt>Vaqt</dt><dd>${dayLabel(dayOf(ev.t))}, ${hms(ev.t)}</dd>
          <dt>Kamera</dt><dd>${ev.camera} (${ev.direction === 'in' ? 'kirish' : 'chiqish'})</dd>
          <dt>Raqam</dt><dd>${ev.plateText ? plate(ev.plateText) : "o'qilmadi"} ${ev.plateRaw && ev.plateRaw !== ev.plate ? html`<span class="muted small">(kamera o'qidi: ${ev.plateRaw})</span>` : ''}</dd>
          <dt>Transport</dt><dd>${ev.vehicleId ? html`<a href="#/transport/${ev.vehicleId}">${ev.vehicleLabel}</a>${ev.gpsName && ev.gpsName !== ev.vehicleLabel ? html` <span class="muted small">GPS: ${ev.gpsName}</span>` : ''}` : 'Avtoparkda emas / aniqlanmadi'}</dd>
          ${ev.identifiedBy ? html`<dt>Aniqlandi</dt><dd>${HOW[ev.identifiedBy] || ev.identifiedBy}</dd>` : ''}
          <dt>Holat</dt><dd><span class="pill ${stCls}">${stText}</span> ${ev.note || ''}</dd>
          ${ev.staySeconds ? html`<dt>Ichkarida</dt><dd>${dur(ev.staySeconds)}</dd>` : ''}
          ${ev.gap ? html`<dt>Eslatma</dt><dd>${ev.direction === 'in' ? 'Oldingi chiqishi qayd etilmagan' : 'Kirishi qayd etilmagan'}</dd>` : ''}
        </dl>
        <div class="soft-box form-row">
          <label class="field"><span>To'g'ri transport</span>
            <select id="evVehicle"><option value="">— Avtoparkda emas —</option>${vehicles.map((v) => html`<option value="${v.id}" ${v.id === ev.vehicleId ? 'selected' : ''}>${v.label}${v.gpsName !== v.label ? ` (GPS: ${v.gpsName})` : ''}</option>`)}</select></label>
          <button class="btn" id="evSave">${icon('check')}<span>Saqlash</span></button>
        </div>`;
      const m = modal({ title: `${ev.direction === 'in' ? 'Kirish' : 'Chiqish'}: ${ev.vehicleLabel || ev.plateText || "raqam o'qilmagan"}`, body,
        foot: html`<button class="btn ${ev.status === 'vetoed' ? '' : 'btn-danger'}" id="evHide">${icon('eyeOff')}<span>${ev.status === 'vetoed' ? 'Qaytarish' : "Noto'g'ri hodisa (yashirish)"}</span></button><span style="flex:1"></span><button class="btn" data-close>Yopish</button>` });
      $$('.photos img', m.el).forEach((img) => img.addEventListener('click', () => lightbox(img.src)));
      const save = async (body, done) => { try { await send(`/api/gate-events/${ev.id}`, body); done?.(); m.close(); load(); } catch (e) { toastError(e); } };
      $('#evSave', m.el).onclick = () => { const v = $('#evVehicle', m.el).value; save({ vehicleId: v ? Number(v) : null }, () => toast({ title: 'Saqlandi', kind: 'good', timeout: 2500 })); };
      $('#evHide', m.el).onclick = () => save({ hidden: ev.status !== 'vetoed' });
    }

    // --- wiring ---
    const inAddress = () => replaceQuery('darvoza', { tur: kind, day: day === today() ? '' : day });
    dayPicker($('#gDayBox', main), { value: day, ids: ['gDay', 'gPrev', 'gNext'], onChange: (d) => { day = d; inAddress(); reload(); } });
    $('#gChips', main).addEventListener('click', (e) => {
      const b = e.target.closest('[data-f]');
      if (!b) return;
      kind = kind === b.dataset.f ? '' : b.dataset.f;
      shown = PAGE;
      inAddress();
      draw();
    });
    $('#gMore', main).onclick = () => {
      const box = $('#gExtra', main);
      box.hidden = !box.hidden;
      $('#gMore', main).setAttribute('aria-expanded', String(!box.hidden));
      if (!box.hidden) $('#gPlate', main).focus();
    };
    $('#gPlate', main).addEventListener('input', debounce((e) => { text = e.target.value.trim(); shown = PAGE; draw(); }, 200));
    $('#gAll', main).addEventListener('change', (e) => { hidden = e.target.checked; reload(); });
    $('#moreBtn', main).onclick = () => { shown += PAGE; draw(); };
    main.addEventListener('click', (e) => {
      const a = e.target.closest('a[data-id]');
      if (!a || e.metaKey || e.ctrlKey) return;
      e.preventDefault();
      openEvent(Number(a.dataset.id));
    });

    const sideSoon = debounce(loadSide, 800), listSoon = debounce(() => { if (day === today() || passes?.some((p) => p.event)) load(); }, 800);
    const both = () => { sideSoon(); listSoon(); };
    const offs = [...['gate', 'gate:update', 'trips'].map((e) => state.on(e, both)), state.on('places:changed', both), state.on('vehicles:changed', debounce(drawYard, 1000))];
    const every = setInterval(() => { if (!document.hidden) { drawYard(); sideSoon(); } }, 60e3);

    await Promise.all([load(), loadSide()]);
    if (query.event) openEvent(Number(query.event));
    return () => { offs.forEach((o) => o()); clearInterval(every); };
  },
};
