// One pass through the gate: who, which way, when, every photo, and what GPS said. Telegram alerts link here.
import { get, state } from '../../api.js';
import { html, icon, setHtml, hms, dayOf, dur, lightbox, GATE_STATUS } from '../../ui.js';
import { evLabel, wayWord, dayName, empty, typeOf } from '../parts.js';
import { art, plate } from '../../art.js';

const BY = { alias: 'sozlangan raqam bo\'yicha', similar: "o'xshash raqam bo'yicha", learned: "GPS chiqishlaridan o'rganilgan", gps: "GPS bo'yicha (raqam o'qilmadi)" };

export default {
  async render(host, { params, setTitle }) {
    const id = Number(params[0]);
    let ev;
    try { ev = await get(`/api/gate-events/${id}`); } catch (e) {
      if (e.status !== 404) throw e;
      setHtml(host, empty("Bu o'tish topilmadi (o'chirilgan bo'lishi mumkin)"));
      return null;
    }
    const draw = () => {
      setTitle(wayWord(ev));
      const [statusText, statusCls] = GATE_STATUS[ev.status] || [ev.status, ''];
      const facts = [
        ev.staySeconds != null && ['Ichkarida', dur(ev.staySeconds)],
        ev.vehicleId && ['GPS', html`<span class="${statusCls}-text">${statusText}</span>${ev.note ? html`<div class="small muted">${ev.note}</div>` : ''}`],
        ev.vehicleId && ev.plateText && ev.plateText !== ev.vehicleLabel && ["O'qilgan raqam", ev.plateText],
        BY[ev.identifiedBy] && ['Aniqlandi', BY[ev.identifiedBy]],
        ev.gap && ['Eslatma', ev.direction === 'in' ? 'Oldingi chiqishi qayd etilmagan' : 'Kirishi qayd etilmagan'],
      ].filter(Boolean);
      setHtml(host, html`
        <div class="tg-photos">${ev.photos.length ? ev.photos.map((p, i) => html`<button type="button" class="tg-photo" data-src="${p.url}" aria-label="${p.name}: kattalashtirish"><img src="${p.url}" alt="${p.name}">${i ? '' : html`<span class="tg-shot-foot"><span class="tg-tag ${ev.direction}">${icon(ev.direction)}${wayWord(ev)}</span></span>`}</button>`) : empty("Rasm yo'q")}</div>
        <div class="tg-card"><div class="tg-truck"><span class="tg-pic big">${art(ev.vehicleId ? typeOf(ev.vehicleId) : 'unknown', ev.vehicleId ? '' : 'offline')}<span class="tg-way mini ${ev.direction}">${icon(ev.direction)}</span></span>
          <div class="tg-row-main">${plate(evLabel(ev), 'large')}
            <span class="muted">${wayWord(ev)} · ${dayName(dayOf(ev.t))}, ${hms(ev.t)}${ev.vehicleId ? '' : ev.plateValid ? ' · begona' : ''}</span></div></div></div>
        ${facts.length || ev.vehicleId ? html`<div class="tg-list tg-facts">
          ${facts.map(([k, v]) => html`<div class="tg-line"><span>${k}</span><span>${v}</span></div>`)}
          ${ev.vehicleId ? html`<a class="tg-line" href="#/v/${ev.vehicleId}"><span>Transport</span><b>${ev.vehicleLabel} ›</b></a>` : ''}
        </div>` : ''}`);
    };
    draw();
    host.addEventListener('click', (e) => { const p = e.target.closest('[data-src]'); if (p) lightbox(p.dataset.src); });
    // The GPS check and the top view arrive a minute or two after the pass.
    const off = state.on('gate:update', (u) => { if (u.id === id) { ev = u; draw(); } });
    return off;
  },
};
