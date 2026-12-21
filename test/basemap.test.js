'use strict';
// The map's own data (src/basemap.js): tiles out of one PMTiles file, and what happens without it.
// test/fixtures/yard.pmtiles: the streets around the yard, zoom 12-15. © OpenStreetMap contributors (ODbL).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const { createBasemap } = require('../src/basemap');

const FIXTURE = path.join(__dirname, 'fixtures', 'yard.pmtiles');
const YARD = { z: 15, x: 22695, y: 12253 }; // the tile the yard stands on

function rig(t, { file = FIXTURE } = {}) {
  const logs = [];
  let time = 0;
  const basemap = createBasemap({ file, log: { info: (m) => logs.push(m), warn: (m) => logs.push(`WARN ${m}`) }, now: () => time });
  const server = http.createServer((req, res) => {
    const [v, z, x, y] = req.url.split('/').slice(1);
    basemap.serve(req, res, { v, z, x, y }).catch((e) => { res.statusCode = e.status || 500; res.end(); });
  });
  t.after(() => server.close());
  const get = (p) => new Promise((resolve, reject) => {
    // http, not fetch: fetch would unpack the body
    const go = () => http.get({ port: server.address().port, path: p }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    }).on('error', reject);
    if (server.listening) go(); else server.listen(0, '127.0.0.1', go);
  });
  return { basemap, get, logs, wait: (ms) => { time += ms; } };
}

test('a tile comes as it lies in the file: gzipped, to be kept for good', async (t) => {
  const r = rig(t);
  await r.basemap.ready();
  const v = r.basemap.version();
  assert.match(v, /^[0-9a-z]+$/);
  const res = await r.get(`/${v}/${YARD.z}/${YARD.x}/${YARD.y}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/x-protobuf');
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.equal(res.headers['cache-control'], 'private, max-age=31536000, immutable');
  assert.equal(Number(res.headers['content-length']), res.body.length);
  const data = zlib.gunzipSync(res.body);
  for (const word of ['roads', 'buildings', "Uysozlar 2-o'tish ko'chasi"]) assert.ok(data.includes(word), word);
});

test('an address of an older file is answered but not kept; places outside the file are empty', async (t) => {
  const r = rig(t);
  await r.basemap.ready();
  const old = await r.get(`/older/${YARD.z}/${YARD.x}/${YARD.y}`);
  assert.equal(old.status, 200);
  assert.equal(old.headers['cache-control'], 'no-store');
  const v = r.basemap.version();
  assert.equal((await r.get(`/${v}/15/0/0`)).status, 204);
  assert.equal((await r.get(`/${v}/2/1/1`)).status, 204, 'a zoom the file does not hold');
  for (const bad of ['15/40000/1', '15/1/40000', '23/1/1', 'a/1/1', '15/-1/1', '15/1/1.5', '15/1/99999999']) {
    assert.equal((await r.get(`/${v}/${bad}`)).status, 404, bad);
  }
});

test('without a file there is no version; a file put there later is noticed within a minute, a removed one too', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'basemap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'basemap.pmtiles');
  const r = rig(t, { file });
  await r.basemap.ready();
  assert.equal(r.basemap.version(), null);
  assert.equal((await r.get(`/x/${YARD.z}/${YARD.x}/${YARD.y}`)).status, 404);

  fs.copyFileSync(FIXTURE, file);
  await r.basemap.ready();
  assert.equal(r.basemap.version(), null, 'not looked at again yet');
  r.wait(60_000);
  await r.basemap.ready();
  const first = r.basemap.version();
  assert.ok(first);

  // A new file under the same name: another version, and tiles keep coming.
  fs.copyFileSync(FIXTURE, `${file}.new`);
  fs.utimesSync(`${file}.new`, new Date(), new Date(Date.now() + 5000));
  fs.renameSync(`${file}.new`, file);
  r.wait(60_000);
  await r.basemap.ready();
  assert.notEqual(r.basemap.version(), first);
  assert.equal((await r.get(`/${r.basemap.version()}/${YARD.z}/${YARD.x}/${YARD.y}`)).status, 200);

  fs.rmSync(file);
  r.wait(60_000);
  await r.basemap.ready();
  assert.equal(r.basemap.version(), null);
});

test('a broken file: said once in the log, and the map goes on without it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'basemap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'basemap.pmtiles');
  fs.writeFileSync(file, Buffer.alloc(20_000, 7));
  const r = rig(t, { file });
  for (let i = 0; i < 3; i++) { await r.basemap.ready(); r.wait(60_000); }
  assert.equal(r.basemap.version(), null);
  assert.equal(r.logs.filter((l) => l.startsWith('WARN')).length, 1, r.logs.join('\n'));
});
