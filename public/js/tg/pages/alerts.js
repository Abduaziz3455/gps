// Ogohlantirishlar: as on the site (js/alerts.js), by kind and in it by truck: one truck is one row, however many times it
// happened ("3 marta" opens them). The check marks a truck's, Telegram's button marks all.
import { get, post, state } from '../../api.js';
import { html, setHtml, icon, addDays, dayOf, today, debounce, toastError } from '../../ui.js';
import { KINDS, byKind, byTruck, closed, figure, latest, line, plain, signalBack, since, still, urgent, urgentRows, what } from '../../alerts.js';
import { art, patch, plate } from '../../art.js';
import { seg, wireSeg, empty, keep, last, typeOf } from '../parts.js';
import * as tg from '../telegram.js';

const ALL = "Hammasini ko'rildi deb belgilash";

export default {
  async render(host) {
    let which = 'open';
    const opened = new Set(); // trucks whose list is open
    setHtml(host, html`${seg([{ id: 'open', label: 'Yangi' }, { id: 'all', label: 'Barchasi' }], which)}<div class="tg-body" data-body></div>`);
    const body = host.querySelector('[data-body]');

    const ackAll = async () => {
      if (!await tg.confirm(`${state.unacked} ta ogohlantirish ko'rildi deb belgilansinmi?`)) return;
      try { await post('/api/alerts/ack-all'); tg.haptic('success'); await load(); } catch (err) { toastError(err); }
    };

    const who = (a) => (a.ackedAt ? html`<span class="small muted">✓ ${closed(a)}</span>` : '');
    const seen = (ids) => (ids.length ? html`<button class="tg-ack" type="button" data-ack="${ids.join(',')}" aria-label="Ko'rildi">${icon('check')}</button>` : '');
    const truckRow = (kind, l, mixed = false) => { // mixed: under "Hozir muhim", each row says its kind
      const a = l[0], key = `${kind}:${a.vehicleId || a.id}`, many = l.length > 1, on = many && opened.has(key);
      const open = l.filter((x) => !x.ackedAt);
      if (plain(a)) {
        const text = html`<b>${a.title}</b><span class="small tg-alert-body">${line(a)}</span>${who(a)}`;
        return html`<div class="tg-row tg-alert${a.ackedAt ? ' done' : ''}" data-id="${a.id}">${a.vehicleId ? html`<a class="tg-row-main" href="#/v/${a.vehicleId}">${text}</a>` : html`<div class="tg-row-main">${text}</div>`}${seen(open.map((x) => x.id))}</div>`;
      }
      const href = `#/v/${a.vehicleId}${dayOf(since(a)) === addDays(today(), -1) ? '?day=kecha' : ''}`;
      return html`<div class="tg-row tg-alert${open.length ? '' : ' done'}" data-id="${a.id}">
          <a class="tg-pic" href="${href}" tabindex="-1" aria-hidden="true">${art(typeOf(a.vehicleId), still(a) ? 'idle' : 'stopped')}</a>
          <div class="tg-row-main"><span class="tg-alert-top"><a href="${href}">${plate(a.vehicleLabel || `#${a.vehicleId}`)}</a>
              ${many ? html`<button class="tg-times" type="button" data-open="${key}" aria-expanded="${on}">${l.length} marta ${icon('down')}</button>` : figure(a) ? html`<b>${figure(a)}</b>` : ''}</span>
            ${!mixed && still(a) ? html`<span><span class="pill warn">Hali shu yerda</span></span>` : ''}${open.length && signalBack(open[0]) ? html`<span><span class="pill good">Signal qaytgan</span></span>` : ''}
            <span class="small tg-alert-body">${mixed ? html`<b class="al-what">${what(a)}</b>` : ''}${many ? latest(a) : line(a)}</span>${many ? '' : who(a)}</div>${seen(open.map((x) => x.id))}</div>
        ${on ? html`<div class="tg-times-list">${l.map((x) => html`<div class="small${x.ackedAt ? ' muted' : ''}">${figure(x) ? html`<b>${figure(x)}</b> ` : ''}${line(x)}</div>`)}</div>` : ''}`;
    };

    const draw = () => {
      const list = last(`alerts:${which}`);
      if (!list || !host.isConnected) return;
      const many = which === 'open' && list.length > 1;
      const inTelegram = tg.mainButton(many ? ALL : null, ackAll); // Telegram's own big button, under the app
      const now = which === 'open' ? list.filter(urgent) : [];
      setHtml(body, html`${now.length ? html`<section class="tg-section" data-kind="urgent"><h2 class="tg-h tg-kind">${patch('alert', 'red')}Hozir muhim</h2>
            <div class="tg-list">${urgentRows(now).map(([k, r]) => truckRow(k, r, true))}</div></section>` : ''}
        ${byKind(list.filter((a) => !now.includes(a))).map(([kind, l]) => { const [ic, tone, name] = KINDS[kind]; return html`<section class="tg-section" data-kind="${kind}">
            <h2 class="tg-h tg-kind">${patch(ic, tone)}${name}</h2><div class="tg-list">${byTruck(l).map((r) => truckRow(kind, r))}</div></section>`; })}
        ${list.length ? '' : empty(which === 'open' ? "Yangi ogohlantirish yo'q" : "Ogohlantirish yo'q")}
        ${many && !inTelegram ? html`<button class="btn btn-block tg-big" type="button" data-all>${ALL}</button>` : ''}`);
    };
    const load = async () => { const w = which; keep(`alerts:${w}`, await get(`/api/alerts?${w === 'open' ? 'state=open&limit=500' : 'limit=100'}`)); draw(); };
    const open = () => { body.replaceChildren(); tg.mainButton(null); draw(); return load(); };

    wireSeg(host, (v) => { which = v; open().catch(toastError); });
    body.addEventListener('click', async (e) => {
      if (e.target.closest('[data-all]')) { ackAll(); return; }
      const fold = e.target.closest('[data-open]')?.dataset.open;
      if (fold) { if (!opened.delete(fold)) opened.add(fold); tg.haptic('select'); draw(); return; }
      const b = e.target.closest('[data-ack]');
      if (!b) return;
      b.disabled = true;
      try {
        await post('/api/alerts/ack-all', { ids: b.dataset.ack.split(',').map(Number) });
        tg.haptic('success');
        await load();
      } catch (err) { b.disabled = false; toastError(err); }
    });
    const reload = debounce(() => load().catch(() => {}), 500);
    const offs = ['alert', 'alert:update', 'woke'].map((e) => state.on(e, reload));
    const done = () => offs.forEach((off) => off());
    if (last('alerts:open')) open().catch(() => {}); // the last answer is on screen already
    else try { await open(); } catch (e) { done(); throw e; }
    return done;
  },
};
