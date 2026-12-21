'use strict';
/**
 * The map's data (OpenStreetMap: streets, houses, water, names), served from one file on this machine. The browser draws
 * it in our own style (public/js/basemap.js). The file is a PMTiles archive cut from Protomaps' free daily build by
 * scripts/basemap.sh; it holds small gzipped pieces ("tiles") and an index of where each one is.
 *
 * Without the file there is no version, and the pages show OpenStreetMap's ready-made pictures (src/tiles.js) as before.
 */
const fs = require('node:fs');
const { PMTiles, zxyToTileId, findTile } = require('pmtiles');
const { httpError } = require('./auth');

const GZIP = 2; // pmtiles' Compression.Gzip
const CHECK_MS = 60_000; // how soon a new file is noticed
const MAX_DEPTH = 4; // the format's own limit: a root index and up to 3 below it

function createBasemap({ file, log = console, now = Date.now }) {
  let open = null; // { version, fd, tiles, header }
  let checkedAt = -Infinity;
  let checking = null;

  const read = (fd, offset, length) => new Promise((resolve, reject) => {
    const b = Buffer.alloc(length);
    fs.read(fd, b, 0, length, offset, (e, n) => (e ? reject(e) : n < length ? reject(new Error('the map file ends early')) : resolve(b)));
  });

  async function look() {
    let st;
    try { st = fs.statSync(file); } catch { st = null; }
    const version = st?.isFile() ? `${st.size.toString(36)}${Math.floor(st.mtimeMs).toString(36)}` : null;
    if (version === (open?.version ?? null)) return;
    let next = null;
    if (version) {
      const fd = fs.openSync(file, 'r');
      const source = { getKey: () => version, getBytes: async (offset, length) => {
        // The library asks for the first 16 KB at once, which a small file may not have.
        const b = await read(fd, offset, Math.min(length, st.size - offset));
        return { data: b.buffer.slice(b.byteOffset, b.byteOffset + b.length) };
      } };
      try {
        const tiles = new PMTiles(source);
        const header = await tiles.getHeader();
        if (header.tileType !== 1) throw new Error('its tiles are pictures, not map data');
        next = { version, fd, tiles, header };
        log.info?.(`map data: ${file}, ${Math.round(st.size / 1e6)} MB, zoom ${header.minZoom}-${header.maxZoom}`);
      } catch (e) {
        fs.closeSync(fd);
        log.warn?.(`map data: ${file} can't be read (${e.message}), the map shows OpenStreetMap's pictures`);
        next = { version, broken: true };
      }
    }
    const old = open;
    open = next;
    if (old?.fd !== undefined) setTimeout(() => fs.close(old.fd, () => {}), 10_000).unref(); // reads under way finish first
  }

  /** The file open now, looked at again at most once a minute. */
  async function current() {
    if (now() - checkedAt >= CHECK_MS) {
      checking ||= look().finally(() => { checkedAt = now(); checking = null; });
      await checking;
    }
    return open && !open.broken ? open : null;
  }

  async function tile(at, z, x, y) {
    const { tiles, header, fd } = at;
    if (z < header.minZoom || z > header.maxZoom) return null;
    const id = zxyToTileId(z, x, y);
    let offset = header.rootDirectoryOffset;
    let length = header.rootDirectoryLength;
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      const entry = findTile(await tiles.cache.getDirectory(tiles.source, offset, length, header), id);
      if (!entry) return null;
      if (entry.runLength > 0) return read(fd, header.tileDataOffset + entry.offset, entry.length);
      offset = header.leafDirectoryOffset + entry.offset;
      length = entry.length;
    }
    throw new Error('the map file is damaged');
  }

  return {
    /** Looks at the file for the first time: once done, version() knows. */
    ready: () => current(),
    /** Part of the tiles' address, so a new file is asked for afresh; null without a usable file. */
    version() {
      current().catch((e) => log.warn?.(`map data: ${e.message}`));
      return open && !open.broken ? open.version : null;
    },

    async serve(req, res, params) {
      const [z, x, y] = [params.z, params.x, params.y].map((v) => (/^\d{1,7}$/.test(v) ? Number(v) : NaN));
      const at = await current();
      if (!at || !(z <= 22 && x < 2 ** z && y < 2 ** z)) throw httpError(404, 'Topilmadi');
      const body = await tile(at, z, x, y);
      // A page open since before the file was replaced asks at the old address: answered, but not to be kept.
      res.setHeader('Cache-Control', params.v === at.version ? 'private, max-age=31536000, immutable' : 'no-store');
      if (!body) { res.statusCode = 204; return void res.end(); } // outside the area the file covers
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/x-protobuf');
      if (at.header.tileCompression === GZIP) res.setHeader('Content-Encoding', 'gzip'); // sent as it lies in the file
      res.setHeader('Content-Length', body.length);
      res.end(body);
    },
  };
}

module.exports = { createBasemap };
