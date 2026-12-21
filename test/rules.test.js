'use strict';
// Rules: no speeding alert (the owner asked for none), a lost signal, a long stop.
const test = require('node:test');
const assert = require('node:assert');
const config = require('../src/config');
const { open, helpers } = require('../src/db');
const { Rules } = require('../src/rules');

test('no speeding alert, however fast and however long', () => {
  const h = helpers(open(':memory:'));
  h.run('INSERT INTO vehicles (id, name, updated_at) VALUES (1, ?, 0)', '85 001 AAA');
  const rules = new Rules({ h, config, log: { info() {}, warn() {} } });
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) rules.onPositions([{ id: 1, status: 'moving', speed: 150, recordTime: t0 + i * 10e3, lat: 41.3, lng: 69.2 }]);
  assert.equal(h.get('SELECT COUNT(*) n FROM alerts').n, 0);
  assert.equal(rules.movingAt.get(1), t0 + 40e3, 'moving time is still kept for the long-stop check');
});

test('no signal: told after half an hour on the road, of a truck parked in a yard only after a day', async () => {
  const { Places } = require('../src/places');
  const T = require('../src/time');
  const h = helpers(open(':memory:'));
  const places = new Places({ h, config, log: { warn(m) { throw new Error(m); } } });
  const HOVLI2 = { lat: 41.40, lng: 69.40 }, ROAD = { lat: 41.31, lng: 69.28 };
  places.create({ name: 'TBB Hovli-2', ...HOVLI2, yard: true }, { id: 1 });
  await places.queue;
  const now = Date.now(), H = 3600e3;
  const live = new Map();
  const truck = (id, ago, at) => {
    h.run('INSERT INTO vehicles (id, name, updated_at) VALUES (?, ?, 0)', id, `85 00${id} AAA`);
    h.run('INSERT INTO daily_stats (day, vehicle_id, km, updated_at) VALUES (?, ?, 40, 0)', T.today(now), id);
    live.set(id, { id, status: 'offline', recordTime: now - ago * H, ...at });
  };
  truck(1, 1, ROAD); truck(2, 9, HOVLI2); truck(3, 25, HOVLI2); truck(4, 9, { ...ROAD, inYard: true }); truck(5, 0.2, ROAD); truck(6, 30, ROAD);
  const rules = new Rules({ h, config, poller: { live }, places, log: { info() {}, warn() {} } });
  const raised = [];
  const raise = rules.raise.bind(rules);
  rules.raise = (a) => { raised.push([a.type, a.vehicleId, !!a.silent]); return raise(a); };
  rules.check(now);
  assert.deepEqual(raised.filter(([type]) => type === 'no_signal'), [['no_signal', 1, false], ['no_signal', 3, false], ['no_signal', 6, true]]);
});

test('a long stop is told outside the yards only: a place marked as a yard is home too', async () => {
  const { Places } = require('../src/places');
  const T = require('../src/time');
  const h = helpers(open(':memory:'));
  h.run("INSERT INTO vehicles (id, name, updated_at) VALUES (1, '85 001 AAA', 0), (2, '85 002 AAA', 0)");
  const places = new Places({ h, config, log: { warn(m) { throw new Error(m); } } });
  const HOVLI2 = { lat: 41.40, lng: 69.40 }, SITE = { lat: 41.31, lng: 69.28 };
  places.create({ name: 'TBB Hovli-2', ...HOVLI2, yard: true }, { id: 1 });
  places.create({ name: 'Obyekt', ...SITE }, { id: 1 }); // a place nobody named has its own alert (test/unknownstops.test.js)
  await places.queue;
  const [wa] = config.rules.workHours.split('-').map(T.parseHm);
  const now = T.dayStart(T.today()) + (wa + 120) * 60e3; // two hours into the working day
  const moved = now - (config.rules.longStopMin + 30) * 60e3;
  for (const id of [1, 2]) h.run("INSERT INTO positions (vehicle_id, t, lat, lng, speed, course, status) VALUES (?, ?, 41.35, 69.3, 40, 0, 'moving')", id, moved);
  const live = new Map([
    [1, { id: 1, status: 'stopped', recordTime: now, ...HOVLI2 }],
    [2, { id: 2, status: 'stopped', recordTime: now, ...SITE }],
  ]);
  const rules = new Rules({ h, config, poller: { live }, places, log: { info() {}, warn() {} } });
  rules.check(now);
  assert.deepEqual(h.all("SELECT vehicle_id FROM alerts WHERE type = 'long_stop'").map((r) => r.vehicle_id), [2]);
});
