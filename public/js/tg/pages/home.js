// Bugun: the fleet right now, today's numbers, today's latest passes. Nothing that is empty. Open alerts are one bell with
// their count, not a list.
import { get, state } from '../../api.js';
import { html, icon, setHtml, num, today as todayIs, debounce } from '../../ui.js';
import { eventRow, statusCounts, SHORT_STATUS, patch, keep, last } from '../parts.js';
import { art } from '../../art.js';
import { doneToday, topSites, usualText } from '../../fleet.js';
import * as tg from '../telegram.js';

const SITES = 5;

const tile = (href, name, tone, label, value, unit = '') => html`<a class="tg-tile" href="${href}">${patch(name, tone)}<b>${value}${unit ? html`<small> ${unit}</small>` : ''}</b><span>${label}</span></a>`;

/** The fleet: how many are on the road, and all of it by status, as one bar and in numbers. */
function fleet() {
  const c = statusCounts();
  const total = Object.values(c).reduce((a, n) => a + n, 0);
  return html`<section class="tg-fleet">
    <a class="tg-hero" href="#/xarita?status=moving">
      <span class="tg-hero-text"><b>${c.moving}</b><span>ta mashina yo'lda</span><small>jami ${total} ta</small></span>
      <span class="tg-road${c.moving ? ' go' : ''}">${art('mixer', 'on-road')}</span>
    </a>
    <a class="tg-bell" href="#/ogohlantirish" aria-label="Ogohlantirishlar${state.unacked ? `: ${state.unacked} ta ochiq` : ''}">${icon('bell')}${state.unacked ? html`<span class="badge">${state.unacked > 99 ? '99+' : state.unacked}</span>` : ''}</a>
    <div class="tg-split" aria-hidden="true">${Object.keys(SHORT_STATUS).map((s) => (c[s] ? html`<i class="${s}" style="flex-grow:${c[s]}"></i>` : ''))}</div>
    <div class="tg-figures">${Object.entries(SHORT_STATUS).filter(([s]) => s !== 'moving').map(([s, name]) => html`<a class="tg-figure${c[s] ? '' : ' none'}" href="#/xarita?status=${s}"><b>${c[s]}</b><span class="status ${s}">${name}</span></a>`)}</div>
  </section>`;
}

export default {
  async render(host) {
    let offer = false;

    const draw = () => {
      const { today: t, events } = last('home');
      const { trips, worked } = doneToday();
      const { top, more, rest } = topSites(t.sites || [], SITES);
      setHtml(host, html`
        ${fleet()}
        <section class="tg-section">
          <div class="tg-h-row"><h2 class="tg-h">Bugun</h2><a href="#/hisobot">Hisobot</a></div>
          <div class="tg-tiles">
            ${tile('#/darvoza?tab=hovli', 'home', 'violet', t.insideOutside ? `Hovlida, +${t.insideOutside} begona` : 'Hozir hovlida', t.insideFleet ?? '—')}
            ${tile('#/hisobot', 'pin', 'green', usualText(t) ? `Reys, ${usualText(t)}` : 'Bugungi reys', trips)}
            ${tile('#/hisobot', 'truck', 'blue', 'Mashina ishladi', worked)}
          </div>
          <div class="tg-tiles">
            ${tile('#/hisobot', 'route', 'blue', 'Yurgan masofa', num(t.km ?? 0), 'km')}
            ${t.idleHours != null ? tile('#/hisobot', 'clock', 'amber', `Salt ishladi, ${t.idleShare}%`, num(t.idleHours, t.idleHours < 10 ? 1 : 0), 'soat') : ''}
          </div>
        </section>
        ${top.length ? html`<section class="tg-section" data-sites><h2 class="tg-h">Bugun qayerga</h2>
          <div class="tg-list">${top.map((s) => html`<div class="tg-line"><span>${s.name ?? 'Nomsiz joylar'}</span><span><b>${s.trips}</b> reys</span></div>`)}
            ${more ? html`<div class="tg-line"><span>Yana ${more} ta joy</span><span><b>${rest}</b> reys</span></div>` : ''}</div></section>` : ''}
        ${events.length ? html`<section class="tg-section">
          <div class="tg-h-row"><h2 class="tg-h">Darvoza</h2><a href="#/darvoza">Hammasi</a></div>
          <div class="tg-list">${events.map((ev) => eventRow(ev))}</div>
        </section>` : ''}
        ${offer ? html`<div class="tg-offer"><button type="button" data-home>${icon('download')} Telefon ekraniga qo'shish</button><button class="icon-btn" type="button" data-no aria-label="Kerak emas">${icon('close')}</button></div>` : ''}
        <button id="userBtn" class="tg-quiet" type="button">${state.me.user.group ? 'Hisob' : "Hisob va to'liq sayt"}</button>`);
    };

    const load = async () => {
      const [today, events] = await Promise.all([
        get('/api/today'),
        get(`/api/gate-events?from=${todayIs()}&limit=3`),
      ]);
      keep('home', { today, events });
      if (host.isConnected) draw();
    };
    const quiet = () => load().catch(() => {});
    draw();
    if (!(Date.now() - last('home').at < 5000)) quiet(); // at the start the login's answer brought it a moment ago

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
    const offs = ['gate', 'gate:update', 'stats', 'trips', 'woke'].map((e) => state.on(e, reload));
    offs.push(state.on('unacked', () => draw()));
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
