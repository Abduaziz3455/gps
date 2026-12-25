'use strict';
// Marking a stop as a place on a vehicle's track, seeing its name everywhere, and the Joylar page.
const { uiTest: test, expect } = require('../support/fixtures');
const { FLEET, tashkentDay, addDays, dayStart, uid, alert } = require('../support/seed');

const yesterday = () => addDays(tashkentDay(), -1);

/** A place on the excavator's site: it stands there all day. */
async function sitePlace(owner, o = {}) {
  const { stops } = (await owner.get(`/api/vehicles/${FLEET.parked}/track?day=${yesterday()}`)).data;
  const places = (await owner.get('/api/places')).data;
  for (const p of places) await owner.del(`/api/places/${p.id}`);
  const r = await owner.post('/api/places', { name: `Obyekt ${uid()}`, lat: stops[0].lat, lng: stops[0].lng, ...o });
  expect(r.status).toBe(200);
  return r.data;
}

test.afterEach(async ({ owner }) => {
  for (const p of (await owner.get('/api/places')).data) await owner.del(`/api/places/${p.id}`);
});

test.describe('marking', () => {
  test('owner: click a stop, name it, change its size, save: the name is on the map and the stop', async ({ page, signIn, owner }) => {
    await signIn('owner', `transport/${FLEET.parked}?day=${yesterday()}`);
    const stop = page.locator('#vmap .stop-marker').first();
    await expect(stop).toBeVisible();
    const zoom = () => page.locator('#vmap img.leaflet-tile').first().getAttribute('src').then((s) => Number(/tiles\/(\d+)\//.exec(s)[1]));
    const zoomBefore = await zoom();
    await stop.click({ force: true });

    const panel = page.locator('.place-panel');
    await expect(panel).toBeVisible();
    await expect(panel.locator('[data-num]')).toHaveValue('150');
    await expect(page.locator('#vmap path.place-draft')).toHaveCount(1);
    await page.waitForTimeout(400);
    expect(await zoom(), 'marking does not zoom the map in').toBeLessThanOrEqual(zoomBefore);

    // The circle follows the size, and the map zooms out so that all of it stays in view.
    const inView = () => page.evaluate(() => {
      const c = document.querySelector('#vmap path.place-draft').getBoundingClientRect(), m = document.querySelector('#vmap').getBoundingClientRect();
      return c.left >= m.left && c.right <= m.right && c.top >= m.top && c.bottom <= m.bottom;
    });
    const d0 = await page.locator('#vmap path.place-draft').getAttribute('d');
    await panel.locator('[data-num]').fill('1500');
    await expect.poll(() => page.locator('#vmap path.place-draft').getAttribute('d')).not.toBe(d0);
    await expect.poll(inView).toBe(true);
    await expect(panel.locator('[data-range]')).toHaveValue('1500');
    await panel.locator('[data-num]').fill('400');

    await panel.locator('[type=submit]').click();
    await expect(panel.locator('[data-error]'), 'a name is required').toBeVisible();

    const n = `Karyer ${uid()}`;
    await panel.locator('[name=name]').fill(n);
    await panel.locator('[type=submit]').click();
    await expect(panel).toHaveCount(0);
    await expect(page.locator('#vmap path.place-draft')).toHaveCount(0);
    await expect(page.locator('#vmap .place-label.named', { hasText: n })).toBeVisible();
    await expect(page.locator('#vmap path.place-area.named')).toHaveCount(1);
    await expect(page.locator('#infoCard')).toContainText(n);

    const saved = (await owner.get('/api/places')).data.find((p) => p.name === n);
    expect(saved.radiusM).toBe(400);
    // The stop's card now counts its trips.
    await expect(page.locator('#placesCard')).toContainText(n);
  });

  test('a stop in a marked place opens that place: rename, resize, delete', async ({ page, signIn, owner }) => {
    const p = await sitePlace(owner);
    await signIn('owner', `transport/${FLEET.parked}?day=${yesterday()}`);
    await page.locator('#vmap .stop-marker').first().click({ force: true });
    const panel = page.locator('.place-panel');
    await expect(panel.locator('[name=name]')).toHaveValue(p.name);
    const renamed = `${p.name} 2`;
    await panel.locator('[name=name]').fill(renamed);
    await panel.locator('[type=submit]').click();
    await expect(page.locator('#vmap .place-label.named', { hasText: renamed })).toBeVisible();

    await page.locator('#vmap .stop-marker').first().click({ force: true });
    await panel.locator('[data-delete]').click();
    await page.locator('.modal [data-ok]').click();
    await expect(page.locator('#vmap .place-label.named')).toHaveCount(0);
    expect((await owner.get('/api/places')).data).toEqual([]);
  });

  test('cancel and Escape leave nothing behind', async ({ page, signIn, owner }) => {
    await signIn('owner', `transport/${FLEET.parked}?day=${yesterday()}`);
    await page.locator('#vmap .stop-marker').first().click({ force: true });
    await page.locator('.place-panel [data-cancel]').first().click();
    await expect(page.locator('.place-panel')).toHaveCount(0);
    await page.locator('#vmap .stop-marker').first().click({ force: true });
    await page.locator('.place-panel [name=name]').press('Escape');
    await expect(page.locator('.place-panel')).toHaveCount(0);
    await expect(page.locator('#vmap path.place-draft')).toHaveCount(0);
    expect((await owner.get('/api/places')).data).toEqual([]);
  });

  test('a name with markup stays text', async ({ page, signIn, owner }) => {
    await sitePlace(owner, { name: '<img src=x onerror=alert(1)>' });
    await signIn('owner', `transport/${FLEET.parked}?day=${yesterday()}`);
    await expect(page.locator('#vmap .place-label.named')).toHaveText('<img src=x onerror=alert(1)>');
    await expect(page.locator('#vmap .place-label img')).toHaveCount(0);
    await page.locator('#vmap .stop-marker').first().hover({ force: true });
    await expect(page.locator('#vmap .leaflet-tooltip img')).toHaveCount(0);
  });

  test('dispatcher: sees the names but cannot mark', async ({ page, signIn, owner }) => {
    const p = await sitePlace(owner);
    await signIn('dispatcher', `transport/${FLEET.parked}?day=${yesterday()}`);
    await expect(page.locator('#vmap .place-label.named', { hasText: p.name })).toBeVisible();
    await page.locator('#vmap .stop-marker').first().click({ force: true });
    await expect(page.locator('.place-panel')).toHaveCount(0);
  });

  test('a stop running past the end of a past day does not say "now"', async ({ page, signIn }) => {
    await signIn('owner', `transport/${FLEET.parked}?day=${yesterday()}`);
    await page.locator('#vmap .stop-marker').first().click({ force: true });
    await expect(page.locator('.place-panel')).toContainText("To'xtash 00:0");
    await expect(page.locator('.place-panel')).not.toContainText('hozir');
  });

  test('stops in the yard cannot be marked', async ({ page, signIn }) => {
    await signIn('owner', `transport/${FLEET.fuel}?day=${yesterday()}`);
    const n = await page.evaluate(async ({ id, day }) => {
      const { inYard } = await import(new URL('places.js', document.querySelector('script[type=module]').src).href);
      const r = await fetch(`/api/vehicles/${id}/track?day=${day}`).then((x) => x.json());
      return r.stops.findIndex((s) => inYard(s.lat, s.lng));
    }, { id: FLEET.fuel, day: yesterday() });
    expect(n, 'the simulator parks trucks in the yard').toBeGreaterThanOrEqual(0);
    await page.locator('#vmap .stop-marker').nth(n).click({ force: true });
    await expect(page.locator('.place-panel')).toHaveCount(0);
  });
});

test.describe('suggested places', () => {
  let nth = 0;
  /**
   * Trucks stopping again and again at one new spot, then the search. The simulator scatters its deliveries too widely
   * to form a spot, and how many it has made depends on the time of day. Each spot has its own number of stops.
   */
  async function seedSpot(server, owner) {
    nth++;
    const visits = 5 + nth, lat = 41.29 + nth * 0.006, lng = 69.31;
    for (let i = 0; i < visits; i++) {
      const vehicle = i % 2 ? FLEET.fuel2 : FLEET.mixer;
      const start = dayStart(addDays(tashkentDay(), -(2 + (i % 3) + nth * 3))) + (1 + i * 0.5) * 3600e3; // each spot has its own days
      for (let m = 0; m < 20; m += 2) server.run('INSERT OR REPLACE INTO positions (vehicle_id, t, lat, lng, speed, course, status) VALUES (?, ?, ?, ?, 0, 0, ?)', vehicle, start + m * 60e3, lat, lng, 'stopped');
      server.run('INSERT OR REPLACE INTO positions (vehicle_id, t, lat, lng, speed, course, status) VALUES (?, ?, ?, ?, 20, 0, ?)', vehicle, start + 20 * 60e3, lat + 0.02, lng, 'moving');
    }
    const r = await owner.post('/api/places/common/search', {});
    expect(r.status).toBe(200);
    const c = r.data.find((x) => x.visits === visits && Math.abs(x.lat - lat) < 1e-4);
    expect(c, 'the search found the spot').toBeTruthy();
    expect(c.vehicles).toBe(2);
    return c;
  }
  const rowOf = (page, c) => page.locator('#plSuggest tr[data-c]', { hasText: `${c.visits} marta` }).first();

  test('the owner\'s map stays as it was: only the yard, no suggestion marks', async ({ page, signIn, owner, server }) => {
    await seedSpot(server, owner);
    await signIn('owner', 'xarita');
    await expect(page.locator('.vrow').first()).toBeVisible();
    await expect(page.locator('#map .yard-label')).toHaveCount(1);
    await expect(page.locator('#map .leaflet-places-pane .place-mark')).toHaveCount(0);
    await expect(page.locator('#map .leaflet-overlay-pane path')).toHaveCount(1);
  });

  test('Joylar: see a spot, name it; only then is it on the map', async ({ page, signIn, owner, server }) => {
    const c = await seedSpot(server, owner);
    await signIn('owner', 'joylar');
    const row = rowOf(page, c);
    await expect(row).toContainText('km');

    // A row shows where the spot is before anything is decided.
    await row.locator('td').first().click();
    await expect(row).toHaveClass(/pl-selected/);
    await expect(page.locator('#plMap path.place-draft')).toHaveCount(1);
    await expect(page.locator('.place-panel')).toHaveCount(0);

    await row.locator('[data-name]').click();
    const panel = page.locator('.place-panel');
    await expect(panel).toContainText(`${c.visits} marta`);
    await expect(panel).toContainText('Tavsiya etilgan joy');
    await expect(panel.locator('[data-num]')).toHaveValue('150');
    const foot = await panel.locator('.place-panel-foot').boundingBox();
    expect(foot.height, 'the buttons fit on one line').toBeLessThan(50);
    await expect(page.locator('#plMap path.place-draft'), 'one circle at a time').toHaveCount(1);

    const n = `Obyekt ${uid()}`;
    await panel.locator('[name=name]').fill(n);
    await panel.locator('[type=submit]').click();
    await expect(page.locator('#plTable', { hasText: n })).toBeVisible();
    await expect(page.locator('#plSuggest tr[data-c]', { hasText: `${c.visits} marta` })).toHaveCount(0);
    expect((await owner.get('/api/places/common')).data.some((x) => x.lat === c.lat), 'a named spot is no longer suggested').toBe(false);

    const made = (await owner.get('/api/places')).data.find((p) => p.name === n);
    expect(made.lat).toBe(c.lat);
    const from = addDays(tashkentDay(), -28);
    await expect.poll(async () => (await owner.get(`/api/places/stats?from=${from}`)).data.find((p) => p.id === made.id)?.trips, 'its past visits are counted').toBe(c.visits);

    await page.evaluate(() => { location.hash = '#/xarita'; });
    await expect(page.locator('#map .place-label.named', { hasText: n })).toHaveCount(1);
    await expect(page.locator('#map path.place-area.named')).toHaveCount(1);
  });

  test('Joylar: ignored, it stays away after a reload and a new search', async ({ page, signIn, owner, server }) => {
    const c = await seedSpot(server, owner);
    await signIn('owner', 'joylar');
    await rowOf(page, c).locator('[data-ignore]').click();
    await expect(page.locator('#plSuggest tr[data-c]', { hasText: `${c.visits} marta` })).toHaveCount(0);
    await expect(page.locator('.toast', { hasText: "E'tiborsiz qoldirildi" })).toContainText('yana taklif qilinadi');
    expect((await owner.post('/api/places/common/search', {})).data.some((x) => x.lat === c.lat)).toBe(false);
    await page.reload();
    await page.locator('#app').waitFor({ state: 'visible' });
    await expect(page.locator('#plTable')).toBeVisible();
    await expect(page.locator('#plSuggest tr[data-c]', { hasText: `${c.visits} marta` })).toHaveCount(0);
  });

  test('Joylar: an ignore can be undone from its message', async ({ page, signIn, owner, server }) => {
    const c = await seedSpot(server, owner);
    await signIn('owner', 'joylar');
    const rows = page.locator('#plSuggest tr[data-c]', { hasText: `${c.visits} marta` });
    await rows.first().locator('[data-ignore]').click();
    await expect(rows).toHaveCount(0);
    const msg = page.locator('.toast', { hasText: "E'tiborsiz qoldirildi" });
    await msg.locator('.toast-action', { hasText: 'Qaytarish' }).click();
    await expect(rows).toHaveCount(1);
    await expect(msg).toHaveCount(0);
    await expect(page.locator('.toast', { hasText: 'Qaytarildi' })).toBeVisible();
    expect((await owner.get('/api/places/common/ignored')).data.some((x) => x.lat === c.lat)).toBe(false);
  });

  test('Joylar: the ignored list stays folded; it shows the spot and brings it back', async ({ page, signIn, owner, server }) => {
    const c = await seedSpot(server, owner);
    await owner.post('/api/places/common/hide', { lat: c.lat, lng: c.lng });
    const total = (await owner.get('/api/places/common/ignored')).data.length;
    await signIn('owner', 'joylar');
    const box = page.locator('#plIgnored');
    await expect(box.locator('summary')).toHaveText(`E'tiborsiz qoldirilganlar (${total})`);
    const row = box.locator('tr[data-ig]', { hasText: `${c.visits} marta` });
    await expect(row, 'closed until asked for').toBeHidden();

    await box.locator('summary').click();
    await expect(row).toBeVisible();
    await expect(row).toContainText('km');
    await row.locator('td').first().click();
    await expect(row).toHaveClass(/pl-selected/);
    await expect(page.locator('#plMap path.place-draft')).toHaveCount(1);

    await row.locator('[data-restore]').click();
    await expect(page.locator('#plSuggest tr[data-c]', { hasText: `${c.visits} marta` })).toHaveCount(1);
    await expect(row).toHaveCount(0);
    expect((await owner.get('/api/places/common')).data.some((x) => x.lat === c.lat)).toBe(true);
  });

  test('dispatcher: no suggestions anywhere', async ({ page, signIn, owner, dispatcher, server }) => {
    await seedSpot(server, owner);
    expect((await dispatcher.get('/api/places/common')).status).toBe(403);
    expect((await dispatcher.get('/api/places/common/ignored')).status).toBe(403);
    expect((await dispatcher.post('/api/places/common/restore', { lat: 41, lng: 69 })).status).toBe(403);
    await signIn('dispatcher', 'xarita');
    await expect(page.locator('.vrow').first()).toBeVisible();
    await expect(page.locator('#map .leaflet-places-pane .place-mark')).toHaveCount(0);
    await page.evaluate(() => { location.hash = '#/joylar'; });
    await expect(page.locator('#plTable')).toBeVisible();
    await expect(page.locator('#plSuggest')).toBeHidden();
    await expect(page.locator('#plIgnored')).toBeHidden();
  });

  test('owner: tapping a place\'s name on the live map opens it', async ({ page, signIn, owner }) => {
    // Away from the simulator's sites: a truck standing on a place's name takes the tap, as trucks always have.
    const name = `Joy ${uid()}`;
    expect((await owner.post('/api/places', { name, lat: 41.30, lng: 69.385 })).status).toBe(200);
    await signIn('owner', 'xarita');
    await page.locator('#map .place-label.named', { hasText: name }).click();
    await expect(page.locator('.place-panel [name=name]')).toHaveValue(name);
    await page.locator('.place-panel [data-cancel]').first().click();
    await expect(page.locator('.place-panel')).toHaveCount(0);
  });
});

test.describe('names instead of addresses', () => {
  test('the live list and the card say the name; the address is still there', async ({ page, signIn, owner }) => {
    const p = await sitePlace(owner);
    await signIn('dispatcher', `xarita?v=${FLEET.parked}`);
    await expect(page.locator(`.vrow[data-id="${FLEET.parked}"] .vwhere`)).toContainText(p.name);
    await expect(page.locator('#drawer')).toContainText(p.name);
    await expect(page.locator('#drawer .tk-where'), 'the address, on hovering the name').toHaveAttribute('title', /\S/);
    await expect(page.locator('#map .place-label.named', { hasText: p.name })).toBeVisible();
  });

  test('an open page follows a new place without a reload', async ({ page, signIn, owner }) => {
    await signIn('dispatcher', 'xarita');
    await expect(page.locator('#map .place-label.named')).toHaveCount(0);
    const p = await sitePlace(owner);
    await expect(page.locator('#map .place-label.named', { hasText: p.name })).toHaveCount(1);
    await expect(page.locator(`.vrow[data-id="${FLEET.parked}"] .vwhere`)).toContainText(p.name);
    await owner.del(`/api/places/${p.id}`);
    await expect(page.locator('#map .place-label.named')).toHaveCount(0);
  });

  test('the timeline names a stop in a place', async ({ page, signIn, owner }) => {
    const p = await sitePlace(owner);
    await signIn('dispatcher', `transport/${FLEET.parked}?day=${yesterday()}`);
    await expect(page.locator('#timeline', { hasText: p.name })).toBeVisible();
  });

  /** Places 0.5-1.5 km from the yard and from each other: apart when zoomed in, on top of each other when zoomed out. */
  async function crowd(owner) {
    const { yard } = (await owner.get('/api/me')).data;
    for (const p of (await owner.get('/api/places')).data) await owner.del(`/api/places/${p.id}`);
    const near = [[0.006, 0], [0.012, 0], [0.009, 0.006], [-0.006, 0.004]];
    for (const [dLat, dLng] of near) expect((await owner.post('/api/places', { name: `Yaqin ${uid()}`, lat: yard.lat + dLat, lng: yard.lng + dLng })).status).toBe(200);
    return near.length;
  }
  /** What a map shows: names, the marks drawn (a folded one is not), the "+N", and anything sitting on something else. */
  const layoutOf = (page, sel) => page.evaluate((sel) => {
    const rect = (e) => e.getBoundingClientRect();
    const hit = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
    const labels = [...document.querySelectorAll(`${sel} .place-label, ${sel} .yard-label`)].filter((e) => !e.hidden);
    const marks = [...document.querySelectorAll(`${sel} .place-mark:not(.is-folded), ${sel} .yard-mark`)].map((m) => {
      const c = rect(m), k = m.classList.contains('yard-mark') ? 24 : 12;
      return { x: c.left, y: c.top, k, home: m.classList.contains('yard-mark') || m.classList.contains('is-yard'), box: { left: c.left - k + 1, right: c.left + k - 1, top: c.top - k + 1, bottom: c.top + k - 1 } };
    });
    const problems = [];
    for (const [i, a] of labels.entries()) {
      for (const b of labels.slice(i + 1)) if (hit(rect(a), rect(b))) problems.push(`${a.textContent.trim()} / ${b.textContent.trim()}`);
      const own = rect(a.parentElement);
      for (const m of marks) if (Math.hypot(m.x - own.left, m.y - own.top) > 1 && hit(rect(a), m.box)) problems.push(`${a.textContent.trim()} on a mark`);
    }
    for (const [i, a] of marks.entries()) for (const b of marks.slice(i + 1)) {
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d > 1 && d < a.k + b.k - 1 && !(a.home && b.home)) problems.push('a ring on a ring');
    }
    const more = [...document.querySelectorAll(`${sel} .mark-more`)].filter((e) => !e.hidden).reduce((n, e) => n + Number(e.textContent.slice(1)), 0);
    const folded = [...document.querySelectorAll(`${sel} .place-mark.is-folded`)].map((e) => e.textContent.trim());
    return { shown: labels.length, sides: labels.map((e) => e.dataset.side), problems, more, folded };
  }, sel);

  test('names and marks never sit on each other: a crowded name goes below or beside it, crowded marks fold into one "+N"', async ({ page, signIn, owner }) => {
    const n = await crowd(owner);
    await signIn('dispatcher', 'xarita');
    await expect(page.locator('#map .place-label.named')).toHaveCount(n);
    const zoom = (dir) => page.locator(`#map .leaflet-control-zoom-${dir}`).click().then(() => page.waitForTimeout(450));
    await zoom('out');
    await zoom('out');
    const sides = new Set();
    let r, folds = 0;
    for (let i = 0; i < 8; i++) {
      r = await layoutOf(page, '#map');
      expect(r.problems, `zoom step ${i}`).toEqual([]);
      expect(r.more, `zoom step ${i}: "+N" counts every folded place`).toBe(r.folded.length);
      folds = Math.max(folds, r.folded.length);
      r.sides.forEach((s) => sides.add(s));
      if (r.shown === n + 1 && i >= 2) break;
      await zoom('in');
    }
    expect(folds, 'zoomed out, places on top of each other fold').toBeGreaterThan(0);
    expect(r.shown, 'close enough: every name, the yard\'s too').toBe(n + 1);
    expect([...sides].some((s) => ['below', 'right', 'left'].includes(s)), 'a name with no room above went elsewhere').toBe(true);
  });

  for (const role of ['owner', 'dispatcher']) {
    test(`${role}: tapping "+N" zooms in until its places come apart`, async ({ page, signIn, owner }) => {
      await crowd(owner);
      await signIn(role, 'joylar');
      await expect(page.locator('#plMap .place-label.named').first()).toBeVisible();
      for (let i = 0; i < 3; i++) { await page.locator('#plMap .leaflet-control-zoom-out').click(); await page.waitForTimeout(450); }
      const before = await layoutOf(page, '#plMap');
      expect(before.folded.length, 'zoomed out: folded').toBeGreaterThan(0);
      const group = page.locator('#plMap .is-group .place-label, #plMap .is-group .yard-label').first();
      const count = Number((await group.locator('.mark-more').textContent()).slice(1));
      await group.click();
      await expect.poll(async () => (await layoutOf(page, '#plMap')).folded.length, { timeout: 5000 }).toBeLessThan(before.folded.length);
      const after = await layoutOf(page, '#plMap');
      expect(after.problems).toEqual([]);
      expect(before.folded.length - after.folded.length, 'the tapped group came apart').toBeGreaterThanOrEqual(count);
      await expect(page.locator('.place-panel'), 'a tap on a group zooms; it does not open a place').toHaveCount(0);
    });
  }

  test('names never cover a truck: their layer is under the markers', async ({ page, signIn, owner }) => {
    await sitePlace(owner);
    await signIn('dispatcher', 'xarita');
    await expect(page.locator('#map .place-label.named')).toHaveCount(1);
    const z = await page.evaluate(() => ({
      place: Number(getComputedStyle(document.querySelector('.leaflet-places-pane')).zIndex),
      markers: Number(getComputedStyle(document.querySelector('.leaflet-marker-pane')).zIndex),
      clicks: getComputedStyle(document.querySelector('.place-label.named')).pointerEvents,
    }));
    expect(z.place).toBeLessThan(z.markers);
    expect(z.clicks).toBe('none');
  });
});

test.describe('Joylar page', () => {
  test('no places yet: says how to start', async ({ page, signIn }) => {
    await signIn('owner', 'joylar');
    await expect(page.locator('#plTable .empty')).toContainText("to'xtash nuqtasini");
    await expect(page.locator('#plDetail')).toBeHidden();
  });

  test('trips per place; a row shows who came; the owner can edit, also mark it as no reys; a vehicle opens', async ({ page, signIn, owner }) => {
    const p = await sitePlace(owner);
    const y = yesterday();
    await expect.poll(async () => (await owner.get(`/api/places/stats?from=${y}&to=${y}`)).data[0].trips, { timeout: 20_000 }).toBeGreaterThan(0);
    await signIn('owner', `joylar?from=${y}&to=${y}`);
    const row = page.locator(`#plTable tr[data-id="${p.id}"]`);
    await expect(row).toContainText(p.name);
    await row.click();
    await expect(page).toHaveURL(new RegExp(`place=${p.id}`));
    const v = page.locator(`#plDetail tr[data-v="${FLEET.parked}"]`);
    await expect(v).toBeVisible();

    await page.click('#plEdit');
    const panel = page.locator('.place-panel');
    await expect(panel.locator('[name=noTrip]'), 'a reys unless the owner says not').not.toBeChecked();
    await panel.locator('[data-num]').fill('300');
    await panel.locator('[name=noTrip]').check(); // a filling station: listed apart in the Telegram reports
    await panel.locator('[type=submit]').click();
    await expect(row).toContainText('reys emas');
    await expect(row).toHaveAttribute('title', /300 m/);
    expect((await owner.get('/api/places')).data.find((x) => x.id === p.id).countsTrip).toBe(false);
    await page.click('#plEdit');
    await expect(panel.locator('[name=noTrip]')).toBeChecked();
    await page.keyboard.press('Escape');

    await v.click();
    await expect(page).toHaveURL(new RegExp(`#/transport/${FLEET.parked}`));
  });

  test('a yard place (TBB Hovli-2): no yard checkbox, editing keeps it a yard, never a reys, a truck there is "Hovlida"', async ({ page, signIn, owner }) => {
    const p = await sitePlace(owner, { yard: true });
    const y = yesterday();
    await signIn('owner', `joylar?from=${y}&to=${y}&place=${p.id}`);
    await page.click('#plEdit');
    const panel = page.locator('.place-panel');
    await expect(panel.locator('[name=yard]'), 'the user removed the yard checkbox').toHaveCount(0);
    await expect(panel.locator('[name=noTrip]'), 'a yard is never a reys').toBeChecked();
    await expect(panel.locator('[name=noTrip]')).toBeDisabled();
    await panel.locator('[data-num]').fill('200');
    await panel.locator('[type=submit]').click();
    await expect(page.locator(`#plTable tr[data-id="${p.id}"]`)).toContainText('hovli');
    await expect(page.locator(`#plTable tr[data-id="${p.id}"]`)).toHaveAttribute('title', /200 m/);
    const saved = (await owner.get('/api/places')).data.find((x) => x.id === p.id);
    expect([saved.yard, saved.countsTrip], 'saving the form keeps the yard').toEqual([true, false]);
    expect((await owner.get('/api/vehicles')).data.find((v) => v.id === FLEET.parked).yard, 'the excavator stands there').toBe(p.name);

    await page.goto('/#/xarita');
    const row = page.locator(`.vrow[data-id="${FLEET.parked}"]`);
    await expect(page.locator('#vlist [role=group]', { hasText: 'Hovlida' }).locator(`[data-id="${FLEET.parked}"]`), 'among those in the yards').toHaveCount(1);
    await expect(row.locator('.vwhere')).toContainText(p.name);
    const label = page.locator('.place-mark.is-yard .place-label', { hasText: p.name });
    await expect(label, 'drawn in the main yard\'s colour').toHaveCount(1);
    expect(await label.evaluate((e) => getComputedStyle(e).backgroundColor)).toBe(await page.locator('.yard-label').evaluate((e) => getComputedStyle(e).backgroundColor));

  });

  test('a truck in a yard place is in the yard everywhere: the yard list, today\'s count, the Darvoza page', async ({ page, signIn, owner }) => {
    const p = await sitePlace(owner, { yard: true });
    const y = (await owner.get('/api/yard')).data;
    const other = y.others.find((o) => o.id === p.id);
    expect(other?.name).toBe(p.name);
    const row = other.list.find((x) => x.vehicleId === FLEET.parked);
    expect(row, 'the excavator stands there').toMatchObject({ fleet: true, gpsInYard: true });
    expect(row.since).toBeLessThanOrEqual(Date.now());
    const listed = [...y.inside, ...y.gpsOnly, ...y.others.flatMap((o) => o.list)].map((x) => x.key);
    expect(new Set(listed).size, 'nobody is in two yards').toBe(listed.length);
    expect(y.fleet).toBe(y.inside.filter((x) => x.fleet).length + y.gpsOnly.length + y.others.reduce((n, o) => n + o.list.length, 0));
    expect((await owner.get('/api/today')).data.insideFleet, 'the tile counts both yards').toBe(y.fleet);

    await signIn('owner', 'darvoza');
    const group = page.locator('#inside .yard-box', { hasText: p.name });
    await expect(group.locator('.count')).toHaveText(String(other.list.length));
    await expect(page.locator('#inside .yard-box').first(), 'the main yard first').toContainText(y.main);
    await expect(page.locator('#inside .yard-truck', { hasText: row.label })).toHaveCount(1);
    await expect(page.locator('#insideCount'), 'ours, as on Bugun; visitors have a box and a count of their own').toHaveText(String(y.fleet));
  });

  test('an ordinary place stays one when its form is saved', async ({ page, signIn, owner }) => {
    const p = await sitePlace(owner);
    await signIn('owner', `joylar?place=${p.id}`);
    await page.click('#plEdit');
    const panel = page.locator('.place-panel');
    await expect(panel.locator('[name=noTrip]'), 'not a yard: the owner says whether it is a reys').toBeEnabled();
    await panel.locator('[type=submit]').click();
    await expect(page.locator(`#plTable tr[data-id="${p.id}"]`)).not.toContainText('hovli');
    expect((await owner.get('/api/places')).data.find((x) => x.id === p.id).yard).toBe(false);
  });

  test('dispatcher: reads, no edit button', async ({ page, signIn, owner }) => {
    const p = await sitePlace(owner);
    await signIn('dispatcher', `joylar?place=${p.id}`);
    await expect(page.locator('#plDetail h2')).toHaveText(p.name);
    await expect(page.locator('#plEdit')).toHaveCount(0);
  });

  test('the period is kept in the URL', async ({ page, signIn, owner }) => {
    await sitePlace(owner);
    await signIn('owner', 'joylar');
    await page.click('#plRangeCtl summary');
    await page.click('#plRangeCtl [data-p=d7]');
    await expect(page).toHaveURL(new RegExp(`from=${addDays(tashkentDay(), -6)}`));
  });
});

test.describe('a truck standing where nothing is named ("Notanish joy")', () => {
  // A point no simulated truck stops at, far from the yard: nothing is named there.
  const SPOT = { lat: 41.1905, lng: 69.1203 };
  test.beforeEach(({ owner }) => owner.post('/api/alerts/ack-all')); // an earlier one of the same truck would fold the two into one line
  const stopAlert = (server) => alert(server, {
    type: 'unknown_stop', severity: 'warning', vehicleId: FLEET.mixer, title: 'Notanish joyda turibdi: 10 870 HAD', body: '14:05 dan beri turibdi (25 daqiqa) · 9 Bog\' ko\'chasi',
    data: { ...SPOT, since: Date.now() - 25 * 60e3, address: "9 Bog' ko'chasi", near: null, from: null, others: [], quiet: false, leftAt: null },
  });

  test('owner: from the alert to the map and to naming the place; a named place is not offered again', async ({ page, signIn, owner, server }) => {
    const id = stopAlert(server);
    await signIn('owner', 'ogohlantirish');
    const row = page.locator(`#alList [data-group=urgent] [data-id="${id}"]`);
    await expect(row).toContainText('Notanish joyda turibdi');
    await expect(row.locator('a[title=Xaritada]')).toHaveAttribute('href', `#/xarita?v=${FLEET.mixer}`);
    await row.locator('a[title="Joyni nomlash"]').click();

    const panel = page.locator('.place-panel');
    await expect(panel).toContainText('Yangi joy');
    await expect(panel).toContainText('Mashina shu yerda turgan');
    await expect(page.locator('#plMap path.place-draft')).toHaveCount(1);
    await expect.poll(async () => {
      const c = await page.locator('#plMap path.place-draft').boundingBox(), f = await panel.boundingBox();
      return c.x + c.width < f.x;
    }, 'the form does not lie over the point it is about').toBe(true);
    await expect(page, 'the point leaves the address: a reload does not open the form again').not.toHaveURL(/lat=/);
    const n = `Obyekt ${uid()}`;
    await panel.locator('[name=name]').fill(n);
    await panel.locator('[type=submit]').click();
    await expect(page.locator('#plTable', { hasText: n })).toBeVisible();
    const made = (await owner.get('/api/places')).data.find((p) => p.name === n);
    expect([made.lat, made.lng]).toEqual([SPOT.lat, SPOT.lng]);

    // The same link again: the place is there now, so it is shown, not named twice.
    // In "Barchasi": the simulated truck is elsewhere, so the server may have closed the alert by now.
    await page.goto(`${server.url}/#/ogohlantirish?state=all`);
    await page.locator(`#alList [data-id="${id}"] a[title="Joyni nomlash"]`).click();
    await expect(page.locator('#plTable tr.pl-selected')).toContainText(n);
    await expect(page.locator('.place-panel')).toHaveCount(0);
  });

  test('dispatcher: sees where it is, cannot name it', async ({ page, signIn, server }) => {
    const id = stopAlert(server);
    await signIn('dispatcher', 'ogohlantirish');
    const link = page.locator(`#alList [data-id="${id}"] a[href*="joylar"]`);
    await expect(link, 'the link does not promise what a dispatcher cannot do').toHaveAttribute('title', "Joyni ko'rish");
    await link.click();
    await expect(page.locator('#plMap path.place-draft')).toHaveCount(1);
    await expect(page.locator('.toast', { hasText: 'Joyga nomni rahbar beradi' })).toBeVisible();
    await expect(page.locator('.place-panel')).toHaveCount(0);
  });

  test('a broken point in the address is ignored', async ({ page, signIn }) => {
    await signIn('owner', 'joylar?lat=abc&lng=999');
    await expect(page.locator('#plTable')).toBeVisible();
    await expect(page.locator('.place-panel')).toHaveCount(0);
    await expect(page.locator('#plMap path.place-draft')).toHaveCount(0);
    await page.goto(`${page.url().split('#')[0]}#/joylar?lat=&lng=`); // empty is not 0,0
    await page.reload();
    await expect(page.locator('#plTable')).toBeVisible();
    await expect(page.locator('.place-panel')).toHaveCount(0);
    await expect(page.locator('#plMap path.place-draft')).toHaveCount(0);
  });
});

test.describe('truck page: the numbers of 14 days', () => {
  test('days worked and fuel per 100 km, the same as the API', async ({ page, signIn, dispatcher }) => {
    const y = yesterday(), from = addDays(y, -13);
    const s = (await dispatcher.get(`/api/vehicles/${FLEET.fuel}/summary?from=${from}&to=${y}`)).data;
    await signIn('dispatcher', `transport/${FLEET.fuel}?day=${y}`);
    await expect(page.locator('#avgTiles .fig').first()).toHaveText(`${s.activeDays}kunIshladi, ${s.utilization}%`);
    if (s.fuelPer100 != null) await expect(page.locator('#tileFuel100')).toHaveText(new RegExp(`^${s.fuelPer100.toFixed(1)}L/100 km`));
  });

  test('no fuel sensor: nothing about fuel, not a zero', async ({ page, signIn }) => {
    await signIn('dispatcher', `transport/${FLEET.mixer}`);
    await expect(page.locator('#tileUse')).toBeVisible();
    await expect(page.locator('#tileFuel100')).toHaveCount(0);
  });

  test('the numbers failing to load does not break the page', async ({ page, signIn }) => {
    await page.route('**/api/vehicles/*/summary*', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' }));
    await signIn('dispatcher', `transport/${FLEET.fuel}`);
    await expect(page.locator('#dayNums')).toContainText('Reys');
    await expect(page.locator('#ch14 svg')).toBeVisible();
    await expect(page.locator('#avgTiles .fig')).toHaveCount(0);
  });
});
