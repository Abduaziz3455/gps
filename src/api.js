'use strict';
/**
 * JSON API. Every route says who may call it: public, any logged-in user ('user'), or 'owner'.
 * State-changing requests must be JSON from our own origin (CSRF protection on top of SameSite cookies).
 */
const fs = require('node:fs');
const bus = require('./bus');
const T = require('./time');
const { Router, parseCookies, readJson, json, clientIp } = require('./http');
const { COOKIE, MAP_COOKIE, httpError } = require('./auth');
const { serveTile } = require('./tiles');
const { vehicleLabel, vehicleType, prettyPlate, plateKey } = require('./gps/normalize');
const { view: gateView } = require('./gate');
const { fromSensor } = require('./analytics');
const { Places } = require('./places');
const { Trips } = require('./trips');
const { PlateLinks } = require('./platelinks');
const { lastWay } = require('./way');
const { verify: verifyInitData } = require('./telegram/webapp');

const VEHICLE_TYPES = ['auto', 'mixer', 'dump', 'excavator', 'car', 'other'];
const CAPACITY_UNITS = ['m3', 't'];
const WAY_MS = T.DAY; // a truck standing longer than this: the way that brought it there is no news
/** What the owner wrote about a truck: model, one full load, driver. */
const details = (v) => ({ make: v.make || '', capacity: v.capacity ?? null, capacityUnit: v.capacity_unit || null, driver: v.driver || '' });

function buildApi(ctx) {
  const { h, config, auth, poller, gate, analytics, rules, push, gps, health: monitor } = ctx;
  const places = ctx.places || new Places({ h, config, log: ctx.log });
  const trips = ctx.trips || new Trips({ h, gps, places, config, log: ctx.log });
  const plateLinks = ctx.plateLinks || new PlateLinks({ h, analytics, trips, log: ctx.log });
  const r = new Router();

  // --- guards ----------------------------------------------------------------------------------
  const user = (req) => { if (!req.user) throw httpError(401, 'Tizimga kiring'); };
  /** Someone with an account of their own: a group member (src/telegram/mapgroups.js) has no password, link or push. */
  const account = (req) => { user(req); if (!req.user.id) throw httpError(403, "Buning uchun saytda hisob kerak"); };
  const owner = (req) => { user(req); if (req.user.role !== 'owner') throw httpError(403, "Bu bo'lim faqat rahbar uchun"); };
  /** A user, or a map group member in the mini app (src/telegram/mapgroups.js): the live map and nothing more. */
  const mapView = (req) => { if (!req.user && !req.viewer) throw httpError(401, 'Tizimga kiring'); };

  const range = (q, defDays = 7) => {
    const to = T.isDay(q.to) ? q.to : T.today();
    const from = T.isDay(q.from) ? q.from : T.addDays(to, -(defDays - 1));
    if (from > to) throw httpError(400, "Sana oralig'i noto'g'ri");
    if ((T.dayStart(to) - T.dayStart(from)) / T.DAY + 1 > 400) throw httpError(400, "Oraliq juda katta (400 kundan ko'p)");
    return { from, to };
  };
  /** A row limit from the query: positive, capped. (LIMIT -1 would mean "no limit" in SQLite.) */
  const limitParam = (v, def, max = 500) => { const n = Math.floor(Number(v)); return n > 0 ? Math.min(max, n) : def; };
  const intParam = (v, name) => { const n = Number(v); if (!Number.isInteger(n)) throw httpError(400, `${name} noto'g'ri`); return n; };

  // --- vehicles / live -------------------------------------------------------------------------
  const vehicleRows = () => h.all('SELECT * FROM vehicles WHERE active = 1 OR in_gps = 1');
  const liveView = (v, p) => ({
    id: v.id, label: vehicleLabel(v), gpsName: v.name, plate: v.plate ? prettyPlate(v.plate) : null, model: v.model,
    type: vehicleType(v), active: !!v.active, inGps: !!v.in_gps, cameraOnly: !!v.camera_only,
    lat: p?.lat ?? null, lng: p?.lng ?? null, speed: p?.speed ?? 0, course: p?.course ?? 0,
    status: p?.shown ?? p?.status ?? 'offline', recordTime: p?.recordTime ?? null, address: p?.address ?? '', inYard: !!p?.inYard,
    // Any yard, the main one or a place marked as a yard (TBB Hovli-2): "Hovlida" on the map. Worked out here too, so a
    // place just marked as a yard shows at once. inYard stays the main yard, where the gate cameras are.
    yard: p ? (p.inYard ? config.yard.name : places.yardAt(p.lat, p.lng)?.name ?? null) : null,
  });
  const vehiclesLive = () => {
    const day = T.today();
    const stats = new Map(h.all(`SELECT vehicle_id, km, ${fromSensor('fuel_used')} fuel, ${fromSensor('fuel_end')} level FROM daily_stats WHERE day = ?`, day).map((s) => [s.vehicle_id, s]));
    const reys = analytics.reys(day, day); // as on the Hisobot pages and in the Telegram reports
    const unnamed = new Map(); // of them, to places with no name yet
    for (const x of analytics.reysList(day, day)) if (x.placeId == null) unnamed.set(x.vehicleId, (unnamed.get(x.vehicleId) || 0) + 1);
    const lastGate = new Map(h.all(`SELECT g.* FROM gate_events g JOIN (SELECT vehicle_id, MAX(t) t FROM gate_events
      WHERE vehicle_id IS NOT NULL AND status != 'vetoed' GROUP BY vehicle_id) x ON x.vehicle_id = g.vehicle_id AND x.t = g.t`).map((g) => [g.vehicle_id, g]));
    return vehicleRows().filter((v) => v.active).map((v) => {
      const s = stats.get(v.id), g = lastGate.get(v.id);
      return {
        ...liveView(v, poller?.live.get(v.id)), driver: v.driver || '',
        today: { km: s ? Math.round(s.km * 10) / 10 : 0, trips: reys.get(v.id) || 0, unnamed: unnamed.get(v.id) || 0, fuel: s?.fuel ?? null, fuelLevel: s?.level ?? null },
        lastGate: g ? { id: g.id, t: g.t, direction: g.direction } : null,
      };
    });
  };

  /** For a map group member: no day's figures, no passes. */
  const vehiclesMap = () => vehicleRows().filter((v) => v.active).map((v) => liveView(v, poller?.live.get(v.id)));

  r.get('/api/vehicles', (req) => {
    mapView(req);
    return req.user ? vehiclesLive() : vehiclesMap();
  });

  /** Where this truck comes from and the way since, for the line on the map once it is pressed (src/way.js). */
  r.get('/api/vehicles/:id/way', (req, res, p) => {
    mapView(req);
    const now = Date.now();
    // A map group member: today's way only, as with the track.
    const from = req.user ? now - WAY_MS : Math.max(now - WAY_MS, T.dayStart(T.today()));
    const rows = h.all('SELECT t, lat, lng, status FROM positions WHERE vehicle_id = ? AND t > ? AND t <= ? ORDER BY t', intParam(p.id, 'id'), from, now);
    return lastWay(rows, { now, stopMs: config.gps.stopConfirmMinutes * 60e3, nameAt: (lat, lng) => places.known(lat, lng) });
  });

  r.get('/api/tiles/:z/:x/:y', (req, res, p) => { mapView(req); return serveTile(req, res, p, ctx); });
  r.get('/api/basemap/:v/:z/:x/:y', (req, res, p) => { mapView(req); if (!ctx.basemap) throw httpError(404, 'Topilmadi'); return ctx.basemap.serve(req, res, p); });

  r.patch('/api/vehicles/:id', async (req, res, p) => {
    owner(req);
    const id = intParam(p.id, 'id');
    if (!h.get('SELECT 1 FROM vehicles WHERE id = ?', id)) throw httpError(404, 'Transport topilmadi');
    const b = req.body;
    // Everything is checked first: a refused request changes nothing.
    if ('type' in b && !VEHICLE_TYPES.includes(b.type)) throw httpError(400, "Noto'g'ri tur");
    const text = (k) => { if (b[k] !== null && typeof b[k] !== 'string') throw httpError(400, `${k} noto'g'ri`); return b[k]; };
    let plate = null, display = null, fuelNorm = null, capacity = null;
    if ('plate' in b) {
      plate = plateKey(text('plate')) || null;
      if (plate && h.get('SELECT 1 FROM vehicles WHERE plate = ? AND id != ?', plate, id)) throw httpError(409, 'Bu raqam boshqa transportga biriktirilgan');
      if (plate && h.get('SELECT 1 FROM plate_links WHERE plate = ? AND vehicle_id IS NOT ?', plate, id)) throw httpError(409, 'Bu raqam boshqa transportga biriktirilgan');
    }
    if ('display' in b) display = text('display') ? b.display.slice(0, 40) : null;
    if ('fuelNorm' in b && b.fuelNorm !== null && b.fuelNorm !== '') {
      fuelNorm = Number(b.fuelNorm);
      if (!(fuelNorm > 0) || !Number.isFinite(fuelNorm)) throw httpError(400, "Norma musbat son bo'lishi kerak");
    }
    const make = 'make' in b ? (text('make') || '').trim().slice(0, 40) || null : null;
    const driver = 'driver' in b ? (text('driver') || '').trim().replace(/\s+/g, ' ').slice(0, 60) || null : null;
    if ('capacity' in b && b.capacity !== null && b.capacity !== '') {
      capacity = Number(b.capacity);
      if (!(capacity > 0) || !Number.isFinite(capacity)) throw httpError(400, "Sig'im musbat son bo'lishi kerak");
    }
    if ('capacityUnit' in b && !CAPACITY_UNITS.includes(b.capacityUnit)) throw httpError(400, "Sig'im birligi m3 yoki t bo'lishi kerak");
    h.tx(() => {
      if ('type' in b) h.run('UPDATE vehicles SET type = ? WHERE id = ?', b.type, id);
      if ('plate' in b) h.run('UPDATE vehicles SET plate = ? WHERE id = ?', plate, id);
      if ('display' in b) h.run('UPDATE vehicles SET display = ? WHERE id = ?', display, id);
      if ('fuelNorm' in b) h.run('UPDATE vehicles SET fuel_norm = ? WHERE id = ?', fuelNorm, id);
      if ('active' in b) h.run('UPDATE vehicles SET active = ? WHERE id = ?', b.active ? 1 : 0, id);
      if ('make' in b) h.run('UPDATE vehicles SET make = ? WHERE id = ?', make, id);
      if ('driver' in b) h.run('UPDATE vehicles SET driver = ? WHERE id = ?', driver, id);
      if ('capacity' in b) h.run('UPDATE vehicles SET capacity = ? WHERE id = ?', capacity, id);
      if ('capacityUnit' in b) h.run('UPDATE vehicles SET capacity_unit = ? WHERE id = ?', b.capacityUnit, id);
    });
    bus.emit('vehicles');
    const v = h.get('SELECT * FROM vehicles WHERE id = ?', id);
    return { ...liveView(v, poller?.live.get(id)), rawType: v.type, fuelNorm: v.fuel_norm, display: v.display, ...details(v) };
  });

  r.get('/api/vehicles/all', (req) => {
    owner(req);
    return h.all('SELECT * FROM vehicles ORDER BY active DESC, name').map((v) => ({
      id: v.id, gpsName: v.name, label: vehicleLabel(v), plate: v.plate ? prettyPlate(v.plate) : '', display: v.display || '', type: v.type,
      model: v.model, fuelNorm: v.fuel_norm, active: !!v.active, inGps: !!v.in_gps, cameraOnly: !!v.camera_only, ...details(v),
      linked: h.all('SELECT plate FROM plate_links WHERE vehicle_id = ? AND created = 0', v.id).map((l) => prettyPlate(l.plate)),
      learned: h.all('SELECT plate, hits FROM alias_hits WHERE vehicle_id = ? ORDER BY hits DESC LIMIT 3', v.id).map((a) => ({ plate: prettyPlate(a.plate), hits: a.hits })),
      // Camera reads matched to this vehicle by "same digits and letters": the likely real plate.
      suggestedPlate: v.plate ? null : (() => { const g = h.get("SELECT plate, COUNT(*) n FROM gate_events WHERE vehicle_id = ? AND identified_by = 'similar' GROUP BY plate ORDER BY n DESC LIMIT 1", v.id); return g ? prettyPlate(g.plate) : null; })(),
    }));
  });

  r.get('/api/vehicles/:id/track', (req, res, p) => {
    mapView(req);
    const id = intParam(p.id, 'id');
    // A map group member gets today's way only, as the site's map button shows it; past days stay with the users.
    const day = req.user && T.isDay(req.query.day) ? req.query.day : T.today();
    const from = T.dayStart(day), to = from + T.DAY;
    const pts = h.all('SELECT t, lat, lng, speed, course, status FROM positions WHERE vehicle_id = ? AND t >= ? AND t < ? ORDER BY t', id, from, to);
    // Stops: runs of non-moving samples lasting 5 min or more.
    const stops = [];
    let cur = null;
    for (const pt of pts) {
      if (pt.status !== 'moving') {
        if (!cur) cur = { start: pt.t, end: pt.t, lat: pt.lat, lng: pt.lng };
        else cur.end = pt.t;
      } else if (cur) {
        cur.end = pt.t;
        if (cur.end - cur.start >= 5 * 60e3) stops.push(cur);
        cur = null;
      }
    }
    if (cur && (Math.max(cur.end, Math.min(Date.now(), to)) - cur.start >= 5 * 60e3)) stops.push({ ...cur, end: null });
    return { day, points: pts.map((x) => [x.t, x.lat, x.lng, Math.round(x.speed), x.status[0]]), stops };
  });

  r.get('/api/vehicles/:id/days', (req, res, p) => {
    user(req);
    const id = intParam(p.id, 'id');
    const { from, to } = range(req.query, 14);
    return analytics.vehicleDays(id, from, to);
  });

  r.get('/api/vehicles/:id/summary', (req, res, p) => {
    user(req);
    const id = intParam(p.id, 'id');
    const { from, to } = range(req.query, 14);
    const s = analytics.vehicleSummary(id, from, to);
    if (!s) throw httpError(404, 'Transport topilmadi');
    return s;
  });

  r.get('/api/vehicles/:id/places', (req, res, p) => {
    user(req);
    const id = intParam(p.id, 'id');
    const { from, to } = range(req.query, 14);
    return places.ofVehicle(id, from, to);
  });

  r.get('/api/vehicles/:id/events', (req, res, p) => {
    user(req);
    const id = intParam(p.id, 'id');
    const { from, to } = range(req.query, 1);
    const a = T.dayStart(from), b = T.dayStart(to) + T.DAY;
    return {
      gate: h.all('SELECT * FROM gate_events WHERE vehicle_id = ? AND t >= ? AND t < ? ORDER BY t DESC LIMIT 500', id, a, b).map((g) => gateView(g, h)),
      fuel: h.all('SELECT * FROM fuel_events WHERE vehicle_id = ? AND t >= ? AND t < ? ORDER BY t DESC', id, a, b),
      alerts: h.all('SELECT * FROM alerts WHERE vehicle_id = ? AND t >= ? AND t < ? ORDER BY t DESC LIMIT 200', id, a, b).map((x) => rules.view(x)),
    };
  });

  const stopCache = new Map();
  r.get('/api/vehicles/:id/stops', async (req, res, p) => {
    user(req);
    const id = intParam(p.id, 'id');
    if (!gps) throw httpError(503, 'GPS ulanmagan');
    const day = T.isDay(req.query.day) ? req.query.day : T.today();
    if (h.get('SELECT camera_only c FROM vehicles WHERE id = ?', id)?.c) return { moves: [], stops: [] }; // no tracker to ask about
    const key = `${id}:${day}`;
    const hit = stopCache.get(key);
    if (hit && Date.now() - hit.at < (day === T.today() ? 5 * 60e3 : 3600e3)) return hit.data;
    const from = T.dayStart(day), to = Math.min(from + T.DAY, Date.now());
    const rows = await gps.moveStop([id], from, to);
    const row = rows.find((x) => Number(x.vehicleId) === id) || rows[0] || {};
    const data = {
      moves: (row.moves || []).map((m) => ({ start: T.parseApiTime(m.start), end: T.parseApiTime(m.end), km: Math.round((m.mileage || 0) * 10) / 10, duration: m.duration })),
      stops: (row.stops || []).map((s) => ({ start: T.parseApiTime(s.start), end: T.parseApiTime(s.end), duration: s.duration, address: s.address || '' })),
    };
    stopCache.set(key, { at: Date.now(), data });
    if (stopCache.size > 500) stopCache.delete(stopCache.keys().next().value);
    return data;
  });

  // --- places (areas named on the map): everyone reads, the owner marks ------------------------------
  r.get('/api/places', (req) => { mapView(req); return places.list(); });
  r.get('/api/places/common', (req) => { owner(req); return places.common(); }); // suggestions: only the owner can act on them
  r.post('/api/places/common/search', async (req) => { owner(req); await places.refreshCommon(); return places.common(); });
  r.post('/api/places/common/hide', (req) => { owner(req); places.hideCommon(req.body); return { ok: true }; });
  r.get('/api/places/common/ignored', (req) => { owner(req); return places.ignored(); });
  r.post('/api/places/common/restore', (req) => { owner(req); places.restoreCommon(req.body); return { ok: true }; });
  r.get('/api/places/stats', (req) => { user(req); const { from, to } = range(req.query); return places.stats(from, to); });
  r.get('/api/places/:id/vehicles', (req, res, p) => { user(req); const { from, to } = range(req.query); return places.vehiclesAt(intParam(p.id, 'id'), from, to); });
  r.post('/api/places', (req) => { owner(req); return places.create(req.body, req.user); });
  r.patch('/api/places/:id', (req, res, p) => { owner(req); return places.update(intParam(p.id, 'id'), req.body); });
  r.delete('/api/places/:id', (req, res, p) => { owner(req); places.remove(intParam(p.id, 'id')); return { ok: true }; });

  // --- trips ------------------------------------------------------------------------------------
  r.get('/api/trips', (req) => {
    user(req);
    const { from, to } = range(req.query, 1);
    const q = req.query;
    return trips.list({
      from, to,
      vehicle: q.vehicle ? intParam(q.vehicle, 'vehicle') : null,
      place: q.place ? intParam(q.place, 'place') : null,
      all: q.all === '1',
    });
  });

  // --- plates the cameras read that no vehicle has: only the owner decides --------------------------
  r.get('/api/plates/unknown', (req) => { owner(req); return plateLinks.unknown(); });
  r.get('/api/plates/decided', (req) => { owner(req); return plateLinks.decided(); });
  r.post('/api/plates/:plate/link', async (req, res, p) => {
    owner(req);
    const b = req.body;
    if (b.outside === true) return plateLinks.markOutside(p.plate, req.user);
    if (b.newTruck) {
      const type = b.newTruck.type ?? 'auto';
      if (!VEHICLE_TYPES.includes(type)) throw httpError(400, "Noto'g'ri tur");
      return plateLinks.addTruck(p.plate, { name: b.newTruck.name, type }, req.user);
    }
    return plateLinks.link(p.plate, intParam(b.vehicleId, 'vehicleId'), req.user);
  });
  r.delete('/api/plates/:plate/link', (req, res, p) => { owner(req); return plateLinks.undo(p.plate); });

  // --- gate ------------------------------------------------------------------------------------
  const gateEvents = (q) => {
    const where = [], args = [];
    if (T.isDay(q.from)) { where.push('t >= ?'); args.push(T.dayStart(q.from)); }
    if (T.isDay(q.to)) { where.push('t < ?'); args.push(T.dayStart(q.to) + T.DAY); }
    if (q.before && Number.isFinite(Number(q.before))) { where.push('t < ?'); args.push(Number(q.before)); }
    if (q.direction === 'in' || q.direction === 'out') { where.push('direction = ?'); args.push(q.direction); }
    if (q.vehicle) { where.push('vehicle_id = ?'); args.push(Number(q.vehicle)); }
    if (q.kind === 'fleet') where.push('vehicle_id IS NOT NULL');
    if (q.kind === 'outside') where.push('vehicle_id IS NULL');
    if (q.plate) { where.push('(plate LIKE ? OR plate_raw LIKE ?)'); const s = `%${plateKey(q.plate)}%`; args.push(s, s); }
    if (q.status === 'hidden') where.push("status = 'vetoed'");
    else if (q.status !== 'all') where.push("status != 'vetoed'");
    const limit = limitParam(q.limit, 100);
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = h.all(`SELECT * FROM gate_events ${clause} ORDER BY t DESC, id DESC LIMIT ?`, ...args, limit);
    if (rows.length === limit) {
      // The next page starts below this page's last time: events sharing that second must all be on this page.
      const last = rows[rows.length - 1];
      const seen = new Set(rows.map((g) => g.id));
      const ties = h.all(`SELECT * FROM gate_events ${clause ? `${clause} AND` : 'WHERE'} t = ? ORDER BY id DESC`, ...args, last.t);
      rows.push(...ties.filter((g) => !seen.has(g.id)));
    }
    return rows.map((g) => gateView(g, h));
  };
  r.get('/api/gate-events', (req) => { user(req); return gateEvents(req.query); });

  /**
   * Everything that went through the gates on one day, newest first: the fleet's trips out and back, by GPS, at both yards
   * (`kind` out | in), with the camera's photo where there is one; vehicles that aren't ours (`outside`); and what is
   * neither (`other`): moves from yard to yard, and passes the cameras saw that were no trip.
   */
  r.get('/api/passes', (req) => {
    user(req);
    const day = T.isDay(req.query.day) ? req.query.day : T.today();
    const from = T.dayStart(day);
    const events = new Map(h.all(`SELECT * FROM gate_events WHERE t >= ? AND t < ? ${req.query.all === '1' ? '' : "AND status != 'vetoed'"} ORDER BY t`, from - T.DAY, from + 2 * T.DAY).map((g) => [g.id, g]));
    const used = new Set();
    const list = trips.passes(day).map((x) => {
      const g = events.get(x.eventId);
      if (g) used.add(g.id);
      return { ...x, kind: x.moved ? 'other' : x.dir, event: g ? gateView(g, h) : null };
    });
    for (const g of events.values()) {
      if (used.has(g.id) || g.t < from || g.t >= from + T.DAY) continue;
      const e = gateView(g, h);
      list.push({ key: `e${g.id}`, t: g.t, dir: g.direction, kind: g.vehicle_id ? 'other' : 'outside', vehicleId: g.vehicle_id, label: e.vehicleLabel || e.plateText, type: e.vehicleType || 'unknown', yard: config.yard.name, moved: false, event: e });
    }
    return { day, passes: list.sort((a, b) => b.t - a.t) };
  });

  r.get('/api/gate-events/:id', (req, res, p) => {
    user(req);
    const row = h.get('SELECT * FROM gate_events WHERE id = ?', intParam(p.id, 'id'));
    if (!row) throw httpError(404, 'Hodisa topilmadi');
    return gateView(row, h);
  });

  /** Manual correction by a dispatcher: assign the right vehicle, or hide/restore an event. */
  r.patch('/api/gate-events/:id', (req, res, p) => {
    user(req);
    const id = intParam(p.id, 'id');
    const row = h.get('SELECT * FROM gate_events WHERE id = ?', id);
    if (!row) throw httpError(404, 'Hodisa topilmadi');
    const b = req.body;
    if ('vehicleId' in b) {
      const vid = b.vehicleId === null ? null : intParam(b.vehicleId, 'vehicleId');
      if (vid !== null && !h.get('SELECT 1 FROM vehicles WHERE id = ?', vid)) throw httpError(404, 'Transport topilmadi');
      h.run("UPDATE gate_events SET vehicle_id = ?, identified_by = ?, status = CASE WHEN ? IS NULL THEN 'outside' WHEN status IN ('outside','vetoed','pending') THEN 'confirmed' ELSE status END, status_note = ?, resolve_at = NULL WHERE id = ?",
        vid, vid ? 'manual' : null, vid, `Qo'lda: ${req.user.name}`, id);
    }
    if ('hidden' in b) {
      const { vehicle_id: vehicleNow } = h.get('SELECT vehicle_id FROM gate_events WHERE id = ?', id); // may just have changed above
      h.run("UPDATE gate_events SET status = ?, status_note = ?, resolve_at = NULL WHERE id = ?",
        b.hidden ? 'vetoed' : (vehicleNow ? 'confirmed' : 'outside'), `Qo'lda: ${req.user.name}`, id);
    }
    const ev = gateView(h.get('SELECT * FROM gate_events WHERE id = ?', id), h);
    bus.emit('gate:update', ev);
    return ev;
  });

  const sendJpeg = (res, file) => {
    if (!file || !fs.existsSync(file)) throw httpError(404, 'Rasm topilmadi');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
    return undefined;
  };

  r.get('/api/gate-events/:id/photo/:n', async (req, res, p) => {
    user(req);
    if (!gate) throw httpError(404, 'Kameralar ulanmagan');
    const id = intParam(p.id, 'id'), n = intParam(p.n, 'n');
    let file;
    try { file = await gate.photoFile(id, n); } catch (e) { throw httpError(502, `NVR: ${gate.safeError(e)}`); }
    return sendJpeg(res, file);
  });

  r.get('/api/push-image/:id', async (req, res, p) => {
    const id = intParam(p.id, 'id');
    if (!push.checkImage(id, req.query.exp, req.query.sig)) throw httpError(403, 'Taqiqlangan');
    return sendJpeg(res, await gate?.photoFile(id, 0));
  });

  /**
   * Who is in the yards now. The main yard (config, with the gate cameras): fleet vehicles with a live GPS signal by
   * GPS (the exit camera misses many plates, so camera presence alone would keep trucks "inside" for hours), the camera
   * entry giving the time when it falls within the GPS visit; without a signal, and for outside vehicles, the last
   * camera pass (entries older than 12 h without an exit are dropped). A truck whose signal went quiet in a yard still
   * stands there as far as anyone knows, unless a camera saw it leave since: `silent` says when it was last heard, in
   * the lists and the count alike, so that the yards and the trucks outside make up the whole fleet. `inside` is what the cameras confirm there,
   * `gpsOnly` the fleet GPS has there with no camera entry. The places marked as yards (TBB Hovli-2, where the fleet
   * stands since 30 Nov 2026) have no cameras: `others`, one list per yard place, by GPS alone.
   */
  const yard = () => {
    const now = Date.now();
    const rows = h.all("SELECT * FROM gate_events WHERE t >= ? AND status != 'vetoed' ORDER BY t", now - T.DAY);
    const last = new Map();
    for (const g of rows) {
      const key = g.vehicle_id ? `v${g.vehicle_id}` : g.plate_valid ? `p${g.plate}` : null;
      if (key) last.set(key, g);
    }
    const inside = [], gpsOnly = [];
    const others = new Map(places.yards().map((y) => [y.id, { id: y.id, name: y.name, list: [] }]));
    for (const v of h.all('SELECT * FROM vehicles WHERE active = 1')) {
      const p = poller?.live.get(v.id);
      const g = last.get(`v${v.id}`);
      const camIn = g && g.direction === 'in' ? g : null;
      const offline = !p || p.status === 'offline';
      const gone = offline && (!v.in_gps || (g?.direction === 'out' && g.t > (p?.recordTime ?? 0)));
      if (offline && camIn && now - camIn.t < 12 * 3600e3) {
        inside.push({ key: `v${v.id}`, vehicleId: v.id, label: vehicleLabel(v), fleet: true, cameraOnly: !!v.camera_only, gpsInYard: null, since: camIn.t, event: gateView(camIn, h) });
      } else if (p?.lat != null && !gone) {
        const silent = offline ? p.recordTime : null;
        if (!p.inYard) {
          const y = places.yardAt(p.lat, p.lng);
          if (y && others.has(y.id)) {
            others.get(y.id).list.push({ key: `v${v.id}`, vehicleId: v.id, label: vehicleLabel(v), fleet: true, cameraOnly: false, gpsInYard: true,
              since: places.stayStart(y.id, v.id, p.recordTime), silent, event: null });
          }
          continue;
        }
        const visit = poller.openVisit.get(v.id);
        const camOk = camIn && (!visit || camIn.t >= visit.enter_t - 10 * 60e3);
        const item = { key: `v${v.id}`, vehicleId: v.id, label: vehicleLabel(v), fleet: true, cameraOnly: false, gpsInYard: true,
          since: camOk ? camIn.t : visit?.enter_t ?? silent, silent, event: camOk ? gateView(camIn, h) : null };
        (camOk ? inside : gpsOnly).push(item);
      }
    }
    for (const [key, g] of last) {
      if (g.vehicle_id || g.direction !== 'in' || now - g.t > 12 * 3600e3) continue;
      const ev = gateView(g, h);
      inside.push({ key, vehicleId: null, label: ev.plateText, fleet: false, gpsInYard: null, since: g.t, event: ev });
    }
    inside.sort((a, b) => a.since - b.since);
    gpsOnly.sort((a, b) => a.since - b.since);
    const other = [...others.values()];
    for (const y of other) y.list.sort((a, b) => a.since - b.since);
    // The fleet in all the yards: what the tiles count.
    const fleet = inside.filter((x) => x.fleet).length + gpsOnly.length + other.reduce((n, y) => n + y.list.length, 0);
    return { main: config.yard.name, inside, gpsOnly, others: other, fleet };
  };
  r.get('/api/yard', (req) => { user(req); return yard(); });

  const todayNow = () => {
    const y = yard();
    const counts = { moving: 0, idle: 0, stopped: 0, offline: 0 };
    for (const v of vehiclesLive()) if (v.inGps) counts[v.status]++; // not camera-only ones, nor ones removed from GoGPS
    return { ...analytics.today(), insideFleet: y.fleet, insideOutside: y.inside.filter((x) => !x.fleet).length, status: counts };
  };
  r.get('/api/today', (req) => { user(req); return todayNow(); });

  // --- alerts ----------------------------------------------------------------------------------
  const openAlerts = () => h.get('SELECT COUNT(*) n FROM alerts WHERE acked_at IS NULL').n;
  r.get('/api/alerts', (req) => {
    user(req);
    const q = req.query;
    if (q.count) return { count: openAlerts() };
    const where = [], args = [];
    if (q.state === 'open') where.push('acked_at IS NULL');
    if (q.type) { where.push('type = ?'); args.push(String(q.type)); }
    if (q.vehicle) { where.push('vehicle_id = ?'); args.push(Number(q.vehicle)); }
    const limit = limitParam(q.limit, 200);
    return h.all(`SELECT * FROM alerts ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY t DESC LIMIT ?`, ...args, limit).map((a) => rules.view(a));
  });
  const acker = (req) => [req.user.id, req.user.id ? null : req.user.name];
  r.post('/api/alerts/:id/ack', (req, res, p) => {
    user(req);
    h.run('UPDATE alerts SET acked_by = ?, acked_name = ?, acked_at = ? WHERE id = ? AND acked_at IS NULL', ...acker(req), Date.now(), intParam(p.id, 'id'));
    const a = rules.view(h.get('SELECT * FROM alerts WHERE id = ?', intParam(p.id, 'id')) || httpErrorRow());
    bus.emit('alert:update', a);
    return a;
  });
  r.post('/api/alerts/ack-all', (req) => {
    user(req);
    // `ids`: only these (a truck's or a kind's, on the site); without it every open one.
    const { ids } = req.body;
    if (ids !== undefined && (!Array.isArray(ids) || ids.length > 1000 || !ids.every(Number.isInteger))) throw httpError(400, "ids noto'g'ri");
    const n = h.run(`UPDATE alerts SET acked_by = ?, acked_name = ?, acked_at = ? WHERE acked_at IS NULL${ids ? ' AND id IN (SELECT value FROM json_each(?))' : ''}`,
      ...acker(req), Date.now(), ...(ids ? [JSON.stringify(ids)] : [])).changes;
    bus.emit('alert:update', null);
    return { acked: n };
  });

  // --- analytics & reports -----------------------------------------------------------------------
  r.get('/api/analytics/overview', (req) => { owner(req); const { from, to } = range(req.query); return analytics.overview(from, to); });
  r.get('/api/analytics/series', (req) => { owner(req); const { from, to } = range(req.query, 30); return analytics.series(from, to); });
  r.get('/api/analytics/vehicles', (req) => { owner(req); const { from, to } = range(req.query); return analytics.byVehicle(from, to); });
  r.get('/api/reports/vehicles', (req) => { user(req); const { from, to } = range(req.query, 1); return analytics.report(from, to); });
  r.post('/api/analytics/recompute', async (req) => {
    owner(req);
    const day = T.isDay(req.body.day) ? req.body.day : T.today();
    await analytics.rollup(day);
    return { ok: true, day };
  });

  // --- users -----------------------------------------------------------------------------------
  r.get('/api/users', (req) => { owner(req); return auth.users(); });
  r.post('/api/users', (req) => { owner(req); return auth.createUser(req.body); });
  r.patch('/api/users/:id', (req, res, p) => { owner(req); return auth.updateUser(intParam(p.id, 'id'), req.body, req.user); });
  r.delete('/api/users/:id', (req, res, p) => { owner(req); auth.deleteUser(intParam(p.id, 'id'), req.user); return { ok: true }; });
  r.delete('/api/users/:id/telegram', (req, res, p) => { owner(req); return auth.telegramUnlink(intParam(p.id, 'id')); });

  // --- session ---------------------------------------------------------------------------------
  const setCookie = (res, name, value, maxAgeS) => {
    const secure = config.env === 'production' ? '; Secure' : '';
    const prev = res.getHeader('Set-Cookie');
    res.setHeader('Set-Cookie', [...(prev ? [].concat(prev) : []), `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${secure}`]);
  };
  const cookie = (res, value, maxAgeS) => setCookie(res, COOKIE, value, maxAgeS);
  r.post('/api/auth/login', (req, res) => {
    const s = auth.login(req.body.username, req.body.password, { ip: clientIp(req), ua: req.headers['user-agent'] });
    cookie(res, s.token, Math.floor((s.expires - Date.now()) / 1000));
    return { user: s.user };
  });
  r.post('/api/auth/logout', (req, res) => {
    auth.logout(req.cookies[COOKIE]);
    cookie(res, '', 0);
    return { ok: true };
  });

  // --- Telegram mini app (docs/telegram-mini-app-plan.md): Telegram's signed initData instead of the password ----
  const tgCookie = (res, s) => cookie(res, s.token, Math.floor((s.expires - Date.now()) / 1000));
  const tgUser = (req) => verifyInitData(req.body.initData, config.telegram.token);
  /**
   * What the mini app's first screen shows, in the answer to its login: one round trip instead of five in a row, each
   * through the tunnel to the home server. `u` null: a member of a map-only group, who gets the map's data and nothing else.
   */
  const firstScreen = (u) => (u
    ? { me: meView(u), vehicles: vehiclesLive(), places: places.list(), today: todayNow(), health: health(), unacked: openAlerts(),
      events: gateEvents({ from: T.today(), limit: 3 }) }
    : { me: meView(null), vehicles: vehiclesMap(), places: places.list() });
  const withScreen = (req, answer, u) => (req.body.screen ? { ...answer, screen: firstScreen(u) } : answer);
  const endViewer = (req, res) => { if (req.cookies[MAP_COOKIE]) { auth.endViewer(req.cookies[MAP_COOKIE]); setCookie(res, MAP_COOKIE, '', 0); } };
  r.post('/api/auth/telegram', async (req, res) => {
    const tg = tgUser(req);
    auth.logout(req.cookies[COOKIE]); // this phone may still hold another Telegram account's session
    endViewer(req, res);
    const s = auth.telegramLogin(tg, { ip: clientIp(req), ua: req.headers['user-agent'] });
    if (s) { tgCookie(res, s); return withScreen(req, { linked: true, user: s.user, startParam: tg.startParam }, s.user); }
    cookie(res, '', 0);
    // No account, but in a group that may open the app: as a dispatcher, or the map alone.
    const group = ctx.telegram ? await ctx.telegram.mapAccess(tg.id) : null;
    if (group) {
      const v = auth.startViewer(tg.id, group, { name: tg.name });
      setCookie(res, MAP_COOKIE, v.token, Math.floor((v.expires - Date.now()) / 1000));
      const member = auth.viewer(v.token)?.user;
      if (member) return withScreen(req, { linked: true, user: member, startParam: tg.startParam }, member);
      return withScreen(req, { linked: false, viewer: true, telegram: { name: tg.name }, startParam: tg.startParam }, null);
    }
    return { linked: false, telegram: { name: tg.name }, startParam: tg.startParam };
  });
  r.post('/api/auth/telegram/link', (req, res) => {
    const tg = tgUser(req);
    const s = auth.telegramLink(tg, req.body.username, req.body.password, { ip: clientIp(req), ua: req.headers['user-agent'] });
    endViewer(req, res);
    tgCookie(res, s);
    return withScreen(req, { linked: true, user: s.user, startParam: tg.startParam }, s.user);
  });
  r.delete('/api/me/telegram', (req, res) => {
    account(req);
    const u = auth.telegramUnlink(req.user.id);
    if (!auth.session(req.cookies[COOKIE])) cookie(res, '', 0); // it was the mini app's own session
    return u;
  });

  /** The signed-in user, or null for a map group member. */
  const meView = (u) => {
    const basemap = ctx.basemap?.version() ?? null; // null: no map file, OpenStreetMap's pictures instead
    if (!u) return { user: null, viewer: true, yard: config.yard, basemap, gps: !!poller, offlineMinutes: config.gps.offlineMinutes };
    return {
      user: u,
      yard: config.yard,
      basemap,
      pushKey: push.publicKey,
      cameras: !!gate,
      gps: !!poller,
      offlineMinutes: config.gps.offlineMinutes,
      mock: config.mock,
    };
  };
  r.get('/api/me', (req) => { mapView(req); return meView(req.user); });
  r.post('/api/me/password', (req) => {
    account(req);
    auth.checkPassword(req.user.id, req.body.current);
    auth.updateUser(req.user.id, { password: req.body.password ?? null }); // missing: refused by the password rules
    return { ok: true, relogin: true };
  });

  // --- push ------------------------------------------------------------------------------------
  r.post('/api/push/subscribe', (req) => { account(req); return push.subscribe(req.user, req.body.subscription, req.body.prefs, req.headers['user-agent']); });
  r.post('/api/push/prefs', (req) => { account(req); return push.updatePrefs(req.user, String(req.body.endpoint || ''), req.body.prefs); });
  r.post('/api/push/status', (req) => { account(req); return push.get(String(req.body.endpoint || ''), req.user) || { endpoint: null }; });
  r.post('/api/push/unsubscribe', (req) => { account(req); push.unsubscribe(req.user, String(req.body.endpoint || '')); return { ok: true }; });
  r.post('/api/push/test', async (req) => {
    account(req);
    const ep = String(req.body.endpoint || '');
    await push.broadcast({ title: '🔔 Sinov xabari', body: 'Bildirishnomalar ishlayapti', tag: 'test', url: '/#/sozlamalar', kind: 'test' },
      (prefs, role, sub) => sub.user_id === req.user.id && (!ep || sub.endpoint === ep));
    return { ok: true };
  });

  // --- system ----------------------------------------------------------------------------------
  const health = () => ({
    time: Date.now(),
    gps: poller ? { lastOk: poller.lastOk || null, error: poller.lastError, vehicles: poller.live.size } : null,
    nvr: gate ? gate.health() : null,
    rollupAt: h.kvGet('rollup_at'),
    status: monitor ? monitor.summary() : null, // plain-language state of each part + active problems
  });
  r.get('/api/health', (req) => { user(req); return health(); });
  r.get('/api/system', (req) => {
    owner(req);
    const count = (t) => h.get(`SELECT COUNT(*) n FROM ${t}`).n;
    return {
      ...health(),
      counts: { positions: count('positions'), gateEvents: count('gate_events'), alerts: count('alerts'), users: count('users'), pushSubscriptions: count('push_subscriptions'), daysOfStats: h.get('SELECT COUNT(DISTINCT day) n FROM daily_stats').n },
      push: { sent: push.sent, failed: push.failed },
      telegram: ctx.telegram ? ctx.telegram.summary() : null,
      topViews: gate?.topView ? { ...gate.topViewStats(), ...gate.topView.health?.() } : null,
      dbBytes: (() => { try { return fs.statSync(require('node:path').join(config.dataDir, 'dispatcher.db')).size; } catch { return null; } })(),
      config: { yard: config.yard, cameras: config.nvr.cameras, offlineMinutes: config.gps.offlineMinutes, longStopMinutes: config.rules.longStopMin, workHours: config.rules.workHours },
      uptimeS: Math.round(process.uptime()),
    };
  });

  // --- live stream (SSE) -----------------------------------------------------------------------
  r.get('/api/stream', (req, res) => {
    mapView(req);
    const viewer = !req.user;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    res.write('retry: 5000\n\n');
    send('hello', { time: Date.now() });
    const vehiclesById = () => new Map(vehicleRows().map((v) => [v.id, v]));
    let vmap = vehiclesById();
    const handlers = {
      positions: (list) => send('positions', list.map((p) => { const v = vmap.get(p.id); return v && v.active ? liveView(v, p) : null; }).filter(Boolean)),
      vehicles: () => { vmap = vehiclesById(); send('vehicles', {}); },
      places: () => send('places', {}),
      trips: () => send('trips', {}),
      stats: (s) => send('stats', s),
      gate: (ev) => send('gate', ev),
      'gate:update': (ev) => send('gate:update', ev),
      alert: (a) => send('alert', a),
      'alert:update': (a) => send('alert:update', a),
      health: () => send('health', health()),
    };
    // A map group member gets where the trucks are, and nothing about the gate, alerts or the day's figures.
    if (viewer) for (const k of Object.keys(handlers)) if (!['positions', 'vehicles', 'places'].includes(k)) delete handlers[k];
    for (const [k, fn] of Object.entries(handlers)) bus.on(k, fn);
    const ping = setInterval(() => res.write(': ping\n\n'), 25e3);
    const healthTick = viewer ? null : setInterval(() => send('health', health()), 30e3);
    // Ends with the session, and when the group's access changes: the app then asks again who it is.
    const grouped = viewer || !!req.user.group;
    const token = req.cookies[grouped ? MAP_COOKIE : COOKIE];
    const allowed = () => { if (!grouped) return auth.session(token); const g = auth.viewer(token); return g && !g.user === viewer; };
    const sessionTick = setInterval(() => { if (!allowed()) { cleanup(); res.end(); } }, 5e3);
    const cleanup = () => {
      clearInterval(ping);
      clearInterval(healthTick);
      clearInterval(sessionTick);
      for (const [k, fn] of Object.entries(handlers)) bus.off(k, fn);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    return undefined;
  });

  return r;
}

function httpErrorRow() { throw httpError(404, 'Topilmadi'); }

/** Wraps the router: auth from cookie, JSON body, CSRF check, errors -> JSON. */
function apiHandler(ctx, router) {
  const { auth, config } = ctx;
  const hostOf = (origin) => { try { return new URL(origin).host; } catch { return null; } };
  return async (req, res, url) => {
    try {
      req.query = Object.fromEntries(url.searchParams);
      req.cookies = parseCookies(req.headers.cookie);
      req.user = auth.session(req.cookies[COOKIE]);
      req.viewer = req.user ? null : auth.viewer(req.cookies[MAP_COOKIE]);
      if (req.viewer?.user) { req.user = req.viewer.user; req.viewer = null; } // a group with full access: a dispatcher
      const m = router.match(req.method, url.pathname);
      if (!m) return json(res, 404, { error: 'Topilmadi' });
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const origin = req.headers.origin;
        const host = req.headers['x-forwarded-host'] || req.headers.host;
        const allowed = origin && (origin === config.publicOrigin || hostOf(origin) === host);
        if (origin && !allowed) throw httpError(403, "Ruxsat yo'q (origin)");
        if (!/^application\/json/.test(req.headers['content-type'] || '') && req.headers['content-length'] !== '0' && req.headers['content-length']) {
          throw httpError(415, 'JSON kutilgan');
        }
        req.body = await readJson(req);
        if (req.body === null || typeof req.body !== 'object' || Array.isArray(req.body)) throw httpError(400, "JSON obyekt kutilgan");
      } else req.body = {};
      const out = await m.handlers[0](req, res, m.params);
      if (out !== undefined && !res.headersSent) json(res, 200, out);
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) ctx.log.error?.(`${req.method} ${url.pathname}: ${e.stack || e.message}`);
      if (!res.headersSent) json(res, status, { error: status >= 500 && !e.status ? 'Server xatosi' : e.message });
      else res.end();
    }
  };
}

module.exports = { buildApi, apiHandler, VEHICLE_TYPES };
