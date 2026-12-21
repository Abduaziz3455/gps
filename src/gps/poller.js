'use strict';
/**
 * The only thing that polls GoGPS for live data: one request for the whole fleet every `pollSeconds`,
 * however many people have the map open. It keeps the live state in memory, stores position samples, and
 * records yard visits (the vehicle inside the circle around the yard), which the gate pipeline uses to
 * confirm or identify camera events.
 */
const bus = require('../bus');
const { normalizeLast, haversineM } = require('./normalize');

const SAMPLE_MOVE_M = 25;
const SAMPLE_EVERY_MS = 120e3;
const VEHICLES_EVERY_MS = 3600e3;
const SAME_STOP_M = 100; // moving this little after a stop is a creep in a queue or a yard, not a new trip

class Poller {
  constructor({ h, gps, config, log = console }) {
    this.h = h;
    this.gps = gps;
    this.cfg = config;
    this.log = log;
    // vehicleId -> normalized last data (+ inYard, yard; `shown`: the status for people, see _shown). `status` stays GoGPS's own.
    this.live = new Map();
    // The yard places (src/places.js): (lat, lng) -> the yard place there or null. `inYard` stays the main yard alone, where the
    // gate cameras are (yard_visits, matching a camera pass); `yard` is the name of any yard the truck is in, for people.
    this.lastSample = new Map(); // vehicleId -> {t, lat, lng, status}
    this.openVisit = new Map(); // vehicleId -> {id, enter_t}
    this.vehiclesLoadedAt = 0;
    this.lastOk = 0;
    this.lastError = null;
    this.timer = null;
    for (const r of h.all('SELECT id, vehicle_id, enter_t FROM yard_visits WHERE exit_t IS NULL')) {
      this.openVisit.set(r.vehicle_id, { id: r.id, enter_t: r.enter_t });
    }
    // Restore the last known positions so the map isn't empty right after a restart.
    // A vehicle removed from GoGPS meanwhile is left out.
    const inGps = new Set(this.vehicleIds());
    for (const p of h.kvGet('live_snapshot', [])) if (!inGps.size || inGps.has(p.id)) this.live.set(p.id, p);
  }

  vehicleIds() {
    return this.h.all('SELECT id FROM vehicles WHERE in_gps = 1').map((r) => r.id);
  }

  async syncVehicles() {
    const list = await this.gps.vehicles();
    if (!list.length) return;
    const now = Date.now();
    this.h.tx(() => {
      this.h.run('UPDATE vehicles SET in_gps = 0');
      for (const v of list) {
        this.h.run(`INSERT INTO vehicles (id, guid, name, model, updated_at, in_gps) VALUES (?, ?, ?, ?, ?, 1)
          ON CONFLICT(id) DO UPDATE SET guid = excluded.guid, name = excluded.name, model = excluded.model,
          in_gps = 1, updated_at = excluded.updated_at`, v.id, v.guid, v.name, v.model, now);
      }
    });
    this.vehiclesLoadedAt = now;
    // A vehicle no longer in GoGPS leaves the map, the counts and the checks (no "no signal" alert for it).
    // Its history stays, and it comes back by itself if it is added to GoGPS again.
    const ids = new Set(list.map((v) => v.id));
    const gone = [...this.live.keys()].filter((id) => !ids.has(id));
    for (const id of gone) { this.live.delete(id); this.lastSample.delete(id); }
    if (gone.length) {
      this.h.kvSet('live_snapshot', [...this.live.values()]);
      this.log.info?.(`GPS fleet: no longer in GoGPS: ${gone.join(', ')}`);
    }
    bus.emit('vehicles');
    bus.emit('fleet'); // the GoGPS list was read (names may have changed)
    this.log.info?.(`GPS fleet: ${list.length} vehicles`);
  }

  inYard(p) {
    const y = this.cfg.yard;
    return haversineM(p.lat, p.lng, y.lat, y.lng) <= y.radiusM;
  }

  /** The name of the yard the truck is in (the main one or a place marked as a yard), or null. */
  yardName(p) {
    if (p.inYard) return this.cfg.yard.name;
    return this.yardAt?.(p.lat, p.lng)?.name ?? null;
  }

  async tick() {
    const now = Date.now();
    if (now - this.vehiclesLoadedAt >= VEHICLES_EVERY_MS || !this.vehicleIds().length) {
      try { await this.syncVehicles(); } catch (e) { this.log.warn?.(`GPS vehicle list failed: ${e.message}`); this.vehiclesLoadedAt = now - VEHICLES_EVERY_MS + 120e3; }
    }
    const ids = this.vehicleIds();
    if (!ids.length) return;
    let rows;
    try {
      rows = [];
      for (let i = 0; i < ids.length; i += 100) rows.push(...await this.gps.lastData(ids.slice(i, i + 100)));
    } catch (e) {
      this.lastError = e.message;
      bus.emit('health');
      throw e;
    }
    this.lastOk = Date.now();
    this.lastError = null;
    const changed = new Map(); // vehicleId -> its live row
    const before = new Map([...this.live].map(([id, p]) => [id, p.shown]));
    const offlineMs = this.cfg.gps.offlineMinutes * 60e3;
    for (const row of rows) {
      const p = normalizeLast(row, Date.now(), offlineMs);
      if (!p) continue;
      p.inYard = this.inYard(p);
      p.yard = this.yardName(p);
      const prev = this.live.get(p.id);
      this._standing(p, prev);
      this.live.set(p.id, p);
      if (!prev || prev.recordTime !== p.recordTime || prev.status !== p.status) changed.set(p.id, p);
      if (p.recordTime && (!prev || p.recordTime > (prev.recordTime || 0))) {
        this._sample(p);
        if (p.status !== 'offline') this._yard(p);
      }
    }
    // Status can turn to "offline" with no new record: re-evaluate the ones that didn't come back.
    for (const [id, p] of this.live) {
      if (p.status !== 'offline' && p.recordTime && Date.now() - p.recordTime > offlineMs) {
        p.status = 'offline';
        changed.set(id, p);
      }
      p.shown = this._shown(p, Date.now()); // a stop is confirmed by time alone too
      if (p.shown !== before.get(id)) changed.set(id, p);
    }
    if (changed.size) bus.emit('positions', [...changed.values()]);
    if (!this._snapAt || Date.now() - this._snapAt > 60e3) {
      this._snapAt = Date.now();
      this.h.kvSet('live_snapshot', [...this.live.values()]);
    }
  }

  /** Since when the truck stands (`stillSince`, null while it drives, 0 when not known), and where it last really stopped (`stood`). */
  _standing(p, prev) {
    p.stood = prev?.stood ?? null;
    if (p.stood && haversineM(p.stood[0], p.stood[1], p.lat, p.lng) > SAME_STOP_M) p.stood = null;
    if (p.status === 'moving') p.stillSince = null;
    else p.stillSince = prev?.status === 'moving' ? p.recordTime : prev?.stillSince ?? 0;
  }

  /**
   * The status for people. On the road a truck stands at every traffic light, so it stays "moving" until it has stood
   * for `stopConfirmMinutes` (14 days of our trucks: 97% of the stops on the road were over by then). In a yard, or when
   * it only crept on from where it had stopped, a stop shows at once. Everything that is counted uses `status`.
   */
  _shown(p, now) {
    if (p.status !== 'idle' && p.status !== 'stopped') return p.status;
    const waiting = p.stillSince && now - p.stillSince < this.cfg.gps.stopConfirmMinutes * 60e3;
    if (waiting && !p.yard && !p.stood) return 'moving';
    p.stood ??= [p.lat, p.lng];
    return p.status;
  }

  _sample(p) {
    const last = this.lastSample.get(p.id) || this.h.get('SELECT t, lat, lng, status FROM positions WHERE vehicle_id = ? ORDER BY t DESC LIMIT 1', p.id);
    const due = !last || p.recordTime - last.t >= SAMPLE_EVERY_MS || last.status !== p.status
      || haversineM(last.lat, last.lng, p.lat, p.lng) >= SAMPLE_MOVE_M;
    if (!due) return;
    this.h.run('INSERT OR IGNORE INTO positions (vehicle_id, t, lat, lng, speed, course, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
      p.id, p.recordTime, p.lat, p.lng, p.speed, p.course, p.status);
    this.lastSample.set(p.id, { t: p.recordTime, lat: p.lat, lng: p.lng, status: p.status });
  }

  _yard(p) {
    const open = this.openVisit.get(p.id);
    if (p.inYard && !open) {
      const firstSeen = !this.h.get('SELECT 1 FROM yard_visits WHERE vehicle_id = ? LIMIT 1', p.id) && !this._seen?.has(p.id);
      const r = this.h.run('INSERT INTO yard_visits (vehicle_id, enter_t, approx) VALUES (?, ?, ?)', p.id, p.recordTime, firstSeen ? 1 : 0);
      this.openVisit.set(p.id, { id: Number(r.lastInsertRowid), enter_t: p.recordTime });
      bus.emit('yard', { vehicleId: p.id, kind: 'enter', t: p.recordTime });
    } else if (!p.inYard && open) {
      this.h.run('UPDATE yard_visits SET exit_t = ? WHERE id = ?', p.recordTime, open.id);
      this.openVisit.delete(p.id);
      bus.emit('yard', { vehicleId: p.id, kind: 'exit', t: p.recordTime });
    }
    (this._seen ||= new Set()).add(p.id);
  }

  start() {
    const loop = async () => {
      try {
        await this.tick();
        if (this.failing) this.log.info?.(`GPS poll: back after ${Math.round((Date.now() - this.failing.since) / 60e3)} min`);
        this.failing = null;
      } catch (e) {
        // The same failure is logged once, then every 10 minutes while it lasts: GoGPS down for an hour was 360 lines.
        const now = Date.now();
        if (!this.failing || this.failing.message !== e.message || now - this.failing.logged >= 10 * 60e3) {
          this.log.warn?.(`GPS poll failed: ${e.message}${this.failing?.message === e.message ? ` (still, ${Math.round((now - this.failing.since) / 60e3)} min)` : ''}`);
          this.failing = { message: e.message, since: this.failing?.message === e.message ? this.failing.since : now, logged: now };
        }
      }
      this.timer = setTimeout(loop, this.cfg.gps.pollSeconds * 1000);
    };
    loop();
  }

  stop() { clearTimeout(this.timer); }

  /** Live rows for the API: every vehicle, with its last known position. */
  snapshot() {
    return [...this.live.values()];
  }
}

module.exports = { Poller };
