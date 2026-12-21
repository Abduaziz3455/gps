'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { lastWay } = require('../src/way');

const NOW = Date.UTC(2026, 11, 21, 11);
const MIN = 60e3;
const M = 1 / 111320; // a metre north, in degrees
/** [minutes ago, metres north of the start, status] */
const rows = (list) => list.map(([ago, m, status = 'moving']) => ({ t: NOW - ago * MIN, lat: 41 + m * M, lng: 69, status }));
const way = (list, nameAt) => {
  const r = lastWay(rows(list), { now: NOW, stopMs: 4 * MIN, nameAt });
  return { from: r.from && { ago: (NOW - r.from.t) / MIN, m: Math.round((r.from.lat - 41) / M), name: r.from.name }, points: r.points.map((p) => Math.round((p[1] - 41) / M)) };
};
/** Two sites: around 0 and around 9000 m, 500 m each way. */
const sites = (lat) => { const m = (lat - 41) / M; return Math.abs(m) <= 500 ? 'Hovli' : Math.abs(m - 9000) <= 500 ? 'Karyer' : null; };

test('from the last stop of 4 minutes or longer; a shorter one is a part of the way', () => {
  assert.deepEqual(way([[60, 0, 'stopped'], [50, 0, 'stopped'], [40, 300], [30, 4000, 'idle'], [27, 4000, 'stopped'], [26.5, 4100], [10, 8000]]),
    { from: { ago: 40, m: 0, name: null }, points: [0, 300, 4000, 4000, 4100, 8000] });
  assert.equal(way([[60, 0, 'stopped'], [40, 300], [30, 4000, 'idle'], [27, 4000, 'stopped'], [25, 4100], [10, 8000]]).from.m, 4000, '5 minutes');
});

test('a truck that stands: the way that brought it there, and no sooner than it really stands', () => {
  const trip = [[60, 0, 'stopped'], [40, 300], [30, 5000]];
  assert.deepEqual(way([...trip, [20, 9000, 'stopped'], [10, 9030, 'stopped'], [1, 8990, 'stopped']], sites), { from: { ago: 40, m: 0, name: 'Hovli' }, points: [0, 300, 5000, 9000] });
  assert.deepEqual(way([...trip, [2, 9000, 'stopped']], sites).from, { ago: 40, m: 0, name: 'Hovli' });
});

test('moving about inside one place is still one stop there; out of it and back is a way', () => {
  const there = [[90, 0, 'stopped'], [80, 300], [60, 5000], [50, 9000, 'stopped']];
  assert.deepEqual(way([...there, [30, 9200], [28, 9400, 'stopped'], [10, 9400, 'stopped'], [1, 9100]], sites).from, { ago: 80, m: 0, name: 'Hovli' }, 'at the site all the time');
  assert.deepEqual(way([...there, [30, 9200], [28, 9400, 'stopped'], [10, 9450], [1, 12000]], sites).from, { ago: 10, m: 9400, name: 'Karyer' }, 'left it from its other end');
  assert.deepEqual(way([...there, [30, 12000], [20, 9000, 'stopped'], [10, 9000, 'stopped']], sites).from, { ago: 30, m: 9000, name: 'Karyer' });
});

test('silent on the road is not standing there: the time to drive on is taken off', () => {
  // A traffic light, then no signal for 9 minutes and 7 km: it drove.
  assert.equal(way([[60, 0, 'stopped'], [40, 300], [30, 5000, 'stopped'], [21, 12000], [1, 20000]]).from.m, 0);
  // Heard of again 200 m on after 9 minutes: it stood.
  assert.equal(way([[60, 0, 'stopped'], [40, 300], [30, 5000, 'stopped'], [21, 5200], [1, 20000]]).from.m, 5000);
});

test('nothing to tell: no positions, parked all the time, no stop yet', () => {
  assert.deepEqual(way([]), { from: null, points: [] });
  assert.deepEqual(way([[900, 0, 'stopped'], [500, 20, 'stopped'], [1, 0, 'stopped']]), { from: null, points: [] });
  assert.deepEqual(way([[30, 0], [20, 3000], [1, 9000]]), { from: null, points: [0, 3000, 9000] });
});
