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
  expect(figures.reduce((a, b) => a + b, 0)).toBe(FLEET.total);
  await expect(page.locator('.hero-text b')).toHaveText(String(figures[0]));
  await expect(page.locator('#tdTiles .tile-sub')).toHaveText(['Hozir hovlida', 'Bugungi reys', 'Mashina ishladi', 'Yurgan masofa', /^Yoqilg'i(, \d+ ta mashina| sarfi)$/]);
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
