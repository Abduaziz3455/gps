// Ogohlantirishlar: open ones first; mark one or all as seen. Everyone sees the same list as on the site.
import { get, post, state } from '../../api.js';
import { html, setHtml, debounce, toastError } from '../../ui.js';
import { alertRow, wireAck, seg, wireSeg, empty, keep, last } from '../parts.js';
import * as tg from '../telegram.js';

const ALL = "Hammasini o'qildi deb belgilash";

export default {
  async render(host) {
    let which = 'open';
    setHtml(host, html`${seg([{ id: 'open', label: 'Ochiq' }, { id: 'all', label: 'Hammasi' }], which)}<div class="tg-body" data-body></div>`);
    const body = host.querySelector('[data-body]');

    const ackAll = async () => {
      if (!await tg.confirm(`${state.unacked} ta ogohlantirish o'qildi deb belgilansinmi?`)) return;
      try { await post('/api/alerts/ack-all'); tg.haptic('success'); await load(); } catch (err) { toastError(err); }
    };
    const draw = () => {
      const list = last(`alerts:${which}`);
      if (!list || !host.isConnected) return;
      const many = which === 'open' && list.length > 1;
      const inTelegram = tg.mainButton(many ? ALL : null, ackAll); // Telegram's own big button, under the app
      setHtml(body, html`${list.length ? html`<div class="tg-cards">${list.map(alertRow)}</div>` : empty(which === 'open' ? "Ochiq ogohlantirish yo'q" : "Ogohlantirish yo'q")}
        ${many && !inTelegram ? html`<button class="btn btn-block tg-big" type="button" data-all>${ALL}</button>` : ''}`);
    };
    const load = async () => { const w = which; keep(`alerts:${w}`, await get(`/api/alerts?${w === 'open' ? 'state=open&' : ''}limit=100`)); draw(); };
    const open = () => { body.replaceChildren(); tg.mainButton(null); draw(); return load(); };

    wireSeg(host, (v) => { which = v; open().catch(toastError); });
    wireAck(body, () => load().catch(() => {}));
    body.addEventListener('click', (e) => { if (e.target.closest('[data-all]')) ackAll(); });
    const reload = debounce(() => load().catch(() => {}), 500);
    const offs = ['alert', 'alert:update', 'woke'].map((e) => state.on(e, reload));
    const done = () => offs.forEach((off) => off());
    if (last('alerts:open')) open().catch(() => {}); // the last answer is on screen already
    else try { await open(); } catch (e) { done(); throw e; }
    return done;
  },
};
