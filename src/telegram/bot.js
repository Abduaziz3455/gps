'use strict';
/**
 * Telegram commands: long polling, who may do what, and group membership. What a command does lives with the feature
 * that registers it (src/telegram/commands.js), so a new feature adds a command without touching this file.
 *
 * Access:
 *   public  anyone, in a private chat
 *   group   anyone in a connected alert group, and admins
 *   admin   admins (ADMIN_IDS), in their private chat or in a group
 *   any     anyone in a private chat, anyone in a connected alert group, and admins
 * Anyone else gets their Telegram id from /start or /id, so that an admin can add them.
 */
const { TelegramError } = require('./client');
const { escape } = require('./format');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BACK_AFTER_MS = 60e3; // polls failing for this long are an outage, not a blip
const COMMAND_RE = /^\/([A-Za-z0-9_]+)(?:@(\S+))?(?:\s+(.*))?$/s;

class Bot {
  constructor({ tg, h, recipients, mapGroups = null, adminIds, miniAppUrl = null, log = console }) {
    this.tg = tg;
    this.miniAppUrl = miniAppUrl; // the menu button opens the mini app there (docs/telegram-mini-app-plan.md)
    this.h = h;
    this.recipients = recipients;
    this.mapGroups = mapGroups;
    this.admins = new Set(adminIds.map(String));
    this.log = log;
    this.commands = new Map();
    this.aliases = new Map();
    this.actions = new Map(); // button prefix -> what pressing it does
    this.me = {};
    this.stopped = true;
    this.conflict = 0; // when another program was last seen polling with our token
    this.onBack = null; // called when Telegram answers again after an outage
  }

  /**
   * @param {{name: string, description?: string, access?: 'public'|'group'|'admin'|'any', slow?: boolean, aliases?: string[],
   *   hidden?: boolean, run: (ctx: {args: string[], chat: object, user: string, msg: object, bot: Bot}) => Answer|Promise<Answer>}} c
   * An Answer is the reply's text, or {text, keyboard} with an inline keyboard (rows of buttons).
   */
  command(c) {
    this.commands.set(c.name, { access: 'admin', ...c });
    for (const a of c.aliases || []) this.aliases.set(a, c.name);
    return this;
  }

  /**
   * A button under a message: its callback_data is "<prefix>:<args>". `run` returns the short note Telegram shows to
   * whoever pressed it. Anyone in a connected chat (an alert group, a user added with /qoshish) and admins may press.
   * @param {string} prefix
   * @param {(ctx: {args: string[], chat: object, user: string, message: object, bot: Bot}) => string|Promise<string>} run
   */
  action(prefix, run) {
    this.actions.set(prefix, run);
    return this;
  }

  /** Menu entries for an access level. */
  menu(levels) {
    return [...this.commands.values()].filter((c) => c.description && !c.hidden && (levels.includes(c.access) || c.access === 'any')).map((c) => [c.name, c.description]);
  }

  // --- polling ---------------------------------------------------------------------------------

  start() {
    this.stopped = false;
    this.loop = this._run().catch((e) => this.log.error?.(`telegram bot stopped: ${e.stack || e.message}`));
  }

  stop() { this.stopped = true; }

  async _run() {
    await this.setup();
    let offset = this.h.kvGet('tg_offset');
    let failingSince = 0;
    while (!this.stopped) {
      let updates;
      try {
        updates = await this.tg.getUpdates(offset);
        if (failingSince && Date.now() - failingSince >= BACK_AFTER_MS) this.onBack?.();
        failingSince = 0;
      } catch (e) {
        if (!e.conflict) failingSince ||= Date.now();
        if (e.conflict) {
          // Two programs with one token: every command goes to one of them at random, and alerts go out twice.
          this.conflict = Date.now();
          this.log.warn?.('telegram: another program is polling with this bot token');
          await sleep(30e3);
        } else {
          this.log.warn?.(`getUpdates failed: ${e.message}`);
          await sleep(10e3);
        }
        continue;
      }
      for (const u of updates) {
        offset = u.update_id + 1;
        this.h.kvSet('tg_offset', offset);
        if (u.my_chat_member) await this.membership(u.my_chat_member).catch((e) => this.log.warn?.(`membership: ${e.message}`));
        else if (u.message?.migrate_to_chat_id) this.migrated(u.message.chat.id, u.message.migrate_to_chat_id);
        else if (u.callback_query) this.press(u.callback_query).catch((e) => this.log.warn?.(`button failed: ${e.message}`));
        // Not awaited: a slow report doesn't hold up the next command or the polling.
        else if (u.message) this.handle(u.message).catch((e) => this.log.warn?.(`command failed: ${e.message}`));
      }
    }
  }

  /** Command menus: everyone sees the public ones, admins theirs in their private chat, alert groups the group ones. */
  async setup() {
    try {
      this.me = await this.tg.getMe();
      await this.tg.setCommands(this.menu(['public']));
      for (const admin of this.admins) await this.tg.setCommands(this.menu(['group', 'admin']), { type: 'chat', chat_id: admin });
      for (const group of this.recipients.groups()) await this.groupMenu(group, true);
    } catch (e) {
      this.log.warn?.(`telegram setup (command menus) failed: ${e.message}`);
    }
    await this.menuButton();
  }

  /** The mini app's button in private chats; put back to Telegram's own when the mini app is switched off. */
  async menuButton() {
    const set = this.h.kvGet('tg_menu_button');
    try {
      if (this.miniAppUrl && set !== this.miniAppUrl) {
        await this.tg.setMenuButton({ type: 'web_app', text: 'Ochish', web_app: { url: this.miniAppUrl } });
        this.h.kvSet('tg_menu_button', this.miniAppUrl);
      } else if (!this.miniAppUrl && set) {
        await this.tg.setMenuButton({ type: 'default' });
        this.h.run("DELETE FROM kv WHERE k = 'tg_menu_button'");
      }
    } catch (e) {
      this.log.warn?.(`telegram menu button failed: ${e.message}`);
    }
  }

  async groupMenu(chatId, on) {
    try {
      if (on) await this.tg.setCommands(this.menu(['group']), { type: 'chat', chat_id: chatId });
      else await this.tg.deleteCommands({ type: 'chat', chat_id: chatId });
    } catch (e) {
      this.log.warn?.(`command menu for ${chatId} failed: ${e.message}`);
    }
  }

  // --- commands --------------------------------------------------------------------------------

  async handle(msg) {
    const m = COMMAND_RE.exec((msg.text || '').trim());
    if (!m) return;
    const [, word, addressee, rest] = m;
    if (addressee && this.me.username && addressee.toLowerCase() !== this.me.username.toLowerCase()) return; // for another bot in the group
    const name = this.aliases.get(word.toLowerCase()) || word.toLowerCase();
    const chat = msg.chat;
    const user = String(msg.from?.id ?? '');
    const isPrivate = chat.type === 'private';
    const isAdmin = this.admins.has(user);
    const cmd = this.commands.get(name);
    const inAlertGroup = !isPrivate && this.recipients.groups().includes(String(chat.id));

    const allowed = cmd && (isAdmin || (cmd.access === 'public' && isPrivate) || (cmd.access === 'group' && inAlertGroup)
      || (cmd.access === 'any' && (isPrivate || inAlertGroup)));
    if (!allowed) {
      if (isAdmin) await this.reply(chat.id, "Bunday buyruq yo'q. /yordam");
      else if (isPrivate) await this.reply(chat.id, 'Bu buyruqlar faqat administrator uchun.');
      if (!isAdmin) this.log.info?.(`telegram: /${name} from non-admin ${user} in chat ${chat.id} ignored`);
      return;
    }
    this.log.info?.(`telegram: /${name} from ${isAdmin ? 'admin ' : ''}${user} in chat ${chat.id}`);
    if (cmd.slow) await this.reply(chat.id, '⏳ Tayyorlanmoqda, biroz kuting...');
    let answer;
    try {
      answer = await cmd.run({ args: rest ? rest.trim().split(/\s+/) : [], chat, user, msg, bot: this, isAdmin, isPrivate });
    } catch (e) {
      this.log.warn?.(`telegram: /${name} failed: ${e.stack || e.message}`);
      answer = `Xatolik yuz berdi (${e.name || 'Error'}). Birozdan keyin qayta urinib ko'ring.`;
    }
    if (answer) await this.reply(chat.id, answer);
  }

  /** answer: HTML, or {text, keyboard?, rich?}: with `rich`, a rich message whose fallback is `text`. */
  async reply(chat, answer) {
    const { text, keyboard, rich } = typeof answer === 'string' ? { text: answer } : answer;
    const extra = keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {};
    try {
      if (rich) await this.tg.sendRich(rich, chat, text, extra);
      else await this.tg.sendText(text, chat, extra);
    } catch (e) {
      if (!(e instanceof TelegramError)) throw e;
      this.log.warn?.(`reply to ${chat} failed: ${e.message}`);
    }
  }

  async press(cq) {
    const [prefix, ...args] = String(cq.data || '').split(':');
    const run = this.actions.get(prefix);
    const chat = cq.message?.chat;
    const user = String(cq.from?.id ?? '');
    const allowed = chat && (this.admins.has(user) || this.recipients.all().includes(String(chat.id)));
    let note;
    if (!run) note = 'Bu tugma endi ishlamaydi';
    else if (!allowed) note = 'Bu tugma faqat ulangan guruhda ishlaydi';
    else {
      this.log.info?.(`telegram: button ${prefix} from ${user} in chat ${chat.id}`);
      try {
        note = await run({ args, chat, user, message: cq.message, bot: this });
      } catch (e) {
        this.log.warn?.(`telegram: button ${prefix} failed: ${e.stack || e.message}`);
        note = "Xatolik yuz berdi, birozdan keyin qayta urinib ko'ring";
      }
    }
    try { await this.tg.answerCallback(cq.id, note || ''); } catch (e) { this.log.warn?.(`answering a button failed: ${e.message}`); }
  }

  // --- group membership ------------------------------------------------------------------------

  /** The group became a supergroup and has a new id: follow it (making the bot an admin can do that). */
  migrated(oldId, newId) {
    this.log.info?.(`telegram: group ${oldId} is now ${newId}`);
    if (this.recipients.listing().some((r) => r.chatId === String(oldId))) this.recipients.move(oldId, newId);
    if (this.mapGroups?.has(oldId)) this.mapGroups.move(oldId, newId);
  }

  /** The bot was added to or removed from a group: tell the admins (adding needs their /ulash). */
  async membership(upd) {
    const chat = upd.chat || {};
    if (chat.type !== 'group' && chat.type !== 'supergroup') return;
    const status = upd.new_chat_member?.status;
    const title = escape(chat.title || String(chat.id));
    let text;
    if (status === 'member' || status === 'administrator') {
      const at = this.me.username ? `@${this.me.username}` : '';
      const command = `/ulash${at}`;
      text = `👥 Bot <b>${title}</b> guruhiga qo'shildi.\nXabarlar shu guruhga kelishi uchun guruhda ${command} yozing.${this.miniAppUrl ? `\nFaqat xarita kerak bo'lsa (xabarlarsiz): botni guruh administratori qiling va guruhda /xarita${at} yozing.` : ''}`;
      await this.reply(chat.id, `👋 Salom! Mashina kirib-chiqishi haqidagi xabarlar shu guruhga kelishi uchun administrator ${command} yozsin.`);
    } else if (status === 'left' || status === 'kicked') {
      const removed = this.recipients.remove(chat.id);
      const mapGone = this.mapGroups?.remove(chat.id);
      text = `👥 Bot <b>${title}</b> guruhidan chiqarildi.${removed ? " Xabar yuborish to'xtatildi." : ''}${mapGone ? ' Guruh a\'zolari ilovani endi loginsiz ocha olmaydi.' : ''}`;
    } else return;
    this.log.info?.(`telegram: membership in ${chat.id}: ${status}`);
    for (const admin of this.admins) await this.reply(admin, text);
  }
}

module.exports = { Bot };
