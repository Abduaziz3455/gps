// The yards with the trucks standing in them, longest first: on Bugun and on Darvoza. From /api/yard.
import { state } from './api.js';
import { html, icon, dur, when } from './ui.js';
import { art, plate } from './art.js';

const LONG_S = 2 * 3600; // vehicles that aren't ours, inside this long, stand out

/** @returns {{count:number, markup:object}} */
export function yardBoxes(yard) {
  const now = Date.now();
  const row = (x) => {
    const v = state.vehicles.get(x.vehicleId);
    const s = x.since ? (now - x.since) / 1000 : null;
    const how = x.silent ? `Oxirgi signal shu yerdan: ${when(x.silent)}` : x.gpsInYard ? "GPS bo'yicha" : x.fleet && !x.cameraOnly ? "Kamera bo'yicha, GPS signali yo'q" : "Kamera bo'yicha";
    const href = x.vehicleId ? `#/transport/${x.vehicleId}` : x.event ? `#/darvoza?event=${x.event.id}` : '#/darvoza';
    return html`<a class="yard-truck ${!x.fleet && s > LONG_S ? 'long' : ''}" href="${href}" title="${x.since ? `${when(x.since)} dan beri. ` : ''}${how}">${art(x.vehicleId ? v?.type : 'unknown', v?.status || 'offline')}<span>${plate(x.label || "Raqam yo'q")}<span>${x.silent ? "signal yo'q" : s != null ? dur(s) : '—'}</span></span></a>`;
  };
  // Each yard apart: the main one (cameras and GPS), then the places marked as yards (GPS only), then vehicles that aren't ours.
  const outside = yard.inside.filter((x) => !x.fleet);
  const groups = [{ name: yard.main, list: [...yard.inside.filter((x) => x.fleet), ...yard.gpsOnly] }, ...yard.others,
    ...(outside.length ? [{ name: 'Begona mashinalar', list: outside }] : [])];
  return {
    count: yard.fleet, // ours, as on Bugun; those that aren't have a box and a count of their own
    markup: html`${groups.map((g) => html`<div class="yard-box"><h3>${icon('home')} ${g.name} <span class="count">${g.list.length || ''}</span></h3>
      ${g.list.length ? html`<div class="yard-trucks">${[...g.list].sort((a, b) => (a.since || 0) - (b.since || 0)).map(row)}</div>` : html`<p class="muted">Bo'sh</p>`}</div>`)}`,
  };
}
