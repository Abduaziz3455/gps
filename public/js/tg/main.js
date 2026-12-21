// The Telegram mini app (docs/telegram-mini-app-plan.md): a small, mostly read-only TBB Dispatcher inside the bot.
// Same server, same API and live stream as the site; Telegram's signed data stands in for the password.
import { ApiError, get, post, del, state, connectStream } from '../api.js';
import { $, $$, html, icon, setHtml, esc, when, modal, toastError } from '../ui.js';
import { keep } from './parts.js';
import * as tg from './telegram.js';

// Tabs in the bottom bar, then the screens opened from them. `path` is the first part of the address after #/.
const PAGES = [
  { path: 'bugun', title: 'Bugun', icon: 'home', tab: true, load: () => import('./pages/home.js') },
  { path: 'xarita', title: 'Xarita', icon: 'map', tab: true, load: () => import('./pages/map.js') },
  { path: 'darvoza', title: 'Darvoza', icon: 'gate', tab: true, load: () => import('./pages/gate.js') },
  { path: 'hisobot', title: 'Hisobot', icon: 'report', tab: true, load: () => import('./pages/report.js') },
  { path: 'ogohlantirish', title: 'Ogohlantirishlar', load: () => import('./pages/alerts.js') },
  { path: 'e', title: "O'tish", load: () => import('./pages/event.js') },
  { path: 'v', title: 'Transport', load: () => import('./pages/vehicle.js') },
];
const HOME = '#/bugun';

/** A t.me link's start parameter as an address in the app. */
function routeFor(param) {
  const m = /^([evam])(\d*)$/.exec(param || '');
  if (!m) return HOME;
  if (m[1] === 'a') return '#/ogohlantirish';
  if (m[1] === 'm') return '#/xarita';
  return m[2] ? `#/${m[1]}/${m[2]}` : HOME;
}

// --- getting in -------------------------------------------------------------------------------------

async function boot() {
  tg.open();
  tg.onTheme(applyTheme);
  const data = tg.initData();
  // Telegram's data is in the address now; the app's own addresses replace it.
  const first = routeFor(tg.startParam());
  history.replaceState(null, '', `${location.pathname}${location.hash.startsWith('#/') ? location.hash : first}`);
  if (!data) {
    return message("Telegram ichida oching", "Bu sahifa TBB Dispatcher botining ilovasi. Uni Telegramda botning «Ochish» tugmasi bilan oching.",
      [{ label: "Saytni ochish", href: '/' }]);
  }
  try {
    const r = await login(data);
    if (r.linked) return await start(r.screen);
    if (r.viewer) return await start(r.screen, { viewer: true });
    showLink(data, r.telegram?.name);
  } catch (e) {
    message(e.status === 0 ? "Server bilan aloqa yo'q" : 'Kirib bo\'lmadi', e.message, [{ label: 'Qayta urinish', onClick: () => location.reload() }]);
  }
}

/** The server's answer to Telegram's signed data, with the first screen in it. early.js has usually asked already. */
async function login(data) {
  const early = window.tgLogin?.initData === data ? await window.tgLogin.answer : null;
  if (!early) return post('/api/auth/telegram', { initData: data, screen: true });
  if (!early.ok) throw new ApiError(early.data.error || `Xatolik (${early.status})`, early.status);
  return early.data;
}

function message(title, text, actions = []) {
  tg.ready();
  $('#boot').hidden = true;
  $('#app').hidden = true;
  $('#link').hidden = true;
  $('#message').hidden = false;
  $('#messageTitle').textContent = title;
  $('#messageText').textContent = text;
  const box = $('#messageActions');
  box.replaceChildren(...actions.map((a) => {
    const b = document.createElement(a.href ? 'a' : 'button');
    b.className = 'btn btn-primary btn-block tg-big';
    b.textContent = a.label;
    if (a.href) { b.href = a.href; b.addEventListener('click', (e) => { e.preventDefault(); tg.openLink(new URL(a.href, location.origin).href); }); } else b.type = 'button';
    if (a.onClick) b.addEventListener('click', a.onClick);
    return b;
  }));
}

/** First time on this Telegram account: the site's login and password, once. */
function showLink(data, name) {
  tg.ready();
  $('#boot').hidden = true;
  $('#message').hidden = true;
  $('#link').hidden = false;
  $('#linkWho').textContent = name ? `Telegram: ${name}` : '';
  const form = $('#linkForm');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const err = $('#linkError');
    err.hidden = true;
    const btn = form.querySelector('button');
    btn.disabled = true;
    try {
      const r = await post('/api/auth/telegram/link', { initData: data, username: form.username.value.trim(), password: form.password.value, screen: true });
      form.password.value = '';
      tg.haptic('success');
      $('#link').hidden = true;
      await start(r.screen);
    } catch (ex) {
      tg.haptic('error');
      err.textContent = ex.message;
      err.hidden = false;
    } finally { btn.disabled = false; }
  };
}

// --- the app ------------------------------------------------------------------------------------------

let started = false;
// A map group member without an account (src/telegram/mapgroups.js): the map alone, no tabs, alerts or other screens.
let viewer = false;

/** `screen`: everything the first screen shows, from the login's answer (firstScreen in src/api.js). */
async function start(screen, { viewer: asViewer = false } = {}) {
  if (started) return location.reload(); // signed in from the map: start over as the user
  started = true;
  viewer = asViewer;
  state.me = screen.me;
  setVehicles(screen.vehicles);
  state.places = screen.places;
  if (viewer) {
    document.body.classList.add('tg-viewer');
    if (!location.hash.startsWith('#/xarita')) history.replaceState(null, '', `${location.pathname}#/xarita`);
  } else {
    state.health = screen.health;
    keep('home', { at: Date.now(), today: screen.today, alerts: screen.alerts, events: screen.events });
    setHtml($('#tabbar'), html`${PAGES.filter((p) => p.tab).map((p) => html`<a href="#/${p.path}" data-path="${p.path}">${icon(p.icon)}<span>${p.title}</span></a>`)}`);
    $('#tabbar a').insertAdjacentHTML('beforeend', '<span id="alertCount" class="badge" hidden></span>');
    for (const a of $$('#tabbar a')) a.addEventListener('click', () => tg.haptic('select'));
    setUnacked(screen.unacked);
  }
  const menu = viewer ? viewerMenu : state.me.user.group ? memberMenu : userMenu;
  tg.settings(menu);
  document.addEventListener('click', (e) => { if (e.target.closest('#userBtn')) menu(); });
  $('#boot').hidden = true;
  $('#message').hidden = true;
  $('#link').hidden = true;
  $('#app').hidden = false;
  window.addEventListener('hashchange', route);
  await route();
  tg.ready();
  connectStream();
  wireLive();
  // The other tabs' files, so each opens at once when tapped.
  setTimeout(() => { for (const p of viewer ? [] : PAGES) p.load().catch(() => {}); import('./leaflet.js').then((m) => m.loadLeaflet()).catch(() => {}); if (state.me.basemap) import('../basemap.js').then((m) => m.fetchAhead()).catch(() => {}); }, 300);
}

function viewerMenu() {
  const m = modal({
    title: 'Mashinalar xaritasi', size: 'modal-sm',
    body: html`<p class="small muted" style="margin:0">Xaritani guruh a'zosi sifatida ko'ryapsiz. Guruhdan chiqsangiz, xarita ham yopiladi.</p>
      <p class="small muted" style="margin:0">Saytda hisobingiz bo'lsa, u bilan kirib, darvoza, ogohlantirishlar va hisobotlarni ham ko'rishingiz mumkin.</p>
      <button class="btn btn-block tg-big" data-login type="button">Hisob bilan kirish</button>`,
    foot: null,
  });
  wireLogin(m);
}
const wireLogin = (m) => {
  m.body.querySelector('[data-login]').onclick = () => {
    m.close();
    $('#app').hidden = true;
    showLink(tg.initData(), null);
  };
};

/** Someone let in by their group (/ilova): there is no account to unlink, and the full site would ask for one. */
async function memberMenu() {
  const home = await tg.canAddToHome();
  const m = modal({
    title: state.me.user.name, size: 'modal-sm',
    body: html`<p class="small muted" style="margin:0">Ilovaga Telegram guruhi a'zosi sifatida kirdingiz. Guruhdan chiqsangiz, ilova ham yopiladi.</p>
      <div class="tg-list">
        ${home ? html`<button class="tg-line" data-home type="button"><span>Telefon ekraniga qo'shish</span></button>` : ''}
        <button class="tg-line" data-login type="button"><span>Saytdagi hisob bilan kirish</span></button>
      </div>`,
    foot: null,
  });
  m.body.querySelector('[data-home]')?.addEventListener('click', () => { m.close(); tg.addToHome(); });
  wireLogin(m);
}

const setVehicles = (list) => { state.vehicles = new Map(list.map((v) => [v.id, v])); };
async function loadVehicles() {
  setVehicles(await get('/api/vehicles'));
  state.emit('vehicles:changed', null);
}
async function loadPlaces() { // the names only: the site's suggestions (places.js) are no use here
  state.places = await get('/api/places');
  state.emit('places:changed');
}

function wireLive() {
  state.on('positions', (list) => {
    for (const p of list) {
      const cur = state.vehicles.get(p.id);
      if (cur) state.vehicles.set(p.id, { ...cur, ...p });
    }
    state.emit('vehicles:changed', list.map((p) => p.id));
  });
  state.on('vehicles', () => loadVehicles().catch(() => {}));
  state.on('places', () => loadPlaces().catch(() => {}));
  state.on('unauthorized', reauth);
  const refresh = () => { loadVehicles().catch(() => {}); if (!viewer) refreshAlerts(); };
  let wasDown = false;
  state.on('stream', (ok) => {
    state.streamOk = ok;
    if (!ok) { wasDown = true; if (!lostAt) { lostAt = Date.now(); setTimeout(renderBanner, 16e3); } }
    else { lostAt = null; if (wasDown) { wasDown = false; refresh(); state.emit('woke'); } }
    renderBanner();
  });
  // A phone puts the app to sleep: everything may have changed when it wakes.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { refresh(); state.emit('woke'); } });
  window.addEventListener('online', renderBanner);
  window.addEventListener('offline', renderBanner);
  renderBanner();
  if (viewer) return;
  state.on('stats', () => loadVehicles().catch(() => {}));
  state.on('alert', () => setUnacked(state.unacked + 1));
  state.on('alert:update', refreshAlerts);
  state.on('health', (h) => { state.health = h; renderBanner(); }); // the server sends it every 30 s
}

/** The session ended (it lasts a day, or the owner unlinked this account): Telegram's data gets a new one. */
let reauthing = null;
function reauth() {
  reauthing ||= post('/api/auth/telegram', { initData: tg.initData() })
    .then((r) => {
      if (viewer && r.viewer) return; // a new hour of the map; the stream reconnects by itself
      if (r.linked && !viewer) { route(); return; }
      if (r.linked || r.viewer) { location.reload(); return; }
      if (viewer) {
        message('Xarita yopildi', "Xarita faqat guruh a'zolari uchun. Guruhga qayta qo'shilsangiz, uni yana ochishingiz mumkin.", [{ label: 'Qayta ochish', onClick: () => location.reload() }]);
        return;
      }
      if (state.me.user.group) {
        message('Ilova yopildi', "Ilova guruh a'zolari uchun ochiq. Guruhga qayta qo'shilsangiz yoki saytda hisobingiz bo'lsa, uni qayta oching.", [{ label: 'Qayta ochish', onClick: () => location.reload() }]);
        return;
      }
      message("Telegram hisobingiz uzilgan", "Ilovani qayta oching va saytdagi login va parol bilan kiring.", [{ label: 'Qayta ochish', onClick: () => location.reload() }]);
    })
    .catch((e) => message('Qaytadan kiring', e.message, [{ label: 'Qayta ochish', onClick: () => location.reload() }]))
    .finally(() => { setTimeout(() => { reauthing = null; }, 5000); });
}

async function refreshAlerts() {
  try { setUnacked((await get('/api/alerts?count=1')).count); } catch { /* the next change asks again */ }
}
function setUnacked(n) {
  state.unacked = n;
  const b = $('#alertCount');
  b.textContent = n > 99 ? '99+' : String(n);
  b.hidden = !n;
  b.setAttribute('aria-label', `${n} ta ochiq ogohlantirish`);
}

let lostAt = null;
/** This phone offline > our server unreachable > what the server's own checks found. */
function renderBanner() {
  const el = $('#sysBanner');
  let items;
  if (!navigator.onLine) items = [{ cls: 'bad', title: "Telefoningizda internet yo'q", text: "Ma'lumotlar yangilanmayapti." }];
  else if (state.streamOk === false && lostAt && Date.now() - lostAt > 15e3) items = [{ cls: 'bad', title: "Server bilan aloqa yo'q", text: 'Qayta ulanmoqda…' }];
  else items = (state.health?.status?.problems || []).map((p) => ({ cls: p.severity === 'critical' ? 'bad' : 'warn', title: p.title, text: p.text, since: p.since }));
  el.hidden = !items.length;
  el.onclick = () => el.classList.toggle('open');
  setHtml(el, html`${items.slice(0, 2).map((i) => html`<div class="sys-item ${i.cls}">${icon('alert')}<div><b>${i.title}</b>${i.since ? html` <span class="sys-since">· ${when(i.since)} dan beri</span>` : ''}<div class="sys-text">${i.text}</div></div></div>`)}`);
}

async function userMenu() {
  const u = state.me.user;
  const home = await tg.canAddToHome();
  const m = modal({
    title: u.name, size: 'modal-sm',
    body: html`<p class="small muted" style="margin:0">${u.role === 'owner' ? 'Rahbar' : 'Dispetcher'} · ${u.username}${u.telegram ? html` · Telegram: ${u.telegram.name}` : ''}</p>
      <div class="tg-list">
        <button class="tg-line" data-site type="button"><span>To'liq sayt</span><span class="muted">tahlil, sozlamalar</span></button>
        ${home ? html`<button class="tg-line" data-home type="button"><span>Telefon ekraniga qo'shish</span></button>` : ''}
        <button class="tg-line bad-text" data-unlink type="button"><span>Telegramni uzish</span></button>
      </div>`,
    foot: null,
  });
  m.body.querySelector('[data-site]').onclick = () => tg.openLink(`${location.origin}/`);
  m.body.querySelector('[data-home]')?.addEventListener('click', () => { m.close(); tg.addToHome(); });
  m.body.querySelector('[data-unlink]').onclick = async () => {
    if (!await tg.confirm("Telegram hisobingiz uziladi. Ilovani keyingi safar ochganda login va parol kerak bo'ladi.")) return;
    try {
      await del('/api/me/telegram');
      tg.close();
      m.close();
      message('Telegram uzildi', "Ilovani qayta ochsangiz, login va parol so'raladi.");
    } catch (e) { toastError(e); }
  };
}

function applyTheme(scheme) {
  const root = document.documentElement;
  root.dataset.theme = scheme === 'dark' ? 'dark' : 'light';
  root.classList.toggle('tg-themed', tg.themed());
  state.emit('theme', root.dataset.theme);
  const css = getComputedStyle(document.body);
  tg.colors({ page: css.getPropertyValue('--bg').trim(), bar: css.getPropertyValue('--surface').trim() });
}

// --- screens ---------------------------------------------------------------------------------------

let cleanup = null;
let seq = 0;
const trail = []; // the screens opened on top of a tab, for Telegram's back button
const scrolled = new Map(); // how far down each screen was left: going back returns there
let current = null;

async function route() {
  const n = ++seq;
  const hash = location.hash.replace(/^#\/?/, '') || 'bugun';
  const [pathPart, q = ''] = hash.split('?');
  const [path, ...params] = pathPart.split('/');
  const page = viewer ? PAGES.find((p) => p.path === 'xarita') : PAGES.find((p) => p.path === path) || PAGES[0];
  const key = `#/${pathPart}`; // without the ?tab or ?day, which a screen changes by itself
  const goingBack = trail.at(-2) === key;
  if (current) scrolled.set(current, $('#main').scrollTop);
  current = key;
  if (page.tab) trail.splice(0, trail.length, key);
  else if (trail.at(-2) === key) trail.pop();
  else if (trail.at(-1) !== key) trail.push(key);
  tg.back(page.tab || viewer ? null : () => { if (trail.length > 1) history.back(); else location.hash = HOME; });

  for (const a of $$('#tabbar a')) a.setAttribute('aria-current', a.dataset.path === path ? 'page' : 'false');
  $('#pageTitle').textContent = page.title;
  $('#modalRoot').innerHTML = '';
  try { cleanup?.(); } catch (e) { console.error(e); }
  cleanup = null;
  const main = $('#main');
  main.className = `tg-main page-${page.path}`;
  main.replaceChildren();
  tg.mainButton(null);
  try {
    const mod = await page.load();
    if (n !== seq) return;
    const host = document.createElement('div');
    host.className = 'tg-page';
    main.replaceChildren(host);
    main.scrollTop = 0;
    const done = await mod.default.render(host, {
      params, query: Object.fromEntries(new URLSearchParams(q)), viewer,
      setTitle: (t) => { $('#pageTitle').textContent = t; },
    });
    if (n !== seq) { try { done?.(); } catch (e) { console.error(e); } return; }
    cleanup = done;
    if (goingBack) main.scrollTop = scrolled.get(key) || 0;
  } catch (e) {
    console.error(e);
    if (n === seq) main.innerHTML = `<div class="tg-page"><div class="notice bad">${esc(e.message)}</div><button class="btn btn-block tg-big" type="button" data-retry>Qayta urinish</button></div>`;
    $('[data-retry]')?.addEventListener('click', route);
  }
}

boot();
