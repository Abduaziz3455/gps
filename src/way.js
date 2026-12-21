'use strict';
/**
 * The way a truck is on: from where it last really stood to where it is now, for the line on the map when it is pressed.
 * For a truck that stands now, the way that brought it there.
 *
 * Really stood: `stopMs` or longer in one go, the same rule as the status people see (Poller._shown). Anything shorter is a
 * traffic light or a queue: part of the way. Moving about inside one named place, or within 100 m, is still one stop.
 */
const { haversineM } = require('./gps/normalize');

const SAME_STOP_M = 100; // as in the poller
const DRIVE_MS = 14; // metres per second (50 km/h): what a truck first heard of again further on spent driving, not standing

/**
 * @param {{t:number, lat:number, lng:number, status:string}[]} rows its positions, oldest first
 * @param {{now:number, stopMs:number, nameAt?:(lat:number, lng:number) => string|null}} o
 * @returns {{from: {t:number, lat:number, lng:number, name:string|null}|null, points: [number, number, number][]}}
 *   from: the stop it left, and when (null: none in these rows); points: the way since, oldest first
 */
function lastWay(rows, { now, stopMs, nameAt = () => null }) {
  const metres = (a, b) => haversineM(a.lat, a.lng, b.lat, b.lng);
  const stops = []; // {at, i, j, name}: standing at `at` from rows[i] to rows[j]
  /** Never away from this stop between rows a and b. */
  const stayed = (s, a, b) => rows.slice(a, b).every((r) => metres(s.at, r) <= SAME_STOP_M || (s.name && nameAt(r.lat, r.lng) === s.name));
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].status === 'moving') continue;
    let j = i;
    while (rows[j + 1] && rows[j + 1].status !== 'moving' && metres(rows[i], rows[j + 1]) <= SAME_STOP_M) j++;
    const next = rows[j + 1];
    const end = next ? Math.max(rows[j].t, next.t - (metres(rows[j], next) / DRIVE_MS) * 1000) : now;
    if (end - rows[i].t >= stopMs) {
      const last = stops.at(-1);
      if (last && stayed(last, last.j + 1, i + 1)) last.j = j;
      else stops.push({ at: rows[i], i, j, name: nameAt(rows[i].lat, rows[i].lng) });
    }
    i = j;
  }
  const latest = stops.at(-1);
  const here = latest && stayed(latest, latest.j + 1, rows.length) ? stops.pop() : null; // it is still there
  const from = stops.at(-1);
  // Where it stands now, its small jumps while standing are not a part of the way.
  const arrived = here && metres(here.at, rows.at(-1)) <= SAME_STOP_M;
  const way = rows.slice(from ? from.j : 0, arrived ? here.i + 1 : rows.length);
  return {
    from: from ? { t: rows[from.j + 1].t, lat: rows[from.j].lat, lng: rows[from.j].lng, name: from.name } : null,
    points: way.length > 1 ? way.map((r) => [r.t, r.lat, r.lng]) : [],
  };
}

module.exports = { lastWay };
