'use strict';
/**
 * What a reys is, for every page, the mini app and the Telegram reports (the owner's rule, 25 Dec 2026):
 *
 *   a trip out of a yard on which the truck stood at a site, named or not.
 *
 * Named: a visit to a place that counts (src/places.js: 5 min standing in its circle). Not named yet: a stop of 15 min
 * or more anywhere else. A trip only to a place marked "Reys hisoblanmaydi" (the methane station) is no reys, nor is one
 * with no stop, one that stayed by the yard, or a move from yard to yard. Two sites on one trip are one reys: on the
 * 1532 trips of 4 Nov - 24 Dec 2026 no truck made more than two, and those that did mostly loaded at one and unloaded at the other.
 *
 * Until then a reys was a visit to a named place, so work at a new site was missing from the day: on 24 Dec the pages said
 * 4 while 12 trips had gone to sites. It belongs to the day the truck left the yard, as on the Reyslar page.
 *
 * Worked out when asked, never stored: naming a place or changing its kind changes past days at once.
 */
const T = require('./time');
const { StopFinder } = require('./stopfinder');
const { haversineM } = require('./gps/normalize');

// 95% of the real visits to named places stood 13 min or more, 90% 16; shorter stops elsewhere are the road's (5-14 min).
const MIN_UNNAMED_MS = 15 * 60e3;
const OPEN_MAX_MS = 24 * 3600e3; // out longer than this with no return seen: nobody knows what it did after
const NEAR_YARD_M = 500; // the plant's own street (as in src/trips.js)
const MARGIN_M = 100; // a truck this close to a place's circle is at that place, waiting at its gate (as Places#known)

/**
 * The reys of trips that left in [from, to] (days), oldest first.
 * @param {object} h  database helpers
 * @param {{from:string, to:string, until?:number|null, vehicle?:number|null, yard?:{lat:number,lng:number}|null, now?:number}} o
 *   until (ms): only what had happened by then (the evening report: the day to 20:00)
 * @returns {{tripId:number, vehicleId:number, day:string, placeId:number|null, name:string|null, t:number, seconds:number, lat:number|null, lng:number|null, address:string|null}[]}
 *   where it stood longest; placeId null: a place with no name
 */
function reysIn(h, { from, to, until = null, vehicle = null, yard = null, now = Date.now() }) {
  const end = until ?? now;
  const trips = h.all(`SELECT t.id, t.vehicle_id, t.day, t.start_t, t.end_t, t.km_src, t.stops,
      (SELECT MIN(n.start_t) FROM trips n WHERE n.vehicle_id = t.vehicle_id AND n.start_t > t.start_t) next_t
    FROM trips t WHERE t.day BETWEEN ? AND ? AND t.near = 0 AND t.start_t IS NOT NULL AND t.start_t < ? ${vehicle != null ? 'AND t.vehicle_id = ?' : ''}
    ORDER BY t.start_t`, ...[from, to, end, ...(vehicle != null ? [vehicle] : [])]);
  if (!trips.length) return [];

  const visits = new Map();
  for (const v of h.all(`SELECT x.vehicle_id, x.enter_t, x.stopped_s, p.id, p.name, p.lat, p.lng FROM place_visits x JOIN places p ON p.id = x.place_id AND p.counts_trip = 1
    WHERE x.enter_t >= ? AND x.enter_t < ? ORDER BY x.enter_t`, trips[0].start_t, Math.min(end, T.dayStart(to) + T.DAY + OPEN_MAX_MS))) {
    if (!visits.has(v.vehicle_id)) visits.set(v.vehicle_id, []);
    visits.get(v.vehicle_id).push(v);
  }
  const places = h.all('SELECT id, name, lat, lng, radius_m, counts_trip FROM places');
  const elsewhere = (s) => !(yard && haversineM(s.lat, s.lng, yard.lat, yard.lng) <= NEAR_YARD_M)
    && !places.some((p) => !p.counts_trip && haversineM(s.lat, s.lng, p.lat, p.lng) <= p.radius_m + MARGIN_M);

  const out = [];
  for (const t of trips) {
    const back = Math.min(t.end_t ?? Infinity, t.next_t ?? Infinity, t.end_t == null ? t.start_t + OPEN_MAX_MS : Infinity, end);
    const one = (x) => out.push({ tripId: t.id, vehicleId: t.vehicle_id, day: t.day, address: null, ...x });

    const by = new Map(); // place -> its visits on this trip, added up
    for (const v of visits.get(t.vehicle_id) || []) {
      if (v.enter_t < t.start_t || v.enter_t >= back) continue;
      const x = by.get(v.id) || { placeId: v.id, name: v.name, t: v.enter_t, seconds: 0, lat: v.lat, lng: v.lng };
      x.seconds += v.stopped_s;
      by.set(v.id, x);
    }
    if (by.size) { one([...by.values()].reduce((a, b) => (b.seconds > a.seconds ? b : a))); continue; }

    const stops = stopsOf(h, t, back).filter((s) => s.lat != null && s.s < end && Math.min(s.e, end) - s.s >= MIN_UNNAMED_MS && elsewhere(s));
    if (!stops.length) continue;
    const s = stops.reduce((a, b) => (b.e - b.s > a.e - a.s ? b : a));
    // Standing in a counted place's circle, or at its gate, though no visit was made of it.
    const p = places.filter((x) => x.counts_trip).find((x) => haversineM(s.lat, s.lng, x.lat, x.lng) <= x.radius_m + MARGIN_M);
    one({ placeId: p?.id ?? null, name: p?.name ?? null, t: s.s, seconds: Math.round((Math.min(s.e, end) - s.s) / 1000), lat: s.lat, lng: s.lng, address: s.a ?? null });
  }
  return out;
}

/** A trip's stops away from the yard. Still out, or GoGPS's report not here yet (it comes every 15 min): from the positions. */
function stopsOf(h, t, back) {
  const stored = JSON.parse(t.stops || '[]');
  if (stored.length || (t.end_t != null && t.km_src === 'gps')) return stored.filter((s) => !s.y);
  const found = [];
  const finder = new StopFinder((s) => found.push({ s: s.t, e: s.last, lat: s.lat, lng: s.lng, a: null }));
  for (const p of h.all('SELECT vehicle_id, t, lat, lng, status FROM positions WHERE vehicle_id = ? AND t >= ? AND t < ? ORDER BY t', t.vehicle_id, t.start_t, back)) finder.add(p);
  finder.finish();
  return found;
}

module.exports = { reysIn, MIN_UNNAMED_MS, OPEN_MAX_MS };
