'use strict';
/**
 * "Notanish joyda turibdi": a truck standing 20+ min (UNKNOWN_STOP_MINUTES) where nothing is named: outside the yards,
 * the main yard's street and every named place (with 100 m around it, see Places.known). The group and the site are
 * told once; when the truck leaves, the alert gets the time it went, and the Telegram message is corrected.
 *
 * Measured on 37 days of the real fleet (4 Nov to 10 Dec 2026, docs/ARCHITECTURE.md section 6d):
 *   - a mixer's delivery at a named site lasts 47 min (median), so a delivery at a site with no name yet passes 20 min
 *     about 4 times in 5: those are most of these alerts until the owner names the site;
 *   - one message per spot per day: 7 mixers pouring at one unnamed site are one message, not 7 (124 of 294 saved);
 *   - at 20 min that was 4.6 messages a day (4.0 in the last 14 days); 30 min would have been 3.5;
 *   - the excavator stands at one work site for days: it is left out;
 *   - nights: trucks sleep in the yards (380 of 412 nights); the rest are worth knowing, so the check runs all day and
 *     night, and messages outside work hours go without sound.
 * Standing means staying within 150 m, whatever GoGPS calls it: a mixer turning at a site is "moving" at 5-8 km/h.
 */
const bus = require('./bus');
const T = require('./time');
const { haversineM } = require('./gps/normalize');

const MOVE_M = 150; // standing: within this of where it stopped
const SPOT_M = 300; // one spot: a second truck here the same day gets no message of its own
const LOOKBACK_MS = 12 * 3600e3; // standing longer than this when first seen: not news any more
const WATCH_MS = T.DAY; // an alert's truck is watched this long for leaving
const SKIP_TYPES = new Set(['excavator']); // works at one site for days
const DRIVING_KMH = 10; // GoGPS says "moving" at 5-8 km/h while a mixer turns around at a site: that is still standing there

class UnknownStops {
  constructor({ h, config, poller, places, rules, log = console }) {
    this.h = h;
    this.cfg = config;
    this.poller = poller;
    this.places = places;
    this.rules = rules;
    this.log = log;
  }

  get minutes() { return this.cfg.rules.unknownStopMin; }

  /** Is this point a place nobody named? */
  unknown(lat, lng) { return !!this.places && lat != null && lng != null && !this.places.known(lat, lng); }

  /**
   * The stop the truck is in now: {since, lat, lng}, back from now while the samples stay within 150 m of their centre.
   * The centre, not the latest point: a truck moving around inside a site would otherwise seem to stop anew each time
   * (a dump truck at a night site on 4 Dec 2026). Null when it has stood there the whole look-back, or nothing is stored.
   */
  stopOf(p, now) {
    const rows = this.h.all('SELECT t, lat, lng FROM positions WHERE vehicle_id = ? AND t >= ? AND t <= ? ORDER BY t DESC', p.id, now - LOOKBACK_MS, p.recordTime);
    let lat = p.lat, lng = p.lng, n = 1, since = null;
    for (const r of rows) {
      if (haversineM(r.lat, r.lng, lat, lng) > MOVE_M) return { since: since ?? p.recordTime, lat, lng };
      since = r.t;
      lat = (lat * n + r.lat) / (n + 1);
      lng = (lng * n + r.lng) / (n + 1);
      n++;
    }
    return null;
  }

  /** The named place or yard it last left before `t`, within 12 h: {name, t} or null. */
  cameFrom(vehicleId, t) {
    const after = t - LOOKBACK_MS;
    const place = this.h.get(`SELECT p.name, x.exit_t t FROM place_visits x JOIN places p ON p.id = x.place_id
      WHERE x.vehicle_id = ? AND x.exit_t <= ? AND x.exit_t >= ? ORDER BY x.exit_t DESC LIMIT 1`, vehicleId, t, after);
    const yard = this.h.get('SELECT exit_t t FROM yard_visits WHERE vehicle_id = ? AND exit_t IS NOT NULL AND exit_t <= ? AND exit_t >= ? ORDER BY exit_t DESC LIMIT 1', vehicleId, t, after);
    const best = [place, yard && { name: this.cfg.yard.name, t: yard.t }].filter(Boolean).sort((a, b) => b.t - a.t)[0];
    return best ? { name: best.name, t: best.t } : null;
  }

  quiet(now) {
    const [a, b] = this.cfg.rules.workHours.split('-').map(T.parseHm);
    const m = T.minuteOfDay(now);
    return !(m >= a && m < b);
  }

  check(now = Date.now()) {
    if (!this.minutes || !this.poller || !this.places) return;
    this.watch(now);
    const offMs = this.cfg.gps.offlineMinutes * 60e3;
    const vehicles = new Map(this.h.all('SELECT id, type FROM vehicles WHERE active = 1 AND in_gps = 1').map((v) => [v.id, v]));
    // Told about lately; a spot counts for the day its stop began, so a stop held back at 23:30 isn't told at 00:00.
    const told = this.h.all("SELECT data FROM alerts WHERE type = 'unknown_stop' AND t >= ?", now - 2 * T.DAY).map((a) => JSON.parse(a.data));
    const live = [...this.poller.live.values()].filter((p) => vehicles.has(p.id) && p.lat != null && p.recordTime && now - p.recordTime <= offMs && p.status !== 'offline');
    for (const p of live) {
      if (SKIP_TYPES.has(vehicles.get(p.id).type) || driving(p) || !this.unknown(p.lat, p.lng)) continue;
      const stop = this.stopOf(p, now);
      if (!stop || now - stop.since < this.minutes * 60e3) continue;
      const { since } = stop;
      const lat = round6(stop.lat), lng = round6(stop.lng), day = T.dayOf(since);
      // One message per spot: none while one there is still standing, nor for another stop there begun the same day.
      if (told.some((d) => haversineM(d.lat, d.lng, lat, lng) <= SPOT_M && (!d.leftAt || T.dayOf(d.since) === day))) continue;
      const others = live.filter((o) => o.id !== p.id && !driving(o) && haversineM(o.lat, o.lng, lat, lng) <= SPOT_M).map((o) => o.id);
      const data = {
        lat, lng, since, address: p.address || null, near: this.places.nearest(lat, lng),
        from: this.cameFrom(p.id, since), others, quiet: this.quiet(now), leftAt: null,
      };
      const a = this.rules.raise({
        key: `unknown_stop:${p.id}:${since}`, type: 'unknown_stop', severity: 'warning', vehicleId: p.id, t: now,
        title: `Notanish joyda turibdi: ${this.rules.label(p.id)}`, body: this.body(data, now), data,
      });
      if (a) {
        told.push(data);
        this.log.info?.(`unknown stop: vehicle ${p.id} for ${Math.round((now - since) / 60e3)} min`);
      }
    }
  }

  /** The site's line: how long, since when, where. */
  body(d, now) {
    const where = d.address || (d.near ? `eng yaqin joy: ${d.near.name}, ${km(d.near.m)}` : '');
    const stood = d.leftAt ? `${dur(d.leftAt - d.since)} turdi (${T.hmOn(d.since, now)}–${T.hm(d.leftAt)})` : `${T.hmOn(d.since, now)} dan beri turibdi (${dur(now - d.since)})`;
    return [stood, where].filter(Boolean).join(' · ');
  }

  /** Trucks told about in the last day that have gone 150 m away since: the alert gets the time they left. */
  watch(now) {
    for (const a of this.h.all("SELECT * FROM alerts WHERE type = 'unknown_stop' AND t >= ?", now - WATCH_MS)) {
      const d = JSON.parse(a.data);
      if (d.leftAt) continue;
      const p = this.poller.live.get(a.vehicle_id);
      if (!p || p.lat == null || haversineM(p.lat, p.lng, d.lat, d.lng) <= MOVE_M) continue;
      const first = this.h.all('SELECT t, lat, lng FROM positions WHERE vehicle_id = ? AND t > ? ORDER BY t', a.vehicle_id, d.since)
        .find((r) => haversineM(r.lat, r.lng, d.lat, d.lng) > MOVE_M);
      d.leftAt = first?.t ?? p.recordTime;
      this.h.run('UPDATE alerts SET data = ?, body = ? WHERE id = ?', JSON.stringify(d), this.body(d, now), a.id);
      const view = this.rules.view(this.h.get('SELECT * FROM alerts WHERE id = ?', a.id));
      bus.emit('alert:update', view);
      bus.emit('unknown_stop:left', view);
    }
  }
}

const round6 = (x) => Math.round(x * 1e6) / 1e6;
const driving = (p) => p.status === 'moving' && (p.speed ?? 0) >= DRIVING_KMH;

/** "47 daqiqa" / "1 soat 10 daqiqa". */
function dur(ms) {
  const m = Math.round(ms / 60e3), h = Math.floor(m / 60);
  return h ? `${h} soat${m % 60 ? ` ${m % 60} daqiqa` : ''}` : `${m} daqiqa`;
}

/** "350 m" / "1,2 km". */
function km(m) {
  return m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1).replace('.', ',')} km`;
}

module.exports = { UnknownStops, dur, km, MOVE_M, SPOT_M, SKIP_TYPES };
