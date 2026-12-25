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

test('an alert whose trouble is over closes itself; a drain never does', () => {
  const h = helpers(open(':memory:'));
  h.run("INSERT INTO vehicles (id, name, updated_at) VALUES (1, '85 001 AAA', 0), (2, '85 002 AAA', 0), (3, '85 003 AAA', 0)");
  const live = new Map();
  const rules = new Rules({ h, config, poller: { live }, log: { info() {}, warn() {} } });
  const t0 = Date.now() - 6 * 3600e3, MIN = 60e3;
  const raise = (key, type, vehicleId, data = null) => rules.raise({ key, type, severity: 'warning', vehicleId, t: t0 + 90 * MIN, title: 'x', data }).id;
  const at = (id, min, status) => { live.set(id, { id, status, recordTime: t0 + min * MIN, lat: 41.3, lng: 69.2 }); };
  const signal = raise(`no_signal:1:${t0}`, 'no_signal', 1);
  const drove = raise(`long_stop:2:${t0}`, 'long_stop', 2), home = raise(`long_stop:3:${t0}`, 'long_stop', 3);
  const drain = raise(`drain:1:${t0}`, 'fuel_drain', 1, { litres: 40 });
  const left = raise(`unknown_stop:2:${t0}`, 'unknown_stop', 2, { lat: 41, lng: 69, since: t0, leftAt: t0 + 100 * MIN }); // from before they closed themselves
  const down = raise(`system:server_down:${t0}`, 'system', null, { problem: 'server_down', end: t0 + 20 * MIN });
  const fault = raise(`system:nvr:${t0}`, 'system', null, { problem: 'nvr', since: t0 });
  const seenBy = raise(`no_signal:1:${t0 - 1}`, 'no_signal', 1);
  h.run('UPDATE alerts SET acked_by = 7, acked_at = 5 WHERE id = ?', seenBy);
  const closed = (id) => h.get('SELECT acked_at FROM alerts WHERE id = ?', id).acked_at;

  at(1, 0, 'offline'); at(2, 95, 'stopped'); at(3, 95, 'idle');
  rules.closeFinished(t0 + 101 * MIN);
  assert.deepEqual([signal, drove, home, drain, fault].map(closed), [null, null, null, null, null], 'still going on');
  assert.deepEqual([closed(left), closed(down)], [t0 + 100 * MIN, t0 + 20 * MIN], 'at the moment they ended');

  at(1, 110, 'stopped');
  h.run("INSERT INTO positions (vehicle_id, t, lat, lng, speed, course, status) VALUES (2, ?, 41.3, 69.2, 40, 0, 'moving')", t0 + 105 * MIN);
  live.get(3).inYard = true;
  assert.equal(rules.closeFinished(t0 + 111 * MIN), 3);
  assert.deepEqual([signal, drove, home].map(closed), [t0 + 111 * MIN, t0 + 105 * MIN, t0 + 111 * MIN]);
  assert.deepEqual([closed(drain), closed(fault)], [null, null], 'the fuel is gone; a fault ends when src/health.js says so');
  assert.equal(closed(seenBy), 5, 'who saw it stays');
  const view = (id) => rules.view(h.get('SELECT * FROM alerts WHERE id = ?', id));
  assert.deepEqual([view(signal).auto, view(seenBy).auto, view(drain).auto], [true, false, false]);
  assert.equal(rules.closeFinished(t0 + 112 * MIN), 0);
});
