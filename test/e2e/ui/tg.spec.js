'use strict';
// The Telegram mini app (public/tg/) on a phone-sized screen, against the real server with a bot token. Telegram's
// script is replaced by a stand-in that hands the page initData signed with that token, so the real login runs.
const { uiTest, expect } = require('../support/fixtures');
const { TestServer, FakeTelegram } = require('../support/server');
const { initData, routeTelegram, TOKEN } = require('../support/telegram-webapp');
const { FLEET, gateEvent, alert, uid } = require('../support/seed');

const test = uiTest.extend({
  tgApi: [async ({}, use) => { const f = await new FakeTelegram().start(); await use(f); await f.stop(); }, { scope: 'worker' }],
  server: [async ({ tgApi }, use, workerInfo) => {
    const s = new TestServer({ name: `tg${workerInfo.workerIndex}`, env: { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE: tgApi.url, ADMIN_IDS: '100' } })
      .seedFrom(process.env.E2E_TEMPLATE_DIR);
    await s.start();
    await use(s);
    await s.destroy();
  }, { scope: 'worker', timeout: 180_000 }],
});
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

let nextId = 700000 + Math.floor(Math.random() * 90000);
/** Open the mini app as a fresh Telegram account; link it to `role` unless told not to. */
async function openApp(page, context, server, { role = 'owner', link = true, startParam = '', id = nextId++, homeScreen } = {}) {
  const data = initData({ id, startParam });
  await routeTelegram(context, { data, startParam, homeScreen });
  await page.goto(`${server.url}/tg/#tgWebAppData=${encodeURIComponent(data)}&tgWebAppVersion=8.0`);
  if (!link) return { id, data };
  await expect(page.locator('#linkForm')).toBeVisible();
  await page.fill('#linkForm [name=username]', role);
  await page.fill('#linkForm [name=password]', role === 'owner' ? 'owner12345' : 'dispatcher123');
  await page.click('#linkForm button');
  await expect(page.locator('#app')).toBeVisible();
  return { id, data };
}

test('outside Telegram: says to open it there', async ({ page, context, server }) => {
  await routeTelegram(context, { data: '' });
  await page.goto(`${server.url}/tg/`);
  await expect(page.locator('#messageTitle')).toHaveText('Telegram ichida oching');
  await expect(page.locator('#app')).toBeHidden();
});

test('first time: the site login once; then straight in; unlinked by the owner, it asks again', async ({ page, context, server, owner }) => {
  test.info().annotations.push({ type: 'allow-errors' }); // the wrong password is a 401 in the console
  const id = nextId++;
  const data = initData({ id, first: 'Dispetcher', last: 'Telefon' });
  await routeTelegram(context, { data });
  await page.goto(`${server.url}/tg/`);
  await expect(page.locator('#linkWho')).toHaveText('Telegram: Dispetcher Telefon');
  await page.fill('#linkForm [name=username]', 'dispatcher');
  await page.fill('#linkForm [name=password]', 'wrong-password');
  await page.click('#linkForm button');
  await expect(page.locator('#linkError')).toHaveText("Login yoki parol noto'g'ri");
  await page.fill('#linkForm [name=password]', 'dispatcher123');
  await page.click('#linkForm button');
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#pageTitle')).toHaveText('Bugun');
  await expect(page.locator('.tg-fleet .tg-figure')).toHaveCount(3);

  // Opened again: no form.
  await page.reload();
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#link')).toBeHidden();

  // The owner sees the link in Settings → Users and removes it.
  const users = (await owner.get('/api/users')).data;
  const disp = users.find((u) => u.username === 'dispatcher');
  expect(disp.telegram).toEqual({ name: 'Dispetcher Telefon' });
  expect((await owner.del(`/api/users/${disp.id}/telegram`)).status).toBe(200);
  await page.reload();
  await expect(page.locator('#linkForm')).toBeVisible();
});

test('every screen opens; the back button shows on screens opened from a tab', async ({ page, context, server }) => {
  const ev = gateEvent(server, { direction: 'out', plate: '85450KBA', vehicleId: FLEET.fuel, status: 'confirmed', by: 'plate', stay: 1800 });
  await openApp(page, context, server);
  const screens = [
    ['bugun', '.tg-fleet .tg-figure', false],
    ['xarita', '.leaflet-marker-pane .vm:visible', false],
    ['darvoza', '.tg-ev', false],
    ['darvoza?tab=hovli', '.tg-h', false],
    ['hisobot', '.tg-tiles .tg-tile', false],
    ['ogohlantirish', '.tg-seg', true],
    [`v/${FLEET.fuel}`, '.tg-minimap.leaflet-container', true],
    [`e/${ev}`, '.tg-facts', true],
  ];
  for (const [hash, sel, back] of screens) {
    await page.evaluate((h) => { location.hash = `#/${h}`; }, hash);
    await expect(page.locator(sel).first(), hash).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('#main .notice.bad')).toHaveCount(0);
    expect(await page.evaluate(() => window.__tg.back), `back button on ${hash}`).toBe(back);
  }
  // The page never scrolls sideways on a phone.
  for (const hash of ['bugun', 'xarita', 'darvoza', 'hisobot', `v/${FLEET.fuel}`]) {
    await page.evaluate((h) => { location.hash = `#/${h}`; }, hash);
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), hash).toBe(true);
  }
  // Telegram's back button goes back to where the screen was opened from.
  await page.evaluate(() => { location.hash = '#/darvoza'; });
  await page.locator(`.tg-ev[data-id="${ev}"]`).click();
  await expect(page.locator('.tg-facts')).toBeVisible();
  await page.evaluate(() => window.__tgBack());
  await expect(page.locator('#pageTitle')).toHaveText('Darvoza');
});

test('the map: status filter and search narrow the trucks; a tap opens the card', async ({ page, context, server }) => {
  await openApp(page, context, server);
  await page.evaluate(() => { location.hash = '#/xarita'; });
  const markers = page.locator('.leaflet-marker-pane .vm');
  await expect(markers).toHaveCount(FLEET.total);
  // Nothing lies over the map but the bar at the bottom: the filter and the list are in it, and a filter that is on shows.
  await expect(page.locator('.tg-chip').first()).not.toBeInViewport();
  await page.locator('[data-drawer-toggle]').click();
  const chip = page.locator('[data-chips] .tg-chip[data-s="offline"]');
  await chip.click();
  const offline = Number(await chip.locator('b').textContent());
  await expect(markers).toHaveCount(offline);
  await expect(page.locator('.tg-drawer-list .tg-veh')).toHaveCount(offline);
  await page.locator('[data-drawer-toggle]').click();
  await page.locator('.tg-chip.on-map').click(); // off: all of them
  await expect(page.locator('.tg-chip.on-map')).toHaveCount(0);
  await expect(markers).toHaveCount(FLEET.total);
  // A row of the list shows that truck on the map.
  await page.locator('[data-drawer-toggle]').click();
  await expect(page.locator('.tg-drawer-list .tg-veh')).toHaveCount(FLEET.total);
  await page.locator('.tg-drawer-list .tg-veh', { hasText: '85 159 YAA' }).click();
  await expect(page.locator('.tg-sheet .plate')).toHaveText('85 159 YAA');
  await expect(page.locator('.vm.selected .vm-label')).toHaveText('85 159 YAA');
  await page.locator('.tg-sheet [data-close]').click();
  // A search has the whole screen while typing; Enter opens the first one found.
  await page.locator('.tg-search input').click();
  await expect(page.locator('.tg-drawer')).toHaveClass(/typing/);
  await page.fill('.tg-search input', '85 450');
  await expect(page.locator('.tg-drawer-list .tg-veh')).toHaveCount(1);
  await page.press('.tg-search input', 'Enter');
  await expect(page.locator('.tg-drawer')).not.toHaveClass(/open/);
  await expect(page.locator('.tg-search input')).toHaveValue('');
  await expect(markers, 'the search looks, it does not hide the others').toHaveCount(FLEET.total);
  await expect(page.locator('.tg-sheet .plate')).toHaveText('85 450 KBA');
  // "Yo'l": Telegram's own dialog asks which maps app; cancelling opens nothing.
  await page.locator('.tg-sheet [data-nav]').click();
  expect(await page.evaluate(() => [window.__tg.popups.length, window.__tg.opened.length])).toEqual([1, 0]);
  await page.evaluate(() => { window.__tg.choose = 'yandex'; });
  await page.locator('.tg-sheet [data-nav]').click();
  await expect.poll(() => page.evaluate(() => window.__tg.opened.at(-1))).toMatch(/^https:\/\/yandex\.uz\/maps\/\?pt=/);
  await page.locator('.tg-sheet a', { hasText: 'Batafsil' }).click();
  await expect(page.locator('#pageTitle')).toHaveText('85 450 KBA');
});

test('a t.me link with a start parameter opens that pass', async ({ page, context, server }) => {
  const plate = `01${String(uid()).replace(/\D/g, '').slice(0, 3).padEnd(3, '7')}TTA`;
  const ev = gateEvent(server, { direction: 'in', plate, vehicleId: null, status: 'outside' });
  await openApp(page, context, server, { startParam: `e${ev}` });
  await expect(page.locator('#pageTitle')).toHaveText('Kirdi');
  await expect(page.locator('#main')).toContainText('begona');
  expect(await page.evaluate(() => window.__tg.back)).toBe(true);
  await page.evaluate(() => window.__tgBack());
  await expect(page.locator('#pageTitle')).toHaveText('Bugun');
});

test('two yards: the "Hovlida" tab lists each yard apart, and the home tile counts both', async ({ page, context, server, owner }) => {
  const v = (await owner.get('/api/vehicles')).data.find((x) => x.id === FLEET.parked);
  const r = await owner.post('/api/places', { name: `Hovli ${uid()}`, lat: v.lat, lng: v.lng, yard: true });
  expect(r.status).toBe(200);
  try {
    const y = (await owner.get('/api/yard')).data;
    await openApp(page, context, server);
    await expect(page.locator('.tg-tile[href="#/darvoza?tab=hovli"] b')).toHaveText(String(y.fleet));
    await page.evaluate(() => { location.hash = '#/darvoza?tab=hovli'; });
    await expect(page.locator('.tg-h').first(), 'the main yard by its name once there are two').toHaveText(new RegExp(`^${y.main} · `));
    const other = page.locator('.tg-section', { has: page.locator('.tg-h', { hasText: r.data.name }) });
    await expect(other.locator('.tg-h')).toHaveText(`${r.data.name} · ${y.others.find((o) => o.id === r.data.id).list.length}`);
    await expect(other.locator(`a[href="#/v/${FLEET.parked}"]`)).toHaveCount(1);
  } finally { await owner.del(`/api/places/${r.data.id}`); }
});

test('alerts: acknowledged from the app, the site sees it', async ({ page, context, server, owner }) => {
  const title = `Uzoq to'xtash: sinov ${uid()}`;
  const id = alert(server, { type: 'long_stop', severity: 'info', vehicleId: FLEET.parked, title, key: `e2e-tg-${uid()}` });
  await openApp(page, context, server, { role: 'dispatcher' });
  // The first page has no list of them: one bell with how many are open.
  await expect(page.locator('.tg-bell .badge')).toHaveText(String((await owner.get('/api/alerts?count=1')).data.count));
  await expect(page.locator('#main .tg-alert')).toHaveCount(0);
  await page.locator('.tg-bell').click();
  const row = page.locator(`[data-kind=long_stop] .tg-alert[data-id="${id}"]`);
  await expect(row.locator('.plate')).toBeVisible();
  await expect(row).toContainText(/Bugun \d\d:\d\d|Kecha/);
  await row.locator('[data-ack]').click();
  await expect(row).toBeHidden();
  const a = (await owner.get('/api/alerts?limit=500')).data.find((x) => x.id === id);
  expect(a.ackedBy).toBe('Dispetcher (demo)');
});

test('alerts: a truck with several is one row that opens; its check marks them all, the others stay', async ({ page, context, server, owner }) => {
  await owner.post('/api/alerts/ack-all');
  const t = Date.now();
  for (const [ago, litres] of [[3, 42], [2, 30], [1, 18]]) alert(server, { type: 'fuel_drain', severity: 'critical', vehicleId: FLEET.fuel, t: t - ago * 60e3, title: 'x', body: 'x', data: { litres, near: { name: 'Karyer', m: 0 } }, key: `e2e-tg-${uid()}` });
  const other = alert(server, { type: 'system', severity: 'critical', title: "NVR javob bermayapti", body: "NVR o'chgan", key: `e2e-tg-${uid()}` });
  await openApp(page, context, server, { role: 'dispatcher' });
  await page.locator('.tg-bell').click();
  const now = page.locator('[data-kind=urgent]'); // both are serious: under "Hozir muhim"
  await expect(now.locator('.tg-h')).toHaveText('Hozir muhim');
  await expect(now.locator('.tg-alert')).toHaveCount(2);
  const drains = now.locator('.tg-alert', { hasText: '85 450 KBA' });
  await expect(drains).toContainText("Yoqilg'i to'kildi");
  const times = drains.locator('.tg-times');
  await expect(times).toHaveText(/3 marta/);
  await times.click();
  await expect(times).toHaveAttribute('aria-expanded', 'true');
  await expect(now.locator('.tg-times-list > div')).toHaveText([/−18 L.*Karyer/, /−30 L/, /−42 L/]);
  await drains.locator('[data-ack]').click();
  await expect(drains).toHaveCount(0);
  await expect(now.locator(`.tg-alert[data-id="${other}"]`)).toContainText("NVR o'chgan");
  await expect.poll(async () => (await owner.get('/api/alerts?count=1')).data.count).toBe(1);
});

test('unlinking from inside the app closes it and asks for the login next time', async ({ page, context, server }) => {
  const { data } = await openApp(page, context, server, { role: 'dispatcher' });
  await page.evaluate(() => window.__tgSettings()); // "Settings" in Telegram's menu
  await page.locator('[data-unlink]').click();
  await expect.poll(() => page.evaluate(() => window.__tg.closed)).toBe(true);
  await expect(page.locator('#messageTitle')).toHaveText('Telegram uzildi');
  await routeTelegram(context, { data });
  await page.reload();
  await expect(page.locator('#linkForm')).toBeVisible();
});

test('alerts: all seen at once with Telegram\'s own button, gone when there is nothing to mark', async ({ page, context, server }) => {
  for (let i = 0; i < 2; i++) alert(server, { type: 'long_stop', severity: 'info', vehicleId: FLEET.parked, title: `Sinov ${uid()}` });
  await openApp(page, context, server);
  await page.evaluate(() => { location.hash = '#/ogohlantirish'; });
  await expect.poll(() => page.evaluate(() => window.__tg.main)).toContain("ko'rildi");
  await page.evaluate(() => window.__tgMain());
  await expect(page.locator('#main')).toContainText("Yangi ogohlantirish yo'q");
  expect(await page.evaluate(() => window.__tg.main)).toBe(null);
  await page.evaluate(() => { location.hash = '#/bugun'; });
  await expect(page.locator('.tg-bell')).toBeVisible();
  await expect(page.locator('.tg-bell .badge')).toHaveCount(0);
});

test('opening: one request brings the login and the first screen; files are kept for good; no map library yet', async ({ page, context, server }) => {
  const { data } = await openApp(page, context, server);
  const asked = [];
  const fresh = await context.newPage();
  fresh.on('request', (r) => asked.push(new URL(r.url()).pathname));
  await fresh.goto(`${server.url}/tg/#tgWebAppData=${encodeURIComponent(data)}&tgWebAppVersion=8.0`);
  await expect(fresh.locator('.tg-fleet')).toBeVisible();
  const before = asked.slice(0, asked.indexOf('/api/stream') < 0 ? undefined : asked.indexOf('/api/stream'));
  expect(before.filter((p) => p.startsWith('/api/'))).toEqual(['/api/auth/telegram']);
  expect(before.filter((p) => p.includes('leaflet/'))).toEqual([]);
  const file = asked.find((p) => p.endsWith('/js/tg/main.js'));
  expect((await fetch(server.url + file)).headers.get('cache-control')).toContain('immutable');
  const old = await fetch(server.url + file.replace(/\/v\/[0-9a-f]+\//, '/v/000000000000/'));
  expect([old.status, old.headers.get('cache-control')], 'a page open since before an update still gets its files, not kept').toEqual([200, 'no-store']);
  expect((await fetch(`${server.url}/tg/v/000000000000/js/%2e%2e/%2e%2e/server.js`)).status).toBe(404);
  await fresh.close();
});

test('the home screen icon is offered from the third opening, once', async ({ page, context, server }) => {
  await openApp(page, context, server, { homeScreen: 'missed' });
  await expect(page.locator('.tg-fleet')).toBeVisible();
  await expect(page.locator('.tg-offer')).toHaveCount(0);
  await page.evaluate(() => localStorage.setItem('tgOpened', '2'));
  await page.reload();
  await page.locator('.tg-offer [data-home]').click();
  expect(await page.evaluate(() => window.__tg.added)).toBe(true);
  await expect(page.locator('.tg-offer')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.tg-fleet')).toBeVisible();
  await expect(page.locator('.tg-offer')).toHaveCount(0);
});

test('the look: trucks as pictures, plates as plates', async ({ page, context, server }) => {
  await openApp(page, context, server);
  await expect(page.locator('.tg-hero .art')).toBeVisible();
  await page.evaluate(() => { location.hash = '#/darvoza'; });
  await expect(page.locator('.tg-ev .plate.uz').first()).toBeVisible();
  await expect(page.locator('.tg-ev .art').first()).toBeVisible();
  expect(await page.evaluate(() => [...document.querySelectorAll('.art use')].every((u) => document.querySelector(u.getAttribute('href'))))).toBe(true);
});

test('back returns to where the list was left', async ({ page, context, server }) => {
  await openApp(page, context, server);
  await page.evaluate(() => { location.hash = '#/darvoza'; });
  await expect(page.locator('.tg-ev').nth(20)).toBeAttached();
  await page.evaluate(() => { document.querySelector('#main').scrollTop = 600; });
  await page.locator('.tg-ev').nth(14).click();
  await expect(page.locator('.tg-photos')).toBeVisible();
  await page.evaluate(() => window.__tgBack());
  await expect(page.locator('#pageTitle')).toHaveText('Darvoza');
  await expect.poll(() => page.evaluate(() => document.querySelector('#main').scrollTop)).toBeGreaterThan(500);
});
