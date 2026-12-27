/**
 * Checks of js/storefront.js (the venue's building as a small 3D model, from the open buildings files) on made-up
 * shapes and on the real files: the City of Paris file (data/map/buildings.json) and, as the card of js/ui/storefront.js
 * reads them, the IGN BD TOPO tiles of Paris and the inner ring through js/buildings.js. Run with
 * `node dev/test-storefront.mjs`.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  KIND, FIND_METRES, CONTEXT_METRES, metresPerDegree, toLocal, insidePoly, nearestOnSegment, nearestFacade, ringArea2,
  baseRing, clipRing, clipPoly, triangulate, buildFootprintIndex, footprintsNear, findFootprint, buildStorefrontMesh,
  storefrontModel, storefrontAsset,
} from '../js/storefront.js';
import { makeLoader, loadBuildingsNear, PARIS_FILE } from '../js/buildings.js';

/** The veggie-map folder. @type {string} */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** @type {number} */
let passed = 0;
/** @type {number} */
let failed = 0;

/**
 * Compare a value with the expected one and count the result.
 * @param {string} name What is checked.
 * @param {unknown} got The value.
 * @param {unknown} want The expected value.
 * @returns {void}
 */
function check(name, got, want) {
  /** @type {boolean} */
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) passed += 1;
  else {
    failed += 1;
    console.log(`  FAILED ${name}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
  }
}

/**
 * Round a number to some decimals, for comparisons.
 * @param {number} value The number.
 * @param {number} [digits] Decimals to keep.
 * @returns {number} The rounded number.
 */
function round(value, digits = 2) {
  /** @type {number} */
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

/**
 * Add up the area of some triangles.
 * @param {Array<Array<[number, number]>>} triangles The triangles.
 * @returns {number} Their total area.
 */
function areaOf(triangles) {
  return triangles.reduce((sum, t) => sum + ringArea2(t) / 2, 0);
}

/** Latitude of the made-up blocks. @type {number} */
const LAT0 = 48.8655;
/** Longitude of the made-up blocks. @type {number} */
const LON0 = 2.3725;
/** Metres per degree there. @type {{x: number, y: number}} */
const SCALE = metresPerDegree(LAT0);

/**
 * Turn local metres around the made-up origin into [lon, lat].
 * @param {number} x East metres.
 * @param {number} y North metres.
 * @returns {[number, number]} [lon, lat].
 */
function at(x, y) {
  return [LON0 + x / SCALE.x, LAT0 + y / SCALE.y];
}

/**
 * Make a buildings-file feature from a rectangle in local metres.
 * @param {number} x0 West edge.
 * @param {number} y0 South edge.
 * @param {number} x1 East edge.
 * @param {number} y1 North edge.
 * @param {number} h Height.
 * @returns {Record<string, any>} The feature, outer ring counter-clockwise and closed.
 */
function block(x0, y0, x1, y1, h) {
  return { type: 'Feature', properties: { h }, geometry: { type: 'Polygon', coordinates: [[at(x0, y0), at(x1, y0), at(x1, y1), at(x0, y1), at(x0, y0)]] } };
}

// ---- geometry ----
check('a degree of longitude is shorter than one of latitude in Paris', [round(SCALE.x, -2), round(SCALE.y, -2)], [73200, 111100]);
check('toLocal gives metres from the origin', toLocal(...at(30, -12), [LON0, LAT0]).map((v) => round(v, 3)), [30, -12]);
/** @type {Array<Array<[number, number]>>} */
const squareWithHole = [[[0, 0], [10, 0], [10, 10], [0, 10]], [[3, 3], [3, 7], [7, 7], [7, 3]]];
check('insidePoly: in the block, in its courtyard, outside', [insidePoly(squareWithHole, 1, 1), insidePoly(squareWithHole, 5, 5), insidePoly(squareWithHole, 12, 5)], [true, false, false]);
check('nearestOnSegment clamps to the ends', [nearestOnSegment(-3, 4, 0, 0, 10, 0).distance, nearestOnSegment(5, 2, 0, 0, 10, 0).distance], [5, 2]);
/** @type {ReturnType<typeof nearestFacade>} */
const facade = nearestFacade([squareWithHole], 4, -3);
check('the nearest facade is the south edge, facing south', facade && [facade.px, facade.py, facade.nx, Math.abs(facade.ny) < 1e-12 ? 0 : facade.ny, facade.distance], [4, 0, 0, -1, 3]);
check('a courtyard wall is never the facade', (() => { const f = nearestFacade([squareWithHole], 5, 5); return f && f.distance; })(), 5);
check('the facade normal points out also for a clockwise ring', (() => { const f = nearestFacade([[[[0, 0], [0, 10], [10, 10], [10, 0]]]], 4, -3); return f && [f.nx, f.ny]; })(), [0, -1]);
check('the base is a counter-clockwise ring of the asked radius', (() => { const r = baseRing(40); return [r.length, round(Math.hypot(...r[7]), 6), ringArea2(r) > 0]; })(), [48, 40, true]);
check('clipRing keeps a square inside the base whole', clipRing([[0, 0], [10, 0], [10, 10], [0, 10]], baseRing(40)).length, 4);
check('clipRing cuts a long block at the base', round(Math.max(...clipRing([[0, -5], [200, -5], [200, 5], [0, 5]], baseRing(40)).map((p) => p[0])), 0), 40);
check('clipPoly drops a block off the base', clipPoly([[[100, 100], [110, 100], [110, 110]]], baseRing(40)), null);
check('triangulate: a square gives two triangles of its area', (() => { const t = triangulate([[[0, 0], [10, 0], [10, 10], [0, 10]]]); return [t.length, round(areaOf(t))]; })(), [2, 100]);
check('triangulate: an L shape keeps its area', round(areaOf(triangulate([[[0, 0], [10, 0], [10, 4], [4, 4], [4, 10], [0, 10]]]))), 64);
check('triangulate: a clockwise ring is turned first', round(areaOf(triangulate([[[0, 0], [0, 10], [10, 10], [10, 0]]]))), 100);
check('triangulate: a courtyard is left open', round(areaOf(triangulate(squareWithHole))), 84);
check('triangulate: two courtyards are left open', round(areaOf(triangulate([[[0, 0], [20, 0], [20, 10], [0, 10]], [[2, 2], [2, 8], [8, 8], [8, 2]], [[12, 2], [12, 8], [18, 8], [18, 2]]]))), 128);
check('triangulate: collinear corners are fine', round(areaOf(triangulate([[[0, 0], [5, 0], [10, 0], [10, 10], [5, 10], [0, 10]]]))), 100);
check('triangulate: a comb keeps its area', round(areaOf(triangulate([[[0, 0], [9, 0], [9, 6], [7, 6], [7, 2], [5, 2], [5, 6], [3, 6], [3, 2], [1, 2], [1, 6], [0, 6]]]))), 38);

// ---- finding a venue's block ----
/** @type {ReturnType<typeof buildFootprintIndex>} */
const index = buildFootprintIndex({
  type: 'FeatureCollection',
  features: [
    block(-10, 2, 10, 20, 21), // the venue's block: its south facade is 2 m north of the origin
    block(-10, -30, 10, -12, 15), // across the street
    block(14, 2, 30, 20, 27), // next door, east
    block(200, 200, 220, 220, 9), // far away
    { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[at(0, 0), at(1, 0), at(1, 1), at(0, 0)]] } }, // no height
    { type: 'Feature', properties: { h: 6 }, geometry: { type: 'Point', coordinates: at(0, 0) } }, // no footprint
  ],
});
check('the index keeps the blocks with a shape and a height', index.items.length, 4);
check('blocks near the origin within the context radius', footprintsNear(index, LON0, LAT0, CONTEXT_METRES).map((item) => item.h).sort((a, b) => a - b), [15, 21, 27]);
check('a point inside a block finds it', (() => { const f = findFootprint(index, ...at(0, 10)); return f && [f.item.h, f.inside, f.distance]; })(), [21, true, 0]);
check('a point on the pavement finds the nearest block', (() => { const f = findFootprint(index, LON0, LAT0); return f && [f.item.h, f.inside, round(f.distance, 1)]; })(), [21, false, 2]);
check('nothing farther than FIND_METRES', [FIND_METRES, findFootprint(index, ...at(100, 100))], [25, null]);
check('an empty file finds nothing', findFootprint(buildFootprintIndex(null), LON0, LAT0), null);

// ---- the mesh ----
/** @type {ReturnType<typeof storefrontModel>} */
const model = storefrontModel(index, LON0, LAT0);
/**
 * Count the vertices of a material.
 * @param {number} kind The material.
 * @returns {number} How many vertices carry it.
 */
function kindCount(kind) {
  return model ? model.kinds.filter((value) => value === kind).length : -1;
}
check('the model has whole triangles and three numbers per vertex', model && [model.count % 3, model.positions.length, model.normals.length], model && [0, model.count * 3, model.count * 3]);
check('the model knows the venue block height and its base', model && [model.height, model.radius], [21, 40]);
check('the shop is on the south facade, the nearest edge', model && [round(model.facade.px, 1), round(model.facade.py, 1), round(model.facade.nx, 3), round(model.facade.ny, 3)], [0, 2, 0, -1]);
check('the shop facade is one wall of the ground floor (2 triangles)', kindCount(KIND.SHOP), 6);
check('the other three ground-floor walls are the plain floor', kindCount(KIND.FLOOR), 18);
check('the venue block has a wall, a roof band and a roof', [kindCount(KIND.WALL), kindCount(KIND.ROOF_BAND), kindCount(KIND.ROOF)], [24, 24, 6]);
check('the venue block is outlined: 4 roof edges and 4 corners', model && model.lines.length / 6, 8);
check('two neighbours as context, the far block left out', [kindCount(KIND.CONTEXT_WALL), kindCount(KIND.CONTEXT_ROOF)], [48, 12]);
check('the round base is a fan of 48 triangles', kindCount(KIND.GROUND), 144);
check('the base first, then the venue block, then the neighbours', model && [
  model.kinds.slice(0, 144).every((k) => k === KIND.GROUND),
  model.kinds.slice(144, model.contextFirst).every((k) => k >= KIND.WALL),
  model.kinds.slice(model.contextFirst).every((k) => k === KIND.CONTEXT_WALL || k === KIND.CONTEXT_ROOF),
], [true, true, true]);
check('every triangle turns counter-clockwise seen from its outside (back faces can be culled)', (() => {
  if (!model) return false;
  for (let i = 0; i < model.count; i += 3) {
    /** @type {number[][]} */
    const p = [0, 1, 2].map((k) => [model.positions[(i + k) * 3], model.positions[(i + k) * 3 + 1], model.positions[(i + k) * 3 + 2]]);
    /** @type {number[]} */
    const u = [p[1][0] - p[0][0], p[1][1] - p[0][1], p[1][2] - p[0][2]];
    /** @type {number[]} */
    const v = [p[2][0] - p[0][0], p[2][1] - p[0][1], p[2][2] - p[0][2]];
    /** @type {number[]} */
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    if (n[0] * model.normals[i * 3] + n[1] * model.normals[i * 3 + 1] + n[2] * model.normals[i * 3 + 2] <= 0) return false;
  }
  return true;
})(), true);
check('every coordinate is a finite number inside the base and under the top', model && model.positions.every((v, i) => Number.isFinite(v) && (i % 3 === 2 ? v >= 0 && v <= 27 : Math.abs(v) <= 40.001)), true);
check('the walls of the shop face the street', (() => {
  if (!model) return null;
  for (let i = 0; i < model.count; i += 1) if (model.kinds[i] === KIND.SHOP) return [round(model.normals[i * 3], 3), round(model.normals[i * 3 + 1], 3)];
  return null;
})(), [0, -1]);
check('the shop floor reaches 3 m, the roof band starts 3 m under the top', (() => {
  if (!model) return null;
  /** @type {number[]} */
  const shop = [];
  /** @type {number[]} */
  const band = [];
  for (let i = 0; i < model.count; i += 1) {
    if (model.kinds[i] === KIND.SHOP) shop.push(model.positions[i * 3 + 2]);
    if (model.kinds[i] === KIND.ROOF_BAND) band.push(model.positions[i * 3 + 2]);
  }
  return [Math.min(...shop), Math.max(...shop), Math.min(...band), Math.max(...band)];
})(), [0, 3, 18, 21]);
check('a ground-floor-only block has no plain wall', (() => {
  /** @type {ReturnType<typeof buildStorefrontMesh>} */
  const low = buildStorefrontMesh(index.items[0].h === 21 ? { ...index.items[0], h: 6 } : index.items[0], [], LON0, LAT0);
  return low ? low.kinds.filter((k) => k === KIND.WALL).length : -1;
})(), 0);
check('a venue with no block near has no model', storefrontModel(index, ...at(120, -150)), null);
check('a venue without a place has no model', storefrontModel(index, NaN, LAT0), null);

// ---- the hook for real assets later ----
/** @type {Record<string, any>} */
const manifest = { venues: {
  n1: { kind: 'photo', src: 'img/storefront/n1.webp', credit: 'Photo: someone', licence: 'CC BY 4.0' },
  n2: { kind: 'photo', src: 'https://example.com/a.jpg', credit: 'x', licence: 'y' },
  n3: { kind: 'photo', src: 'img/storefront/n3.webp', credit: '', licence: 'CC BY 4.0' },
  n4: { kind: 'splat', src: 'data/storefront/n4.splat', credit: 'Capture: someone', licence: 'CC BY 4.0' },
  n5: { kind: 'video', src: 'img/x.webp', credit: 'x', licence: 'y' },
  n6: { kind: 'photo', src: 'img/../../etc', credit: 'x', licence: 'y' },
} };
check('a complete photo entry is used', storefrontAsset(manifest, 'n1'), { kind: 'photo', src: 'img/storefront/n1.webp', credit: 'Photo: someone', licence: 'CC BY 4.0' });
check('an outside link, a missing credit, an unknown kind or a climbing path are ignored', ['n2', 'n3', 'n5', 'n6'].map((id) => storefrontAsset(manifest, id)), [null, null, null, null]);
check('a splat entry is named for later', storefrontAsset(manifest, 'n4') && storefrontAsset(manifest, 'n4').kind, 'splat');
check('no entry, no file, an inherited name', [storefrontAsset(manifest, 'n9'), storefrontAsset(null, 'n1'), storefrontAsset({ venues: {} }, 'toString')], [null, null, null]);
/** @type {any} */
const shipped = JSON.parse(readFileSync(path.join(ROOT, 'data/storefront.json'), 'utf8'));
check('the shipped manifest names no asset yet (nothing is made up)', [typeof shipped.about, Object.keys(shipped.venues)], ['string', []]);

// ---- the real files ----
/** @type {any} */
const buildings = JSON.parse(readFileSync(path.join(ROOT, 'data/map/buildings.json'), 'utf8'));
/** @type {number} */
const started = performance.now();
/** @type {ReturnType<typeof buildFootprintIndex>} */
const real = buildFootprintIndex(buildings);
/** @type {number} */
const indexMs = performance.now() - started;
check('every block of the buildings file is indexed', real.items.length, buildings.features.length);
/** @type {number} */
let capsOff = 0;
/** @type {number} */
let polyCount = 0;
for (const item of real.items) {
  for (const poly of item.polys) {
    /** @type {Array<Array<[number, number]>>} */
    const local = poly.map((ring) => ring.slice(0, -1).map(([lon, lat]) => toLocal(lon, lat, [LON0, LAT0])));
    /** @type {number} */
    const want = Math.abs(ringArea2(local[0])) / 2 - local.slice(1).reduce((sum, ring) => sum + Math.abs(ringArea2(ring)) / 2, 0);
    polyCount += 1;
    if (Math.abs(areaOf(triangulate(local)) - want) > Math.max(0.5, want * 0.01)) capsOff += 1;
  }
}
/* a few courtyards touch their block's outline at one corner; the roof is then drawn over part of the courtyard */
check('the roofs of at least 99.8 % of the real blocks match their footprint area within 1 %', capsOff <= polyCount * 0.002, true);
console.log(`  roofs off by more than 1 %: ${capsOff} of ${polyCount} polygons`);
/** @type {Array<{id: string, name: string, lon: number, lat: number, dep: string}>} */
const venues = JSON.parse(readFileSync(path.join(ROOT, 'data/osm-venues.json'), 'utf8')).venues;
/** @type {Record<string, {all: number, model: number}>} */
const tally = { paris: { all: 0, model: 0 }, suburbs: { all: 0, model: 0 } };
/** @type {number} */
let worstMs = 0;
/** @type {number} */
let mostVertices = 0;
/** @type {boolean} */
let allFinite = true;
/** @type {boolean} */
let allShops = true;
for (const venue of venues) {
  /** @type {{all: number, model: number}} */
  const bucket = venue.dep === '75' ? tally.paris : tally.suburbs;
  bucket.all += 1;
  /** @type {number} */
  const t0 = performance.now();
  /** @type {ReturnType<typeof storefrontModel>} */
  const built = storefrontModel(real, venue.lon, venue.lat);
  worstMs = Math.max(worstMs, performance.now() - t0);
  if (!built) continue;
  bucket.model += 1;
  mostVertices = Math.max(mostVertices, built.count);
  if (!built.positions.every(Number.isFinite)) allFinite = false;
  if (!built.kinds.includes(KIND.SHOP)) allShops = false;
}
check('with the City of Paris file alone, no suburban venue gets a model', tally.suburbs.model, 0);
check('with the City of Paris file alone, some Paris venues get a model', tally.paris.model > 50, true);
check('every real model is finite and has a shop facade', [allFinite, allShops], [true, true]);
/** @type {{id: string, name: string, lon: number, lat: number, dep: string} | undefined} */
const soya = venues.find((venue) => venue.id === 'n4055970029');
/** @type {ReturnType<typeof findFootprint>} */
const soyaBlock = soya ? findFootprint(real, soya.lon, soya.lat) : null;
check('Soya (20 rue de la Pierre Levée) has a block', Boolean(soyaBlock), true);
console.log(`  real venues with a model: Paris ${tally.paris.model} of ${tally.paris.all}, inner ring ${tally.suburbs.model} of ${tally.suburbs.all}`);
console.log(`  Soya: block ${soyaBlock ? soyaBlock.item.h : '?'} m high, point ${soyaBlock ? (soyaBlock.inside ? 'inside' : `${round(soyaBlock.distance, 1)} m outside`) : '?'}`);
console.log(`  index ${round(indexMs, 1)} ms; slowest model ${round(worstMs, 2)} ms; largest ${mostVertices} vertices`);

/* the card's way: the footprints within 50 m of each venue, from the BD TOPO tiles (the Paris file only where no tile
   is near), one index per set of files */
/** @type {(file: string) => Promise<any | null>} */
const loadFile = makeLoader(async (file) => ({ ok: true, json: async () => JSON.parse(readFileSync(path.join(ROOT, file), 'utf8')) }));
/** @type {Map<string, ReturnType<typeof buildFootprintIndex>>} */
const tileSets = new Map();
/** @type {Record<string, {all: number, model: number}>} */
const tiled = { paris: { all: 0, model: 0 }, suburbs: { all: 0, model: 0 } };
/** @type {number} */
let fromParisFile = 0;
/** @type {boolean} */
let tiledFinite = true;
/** @type {Record<string, boolean>} */
const named = {};
/** @type {string[]} */
const noShop = [];
for (const venue of venues) {
  /** @type {{features: any[], files: string[]}} */
  const near = await loadBuildingsNear(venue.lon, venue.lat, loadFile, 50);
  /** @type {string} */
  const key = near.files.join('|');
  if (!tileSets.has(key)) tileSets.set(key, buildFootprintIndex({ type: 'FeatureCollection', features: near.features }));
  /** @type {ReturnType<typeof storefrontModel>} */
  const built = storefrontModel(/** @type {ReturnType<typeof buildFootprintIndex>} */ (tileSets.get(key)), venue.lon, venue.lat);
  /** @type {{all: number, model: number}} */
  const bucket = venue.dep === '75' ? tiled.paris : tiled.suburbs;
  bucket.all += 1;
  if (['n4055970029', 'n5173422552', 'n13063937101'].includes(venue.id)) named[venue.id] = Boolean(built);
  if (!built) continue;
  bucket.model += 1;
  if (key === PARIS_FILE) fromParisFile += 1;
  if (!built.positions.every(Number.isFinite)) tiledFinite = false;
  if (!built.kinds.includes(KIND.SHOP)) noShop.push(venue.id);
}
check('with the BD TOPO tiles, nearly every venue gets a model (at least 2150 of 2189)', tiled.paris.model + tiled.suburbs.model >= 2150, true);
check('with the BD TOPO tiles, the inner ring gets models too', tiled.suburbs.model > 400, true);
check('every tiled model is finite', tiledFinite, true);
/* a block whose facade edges all lie in a neighbour's wall has no free street side to paint */
check('at most 5 tiled models lack a shop facade', noShop.length <= 5, true);
check('Soya, Café Firmin (Antony) and Otto (Montreuil) get a model', named, { n4055970029: true, n5173422552: true, n13063937101: true });
console.log(`  tiled models without a shop facade: ${noShop.length}${noShop.length ? ` (${noShop.slice(0, 5).join(', ')})` : ''}`);
console.log(`  with the tiles: Paris ${tiled.paris.model} of ${tiled.paris.all}, inner ring ${tiled.suburbs.model} of ${tiled.suburbs.all}; ${tileSets.size} sets of files; ${fromParisFile} from the City of Paris file`);

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
