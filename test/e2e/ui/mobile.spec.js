'use strict';
// Phone: can every task be reached and done, by touch?
const { uiTest: test, expect } = require('../support/fixtures');
const { FLEET } = require('../support/seed');

test('owner: the tab bar reaches the main sections', async ({ page, signIn }) => {
  await signIn('owner');
  await expect(page.locator('#tabbar')).toBeVisible();
  await expect(page.locator('.sidebar')).toBeHidden();
  await expect(page.locator('#tabbar a')).toHaveCount(5);
  for (const [path, title] of [['darvoza', 'Darvoza va hovli'], ['transport', 'Transport'], ['hisobot', 'Hisobotlar'], ['xarita', 'Jonli xarita']]) {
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
  await page.locator('#tabbar a[data-path=darvoza]').tap();
  await expect(page.locator('#pageTitle')).toHaveText('Darvoza va hovli');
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
