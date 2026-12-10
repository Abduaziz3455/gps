'use strict';
/**
 * A picture of a truck's way to where it stands, for a Telegram message: map tiles with the track, where it came from,
 * where it stands and the named places around. sharp joins the tiles and draws an SVG over them; the names need a
 * font in the image (font-dejavu in the Dockerfile: without one, Alpine draws empty boxes).
 */
let sharp = null;
try { sharp = require('sharp'); } catch { /* optional: messages go without a picture */ }

const TILE = 256;
const SIZE = { width: 640, height: 400, pad: 56 };
const ZOOM = { min: 9, max: 15 }; // 15: about 2.3 km across, enough to see the streets around a stop
const ARROW_EVERY_PX = 80;
const COLORS = { track: '#1d4ed8', from: '#16a34a', stop: '#dc2626', yard: '#7c3aed', place: '#0f766e' };

/** World pixel coordinates (Web Mercator) at zoom z. */
function project(lat, lng, z) {
  const s = TILE * 2 ** z;
  const sin = Math.sin((lat * Math.PI) / 180);
  return [((lng + 180) / 360) * s, (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * s];
}

const metersPerPixel = (lat, z) => (156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** z;

/** The closest zoom that shows every point with room around them, and the picture's top-left corner in world pixels. */
function frame(points, { width = SIZE.width, height = SIZE.height, pad = SIZE.pad } = {}) {
  const box = (z) => {
    const xy = points.map((p) => project(p.lat, p.lng, z));
    const xs = xy.map((p) => p[0]), ys = xy.map((p) => p[1]);
    return { x: [Math.min(...xs), Math.max(...xs)], y: [Math.min(...ys), Math.max(...ys)] };
  };
  let z = ZOOM.max, b = box(z);
  while (z > ZOOM.min && (b.x[1] - b.x[0] > width - 2 * pad || b.y[1] - b.y[0] > height - 2 * pad)) b = box(--z);
  return { z, x0: Math.round((b.x[0] + b.x[1]) / 2 - width / 2), y0: Math.round((b.y[0] + b.y[1]) / 2 - height / 2), width, height };
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** A name on the map: dark text with a white halo, readable on any tile. */
const label = (x, y, text, { size = 13, anchor = 'middle', color = '#111827' } = {}) =>
  `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-family="DejaVu Sans, sans-serif" font-size="${size}" font-weight="bold" text-anchor="${anchor}" fill="${color}" stroke="#fff" stroke-width="3.5" stroke-linejoin="round" paint-order="stroke">${esc(text)}</text>`;

/** Small arrowheads along the track, pointing the way it went. */
function arrows(xy) {
  const out = [];
  let since = ARROW_EVERY_PX / 2;
  for (let i = 1; i < xy.length; i++) {
    const [ax, ay] = xy[i - 1], [bx, by] = xy[i];
    const len = Math.hypot(bx - ax, by - ay);
    if (!len) continue;
    let at = ARROW_EVERY_PX - since;
    while (at <= len) {
      const x = ax + ((bx - ax) * at) / len, y = ay + ((by - ay) * at) / len;
      const deg = (Math.atan2(by - ay, bx - ax) * 180) / Math.PI;
      out.push(`<path d="M-6,-6.5 L6,0 L-6,6.5 L-2.5,0 Z" fill="#fff" stroke="${COLORS.track}" stroke-width="1" transform="translate(${x.toFixed(1)},${y.toFixed(1)}) rotate(${deg.toFixed(0)})"/>`);
      at += ARROW_EVERY_PX;
    }
    since = (since + len) % ARROW_EVERY_PX;
  }
  return out.join('');
}

/**
 * The SVG drawn over the tiles, in picture coordinates. Zoomed out, a dozen places sit on top of each other: a name is
 * drawn only where it is free, and the places nearest to the stop and to where the truck came from are named first.
 */
function overlay({ track, stop, from, places }, f) {
  const at = (p) => { const [x, y] = project(p.lat, p.lng, f.z); return [x - f.x0, y - f.y0]; };
  const inside = ([x, y], m = 0) => x >= -m && y >= -m && x <= f.width + m && y <= f.height + m;
  const parts = [], names = [], taken = [];
  /** Keeps the room of a name of this size centred at x, ending at y; false when another name is there. */
  const room = (x, y, text, size) => {
    const w = text.length * size * 0.64 + 8;
    const box = [x - w / 2, y - size - 2, x + w / 2, y + 4];
    if (taken.some((o) => box[0] < o[2] && box[2] > o[0] && box[1] < o[3] && box[3] > o[1])) return false;
    taken.push(box);
    return true;
  };
  const [sx, sy] = at(stop);
  if (stop.label && room(sx, sy - 24, stop.label, 14)) names.push(label(sx, sy - 24, stop.label, { size: 14, color: COLORS.stop }));
  const ends = [[sx, sy], ...(from ? [at(from)] : [])];
  const near = ([x, y]) => Math.min(...ends.map(([ex, ey]) => Math.hypot(x - ex, y - ey)));
  const shown = places.map((p) => ({ p, xy: at(p), r: Math.max(6, p.radiusM / metersPerPixel(p.lat, f.z)) })).filter((c) => inside(c.xy, c.r));
  for (const { p, xy: [x, y], r } of shown.sort((a, b) => (near(a.xy) - a.r) - (near(b.xy) - b.r))) {
    const c = p.yard ? COLORS.yard : COLORS.place;
    parts.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r.toFixed(1)}" fill="${c}" fill-opacity="0.13" stroke="${c}" stroke-width="2" stroke-dasharray="6 4"/>`);
    // The name above the circle; a circle reaching in from outside gets it where it comes in.
    const lx = Math.min(Math.max(x, 70), f.width - 70), ly = Math.min(Math.max(y - Math.min(r, 60) - 6, 16), f.height - 26);
    if (room(lx, ly, p.name, 13)) names.push(label(lx, ly, p.name, { color: c }));
  }
  const xy = track.map(at);
  if (xy.length > 1) {
    const pts = xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    parts.push(`<polyline points="${pts}" fill="none" stroke="#fff" stroke-width="8" stroke-linejoin="round" stroke-linecap="round" stroke-opacity="0.9"/>`);
    parts.push(`<polyline points="${pts}" fill="none" stroke="${COLORS.track}" stroke-width="4.5" stroke-linejoin="round" stroke-linecap="round"/>`);
    parts.push(arrows(xy));
  }
  if (from) {
    const [x, y] = at(from);
    parts.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="7" fill="${COLORS.from}" stroke="#fff" stroke-width="2.5"/>`);
  }
  parts.push(`<circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="18" fill="${COLORS.stop}" fill-opacity="0.18"/>`);
  parts.push(`<circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="9" fill="${COLORS.stop}" stroke="#fff" stroke-width="3"/>`);
  parts.push(...names); // over the track, so a name is never cut by it
  // OpenStreetMap's licence asks for this on every map made from its tiles.
  parts.push(`<rect x="${f.width - 118}" y="${f.height - 18}" width="118" height="18" fill="#fff" fill-opacity="0.75"/>`);
  parts.push(`<text x="${f.width - 5}" y="${f.height - 5}" font-family="DejaVu Sans, sans-serif" font-size="11" text-anchor="end" fill="#333">© OpenStreetMap</text>`);
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${f.width}" height="${f.height}">${parts.join('')}</svg>`);
}

/**
 * The picture as a JPEG.
 * @param {{track: {lat, lng}[], stop: {lat, lng, label?}, from?: {lat, lng}|null, places?: {lat, lng, radiusM, name, yard}[]}} what
 *   track: oldest first, ending where it stands; places: named places to draw where they fall in the picture
 * @param {{tile: (z, x, y) => Promise<Buffer>}} o  one map tile (PNG or JPEG)
 * Throws when sharp is missing or no tile could be had: a message goes better without a picture than with a blank one.
 */
async function render({ track = [], stop, from = null, places = [] }, { tile, width = SIZE.width, height = SIZE.height }) {
  if (!sharp) throw new Error('sharp is not installed');
  const f = frame([...track, stop, ...(from ? [from] : [])], { width, height });
  const n = 2 ** f.z;
  const tx0 = Math.floor(f.x0 / TILE), ty0 = Math.floor(f.y0 / TILE);
  const tx1 = Math.floor((f.x0 + width - 1) / TILE), ty1 = Math.floor((f.y0 + height - 1) / TILE);
  const jobs = [];
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      if (ty < 0 || ty >= n) continue;
      jobs.push(tile(f.z, ((tx % n) + n) % n, ty).then((input) => ({ input, left: (tx - tx0) * TILE, top: (ty - ty0) * TILE }), () => null));
    }
  }
  const tiles = (await Promise.all(jobs)).filter(Boolean);
  if (!tiles.length) throw new Error('no map tiles');
  const grid = await sharp({ create: { width: (tx1 - tx0 + 1) * TILE, height: (ty1 - ty0 + 1) * TILE, channels: 3, background: '#ece8e0' } })
    .composite(tiles).png({ compressionLevel: 1 }).toBuffer();
  return sharp(grid).extract({ left: f.x0 - tx0 * TILE, top: f.y0 - ty0 * TILE, width, height })
    .composite([{ input: overlay({ track, stop, from, places }, f), left: 0, top: 0 }]).jpeg({ quality: 82 }).toBuffer();
}

module.exports = { render, frame, project, overlay, available: () => !!sharp };
