'use strict';
/**
 * Texts for people outside the app: daily and monthly report, where the fleet is now, camera-vs-GPS check. Labels in
 * Uzbek.
 *
 * The daily and monthly reports are short on purpose (the owner found a long one hard to read): one line of totals,
 * then one table with a truck per row and a place per column (no name written twice), km and fuel drained, and the
 * place totals; under it the trucks that didn't drive, the ones GPS heard nothing from, the places that are no reys
 * (second yard, filling station) and how often trucks stood at places with no name. Each is written twice: as a
 * Telegram rich message (Bot API 10.1) and as an ordinary HTML message, which goes out when Telegram refuses the rich
 * one.
 *
 * km and fuel are the same daily_stats the Hisobot page shows, so answering doesn't load GoGPS (a month used to take
 * minutes). A reys is a visit to a place the owner named, from the GPS positions (src/places.js): the gate cameras were
 * down for days at a time, and a truck's work is where it went, not how often it passed the gate.
 */
const T = require('./time');
const { hm, hmOn } = T;
const { escape } = require('./telegram/format');
const { vehicleLabel, prettyPlate, haversineM, plateKey } = require('./gps/normalize');

const MONTHS = ['Yanvar', 'Fevral', 'Mart', 'Aprel', 'May', 'Iyun', 'Iyul', 'Avgust', 'Sentyabr', 'Oktyabr', 'Noyabr', 'Dekabr'];
const WEEKDAYS = ['dushanba', 'seshanba', 'chorshanba', 'payshanba', 'juma', 'shanba', 'yakshanba'];
const group3 = (s) => s.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const num = (x) => group3(x.toFixed(1));
const COUNTED = "('confirmed','unconfirmed','history')";
const NEAR_YARD_M = 500; // farther than this while standing, at a camera read: GPS has the truck somewhere else
const attr = (s) => escape(s).replace(/"/g, '&quot;');
/** "6-dekabr". */
const dayName = (day) => `${Number(day.slice(8, 10))}-${MONTHS[Number(day.slice(5, 7)) - 1].toLowerCase()}`;
const link = (href, inner) => (href ? `<a href="${attr(href)}">${inner}</a>` : inner);

/** Drop the city and country every GPS address ends with. */
function shortAddress(a) {
  for (const tail of [', Ташкент, Узбекистан', ', Узбекистан']) {
    if (a.endsWith(tail) && a !== tail.replace(/^, /, '')) return a.slice(0, -tail.length);
  }
  return a;
}

/** "Hovli-2 — 54 marta, Zapravka — 8 marta": the places whose visits are no reys. */
const otherText = (r) => r.other.map((p) => `${link(p.href, escape(p.name))} — ${p.trips} marta`).join(', ');

const km = (x) => (x >= 0.5 ? group3(String(Math.round(x))) : '–');

/** "<b>19 reys</b> · 1 380 km · 19 mashinadan 16 tasi yurdi": every truck of the fleet is in the report. */
function totalsText(r) {
  const out = [`<b>${r.trips} reys</b>`];
  if (r.km >= 0.5) out.push(`${km(r.km)} km`);
  const rest = r.still.length + r.silent.length;
  out.push(rest ? `${r.cars.length + rest} mashinadan ${r.cars.length} tasi yurdi` : `${r.cars.length} mashina yurdi`);
  return out.join(' · ');
}

/** "Yurmadi: 85 159 YAA, …": the trucks of the fleet with no row (standing all day, maybe with the engine on). */
const stillText = (r) => (r.still.length ? `Yurmadi: ${r.still.map((c) => link(c.href, escape(c.label))).join(', ')}` : null);

/** "📵 Signal yo'q: 85 117 АА (6-dekabrdan beri), …": GPS heard nothing from them, so nobody knows whether they drove. */
const silentText = (r) => (r.silent.length
  ? `📵 Signal yo'q: ${r.silent.map((c) => `${link(c.href, escape(c.label))}${c.since ? ` (${dayName(c.since)}dan beri)` : ''}`).join(', ')}` : null);

const unnamedText = (r) => (r.unnamed?.stops
  ? `❔ Nomsiz joylarda ${r.unnamed.stops} marta to'xtashdi (${r.unnamed.spots} ta joy)${r.namePlacesHref ? ` · ${link(r.namePlacesHref, 'nom berish')}` : ''}` : null);

/**
 * The report as a rich message: one table, a truck per row and a place per column, so no name is written twice.
 * @param {object} r  Reports#data(), with heading
 */
function richReport(r) {
  const out = [`<h3>${escape(r.heading)}</h3>`];
  if (!r.cars.length) return [...out, '<p>Harakat qayd etilmagan.</p>'].join('\n');
  out.push(`<p>${totalsText(r)}</p>`);
  const drain = r.drain > 0;
  const n = (x) => `<td align="right">${x}</td>`;
  const head = ['<th>Mashina</th>', ...r.places.map((p) => `<th align="right">${link(p.href, escape(p.name))}</th>`),
    '<th align="right">Km</th>', drain ? '<th align="right">To\'kildi, L</th>' : ''];
  const rows = r.cars.map((c) => ['<tr>', `<td>${link(c.href, escape(c.label))}</td>`, ...r.places.map((p) => n(c.byPlace.get(p.id) || '–')),
    n(km(c.km)), drain ? n(c.drain ? `⚠️ ${num(c.drain)}` : '–') : '', '</tr>'].join(''));
  const b = (x) => `<td align="right"><b>${x}</b></td>`;
  const total = ['<tr><td><b>Jami</b></td>', ...r.places.map((p) => b(p.trips)), b(km(r.km)), drain ? b(num(r.drain)) : '', '</tr>'].join('');
  out.push('<table bordered striped compact>', `<tr>${head.join('')}</tr>`, ...rows, total, '</table>');
  for (const x of [stillText(r), silentText(r)]) if (x) out.push(`<p>${x}</p>`);
  if (r.other.length) out.push(`<p>Reys hisoblanmaydi: ${otherText(r)}</p>`);
  const u = unnamedText(r);
  if (u) out.push(`<p>${u}</p>`);
  return out.filter(Boolean).join('\n');
}

/** The same report as an ordinary HTML message (no tables there), for when the rich one is refused. */
function plainReport(r) {
  const out = [`<b>${escape(r.heading)}</b>`];
  if (!r.cars.length) return [...out, 'Harakat qayd etilmagan.'].join('\n');
  out.push(totalsText(r), '');
  for (const c of r.cars) {
    const parts = [...r.places.filter((p) => c.byPlace.has(p.id)).map((p) => `${escape(p.name)}: ${c.byPlace.get(p.id)}`),
      c.km >= 0.5 ? `${km(c.km)} km` : '', c.drain ? `⚠️ ${num(c.drain)} L to'kildi` : ''].filter(Boolean);
    out.push(`${link(c.href, `<b>${escape(c.label)}</b>`)} — ${parts.join(' · ')}`);
  }
  for (const x of [stillText(r), silentText(r)]) if (x) out.push(x);
  out.push('');
  if (r.places.length) out.push('📍 <b>Joylar</b>', ...r.places.map((p) => `${link(p.href, escape(p.name))} — ${p.trips}`), `<b>Jami: ${r.trips} reys</b>`);
  if (r.other.length) out.push(`Reys hisoblanmaydi: ${otherText(r)}`);
  if (r.drain) out.push(`⚠️ To'kildi: ${num(r.drain)} L`);
  const u = unnamedText(r);
  if (u) out.push('', u);
  return out.join('\n');
}

class Reports {
  /**
   * @param {object} o
   * @param {{vehicle?: (id: number) => string|null, places?: (from: string, to: string, placeId?: number) => string|null}} [o.links]
   *   where a vehicle's name and a place's name lead; without one, plain text
   */
  constructor({ h, analytics, poller, gate, config, places = null, links = {}, log = console }) {
    this.h = h;
    this.analytics = analytics;
    this.poller = poller;
    this.gate = gate;
    this.cfg = config;
    this.places = places;
    this.links = links;
    this.log = log;
  }

  /** The vehicle's real plate, bold. */
  name(v) { return `<b>${escape(vehicleLabel(v))}</b>`; }

  /**
   * The numbers of a report for [from, to]: every truck that drove, went to a named place or lost fuel, with its reys
   * per place, km and fuel drained; the rest of the fleet, which stood or sent nothing; the places that count as reys, in
   * order of their reys; the ones that don't (the owner marks them on the Joylar page); the fleet's km; stops at unnamed
   * places.
   */
  async data(from, to) {
    const byPlace = new Map(), byCar = new Map();
    for (const r of this.places?.tripsByVehicle(from, to) || []) {
      const p = byPlace.get(r.place_id) || { id: r.place_id, name: r.name, counts: r.counts_trip !== 0, trips: 0 };
      p.trips += r.trips;
      byPlace.set(r.place_id, p);
      if (!p.counts) continue;
      if (!byCar.has(r.vehicle_id)) byCar.set(r.vehicle_id, new Map());
      byCar.get(r.vehicle_id).set(r.place_id, r.trips);
    }
    const all = [...byPlace.values()].sort((a, b) => b.trips - a.trips || a.name.localeCompare(b.name))
      .map((p) => ({ ...p, href: this.links.places?.(from, to, p.id) ?? null }));
    const stats = new Map(this.h.all(`SELECT v.*, SUM(d.km) km, SUM(d.drain_l) drain_l
      FROM daily_stats d JOIN vehicles v ON v.id = d.vehicle_id AND v.active = 1 WHERE d.day BETWEEN ? AND ? GROUP BY v.id`, from, to).map((v) => [v.id, v]));
    // The fleet: what GPS follows. A plate only the cameras know has no km to show.
    const fleet = new Map(this.h.all('SELECT * FROM vehicles WHERE active = 1 AND in_gps = 1 AND camera_only = 0').map((v) => [v.id, v]));
    const cars = [], still = [];
    for (const id of new Set([...fleet.keys(), ...stats.keys(), ...byCar.keys()])) {
      const v = stats.get(id) || fleet.get(id) || this.h.get('SELECT * FROM vehicles WHERE id = ?', id);
      const places = byCar.get(id) || new Map();
      const c = { id, label: vehicleLabel(v), href: this.links.vehicle?.(id) ?? null, km: v.km || 0, drain: v.drain_l || 0,
        byPlace: places, trips: [...places.values()].reduce((a, x) => a + x, 0) };
      // Under 1 km is standing: the fuel sensor's "used" for a truck idling at the yard is no work (22 L in an hour, 7 Dec).
      if (c.trips > 0 || c.km >= 1 || c.drain > 0) cars.push(c);
      else if (fleet.has(id)) still.push(c);
    }
    cars.sort((a, b) => b.trips - a.trips || b.km - a.km || a.label.localeCompare(b.label));
    // Of the ones that stood, those GPS heard nothing from: a dead tracker, not a parked truck. positions keeps every
    // record since the poller first ran; before that, or for days it heard no truck at all (the app down), nobody knows.
    const start = T.dayStart(from), end = T.dayStart(to) + T.DAY;
    const oldest = this.h.get('SELECT MIN(t) t FROM positions').t;
    const known = oldest != null && oldest <= start && !!this.h.get('SELECT 1 FROM positions INDEXED BY positions_t WHERE t >= ? AND t < ? LIMIT 1', start, end);
    const silent = [];
    for (const c of known ? [...still] : []) {
      const last = this.h.get('SELECT MAX(t) t FROM positions WHERE vehicle_id = ? AND t < ?', c.id, end).t;
      if (last != null && last >= start) continue;
      silent.push({ ...c, since: last == null ? null : T.dayOf(last) });
      still.splice(still.indexOf(c), 1);
    }
    for (const list of [still, silent]) list.sort((a, b) => a.label.localeCompare(b.label));
    let unnamed = null;
    try {
      if (this.places) unnamed = await this.places.unnamedStops(from, to, { top: 0 });
    } catch (e) { this.log.warn?.(`unnamed stops for the report: ${e.message}`); }
    const sum = (k) => cars.reduce((a, c) => a + (c[k] || 0), 0);
    return { cars, still, silent, places: all.filter((p) => p.counts), other: all.filter((p) => !p.counts), unnamed, namePlacesHref: this.links.places?.(from, to) ?? null,
      trips: sum('trips'), km: sum('km'), drain: sum('drain') };
  }

  /** Both ways of writing one report: `rich` for sendRichMessage, `text` for sendMessage. */
  async report(heading, from, to) {
    const r = { heading, ...(await this.data(from, to)) };
    return { rich: richReport(r), text: plainReport(r) };
  }

  /** Today's numbers may be up to 10 minutes old: refresh them before answering. */
  async fresh(day, now = Date.now()) {
    const today = day === T.today(now);
    const stale = today || !this.h.get('SELECT 1 FROM daily_stats WHERE day = ? LIMIT 1', day);
    if (stale && this.analytics) await this.analytics.rollup(day);
    // The last 5 minutes of place visits, unless a place's whole history is being worked out: that can take minutes.
    if (today && this.places && !this.places.computing.size) await this.places.refresh(now);
  }

  /** "📊 2-dekabr, chorshanba"; today's adds the time it was made. */
  async daily(day, now = Date.now()) {
    await this.fresh(day, now);
    const ms = T.dayStart(day) + 12 * 3600e3;
    let heading = `📊 ${dayName(day)}, ${WEEKDAYS[T.weekdayOf(ms) - 1]}`;
    if (day === T.today(now)) heading += ` · ${hm(now)} holatiga`;
    return this.report(heading, day, day);
  }

  /** "📅 Dekabr 2026"; the month still going adds the day and time it was made. */
  async monthly(year, month, now = Date.now()) {
    const from = `${year}-${String(month).padStart(2, '0')}-01`;
    const to = T.addDays(month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`, -1);
    const day = T.today(now);
    let heading = `📅 ${MONTHS[month - 1]} ${year}`;
    if (day >= from && day <= to) {
      await this.fresh(day, now);
      heading += ` · ${Number(day.slice(8, 10))}-${MONTHS[month - 1].toLowerCase()}, ${hm(now)} holatiga`;
    }
    return this.report(heading, from, to);
  }

  /** Where every fleet vehicle is now, by GPS. */
  yard(now = Date.now()) {
    const atYard = [], away = [], silent = [];
    for (const v of this.h.all('SELECT * FROM vehicles WHERE active = 1 AND in_gps = 1 ORDER BY name')) {
      const p = this.poller?.live.get(v.id);
      if (!p || p.status === 'offline') { silent.push(vehicleLabel(v)); continue; }
      if (p.inYard) {
        const since = this.poller.openVisit.get(v.id)?.enter_t ?? p.recordTime;
        atYard.push({ since, text: `• ${this.name(v)} — ${now - since > 24 * 3600e3 ? "24 soatdan ko'proq" : `${hmOn(since, now)} dan beri`}` });
      } else if (p.status === 'moving') away.push(`• ${this.name(v)} — yo'lda`);
      else away.push(`• ${this.name(v)} — turibdi: ${escape(this.places?.at(p.lat, p.lng)?.name || shortAddress(p.address || ''))}`);
    }
    const out = [`🅿️ <b>Hovlida — ${atYard.length} ta</b> (GPS, ${hm(now)})`, ...atYard.sort((a, b) => a.since - b.since).map((x) => x.text),
      '', `🛣 <b>Tashqarida — ${away.length} ta</b>`, ...away];
    if (silent.length) out.push('', `📵 <b>Signal yo'q</b> (${this.cfg.gps.offlineMinutes} daqiqadan ortiq): ${escape(silent.join(', '))}`);
    return out.join('\n');
  }

  /**
   * Does each camera plate really belong to the GPS vehicle it is matched to? For every pass: did GPS see the vehicle
   * cross the yard boundary, and was it standing somewhere else at that moment (a misread or a wrong match)?
   */
  audit(days = 3, now = Date.now()) {
    const since = now - days * T.DAY;
    const before = this.cfg.nvr.matchBeforeSec * 1000, after = this.cfg.nvr.exitConfirmMin * 60e3;
    const y = this.cfg.yard;
    const stats = new Map();
    const rows = this.h.all(`SELECT g.*, v.name gps_name, v.plate v_plate, v.display, v.id vid FROM gate_events g JOIN vehicles v ON v.camera_only = 0 AND v.id = g.vehicle_id
      WHERE g.t >= ? AND g.plate IS NOT NULL AND g.status IN ${COUNTED} ORDER BY g.t`, since);
    for (const g of rows) {
      const st = stats.get(g.plate) || { plate: g.plate, gpsName: g.gps_name, alias: plateKey(g.gps_name) !== g.plate, exits: 0, confirmed: 0, offsets: [], entries: 0, mismatches: [] };
      stats.set(g.plate, st);
      if (g.direction === 'out') {
        st.exits++;
        const v = this.h.get('SELECT exit_t FROM yard_visits WHERE vehicle_id = ? AND exit_t BETWEEN ? AND ? ORDER BY ABS(exit_t - ?) LIMIT 1', g.vid, g.t - before, g.t + after, g.t);
        if (v) { st.confirmed++; st.offsets.push(Math.abs(v.exit_t - g.t) / 1000); }
      } else st.entries++;
      const p = this.h.get('SELECT t, lat, lng, status FROM positions WHERE vehicle_id = ? AND t BETWEEN ? AND ? ORDER BY ABS(t - ?) LIMIT 1', g.vid, g.t - 10 * 60e3, g.t + 2 * 60e3, g.t);
      if (p && p.status !== 'moving') {
        const m = haversineM(p.lat, p.lng, y.lat, y.lng);
        if (m > NEAR_YARD_M) {
          const s = T.localIso(g.t);
          st.mismatches.push(`${s.slice(8, 10)}.${s.slice(5, 7)} ${s.slice(11, 16)} ${g.direction === 'out' ? 'chiqish' : 'kirish'}: GPS bo'yicha hovlidan ${(m / 1000).toFixed(1)} km uzoqda`);
        }
      }
    }
    return [...stats.values()].sort((a, b) => Number(!a.mismatches.length) - Number(!b.mismatches.length) || Number(!a.alias) - Number(!b.alias) || a.plate.localeCompare(b.plate));
  }

  auditText(days = 3) {
    const rows = this.audit(days);
    const out = [`🔍 <b>Kamera va GPS tekshiruvi</b> (oxirgi ${days} kun)`, ''];
    for (const s of rows) {
      let line = `<b>${escape(prettyPlate(s.plate))}</b>${s.alias ? ` = GPS'da ${escape(s.gpsName)}` : ''}: ${s.exits} chiqish`;
      if (s.exits) {
        line += `, ${s.confirmed} tasini GPS tasdiqladi`;
        if (s.offsets.length) line += ` (o'rtacha ${Math.round(s.offsets.reduce((a, b) => a + b, 0) / s.offsets.length)} s farq)`;
      }
      out.push(`${s.mismatches.length ? '⚠️' : '✅'} ${line}; ${s.entries} kirish`);
      for (const m of s.mismatches.slice(-3)) out.push(`    ${escape(m)}`);
    }
    if (!rows.length) out.push("Bu davrda GPS ro'yxatidagi mashina kamerada ko'rinmagan.");
    out.push('', rows.some((s) => s.mismatches.length) ? "⚠️ Mos kelmaganlar bor: kamera raqami boshqa mashinaniki bo'lishi mumkin." : "👍 Hammasi mos: har bir raqam to'g'ri GPS mashinasiga tegishli.");
    out.push("<i>Chiqishda GPS mashinasi shu daqiqalarda hovli chegarasidan chiqqan bo'lsa, tasdiqlangan hisoblanadi. Ba'zi yuk mashinalari darvoza oldida to'xtaydi, ular tasdiqlanmaydi, lekin xato ham emas.</i>");
    return out.join('\n');
  }

  /** One warning for the admins, sent with the daily report; null when every pairing checks out. */
  mismatchLine(days = 1) {
    const bad = this.audit(days).filter((s) => s.mismatches.length);
    if (!bad.length) return null;
    return `⚠️ Kamera va GPS mos kelmadi: ${bad.map((s) => `${prettyPlate(s.plate)} (${s.mismatches.length} marta)`).join(', ')}. Batafsil: /tekshir`;
  }
}

module.exports = { Reports, shortAddress, richReport, plainReport };
