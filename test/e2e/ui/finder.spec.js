'use strict';
// The search box at the top of every page: a truck by its plate, with the mouse, the keyboard and a thumb.
const { uiTest: test, expect } = require('../support/fixtures');
const { FLEET } = require('../support/seed');

const box = (page) => page.locator('#finder input');
const found = (page) => page.locator('#findList .truck-row');

test('a plate, with or without spaces, opens that truck\'s page from anywhere', async ({ page, signIn }) => {
  await signIn('dispatcher', 'hisobot');
  for (const q of ['85450kba', '450 k']) {
    await box(page).fill(q);
    await expect(found(page)).toHaveCount(1);
    await expect(found(page).locator('.plate')).toHaveText('85 450 KBA');
  }
  await found(page).click();
  await expect(page).toHaveURL(new RegExp(`#/transport/${FLEET.fuel}`));
  await expect(box(page)).toHaveValue('');
  await expect(page.locator('#findList')).toBeHidden();
});

test('on the map the truck opens there', async ({ page, signIn }) => {
  await signIn('dispatcher', 'xarita');
  await box(page).fill('450 kba');
  await box(page).press('Enter');
  await expect(page).toHaveURL(new RegExp(`#/xarita\\?v=${FLEET.fuel}`));
  await expect(page.locator('#drawer h2')).toHaveText('85 450 KBA');
});

test('typed before the trucks have come: it waits for them, and an Enter pressed meanwhile is not lost', async ({ page, context, signIn, server }) => {
  let go;
  const held = new Promise((r) => { go = r; });
  await page.route(/\/api\/vehicles$/, async (r) => { await held; await r.continue(); });
  await signIn('dispatcher', 'xarita');
  await box(page).fill('450 k');
  await expect(page.locator('#findList')).toHaveText('Yuklanmoqda…');
  await box(page).press('Enter');
  go();
  await expect(page).toHaveURL(new RegExp(`#/xarita\\?v=${FLEET.fuel}`));
  await expect(page.locator('#drawer h2')).toHaveText('85 450 KBA');

  // Without Enter the list just fills in.
  const other = await context.newPage();
  let go2;
  const held2 = new Promise((r) => { go2 = r; });
  await other.route(/\/api\/vehicles$/, async (r) => { await held2; await r.continue(); });
  await other.goto(`${server.url}/#/transport`);
  await box(other).fill('450 k');
  await expect(other.locator('#findList')).toHaveText('Yuklanmoqda…');
  go2();
  await expect(found(other)).toHaveCount(1);
  await expect(other).toHaveURL(/#\/transport$/);
});

test('arrows choose, Escape clears, a plate nobody has says so', async ({ page, signIn }) => {
  await signIn('dispatcher', 'bugun');
  await box(page).fill('85');
  await expect(found(page).first()).toHaveAttribute('aria-selected', 'true');
  const second = await found(page).nth(1).getAttribute('href');
  await box(page).press('ArrowDown');
  await expect(found(page).nth(1)).toHaveAttribute('aria-selected', 'true');
  await box(page).press('Escape');
  await expect(page.locator('#findList')).toBeHidden();
  await box(page).fill('yoqbunday');
  await expect(page.locator('#findList .empty')).toBeVisible();
  await box(page).press('Enter'); // nothing to open
  await expect(page).toHaveURL(/#\/bugun/);
  await box(page).fill('85');
  await box(page).press('ArrowDown');
  await box(page).press('Enter');
  await expect(page).toHaveURL(new RegExp(`${second.replace('?', '\\?')}`));
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('the round button opens into a box as wide as the bar', async ({ page, signIn }) => {
    await signIn('dispatcher', 'bugun');
    await page.locator('#finder .search').click();
    await expect(box(page)).toBeFocused();
    expect((await page.locator('#finder .search').boundingBox()).width).toBeGreaterThan(340);
    await page.keyboard.type('450 kba');
    await found(page).first().click();
    await expect(page).toHaveURL(new RegExp(`#/transport/${FLEET.fuel}`));
  });
});
