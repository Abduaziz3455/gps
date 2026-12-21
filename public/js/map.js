// Leaflet helpers: themed base map, the yard circle, vehicle markers.
/* global L */
import { get, state } from './api.js';
import { esc, icon } from './ui.js';
import { closePanelOf, placePanel } from './places.js';
import { addBasemap, canDraw } from './basemap.js';
import { CalmMap, truckNumber } from './calm.js';

// Where our own map (basemap.js) can't be had: OpenStreetMap's ready-made pictures in both themes; the dark theme darkens
// them with a CSS filter (.map-dark), since the free dark tile services now require API keys.
// They come through our own server (src/tiles.js): OpenStreetMap blocks browser requests without a Referer, and
// browsers, extensions and privacy settings can all strip it.
const TILES = { url: '/api/tiles/{z}/{x}/{y}', attr: '&copy; OpenStreetMap' };
const MAX_ZOOM = 19;

export const isDark = () => {
  const t = document.documentElement.dataset.theme;
  return t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
};

const WORK_AREA_M = 120_000; // trucks further from the yard than this don't set the opening view
const NEAR_ZOOM = 16; // from here parked trucks are far enough apart to show their labels
const YARD_MIN_RADIUS_PX = 24; // the marker keeps the yard this big on screen; 150 m is about 5 px at city zoom

/** The yard's true area, plus a marker that keeps it findable, and its name over the trucks, at any zoom. Where the name
 * goes, above its mark or beside it, is worked out with the places' names (drawPlaces). */
function drawYard(map, yard) {
  const at = [yard.lat, yard.lng];
  const area = L.circle(at, { radius: yard.radiusM, className: 'yard-area', interactive: false }).addTo(map);
  const pin = (html, zIndexOffset) => L.marker(at, { icon: L.divIcon({ className: '', iconSize: [0, 0], html }), interactive: false, keyboard: false, zIndexOffset }).addTo(map);
  const halo = pin('<div class="yard-mark"><div class="yard-halo"></div></div>', -1000);
  const label = pin(`<div class="yard-mark"><div class="yard-label">${icon('home')}<span>${esc(yard.name)}</span><span class="mark-more" hidden></span></div></div>`, 900);
  const update = () => {
    const centre = map.latLngToContainerPoint(at);
    const edge = map.latLngToContainerPoint([yard.lat + yard.radiusM / 111320, yard.lng]);
    const r = Math.abs(centre.y - edge.y);
    // Smaller than its mark: the mark alone, with a dot in the middle, not a circle inside a circle.
    halo.getElement().querySelector('.yard-halo').hidden = r >= YARD_MIN_RADIUS_PX;
    area.getElement()?.classList.toggle('is-tiny', r < YARD_MIN_RADIUS_PX);
    label.getElement().querySelector('.yard-label').style.setProperty('--yard-r', `${Math.max(r, YARD_MIN_RADIUS_PX)}px`);
  };
  map.on('zoomend', update);
  update();
  return { lat: yard.lat, lng: yard.lng, radiusM: yard.radiusM, label: () => label.getElement()?.querySelector('.yard-label') };
}

const PLACE_MIN_RADIUS_PX = 12; // like the yard: a small mark keeps a place findable when its true area is a few pixels
const SIDES = ['above', 'below', 'right', 'left']; // where a name may go around its mark, in this order
const GROUP_MAX_ZOOM = 18;

/** The box of a name w × h on one side of a mark of radius m at point c, `gap` from the mark. */
function sideBox(side, c, m, w, h, gap) {
  const g = m + gap;
  if (side === 'above') return { l: c.x - w / 2, r: c.x + w / 2, t: c.y - g - h, b: c.y - g };
  if (side === 'below') return { l: c.x - w / 2, r: c.x + w / 2, t: c.y + g, b: c.y + g + h };
  if (side === 'right') return { l: c.x + g, r: c.x + g + w, t: c.y - h / 2, b: c.y + h / 2 };
  return { l: c.x - g - w, r: c.x - g, t: c.y - h / 2, b: c.y + h / 2 };
}
const boxesHit = (a, b) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;

/**
 * Named places, drawn like the yard in a passive colour, in their own layer under every truck. A place marked as a yard
 * (TBB Hovli-2) is in the yard's colour. The owner taps a name to change the place.
 *
 * Zoomed out, places whose marks would sit on each other (a ring inside a ring) fold into one: the first of them, with
 * "+N" by its name; tapping it zooms in until they come apart. So does a ring with no room for its name on another
 * place's circle. The yards never fold away. Order: the yard, the yards,
 * places that count as reys, the rest; the larger first.
 *
 * Names never cover each other or the middle of another mark: each goes above its mark, else below, right or left,
 * whichever is free; only with no side free does it wait until zoomed in. The yard's name is always shown. Worked out
 * in layer points on each zoom, so a pan moves nothing; the yard's name's box is left on the map for the trucks' labels
 * (`map.yardLabelBox`).
 */
function drawPlaces(map, host, editable = true, yardMark = null) {
  map.createPane('places');
  const group = L.layerGroup().addTo(map);
  let items = [];
  const yardSize = {};
  let yardFolded = [];
  const pxRadius = (lat, lng, metres) => {
    const c = map.latLngToLayerPoint([lat, lng]);
    return { c, r: Math.abs(c.y - map.latLngToLayerPoint([lat + metres / 111320, lng]).y) };
  };
  /** Sizes as drawn, read once without a "+N" (a hidden name has none: the last one known, or a guess, is used). */
  const measure = (size, el, guessW, guessH) => {
    if (!size.w && el && !el.hidden && el.offsetWidth) { size.w = el.offsetWidth; size.h = el.offsetHeight; }
    return size.w ? size : { w: guessW, h: guessH };
  };
  /** Close enough that the places folded here come apart. */
  const zoomInto = (lead, folded) => {
    const pts = [lead, ...folded].map((x) => L.latLng(x.lat, x.lng));
    const b = L.latLngBounds(pts);
    const z = Math.min(GROUP_MAX_ZOOM, Math.max(map.getZoom() + 1, map.getBoundsZoom(b, false, L.point(120, 120))));
    map.setView(b.getCenter(), z);
  };
  const yardEl0 = yardMark?.label();
  if (yardEl0) {
    L.DomEvent.on(yardEl0, 'click', (ev) => {
      if (!yardFolded.length) return;
      L.DomEvent.stop(ev);
      zoomInto(yardMark, yardFolded);
    });
  }
  const update = () => {
    // Read: where each mark is, and its name's size.
    const entries = [];
    const yardEl = yardMark?.label();
    if (yardEl) {
      const { c, r } = pxRadius(yardMark.lat, yardMark.lng, yardMark.radiusM);
      const { w, h } = measure(yardSize, yardEl, (state.me?.yard?.name || '').length * 7 + 34, 24);
      entries.push({ el: yardEl, place: yardMark, c, m: Math.max(r, YARD_MIN_RADIUS_PX), keep: YARD_MIN_RADIUS_PX, w, h, gap: 5, always: true, home: true });
    }
    for (const it of items) {
      const root = it.marker.getElement();
      const label = root?.querySelector('.place-label');
      if (!label) continue;
      const { c, r } = pxRadius(it.p.lat, it.p.lng, it.p.radiusM);
      const { w, h } = measure(it.size, label, it.p.name.length * 6.6 + 34, it.p.yard ? 24 : 22);
      entries.push({ it, el: label, root, place: it.p, c, r, m: Math.max(r, PLACE_MIN_RADIUS_PX), keep: PLACE_MIN_RADIUS_PX, w, h, gap: 4, home: !!it.p.yard });
    }
    const dist = (a, b) => Math.hypot(a.c.x - b.c.x, a.c.y - b.c.y);
    const mid = (e) => Math.min(e.m, e.keep);
    const fold = (e, into) => { for (const f of [e, ...e.folded]) { f.into = into; into.folded.push(f); } e.folded = []; };
    // Fold: a mark whose middle would touch an earlier one's goes into it.
    let leads = [];
    for (const e of entries) {
      e.folded = [];
      const into = e.home ? null : leads.find((l) => dist(l, e) < mid(l) + mid(e));
      if (into) fold(e, into); else leads.push(e);
    }
    // Names: a free side for each, the middles of the marks shown kept clear.
    const layout = () => {
      const marks = leads.map((e) => { const k = mid(e); return { e, box: { l: e.c.x - k, r: e.c.x + k, t: e.c.y - k, b: e.c.y + k } }; });
      const placed = [];
      map.yardLabelBox = null;
      for (const e of leads) {
        const w = e.w + (e.folded.length ? 14 + 7 * String(e.folded.length).length : 0);
        const free = (box) => !placed.some((o) => boxesHit(box, o)) && !marks.some((k) => k.e !== e && boxesHit(box, k.box));
        e.side = SIDES.find((s) => free(sideBox(s, e.c, e.m, w, e.h, e.gap))) || (e.always ? 'above' : null);
        if (!e.side) continue;
        const box = sideBox(e.side, e.c, e.m, w, e.h, e.gap);
        placed.push(box);
        if (e.always) map.yardLabelBox = box;
      }
    };
    // A mark left with no room for its name, on the circle of a place whose name is shown, goes into that place too
    // (a site on the edge of a quarry's 2 km circle): "+1" says something is there. Then the names again, the "+N" taking room.
    for (let pass = 0; pass < 3; pass++) {
      layout();
      let moved = false;
      for (const e of leads.filter((x) => !x.side && !x.home)) {
        const host = leads.filter((l) => l !== e && l.side && !l.into && dist(l, e) < l.m + mid(e)).sort((a, b) => dist(a, e) - dist(b, e))[0];
        if (host) { fold(e, host); moved = true; }
      }
      if (!moved) break;
      leads = leads.filter((e) => !e.into);
    }
    // Write.
    for (const e of entries) {
      const shown = !e.into && !!e.side;
      e.el.hidden = !shown;
      if (shown) e.el.dataset.side = e.side;
      const more = e.el.querySelector('.mark-more');
      const n = e.into ? 0 : e.folded.length;
      more.hidden = !n;
      more.textContent = n ? `+${n}` : '';
      e.el.parentElement.classList.toggle('is-group', n > 0);
      if (e.always) { yardFolded = e.folded.map((f) => f.place); continue; }
      e.it.folded = n ? e.folded.map((f) => f.place) : null;
      e.el.parentElement.classList.toggle('is-folded', !!e.into);
      e.el.style.setProperty('--place-r', `${e.m}px`);
      e.root.querySelector('.place-halo').hidden = !!e.into || e.r >= PLACE_MIN_RADIUS_PX;
      const area = e.it.circle.getElement();
      area?.classList.toggle('is-tiny', e.r < PLACE_MIN_RADIUS_PX);
      area?.classList.toggle('is-folded', !!e.into);
    }
  };
  const order = (a, b) => Number(!!b.yard) - Number(!!a.yard) || Number(b.countsTrip !== false) - Number(a.countsTrip !== false) || b.radiusM - a.radiusM || a.id - b.id;
  const redraw = () => {
    group.clearLayers();
    const owner = state.isOwner && editable;
    items = [...state.places].sort(order).map((p) => {
      const yard = p.yard ? ' is-yard' : '';
      const circle = L.circle([p.lat, p.lng], { radius: p.radiusM, className: `place-area named${yard}`, interactive: false }).addTo(group);
      // Interactive for everyone: a folded group zooms in for anyone; only the owner's taps on a single place edit it.
      const marker = L.marker([p.lat, p.lng], { pane: 'places', interactive: true, keyboard: false, icon: L.divIcon({ className: '', iconSize: [0, 0],
        html: `<div class="place-mark${yard}${owner ? ' can-edit' : ''}"><div class="place-halo"></div><div class="place-label named">${icon(p.yard ? 'home' : 'pin')}<span class="place-name">${esc(p.name)}</span><span class="mark-more" hidden></span></div></div>` }) }).addTo(group);
      const it = { p, marker, circle, size: {}, folded: null };
      marker.on('click', () => {
        if (it.folded) zoomInto(p, it.folded);
        else if (owner) placePanel({ host, map, lat: p.lat, lng: p.lng, place: p });
      });
      return it;
    });
    update();
  };
  map.on('zoomend', update);
  redraw();
  return state.on('places:changed', redraw);
}

/** Working trucks are drawn over parked ones; the selected one over everything. */
const markerZ = (v, selected) => (selected ? 1000 : { moving: 500, idle: 400, stopped: 100 }[v.status] || 0);

/** OpenStreetMap's pictures as the background. Returns setDark(dark). */
function addPictures(map, dark) {
  const node = map.getContainer();
  const tiles = L.tileLayer(TILES.url, { attribution: TILES.attr, maxZoom: MAX_ZOOM }).addTo(map);
  // Leaflet never retries a failed tile: one hiccup at the tile server would leave a hole until the map moves.
  tiles.on('tileerror', ({ tile }) => {
    const tries = Number(tile.dataset.tries || 0);
    if (tries >= 2) return;
    tile.dataset.tries = tries + 1;
    setTimeout(() => { const src = tile.src; tile.src = ''; tile.src = src; }, 1500 * (tries + 1));
  });
  const setDark = (now) => node.classList.toggle('map-dark', now);
  setDark(dark);
  return setDark;
}

/** The map under everything: our own where there is one and it can be drawn, else the pictures. Returns setDark(dark). */
function addBackground(map) {
  const version = state.me?.basemap;
  let setDark;
  if (version && canDraw()) setDark = addBasemap(map, { version, dark: isDark(), failed: () => { setDark = addPictures(map, isDark()); } });
  else setDark = addPictures(map, isDark());
  return (dark) => setDark(dark);
}

/**
 * Map with a theme-following background and the yard circle. Returns {map, destroy}. editPlaces: false shows places
 * read-only; zoomAt: the corner of the + and − buttons; calm: the map for a small screen (calm.js).
 */
export function createMap(node, { center, zoom = 12, editPlaces = true, zoomAt = 'topleft', calm = false } = {}) {
  const yard = state.me?.yard;
  const map = L.map(node, { zoomControl: zoomAt === 'topleft', attributionControl: true, preferCanvas: false, maxZoom: MAX_ZOOM })
    .setView(center || (yard ? [yard.lat, yard.lng] : [41.31, 69.28]), zoom);
  map.attributionControl.setPrefix(false);
  if (zoomAt !== 'topleft') L.control.zoom({ position: zoomAt }).addTo(map);
  const setDark = addBackground(map);
  const themed = () => setDark(isDark());
  if (calm) map.calm = new CalmMap(map, node.parentElement, editPlaces);
  const offPlaces = calm ? () => map.calm.destroy() : drawPlaces(map, node.parentElement, editPlaces, yard ? drawYard(map, yard) : null);
  const setZoom = () => node.classList.toggle('map-near', map.getZoom() >= NEAR_ZOOM);
  map.on('zoomend', setZoom);
  setZoom();
  const off = state.on('theme', themed);
  const mq = matchMedia('(prefers-color-scheme: dark)');
  mq.addEventListener?.('change', themed);
  const ro = new ResizeObserver(() => map.invalidateSize());
  ro.observe(node);
  return {
    map,
    destroy() {
      off(); offPlaces(); mq.removeEventListener?.('change', themed); ro.disconnect();
      closePanelOf(map);
      // Leaving mid-zoom: Leaflet's pending zoom-end timer would run on the removed map.
      map._animatingZoom = false; // its zoom-end timer returns early when no zoom is in progress
      map.stop();
      map.remove();
    },
  };
}

const TYPE_PATHS = {
  mixer: '<path d="M2 16V9h5l2-3h4v10"/><path d="M13 8.5 21 6v7l-8 3"/><circle cx="6" cy="18" r="2"/><circle cx="17" cy="18" r="2"/>',
  dump: '<path d="M2 16v-5h5V7h3v9"/><path d="M10 9l11-3-1 8H10"/><circle cx="6" cy="18" r="2"/><circle cx="17" cy="18" r="2"/>',
  excavator: '<path d="M3 19h11v-4H3zM5 15v-4h5l2 4"/><path d="M12 11 17 4l4 5-2 2-2-2"/>',
  car: '<path d="M3 15v-3l2-5h14l2 5v3H3Z"/><circle cx="7" cy="16.5" r="1.8"/><circle cx="17" cy="16.5" r="1.8"/>',
  other: '<path d="M3 6h11v10H3zM14 9h4l3 3v4h-7"/><circle cx="7" cy="17.5" r="1.8"/><circle cx="17" cy="17.5" r="1.8"/>',
};

function markerHtml(v, selected, calm) {
  const svg = TYPE_PATHS[v.type] || TYPE_PATHS.other;
  const number = calm && truckNumber(v.label);
  return `<div class="vm ${esc(v.status)}${selected ? ' selected' : ''}" title="${esc(v.label)}">
    <div class="vm-pulse"></div>
    <div class="vm-arrow" style="transform:rotate(${Math.round(v.course || 0)}deg)"></div>
    <div class="vm-body">${number ? `<b>${number}</b>` : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${svg}</svg>`}</div>
    <div class="vm-label">${esc(v.label)}</div>${calm ? '<span class="vm-more" hidden></span>' : ''}</div>`;
}

const BODY_R = { moving: 18, idle: 16, stopped: 11, offline: 10 }; // radius of each marker in .vm-body, px

function circleHits(c, r, box) {
  const dx = c.x - Math.max(box.l, Math.min(c.x, box.r));
  const dy = c.y - Math.max(box.t, Math.min(c.y, box.b));
  return dx * dx + dy * dy < r * r;
}

const GAP_MS = 4 * 60e3; // no signal this long, and this far on: the truck's way in between is not known
const GAP_M = 300;

/**
 * The way of the chosen truck: from where it last really stood (4 minutes or longer, src/way.js) to where it is, as a line
 * behind it, with a ring at the start. For a truck that stands, the way that brought it there.
 * `onWay(first)`: the way is known now; first: for the truck just chosen.
 */
class Trail {
  constructor(map, onWay) {
    this.map = map;
    this.onWay = onWay;
    this.id = null;
    this.from = null; // {t, lat, lng, name}
    this.points = []; // [t, lat, lng], oldest first
    map.createPane('trails'); // over the areas, under the names and the trucks (app.css)
    this.line = L.layerGroup().addTo(map);
    // The live stream is back after a break: what was missed is on the server.
    map.once('unload', state.on('hello', () => { if (Date.now() - this.loadedAt > 5000) this.load(); }));
  }

  /** Another truck, or none. */
  choose(id) {
    if (id === this.id) return;
    this.id = id;
    this.from = null;
    this.points = [];
    this.going = null;
    this.line.clearLayers();
    this.load(true);
  }

  async load(first = false) {
    const id = this.id;
    if (id == null) return;
    this.loadedAt = Date.now();
    let way;
    try { way = await get(`/api/vehicles/${id}/way`); } catch { if (!first) return; way = { from: null, points: [] }; } // extra: the map works without it
    if (this.id !== id || !this.map.getPane('trails')?.isConnected) return; // another truck, or left meanwhile
    const newest = way.points.at(-1)?.[0] ?? 0;
    this.from = way.from;
    this.points = [...way.points, ...this.points.filter((p) => p[0] > newest)];
    const v = state.vehicles.get(id);
    if (this.shown && v) this.show(v);
    this.onWay?.(first);
  }

  /** Where the chosen truck is now; null while it is not on the map. */
  show(v) {
    this.shown = !!v;
    this.line.clearLayers();
    if (!v) return;
    const going = v.status === 'moving';
    if (this.going != null && going !== this.going) this.load(); // it stands, or set off again: it may come from somewhere else now
    this.going = going;
    const now = [v.recordTime || Date.now(), v.lat, v.lng];
    if (going && now[0] > (this.points.at(-1)?.[0] ?? 0)) this.points.push(now);
    if (this.points.length < 2) return;
    const parts = [[]], gaps = [];
    [...this.points, now].forEach((p, i, all) => {
      const last = all[i - 1];
      if (last && p[0] - last[0] > GAP_MS && this.map.distance([last[1], last[2]], [p[1], p[2]]) > GAP_M) {
        gaps.push([[last[1], last[2]], [p[1], p[2]]]);
        parts.push([]);
      }
      parts.at(-1).push([p[1], p[2]]);
    });
    const draw = (lines, className) => L.polyline(lines, { pane: 'trails', className, interactive: false, smoothFactor: 0.5 }).addTo(this.line);
    draw(parts, 'trail-edge');
    draw(parts, 'trail');
    if (gaps.length) draw(gaps, 'trail-gap');
    if (this.from) {
      L.marker([this.from.lat, this.from.lng], { interactive: false, keyboard: false, zIndexOffset: 900, // over the trucks parked there
        icon: L.divIcon({ className: '', iconSize: [0, 0], html: '<div class="way-from"></div>' }) }).addTo(this.line);
    }
  }

  /** The whole way, for a view of it; empty when there is none. */
  get all() {
    const v = state.vehicles.get(this.id);
    return this.points.length > 1 && v?.lat != null ? [...this.points.map((p) => [p[1], p[2]]), [v.lat, v.lng]] : [];
  }
}

/**
 * Keeps one marker per vehicle in sync with state.vehicles. `trail`: the chosen one with the way
 * it has come (`way`: from where, and all of it); `onWay(first)`: that is known now.
 * `covered`: how much of the map lies under something else, {left, right, bottom} in px; views are made for the rest.
 */
export class VehicleLayer {
  constructor(map, { onClick, filter = () => true, trail = false, onWay = null, covered = null } = {}) {
    this.map = map;
    this.onClick = onClick;
    this.filter = filter;
    this.covered = covered;
    this.markers = new Map();
    this.selected = null;
    this.trail = trail ? new Trail(map, (first) => { this.arrange(); onWay?.(first); }) : null;
    if (!map.calm) map.on('zoomend', () => this.declutter());
  }

  /** The chosen truck's way: {from, all}. */
  get way() { return this.trail; }

  /** What shows where at this zoom: on a small screen the whole map (calm.js), else the plates. */
  arrange() {
    if (this.map.calm) this.map.calm.arrange(this); else this.declutter();
  }

  sync(ids = null) {
    const list = ids ? ids.map((id) => state.vehicles.get(id)).filter(Boolean) : [...state.vehicles.values()];
    if (!ids) for (const id of this.markers.keys()) if (!state.vehicles.has(id)) { this.markers.get(id).remove(); this.markers.delete(id); if (id === this.selected) this.trail?.choose(null); }
    for (const v of list) {
      const show = v.lat != null && this.filter(v);
      let m = this.markers.get(v.id);
      if (!show) { if (m) { m.remove(); this.markers.delete(v.id); } if (v.id === this.selected) this.trail?.show(null); continue; }
      if (v.id === this.selected) this.trail?.show(v);
      const key = `${v.status}|${Math.round(v.course / 10)}|${v.label}|${v.type}|${this.selected === v.id}`;
      if (!m) {
        m = L.marker([v.lat, v.lng], { icon: this._icon(v), zIndexOffset: markerZ(v, this.selected === v.id), keyboard: false });
        m.on('click', () => { if (!this.map.calm?.open(v.id)) this.onClick?.(v.id); });
        m._key = key;
        m.addTo(this.map);
        this.markers.set(v.id, m);
      } else {
        animateTo(m, v.lat, v.lng);
        if (m._key !== key) { m.setIcon(this._icon(v)); m._key = key; }
        m.setZIndexOffset(markerZ(v, this.selected === v.id));
      }
    }
    this.arrange();
  }

  _icon(v) {
    return L.divIcon({ className: '', html: markerHtml(v, this.selected === v.id, !!this.map.calm), iconSize: [40, 40], iconAnchor: [20, 20] });
  }

  /**
   * Labels that would land on another label, or on a working truck, step aside; hover or tap still shows them.
   * Working trucks choose first, so the labels that stay are the ones that matter. Works from the sizes the CSS
   * draws: measuring every label would force a layout on each update.
   */
  declutter() {
    const near = this.map.getZoom() >= NEAR_ZOOM;
    const items = [];
    for (const [id, m] of this.markers) {
      const v = state.vehicles.get(id);
      const vm = m.getElement()?.querySelector('.vm');
      if (!v || !vm) continue;
      const p = this.map.latLngToContainerPoint(m.getLatLng());
      items.push({ v, vm, p, active: v.status === 'moving' || v.status === 'idle', rank: id === this.selected ? -1 : markerZ(v) * -1 });
    }
    items.sort((a, b) => a.rank - b.rank);
    const placed = [];
    const yb = this.map.yardLabelBox; // in layer points, wherever drawPlaces put the yard's name
    if (yb) {
      const o = this.map.layerPointToContainerPoint([0, 0]);
      placed.push({ l: yb.l + o.x, r: yb.r + o.x, t: yb.t + o.y, b: yb.b + o.y });
    }
    const body = (i) => BODY_R[i.v.status] || 10;
    for (const i of items) {
      const top = i.active ? 20 : 12;
      const w = i.v.label.length * 6.7 + 12;
      const box = { l: i.p.x - w / 2, r: i.p.x + w / 2, t: i.p.y + top, b: i.p.y + top + 17 };
      const onLabel = placed.some((o) => box.l < o.r && o.l < box.r && box.t < o.b && o.t < box.b);
      const onTruck = items.some((o) => o !== i && (o.active || !i.active) && circleHits(o.p, body(o), box));
      const wanted = i.active || near;
      const show = wanted && (i.v.id === this.selected || !(onLabel || onTruck));
      i.vm.classList.toggle('no-label', !show);
      if (show) placed.push(box);
    }
  }

  select(id) {
    const prev = this.selected;
    this.selected = id;
    this.trail?.choose(id);
    this.sync([prev, id].filter((x) => x != null));
  }

  /** Every truck, wherever it is, and the yard. */
  fit(padding = 48, animate = true) {
    this._fitTo([...this.markers.values()].map((m) => m.getLatLng()), padding, animate);
  }

  /** The opening view: the yard and the trucks around it. One truck in another region would shrink everything else to a dot. */
  fitWork(padding = 48, animate = false) {
    const yard = state.me?.yard;
    const all = [...this.markers.values()].map((m) => m.getLatLng());
    const near = yard ? all.filter((p) => this.map.distance(p, [yard.lat, yard.lng]) <= WORK_AREA_M) : all;
    this._fitTo(near.length ? near : all, padding, animate);
  }

  _fitTo(points, padding, animate) {
    const yard = state.me?.yard;
    if (points.length) this.show(yard ? [...points, L.latLng(yard.lat, yard.lng)] : points, 15, padding, animate);
  }

  /** These points, all in the part of the map that can be seen. */
  show(points, maxZoom, padding = 48, animate = true) {
    const { left = 0, right = 0, bottom = 0 } = this.covered?.() || {};
    // More room on top: the yard's name (and on some pages the map's buttons) sit there.
    this.map.fitBounds(L.latLngBounds(points), { paddingTopLeft: [padding + left, padding + 44], paddingBottomRight: [padding + right, padding + bottom], maxZoom, animate });
  }

  clear() { for (const m of this.markers.values()) m.remove(); this.markers.clear(); }
}

function animateTo(marker, lat, lng, ms = 900) {
  const from = marker.getLatLng();
  if (Math.abs(from.lat - lat) < 1e-7 && Math.abs(from.lng - lng) < 1e-7) return;
  if (document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) { marker.setLatLng([lat, lng]); return; }
  cancelAnimationFrame(marker._anim);
  const start = performance.now();
  const step = (now) => {
    if (!marker._map) return; // map closed meanwhile
    const k = Math.min(1, (now - start) / ms);
    marker.setLatLng([from.lat + (lat - from.lat) * k, from.lng + (lng - from.lng) * k]);
    if (k < 1) marker._anim = requestAnimationFrame(step);
  };
  marker._anim = requestAnimationFrame(step);
}
