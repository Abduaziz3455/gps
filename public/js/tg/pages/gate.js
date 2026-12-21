// Darvoza: the passes as they happen, and who is in the yard now and for how long.
import { get, qs, state } from '../../api.js';
import { html, icon, setHtml, hm, dayOf, today, when, dur, debounce, toastError } from '../../ui.js';
import { eventsByDay, evLabel, wayWord, dayName, typeOf, seg, wireSeg, empty, keep, last } from '../parts.js';
import { art, plate } from '../../art.js';
import * as tg from '../telegram.js';

const FILTERS = [{ id: 'all', label: 'Hammasi' }, { id: 'in', label: 'Kirdi' }, { id: 'out', label: 'Chiqdi' }, { id: 'outside', label: 'Begona' }];
const PAGE = 30;

/** The newest pass with a photo, large. It is in the list below too. */
function newest(events) {
  const ev = events.slice(0, 5).find((x) => x.photos?.length);
  return ev ? html`<a class="tg-shot" href="#/e/${ev.id}" aria-label="${evLabel(ev)}, ${wayWord(ev)}, ${hm(ev.t)}"><img src="${ev.photos[0].url}" alt="">
    <span class="tg-shot-foot">${plate(evLabel(ev), 'large')}<span class="tg-tag ${ev.direction}">${icon(ev.direction)}${dayOf(ev.t) === today() ? '' : `${dayName(dayOf(ev.t))} `}${hm(ev.t)}</span></span></a>` : '';
}

export default {
  async render(host, { query }) {
    let tab = query.tab === 'hovli' ? 'hovli' : 'oqim';
    let filter = ['in', 'out'].includes(query.dir) ? query.dir : 'all';

    setHtml(host, html`
      ${seg([{ id: 'oqim', label: "O'tishlar" }, { id: 'hovli', label: 'Hovlida' }], tab)}
      <div class="tg-chips" data-chips>${FILTERS.map((f) => html`<button type="button" class="tg-chip" data-f="${f.id}" aria-pressed="${f.id === filter}">${f.id === 'in' || f.id === 'out' ? icon(f.id) : ''}${f.label}</button>`)}</div>
      <div class="tg-body" data-body></div>`);
    const body = host.querySelector('[data-body]');

    const params = (extra = {}) => qs({
      limit: PAGE, direction: ['in', 'out'].includes(filter) ? filter : undefined, kind: filter === 'outside' ? 'outside' : undefined, ...extra,
    });
    const fits = (ev) => ev.status !== 'vetoed' && (filter === 'all' || (filter === 'outside' ? !ev.vehicleId : ev.direction === filter));

    // What was on screen last time, at once: {events, more} of this filter, and the yard.
    const key = () => `feed:${filter}`;
    const drawFeed = () => {
      const f = last(key());
      if (!f || !host.isConnected) return;
      setHtml(body, html`${newest(f.events)}${f.events.length ? eventsByDay(f.events) : empty("O'tish yo'q")}
        ${f.more ? html`<button class="btn btn-block tg-big" type="button" data-more>Yana ko'rsatish</button>` : ''}`);
    };

    const drawYard = () => {
      const yard = last('yard');
      if (!yard || !host.isConnected) return;
      const fleet = yard.inside.filter((x) => x.fleet), outside = yard.inside.filter((x) => !x.fleet);
      const row = (x) => html`<a class="tg-row" href="${x.vehicleId ? `#/v/${x.vehicleId}` : x.event ? `#/e/${x.event.id}` : '#/darvoza?tab=hovli'}">
        <span class="tg-pic">${art(x.vehicleId ? typeOf(x.vehicleId) : 'unknown', x.fleet && !x.silent ? '' : 'offline')}</span>
        <span class="tg-row-main">${plate(x.label)}<span class="small muted">${x.silent ? `Oxirgi signal: ${when(x.silent)}` : x.since ? `${when(x.since)} dan beri` : ''}${x.fleet && x.gpsInYard === false ? ' · GPS hovlida emas' : ''}</span></span>
        <span class="tg-row-side tg-stay">${x.silent ? "signal yo'q" : x.since ? dur((Date.now() - x.since) / 1000) : '—'}</span></a>`;
      const section = (name, n, lists) => html`<section class="tg-section"><h2 class="tg-h">${name} · ${n}</h2>${lists}</section>`;
      const rows = (l) => (l.length ? html`<div class="tg-list">${l.map(row)}</div>` : '');
      // Each yard apart: the main one (cameras and GPS), then the places marked as yards (GPS only, no cameras there).
      const others = yard.others || [];
      setHtml(body, html`
        ${section(others.length ? yard.main : 'Avtopark', fleet.length + yard.gpsOnly.length, html`${rows(fleet)}
          ${yard.gpsOnly.length ? html`<p class="small muted tg-note">GPS bo'yicha hovlida, kamera kirganini ko'rmagan:</p>${rows(yard.gpsOnly.map((x) => ({ ...x, fleet: true })))}` : ''}`)}
        ${others.map((o) => section(o.name, o.list.length, rows(o.list)))}
        ${outside.length ? section('Begona', outside.length, rows(outside)) : ''}`);
    };

    const draw = () => {
      host.querySelector('[data-chips]').hidden = tab === 'hovli';
      if (tab === 'hovli') drawYard(); else drawFeed();
    };
    const loadFeed = async () => {
      const k = key();
      const list = await get(`/api/gate-events?${params()}`);
      // Pages opened with "Yana ko'rsatish" stay, as long as this one reaches them.
      const had = last(k)?.events || [];
      const older = list.length >= PAGE && had.some((x) => x.id === list.at(-1).id) ? had.filter((x) => x.t < list.at(-1).t) : [];
      keep(k, { events: list.concat(older), more: older.length ? last(k).more : list.length >= PAGE });
      if (tab === 'oqim' && k === key()) drawFeed();
    };
    const loadYard = async () => { keep('yard', await get('/api/yard')); if (tab === 'hovli') drawYard(); };
    const load = () => (tab === 'hovli' ? loadYard() : loadFeed());
    const open = () => { body.replaceChildren(); draw(); return load(); };

    wireSeg(host, (v) => { tab = v; history.replaceState(null, '', `#/darvoza${tab === 'hovli' ? '?tab=hovli' : ''}`); open().catch(toastError); });
    host.addEventListener('click', async (e) => {
      const f = e.target.closest('[data-f]');
      if (f) {
        filter = f.dataset.f;
        for (const b of f.parentElement.children) b.setAttribute('aria-pressed', String(b === f));
        tg.haptic('select');
        open().catch(toastError);
        return;
      }
      const m = e.target.closest('[data-more]');
      if (!m) return;
      m.disabled = true;
      const k = key();
      try {
        const older = await get(`/api/gate-events?${params({ before: last(k).events.at(-1).t })}`);
        const { events } = last(k);
        keep(k, { events: events.concat(older.filter((x) => !events.some((y) => y.id === x.id))), more: older.length >= PAGE });
        if (tab === 'oqim' && k === key()) drawFeed();
      } catch (err) { m.disabled = false; toastError(err); }
    });

    const yardTick = setInterval(() => { if (tab === 'hovli') drawYard(); }, 60e3); // the durations grow
    const reloadYard = debounce(() => { if (tab === 'hovli') loadYard().catch(() => {}); }, 1000);
    const offs = [
      state.on('gate', (ev) => {
        reloadYard();
        const events = last(key())?.events;
        if (tab !== 'oqim' || !events || !fits(ev) || events.some((x) => x.id === ev.id)) return;
        events.unshift(ev);
        events.sort((a, b) => b.t - a.t); // a pass read again from the recording comes late
        drawFeed();
      }),
      state.on('gate:update', (ev) => {
        reloadYard();
        const events = last(key())?.events;
        if (tab !== 'oqim' || !events) return;
        const i = events.findIndex((x) => x.id === ev.id);
        if (i < 0) return;
        if (fits(ev)) events[i] = ev; else events.splice(i, 1);
        drawFeed();
      }),
      state.on('woke', () => load().catch(() => {})),
    ];
    const done = () => { clearInterval(yardTick); offs.forEach((off) => off()); };
    if (last(tab === 'hovli' ? 'yard' : key())) open().catch(() => {}); // the last answer is on screen already
    else try { await open(); } catch (e) { done(); throw e; }
    return done;
  },
};
