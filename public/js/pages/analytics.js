// Hisobot > Umumiy (owner): what the owner wants at a glance. Four numbers against the same number of days before, the
// days one by one, what needs a look, and the trucks that worked the most. Everything about each truck is in Mashinalar.
// The chosen days are kept in the URL (#/tahlil?from=&to=).
import { get, qs } from '../api.js';
import { $, html, setHtml, esc, num, today, dayLabel, shortDay, toastError, downloadCsv, WEEKDAYS } from '../ui.js';
import { art, patch, plate } from '../art.js';
import { barChart, responsive } from '../charts.js';
import { PRESETS, rangeControl, rangeFromQuery, rangeText, replaceQuery, reportBar } from './reports.js';

// good: 1 = more is better, -1 = less is better, 0 = neither. pp: a share, its change is in points.
const KPIS = [
  { k: 'trips', label: 'Reys', icon: 'pin', tone: 'violet', good: 1 },
  { k: 'km', label: 'Yurgan masofa', unit: 'km', icon: 'route', tone: 'blue', good: 0 },
  { k: 'fuelUsed', label: "Yoqilg'i sarfi", unit: 'L', icon: 'fuel', tone: 'amber', good: -1, per: 'fuelPer100' }, // fewer litres on fewer km is no saving: judged per 100 km
  { k: 'utilization', label: 'Mashinalar bandligi', unit: '%', icon: 'truck', tone: 'green', pp: true, good: 1 },
];
const METRICS = { trips: ['Reys', 'reys', 'reys'], km: ['Km', 'km', 'km'], fuel: ["Yoqilg'i", 'L', "litr yoqilg'i"] };

function trend(cur, prev, { pp, good }) {
  if (cur == null || prev == null || (!pp && !prev)) return '';
  const d = Math.round(pp ? cur - prev : ((cur - prev) / Math.abs(prev)) * 100);
  const cls = !d || !good ? '' : (d > 0) === (good > 0) ? 'good' : 'bad';
  return html`<span class="trend ${cls}">${d > 0 ? '+' : d < 0 ? '−' : ''}${num(Math.abs(d))}%</span>`;
}

function tile(def, cur, prev, days) {
  const v = cur[def.k], was = prev[def.k], per = def.per && cur[def.per] != null;
  return html`<div class="tile" title="${was == null ? null : `Oldingi ${days} kun: ${num(was)} ${def.unit || ''}`}">${patch(def.icon, def.tone)}
    <span><b class="tile-value">${v == null ? '—' : num(v)}${v != null && def.unit ? html`<small>${def.unit}</small>` : ''}</b><span class="tile-sub">${def.k === 'fuelUsed' && cur.fuelTrucks ? `Yoqilg'i, ${cur.fuelTrucks} ta mashina` : def.label}</span>${per ? html`<span class="tile-sub tile-was" title="${prev[def.per] == null ? null : `Oldin ${num(prev[def.per], 1)} L/100 km`}">${num(cur[def.per], 1)} L/100 km</span>` : was == null ? '' : html`<span class="tile-sub tile-was">oldin ${num(was)}</span>`}</span>
    ${def.per ? trend(cur[def.per], prev[def.per], def) : trend(v, was, def)}</div>`;
}

const some = (list, n = 3) => `${list.slice(0, n).map((v) => v.label).join(', ')}${list.length > n ? ` va yana ${list.length - n} ta` : ''}`;
/** Only what needs a look. */
function attention(c, vehicles, q) {
  const items = [];
  if (c.drains) items.push(['fuel', 'red', `${c.drains} marta yoqilg'i to'kildi`, `Jami ${num(c.drainL)} L: ${some(vehicles.filter((v) => v.drainL > 0))}`, '#/ogohlantirish?state=all&type=fuel_drain']);
  const over = vehicles.filter((v) => v.fuelNorm && v.fuelPer100 > v.fuelNorm * 1.15);
  if (over.length) items.push(['speed', 'amber', "Yoqilg'i sarfi normadan ko'p", some(over), `#/hisobot?${q}`]);
  const idle = vehicles.filter((v) => !v.trips && v.km < 5);
  if (idle.length) items.push(['truck', 'grey', `${idle.length} ta mashina ishlamadi`, some(idle), `#/hisobot?${q}`]);
  if (c.outsideVisits) items.push(['gate', 'blue', `Begona mashinalar ${c.outsideVisits} marta kirdi`, `${c.outsidePlates} xil raqam`, '#/darvoza?tur=outside']);
  return items.length ? html`${items.map(([ic, tone, title, text, href]) => html`<a href="${href}">${patch(ic, tone)}<span><b>${title}</b>${text}</span></a>`)}`
    : html`<div class="al-empty">${patch('check', 'green')}<h2>Hammasi joyida</h2></div>`;
}

export default {
  async render(main, { query }) {
    let range = rangeFromQuery(query, 'd7');
    let metric = 'trips';
    let series = [];
    let seq = 0, alive = true, dispose = null;

    setHtml(main, html`<div class="page">
      ${reportBar('tahlil', ['anRange', 'anCsv', 'anPrint'])}
      <div class="print-only"><h2 id="anTitle"></h2></div>
      <div class="tiles rp-tiles" id="anKpis"></div>
      <div class="rp-main">
        <section class="card"><div class="card-head"><h2>Kunlar bo'yicha</h2><span class="spacer"></span>
          <div class="seg" id="anMetric" role="group" aria-label="Ko'rsatkich">${Object.entries(METRICS).map(([k, [name]]) => html`<button type="button" data-m="${k}" aria-pressed="${k === metric}">${name}</button>`)}</div></div>
          <div class="card-body"><div id="anChart"></div></div></section>
        <section class="card"><div class="card-head"><h2>Diqqat qiling</h2></div><div class="notes" id="anAtt"></div></section>
      </div>
      <section class="card"><div class="card-head"><h2>Eng ko'p ishlagan mashinalar</h2><span class="spacer"></span><a id="anFull" href="#/hisobot">Barchasi</a></div><div class="rank" id="anTable"></div></section>
    </div>`);

    const drawChart = () => {
      const el = $('#anChart', main);
      dispose?.();
      dispose = null;
      if (!series.some((s) => s[metric])) { setHtml(el, html`<div class="empty">Bu davrda ma'lumot yo'q</div>`); return; }
      const [, unit, words] = METRICS[metric], few = series.length <= 14;
      const name = (day) => (day === today() ? 'Bugun' : few ? `${WEEKDAYS[(new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7]} ${Number(day.slice(8))}` : shortDay(day));
      const data = series.map((s) => ({ label: name(s.day), on: s.day === today(), value: s[metric] || 0, tip: `<b>${esc(dayLabel(s.day))}</b>: ${esc(num(s[metric] || 0))} ${words}` }));
      // A day's bar opens that day, truck by truck.
      dispose = responsive(el, () => barChart(el, data, { height: 230, unit, whole: metric === 'trips', valueLabels: few, onPick: (i) => { location.hash = `#/hisobot?${qs({ from: series[i].day, to: series[i].day })}`; } }));
    };
    const drawRank = (vehicles) => {
      const rows = vehicles.filter((v) => v.trips || v.km >= 1).slice(0, 10), most = Math.max(1, ...rows.map((v) => v.trips));
      setHtml($('#anTable', main), rows.length ? html`${rows.map((v, i) => html`<a href="#/transport/${v.id}" title="${v.activeDays} kun ishlagan (${v.days} kundan)"><em>${i + 1}</em>${art(v.type)}${plate(v.label)}<i><u style="width:${(v.trips / most) * 100}%"></u></i><b>${v.trips}</b><span>reys</span><b class="rank-km">${num(v.km)}</b><span class="rank-km">km</span></a>`)}`
        : html`<div class="empty">Bu davrda hech bir mashina ishlamagan</div>`);
    };

    const load = async () => {
      const my = ++seq, q = qs(range);
      $('#anFull', main).href = `#/hisobot?${q}`;
      $('#anTitle', main).textContent = `Hisobot: ${rangeText(range)}`;
      try {
        const [ov, s, vehicles] = await Promise.all([get(`/api/analytics/overview?${q}`), get(`/api/analytics/series?${q}`), get(`/api/analytics/vehicles?${q}`)]);
        if (!alive || my !== seq) return;
        setHtml($('#anKpis', main), html`${KPIS.map((d) => tile(d, ov.current, ov.previous, ov.days))}`);
        series = s;
        drawChart();
        setHtml($('#anAtt', main), attention(ov.current, vehicles, q));
        drawRank(vehicles);
      } catch (e) { if (alive && my === seq) toastError(e); }
    };

    rangeControl($('#anRange', main), { presets: PRESETS, value: range, onChange: (r) => { range = r; replaceQuery('tahlil', range); load(); } });
    $('#anMetric', main).addEventListener('click', (e) => {
      const b = e.target.closest('[data-m]');
      if (!b || b.dataset.m === metric) return;
      metric = b.dataset.m;
      for (const x of $('#anMetric', main).children) x.setAttribute('aria-pressed', String(x === b));
      drawChart();
    });
    $('#anPrint', main).addEventListener('click', () => window.print());
    $('#anCsv', main).addEventListener('click', () => {
      if (!series.length) return toastError(new Error("Eksport uchun ma'lumot yo'q"));
      const dec = (v) => (v == null ? '' : String(v).replace('.', ','));
      return downloadCsv(`umumiy_${range.from}_${range.to}.csv`, ['Kun', 'Reys', 'Km', "Yoqilg'i, L", 'Motosoat', 'Ishlagan mashina'], series.map((s) => [s.day, s.trips, dec(s.km), dec(s.fuel), dec(s.engineHours), s.active]));
    });

    await load();
    return () => { alive = false; dispose?.(); };
  },
};
