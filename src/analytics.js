'use strict';
/**
 * Reys: visits to the places the owner named, from GPS (src/places.js), leaving out places marked "Reys hisoblanmaydi".
 * The same count as the Telegram reports. The gate cameras used to count them (max of exits and entries a day), but
 * they were down for weeks after the move to the home server (0 reys from 26 Nov 2026 while GPS had 20-40 a day), so
 * the owner asked for GPS everywhere (9 Dec 2026). The cameras' exits and entries stay in daily_stats (trips_out,
 * trips_in): a truck with no tracker has nothing else. Reys are counted when a page asks, not in the rollup: naming a
 * place or changing its radius rebuilds its past visits, and past days are rolled up only once.
 *
 * Leaving and coming back (today's exits and entries, the first exit of a day, turnaround) come from the trip record
 * (src/trips.js): it sees both yards, the main one and TBB Hovli-2, where the fleet stands since 30 Nov 2026 and which
 * has no cameras. The gate cameras saw no fleet pass at all on 8-10 Dec 2026 while the trip record had 19-44 trips a day.
 *
 * Analytics: per-vehicle daily totals (rollups) and the queries behind the dashboards.
 *
 * A day's totals come from three GoGPS reports for the whole fleet (mileage + engine hours, fuel, refuels and
 * drains) plus local tables (gate events, positions). Today is recomputed every 10 min; past days once.
 * Pages read only SQLite, so they are instant and never touch the GPS rate limit.
 */
const bus = require('./bus');
const T = require('./time');
const { vehicleLabel, vehicleType, prettyPlate, normalizeFuelEvent } = require('./gps/normalize');
const { reysIn, MIN_UNNAMED_MS } = require('./reys');

const COUNTED = "('confirmed','unconfirmed','history')"; // real passes (vetoed maneuvers and pending excluded)
const TURNAROUND_MAX_MS = 12 * 3600e3;

/**
 * Trips of active vehicles that touch [start, end) (ms), leaving out the ones that never got away from the plant or went
 * from one yard to the other (`near`: no delivery). Their `start_t` or `end_t` may be null (an exit or return not seen).
 */
const TRIPS_IN = `SELECT x.vehicle_id, x.start_t, x.end_t FROM trips x JOIN vehicles v ON v.id = x.vehicle_id AND v.active = 1
  WHERE x.near = 0 AND ((x.start_t >= ? AND x.start_t < ?) OR (x.end_t >= ? AND x.end_t < ?))`;

/**
 * Engine time that can't be: GoGPS gives 39895, 39896 and 39897 (10 834, 10 835 and 10 861 HDA) 24.0 h of it on every
 * day since 10 Nov 2026, standing in the yard or not, so their trackers' ignition input isn't wired to the ignition. No
 * mixer runs 23 h in a day. Such a truck-day has no known engine or idle time (NULL, "—" on the pages), and neither has
 * today after such a yesterday; the rest of the day (km, reys, fuel) is right.
 */
const ALWAYS_ON_S = 23 * 3600;

/**
 * SQL for a column of daily_stats that comes from the fuel sensor, NULL on a day the truck drove and used nothing: its
 * sensor is stuck (85 450 KBA's says 143.22 L since 15 Dec 2026, 220 km on 0 L on the 21st). Counted as 0 L it pulled the
 * fleet's L/100 km from 76 down to 52.
 */
const fromSensor = (column) => `CASE WHEN fuel_used = 0 AND km >= 20 THEN NULL ELSE ${column} END`;

/**
 * "Usual" on Bugun: the middle of the last 14 days' reys by this time of day. The middle, not the average: between 27 Nov
 * and 24 Dec 2026 a day had 5 to 96. Not by weekday: those days show no pattern (Sundays 34, 9, 16 and 53).
 */
const USUAL_DAYS = 14;
const USUAL_MIN_DAYS = 5; // fewer with any reys: nothing is usual yet
const MIN_NAMED_MS = 5 * 60e3; // a visit is known after standing this long (src/places.js)

const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
const hours = (s) => (s == null ? null : r1(s / 3600));

/**
 * `d`: daily_stats for [from, to] with each vehicle-day's reys (src/reys.js, handed in as JSON), for a query to start with. A day with reys but no
 * row there yet (a rollup still to come) is in it all the same, so the totals are always the Telegram report's. A truck
 * with no tracker (`camera_only`, section 6c of docs/ARCHITECTURE.md) has nothing but the cameras: max(exits, entries).
 */
const DAYS = `WITH r AS (SELECT value ->> '$[0]' vehicle_id, value ->> '$[1]' day, COUNT(*) reys FROM json_each(?) GROUP BY 1, 2),
  d AS (SELECT COALESCE(s.day, r.day) day, COALESCE(s.vehicle_id, r.vehicle_id) vehicle_id, COALESCE(s.km, 0) km,
    CASE WHEN s.always_on THEN NULL ELSE COALESCE(s.engine_s, 0) END engine_s,
    CASE WHEN s.always_on THEN NULL ELSE COALESCE(s.idle_s, 0) END idle_s, ${fromSensor('s.fuel_used')} fuel_used, COALESCE(s.refuel_l, 0) refuel_l,
    COALESCE(s.drain_l, 0) drain_l, s.odometer, COALESCE(s.trips_out, 0) trips_out, COALESCE(s.trips_in, 0) trips_in,
    s.turnaround_s, s.yard_s, s.max_speed, s.first_out, s.last_in,
    COALESCE(r.reys, 0) + CASE WHEN s.vehicle_id IN (SELECT id FROM vehicles WHERE camera_only = 1) THEN MAX(s.trips_out, s.trips_in) ELSE 0 END reys
    FROM (SELECT t.*, t.engine_s > ${ALWAYS_ON_S} OR (t.day = ? AND EXISTS (SELECT 1 FROM daily_stats y
        WHERE y.vehicle_id = t.vehicle_id AND y.day = date(t.day, '-1 day') AND y.engine_s > ${ALWAYS_ON_S})) always_on
      FROM daily_stats t WHERE t.day BETWEEN ? AND ?) s FULL JOIN r ON r.vehicle_id = s.vehicle_id AND r.day = s.day)`;

class Analytics {
  constructor({ h, gps, config, log = console }) {
    this.h = h;
    this.gps = gps;
    this.cfg = config;
    this.log = log;
    this.timer = null;
  }

  // --- rollups ---------------------------------------------------------------------------------

  /** Gate-derived columns for a day, from local tables only. */
  gateStats(day) {
    const from = T.dayStart(day), to = from + T.DAY;
    const out = new Map();
    const get = (id) => {
      if (!out.has(id)) out.set(id, { trips_out: 0, trips_in: 0, first_out: null, last_in: null, yard_s: null, turnaround_s: null, max_speed: null });
      return out.get(id);
    };
    const evs = this.h.all(`SELECT vehicle_id, direction, t, stay_s FROM gate_events
      WHERE vehicle_id IS NOT NULL AND status IN ${COUNTED} AND t >= ? AND t < ? ORDER BY t`, from, to);
    for (const e of evs) {
      const s = get(e.vehicle_id);
      if (e.direction === 'out') {
        s.trips_out++;
        if (s.first_out == null) s.first_out = e.t;
        if (e.stay_s) s.yard_s = (s.yard_s || 0) + e.stay_s;
      } else {
        s.trips_in++;
        s.last_in = e.t;
      }
    }
    // Turnaround: each exit to the same vehicle's next entry (within 12 h; may fall on the next day).
    const outs = evs.filter((e) => e.direction === 'out');
    const sums = new Map();
    for (const e of outs) {
      const next = this.h.get(`SELECT MIN(t) t FROM gate_events WHERE vehicle_id = ? AND direction = 'in'
        AND status IN ${COUNTED} AND t > ? AND t < ?`, e.vehicle_id, e.t, e.t + TURNAROUND_MAX_MS)?.t;
      if (next) {
        const a = sums.get(e.vehicle_id) || [0, 0];
        sums.set(e.vehicle_id, [a[0] + (next - e.t) / 1000, a[1] + 1]);
      }
    }
    for (const [id, [sum, n]] of sums) get(id).turnaround_s = Math.round(sum / n);
    for (const r of this.h.all('SELECT vehicle_id, MAX(speed) s FROM positions WHERE t >= ? AND t < ? GROUP BY vehicle_id', from, to)) {
      get(r.vehicle_id).max_speed = r.s;
    }
    return out;
  }

  /**
   * GoGPS's totals for [from, to] (ms) of the vehicles it follows, one period: km, engine and idle time, odometer, fuel
   * used and levels, refuels and drains (with each fuel event).
   */
  async fromGps(gpsIds, from, to) {
    const gps = new Map();
    const g = (id) => { if (!gps.has(id)) gps.set(id, { refuel_l: 0, drain_l: 0 }); return gps.get(id); };
    const fuelEvents = [];
    const [mil, fuel, inout] = await Promise.all([
      this.gps.mileage(gpsIds, from, to, 86400),
      this.gps.fuel(gpsIds, from, to, 86400),
      this.gps.fuelInOut(gpsIds, from, to),
    ]);
    for (const v of mil) {
      const ps = v.periods || [];
      const s = g(Number(v.vehicleId));
      s.km = ps.reduce((a, p) => a + (Number(p.mileage) || 0), 0);
      s.engine_s = ps.reduce((a, p) => a + (Number(p.motohours) || 0), 0);
      s.idle_s = ps.reduce((a, p) => a + (Number(p.idlingTime) || 0), 0);
      const last = ps[ps.length - 1];
      s.odometer = last && Number(last.mileageEnd) ? Number(last.mileageEnd) : null;
    }
    for (const v of fuel) {
      const ps = v.periods || [];
      const used = ps.reduce((a, p) => a + (Number(p.fuelConsumption) || 0), 0);
      const start = Number(ps[0]?.fuelLevelStart) || 0, end = Number(ps[ps.length - 1]?.fuelLevelEnd) || 0;
      if (used || start || end) Object.assign(g(Number(v.vehicleId)), { fuel_used: used, fuel_start: start, fuel_end: end });
    }
    for (const v of inout) {
      for (const f of v.fuels || []) {
        const e = normalizeFuelEvent(f);
        if (!e) continue;
        const s = g(Number(v.vehicleId));
        if (e.kind === 'refuel') s.refuel_l += e.litres; else s.drain_l += e.litres;
        fuelEvents.push({ vehicle_id: Number(v.vehicleId), ...e });
      }
    }
    return { gps, fuelEvents };
  }

  /**
   * km and fuel drained in [from, to] (ms) for every vehicle GoGPS follows, asked now and not stored: the evening
   * report's 00:00 to 20:00, while the day's stored totals go on growing. null without GoGPS.
   */
  async totals(from, to) {
    const ids = this.h.all('SELECT id FROM vehicles WHERE in_gps = 1').map((r) => r.id);
    if (!this.gps || !ids.length || to <= from) return null;
    return (await this.fromGps(ids, from, to)).gps;
  }

  /** Recompute one day. `withGps` false: only the gate/positions columns (no GoGPS requests). */
  async rollup(day, { withGps = true } = {}) {
    // Trucks with no tracker are counted by the cameras, and GoGPS isn't asked about them.
    const ids = this.h.all('SELECT id FROM vehicles WHERE in_gps = 1 OR camera_only = 1').map((r) => r.id);
    const gpsIds = this.h.all('SELECT id FROM vehicles WHERE in_gps = 1').map((r) => r.id);
    if (!ids.length) return;
    const from = T.dayStart(day), to = Math.min(from + T.DAY, Date.now());
    const { gps, fuelEvents } = withGps && this.gps && to > from && gpsIds.length ? await this.fromGps(gpsIds, from, to) : { gps: new Map(), fuelEvents: [] };
    const gate = this.gateStats(day);
    const now = Date.now();
    this.h.tx(() => {
      for (const id of ids) {
        const a = gps.get(id) || {}, b = gate.get(id) || {};
        const prev = this.h.get('SELECT * FROM daily_stats WHERE day = ? AND vehicle_id = ?', day, id);
        const keep = (k, d) => (k in a ? a[k] : prev ? prev[k] : d);
        this.h.run(`INSERT OR REPLACE INTO daily_stats (day, vehicle_id, km, engine_s, idle_s, fuel_used, fuel_start, fuel_end,
          refuel_l, drain_l, odometer, trips_out, trips_in, turnaround_s, yard_s, max_speed, first_out, last_in, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        day, id, keep('km', 0), Math.round(keep('engine_s', 0)), Math.round(keep('idle_s', 0)), keep('fuel_used', null),
        keep('fuel_start', null), keep('fuel_end', null), withGps ? a.refuel_l || 0 : prev?.refuel_l || 0,
        withGps ? a.drain_l || 0 : prev?.drain_l || 0, keep('odometer', null),
        b.trips_out || 0, b.trips_in || 0, b.turnaround_s ?? null, b.yard_s ?? null, b.max_speed ?? null,
        b.first_out ?? null, b.last_in ?? null, withGps ? now : prev?.updated_at || 0);
      }
      // GoGPS reports a refuel or drain while it is still going on, under the same start time, and its litres grow in
      // later reads (16 Dec 2026: a drain read as 83 L at first, 106 L by the end). Each read keeps the latest amount.
      for (const f of fuelEvents) {
        const had = this.h.get('SELECT litres FROM fuel_events WHERE vehicle_id = ? AND t = ? AND kind = ?', f.vehicle_id, f.t, f.kind);
        if (!had) {
          this.h.run('INSERT INTO fuel_events (vehicle_id, t, kind, litres) VALUES (?, ?, ?, ?)', f.vehicle_id, f.t, f.kind, f.litres);
          bus.emit('fuel', f);
        } else if (had.litres !== f.litres) {
          this.h.run('UPDATE fuel_events SET litres = ? WHERE vehicle_id = ? AND t = ? AND kind = ?', f.litres, f.vehicle_id, f.t, f.kind);
          if (Math.round(had.litres) !== Math.round(f.litres)) bus.emit('fuel:update', { ...f, was: had.litres });
        }
      }
    });
    // Open maps show today's trips and km from /api/vehicles: tell them to load it again.
    if (day === T.today()) bus.emit('stats', { day });
  }

  /**
   * Days in the last `days` that were never computed after they ended. Only vehicles still followed count: a rollup
   * leaves the rows of a removed vehicle as they were, so they would keep their day stale for good (from 9 Nov 2026
   * that day was asked of GoGPS again every 10 minutes).
   */
  staleDays(days) {
    const today = T.today();
    const out = [];
    for (let i = days; i >= 1; i--) {
      const d = T.addDays(today, -i);
      const r = this.h.get(`SELECT MIN(s.updated_at) u FROM daily_stats s JOIN vehicles v ON v.id = s.vehicle_id
        WHERE s.day = ? AND (v.in_gps = 1 OR v.camera_only = 1)`, d);
      if (!r || !r.u || r.u < T.dayStart(d) + T.DAY + 20 * 60e3) out.push(d);
    }
    return out;
  }

  /**
   * Past days whose stored refuels or drains don't add up to the day's totals: until 16 Dec 2026 an event kept the
   * litres of the first read, often taken while the fuel was still going in or out. Reading the day again fixes it.
   */
  fuelMismatchDays() {
    return this.h.all(`SELECT DISTINCT s.day FROM daily_stats s
      LEFT JOIN (SELECT vehicle_id, date((t + ?) / 1000, 'unixepoch') day,
          SUM(CASE kind WHEN 'refuel' THEN litres ELSE 0 END) r, SUM(CASE kind WHEN 'drain' THEN litres ELSE 0 END) d
        FROM fuel_events GROUP BY 1, 2) f ON f.vehicle_id = s.vehicle_id AND f.day = s.day
      WHERE s.day < ? AND (ABS(s.refuel_l - COALESCE(f.r, 0)) > 0.5 OR ABS(s.drain_l - COALESCE(f.d, 0)) > 0.5)
      ORDER BY s.day`, this.cfg.tzOffsetMin * 60e3, T.today()).map((r) => r.day);
  }

  start() {
    const run = async () => {
      try {
        for (const d of this.staleDays(30)) {
          await this.rollup(d);
          this.log.info?.(`rollup ${d} done`);
        }
        await this.rollup(T.today());
        this.h.kvSet('rollup_at', Date.now());
        if (!this.h.kvGet('fuel_reread')) { // once: days read before each read kept the latest litres (16 Dec 2026)
          const days = this.fuelMismatchDays();
          for (const d of days) await this.rollup(d);
          this.h.kvSet('fuel_reread', Date.now());
          if (days.length) this.log.info?.(`fuel amounts read again for ${days.length} days`);
        }
      } catch (e) {
        this.log.warn?.(`rollup failed: ${e.message}`);
      }
      this.timer = setTimeout(run, 10 * 60e3);
    };
    this.timer = setTimeout(run, 15e3);
    // Gate columns follow camera events quickly (no GPS requests).
    let pending = null;
    const local = () => { clearTimeout(pending); pending = setTimeout(() => this.rollup(T.today(), { withGps: false }).catch(() => {}), 5000); };
    bus.on('gate', local);
    bus.on('gate:update', local);
  }

  stop() { clearTimeout(this.timer); }

  // --- queries ---------------------------------------------------------------------------------

  /**
   * Leaving and coming back over [from, to] (days), from the trip record (both yards): per `vehicle:day`, the first exit
   * and last return of that day, and the trips that left that day and came back within 12 h (turnaround, as the
   * cameras' exit to next entry used to be). `vehicleId` narrows it to one truck.
   */
  tripStats(from, to, vehicleId = null) {
    const start = T.dayStart(from), end = T.dayStart(to) + T.DAY;
    const rows = this.h.all(`${TRIPS_IN}${vehicleId != null ? ' AND x.vehicle_id = ?' : ''}`, start, end, start, end, ...(vehicleId != null ? [vehicleId] : []));
    const out = new Map();
    const at = (vid, t) => {
      const k = `${vid}:${T.dayOf(t)}`;
      if (!out.has(k)) out.set(k, { vehicleId: vid, day: T.dayOf(t), firstOut: null, lastIn: null, taSum: 0, taN: 0 });
      return out.get(k);
    };
    for (const r of rows) {
      if (r.start_t != null && r.start_t >= start && r.start_t < end) {
        const s = at(r.vehicle_id, r.start_t);
        if (s.firstOut == null || r.start_t < s.firstOut) s.firstOut = r.start_t;
        if (r.end_t != null && r.end_t - r.start_t <= TURNAROUND_MAX_MS) { s.taSum += (r.end_t - r.start_t) / 1000; s.taN++; }
      }
      if (r.end_t != null && r.end_t >= start && r.end_t < end) {
        const s = at(r.vehicle_id, r.end_t);
        if (s.lastIn == null || r.end_t > s.lastIn) s.lastIn = r.end_t;
      }
    }
    return out;
  }

  /** Turnaround over [from, to] per vehicle from the trip record: vehicle id -> {sum (s), n}. */
  _turnaround(from, to) {
    const out = new Map();
    for (const s of this.tripStats(from, to).values()) {
      if (!s.taN) continue;
      const a = out.get(s.vehicleId) || { sum: 0, n: 0 };
      out.set(s.vehicleId, { sum: a.sum + s.taSum, n: a.n + s.taN });
    }
    return out;
  }

  vehicles() {
    return this.h.all('SELECT * FROM vehicles WHERE active = 1 ORDER BY name');
  }

  /** Fleet totals for [from, to] (days), plus the previous period of the same length for comparison. */
  overview(from, to) {
    const n = T.daysBetween(from, to).length;
    const prevTo = T.addDays(from, -1), prevFrom = T.addDays(from, -n);
    const cur = this._totals(from, to), prev = this._totals(prevFrom, prevTo);
    return { from, to, days: n, current: cur, previous: prev, previousRange: { from: prevFrom, to: prevTo } };
  }

  /** The parameters of DAYS. */
  _days(from, to) {
    return [JSON.stringify(this.reysList(from, to).map((x) => [x.vehicleId, x.day])), T.today(), from, to];
  }

  /** Every reys of [from, to], with where it went (src/reys.js). */
  reysList(from, to) { return reysIn(this.h, { from, to, yard: this.cfg.yard }); }

  /** Reys of each vehicle over [from, to]: vehicle id -> count. */
  reys(from, to) {
    return new Map(this.h.all(`${DAYS} SELECT vehicle_id, SUM(reys) n FROM d GROUP BY vehicle_id`, ...this._days(from, to)).map((r) => [r.vehicle_id, r.n]));
  }

  _totals(from, to) {
    const s = this.h.get(`${DAYS} SELECT COALESCE(SUM(km),0) km, COALESCE(SUM(engine_s),0) engine_s, COALESCE(SUM(idle_s),0) idle_s,
      SUM(fuel_used) fuel_used, COALESCE(SUM(refuel_l),0) refuel_l, COALESCE(SUM(drain_l),0) drain_l,
      COALESCE(SUM(reys),0) trips, COALESCE(SUM(trips_in),0) trips_in,
      SUM(CASE WHEN fuel_used IS NOT NULL THEN km END) km_fuel,
      COUNT(DISTINCT CASE WHEN fuel_used IS NOT NULL THEN d.vehicle_id END) fuel_trucks,
      COUNT(DISTINCT CASE WHEN reys > 0 OR km >= 5 THEN day || ':' || d.vehicle_id END) active_days
      FROM d JOIN vehicles v ON v.id = d.vehicle_id AND v.active = 1`, ...this._days(from, to));
    const vehiclesTotal = this.h.get('SELECT COUNT(*) n FROM vehicles WHERE active = 1 AND in_gps = 1').n;
    const days = T.daysBetween(from, to).length;
    const ta = [...this._turnaround(from, to).values()].reduce((a, x) => ({ w: a.w + x.sum, n: a.n + x.n }), { w: 0, n: 0 });
    const start = T.dayStart(from), end = T.dayStart(to) + T.DAY;
    const stay = this.h.get(`SELECT AVG(stay_s) a, COUNT(*) n FROM gate_events WHERE direction = 'out' AND vehicle_id IS NOT NULL
      AND status IN ${COUNTED} AND stay_s IS NOT NULL AND t >= ? AND t < ?`, start, end);
    const outside = this.h.get(`SELECT COUNT(*) n, COUNT(DISTINCT plate) plates FROM gate_events WHERE direction = 'in'
      AND vehicle_id IS NULL AND status IN ('outside','history') AND plate_valid = 1 AND t >= ? AND t < ?`, start, end);
    const drains = this.h.get('SELECT COUNT(*) n FROM fuel_events WHERE kind = ? AND t >= ? AND t < ?', 'drain', start, end).n;
    return {
      km: r1(s.km),
      trips: s.trips,
      tripsIn: s.trips_in,
      engineHours: r1(s.engine_s / 3600),
      idleShare: s.engine_s ? Math.round((s.idle_s / s.engine_s) * 100) : null,
      fuelUsed: r1(s.fuel_used),
      fuelTrucks: s.fuel_trucks, // only a few trucks have a fuel sensor: whose fuel this is
      fuelPer100: s.fuel_used && s.km_fuel ? r1((s.fuel_used / s.km_fuel) * 100) : null,
      refuelL: r1(s.refuel_l),
      drainL: r1(s.drain_l),
      drains,
      utilization: vehiclesTotal && days ? Math.round((s.active_days / (vehiclesTotal * days)) * 100) : null,
      activeVehicleDays: s.active_days,
      turnaroundMin: ta.n ? Math.round(ta.w / ta.n / 60) : null,
      yardMin: stay.n ? Math.round(stay.a / 60) : null,
      outsideVisits: outside.n,
      outsidePlates: outside.plates,
      vehiclesTotal,
    };
  }

  /** One row per day. */
  series(from, to) {
    const rows = new Map(this.h.all(`${DAYS} SELECT day, SUM(km) km, SUM(reys) trips, SUM(fuel_used) fuel, SUM(engine_s) engine_s,
      SUM(idle_s) idle_s, COUNT(CASE WHEN reys > 0 OR km >= 5 THEN 1 END) active
      FROM d JOIN vehicles v ON v.id = d.vehicle_id AND v.active = 1 GROUP BY day`, ...this._days(from, to)).map((r) => [r.day, r]));
    return T.daysBetween(from, to).map((day) => {
      const r = rows.get(day) || {};
      return { day, km: r1(r.km || 0), trips: r.trips || 0, fuel: r1(r.fuel), engineHours: r1((r.engine_s || 0) / 3600), idleHours: r1((r.idle_s || 0) / 3600), active: r.active || 0 };
    });
  }

  /** Per-vehicle totals for the ranking table. */
  byVehicle(from, to) {
    const rows = this.h.all(`${DAYS} SELECT v.*, COALESCE(SUM(km),0) km, COALESCE(SUM(reys),0) trips,
      CASE WHEN COUNT(d.day) THEN SUM(engine_s) ELSE 0 END engine_s, SUM(idle_s) idle_s, SUM(fuel_used) fuel_used, COALESCE(SUM(refuel_l),0) refuel_l, COALESCE(SUM(drain_l),0) drain_l,
      MAX(max_speed) max_speed, SUM(yard_s) yard_s, COUNT(CASE WHEN reys > 0 OR km >= 5 THEN 1 END) active_days, MAX(odometer) odometer,
      SUM(CASE WHEN fuel_used IS NOT NULL THEN km END) km_fuel
      FROM vehicles v LEFT JOIN d ON d.vehicle_id = v.id
      WHERE v.active = 1 GROUP BY v.id ORDER BY trips DESC, km DESC`, ...this._days(from, to));
    const days = T.daysBetween(from, to).length;
    const ta = this._turnaround(from, to);
    return rows.map((r) => ({
      id: r.id, label: vehicleLabel(r), gpsName: r.name, type: vehicleType(r),
      km: r1(r.km), trips: r.trips, engineHours: hours(r.engine_s),
      idleShare: r.engine_s ? Math.round((r.idle_s / r.engine_s) * 100) : null,
      fuelUsed: r1(r.fuel_used), fuelPer100: r.fuel_used && r.km_fuel ? r1((r.fuel_used / r.km_fuel) * 100) : null, fuelNorm: r.fuel_norm,
      refuelL: r1(r.refuel_l), drainL: r1(r.drain_l), maxSpeed: r1(r.max_speed),
      turnaroundMin: ta.get(r.id) ? Math.round(ta.get(r.id).sum / ta.get(r.id).n / 60) : null, turnaroundN: ta.get(r.id)?.n || 0,
      yardHours: r1((r.yard_s || 0) / 3600), activeDays: r.active_days, days, odometer: r1(r.odometer),
    }));
  }

  /** Daily table (reports page): one row per vehicle for a day range. */
  report(from, to) {
    return this.byVehicle(from, to);
  }

  /** One vehicle's fuel use and utilization over a range, by the same rules as the Tahlil page and Hisobot. */
  vehicleSummary(id, from, to) {
    const r = this.byVehicle(from, to).find((v) => v.id === id);
    if (!r) return null;
    return {
      from, to, days: r.days, activeDays: r.activeDays, utilization: r.days ? Math.round((r.activeDays / r.days) * 100) : null,
      km: r.km, fuelUsed: r.fuelUsed, fuelPer100: r.fuelPer100, fuelNorm: r.fuelNorm,
    };
  }

  /** Per-day rows for one vehicle. */
  vehicleDays(id, from, to) {
    const rows = new Map(this.h.all(`${DAYS} SELECT * FROM d WHERE vehicle_id = ?`, ...this._days(from, to), id).map((r) => [r.day, r]));
    const trips = this.tripStats(from, to, id);
    return T.daysBetween(from, to).map((day) => {
      const r = rows.get(day) || { engine_s: 0, idle_s: 0 };
      const t = trips.get(`${id}:${day}`) || {};
      return {
        day, km: r1(r.km || 0), trips: r.reys || 0, tripsOut: r.trips_out || 0, tripsIn: r.trips_in || 0, engineHours: hours(r.engine_s), idleHours: hours(r.idle_s),
        fuelUsed: r1(r.fuel_used), refuelL: r1(r.refuel_l || 0), drainL: r1(r.drain_l || 0), maxSpeed: r1(r.max_speed),
        turnaroundMin: t.taN ? Math.round(t.taSum / t.taN / 60) : null, odometer: r1(r.odometer), firstOut: t.firstOut ?? null, lastIn: t.lastIn ?? null,
      };
    });
  }

  /** How many reys there usually are by this time of day, or null. Counted when they would have shown on the page. */
  usualByNow(now = Date.now()) {
    const slot = Math.floor(now / 300e3);
    if (this._usual?.slot === slot) return this._usual.n;
    const day = T.today(now), into = now - T.dayStart(day);
    const days = new Map(T.daysBetween(T.addDays(day, -USUAL_DAYS), T.addDays(day, -1)).map((d) => [d, { all: 0, byNow: 0 }]));
    for (const x of this.reysList(T.addDays(day, -USUAL_DAYS), T.addDays(day, -1))) {
      const d = days.get(x.day);
      d.all++;
      if (x.t + (x.placeId == null ? MIN_UNNAMED_MS : MIN_NAMED_MS) - T.dayStart(x.day) <= into) d.byNow++;
    }
    const worked = [...days.values()].filter((d) => d.all).map((d) => d.byNow).sort((a, b) => a - b); // days the plant stood are no measure
    const mid = worked.length >> 1;
    const n = worked.length < USUAL_MIN_DAYS ? null : Math.round(worked.length % 2 ? worked[mid] : (worked[mid - 1] + worked[mid]) / 2);
    this._usual = { slot, n };
    return n;
  }

  /** Today's reys by where they went, most first: [{placeId, name, trips}]; placeId null: every place with no name, together. */
  sitesToday(day = T.today()) {
    const fleet = new Set(this.h.all('SELECT id FROM vehicles WHERE active = 1 AND in_gps = 1').map((v) => v.id)); // whose reys the page counts
    const by = new Map();
    for (const x of this.reysList(day, day)) {
      if (!fleet.has(x.vehicleId)) continue;
      const s = by.get(x.placeId) || { placeId: x.placeId, name: x.name, trips: 0 };
      s.trips++;
      by.set(x.placeId, s);
    }
    return [...by.values()].sort((a, b) => b.trips - a.trips || (a.name || '').localeCompare(b.name || ''));
  }

  /**
   * Today's numbers for the dispatcher header. The fleet's exits and returns are the trip record's (both yards, GPS;
   * worked out every 15 min and after each camera pass); outside vehicles are only seen by the cameras.
   */
  today() {
    const day = T.today();
    const start = T.dayStart(day);
    const g = this.h.get(`SELECT SUM(direction='in' AND vehicle_id IS NULL) in_outside, COUNT(*) total FROM gate_events
      WHERE t >= ? AND status IN ('confirmed','unconfirmed','outside','history','pending')`, start);
    const tr = this.h.get(`SELECT COUNT(CASE WHEN start_t >= ? THEN 1 END) out_fleet, COUNT(CASE WHEN end_t >= ? THEN 1 END) in_fleet
      FROM (${TRIPS_IN})`, start, start, start, start + T.DAY, start, start + T.DAY);
    const s = this.h.get(`SELECT COALESCE(SUM(km),0) km, SUM(fuel) fuel, COUNT(fuel) fuel_trucks
      FROM (SELECT km, ${fromSensor('fuel_used')} fuel FROM daily_stats WHERE day = ?)`, day);
    // Idle and engine time by the reports' rules (a tracker that says "always on" is left out); no reys needed for it.
    const e = this.h.get(`${DAYS} SELECT SUM(engine_s) engine_s, SUM(idle_s) idle_s FROM d JOIN vehicles v ON v.id = d.vehicle_id AND v.active = 1`, '[]', day, day, day);
    const unacked = this.h.get('SELECT COUNT(*) n FROM alerts WHERE acked_at IS NULL AND t >= ?', Date.now() - 7 * T.DAY).n;
    return { day, tripsOut: tr.out_fleet || 0, tripsIn: tr.in_fleet || 0, outsideIn: g.in_outside || 0, gateTotal: g.total || 0, km: r1(s.km), fuel: r1(s.fuel), fuelTrucks: s.fuel_trucks,
      idleHours: e.engine_s ? hours(e.idle_s) : null, idleShare: e.engine_s ? Math.round((e.idle_s / e.engine_s) * 100) : null, unackedAlerts: unacked,
      usualTrips: this.usualByNow(), sites: this.sitesToday(day) };
  }
}

module.exports = { Analytics, COUNTED, fromSensor };
