'use strict';
// GPS normalisation (status mapping checked against live data on 3 Nov 2026), Tashkent day maths, rollups.
const test = require('node:test');
const assert = require('node:assert');
const config = require('../src/config');
const { open, helpers } = require('../src/db');
const { Analytics } = require('../src/analytics');
const { normalizeLast, similarPlate, plateKey, vehicleLabel } = require('../src/gps/normalize');
const T = require('../src/time');

test('getlastdata rows -> status', () => {
  const now = Date.parse('2026-11-03T06:40:00Z');
  const row = (state, speed, recordTime) => ({ vehicleId: 1, latitude: 41.2, longitude: 69.3, state, speed, course: 10, recordTime, address: 'x' });
  const st = (...a) => normalizeLast(row(...a), now, 30 * 60e3).status;
  assert.equal(st(4, 47, '2026-11-03T06:39:23Z'), 'moving');
  assert.equal(st(2, 9, '2026-11-03T06:20:19Z'), 'idle');
  assert.equal(st(3, 0, '2026-11-03T06:39:26Z'), 'stopped');
  assert.equal(st(1, 0, '2026-10-31T07:14:16Z'), 'offline', 'state 1 with a days-old record');
  assert.equal(st(3, 0, '2026-11-03T05:00:00Z'), 'offline', 'no record for 30+ min');
  assert.equal(normalizeLast({ vehicleId: 1, latitude: 0, longitude: 0 }, now, 1), null);
});

test('plates and labels', () => {
  assert.equal(plateKey('85 117 АА'), '85117AA'); // Cyrillic look-alikes
  assert.ok(similarPlate('10870HAD', '10870HDA'));
  assert.ok(!similarPlate('10870HAD', '10872HDA'));
  assert.equal(vehicleLabel({ name: '33' }), '№33');
  assert.equal(vehicleLabel({ name: '10 870 HAD', plate: '10870HDA' }), '10 870 HDA');
});

test('Tashkent days', () => {
  assert.equal(T.dayOf(Date.parse('2026-11-02T19:30:00Z')), '2026-11-03'); // 00:30 local
  assert.equal(T.dayStart('2026-11-03'), Date.parse('2026-11-02T19:00:00Z'));
  assert.equal(T.localIso(Date.parse('2026-11-03T05:00:00Z')), '2026-11-03T10:00:00');
  assert.equal(T.parseApiTime('2026-11-03T10:00:00'), Date.parse('2026-11-03T05:00:00Z'), 'naive = local');
  assert.equal(T.parseApiTime('2026-11-03T06:39:23Z'), Date.parse('2026-11-03T06:39:23Z'));
  assert.equal(T.addDays('2026-11-01', -1), '2026-10-31');
});

test('rollup reads the three GoGPS reports and the gate events', async () => {
  const h = helpers(open(':memory:'));
  h.run("INSERT INTO vehicles (id, name, updated_at) VALUES (1, 'A', 0), (2, 'B', 0)");
  const day = '2026-11-02';
  const at = (hh) => T.dayStart(day) + hh * 3600e3;
  const ev = (vid, dir, t, stay = null) => h.run(`INSERT INTO gate_events (capture_name, t, direction, camera, channel, vehicle_id, status, stay_s, created_at)
    VALUES (?, ?, ?, 'c', 1, ?, 'confirmed', ?, 0)`, `${vid}-${t}`, t, dir, vid, stay);
  ev(1, 'out', at(8), 1200); ev(1, 'in', at(9.5)); ev(1, 'out', at(10), 1800); ev(1, 'in', at(12));
  const calls = [];
  const gps = {
    mileage: async (ids, from, to, s) => { calls.push(['mileage', ids, from, to, s]); return [{ vehicleId: 1, periods: [{ mileage: 120.5, mileageEnd: 51000, motohours: 30000, idlingTime: 3000 }] }]; },
    fuel: async () => [{ vehicleId: 1, periods: [{ fuelLevelStart: 150, fuelLevelEnd: 90, fuelConsumption: 60 }] }, { vehicleId: 2, periods: [{ fuelLevelStart: 0, fuelLevelEnd: 0, fuelConsumption: 0 }] }],
    fuelInOut: async () => [{ vehicleId: 1, fuels: [{ event: 'FuelIn', startDate: `${day}T07:30:00`, valueFuel: 100 }, { event: 'FuelOut', startDate: `${day}T22:00:00`, valueFuel: 35 }] }],
  };
  const a = new Analytics({ h, gps, config });
  await a.rollup(day);
  assert.equal(calls[0][2], T.dayStart(day));
  const s = h.get('SELECT * FROM daily_stats WHERE day = ? AND vehicle_id = 1', day);
  assert.equal(s.km, 120.5);
  assert.equal(s.engine_s, 30000);
  assert.equal(s.fuel_used, 60);
  assert.equal(s.refuel_l, 100);
  assert.equal(s.drain_l, 35);
  assert.equal(s.trips_out, 2);
  assert.equal(s.turnaround_s, Math.round((1.5 * 3600 + 2 * 3600) / 2));
  assert.equal(s.yard_s, 3000);
  assert.equal(h.get('SELECT fuel_used FROM daily_stats WHERE day = ? AND vehicle_id = 2', day).fuel_used, null, 'no sensor -> NULL, not 0');
  assert.equal(h.get("SELECT COUNT(*) n FROM fuel_events WHERE kind = 'drain'").n, 1);
  const byV = a.byVehicle(day, day);
  assert.equal(byV[0].fuelPer100, Math.round((60 / 120.5) * 1000) / 10);
});

test('a truck whose tracker says the engine is always on has no engine hours, not 24 a day', () => {
  const h = helpers(open(':memory:'));
  h.run("INSERT INTO vehicles (id, name, in_gps, updated_at) VALUES (1, 'HDA', 1, 0), (2, 'YAA', 1, 0), (3, 'KBA', 1, 0)");
  const today = T.today(), y = T.addDays(today, -1), before = T.addDays(today, -2);
  const row = (day, id, engine, idle, fuel = null) => h.run('INSERT INTO daily_stats (day, vehicle_id, km, engine_s, idle_s, fuel_used, updated_at) VALUES (?, ?, 50, ?, ?, ?, 0)', day, id, engine, idle, fuel);
  row(before, 1, 86400, 80000); row(y, 1, 86400, 80000); row(today, 1, 30000, 20000); // today: only so many hours have passed
  row(before, 2, 36000, 3600); row(y, 2, 86000, 80000); row(before, 3, 18000, 0, 40); // truck 2: one such day
  const a = new Analytics({ h, gps: null, config });
  const by = (from, to) => new Map(a.byVehicle(from, to).map((v) => [v.id, [v.engineHours, v.idleShare]]));
  assert.deepEqual([...by(before, today)].sort(), [[1, [null, null]], [2, [10, 10]], [3, [5, 0]]]);
  assert.deepEqual(by(today, today).get(1), [null, null], 'today too, after such a yesterday');
  assert.deepEqual(by(today, today).get(3), [0, null], 'nothing known of the day yet: 0 as before');
  assert.deepEqual(a.vehicleDays(1, before, today).map((d) => [d.km, d.engineHours, d.idleHours]), [[50, null, null], [50, null, null], [50, null, null]], 'its km stay');
  const c = a.overview(before, today).current;
  assert.deepEqual([c.engineHours, c.idleShare, c.km, c.fuelTrucks], [15, 7, 300, 1], "the fleet's hours are the trucks' that are known");
  assert.deepEqual(a.series(before, y).map((d) => d.engineHours), [15, 0]);
});

test('a truck that drove and used no fuel at all has a stuck sensor: its fuel is unknown, not 0', () => {
  const h = helpers(open(':memory:'));
  h.run("INSERT INTO vehicles (id, name, in_gps, updated_at) VALUES (1, 'KBA', 1, 0), (2, 'YAA', 1, 0), (3, 'RAA', 1, 0)");
  const today = T.today(), y = T.addDays(today, -1);
  const row = (day, id, km, fuel) => h.run('INSERT INTO daily_stats (day, vehicle_id, km, fuel_used, updated_at) VALUES (?, ?, ?, ?, 0)', day, id, km, fuel);
  row(y, 1, 100, 60); row(today, 1, 220, 0); row(today, 2, 100, 75); row(today, 3, 2, 0); // truck 3 hardly moved: 0 L is true
  const a = new Analytics({ h, gps: null, config });
  const now = a.today();
  assert.deepEqual([now.km, now.fuel, now.fuelTrucks], [322, 75, 2]);
  const by = new Map(a.byVehicle(y, today).map((v) => [v.id, [v.fuelUsed, v.fuelPer100]]));
  assert.deepEqual(by.get(1), [60, 60], 'over two days: the day its sensor worked');
  const c = a.overview(today, today).current;
  assert.deepEqual([c.fuelUsed, c.fuelTrucks, c.fuelPer100], [75, 2, 73.5]);
});

test('today: idle hours and their share of the engine hours, without trackers that say "always on"', () => {
  const h = helpers(open(':memory:'));
  h.run("INSERT INTO vehicles (id, name, in_gps, active, updated_at) VALUES (1, 'A', 1, 1, 0), (2, 'B', 1, 1, 0), (3, 'ON', 1, 1, 0), (4, 'OFF', 1, 0, 0)");
  const a = new Analytics({ h, gps: null, config });
  assert.deepEqual([a.today().idleHours, a.today().idleShare], [null, null], 'nothing known yet: not 0');
  const row = (day, id, engine, idle) => h.run('INSERT INTO daily_stats (day, vehicle_id, km, engine_s, idle_s, updated_at) VALUES (?, ?, 10, ?, ?, 0)', day, id, engine, idle);
  const today = T.today();
  row(today, 1, 4 * 3600, 3 * 3600); row(today, 2, 2 * 3600, 0); row(today, 4, 3600, 3600);
  row(T.addDays(today, -1), 3, 24 * 3600, 20 * 3600); row(today, 3, 9 * 3600, 9 * 3600);
  assert.deepEqual([a.today().idleHours, a.today().idleShare], [3, 50]);
  const c = a.overview(today, today).current;
  assert.deepEqual([c.engineHours, c.idleShare], [6, 50], 'as the report says');
});

test('a refuel or drain read while still going on gets its final litres from later reads', async (t) => {
  const bus = require('../src/bus');
  const h = helpers(open(':memory:'));
  h.run("INSERT INTO vehicles (id, name, in_gps, updated_at) VALUES (1, 'A', 1, 0)");
  const day = '2026-12-16';
  let drain = 83.1;
  const gps = {
    mileage: async () => [], fuel: async () => [],
    fuelInOut: async () => [{ vehicleId: 1, fuels: [{ event: 'FuelIn', startDate: `${day}T07:30:00`, valueFuel: 90.3 }, { event: 'FuelOut', startDate: `${day}T10:18:45`, valueFuel: drain }] }],
  };
  const seen = [];
  const on = { fuel: (f) => seen.push(['fuel', f.kind, f.litres]), 'fuel:update': (f) => seen.push(['update', f.kind, f.litres, f.was]) };
  for (const [k, fn] of Object.entries(on)) bus.on(k, fn);
  t.after(() => { for (const [k, fn] of Object.entries(on)) bus.off(k, fn); });
  const a = new Analytics({ h, gps, config });
  await a.rollup(day);
  drain = 106.12;
  await a.rollup(day);
  drain = 106.4; // the same when rounded: kept quietly
  await a.rollup(day);
  assert.deepEqual(h.all('SELECT kind, litres FROM fuel_events ORDER BY t').map((r) => [r.kind, r.litres]), [['refuel', 90.3], ['drain', 106.4]]);
  assert.equal(h.get('SELECT drain_l FROM daily_stats WHERE vehicle_id = 1').drain_l, 106.4, 'the day and its events agree');
  assert.deepEqual(seen, [['fuel', 'refuel', 90.3], ['fuel', 'drain', 83.1], ['update', 'drain', 106.12, 83.1]]);
});

test('past days whose stored fuel events fall short of the day\'s totals are found, to be read again once', async () => {
  const h = helpers(open(':memory:'));
  h.run("INSERT INTO vehicles (id, name, in_gps, updated_at) VALUES (1, 'A', 1, 0), (2, 'B', 1, 0)");
  const [d1, d2, d3, today] = [-4, -3, -2, 0].map((n) => T.addDays(T.today(), n));
  const row = (day, id, refuel, drain) => h.run('INSERT INTO daily_stats (day, vehicle_id, refuel_l, drain_l, updated_at) VALUES (?, ?, ?, ?, 0)', day, id, refuel, drain);
  const ev = (day, id, kind, litres, hh = 23.9) => h.run('INSERT INTO fuel_events (vehicle_id, t, kind, litres) VALUES (?, ?, ?, ?)', id, T.dayStart(day) + hh * 3600e3, kind, litres);
  row(d1, 1, 118.4, 0); ev(d1, 1, 'refuel', 90.3); // kept the first read
  row(d2, 1, 0, 23.8); ev(d2, 1, 'drain', 12, 9); ev(d2, 1, 'drain', 11.6, 23.95); // two drains, late in the day: they add up
  row(d2, 2, 50, 0); ev(d2, 2, 'refuel', 50.2);
  row(d3, 2, 0, 30); // a drain with no event at all
  row(today, 1, 0, 106); ev(today, 1, 'drain', 83); // today is read every 10 min anyway
  const a = new Analytics({ h, gps: null, config });
  assert.deepEqual(a.fuelMismatchDays(), [d1, d3]);
});

test('a vehicle removed from GoGPS does not keep its old days stale for good', async () => {
  const h = helpers(open(':memory:'));
  h.run("INSERT INTO vehicles (id, name, updated_at) VALUES (1, 'A', 0), (2, 'B', 0)");
  const gps = { mileage: async () => [], fuel: async () => [], fuelInOut: async () => [] };
  const a = new Analytics({ h, gps, config });
  const day = T.addDays(T.today(), -3);
  const during = T.dayStart(day) + 8 * 3600e3;
  // Rolled up during that day for both; then B left GoGPS before the day was rolled up again.
  for (const id of [1, 2]) h.run('INSERT INTO daily_stats (day, vehicle_id, updated_at) VALUES (?, ?, ?)', day, id, during);
  assert.ok(a.staleDays(5).includes(day));
  h.run('UPDATE vehicles SET in_gps = 0 WHERE id = 2');
  await a.rollup(day);
  assert.ok(!a.staleDays(5).includes(day), 'B is not followed any more: its row does not count');
  assert.equal(h.get('SELECT updated_at u FROM daily_stats WHERE day = ? AND vehicle_id = 2', day).u, during, 'its row stays as it was');
});

test('usual reys by this time of day: the middle of 14 days, without the days nobody drove; today by site', () => {
  const setup = () => {
    const h = helpers(open(':memory:'));
    h.run("INSERT INTO vehicles (id, name, in_gps, active, updated_at) VALUES (1, 'A', 1, 1, 0), (2, 'GONE', 0, 1, 0)");
    h.run("INSERT INTO places (id, name, lat, lng, radius_m, counts_trip, created_at, updated_at) VALUES (1, 'Obyekt', 41.31, 69.28, 150, 1, 0, 0), (2, 'Boshqa', 41.5, 69.5, 150, 1, 0, 0)");
    const a = new Analytics({ h, gps: null, config });
    /** `n` reys that reach the site from `t` on, one a minute. */
    const reys = (t, n = 1, place = 1, vehicle = 1) => {
      for (let i = 0; i < n; i++) {
        const at = t + i * 60e3;
        const stops = place ? [] : [{ s: at, e: at + 20 * 60e3, lat: 41.6, lng: 69.1, a: 'x' }];
        h.run("INSERT INTO trips (vehicle_id, day, start_t, end_t, km_src, near, stops) VALUES (?, ?, ?, ?, 'gps', 0, ?)", vehicle, T.dayOf(at), at - 1000, at + 50e3 + (place ? 0 : 30 * 60e3), JSON.stringify(stops));
        if (place) h.run('INSERT INTO place_visits (place_id, vehicle_id, enter_t, exit_t, stopped_s) VALUES (?, ?, ?, ?, 600)', place, vehicle, at, at + 40e3);
      }
    };
    return { a, reys };
  };
  const day = T.today(), noon = T.dayStart(day) + 12 * 3600e3, on = (n, h) => T.dayStart(T.addDays(day, -n)) + h * 3600e3;
  const s = setup();
  [2, 9, 4, 6].forEach((n, i) => s.reys(on(i + 1, 9), n));
  assert.equal(s.a.usualByNow(noon), null, 'four days: nothing is usual yet');
  const w = setup();
  [2, 9, 4, 6, 5].forEach((n, i) => { w.reys(on(i + 1, 9), n); w.reys(on(i + 1, 15), 10); }); // the other nine days: nobody drove
  w.reys(on(20, 9), 50); // too long ago
  assert.equal(w.a.usualByNow(noon), 5, 'the middle of 2 4 5 6 9, the afternoon left out');
  assert.equal(w.a.usualByNow(noon + 4 * 3600e3), 15);
  assert.equal(w.a.usualByNow(noon + 4 * 3600e3 + 1000), 15, 'worked out once in five minutes');
  w.a.reysList = () => assert.fail('from memory');
  assert.equal(w.a.usualByNow(noon + 4 * 3600e3 + 2000), 15);

  const x = setup(), past = Date.now() - 1000 > on(0, 1);
  if (!past) return; // the first hour of a day: no room for these before now
  x.reys(on(0, 0.1), 2, 2); x.reys(on(0, 0.2), 3, 1); x.reys(on(0, 0.4), 1, null); x.reys(on(0, 0.3), 1, 1, 2);
  assert.deepEqual(x.a.today().sites, [{ placeId: 1, name: 'Obyekt', trips: 3 }, { placeId: 2, name: 'Boshqa', trips: 2 }, { placeId: null, name: null, trips: 1 }], 'a truck no longer in GoGPS is not counted, as on the page');
});
