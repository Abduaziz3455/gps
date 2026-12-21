'use strict';
// Poller: the GoGPS vehicle list. A vehicle removed from GoGPS leaves the live map and the checks; added back, it returns.
const test = require('node:test');
const assert = require('node:assert');
const config = require('../src/config');
const { open, helpers } = require('../src/db');
const { Poller } = require('../src/gps/poller');

const quiet = { info() {}, warn() {} };

function fakeGps() {
  const gps = {
    fleet: [{ id: 1, name: '85 001 AAA' }, { id: 2, name: '85 002 AAA' }],
    vehicles: async () => gps.fleet.map((v) => ({ guid: null, model: '', ...v })),
    lastData: async (ids) => ids.map((id) => ({ vehicleId: id, latitude: 41.3, longitude: 69.2, speed: 0, recordTime: new Date().toISOString() })),
  };
  return gps;
}

test('a vehicle removed from GoGPS leaves the live list and the snapshot, and comes back when re-added', async () => {
  const h = helpers(open(':memory:'));
  const gps = fakeGps();
  const p = new Poller({ h, gps, config, log: quiet });
  await p.tick();
  assert.deepEqual([...p.live.keys()].sort(), [1, 2]);

  gps.fleet = [{ id: 1, name: '85 001 AAA' }];
  await p.syncVehicles();
  assert.deepEqual([...p.live.keys()], [1]);
  assert.equal(h.get('SELECT in_gps FROM vehicles WHERE id = 2').in_gps, 0);
  assert.deepEqual(h.kvGet('live_snapshot', []).map((x) => x.id), [1]);

  // A restart with an old snapshot that still holds the removed vehicle doesn't bring it back.
  h.kvSet('live_snapshot', [{ id: 1 }, { id: 2 }]);
  assert.deepEqual([...new Poller({ h, gps, config, log: quiet }).live.keys()], [1]);

  gps.fleet = [{ id: 1, name: '85 001 AAA' }, { id: 2, name: '85 002 AAA' }];
  await p.syncVehicles();
  await p.tick();
  assert.deepEqual([...p.live.keys()].sort(), [1, 2]);
});

test('a traffic light is not a stop: "moving" for people until it has stood for some minutes; GoGPS\'s own status is stored', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-21T07:00:00Z') });
  const h = helpers(open(':memory:'));
  const gps = fakeGps();
  gps.fleet = gps.fleet.slice(0, 1);
  const yard = config.yard;
  let at = { lat: yard.lat + 0.05, lng: yard.lng }, state = 4;
  let lastRecord = null;
  gps.lastData = async () => {
    lastRecord = { vehicleId: 1, latitude: at.lat, longitude: at.lng, speed: state === 4 ? 30 : 0, state, recordTime: new Date().toISOString() };
    return [lastRecord];
  };
  const p = new Poller({ h, gps, config, log: quiet });
  const seen = [];
  const bus = require('../src/bus');
  const onPositions = (l) => seen.push(...l.map((x) => x.shown));
  bus.on('positions', onPositions);
  t.after(() => bus.off('positions', onPositions));
  const after = async (min, now = {}) => { t.mock.timers.tick(min * 60e3); ({ state = state, at = at } = now); await p.tick(); const v = p.live.get(1); return [v.status, v.shown]; };

  await p.tick();
  assert.equal(p.live.get(1).shown, 'moving');
  // A red light: a minute and a half, then on.
  assert.deepEqual(await after(1, { state: 3 }), ['stopped', 'moving']);
  assert.deepEqual(await after(1.5), ['stopped', 'moving']);
  at = { ...at, lat: at.lat + 0.01 };
  assert.deepEqual(await after(0.2, { state: 4 }), ['moving', 'moving']);
  // The next light starts its own count, and it is a real stop: shown after the time, though the tracker sends nothing new.
  assert.deepEqual(await after(1, { state: 3 }), ['stopped', 'moving']);
  const still = lastRecord;
  gps.lastData = async () => [still];
  assert.deepEqual(await after(config.gps.stopConfirmMinutes - 0.5), ['stopped', 'moving']);
  seen.length = 0;
  assert.deepEqual(await after(1), ['stopped', 'stopped']);
  assert.deepEqual(seen, ['stopped'], 'told to the open pages');
  // Creeping on 30 m in a queue: moving while it moves, stopped as soon as it stands.
  gps.lastData = async () => [{ ...still, latitude: at.lat, speed: state === 4 ? 6 : 0, state, recordTime: new Date().toISOString() }];
  at = { ...at, lat: at.lat + 0.0003 };
  assert.deepEqual(await after(1, { state: 4 }), ['moving', 'moving']);
  assert.deepEqual(await after(0.3, { state: 3 }), ['stopped', 'stopped']);
  // What is stored is what GoGPS said.
  assert.deepEqual(h.all('SELECT status FROM positions ORDER BY t').map((x) => x.status).slice(0, 4), ['moving', 'stopped', 'moving', 'stopped']);
  // In the yard a stop shows at once.
  gps.lastData = async () => [{ ...still, latitude: yard.lat, longitude: yard.lng, state, recordTime: new Date().toISOString() }];
  assert.deepEqual(await after(20, { state: 4 }), ['moving', 'moving']);
  assert.deepEqual(await after(0.2, { state: 3 }), ['stopped', 'stopped']);
});
