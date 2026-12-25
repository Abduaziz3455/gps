'use strict';
// Health monitor: which link is broken (diagnosis), when it is reported, and the recovery message.
const test = require('node:test');
const assert = require('node:assert');
const config = require('../src/config');
const { open, helpers } = require('../src/db');
const { Rules } = require('../src/rules');
const { Health, diagnose, nvrErrorKind, gpsErrorKind, gpsFresh, parseHostPort } = require('../src/health');

const ok = { internet: true, gps: { ok: true }, nvr: { ok: true }, router: null, cameras: [], diskFreeBytes: 50 * 1024 ** 3, diskFreeShare: 0.5 };
const keys = (obs) => diagnose({ ...ok, ...obs }).map((p) => p.key);

test('diagnosis names the broken link', () => {
  assert.deepEqual(keys({}), []);
  // our server offline: only that, the rest can't be known
  assert.deepEqual(keys({ internet: false, gps: { ok: false, error: 'timeout' }, nvr: { ok: false, kind: 'timeout' } }), ['server_internet']);
  // GoGPS
  assert.deepEqual(keys({ gps: { ok: false, error: 'GPS login failed (HTTP 401)' } }), ['gps_auth']);
  assert.deepEqual(keys({ gps: { ok: false, error: '/api/v3/vehicles/getlastdata: timeout' } }), ['gps_down']);
  const blocked = diagnose({ ...ok, gps: { ok: false, error: 'GPS login failed: Учётная запись заблокирована' } });
  assert.deepEqual(blocked.map((p) => p.key), ['gps_auth']);
  assert.match(blocked[0].text, /«Учётная запись заблокирована»/, "GoGPS's own reason, not a guess about the password");
  assert.doesNotMatch(diagnose({ ...ok, gps: { ok: false, error: 'GPS login failed: no AuthId' } })[0].text, /«/);
  // plant side
  assert.deepEqual(keys({ nvr: { ok: false, kind: 'refused' } }), ['nvr_down'], 'router answered, NVR did not');
  assert.deepEqual(keys({ nvr: { ok: false, kind: 'timeout' }, router: true }), ['nvr_down'], 'router probe OK -> NVR');
  assert.deepEqual(keys({ nvr: { ok: false, kind: 'timeout' }, router: false }), ['site_internet'], 'router silent -> plant internet');
  assert.deepEqual(keys({ nvr: { ok: false, kind: 'timeout' } }), ['site_unreachable'], 'no router probe: say both');
  assert.deepEqual(keys({ nvr: { ok: false, kind: 'auth' } }), ['nvr_auth']);
  assert.deepEqual(keys({ nvr: { ok: false, kind: 'http', status: 500 } }), ['nvr_error']);
  // cameras (only judged while the NVR answers)
  const cams = [{ channel: 4, name: 'ANPR-1', role: 'kirish', anpr: true, offline: true }, { channel: 3, name: 'ANPR-2', role: 'chiqish', anpr: true, offline: false }];
  assert.deepEqual(keys({ cameras: cams }), ['camera_offline:4']);
  assert.deepEqual(keys({ cameras: cams, nvr: { ok: false, kind: 'refused' } }), ['nvr_down']);
  assert.deepEqual(keys({ diskFreeBytes: 0.5 * 1024 ** 3, diskFreeShare: 0.01 }), ['disk_low']);
  // the nightly backup: one missed night (the server was off) says nothing, two do; none ever: not set up here
  const hours = (n) => keys({ backupAgeMs: n * 3600e3 });
  assert.deepEqual([hours(20), hours(47), hours(55), keys({ backupAgeMs: null })], [[], [], ['backup_old'], []]);
});

test('our own internet: GoGPS, the plant and Telegram silent together, even while a probe host answers', () => {
  const gps = { ok: false, error: '/api/v3/vehicles/getlastdata: fetch failed (UND_ERR_CONNECT_TIMEOUT)' };
  const nvr = { ok: false, kind: 'timeout' };
  assert.deepEqual(keys({ gps, nvr, telegram: false }), ['server_internet'], '12 Dec 2026');
  assert.deepEqual(keys({ gps, nvr: null, telegram: false }), ['server_internet'], 'no cameras set up');
  // Something answers: our line works, and each fault is its own.
  assert.deepEqual(keys({ gps, nvr, telegram: true }), ['gps_down', 'site_unreachable']);
  assert.deepEqual(keys({ gps, nvr, telegram: null }), ['gps_down', 'site_unreachable'], 'no bot: two are not proof');
  assert.deepEqual(keys({ nvr, telegram: false }), ['site_unreachable']);
  assert.deepEqual(keys({ gps, nvr: { ok: false, kind: 'refused' }, telegram: false }), ['gps_down', 'nvr_down'], 'a refusal is an answer');
  assert.deepEqual(keys({ gps: { ok: false, error: 'GPS login failed (HTTP 401)' }, nvr, telegram: false }), ['gps_auth', 'site_unreachable']);
  // "Our internet works" is only said when something shows it.
  const text = (telegram) => diagnose({ ...ok, gps, telegram })[0].text;
  assert.match(text(true), /Bizning internet ishlayapti/);
  assert.doesNotMatch(text(false), /Bizning internet ishlayapti/);
});

test('error classification', () => {
  assert.equal(nvrErrorKind(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })), 'refused');
  assert.equal(nvrErrorKind(new Error('NVR GET /ISAPI/System/deviceInfo: timed out after 10000 ms')), 'timeout');
  assert.equal(nvrErrorKind(Object.assign(new Error('x'), { status: 401 })), 'auth');
  assert.equal(nvrErrorKind(Object.assign(new Error('x'), { code: 'EHOSTUNREACH' })), 'unreachable');
  assert.equal(gpsErrorKind('/api/v3/auth/login: not authorized'), 'auth');
  assert.deepEqual(parseHostPort('http://87.192.249.151:8008/'), { host: '87.192.249.151', port: 8008 });
});

test('a blip is not an alarm; an outage is reported once, then its recovery with the period', async () => {
  const h = helpers(open(':memory:'));
  const rules = new Rules({ h, config });
  const health = new Health({ h, config, rules, log: {} });
  let obs = { ...ok };
  health.observe = async (now) => ({ ...obs, at: now, nvr: { ...obs.nvr, lastOk: obs.nvr.ok ? now : T0 - 30e3 } });
  const T0 = Date.parse('2026-11-03T05:00:00Z'); // 10:00 local
  const at = (min) => T0 + min * 60e3;
  const alerts = () => h.all('SELECT title, body, severity FROM alerts ORDER BY id');

  obs = { ...ok, nvr: { ok: false, kind: 'timeout' }, router: false };
  await health.check(at(0));
  obs = { ...ok };
  await health.check(at(1));
  await health.check(at(2));
  assert.equal(alerts().length, 0, 'one failed check is a blip');

  obs = { ...ok, nvr: { ok: false, kind: 'timeout' }, router: false };
  for (let m = 3; m <= 6; m++) await health.check(at(m));
  assert.equal(alerts().length, 1);
  assert.equal(alerts()[0].title, "Zavodda internet yo'q");
  assert.match(alerts()[0].body, /09:59 dan beri/, 'counted from the last successful contact');
  assert.equal(health.summary(at(6)).problems.length, 1);

  obs = { ...ok };
  await health.check(at(7));
  assert.equal(alerts().length, 1, 'one good check is not a recovery yet');
  await health.check(at(8));
  const rec = alerts()[1];
  assert.equal(rec.severity, 'info');
  assert.match(rec.title, /Tiklandi: Zavod interneti/);
  assert.match(rec.body, /09:59–10:07 \(8 daqiqa\)/);
  assert.equal(health.summary(at(8)).problems.length, 0);
  assert.equal(h.get('SELECT COUNT(*) n FROM alerts WHERE acked_at IS NULL').n, 0, 'recovery closes the outage alert');
});

test('the outage of 12 Dec 2026: one problem, ours, from the last answer of any of them', async () => {
  const h = helpers(open(':memory:'));
  const health = new Health({ h, config, rules: new Rules({ h, config }), log: {} });
  // What another part would say meanwhile ("Telegram is stuck") is only a consequence.
  let stuck = false;
  health.addCheck('telegram', 'Telegram', () => (stuck ? [{ key: 'telegram_stuck', part: 'telegram', severity: 'critical', title: 'T', text: 't' }] : []));
  const T0 = Date.parse('2026-12-12T10:34:00Z'); // 15:34 local
  const at = (min) => T0 + min * 60e3;
  const down = { ...ok, nvr: { ok: false, kind: 'timeout', lastOk: T0 - 20e3 }, telegram: true, telegramLastOk: T0 - 5e3 };
  const all = { ...down, gps: { ok: false, error: 'fetch failed', lastOk: T0 }, telegram: false };
  let obs;
  health.observe = async (now) => ({ ...obs, at: now });
  const alerts = () => h.all('SELECT key, title, body, acked_at FROM alerts ORDER BY id');

  // The NVR is missed at once, GoGPS and Telegram only after 90 s.
  obs = down;
  await health.check(at(1));
  await health.check(at(2));
  obs = all;
  stuck = true;
  for (let m = 3; m <= 20; m++) await health.check(at(m));
  assert.deepEqual(alerts().map((a) => a.title), ["Dispatcher serverida internet yo'q"]);
  assert.match(alerts()[0].body, /15:34 dan beri/);
  assert.deepEqual(health.summary(at(20)).problems.map((p) => p.key), ['server_internet']);
  assert.equal(health.summary(at(20)).parts.find((p) => p.id === 'telegram').state, 'ok', 'no second fault beside it');

  obs = { ...ok, telegram: true };
  stuck = false;
  await health.check(at(97));
  await health.check(at(98));
  const [alarm, rec, ...more] = alerts();
  assert.deepEqual(more, []);
  assert.equal(rec.title, '✅ Tiklandi: Server interneti');
  assert.match(rec.body, /15:34–17:11 \(1 soat 37 daqiqa\)/);
  assert.ok(alarm.acked_at && rec.acked_at);
});

test('a problem that was over by the time the program started again does not stay open', async () => {
  const h = helpers(open(':memory:'));
  const rules = new Rules({ h, config });
  const health = new Health({ h, config, rules, log: {} });
  const now = Date.parse('2026-12-20T05:00:00Z');
  const open1 = (problem) => rules.raise({ key: `system:${problem}:1`, type: 'system', severity: 'critical', t: now - 3600e3, title: 'x', data: { problem, since: 1 } }).id;
  const gone = open1('nvr_down'), still = open1('own_check');
  health.addCheck('own', 'Own', () => [{ key: 'own_check', part: 'own', severity: 'critical', title: 'T', text: 't' }]);
  health.observe = async (t) => ({ ...ok, telegram: true, at: t });
  const closed = (id) => h.get('SELECT acked_at FROM alerts WHERE id = ?', id).acked_at;
  for (let m = 0; m < 9; m++) await health.check(now + m * 60e3);
  assert.equal(closed(gone), null, 'not at once: it may only not be seen yet');
  await health.check(now + 9 * 60e3);
  assert.equal(closed(gone), now + 9 * 60e3);
  assert.equal(closed(still), null, 'still there');
});

test('our own downtime is reported after a restart', () => {
  const h = helpers(open(':memory:'));
  const rules = new Rules({ h, config });
  const health = new Health({ h, config, rules, log: {} });
  const t = Date.parse('2026-11-03T05:00:00Z');
  h.kvSet('alive_at', t);
  health.checkOwnDowntime(t + 60e3);
  assert.equal(h.get('SELECT COUNT(*) n FROM alerts').n, 0, 'a quick restart is not an outage');
  h.kvSet('alive_at', t);
  health.checkOwnDowntime(t + 20 * 60e3);
  const a = h.get('SELECT * FROM alerts');
  assert.equal(a.title, 'Dispatcher tizimi ishlamay qoldi');
  assert.match(a.body, /10:00 dan 10:20 gacha \(20 daqiqa\)/);
});

test('gpsFresh: GoGPS answered lately; never answered, or silent for three polls and a minute, is not fresh', () => {
  const now = 1_000_000;
  assert.equal(gpsFresh(0, 10, now), false, 'no answer since the start');
  assert.equal(gpsFresh(now - 89_000, 10, now), true);
  assert.equal(gpsFresh(now - 90_000, 10, now), false);
  assert.equal(gpsFresh(now - 200_000, 60, now), true, 'a slower poll gets more time');
  assert.equal(gpsFresh(now - 240_000, 60, now), false);
});

test("a camera that reads no plates itself is never a warning: its video is recorded and our reader reads it", async () => {
  const db = open(':memory:');
  const h = helpers(db);
  const cfg = { ...config, nvr: { ...config.nvr, cameras: [{ channel: 3, name: 'ANPR-2', direction: 'out', contextChannel: null }] }, rules: { ...config.rules, workHours: '06:00-22:00' } };
  const health = new Health({ h, config: cfg, rules: new Rules({ h, config }), gate: { nvr: {} }, log: {} });
  const now = Date.parse('2026-11-07T16:30:00Z'); // 21:30 local, as the alert the user got
  h.run('INSERT INTO vehicles (id, name, updated_at) VALUES (1, ?, ?)', 'A', now);
  for (const m of [80, 60, 40, 20]) h.run('INSERT INTO yard_visits (vehicle_id, enter_t, exit_t, approx) VALUES (1, ?, ?, 0)', now - m * 60e3 - 600e3, now - m * 60e3);
  const cams = await health.cameraState(now);
  assert.deepEqual(diagnose({ internet: true, nvr: { ok: true }, cameras: cams }).map((p) => p.key), [], 'GPS crossings with no plate read: no warning');
});
