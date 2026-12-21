// One truck's day in parts: in a yard, on the road, standing somewhere, no signal. Worked out from its positions, or,
// for a day older than those, from GoGPS's report. The coloured strip and the list under it are both drawn from these,
// so they always tell the same day. No page, no network: tested in test/day.test.js.

const MIN = 60e3;
const PASSING_MS = 3 * MIN; // as in src/trips.js: through a yard's circle, or out of it, in less than this is neither a stay nor a trip
const SILENT_MS = 15 * MIN; // samples come every 2 min or less: longer, and the truck moved meanwhile, its way is not known
const EDGE_MS = 30 * MIN; // standing at the day's first sample: since midnight, if that is this close

const metres = (a, b) => Math.hypot((a[1] - b[1]) * 111320, (a[2] - b[2]) * 111320 * Math.cos((a[1] * Math.PI) / 180));

/**
 * @param {[number, number, number, number, string][]} points time, lat, lng, speed, status: oldest first
 * @param {{start:number, end:number|null, lat:number, lng:number}[]} stops of 5 min or more
 * @param {{from:number, to:number, yardAt:(lat:number, lng:number, standing:boolean) => string|null}} o the day's start,
 *   its end (or now), and the yard a point is in
 * @returns {{kind:'yard'|'go'|'stop'|'none', name?:string, stop?:object, start:number, end:number, m:number}[]}
 */
export function dayParts(points, stops, { from, to, yardAt }) {
  const parts = [];
  const put = (p) => {
    const last = parts.at(-1);
    if (last && last.kind === p.kind && last.name === p.name && last.stop === p.stop) { last.end = p.end; last.m += p.m; } else parts.push(p);
  };
  points.forEach((p, i) => {
    const stop = stops.find((s) => p[0] >= s.start && (s.end == null || p[0] < s.end));
    const name = stop ? yardAt(stop.lat, stop.lng, true) : yardAt(p[1], p[2], false);
    const next = points[i + 1];
    const m = next ? metres(p, next) : 0;
    let end = next ? next[0] : to - p[0] <= EDGE_MS || stop ? to : p[0];
    const lost = next && end - p[0] > SILENT_MS && m > 300;
    if (lost) end = p[0];
    put({ kind: name ? 'yard' : stop ? 'stop' : 'go', ...(name ? { name } : stop ? { stop } : {}), start: p[0], end, m: lost ? 0 : m });
    if (lost) put({ kind: 'none', start: p[0], end: next[0], m });
  });
  if (parts.length && parts[0].kind !== 'go' && parts[0].start - from <= EDGE_MS) parts[0].start = from;
  return smooth(parts);
}

/** Driving past a yard is not a stay in it; a minute over its edge is not a trip. */
function smooth(parts) {
  const short = (p) => p.end - p.start < PASSING_MS;
  const out = [];
  parts.forEach((p, i) => {
    const before = out.at(-1), after = parts[i + 1];
    let q = p;
    if (p.kind === 'yard' && short(p) && before?.kind === 'go' && (!after || after.kind === 'go')) q = { ...p, kind: 'go', name: undefined };
    if (p.kind === 'go' && short(p) && before?.kind === 'yard' && after?.kind === 'yard' && after.name === before.name) q = { ...p, kind: 'yard', name: before.name };
    if (before && before.kind === q.kind && before.name === q.name && before.stop === q.stop) { before.end = q.end; before.m += q.m; } else out.push({ ...q });
  });
  return out;
}

/** A day without positions, from GoGPS's moves and stops: which of the stops were in a yard is not known. */
export function reportParts({ moves = [], stops = [] }) {
  return [
    ...moves.filter((m) => m.start && m.end && m.km >= 0.3).map((m) => ({ kind: 'go', start: m.start, end: m.end, m: m.km * 1000 })),
    ...stops.filter((s) => s.start && s.end && s.duration >= 300).map((s) => ({ kind: 'stop', stop: { start: s.start, end: s.end, address: s.address }, start: s.start, end: s.end, m: 0 })),
  ].sort((a, b) => a.start - b.start);
}

/** The parts as people tell a day: a stay in a yard, then out and back, and so on. */
export function dayRuns(parts) {
  const runs = [];
  for (const p of parts) {
    const last = runs.at(-1);
    if (p.kind === 'yard') runs.push({ kind: 'yard', name: p.name, start: p.start, end: p.end });
    else if (last?.kind === 'out') { last.end = p.end; last.m += p.m; last.parts.push(p); } else runs.push({ kind: 'out', start: p.start, end: p.end, m: p.m, parts: [p] });
  }
  return runs.map((r) => (r.kind === 'out' ? { ...r, stops: r.parts.filter((p) => p.kind === 'stop') } : r))
    .filter((r) => r.kind === 'yard' || r.parts.some((p) => p.kind !== 'none')); // no signal at either end of a stay: not a trip
}
