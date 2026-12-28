'use strict';
/**
 * Texts for people outside the app: daily and monthly report, where the fleet is now, camera-vs-GPS check. Labels in
 * Uzbek.
 *
 * The daily and monthly reports are short on purpose (the owner found a long one hard to read): one line of totals,
 * then one table with a truck per row (its reys, then a column per place: no name written twice), km, fuel drained and
 * the driver's first name and the truck's kind, and the place totals. How many of each kind of truck drove goes under the totals; under the table the
 * trucks that didn't drive, the ones GPS heard nothing from, and how many reys went to places with no name. Places
 * that are no reys (second yard, filling station) are left out altogether: the owner asked (9 Dec 2026). Each is written twice: as a
 * Telegram rich message (Bot API 10.1) and as an ordinary HTML message, which goes out when Telegram refuses the rich
 * one.
 *
 * km and fuel are the same daily_stats the Hisobot page shows, so answering doesn't load GoGPS (a month used to take
 * minutes). A reys is a trip to a site, by GPS (src/reys.js), the same on the site: the gate cameras were
 * down for days at a time, and a truck's work is where it went, not how often it passed the gate.
 */
const T = require('./time');
const { hm, hmOn } = T;
const { escape } = require('./telegram/format');
const { vehicleLabel, prettyPlate, haversineM, plateKey } = require('./gps/normalize');
const { latin } = require('../public/js/latin.js'); // the browser's own: one way of writing a street everywhere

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

/** A GPS address in Latin letters, without the city and country every one of them ends with. */
function shortAddress(a) { return latin(cityless(a)); }
function cityless(a) {
  for (const tail of [', Ташкент, Узбекистан', ', Узбекистан']) {
    if (a.endsWith(tail) && a !== tail.replace(/^, /, '')) return a.slice(0, -tail.length);
  }
  return a;
}

const km = (x) => (x >= 0.5 ? group3(String(Math.round(x))) : '–');

/** "Каримов Шавкат" → "Шавкат": the first name alone, as the owner asked. Written surname first, as in their table. */
function firstName(s) {
  const [last, first] = s.trim().split(/\s+/);
  return first || last;
}

/** A truck's kind, in its row. */
const KIND = { mixer: 'Mikser', dump: 'Samosval', excavator: 'Ekskavator', car: 'Yengil', other: 'Boshqa' };
const KINDS = { mixer: '🚛 Mikserlar', dump: '🚚 Samosvallar', excavator: '🚜 Ekskavatorlar', car: '🚗 Yengil mashinalar' };
const OTHERS = '🚙 Boshqalar';
/** "🚛 Mikserlar: 13 tadan 8 tasi · 🚚 Samosvallar: 4 tadan 2 tasi": how many of each kind drove. Nothing until a kind is set. */
function kindsText(r) {
  const all = [...r.cars.map((c) => [c, 1]), ...r.still.map((c) => [c, 0]), ...r.silent.map((c) => [c, 0])];
  if (!all.some(([c]) => KINDS[c.type])) return null;
  const by = new Map();
  for (const [c, drove] of all) {
    const k = KINDS[c.type] || OTHERS;
    const g = by.get(k) || { n: 0, drove: 0 };
    g.n++;
    g.drove += drove;
    by.set(k, g);
  }
  return [...by].sort((a, b) => (a[0] === OTHERS) - (b[0] === OTHERS) || b[1].n - a[1].n)
    .map(([k, g]) => `${k}: ${g.n} tadan ${g.drove} tasi`).join(' · ');
}

/** "<b>19 ta reys</b> · 19 mashinadan 16 tasi yurdi": every truck of the fleet is in the report. km are in the table. */
function totalsText(r) {
  const out = [`<b>${r.trips} ta reys</b>`];
  const rest = r.still.length + r.silent.length;
  out.push(rest ? `${r.cars.length + rest} mashinadan ${r.cars.length} tasi yurdi` : `${r.cars.length} mashina yurdi`);
  return out.join(' · ');
}

/** "Yurmadi: 85 159 YAA, …": the trucks of the fleet with no row: no reys, whatever km they drove (the owner asked). */
const stillText = (r) => (r.still.length ? `Yurmadi: ${r.still.map((c) => link(c.href, escape(c.label))).join(', ')}` : null);

/** "📵 Signal yo'q: 85 117 АА (6-dekabrdan beri), …": GPS heard nothing from them, so nobody knows whether they drove. */
const silentText = (r) => (r.silent.length
  ? `📵 Signal yo'q: ${r.silent.map((c) => `${link(c.href, escape(c.label))}${c.since ? ` (${dayName(c.since)}dan beri)` : ''}`).join(', ')}` : null);

/**
 * No truck made a reys (and none lost fuel): one sentence instead of "0 ta reys · 19 mashinadan 0 tasi yurdi", the
 * kinds at "0 tasi" and every plate on the Yurmadi line (the owner asked, 28 Dec 2026). Silent trackers keep their
 * line: that is a different problem, and it needs fixing.
 */
const NONE = "<b>Hech bir mashina ishlamadi</b> — birorta ham reys yo'q.";
const noneWorked = (r) => !r.cars.length;

const unnamedText = (r) => (r.unnamed ? `❔ ${r.unnamed} ta reys nomsiz joyga${r.namePlacesHref ? ` · ${link(r.namePlacesHref, 'nom berish')}` : ''}` : null);

/**
 * The report as a rich message: one table, a truck per row and a place per column, so no name is written twice.
 * @param {object} r  Reports#data(), with heading
 */
function richReport(r) {
  const out = [`<h3>${escape(r.heading)}</h3>`];
  if (!r.cars.length && !r.still.length && !r.silent.length) return [...out, '<p>Harakat qayd etilmagan.</p>'].join('\n');
  if (noneWorked(r)) return [...out, `<p>${NONE}</p>`, ...(silentText(r) ? [`<p>${silentText(r)}</p>`] : [])].join('\n');
  const fleet = kindsText(r);
  out.push(`<p>${totalsText(r)}${fleet ? `<br>${fleet}` : ''}</p>`);
  const drain = r.drain > 0, drivers = r.cars.some((c) => c.driver), kinds = r.cars.some((c) => KIND[c.type]);
  const n = (x) => `<td align="right">${x}</td>`;
  const head = ['<th>Mashina</th>', '<th align="right">Reys</th>', ...r.places.map((p) => `<th align="right">${link(p.href, escape(p.name))}</th>`),
    '<th align="right">Km</th>', drain ? '<th align="right">To\'kildi, L</th>' : '', drivers ? '<th>Haydovchi</th>' : '', kinds ? '<th>Turi</th>' : ''];
  const rows = r.cars.map((c) => ['<tr>', `<td>${link(c.href, escape(c.label))}</td>`, n(c.trips || '–'), ...r.places.map((p) => n(c.byPlace.get(p.id) || '–')),
    n(km(c.km)), drain ? n(c.drain ? `⚠️ ${num(c.drain)}` : '–') : '', drivers ? `<td>${c.driver ? escape(firstName(c.driver)) : '–'}</td>` : '',
    kinds ? `<td>${KIND[c.type] || '–'}</td>` : '', '</tr>'].join(''));
  const b = (x) => `<td align="right"><b>${x}</b></td>`;
  const total = ['<tr><td><b>Jami</b></td>', b(r.trips), ...r.places.map((p) => b(p.trips)), b(km(r.km)), drain ? b(num(r.drain)) : '', drivers ? '<td></td>' : '', kinds ? '<td></td>' : '', '</tr>'].join('');
  if (rows.length) out.push('<table bordered striped compact>', `<tr>${head.join('')}</tr>`, ...rows, total, '</table>');
  for (const x of [stillText(r), silentText(r)]) if (x) out.push(`<p>${x}</p>`);
  const u = unnamedText(r);
  if (u) out.push(`<p>${u}</p>`);
  return out.filter(Boolean).join('\n');
}

/** The same report as an ordinary HTML message (no tables there), for when the rich one is refused. */
function plainReport(r) {
  const out = [`<b>${escape(r.heading)}</b>`];
  if (!r.cars.length && !r.still.length && !r.silent.length) return [...out, 'Harakat qayd etilmagan.'].join('\n');
  if (noneWorked(r)) return [...out, NONE, ...(silentText(r) ? [silentText(r)] : [])].join('\n');
  out.push(totalsText(r));
  const kinds = kindsText(r);
  if (kinds) out.push(kinds);
  out.push('');
  for (const c of r.cars) {
    const parts = [...r.places.filter((p) => c.byPlace.has(p.id)).map((p) => `${escape(p.name)}: ${c.byPlace.get(p.id)}`),
      c.km >= 0.5 ? `${km(c.km)} km` : '', c.drain ? `⚠️ ${num(c.drain)} L to'kildi` : '', c.driver ? escape(firstName(c.driver)) : '', KIND[c.type] || ''].filter(Boolean);
    out.push(`${link(c.href, `<b>${escape(c.label)}</b>`)} — ${parts.join(' · ')}`);
  }
  for (const x of [stillText(r), silentText(r)]) if (x) out.push(x);
  out.push('');
  if (r.places.length) out.push('📍 <b>Joylar</b>', ...r.places.map((p) => `${link(p.href, escape(p.name))} — ${p.trips}`), `<b>Jami: ${r.trips} ta reys</b>`);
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
   * The numbers of a report for [from, to]: every truck that drove, went to a site or lost fuel, with its reys
   * per place, km and fuel drained; the rest of the fleet, which stood or sent nothing; the places that count as reys, in
   * order of their reys, those with no name together at the end; the fleet's km.
   * `until` (ms): the period ends then, not at the end of `to`: the evening report is the day to 20:00, whenever it is
   * made, so its km are asked of GoGPS for those hours (the day's stored km go on growing).
   */
  async data(from, to, { until = null } = {}) {
    const byPlace = new Map(), byCar = new Map();
    for (const r of this.places?.tripsByVehicle(from, to, { until }) || []) {
      const p = byPlace.get(r.place_id) || { id: r.place_id, name: r.name ?? 'Nomsiz joy', trips: 0 };
      p.trips += r.trips;
      byPlace.set(r.place_id, p);
      if (!byCar.has(r.vehicle_id)) byCar.set(r.vehicle_id, new Map());
      byCar.get(r.vehicle_id).set(r.place_id, r.trips);
    }
    const nameless = (p) => p.id == null;
    const places = [...byPlace.values()].sort((a, b) => nameless(a) - nameless(b) || b.trips - a.trips || a.name.localeCompare(b.name))
      .map((p) => ({ ...p, href: (nameless(p) ? this.links.unnamed?.(from, to) : this.links.places?.(from, to, p.id)) ?? null }));
    let stats = new Map(this.h.all(`SELECT v.*, SUM(d.km) km, SUM(d.drain_l) drain_l
      FROM daily_stats d JOIN vehicles v ON v.id = d.vehicle_id AND v.active = 1 WHERE d.day BETWEEN ? AND ? GROUP BY v.id`, from, to).map((v) => [v.id, v]));
    if (until != null) {
      try {
        const got = await this.analytics?.totals?.(T.dayStart(from), until);
        if (got) {
          stats = new Map(this.h.all('SELECT * FROM vehicles WHERE active = 1').filter((v) => got.has(v.id))
            .map((v) => [v.id, { ...v, km: got.get(v.id).km || 0, drain_l: got.get(v.id).drain_l || 0 }]));
        }
      } catch (e) { this.log.warn?.(`km to ${hm(until)} for the report: ${e.message}; the day's so far instead`); }
    }
    // The fleet: what GPS follows. A plate only the cameras know has no km to show.
    const fleet = new Map(this.h.all('SELECT * FROM vehicles WHERE active = 1 AND in_gps = 1 AND camera_only = 0').map((v) => [v.id, v]));
    const cars = [], still = [];
    for (const id of new Set([...fleet.keys(), ...stats.keys(), ...byCar.keys()])) {
      const v = stats.get(id) || fleet.get(id) || this.h.get('SELECT * FROM vehicles WHERE id = ?', id);
      const went = byCar.get(id) || new Map();
      const c = { id, label: vehicleLabel(v), href: this.links.vehicle?.(id) ?? null, km: v.km || 0, drain: v.drain_l || 0,
        byPlace: went, trips: [...went.values()].reduce((a, x) => a + x, 0),
        type: v.type, driver: v.driver || null };
      // A row is for a truck that made reys; the rest go on the Yurmadi line, km or not (the owner asked, 9 Dec 2026). A
      // fuel drain keeps its row all the same: the warning would be lost.
      if (c.trips > 0 || c.drain > 0) cars.push(c);
      else if (fleet.has(id)) still.push(c);
    }
    cars.sort((a, b) => b.trips - a.trips || b.km - a.km || a.label.localeCompare(b.label));
    // Of the ones that stood, those GPS heard nothing from: a dead tracker, not a parked truck. positions keeps every
    // record since the poller first ran; before that, or for days it heard no truck at all (the app down), nobody knows.
    const start = T.dayStart(from), end = until ?? T.dayStart(to) + T.DAY;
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
    const sum = (k) => cars.reduce((a, c) => a + (c[k] || 0), 0);
    return { cars, still, silent, places, unnamed: byPlace.get(null)?.trips || 0, namePlacesHref: this.links.unnamed?.(from, to) ?? null,
      trips: sum('trips'), km: sum('km'), drain: sum('drain') };
  }

  /** Both ways of writing one report: `rich` for sendRichMessage, `text` for sendMessage. */
  async report(heading, from, to, opts) {
    const r = { heading, ...(await this.data(from, to, opts)) };
    return { rich: richReport(r), text: plainReport(r) };
  }

  /**
   * Today's numbers may be up to 10 minutes old: refresh them before answering. `stats` false: the stored km are not
   * wanted (the evening report asks GoGPS for its own hours), so GoGPS being down doesn't hold the report up.
   */
  async fresh(day, now = Date.now(), { stats = true } = {}) {
    const today = day === T.today(now);
    const stale = today || !this.h.get('SELECT 1 FROM daily_stats WHERE day = ? LIMIT 1', day);
    if (stats && stale && this.analytics) await this.analytics.rollup(day);
    // The last 5 minutes of place visits, unless a place's whole history is being worked out: that can take minutes.
    if (today && this.places && !this.places.computing.size) await this.places.refresh(now);
  }

  /**
   * "📊 2-dekabr, chorshanba"; today's adds the time it was made. `until` (ms, that day): the day from 00:00 to then,
   * "· 20:00 holatiga", even when made later.
   */
  async daily(day, now = Date.now(), until = null) {
    await this.fresh(day, now, { stats: until == null });
    const ms = T.dayStart(day) + 12 * 3600e3;
    let heading = `📊 ${dayName(day)}, ${WEEKDAYS[T.weekdayOf(ms) - 1]}`;
    if (until != null) heading += ` · ${hm(until)} holatiga`;
    else if (day === T.today(now)) heading += ` · ${hm(now)} holatiga`;
    return this.report(heading, day, day, { until });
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

  /**
   * Where every fleet vehicle is now, by GPS. In a yard: the main one or a place marked as a yard (since 30 Nov 2026 the
   * fleet stands at TBB Hovli-2), each yard under its own name once there is more than one.
   */
  yard(now = Date.now()) {
    const main = this.cfg.yard.name;
    const byYard = new Map([[main, []]]);
    const away = [], silent = [];
    for (const v of this.h.all('SELECT * FROM vehicles WHERE active = 1 AND in_gps = 1 ORDER BY name')) {
      const p = this.poller?.live.get(v.id);
      if (!p || p.status === 'offline') { silent.push(vehicleLabel(v)); continue; }
      const place = p.inYard ? null : this.places?.yardAt(p.lat, p.lng);
      if (p.inYard || place) {
        // Since when: the main yard's crossing; at a yard place, the visit going on there.
        const since = p.inYard ? this.poller.openVisit.get(v.id)?.enter_t ?? p.recordTime : this.places.stayStart(place.id, v.id, p.recordTime);
        const name = place ? place.name : main;
        if (!byYard.has(name)) byYard.set(name, []);
        byYard.get(name).push({ since, text: `• ${this.name(v)} — ${now - since > 24 * 3600e3 ? "24 soatdan ko'proq" : `${hmOn(since, now)} dan beri`}` });
      } else if ((p.shown ?? p.status) === 'moving') away.push(`• ${this.name(v)} — yo'lda`);
      else away.push(`• ${this.name(v)} — turibdi: ${escape(this.places?.at(p.lat, p.lng)?.name || shortAddress(p.address || ''))}`);
    }
    const yards = [...byYard].filter(([name, list]) => list.length || name === main);
    const total = yards.reduce((a, [, list]) => a + list.length, 0);
    const many = (this.places?.yards().length ?? 0) > 0;
    const out = [`🅿️ <b>Hovlida — ${total} ta</b> (GPS, ${hm(now)})`];
    for (const [name, list] of yards) {
      if (many && list.length) out.push(`<i>${escape(name)}</i> — ${list.length} ta`);
      out.push(...list.sort((a, b) => a.since - b.since).map((x) => x.text));
    }
    out.push('', `🛣 <b>Tashqarida — ${away.length} ta</b>`, ...away);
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

module.exports = { Reports, shortAddress, richReport, plainReport, KIND };
