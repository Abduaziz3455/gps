'use strict';
/**
 * Groups whose members may open the mini app without a site account. `access` says how much of it:
 *   map  (/xarita)  the live map alone, without the day's figures or the passes;
 *   full (/ilova)   what a dispatcher sees and does there: passes with photos, alerts, reports.
 * This is apart from who is sent gate alerts, reports and outage notices (src/telegram/recipients.js).
 *
 * Membership is Telegram's: whoever is in the group now. A mini app opened from a t.me link doesn't say which chat it
 * came from, so it is asked of each of these groups with getChatMember, which Telegram promises only to a bot that is an
 * administrator there. The bot should be one anyway: it pins the button.
 */
const { escape } = require('./format');

const MEMBER = new Set(['creator', 'administrator', 'member']);
const CACHE_MS = 60e3;

class MapGroups {
  constructor({ h, tg, log = console }) {
    this.h = h;
    this.tg = tg;
    this.log = log;
    this.cache = new Map(); // telegram user id -> {chatId|null, until}
  }

  list() { return this.h.all('SELECT chat_id, title, message_id, access FROM tg_map_groups ORDER BY added_at'); }

  has(chatId) { return !!this.h.get('SELECT 1 FROM tg_map_groups WHERE chat_id = ?', String(chatId)); }

  /** `access`: map | full. Writing the other command changes it, for the sessions already open too (src/auth.js). */
  add(chatId, title, access = 'map', now = Date.now()) {
    this.h.run(`INSERT INTO tg_map_groups (chat_id, title, access, added_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET title = excluded.title, access = excluded.access`, String(chatId), title, access, now);
    this.cache.clear();
  }

  /** The group's members may no longer open the app: its members' sessions end with it. */
  remove(chatId) {
    const id = String(chatId);
    const gone = this.h.tx(() => {
      this.h.run('DELETE FROM map_sessions WHERE chat_id = ?', id);
      return this.h.run('DELETE FROM tg_map_groups WHERE chat_id = ?', id).changes === 1;
    });
    this.cache.clear();
    return gone;
  }

  /** Telegram gave the group a new id (it became a supergroup). */
  move(oldId, newId) {
    this.h.tx(() => {
      this.h.run('UPDATE OR REPLACE tg_map_groups SET chat_id = ? WHERE chat_id = ?', String(newId), String(oldId));
      this.h.run('UPDATE map_sessions SET chat_id = ? WHERE chat_id = ?', String(newId), String(oldId));
    });
    this.cache.clear();
  }

  /**
   * The group that lets this Telegram user in, or null; one with full access before one with the map alone. Remembered for a minute: the mini app asks again each time it
   * opens and every hour while open.
   */
  async memberOf(tgId, now = Date.now()) {
    const key = String(tgId);
    const hit = this.cache.get(key);
    if (hit && hit.until > now) return hit.chatId;
    let found = null;
    const groups = this.list();
    for (const g of [...groups.filter((x) => x.access === 'full'), ...groups.filter((x) => x.access !== 'full')]) {
      const chat = await this.isMember(g.chat_id, key);
      if (chat) { found = chat; break; }
    }
    this.cache.set(key, { chatId: found, until: now + CACHE_MS });
    if (this.cache.size > 2000) for (const [k, v] of this.cache) if (v.until <= now) this.cache.delete(k);
    return found;
  }

  /** The group's id (new, if Telegram moved it meanwhile) when the user is in it; otherwise null. */
  async isMember(chatId, userId) {
    let chat = String(chatId);
    for (let i = 0; i < 2; i++) {
      try {
        const m = await this.tg.getChatMember(chat, userId);
        return MEMBER.has(m.status) || (m.status === 'restricted' && m.is_member === true) ? chat : null;
      } catch (e) {
        if (e.moveTo && i === 0) { this.move(chat, e.moveTo); chat = e.moveTo; continue; }
        // "user not found" / "PARTICIPANT_ID_INVALID": not in the group. Anything else is logged and counts as no.
        if (!/user not found|participant_id_invalid|member not found/i.test(e.message)) this.log.warn?.(`map group ${chat}: membership check failed: ${e.message}`);
        return null;
      }
    }
    return null;
  }

  /**
   * Posts the button that opens the app in the group and pins it, replacing the one pinned before. Returns what to tell the admin
   * when pinning wasn't allowed, or null.
   */
  async post(chatId, link, { full = false } = {}) {
    const id = String(chatId);
    const old = this.h.get('SELECT message_id FROM tg_map_groups WHERE chat_id = ?', id)?.message_id;
    const text = full
      ? "📱 <b>TBB Dispatcher</b>\n\nXarita, darvoza, ogohlantirishlar va hisobot bitta ilovada. Guruh a'zolari login va parolsiz kiradi.\n\nPastdagi tugmani bosing. Faqat Telegram ilovasida ochiladi (telefon yoki kompyuter)."
      : "🗺 <b>Mashinalar xaritasi</b>\n\nHamma mashinalar hozir qayerda: harakatda, turibdi yoki aloqasiz. Xarita har 10 soniyada yangilanadi.\n\nPastdagi tugmani bosing. Faqat Telegram ilovasida ochiladi (telefon yoki kompyuter).";
    const msg = await this.tg.sendText(text, id, { reply_markup: { inline_keyboard: [[{ text: full ? '📱 Ilovani ochish' : '🗺 Xaritani ochish', url: link }]] } });
    this.h.run('UPDATE tg_map_groups SET message_id = ? WHERE chat_id = ?', msg.message_id, id);
    if (old) await this.tg.call('unpinChatMessage', { chat_id: id, message_id: old }).catch(() => {});
    try {
      await this.tg.call('pinChatMessage', { chat_id: id, message_id: msg.message_id, disable_notification: false });
      return null;
    } catch (e) {
      this.log.warn?.(`map group ${id}: pin failed: ${e.message}`);
      return "⚠️ Xabarni qadab bo'lmadi: botni guruh administratori qiling (xabarlarni qadash va a'zolarni ko'rish huquqi bilan), keyin buyruqni qayta yozing.";
    }
  }

  /** The pinned button goes when the group loses the app. Best effort: the bot may already be out of the group. */
  async unpin(chatId, messageId) {
    if (!messageId) return;
    await this.tg.call('unpinChatMessage', { chat_id: String(chatId), message_id: messageId }).catch(() => {});
    await this.tg.call('deleteMessage', { chat_id: String(chatId), message_id: messageId }).catch(() => {});
  }

  text() {
    const rows = this.list();
    if (!rows.length) return '';
    const part = (head, list) => (list.length ? [`${head} — ${list.length} ta guruh</b>`, ...list.map((r) => `👥 ${escape(r.title)} — <code>${escape(r.chat_id)}</code>`)].join('\n') : '');
    return [part("📱 <b>Butun ilova, loginsiz", rows.filter((r) => r.access === 'full')), part('🗺 <b>Faqat xarita', rows.filter((r) => r.access !== 'full'))].filter(Boolean).join('\n\n');
  }
}

module.exports = { MapGroups };
