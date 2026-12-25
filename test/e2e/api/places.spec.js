'use strict';
// Places over HTTP: who may do what, inputs, numbers from the simulator's real track.
const { test, expect } = require('../support/fixtures');
const { openStream } = require('../support/api');
const { FLEET, tashkentDay, addDays, dayStart, uid, trip } = require('../support/seed');

const today = () => tashkentDay();
const name = () => `Joy ${uid()}`;

/** A stop on the simulator's track, away from the yard and from any place already marked. */
async function freeStop(api, vehicleId = FLEET.parked) {
  const y = addDays(today(), -1);
  const places = (await api.get('/api/places')).data;
  const { stops } = (await api.get(`/api/vehicles/${vehicleId}/track?day=${y}`)).data;
  const taken = (s) => places.some((p) => Math.abs(p.lat - s.lat) < 0.003 && Math.abs(p.lng - s.lng) < 0.004);
  const s = stops.find((x) => !taken(x));
  if (!s) throw new Error('no free stop on the track');
  return { ...s, day: y };
}

test.describe('places', () => {
  test('nobody signed in: 401 everywhere', async ({ anon }) => {
    for (const [m, p] of [['get', '/api/places'], ['get', '/api/places/stats'], ['get', '/api/places/1/vehicles'], ['get', `/api/vehicles/${FLEET.fuel}/places`], ['get', `/api/vehicles/${FLEET.fuel}/summary`]]) {
      expect((await anon[m](p)).status, p).toBe(401);
    }
    expect((await anon.post('/api/places', { name: 'x' })).status).toBe(401);
    expect((await anon.patch('/api/places/1', { name: 'x' })).status).toBe(401);
    expect((await anon.del('/api/places/1')).status).toBe(401);
  });

  test('a dispatcher reads but cannot change', async ({ owner, dispatcher }) => {
    const s = await freeStop(owner);
    const made = (await owner.post('/api/places', { name: name(), lat: s.lat, lng: s.lng })).data;
    try {
      expect((await dispatcher.get('/api/places')).data.some((p) => p.id === made.id)).toBe(true);
      expect((await dispatcher.get('/api/places/stats')).status).toBe(200);
      expect((await dispatcher.post('/api/places', { name: name(), lat: 41, lng: 69 })).status).toBe(403);
      expect((await dispatcher.patch(`/api/places/${made.id}`, { radiusM: 300 })).status).toBe(403);
      expect((await dispatcher.del(`/api/places/${made.id}`)).status).toBe(403);
    } finally { await owner.del(`/api/places/${made.id}`); }
  });

  test('default size 150 m; a truck standing there is counted, with its name', async ({ owner, server }) => {
    const s = await freeStop(owner);
    const r = await owner.post('/api/places', { name: name(), lat: s.lat, lng: s.lng });
    expect(r.status).toBe(200);
    expect(r.data.radiusM).toBe(150);
    try {
      const q = `from=${s.day}&to=${s.day}`;
      await expect.poll(async () => (await owner.get(`/api/places/stats?${q}`)).data.find((p) => p.id === r.data.id)?.trips, { timeout: 20_000 }).toBeGreaterThan(0);
      const row = (await owner.get(`/api/places/stats?${q}`)).data.find((p) => p.id === r.data.id);
      expect(row.vehicles).toBeGreaterThan(0);
      expect(row.computing).toBe(false);
      expect((await owner.get(`/api/places/${r.data.id}/vehicles?${q}`)).data.some((v) => v.id === FLEET.parked)).toBe(true);
      expect((await owner.get(`/api/vehicles/${FLEET.parked}/places?${q}`)).data.find((p) => p.id === r.data.id).name).toBe(r.data.name);
      expect(server.get('SELECT COUNT(*) n FROM place_visits WHERE place_id = ?', r.data.id).n).toBeGreaterThan(0);
    } finally { await owner.del(`/api/places/${r.data.id}`); }
    expect(server.get('SELECT COUNT(*) n FROM place_visits WHERE place_id = ?', r.data.id).n).toBe(0);
  });

  test('a newly named site: past and today\'s reys there have its name everywhere at once, and lose it when it goes', async ({ owner, dispatcher, server }) => {
    // A truck of the test's own with fixed positions: the simulator stores positions only from when its server started.
    const id = 950000 + Math.floor(Math.random() * 40000);
    const SITE = { lat: 41.47, lng: 69.47 };
    const past = addDays(today(), -3);
    const todayStart = dayStart(today());
    const withToday = Date.now() - todayStart > 40 * 60e3; // just after midnight there's no room for a stop today yet
    server.run('INSERT INTO vehicles (id, name, active, in_gps, updated_at) VALUES (?, ?, 1, 0, ?)', id, `E2E ${uid()}`, Date.now());
    const pos = (t, status, at = SITE) => server.run("INSERT OR REPLACE INTO positions (vehicle_id, t, lat, lng, speed, course, status) VALUES (?, ?, ?, ?, 0, 0, ?)", id, t, at.lat, at.lng, status);
    const trips = [];
    const stop = (t) => { trips.push(trip(server, id, t - 60e3, t + 30 * 60e3)); for (let m = 0; m < 20; m += 2) pos(t + m * 60e3, 'stopped'); pos(t + 20 * 60e3, 'moving', { lat: 41.30, lng: 69.30 }); };
    stop(dayStart(past) + 9 * 3600e3);
    if (withToday) stop(Math.max(todayStart + 60e3, Date.now() - 2 * 3600e3));
    const n = withToday ? 2 : 1;
    const q = `from=${past}&to=${today()}`;
    const reysOf = async () => (await owner.get(`/api/analytics/vehicles?${q}`)).data.find((v) => v.id === id).trips;
    const named = async () => (await owner.get(`/api/trips?${q}&vehicle=${id}`)).data.trips.map((t) => t.destination.name);
    const st = openStream(server.url, owner.cookie);
    await st.ready;
    let made = null;
    try {
      const before = (await owner.get(`/api/analytics/overview?${q}`)).data.current.trips;
      expect(await reysOf(), 'reys, though the place has no name yet').toBe(n);
      expect(await named()).toEqual(Array(n).fill(null));
      await st.next('hello', { past: true });
      const t0 = Date.now();
      made = (await owner.post('/api/places', { name: name(), ...SITE })).data;
      expect(made.countsTrip, 'a reys unless the owner says not').toBe(true);
      await expect.poll(async () => (await owner.get('/api/places')).data.find((p) => p.id === made.id).computing, { timeout: 20_000 }).toBe(false);
      await expect.poll(() => st.events.some((e) => e.event === 'stats' && e.at >= t0), { message: 'open maps and pages are told to load their numbers again' }).toBe(true);
      expect(await reysOf()).toBe(n);
      expect(await named()).toEqual(Array(n).fill(made.name));
      expect((await owner.get(`/api/analytics/overview?${q}`)).data.current.trips).toBe(before);
      expect((await dispatcher.get(`/api/reports/vehicles?from=${past}&to=${past}`)).data.find((v) => v.id === id).trips, 'the Hisobot table, 3 days ago').toBe(1);
      const days = (await dispatcher.get(`/api/vehicles/${id}/days?${q}`)).data;
      expect(days.map((d) => d.trips)).toEqual(days.map((d) => (d.day === past || (withToday && d.day === today()) ? 1 : 0)));
      expect((await dispatcher.get('/api/vehicles')).data.find((v) => v.id === id).today.trips, "the map's reys today").toBe(withToday ? 1 : 0);
      expect((await owner.get(`/api/vehicles/${id}/places?${q}`)).data.find((p) => p.id === made.id).trips).toBe(n);
      await owner.del(`/api/places/${made.id}`);
      made = null;
      expect(await reysOf(), 'removed: the same reys, with no name').toBe(n);
      expect(await named()).toEqual(Array(n).fill(null));
    } finally {
      st.close();
      for (const x of trips) x.done();
      if (made) await owner.del(`/api/places/${made.id}`);
      server.run('DELETE FROM positions WHERE vehicle_id = ?', id);
      server.run('DELETE FROM daily_stats WHERE vehicle_id = ?', id);
      server.run('DELETE FROM vehicles WHERE id = ?', id);
    }
  });

  test('bad input is refused; the error says why', async ({ owner }) => {
    const ok = { name: name(), lat: 41.9, lng: 69.9 };
    for (const [body, status] of [[{ ...ok, name: '' }, 400], [{ ...ok, radiusM: 10 }, 400], [{ ...ok, radiusM: 99999 }, 400], [{ ...ok, lat: 'x' }, 400], [{ name: 'Yarim' }, 400], [{ ...ok, countsTrip: 'no' }, 400]]) {
      const r = await owner.post('/api/places', body);
      expect(r.status, JSON.stringify(body)).toBe(status);
      expect(r.data.error).toBeTruthy();
    }
    expect((await owner.patch('/api/places/999999', { name: 'x y' })).status).toBe(404);
    expect((await owner.del('/api/places/999999')).status).toBe(404);
    expect((await owner.get('/api/places/abc/vehicles')).status).toBe(400);
    expect((await owner.get('/api/places/999999/vehicles')).status).toBe(404);
    expect((await owner.get('/api/places/stats?from=2026-02-02&to=2026-01-01')).status).toBe(400);
  });

  test('the yard cannot be marked: it already has a name', async ({ owner }) => {
    const me = (await owner.get('/api/me')).data;
    const r = await owner.post('/api/places', { name: name(), lat: me.yard.lat, lng: me.yard.lng });
    expect(r.status).toBe(409);
    expect(r.data.error).toContain(me.yard.name);
  });

  test('every open page hears about a change', async ({ owner, server }) => {
    const st = openStream(server.url, owner.cookie);
    await st.ready;
    try {
      await st.next('hello', { past: true });
      const made = (await owner.post('/api/places', { name: name(), lat: 41.81, lng: 69.81 })).data;
      await st.next('places');
      await owner.del(`/api/places/${made.id}`);
      await st.next('places');
    } finally { st.close(); }
  });
});

test.describe('vehicle summary', () => {
  test('matches the Hisobot row for the same range', async ({ dispatcher }) => {
    const to = today(), from = addDays(to, -13);
    const s = (await dispatcher.get(`/api/vehicles/${FLEET.fuel}/summary?from=${from}&to=${to}`)).data;
    const row = (await dispatcher.get(`/api/reports/vehicles?from=${from}&to=${to}`)).data.find((v) => v.id === FLEET.fuel);
    expect(s.days).toBe(14);
    expect(s.fuelPer100).toBe(row.fuelPer100);
    expect(s.activeDays).toBe(row.activeDays);
    expect(s.utilization).toBe(Math.round((row.activeDays / row.days) * 100));
  });

  test('an unknown vehicle: 404; a bad id: 400', async ({ dispatcher }) => {
    expect((await dispatcher.get('/api/vehicles/999999/summary')).status).toBe(404);
    expect((await dispatcher.get('/api/vehicles/abc/summary')).status).toBe(400);
  });
});
