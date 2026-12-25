// The map on a phone (the mini app, and the site on a small screen): what matters at this zoom, and no more.
//
// - A truck is one round mark with its number in it ("870"), coloured by its status; no plate beside it until close up.
// - Trucks standing in a yard or at a named place are a count by its name, "TBB Hovli-2 5", until the map is zoomed in
//   so far that there is room for them inside the circle. Those on top of each other anywhere else are one with "+1".
// - A place with no truck is a dot. Its name comes when zoomed in, where there is room.
// - Names cover neither each other nor a truck: each goes on its place, else above, below, right or left of it. A yard's,
//   and one with trucks, is always there: with all of those taken, in the nearest room there is.
//
// Worked out again on each zoom and whenever the trucks change (VehicleLayer in map.js calls arrange).
/* global L */
import { state } from './api.js';
import { esc, icon } from './ui.js';
import { placePanel } from './places.js';

const AREA_PX = 18; // an area smaller than this on the screen is not drawn, its name stands on it
const OPEN_PX = 80; // from this radius the trucks inside are shown one by one
const NAMES_ZOOM = 13; // names of places with no truck, from here
const PLATES_ZOOM = 16; // whole plates under the trucks, from here
const TOP_ZOOM = 18;
const TRUCK_R = { moving: 18, idle: 16, stopped: 15, offline: 15 };
const SAME_PX = 28; // trucks closer than this would hide each other's numbers
const REACH_PX = 400; // how far from its place room is looked for, for a name that has to be there
const STEP_PX = 4;
const RANK = { moving: 1, idle: 2, stopped: 3, offline: 4 };
const SIDES = ['above', 'below', 'right', 'left'];

const hit = (a, b) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
const round = (c, r) => ({ l: c.x - r, r: c.x + r, t: c.y - r, b: c.y + r });

/** The box of a w × h name on, or at one side of, a mark of radius m at point c; dx: above or below, moved this much along. */
function boxAt([side, m, dx = 0], c, w, h) {
  if (side === 'on') return { l: c.x - w / 2, r: c.x + w / 2, t: c.y - h / 2, b: c.y + h / 2 };
  if (side === 'above' || side === 'below') return { l: c.x - w / 2 + dx, r: c.x + w / 2 + dx, ...(side === 'above' ? { t: c.y - m - h, b: c.y - m } : { t: c.y + m, b: c.y + m + h }) };
  return { t: c.y - h / 2, b: c.y + h / 2, ...(side === 'right' ? { l: c.x + m, r: c.x + m + w } : { l: c.x - m - w, r: c.x - m }) };
}

/**
 * The nearest room for a w × h name outside a mark of radius m at point c, as [side, m, dx] for boxAt; null when there is
 * none. ok(box): nothing is there. A little further out but in line with the mark is better than close by and askew.
 */
function nearestRoom(c, m, w, h, ok) {
  let best = null, least = Infinity;
  for (let dy = -REACH_PX; dy <= REACH_PX; dy += STEP_PX) {
    for (let dx = -REACH_PX; dx <= REACH_PX; dx += STEP_PX) {
      const away = Math.hypot(Math.max(0, Math.abs(dx) - w / 2), Math.max(0, Math.abs(dy) - h / 2));
      const cost = away + Math.abs(dx) * 0.1;
      if (away < m || cost >= least) continue;
      const spot = ['below', dy - h / 2, dx];
      if (ok(boxAt(spot, c, w, h))) { best = spot; least = cost; }
    }
  }
  return best;
}

/** "870" of "10 870 HAD": how people call the truck. Null for a name that is not a plate. */
export function truckNumber(label) {
  const m = /^\d\d ?(?:[A-Z] ?)?(\d{3}) ?\p{L}{2,3}$/u.exec(label || '');
  return m ? m[1] : null;
}

export class CalmMap {
  constructor(map, host, editable) {
    this.map = map;
    this.host = host;
    this.editable = editable;
    this.layer = null; // the trucks (VehicleLayer)
    this.groups = new Map(); // truck id -> the trucks under its mark, itself included
    map.getContainer().classList.add('map-calm');
    map.createPane('places');
    this.drawn = L.layerGroup().addTo(map);
    this.redraw();
    this.off = state.on('places:changed', () => this.redraw());
    map.on('moveend', () => this.arrange()); // a zoom ends with one too
  }

  destroy() { this.off(); }

  redraw() {
    this.drawn.clearLayers();
    const yard = state.me?.yard;
    const canEdit = state.isOwner && this.editable;
    const places = [...state.places].sort((a, b) => Number(!!b.yard) - Number(!!a.yard) || Number(b.countsTrip !== false) - Number(a.countsTrip !== false) || b.radiusM - a.radiusM || a.id - b.id);
    this.areas = [...(yard ? [{ ...yard, home: true, place: null }] : []), ...places.map((p) => ({ ...p, home: !!p.yard, place: p }))].map((a) => {
      const area = L.circle([a.lat, a.lng], { radius: a.radiusM, className: `${a.home ? 'yard-area' : 'place-area named'}`, interactive: false }).addTo(this.drawn);
      const marker = L.marker([a.lat, a.lng], { pane: 'places', keyboard: false, icon: L.divIcon({ className: '', iconSize: [0, 0],
        html: `<div class="spot${a.home ? ' is-yard' : ''}${canEdit && a.place ? ' can-edit' : ''}"><i class="spot-dot"></i><div class="spot-label">${a.home ? icon('home') : ''}<span class="spot-name">${esc(a.name)}</span><b class="spot-n" hidden></b></div></div>` }) }).addTo(this.drawn);
      const it = { ...a, area, el: marker.getElement().firstElementChild, trucks: [], sizes: {}, side: null };
      marker.on('click', () => {
        if (it.trucks.length) this.map.fitBounds(L.latLng(a.lat, a.lng).toBounds(2 * a.radiusM), { padding: [20, 20], maxZoom: TOP_ZOOM });
        else if (canEdit && a.place) placePanel({ host: this.host, map: this.map, lat: a.lat, lng: a.lng, place: a.place });
      });
      return it;
    });
    this.arrange();
  }

  /** Several trucks under this one's mark, and room to zoom in: they come apart. True when it did. */
  open(id) {
    const all = this.groups.get(id);
    if (!all || this.map.getZoom() >= TOP_ZOOM) return false;
    const b = L.latLngBounds(all.map((v) => [v.lat, v.lng]));
    this.map.setView(b.getCenter(), Math.min(TOP_ZOOM, Math.max(this.map.getZoom() + 2, this.map.getBoundsZoom(b, false, L.point(160, 160)))));
    return true;
  }

  arrange(layer = this.layer) {
    this.layer = layer;
    const { map } = this;
    const zoom = map.getZoom();
    const at = (x) => map.latLngToLayerPoint([x.lat, x.lng]);
    if (zoom !== this.zoom) for (const a of this.areas) { a.side = null; a.pushed = false; }
    this.zoom = zoom;
    for (const a of this.areas) {
      a.c = at(a);
      a.r = Math.abs(a.c.y - map.latLngToLayerPoint([a.lat + a.radiusM / 111320, a.lng]).y);
      a.trucks = [];
    }

    // The trucks: those standing in an area too small to show them are its count; one on top of another goes under it.
    const selected = layer?.selected;
    const trucks = [...(layer?.markers ?? [])].map(([id, m]) => ({ v: state.vehicles.get(id), m, el: m.getElement() })).filter((t) => t.v && t.el)
      .sort((a, b) => Number(b.v.id === selected) - Number(a.v.id === selected) || RANK[a.v.status] - RANK[b.v.status] || a.v.id - b.v.id);
    const shown = [];
    this.groups.clear();
    for (const t of trucks) {
      const { v } = t;
      t.c = at(v);
      t.r = TRUCK_R[v.status] || 15;
      let into = null;
      if (v.id !== selected) {
        const area = v.status === 'moving' ? null : this.areas.filter((a) => a.r < OPEN_PX && map.distance(a, v) <= a.radiusM).sort((a, b) => a.r - b.r)[0];
        if (area) { area.trucks.push(v); into = area; }
        else {
          into = shown.find((o) => o.v.id !== selected && Math.hypot(o.c.x - t.c.x, o.c.y - t.c.y) < SAME_PX);
          if (into) this.groups.set(into.v.id, [...(this.groups.get(into.v.id) || [into.v]), v]);
        }
      }
      t.el.style.display = into ? 'none' : '';
      if (!into) shown.push(t);
    }
    for (const t of shown) {
      const more = t.el.querySelector('.vm-more');
      const n = (this.groups.get(t.v.id)?.length ?? 1) - 1;
      more.hidden = !n;
      more.textContent = n ? `+${n}` : '';
    }

    // The names. First those that say where trucks are, then the rest.
    const taken = shown.flatMap((t) => {
      const n = (this.groups.get(t.v.id)?.length ?? 1) - 1;
      if (!n) return [round(t.c, t.r)];
      const w = 12 + 7 * `+${n}`.length; // its "+N", at the top right (.vm-more)
      return [round(t.c, t.r), { l: t.c.x + 27 - w, r: t.c.x + 27, t: t.c.y - 25, b: t.c.y - 4 }];
    });
    /** The whole plate under a truck: always for the chosen one, for the rest close up where there is room. */
    const plate = (t) => {
      const w = t.v.label.length * 6.7 + 12, top = t.r + 3;
      const b = { l: t.c.x - w / 2, r: t.c.x + w / 2, t: t.c.y + top, b: t.c.y + top + 17 };
      const show = t.v.id === selected || (zoom >= PLATES_ZOOM && !taken.some((x) => hit(b, x)));
      t.el.firstElementChild.classList.toggle('no-label', !show);
      if (show) taken.push(b);
    };
    for (const t of shown) if (t.v.id === selected) plate(t);
    // Where the chosen truck comes from: its ring (.way-from), and that place named at any zoom.
    const from = selected != null && layer?.way?.from;
    if (from) { const c = at(from); taken.push(round(c, 10)); }
    const names = []; // the boxes of the names drawn
    const o = map.containerPointToLayerPoint([0, 0]), size = map.getSize();
    const view = { l: o.x + 4, r: o.x + size.x - 4, t: o.y + 4, b: o.y + size.y - 4 };
    const inside = (b) => b.l >= view.l && b.r <= view.r && b.t >= view.t && b.b <= view.b;
    const seen = (p) => p.x > view.l && p.x < view.r && p.y > view.t && p.y < view.b;
    const weight = (a) => (a.home ? 1000 : 0) + (from && a.name === from.name ? 500 : 0) + a.trucks.length;
    for (const a of [...this.areas].sort((x, y) => weight(y) - weight(x))) {
      const n = a.trucks.length;
      const main = a.home || n > 0 || (from && a.name === from.name);
      const box = a.el.querySelector('.spot-label'), count = a.el.querySelector('.spot-n');
      count.hidden = !n;
      count.textContent = n || '';
      if (n) count.title = `${n} ta mashina turibdi`;
      const small = a.r < AREA_PX;
      const near = small ? 7 : a.r + 4;
      a.el.classList.toggle('is-main', main); // before measuring
      const [w, h] = (a.sizes[n] ||= [box.offsetWidth, box.offsetHeight]);
      // A name stays where it is, so names don't jump about as trucks pass, unless something is there now or the edge of
      // the screen cuts it: then another place for it, a whole one if there is any.
      const spots = [...(main && small ? [['on', near]] : []), ...SIDES.map((s) => [s, near])];
      const clear = (b) => !taken.some((x) => hit(b, x));
      const free = (s) => clear(boxAt(s, a.c, w, h));
      const whole = (s) => { const b = boxAt(s, a.c, w, h); return inside(b) && clear(b); };
      /** This side, moved along by the edge of the screen as far as the name still belongs to its place. */
      const fitted = ([side, m, along = 0]) => {
        const b = boxAt([side, m, along], a.c, w, h);
        const dx = along + (side === 'above' || side === 'below' ? Math.max(0, view.l - b.l) + Math.min(0, view.r - b.r) : 0);
        return Math.abs(dx) <= w / 2 && whole([side, m, dx]) ? [side, m, dx] : null;
      };
      let named = main || zoom >= NAMES_ZOOM || a.r >= 40;
      if (named) {
        const now = a.side && free(a.side) ? a.side : null;
        const stay = now && whole(now) ? now : null;
        let spot = a.pushed ? null : stay; // pushed away by trucks: back to its place as soon as they are gone
        if (!spot && seen(a.c)) for (const s of spots) { spot = fitted(s); if (spot) break; }
        a.pushed = false;
        if (!spot && main) {
          spot = stay || (seen(a.c) && nearestRoom(a.c, near, w, h, (b) => inside(b) && clear(b)));
          a.pushed = !!spot;
        }
        spot ||= now || spots.find(free) || (main && nearestRoom(a.c, near, w, h, clear));
        if (spot) { a.side = spot; const b = boxAt(spot, a.c, w, h); taken.push(b); names.push(b); } else named = false;
      }
      const [side, m, dx = 0] = a.side || ['above', near];
      a.el.classList.toggle('is-open', n > 0);
      a.el.classList.toggle('no-name', !named);
      a.bare = !small || (main && side === 'on');
      box.dataset.side = side;
      box.style.setProperty('--m', `${m}px`);
      box.style.setProperty('--dx', `${dx}px`);
      a.area.getElement()?.classList.toggle('is-tiny', small);
    }

    // A dot under another place's name would look like a part of it.
    for (const a of this.areas) a.el.classList.toggle('no-dot', a.bare || names.some((b) => hit(round(a.c, 3), b)));
    for (const t of shown) if (t.v.id !== selected) plate(t);
  }
}
