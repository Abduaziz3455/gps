// Transport: the whole fleet on one screen. Every vehicle as a card with its picture, plate, status, place and today's
// figures; a card opens the vehicle's own page (vehicle.js). ?holat= is the status shown.
import { state } from '../api.js';
import { $, html, setHtml, icon, num, debounce } from '../ui.js';
import { art, plate } from '../art.js';
import { whereText } from '../places.js';
import { ORDER, byStatus, redraw, statusChips, statusText } from '../fleet.js';
import { replaceQuery } from './reports.js';

const card = (v) => html`<a class="tcard ${v.cameraOnly ? 'camera' : v.status}" href="#/transport/${v.id}" data-id="${v.id}" title="${v.gpsName && v.gpsName !== v.label ? `GPS'da: ${v.gpsName}` : ''}">
    <span class="tcard-pic">${art(v.type, v.cameraOnly ? 'stopped' : v.status)}</span>
    ${plate(v.label)}
    <span class="tcard-status">${v.cameraOnly ? html`<span class="pill">Faqat kamera</span>` : html`<span class="status ${v.status}">${statusText(v)}</span>`}</span>
    ${v.driver ? html`<span class="tcard-driver" title="Haydovchi">${v.driver}</span>` : ''}
    <span class="tcard-where">${icon('pin')}<span>${v.cameraOnly ? "GPS trekeri yo'q" : whereText(v) || "Joy noma'lum"}</span></span>
    <span class="tcard-nums"><b>${v.today.trips}</b> reys <b>${num(v.today.km)}</b> km</span></a>`;

export default {
  render(main, { query }) {
    let filter = query.holat in ORDER ? query.holat : null;
    setHtml(main, html`<div class="page">
      <div class="chips" id="trChips" role="group" aria-label="Holat"></div>
      <div class="tcards" id="trCards"></div>
    </div>`);
    const draw = () => {
      redraw($('#trChips', main), statusChips(filter, state.vehicles.size));
      const list = [...state.vehicles.values()].filter((v) => !filter || (v.inGps && v.status === filter)).sort(byStatus);
      redraw($('#trCards', main), list.length ? html`${list.map(card)}` : html`<div class="empty">${art('mixer', 'offline')}<span>${filter ? "Bunday holatdagi mashina yo'q" : "Transport yo'q"}</span></div>`);
    };
    draw();
    $('#trChips', main).addEventListener('click', (e) => {
      const b = e.target.closest('[data-f]');
      if (!b) return;
      filter = b.dataset.f && filter !== b.dataset.f ? b.dataset.f : null;
      replaceQuery('transport', { holat: filter });
      draw();
    });
    const off = state.on('vehicles:changed', debounce(() => { if (main.isConnected) draw(); }, 400));
    const every = setInterval(draw, 60e3); // "Signal yo'q: 12 daq" goes on
    return () => { off(); clearInterval(every); };
  },
};
