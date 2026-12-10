'use strict';
/**
 * Alert rules. Each incident gets a stable `key`, so it is raised once however often the rule fires.
 *   fuel_drain  any drain GoGPS reports                                   critical
 *   no_signal   no GPS record for OFFLINE_MINUTES, vehicle active in 7 d   warning (once per outage)
 *   long_stop   parked outside the yards longer than LONG_STOP_MINUTES     info    (work hours only; a place marked as a yard is home too;
 *               at a named place only while unknown_stop is on, which tells about the others)
 *   unknown_stop standing 20+ min where nothing is named                    warning (src/unknownstops.js; Telegram too)
 * There is no speeding alert any more (the owner asked for none, 2026-11-09); old ones stay in the history.
 * System health (NVR, GPS, internet, cameras, our server) is src/health.js; it raises its alerts through raise().
 */
const bus = require('./bus');
const T = require('./time');
const { vehicleLabel } = require('./gps/normalize');
const { UnknownStops } = require('./unknownstops');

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
      ackedBy: r.acked_by ? this.h.get('SELECT name FROM users WHERE id = ?', r.acked_by)?.name : r.acked_at ? 'Tizim (tiklandi)' : null,
    };
  }

  onPositions(list) {
    for (const p of list) if (p.status === 'moving') this.movingAt.set(p.id, p.recordTime);
  }

  onFuel(f) {
    if (f.kind !== 'drain') return;
    this.raise({
      key: `drain:${f.vehicle_id}:${f.t}`, type: 'fuel_drain', severity: 'critical', vehicleId: f.vehicle_id, t: f.t,
      title: `Yoqilg'i to'kildi: ${this.label(f.vehicle_id)}`, body: `−${Math.round(f.litres)} L, ${T.localIso(f.t).slice(0, 16).replace('T', ' ')}`,
      data: { litres: f.litres }, silent: Date.now() - f.t > 2 * T.DAY,
    });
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
      if (p.recordTime && now - p.recordTime > offMs && active.has(p.id)) {
        this.raise({
          key: `no_signal:${p.id}:${p.recordTime}`, type: 'no_signal', severity: 'warning', vehicleId: p.id, t: now,
          title: `GPS signal yo'q: ${this.label(p.id)}`, body: `Oxirgi ma'lumot: ${T.localIso(p.recordTime).slice(0, 16).replace('T', ' ')} · ${this.where(p)}`,
          silent: now - p.recordTime > T.DAY,
        });
      }
      const home = p.inYard || p.yard || this.places?.yardAt(p.lat, p.lng); // since 30 Nov 2026 the fleet stands at TBB Hovli-2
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
  }

  start() {
    this.started = Date.now();
    bus.on('positions', (l) => { try { this.onPositions(l); } catch (e) { this.log.warn?.(`rules: ${e.message}`); } });
    bus.on('fuel', (f) => { try { this.onFuel(f); } catch (e) { this.log.warn?.(`rules: ${e.message}`); } });
    const loop = () => { try { this.check(); } catch (e) { this.log.warn?.(`rules: ${e.message}`); } this.timer = setTimeout(loop, 60e3); };
    this.timer = setTimeout(loop, 30e3);
  }

  stop() { clearTimeout(this.timer); }
}

module.exports = { Rules };
