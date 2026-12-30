'use strict';
// Telegram against a local fake of the Bot API: alerts with photos to each recipient, retries and give-ups, moved
// groups, commands and who may use them, scheduled reports, and the gate's stages leading to an alert.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { open, helpers } = require('../src/db');
const bus = require('../src/bus');
const T = require('../src/time');
const { Gate } = require('../src/gate');
const { Tracker } = require('../src/cameras/tracker');
const plates = require('../src/cameras/plates');
const { Outbox, MAX_ATTEMPTS } = require('../src/notify/outbox');
const { Rules } = require('../src/rules');
const { TelegramClient, TelegramError, multipart, splitText } = require('../src/telegram/client');
const { Telegram } = require('../src/telegram');
const { gateCaption, duration } = require('../src/telegram/format');

/** A fake Bot API. `script(method, fields)` may answer differently; everything is recorded. */
function fakeTelegram(t) {
  const calls = [];
  const state = { script: null, nextFile: 1 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const method = req.url.split('/').pop();
      const body = Buffer.concat(chunks);
      const raw = body.toString('latin1');
      const fields = {};
      if (/multipart/.test(req.headers['content-type'])) {
        for (const m of raw.matchAll(/name="(\w+)"\r\n\r\n([\s\S]*?)\r\n--/g)) fields[m[1]] = Buffer.from(m[2], 'latin1').toString('utf8');
      } else Object.assign(fields, Object.fromEntries(new URLSearchParams(raw)));
      const files = [...raw.matchAll(/name="(\w+)"; filename="([^"]+)"/g)].map((m) => m[2]);
      calls.push({ method, fields, files, path: req.url, bytes: body.length });
      const custom = state.script?.(method, fields);
      if (custom) return res.end(JSON.stringify(custom));
      let result = true;
      if (method === 'getMe') result = { id: 1, username: 'test_bot' };
      if (method === 'getUpdates') return setTimeout(() => res.end(JSON.stringify({ ok: true, result: [] })), 20);
      if (method === 'sendMessage') result = { message_id: 1 };
      if (method === 'sendPhoto') result = { message_id: 2, photo: [{ file_id: 'small' }, { file_id: `F${state.nextFile++}` }] };
      if (method === 'sendLocation') result = { message_id: 3 };
      if (method === 'sendMediaGroup') result = JSON.parse(fields.media).map(() => ({ photo: [{ file_id: 'small' }, { file_id: `F${state.nextFile++}` }] }));
      if (method === 'getChat') result = { id: fields.chat_id, type: 'private', first_name: 'Ali' };
      res.end(JSON.stringify({ ok: true, result }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    t.after(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
    resolve({ url: `http://127.0.0.1:${server.address().port}`, calls, state, sent: (m) => calls.filter((c) => c.method === m) });
  }));
}

const NOLOG = {};

function rig(t, api, { chatIds = [], adminIds = ['100'], allVehicles = true, gps = null, reportTimes = ['22:00'], reportTo = 'groups', miniApp = false, places = null, analytics = { rollup: async () => {} }, tile = async () => { throw new Error('no tiles in tests'); } } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-'));
  const db = open(':memory:');
  const h = helpers(db);
  h.run('INSERT INTO vehicles (id, name, updated_at) VALUES (1, ?, ?)', '85 450 KBA', Date.now());
  h.run('INSERT INTO vehicles (id, name, plate, updated_at) VALUES (2, ?, ?, ?)', '85 519 EBA', '10964DDA', Date.now());
  const config = {
    dataDir,
    yard: { lat: 41.2655, lng: 69.3418, radiusM: 150 },
    gps: { offlineMinutes: 30 },
    nvr: { cameras: [
      { channel: 4, name: 'ANPR-1', direction: 'in', contextChannel: 5, contextName: "Yo'l-2", topView: { from: -2, to: 2, expect: 0 } },
      { channel: 3, name: 'ANPR-2', direction: 'out', contextChannel: 6, contextName: "Yo'l-1", topView: { from: -2, to: 2, expect: 0 } },
    ], resolveAfterSec: 90, exitConfirmMin: 5, matchBeforeSec: 45, matchAfterSec: 90, pollSeconds: 60, catchupHours: 6, backfillDays: 0, keepPhotosDays: 0, topViewWorkers: 2 },
    telegram: { token: 'TESTTOKEN', apiBase: api.url, chatIds, adminIds, allVehicles, reportTimes, reportTo, miniApp },
    publicOrigin: 'https://tbb.example',
  };
  const cap = Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]);
  const topView = { calls: 0, result: { jpeg: Buffer.from([0xff, 0xd8, 2, 0xff, 0xd9]), share: 0.3, t: 1, frames: 4, passes: 1 }, async ready() { return this.isReady !== false; }, async grab(cam) { this.calls++; this.cam = cam; if (this.error) throw this.error; return this.result; }, stop() {} };
  const nvr = { snapshots: 0, captureImage: async () => cap, async snapshot() { this.snapshots++; return cap; } };
  const poller = { live: new Map(), openVisit: new Map() };
  let gate;
  const tracker = new Tracker(db, { fleetPlates: () => gate.fleetPlates() });
  gate = new Gate({ h, nvr, poller, config, tracker, plates, topView, log: NOLOG });
  const outbox = new Outbox({ h, log: NOLOG });
  const health = { addCheck() {}, summary: () => ({ problems: [] }) };
  const telegram = new Telegram({ h, config, gate, gps, poller, analytics, places, health, outbox, tile, log: NOLOG });
  for (const [k, fn] of Object.entries(telegram.listeners)) bus.on(k, fn);
  t.after(() => {
    for (const [k, fn] of Object.entries(telegram.listeners)) bus.off(k, fn);
    telegram.tg.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  let n = 0;
  const capture = async (channel, time, plate) => {
    n++;
    const c = { channel, time, plate, name: `ch0${channel}_${n}_${plate || 'UNKNOWN'}`, uriPath: '/x' };
    const d = tracker.process(c, config.nvr.cameras.find((x) => x.channel === channel));
    if (d?.emit) await gate.onDecision(d, 'live');
    return h.get('SELECT * FROM gate_events WHERE capture_name = ?', c.name);
  };
  const settle = async (now = Date.now()) => {
    gate.resolvePending(now);
    gate.pumpTopViews(now);
    await Promise.all(gate.topRunning.values());
    gate.finalize(now);
  };
  return { h, gate, config, outbox, telegram, topView, nvr, tracker, poller, capture, settle, dataDir };
}

test('client: multipart body holds the fields and the file', () => {
  const m = multipart({ chat_id: '5', caption: 'salom' }, { p0: { filename: "Yo'l-2.jpg", data: Buffer.from('JPEG') } });
  const s = m.body.toString();
  assert.match(m.contentType, /^multipart\/form-data; boundary=/);
  assert.match(s, /name="chat_id"\r\n\r\n5\r\n/);
  assert.match(s, /name="p0"; filename="Yo_l-2\.jpg"\r\nContent-Type: image\/jpeg\r\n\r\nJPEG\r\n/);
});

test('client: the token never appears in an error', async (t) => {
  const c = new TelegramClient({ token: 'SECRET123', apiBase: 'http://127.0.0.1:9', retries: 1, log: NOLOG });
  t.after(() => c.close());
  await assert.rejects(c.getMe(), (e) => { assert.ok(!e.message.includes('SECRET123'), e.message); return e instanceof TelegramError; });
});

test('client: an address that fails to connect goes last, the one that worked first', async (t) => {
  const c = new TelegramClient({ token: 'x', apiBase: 'https://api.telegram.org', log: NOLOG });
  t.after(() => c.close());
  const lookup = (opts = {}) => new Promise((resolve) => c._lookup('nonexistent.invalid', opts, (err, a, f) => resolve(opts.all ? a : [a, f])));
  const [first, family] = await lookup();
  assert.equal(family, 4);
  c.badIps.set(first, Date.now());
  const [second] = await lookup();
  assert.notEqual(second, first);
  c.badIps.set(second, Date.now() + 1);
  const [third] = await lookup();
  assert.ok(![first, second].includes(third));
  c.goodIp = '149.154.167.99';
  c.badIps.clear();
  assert.equal((await lookup())[0], '149.154.167.99');
  assert.deepEqual(await lookup({ all: true }), [{ address: '149.154.167.99', family: 4 }]);
});

test('client: errors are classified from what Telegram says', async (t) => {
  const api = await fakeTelegram(t);
  const c = new TelegramClient({ token: 'x', apiBase: api.url, retries: 1, log: NOLOG });
  t.after(() => c.close());
  const answers = {
    blocked: { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' },
    gone: { ok: false, error_code: 400, description: 'Bad Request: chat not found' },
    moved: { ok: false, error_code: 400, description: 'group upgraded', parameters: { migrate_to_chat_id: -100777 } },
    conflict: { ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' },
    busy: { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 7 } },
  };
  for (const [k, a] of Object.entries(answers)) {
    api.state.script = () => a;
    const e = await c.sendText('x', 1).catch((x) => x);
    if (k === 'blocked' || k === 'gone') assert.equal(e.permanent, true, k);
    if (k === 'moved') assert.equal(e.moveTo, '-100777');
    if (k === 'conflict') assert.equal(e.conflict, true);
    if (k === 'busy') assert.equal(e.retryAfterMs, 7000);
  }
});

test('an entry: photo of the capture and the top view, one album for each recipient, uploaded once', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { chatIds: ['-1001', '555'] });
  const ev = await r.capture(4, Date.now() - 20e3, '85450KBA');
  assert.equal(ev.top_view, 'pending');
  await r.settle();
  assert.equal(r.topView.calls, 1);
  const shown = r.gate.get(ev.id);
  assert.equal(shown.photos.length, 2);
  assert.equal(shown.photos[1].name, "Yo'l-2");
  assert.match(shown.photos[1].url, /\?v=top$/, 'the browser must not keep the old snapshot');

  // Not out yet: GPS has its first look at +90 s.
  assert.equal(r.h.get('SELECT COUNT(*) n FROM outbox').n, 0);
  await r.settle(ev.t + 110e3);
  assert.equal(r.h.get('SELECT COUNT(*) n FROM outbox').n, 2);
  await r.outbox.drain();
  const albums = api.sent('sendMediaGroup');
  assert.equal(albums.length, 2);
  assert.equal(albums[0].files.length, 2, 'first recipient: uploaded');
  assert.equal(albums[1].files.length, 0, 'second recipient: Telegram\'s copies');
  const media = JSON.parse(albums[0].fields.media);
  assert.match(media[0].caption, /KIRDI/);
  assert.match(media[0].caption, /85 450 KBA/);
  assert.deepEqual(JSON.parse(albums[1].fields.media).map((m) => m.media), ['F1', 'F2']);
  assert.equal(media[0].caption, JSON.parse(albums[1].fields.media)[0].caption);
  assert.equal(r.outbox.counts('telegram').sent, 2);
});

test('an alert waits for its top view, and goes without it when none can be had', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { chatIds: ['555'] });
  const t0 = Date.now() - 200e3;
  const ev = await r.capture(4, t0, '85450KBA');
  r.topView.isReady = false; // not playable yet
  await r.settle();
  assert.equal(r.gate.get(ev.id).topView, 'pending');
  assert.equal(r.h.get('SELECT COUNT(*) n FROM outbox').n, 0, 'waits');
  r.topView.isReady = true;
  r.topView.result = { jpeg: null, frames: 18, passes: 0 };
  r.gate.topNext.clear();
  await r.settle();
  assert.equal(r.gate.get(ev.id).topView, 'none');
  await r.outbox.drain();
  assert.equal(api.sent('sendMediaGroup').length + api.sent('sendPhoto').length, 1);
});

test('a pass read from behind gets the top view of the way it went', async (t) => {
  // 18 Nov 2026: 10861HDA went into the yard, read from behind on ANPR-2 (ch3) about 15 s after it passed ANPR-1.
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  const [in1, out2] = r.config.nvr.cameras;
  const c = { channel: 3, time: Date.now() - 60e3, plate: '85450KBA', name: 'own_3_1' };
  const d = r.tracker.process(c, { ...out2, direction: 'in' });
  await r.gate.onDecision(d, 'live');
  const ev = r.h.get('SELECT * FROM gate_events WHERE capture_name = ?', c.name);
  assert.equal(ev.direction, 'in');
  await r.settle();
  assert.equal(r.topView.cam.contextChannel, in1.contextChannel, "the entry lane's overview, Yo'l-2");
  assert.equal(r.topView.cam.topView.from, in1.topView.from - 16, 'looks further back');
  assert.ok(r.topView.cam.topView.expect < in1.topView.expect);
  assert.equal(r.gate.get(ev.id).photos.at(-1).name, "Yo'l-2");
  assert.equal(r.gate.overviewFor(4, 'in'), in1, 'a pass read from the front: its own camera, unchanged');
});

test('top view from the live frames: no waiting for the recording', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  const ev = await r.capture(4, Date.now() - 60e3, '85450KBA');
  r.topView.isReady = false; // the NVR doesn't record the overview camera (17 Nov 2026)
  r.topView.covers = () => true;
  await r.settle();
  assert.equal(r.gate.get(ev.id).topView, 'done');
});

test('a pass that reaches the app late gets no live snapshot: it would show an empty lane', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  r.topView.result = { jpeg: null, frames: 18, passes: 0 };
  const late = await r.capture(4, Date.now() - 45e3, '85450KBA'); // our reader's 45 s hold
  assert.equal(r.nvr.snapshots, 0);
  await r.settle();
  assert.deepEqual(r.gate.get(late.id).photos.map((p) => p.name), ['ANPR-1']);
  await r.capture(3, Date.now() - 2e3, '10964DDA');
  assert.equal(r.nvr.snapshots, 1, 'a fresh one still gets it');
});

test('top view: a failure is tried again; a third failure lets the alert go', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { chatIds: ['555'] });
  const ev = await r.capture(4, Date.now() - 200e3, '85450KBA');
  r.topView.error = new Error('ffmpeg exit 1');
  for (let i = 1; i <= 3; i++) {
    r.gate.topNext.clear();
    await r.settle();
    assert.equal(r.topView.calls, i);
  }
  const row = r.h.get('SELECT top_view, top_view_note, alert_state FROM gate_events WHERE id = ?', ev.id);
  assert.equal(row.top_view, 'failed');
  assert.equal(row.alert_state, 'done');
  assert.match(row.top_view_note, /ffmpeg/);
});

test('a slow capture download can\'t overwrite a top view that finished first', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  const ev = await r.capture(4, Date.now() - 200e3, '85450KBA');
  r.gate.pumpTopViews();
  await Promise.all(r.gate.topRunning.values());
  assert.equal(r.gate.get(ev.id).topView, 'done');
  // The download that started at the capture ends now.
  await r.gate.fetchPhotos(ev.id, { capture: { channel: 4, time: Date.now() - 30e3, uriPath: '/x' }, camera: { name: 'ANPR-1', contextChannel: 5, contextName: "Yo'l-2" } });
  const photos = r.gate.get(ev.id).photos;
  assert.deepEqual(photos.map((p) => p.name), ['ANPR-1', "Yo'l-2"]);
  assert.match(photos[1].url, /\?v=top$/);
});

test('a vetoed maneuver: no top view read, no alert', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { chatIds: ['555'] });
  const t0 = Date.now() - 6 * 60e3;
  r.poller.live.set(1, { id: 1, status: 'stopped', inYard: true, recordTime: t0 + 5 * 60e3 });
  const ev = await r.capture(3, t0, '85450KBA');
  r.gate.resolvePending();
  assert.equal(r.gate.get(ev.id).status, 'vetoed');
  await r.settle();
  assert.equal(r.topView.calls, 0);
  assert.equal(r.h.get('SELECT COUNT(*) n FROM outbox').n, 0);
  assert.equal(r.h.get('SELECT alert_state s FROM gate_events WHERE id = ?', ev.id).s, 'skipped');
});

test('an exit still inside the circle after moving is not a maneuver: alerted, counted', async (t) => {
  // 5 Nov 2026: seven real exits were vetoed because the trucks stood in the yard circle after the exit camera.
  const api = await fakeTelegram(t);
  const r = rig(t, api, { chatIds: ['555'] });
  const t0 = Date.now() - 6 * 60e3;
  r.poller.live.set(1, { id: 1, status: 'stopped', inYard: true, recordTime: t0 + 5 * 60e3 });
  const ins = r.h.db.prepare('INSERT INTO positions (vehicle_id, t, lat, lng, speed, status) VALUES (1, ?, ?, 69.3418, 5, ?)');
  ins.run(t0 - 60e3, 41.2655, 'moving');
  ins.run(t0, 41.2660, 'moving'); // 55 m
  ins.run(t0 + 60e3, 41.2662, 'stopped');
  const ev = await r.capture(3, t0, '85450KBA');
  r.gate.resolvePending();
  assert.equal(r.gate.get(ev.id).status, 'unconfirmed');
});

test('an exit that left the circle within the 5 minutes is confirmed, however late the tracker reported', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  const t0 = Date.now() - 6 * 60e3;
  r.poller.live.set(1, { id: 1, status: 'stopped', inYard: true, recordTime: t0 + 5 * 60e3 });
  r.h.run('INSERT INTO yard_visits (vehicle_id, enter_t, exit_t) VALUES (1, ?, ?)', t0 - 3600e3, t0 + 290e3);
  const ev = await r.capture(3, t0, '85450KBA');
  r.gate.resolvePending();
  assert.equal(r.gate.get(ev.id).status, 'confirmed');
});

test('outbox: a failure doesn\'t stop the others; retried with back-off; a blocked user is given up on and admins are told', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { chatIds: ['-1001', '555'] });
  api.state.script = (m, f) => (m === 'sendMediaGroup' && f.chat_id === '555' ? { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' } : null);
  const ev = await r.capture(4, Date.now() - 200e3, '85450KBA');
  await r.settle();
  await r.outbox.drain();
  const rows = r.h.all('SELECT target, status, last_error FROM outbox WHERE ref = ? ORDER BY id', ev.id);
  assert.deepEqual(rows.map((x) => x.status), ['sent', 'failed']);
  const told = r.h.get("SELECT target, payload FROM outbox WHERE kind = 'text'");
  assert.equal(told.target, '100');
  assert.match(told.payload, /555/);
});

test('outbox: temporary failures back off, then succeed; attempts are bounded', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  let down = true;
  const gaveUp = [];
  r.outbox.register('telegram', async () => { if (down) throw new Error('network'); });
  r.outbox.register('sms', async () => { throw Object.assign(new Error('blocked'), { permanent: true }); }, { onGiveUp: (row) => { gaveUp.push(row.target); } });
  r.outbox.enqueue({ channel: 'sms', target: '+998', kind: 'text' });
  const id = r.outbox.enqueue({ channel: 'telegram', target: '5', kind: 'text', payload: { text: 'x' } });
  await r.outbox.drain();
  let row = r.h.get('SELECT * FROM outbox WHERE id = ?', id);
  assert.equal(row.status, 'pending');
  assert.equal(row.attempts, 1);
  assert.ok(row.next_attempt > Date.now() + 25e3, 'waits about 30 s');
  await r.outbox.drain();
  assert.equal(r.h.get('SELECT attempts a FROM outbox WHERE id = ?', id).a, 1, 'not retried before its time');
  down = false;
  await r.outbox.drain(row.next_attempt + 1);
  row = r.h.get('SELECT * FROM outbox WHERE id = ?', id);
  assert.equal(row.status, 'sent');
  assert.deepEqual(gaveUp, ['+998'], 'a second channel works alongside, with its own handler');
  assert.equal(r.outbox.backoffMs(100), 600e3, 'capped at 10 min');
  assert.ok(MAX_ATTEMPTS > 10);
  // dedupe: the same thing isn't queued twice
  assert.ok(r.outbox.enqueue({ channel: 'telegram', target: '6', kind: 'text', payload: {}, dedupe: 'a' }));
  assert.equal(r.outbox.enqueue({ channel: 'telegram', target: '6', kind: 'text', payload: {}, dedupe: 'a' }), null);
});

test('a group that became a supergroup is followed, and the alert resent there', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  r.telegram.recipients.add('-1001', 'group', 'TBB');
  api.state.script = (m, f) => (m === 'sendMediaGroup' && f.chat_id === '-1001' ? { ok: false, error_code: 400, description: 'upgraded', parameters: { migrate_to_chat_id: -100999 } } : null);
  await r.capture(4, Date.now() - 200e3, '85450KBA');
  await r.settle();
  await r.outbox.drain();
  await r.outbox.drain();
  assert.deepEqual(r.telegram.recipients.all(), ['-100999']);
  assert.equal(r.outbox.counts('telegram').sent, 1);
  assert.equal(api.sent('sendMediaGroup').at(-1).fields.chat_id, '-100999');
});

test('vehicles outside GPS: marked, or left out with TELEGRAM_ALL_VEHICLES=0', async (t) => {
  const api = await fakeTelegram(t);
  const on = rig(t, api, { chatIds: ['5'] });
  await on.capture(4, Date.now() - 200e3, '01A123BC');
  await on.settle();
  await on.outbox.drain();
  assert.match(JSON.parse(api.sent('sendMediaGroup')[0].fields.media)[0].caption, /GPS ro'yxatida yo'q/);
  const off = rig(t, api, { chatIds: ['5'], allVehicles: false });
  await off.capture(4, Date.now() - 200e3, '01A123BC');
  await off.settle();
  assert.equal(off.h.get('SELECT COUNT(*) n FROM outbox').n, 0);
});

test('an event older than the catch-up limit is not alerted', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { chatIds: ['5'] });
  const ev = await r.capture(4, Date.now() - 7 * 3600e3, '01A123BC');
  await r.settle();
  assert.equal(r.h.get('SELECT alert_state s FROM gate_events WHERE id = ?', ev.id).s, 'skipped');
});

test('a caption reads like the old bot\'s', () => {
  const t0 = Date.parse('2026-10-12T13:10:09+05:00');
  const ev = { t: t0, direction: 'out', plate: '10870HDA', plateRaw: '10870HDA', plateValid: true, vehicleId: 3, vehicleLabel: '10 870 HDA', gpsName: '№33', staySeconds: 960, gap: false, identifiedBy: 'alias' };
  const g = { state: "✅ GPS: 13:10:04 da hovlidan yo'lga chiqdi", todayKm: 9.4, odometer: 19079 };
  assert.equal(gateCaption(ev, g), ['🔴 <b>CHIQDI</b>', "🔢 <b>10 870 HDA</b>  <i>(GPS'da: №33)</i>", '🕒 12.10.2026 13:10:09', '⏱ Ichkarida: 16 daqiqa',
    "✅ GPS: 13:10:04 da hovlidan yo'lga chiqdi", '📊 Bugun: 9.4 km', '🧭 Probeg: 19 079 km'].join('\n'));
  const entry = { t: t0, direction: 'in', plate: '85159YAA', plateRaw: '85159YAA', plateValid: true, vehicleId: 1, vehicleLabel: '85 159 YAA', gpsName: '85 159 YAA', staySeconds: null, gap: false };
  const trip = { state: '📡 GPS: harakatda', tripStart: t0 - 8100e3, tripKm: 18.94, tripFuel: 11.6, fuelEvents: [{ kind: 'refuel', litres: 102, t: t0 - 3600e3 }, { kind: 'drain', litres: 30, t: t0 - 1800e3 }], fuelLevel: 79, todayKm: 57.8, todayFuel: 35.1, odometer: 103433 };
  const text = gateCaption(entry, trip, { delayMs: 3600e3 });
  assert.match(text, /🛣 Reys: 18\.9 km, 2 soat 15 daqiqa, 11\.6 L sarflandi \(10:55 da chiqqan\)/);
  assert.match(text, /⛽ Quyildi: \+102 L \(12:10\)/);
  assert.match(text, /🚨 To'kildi: −30 L \(12:40\)/);
  assert.match(text, /⛽ Bakda: 79 L/);
  assert.match(text, /⏳ <i>Kechikkan xabar: 1 soat 0 daqiqa oldin<\/i>/);
  assert.equal(duration(59), '0 daqiqa');
  const unread = gateCaption({ t: t0, direction: 'out', plate: null, plateValid: false, vehicleId: 3, vehicleLabel: '№33', identifiedBy: 'gps', gap: true }, { state: 'x', yardSince: t0 - 600e3 });
  assert.match(unread, /🚛 <b>№33<\/b>  <i>\(raqam o'qilmadi, GPS bo'yicha aniqlandi\)<\/i>/);
  assert.match(unread, /⏱ Hududda: 10 daqiqa \(13:00 dan, GPS\)/);
  assert.ok(!/Kirishi qayd/.test(unread), 'GPS knows when it arrived');
  assert.match(gateCaption({ t: t0, direction: 'in', plate: null, plateValid: false, vehicleId: null, gap: false }, null), /🚛 Raqamsiz mashina\n🚫 <b>GPS bo'yicha aniqlanmadi<\/b>/);
  assert.match(gateCaption({ t: t0, direction: 'in', plate: 'A<B', plateRaw: 'A<B', plateValid: false, vehicleId: null, gap: false }, null), /A&lt;B/, 'HTML is escaped');
});

test('a truck standing where nothing is named: the message with its buttons, the live location, the correction when it leaves', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { chatIds: ['-500'], miniApp: true, places: { list: () => [] } });
  r.telegram.bot.me = { username: 'test_bot' };
  r.telegram.stops.start();
  t.after(() => r.telegram.stops.stop());
  const now = Date.now(), since = now - 25 * 60e3;
  const data = { lat: 41.31, lng: 69.28, since, address: '9 Bog\' ko\'chasi, Ташкент, Узбекистан', near: { name: 'Obyekt', m: 620 }, from: null, others: [], quiet: true, leftAt: null };
  const id = Number(r.h.run("INSERT INTO alerts (key, type, severity, vehicle_id, t, title, body, data) VALUES ('k1', 'unknown_stop', 'warning', 1, ?, 'x', '', ?)", now, JSON.stringify(data)).lastInsertRowid);
  bus.emit('alert', { id, type: 'unknown_stop', vehicleId: 1, t: now, data });
  await r.outbox.drain();

  const [msg] = api.sent('sendMessage');
  assert.equal(msg.fields.chat_id, '-500');
  assert.match(msg.fields.text, /^⚠️ <b>Notanish joyda turibdi: 25 daqiqa<\/b>\n🚛 <b>85 450 KBA<\/b>\n/);
  assert.match(msg.fields.text, /📍 9 Bog' ko'chasi \(eng yaqin joy: Obyekt, 620 m\)$/);
  assert.equal(msg.fields.disable_notification, 'true', 'a night message makes no sound');
  assert.deepEqual(JSON.parse(msg.fields.reply_markup).inline_keyboard, [
    [{ text: '📡 Jonli kuzatish', callback_data: `live:${id}` }, { text: '🗺 Xaritada', url: 'https://t.me/test_bot?startapp=v1' }],
    [{ text: '📍 Joyni nomlash', url: `https://tbb.example/#/joylar?lat=41.310000&lng=69.280000&alert=${id}` }],
  ]);

  // Someone in the group presses the live button.
  r.poller.live.set(1, { id: 1, lat: 41.3101, lng: 69.2802, status: 'stopped', course: 0 });
  await r.telegram.bot.press({ id: 'cq1', data: `live:${id}`, from: { id: 7 }, message: { message_id: 1, chat: { id: -500 } } });
  const [loc] = api.sent('sendLocation');
  assert.deepEqual([loc.fields.chat_id, loc.fields.latitude, loc.fields.longitude, loc.fields.live_period], ['-500', '41.3101', '69.2802', '3600']);
  assert.equal(JSON.parse(loc.fields.reply_parameters).message_id, 1);
  assert.match(api.sent('answerCallbackQuery')[0].fields.text, /85 450 KBA: 1 soat jonli/);
  // Someone outside the connected chats presses it: told no, nothing sent.
  await r.telegram.bot.press({ id: 'cq2', data: `live:${id}`, from: { id: 8 }, message: { message_id: 1, chat: { id: -600 } } });
  assert.equal(api.sent('sendLocation').length, 1);

  // The truck leaves: the message is corrected in place.
  const left = { ...data, leftAt: now + 5 * 60e3 };
  r.h.run('UPDATE alerts SET data = ? WHERE id = ?', JSON.stringify(left), id);
  bus.emit('unknown_stop:left', { id, type: 'unknown_stop', vehicleId: 1, t: now, data: left });
  await r.outbox.drain();
  const [edit] = api.sent('editMessageText');
  assert.deepEqual([edit.fields.chat_id, edit.fields.message_id], ['-500', '1']);
  assert.match(edit.fields.text, /^✅ <b>Notanish joyda 30 daqiqa turdi<\/b>, \d\d:\d\d da ketdi/);
  assert.ok(JSON.parse(edit.fields.reply_markup).inline_keyboard.length);
});

test('the bot asks Telegram for button presses too, and a press reaches its action', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { chatIds: ['-500'] });
  const pressed = [];
  r.telegram.bot.action('probe', (c) => { pressed.push(c.args); return 'ok'; });
  let given = false;
  api.state.script = (method) => {
    if (method !== 'getUpdates' || given) return null;
    given = true;
    return { ok: true, result: [{ update_id: 5, callback_query: { id: 'cq', data: 'probe:9', from: { id: 7 }, message: { message_id: 4, chat: { id: -500 } } } }] };
  };
  r.telegram.bot.start();
  t.after(() => r.telegram.bot.stop());
  for (let i = 0; i < 100 && !api.sent('answerCallbackQuery').length; i++) await new Promise((res) => { setTimeout(res, 20); });
  assert.deepEqual(pressed, [['9']]);
  assert.equal(api.sent('answerCallbackQuery')[0].fields.text, 'ok');
  assert.deepEqual(JSON.parse(api.sent('getUpdates')[0].fields.allowed_updates), ['message', 'my_chat_member', 'callback_query']);
});

test('commands: who may do what', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  r.telegram.recipients.add('-500', 'group', 'TBB');
  const bot = r.telegram.bot;
  bot.me = { username: 'test_bot' };
  const reply = (chat) => api.sent('sendMessage').filter((c) => c.fields.chat_id === String(chat)).at(-1)?.fields.text;
  const say = (text, user, chat, type = 'private') => bot.handle({ text, from: { id: user }, chat: { id: chat, type, title: 'G' } });

  await say('/start', 7, 7);
  assert.match(reply(7), /Telegram ID raqamingiz: <code>7<\/code>/);
  await say('/bugun', 7, 7);
  assert.match(reply(7), /faqat administrator/);
  await say('/holat', 100, 100);
  assert.match(reply(100), /Tizim holati/);
  await say('/yordam', 100, 100);
  assert.match(reply(100), /mashina nazorati/);
  await say('/nimadir', 100, 100);
  assert.match(reply(100), /Bunday buyruq yo'q/);

  // In a connected group anyone may ask the group commands, nothing else.
  const before = api.calls.length;
  await say('/oluvchilar', 7, -500, 'supergroup');
  assert.equal(api.calls.length, before, 'silently ignored');
  await say('/hovli', 7, -500, 'supergroup');
  assert.match(reply(-500), /Hovlida/);
  // A group that isn't connected gets nothing.
  const quiet = api.calls.length;
  await say('/hovli', 7, -600, 'supergroup');
  assert.equal(api.calls.length, quiet);
  // Commands for another bot are left alone.
  await say('/holat@other_bot', 100, 100);
  assert.equal(api.calls.length, quiet);
  await say('/holat@TEST_bot', 100, 100);
  assert.ok(api.calls.length > quiet);
});

test('commands: connecting a group and adding a user', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { chatIds: ['999'] });
  const bot = r.telegram.bot, rec = r.telegram.recipients;
  const reply = (chat) => api.sent('sendMessage').filter((c) => c.fields.chat_id === String(chat)).at(-1)?.fields.text;
  await bot.handle({ text: '/ulash', from: { id: 100 }, chat: { id: -700, type: 'supergroup', title: 'Hisobchi' } });
  assert.ok(rec.groups().includes('-700'));
  assert.match(reply(-700), /guruhi ulandi/);
  assert.ok(api.sent('setMyCommands').some((c) => /-700/.test(c.fields.scope)), 'group menu set');
  await bot.handle({ text: '/ulash', from: { id: 100 }, chat: { id: 100, type: 'private' } });
  assert.match(reply(100), /guruhga qo'shing/);
  await bot.handle({ text: '/qoshish 123', from: { id: 100 }, chat: { id: 100, type: 'private' } });
  assert.ok(rec.all().includes('123'));
  assert.match(reply(100), /Ali/);
  await bot.handle({ text: '/qoshish abc', from: { id: 100 }, chat: { id: 100, type: 'private' } });
  assert.match(reply(100), /Foydalanish/);
  await bot.handle({ text: '/oluvchilar', from: { id: 100 }, chat: { id: 100, type: 'private' } });
  assert.match(reply(100), /3 ta/);
  assert.match(reply(100), /\(\.env\)/);
  await bot.handle({ text: '/uzish 999', from: { id: 100 }, chat: { id: 100, type: 'private' } });
  assert.match(reply(100), /TELEGRAM_CHAT_IDS/);
  await bot.handle({ text: '/uzish 123', from: { id: 100 }, chat: { id: 100, type: 'private' } });
  assert.ok(!rec.all().includes('123'));
  await bot.handle({ text: '/uzish', from: { id: 100 }, chat: { id: -700, type: 'supergroup', title: 'Hisobchi' } });
  assert.ok(!rec.groups().includes('-700'));
  // Added and removed by Telegram itself:
  await bot.membership({ chat: { id: -800, type: 'group', title: 'Yangi' }, new_chat_member: { status: 'member' } });
  assert.match(reply(100), /Yangi.*guruhiga qo'shildi/s);
  rec.add('-800', 'group', 'Yangi');
  await bot.membership({ chat: { id: -800, type: 'group', title: 'Yangi' }, new_chat_member: { status: 'kicked' } });
  assert.ok(!rec.groups().includes('-800'));
});

test('a failing command answers politely and takes nothing down', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  r.telegram.bot.command({ name: 'bad', run: () => { throw new TypeError('boom'); } });
  await r.telegram.bot.handle({ text: '/bad', from: { id: 100 }, chat: { id: 100, type: 'private' } });
  assert.match(api.sent('sendMessage').at(-1).fields.text, /Xatolik yuz berdi \(TypeError\)/);
});

test('scheduled report: once a day, not before its time, never twice over a restart', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  r.telegram.recipients.add('-500', 'group', 'TBB');
  const at = (hms) => Date.parse(`2026-11-05T${hms}+05:00`);
  await r.telegram.schedule(at('21:59:00'));
  assert.equal(r.h.get('SELECT COUNT(*) n FROM outbox').n, 0);
  await r.telegram.schedule(at('22:00:00'));
  assert.deepEqual(r.h.all('SELECT target FROM outbox ORDER BY id').map((x) => x.target), ['100', '-500']);
  await r.telegram.schedule(at('22:30:00'));
  assert.equal(r.h.get('SELECT COUNT(*) n FROM outbox').n, 2, 'the mark holds');
  assert.equal(r.h.kvGet('tg_daily_report'), '2026-11-05');
  await r.telegram.schedule(Date.parse('2026-11-30T22:00:00+05:00'));
  assert.equal(r.h.kvGet('tg_monthly_report'), '2026-11', 'the last day of the month');
  assert.equal(r.h.get("SELECT COUNT(*) n FROM outbox WHERE dedupe = 'monthly:2026-11'").n, 2);
});

test('a morning report time sends the day before, whole, until noon; the month on the 1st', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { reportTimes: ['07:00'] });
  r.telegram.recipients.add('-500', 'group', 'TBB');
  const n = (dedupe) => r.h.get('SELECT COUNT(*) n FROM outbox WHERE dedupe = ?', dedupe).n;
  r.h.kvSet('tg_daily_report', '2026-11-05'); // the evening before, sent at 22:00 when that was the time
  await r.telegram.schedule(Date.parse('2026-11-05T23:30:00+05:00'));
  assert.equal(r.h.get('SELECT COUNT(*) n FROM outbox').n, 0, 'started in the evening: no day sent again');
  await r.telegram.schedule(Date.parse('2026-11-06T06:59:00+05:00'));
  assert.equal(r.h.get('SELECT COUNT(*) n FROM outbox').n, 0);
  await r.telegram.schedule(Date.parse('2026-11-06T07:00:00+05:00'));
  assert.equal(n('day:2026-11-05'), 2, 'the 5th again, whole, to the admin and the group');
  const html = JSON.parse(r.h.get("SELECT payload FROM outbox WHERE dedupe = 'day:2026-11-05'").payload).rich;
  assert.match(html, /^<h3>📊 5-noyabr, payshanba<\/h3>/, 'a past day: no "holatiga"');
  await r.telegram.schedule(Date.parse('2026-11-06T09:00:00+05:00'));
  assert.equal(r.h.get('SELECT COUNT(*) n FROM outbox').n, 2, 'the mark holds');
  assert.equal(r.h.kvGet('tg_day_report'), '2026-11-05');

  await r.telegram.schedule(Date.parse('2026-12-01T12:00:00+05:00'));
  assert.equal(n('day:2026-11-30') + n('monthly:2026-11'), 0, 'not after noon');
  await r.telegram.schedule(Date.parse('2026-12-01T07:05:00+05:00'));
  assert.equal(n('day:2026-11-30'), 2);
  assert.equal(n('monthly:2026-11'), 2, 'the month, whole, on the 1st');
  const month = JSON.parse(r.h.get("SELECT payload FROM outbox WHERE dedupe = 'monthly:2026-11'").payload).rich;
  assert.match(month, /^<h3>📅 Noyabr 2026<\/h3>/);
});

test('07:00 and 20:00: the day before 00:00 to 00:00, and the day 00:00 to 20:00 even when sent later; the month and the camera check once', async (t) => {
  const api = await fakeTelegram(t);
  const asked = [];
  const places = { ...fakePlaces(),
    tripsByVehicle: (from, to, { until = null } = {}) => { asked.push(['reys', from, to, until]); return fakePlaces().tripsByVehicle(); } };
  const analytics = { rollup: async () => { throw new Error('GoGPS down: the evening report must not need it'); }, totals: async (from, to) => { asked.push(['km', from, to]); return new Map([[1, { km: 40.2, drain_l: 0 }], [2, { km: 9, drain_l: 0 }]]); } };
  const r = rig(t, api, { reportTimes: ['20:00', '07:00'], places, analytics });
  r.telegram.recipients.add('-500', 'group', 'TBB');
  let audits = 0;
  r.telegram.reports.mismatchLine = () => { audits++; return '⚠️ Kamera va GPS mos kelmadi'; };
  const at = (s) => Date.parse(`${s}+05:00`);
  const n = (dedupe) => r.h.get('SELECT COUNT(*) n FROM outbox WHERE dedupe = ?', dedupe).n;
  const html = (dedupe) => JSON.parse(r.h.get('SELECT payload FROM outbox WHERE dedupe = ? LIMIT 1', dedupe).payload).rich;
  // The whole stored day says 142 km: the evening report doesn't use it, its hours are asked of GoGPS.
  r.h.run("INSERT INTO daily_stats (day, vehicle_id, km, updated_at) VALUES ('2026-11-30', 1, 142, 0)");

  await r.telegram.schedule(at('2026-11-30T19:59:00'));
  assert.equal(r.h.get('SELECT COUNT(*) n FROM outbox').n, 0, 'not before 20:00, and the morning one is not due after noon');
  await r.telegram.schedule(at('2026-11-30T21:30:00')); // the app was down at 20:00
  assert.equal(n('daily:2026-11-30'), 2, 'the day so far, to the admin and the group');
  const eight = at('2026-11-30T20:00:00');
  assert.deepEqual(asked, [['reys', '2026-11-30', '2026-11-30', eight], ['km', at('2026-11-30T00:00:00'), eight]],
    'reys and km from 00:00 to 20:00, though made at 21:30');
  assert.match(html('daily:2026-11-30'), /^<h3>📊 30-noyabr, dushanba · 20:00 holatiga<\/h3>/);
  assert.match(html('daily:2026-11-30'), /<tr><td>[^<]*<\/td><td align="right">3<\/td><td align="right">1<\/td><td align="right">2<\/td><td align="right">–<\/td><td align="right">40<\/td>/, 'km to 20:00');
  assert.equal(n('monthly:2026-11') + audits, 0, 'the month and the camera check go with the whole day');
  await r.telegram.schedule(at('2026-11-30T23:00:00'));
  assert.equal(r.h.get('SELECT COUNT(*) n FROM outbox').n, 2, 'once');

  asked.length = 0;
  await r.telegram.schedule(at('2026-12-01T07:00:00'));
  assert.equal(n('day:2026-11-30'), 2, 'the 30th again, whole');
  assert.deepEqual(asked.slice(0, 2), [['reys', '2026-11-30', '2026-11-30', null], ['reys', '2026-11-01', '2026-11-30', null]], '00:00 to 00:00, and the month');
  assert.ok(!asked.some((x) => x[0] === 'km'), 'the stored day, whole, for the day and the month');
  assert.match(html('day:2026-11-30'), /^<h3>📊 30-noyabr, dushanba<\/h3>/);
  assert.match(html('day:2026-11-30'), /<td align="right">142<\/td>/);
  assert.equal(n('monthly:2026-11'), 2, 'the month on the 1st, whole');
  assert.equal(audits, 1);
  await r.telegram.schedule(at('2026-12-01T20:00:00'));
  assert.equal(n('daily:2026-12-01'), 2, 'and that evening, the 1st to 20:00');
  assert.equal(audits, 1, 'one camera check a day');
});

test('days off: no scheduled report on them or about them; the month waits for the first working day; alerts go', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { reportTimes: ['07:00', '20:00'] });
  const at = (s) => Date.parse(`${s}+05:00`);
  const sent = () => r.h.all('SELECT dedupe FROM outbox ORDER BY id').map((x) => x.dedupe);
  r.telegram.holidays.add({ from: '2026-12-31', to: '2027-01-04' });
  await r.telegram.schedule(at('2026-12-30T20:00:00'));
  assert.deepEqual(sent(), ['daily:2026-12-30'], 'the last working day as usual');
  for (const day of ['2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03', '2027-01-04']) {
    for (const hms of ['07:00:00', '11:00:00', '20:00:00', '23:59:00']) await r.telegram.schedule(at(`${day}T${hms}`));
  }
  assert.equal(sent().length, 1, 'nothing on the days off');
  bus.emit('alert', { id: 7, type: 'system', severity: 'critical', title: 'NVR', body: '', data: { problem: 'nvr', since: 1 } });
  assert.deepEqual(sent().slice(1), ['alert:7'], 'alerts still go');
  await r.telegram.schedule(at('2027-01-05T07:00:00'));
  assert.deepEqual(sent().slice(2), ['monthly:2026-12'], 'December, but not 4 January');
  await r.telegram.schedule(at('2027-01-05T08:00:00'));
  await r.telegram.schedule(at('2027-01-05T20:00:00'));
  await r.telegram.schedule(at('2027-01-06T07:00:00'));
  assert.deepEqual(sent().slice(3), ['daily:2027-01-05', 'day:2027-01-05'], 'back to normal, the month once');
});

test('days off: an evening-only schedule sends the month late too', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { reportTimes: ['22:00'] });
  r.telegram.holidays.add({ from: '2026-12-31', to: '2027-01-04' });
  await r.telegram.schedule(Date.parse('2027-01-04T22:00:00+05:00'));
  assert.equal(r.h.get('SELECT COUNT(*) n FROM outbox').n, 0);
  await r.telegram.schedule(Date.parse('2027-01-05T22:00:00+05:00'));
  assert.deepEqual(r.h.all('SELECT dedupe FROM outbox ORDER BY id').map((x) => x.dedupe), ['daily:2027-01-05', 'monthly:2026-12']);
});

test('/dam: admins set, see and cancel the days off', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  const { bot, holidays } = r.telegram;
  r.telegram.recipients.add('-500', 'group', 'TBB');
  const say = async (text) => {
    await bot.handle({ text, from: { id: 100 }, chat: { id: 100, type: 'private' } });
    return api.sent('sendMessage').at(-1).fields.text;
  };
  const day = T.addDays(T.today(), 3), next = T.addDays(day, 1);
  const dm = (d) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
  await bot.handle({ text: `/dam ${dm(day)}`, from: { id: 5 }, chat: { id: -500, type: 'group' } });
  assert.deepEqual(holidays.list(), [], 'not for the group');
  assert.match(await say('/dam'), /belgilanmagan/);
  assert.match(await say(`/dam ${dm(day)} - ${dm(next)}`), /\(2 kun\)/);
  assert.deepEqual(holidays.list(), [{ from: day, to: next }]);
  assert.match(await say('/dam'), /\(2 kun\)/);
  assert.match(await say('/dam ertaga'), /tushunmadim/);
  assert.match(await say('/dam bekor'), /Bekor qilindi/);
  assert.deepEqual(holidays.list(), []);
});

test('REPORT_TIME: a list of HH:MM; a wrong one stops the app; empty sends none', () => {
  const load = (v) => {
    const keep = process.env.REPORT_TIME;
    if (v === undefined) delete process.env.REPORT_TIME; else process.env.REPORT_TIME = v;
    delete require.cache[require.resolve('../src/config')];
    try { return require('../src/config').telegram.reportTimes; } finally {
      if (keep === undefined) delete process.env.REPORT_TIME; else process.env.REPORT_TIME = keep;
      delete require.cache[require.resolve('../src/config')];
    }
  };
  assert.deepEqual(load(undefined), ['07:00', '20:00']);
  assert.deepEqual(load(' 7:30 , 20:00 '), ['7:30', '20:00']);
  assert.deepEqual(load(''), []);
  assert.throws(() => load('20.00'), /REPORT_TIME: "20\.00" is not HH:MM/);
  assert.throws(() => load('24:00'), /REPORT_TIME/);
});

test('system alerts: admins only, never the groups or the added users', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  r.telegram.recipients.add('-500', 'group', 'TBB');
  r.telegram.recipients.add('7', 'user', 'Ali');
  r.telegram.onAlert({ id: 1, type: 'system', severity: 'critical', title: "Zavodda internet yo'q", body: 'Tekshiring', data: { part: 'site' } });
  r.telegram.onAlert({ id: 2, type: 'system', severity: 'warning', title: 'Serverda joy tugayapti', data: { part: 'server' } });
  r.telegram.onAlert({ id: 3, type: 'speeding', severity: 'warning', title: 'Tezlik' });
  assert.deepEqual(r.h.all('SELECT ref, target FROM outbox ORDER BY id').map((x) => `${x.ref}:${x.target}`), ['1:100', '2:100']);
});

test('an alarm that could not be sent before its problem ended is dropped; the recovery goes', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  const rules = new Rules({ h: r.h, config: r.config, log: NOLOG });
  const alarm = (since) => rules.raise({ key: `system:gps_down:${since}`, type: 'system', severity: 'critical', title: 'GPS xizmati javob bermayapti', data: { part: 'gps', problem: 'gps_down', since } });
  const over = (since) => rules.raise({ key: `recovered:gps_down:${since}`, type: 'system', severity: 'info', title: '✅ Tiklandi: GPS', data: { part: 'gps', problem: 'gps_down', since, recovered: true } });
  const texts = () => api.sent('sendMessage').map((c) => c.fields.text.replace(/<.*?>/g, ''));
  // Telegram worked: both are told, in order.
  alarm(1);
  await r.outbox.drain();
  over(1);
  await r.outbox.drain();
  assert.deepEqual(texts(), ['🚨 GPS xizmati javob bermayapti', '✅ Tiklandi: GPS']);
  // Telegram was out too: only the recovery, and another outage's alarm stays.
  alarm(2);
  alarm(3);
  over(2);
  await r.outbox.drain();
  assert.deepEqual(texts().slice(2), ['🚨 GPS xizmati javob bermayapti', '✅ Tiklandi: GPS']);
  assert.equal(r.h.get("SELECT COUNT(*) n FROM outbox WHERE status = 'pending'").n, 0);
});

test('"no internet" and "Telegram is stuck" are not queued while Telegram is out: only their end is told', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  const queued = (problem, recovered) => {
    r.h.run('DELETE FROM outbox');
    r.telegram.onAlert({ id: 1, type: 'system', severity: 'critical', title: 'T', data: { part: 'x', problem, since: 1, recovered } });
    return r.h.get('SELECT COUNT(*) n FROM outbox').n;
  };
  r.telegram.startedAt = Date.now() - 3600e3;
  r.telegram.tg.lastOk = Date.now() - 600e3;
  assert.deepEqual(['server_internet', 'telegram_stuck', 'nvr_down'].map((p) => queued(p)), [0, 0, 1], 'another fault may still be true when Telegram is back');
  assert.equal(queued('server_internet', true), 1);
  r.telegram.tg.lastOk = Date.now() - 5e3;
  assert.equal(queued('telegram_stuck'), 1, 'one recipient is stuck, the admin can be told');
});

test('outbox: a row cancelled while the ones before it are being sent does not go', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  const sent = [];
  r.outbox.register('telegram', async (row) => { sent.push(row.dedupe); r.outbox.cancel('telegram', 'b'); });
  for (const d of ['a', 'b', 'c']) r.outbox.enqueue({ channel: 'telegram', target: '5', kind: 'text', payload: {}, dedupe: d });
  await r.outbox.drain();
  assert.deepEqual(sent, ['a', 'c']);
  assert.equal(r.outbox.cancel('telegram', 'a'), 0, 'what was sent stays on record');
});

test('Telegram back after an outage: what waits goes at once; a blip changes nothing', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  const { bot } = r.telegram;
  r.outbox.enqueue({ channel: 'telegram', target: '5', kind: 'text', payload: { text: 'x' } });
  const later = Date.now() + 600e3;
  r.h.run('UPDATE outbox SET attempts = 5, next_attempt = ?', later);
  const next = () => r.h.get('SELECT next_attempt n FROM outbox').n;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  // Polls fail for `failS` seconds, then one is answered.
  const run = async (failS) => {
    const until = Date.now() + failS * 1000;
    let answered = false;
    bot.setup = async () => {};
    bot.stopped = false;
    bot.tg = { getUpdates: async () => { if (Date.now() < until) throw new Error('ETIMEDOUT'); answered = true; bot.stopped = true; return []; } };
    const done = bot._run();
    while (!answered) { await new Promise((res) => setImmediate(res)); t.mock.timers.tick(10e3); }
    await done;
  };
  await run(15);
  assert.equal(next(), later);
  await run(120);
  assert.ok(next() < later, 'due now, not when its back-off ends');
});

test('Telegram as a witness of our own internet: answering, silent, or too early to say', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  const now = Date.now();
  assert.equal(r.telegram.reach(now).ok, null, 'not started');
  r.telegram.startedAt = now - 30e3;
  assert.equal(r.telegram.reach(now).ok, null, 'it may still answer');
  assert.equal(r.telegram.reach(now + 70e3).ok, false, 'never answered');
  r.telegram.tg.lastOk = now - 30e3;
  assert.deepEqual(r.telegram.reach(now), { ok: true, lastOk: now - 30e3 });
  assert.equal(r.telegram.reach(now + 70e3).ok, false, 'silent since');
});

test('another program polling with the token shows up as a health problem', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  assert.deepEqual(r.telegram.problems(Date.now()), []);
  r.telegram.bot.conflict = Date.now();
  assert.equal(r.telegram.problems(Date.now())[0].key, 'telegram_conflict');
  r.telegram.bot.conflict = 0;
  r.outbox.enqueue({ channel: 'telegram', target: '5', kind: 'text', payload: { text: 'x' }, now: Date.now() - 11 * 60e3 });
  assert.equal(r.telegram.problems(Date.now())[0].key, 'telegram_stuck');
});

test('GPS details: trip, fuel and today, from yard visits and GoGPS', async (t) => {
  const api = await fakeTelegram(t);
  const gps = {
    mileage: async (ids, from) => [{ vehicleId: 1, periods: [{ mileage: from === T.dayStart(T.today()) ? 57.8 : 18.9, mileageEnd: 103433 }] }],
    fuel: async () => [{ vehicleId: 1, periods: [{ fuelConsumption: 11.6, fuelLevelStart: 100, fuelLevelEnd: 79 }] }],
    fuelInOut: async () => [{ vehicleId: 1, fuels: [{ event: 'FuelIn', startDate: T.localIso(Date.now() - 3600e3), valueFuel: 102 }] }],
  };
  const r = rig(t, api, { chatIds: ['5'], gps });
  const t0 = Date.now() - 200e3;
  r.h.run('INSERT INTO yard_visits (vehicle_id, enter_t, exit_t) VALUES (1, ?, ?)', t0 - 5 * 3600e3, t0 - 2 * 3600e3);
  await r.capture(4, t0, '85450KBA');
  await r.settle();
  await r.outbox.drain();
  const cap = JSON.parse(api.sent('sendMediaGroup')[0].fields.media)[0].caption;
  assert.match(cap, /🛣 Reys: 18\.9 km, 2 soat 0 daqiqa, 11\.6 L sarflandi/);
  assert.match(cap, /⛽ Quyildi: \+102 L/);
  assert.match(cap, /⛽ Bakda: 79 L/);
  assert.match(cap, /📊 Bugun: 57\.8 km, 11\.6 L/);
  assert.match(cap, /🧭 Probeg: 103 433 km/);
});

test('GPS state line: no samples because we were off is not "no signal"; a silent tracker is', async (t) => {
  const api = await fakeTelegram(t);
  const gps = { mileage: async () => [], fuel: async () => [], fuelInOut: async () => [] };
  const r = rig(t, api, { chatIds: ['5'], gps });
  const t0 = Date.now() - 20 * 60e3;
  const ev = { t: t0, direction: 'in', vehicleId: 1 };
  r.h.run("INSERT INTO positions (vehicle_id, t, lat, lng, speed, status) VALUES (1, ?, 41.3, 69.3, 0, 'stopped')", t0 - 3600e3);
  r.poller.live.set(1, { recordTime: Date.now() - 30e3, address: 'x' }); // the tracker is reporting now: the hole is ours
  assert.equal(r.telegram.details.stateLine(ev), null);
  r.poller.live.set(1, { recordTime: t0 - 3600e3, address: 'x' });       // silent all along
  assert.match(r.telegram.details.stateLine(ev), /signal yo'q/);
  // In the yard: since when.
  r.h.run("INSERT INTO positions (vehicle_id, t, lat, lng, speed, status) VALUES (1, ?, 41.2655, 69.3418, 0, 'stopped')", t0 - 60e3);
  r.h.run('INSERT INTO yard_visits (vehicle_id, enter_t) VALUES (1, ?)', t0 - 3600e3);
  assert.match(r.telegram.details.stateLine(ev), /📡 GPS: hovli hududida \(/);
  assert.match(r.telegram.details.stateLine({ ...ev, direction: 'out' }), /📡 GPS: hovli hududida \(/, 'no warning: trucks stand there after the camera');
});

test('an exit: a truck that has moved goes out at once; one that hasn\'t waits for the veto', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { chatIds: ['5'] });
  const now = Date.now();
  const t0 = now - 150e3; // past the first look, before the 5 minutes are over
  r.poller.live.set(1, { id: 1, status: 'stopped', inYard: true, recordTime: now - 5e3 });
  r.poller.live.set(2, { id: 2, status: 'stopped', inYard: true, recordTime: now - 5e3 });
  const moved = await r.capture(3, t0, '85450KBA');
  const still = await r.capture(3, t0 + 1000, '10964DDA');
  const ins = r.h.db.prepare("INSERT INTO positions (vehicle_id, t, lat, lng, speed, status) VALUES (1, ?, ?, 69.3418, 5, 'moving')");
  ins.run(t0 - 30e3, 41.2655);
  ins.run(t0 + 30e3, 41.2661); // about 66 m
  await r.settle();
  assert.equal(r.gate.get(moved.id).status, 'pending', 'its confirmation is still open');
  assert.equal(r.h.get('SELECT alert_state s FROM gate_events WHERE id = ?', moved.id).s, 'done');
  assert.equal(r.h.get('SELECT alert_state s FROM gate_events WHERE id = ?', still.id).s, 'pending');
  assert.equal(r.outbox.counts('telegram').pending, 1);
});

test('GPS down: the alert still goes, and says so', async (t) => {
  const api = await fakeTelegram(t);
  const gps = { mileage: async () => { throw new Error('timeout'); }, fuel: async () => [], fuelInOut: async () => [] };
  const r = rig(t, api, { chatIds: ['5'], gps });
  await r.capture(4, Date.now() - 200e3, '85450KBA');
  await r.settle();
  await r.outbox.drain();
  assert.match(JSON.parse(api.sent('sendMediaGroup')[0].fields.media)[0].caption, /GPS ma'lumotlarini olib bo'lmadi/);
});

test('work survives a restart: a pending top view and a queued alert are picked up from the database', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { chatIds: ['5'] });
  const ev = await r.capture(4, Date.now() - 200e3, '85450KBA');
  // "Restart": nothing in memory, only the row.
  r.gate.topRunning.clear();
  r.gate.topNext.clear();
  assert.equal(r.h.get('SELECT top_view v, alert_state a FROM gate_events WHERE id = ?', ev.id).v, 'pending');
  await r.settle();
  assert.equal(r.outbox.counts('telegram').pending, 1);
  await r.outbox.drain();
  assert.equal(r.outbox.counts('telegram').sent, 1);
});

test('mini app: the menu button, /app in private chats and groups, a link in every alert', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { chatIds: ['-500'], miniApp: true });
  r.telegram.recipients.add('-500', 'group', 'TBB');
  const bot = r.telegram.bot;
  bot.me = { username: 'test_bot' };
  const last = (chat) => api.sent('sendMessage').filter((c) => c.fields.chat_id === String(chat)).at(-1)?.fields;
  const say = (text, user, chat, type = 'private') => bot.handle({ text, from: { id: user }, chat: { id: chat, type, title: 'G' } });

  // The button next to the message box, set once.
  await bot.menuButton();
  await bot.menuButton();
  const buttons = api.sent('setChatMenuButton');
  assert.equal(buttons.length, 1, 'not set again on every start');
  assert.deepEqual(JSON.parse(buttons[0].fields.menu_button), { type: 'web_app', text: 'Ochish', web_app: { url: 'https://tbb.example/tg/' } });

  // /app: anyone in a private chat gets the in-chat button; a connected group gets a t.me link; others nothing.
  await say('/app', 7, 7);
  assert.deepEqual(JSON.parse(last(7).reply_markup).inline_keyboard[0][0].web_app, { url: 'https://tbb.example/tg/' });
  await say('/app', 7, -500, 'supergroup');
  assert.equal(JSON.parse(last(-500).reply_markup).inline_keyboard[0][0].url, 'https://t.me/test_bot?startapp');
  const quiet = api.calls.length;
  await say('/app', 7, -600, 'supergroup');
  assert.equal(api.calls.length, quiet);
  await say('/yordam', 100, 100);
  assert.match(last(100).text, /\/app — ilovani ochish/);
  assert.ok(bot.menu(['public']).some(([c]) => c === 'app'), 'in the menu of every private chat');

  // A gate alert ends with a link to that pass in the app.
  const ev = await r.capture(4, Date.now() - 20e3, '85450KBA');
  await r.settle();
  await r.settle(ev.t + 110e3);
  await r.outbox.drain();
  const caption = JSON.parse(api.sent('sendMediaGroup')[0].fields.media)[0].caption;
  assert.ok(caption.endsWith(`📱 <a href="https://t.me/test_bot?startapp=e${ev.id}">Ilovada ochish</a>`), caption);

  // An outage message links to the alerts.
  r.telegram.onAlert({ id: 9, type: 'system', severity: 'critical', title: "Zavodda internet yo'q", data: { part: 'site' } });
  assert.match(JSON.parse(r.h.get('SELECT payload FROM outbox WHERE ref = 9').payload).text, /startapp=a">Ilovada ochish/);
});

test('mini app off: no /app, no links; a menu button set earlier is put back to Telegram\'s own', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { chatIds: ['555'] });
  const bot = r.telegram.bot;
  bot.me = { username: 'test_bot' };
  r.h.kvSet('tg_menu_button', 'https://tbb.example/tg/');
  await bot.menuButton();
  assert.deepEqual(JSON.parse(api.sent('setChatMenuButton')[0].fields.menu_button), { type: 'default' });
  assert.equal(r.h.kvGet('tg_menu_button'), null);
  await bot.menuButton();
  assert.equal(api.sent('setChatMenuButton').length, 1);

  await bot.handle({ text: '/app', from: { id: 100 }, chat: { id: 100, type: 'private' } });
  assert.match(api.sent('sendMessage').at(-1).fields.text, /Bunday buyruq yo'q/);
  assert.equal(r.telegram.appLink('e1'), null);
  const ev = await r.capture(4, Date.now() - 20e3, '85450KBA');
  await r.settle();
  await r.settle(ev.t + 110e3);
  await r.outbox.drain();
  assert.doesNotMatch(JSON.parse(api.sent('sendMediaGroup')[0].fields.media)[0].caption, /t\.me|Ilovada/);
});

test('top view warning: the latest five failed, whatever the hour; it names the missing recording', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  const now = Date.now();
  const row = (i, state, note = null) => r.h.run(`INSERT INTO gate_events (capture_name, t, direction, camera, channel, status, top_view, top_view_note, created_at)
    VALUES (?, ?, 'in', 'ANPR-1', 4, 'confirmed', ?, ?, 0)`, `tv${i}`, now - (10 - i) * 25 * 60e3, state, note);
  row(0, 'done');
  for (let i = 1; i <= 4; i++) row(i, 'failed', "yozuv tayyor bo'lmadi");
  assert.deepEqual(r.telegram.topViewProblems(now), [], 'four failed: not yet');
  row(5, 'failed', "yozuv tayyor bo'lmadi"); // spread over two hours: an hourly count would have cleared it
  const [p] = r.telegram.topViewProblems(now);
  assert.equal(p.key, 'topview_failing');
  assert.match(p.text, /yozilmayotgan/);
  assert.doesNotMatch(p.text, /554/);
  row(6, 'none');
  assert.deepEqual(r.telegram.topViewProblems(now), [], 'one read again: recovered');
  for (let i = 7; i <= 11; i++) row(i, 'failed', 'ffmpeg exit 1');
  assert.match(r.telegram.topViewProblems(now)[0].text, /554.*|ffmpeg exit 1/);
});

test('map groups: /xarita pins the map in a group that gets no alerts; members only; removed with /uzish or the bot', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { miniApp: true });
  const { bot, mapGroups, recipients } = r.telegram;
  bot.me = { username: 'test_bot' };
  let nextMsg = 50;
  const members = { '-900': new Set(['7']) };
  api.state.script = (method, f) => {
    if (method === 'sendMessage') return { ok: true, result: { message_id: nextMsg++ } };
    if (method === 'getChatMember') return members[f.chat_id]?.has(f.user_id) ? { ok: true, result: { status: 'member' } } : { ok: true, result: { status: 'left' } };
    if (method === 'pinChatMessage' && f.chat_id === '-901') return { ok: false, error_code: 400, description: 'Bad Request: not enough rights to manage pinned messages in the chat' };
    return null;
  };
  const say = (text, user, chat) => bot.handle({ text, from: { id: user }, chat: { id: chat, type: 'supergroup', title: 'Xarita guruhi' } });

  // Only an admin turns it on. A member's /xarita is ignored.
  await say('/xarita', 7, -900);
  assert.equal(mapGroups.list().length, 0);
  await say('/xarita', 100, -900);
  const posted = api.sent('sendMessage').find((c) => c.fields.chat_id === '-900');
  assert.match(posted.fields.text, /Mashinalar xaritasi/);
  assert.equal(JSON.parse(posted.fields.reply_markup).inline_keyboard[0][0].url, 'https://t.me/test_bot?startapp=m');
  const pin = api.sent('pinChatMessage').at(-1);
  assert.deepEqual([pin.fields.chat_id, pin.fields.message_id], ['-900', '50']);
  assert.equal(api.sent('sendMessage').filter((c) => c.fields.chat_id === '-900').length, 1, 'nothing else said: the pin shows it worked');
  assert.ok(!recipients.all().includes('-900'), 'no gate alerts, reports or outages');

  // Again: a fresh message replaces the old pin.
  await say('/xarita', 100, -900);
  assert.equal(api.sent('unpinChatMessage').at(-1).fields.message_id, '50');
  assert.equal(api.sent('pinChatMessage').at(-1).fields.message_id, '51');

  // Who may open the map: members of a map group, nobody else.
  assert.equal(await r.telegram.mapAccess('7'), '-900');
  assert.equal(await r.telegram.mapAccess('8'), null);

  // The bot can't pin: the admin is told what to do.
  await say('/xarita', 100, -901);
  assert.match(api.sent('sendMessage').filter((c) => c.fields.chat_id === '-901').at(-1).fields.text, /administratori qiling/);

  // Listed apart from the alert recipients.
  await bot.handle({ text: '/oluvchilar', from: { id: 100 }, chat: { id: 100, type: 'private' } });
  assert.match(api.sent('sendMessage').at(-1).fields.text, /Faqat xarita — 2 ta guruh/);

  // The group became a supergroup: followed.
  bot.migrated('-900', '-100900');
  members['-100900'] = members['-900'];
  assert.ok(mapGroups.has('-100900') && !mapGroups.has('-900'));
  mapGroups.cache.clear();
  assert.equal(await r.telegram.mapAccess('7'), '-100900');

  // /uzish in the group: the map goes, and its button.
  await say('/uzish', 100, -100900);
  assert.ok(!mapGroups.has('-100900'));
  assert.equal(api.sent('deleteMessage').at(-1).fields.chat_id, '-100900');
  assert.match(api.sent('sendMessage').filter((c) => c.fields.chat_id === '-100900').at(-1).fields.text, /ilovani endi loginsiz ocha olmaydi/);
  assert.equal(await r.telegram.mapAccess('7'), null);

  // The bot removed from a map group: the map goes too.
  await bot.membership({ chat: { id: -901, type: 'supergroup', title: 'B' }, new_chat_member: { status: 'kicked' } });
  assert.equal(mapGroups.list().length, 0);
});

test('/ilova: the whole app for a group; /xarita afterwards takes it back to the map; full access is asked first', async () => {
  const { MapGroups } = require('../src/telegram/mapgroups');
  const { open, helpers } = require('../src/db');
  const { Auth } = require('../src/auth');
  const h = helpers(open(':memory:'));
  const sent = [];
  const groups = new MapGroups({ h, tg: { getChatMember: async () => ({ status: 'member' }), sendText: async (text, chat, extra) => { sent.push([text, extra]); return { message_id: 5 }; }, call: async () => ({}) }, log: {} });
  const { registerCommands } = require('../src/telegram/commands');
  const cmds = {};
  const bot = { command(c) { cmds[c.name] = c; return bot; } };
  registerCommands(bot, { h, tg: {}, mapGroups: groups, reports: {}, recipients: { groups: () => [] }, miniApp: { url: 'u', link: (p) => `https://t.me/b?startapp${p ? `=${p}` : ''}` } });
  const chat = { id: -5, type: 'supergroup', title: 'Hammasi' };
  assert.ok(!cmds.ilova.access, 'admins only, like /ulash');
  groups.add(-1, 'Xarita');
  assert.equal(await cmds.ilova.run({ chat }), null);
  assert.match(sent[0][0], /login va parolsiz/);
  assert.equal(await groups.memberOf(7), '-5', 'in both groups: the one with more');
  assert.match(groups.text(), /Butun ilova, loginsiz — 1 ta guruh[\s\S]*Faqat xarita — 1 ta guruh/);
  const auth = new Auth({ h, config: { sessionDays: 1 } });
  const { token } = auth.startViewer('7', '-5', { name: 'Ali' });
  assert.deepEqual(auth.viewer(token).user, { id: null, username: '', name: 'Ali', role: 'dispatcher', group: true });
  await cmds.xarita.run({ chat });
  assert.equal(auth.viewer(token).user, null, 'the open session has the map alone now');
});

test('map groups: without the mini app there is no /xarita and no map access', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api);
  r.telegram.mapGroups.add('-900', 'G');
  assert.equal(await r.telegram.mapAccess('7'), null);
  await r.telegram.bot.handle({ text: '/xarita', from: { id: 100 }, chat: { id: -900, type: 'supergroup', title: 'G' } });
  assert.match(api.sent('sendMessage').at(-1).fields.text, /Bunday buyruq yo'q/);
});

/**
 * Places as the reports read them: vehicle 1 went to Sergeli twice and to Karyer once, vehicle 2 to Karyer three
 * times and twice to places with no name yet.
 */
const fakePlaces = () => ({
  computing: new Set(),
  refreshed: 0,
  async refresh() { this.refreshed++; },
  tripsByVehicle: () => [
    { vehicle_id: 1, place_id: 4, name: 'Sergeli', trips: 2 },
    { vehicle_id: 1, place_id: 9, name: 'Karyer', trips: 1 },
    { vehicle_id: 2, place_id: 9, name: 'Karyer', trips: 3 },
    { vehicle_id: 2, place_id: null, name: null, trips: 2 },
  ],
});

test('daily report: the totals and kinds, then one table, a truck per row with its reys, a place per column, km and driver; trucks that stood and the reys with no place name under it', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { places: fakePlaces(), miniApp: true });
  r.telegram.bot.me = { username: 'test_bot' };
  r.h.run('INSERT INTO vehicles (id, name, updated_at) VALUES (3, ?, 0)', '85 159 YAA');
  r.h.run('INSERT INTO vehicles (id, name, camera_only, updated_at) VALUES (4, ?, 1, 0)', '01 A 777 AA');
  r.h.run('INSERT INTO vehicles (id, name, in_gps, updated_at) VALUES (5, ?, 0, 0)', '85 027 WAA');
  r.h.run('INSERT INTO vehicles (id, name, updated_at) VALUES (6, ?, 0), (7, ?, 0)', '85 274 YAA', '85 117 АА');
  r.h.run("UPDATE vehicles SET type = 'mixer', capacity = 10, capacity_unit = 'm3', driver = 'Karimov Shavkat' WHERE id = 1");
  r.h.run("UPDATE vehicles SET type = 'dump', capacity = 25, capacity_unit = 't' WHERE id = 2");
  r.h.run("UPDATE vehicles SET type = 'mixer', capacity = 12, capacity_unit = 'm3', driver = 'Ali Valiyev' WHERE id = 3");
  const day = T.addDays(T.today(), -1);
  r.h.run(`INSERT INTO daily_stats (day, vehicle_id, km, fuel_used, refuel_l, drain_l, updated_at) VALUES
    (?, 1, 142.48, 112.9, 0, 0, 0), (?, 2, 63.1, NULL, 0, 21.5, 0), (?, 3, 0.3, 22, 0, 0, 0)`, day, day, day);
  // 85 159 YAA sent its position that day; 85 117 АА last two days before; 85 274 YAA never.
  const pos = (id, t) => r.h.run("INSERT INTO positions (vehicle_id, t, lat, lng, speed, status) VALUES (?, ?, 41.3, 69.2, 0, 'stopped')", id, t);
  pos(3, T.dayStart(day) + 9 * 3600e3);
  pos(7, T.dayStart(T.addDays(day, -2)) + 21 * 3600e3);
  const before = T.addDays(day, -2);
  const { rich, text } = await r.telegram.reports.daily(day);
  for (const s of [rich, text]) {
    assert.match(s, /<b>8 ta reys<\/b> · 5 mashinadan 2 tasi yurdi/, 'named or not; the fleet is what GPS follows');
    assert.match(s, /Yurmadi: <a [^>]+>85 159 YAA<\/a>(<\/p>)?\n/, 'fuel used standing is no work');
    assert.match(s, new RegExp(`📵 Signal yo'q: <a [^>]+>85 117 АА</a> \\(${Number(before.slice(8))}-[a-z]+dan beri\\), <a [^>]+>85 274 YAA</a>(</p>)?\n`),
      'a truck GPS heard nothing from is not one that stood');
    assert.doesNotMatch(s, /Sarf|01 A 777|85 027/);
    assert.doesNotMatch(s, /m³|beton|yuk/, 'no volume: the owner asked');
    assert.match(s, /5 mashinadan 2 tasi yurdi(<br>|\n)🚛 Mikserlar: 2 tadan 1 tasi · 🚚 Samosvallar: 1 tadan 1 tasi · 🚙 Boshqalar: 2 tadan 0 tasi(<\/p>)?\n/, 'under the totals; kinds not set are "Boshqalar"');
    assert.match(s, /📊 \d+-[a-z]+, [a-z]+/);
    assert.doesNotMatch(s, /GPS'da/, 'no GPS name beside the plate');
    assert.match(s, /startapp=v1"/, 'a vehicle opens in the mini app');
    assert.match(s, /#\/joylar\?from=[\d-]+&amp;to=[\d-]+&amp;place=9/, 'a place opens the Joylar page for that day');
    assert.match(s, /❔ 2 ta reys nomsiz joyga · <a [^>]+#\/reyslar\?from=[\d-]+&amp;to=[\d-]+&amp;nomsiz=1">nom berish<\/a>/);
  }
  assert.doesNotMatch(rich, /\d km/, 'km only in the table');
  const cells = (row) => [...row.matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/g)].map((m) => m[1].replace(/<[^>]+>/g, ''));
  const rows = rich.split('\n').filter((l) => l.startsWith('<tr>')).map(cells);
  assert.deepEqual(rows, [
    ['Mashina', 'Reys', 'Karyer', 'Sergeli', 'Nomsiz joy', 'Km', "To'kildi, L", 'Haydovchi', 'Turi'],
    ['10 964 DDA', '5', '3', '–', '2', '63', '⚠️ 21.5', '–', 'Samosval'],
    ['85 450 KBA', '3', '1', '2', '–', '142', '–', 'Shavkat', 'Mikser'],
    ['Jami', '8', '4', '2', '2', '206', '21.5', '', ''],
  ]);
  assert.match(text, /85 450 KBA<\/b><\/a> — Karyer: 1 · Sergeli: 2 · 142 km · Shavkat · Mikser\n/);
  assert.match(text, /10 964 DDA<\/b><\/a> — Karyer: 3 · Nomsiz joy: 2 · 63 km · ⚠️ 21\.5 L to'kildi · Samosval\n/);
  assert.match(text, /Karyer<\/a> — 4\n.*Sergeli<\/a> — 2\n.*Nomsiz joy<\/a> — 2\n<b>Jami: 8 ta reys<\/b>/);
  assert.match(text, /\n⚠️ To'kildi: 21\.5 L\n/);
});

test('a day with no reys: one sentence, no table, no plates; a fuel drain keeps its row and the Yurmadi line comes back', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { places: { ...fakePlaces(), tripsByVehicle: () => [] } });
  const day = T.addDays(T.today(), -1);
  r.h.run("UPDATE vehicles SET type = 'mixer'");
  let { rich, text } = await r.telegram.reports.daily(day);
  assert.match(rich, /<\/h3>\n<p><b>Hech bir mashina ishlamadi<\/b> — birorta ham reys yo'q\.<\/p>$/);
  assert.match(text, /<\/b>\n<b>Hech bir mashina ishlamadi<\/b> — birorta ham reys yo'q\.$/);
  for (const s of [rich, text]) assert.doesNotMatch(s, /Yurmadi|ta reys|tadan|85 450 KBA/, 'no counts, no kinds, no plates');
  assert.doesNotMatch(rich, /<table/);
  r.h.run("UPDATE vehicles SET type = 'auto'");
  r.h.run('INSERT INTO daily_stats (day, vehicle_id, km, fuel_used, drain_l, updated_at) VALUES (?, 1, 12, NULL, 0, 0), (?, 2, 0.8, 30.5, 15, 0)', day, day);
  r.h.run("UPDATE vehicles SET driver = 'Каримов Шавкат' WHERE id = 2");
  ({ rich, text } = await r.telegram.reports.daily(day));
  assert.match(rich, /<p><b>0 ta reys<\/b> · 2 mashinadan 1 tasi yurdi<\/p>/);
  assert.match(rich, /<tr><th>Mashina<\/th><th align="right">Reys<\/th><th align="right">Km<\/th><th align="right">To'kildi, L<\/th><th>Haydovchi<\/th><\/tr>\n<tr><td>10 964 DDA<\/td><td align="right">–<\/td><td align="right">1<\/td><td align="right">⚠️ 15\.0<\/td><td>Шавкат<\/td><\/tr>\n/);
  for (const s of [rich, text]) assert.match(s, /Yurmadi: 85 450 KBA/, '12 km and no reys: no row');
  assert.match(text, /10 964 DDA<\/b> — 1 km · ⚠️ 15\.0 L to'kildi · Шавкат\nYurmadi: 85 450 KBA\n/);
  assert.doesNotMatch(rich + text, /tadan/, 'no kind set: no line of kinds');
  assert.doesNotMatch(text, /Signal yo'q/, 'no positions kept for that day: nobody can tell a dead tracker');
});

test('scheduled report goes as a rich message; the camera check goes to the admins alone', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { places: fakePlaces() });
  r.telegram.recipients.add('-500', 'group', 'TBB');
  r.telegram.reports.mismatchLine = () => '⚠️ Kamera va GPS mos kelmadi: 10 870 HDA (1 marta). Batafsil: /tekshir';
  await r.telegram.schedule(Date.parse(`${T.today()}T22:00:00+05:00`));
  await r.outbox.drain();
  const rich = api.sent('sendRichMessage');
  assert.deepEqual(rich.map((c) => c.fields.chat_id).sort(), ['-500', '100']);
  assert.match(JSON.parse(rich[0].fields.rich_message).html, /^<h3>📊 [^<]+ holatiga<\/h3>/);
  const plain = api.sent('sendMessage');
  assert.deepEqual(plain.map((c) => c.fields.chat_id), ['100'], 'the warning: admins only');
  assert.match(plain[0].fields.text, /Kamera va GPS mos kelmadi/);
});

test('a rich message Telegram refuses goes as ordinary HTML; a chat it can\'t reach is not retried that way', async (t) => {
  const api = await fakeTelegram(t);
  const r = rig(t, api, { places: fakePlaces() });
  api.state.script = (method) => (method === 'sendRichMessage' ? { ok: false, error_code: 400, description: "Bad Request: can't parse rich message" } : null);
  await r.telegram.bot.handle({ text: '/kecha', from: { id: 100 }, chat: { id: 100, type: 'private' } });
  const sent = api.sent('sendMessage').map((c) => c.fields.text);
  assert.match(sent.at(-1), /^<b>📊 /, 'the fallback, after "Tayyorlanmoqda"');
  assert.match(sent.at(-1), /Sergeli: 2/);

  api.state.script = (method) => (method === 'sendRichMessage' ? { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' } : null);
  const before = api.sent('sendMessage').length;
  await assert.rejects(r.telegram.tg.sendRich('<p>x</p>', '7', 'x'), (e) => e.permanent);
  assert.equal(api.sent('sendMessage').length, before);
});

test('a long fallback is cut between lines into messages Telegram takes', () => {
  const lines = Array.from({ length: 400 }, (_, i) => `<b>${i}</b> ${'x'.repeat(20)}`);
  const parts = splitText(lines.join('\n'));
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= 4096));
  assert.deepEqual(parts.join('\n').split('\n'), lines, 'nothing lost, no line cut in two');
  assert.deepEqual(splitText('short'), ['short']);
});
