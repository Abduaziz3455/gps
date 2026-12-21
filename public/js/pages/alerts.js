// Ogohlantirishlar: what the rules found, a card for each kind (fuel drained, standing at an unnamed place, no signal,
// long stop, system), in it a row for each truck however many times it happened. Seen: one, a truck's, a kind's or all.
// ?id=<n> points at one alert (Telegram's messages and push notifications open it this way), ?type= shows one kind.
import { get, post, state, qs } from '../api.js';
import { $, $$, html, setHtml, icon, hm, dur, num, today, dayOf, addDays, dayLabel, when, toast, toastError, confirmDialog, debounce } from '../ui.js';
import { art, patch, plate } from '../art.js';
import { redraw } from '../fleet.js';
import { shortAddress } from '../places.js';
import { replaceQuery } from './reports.js';

/** Icon, colour, name and why, in the order they matter. Speed is no longer raised; old ones stay readable. */
const KINDS = {
  fuel_drain: ['fuel', 'red', "Yoqilg'i to'kildi", 'Bakdan birdan kamaygan'],
  unknown_stop: ['pin', 'amber', 'Notanish joyda turdi', "Nomlanmagan joyda uzoq to'xtagan"],
  no_signal: ['eyeOff', 'grey', "GPS signali yo'q", 'Treker javob bermay qolgan'],
  long_stop: ['clock', 'blue', 'Uzoq turib qoldi', 'Ish vaqtida hovlidan tashqarida'],
  system: ['settings', 'violet', 'Tizim', 'Dastur va qurilmalar'],
  speeding: ['speed', 'amber', 'Tezlik', 'Eski ogohlantirishlar'],
};
const FEW = 8; // trucks a card shows at first

const dayTime = (t) => { const d = dayOf(t); return d === today() ? `Bugun ${hm(t)}` : d === addDays(today(), -1) ? `Kecha ${hm(t)}` : `${dayLabel(d, d.slice(0, 4) !== today().slice(0, 4))} ${hm(t)}`; };
/** When it was (a stop: when the truck stopped there), where, and the one figure that says how bad it is. */
const since = (a) => a.data?.since || a.t;
function where(a) {
  const d = a.data || {};
  if (d.near?.m === 0) return d.near.name;
  const named = d.address ? shortAddress(d.address) : d.near ? `${d.near.name} yaqinida` : '';
  return named || shortAddress((/ · (.+)$/.exec(a.body || '') || [])[1] || '');
}
function figure(a) {
  const d = a.data || {};
  if (a.type === 'fuel_drain') return d.litres ? `−${num(d.litres)} L` : (/^[−-][\d.,]+ L/.exec(a.body || '') || [''])[0];
  if (a.type === 'unknown_stop' && d.since) return dur(((d.leftAt || Date.now()) - d.since) / 1000);
  if (a.type === 'no_signal') { const v = state.vehicles.get(a.vehicleId); return v?.status === 'offline' && v.recordTime && !a.ackedAt ? dur((Date.now() - v.recordTime) / 1000) : ''; }
  if (a.type === 'long_stop') return dur(60 * Number((/^(\d+) daq/.exec(a.body || '') || [])[1] ?? NaN)).replace('—', '');
  return '';
}
/** A line of its own for what the figure and the place don't cover (the system's messages, anything without a truck). */
const plain = (a) => !a.vehicleId || !KINDS[a.type] || a.type === 'speeding' || a.type === 'system';
/** Is it over? A truck still at the spot, a tracker that answers again. */
const still = (a) => a.type === 'unknown_stop' && a.data?.since && !a.data.leftAt && !a.ackedAt;

export default {
  async render(main, { query }) {
    let which = query.state === 'all' ? 'all' : 'open';
    let type = query.type in KINDS ? query.type : '';
    let focusId = Number(query.id) || null;
    let list = null, seq = 0, first = true;
    const opened = new Set(), long = new Set(), fresh = new Set(); // trucks and cards opened up; alerts that came while looking

    setHtml(main, html`<div class="page">
      <div class="bar"><div class="chips" id="alKinds" role="group" aria-label="Turi"></div><span class="spacer"></span>
        <div class="seg" id="alState" role="group" aria-label="Holat"><button type="button" data-s="open">Yangi</button><button type="button" data-s="all">Barchasi</button></div></div>
      <div class="al" id="alList"><div class="empty">Yuklanmoqda…</div></div>
      <button class="btn btn-ghost al-all" id="alAckAll" type="button" hidden>${icon('check')}<span>Hammasini ko'rildi deb belgilash</span></button>
    </div>`);
    const box = $('#alList', main);
    const url = () => replaceQuery('ogohlantirish', { state: which === 'all' ? 'all' : '', type, id: focusId || '' });

    // --- one alert, one truck, one kind ---
    const seen = (ids, title, cls = 'round-btn') => html`<button class="${cls}" type="button" data-ack="${ids.join(',')}" title="${title}" aria-label="${title}">${icon('check')}</button>`;
    const links = (a) => {
      const point = a.data?.lat != null, day = dayOf(since(a));
      return html`${a.vehicleId && a.type === 'unknown_stop' ? html`<a class="round-btn soft al-now" href="#/xarita?v=${a.vehicleId}" title="Xaritada" aria-label="Xaritada">${icon('map')}</a>` : ''}
        ${a.vehicleId && point && a.type !== 'unknown_stop' ? html`<a class="round-btn soft" href="#/transport/${a.vehicleId}?day=${day}" title="Shu kungi yo'li" aria-label="Shu kungi yo'li">${icon('map')}</a>` : ''}
        ${a.type === 'unknown_stop' && point ? html`<a class="round-btn soft" href="#/joylar?lat=${a.data.lat}&lng=${a.data.lng}" title="${state.isOwner ? 'Joyni nomlash' : "Joyni ko'rish"}" aria-label="${state.isOwner ? 'Joyni nomlash' : "Joyni ko'rish"}">${icon('pin')}</a>` : ''}`;
    };
    const who = (a) => (a.ackedAt ? html`<span class="al-who">${icon('check')} Ko'rdi: ${a.ackedBy || '—'}, ${when(a.ackedAt)}</span>` : '');
    const text = (a) => (plain(a) ? [dayTime(a.t), a.body] : [dayTime(since(a)), where(a)]).filter(Boolean).join(', ');
    const marks = (a) => `${a.ackedAt ? 'acked' : ''} ${a.id === focusId ? 'focus' : ''} ${fresh.has(a.id) ? 'new' : ''}`;
    const oneHtml = (a) => html`<div class="al-one ${marks(a)}" data-id="${a.id}" tabindex="-1"><div class="al-main"><span>${figure(a) ? html`<b>${figure(a)}</b> ` : ''}${text(a)}</span>${who(a)}</div>
      <div class="al-acts">${links(a)}${a.ackedAt ? '' : seen([a.id], "Ko'rildi")}</div></div>`;
    function truckHtml(kind, l) {
      const a = l[0], key = `${kind}:${a.vehicleId || a.id}`, many = l.length > 1, open = l.filter((x) => !x.ackedAt);
      const v = state.vehicles.get(a.vehicleId);
      const day = `#/transport/${a.vehicleId}?day=${dayOf(since(a))}`;
      const on = many && (opened.has(key) || l.some((x) => x.id === focusId));
      const name = plain(a) ? html`<b class="al-title">${a.title}</b>` : html`<a href="${day}">${plate(a.vehicleLabel || `#${a.vehicleId}`)}</a>`;
      const back = kind === 'no_signal' && open.length && v?.inGps && v.status !== 'offline';
      const big = many ? html`<button class="al-times" type="button" data-open="${key}" aria-expanded="${on}">${l.length} marta ${icon('down')}</button>` : figure(a) ? html`<b>${figure(a)}</b>` : '';
      return html`<div class="al-row ${many ? (open.length ? '' : 'acked') : marks(a)}" ${many ? '' : html`data-id="${a.id}" tabindex="-1"`}>
          ${a.vehicleId ? html`<a class="al-pic" href="${day}" tabindex="-1" aria-hidden="true">${art(v?.type, still(a) ? 'idle' : 'stopped')}</a>` : html`<span class="al-pic">${icon(a.severity === 'info' ? 'info' : 'alert', a.severity === 'critical' ? 'bad' : 'warn')}</span>`}
          <div class="al-main"><span>${name}${big}${!many && still(a) ? html`<span class="pill warn">Hali shu yerda</span>` : ''}${back ? html`<span class="pill good">Signal qaytgan</span>` : ''}</span><span>${many ? `Oxirgisi: ${text(a).replace(/^[BK]/, (c) => c.toLowerCase())}` : text(a)}</span>${many ? '' : who(a)}</div>
          <div class="al-acts">${links(a)}${open.length ? seen(open.map((x) => x.id), many && open.length > 1 ? `Ko'rildi: ${open.length} tasi ham` : "Ko'rildi") : ''}</div></div>
        ${on ? html`<div class="al-list">${l.map(oneHtml)}</div>` : ''}`;
    }
    function kindHtml(kind, l) {
      const [ic, tone, name, why] = KINDS[kind];
      const byTruck = new Map();
      for (const a of l) { const k = plain(a) ? `a${a.id}` : a.vehicleId; byTruck.set(k, [...(byTruck.get(k) || []), a]); }
      const rows = [...byTruck.values()], open = l.filter((a) => !a.ackedAt);
      const all = long.has(kind) || rows.length <= FEW + 1 || rows.slice(FEW).some((r) => r.some((a) => a.id === focusId));
      return html`<header>${patch(ic, tone)}<div><h2>${name}</h2><span>${why}</span></div>${open.length ? html`<button class="btn btn-sm" type="button" data-kind="${kind}" title="Hammasi ko'rildi" data-ack="${open.map((a) => a.id).join(',')}">${icon('check')}<span>${open.length > 1 ? "Hammasi ko'rildi" : "Ko'rildi"}</span></button>` : ''}</header>
        ${(all ? rows : rows.slice(0, FEW)).map((r) => truckHtml(kind, r))}
        ${all ? '' : html`<button class="btn btn-ghost more" type="button" data-long="${kind}">Yana ${rows.length - FEW} ta</button>`}`;
    }

    function draw() {
      const n = (k) => list.filter((a) => a.type === k || (k === 'system' && !KINDS[a.type])).length;
      // In "Barchasi" the numbers would only say how far back the list goes.
      redraw($('#alKinds', main), html`<button class="chip" type="button" data-f="" aria-pressed="${!type}">Hammasi${which === 'open' ? html`<b>${list.length}</b>` : ''}</button>
        ${Object.entries(KINDS).filter(([k]) => (which === 'all' ? k !== 'speeding' : n(k)) || k === type).map(([k, [ic, , name]]) => html`<button class="chip" type="button" data-f="${k}" aria-pressed="${type === k}">${icon(ic)}${name}${which === 'open' ? html`<b>${n(k)}</b>` : ''}</button>`)}`);
      for (const b of $$('#alState button', main)) b.setAttribute('aria-pressed', String(b.dataset.s === which));
      const kinds = Object.keys(KINDS).map((k) => [k, list.filter((a) => a.type === k || (k === 'system' && !KINDS[a.type]))]).filter(([k, l]) => l.length && (!type || k === type));
      // Two columns of about the same height; on a phone they are one, in the order they matter (`order`).
      const cols = [[], []], high = [0, 0];
      kinds.forEach(([k, l], i) => {
        const c = high[1] < high[0] ? 1 : 0;
        cols[c].push(html`<section class="card al-group" data-group="${k}" style="order:${i}">${kindHtml(k, l)}</section>`);
        high[c] += 1.2 + Math.min(FEW, new Set(l.map((a) => (plain(a) ? `a${a.id}` : a.vehicleId))).size);
      });
      box.classList.toggle('one', kinds.length === 1);
      redraw(box, kinds.length ? html`${cols.filter((c) => c.length).map((c) => html`<div class="al-col">${c}</div>`)}`
        : html`<div class="card al-empty">${patch('check', 'green')}<div><h2>${which === 'open' ? 'Hammasi joyida' : "Ogohlantirishlar yo'q"}</h2><span>${which === 'open' ? "Ko'rilmagan ogohlantirish yo'q" : ''}</span></div></div>`);
      $('#alAckAll', main).hidden = !!type || kinds.length < 2 || !list.some((a) => !a.ackedAt);
    }

    async function load() {
      const my = ++seq;
      try {
        const ask = (all) => get(`/api/alerts?${qs({ state: all ? '' : 'open', type: all ? type : '', limit: all ? 300 : 500 })}`);
        let rows = await ask(which === 'all');
        if (first && focusId && which === 'open' && !rows.some((a) => a.id === focusId)) { // seen already: it is in "Barchasi"
          const all = await ask(true);
          if (all.some((a) => a.id === focusId)) { which = 'all'; rows = all; }
        }
        if (!main.isConnected || my !== seq) return;
        list = rows;
        if (first && focusId && !list.some((a) => a.id === focusId)) focusId = null;
        draw();
        if (first && focusId) requestAnimationFrame(() => { const row = $(`[data-id="${focusId}"]`, box); row?.scrollIntoView({ block: 'center' }); row?.focus({ preventScroll: true }); });
        first = false;
        fresh.clear();
      } catch (e) {
        if (!main.isConnected || my !== seq) return;
        toastError(e);
        if (!list) setHtml(box, html`<div class="empty">Yuklab bo'lmadi: ${e.message}</div>`);
      }
    }
    const reload = debounce(() => { if (main.isConnected) load(); }, 300);

    // --- choosing and marking ---
    const change = () => { focusId = null; url(); load(); };
    $('#alState', main).addEventListener('click', (e) => { const b = e.target.closest('[data-s]'); if (b && b.dataset.s !== which) { which = b.dataset.s; change(); } });
    $('#alKinds', main).addEventListener('click', (e) => {
      const b = e.target.closest('[data-f]');
      if (!b || b.dataset.f === type) return;
      type = b.dataset.f; focusId = null; url();
      if (which === 'all') load(); else draw();
    });
    box.addEventListener('click', async (e) => {
      const open = e.target.closest('[data-open]'), more = e.target.closest('[data-long]'), b = e.target.closest('[data-ack]');
      if (open) {
        if (open.getAttribute('aria-expanded') === 'true') { opened.delete(open.dataset.open); focusId = null; } else opened.add(open.dataset.open);
        draw();
        $(`[data-open="${CSS.escape(open.dataset.open)}"]`, box)?.focus({ preventScroll: true });
      }
      if (more) { long.add(more.dataset.long); draw(); }
      if (!b) return;
      const ids = b.dataset.ack.split(',').map(Number);
      if (b.dataset.kind && ids.length > 1 && !await confirmDialog(KINDS[b.dataset.kind][2], `${ids.length} ta ogohlantirish ko'rildi deb belgilansinmi?`, 'Belgilash')) return;
      b.disabled = true;
      try {
        if (ids.length === 1) await post(`/api/alerts/${ids[0]}/ack`); else await post('/api/alerts/ack-all', { ids });
        await load();
      } catch (ex) { b.disabled = false; toastError(ex); }
    });
    $('#alAckAll', main).addEventListener('click', async () => {
      const n = list.filter((a) => !a.ackedAt).length;
      if (!await confirmDialog("Hammasini ko'rildi deb belgilash", `Barcha yangi ogohlantirishlar (${n} ta) ko'rildi deb belgilansinmi?`, 'Belgilash')) return;
      try {
        const r = await post('/api/alerts/ack-all');
        toast({ title: `${r.acked} ta ogohlantirish ko'rildi deb belgilandi`, kind: 'good', timeout: 4000 });
        load();
      } catch (ex) { toastError(ex); }
    });

    const offs = [
      state.on('alert', (a) => { if (list && !list.some((x) => x.id === a.id) && (which === 'open' || !type || a.type === type)) { list.unshift(a); fresh.add(a.id); draw(); } }),
      state.on('alert:update', reload),
    ];
    const tick = setInterval(() => { if (list) draw(); }, 60e3); // "25 daq" of a truck still there
    await load();
    return () => { seq++; clearInterval(tick); offs.forEach((off) => off()); };
  },
};
