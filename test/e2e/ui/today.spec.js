'use strict';
// Bugun, the first page: the day at a glance, the same for the owner and a dispatcher.
const { uiTest: test, expect } = require('../support/fixtures');
const { uid, alert, FLEET } = require('../support/seed');
const { ACCOUNTS } = require('../support/server');

test('it is what opens after the login, for a dispatcher too, and it does not load the map', async ({ page, server }) => {
  const maps = [];
  page.on('request', (r) => { if (/maplibre|\/api\/(tiles|basemap)/.test(r.url())) maps.push(r.url()); });
  await page.goto(server.url);
  await page.fill('[name=username]', ACCOUNTS.dispatcher.username);
  await page.fill('[name=password]', ACCOUNTS.dispatcher.password);
  await page.click('#loginForm button');
  await expect(page.locator('#pageTitle')).toHaveText(/^Bugun, \d+-[a-z]+$/);
  await expect(page.locator('#nav a[aria-current=page]')).toHaveText('Bugun');
  await expect(page.locator('#tdTiles .tile:visible')).toHaveCount(5);
  expect(maps).toEqual([]);
});

test('the numbers agree: the fleet by status, and everyone is either in a yard or outside', async ({ page, signIn, owner }) => {
  await page.route('**/api/stream', (r) => r.abort()); // hold still while counting
  test.info().annotations.push({ type: 'allow-errors' });
  await signIn('dispatcher', 'bugun');
  await expect(page.locator('#tdTiles .tile:visible')).toHaveCount(5);
  const figures = (await page.locator('.figure b').allTextContents()).map(Number);
  expect(figures.length, 'those moving are the big number, not told twice').toBe(3);
  expect(figures.reduce((a, b) => a + b, Number(await page.locator('.hero-text b').textContent()))).toBe(FLEET.total);
  await expect(page.locator('#tdTiles .tile-sub')).toHaveText(['Hozir hovlida', 'Bugungi reys', 'Mashina ishladi', 'Yurgan masofa', /^Salt ishladi(, \d+%)?$/]);
  const inYards = String((await owner.get('/api/yard')).data.fleet);
  await expect(page.locator('#tdTiles .tile-value').first()).toHaveText(inYards);
  await expect(page.locator('#tdYardN'), 'the card and the tile say the same').toHaveText(inYards === '0' ? '' : inYards);
  const plates = [...await page.locator('#tdAway .plate').allTextContents(), ...await page.locator('.yard-truck[href*="/transport/"] .plate').allTextContents()]; // ours: not the visitors
  expect(new Set(plates).size, 'nobody twice').toBe(plates.length);
  expect(plates.length, 'a truck with no signal too: where it was last seen').toBe(FLEET.total);
});

test('a status opens those trucks; a truck opens its own page', async ({ page, signIn }) => {
  await signIn('dispatcher', 'bugun');
  await page.locator('.figure', { hasText: "Signal yo'q" }).click();
  await expect(page).toHaveURL(/#\/transport\?holat=offline/);
  await expect(page.locator('.tcard').first()).toBeVisible();
  await page.goBack();
  const row = page.locator('#tdAway .truck-row').first();
  const plate = await row.locator('.plate').textContent();
  await row.click();
  await expect(page).toHaveURL(/#\/transport\/\d+/);
  await expect(page.locator('#tpPlate')).toHaveText(plate);
});

test('an open alert is there with its own words, and one tap marks it seen', async ({ page, signIn, server, owner }) => {
  const title = `Yoqilg'i to'kildi: sinov ${uid()}`;
  const id = alert(server, { type: 'fuel_drain', severity: 'critical', title, body: '-40 L', t: Date.now() + 1000 });
  await signIn('dispatcher', 'bugun');
  const row = page.locator('.mini-alert', { hasText: title });
  await expect(row).toContainText('-40 L');
  await row.locator('[data-ack]').click();
  await expect(row).toHaveCount(0);
  expect((await owner.get('/api/alerts?state=open&limit=500')).data.some((a) => a.id === id)).toBe(false);
});

test('the trucks outside: as many as fit beside the yards, all of them on a press', async ({ page, signIn }) => {
  await page.route('**/api/stream', (r) => r.abort());
  test.info().annotations.push({ type: 'allow-errors' });
  await page.route(/\/api\/vehicles$/, async (r) => { // everyone on the road
    const res = await r.fetch();
    await r.fulfill({ response: res, json: (await res.json()).map((v) => ({ ...v, yard: null, inYard: false, status: 'moving', speed: 40 })) });
  });
  await signIn('dispatcher', 'bugun');
  const rows = page.locator('#tdAway .truck-row');
  const more = page.locator('#tdMore');
  await expect(page.locator('#tdYards .yard-truck').first()).toBeVisible(); // those in the yards leave the list when they are known
  await expect(more).toHaveText(/^Yana \d+ ta/);
  const all = Number(await page.locator('#tdAwayN').textContent());
  const shown = await rows.filter({ visible: true }).count();
  expect(shown).toBeGreaterThanOrEqual(4);
  await expect(more).toHaveText(`Yana ${all - shown} ta`);
  const bottoms = await page.locator('.today-where > .card').evaluateAll((cards) => cards.map((c) => Math.round(c.getBoundingClientRect().bottom)));
  expect(bottoms[0], 'both cards end on one line').toBe(bottoms[1]);
  await more.click();
  await expect(rows.filter({ visible: true })).toHaveCount(all);
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  await more.click();
  await expect(rows.filter({ visible: true })).toHaveCount(shown);
});

test('two trucks outside: side by side over the yards, no hole between them', async ({ page, signIn }) => {
  await page.route('**/api/stream', (r) => r.abort());
  test.info().annotations.push({ type: 'allow-errors' });
  let home = [];
  const vehicles = async (r) => {
    const res = await r.fetch(), all = await res.json();
    home = all.slice(2);
    await r.fulfill({ response: res, json: all.map((v, i) => ({ ...v, yard: null, inYard: i >= 2, status: i < 2 ? 'moving' : 'stopped', speed: i < 2 ? 17 : 0 })) });
  };
  await page.route(/\/api\/vehicles$/, vehicles);
  await page.route(/\/api\/yard$/, async (r) => {
    const res = await r.fetch(), yard = await res.json();
    await expect.poll(() => home.length).toBeGreaterThan(0);
    const list = home.map((v) => ({ vehicleId: v.id, label: v.label, type: v.type, fleet: true, since: Date.now() - 3600e3 }));
    await r.fulfill({ response: res, json: { ...yard, fleet: list.length, inside: [], gpsOnly: list, others: [] } });
  });
  await signIn('dispatcher', 'bugun');
  const rows = page.locator('#tdAway .truck-row');
  await expect(rows).toHaveCount(2);
  // All in one look, and again until the figures above have come: they push these cards down.
  const holes = () => page.evaluate(() => {
    const box = (e) => e.getBoundingClientRect();
    const [a, b] = [...document.querySelectorAll('#tdAway .truck-row')].map(box), [away, yards] = [...document.querySelectorAll('.today-where > .card')].map(box);
    return { sideBySide: a.top === b.top, endsUnderThem: away.bottom - a.bottom < 30, yardsBelow: yards.top > away.bottom };
  });
  await expect.poll(holes).toEqual({ sideBySide: true, endsUnderThem: true, yardsBelow: true });
  await page.unrouteAll({ behavior: 'ignoreErrors' }); // a reload of the figures may be under way
});

test('the big number opens the trucks that are moving; the idle hours open the report by idling', async ({ page, signIn }) => {
  await page.route('**/api/today', async (r) => { const res = await r.fetch(); await r.fulfill({ response: res, json: { ...await res.json(), idleHours: 23.4, idleShare: 53 } }); });
  await signIn('dispatcher', 'bugun');
  const idle = page.locator('#tdTiles .tile', { hasText: 'Salt ishladi' });
  await expect(idle.locator('.tile-sub')).toHaveText('Salt ishladi, 53%');
  await expect(idle.locator('.tile-value')).toHaveText('23soat');
  await idle.click();
  await expect(page.locator('#repTable th[data-k=idleShare]')).toHaveAttribute('aria-sort', 'descending');
  await page.goBack();
  await page.locator('.hero-text').click();
  await expect(page).toHaveURL(/#\/transport\?holat=moving/);
});

test('today against the usual by this hour, and where the reys went; a site opens its reys', async ({ page, signIn, server }) => {
  const site = (i, trips) => ({ placeId: 900 + i, name: `Obyekt ${i}`, trips });
  let sites = [site(1, 9), { placeId: null, name: null, trips: 4 }, site(2, 3), site(3, 2), site(4, 2), site(5, 1), site(6, 1), site(7, 1)], usualTrips = 15;
  await page.route('**/api/today', async (r) => { const res = await r.fetch(); await r.fulfill({ response: res, json: { ...await res.json(), usualTrips, sites } }); });
  await signIn('dispatcher', 'bugun');
  await expect(page.locator('#tdTiles .tile', { hasText: 'Bugungi reys' })).toContainText('odatda shu paytda 15');
  const cells = page.locator('#tdSites .site');
  await expect(cells).toHaveText(['Obyekt 19', 'Nomsiz joylar4', 'Obyekt 23', 'Obyekt 32', 'Obyekt 42', 'Yana 3 ta joy3']);
  await expect(cells.nth(0)).toHaveAttribute('href', '#/reyslar?place=901');
  await cells.nth(1).click();
  await expect(page).toHaveURL(/#\/reyslar\?nomsiz=1/);
  [sites, usualTrips] = [[], null]; // early morning
  await page.goBack();
  await expect(page.locator('#tdTiles .tile').first()).toBeVisible();
  await expect(page.locator('#tdSites')).toBeHidden();
  await expect(page.locator('#tdTiles .tile-note')).toHaveCount(0);
});

test('the driver is on the truck\'s card and on the map\'s; a truck without one has no empty line', async ({ page, signIn, server }) => {
  server.run("UPDATE vehicles SET driver = 'Valiyev Ali' WHERE id = ?", FLEET.fuel);
  try {
    await signIn('dispatcher', 'transport');
    await expect(page.locator(`.tcard[data-id="${FLEET.fuel}"] .tcard-driver`)).toHaveText('Valiyev Ali');
    await expect(page.locator(`.tcard[data-id="${FLEET.fuel2}"] .tcard-driver`)).toHaveCount(0);
    await page.goto(`${server.url}/#/xarita?v=${FLEET.fuel}`);
    await expect(page.locator('#drawer .tk-driver')).toHaveText('Valiyev Ali');
  } finally { server.run('UPDATE vehicles SET driver = NULL WHERE id = ?', FLEET.fuel); }
});

test('what needs someone now comes before newer alerts that can wait', async ({ page, signIn, server, owner }) => {
  await owner.post('/api/alerts/ack-all');
  const t = Date.now();
  alert(server, { type: 'fuel_drain', severity: 'critical', vehicleId: FLEET.fuel, t: t - 3600e3, title: 'Muhim', body: '-40 L' });
  for (const i of [1, 2, 3]) alert(server, { type: 'no_signal', vehicleId: FLEET.fuel2, t: t - i * 60e3, title: `Kutadi ${i}` });
  await signIn('dispatcher', 'bugun');
  await expect(page.locator('.mini-alert')).toHaveCount(3);
  const titles = await page.locator('.mini-alert b').allTextContents();
  expect(titles).toContain('Muhim');
  expect(titles.slice(titles.indexOf('Muhim') + 1), 'only what can wait comes after it').toEqual(['Kutadi 1', 'Kutadi 2'].slice(0, 2 - titles.indexOf('Muhim')));
  await owner.post('/api/alerts/ack-all');
});
