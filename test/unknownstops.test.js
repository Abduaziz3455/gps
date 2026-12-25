'use strict';
// "Notanish joyda turibdi": a truck standing 20+ min where nothing is named. The rule (src/unknownstops.js), its Telegram
// message with the track picture and buttons (src/telegram/stops.js), and the picture itself (src/trackmap.js).
const test = require('node:test');
const assert = require('node:assert');
const config = require('../src/config');
const bus = require('../src/bus');
const T = require('../src/time');
const { open, helpers } = require('../src/db');
const { Places } = require('../src/places');
const { Rules } = require('../src/rules');
const { Outbox } = require('../src/notify/outbox');
const { StopAlerts, stopCaption, drainCaption, LIVE_S } = require('../src/telegram/stops');
const { Bot } = require('../src/telegram/bot');
const trackmap = require('../src/trackmap');

const LOG = { info() {}, warn(m) { throw new Error(m); } };
const MIN = 60e3;
const NOON = T.dayStart('2026-12-01') + 12 * 3600e3;
const M = 1 / 111320; // one metre north, in degrees
const SPOT = { lat: 41.31, lng: 69.28 }; // nothing named here, 7 km from the yard
const ROAD = { lat: 41.33, lng: 69.30 }; // where it drove before
const north = (p, m) => ({ lat: p.lat + m * M, lng: p.lng });

function setup({ minutes = 20 } = {}) {
  const h = helpers(open(':memory:'));
  const cfg = { ...config, publicOrigin: 'https://tbb.example', rules: { ...config.rules, unknownStopMin: minutes, workHours: '06:00-22:00', longStopMin: 90 } };
  h.run("INSERT INTO vehicles (id, name, type, driver, updated_at) VALUES (1, '85 001 AAA', 'mixer', 'Karimov Anvar', 0), (2, '85 002 AAA', 'mixer', NULL, 0), (3, '85 003 AAA', 'excavator', NULL, 0)");
  const places = new Places({ h, config: cfg, log: LOG });
  const live = new Map();
  const rules = new Rules({ h, config: cfg, poller: { live }, places, log: LOG });
  const sample = (id, t, p, status = 'stopped', speed = 0) => {
    h.run('INSERT OR REPLACE INTO positions (vehicle_id, t, lat, lng, speed, course, status) VALUES (?, ?, ?, ?, ?, 90, ?)', id, t, p.lat, p.lng, speed, status);
    live.set(id, { id, lat: p.lat, lng: p.lng, status, speed, course: 90, recordTime: t, address: '12 Bog\' ko\'chasi, Ташкент, Узбекистан' });
  };
  /** Drove on the road until a minute before `from`, then stood at `p` until `to`, a sample every 2 min. */
  const stand = (id, p, from, to) => {
    sample(id, from - MIN, ROAD, 'moving', 40);
    for (let t = from; t <= to; t += 2 * MIN) sample(id, t, p);
  };
  const alerts = (type = 'unknown_stop') => h.all('SELECT * FROM alerts WHERE type = ? ORDER BY id', type).map((a) => ({ ...a, data: JSON.parse(a.data) }));
  return { h, cfg, places, live, rules, sample, stand, alerts };
}

// --- the rule ----------------------------------------------------------------------------------------

test('a truck standing 20 min where nothing is named is told once, not a minute sooner', () => {
  const r = setup();
  r.stand(1, SPOT, NOON, NOON + 30 * MIN);
  r.live.get(1).recordTime = NOON + 18 * MIN;
  r.rules.check(NOON + 19 * MIN);
  assert.equal(r.alerts().length, 0);
  r.live.get(1).recordTime = NOON + 20 * MIN;
  r.rules.check(NOON + 20 * MIN);
  r.rules.check(NOON + 21 * MIN);
  const [a, ...more] = r.alerts();
  assert.equal(more.length, 0, 'the same stop is told once');
  assert.equal(a.vehicle_id, 1);
  assert.equal(a.severity, 'warning');
  assert.equal(a.title, 'Notanish joyda turibdi: 85 001 AAA');
  assert.equal(a.data.since, NOON);
  assert.equal(a.data.quiet, false);
  assert.match(a.body, /^12:00 dan beri turibdi \(20 daqiqa\) · 12 Bog' ko'chasi/);
  assert.equal(a.data.near.name, config.yard.name, 'the nearest known place, for orientation');
});

test('known places are never told: a named place, 100 m around its circle, a yard, the main yard\'s street', async () => {
  const r = setup();
  r.places.create({ name: 'Obyekt', ...SPOT, radiusM: 150 }, { id: 1 });
  r.places.create({ name: 'Hovli-2', lat: 41.40, lng: 69.40, yard: true }, { id: 1 });
  await r.places.queue;
  const y = config.yard;
  const cases = [SPOT, north(SPOT, 240), { lat: 41.40, lng: 69.40 }, north({ lat: y.lat, lng: y.lng }, 450)];
  for (const [i, p] of cases.entries()) {
    r.h.run('DELETE FROM positions');
    r.stand(1, p, NOON, NOON + 40 * MIN);
    r.rules.check(NOON + 40 * MIN);
    assert.equal(r.alerts().length, 0, `case ${i}`);
  }
  r.h.run('DELETE FROM positions');
  r.stand(1, north(SPOT, 300), NOON, NOON + 40 * MIN); // 150 m outside the circle: no longer that place
  r.rules.check(NOON + 40 * MIN);
  assert.equal(r.alerts().length, 1);
  assert.deepEqual(r.alerts()[0].data.near, { name: 'Obyekt', m: 150 });
});

test('a truck rolling out of a named place slowly is not told: its stop was inside, wherever it is now', async () => {
  // 10 835 HDA, 16 Dec 2026: stood 1 h 50 min in a named terminal, then went at 7 km/h ("not driving") and was 280 m out.
  const r = setup();
  r.places.create({ name: 'Terminal', ...SPOT, radiusM: 150 }, { id: 1 });
  await r.places.queue;
  r.stand(1, north(SPOT, 80), NOON, NOON + 110 * MIN);
  r.sample(1, NOON + 110 * MIN + 45e3, north(SPOT, 150), 'moving', 7);
  r.sample(1, NOON + 111 * MIN, north(SPOT, 210), 'moving', 12);
  r.sample(1, NOON + 111 * MIN + 25e3, north(SPOT, 280), 'moving', 7);
  r.rules.check(NOON + 111 * MIN + 30e3);
  assert.equal(r.alerts().length, 0);
});

test('a mixer turning around at the site is still standing there; one driving off is not', () => {
  const r = setup();
  r.sample(1, NOON - MIN, ROAD, 'moving', 40);
  // GoGPS calls 5-8 km/h "moving": the truck shuffles within 60 m for half an hour.
  for (let i = 0; i <= 15; i++) r.sample(1, NOON + i * 2 * MIN, north(SPOT, (i % 4) * 20), i % 2 ? 'moving' : 'stopped', i % 2 ? 6 : 0);
  r.rules.check(NOON + 30 * MIN);
  assert.equal(r.alerts().length, 1, 'the last sample says moving at 6 km/h');
  assert.equal(r.alerts()[0].data.since, NOON);

  const s = setup();
  s.stand(1, SPOT, NOON, NOON + 30 * MIN);
  s.sample(1, NOON + 31 * MIN, north(SPOT, 60), 'moving', 35); // pulling away as the check runs
  s.rules.check(NOON + 31 * MIN);
  assert.equal(s.alerts().length, 0);
});

test('the stop is measured from its centre: moving 120 m across one site is not a new stop', () => {
  const r = setup();
  r.sample(1, NOON - MIN, ROAD, 'moving', 40);
  for (let t = NOON; t <= NOON + 60 * MIN; t += 2 * MIN) r.sample(1, t, north(SPOT, t < NOON + 30 * MIN ? -60 : 60));
  r.rules.check(NOON + 60 * MIN);
  assert.equal(r.alerts().length, 1);
  assert.equal(r.alerts()[0].data.since, NOON);
});

test('left out: the excavator, a truck with no signal, a hidden truck, one that has stood there for half a day', () => {
  const r = setup();
  r.stand(3, SPOT, NOON, NOON + 40 * MIN); // the excavator works at one site for days
  r.stand(1, north(SPOT, 2000), NOON, NOON + 40 * MIN);
  r.live.get(1).status = 'offline';
  r.rules.check(NOON + 40 * MIN);
  assert.equal(r.alerts().length, 0);
  r.live.get(1).status = 'stopped';
  r.rules.check(NOON + 80 * MIN); // its last record is 40 min old: no signal, the no-signal rule's business
  assert.equal(r.alerts().length, 0);
  r.h.run('UPDATE vehicles SET active = 0 WHERE id = 1');
  r.live.get(1).recordTime = NOON + 80 * MIN;
  r.rules.check(NOON + 80 * MIN);
  assert.equal(r.alerts().length, 0);

  const s = setup();
  for (let t = NOON - 13 * 3600e3; t <= NOON; t += 10 * MIN) s.sample(1, t, SPOT);
  s.rules.check(NOON);
  assert.equal(s.alerts().length, 0, 'no start is known: not news');
});

test('one message per spot and day: more trucks there are named in it, not told again', () => {
  const r = setup();
  r.stand(2, north(SPOT, 80), NOON + 5 * MIN, NOON + 60 * MIN);
  r.stand(1, SPOT, NOON, NOON + 60 * MIN);
  for (let t = NOON + 20 * MIN; t <= NOON + 60 * MIN; t += MIN) r.rules.check(t);
  const [a, ...more] = r.alerts();
  assert.equal(more.length, 0, 'seven mixers pouring at one site are one message');
  assert.equal(a.vehicle_id, 1);
  assert.deepEqual(a.data.others, [2]);

  // Both leave; the second truck comes back that evening and stays past midnight: still that day's spot.
  const evening = NOON + 9 * 3600e3;
  r.sample(1, NOON + 62 * MIN, ROAD, 'moving', 40);
  r.sample(1, NOON + 63 * MIN, ROAD, 'moving', 40);
  r.rules.check(NOON + 64 * MIN);
  r.stand(2, SPOT, evening, evening + 5 * 3600e3);
  for (let t = evening + 20 * MIN; t <= evening + 5 * 3600e3; t += 10 * MIN) { r.live.get(2).recordTime = t; r.rules.check(t); }
  assert.equal(r.alerts().length, 1);

  // The next day it is news again.
  const next = NOON + T.DAY;
  r.stand(2, SPOT, next, next + 30 * MIN);
  r.rules.check(next + 30 * MIN);
  assert.equal(r.alerts().length, 2);
});

test('where it came from: the named place or yard it left last', async () => {
  const r = setup();
  r.places.create({ name: 'Obyekt', lat: 41.35, lng: 69.35 }, { id: 1 });
  await r.places.queue;
  const place = r.h.get('SELECT id FROM places').id;
  r.h.run('INSERT INTO place_visits (place_id, vehicle_id, enter_t, exit_t, stopped_s) VALUES (?, 1, ?, ?, 600)', place, NOON - 3 * 3600e3, NOON - 2 * 3600e3);
  r.h.run('INSERT INTO yard_visits (vehicle_id, enter_t, exit_t) VALUES (1, ?, ?)', NOON - 90 * MIN, NOON - 30 * MIN);
  r.stand(1, SPOT, NOON, NOON + 20 * MIN);
  r.rules.check(NOON + 20 * MIN);
  assert.deepEqual(r.alerts()[0].data.from, { name: config.yard.name, t: NOON - 30 * MIN });
  assert.deepEqual(r.rules.unknownStops.cameFrom(1, NOON - 60 * MIN), { name: 'Obyekt', t: NOON - 2 * 3600e3 });
  assert.equal(r.rules.unknownStops.cameFrom(2, NOON), null);
});

test('when the truck leaves, the alert says when, once', () => {
  const r = setup();
  const heard = { update: [], left: [] };
  const onUpdate = (a) => heard.update.push(a), onLeft = (a) => heard.left.push(a);
  bus.on('alert:update', onUpdate); bus.on('unknown_stop:left', onLeft);
  try {
    r.stand(1, SPOT, NOON, NOON + 46 * MIN);
    r.rules.check(NOON + 20 * MIN + 1);
    r.rules.check(NOON + 46 * MIN);
    assert.equal(heard.left.length, 0, 'still there');
    r.sample(1, NOON + 47 * MIN, north(SPOT, 400), 'moving', 30);
    r.sample(1, NOON + 49 * MIN, ROAD, 'moving', 40);
    r.rules.check(NOON + 50 * MIN);
    r.rules.check(NOON + 51 * MIN);
    assert.equal(heard.left.length, 1);
    assert.equal(heard.update.length, 1, 'open pages show it too');
    const a = r.alerts()[0];
    assert.equal(a.data.leftAt, NOON + 47 * MIN, 'the first sample away from the spot');
    assert.match(a.body, /^47 daqiqa turdi \(12:00–12:47\)/);
    assert.match(a.title, /^Notanish joyda turdi: /, 'the title no longer says it is standing');
    assert.equal(a.acked_at, NOON + 47 * MIN, 'over: nobody has to mark it');
    assert.equal(heard.left[0].data.leftAt, NOON + 47 * MIN);
  } finally {
    bus.off('alert:update', onUpdate); bus.off('unknown_stop:left', onLeft);
  }
});

test('not left: moving 200 m across the site, or one wrong GPS point; left: two samples out of the spot', () => {
  const r = setup();
  r.stand(1, SPOT, NOON, NOON + 30 * MIN);
  r.rules.check(NOON + 21 * MIN);
  const left = () => r.alerts()[0].data.leftAt;
  // Over to the far side of the site and stands there: the same spot, still there.
  for (let t = NOON + 32 * MIN; t <= NOON + 60 * MIN; t += 2 * MIN) { r.sample(1, t, north(SPOT, 220)); r.rules.check(t); }
  assert.equal(left(), null, '220 m across one site is not leaving it');
  // One point 2 km off between two at the site: the GPS, not the truck.
  r.sample(1, NOON + 61 * MIN, north(SPOT, 2000));
  r.rules.check(NOON + 61 * MIN);
  r.sample(1, NOON + 62 * MIN, north(SPOT, 220));
  r.rules.check(NOON + 62 * MIN);
  assert.equal(left(), null, 'one wrong point is not a departure');
  r.sample(1, NOON + 70 * MIN, north(SPOT, 500), 'moving', 30);
  r.rules.check(NOON + 70 * MIN);
  assert.equal(left(), null, 'one sample out: not yet');
  r.sample(1, NOON + 71 * MIN, ROAD, 'moving', 40);
  r.rules.check(NOON + 71 * MIN);
  assert.equal(left(), NOON + 70 * MIN, 'gone at the first sample out of the spot');
});

test('a truck silent for 10 min is not known to be standing: no message for the gap', () => {
  const r = setup();
  r.sample(1, NOON - MIN, ROAD, 'moving', 40);
  r.sample(1, NOON, SPOT, 'stopped', 0); // stops at a light, then no signal
  r.rules.check(NOON + 21 * MIN);
  assert.equal(r.alerts().length, 0, 'its last word is 21 min old');
  r.stand(1, SPOT, NOON + 30 * MIN, NOON + 52 * MIN);
  r.rules.check(NOON + 52 * MIN);
  assert.equal(r.alerts().length, 1, 'standing and reporting: told');
});

test('a stop over a weekend is still corrected when the truck goes, and its spot stays told meanwhile', () => {
  const r = setup();
  r.stand(1, SPOT, NOON, NOON + 20 * MIN);
  r.rules.check(NOON + 20 * MIN);
  const end = NOON + 2 * T.DAY + 3 * 3600e3;
  for (let t = NOON + 20 * MIN; t <= end; t += 10 * MIN) r.sample(1, t, SPOT);
  r.stand(2, north(SPOT, 60), end - 40 * MIN, end);
  r.live.get(1).recordTime = end;
  r.rules.check(end);
  assert.equal(r.alerts().length, 1, 'the spot is told while the first truck is there');
  r.sample(1, end + MIN, north(SPOT, 600), 'moving', 30);
  r.sample(1, end + 2 * MIN, ROAD, 'moving', 40);
  r.rules.check(end + 2 * MIN);
  assert.equal(r.alerts()[0].data.leftAt, end + MIN);
  assert.match(r.alerts()[0].body, /^51 soat 1 daqiqa turdi/);
});

test('at night it is marked quiet: Telegram sends it without sound', () => {
  const r = setup();
  const night = T.dayStart('2026-12-01') + 23 * 3600e3;
  r.stand(1, SPOT, night, night + 20 * MIN);
  r.rules.check(night + 20 * MIN);
  assert.equal(r.alerts()[0].data.quiet, true);
});

test('long stops: still told at a named site; an unnamed place has its own alert instead; UNKNOWN_STOP_MINUTES=0 is the old way', async () => {
  const r = setup();
  r.places.create({ name: 'Obyekt', lat: 41.35, lng: 69.35 }, { id: 1 });
  await r.places.queue;
  r.stand(1, { lat: 41.35, lng: 69.35 }, NOON, NOON + 120 * MIN);
  r.stand(2, SPOT, NOON, NOON + 120 * MIN);
  r.rules.check(NOON + 120 * MIN);
  assert.deepEqual(r.alerts('long_stop').map((a) => a.vehicle_id), [1]);
  assert.deepEqual(r.alerts('unknown_stop').map((a) => a.vehicle_id), [2]);

  const off = setup({ minutes: 0 });
  off.stand(2, SPOT, NOON, NOON + 120 * MIN);
  off.rules.check(NOON + 120 * MIN);
  assert.deepEqual(off.alerts('long_stop').map((a) => a.vehicle_id), [2]);
  assert.equal(off.alerts('unknown_stop').length, 0);
});

// --- the Telegram message ----------------------------------------------------------------------------

/** A Bot API client that records what it is asked to send. */
function fakeTg() {
  const calls = [];
  let id = 100;
  const rec = (method, a) => { calls.push({ method, ...a }); return { message_id: ++id, photo: [{ file_id: 'small' }, { file_id: `F${id}` }] }; };
  return {
    calls, of: (m) => calls.filter((c) => c.method === m), fail: null,
    async sendPhoto(caption, photo, chat, extra) { return rec('sendPhoto', { caption, photo, chat, extra }); },
    async sendText(text, chat, extra) { return rec('sendText', { text, chat, extra }); },
    async editCaption(chat, messageId, caption, extra) { return rec('editCaption', { chat, messageId, caption, extra }); },
    async editText(chat, messageId, text, extra) { return rec('editText', { chat, messageId, text, extra }); },
    async sendLocation(chat, lat, lng, extra) { return rec('sendLocation', { chat, lat, lng, extra }); },
    async editLiveLocation(chat, messageId, lat, lng, extra) { if (this.fail) throw this.fail; return rec('editLiveLocation', { chat, messageId, lat, lng, extra }); },
    async answerCallback(cq, text) { return rec('answerCallback', { cq, text }); },
  };
}

function telegram(t, r, { chats = ['-500', '7'], appLink = (p) => `https://t.me/test_bot?startapp=${p}`, tile = async () => { throw new Error('offline'); } } = {}) {
  const tg = fakeTg();
  const outbox = new Outbox({ h: r.h, log: {} });
  const stops = new StopAlerts({ h: r.h, tg, config: r.cfg, places: r.places, poller: { live: r.live }, recipients: { all: () => chats }, outbox, channel: 'telegram', appLink, tile, log: {} });
  outbox.register('telegram', (row) => stops.send(row));
  stops.start();
  t.after(() => stops.stop());
  return { tg, outbox, stops };
}

test('the message: what a dispatcher needs, with buttons, to every recipient', async (t) => {
  const r = setup();
  const { tg, outbox } = telegram(t, r);
  r.h.run('INSERT INTO yard_visits (vehicle_id, enter_t, exit_t) VALUES (1, ?, ?)', NOON - 90 * MIN, NOON - 12 * MIN);
  r.stand(2, north(SPOT, 50), NOON + 4 * MIN, NOON + 26 * MIN);
  r.stand(1, SPOT, NOON, NOON + 26 * MIN);
  r.rules.check(NOON + 20 * MIN);
  await outbox.drain();
  const sent = tg.of('sendText'); // no map tiles in this test: the text goes alone
  assert.deepEqual(sent.map((c) => c.chat), ['-500', '7']);
  assert.equal(sent[0].text, [
    '⚠️ <b>Notanish joyda turibdi: 20 daqiqa</b>',
    '🚛 <b>85 001 AAA</b> · Mikser · Karimov Anvar',
    '🕑 12:00 dan beri',
    `📍 12 Bog' ko'chasi (eng yaqin joy: ${config.yard.name}, 7,0 km)`,
    `↩️ Qayerdan: ${config.yard.name}, 11:48 da chiqqan`,
    '👥 Shu yerda yana: 85 002 AAA',
  ].join('\n'));
  const id = r.alerts()[0].id;
  assert.deepEqual(sent[0].extra.reply_markup.inline_keyboard, [
    [{ text: '📡 Jonli kuzatish', callback_data: `live:${id}` }, { text: '🗺 Xaritada', url: 'https://t.me/test_bot?startapp=v1' }],
    [{ text: '📍 Joyni nomlash', url: `https://tbb.example/#/joylar?lat=41.310000&lng=69.280000&alert=${id}` }],
  ]);
  assert.equal(sent[0].extra.disable_notification, undefined, 'daytime: with sound');
  await outbox.drain();
  assert.equal(tg.calls.length, 2, 'sent once');
});

test('the message carries the picture of the way it came, uploaded once; at night without sound; no mini app: the site\'s map', { skip: !trackmap.available() }, async (t) => {
  const r = setup();
  const sharp = require('sharp');
  const blank = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#dde5d5' } }).png().toBuffer();
  const tiles = [];
  const { tg, outbox } = telegram(t, r, { appLink: () => null, tile: async (z, x, y) => { tiles.push([z, x, y]); return blank; } });
  const night = T.dayStart('2026-12-01') + 23 * 3600e3;
  r.stand(1, SPOT, night, night + 20 * MIN);
  r.rules.check(night + 20 * MIN);
  await outbox.drain();
  const [first, second] = tg.of('sendPhoto');
  assert.ok(tiles.length >= 2, 'map tiles were asked for');
  assert.deepEqual([...first.photo.data.subarray(0, 2)], [0xff, 0xd8], 'a JPEG');
  const meta = await sharp(first.photo.data).metadata();
  assert.deepEqual([meta.width, meta.height], [640, 400]);
  assert.equal(typeof second.photo, 'string', 'the second chat gets Telegram\'s copy');
  assert.equal(first.extra.disable_notification, true);
  assert.equal(first.extra.reply_markup.inline_keyboard[0][1].url, 'https://tbb.example/#/xarita?v=1');
  assert.match(first.caption, /Notanish joyda turibdi: 20 daqiqa/);
});

test('when the truck leaves, every message is corrected', async (t) => {
  const r = setup();
  const { tg, outbox } = telegram(t, r);
  r.stand(1, SPOT, NOON, NOON + 46 * MIN);
  r.rules.check(NOON + 20 * MIN + 1);
  await outbox.drain();
  r.sample(1, NOON + 47 * MIN, ROAD, 'moving', 40);
  r.sample(1, NOON + 48 * MIN, ROAD, 'moving', 40);
  r.rules.check(NOON + 48 * MIN);
  await outbox.drain();
  const edits = tg.of('editText');
  assert.deepEqual(edits.map((c) => c.chat), ['-500', '7']);
  assert.deepEqual(edits.map((c) => c.messageId), tg.of('sendText').map((_, i) => 101 + i));
  assert.match(edits[0].text, /^✅ <b>Notanish joyda 47 daqiqa turdi<\/b>, 12:47 da ketdi\n🚛 <b>85 001 AAA<\/b> · Mikser · Karimov Anvar\n🕑 12:00 – 12:47\n/);
  assert.ok(edits[0].extra.reply_markup.inline_keyboard.length, 'the buttons stay');
  r.rules.check(NOON + 49 * MIN);
  await outbox.drain();
  assert.equal(tg.of('editText').length, 2, 'corrected once');
});

test('a caption escapes what people typed, and does without what is not known', () => {
  const a = { t: NOON + 20 * MIN, vehicleLabel: '85 <1>', data: { since: NOON, lat: 41.3, lng: 69.2, address: null, near: null, from: null, others: [], leftAt: null } };
  assert.equal(stopCaption(a, { type: 'auto', driver: 'A & B' }), "⚠️ <b>Notanish joyda turibdi: 20 daqiqa</b>\n🚛 <b>85 &lt;1&gt;</b> · A &amp; B\n🕑 12:00 dan beri\n📍 manzil noma'lum");
  const long = { ...a, t: NOON + 135 * MIN, data: { ...a.data, since: NOON - T.DAY } };
  assert.match(stopCaption(long, null), /26 soat 15 daqiqa<\/b>\n🚛 <b>85 &lt;1&gt;<\/b>\n🕑 30\.11 12:00 dan beri/);
});

test('📡 Jonli kuzatish: a live location under the message, moved as the truck moves, one per truck and chat', async (t) => {
  const r = setup();
  const { tg, stops } = telegram(t, r);
  r.stand(1, SPOT, NOON, NOON + 20 * MIN);
  r.rules.check(NOON + 20 * MIN);
  const id = r.alerts()[0].id;
  const press = (chat) => stops.live({ args: [String(id)], chat: { id: chat }, message: { message_id: 55 } });

  assert.match(await press(-500), /85 001 AAA: 1 soat jonli/);
  const [loc] = tg.of('sendLocation');
  assert.deepEqual([loc.chat, loc.lat, loc.lng, loc.extra.live_period], ['-500', SPOT.lat, SPOT.lng, LIVE_S]);
  assert.equal(loc.extra.reply_parameters.message_id, 55, 'it hangs under the alert, so everyone sees which truck it is');
  assert.match(await press(-500), /allaqachon/);
  assert.equal(tg.of('sendLocation').length, 1);
  assert.match(await press(7), /1 soat jonli/);
  assert.equal(tg.of('sendLocation').length, 2, 'another chat gets its own');
  assert.equal(await stops.live({ args: ['999'], chat: { id: 7 }, message: { message_id: 1 } }), 'Mashina topilmadi');

  const move = async (p, extra = {}) => { stops.onPositions([{ id: 1, ...p, status: 'moving', course: 45, ...extra }]); await new Promise((res) => { setImmediate(res); }); };
  await move(north(SPOT, 200));
  assert.equal(tg.of('editLiveLocation').length, 0, 'not more often than every 20 s');
  for (const s of stops.shares) s.at -= 21e3;
  await move(north(SPOT, 5));
  assert.equal(tg.of('editLiveLocation').length, 0, 'it hardly moved');
  await move(north(SPOT, 200));
  const edits = tg.of('editLiveLocation');
  assert.deepEqual(edits.map((c) => c.chat).sort(), ['-500', '7']);
  assert.equal(edits[0].extra.heading, 45);
  assert.equal(edits[0].lat, north(SPOT, 200).lat);

  // Kept over a restart; dropped when Telegram says the message is gone.
  assert.equal(r.h.kvGet('tg_live').length, 2);
  for (const s of stops.shares) s.at -= 21e3;
  tg.fail = new Error('Telegram editMessageLiveLocation failed: Bad Request: message to edit not found');
  await move(north(SPOT, 400));
  await new Promise((res) => { setImmediate(res); });
  assert.equal(r.h.kvGet('tg_live').length, 0);
});

test('📡 two quick presses make one live location; when Telegram says wait, it waits', async (t) => {
  const r = setup();
  const { tg, stops } = telegram(t, r);
  r.stand(1, SPOT, NOON, NOON + 20 * MIN);
  r.rules.check(NOON + 20 * MIN);
  const id = r.alerts()[0].id;
  const press = () => stops.live({ args: [String(id)], chat: { id: -500 }, message: { message_id: 55 } });
  const answers = await Promise.all([press(), press()]);
  assert.equal(tg.of('sendLocation').length, 1);
  assert.equal(answers.filter((a) => /allaqachon/.test(a)).length, 1);

  const [share] = stops.shares;
  share.at -= 21e3;
  tg.fail = Object.assign(new Error('Telegram editMessageLiveLocation failed: Too Many Requests: retry after 35'), { retryAfterMs: 35e3 });
  const move = async (m) => { stops.onPositions([{ id: 1, ...north(SPOT, m), status: 'moving', course: 45 }]); await new Promise((res) => { setImmediate(res); }); };
  await move(200);
  assert.ok(share.at > Date.now() + 30e3, 'the next try waits as long as Telegram asked');
  tg.fail = null;
  await move(400);
  assert.equal(tg.of('editLiveLocation').length, 0, 'no try in the meantime');
});

test('a message still on its way when the truck leaves is corrected too', async (t) => {
  const r = setup();
  const { tg, outbox } = telegram(t, r, { chats: ['-500'] });
  r.stand(1, SPOT, NOON, NOON + 46 * MIN);
  const send = tg.sendText;
  tg.sendText = async (...a) => { // the truck drives off while Telegram is answering
    r.sample(1, NOON + 47 * MIN, ROAD, 'moving', 40);
    r.sample(1, NOON + 48 * MIN, ROAD, 'moving', 40);
    r.rules.check(NOON + 48 * MIN);
    return send.apply(tg, a);
  };
  r.rules.check(NOON + 20 * MIN + 1);
  await outbox.drain();
  await outbox.drain();
  const [edit] = tg.of('editText');
  assert.ok(edit, 'corrected');
  assert.match(edit.text, /47 daqiqa turdi/);
});

test('buttons: pressed in a connected chat or by an admin; anyone else is told no', async () => {
  const tg = fakeTg();
  const bot = new Bot({ tg, h: null, recipients: { all: () => ['-500'] }, adminIds: ['100'], log: {} });
  const seen = [];
  bot.action('live', (c) => { seen.push(c.args); return 'ok!'; });
  bot.action('boom', () => { throw new Error('x'); });
  const press = (data, user, chat) => bot.press({ id: 'q1', data, from: { id: user }, message: { message_id: 9, chat: { id: chat } } });
  await press('live:42', 7, -500);
  await press('live:43', 100, 100);
  await press('live:44', 7, 7);
  await press('gone:1', 7, -500);
  await press('boom:1', 7, -500);
  assert.deepEqual(seen, [['42'], ['43']]);
  assert.deepEqual(tg.of('answerCallback').map((c) => c.text), ['ok!', 'ok!', 'Bu tugma faqat ulangan guruhda ishlaydi', 'Bu tugma endi ishlamaydi', "Xatolik yuz berdi, birozdan keyin qayta urinib ko'ring"]);
});

// --- fuel drains: the same message, to the same chats -----------------------------------------------

const drain = (r, t, litres, now) => r.rules.onFuel({ vehicle_id: 1, t, kind: 'drain', litres }, now);

test('a fuel drain goes to every recipient with where the truck was then, and the live location button', async (t) => {
  const r = setup();
  const { tg, outbox, stops } = telegram(t, r);
  r.places.create({ name: 'Obyekt', ...SPOT, radiusM: 150 }, { id: 1 });
  r.stand(1, SPOT, NOON - 30 * MIN, NOON + 10 * MIN);
  drain(r, NOON + 3 * MIN, 83.1, NOON + 15 * MIN);
  const [a] = r.alerts('fuel_drain');
  assert.equal(a.body, '−83 L, 2026-12-01 12:03 · Obyekt', 'the site says where too');
  assert.deepEqual([a.data.lat, a.data.lng, a.data.near, a.data.speed, a.data.quiet], [SPOT.lat, SPOT.lng, { name: 'Obyekt', m: 0 }, undefined, false]);
  await outbox.drain();
  const sent = tg.of('sendText');
  assert.deepEqual(sent.map((c) => c.chat), ['-500', '7']);
  assert.match(sent[0].text, /^🚨 <b>Yoqilg'i to'kildi: 83 L<\/b>\n🚛 <b>85 001 AAA<\/b> · Mikser · Karimov Anvar\n🕑 (01\.12 )?12:03 da\n📍 Obyekt$/);
  assert.deepEqual(sent[0].extra.reply_markup.inline_keyboard, [
    [{ text: '📡 Jonli kuzatish', callback_data: `live:${a.id}` }, { text: '🗺 Xaritada', url: 'https://t.me/test_bot?startapp=v1' }],
  ], 'nothing to name here');
  assert.equal(sent[0].extra.disable_notification, undefined, 'daytime: with sound');
  assert.match(await stops.live({ args: [String(a.id)], chat: { id: -500 }, message: { message_id: 101 } }), /85 001 AAA: 1 soat jonli/);
  await outbox.drain();
  assert.equal(tg.of('sendText').length, 2, 'sent once');
});

test('a drain read again with more litres: the alert and every message say the new amount, once', async (t) => {
  const r = setup();
  const { tg, outbox } = telegram(t, r);
  r.stand(1, SPOT, NOON - 30 * MIN, NOON + 10 * MIN);
  drain(r, NOON, 83.1, NOON + 10 * MIN);
  await outbox.drain();
  const grow = async (litres) => { r.rules.onFuelUpdate({ vehicle_id: 1, t: NOON, kind: 'drain', litres }); await outbox.drain(); };
  await grow(106.12);
  const [a] = r.alerts('fuel_drain');
  assert.match(a.body, /^−106 L, 2026-12-01 12:00/);
  assert.equal(a.data.litres, 106.12);
  assert.equal(a.data.lat, SPOT.lat, 'the place is kept');
  const edits = tg.of('editText');
  assert.deepEqual(edits.map((c) => [c.chat, c.messageId]), [['-500', 101], ['7', 102]]);
  assert.match(edits[0].text, /^🚨 <b>Yoqilg'i to'kildi: 106 L<\/b>\n/);
  assert.equal(edits[0].extra.reply_markup.inline_keyboard[0][0].text, '📡 Jonli kuzatish', 'the buttons stay');
  await grow(106.12);
  assert.equal(tg.of('editText').length, 2, 'corrected once');
  r.rules.onFuelUpdate({ vehicle_id: 9, t: NOON, kind: 'drain', litres: 5 }); // no such alert: nothing happens
  r.rules.onFuelUpdate({ vehicle_id: 1, t: NOON, kind: 'refuel', litres: 5 });
  await outbox.drain();
  assert.equal(tg.calls.length, 4);
});

test('a drain that grows while its message is on the way is corrected right after', async (t) => {
  const r = setup();
  const { tg, outbox } = telegram(t, r);
  r.stand(1, SPOT, NOON - 30 * MIN, NOON + 10 * MIN);
  const send = tg.sendText;
  tg.sendText = async (...args) => { r.rules.onFuelUpdate({ vehicle_id: 1, t: NOON, kind: 'drain', litres: 120 }); tg.sendText = send; return send.apply(tg, args); };
  drain(r, NOON, 83.1, NOON + 10 * MIN);
  await outbox.drain();
  await outbox.drain();
  assert.match(tg.of('sendText')[0].text, /83 L/);
  const edits = tg.of('editText');
  assert.ok(edits.some((c) => c.chat === '-500' && /120 L/.test(c.text)), 'the first chat, whose message was not stored yet');
});

test('a drain on the road at night: its address, the speed, without sound', async (t) => {
  const r = setup();
  const { tg, outbox } = telegram(t, r);
  const night = T.dayStart('2026-12-01') + 23 * 3600e3;
  r.sample(1, night, ROAD, 'moving', 41);
  drain(r, night + MIN, 9.6, night + 15 * MIN);
  await outbox.drain();
  const [first] = tg.of('sendText');
  const near = r.places.nearest(ROAD.lat, ROAD.lng);
  assert.ok(near.m > 0);
  assert.match(first.text, new RegExp(`\\n📍 12 Bog' ko'chasi \\(eng yaqin joy: ${config.yard.name}, [\\d,]+ km\\)\\n🛣 Harakatda edi: 41 km/soat$`));
  assert.equal(first.extra.disable_notification, true);
});

test('a drain with no stored position near its time still goes, said plainly; an old one found late does not', async (t) => {
  const r = setup();
  const { tg, outbox } = telegram(t, r);
  r.sample(1, NOON - 40 * MIN, SPOT); // too long before
  drain(r, NOON, 20, NOON + 10 * MIN);
  drain(r, NOON - 3 * T.DAY, 50, NOON + 10 * MIN);
  assert.equal(r.alerts('fuel_drain').length, 2, 'both on the site');
  await outbox.drain();
  const sent = tg.of('sendText');
  assert.equal(sent.length, 2, 'the recent one only, to both chats');
  assert.match(sent[0].text, /20 L<\/b>[^]*\n📍 joyi noma'lum$/);
  assert.equal(tg.of('sendPhoto').length, 0);
  assert.equal(drainCaption({ t: NOON, vehicleLabel: 'X', data: { litres: 5 } }, null, NOON), "🚨 <b>Yoqilg'i to'kildi: 5 L</b>\n🚛 <b>X</b>\n🕑 12:00 da\n📍 joyi noma'lum");
});

test('a drain\'s picture: where the truck was, the hour before it', { skip: !trackmap.available() }, async (t) => {
  const r = setup();
  const sharp = require('sharp');
  const blank = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#dde5d5' } }).png().toBuffer();
  const { tg, outbox } = telegram(t, r, { tile: async () => blank });
  const drawn = [];
  const render = trackmap.render;
  trackmap.render = (what, o) => { drawn.push(what); return render(what, o); };
  t.after(() => { trackmap.render = render; });
  r.sample(1, NOON - 2 * 3600e3, north(ROAD, 900), 'moving', 40); // before the hour: not drawn
  r.stand(1, SPOT, NOON - 20 * MIN, NOON + 10 * MIN);
  drain(r, NOON, 40, NOON + 15 * MIN);
  await outbox.drain();
  const [first, second] = tg.of('sendPhoto');
  assert.deepEqual([...first.photo.data.subarray(0, 2)], [0xff, 0xd8], 'a JPEG');
  assert.equal(typeof second.photo, 'string', 'uploaded once');
  assert.match(first.caption, /Yoqilg'i to'kildi: 40 L/);
  assert.equal(drawn.length, 1);
  assert.deepEqual(drawn[0].stop, { ...SPOT, label: '85 001 AAA' });
  assert.equal(drawn[0].from, null);
  assert.equal(drawn[0].track.length, 1 + 11 + 1, 'from the road a minute before it stood, to the drain');
});

// --- the picture -------------------------------------------------------------------------------------

test('the picture is framed around the whole way: close for a short one, zoomed out for a long one', () => {
  const short = trackmap.frame([SPOT, north(SPOT, 300)]);
  assert.equal(short.z, 15, 'no closer than a couple of kilometres across');
  const long = trackmap.frame([SPOT, north(SPOT, 20000)]);
  assert.ok(long.z <= 11, `zoom ${long.z}`);
  for (const p of [SPOT, north(SPOT, 20000)]) {
    const [x, y] = trackmap.project(p.lat, p.lng, long.z);
    assert.ok(x - long.x0 >= 40 && x - long.x0 <= long.width - 40 && y - long.y0 >= 40 && y - long.y0 <= long.height - 40, 'both ends inside, with room');
  }
});

test('the picture names the places in view and never breaks on a name', () => {
  const f = trackmap.frame([SPOT, north(SPOT, 800)]);
  const svg = trackmap.overlay({
    track: [north(SPOT, 800), north(SPOT, 400), SPOT], stop: { ...SPOT, label: '85 001 AAA' }, from: north(SPOT, 800),
    places: [{ name: 'A & <B>', ...north(SPOT, 800), radiusM: 150, yard: false }, { name: 'Uzoqda', lat: 42, lng: 70, radiusM: 150, yard: true }],
  }, f).toString();
  assert.match(svg, /A &amp; &lt;B&gt;/);
  assert.doesNotMatch(svg, /Uzoqda/, 'a place outside the picture is not drawn');
  assert.match(svg, /85 001 AAA/);
  assert.match(svg, /<polyline/);
  assert.match(svg, /© OpenStreetMap/);
});

test('no map tiles: no picture, said plainly', { skip: !trackmap.available() }, async () => {
  await assert.rejects(trackmap.render({ track: [ROAD, SPOT], stop: SPOT }, { tile: async () => { throw new Error('offline'); } }), /no map tiles/);
});
