'use strict';
/** Days off (src/holidays.js): reading the dates an admin types, joining periods, cancelling. */
const test = require('node:test');
const assert = require('node:assert');
const { open, helpers } = require('../src/db');
const { Holidays, parseRange, rangeText } = require('../src/holidays');

test('dates without a year: the period going on now or the next one, over the New Year too', () => {
  const ny = { from: '2026-12-31', to: '2027-01-04' };
  assert.deepEqual(parseRange('31.12-04.01', '2026-12-30'), ny);
  assert.deepEqual(parseRange('31.12 – 4.1', '2027-01-02'), ny, 'typed in the middle of it');
  assert.deepEqual(parseRange('31.12-04.01', '2027-01-05'), { from: '2027-12-31', to: '2028-01-04' });
  assert.deepEqual(parseRange('21.03', '2026-12-30'), { from: '2027-03-21', to: '2027-03-21' });
  assert.deepEqual(parseRange('30.12', '2026-12-30'), { from: '2026-12-30', to: '2026-12-30' });
});

test('dates with a year, on both ends or one', () => {
  const ny = { from: '2026-12-31', to: '2027-01-04' };
  for (const s of ['31.12.2026-04.01.2027', '31.12.2026-04.01', '31.12-04.01.2027']) assert.deepEqual(parseRange(s, '2026-12-30'), ny, s);
  assert.deepEqual(parseRange('21.03.2027', '2026-12-30'), { from: '2027-03-21', to: '2027-03-21' });
});

test('what is not a period: no such day, over already, backwards, too long, not a date', () => {
  for (const s of ['31.02', '32.01', '21.03.2026', '04.01.2027-31.12.2026', '04.01-31.12', 'ertaga', '31-4', '']) assert.equal(parseRange(s, '2026-12-30'), null, s);
});

test('periods that touch become one; cancelling keeps the days that have passed', () => {
  const hol = new Holidays(helpers(open(':memory:')));
  hol.add({ from: '2027-03-21', to: '2027-03-21' });
  hol.add({ from: '2026-12-31', to: '2027-01-02' });
  assert.deepEqual(hol.add({ from: '2027-01-03', to: '2027-01-04' }), { from: '2026-12-31', to: '2027-01-04' });
  assert.equal(rangeText(hol.list()[0]), '31.12.2026 – 04.01.2027 (5 kun)');
  assert.deepEqual(['2026-12-30', '2026-12-31', '2027-01-04', '2027-01-05'].map((d) => hol.isOff(d)), [false, true, true, false]);
  assert.equal(hol.cancel('2027-01-02').length, 2);
  assert.deepEqual(hol.list(), [{ from: '2026-12-31', to: '2027-01-01' }]);
  assert.equal(hol.isOff('2027-01-02'), false);
});
