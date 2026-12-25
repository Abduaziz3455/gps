// The search box at the top of every page: part of a plate, and the trucks it can be. One opens on its own page, or, on
// the map, there.
import { state } from './api.js';
import { $, $$, html, setHtml } from './ui.js';
import { art, plate } from './art.js';
import { whereText } from './places.js';
import { byStatus, isNamed, statusText } from './fleet.js';

const MOST = 7;

export function wireFinder(form) {
  const input = $('input', form), list = $('.find-list', form);
  let at = 0;
  let loaded = state.vehicles.size > 0, entered = false; // the box is there before the trucks: what is typed waits for them

  const links = () => $$('a', list);
  const mark = (i) => {
    const all = links();
    at = all.length ? (i + all.length) % all.length : 0;
    all.forEach((a, k) => a.setAttribute('aria-selected', String(k === at)));
    if (all[at]) input.setAttribute('aria-activedescendant', all[at].id); else input.removeAttribute('aria-activedescendant');
  };
  const show = (on) => { list.hidden = !on; input.setAttribute('aria-expanded', String(on)); };
  const draw = () => {
    if (!input.value.trim()) { show(false); return; }
    if (!loaded) { setHtml(list, html`<div class="empty">Yuklanmoqda…</div>`); mark(0); show(true); return; }
    const onMap = /^#\/?xarita/.test(location.hash);
    const found = [...state.vehicles.values()].filter((v) => isNamed(v, input.value) && (!onMap || v.inGps)).sort(byStatus).slice(0, MOST);
    setHtml(list, found.length ? html`${found.map((v) => html`<a class="truck-row" id="find-${v.id}" role="option" tabindex="-1" href="${onMap ? `#/xarita?v=${v.id}` : `#/transport/${v.id}`}">${art(v.type, v.cameraOnly ? 'stopped' : v.status)}
      <span class="truck-row-main">${plate(v.label)}<span>${v.cameraOnly ? 'Faqat kamera' : `${statusText(v)}, ${whereText(v) || "joy noma'lum"}`}</span></span></a>`)}` : html`<div class="empty">Bunday mashina yo'q</div>`);
    mark(0);
    show(true);
  };
  const close = () => { input.value = ''; show(false); input.blur(); };

  input.addEventListener('input', () => { entered = false; draw(); });
  input.addEventListener('focus', draw);
  input.addEventListener('blur', () => show(false));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
    else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !list.hidden) { e.preventDefault(); mark(at + (e.key === 'ArrowDown' ? 1 : -1)); }
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (list.hidden) draw(); // Enter right after coming back to the box
    entered = !loaded;
    links()[at]?.click();
  });
  state.on('vehicles:changed', () => {
    if (loaded) return;
    loaded = true;
    if (list.hidden) return; // left the box, or cleared it
    draw();
    if (entered) links()[at]?.click();
  });
  list.addEventListener('mousedown', (e) => e.preventDefault()); // the box keeps the keyboard, so the list is still there for the click
  list.addEventListener('click', (e) => { if (e.target.closest('a')) close(); });
}
