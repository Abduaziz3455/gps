// The pictures of the site and the mini app: the trucks from the side, coloured by their status, a number plate as it is
// on the truck, an icon on a patch of its colour. The trucks are one SVG sheet put in the page once, so they cost no
// request and take the theme's colours (css/app.css).
import { dur, html, icon, raw } from './ui.js';

const wheel = (x) => `<circle cx="${x}" cy="33" r="5" fill="var(--art-dark)"/><circle cx="${x}" cy="33" r="2" fill="var(--art-light)"/>`;
const cab = `<path d="M43 29V13.5A2.5 2.5 0 0 1 45.500 11H52a4 4 0 0 1 3.400 1.900l4.700 7.700a4 4 0 0 1 .6 2.100V29Z" fill="var(--art)"/>
  <path d="M48 14.500h4a1.500 1.500 0 0 1 1.300.7l3.200 5.300H48Z" fill="var(--art-glass)"/><path d="M58.500 25h2.200v2.500h-2.200Z" fill="#ffc54d"/>`;
const frame = '<path d="M3 28.500h58a1 1 0 0 1 1 1V32H3Z" fill="var(--art-dark)"/>';

const SHAPES = {
  mixer: `${frame}<path d="M2.500 15.500 8 14l1 7-4 6.500H2.500l2-6Z" fill="var(--art-dark)"/>
    <path d="M7 13.500 25 5.600c6-1.600 13 .4 16 4.900v13c-3 4-10 5.500-16 4.300L9.500 24Z" fill="var(--art-body)"/>
    <path d="m15.500 9.800 5-2.200 2 19.700-5.300-1.300ZM29.500 5l5.200 1-.4 21.300-5 .8Z" fill="var(--art)"/>${cab}${wheel(11)}${wheel(23)}${wheel(52)}`,
  dump: `${frame}<path d="M2 12.500h38.500L38 28H7Z" fill="var(--art-body)"/><path d="M2 12.500h38.500l-.5 3H3Z" fill="var(--art)"/>
    <path d="M6 12.500c3-5 7-3.500 9-5.500 3-3 8-1.500 10 .5s7 0 10 5Z" fill="#c9a46b"/><path d="m14 17 1.500 9M22.500 17v9M31 17l-1.500 9" stroke="var(--art-dark)" stroke-opacity=".25" stroke-width="1.500"/>${cab}${wheel(11)}${wheel(23)}${wheel(52)}`,
  truck: `${frame}<rect x="3" y="8" width="37.500" height="20" rx="2.500" fill="var(--art-body)"/><path d="M3 20h37.500v3.500H3Z" fill="var(--art)"/>${cab}${wheel(11)}${wheel(23)}${wheel(52)}`,
  excavator: `<rect x="6" y="28" width="32" height="9.500" rx="4.750" fill="var(--art-dark)"/><circle cx="11.500" cy="32.700" r="2.300" fill="var(--art-light)"/><circle cx="22" cy="32.700" r="2.300" fill="var(--art-light)"/><circle cx="32.500" cy="32.700" r="2.300" fill="var(--art-light)"/>
    <path d="m32 22 11.500-15 12 10.500" fill="none" stroke="var(--art)" stroke-width="4.500" stroke-linejoin="round" stroke-linecap="round"/><path d="M52 17.500h8l1.500 7c-3 4-8 4-11 1Z" fill="var(--art-dark)"/>
    <path d="M6 17.500A2.500 2.500 0 0 1 8.500 15H19V9.500A2.500 2.500 0 0 1 21.500 7H29a3 3 0 0 1 2.900 2.200L35 20v7H6Z" fill="var(--art)"/><path d="M22 10h6.300l2.600 8.500H22Z" fill="var(--art-glass)"/>`,
  car: `<path d="M5 31v-7.500a4 4 0 0 1 3-3.900l7-1.800 6.500-6.300A5 5 0 0 1 25 10h13a6 6 0 0 1 4.500 2l5.700 6.300 8.300 1.800A4.500 4.500 0 0 1 60 24.500V31a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2Z" fill="var(--art)"/>
    <path d="m19.500 18 4.700-4.600a2 2 0 0 1 1.400-.6H31V18ZM34 12.800h3.800a3 3 0 0 1 2.200 1l3.800 4.200H34Z" fill="var(--art-glass)"/>${wheel(16)}${wheel(48)}`,
  // A vehicle nobody knows: from the front, so it claims no kind.
  unknown: `<path d="M18 33V15a7 7 0 0 1 7-7h14a7 7 0 0 1 7 7v18a2 2 0 0 1-2 2H20a2 2 0 0 1-2-2Z" fill="var(--art)"/><path d="M22 15.500a3 3 0 0 1 3-3h14a3 3 0 0 1 3 3V22H22Z" fill="var(--art-glass)"/>
    <circle cx="24" cy="28" r="2.200" fill="#ffc54d"/><circle cx="40" cy="28" r="2.200" fill="#ffc54d"/><path d="M28.500 27h7v2.500h-7Z" fill="var(--art-light)"/><path d="M20 35h5v3h-5ZM39 35h5v3h-5Z" fill="var(--art-dark)"/>`,
};

document.body.insertAdjacentHTML('beforeend', `<svg width="0" height="0" style="position:absolute" aria-hidden="true">${
  Object.entries(SHAPES).map(([name, shape]) => `<symbol id="art-${name}" viewBox="0 0 64 40">${shape}</symbol>`).join('')}</svg>`);

/** A truck's picture; `cls`: its status (the colour), or a size. */
export const art = (type, cls = '') => raw(`<svg class="art ${cls}" viewBox="0 0 64 40" aria-hidden="true"><use href="#art-${SHAPES[type] ? type : 'truck'}"/></svg>`);

/** "85 159 YAA" as a number plate, its region apart; any other name as plain text. */
export function plate(label, cls = '') {
  const m = /^(\d\d) ?(\S.*)$/.exec(label || '');
  return m && /\d/.test(m[2]) && m[2].length <= 9 ? html`<b class="plate uz ${cls}"><i>${m[1]}</i> <span>${m[2]}</span></b>` : html`<b class="plate ${cls}">${label}</b>`;
}

/** An icon on a soft patch of its colour: blue, green, red, amber, violet, grey. */
export const patch = (name, tone = 'blue') => html`<span class="patch ${tone}">${icon(name)}</span>`;

/** One figure: a coloured icon, the number with its unit, what it is under it. They stand in a `.figs`. */
export const fig = (name, tone, value, unit, label, { title, id } = {}) => html`<div class="fig"${title ? html` title="${title}"` : ''}>${patch(name, tone)}<span><b${id ? html` id="${id}"` : ''}>${value}${unit ? html`<small>${unit}</small>` : ''}</b><span>${label}</span></span></div>`;
/** "1 soat 11 daq" as a figure's value, its words small. */
export const figTime = (seconds) => dur(seconds).split(' ').map((x) => (/\d/.test(x) ? x : html`<small>${x}</small> `));
