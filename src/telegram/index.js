'use strict';
/**
 * Telegram: gate alerts with photos, commands, scheduled reports and outage messages. It only listens: everything it
 * reacts to arrives on the bus, and everything it sends goes through the outbox. Without a bot token it isn't loaded.
 *
 * An alert is built once and the same text and photos go to every recipient, uploaded only for the first of them.
 */
const fs = require('node:fs');
const bus = require('../bus');
const T = require('../time');
const { TelegramClient, TelegramError } = require('./client');
const { Recipients } = require('./recipients');
const { MapGroups } = require('./mapgroups');
const { Bot } = require('./bot');
const { registerCommands } = require('./commands');
const { gateCaption, systemText, escape } = require('./format');
const { GateDetails } = require('../gatedetails');
const { Reports } = require('../reports');
const { StopAlerts } = require('./stops');
const { Holidays } = require('../holidays');

const CHANNEL = 'telegram';
const LATE_AFTER_MS = 6 * 60e3; // the normal way takes up to about 5.5 min (an exit waiting for GPS); later than that is news
const TOP_VIEW_FAILS = 5; // this many top views in a row failed: a warning
const STUCK_MS = 10 * 60e3;
const CONFLICT_RECENT_MS = 2 * 60e3;
const SILENT_MS = 90e3; // a poll is answered within about 25 s: Telegram quiet for longer than this can't be reached
const TOLD_AFTER = new Set(['server_internet', 'telegram_stuck']); // problems that keep their own alarm from arriving
const KEEP_DAYS = 90;

class Telegram {
  constructor(ctx) {
    const { h, config, gate, gps, poller, analytics, places, health, outbox, log } = ctx;
    this.h = h;
    this.cfg = config.telegram;
    this.config = config;
    this.gate = gate;
    this.outbox = outbox;
    this.log = log;
    this.tg = ctx.telegramClient || new TelegramClient({ token: this.cfg.token, apiBase: this.cfg.apiBase, log });
    this.recipients = new Recipients({ h, configured: this.cfg.chatIds });
    this.mapGroups = new MapGroups({ h, tg: this.tg, log });
    this.details = new GateDetails({ h, gps, poller, config, log });
    // A vehicle in a report opens in the mini app; a place opens the site's Joylar page for the report's days.
    const site = config.publicOrigin;
    const links = {
      vehicle: (id) => this.appLink(`v${id}`),
      places: (from, to, placeId = null) => (site ? `${site}/#/joylar?from=${from}&to=${to}${placeId ? `&place=${placeId}` : ''}` : null),
      unnamed: (from, to) => (site ? `${site}/#/reyslar?from=${from}&to=${to}&nomsiz=1` : null), // each with its street and a button to name it
    };
    this.holidays = new Holidays(h);
    this.reports = new Reports({ h, analytics, poller, gate, config, places, links, log });
    // The mini app (docs/telegram-mini-app-plan.md): advertised by the bot only once it is set up in BotFather.
    this.miniAppUrl = this.cfg.miniApp && config.publicOrigin ? `${config.publicOrigin}/tg/` : null;
    if (this.cfg.miniApp && !config.publicOrigin) log.warn?.('TELEGRAM_MINI_APP is on but PUBLIC_ORIGIN is empty: the mini app is not offered');
    this.bot = new Bot({ tg: this.tg, h, recipients: this.recipients, mapGroups: this.mapGroups, adminIds: this.cfg.adminIds, miniAppUrl: this.miniAppUrl, log });
    const miniApp = this.miniAppUrl ? { url: this.miniAppUrl, link: (p) => this.appLink(p) } : null;
    registerCommands(this.bot, { ...ctx, tg: this.tg, recipients: this.recipients, mapGroups: this.mapGroups, reports: this.reports, holidays: this.holidays, miniApp });
    // "Notanish joyda turibdi" (src/unknownstops.js): its message, its correction, and the live location button.
    this.stops = new StopAlerts({ h, tg: this.tg, config, places, poller, recipients: this.recipients, outbox, channel: CHANNEL, appLink: (p) => this.appLink(p), tile: ctx.tile, log });
    this.bot.action('live', (c) => this.stops.live(c));
    outbox.register(CHANNEL, (row) => this.send(row), { onGiveUp: (row, e) => this.gaveUp(row, e) });
    this.listeners = {
      'gate:final': (ev) => this.onGate(ev),
      alert: (a) => this.onAlert(a),
    };
    this.timer = null;
    this.bot.onBack = () => {
      const n = this.outbox.retryNow(CHANNEL);
      if (n) log.info?.(`telegram is back: sending ${n} waiting messages now`);
    };
    if (health) health.telegram = (now) => this.reach(now);
    health?.addCheck('telegram', 'Telegram', (now) => this.problems(now));
    if (gate?.topView) health?.addCheck('topview', 'Yuqoridan rasm', (now) => this.topViewProblems(now));
    if (!this.cfg.adminIds.length) log.warn?.('ADMIN_IDS is empty: nobody can use bot commands or get reports');
  }

  // --- what goes out ---------------------------------------------------------------------------

  /** Runs inside the transaction that marks the event final: it is queued for everyone, or stays pending. */
  onGate(ev) {
    if (!ev || (!ev.vehicleId && !this.cfg.allVehicles)) return;
    const chats = this.recipients.all();
    if (!chats.length) this.log.warn?.(`gate event ${ev.id} not sent: no recipients (add the bot to a group and send /ulash there)`);
    for (const chat of chats) this.outbox.enqueue({ channel: CHANNEL, target: chat, kind: 'gate', ref: ev.id, dedupe: `gate:${ev.id}` });
  }

  /**
   * Outage and recovery messages: to the admins only, never to the groups (the owner's decision, 12 Dec 2026). They are
   * queued like any other and arrive when Telegram is back. An alarm that is over before it could be sent is dropped:
   * the recovery says what it was and for how long, and an alarm arriving after it would look like a new outage.
   */
  onAlert(a) {
    if (a.type !== 'system' || a.silent) return;
    if (a.data?.recovered) {
      const alarm = this.h.get('SELECT id FROM alerts WHERE key = ?', `system:${a.data.problem}:${a.data.since}`);
      if (alarm) this.outbox.cancel(CHANNEL, `alert:${alarm.id}`);
    } else if (TOLD_AFTER.has(a.data?.problem) && this.reach().ok === false) return; // it could only arrive once it is over
    for (const chat of new Set(this.cfg.adminIds)) this.outbox.enqueue({ channel: CHANNEL, target: chat, kind: 'text', ref: a.id, payload: { text: systemText(a, { appLink: this.appLink('a') }) }, dedupe: `alert:${a.id}` });
  }

  /**
   * A t.me link that opens the mini app at `param` (e123: gate event, v45: vehicle, a: alerts), from any chat. Needs
   * the bot's username, known from getMe once the bot has started; until then, null.
   */
  appLink(param = '') {
    const bot = this.bot.me.username;
    if (!this.miniAppUrl || !bot) return null;
    return `https://t.me/${bot}?startapp${param ? `=${param}` : ''}`;
  }

  /** The group (/ilova, /xarita) that lets this Telegram user into the mini app without an account; null when none. */
  mapAccess(tgId) {
    return this.miniAppUrl ? this.mapGroups.memberOf(tgId) : Promise.resolve(null);
  }

  /** `text`: HTML, or a report's {rich, text} (src/reports.js), sent rich with the HTML as its fallback. */
  text(chats, text, dedupe) {
    const payload = typeof text === 'string' ? { text } : { text: text.text, rich: text.rich };
    for (const chat of new Set(chats)) this.outbox.enqueue({ channel: CHANNEL, target: chat, kind: 'text', payload, dedupe });
  }

  /** The outbox's sender for this channel. */
  async send(row) {
    try {
      if (row.kind === 'gate') await this.sendGate(row);
      else if (row.kind === 'stop' || row.kind === 'stop_edit') await this.stops.send(row);
      else if (row.kind === 'legacy') await this.sendLegacy(row);
      else if (row.payload.rich) await this.tg.sendRich(row.payload.rich, row.target, row.payload.text);
      else await this.tg.sendText(row.payload.text, row.target);
    } catch (e) {
      if (e.moveTo) this.recipients.move(row.target, e.moveTo);
      throw e;
    }
  }

  async build(ev) {
    const have = this.h.get('SELECT * FROM tg_alerts WHERE event_id = ?', ev.id);
    if (have) return have;
    const details = await this.details.forEvent(ev);
    const late = Date.now() - ev.t;
    const caption = gateCaption(ev, details, { delayMs: late > LATE_AFTER_MS ? late : null, appLink: this.appLink(`e${ev.id}`) });
    this.h.run('INSERT OR IGNORE INTO tg_alerts (event_id, caption, built_at) VALUES (?, ?, ?)', ev.id, caption, Date.now());
    return this.h.get('SELECT * FROM tg_alerts WHERE event_id = ?', ev.id);
  }

  async photos(ev) {
    const out = [];
    for (let i = 0; i < ev.photos.length; i++) {
      try {
        const file = await this.gate.photoFile(ev.id, i);
        if (file && fs.existsSync(file)) out.push({ name: ev.photos[i].name, data: fs.readFileSync(file) });
      } catch (e) {
        this.log.warn?.(`photo ${i} of event ${ev.id}: ${e.message}`);
      }
    }
    return out;
  }

  async sendGate(row) {
    const ev = this.gate.get(row.ref);
    if (!ev) return; // deleted meanwhile: nothing to say
    const alert = await this.build(ev);
    const ids = alert.file_ids ? JSON.parse(alert.file_ids) : null;
    if (ids?.length) {
      try {
        await this.tg.sendPhotos(alert.caption, [], row.target, ids);
        return;
      } catch (e) {
        if (e.permanent || e.moveTo || !/file/i.test(e.message)) throw e;
        this.log.warn?.(`reusing uploaded photos failed (${e.message}); uploading again`);
      }
    }
    const photos = await this.photos(ev);
    if (!photos.length) {
      await this.tg.sendText(alert.caption, row.target);
      return;
    }
    const fileIds = await this.tg.sendPhotos(alert.caption, photos, row.target);
    this.h.run('UPDATE tg_alerts SET file_ids = ? WHERE event_id = ?', JSON.stringify(fileIds), ev.id);
  }

  /** An alert the old notifier had queued but not sent when it was stopped (scripts/import-notifier.js). */
  async sendLegacy(row) {
    const { text, photos = [] } = row.payload;
    const files = photos.filter((p) => fs.existsSync(p.file)).map((p) => ({ name: p.name, data: fs.readFileSync(p.file) }));
    if (files.length) await this.tg.sendPhotos(text, files, row.target);
    else await this.tg.sendText(text, row.target);
  }

  gaveUp(row, e) {
    const why = /forbidden/i.test(e.message) ? 'bot bloklangan yoki /start bosilmagan' : /not found/i.test(e.message) ? 'chat topilmadi' : e.message.slice(0, 120);
    const text = `⚠️ Xabar yetkazilmadi: <code>${escape(row.target)}</code>: ${escape(why)}\nKerak bo'lmasa /uzish ID bilan ro'yxatdan olib tashlang.`;
    this.text(this.cfg.adminIds.filter((a) => a !== row.target), text, `gaveup:${row.target}:${T.today()}`);
  }

  // --- health ----------------------------------------------------------------------------------

  /** Does Telegram answer us? null until it had time to. The health check asks, to tell our internet from others'. */
  reach(now = Date.now()) {
    const { lastOk } = this.tg;
    const from = lastOk || this.startedAt;
    const quiet = !from || now - from >= SILENT_MS;
    return { ok: lastOk && !quiet ? true : from && quiet ? false : null, lastOk };
  }

  problems(now) {
    const out = [];
    if (now - this.bot.conflict < CONFLICT_RECENT_MS) {
      out.push({ key: 'telegram_conflict', part: 'telegram', severity: 'critical', title: 'Telegram bot tokeni boshqa dasturda ham ishlayapti',
        text: "Ikkita dastur bitta bot tokeni bilan ishlayapti: buyruqlar yo'qoladi, xabarlar ikki marta ketadi. Eski botni to'xtating." });
    }
    const oldest = this.outbox.oldestPending(CHANNEL);
    if (oldest && now - oldest > STUCK_MS) {
      out.push({ key: 'telegram_stuck', part: 'telegram', severity: 'critical', title: "Telegramga xabar yuborib bo'lmayapti",
        text: 'Xabarlar navbatda turibdi, Telegram tiklanganda yuboriladi.' });
    }
    return out;
  }

  /**
   * The latest top views all failed. Judged on the latest ones, not on the last hour: on 17 Nov 2026 a count per hour
   * cleared the warning in every quiet hour although nothing had recovered.
   */
  topViewProblems(now) {
    const last = this.gate.recentTopViews(TOP_VIEW_FAILS, now - 24 * 3600e3);
    if (last.length < TOP_VIEW_FAILS || last.some((r) => r.state !== 'failed')) return [];
    const missing = last.filter((r) => r.note === "yozuv tayyor bo'lmadi").length;
    const why = missing > last.length / 2
      ? "NVR bu vaqtlarning yozuvini bermayapti: yuqori kameralar (yo'l kameralari) yozilmayotgan bo'lishi mumkin. NVR da shu kameralarning yozuv holatini tekshiring yoki NVR ni qayta yoqing."
      : `Yozuvni o'qib bo'lmadi (${last[0].note || "noma'lum xato"}). NVR ning 554-porti yopilgan bo'lishi mumkin.`;
    return [{ key: 'topview_failing', part: 'topview', severity: 'warning', title: "Yuqoridan rasm olib bo'lmayapti",
      text: `Oxirgi ${last.length} ta o'tishning yuqoridan rasmi olinmadi. ${why} Xabarlar bitta rasm bilan ketadi.` }];
  }

  summary() {
    return { botUsername: this.bot.me.username || null, recipients: this.recipients.listing(), outbox: this.outbox.counts(CHANNEL), oldestPending: this.outbox.oldestPending(CHANNEL) };
  }

  // --- scheduled reports -----------------------------------------------------------------------

  reportTargets() {
    const chats = [...this.cfg.adminIds];
    if (this.cfg.reportTo === 'groups') chats.push(...this.recipients.groups());
    else if (this.cfg.reportTo === 'all') chats.push(...this.recipients.all());
    return chats;
  }

  /**
   * One round of the schedule: each report time (REPORT_TIME, 07:00 and 20:00 since 9 Dec 2026) sends once a day.
   *
   * A time before noon sends the day before, whole, 00:00 to 00:00: mixers deliver late, and a 22:00 report never showed
   * the 2 reys made after it (7 Dec 2026). It goes until noon only, so starting the app in the evening doesn't send a
   * day the group already had. A time after noon sends the day from 00:00 to that time, sent late or not (the app was
   * down at 20:00): its reys and km stop there. The month's report and the camera check go with the whole day's (the
   * evening's when no time is before noon), so they come once a day. The mark and the queueing are one transaction:
   * never twice, never lost.
   *
   * On a day off (/dam, src/holidays.js) nothing goes. The first morning after it doesn't send the day off either, only
   * the month's report if that was due meanwhile.
   */
  async schedule(now = Date.now()) {
    if (this.holidays.isOff(T.today(now))) return;
    const NOON = 12 * 60, minute = T.minuteOfDay(now);
    const times = this.cfg.reportTimes.map(T.parseHm).sort((a, b) => a - b);
    const morning = times.some((at) => at < NOON);
    for (const at of times) {
      if (minute < at) continue;
      const whole = at < NOON;
      if (whole && minute >= NOON) continue;
      await this.sendDaily(whole ? T.addDays(T.today(now), -1) : T.today(now), whole ? null : at, now, whole || !morning);
    }
  }

  /**
   * One day's report, unless its mark says it went. `at`: minutes after midnight it reports to; null for the day whole.
   * `main`: the camera check and the month's report go with it.
   */
  async sendDaily(day, at, now, main) {
    const whole = at == null;
    // A mark of each kind: the first morning after the evening ones sends the last evening's day again, whole.
    const mark = whole ? 'tg_day_report' : 'tg_daily_report';
    if (this.h.kvGet(mark) !== day && !this.holidays.isOff(day)) {
      const report = await this.reports.daily(day, now, whole ? null : T.dayStart(day) + at * 60e3);
      // The camera check is for whoever looks after the system, not part of the report.
      let warn = null;
      if (main) try { warn = this.reports.mismatchLine(1); } catch (e) { this.log.warn?.(`audit for the daily report: ${e.message}`); }
      this.h.tx(() => {
        this.text(this.reportTargets(), report, `${whole ? 'day' : 'daily'}:${day}`);
        if (warn) this.text(this.cfg.adminIds, warn, `audit:${day}`);
        this.h.kvSet(mark, day);
      });
      this.log.info?.(`daily report queued (${whole ? 'the day before' : `to ${T.hm(T.dayStart(day) + at * 60e3)}`})`);
    }
    if (!main) return;
    const month = this.monthDue(day, now);
    if (month && this.h.kvGet('tg_monthly_report') !== month) {
      const [y, m] = month.split('-').map(Number);
      const text = await this.reports.monthly(y, m, now);
      this.h.tx(() => {
        this.text(this.reportTargets(), text, `monthly:${month}`);
        this.h.kvSet('tg_monthly_report', month);
      });
      this.log.info?.('monthly report queued');
    }
  }

  /**
   * The month ('YYYY-MM') whose last day is `day`, the day today's report is about, or a day whose report was not sent
   * because of the days off just before today; null when none ended.
   */
  monthDue(day, now) {
    for (let sentOn = T.today(now); ; day = T.addDays(day, -1)) {
      if (T.addDays(day, 1).slice(0, 7) !== day.slice(0, 7)) return day.slice(0, 7);
      sentOn = T.addDays(sentOn, -1);
      if (!this.holidays.isOff(sentOn)) return null;
    }
  }

  housekeeping(now = Date.now()) {
    const day = T.today(now);
    if (this.h.kvGet('tg_cleanup') === day) return;
    const before = now - KEEP_DAYS * T.DAY;
    const a = this.outbox.prune(before);
    const b = this.h.run('DELETE FROM tg_alerts WHERE built_at < ?', before).changes + this.h.run('DELETE FROM tg_stop_msgs WHERE sent_at < ?', before).changes;
    this.h.kvSet('tg_cleanup', day);
    if (a || b) this.log.info?.(`telegram housekeeping: removed ${a} deliveries and ${b} alerts older than ${KEEP_DAYS} days`);
  }

  // --- running ---------------------------------------------------------------------------------

  start() {
    for (const [k, fn] of Object.entries(this.listeners)) bus.on(k, fn);
    this.stops.start();
    this.startedAt = Date.now();
    this.bot.start();
    const loop = async () => {
      let wait = 30e3;
      try {
        await this.schedule();
        this.housekeeping();
      } catch (e) {
        this.log.warn?.(`scheduled report failed (${e.message}), retrying in 5 min`);
        wait = 5 * 60e3;
      }
      this.timer = setTimeout(loop, wait);
    };
    this.timer = setTimeout(loop, 10e3);
  }

  stop() {
    clearTimeout(this.timer);
    for (const [k, fn] of Object.entries(this.listeners)) bus.off(k, fn);
    this.stops.stop();
    this.bot.stop();
    this.tg.close();
  }
}

module.exports = { Telegram, TelegramError, CHANNEL, LATE_AFTER_MS };
