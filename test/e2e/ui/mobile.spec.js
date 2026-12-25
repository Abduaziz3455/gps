'use strict';
// Phone: can every task be reached and done, by touch?
const { uiTest: test, expect } = require('../support/fixtures');
const { FLEET } = require('../support/seed');

test('owner: the tab bar reaches the main sections', async ({ page, signIn }) => {
  await signIn('owner');
  await expect(page.locator('#tabbar')).toBeVisible();
  await expect(page.locator('.sidebar')).toBeHidden();
  await expect(page.locator('#tabbar a')).toHaveCount(5);
  for (const [path, title] of [['reyslar', 'Reyslar'], ['transport', 'Transport'], ['hisobot', 'Hisobotlar'], ['xarita', 'Jonli xarita']]) {
    await page.locator(`#tabbar a[data-path=${path}]`).tap();
    await expect(page.locator('#pageTitle')).toHaveText(title);
    await expect(page.locator(`#tabbar a[data-path=${path}]`)).toHaveAttribute('aria-current', 'page');
  }
});

test('owner: Settings is reachable through the user menu', async ({ page, signIn }) => {
  await signIn('owner');
  await page.locator('#userBtn').tap();
  await page.locator('#userDrop a[href="#/sozlamalar"]').tap();
  await expect(page.locator('#pageTitle')).toHaveText('Sozlamalar');
});

test('alerts: the bell opens them; the tabs of Hisobot fit and work by touch', async ({ page, signIn }) => {
  await signIn('owner');
  await page.locator('#bell').tap();
  await expect(page.locator('#pageTitle')).toHaveText('Ogohlantirishlar');
  await page.locator('#tabbar a[data-path=hisobot]').tap();
  const joylar = page.locator('#main .tabs a', { hasText: 'Joylar' });
  await expect(joylar).toBeVisible();
  await joylar.tap();
  await expect(page).toHaveURL(/#\/joylar/);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(overflow, 'the page does not scroll sideways').toBeLessThanOrEqual(0);
});

test('dispatcher: Settings is reachable through the user menu', async ({ page, signIn }) => {
  await signIn('dispatcher');
  await page.locator('#userBtn').tap();
  await page.locator('#userDrop a[href="#/sozlamalar"]').tap();
  await expect(page.locator('#pageTitle')).toHaveText('Sozlamalar');
});

test('log in and out by touch', async ({ page, server }) => {
  await page.goto(server.url);
  await page.locator('[name=username]').fill('dispatcher');
  await page.locator('[name=password]').fill('dispatcher123');
  await page.locator('#loginForm button').tap();
  await expect(page.locator('#app')).toBeVisible();
  await page.locator('#userBtn').tap();
  await page.locator('#logoutBtn').tap();
  await expect(page.locator('#loginForm')).toBeVisible();
});

test('map: tap a truck in the list; the card opens, closes, and its actions work', async ({ page, signIn }) => {
  await signIn('dispatcher');
  await page.locator(`.vrow[data-id="${FLEET.fuel}"]`).tap();
  await expect(page.locator('#drawer h2')).toHaveText('85 450 KBA');
  await page.locator('#dTrack').tap();
  await expect(page.locator('#dTrack')).toContainText('Izni yashirish');
  await page.locator('#dClose').tap();
  await expect(page.locator('#drawer')).toBeHidden();
});

test('Bugun on a phone, as in the mini app: the fleet, five numbers, and the bell for the alerts', async ({ page, signIn, server }) => {
  const { alert } = require('../support/seed');
  const id = alert(server);
  await signIn('dispatcher', 'bugun');
  await expect(page.locator('#tdTiles .tile:visible .tile-sub')).toHaveText(['Hozir hovlida', 'Bugungi reys', 'Mashina ishladi', 'Yurgan masofa', /^Salt ishladi(, \d+%)?$/]);
  for (const gone of ['.today-alerts', '.today-where']) await expect(page.locator(gone)).toBeHidden();
  await expect(page.locator('#bellCount')).toBeVisible();
  server.run('DELETE FROM alerts WHERE id = ?', id);
});

/** What the phone's map shows: trucks drawn and counted, names, and what covers a name. */
const readMap = (page) => page.evaluate(() => {
  const seen = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const box = (e) => { const r = e.getBoundingClientRect(); return { t: e.textContent.trim(), l: r.left, r: r.right, top: r.top, b: r.bottom }; };
  const hit = (a, b) => Math.min(a.r, b.r) - Math.max(a.l, b.l) > 1.5 && Math.min(a.b, b.b) - Math.max(a.top, b.top) > 1.5;
  const names = [...document.querySelectorAll('.spot-label')].filter(seen).map(box);
  const trucks = [...document.querySelectorAll('.vm')].filter(seen);
  const bodies = trucks.flatMap((e) => [...e.querySelectorAll('.vm-body, .vm-more')].filter(seen).map(box));
  const count = (sel) => [...document.querySelectorAll(sel)].filter(seen).reduce((n, e) => n + Number(e.textContent), 0);
  return {
    trucks: trucks.length + count('.vm-more') + count('.spot-n'),
    names: names.length,
    covered: names.flatMap((a, i) => [...names.slice(i + 1), ...bodies].filter((b) => hit(a, b)).map((b) => `${a.t} / ${b.t}`)),
  };
});
const zoomMap = async (page, dir) => { await page.evaluate((d) => document.querySelector(`.leaflet-control-zoom-${d}`).click(), dir); await page.waitForTimeout(500); };

test('map on a phone: every truck is there or counted, nothing covers a name, a tap on a count zooms in', async ({ page, signIn, owner }) => {
  await page.route('**/api/stream', (r) => r.abort()); // hold still while counting
  test.info().annotations.push({ type: 'allow-errors' });
  const { yard } = (await owner.get('/api/me')).data;
  const near = [];
  for (const [i, [a, b]] of [[0.006, 0], [0.012, 0], [0.009, 0.006], [-0.006, 0.004]].entries()) {
    near.push((await owner.post('/api/places', { name: `Yaqin joy ${i}`, lat: yard.lat + a, lng: yard.lng + b })).data.id);
  }
  try {
    await signIn('owner', 'xarita');
    await expect(page.locator('.leaflet-marker-pane .vm')).toHaveCount(FLEET.total);
    await page.waitForTimeout(600);
    const read = () => readMap(page);
    const zoom = (dir) => zoomMap(page, dir);
    await zoom('out');
    const names = [];
    for (let i = 0; i < 6; i++) {
      await expect.poll(async () => (await read()).covered, { message: `zoom step ${i}` }).toEqual([]); // once the zoom has ended
      const r = await read();
      expect(r.trucks, `zoom step ${i}: every truck`).toBe(FLEET.total);
      names.push(r.names);
      await zoom('in');
    }
    expect(Math.max(...names), 'names come as the map is zoomed in').toBeGreaterThan(names[0]);
    // Back to all of them; the yard's count comes apart when it is tapped.
    await page.locator('#fitBtn').tap();
    await page.waitForTimeout(600);
    const open = page.locator('.spot.is-open .spot-label').first();
    if (await open.count()) {
      const scale = () => page.evaluate(() => Math.max(...[...document.querySelectorAll('path.yard-area')].map((e) => e.getBoundingClientRect().width)));
      const before = await scale();
      await open.tap();
      await expect.poll(scale).toBeGreaterThan(before);
      await expect(page.locator('#drawer')).toBeHidden();
    }
  } finally { for (const id of near) await owner.del(`/api/places/${id}`); }
});

// Trucks packed around the yard on every side: the fixed places near the yard's mark are all taken.
for (const [what, spread, status] of [['on the roads close by', 0.012, 'moving'], ['further out', 0.03, 'moving'], ['standing around it', 0.02, 'stopped']]) {
  test(`map on a phone: the yard's name finds room among trucks ${what}`, async ({ page, signIn, owner }) => {
    await page.route('**/api/stream', (r) => r.abort());
    test.info().annotations.push({ type: 'allow-errors' });
    const { yard } = (await owner.get('/api/me')).data;
    await page.route('**/api/vehicles', async (route) => {
      const res = await route.fetch();
      const list = await res.json();
      // A sunflower: evenly spread over a disc, the middle (the yard itself) left out.
      const at = (i) => { const r = spread * Math.sqrt((i + 3) / (list.length + 3)), a = i * 2.39996; return { lat: yard.lat + r * Math.sin(a), lng: yard.lng + r * Math.cos(a) * 1.33 }; };
      await route.fulfill({ response: res, json: list.map((v, i) => ({ ...v, status, ...at(i) })) });
    });
    await signIn('owner', 'xarita');
    await expect(page.locator('.leaflet-marker-pane .vm')).toHaveCount(FLEET.total);
    await page.waitForTimeout(600);
    for (let i = 0; i < 3; i++) await zoomMap(page, 'out');
    for (let i = 0; i < 7; i++) {
      await expect.poll(async () => (await readMap(page)).covered, { message: `zoom step ${i}` }).toEqual([]);
      expect((await readMap(page)).trucks, `zoom step ${i}: every truck`).toBe(FLEET.total);
      await expect(page.locator('.spot.is-yard:not(.no-name) .spot-label').first(), `zoom step ${i}: the yard is named`).toBeInViewport();
      await zoomMap(page, 'in');
    }
  });
}

for (const [what, hash, prepare] of [
  ['a status filter', 'xarita', async (page) => { await page.locator('.fchip[data-f=offline]').tap(); }],
  ['an empty alerts list', 'ogohlantirish', async (page) => { await expect(page.locator('#alList .al-empty')).toBeVisible(); }],
  ['the settings account tab', 'sozlamalar?tab=hisob', async (page) => { await expect(page.locator('#pwForm')).toBeVisible(); }],
]) {
  test(`the tab bar stays a bar at the bottom: ${what}`, async ({ page, signIn, owner }) => {
    await owner.post('/api/alerts/ack-all');
    await signIn('dispatcher', hash);
    await prepare(page);
    await page.waitForTimeout(300);
    const m = await page.evaluate(() => { const t = document.querySelector('#tabbar').getBoundingClientRect(); return { height: Math.round(t.height), gapBelow: Math.round(innerHeight - t.bottom) }; });
    expect(m.height, 'tab bar height').toBeLessThan(90);
    expect(m.gapBelow).toBeLessThanOrEqual(1);
  });
}

test('map: the card leaves the tab bar usable', async ({ page, signIn }) => {
  await signIn('dispatcher', `xarita?v=${FLEET.fuel}`);
  await expect(page.locator('#drawer h2')).toBeVisible();
  await page.locator('#tabbar a[data-path=reyslar]').tap();
  await expect(page.locator('#pageTitle')).toHaveText('Reyslar');
});

test('gate: tap an event; the detail opens and closes', async ({ page, signIn, server }) => {
  const { gateEvent } = require('../support/seed');
  const id = gateEvent(server, { t: Date.now() - 1000, plate: '01A123BC', status: 'outside' });
  await signIn('dispatcher', 'darvoza');
  await page.locator(`#feed .pass[data-id="${id}"]`).tap();
  await expect(page.locator('.modal')).toBeVisible();
  await expect(page.locator('#evSave')).toBeInViewport();
  await page.locator('.modal-foot [data-close]').tap();
  await expect(page.locator('.modal')).toHaveCount(0);
  server.run('DELETE FROM gate_events WHERE id = ?', id);
});

test('alerts: acknowledge by touch', async ({ page, signIn, server, owner }) => {
  const { alert } = require('../support/seed');
  await owner.post('/api/alerts/ack-all');
  const id = alert(server);
  await signIn('dispatcher', 'ogohlantirish');
  await page.locator(`#alList [data-id="${id}"] [data-ack]`).tap();
  await expect(page.locator(`#alList [data-id="${id}"]`)).toHaveCount(0);
});

test('report: a truck a line, sorted by what is chosen above them; nothing to scroll sideways; CSV works', async ({ page, signIn }) => {
  await signIn('dispatcher', 'hisobot');
  await expect(page.locator('#repTable table')).toBeVisible();
  await expect(page.locator('#repTable thead')).toBeHidden();
  await page.locator('.rp-sort select').selectOption('maxSpeed');
  await expect(page.locator('#repTable tbody tr').first().locator('.m-only')).toContainText('Max km/s');
  expect(await page.evaluate(() => { const w = document.querySelector('#repTable .table-wrap'); return w.scrollWidth - w.clientWidth; })).toBeLessThanOrEqual(1);
  const [dl] = await Promise.all([page.waitForEvent('download'), page.locator('#repCsv').tap()]);
  expect(dl.suggestedFilename()).toMatch(/^hisobot_.*\.csv$/);
});

test('a toast can be read and dismissed above the tab bar', async ({ page, signIn }) => {
  await signIn('dispatcher', 'darvoza?event=99999999');
  const t = page.locator('.toast.bad');
  await expect(t).toBeVisible();
  await t.locator('button').tap();
  await expect(t).toHaveCount(0);
});
