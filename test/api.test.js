'use strict';
// API: login/session cookie, role checks, CSRF origin check, login throttling, push subscription validation,
// analytics on rolled-up data.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const config = require('../src/config');
const { open, helpers } = require('../src/db');
const { Auth } = require('../src/auth');
const { Analytics } = require('../src/analytics');
const { Rules } = require('../src/rules');
const { Push } = require('../src/push');
const { buildApi, apiHandler } = require('../src/api');
const T = require('../src/time');

async function server({ telegramToken = null, telegram = null, poller = null } = {}) {
  const db = open(':memory:');
  const h = helpers(db);
  const cfg = telegramToken ? { ...config, telegram: { ...config.telegram, token: telegramToken } } : config;
  const auth = new Auth({ h, config: cfg });
  auth.createUser({ username: 'boss', name: 'Boss', role: 'owner', password: 'owner-pass-1' });
  auth.createUser({ username: 'disp', name: 'Disp', role: 'dispatcher', password: 'disp-pass-1' });
  h.run('INSERT INTO vehicles (id, name, updated_at) VALUES (1, ?, 0), (2, ?, 0)', '85 450 KBA', '85 159 YAA');
  const day = T.today();
  h.run(`INSERT INTO daily_stats (day, vehicle_id, km, engine_s, idle_s, trips_out, trips_in, updated_at) VALUES
    (?, 1, 100, 36000, 3600, 2, 3, 0), (?, 2, 50, 18000, 9000, 1, 1, 0)`, day, day);
  // Reys are trips from the yard to a site (src/reys.js), not the camera's passes above: 3 + 1; the ones only to the
  // filling station are none.
  h.run(`INSERT INTO places (id, name, lat, lng, radius_m, counts_trip, created_at, updated_at) VALUES
    (1, 'Karyer', 41.3, 69.3, 150, 1, 0, 0), (2, 'Zapravka', 41.2, 69.2, 150, 0, 0, 0)`);
  const now = Date.now(), at = (hh) => T.dayStart(day) + ((now - T.dayStart(day)) * hh) / 24; // within the day so far, whatever the hour
  for (const [place, vid, hh] of [[1, 1, 8], [1, 1, 10], [1, 1, 12], [1, 2, 9], [2, 1, 14], [2, 2, 15]]) {
    h.run('INSERT INTO place_visits (place_id, vehicle_id, enter_t, exit_t, stopped_s) VALUES (?, ?, ?, ?, 600)', place, vid, Math.round(at(hh)), Math.round(at(hh + 0.5)));
    h.run('INSERT INTO trips (vehicle_id, day, start_t, end_t) VALUES (?, ?, ?, ?)', vid, day, Math.round(at(hh - 0.5)), Math.round(at(hh + 1)));
  }
  const ctx = { h, db, config: cfg, auth, gps: null, nvr: null, poller, gate: null, telegram, log: { error() {} } };
  ctx.analytics = new Analytics({ h, gps: null, config });
  ctx.rules = new Rules({ h, config });
  ctx.push = new Push({ h, config, sender: async () => {} });
  const handle = apiHandler(ctx, buildApi(ctx));
  const srv = http.createServer((req, res) => handle(req, res, new URL(req.url, 'http://x')));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (path, { method = 'GET', body, cookie, origin, ip } = {}) => {
    const headers = {};
    if (ip) headers['x-real-ip'] = ip; // as nginx sends it; trusted from 127.0.0.1 only
    if (body) headers['content-type'] = 'application/json';
    if (cookie) headers.cookie = cookie;
    if (origin) headers.origin = origin;
    const r = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const cookies = r.headers.getSetCookie().map((c) => c.split(';')[0]);
    return { status: r.status, data: await r.json().catch(() => null), cookie: cookies[0] || '', cookies };
  };
  const login = async (u, p) => (await call('/api/auth/login', { method: 'POST', body: { username: u, password: p } })).cookie;
  return { srv, call, login, h };
}

test('auth, roles, CSRF and analytics', async (t) => {
  const { srv, call, login } = await server();
  t.after(() => srv.close());

  assert.equal((await call('/api/me')).status, 401);
  assert.equal((await call('/api/auth/login', { method: 'POST', body: { username: 'boss', password: 'wrong-pass' } })).status, 401);

  const owner = await login('boss', 'owner-pass-1');
  const disp = await login('disp', 'disp-pass-1');
  assert.match(owner, /^tbb_session=/);
  const me = await call('/api/me', { cookie: owner });
  assert.equal(me.data.user.role, 'owner');
  assert.ok(me.data.pushKey, 'VAPID public key is exposed');
  assert.ok(!JSON.stringify(me.data).includes('password'), 'no secrets in /api/me');

  // dispatcher: no analytics, no users; owner: yes
  assert.equal((await call('/api/analytics/overview', { cookie: disp })).status, 403);
  assert.equal((await call('/api/users', { cookie: disp })).status, 403);
  const ov = await call('/api/analytics/overview', { cookie: owner });
  assert.equal(ov.status, 200);
  assert.equal(ov.data.current.km, 150);
  assert.equal(ov.data.current.trips, 4, 'reys = trips to places that count: 3 + 1');
  assert.equal(ov.data.current.idleShare, Math.round((12600 / 54000) * 100));
  const rep = await call(`/api/reports/vehicles?from=${T.today()}&to=${T.today()}`, { cookie: disp });
  assert.equal(rep.status, 200, 'reports are for both roles');
  assert.deepEqual(rep.data.map((v) => [v.id, v.trips]), [[1, 3], [2, 1]]);
  const days = (await call(`/api/vehicles/1/days?from=${T.today()}&to=${T.today()}`, { cookie: disp })).data;
  assert.deepEqual(days.map((d) => [d.trips, d.tripsOut, d.tripsIn]), [[3, 2, 3]], "the truck's day: GPS reys; the camera's passes stay apart");
  const live = (await call('/api/vehicles', { cookie: disp })).data;
  assert.deepEqual(live.map((v) => [v.id, v.today.trips]).sort(), [[1, 3], [2, 1]], "the map's reys today");

  // CSRF: a foreign Origin is refused even with a valid cookie
  const forged = await call('/api/users', { method: 'POST', cookie: owner, origin: 'https://evil.example', body: { username: 'x', role: 'owner', password: '12345678' } });
  assert.equal(forged.status, 403);

  // user management
  const created = await call('/api/users', { method: 'POST', cookie: owner, body: { username: 'new.disp', name: 'New', role: 'dispatcher', password: 'short' } });
  assert.equal(created.status, 400, 'password policy');
  const ok = await call('/api/users', { method: 'POST', cookie: owner, body: { username: 'new.disp', name: 'New', role: 'dispatcher', password: 'long-enough-1' } });
  assert.equal(ok.status, 200);
  const users = await call('/api/users', { cookie: owner });
  const boss = users.data.find((u) => u.username === 'boss');
  const last = await call(`/api/users/${boss.id}`, { method: 'PATCH', cookie: owner, body: { role: 'dispatcher' } });
  assert.equal(last.status, 400, 'the last owner cannot be demoted');

  // disabling a user ends their sessions
  const nd = users.data.find((u) => u.username === 'new.disp');
  const ndCookie = await login('new.disp', 'long-enough-1');
  assert.equal((await call('/api/me', { cookie: ndCookie })).status, 200);
  await call(`/api/users/${nd.id}`, { method: 'PATCH', cookie: owner, body: { disabled: true } });
  assert.equal((await call('/api/me', { cookie: ndCookie })).status, 401);

  // push subscription validation
  assert.equal((await call('/api/push/subscribe', { method: 'POST', cookie: disp, body: { subscription: { endpoint: 'http://insecure' } } })).status, 400);
  const sub = { endpoint: 'https://push.example/abc', keys: { p256dh: 'BPk', auth: 'x' } };
  const s1 = await call('/api/push/subscribe', { method: 'POST', cookie: disp, body: { subscription: sub, prefs: { gateIn: false } } });
  assert.equal(s1.status, 200);
  assert.equal(s1.data.prefs.gateIn, false);
  assert.equal(s1.data.prefs.gateOut, true);

  // logout
  await call('/api/auth/logout', { method: 'POST', cookie: disp });
  assert.equal((await call('/api/me', { cookie: disp })).status, 401);
});

test('login is throttled after 8 failures from one address', async (t) => {
  const { srv, call } = await server();
  t.after(() => srv.close());
  for (let i = 0; i < 8; i++) await call('/api/auth/login', { method: 'POST', body: { username: 'boss', password: 'nope-nope' } });
  const r = await call('/api/auth/login', { method: 'POST', body: { username: 'boss', password: 'owner-pass-1' } });
  assert.equal(r.status, 429);
});

test('behind a Cloudflare tunnel, one visitor\'s failures do not lock out another', async (t) => {
  const { srv } = await server();
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const loginFrom = (cfIp, password, extra = {}) => fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': cfIp, ...extra }, // as cloudflared sends it
    body: JSON.stringify({ username: 'boss', password }),
  });
  // a guesser who makes up an X-Real-IP each time (Cloudflare passes it through) is still one address
  for (let i = 0; i < 8; i++) await loginFrom('203.0.113.7', 'nope-nope', { 'x-real-ip': `10.9.9.${i}` });
  assert.equal((await loginFrom('203.0.113.7', 'owner-pass-1')).status, 429, 'the guesser waits');
  assert.equal((await loginFrom('198.51.100.20', 'owner-pass-1')).status, 200, 'someone else still gets in');
});

test('a vehicle removed from GoGPS stays in the list (for its history) but not in the live counts', async (t) => {
  const { srv, call, login, h } = await server();
  t.after(() => srv.close());
  h.run('UPDATE vehicles SET in_gps = 0 WHERE id = 2');
  h.run('INSERT INTO vehicles (id, name, plate, active, in_gps, camera_only, updated_at) VALUES (3, ?, ?, 1, 0, 1, 0)', '10 834 HDA', '10834HDA');
  const disp = await login('disp', 'disp-pass-1');
  const list = (await call('/api/vehicles', { cookie: disp })).data;
  assert.deepEqual(list.map((v) => [v.id, v.inGps]).sort(), [[1, true], [2, false], [3, false]]);
  const { status } = (await call('/api/today', { cookie: disp })).data;
  assert.equal(status.moving + status.idle + status.stopped + status.offline, 1);
});

test('a truck whose signal went quiet in a yard is in that yard\'s list, until a camera sees it leave', async (t) => {
  const H = 3600e3, now = Date.now();
  const main = { lat: config.yard.lat, lng: config.yard.lng, inYard: true }, two = { lat: 41.6, lng: 69.6, inYard: false }, road = { lat: 41.1, lng: 69.1, inYard: false };
  const live = new Map();
  const poller = { live, openVisit: new Map([[1, { id: 1, enter_t: now - 30 * H }]]) };
  const { srv, call, login, h } = await server({ poller });
  t.after(() => srv.close());
  h.run("INSERT INTO vehicles (id, name, updated_at) VALUES (3, '85 003 AAA', 0), (4, '85 004 AAA', 0), (5, '85 005 AAA', 0)");
  live.set(1, { id: 1, status: 'offline', recordTime: now - 20 * H, ...main });
  live.set(2, { id: 2, status: 'stopped', recordTime: now, ...two });
  live.set(3, { id: 3, status: 'offline', recordTime: now - 70 * H, ...two });
  live.set(4, { id: 4, status: 'offline', recordTime: now - 2 * H, ...road });
  live.set(5, { id: 5, status: 'offline', recordTime: now - 2 * H, ...main });
  const boss = await login('boss', 'owner-pass-1');
  const place = await call('/api/places', { method: 'POST', cookie: boss, body: { name: 'Hovli-2', lat: two.lat, lng: two.lng, yard: true } });
  assert.equal(place.status, 200);
  h.run("INSERT INTO gate_events (capture_name, t, direction, camera, channel, vehicle_id, plate, plate_valid, status, created_at) VALUES ('x', ?, 'out', 'ANPR-2', 3, 5, '85005AAA', 1, 'confirmed', 0)", now - H);
  const y = (await call('/api/yard', { cookie: boss })).data;
  assert.deepEqual(y.gpsOnly.map((x) => [x.vehicleId, x.silent, x.since]), [[1, now - 20 * H, now - 30 * H]], 'the main yard: since it came in, last heard 20 h ago');
  assert.deepEqual(y.others[0].list.map((x) => [x.vehicleId, x.silent]), [[3, now - 70 * H], [2, null]]);
  assert.equal(y.fleet, 3, 'not the one on the road, nor the one the camera saw leave');
  assert.equal((await call('/api/today', { cookie: boss })).data.insideFleet, 3);
});

test('the way of a truck: from its last real stop, for users only', async (t) => {
  const { srv, call, login, h } = await server();
  t.after(() => srv.close());
  const now = Date.now();
  const at = (ago, lng, status) => h.run('INSERT INTO positions (vehicle_id, t, lat, lng, speed, course, status) VALUES (1, ?, 41.3, ?, 30, 0, ?)', now - ago * 60e3, lng, status);
  at(30, 69.1, 'moving'); at(25, 69.2, 'stopped'); at(18, 69.2, 'stopped'); at(15, 69.21, 'moving'); at(9, 69.25, 'stopped'); at(8, 69.26, 'moving'); at(1, 69.3, 'moving');
  assert.equal((await call('/api/vehicles/1/way')).status, 401);
  const { data } = await call('/api/vehicles/1/way', { cookie: await login('disp', 'disp-pass-1') });
  assert.deepEqual(data.from, { t: now - 15 * 60e3, lat: 41.3, lng: 69.2, name: null });
  assert.deepEqual(data.points.map((p) => p[2]), [69.2, 69.21, 69.25, 69.26, 69.3], 'the minute at the traffic light is a part of the way');
});

test('Telegram mini app: link once with the password, then open without it; unlink, move, disable', async (t) => {
  const { sign } = require('../src/telegram/webapp');
  const TOKEN = '123456:TEST-token';
  const { srv, call, login, h } = await server({ telegramToken: TOKEN });
  t.after(() => srv.close());
  const initData = (id, name = 'Ali') => sign({ auth_date: Math.floor(Date.now() / 1000), user: { id, first_name: name } }, TOKEN);
  const open = (data, cookie) => call('/api/auth/telegram', { method: 'POST', body: { initData: data }, cookie });
  const link = (data, username, password) => call('/api/auth/telegram/link', { method: 'POST', body: { initData: data, username, password } });

  // Not Telegram's data: refused before anything else.
  assert.equal((await open('auth_date=1&user=%7B%22id%22%3A1%7D&hash=' + 'a'.repeat(64))).status, 401);
  assert.equal((await open(sign({ auth_date: Math.floor(Date.now() / 1000), user: { id: 1 } }, '999:OTHER'))).status, 401);

  // A Telegram account nobody linked: the app asks for the login, and no session is left on this phone.
  const ali = initData(111, 'Ali');
  const first = await open(ali);
  assert.equal(first.status, 200);
  assert.deepEqual(first.data.linked, false);
  assert.equal(first.data.telegram.name, 'Ali');
  assert.equal(first.cookie, 'tbb_session=');
  assert.equal((await link(ali, 'disp', 'wrong-pass-1')).status, 401);

  // Linking with the password: a session, and the account shows it.
  const linked = await link(ali, 'disp', 'disp-pass-1');
  assert.equal(linked.status, 200);
  assert.equal(linked.data.user.username, 'disp');
  assert.deepEqual(linked.data.user.telegram, { name: 'Ali' });
  const me = await call('/api/me', { cookie: linked.cookie });
  assert.equal(me.status, 200);
  assert.equal(me.data.user.role, 'dispatcher');
  assert.ok(!JSON.stringify(me.data).includes('111'), 'the Telegram id stays on the server');
  const s = h.get("SELECT created_at, expires_at FROM sessions WHERE via = 'telegram'");
  assert.equal(s.expires_at - s.created_at, 86400e3, 'a mini app session lasts a day');
  assert.equal((await call('/api/analytics/overview', { cookie: linked.cookie })).status, 403, 'the same role checks as the site');

  // The mini app asks for its first screen with the login: the same answers as the separate requests, and only for a user.
  const ask = (id) => call('/api/auth/telegram', { method: 'POST', body: { initData: initData(id), screen: true } });
  assert.equal((await ask(999)).data.screen, undefined, 'not linked: nothing but the question who they are');
  const { screen } = (await ask(111)).data;
  assert.equal(screen.me.user.username, 'disp');
  assert.deepEqual(screen.vehicles, (await call('/api/vehicles', { cookie: linked.cookie })).data);
  assert.deepEqual(screen.today, (await call('/api/today', { cookie: linked.cookie })).data);
  assert.deepEqual(screen.places, (await call('/api/places', { cookie: linked.cookie })).data);
  assert.equal(screen.unacked, (await call('/api/alerts?state=open', { cookie: linked.cookie })).data.length);
  assert.equal((await call('/api/alerts?count=1', { cookie: linked.cookie })).data.count, screen.unacked);

  // Next time: no password. The phone's previous session is replaced.
  const again = await open(ali, linked.cookie);
  assert.equal(again.data.linked, true);
  assert.notEqual(again.cookie, linked.cookie);
  assert.equal((await call('/api/me', { cookie: linked.cookie })).status, 401);
  assert.equal((await call('/api/me', { cookie: again.cookie })).status, 200);

  // The owner sees it, and the user's own site login is independent of it.
  const owner = await login('boss', 'owner-pass-1');
  const site = await login('disp', 'disp-pass-1');
  assert.deepEqual((await call('/api/users', { cookie: owner })).data.find((u) => u.username === 'disp').telegram, { name: 'Ali' });

  // The same Telegram account linked to another user moves there: the first user's mini app sessions end.
  const moved = await link(ali, 'boss', 'owner-pass-1');
  assert.equal(moved.data.user.username, 'boss');
  assert.equal((await call('/api/me', { cookie: again.cookie })).status, 401);
  assert.equal((await call('/api/users', { cookie: owner })).data.find((u) => u.username === 'disp').telegram, null);
  assert.equal((await call('/api/me', { cookie: site })).status, 200, 'the site login is untouched');

  // A second Telegram account for the same user replaces the first.
  const vali = initData(222, 'Vali');
  await link(vali, 'boss', 'owner-pass-1');
  assert.equal((await open(ali)).data.linked, false);
  assert.equal((await open(vali)).data.linked, true);

  // The owner unlinks someone: their mini app stops opening by itself.
  const dispTg = await link(initData(333, 'D'), 'disp', 'disp-pass-1');
  const dispId = dispTg.data.user.id;
  assert.equal((await call(`/api/users/${dispId}/telegram`, { method: 'DELETE', cookie: dispTg.cookie })).status, 403, 'only the owner unlinks others');
  assert.equal((await call(`/api/users/${dispId}/telegram`, { method: 'DELETE', cookie: owner })).status, 200);
  assert.equal((await call('/api/me', { cookie: dispTg.cookie })).status, 401);
  assert.equal((await open(initData(333, 'D'))).data.linked, false);

  // A disabled user can't open it either.
  const relinked = await link(initData(333, 'D'), 'disp', 'disp-pass-1');
  await call(`/api/users/${dispId}`, { method: 'PATCH', cookie: owner, body: { disabled: true } });
  assert.equal((await open(initData(333, 'D'))).status, 403);
  assert.equal((await call('/api/me', { cookie: relinked.cookie })).status, 401);
  await call(`/api/users/${dispId}`, { method: 'PATCH', cookie: owner, body: { disabled: false } });

  // Unlinking oneself from inside the app ends that session.
  const self = await open(initData(333, 'D'));
  const out = await call('/api/me/telegram', { method: 'DELETE', cookie: self.cookie });
  assert.equal(out.status, 200);
  assert.equal(out.data.telegram, null);
  assert.equal(out.cookie, 'tbb_session=');
  assert.equal((await open(initData(333, 'D'))).data.linked, false);
});

test('Telegram mini app: linking is throttled per Telegram account, and needs a bot token', async (t) => {
  const { sign } = require('../src/telegram/webapp');
  const TOKEN = '123456:TEST-token';
  const { srv, call } = await server({ telegramToken: TOKEN });
  t.after(() => srv.close());
  const data = sign({ auth_date: Math.floor(Date.now() / 1000), user: { id: 444, first_name: 'X' } }, TOKEN);
  // Each guess from another address: the address limit never trips, the Telegram account's does.
  for (let i = 0; i < 8; i++) assert.equal((await call('/api/auth/telegram/link', { method: 'POST', ip: `10.0.0.${i + 1}`, body: { initData: data, username: 'boss', password: `guess-${i}` } })).status, 401);
  const locked = await call('/api/auth/telegram/link', { method: 'POST', ip: '10.0.0.99', body: { initData: data, username: 'boss', password: 'owner-pass-1' } });
  assert.equal(locked.status, 429, 'even the right password waits now');
  const otherAccount = sign({ auth_date: Math.floor(Date.now() / 1000), user: { id: 445, first_name: 'Y' } }, TOKEN);
  assert.equal((await call('/api/auth/telegram/link', { method: 'POST', ip: '10.0.0.99', body: { initData: otherAccount, username: 'boss', password: 'owner-pass-1' } })).status, 200, 'another account from that address is not held up');

  const plain = await server();
  t.after(() => plain.srv.close());
  assert.equal((await plain.call('/api/auth/telegram', { method: 'POST', body: { initData: data } })).status, 401, 'no bot token: no mini app login');
});

test('Telegram mini app: a map group member without an account gets the live map and nothing else', async (t) => {
  const { sign } = require('../src/telegram/webapp');
  const TOKEN = '123456:TEST-token';
  const members = new Map([['222', '-900']]);
  const telegram = { mapAccess: async (id) => members.get(id) || null, summary: () => ({}) };
  const { srv, call, login, h } = await server({ telegramToken: TOKEN, telegram });
  t.after(() => srv.close());
  h.run("UPDATE vehicles SET active = 1");
  h.run("INSERT INTO tg_map_groups (chat_id, title, added_at) VALUES ('-900', 'Xarita', 0)");
  const initData = (id) => sign({ auth_date: Math.floor(Date.now() / 1000), user: { id, first_name: 'Ali' } }, TOKEN);
  const open = (id, cookie) => call('/api/auth/telegram', { method: 'POST', body: { initData: initData(id) }, cookie });
  const mapCookie = (r) => r.cookies.find((c) => c.startsWith('tbb_map=')) || '';

  // Not in a map group, no account: the login form, as before.
  const stranger = await open(333);
  assert.deepEqual([stranger.data.linked, stranger.data.viewer], [false, undefined]);

  const member = await open(222);
  assert.equal(member.status, 200);
  assert.deepEqual([member.data.linked, member.data.viewer], [false, true]);
  const cookie = mapCookie(member);
  assert.match(cookie, /^tbb_map=.{20,}/);

  // The map: trucks with where they are, no day's figures or passes; places; who they are for the page.
  const vehicles = await call('/api/vehicles', { cookie });
  assert.equal(vehicles.status, 200);
  assert.equal(vehicles.data.length, 2);
  assert.ok('lat' in vehicles.data[0] && 'status' in vehicles.data[0]);
  assert.ok(!('today' in vehicles.data[0]) && !('lastGate' in vehicles.data[0]));
  assert.equal((await call('/api/places', { cookie })).status, 200);
  const me = await call('/api/me', { cookie });
  assert.deepEqual([me.data.viewer, me.data.user], [true, null]);
  assert.ok(me.data.yard);

  // The first screen that comes with the login holds the map's data and nothing more.
  const { screen } = (await call('/api/auth/telegram', { method: 'POST', body: { initData: initData(222), screen: true } })).data;
  assert.deepEqual(Object.keys(screen).sort(), ['me', 'places', 'vehicles']);
  assert.deepEqual([screen.me, screen.vehicles], [me.data, vehicles.data]);

  // Everything else stays closed.
  for (const path of ['/api/gate-events', '/api/alerts', '/api/today', '/api/yard', '/api/health', '/api/trips', '/api/passes', '/api/vehicles/1/days', '/api/reports/vehicles', '/api/users', '/api/system']) {
    assert.equal((await call(path, { cookie })).status, 401, path);
  }
  assert.equal((await call('/api/vehicles/1', { method: 'PATCH', body: { name: 'x' }, cookie })).status, 401);

  // Today's track, as on the site's map; another day is not theirs to see.
  const todayStart = T.dayStart(T.today()); // the first seconds of today: in the past whenever the test runs
  h.run('INSERT INTO positions (vehicle_id, t, lat, lng, speed, course, status) VALUES (1, ?, 41.3, 69.3, 30, 0, ?), (1, ?, 41.31, 69.31, 30, 0, ?), (1, ?, 41.2, 69.2, 30, 0, ?)',
    todayStart + 1000, 'moving', todayStart + 2000, 'moving', todayStart - 3600e3, 'moving');
  const track = await call('/api/vehicles/1/track', { cookie });
  assert.equal(track.status, 200);
  assert.equal(track.data.points.length, 2);
  const yesterday = await call(`/api/vehicles/1/track?day=${T.addDays(T.today(), -1)}`, { cookie });
  assert.equal(yesterday.data.day, T.today(), 'asked for yesterday, given today');

  // The live stream carries positions only.
  const ac = new AbortController();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const res = await fetch(`${base}/api/stream`, { headers: { cookie }, signal: ac.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  await reader.read(); // retry + hello
  const bus = require('../src/bus');
  bus.emit('alert', { id: 1, title: 'secret' });
  bus.emit('gate', { id: 2 });
  bus.emit('places', {});
  let text = '';
  while (!/event: places/.test(text)) text += new TextDecoder().decode((await reader.read()).value);
  assert.doesNotMatch(text, /event: (alert|gate)/);
  ac.abort();

  // Left the group: when the app next asks (on opening, and hourly), no map, and the old session is ended.
  members.delete('222');
  const left = await open(222, cookie);
  assert.equal(left.data.viewer, undefined);
  assert.equal(mapCookie(left), 'tbb_map=', 'cleared on the phone');
  assert.equal((await call('/api/vehicles', { cookie })).status, 401);

  // A member whose group lost the map: their session stops working.
  members.set('222', '-900');
  const back = mapCookie(await open(222));
  assert.equal((await call('/api/vehicles', { cookie: back })).status, 200);
  h.run("DELETE FROM tg_map_groups WHERE chat_id = '-900'");
  assert.equal((await call('/api/vehicles', { cookie: back })).status, 401);

  // An account always wins: linked users get the whole app, not the map-only one.
  h.run("INSERT INTO tg_map_groups (chat_id, title, added_at) VALUES ('-900', 'Xarita', 0)");
  const owner = await login('boss', 'owner-pass-1');
  assert.equal((await call('/api/auth/telegram/link', { method: 'POST', body: { initData: initData(222), username: 'boss', password: 'owner-pass-1' } })).status, 200);
  const linked = await open(222);
  assert.deepEqual([linked.data.linked, linked.data.viewer], [true, undefined]);
  assert.ok(owner);
});

test('Telegram mini app: a member of a group with full access is a dispatcher without an account', async (t) => {
  const { sign } = require('../src/telegram/webapp');
  const TOKEN = '123456:TEST-token';
  const members = new Map([['222', '-900']]);
  const { srv, call, login, h } = await server({ telegramToken: TOKEN, telegram: { mapAccess: async (id) => members.get(id) || null, summary: () => ({}) } });
  t.after(() => srv.close());
  h.run("INSERT INTO tg_map_groups (chat_id, title, access, added_at) VALUES ('-900', 'Hammasi', 'full', 0)");
  h.run("INSERT INTO alerts (id, key, type, severity, t, title, body) VALUES (1, 'a', 'x', 'info', 1, 'Bir', ''), (2, 'b', 'x', 'info', 2, 'Ikki', '')");
  const open = (id, cookie) => call('/api/auth/telegram', { method: 'POST', body: { initData: sign({ auth_date: Math.floor(Date.now() / 1000), user: { id, first_name: 'Ali' } }, TOKEN), screen: true }, cookie });
  const cookieOf = (r) => r.cookies.find((c) => c.startsWith('tbb_map=')) || '';

  assert.equal((await open(333)).data.linked, false, 'not in the group: the login form');
  const r = await open(222);
  assert.deepEqual([r.data.linked, r.data.viewer, r.data.user.role, r.data.user.name], [true, undefined, 'dispatcher', 'Ali']);
  assert.ok(r.data.screen.today && r.data.screen.unacked === 2);
  const cookie = cookieOf(r);
  for (const path of ['/api/me', '/api/gate-events', '/api/alerts', '/api/today', '/api/yard', '/api/trips', '/api/passes', '/api/vehicles/1/days', `/api/reports/vehicles?from=${T.today()}&to=${T.today()}`]) {
    assert.equal((await call(path, { cookie })).status, 200, path);
  }
  assert.ok('today' in (await call('/api/vehicles', { cookie })).data[0]);

  // Who marked an alert as seen is their Telegram name.
  assert.equal((await call('/api/alerts/1/ack', { method: 'POST', body: {}, cookie })).data.ackedBy, 'Ali');
  assert.equal((await call('/api/alerts/ack-all', { method: 'POST', body: {}, cookie })).data.acked, 1);
  assert.deepEqual((await call('/api/alerts', { cookie: await login('boss', 'owner-pass-1') })).data.map((a) => a.ackedBy), ['Ali', 'Ali']);

  // The owner's part stays closed, and so does what needs an account.
  for (const path of ['/api/users', '/api/system', '/api/analytics/overview']) assert.equal((await call(path, { cookie })).status, 403, path);
  assert.equal((await call('/api/vehicles/1', { method: 'PATCH', body: { name: 'x' }, cookie })).status, 403);
  assert.equal((await call('/api/me/telegram', { method: 'DELETE', cookie })).status, 403);
  assert.equal((await call('/api/me/password', { method: 'POST', body: { current: 'x', password: 'yyyyyyyy' }, cookie })).status, 403);
  assert.equal((await call('/api/push/subscribe', { method: 'POST', body: {}, cookie })).status, 403);

  // The group goes back to the map alone, then off the list: the open session follows at once.
  h.run("UPDATE tg_map_groups SET access = 'map'");
  assert.deepEqual([(await call('/api/alerts', { cookie })).status, (await call('/api/vehicles', { cookie })).status], [401, 200]);
  h.run("UPDATE tg_map_groups SET access = 'full'");
  h.run('UPDATE map_sessions SET expires_at = 1');
  assert.equal((await call('/api/alerts', { cookie })).status, 401, 'an hour at a time');
  members.delete('222');
  assert.equal((await open(222, cookie)).data.linked, false, 'left the group');

  // Someone the owner disabled does not come back in through the group.
  members.set('222', '-900');
  h.run("UPDATE users SET telegram_id = '222', disabled = 1 WHERE username = 'disp'");
  assert.equal((await open(222)).status, 403);
});
