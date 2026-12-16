'use strict';
/**
 * "Notanish joyda turibdi" in Telegram (the rule is src/unknownstops.js): one message to every alert recipient with a
 * picture of the way the truck came, what the dispatcher needs to act, and three buttons:
 *   📡 Jonli kuzatish  the bot sends a Telegram live location of the truck under the message and moves it for an hour
 *   🗺 Xaritada        the truck's day in the mini app (its track, where it is now), or the site's map without it
 *   📍 Joyni nomlash   the site's Joylar page at that point: once named, trucks standing there are not told about again
 * When the truck leaves, the message is corrected to say when, so the chat never shows an old "turibdi".
 *
 * "Yoqilg'i to'kildi" (src/rules.js) goes the same way, to the same chats: a picture of where the truck was when the
 * fuel went, the litres, the truck, when and where, and the first two buttons. GoGPS tells of a drain while it is still
 * going on: when a later read has more litres, every message is corrected to the new amount.
 */
const bus = require('../bus');
const T = require('../time');
const trackmap = require('../trackmap');
const { tileBuffer } = require('../tiles');
const { vehicleLabel, haversineM } = require('../gps/normalize');
const { shortAddress, KIND } = require('../reports');
const { dur, km } = require('../unknownstops');
const { escape } = require('./format');

const LIVE_S = 3600; // one hour; pressing again afterwards starts another
const LIVE_EVERY_MS = 20e3; // Telegram limits edits in a group: one move every 20 s at most
const LIVE_MOVE_M = 15;
const TRACK_BACK_MS = 3 * 3600e3; // the picture shows the way from the last named place, three hours at most
const TRACK_DEFAULT_MS = 90 * 60e3; // when it didn't come from a named place
const DRAIN_TRACK_MS = 60 * 60e3; // a drain's picture: the hour before it
const TYPES = new Set(['unknown_stop', 'fuel_drain']);

/**
 * The message's text. `a`: the alert (Rules.view), `v`: the vehicle row, `others`: labels of trucks standing there too.
 */
function stopCaption(a, v, others = []) {
  const d = a.data;
  const kind = KIND[v?.type];
  const lines = [d.leftAt
    ? `✅ <b>Notanish joyda ${dur(d.leftAt - d.since)} turdi</b>, ${T.hm(d.leftAt)} da ketdi`
    : `⚠️ <b>Notanish joyda turibdi: ${dur(a.t - d.since)}</b>`];
  lines.push(`🚛 <b>${escape(a.vehicleLabel || '')}</b>${kind ? ` · ${kind}` : ''}${v?.driver ? ` · ${escape(v.driver)}` : ''}`);
  lines.push(`🕑 ${d.leftAt ? `${T.hmOn(d.since, a.t)} – ${T.hm(d.leftAt)}` : `${T.hmOn(d.since, a.t)} dan beri`}`);
  const near = d.near ? `eng yaqin joy: ${escape(d.near.name)}, ${km(d.near.m)}` : '';
  lines.push(`📍 ${d.address ? `${escape(shortAddress(d.address))}${near ? ` (${near})` : ''}` : near || "manzil noma'lum"}`);
  if (d.from) lines.push(`↩️ Qayerdan: ${escape(d.from.name)}, ${T.hmOn(d.from.t, a.t)} da chiqqan`);
  if (others.length) lines.push(`👥 Shu yerda yana: ${others.map(escape).join(', ')}`);
  return lines.join('\n');
}

/** A drain's message text. `now`: when it is sent (the time gets its date when that isn't today). */
function drainCaption(a, v, now = Date.now()) {
  const d = a.data || {};
  const kind = KIND[v?.type];
  const lines = [`🚨 <b>Yoqilg'i to'kildi: ${Math.round(d.litres)} L</b>`];
  lines.push(`🚛 <b>${escape(a.vehicleLabel || '')}</b>${kind ? ` · ${kind}` : ''}${v?.driver ? ` · ${escape(v.driver)}` : ''}`);
  lines.push(`🕑 ${T.hmOn(a.t, now)} da`);
  const near = d.near;
  if (near?.m === 0) lines.push(`📍 ${escape(near.name)}`);
  else {
    const n = near ? `eng yaqin joy: ${escape(near.name)}, ${km(near.m)}` : '';
    lines.push(`📍 ${d.address ? `${escape(shortAddress(d.address))}${n ? ` (${n})` : ''}` : n || "joyi noma'lum"}`);
  }
  if (d.speed) lines.push(`🛣 Harakatda edi: ${d.speed} km/soat`);
  return lines.join('\n');
}

class StopAlerts {
  /**
   * @param {object} o
   * @param {(param: string) => string|null} o.appLink  a mini app link, null without the mini app
   * @param {(z, x, y) => Promise<Buffer>} [o.tile]  map tiles for the picture (tests give their own)
   */
  constructor({ h, tg, config, places, poller, recipients, outbox, channel, appLink, tile = null, log = console }) {
    this.h = h;
    this.tg = tg;
    this.config = config;
    this.places = places;
    this.poller = poller;
    this.recipients = recipients;
    this.outbox = outbox;
    this.channel = channel;
    this.appLink = appLink;
    this.tile = tile || ((z, x, y) => tileBuffer(z, x, y, { config }));
    this.log = log;
    this.shares = (h.kvGet('tg_live', []) || []).filter((s) => s.until > Date.now()); // live locations being moved
    this.starting = new Set(); // chat:vehicle being sent: two quick presses make one live location
    this.listeners = {
      alert: (a) => this.onAlert(a),
      'unknown_stop:left': (a) => this.onLeft(a),
      'fuel_drain:changed': (a) => this.onChanged(a),
      positions: (list) => this.onPositions(list),
    };
  }

  // --- the message -----------------------------------------------------------------------------

  onAlert(a) {
    if (!TYPES.has(a.type) || a.silent) return;
    const chats = this.recipients.all();
    if (!chats.length) this.log.warn?.(`${a.type} ${a.id} not sent: no recipients`);
    for (const chat of chats) this.outbox.enqueue({ channel: this.channel, target: chat, kind: 'stop', ref: a.id, dedupe: `stop:${a.id}` });
  }

  /** The truck left: every message already sent is corrected. One not sent yet goes out corrected anyway. */
  onLeft(a) {
    for (const r of this.h.all('SELECT chat_id FROM tg_stop_msgs WHERE alert_id = ?', a.id)) {
      this.outbox.enqueue({ channel: this.channel, target: r.chat_id, kind: 'stop_edit', ref: a.id, dedupe: `stopleft:${a.id}` });
    }
  }

  /** A drain's litres grew: every message already sent says the new amount. Each amount is one correction. */
  onChanged(a) {
    for (const r of this.h.all('SELECT chat_id FROM tg_stop_msgs WHERE alert_id = ?', a.id)) {
      this.outbox.enqueue({ channel: this.channel, target: r.chat_id, kind: 'stop_edit', ref: a.id, dedupe: `drainfix:${a.id}:${Math.round(a.data.litres)}` });
    }
  }

  alert(id) {
    const r = this.h.get('SELECT * FROM alerts WHERE id = ?', id);
    if (!r) return null;
    const v = r.vehicle_id ? this.h.get('SELECT * FROM vehicles WHERE id = ?', r.vehicle_id) : null;
    return { id: r.id, type: r.type, t: r.t, vehicleId: r.vehicle_id, vehicleLabel: v ? vehicleLabel(v) : null, data: JSON.parse(r.data), v };
  }

  caption(a) {
    if (a.type === 'fuel_drain') return drainCaption(a, a.v);
    const others = (a.data.others || []).map((id) => this.h.get('SELECT * FROM vehicles WHERE id = ?', id)).filter(Boolean).map(vehicleLabel);
    return stopCaption(a, a.v, others);
  }

  buttons(a) {
    const site = this.config.publicOrigin;
    const map = this.appLink(`v${a.vehicleId}`) || (site ? `${site}/#/xarita?v=${a.vehicleId}` : null);
    const rows = [[{ text: '📡 Jonli kuzatish', callback_data: `live:${a.id}` }, ...(map ? [{ text: '🗺 Xaritada', url: map }] : [])]];
    if (site && a.type === 'unknown_stop') rows.push([{ text: '📍 Joyni nomlash', url: `${site}/#/joylar?lat=${a.data.lat.toFixed(6)}&lng=${a.data.lng.toFixed(6)}&alert=${a.id}` }]);
    return { inline_keyboard: rows };
  }

  /** The way it came, as a JPEG; null when it can't be drawn (the message then goes as text). */
  async picture(a) {
    const d = a.data;
    if (d?.lat == null) return null; // a drain with no stored position near its time
    const drain = a.type === 'fuel_drain';
    const start = drain ? a.t - DRAIN_TRACK_MS : Math.max(d.from?.t ?? d.since - TRACK_DEFAULT_MS, d.since - TRACK_BACK_MS);
    try {
      const rows = this.h.all('SELECT lat, lng FROM positions WHERE vehicle_id = ? AND t >= ? AND t <= ? ORDER BY t', a.vehicleId, start, a.t);
      const y = this.config.yard;
      const places = [{ name: y.name, lat: y.lat, lng: y.lng, radiusM: y.radiusM, yard: true }, ...this.places.list()];
      // The green dot is where it came from only when the track reaches back that far (it is cut at three hours).
      const from = !drain && d.from && d.from.t >= start && rows.length ? rows[0] : null;
      return await trackmap.render({ track: [...rows, { lat: d.lat, lng: d.lng }], stop: { lat: d.lat, lng: d.lng, label: a.vehicleLabel }, from, places }, { tile: this.tile });
    } catch (e) {
      this.log.warn?.(`${a.type} ${a.id}: no picture (${e.message})`);
      return null;
    }
  }

  /** The outbox's sender for 'stop' and 'stop_edit'. */
  async send(row) {
    const a = this.alert(row.ref);
    if (!a) return;
    const extra = { reply_markup: this.buttons(a) };
    if (row.kind === 'stop_edit') {
      const m = this.h.get('SELECT * FROM tg_stop_msgs WHERE alert_id = ? AND chat_id = ?', a.id, row.target);
      if (!m) return;
      try {
        if (m.file_id) await this.tg.editCaption(row.target, m.message_id, this.caption(a), extra);
        else await this.tg.editText(row.target, m.message_id, this.caption(a), extra);
      } catch (e) {
        if (/not modified|message to edit not found|can't be edited/i.test(e.message)) return; // nothing left to correct
        throw e;
      }
      return;
    }
    if (this.h.get('SELECT 1 FROM tg_stop_msgs WHERE alert_id = ? AND chat_id = ?', a.id, row.target)) return; // sent before a restart
    if (a.data.quiet) extra.disable_notification = true;
    const caption = this.caption(a);
    const had = this.h.get('SELECT file_id FROM tg_stop_msgs WHERE alert_id = ? AND file_id IS NOT NULL LIMIT 1', a.id)?.file_id;
    let msg, fileId = null;
    if (had) {
      msg = await this.tg.sendPhoto(caption, had, row.target, extra);
      fileId = had;
    } else {
      const jpeg = await this.picture(a);
      if (jpeg) {
        msg = await this.tg.sendPhoto(caption, { name: `joy-${a.id}`, data: jpeg }, row.target, extra);
        fileId = msg.photo?.[msg.photo.length - 1]?.file_id ?? null;
      } else msg = await this.tg.sendText(caption, row.target, extra);
    }
    this.h.run('INSERT OR REPLACE INTO tg_stop_msgs (alert_id, chat_id, message_id, file_id, sent_at) VALUES (?, ?, ?, ?, ?)', a.id, row.target, msg.message_id, fileId, Date.now());
    // The truck left while this was on its way: the correction for the other chats didn't know of this message yet.
    if (!a.data.leftAt && this.alert(a.id)?.data.leftAt) {
      this.outbox.enqueue({ channel: this.channel, target: row.target, kind: 'stop_edit', ref: a.id, dedupe: `stopleft:${a.id}` });
    }
    const litres = a.type === 'fuel_drain' ? this.alert(a.id)?.data.litres : null; // a drain that grew meanwhile, the same
    if (litres != null && Math.round(litres) !== Math.round(a.data.litres)) {
      this.outbox.enqueue({ channel: this.channel, target: row.target, kind: 'stop_edit', ref: a.id, dedupe: `drainfix:${a.id}:${Math.round(litres)}` });
    }
  }

  // --- live location ---------------------------------------------------------------------------

  /** "📡 Jonli kuzatish": a live location of the truck under the message, moved for an hour. */
  async live({ args, chat, message }) {
    const a = this.alert(Number(args[0]));
    if (!a?.vehicleId) return 'Mashina topilmadi';
    const p = this.poller?.live.get(a.vehicleId);
    if (!p || p.lat == null) return "Mashinaning joyi hozir noma'lum";
    const now = Date.now();
    const chatId = String(chat.id);
    const key = `${chatId}:${a.vehicleId}`;
    if (this.starting.has(key) || this.shares.some((s) => s.chat === chatId && s.vehicleId === a.vehicleId && s.until > now)) return `📡 ${a.vehicleLabel} allaqachon jonli ko'rsatilmoqda`;
    this.starting.add(key);
    let m;
    try {
      m = await this.tg.sendLocation(chatId, p.lat, p.lng, {
        live_period: LIVE_S, ...(p.status === 'moving' && p.course ? { heading: Math.round(p.course) || 360 } : {}),
        reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
      });
    } finally {
      this.starting.delete(key);
    }
    this.shares.push({ chat: chatId, messageId: m.message_id, vehicleId: a.vehicleId, until: now + LIVE_S * 1000, lat: p.lat, lng: p.lng, at: now });
    this.save();
    return `📡 ${a.vehicleLabel}: 1 soat jonli ko'rsatiladi`;
  }

  onPositions(list) {
    const now = Date.now();
    for (const p of list) {
      for (const s of this.shares) {
        if (s.vehicleId !== p.id || s.busy || s.until <= now || now - s.at < LIVE_EVERY_MS || p.lat == null) continue;
        if (haversineM(s.lat, s.lng, p.lat, p.lng) < LIVE_MOVE_M) continue;
        s.busy = true;
        this.tg.editLiveLocation(s.chat, s.messageId, p.lat, p.lng, p.status === 'moving' && p.course ? { heading: Math.round(p.course) || 360 } : {})
          .then(() => { Object.assign(s, { lat: p.lat, lng: p.lng, at: Date.now() }); this.save(); })
          .catch((e) => {
            // Wait before the next try, as long as Telegram asks: trying every poll would only lengthen its limit.
            s.at = Date.now() + (e.retryAfterMs || 0);
            if (/not modified/i.test(e.message)) return;
            this.log.warn?.(`live location in ${s.chat}: ${e.message}`);
            if (/not found|can't be edited|expired|stopped/i.test(e.message)) { s.until = 0; this.save(); }
          })
          .finally(() => { s.busy = false; });
      }
    }
  }

  save() {
    const now = Date.now();
    this.shares = this.shares.filter((s) => s.until > now);
    this.h.kvSet('tg_live', this.shares.map((s) => ({ chat: s.chat, messageId: s.messageId, vehicleId: s.vehicleId, until: s.until, lat: s.lat, lng: s.lng, at: s.at })));
  }

  start() {
    for (const [k, fn] of Object.entries(this.listeners)) bus.on(k, fn);
  }

  stop() {
    for (const [k, fn] of Object.entries(this.listeners)) bus.off(k, fn);
  }
}

module.exports = { StopAlerts, stopCaption, drainCaption, LIVE_S };
