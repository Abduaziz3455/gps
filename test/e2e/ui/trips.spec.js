'use strict';
// The Reyslar page.
const fs = require('node:fs');
const { uiTest: test, expect } = require('../support/fixtures');
const { tripTruck } = require('../support/seed');

async function ready(owner, truck) {
  await owner.patch(`/api/gate-events/${truck.out}`, { hidden: false });
  await expect.poll(async () => (await owner.get(`/api/trips?from=${truck.day}&to=${truck.day}&vehicle=${truck.id}`)).data.trips[0]?.inEventId ?? null, { timeout: 30_000 }).toBe(truck.back);
}

test('a dispatcher reaches it from the menu, and sees the trip with where it went', async ({ page, signIn, owner, server }) => {
  const truck = tripTruck(server, { name: 'E2E Reys' });
  try {
    await ready(owner, truck);
    await signIn('dispatcher', 'hisobot');
    await page.locator('#nav a[data-path=reyslar]').click();
    await expect(page).toHaveURL(/#\/reyslar/);
    await expect(page.locator('#trRows')).toBeVisible();
    await page.goto(`${server.url}/#/reyslar?from=${truck.day}&to=${truck.day}&vehicle=${truck.id}`);
    const row = page.locator(`#trRows tr[data-state=done]`);
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('E2E Reys');
    await expect(row).toContainText('24.5');
    await expect(row).toContainText("5 Chinabad ko'chasi");
    await expect(row).not.toContainText(/zbekiston|[А-Яа-я]/);
    await expect(page.locator('#trCount')).toHaveText('1');
    await expect(page.locator('#trDest')).toContainText("5 Chinabad ko'chasi");
    await expect(page).toHaveURL(new RegExp(`vehicle=${truck.id}`));
  } finally { truck.done(); }
});

test('a row opens the details, photos of both passes and the stop; it leads to the map of that day', async ({ page, signIn, owner, server }) => {
  const truck = tripTruck(server);
  try {
    await ready(owner, truck);
    await signIn('owner', `reyslar?from=${truck.day}&to=${truck.day}&vehicle=${truck.id}`);
    await page.locator('#trRows tbody tr .cell-truck').first().click(); // not the middle of the row: "Nomlash" can be there
    const modal = page.locator('.modal');
    await expect(modal).toBeVisible();
    await expect(modal).toContainText('Chiqish kamerasi');
    await expect(modal).toContainText('Kirish kamerasi');
    await expect(modal.locator('#trStops')).toContainText('40 daq');
    await expect(modal.locator('.photos img')).toHaveCount(2);
    await modal.getByRole('link', { name: "Xaritada ko'rish" }).click();
    await expect(page).toHaveURL(new RegExp(`#/transport/${truck.id}\\?day=${truck.day}`));
    await expect(page.locator('.modal')).toHaveCount(0);
  } finally { truck.done(); }
});

test('filters: by truck, keeping the choice in the address; a keyboard opens a row too', async ({ page, signIn, owner, server }) => {
  const a = tripTruck(server, { name: 'E2E Bir' }), b = tripTruck(server, { name: 'E2E Ikki', t: a.t });
  try {
    await ready(owner, a);
    await ready(owner, b);
    await signIn('owner', `reyslar?from=${a.day}&to=${a.day}&all=1`);
    await expect(page.locator('#trRows')).toContainText('E2E Ikki');
    await page.locator('#trVehicle').selectOption(String(a.id));
    await expect(page.locator('#trRows')).not.toContainText('E2E Ikki');
    await expect(page.locator('#trRows')).toContainText('E2E Bir');
    await expect(page).toHaveURL(new RegExp(`vehicle=${a.id}`));
    await page.locator('#trRows tbody tr').first().focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.modal')).toBeVisible();
  } finally { a.done(); b.done(); }
});

test('CSV: the trips, with decimals as the other reports write them', async ({ page, signIn, owner, server }) => {
  const truck = tripTruck(server, { name: 'E2E CSV' });
  try {
    await ready(owner, truck);
    await signIn('owner', `reyslar?from=${truck.day}&to=${truck.day}&vehicle=${truck.id}`);
    await expect(page.locator('#trRows')).toBeVisible();
    const [dl] = await Promise.all([page.waitForEvent('download'), page.locator('#trCsv').click()]);
    expect(dl.suggestedFilename()).toBe(`reyslar_${truck.day}_${truck.day}.csv`);
    const text = fs.readFileSync(await dl.path(), 'utf8');
    expect(text).toContain('E2E CSV');
    expect(text).toContain('24,5');
    expect(text).toContain("5 Chinabad ko'chasi");
  } finally { truck.done(); }
});

test('a page left open updates by itself', async ({ page, signIn, owner, server }) => {
  const truck = tripTruck(server);
  try {
    await ready(owner, truck);
    await signIn('owner', `reyslar?from=${truck.day}&to=${truck.day}&vehicle=${truck.id}`);
    await expect(page.locator('#trRows [data-state=done]')).toHaveCount(1);
    await owner.patch(`/api/gate-events/${truck.back}`, { hidden: true });
    await expect(page.locator('#trRows [data-state=no_return], #trRows [data-state=open]')).toHaveCount(1, { timeout: 30_000 });
  } finally { truck.done(); }
});

test('nothing to show says so, and CSV refuses politely', async ({ page, signIn }) => {
  await signIn('owner', 'reyslar?from=2020-03-03&to=2020-03-03');
  await expect(page.locator('#trTable')).toContainText("reys yo'q");
  await page.locator('#trCsv').click();
  await expect(page.locator('.toast')).toContainText("Eksport uchun ma'lumot yo'q");
});

test('a reys to a place with no name: counted, shown alone from Bugun and the reports, named from its row by the owner', async ({ page, signIn, owner, server }) => {
  const truck = tripTruck(server, { name: 'E2E Nomsiz', address: null });
  const y = (await owner.get('/api/me')).data.yard;
  const near = tripTruck(server, { name: 'E2E Yonida', t: truck.t, km: 0.4, lat: y.lat, lng: y.lng, address: 'Yard street' });
  try {
    await ready(owner, truck);
    await signIn('owner', `reyslar?from=${truck.day}&to=${truck.day}&nomsiz=1`);
    const rows = page.locator('#trRows tbody tr');
    await expect(rows.filter({ hasText: 'E2E Nomsiz' })).toHaveCount(1);
    await expect(page.locator('#trNameless')).toHaveAttribute('aria-pressed', 'true');
    await expect(rows.filter({ hasText: 'E2E Yonida' })).toHaveCount(0);
    await expect(page.locator('#trDest'), 'a stop GoGPS gave no street for').toContainText("Manzil noma'lum");
    await expect(page.locator('.toast')).toHaveCount(0);
    await page.locator('#trNameless').click();
    await expect(page).not.toHaveURL(/nomsiz/);
    await expect(rows.filter({ hasText: 'E2E Yonida' }), 'stayed by the yard: no reys').toHaveCount(0);
    await page.locator('#trOther').click();
    await expect(rows.filter({ hasText: 'E2E Yonida' })).toContainText('Hovli yonida');
    await rows.filter({ hasText: 'E2E Nomsiz' }).getByRole('link', { name: 'Nomlash' }).click();
    await expect(page).toHaveURL(/#\/joylar\?lat=41\.4&lng=69\.4/);
    await expect(page.locator('.place-panel')).toBeVisible();
  } finally { truck.done(); near.done(); }
});

test('naming is the owner\'s: a dispatcher sees the street and no button', async ({ page, signIn, owner, server }) => {
  const truck = tripTruck(server);
  try {
    await ready(owner, truck);
    await signIn('dispatcher', `reyslar?from=${truck.day}&to=${truck.day}&vehicle=${truck.id}`);
    await expect(page.locator('#trRows')).toContainText("5 Chinabad ko'chasi");
    await expect(page.locator('.tr-name')).toHaveCount(0);
  } finally { truck.done(); }
});
