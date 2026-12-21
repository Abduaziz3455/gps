// The map under the trucks: OpenStreetMap's data drawn in our own quiet style, like a navigator. Streets with their names
// and one-way arrows, water, parks, houses with their numbers close up; no shops, footpaths or borders to look past. The
// data is one file on our own server (src/basemap.js), so there is no key, no fee and no other service to wait for.
// MapLibre draws it (1 MB, fetched when a map first opens) as a layer under Leaflet's trucks and places. Without the file,
// or on a phone that can't draw it, map.js keeps OpenStreetMap's ready-made pictures.
/* global L */

const LIGHT = {
  land: '#f3f1ec', built: '#eeebe4', industry: '#e8e6e3', airport: '#e3e7ee', runway: '#cdd4df', green: '#cbe7bb', water: '#9dd3f4', house: '#e0dacf', houseEdge: '#cdc6b8',
  street: '#ffffff', streetEdge: '#d5d0c5', main: '#ffeaa3', mainEdge: '#e0c878', highway: '#ffd46b', highwayEdge: '#d9a83c', path: '#ffffff', rail: '#b9b6b0', railGap: '#f3f1ec',
  text: '#4d4b46', halo: '#ffffff', place: '#1f2225', quarter: '#77736a', district: '#8a7f9c', waterText: '#2f7dac', number: '#8a857a', arrow: '#9d988d',
};
// By night the map steps back further: zoomed out only the big roads show, dimly, and they brighten as the map comes
// closer and the street a truck is on matters. The trucks, yards and places are what is lit.
const lit = (far, near) => ['interpolate', ['linear'], ['zoom'], 11, far, 14, near];
const DARK = {
  land: '#141a22', built: '#161d26', industry: '#181f29', airport: '#1b232e', runway: '#2a3442', green: '#172a27', water: '#143349', house: '#1b242f', houseEdge: '#232d39',
  street: lit('#262f3b', '#2f3a48'), streetEdge: '#10151c', main: lit('#2f3a48', '#5b6d88'), mainEdge: '#10151c', highway: lit('#46546a', '#7b90af'), highwayEdge: '#10151c', path: '#2a3441', rail: '#36414f', railGap: '#141a22',
  text: '#c3cedb', halo: '#141a22', place: '#c9d2dc', quarter: '#76838f', district: '#7f7a94', waterText: '#5b9cc4', number: '#7a8798', arrow: '#9fb0c5',
};

/** Pixels by zoom: [[zoom, width], …]. Roads grow with the map, so close up a road is as wide as it is. */
const grow = (stops, base = 1.5) => ['interpolate', ['exponential', base], ['zoom'], ...stops.flat()];
const linear = (...stops) => ['interpolate', ['linear'], ['zoom'], ...stops];
const wider = (stops, by) => stops.map(([z, w]) => [z, w + by]);

const HIGHWAY = [[5, 0.8], [9, 2], [12, 5], [14, 9], [17, 32]];
const MAIN = [[7, 0.5], [10, 1.6], [12, 4], [14, 8], [17, 28]];
const SECOND = [[9, 0.4], [11, 1.4], [13, 4.4], [15, 10], [17, 23]];
const STREET = [[11.5, 0.3], [13, 1.8], [15, 7.5], [17, 18]];
const YARD = [[13, 0.4], [15, 3], [17, 9]];

// Tashkent's districts: the data has their borders but no names for them, and they are how people say where a truck is.
const DISTRICTS = [
  ['Yunusobod', 41.3515, 69.2990], ["Mirzo Ulug'bek", 41.3331, 69.3499], ['Yashnobod', 41.2882, 69.3309], ['Mirobod', 41.2827, 69.2933],
  ['Yakkasaroy', 41.2846, 69.2530], ['Chilonzor', 41.2847, 69.2152], ['Uchtepa', 41.3044, 69.1603], ['Shayxontohur', 41.3238, 69.2034],
  ['Olmazor', 41.3621, 69.2266], ['Sergeli', 41.2465, 69.2369], ['Yangihayot', 41.1889, 69.2152], ['Bektemir', 41.2281, 69.3206],
];

const NAME = ['coalesce', ['get', 'name'], ['get', 'name:ru'], ['get', 'name:en']];
const is = (key, ...values) => ['in', ['get', key], ['literal', values]];
const not = (filter) => ['!', filter];
// Drawn with the phone's own font. MapLibre takes the weight from the first name, which no phone has.
const font = (weight) => [`TBB ${weight}`, 'system-ui', '-apple-system', 'Roboto', 'Segoe UI', 'sans-serif'];

/** The style for a theme, from the ground up. `tiles`: a tile's address. Zooms are MapLibre's: one less than Leaflet's. */
export function basemapStyle(dark, tiles) {
  const c = dark ? DARK : LIGHT;
  const layer = (id, type, sourceLayer, filter, paint, more = {}) => ({ id, type, source: 'osm', 'source-layer': sourceLayer, ...(filter ? { filter } : {}), paint, ...more });
  const line = (id, filter, stops, color, minzoom) => layer(id, 'line', 'roads', filter, { 'line-color': color, 'line-width': grow(stops) },
    { minzoom, layout: { 'line-cap': 'round', 'line-join': 'round' } });
  const label = (id, sourceLayer, filter, color, layout, more = {}) => layer(id, 'symbol', sourceLayer, filter,
    { 'text-color': color, 'text-halo-color': c.halo, 'text-halo-width': 1.6 }, { ...more, layout: { 'text-font': font('Medium'), 'text-field': NAME, ...layout } });
  const along = { 'symbol-placement': 'line', 'symbol-spacing': 220, 'text-max-angle': 40, 'text-padding': 3 };

  const highway = ['any', is('kind', 'highway'), is('kind_detail', 'motorway', 'trunk', 'motorway_link', 'trunk_link')];
  const main = is('kind_detail', 'primary', 'primary_link', 'secondary', 'secondary_link');
  const second = is('kind_detail', 'tertiary', 'tertiary_link');
  const yard = is('kind_detail', 'service');
  const street = ['all', not(yard), ['any', is('kind', 'minor_road'), is('kind_detail', 'living_street', 'unclassified', 'residential', 'track')]];
  const path = is('kind_detail', 'pedestrian', 'footway', 'path');
  const rail = ['all', is('kind', 'rail'), is('kind_detail', 'rail')];
  const railMain = ['all', rail, not(['has', 'service'])];
  const area = ['==', ['geometry-type'], 'Polygon'];
  const flow = ['==', ['geometry-type'], 'LineString'];
  const sign = (id) => (dark ? `${id}-dark` : id);

  return {
    version: 8,
    sources: {
      osm: { type: 'vector', tiles: [tiles], maxzoom: 15, attribution: '&copy; OpenStreetMap' },
      districts: { type: 'geojson', data: { type: 'FeatureCollection', features: DISTRICTS.map(([name, lat, lng]) => ({ type: 'Feature', properties: { name }, geometry: { type: 'Point', coordinates: [lng, lat] } })) } },
    },
    layers: [
      { id: 'land', type: 'background', paint: { 'background-color': c.land } },
      layer('built', 'fill', 'landuse', is('kind', 'residential'), { 'fill-color': c.built }, { minzoom: 9 }),
      layer('industry', 'fill', 'landuse', is('kind', 'industrial', 'railway', 'quarry', 'military', 'commercial'), { 'fill-color': c.industry }, { minzoom: 9 }),
      layer('airport', 'fill', 'landuse', is('kind', 'aerodrome'), { 'fill-color': c.airport }),
      layer('green', 'fill', 'landuse', is('kind', 'park', 'wood', 'forest', 'garden', 'nature_reserve', 'national_park', 'protected_area', 'cemetery', 'golf_course', 'zoo', 'recreation_ground', 'village_green', 'allotments', 'orchard'),
        { 'fill-color': c.green, 'fill-opacity': linear(6, 0.4, 11, 1) }),
      layer('lawn', 'fill', 'landuse', is('kind', 'grass', 'pitch', 'meadow', 'scrub', 'stadium'), { 'fill-color': c.green, 'fill-opacity': 0.55 }, { minzoom: 13 }),
      layer('water', 'fill', 'water', area, { 'fill-color': c.water }),
      layer('river', 'line', 'water', ['all', flow, dark ? ['any', is('kind', 'river'), ['>=', ['zoom'], 12.5]] : is('kind', 'river', 'canal'), is('kind', 'river', 'canal')], { 'line-color': c.water, 'line-width': grow([[8, 0.8], [12, 2], [16, 8]]) }),
      layer('stream', 'line', 'water', ['all', flow, not(is('kind', 'river', 'canal'))], { 'line-color': c.water, 'line-width': grow([[12, 0.6], [16, 3]]) }, { minzoom: 13 }),
      layer('runway', 'line', 'roads', is('kind_detail', 'runway'), { 'line-color': c.runway, 'line-width': grow([[10, 1.5], [13, 8], [16, 50]]) }, { minzoom: 10 }),

      layer('house', 'fill', 'buildings', is('kind', 'building'), { 'fill-color': c.house, 'fill-outline-color': c.houseEdge, 'fill-opacity': linear(13.2, 0, 14, 1) }, { minzoom: 13.2 }),

      line('path', path, [[15, 0.8], [17, 4]], c.path, 15),
      line('yard-edge', yard, wider(YARD, 1), c.streetEdge, 14.5),
      line('street-edge', street, wider(STREET, 1.2), c.streetEdge, 12.5),
      line('second-edge', second, wider(SECOND, 1.4), c.streetEdge, dark ? 12 : 11),
      line('main-edge', main, wider(MAIN, 1.6), c.mainEdge, 10),
      line('highway-edge', highway, wider(HIGHWAY, 1.6), c.highwayEdge, 8),
      line('yard', yard, YARD, c.street, 13.5),
      line('street', street, STREET, c.street, dark ? 13 : 11.5),
      line('second', second, SECOND, c.street, dark ? 12 : 9),
      line('main', main, MAIN, c.main, 7),
      line('highway', highway, HIGHWAY, c.highway, 4),
      // The railway as on paper maps: a grey line with light gaps. The sidings of goods yards only close up.
      layer('siding', 'line', 'roads', ['all', rail, ['has', 'service']], { 'line-color': c.rail, 'line-width': linear(14, 0.5, 16, 1.2), 'line-opacity': 0.8 }, { minzoom: 14 }),
      layer('rail', 'line', 'roads', railMain, { 'line-color': c.rail, 'line-width': grow([[9, 0.8], [15, 3]]) }, { minzoom: 9 }),
      layer('rail-gap', 'line', 'roads', railMain, { 'line-color': c.railGap, 'line-width': grow([[12, 0.8], [15, 1.6]]), 'line-dasharray': [6, 6] }, { minzoom: 12 }),

      // Names. Where two would overlap, the one lower in this list stays.
      label('number', 'buildings', ['has', 'addr_housenumber'], c.number, { 'text-field': ['get', 'addr_housenumber'], 'text-font': font('Regular'), 'text-size': linear(16, 11, 18, 13), 'text-padding': 3 }, { minzoom: 15.8 }),
      label('oneway', 'roads', ['all', is('oneway', 'yes', '1', 'true'), not(path), not(is('kind', 'rail'))], c.arrow,
        { ...along, 'text-field': '→', 'symbol-spacing': 120, 'text-size': 15, 'text-keep-upright': false, 'text-offset': [0, -0.08] }, { minzoom: 15 }),
      label('quarter', 'places', is('kind', 'neighbourhood', 'macrohood'), c.quarter, { 'text-size': 12, 'text-max-width': 7, 'text-padding': 16 }, { minzoom: 13, maxzoom: 16 }),
      label('river-name', 'water', flow, c.waterText, { ...along, 'text-size': 12 }, { minzoom: 12 }),
      label('water-name', 'water', ['==', ['geometry-type'], 'Point'], c.waterText, { 'text-size': 12, 'text-max-width': 7 }, { minzoom: 11 }),
      layer('sign', 'symbol', 'pois', ['any', is('kind', 'fuel'), ['all', is('kind', 'station'), ['has', 'name']]], { 'text-color': c.quarter, 'text-halo-color': c.halo, 'text-halo-width': 1.6 }, { minzoom: 13.5,
        layout: { 'icon-image': ['case', is('kind', 'fuel'), sign('fuel'), 'station'], 'icon-padding': 4, 'text-font': font('Medium'), 'text-field': ['step', ['zoom'], '', 14.8, NAME], 'text-size': 11,
          'text-anchor': 'top', 'text-offset': [0, 0.95], 'text-max-width': 8, 'text-optional': true } }),
      label('street-name', 'roads', street, c.text, { ...along, 'text-size': linear(14, 11, 17, 14) }, { minzoom: 14 }),
      label('second-name', 'roads', second, c.text, { ...along, 'text-size': linear(12, 11, 17, 15) }, { minzoom: 12.5 }),
      label('main-name', 'roads', ['any', highway, main], c.text, { ...along, 'text-size': linear(11, 11, 17, 16) }, { minzoom: 11.5 }),
      layer('airport-name', 'symbol', 'pois', is('kind', 'aerodrome'), { 'text-color': c.quarter, 'text-halo-color': c.halo, 'text-halo-width': 1.6 }, { minzoom: 9, maxzoom: 15,
        layout: { 'icon-image': 'plane', 'text-font': font('Medium'), 'text-field': ['step', ['zoom'], '', 12, NAME], 'text-size': 11.5, 'text-anchor': 'top', 'text-offset': [0, 1.05], 'text-max-width': 9, 'text-optional': true } }),
      label('village', 'places', ['all', is('kind', 'locality'), not(is('kind_detail', 'city', 'town'))], c.quarter, { 'text-size': linear(10, 11, 14, 15), 'text-max-width': 7, 'text-padding': 12 }, { minzoom: 10.5, maxzoom: 15 }),
      { ...label('district', 'districts', null, c.district, { 'text-font': font('Semibold'), 'text-transform': 'uppercase', 'text-letter-spacing': 0.06, 'text-size': linear(9.5, 10, 13, 13), 'text-max-width': 7, 'text-padding': 4 }, { minzoom: 9.8, maxzoom: 13.5 }), source: 'districts', 'source-layer': undefined },
      label('town', 'places', is('kind_detail', 'town'), c.place, { 'text-size': linear(7, 11, 13, 17), 'text-max-width': 7 }, { minzoom: 7, maxzoom: 14 }),
      label('city', 'places', is('kind_detail', 'city'), c.place, { 'text-font': font('Semibold'), 'text-size': linear(4, 12, 11, 21), 'text-max-width': 8 }, { maxzoom: 12 }),
    ].map((l) => { if (l['source-layer'] === undefined) delete l['source-layer']; return l; }),
  };
}

const SIGNS = {
  fuel: ['#4f8fc9', 5], 'fuel-dark': ['#4a7fb5', 5], station: ['#d64545', 9], plane: ['#7f8ba3', 9],
};
/** The few signs on the map: a filling station, a metro or railway station, the airport. Drawn here, so no picture files. */
export function basemapSign(id) {
  if (!SIGNS[id]) return null;
  const [color, corner] = SIGNS[id];
  const k = 2, size = 20, cv = document.createElement('canvas');
  cv.width = cv.height = size * k;
  const g = cv.getContext('2d');
  g.scale(k, k);
  g.beginPath();
  g.roundRect(1, 1, 18, 18, corner);
  g.fillStyle = color;
  g.fill();
  g.strokeStyle = g.fillStyle = '#fff';
  g.textAlign = 'center';
  if (id === 'station') {
    g.font = '700 11px system-ui, sans-serif';
    g.fillText('M', 10, 14);
  } else if (id === 'plane') {
    g.fill(new Path2D('M10 3.6c.7 0 1 .8 1 1.7v3l4.8 3v1.4L11 11.3v3l1.5 1.1v1L10 15.8l-2.500.6v-1L9 14.3v-3l-4.8 1.4v-1.4l4.8-3v-3c0-.9.3-1.7 1-1.7Z'));
  } else {
    g.fillRect(5.5, 5, 5.5, 10);
    g.fillStyle = color;
    g.fillRect(6.7, 6.3, 3.1, 2.7);
    g.lineWidth = 1.2;
    g.beginPath();
    g.moveTo(11, 9.5); g.lineTo(12.6, 9.5); g.lineTo(12.6, 13); g.arc(13.5, 13, 0.9, Math.PI, 0, true); g.lineTo(14.4, 7.5); g.lineTo(12.7, 5.7);
    g.stroke();
  }
  return { image: g.getImageData(0, 0, size * k, size * k), pixelRatio: k };
}

let drawable = null;
/** Whether this phone or computer draws maps well: WebGL 2 on a real graphics chip. */
export function canDraw() {
  if (drawable === null) {
    const gl = document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: true });
    drawable = !!gl;
    gl?.getExtension('WEBGL_lose_context')?.loseContext(); // a page may hold only a few
  }
  return drawable;
}

// Next to this file's folder on the site and in the mini app alike (server.js).
const FILES = { maplibre: 'maplibre/maplibre-gl.js', worker: 'maplibre/maplibre-gl-worker.js', leaflet: 'maplibre-leaflet/leaflet-maplibre-gl.js' };
const at = (file) => new URL(`../vendor/${file}`, import.meta.url).href;

let loading = null;
/** MapLibre and the layer that puts it under Leaflet, which finds it as the global maplibregl. */
function loadMaplibre() {
  loading ||= import(at(FILES.maplibre)).then((gl) => new Promise((resolve, reject) => {
    window.maplibregl = gl;
    gl.setWorkerUrl(at(FILES.worker));
    const js = Object.assign(document.createElement('script'), { src: at(FILES.leaflet), onload: resolve });
    js.onerror = () => { js.remove(); reject(new Error('the map layer did not load')); };
    document.head.append(js);
  })).catch((e) => { loading = null; throw e; });
  return loading;
}

const RETRIES = 3;

/**
 * Puts the drawn map under a Leaflet map. Returns setDark(dark), for when the theme changes. `failed` is called, once,
 * if the map can't be drawn after all; nothing of this one is left on the map then.
 */
export function addBasemap(map, { version, dark, failed }) {
  const tiles = `${location.origin}/api/basemap/${version}/{z}/{x}/{y}`;
  let gone = false;
  map.once('unload', () => { gone = true; });
  // Until the first streets are drawn, the ground's colour.
  const ground = () => { map.getContainer().style.background = (dark ? DARK : LIGHT).land; };
  ground();
  // Drawn, not made of pictures: sharp at any zoom. So on a phone it stays where the fingers leave it, and opens exactly
  // around the trucks. (A mouse wheel needs whole steps: without them Leaflet moves a tenth of a zoom a notch.)
  const steps = map.options.zoomSnap;
  if (matchMedia('(pointer: coarse)').matches) map.options.zoomSnap = 0;
  let layer = null;
  loadMaplibre().then(() => {
    if (gone) return;
    layer = L.maplibreGL({ style: basemapStyle(dark, tiles), pixelRatio: Math.min(devicePixelRatio || 1, 2), renderWorldCopies: false }).addTo(map);
    const gl = layer.getMaplibreMap();
    gl.setMissingStyleImageResolver((id) => {
      const sign = basemapSign(id);
      if (sign && !gl.hasImage(id)) gl.addImage(id, sign.image, { pixelRatio: sign.pixelRatio });
    });
    // MapLibre does not ask again for a tile that failed: one lost request would leave a hole until the map moves.
    const tries = new Map();
    gl.on('error', (e) => {
      const t = e.tile?.tileID?.canonical;
      if (!t) return void console.warn('map:', e.error?.message);
      const key = `${t.z}/${t.x}/${t.y}`;
      const n = (tries.get(key) || 0) + 1;
      tries.set(key, n);
      if (n <= RETRIES) setTimeout(() => { if (!gone) gl.refreshTiles('osm', [{ z: t.z, x: t.x, y: t.y }]); }, 1500 * n);
    });
  }).catch((e) => {
    console.warn('map:', e.message);
    if (gone) return;
    if (layer) map.removeLayer(layer);
    layer = null;
    map.getContainer().style.background = '';
    map.options.zoomSnap = steps;
    map.setZoom(Math.round(map.getZoom()), { animate: false }); // pictures are blurred between whole zooms
    failed();
  });
  return (now) => {
    if (now === dark) return;
    dark = now;
    ground();
    layer?.getMaplibreMap()?.setStyle(basemapStyle(dark, tiles));
  };
}

/** Has the browser keep MapLibre's files, so the first map opens at once. Only fetched: nothing runs. */
export function fetchAhead() {
  if (canDraw()) for (const file of Object.values(FILES)) fetch(at(file), { priority: 'low' }).catch(() => {});
}
