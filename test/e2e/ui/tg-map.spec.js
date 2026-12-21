'use strict';
// The mini app for a member of a map group (/xarita, src/telegram/mapgroups.js): no account, the live map alone.
const { uiTest, expect } = require('../support/fixtures');
const { TestServer, FakeTelegram } = require('../support/server');
const { initData, routeTelegram, TOKEN } = require('../support/telegram-webapp');
const { FLEET } = require('../support/seed');

const MEMBER = 812345;
const GROUP = -100900;

const test = uiTest.extend({
  tgApi: [async ({}, use) => {
    const f = await new FakeTelegram().start();
    let msg = 10;
    f.answer = (method, fields) => {
      if (method === 'getChatMember') return { ok: true, result: { status: fields.chat_id === String(GROUP) && fields.user_id === String(MEMBER) ? 'member' : 'left' } };
      if (method === 'sendMessage') return { ok: true, result: { message_id: msg++ } };
      return null;
    };
    await use(f);
    await f.stop();
  }, { scope: 'worker' }],
  server: [async ({ tgApi }, use, workerInfo) => {
    const s = new TestServer({ name: `tgmap${workerInfo.workerIndex}`, env: { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE: tgApi.url, ADMIN_IDS: '100', TELEGRAM_MINI_APP: '1' } })
      .seedFrom(process.env.E2E_TEMPLATE_DIR);
    await s.start();
    // The admin turns the map on in the group; the bot pins its button there.
    tgApi.say('/xarita', { user: 100, chat: GROUP, type: 'supergroup', title: 'Xarita' });
    await expect.poll(() => tgApi.sent('pinChatMessage').length, { timeout: 20_000 }).toBeGreaterThan(0);
    await use(s);
    await s.destroy();
  }, { scope: 'worker', timeout: 180_000 }],
});
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function open(page, context, server, id, startParam = 'm') {
  const data = initData({ id, startParam });
  await routeTelegram(context, { data, startParam });
  await page.goto(`${server.url}/tg/#tgWebAppData=${encodeURIComponent(data)}&tgWebAppVersion=8.0`);
}

test('the pinned button opens the t.me link to the map', async ({ tgApi }) => {
  const post = tgApi.sent('sendMessage').find((c) => c.fields.chat_id === String(GROUP));
  expect(JSON.parse(post.fields.reply_markup).inline_keyboard[0][0].url).toBe('https://t.me/tbb_test_bot?startapp=m');
});

test('a group member sees the live map, without tabs, alerts, figures or truck pages', async ({ page, context, server }) => {
  await open(page, context, server, MEMBER);
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#pageTitle')).toHaveText('Xarita');
  const markers = page.locator('.leaflet-marker-pane .vm');
  await expect(markers).toHaveCount(FLEET.total);
  await expect(page.locator('#tabbar')).toBeHidden();

  await page.fill('.tg-search input', '85 450');
  await expect(markers).toHaveCount(1); // the only one: its card opens by itself
  await expect(page.locator('.tg-sheet .plate')).toHaveText('85 450 KBA');
  await expect(page.locator('.tg-sheet .tg-nums')).toHaveCount(0);
  await expect(page.locator('.tg-sheet a', { hasText: 'Batafsil' })).toHaveCount(0);
  await expect(page.locator('.tg-sheet [data-nav]')).toBeVisible();
  // Today's track, as on the site's map: on, and off again.
  await page.locator('.tg-sheet [data-track]').click();
  await expect(page.locator('.tg-sheet [data-track]')).toContainText('Izni yashirish');
  await expect(page.locator('.tg-sheet')).toContainText(/Bugungi iz:|Bugun hali yurmagan/);
  await page.locator('.tg-sheet [data-track]').click();
  await expect(page.locator('.tg-sheet [data-track]')).toContainText('Bugungi iz');

  // The list: a bar under the map opens it over the map's lower half; a row shows that truck on the map.
  await page.locator('.tg-sheet [data-close]').click();
  await expect(page.locator('[data-drawer-toggle]')).toContainText('1 ta mashina');
  await page.fill('.tg-search input', '');
  await expect(page.locator('[data-drawer-toggle]')).toContainText(`${FLEET.total} ta mashina`);
  await page.locator('[data-drawer-toggle]').click();
  await expect(page.locator('.tg-drawer')).toHaveClass(/open/);
  await expect(page.locator('.tg-drawer-list .tg-veh')).toHaveCount(FLEET.total);
  await expect(page.locator('.tg-veh .tg-row-side')).toHaveCount(0);
  await page.locator('.tg-drawer-list .tg-veh', { hasText: '85 450 KBA' }).click();
  await expect(page.locator('.tg-drawer')).not.toHaveClass(/open/);
  await expect(page.locator('.tg-sheet .plate')).toHaveText('85 450 KBA');

  // Other screens can't be reached by address either.
  await page.evaluate(() => { location.hash = '#/darvoza'; });
  await expect(page.locator('#pageTitle')).toHaveText('Xarita');
});

test('someone not in the group gets the login form, not the map', async ({ page, context, server }) => {
  await open(page, context, server, MEMBER + 1);
  await expect(page.locator('#linkForm')).toBeVisible();
  await expect(page.locator('#app')).toBeHidden();
});

test('a group with /ilova: its members get the whole app without a login', async ({ page, context, server, tgApi }) => {
  tgApi.say('/ilova', { user: 100, chat: GROUP, type: 'supergroup', title: 'Hammasi' });
  await expect.poll(() => tgApi.sent('sendMessage').some((c) => /Ilovani ochish/.test(c.fields.reply_markup || '')), { timeout: 20_000 }).toBe(true);
  try {
    await open(page, context, server, MEMBER, '');
    await expect(page.locator('.tg-fleet')).toBeVisible();
    await expect(page.locator('#link')).toBeHidden();
    await expect(page.locator('#tabbar a')).toHaveCount(4);
    await page.locator('#tabbar a[data-path="darvoza"]').click();
    await expect(page.locator('.tg-ev').first()).toBeVisible();
    await page.locator('#tabbar a[data-path="hisobot"]').click();
    await expect(page.locator('.tg-tiles .tg-tile').first()).toBeVisible();
    await page.evaluate(() => window.__tgSettings());
    await expect(page.locator('[data-login]')).toBeVisible();
    await expect(page.locator('[data-unlink], [data-site]')).toHaveCount(0);
  } finally {
    const n = tgApi.sent('pinChatMessage').length;
    tgApi.say('/xarita', { user: 100, chat: GROUP, type: 'supergroup', title: 'Xarita' });
    await expect.poll(() => tgApi.sent('pinChatMessage').length, { timeout: 20_000 }).toBeGreaterThan(n);
  }
});

test('a member with a site account signs in from the map and gets the whole app', async ({ page, context, server }) => {
  await open(page, context, server, MEMBER, '');
  await expect(page.locator('#app')).toBeVisible();
  await page.locator('#userBtn').click();
  await page.locator('[data-login]').click();
  await page.fill('#linkForm [name=username]', 'dispatcher');
  await page.fill('#linkForm [name=password]', 'dispatcher123');
  await page.click('#linkForm button');
  await expect(page.locator('#tabbar')).toBeVisible(); // still on the map, now as the user
  await page.locator('#tabbar a[data-path="darvoza"]').click();
  await expect(page.locator('#pageTitle')).toHaveText('Darvoza');
});
