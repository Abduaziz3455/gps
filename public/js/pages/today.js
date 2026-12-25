// Bugun: how the day is going, for everyone. The fleet right now, what needs attention, the day's figures, who is out and
// who stands in which yard. A truck here opens its own page; "Xaritada" opens the map.
import { get, post, state } from '../api.js';
import { $, html, raw, setHtml, icon, num, when, today, dayLabel, debounce, toastError } from '../ui.js';
import { art, patch, plate } from '../art.js';
import { whereText } from '../places.js';
import { latin } from '../latin.js';
import { yardBoxes } from '../yard.js';
import { urgent } from '../alerts.js';
import { SHORT, doneToday, speedText, topSites, usualText, statusCounts, statusText, byStatus, redraw } from '../fleet.js';

const ON_BANNER = 5;
const ALERTS = 3;
const SITES = 6;
const FEW = 4; // trucks outside the yards that always show
const MORE_PX = 56; // the button under them
const TONE = { critical: 'red', warning: 'amber', info: 'blue' };
const ALERT_ICON = { fuel_drain: 'fuel', system: 'alert', long_stop: 'clock', unknown_stop: 'pin' };

/** Behind the trucks: the plant with its silos and conveyor, and the city. */
const SCENE = raw(`<svg class="hero-scene" viewBox="0 0 900 190" preserveAspectRatio="xMaxYMax slice" aria-hidden="true">
  <g opacity=".55"><path d="M0 190v-46h34v-22h40v68ZM86 190v-84h30v84ZM128 190v-52h52v52ZM196 190v-96h14v-12h22v108ZM246 190v-62h44v62ZM600 190v-74h36v74ZM648 190v-110h30v110ZM690 190v-58h48v58ZM752 190v-92h34v92ZM798 190v-48h40v48ZM850 190v-76h50v76Z"/>
    <path d="M548 190l5-96h-4l1-8h5l2-56 1-24 1 24 2 56h5l1 8h-4l5 96h-7l-2-60h-2l-2 60Z"/></g>
  <path d="M322 190V92a17 17 0 0 1 34 0v98ZM362 190V92a17 17 0 0 1 34 0v98ZM402 190V92a17 17 0 0 1 34 0v98Z"/><path d="M318 128h122v5H318ZM318 160h122v5H318Z"/>
  <path d="M446 190V74h50v116h-9v-42h-32v42Z"/><path d="M442 66h58l-8-14h-42Z"/><path d="m496 88 98 88 6-6-98-88ZM570 190l8-32 6 4-6 28ZM590 190v-22h36l8 22Z"/></svg>`);

const live = () => [...state.vehicles.values()].filter((v) => v.inGps);

/** The blue banner: how many are on the road, those trucks on it, and the whole fleet by status. */
function fleet() {
  const c = statusCounts();
  const total = Object.values(c).reduce((a, n) => a + n, 0);
  const road = live().filter((v) => v.status === 'moving').sort(byStatus);
  return html`
    <div class="hero">${SCENE}
      <a class="hero-text" href="#/transport?holat=moving"><b>${c.moving}</b><span>ta mashina harakatda</span><small>jami ${total} ta</small></a>
      <div class="hero-road ${road.length ? 'go' : ''}">${road.length
        ? road.slice(0, ON_BANNER).map((v) => html`<a class="hero-truck" href="#/transport/${v.id}" title="${v.label}: ${speedText(v)}">${plate(v.label)}${art(v.type, 'on-blue')}</a>`)
        : html`<span class="hero-truck">${art('mixer', 'on-blue')}</span>`}</div>
    </div>
    <div class="split" aria-hidden="true">${Object.keys(SHORT).map((s) => (c[s] ? html`<i class="${s}" style="flex-grow:${c[s]}"></i>` : ''))}</div>
    <div class="figures">${Object.entries(SHORT).filter(([s]) => s !== 'moving').map(([s, name]) => html`<a class="figure${c[s] ? '' : ' none'}" href="#/transport?holat=${s}"><b>${c[s]}</b><span class="status ${s}">${name}</span></a>`)}</div>`;
}

const alertRow = (a) => html`<div class="mini-alert ${a.severity}">
  ${patch(ALERT_ICON[a.type] || 'info', TONE[a.severity])}
  <a class="mini-alert-main" href="#/ogohlantirish?id=${a.id}"><b>${a.title}</b><span>${latin(a.body)}</span></a>
  <span class="mini-alert-side"><time>${when(a.t)}</time><button class="round-btn" type="button" data-ack="${a.id}" title="Ko'rildi" aria-label="Ko'rildi: ${a.title}">${icon('check')}</button></span></div>`;

const tile = (href, name, tone, label, value, unit = '', note = '') => html`<a class="tile" href="${href}">${patch(name, tone)}<span><b class="tile-value">${value}${unit ? html`<small>${unit}</small>` : ''}</b><span class="tile-sub">${label}</span>${note ? html`<span class="tile-note">${note}</span>` : ''}</span></a>`;

/** Engines running with the truck standing: the hours, and how much of the engines' time that is. */
const idle = (d) => (d.idleHours == null ? ['Salt ishladi', '—'] : [`Salt ishladi, ${d.idleShare}%`, num(d.idleHours, d.idleHours < 10 ? 1 : 0), 'soat']);

const truckRow = (v, side) => html`<a class="truck-row" href="#/transport/${v.id}">${art(v.type, v.status)}
  <span class="truck-row-main">${plate(v.label)}<span>${whereText(v) || "Joy noma'lum"}</span></span><span class="truck-row-side">${side}</span></a>`;

export default {
  async render(main, { setTitle }) {
    setTitle(`Bugun, ${dayLabel(today())}`);
    setHtml(main, html`<div class="page today">
      <div class="today-top">
        <section class="card fleet-card" id="tdFleet" aria-label="Avtopark"></section>
        <section class="card today-alerts"><div class="card-head"><h2>Ogohlantirishlar</h2><span class="spacer"></span><a href="#/ogohlantirish" id="tdAll">Hammasi</a></div><div id="tdAlerts"></div></section>
      </div>
      <div class="tiles today-tiles" id="tdTiles"></div>
      <section class="card today-sites" id="tdSites" hidden></section>
      <div class="grid grid-2 today-where">
        <section class="card"><div class="card-head"><h2>Hovlidan tashqarida</h2><span class="count" id="tdAwayN"></span><span class="spacer"></span><a href="#/xarita">Xaritada</a></div><div class="truck-list" id="tdAway"></div><button class="btn btn-ghost more" type="button" id="tdMore" aria-controls="tdAway" hidden></button></section>
        <section class="card"><div class="card-head"><h2>Hovlida</h2><span class="count" id="tdYardN"></span><span class="spacer"></span><a href="#/darvoza">Darvoza</a></div><div id="tdYards"></div></section>
      </div>
    </div>`);
    const at = (id) => $(`#${id}`, main);
    let day = null, yard = null, open = false;
    // Each truck is in the yards' list or in the one beside it: once the yards are here, they say who isn't outside.
    const inYards = () => (yard ? new Set([yard.inside, yard.gpsOnly, ...yard.others.map((o) => o.list)].flat().map((x) => x.vehicleId))
      : new Set(live().filter((v) => v.yard || v.inYard).map((v) => v.id)));
    const whereabouts = () => live().map((v) => `${v.id}${v.yard || ''}`).join();
    let known = '';

    const drawLive = () => {
      redraw(at('tdFleet'), fleet());
      const home = inYards();
      const away = live().filter((v) => !home.has(v.id)).sort(byStatus); // with those in the yards: the whole fleet
      at('tdAwayN').textContent = away.length || '';
      main.querySelector('.today-where').classList.toggle('few', away.length <= FEW); // beside a full yard they would leave a hole
      redraw(at('tdAway'), away.length ? html`${away.map((v) => truckRow(v, v.status === 'moving' && v.speed >= 1 ? html`<b>${num(v.speed)}</b> km/soat`
        : html`<span class="status ${v.status}">${statusText(v)}</span>`))}` : html`<div class="empty">Hamma mashina hovlida</div>`);
      fit();
      drawTiles();
    };

    const drawTiles = () => {
      if (!day) return;
      const { trips, worked } = doneToday();
      redraw(at('tdTiles'), html`
        ${tile('#/darvoza', 'home', 'violet', 'Hozir hovlida', yard ? num(yard.fleet) : '—')}
        ${tile('#/reyslar', 'pin', 'green', 'Bugungi reys', num(trips), '', usualText(day))}
        ${tile('#/transport', 'truck', 'blue', 'Mashina ishladi', num(worked))}
        ${tile('#/hisobot', 'route', 'blue', 'Yurgan masofa', num(day.km ?? 0), 'km')}
        ${tile('#/hisobot?sort=idleShare', 'clock', 'amber', ...idle(day))}`);
    };

    /** Where today's reys went. Each opens those reys. */
    const drawSites = () => {
      const { top, more, rest } = topSites(day.sites, SITES), most = day.sites[0]?.trips;
      const cell = (href, name, n, cls = '') => html`<a class="site ${cls}" href="${href}"><span>${name}</span><b>${n}</b><i style="width:${Math.min(100, Math.round((n / most) * 100))}%"></i></a>`;
      at('tdSites').hidden = !most;
      redraw(at('tdSites'), html`<div class="card-head"><h2>Bugun qayerga</h2><span class="spacer"></span><a href="#/joylar?from=${day.day}&to=${day.day}">Joylar</a></div>
        <div class="sites">${top.map((s) => cell(s.placeId == null ? '#/reyslar?nomsiz=1' : `#/reyslar?place=${s.placeId}`, s.name ?? 'Nomsiz joylar', s.trips, s.placeId == null ? 'nameless' : ''))}
          ${more ? cell('#/reyslar', `Yana ${more} ta joy`, rest, 'rest') : ''}</div>`);
    };

    /** Of the trucks outside, as many as reach the bottom of the yards' card beside them; the button shows the rest. */
    const fit = () => {
      const rows = [...at('tdAway').querySelectorAll('.truck-row')];
      const [away, yards] = main.querySelectorAll('.today-where > .card');
      const button = at('tdMore');
      const beside = away.offsetLeft !== yards.offsetLeft;
      const room = at('tdYards').offsetTop + at('tdYards').offsetHeight - at('tdAway').offsetTop - MORE_PX;
      const fits = beside && rows[0]?.offsetHeight ? Math.floor(room / rows[0].offsetHeight) : 0;
      const shown = Math.max(FEW, fits);
      const long = rows.length > shown + 1; // a button for one truck would take that truck's place
      rows.forEach((row, i) => { row.hidden = long && !open && i >= shown; });
      button.hidden = !long;
      button.setAttribute('aria-expanded', String(open));
      redraw(button, html`${open ? "Yig'ish" : `Yana ${rows.length - shown} ta`} ${icon('down')}`);
      main.querySelector('.today-where').classList.toggle('open', open);
    };

    const drawYards = () => {
      at('tdYardN').textContent = yard.fleet || ''; // as the tile says; vehicles that aren't ours have their own count below
      redraw(at('tdYards'), yardBoxes(yard).markup);
    };

    const loadAlerts = async () => {
      const open = await get('/api/alerts?state=open&limit=100');
      if (!main.isConnected) return;
      const list = [...open.filter(urgent), ...open.filter((a) => !urgent(a))].slice(0, ALERTS); // as on the page itself
      at('tdAll').textContent = state.unacked > list.length ? `Hammasi (${state.unacked})` : 'Hammasi';
      redraw(at('tdAlerts'), list.length ? html`<div class="mini-alerts">${list.map(alertRow)}</div>` : html`<div class="all-fine">${patch('check', 'green')}<span><b>Hammasi joyida</b>Ochiq ogohlantirish yo'q</span></div>`);
    };
    const loadDay = async () => {
      const [d, y] = await Promise.all([get('/api/today'), get('/api/yard')]);
      if (!main.isConnected) return;
      day = d; yard = y; known = whereabouts();
      drawYards();
      drawSites();
      drawLive();
    };

    drawLive();
    const sizes = new ResizeObserver(fit); // the yards' card grew, or the window changed
    sizes.observe(at('tdYards'));
    at('tdMore').addEventListener('click', () => { open = !open; fit(); });
    const first = await Promise.allSettled([loadDay(), loadAlerts()]);
    const failed = first.find((r) => r.status === 'rejected');
    if (failed) toastError(failed.reason);

    main.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-ack]');
      if (!b) return;
      b.disabled = true;
      try { await post(`/api/alerts/${b.dataset.ack}/ack`); await loadAlerts(); } catch (err) { b.disabled = false; toastError(err); }
    });

    const quiet = (fn) => debounce(() => { if (main.isConnected) fn().catch(() => {}); }, 800);
    const [dayAgain, alertsAgain] = [quiet(loadDay), quiet(loadAlerts)];
    const offs = [
      ...['gate', 'gate:update', 'stats', 'trips', 'places:changed'].map((e) => state.on(e, dayAgain)),
      ...['alert', 'alert:update'].map((e) => state.on(e, alertsAgain)),
      state.on('vehicles:changed', debounce(() => {
        if (!main.isConnected) return;
        if (yard && known !== whereabouts()) dayAgain(); // one drove in or out
        drawLive();
      }, 400)),
    ];
    const every = setInterval(() => { if (!document.hidden) { dayAgain(); if (yard) drawYards(); } }, 60e3);
    return () => { clearInterval(every); sizes.disconnect(); offs.forEach((off) => off()); };
  },
};
