'use strict';
/**
 * Alert rules. Each incident gets a stable `key`, so it is raised once however often the rule fires.
 *   fuel_drain  any drain GoGPS reports, with where it was                 critical (Telegram too, src/telegram/stops.js)
 *   no_signal   no GPS record for OFFLINE_MINUTES, vehicle active in 7 d   warning (once per outage); last seen in a yard: only
 *               after a day, a parked truck's tracker sleeps (69 of 110 such alerts in 21 days, back after an hour or so)
 *   long_stop   parked outside the yards longer than LONG_STOP_MINUTES     info    (work hours only; a place marked as a yard is home too;
 *               at a named place only while unknown_stop is on, which tells about the others)
 *   unknown_stop standing 20+ min where nothing is named                    warning (src/unknownstops.js; Telegram too)
 * What is over closes itself (closeFinished): the signal is back, the truck drove on. The bell and "Yangi" hold only what
 * still goes on, and every drain until a person has seen it: 240 of 279 such alerts in 21 days were over before anyone
 * marked them (measured 2026-12-25).
 * There is no speeding alert any more (the owner asked for none, 2026-11-09); old ones stay in the history.
 * System health (NVR, GPS, internet, cameras, our server) is src/health.js; it raises its alerts through raise().
 */
const bus = require('./bus');
const T = require('./time');
const { vehicleLabel, haversineM } = require('./gps/normalize');
const { UnknownStops, SPOT_M, WATCH_MS } = require('./unknownstops');

const SPOT_WITHIN_MS = 10 * 60e3; // a drain's place: the truck's stored sample this close in time
const SAME_SPOT_M = 150;
const PARKED_SILENT_MS = T.DAY; // in a yard: longer than any night, so that a dead tracker is still noticed
const DRIVING_KMH = 10; // as src/unknownstops.js: slower is a mixer turning at a site

class Rules {
  constructor({ h, config, poller, gate, places = null, log = console }) {
    this.h = h;
    this.cfg = config;
    this.poller = poller;
    this.gate = gate;
    this.places = places;
    this.log = log;
    this.movingAt = new Map(); // vehicleId -> last record time while moving
    this.timer = null;
    this.unknownStops = new UnknownStops({ h, config, poller, places, rules: this, log });
  }

  label(id) {
    const v = this.h.get('SELECT * FROM vehicles WHERE id = ?', id);
    return v ? vehicleLabel(v) : `#${id}`;
  }

  /** Where it is, in the words people use: the place's name when it has one, otherwise the GPS address. */
  where(p) { return this.places?.at(p.lat, p.lng)?.name || p.address || ''; }

  raise({ key, type, severity, vehicleId = null, t = Date.now(), title, body = '', data = null, silent = false }) {
    const r = this.h.run(`INSERT OR IGNORE INTO alerts (key, type, severity, vehicle_id, t, title, body, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      key, type, severity, vehicleId, t, title, body, data ? JSON.stringify(data) : null);
    if (!r.changes) return null;
    const a = { ...this.view(this.h.get('SELECT * FROM alerts WHERE id = ?', Number(r.lastInsertRowid))), silent };
    bus.emit('alert', a);
    return a;
  }

  view(r) {
    return {
      id: r.id, type: r.type, severity: r.severity, vehicleId: r.vehicle_id, vehicleLabel: r.vehicle_id ? this.label(r.vehicle_id) : null,
      t: r.t, title: r.title, body: r.body, data: r.data ? JSON.parse(r.data) : null, ackedAt: r.acked_at,
      ackedBy: r.acked_by ? this.h.get('SELECT name FROM users WHERE id = ?', r.acked_by)?.name : r.acked_name || (r.acked_at ? 'Tizim (tiklandi)' : null),
      auto: !!r.acked_at && !r.acked_by && !r.acked_name, // nobody pressed "Ko'rildi": it was over
    };
  }

  onPositions(list) {
    for (const p of list) if (p.status === 'moving') this.movingAt.set(p.id, p.recordTime);
  }

  /**
   * A drain GoGPS reported, with where the truck was then: the group's Telegram message shows it on a map like
   * "Notanish joyda turibdi" (src/telegram/stops.js). GoGPS says when, not where; our own stored positions do.
   */
  onFuel(f, now = Date.now()) {
    if (f.kind !== 'drain') return;
    const at = this.spotAt(f.vehicle_id, f.t);
    const data = { litres: f.litres, ...at, quiet: this.unknownStops.quiet(now) };
    this.raise({
      key: `drain:${f.vehicle_id}:${f.t}`, type: 'fuel_drain', severity: 'critical', vehicleId: f.vehicle_id, t: f.t,
      title: `Yoqilg'i to'kildi: ${this.label(f.vehicle_id)}`, body: drainBody(f.t, data), data, silent: now - f.t > 2 * T.DAY,
    });
  }

  /**
   * A drain told about at first while still going on, read again with more litres: the alert says the new amount,
   * and the Telegram messages are corrected ('fuel_drain:changed', src/telegram/stops.js).
   */
  onFuelUpdate(f) {
    if (f.kind !== 'drain') return;
    const r = this.h.get('SELECT * FROM alerts WHERE key = ?', `drain:${f.vehicle_id}:${f.t}`);
    if (!r) return;
    const data = { ...(r.data ? JSON.parse(r.data) : {}), litres: f.litres };
    this.h.run('UPDATE alerts SET body = ?, data = ? WHERE id = ?', drainBody(f.t, data), JSON.stringify(data), r.id);
    const a = this.view(this.h.get('SELECT * FROM alerts WHERE id = ?', r.id));
    bus.emit('alert:update', a);
    bus.emit('fuel_drain:changed', a);
  }

  /**
   * Where a truck was at `t`: its stored sample nearest in time, within 10 min (a standing truck reports every 2 to
   * 10 min). {lat, lng, near: {name, m} (m 0: inside it), address, speed (only when it was driving)}, or null.
   */
  spotAt(vehicleId, t) {
    const p = this.h.get('SELECT t, lat, lng, speed, status FROM positions WHERE vehicle_id = ? AND t BETWEEN ? AND ? ORDER BY ABS(t - ?) LIMIT 1',
      vehicleId, t - SPOT_WITHIN_MS, t + SPOT_WITHIN_MS, t);
    if (!p) return null;
    const near = this.places?.nearest(p.lat, p.lng) ?? null;
    // GoGPS's address: from where it stands now when that is still the same spot, else from its stop then (if stored).
    const live = this.poller?.live.get(vehicleId);
    const address = (live?.address && live.lat != null && haversineM(live.lat, live.lng, p.lat, p.lng) <= SAME_SPOT_M ? live.address : null)
      || this.h.get(`SELECT address FROM gps_segments WHERE vehicle_id = ? AND kind = 'stop' AND start_t <= ? AND end_t >= ?
        AND address IS NOT NULL AND address != '' ORDER BY start_t DESC LIMIT 1`, vehicleId, t + SPOT_WITHIN_MS, t - SPOT_WITHIN_MS)?.address || null;
    const driving = p.status === 'moving' && p.speed >= DRIVING_KMH;
    return { lat: p.lat, lng: p.lng, near, address, ...(driving ? { speed: Math.round(p.speed) } : {}) };
  }

  /** Periodic checks: no signal, long stops, standing where nothing is named. */
  check(now = Date.now()) {
    const offMs = this.cfg.gps.offlineMinutes * 60e3;
    const since = T.addDays(T.today(now), -7);
    const active = new Set(this.h.all('SELECT DISTINCT vehicle_id FROM daily_stats WHERE day >= ? AND (km >= 1 OR trips_out > 0)', since).map((r) => r.vehicle_id));
    const [wa, wb] = this.cfg.rules.workHours.split('-').map(T.parseHm);
    const m = T.minuteOfDay(now);
    const workTime = m >= wa && m < wb;
    for (const p of this.poller?.live.values() || []) {
      const home = this.home(p);
      const silentMs = p.recordTime ? now - p.recordTime : 0;
      if (silentMs > (home ? Math.max(offMs, PARKED_SILENT_MS) : offMs) && active.has(p.id)) {
        this.raise({
          key: `no_signal:${p.id}:${p.recordTime}`, type: 'no_signal', severity: 'warning', vehicleId: p.id, t: now,
          title: `GPS signal yo'q: ${this.label(p.id)}`, body: `Oxirgi ma'lumot: ${T.localIso(p.recordTime).slice(0, 16).replace('T', ' ')} · ${this.where(p)}`,
          silent: silentMs > (home ? 2 * T.DAY : T.DAY), // found late (our server was off): no push
        });
      }
      const toldElsewhere = this.unknownStops.minutes && this.unknownStops.unknown(p.lat, p.lng); // its own alert, sooner
      if ((p.status === 'stopped' || p.status === 'idle') && !home && !toldElsewhere && workTime) {
        const lastMove = this.movingAt.get(p.id) ?? this.h.get("SELECT MAX(t) t FROM positions WHERE vehicle_id = ? AND status = 'moving'", p.id)?.t;
        if (lastMove) this.movingAt.set(p.id, lastMove);
        if (lastMove && now - lastMove > this.cfg.rules.longStopMin * 60e3 && now - lastMove < 12 * 3600e3) {
          this.raise({
            key: `long_stop:${p.id}:${lastMove}`, type: 'long_stop', severity: 'info', vehicleId: p.id, t: now,
            title: `Uzoq to'xtash: ${this.label(p.id)}`, body: `${Math.round((now - lastMove) / 60e3)} daqiqadan beri hovlidan tashqarida turibdi · ${this.where(p)}`,
            data: { lat: p.lat, lng: p.lng },
          });
        }
      }
    }
    this.unknownStops.check(now);
    this.closeFinished(now);
  }

  /** Open alerts whose trouble is over are marked as seen at the moment it ended. A drain never is: the fuel is gone. */
  closeFinished(now = Date.now()) {
    let n = 0;
    for (const a of this.h.all("SELECT * FROM alerts WHERE acked_at IS NULL AND type IN ('no_signal', 'long_stop', 'unknown_stop', 'system')")) {
      const end = this.endOf(a, now);
      if (end) n += this.h.run('UPDATE alerts SET acked_at = ? WHERE id = ? AND acked_at IS NULL', end, a.id).changes;
    }
    if (n) bus.emit('alert:update', null);
    return n;
  }

  /** When an alert's trouble ended, or null while it goes on (or nobody can tell). */
  endOf(a, now) {
    const d = a.data ? JSON.parse(a.data) : {};
    if (a.type === 'system') return d.end || null; // our own downtime is told once it is over; the rest: src/health.js
    if (a.type === 'unknown_stop' && d.leftAt) return d.leftAt;
    const p = this.poller?.live.get(a.vehicle_id);
    if (a.type === 'unknown_stop') return a.t < now - WATCH_MS && p?.lat != null && haversineM(p.lat, p.lng, d.lat, d.lng) > SPOT_M ? now : null; // no longer watched for leaving
    const from = Number(a.key.split(':')[2]); // the last record, or the last time it moved
    if (!from) return null;
    if (a.type === 'no_signal') return p?.recordTime > from ? now : null;
    const moved = this.h.get("SELECT MIN(t) t FROM positions WHERE vehicle_id = ? AND status = 'moving' AND t > ?", a.vehicle_id, from)?.t;
    if (moved) return moved;
    return this.movingAt.get(a.vehicle_id) > from || (p && this.home(p)) ? now : null;
  }

  /** In one of our yards: the main one, or a place marked as one (since 30 Nov 2026 the fleet stands at TBB Hovli-2). */
  home(p) { return p.inYard || p.yard || this.places?.yardAt(p.lat, p.lng); }

  start() {
    this.started = Date.now();
    bus.on('positions', (l) => { try { this.onPositions(l); } catch (e) { this.log.warn?.(`rules: ${e.message}`); } });
    bus.on('fuel', (f) => { try { this.onFuel(f); } catch (e) { this.log.warn?.(`rules: ${e.message}`); } });
    bus.on('fuel:update', (f) => { try { this.onFuelUpdate(f); } catch (e) { this.log.warn?.(`rules: ${e.message}`); } });
    const loop = () => { try { this.check(); } catch (e) { this.log.warn?.(`rules: ${e.message}`); } this.timer = setTimeout(loop, 60e3); };
    this.timer = setTimeout(loop, 30e3);
  }

  stop() { clearTimeout(this.timer); }
}

/** The site's line of a drain: "−106 L, 2026-12-16 10:18 · TBB Hovli-2" (the place it was in, or GoGPS's address). */
function drainBody(t, d) {
  const where = d.near?.m === 0 ? d.near.name : d.address;
  return [`−${Math.round(d.litres)} L, ${T.localIso(t).slice(0, 16).replace('T', ' ')}`, where].filter(Boolean).join(' · ');
}

module.exports = { Rules };
