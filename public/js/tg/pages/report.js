// Hisobot: per truck km, fuel and trips for today, yesterday or this month. The same numbers as /bugun and the site.
import { get, qs, state } from '../../api.js';
import { html, setHtml, num, today, addDays, dayLabel, MONTHS, debounce, toastError } from '../../ui.js';
import { seg, wireSeg, figures, empty, typeOf, keep, last } from '../parts.js';
import { art, plate } from '../../art.js';

const PERIODS = [{ id: 'bugun', label: 'Bugun' }, { id: 'kecha', label: 'Kecha' }, { id: 'oy', label: 'Shu oy' }];

function range(p) {
  const t = today();
  if (p === 'kecha') { const d = addDays(t, -1); return { from: d, to: d, title: dayLabel(d) }; }
  if (p === 'oy') return { from: `${t.slice(0, 8)}01`, to: t, title: `${MONTHS[Number(t.slice(5, 7)) - 1]} ${t.slice(0, 4)}` };
  return { from: t, to: t, title: dayLabel(t) };
}

export default {
  async render(host, { query }) {
    let period = PERIODS.some((p) => p.id === query.p) ? query.p : 'bugun';
    setHtml(host, html`${seg(PERIODS, period)}<div class="tg-body" data-body></div>`);
    const body = host.querySelector('[data-body]');

    const draw = () => {
      const r = range(period);
      const all = last(`report:${r.from}:${r.to}`);
      if (!all || !host.isConnected) return;
      const rows = all.filter((x) => x.km >= 0.5 || x.trips > 0 || x.refuelL > 0 || x.drainL > 0)
        .sort((a, b) => b.trips - a.trips || b.km - a.km);
      const sum = (k) => rows.reduce((a, x) => a + (x[k] || 0), 0);
      const fuelRows = rows.filter((x) => x.fuelUsed != null);
      const fuel = fuelRows.length > 0;
      const most = Math.max(0, ...rows.map((x) => x.trips));
      setHtml(body, html`
        <section class="tg-section"><h2 class="tg-h">${r.title}</h2>
          ${figures([
            ['Reys', sum('trips'), '', 'pin', 'green'],
            ['Masofa', num(sum('km')), 'km', 'route', 'blue'],
            ['Ishlagan', rows.length, 'ta', 'truck', 'violet'],
            fuel && [`Yoqilg'i, ${fuelRows.length} ta mashina`, num(fuelRows.reduce((n, x) => n + x.fuelUsed, 0)), 'L', 'fuel', 'amber'],
            sum('refuelL') > 0 && ['Quyildi', num(sum('refuelL')), 'L', 'fuel', 'green'],
            sum('drainL') > 0 && ["To'kildi", num(sum('drainL')), 'L', 'alert', 'red'],
          ])}
        </section>
        ${rows.length ? html`<section class="tg-section"><h2 class="tg-h">Mashinalar</h2><div class="tg-list">
          ${rows.map((x) => html`<a class="tg-row tg-rep" href="#/v/${x.id}${period === 'kecha' ? '?day=kecha' : ''}">
            <span class="tg-pic">${art(typeOf(x.id))}</span>
            <span class="tg-row-main">${plate(x.label)}
              ${most ? html`<span class="tg-meter" aria-hidden="true"><i style="width:${Math.round((x.trips / most) * 100)}%"></i></span>` : ''}
              ${x.refuelL || x.drainL ? html`<span class="small">${x.refuelL ? html`<span class="muted">quyildi ${num(x.refuelL)} L</span> ` : ''}${x.drainL ? html`<b class="bad-text">to'kildi ${num(x.drainL)} L</b>` : ''}</span>` : ''}</span>
            <span class="tg-row-side"><b>${x.trips || 0}</b> reys<br><span class="small">${num(x.km)} km${x.fuelUsed != null ? ` · ${num(x.fuelUsed)} L` : ''}</span></span>
          </a>`)}</div></section>` : empty('Harakat qayd etilmagan')}
        <p class="small muted tg-note">GPS bo'yicha. Reys: hovlidan chiqib, obyektda to'xtash.</p>`);
    };
    const load = async () => {
      const r = range(period);
      keep(`report:${r.from}:${r.to}`, await get(`/api/reports/vehicles?${qs({ from: r.from, to: r.to })}`));
      draw();
    };
    const open = () => { body.replaceChildren(); draw(); return load(); };
    wireSeg(host, (v) => { period = v; history.replaceState(null, '', `#/hisobot${v === 'bugun' ? '' : `?p=${v}`}`); open().catch(toastError); });
    const reload = debounce(() => { if (period !== 'kecha') load().catch(() => {}); }, 1000);
    const offs = [state.on('stats', reload), state.on('woke', reload)];
    const done = () => offs.forEach((off) => off());
    const now = range(period);
    if (last(`report:${now.from}:${now.to}`)) open().catch(() => {}); // the last answer is on screen already
    else try { await open(); } catch (e) { done(); throw e; }
    return done;
  },
};
