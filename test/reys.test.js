'use strict';
// What counts as a reys (src/reys.js): a trip from the yard to a site, named or not.
const test = require('node:test');
const assert = require('node:assert/strict');
const { open, helpers } = require('../src/db');
const T = require('../src/time');
const { reysIn } = require('../src/reys');

const MIN = 60e3, HOUR = 3600e3;
const YARD = { lat: 41.2655, lng: 69.3418 };
const SITE = { lat: 41.31, lng: 69.28 }, OTHER = { lat: 41.35, lng: 69.20 }, STATION = { lat: 41.22, lng: 69.25 };
const DAY = '2026-12-16', T0 = T.dayStart(DAY) + 9 * HOUR;
const off = (p, m) => ({ lat: p.lat + m / 111320, lng: p.lng });

function setup() {
  const h = helpers(open(':memory:'));
  h.run("INSERT INTO vehicles (id, name, updated_at) VALUES (1, 'A', 0), (2, 'B', 0)");
  const place = (id, name, at, counts = 1) => h.run('INSERT INTO places (id, name, lat, lng, radius_m, counts_trip, created_at, updated_at) VALUES (?, ?, ?, ?, 150, ?, 0, 0)', id, name, at.lat, at.lng, counts);
  const visit = (pid, t, min, vid = 1) => h.run('INSERT INTO place_visits (place_id, vehicle_id, enter_t, exit_t, stopped_s) VALUES (?, ?, ?, ?, ?)', pid, vid, t, t + min * MIN, min * 60);
  /** A trip with GoGPS's stops: [[minutes after leaving, minutes standing, where, extra]]. */
  const trip = (from, to, stops = [], o = {}) => h.run('INSERT INTO trips (vehicle_id, day, start_t, end_t, km_src, near, stops) VALUES (?, ?, ?, ?, ?, ?, ?)',
    o.vid ?? 1, T.dayOf(from ?? to), from, to, o.src ?? 'gps', o.near ?? 0, JSON.stringify(stops.map(([a, min, at, x]) => ({ s: from + a * MIN, e: from + (a + min) * MIN, a: 'street', lat: at?.lat ?? null, lng: at?.lng ?? null, ...x }))));
  const pos = (vid, t, at, status = 'stopped') => h.run('INSERT INTO positions (vehicle_id, t, lat, lng, speed, course, status) VALUES (?, ?, ?, ?, 0, 0, ?)', vid, t, at.lat, at.lng, status);
  const reys = (o = {}) => reysIn(h, { from: DAY, to: DAY, yard: YARD, now: T0 + 5 * 24 * HOUR, ...o });
  return { h, place, visit, trip, pos, reys, names: (o) => reys(o).map((x) => x.name) };
}

test('to a named place, or standing 15 min or more at a nameless one', () => {
  const s = setup();
  s.place(1, 'Sergeli', SITE);
  s.trip(T0, T0 + HOUR, [[20, 10, SITE]]); s.visit(1, T0 + 20 * MIN, 10);
  s.trip(T0 + 2 * HOUR, T0 + 3 * HOUR, [[20, 15, OTHER]]);
  s.trip(T0 + 4 * HOUR, T0 + 5 * HOUR, [[20, 14, OTHER]]); // short, and nobody named it: the road's
  s.trip(T0 + 6 * HOUR, T0 + 7 * HOUR); // no stop
  const r = s.reys();
  assert.deepEqual(r.map((x) => [x.name, x.placeId, x.seconds / 60, x.address]), [['Sergeli', 1, 10, null], [null, null, 15, 'street']]);
  assert.deepEqual([r[1].lat, r[1].lng], [OTHER.lat, OTHER.lng], 'where, so the owner can name it');
});

test('only to the methane station, by the yard, yard to yard, or with no exit seen: none', () => {
  const s = setup();
  s.place(2, 'Metan', STATION, 0);
  s.trip(T0, T0 + 2 * HOUR, [[20, 60, off(STATION, 200)]]); s.visit(2, T0 + 20 * MIN, 60); // queued at its gate
  s.trip(T0 + 3 * HOUR, T0 + 4 * HOUR, [[5, 40, off(YARD, 300)]]);
  s.trip(T0 + 5 * HOUR, T0 + 6 * HOUR, [[5, 40, OTHER]], { near: 1 });
  s.trip(T0 + 5 * HOUR, T0 + 6 * HOUR, [[5, 40, OTHER]], { near: 2, vid: 2 });
  s.trip(null, T0 + 8 * HOUR);
  s.trip(T0 + 9 * HOUR, T0 + 10 * HOUR, [[5, 40, OTHER, { y: 1 }]]); // a stop marked as the yard's
  assert.deepEqual(s.reys(), []);
});

test('two sites on one trip are one reys, to where it stood longest; the station never beats a site', () => {
  const s = setup();
  s.place(1, 'Sergeli', SITE); s.place(3, 'Karyer', OTHER); s.place(2, 'Metan', STATION, 0);
  s.trip(T0, T0 + 5 * HOUR);
  s.visit(1, T0 + 20 * MIN, 30); s.visit(3, T0 + 80 * MIN, 20); s.visit(1, T0 + 120 * MIN, 5); s.visit(2, T0 + 150 * MIN, 120);
  assert.deepEqual(s.reys().map((x) => [x.name, x.seconds / 60]), [['Sergeli', 35]]);
});

test('waiting at the gate of a named place is that place, though no visit was made of it', () => {
  const s = setup();
  s.place(1, 'Sergeli', SITE);
  s.trip(T0, T0 + HOUR, [[20, 20, off(SITE, 230)]]);
  assert.deepEqual(s.names(), ['Sergeli']);
});

test('still out, or GoGPS has not answered yet: the stop is read from the positions', () => {
  const s = setup();
  s.trip(T0, null, [], { src: null });
  s.pos(1, T0, YARD, 'moving');
  for (let m = 20; m <= 34; m += 2) s.pos(1, T0 + m * MIN, OTHER);
  assert.deepEqual(s.reys({ now: T0 + 34 * MIN }), [], '14 min so far');
  s.pos(1, T0 + 36 * MIN, OTHER);
  assert.deepEqual(s.reys({ now: T0 + 37 * MIN }).map((x) => [x.name, x.lat]), [[null, OTHER.lat]], 'counted while it stands there');
});

test('no return seen: what it did a day later, or on its next trip, is not of this one', () => {
  const s = setup();
  s.place(1, 'Sergeli', SITE);
  s.trip(T0, null);
  s.visit(1, T0 + 25 * HOUR, 30);
  assert.deepEqual(s.reys(), []);
  s.trip(T0 + 2 * HOUR, T0 + 4 * HOUR);
  s.visit(1, T0 + 3 * HOUR, 30);
  assert.equal(s.reys().length, 1, 'the second trip alone');
});

test('the day it left; one truck alone; the evening report: only what had happened by then', () => {
  const s = setup();
  s.place(1, 'Sergeli', SITE);
  const late = T.dayStart(DAY) + 23.5 * HOUR;
  s.trip(late, late + 3 * HOUR); s.visit(1, late + HOUR, 30); // stood there after midnight
  s.trip(T0, T0 + 2 * HOUR, [], { vid: 2 }); s.visit(1, T0 + HOUR, 30, 2);
  assert.deepEqual(s.reys().map((x) => [x.vehicleId, x.day]), [[2, DAY], [1, DAY]]);
  assert.deepEqual(s.reys({ from: T.addDays(DAY, 1), to: T.addDays(DAY, 1) }), []);
  assert.deepEqual(s.reys({ vehicle: 1 }).map((x) => x.vehicleId), [1]);
  assert.deepEqual(s.reys({ until: T0 + 30 * MIN }), [], 'on its way there');
  assert.deepEqual(s.reys({ until: T0 + HOUR + MIN }).map((x) => x.vehicleId), [2]);
});
