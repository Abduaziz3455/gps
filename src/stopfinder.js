'use strict';
const { haversineM } = require('./gps/normalize');

// Checked against the real fleet on 4 Nov 2026; see docs/ARCHITECTURE.md, section 6a.
const MIN_STOP_MS = 5 * 60e3; // real stops fall into under 3 min (traffic) or 5+ min, with few in between
const MERGE_GAP_MS = 20 * 60e3; // drift or a short shuffle is not a new visit; real trucks never came back within 20-90 min
const CLUSTER_M = 150; // stops this close to each other are one spot; at 100 m the busiest real site fell apart

/**
 * Stops from position samples fed in time order: runs of standing samples, with pieces close in time and place added up
 * into one, because real trucks flicker to "moving" while they stand (166 pieces were 49 visits). `onStop` hears each
 * stop of 5+ min standing in all, as {vehicle_id, lat, lng, t, last}: the place and time where it began, and its end.
 */
class StopFinder {
  constructor(onStop) {
    this.onStop = onStop;
    this.runs = new Map(); // vehicle -> standing samples since its last move
    this.open = new Map(); // vehicle -> the stop those runs add up to so far
  }

  _flush(vid) {
    const v = this.open.get(vid);
    if (v && v.stoppedMs >= MIN_STOP_MS) this.onStop({ vehicle_id: vid, lat: v.lat, lng: v.lng, t: v.start, last: v.last });
    this.open.delete(vid);
  }

  _end(vid, r) {
    const v = this.open.get(vid);
    if (v && r.start - v.last <= MERGE_GAP_MS && haversineM(r.lat, r.lng, v.lat, v.lng) <= CLUSTER_M) {
      v.last = r.last;
      v.stoppedMs += r.last - r.start;
      return;
    }
    this._flush(vid);
    this.open.set(vid, { start: r.start, last: r.last, lat: r.lat, lng: r.lng, stoppedMs: r.last - r.start });
  }

  add(p) {
    const r = this.runs.get(p.vehicle_id);
    if (p.status === 'moving') {
      if (r) { r.last = p.t; this._end(p.vehicle_id, r); this.runs.delete(p.vehicle_id); }
    } else if (r) r.last = p.t;
    else this.runs.set(p.vehicle_id, { start: p.t, last: p.t, lat: p.lat, lng: p.lng });
  }

  finish() {
    for (const [vid, r] of this.runs) this._end(vid, r);
    this.runs.clear();
    for (const vid of [...this.open.keys()]) this._flush(vid);
  }
}

module.exports = { StopFinder, MIN_STOP_MS, MERGE_GAP_MS, CLUSTER_M };
