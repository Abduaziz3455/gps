// Bugun: the fleet right now, what needs attention, today's numbers, today's latest passes. Nothing that is empty.
import { get, state } from '../../api.js';
import { html, icon, setHtml, num, today as todayIs, debounce } from '../../ui.js';
import { eventRow, alertRow, wireAck, statusCounts, SHORT_STATUS, patch, columns, wireColumns, keep, last } from '../parts.js';
import { art } from '../../art.js';
import * as tg from '../telegram.js';

const tile = (href, name, tone, label, value, unit = '') => html`<a class="tg-tile" href="${href}">${patch(name, tone)}<b>${value}${unit ? html`<small> ${unit}</small>` : ''}</b><span>${label}</span></a>`;
const hour = (h) => `${String(h).padStart(2, '0')}:00`;

/** The fleet: how many are on the road, and all of it by status, as one bar and in numbers. */
function fleet() {
  const c = statusCounts();
  const total = Object.values(c).reduce((a, n) => a + n, 0);
  return html`<section class="tg-fleet">
    <a class="tg-hero" href="#/xarita">
      <span class="tg-hero-text"><b>${c.moving}</b><span>ta mashina yo'lda</span><small>jami ${total} ta</small></span>
      <span class="tg-road${c.moving ? ' go' : ''}">${art('mixer', 'hero')}</span>
    </a>
    <div class="tg-split" aria-hidden="true">${Object.keys(SHORT_STATUS).map((s) => (c[s] ? html`<i class="${s}" style="flex-grow:${c[s]}"></i>` : ''))}</div>
    <div class="tg-figures">${Object.entries(SHORT_STATUS).map(([s, name]) => html`<a class="tg-figure${c[s] ? '' : ' none'}" href="#/xarita?status=${s}"><b>${c[s]}</b><span class="status ${s}">${name}</span></a>`)}</div>
  </section>`;
}

export default {
  async render(host) {
    let offer = false;

    const draw = () => {
      const { today: t, alerts, events } = last('home');
      const out = t.outByHour || [];
      const firstHour = Math.min(6, Math.max(0, out.findIndex((n) => n > 0)));
      setHtml(host, html`
        ${fleet()}
        ${alerts.length ? html`<section class="tg-section">
          <div class="tg-h-row"><h2 class="tg-h">Ogohlantirishlar</h2><a href="#/ogohlantirish">Hammasi${state.unacked > alerts.length ? ` (${state.unacked})` : ''}</a></div>
          <div class="tg-cards">${alerts.map(alertRow)}</div>
        </section>` : html`<a class="tg-fine" href="#/ogohlantirish">${patch('check', 'green')}<span>Ochiq ogohlantirish yo'q</span></a>`}
        <section class="tg-section">
          <div class="tg-h-row"><h2 class="tg-h">Bugun</h2><a href="#/hisobot">Hisobot</a></div>
          <div class="tg-card tg-moves">
            <div class="tg-moves-nums"><div>${patch('out', 'blue')}<span><b>${t.tripsOut ?? '—'}</b>Hovlidan chiqdi</span></div>
              <div>${patch('in', 'green')}<span><b>${t.tripsIn ?? '—'}</b>Hovliga qaytdi</span></div></div>
            ${t.tripsOut && out.length - firstHour > 1 ? columns(out.slice(firstHour).map((n, i) => ({ label: hour(firstHour + i), text: `${n} ta chiqdi`, value: n })), "Chiqishlar soatlar bo'yicha") : ''}
          </div>
          <div class="tg-tiles">
            ${tile('#/darvoza?tab=hovli', 'home', 'violet', t.insideOutside ? `Hovlida, +${t.insideOutside} begona` : 'Hovlida', t.insideFleet ?? '—')}
            ${tile('#/hisobot', 'route', 'blue', 'Yurgan masofa', num(t.km ?? 0), 'km')}
            ${t.fuel != null ? tile('#/hisobot', 'fuel', 'amber', "Yoqilg'i sarfi", num(t.fuel), 'L') : ''}
          </div>
        </section>
        ${events.length ? html`<section class="tg-section">
          <div class="tg-h-row"><h2 class="tg-h">Darvoza</h2><a href="#/darvoza">Hammasi</a></div>
          <div class="tg-list">${events.map((ev) => eventRow(ev))}</div>
        </section>` : ''}
        ${offer ? html`<div class="tg-offer"><button type="button" data-home>${icon('download')} Telefon ekraniga qo'shish</button><button class="icon-btn" type="button" data-no aria-label="Kerak emas">${icon('close')}</button></div>` : ''}
        <button id="userBtn" class="tg-quiet" type="button">${state.me.user.group ? 'Hisob' : "Hisob va to'liq sayt"}</button>`);
    };

    const load = async () => {
      const [today, alerts, events] = await Promise.all([
        get('/api/today'),
        get('/api/alerts?state=open&limit=3'),
        get(`/api/gate-events?from=${todayIs()}&limit=3`),
      ]);
      keep('home', { today, alerts, events });
      if (host.isConnected) draw();
    };
    const quiet = () => load().catch(() => {});
    draw();
    if (!(Date.now() - last('home').at < 5000)) quiet(); // at the start the login's answer brought it a moment ago

    wireAck(host, quiet);
    wireColumns(host);
    offerHome().then((yes) => { if (yes && host.isConnected) { offer = true; draw(); } });
    host.addEventListener('click', (e) => {
      const add = e.target.closest('[data-home]');
      if (!add && !e.target.closest('[data-no]')) return;
      try { localStorage.setItem('tgHomeAsked', '1'); } catch { /* it asks again next time */ }
      offer = false;
      draw();
      if (add) tg.addToHome();
    });

    const reload = debounce(quiet, 800);
    const offs = ['gate', 'gate:update', 'stats', 'alert', 'alert:update', 'trips', 'woke'].map((e) => state.on(e, reload));
    offs.push(state.on('vehicles:changed', debounce(() => { if (host.isConnected) draw(); }, 400)));
    return () => offs.forEach((off) => off());
  },
};

/** Offer the home screen icon to someone who keeps coming: from the third opening, until they say yes or no. */
let opening = null;
async function offerHome() {
  try {
    if (localStorage.getItem('tgHomeAsked')) return false;
    if (opening === null) { opening = Number(localStorage.getItem('tgOpened') || 0) + 1; localStorage.setItem('tgOpened', String(opening)); }
    return opening >= 3 && await tg.canAddToHome();
  } catch { return false; } // no storage: never nag
}
