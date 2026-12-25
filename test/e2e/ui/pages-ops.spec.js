'use strict';
// The pages dispatchers live in: map, gate, alerts, vehicle.
const { uiTest: test, expect } = require('../support/fixtures');
const { uid, alert, gateEvent, reys, tripTruck, FLEET, tashkentDay, addDays, dayStart } = require('../support/seed');

const today = () => tashkentDay();

test.describe('live map', () => {
  const ready = async (page) => { await expect(page.locator('.vrow').first()).toBeVisible(); };

  test('every vehicle is listed; status chips add up; markers on the map', async ({ page, signIn }) => {
    await signIn('dispatcher');
    await ready(page);
    await expect(page.locator('.vrow')).toHaveCount(FLEET.total);
    const counts = (await page.locator('.fchip b').allTextContents()).map(Number);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(FLEET.total);
    await expect(page.locator('.leaflet-marker-pane .vm')).toHaveCount(FLEET.total);
    await expect(page.locator('.leaflet-tile-pane img').first()).toBeVisible();
  });

  test('map tiles come from our own server, so no browser setting can get them blocked', async ({ page, signIn, server }) => {
    const tile = page.waitForRequest(/\/api\/tiles\/\d+\/\d+\/\d+$/);
    await signIn('dispatcher');
    expect(new URL((await tile).url()).origin).toBe(server.url);
    // Anything else outside would fail the test: see externalRequests in support/fixtures.js
  });

  test('the yard is drawn and labelled', async ({ page, signIn, server }) => {
    await signIn('owner');
    await expect(page.locator('.yard-label', { hasText: 'TBB hovli' })).toHaveCount(1);
    await expect(page.locator('.leaflet-overlay-pane path.yard-area')).toHaveCount(1);
    void server;
  });

  test('a pressed truck shows its whole way and where it comes from; no lines before, none for one parked for days', async ({ page, signIn }) => {
    let ids = [];
    await page.route(/\/api\/stream/, (r) => r.abort()); // the positions stay as set here
    await page.route(/\/api\/vehicles$/, async (r) => {
      const list = await (await r.fetch()).json();
      ids = list.slice(0, 2).map((v) => v.id);
      list.forEach((v, i) => Object.assign(v, { lat: 41.3, lng: 69.3 + i / 1000, status: i ? 'stopped' : 'moving', recordTime: Date.now() }));
      await r.fulfill({ json: list });
    });
    await page.route(/\/api\/vehicles\/\d+\/way$/, (r) => {
      const at = (min, lng) => [Date.now() - min * 60e3, 41.3, lng];
      const mine = r.request().url().endsWith(`/${ids[0]}/way`);
      return r.fulfill({ json: mine ? { from: { t: at(40)[0], lat: 41.3, lng: 69.1, name: 'Karyer' }, points: [at(41, 69.1), at(40, 69.11), at(30, 69.2), at(1, 69.297)] } : { from: null, points: [] } });
    });
    test.info().annotations.push({ type: 'allow-errors' });
    await signIn('dispatcher');
    await ready(page);
    const line = page.locator('.leaflet-trails-pane path.trail');
    const press = (i) => page.locator(`.vrow[data-id="${ids[i]}"]`).click();
    await expect(page.locator('.vrow')).toHaveCount(FLEET.total);
    await expect(line, 'nothing pressed yet').toHaveCount(0);
    await press(1);
    await expect(page.locator('#drawer')).toBeVisible();
    await expect(line, 'parked for days').toHaveCount(0);
    await expect(page.locator('.tk-from')).toHaveCount(0);
    await press(0);
    await expect(line).toHaveCount(1);
    await expect(page.locator('.tk-from')).toHaveText(/Karyer'dan .*\d\d:\d\d da chiqqan/);
    await expect(page.locator('.leaflet-trails-pane path.trail-gap'), 'dotted where its signal was lost').toHaveCount(1);
    await expect.poll(async () => { // 17 km away: the map moved so that the start can be seen, beside the list and the card
      const [ring, map, side] = await Promise.all(['.way-from', '#map', '.live-side'].map((s) => page.locator(s).boundingBox()));
      return !!ring && ring.x > side.x + side.width && ring.x < map.x + map.width && ring.y > map.y && ring.y < map.y + map.height;
    }).toBe(true);
    await page.click('.fchip[data-f=stopped]');
    await expect(line, 'gone with its truck').toHaveCount(0);
    await page.click('.fchip[data-f=stopped]');
    await expect(line).toHaveCount(1);
    await page.click('#dClose');
    await expect(line, 'gone with the card').toHaveCount(0);
    await expect(page.locator('.way-from')).toHaveCount(0);
  });

  test('status filter: list and markers follow; click again clears', async ({ page, signIn }) => {
    await signIn('dispatcher');
    await ready(page);
    const chip = page.locator('.fchip[data-f=offline]');
    const n = Number(await chip.locator('b').textContent());
    expect(n, 'the two silent trackers').toBeGreaterThanOrEqual(2);
    await chip.click();
    await expect(chip).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.vrow')).toHaveCount(n);
    await expect(page.locator('.leaflet-marker-pane .vm')).toHaveCount(n);
    await expect(page.locator('.vrow .status.offline')).toHaveCount(n);
    await chip.click();
    await expect(page.locator('.vrow')).toHaveCount(FLEET.total);
  });

  test('the filter survives leaving the page, and a reload', async ({ page, signIn }) => {
    await signIn('dispatcher');
    await ready(page);
    await page.click('.fchip[data-f=offline]');
    await page.click('#nav a[data-path=hisobot]');
    await page.click('#nav a[data-path=xarita]');
    await expect(page.locator('.fchip[data-f=offline]')).toHaveAttribute('aria-pressed', 'true');
    await page.reload();
    await expect(page.locator('.fchip[data-f=offline]')).toHaveAttribute('aria-pressed', 'true');
  });

  test('the map keeps its size when a filter shortens the list', async ({ page, signIn }) => {
    await signIn('dispatcher');
    await ready(page);
    const height = () => page.locator('#main').evaluate((e) => Math.round(e.getBoundingClientRect().height));
    const full = await height();
    await page.click('.fchip[data-f=offline]');
    await page.waitForTimeout(300);
    expect(await height(), 'the page must not collapse to the height of its content').toBe(full);
  });

  test('the list and the card lie on the map; the chosen truck is in the part left free', async ({ page, signIn }) => {
    await signIn('dispatcher', `xarita?v=${FLEET.fuel}`);
    await expect(page.locator('#drawer h2')).toBeVisible();
    await page.waitForTimeout(900); // the map moves there
    const box = (sel) => page.locator(sel).first().boundingBox();
    const map = await box('#map'), list = await box('.live-side'), card = await box('#drawer'), truck = await box('.leaflet-marker-pane .vm.selected');
    expect(list.x, 'over the map, not beside it').toBeGreaterThanOrEqual(map.x);
    expect(list.x + list.width).toBeLessThan(map.x + map.width);
    expect(truck.x, 'not under the list').toBeGreaterThan(list.x + list.width);
    const under = truck.x + truck.width > card.x && truck.x < card.x + card.width && truck.y + truck.height > card.y && truck.y < card.y + card.height;
    expect(under, 'not under the card').toBe(false);
  });

  test('two groups, those at work and those in the yards; in each the moving first, silent trackers last', async ({ page, signIn }) => {
    await signIn('dispatcher');
    await ready(page);
    const order = ['moving', 'idle', 'stopped', 'offline'];
    const groups = await page.locator('#vlist [role=group]').evaluateAll((els) => els.map((g) => ({ name: g.querySelector('h3').textContent, n: Number(g.querySelector('.count').textContent),
      rows: [...g.querySelectorAll('.vrow')].map((r) => ['moving', 'idle', 'stopped', 'offline'].find((c) => r.classList.contains(c))) })));
    expect(groups.length).toBeGreaterThan(0);
    expect(groups.reduce((a, g) => a + g.rows.length, 0)).toBe(FLEET.total);
    for (const g of groups) {
      expect(g.rows, g.name).toHaveLength(g.n);
      const ranks = g.rows.map((r) => order.indexOf(r));
      expect(ranks, g.name).toEqual([...ranks].sort((a, b) => a - b));
    }
  });

  test('clicking a row opens the card; the URL can be shared; the card closes', async ({ page, signIn }) => {
    await signIn('dispatcher');
    await ready(page);
    const row = page.locator(`.vrow[data-id="${FLEET.fuel}"]`);
    await row.click();
    await expect(page.locator('#drawer h2')).toHaveText('85 450 KBA');
    await expect(page).toHaveURL(new RegExp(`#/xarita\\?v=${FLEET.fuel}`));
    await expect(row).toHaveAttribute('aria-selected', 'true');
    await page.click('#dClose');
    await expect(page.locator('#drawer')).toBeHidden();
    await expect(page).toHaveURL(/#\/xarita$/);
  });

  /** An hour ago, or just after midnight when the day is younger than that. */
  const earlierToday = () => Math.max(dayStart(tashkentDay()) + 60e3, Date.now() - 3600e3);

  test("an open card's reys today go up when a visit is counted, without reloading the page; a gate pass is no reys", async ({ page, signIn, server, owner }) => {
    // Reys are GPS visits to named places. The silent tracker has none in the simulator, so only this test's count for it.
    const id = gateEvent(server, { direction: 'out', plate: '10999ZZA', vehicleId: null, status: 'outside' });
    const trips = page.locator('#drawer .tk-nums span', { hasText: 'reys' }).locator('b');
    let visit = null;
    try {
      await signIn('dispatcher', `xarita?v=${FLEET.dead}`);
      await expect(page.locator('#drawer h2')).toBeVisible();
      const before = Number(await trips.textContent());
      // A dispatcher says whose pass it was: the day's totals are worked out again, and the card stays as it was.
      const reload = page.waitForResponse((r) => r.url().endsWith('/api/vehicles') && r.ok(), { timeout: 15_000 });
      await owner.patch(`/api/gate-events/${id}`, { vehicleId: FLEET.dead });
      await reload;
      await expect(trips).toHaveText(String(before));
      // A visit to a named place, then the day's totals worked out again: the open card follows.
      visit = reys(server, FLEET.dead, earlierToday());
      await owner.post('/api/analytics/recompute', {});
      await expect(trips).toHaveText(String(before + 1), { timeout: 15_000 });
      visit.done();
      visit = null;
      await owner.post('/api/analytics/recompute', {});
      await expect(trips).toHaveText(String(before), { timeout: 15_000 });
    } finally {
      visit?.done();
      server.run('DELETE FROM gate_events WHERE id = ?', id);
    }
  });

  test("a reys counted while the live stream was down is on the card once it's back", async ({ page, signIn, server, owner }) => {
    let visit = null;
    const trips = page.locator('#drawer .tk-nums span', { hasText: 'reys' }).locator('b');
    // Chromium keeps a stream to localhost open even "offline": keep the page's streams within reach to cut one.
    await page.addInitScript(() => {
      const Original = window.EventSource;
      window.__streams = [];
      window.EventSource = class extends Original { constructor(...a) { super(...a); window.__streams.push(this); } };
    });
    try {
      await signIn('dispatcher', `xarita?v=${FLEET.dead}`);
      await expect(page.locator('#drawer h2')).toBeVisible();
      const before = Number(await trips.textContent());
      // The connection drops, as it does when a phone sleeps, and can't come back for now.
      await page.route('**/api/stream', (r) => r.abort());
      await page.evaluate(() => { const es = window.__streams.at(-1); es.close(); es.onerror(); });
      visit = reys(server, FLEET.dead, earlierToday());
      await owner.post('/api/analytics/recompute', {});
      await page.waitForTimeout(2000); // the totals were told, and the page can't hear it
      await expect(trips).toHaveText(String(before));
      // Back: the list comes again at once. (Any later change would bring it too, so wait for it right after the stream.)
      const back = page.waitForResponse((r) => r.url().endsWith('/api/stream') && r.ok(), { timeout: 40_000 });
      await page.unroute('**/api/stream');
      await back;
      await expect(trips).toHaveText(String(before + 1), { timeout: 3000 });
      visit.done();
      visit = null;
      await owner.post('/api/analytics/recompute', {});
      await expect(trips).toHaveText(String(before), { timeout: 15_000 });
    } finally {
      visit?.done();
    }
  });

  test('a direct link opens the card', async ({ page, signIn }) => {
    await signIn('dispatcher', `xarita?v=${FLEET.fuel}`);
    await expect(page.locator('#drawer h2')).toHaveText('85 450 KBA');
  });

  test('a direct link to an unknown vehicle: map, no card, no error', async ({ page, signIn }) => {
    await signIn('dispatcher', 'xarita?v=999999');
    await ready(page);
    await expect(page.locator('#drawer')).toBeHidden();
  });

  test('clicking a marker opens its card', async ({ page, signIn }) => {
    await signIn('dispatcher');
    await ready(page);
    await page.click('.fchip[data-f=offline]');
    await page.click('#fitBtn');
    await page.waitForTimeout(600);
    await page.locator('.leaflet-marker-pane .vm').first().click({ force: true });
    await expect(page.locator('#drawer')).toBeVisible();
    await expect(page.locator('#drawer h2')).not.toBeEmpty();
  });

  test('card: follow, today\'s track, link to the truck\'s page', async ({ page, signIn }) => {
    await signIn('dispatcher', `xarita?v=${FLEET.fuel}`);
    await page.click('#dFollow');
    await expect(page.locator('#dFollow')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#dFollow')).toContainText('Kuzatilmoqda');
    await page.click('#dTrack');
    await expect(page.locator('#dTrack')).toContainText('Izni yashirish');
    await expect(page.locator('#trackInfo')).not.toBeEmpty();
    const paths = await page.locator('.leaflet-overlay-pane path').count();
    await page.click('#dTrack');
    await expect(page.locator('#dTrack')).toContainText('Bugungi iz');
    await expect(page.locator('.leaflet-overlay-pane path')).toHaveCount(paths - 1);
    await page.locator('#drawer a.btn-primary').click();
    await expect(page).toHaveURL(new RegExp(`#/transport/${FLEET.fuel}`));
  });

  test('card: a silent tracker reads "no signal", with how long ago', async ({ page, signIn }) => {
    await signIn('dispatcher', `xarita?v=${FLEET.dead}`);
    await expect(page.locator('#drawer')).toContainText("Signal yo'q");
    await expect(page.locator('#drawer .status')).toContainText('kun');
    await expect(page.locator('#drawer')).toContainText('Oxirgi signal:');
  });

  test('the track of the first vehicle goes away when another is selected', async ({ page, signIn }) => {
    await signIn('dispatcher', `xarita?v=${FLEET.fuel}`);
    await page.click('#dTrack');
    await expect(page.locator('#dTrack')).toContainText('Izni yashirish');
    await page.locator('.vrow', { hasText: '85 159 YAA' }).click();
    await expect(page.locator('#drawer h2')).toHaveText('85 159 YAA');
    await expect(page.locator('#dTrack')).toContainText('Bugungi iz');
  });

  test('Hammasi and Hovli move the map', async ({ page, signIn }) => {
    await signIn('dispatcher');
    await ready(page);
    // What is seen, not where the map keeps its layers: a jump over several zooms puts those back at 0.
    const seen = () => page.evaluate(() => {
      const map = document.querySelector('#map').getBoundingClientRect(), yard = document.querySelector('#map path.yard-area').getBoundingClientRect();
      const inside = (e) => { const r = e.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2; return x > map.left && x < map.right && y > map.top && y < map.bottom; };
      return { yard: yard.width, yardInView: yard.left < map.right && yard.right > map.left && yard.top < map.bottom && yard.bottom > map.top, trucks: [...document.querySelectorAll('.leaflet-marker-pane .vm')].filter(inside).length };
    });
    const before = await seen();
    await page.click('#yardBtn');
    await expect.poll(async () => { const s = await seen(); return s.yardInView && s.yard > before.yard * 4; }, 'close up on the yard').toBe(true);
    await page.click('#fitBtn');
    await expect.poll(async () => (await seen()).trucks, 'every truck in view').toBe(FLEET.total);
  });

  test('live: a position update reaches the page without a reload', async ({ page, signIn }) => {
    await signIn('dispatcher');
    await ready(page);
    const stamp = async () => page.evaluate(async () => { const { state } = await import(new URL('api.js', document.querySelector('script[type=module]').src).href); return Math.max(...[...state.vehicles.values()].map((v) => v.recordTime || 0)); });
    const t0 = await stamp();
    await expect.poll(stamp, { timeout: 30_000 }).toBeGreaterThan(t0);
  });

  test('a renamed vehicle updates on an open page', async ({ page, signIn, owner }) => {
    await signIn('dispatcher');
    await ready(page);
    const name = `Yangi ${uid()}`;
    await owner.patch(`/api/vehicles/${FLEET.parked}`, { display: name });
    try {
      await expect(page.locator('.vrow .vname', { hasText: name })).toHaveCount(1, { timeout: 15_000 });
    } finally { await owner.patch(`/api/vehicles/${FLEET.parked}`, { display: '' }); }
  });
});

test.describe('gate', () => {
  const DAY = '2020-06-15';
  const T0 = dayStart(DAY) + 9 * 3600e3;
  const clear = (server) => server.run('DELETE FROM gate_events WHERE t >= ? AND t < ?', dayStart(DAY), dayStart(DAY) + 86400e3);
  const pick = async (page, day) => { await page.fill('#gDay', day); await page.dispatchEvent('#gDay', 'change'); };
  const seedDay = (server) => {
    clear(server);
    return {
      a: gateEvent(server, { t: T0, direction: 'in', plate: '85450KBA', vehicleId: FLEET.fuel, status: 'confirmed', by: 'plate', note: 'GPS: hovliga kirdi' }),
      b: gateEvent(server, { t: T0 + 60e3, direction: 'out', plate: '85450KBA', vehicleId: FLEET.fuel, status: 'unconfirmed', by: 'plate', stay: 3600, note: "GPS ma'lumoti yo'q" }),
      c: gateEvent(server, { t: T0 + 120e3, direction: 'in', plate: '01A123BC', status: 'outside' }),
      d: gateEvent(server, { t: T0 + 180e3, direction: 'out', plate: null, plateRaw: null, valid: 0, status: 'outside', note: "Raqam o'qilmadi", gap: 1 }),
      e: gateEvent(server, { t: T0 + 240e3, direction: 'out', plate: '85159YAA', vehicleId: FLEET.fuel2, status: 'vetoed', by: 'plate', note: 'GPS: 5 daqiqadan keyin ham hovlida turibdi' }),
    };
  };

  const row = (page, id) => page.locator(`#feed .pass[data-id="${id}"]`);
  const more = (page) => page.click('#gMore');

  test('today: the day, the counts and who is in the yards', async ({ page, signIn }) => {
    await signIn('dispatcher', 'darvoza');
    await expect(page.locator('#gChips [data-f=""]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#gChips [data-f=out] b')).toHaveText(/^\d+$/);
    await expect(page.locator('#inside .yard-box').first()).toBeVisible();
    await expect(page.locator('#gDay')).toHaveValue(today());
    await expect(page.locator('#gDay')).toHaveAttribute('max', today());
    await expect(page.locator('#gNext')).toBeDisabled();
  });

  test('our trucks\' passes come from GPS: no camera event is needed; a row opens the truck\'s day', async ({ page, signIn, server, owner }) => {
    const truck = tripTruck(server);
    try {
      await owner.patch(`/api/gate-events/${truck.out}`, { hidden: false });
      const trips = () => owner.get(`/api/trips?from=${truck.day}&to=${truck.day}&vehicle=${truck.id}`).then((r) => r.data.trips.length);
      await expect.poll(trips, { timeout: 30_000 }).toBe(1);
      server.run('DELETE FROM gate_events WHERE vehicle_id = ?', truck.id); // as with the cameras idle
      await signIn('dispatcher', `darvoza?day=${truck.day}`);
      const passes = page.locator('#feed .pass', { hasText: truck.name });
      const show = async () => { while (await page.locator('#moreBtn').isVisible()) await page.click('#moreBtn'); };
      await expect(page.locator('#feed .pass').first()).toBeVisible();
      await show();
      await expect(passes).toHaveCount(2);
      await expect(passes.first()).toContainText('Kirdi');
      await expect(passes.first()).toContainText('reys 1 soat 00 daq');
      await expect(passes.first()).toHaveAttribute('href', `#/transport/${truck.id}?day=${truck.day}`);
    } finally { truck.done(); }
  });

  test('a past day: newest first, each with its way and what the camera saw', async ({ page, signIn, server }) => {
    seedDay(server);
    await signIn('dispatcher', 'darvoza');
    await pick(page, DAY);
    await expect(page.locator('#feed .pass')).toHaveCount(4);
    await expect(page.locator('#feed .pass').first()).toContainText("Raqam o'qilmadi");
    const last = page.locator('#feed .pass').last();
    await expect(last).toContainText('85 450 KBA');
    await expect(last.locator('.pass-dir')).toHaveText('Kirdi');
    await expect(last.locator('.pass-about')).toContainText('GPS tasdiqladi');
    await expect(page).toHaveURL(new RegExp(`day=${DAY}`));
  });

  test('a day with no passes says so', async ({ page, signIn }) => {
    await signIn('dispatcher', 'darvoza');
    await pick(page, '2019-03-08');
    await expect(page.locator('#feed .empty')).toHaveText("8-mart: o'tishlar yo'q");
    await expect(page.locator('#moreBtn')).toBeHidden();
  });

  test('clearing the date falls back to today', async ({ page, signIn }) => {
    await signIn('dispatcher', 'darvoza');
    await pick(page, '2019-03-08');
    await page.fill('#gDay', '');
    await page.dispatchEvent('#gDay', 'change');
    await expect(page.locator('#gDay')).toHaveValue(today());
    await expect(page.locator('#feed .empty, #feed .pass').first()).toBeVisible();
    await expect.poll(() => page.locator('#feed .empty', { hasText: '8-mart' }).count()).toBe(0);
  });

  test('filters: kind, plate, hidden; they combine, and the kind is in the address', async ({ page, signIn, server }) => {
    seedDay(server);
    await signIn('dispatcher', 'darvoza');
    await pick(page, DAY);
    await expect(page.locator('#feed .pass')).toHaveCount(4);
    await expect(page.locator('#gChips [data-f=outside] b')).toHaveText('2');
    await page.click('#gChips [data-f=outside]');
    await expect(page.locator('#feed .pass')).toHaveCount(2);
    await expect(page).toHaveURL(/tur=outside/);
    await expect(page.locator('#gPlate')).toBeHidden();
    await more(page);
    await page.fill('#gPlate', '01 a 123');
    await expect(page.locator('#feed .pass')).toHaveCount(1);
    await expect(page.locator('#gChips [data-f=outside] b')).toHaveText('1');
    await page.fill('#gPlate', '');
    await page.click('#gChips [data-f=outside]');
    await expect(page.locator('#feed .pass')).toHaveCount(4);
    await page.check('#gAll');
    await expect(page.locator('#feed .pass')).toHaveCount(5);
    await expect(page.locator('#feed .pass.vetoed')).toHaveCount(1);
  });

  test('detail: photo, facts, correct vehicle', async ({ page, signIn, server }) => {
    const { a } = seedDay(server);
    await signIn('dispatcher', 'darvoza');
    await pick(page, DAY);
    await row(page, a).click();
    const m = page.locator('.modal');
    await expect(m).toBeVisible();
    await expect(m.locator('h2')).toHaveText('Kirish: 85 450 KBA');
    await expect(m).toContainText('15-iyun');
    await expect(m).toContainText("Raqam bo'yicha");
    await expect(m.locator('#evVehicle')).toHaveValue(String(FLEET.fuel));
    await expect(m.locator('#evVehicle option')).toHaveCount(FLEET.total + 1);
    await expect.poll(() => m.locator('.photos img').first().evaluate((i) => i.complete && i.naturalWidth > 0)).toBe(true);
  });

  test('detail: lightbox opens the photo; Escape closes it, not the dialog beneath', async ({ page, signIn, server }) => {
    const { a } = seedDay(server);
    await signIn('dispatcher', 'darvoza');
    await pick(page, DAY);
    await row(page, a).click();
    await page.locator('.photos img').first().click();
    await expect(page.locator('.lightbox img')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.lightbox')).toHaveCount(0);
    await expect(page.locator('.modal'), 'one Escape closes one layer').toBeVisible();
  });

  test('detail closes: Escape, the X, the backdrop, the button', async ({ page, signIn, server }) => {
    const { a } = seedDay(server);
    await signIn('dispatcher', 'darvoza');
    await pick(page, DAY);
    const open = async () => { await row(page, a).click(); await expect(page.locator('.modal')).toBeVisible(); };
    await open();
    await page.keyboard.press('Escape');
    await expect(page.locator('.modal')).toHaveCount(0);
    await open();
    await page.locator('.modal-head [data-close]').click();
    await expect(page.locator('.modal')).toHaveCount(0);
    await open();
    await page.mouse.click(5, 5);
    await expect(page.locator('.modal')).toHaveCount(0);
    await open();
    await page.locator('.modal-foot [data-close]').click();
    await expect(page.locator('.modal')).toHaveCount(0);
  });

  test('keyboard: Enter opens an event', async ({ page, signIn, server }) => {
    const { a } = seedDay(server);
    await signIn('dispatcher', 'darvoza');
    await pick(page, DAY);
    await row(page, a).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.modal')).toBeVisible();
  });

  test('keyboard: Tab stays inside an open dialog', async ({ page, signIn, server }) => {
    const { a } = seedDay(server);
    await signIn('dispatcher', 'darvoza');
    await pick(page, DAY);
    await row(page, a).click();
    await expect(page.locator('.modal')).toBeVisible();
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => !!document.activeElement.closest('.modal')), `focus left the dialog after ${i + 1} Tabs`).toBe(true);
    }
  });

  test('correct the vehicle: saved, the row updates live, unassigning works', async ({ page, signIn, server }) => {
    const { c } = seedDay(server);
    await signIn('dispatcher', 'darvoza');
    await pick(page, DAY);
    await row(page, c).click();
    await page.selectOption('#evVehicle', String(FLEET.fuel2));
    await page.click('#evSave');
    await expect(page.locator('.toast', { hasText: 'Saqlandi' })).toBeVisible();
    await expect(row(page, c).locator('.plate')).toHaveText('85 159 YAA');
    await row(page, c).click();
    await page.selectOption('#evVehicle', '');
    await page.click('#evSave');
    await expect(row(page, c).locator('.plate')).toHaveText('01 A 123 BC');
  });

  test('hide an event, and bring it back', async ({ page, signIn, server }) => {
    const { b } = seedDay(server);
    await signIn('dispatcher', 'darvoza');
    await pick(page, DAY);
    await more(page);
    await page.check('#gAll');
    await row(page, b).click();
    await page.click('#evHide');
    await expect(row(page, b)).toHaveClass(/vetoed/);
    await row(page, b).click();
    await expect(page.locator('#evHide')).toContainText('Qaytarish');
    await page.click('#evHide');
    await expect(row(page, b)).not.toHaveClass(/vetoed/);
  });

  test('a hidden event leaves the normal list without a reload', async ({ page, signIn, server }) => {
    const { b } = seedDay(server);
    await signIn('dispatcher', 'darvoza');
    await pick(page, DAY);
    await row(page, b).click();
    await page.click('#evHide');
    await expect(row(page, b)).toHaveCount(0);
  });

  test('direct link from a notification opens the event', async ({ page, signIn, server }) => {
    const { c } = seedDay(server);
    await signIn('dispatcher', `darvoza?event=${c}`);
    await expect(page.locator('.modal h2')).toContainText('01 A 123 BC');
  });

  test('a link to a deleted event: a readable error, the page works', async ({ page, signIn }) => {
    await signIn('dispatcher', 'darvoza?event=99999999');
    await expect(page.locator('.toast.bad')).toContainText('Hodisa topilmadi');
    await expect(page.locator('#inside .yard-box').first()).toBeVisible();
  });

  test('load more: pages through a busy day without duplicates', async ({ page, signIn, server }) => {
    clear(server);
    server.sql((db) => {
      const ins = db.prepare("INSERT INTO gate_events (capture_name, t, direction, camera, channel, plate, plate_raw, plate_valid, status, created_at) VALUES (?, ?, 'in', 'ANPR-1', 4, ?, ?, 0, 'outside', 0)");
      db.exec('BEGIN');
      for (let i = 0; i < 130; i++) ins.run(`more_${i}_${uid()}`, T0 + i * 1000, `P${i}`, `P${i}`);
      db.exec('COMMIT');
    });
    await signIn('dispatcher', 'darvoza');
    await pick(page, DAY);
    await expect(page.locator('#feed .pass')).toHaveCount(60);
    await page.click('#moreBtn');
    await expect(page.locator('#feed .pass')).toHaveCount(120);
    await page.click('#moreBtn');
    await expect(page.locator('#feed .pass')).toHaveCount(130);
    await expect(page.locator('#moreBtn')).toBeHidden();
    const ids = await page.locator('#feed .pass').evaluateAll((e) => e.map((x) => x.dataset.id));
    expect(new Set(ids).size).toBe(130);
    clear(server);
  });

  test('outside vehicle in the yard: listed apart; long stays are marked', async ({ page, signIn, server }) => {
    const plate = '01B321CD';
    const id = gateEvent(server, { t: Date.now() - 3 * 3600e3, direction: 'in', plate, status: 'outside' });
    await signIn('dispatcher', 'darvoza');
    const inside = page.locator('#inside .yard-truck', { hasText: '01 B 321 CD' });
    await expect(page.locator('#inside .yard-box', { hasText: 'Begona mashinalar' })).toContainText('01 B 321 CD');
    await expect(inside).toHaveClass(/long/);
    await expect(inside, 'what the camera saw of it').toHaveAttribute('href', `#/darvoza?event=${id}`);
    server.run('DELETE FROM gate_events WHERE id = ?', id);
  });

  test('a fleet vehicle in the yard links to its page', async ({ page, signIn }) => {
    await signIn('dispatcher', 'darvoza');
    const link = page.locator('#inside a[href^="#/transport/"]').first();
    if (await link.count()) {
      await link.click();
      await expect(page).toHaveURL(/#\/transport\/\d+/);
    }
  });
});

test.describe('alerts page', () => {
  const clean = async (owner) => owner.post('/api/alerts/ack-all');
  const one = (page, id) => page.locator(`#alList [data-id="${id}"]`);
  const kind = (page, k) => page.locator(`#alList [data-group="${k}"]`);

  test('a card for each kind, in it the truck, how bad, when and where; the truck opens the day it was on', async ({ page, signIn, owner, server }) => {
    await clean(owner);
    const t = dayStart(addDays(today(), -1)) + 14 * 3600e3;
    const drain = alert(server, { type: 'fuel_drain', severity: 'critical', vehicleId: FLEET.fuel, t, title: "Yoqilg'i to'kildi: 85 450 KBA", body: '−42 L, 14:00',
      data: { litres: 42, lat: 41.3, lng: 69.3, near: { name: 'Sheben Klines', m: 0 } } });
    const sys = alert(server, { type: 'system', severity: 'critical', title: "Kameralarga ulanib bo'lmayapti", body: "NVR o'chgan" });
    await signIn('dispatcher', 'ogohlantirish');
    await expect(kind(page, 'urgent').locator('h2')).toHaveText('Hozir muhim');
    await expect(one(page, drain)).toContainText("Yoqilg'i to'kildi");
    const row = one(page, drain);
    await expect(row.locator('.plate')).toHaveText('85 450 KBA');
    await expect(row).toContainText('−42 L');
    await expect(row).toContainText('Kecha 14:00, Sheben Klines');
    await expect(one(page, sys)).toContainText("Kameralarga ulanib bo'lmayapti");
    await expect(one(page, sys)).toContainText("NVR o'chgan");
    // At least these two: a simulated truck may stand somewhere unnamed just now.
    expect(Number(await page.locator('#alKinds [data-f=""] b').textContent())).toBeGreaterThanOrEqual(2);
    await expect(page.locator('#alKinds [data-f=fuel_drain] b')).toHaveText('1');
    await row.locator('.al-main a').click();
    await expect(page).toHaveURL(new RegExp(`#/transport/${FLEET.fuel}\\?day=${addDays(today(), -1)}`));
  });

  test('an old alert without details still says what it knew', async ({ page, signIn, owner, server }) => {
    await clean(owner);
    const id = alert(server, { type: 'fuel_drain', severity: 'critical', vehicleId: FLEET.fuel, title: "Yoqilg'i to'kildi: 85 450 KBA", body: '−37 L, 2026-11-12 09:15 · Sergeli ko\'chasi' });
    const speed = alert(server, { type: 'speeding', vehicleId: FLEET.fuel2, title: 'Tezlik oshirildi: 85 159 YAA', body: '97 km/soat' });
    await signIn('dispatcher', 'ogohlantirish');
    await expect(one(page, id)).toContainText('−37 L');
    await expect(one(page, id)).toContainText("Sergeli ko'chasi");
    await expect(one(page, speed)).toContainText('Tezlik oshirildi: 85 159 YAA');
    await expect(one(page, speed)).toContainText('97 km/soat');
  });

  test('"Hozir muhim": serious ones and trucks still standing, newest first, not again below; one kind chosen shows its own card', async ({ page, signIn, owner, server }) => {
    await clean(owner);
    const t = Date.now();
    const drain = alert(server, { type: 'fuel_drain', severity: 'critical', vehicleId: FLEET.fuel, t: t - 3 * 3600e3, title: 'x', data: { litres: 42 } });
    const here = alert(server, { type: 'unknown_stop', vehicleId: FLEET.fuel2, t: t - 3600e3, title: 'x', data: { since: t - 2 * 3600e3, lat: 41.3, lng: 69.3, leftAt: null } });
    const wait = alert(server, { type: 'no_signal', vehicleId: FLEET.mixer, t, title: 'x' });
    await signIn('dispatcher', 'ogohlantirish');
    // Only these three: the simulated trucks may stand somewhere unnamed too.
    const mine = (of) => of.locator('.al-row').evaluateAll((l, ids) => l.map((x) => Number(x.dataset.id)).filter((id) => ids.includes(id)), [drain, here, wait]);
    await expect(one(page, here)).toBeVisible();
    expect(await mine(kind(page, 'urgent'))).toEqual([here, drain]);
    await expect(one(page, here)).toContainText('Notanish joyda turibdi');
    await expect(kind(page, 'no_signal').locator(`[data-id="${wait}"]`)).toBeVisible();
    expect(await mine(page.locator('#alList'))).toEqual([here, drain, wait]);
    await page.click('#alKinds [data-f=fuel_drain]');
    await expect(kind(page, 'urgent')).toHaveCount(0);
    await expect(kind(page, 'fuel_drain').locator('.al-row')).toHaveCount(1);
    await page.click('#alKinds [data-f=""]');
    await one(page, drain).locator('[data-ack]').click();
    await expect(one(page, drain)).toHaveCount(0);
    expect(await mine(kind(page, 'urgent'))).toEqual([here]);
    await clean(owner);
  });

  test('one that ended by itself is not new any more; "Barchasi" says when it ended, not who saw it', async ({ page, signIn, owner, server }) => {
    await clean(owner);
    const id = alert(server, { type: 'long_stop', severity: 'info', vehicleId: FLEET.fuel, title: 'x', body: '95 daqiqadan beri turibdi', ackedAt: Date.now() });
    await signIn('dispatcher', 'ogohlantirish');
    await expect(page.locator('#alList .card').first()).toBeVisible();
    await expect(one(page, id)).toHaveCount(0);
    await page.click('#alState [data-s=all]');
    await expect(one(page, id)).toContainText(/Tugadi: \d\d:\d\d/);
    await expect(one(page, id)).not.toContainText("Ko'rdi");
  });

  test('nothing new: a calm message', async ({ page, signIn, owner }) => {
    await clean(owner);
    await signIn('dispatcher', 'ogohlantirish');
    await expect(page.locator('#alList .al-empty')).toContainText('Hammasi joyida');
    await expect(page.locator('#alAckAll')).toBeHidden();
  });

  test('a truck with several is one line that opens; one of them or all are marked as seen', async ({ page, signIn, owner, server }) => {
    await clean(owner);
    const ids = [3, 2, 1].map((h) => alert(server, { type: 'no_signal', vehicleId: FLEET.fuel, t: Date.now() - h * 3600e3, title: "GPS signal yo'q: 85 450 KBA", body: "Oxirgi ma'lumot: 2026-12-21 09:12 · TBB hovli" }));
    const other = alert(server, { type: 'no_signal', vehicleId: FLEET.fuel2, title: "GPS signal yo'q: 85 159 YAA", body: "Oxirgi ma'lumot: 2026-12-21 09:12 · TBB hovli" });
    await signIn('dispatcher', 'ogohlantirish');
    const card = kind(page, 'no_signal'), times = card.locator('.al-times');
    await expect(card.locator('.al-row')).toHaveCount(2);
    await expect(times).toHaveText(/3 marta/);
    await expect(one(page, ids[0]), 'folded').toHaveCount(0);
    await times.click();
    await expect(times).toHaveAttribute('aria-expanded', 'true');
    await one(page, ids[1]).locator('[data-ack]').click();
    await expect(times).toHaveText(/2 marta/);
    await expect(one(page, ids[1])).toHaveCount(0);
    await card.locator('.al-row', { hasText: '85 450 KBA' }).locator('[data-ack]').click(); // the truck's own button: both that are left
    await expect(card.locator('.al-row')).toHaveCount(1);
    await expect(one(page, other)).toBeVisible();
    await expect(page.locator('#bellCount')).toHaveText('1');
  });

  test('a whole kind is marked after a question; the others stay', async ({ page, signIn, owner, server }) => {
    await clean(owner);
    for (const v of [FLEET.fuel, FLEET.fuel2]) alert(server, { type: 'no_signal', vehicleId: v, title: "GPS signal yo'q", body: 'x' });
    const stays = alert(server, { type: 'system', title: 'NVR' });
    await signIn('dispatcher', 'ogohlantirish');
    await kind(page, 'no_signal').locator('header [data-ack]').click();
    await expect(page.locator('.modal')).toContainText('2 ta ogohlantirish');
    await page.locator('.modal [data-close]').last().click();
    await expect(kind(page, 'no_signal')).toBeVisible();
    await kind(page, 'no_signal').locator('header [data-ack]').click();
    await page.locator('.modal [data-ok]').click();
    await expect(kind(page, 'no_signal')).toHaveCount(0);
    await expect(one(page, stays)).toBeVisible();
  });

  test('acknowledge one: leaves the new ones, the bell drops, "Barchasi" shows who', async ({ page, signIn, owner, server }) => {
    await clean(owner);
    const id = alert(server, { title: 'Bitta' });
    await signIn('dispatcher', 'ogohlantirish');
    await expect(page.locator('#bellCount')).toHaveText('1');
    await one(page, id).locator('[data-ack]').click();
    await expect(one(page, id)).toHaveCount(0);
    await expect(page.locator('#bellCount')).toBeHidden();
    await page.click('#alState [data-s=all]');
    await expect(one(page, id)).toHaveClass(/acked/);
    await expect(one(page, id)).toContainText("Ko'rdi: Dispetcher (demo)");
    await expect(page).toHaveURL(/state=all/);
  });

  test('filter by kind: list and URL; a reload keeps it', async ({ page, signIn, owner, server }) => {
    await clean(owner);
    alert(server, { type: 'speeding', title: 'A' });
    alert(server, { type: 'no_signal', title: 'B' });
    await signIn('dispatcher', 'ogohlantirish');
    await expect(page.locator('#alList .al-row')).toHaveCount(2);
    await page.click('#alKinds [data-f=no_signal]');
    await expect(page.locator('#alList .al-row')).toHaveCount(1);
    await expect(page.locator('#alList .al-title')).toHaveText('B');
    await expect(page).toHaveURL(/type=no_signal/);
    await page.reload();
    await expect(page.locator('#alKinds [data-f=no_signal]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#alList .al-row')).toHaveCount(1);
  });

  test('acknowledge all: asks first; cancel changes nothing', async ({ page, signIn, owner, server }) => {
    await clean(owner);
    alert(server);
    alert(server, { type: 'system' });
    await signIn('owner', 'ogohlantirish');
    await page.click('#alAckAll');
    await expect(page.locator('.modal')).toContainText('2 ta');
    await page.locator('.modal [data-close]').last().click();
    await expect(page.locator('#alList .al-row')).toHaveCount(2);
    await page.click('#alAckAll');
    await page.locator('.modal [data-ok]').click();
    await expect(page.locator('.toast', { hasText: "ko'rildi deb belgilandi" })).toBeVisible();
    await expect(page.locator('#alList .al-row')).toHaveCount(0);
    await expect(page.locator('#bellCount')).toBeHidden();
  });

  test('a link from a notification highlights that alert, also when already seen, also inside a truck\'s list', async ({ page, signIn, owner, server }) => {
    await clean(owner);
    const open = alert(server, { title: 'Ochiq' });
    await signIn('dispatcher', `ogohlantirish?id=${open}`);
    await expect(one(page, open)).toHaveClass(/focus/);
    const done = alert(server, { title: 'Yopilgan', ackedAt: Date.now(), ackedBy: 1 });
    await page.evaluate((i) => { location.hash = `#/ogohlantirish?id=${i}`; }, done);
    await expect(one(page, done)).toHaveClass(/focus/);
    await expect(page.locator('#alState [data-s=all]')).toHaveAttribute('aria-pressed', 'true');
    const [first] = [2, 1].map((h) => alert(server, { type: 'long_stop', vehicleId: FLEET.fuel, t: Date.now() - h * 3600e3, title: 'x', body: '95 daqiqadan beri turibdi' }));
    await page.evaluate((i) => { location.hash = `#/ogohlantirish?id=${i}`; }, first);
    await expect(page.locator(`.al-list [data-id="${first}"]`)).toHaveClass(/focus/);
    await expect(page.locator(`.al-list [data-id="${first}"]`)).toContainText('1 soat 35 daq');
  });

  test('a link to an alert that no longer exists: just the list', async ({ page, signIn }) => {
    await signIn('dispatcher', 'ogohlantirish?id=99999999');
    await expect(page.locator('#alKinds [data-f=""]')).toBeVisible();
    await expect(page.locator('#alList .focus')).toHaveCount(0);
  });

  test('an update by someone else refreshes an open page', async ({ page, signIn, owner, server }) => {
    await clean(owner);
    const id = alert(server);
    await signIn('dispatcher', 'ogohlantirish');
    await expect(one(page, id)).toBeVisible();
    await owner.post(`/api/alerts/${id}/ack`);
    await expect(one(page, id)).toHaveCount(0);
  });

  test('a failed acknowledgement says so and lets you retry', async ({ page, signIn, owner, server }) => {
    await clean(owner);
    const id = alert(server);
    await signIn('dispatcher', 'ogohlantirish');
    await page.route(`**/api/alerts/${id}/ack`, (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Server xatosi"}' }));
    await one(page, id).locator('[data-ack]').click();
    await expect(page.locator('.toast.bad')).toContainText('Server xatosi');
    await expect(one(page, id).locator('[data-ack]')).toBeEnabled();
  });
});

test.describe('vehicle page', () => {
  test('without an id: a card for each vehicle; a card opens that vehicle', async ({ page, signIn }) => {
    await signIn('dispatcher', 'transport');
    await expect(page.locator('.tcard')).toHaveCount(FLEET.total);
    await page.locator('.tcard', { hasText: '85 450 KBA' }).click();
    await expect(page).toHaveURL(new RegExp(`#/transport/${FLEET.fuel}`));
    await expect(page.locator('#tpPlate')).toHaveText('85 450 KBA');
  });

  test('an unknown id: back to the cards', async ({ page, signIn }) => {
    await signIn('dispatcher', 'transport/999999');
    await expect(page.locator('.tcard')).toHaveCount(FLEET.total);
  });

  test('cards by status, kept in the address', async ({ page, signIn }) => {
    await signIn('dispatcher', 'transport?holat=offline');
    const chip = page.locator('#trChips [data-f=offline]');
    await expect(chip).toHaveAttribute('aria-pressed', 'true');
    const n = Number(await chip.locator('b').textContent());
    expect(n).toBeGreaterThanOrEqual(2);
    await expect(page.locator('.tcard')).toHaveCount(n);
    await expect(page.locator('.tcard.offline')).toHaveCount(n);
    await chip.click();
    await expect(page).toHaveURL(/#\/transport$/);
    await expect(page.locator('.tcard')).toHaveCount(FLEET.total);
    await expect(page.locator('#trChips [data-f=""]')).toHaveAttribute('aria-pressed', 'true');
  });

  test('a day: its numbers, the day on a line, the track, 14 days, the day in words', async ({ page, signIn, server }) => {
    const y = addDays(today(), -1);
    // One that drove yesterday: on some days a simulated truck stays in the yard all day, and there is no road to draw.
    const truck = server.get(`SELECT p.vehicle_id id, v.name FROM positions p JOIN vehicles v ON v.id = p.vehicle_id AND v.active = 1 AND v.in_gps = 1
      WHERE p.t >= ? AND p.t < ? AND p.status = 'moving' GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT 1`, dayStart(y), dayStart(today()));
    await signIn('dispatcher', `transport/${truck.id}?day=${y}`);
    await expect(page.locator('#vDay')).toHaveValue(y);
    await expect(page.locator('#dayNums .tp-num', { hasText: 'Reys' }).locator('b')).toHaveText(/^\d+$/);
    await expect(page.locator('#dayNums')).toContainText('km');
    await expect(page.locator('#dayNums .tp-num', { hasText: /Salt ishladi, \d+%/ }), 'idle hours are a figure of their own').toBeVisible();
    await expect(page.locator('#stripCard .strip-key .go b'), 'how long it was on the road').toHaveText(/daq|soat/);
    await expect(page.locator('#ch14 svg')).toBeVisible();
    await expect(page.locator('#timeline .day-log li').first()).toBeVisible();
    await expect(page.locator('#stripCard .strip i').first()).toBeVisible();
    await expect(page.locator('#vmap .leaflet-overlay-pane path.leaflet-interactive').first(), 'the road it drove').toBeVisible();
    await expect(page.locator('#tpPlate')).toHaveText(truck.name);
    await expect(page).toHaveURL(new RegExp(`day=${y}`));
  });

  test('the day in words has the newest on top', async ({ page, signIn }) => {
    await signIn('dispatcher', `transport/${FLEET.fuel}?day=${addDays(today(), -1)}`);
    await expect(page.locator('#timeline .day-log li').first()).toBeVisible();
    await page.waitForTimeout(700); // the GoGPS report arrives second
    const times = await page.locator('.day-log > li > time').allTextContents();
    expect(times).toEqual([...times].sort().reverse());
  });

  test('previous / next day; next is off for today; future can\'t be picked', async ({ page, signIn }) => {
    await signIn('dispatcher', `transport/${FLEET.fuel}`);
    await expect(page.locator('#vDay')).toHaveValue(today());
    await expect(page.locator('#nextDay')).toBeDisabled();
    await expect(page.locator('#vDay')).toHaveAttribute('max', today());
    await page.click('#prevDay');
    await expect(page.locator('#vDay')).toHaveValue(addDays(today(), -1));
    await expect(page.locator('#nextDay')).toBeEnabled();
    await page.click('#nextDay');
    await expect(page.locator('#vDay')).toHaveValue(today());
  });

  test('a month boundary from the arrows', async ({ page, signIn }) => {
    await signIn('dispatcher', `transport/${FLEET.fuel}?day=2026-03-01`);
    await page.click('#prevDay');
    await expect(page.locator('#vDay')).toHaveValue('2026-02-28');
  });

  test('a day with no data says so', async ({ page, signIn }) => {
    await page.route('**/api/vehicles/*/stops*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"moves":[],"stops":[]}' }));
    await signIn('dispatcher', `transport/${FLEET.fuel}?day=2019-05-05`);
    await expect(page.locator('#timeline .empty')).toHaveText("5-may: ma'lumot yo'q");
    await expect(page.locator('#dayNums .tp-num').first()).toHaveText('0Reys');
    await expect(page.locator('#stripCard')).toBeHidden();
  });

  test('choosing another vehicle keeps the day', async ({ page, signIn }) => {
    const y = addDays(today(), -1);
    await signIn('dispatcher', `transport/${FLEET.fuel}?day=${y}`);
    await page.selectOption('#vSel', String(FLEET.fuel2));
    await expect(page.locator('#tpPlate')).toHaveText('85 159 YAA');
    await expect(page).toHaveURL(new RegExp(`transport/${FLEET.fuel2}\\?day=${y}`));
  });

  test('a garbage day in the URL: today', async ({ page, signIn }) => {
    await signIn('dispatcher', `transport/${FLEET.fuel}?day=junk`);
    await expect(page.locator('#vDay')).toHaveValue(today());
  });

  test('an impossible day in the URL: today, not a broken page', async ({ page, signIn }) => {
    await signIn('dispatcher', `transport/${FLEET.fuel}?day=2026-13-45`);
    await expect(page.locator('#dayNums')).toContainText('Reys');
    await expect(page.locator('.toast.bad')).toHaveCount(0);
  });

  test('14 days: hovering says the day and its km, "Reys" changes it, pressing a bar opens that day', async ({ page, signIn }) => {
    const y = addDays(today(), -1);
    await signIn('dispatcher', `transport/${FLEET.fuel}?day=${y}`);
    await expect(page.locator('#ch14 g.col')).toHaveCount(14);
    await page.locator('#ch14 g.col').last().hover({ force: true });
    await expect(page.locator('#ch14 .tooltip')).toContainText('km');
    await page.click('#chWhat [data-v=trips]');
    await expect(page.locator('#chWhat [data-v=trips]')).toHaveAttribute('aria-pressed', 'true');
    await page.locator('#ch14 g.col .bar-hit').nth(11).click();
    await expect(page.locator('#vDay')).toHaveValue(addDays(y, -2));
    await expect(page).toHaveURL(new RegExp(`day=${addDays(y, -2)}`));
  });

  test('live link back to the map', async ({ page, signIn }) => {
    await signIn('dispatcher', `transport/${FLEET.fuel}`);
    await page.click('#liveLink');
    await expect(page.locator('#drawer h2')).toHaveText('85 450 KBA');
  });

  test('the excavator (no trips, parked away): the page still reads well', async ({ page, signIn }) => {
    await signIn('dispatcher', `transport/${FLEET.parked}`);
    await expect(page.locator('#infoCard')).toContainText('85 117 АА');
    await expect(page.locator('#dayNums')).toContainText('Reys');
  });

  test('a report failing: the page says so', async ({ page, signIn }) => {
    await page.route('**/api/vehicles/*/days*', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Server xatosi"}' }));
    await signIn('dispatcher', `transport/${FLEET.fuel}`);
    await expect(page.locator('.toast.bad')).toContainText('Server xatosi');
    await expect(page.locator('#timeline .empty'), 'not "Loading…" forever').not.toHaveText('Yuklanmoqda…');
  });
});
