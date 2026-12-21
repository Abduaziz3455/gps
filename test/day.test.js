'use strict';
// A truck's day in parts (public/js/day.js): what the strip and the list on its page are drawn from.
const test = require('node:test');
const assert = require('node:assert/strict');

const MIN = 60e3, HOUR = 3600e3;
const T0 = Date.parse('2026-12-20T19:00:00Z'); // midnight in Tashkent
const YARD = [41.2655, 69.3418], SITE = [41.35, 69.30];
const yardAt = (lat, lng, standing) => (Math.hypot(lat - YARD[0], lng - YARD[1]) < (standing ? 0.005 : 0.0015) ? 'TBB hovli' : null);
const load = import('../public/js/day.js');
const at = (min, [lat, lng], status = 's') => [T0 + min * MIN, lat, lng, status === 'm' ? 40 : 0, status];
/** Samples every 2 min from a to b (minutes), standing at a spot or driving from one to another. */
const stand = (a, b, p) => { const o = []; for (let m = a; m < b; m += 2) o.push(at(m, p)); return o; };
const drive = (a, b, p, q) => { const o = []; for (let m = a; m < b; m += 2) { const k = (m - a) / (b - a); o.push(at(m, [p[0] + (q[0] - p[0]) * k, p[1] + (q[1] - p[1]) * k], 'm')); } return o; };
const stop = (a, b, [lat, lng]) => ({ start: T0 + a * MIN, end: b == null ? null : T0 + b * MIN, lat, lng });
const short = (parts) => parts.map((p) => [p.kind, Math.round((p.start - T0) / MIN), Math.round((p.end - T0) / MIN)]);

const points = [...stand(1, 400, YARD), ...drive(401, 431, YARD, SITE), ...stand(431, 471, SITE), ...drive(471, 501, SITE, YARD), ...stand(501, 560, YARD)];
const stops = [stop(1, 401, YARD), stop(431, 471, SITE), stop(501, null, YARD)];

test('a day: yard, road, site, road, yard; standing at the first sample is since midnight, and the last goes on until now', async () => {
  const { dayParts, dayRuns } = await load;
  const parts = dayParts(points, stops, { from: T0, to: T0 + 9.5 * HOUR, yardAt });
  assert.deepEqual(parts.map((p) => p.kind), ['yard', 'go', 'stop', 'go', 'yard']);
  assert.equal(parts[0].start, T0);
  assert.equal(parts.at(-1).end, T0 + 9.5 * HOUR);
  const runs = dayRuns(parts);
  assert.deepEqual(runs.map((r) => r.kind), ['yard', 'out', 'yard']);
  assert.equal(runs[1].stops.length, 1);
  assert.ok(Math.abs(runs[1].m - 2 * 10043) < 1000, `there and back, ${runs[1].m} m`);
});

test('no gaps: each part ends where the next begins', async () => {
  const { dayParts } = await load;
  const parts = dayParts(points, stops, { from: T0, to: T0 + 9.5 * HOUR, yardAt });
  for (let i = 1; i < parts.length; i++) assert.equal(parts[i].start, parts[i - 1].end);
});

test('driving past a yard in under 3 min is not a stay; two minutes over its edge is not a trip', async () => {
  const { dayParts } = await load;
  const past = [at(0, SITE, 'm'), at(2, [41.30, 69.32], 'm'), at(4, YARD, 'm'), at(6, [41.24, 69.35], 'm'), at(8, [41.20, 69.36], 'm')];
  assert.deepEqual(short(dayParts(past, [], { from: T0, to: T0 + 9 * MIN, yardAt })), [['go', 0, 9]]);
  const edge = [...stand(0, 20, YARD), at(20, [41.2675, 69.3418], 'm'), ...stand(22, 40, YARD)];
  assert.deepEqual(short(dayParts(edge, [], { from: T0, to: T0 + 40 * MIN, yardAt })), [['yard', 0, 40]]);
});

test('standing on the street by the gate is the yard, driving there is not', async () => {
  const { dayParts } = await load;
  const street = [YARD[0] + 0.003, YARD[1]];
  const parts = dayParts([...stand(0, 30, street), ...drive(30, 40, street, SITE)], [stop(0, 30, street)], { from: T0, to: T0 + 40 * MIN, yardAt });
  assert.deepEqual(parts.map((p) => p.kind), ['yard', 'go']);
});

test('a signal lost on the way: that time is unknown, not a drive; lost while parked it is still parked', async () => {
  const { dayParts } = await load;
  const lost = [...drive(0, 10, YARD, [41.29, 69.33]), ...drive(70, 80, SITE, YARD)];
  assert.ok(short(dayParts(lost, [], { from: T0, to: T0 + 80 * MIN, yardAt })).some(([k, a, b]) => k === 'none' && a === 8 && b === 70));
  const parked = [at(0, YARD), at(300, YARD)];
  assert.deepEqual(short(dayParts(parked, [stop(0, null, YARD)], { from: T0, to: T0 + 301 * MIN, yardAt })), [['yard', 0, 301]]);
});

test('a truck silent since noon: its day stops there', async () => {
  const { dayParts } = await load;
  const parts = dayParts(drive(600, 720, YARD, SITE), [], { from: T0, to: T0 + 18 * HOUR, yardAt });
  assert.equal(parts.at(-1).end, T0 + 718 * MIN);
});

test('no samples: nothing; an old day comes from the report, tiny moves left out', async () => {
  const { dayParts, reportParts } = await load;
  assert.deepEqual(dayParts([], [], { from: T0, to: T0 + HOUR, yardAt }), []);
  const parts = reportParts({
    moves: [{ start: T0 + HOUR, end: T0 + 2 * HOUR, km: 20, duration: 3600 }, { start: T0 + 3 * HOUR, end: T0 + 3 * HOUR + 1e3, km: 0, duration: 1 }],
    stops: [{ start: T0, end: T0 + HOUR, duration: 3600, address: 'A' }, { start: T0 + 2 * HOUR, end: T0 + 2 * HOUR + MIN, duration: 60, address: 'B' }],
  });
  assert.deepEqual(parts.map((p) => p.kind), ['stop', 'go']);
  assert.equal(parts[0].stop.address, 'A');
});
