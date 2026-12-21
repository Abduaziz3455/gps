'use strict';
// The drawn map (public/js/basemap.js) with a small map file of the streets around the yard. Every other spec runs without
// a map file, so on OpenStreetMap's pictures.
const path = require('node:path');
const { uiTest, expect } = require('../support/fixtures');
const { TestServer, FakeTelegram, ACCOUNTS } = require('../support/server');
const { initData, routeTelegram, TOKEN } = require('../support/telegram-webapp');

const test = uiTest.extend({
  tgApi: [async ({}, use) => { const f = await new FakeTelegram().start(); await use(f); await f.stop(); }, { scope: 'worker' }],
  server: [async ({ tgApi }, use, workerInfo) => {
    const s = new TestServer({ name: `map${workerInfo.workerIndex}`, env: {
      BASEMAP_FILE: path.resolve(__dirname, '../../fixtures/yard.pmtiles'), TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE: tgApi.url, ADMIN_IDS: '100',
    } }).seedFrom(process.env.E2E_TEMPLATE_DIR);
    await s.start();
    await use(s);
    await s.destroy();
  }, { scope: 'worker', timeout: 180_000 }],
});
// A headless browser draws in software unless told to use the graphics chip, and the page then keeps to the pictures.
test.use({ launchOptions: { args: ['--ignore-gpu-blocklist', '--enable-gpu', ...(process.platform === 'darwin' ? ['--use-angle=metal'] : [])] } });

const drawn = (page) => page.locator('.leaflet-tile-pane canvas.maplibregl-canvas');
const pictures = (page) => page.locator('.leaflet-tile-pane img.leaflet-tile');

test.beforeEach(async ({ page, server }) => {
  await page.goto(server.url);
  const gpu = await page.evaluate(() => !!document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: true }));
  test.skip(!gpu, 'no graphics chip on this machine');
});

const login = async (page, server) => {
  const r = await page.context().request.post(`${server.url}/api/auth/login`, { data: { username: ACCOUNTS.dispatcher.username, password: ACCOUNTS.dispatcher.password }, headers: { origin: server.url } });
  expect(r.status()).toBe(200);
};

test('the live map is drawn from our own file: no pictures asked for, trucks on it, dark with the theme', async ({ page, server }) => {
  const asked = { data: 0, pictures: 0, failed: [] };
  page.on('response', (r) => {
    const p = new URL(r.url()).pathname;
    if (p.startsWith('/api/basemap/')) asked.data++;
    if (p.startsWith('/api/tiles/')) asked.pictures++;
    if (r.status() >= 400) asked.failed.push(`${r.status()} ${p}`);
  });
  await login(page, server);
  await page.goto(`${server.url}/#/xarita`);
  await page.reload();
  await expect(drawn(page)).toBeVisible();
  await expect(page.locator('.leaflet-marker-pane .vm').first()).toBeVisible();
  await expect.poll(() => asked.data).toBeGreaterThan(0);
  await expect(pictures(page)).toHaveCount(0);
  await expect(page.locator('.leaflet-control-attribution')).toContainText('OpenStreetMap');
  await page.locator('#yardBtn').click();
  await expect(page.locator('#map')).toHaveClass(/map-near/);

  const ground = () => page.locator('#map').evaluate((n) => n.style.background);
  const light = await ground();
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await page.locator('#userBtn').click();
  await page.locator('#themeBtn').click();
  await expect.poll(ground).not.toBe(light);
  await expect(drawn(page)).toBeVisible();
  await expect(page.locator('#map')).not.toHaveClass(/map-dark/); // that filter is for the pictures
  expect(asked.pictures).toBe(0);
  expect(asked.failed).toEqual([]);
});

test("MapLibre doesn't load: OpenStreetMap's pictures instead", async ({ page, server }) => {
  test.info().annotations.push({ type: 'allow-errors' });
  await page.route('**/vendor/maplibre/**', (r) => r.abort());
  await login(page, server);
  await page.goto(`${server.url}/#/xarita`);
  await page.reload();
  await expect(pictures(page).first()).toBeVisible();
  await expect(drawn(page)).toHaveCount(0);
  await expect(page.locator('.leaflet-marker-pane .vm').first()).toBeVisible();
});

test('leaving and coming back many times leaves one map, still drawn', async ({ page, server }) => {
  await login(page, server);
  await page.goto(`${server.url}/#/xarita`);
  await page.reload();
  await expect(drawn(page)).toBeVisible();
  for (let i = 0; i < 20; i++) { // browsers allow about 16 drawing contexts at once
    await page.evaluate(() => { location.hash = '#/transport'; });
    await expect(page.locator('#map')).toHaveCount(0);
    await page.evaluate(() => { location.hash = '#/xarita'; });
    await expect(drawn(page)).toHaveCount(1);
  }
  expect(await drawn(page).evaluate((c) => c.getContext('webgl2').isContextLost())).toBe(false);
});

test.describe('mini app', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('the map is drawn there too, from addresses that never change', async ({ page, context, server }) => {
    const files = [];
    page.on('response', (r) => { if (/maplibre/.test(r.url())) files.push([new URL(r.url()).pathname, r.status(), r.headers()['cache-control']]); });
    await routeTelegram(context, { data: initData({ id: 810001 }) });
    await page.goto(`${server.url}/tg/`);
    await page.fill('#linkForm [name=username]', ACCOUNTS.dispatcher.username);
    await page.fill('#linkForm [name=password]', ACCOUNTS.dispatcher.password);
    await page.click('#linkForm button');
    await expect(page.locator('#app')).toBeVisible();
    await page.evaluate(() => { location.hash = '#/xarita'; });
    await expect(drawn(page)).toBeVisible();
    await expect(pictures(page)).toHaveCount(0);
    expect(files.length).toBeGreaterThan(0);
    for (const [p, status, cache] of files) {
      expect(p).toMatch(/^\/tg\/v\/[0-9a-f]+\/vendor\/maplibre/);
      expect(status, p).toBe(200);
      expect(cache, p).toContain('immutable');
    }
  });
});
