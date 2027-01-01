/**
 * Checks of js/storefront.js (the venue's building as a small 3D model, from the open buildings files) on made-up
 * shapes and on the real files: the City of Paris file (data/map/buildings.json) and, as the card of js/ui/storefront.js
 * reads them, the IGN BD TOPO tiles of Paris and the inner ring through js/buildings.js, with the streets of the
 * walking network (js/walk-route.js streetsNear). Also checks how the card is wired into the venue page: the empty slot
 * under the head, a card only for a venue with a model, the WebGL context given back, Back closing the full view
 * only, and the words of the caption. Run with `node dev/test-storefront.mjs`.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  KIND, FIND_METRES, CONTEXT_METRES, CARD_RADIUS, CARD_NEAR_METRES, STREET_WIDTH, PATH_WIDTH, LABEL_MAX, metresPerDegree,
  toLocal, insidePoly, nearestOnSegment, nearestFacade, ringArea2, baseRing, clipRing, clipPoly, clipSegment, streetLabels,
  triangulate, buildFootprintIndex, footprintsNear, findFootprint, buildStorefrontMesh, storefrontModel, storefrontAsset,
} from '../js/storefront.js';
import { makeLoader, loadBuildingsNear, PARIS_FILE } from '../js/buildings.js';
import { buildWalkNet, streetsNear } from '../js/walk-route.js';
import * as i18n from '../js/i18n.js';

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
check('the base, the streets (none here), the shadows, the venue block with its door, then the neighbours', model && [
  model.kinds.slice(0, 144).every((k) => k === KIND.GROUND),
  [model.streetFirst, model.shadowFirst],
  model.kinds.slice(model.shadowFirst, model.blockFirst).every((k) => k === KIND.SHADOW),
  model.kinds.slice(model.blockFirst, model.contextFirst).every((k) => k >= KIND.WALL && k !== KIND.STREET && k !== KIND.SHADOW),
  model.kinds.slice(model.contextFirst).every((k) => k === KIND.CONTEXT_WALL || k === KIND.CONTEXT_ROOF),
], [true, [144, 144], true, true, true]);
check('every block casts a shadow: its footprint at both ends and two triangles per wall edge', [kindCount(KIND.SHADOW), model && model.shadowFirst < model.blockFirst], [3 * (3 * (2 + 2 + 8)), true]);
check('a door on the shop facade: one panel of 2 triangles, facing the street, at the venue point', (() => {
  if (!model) return null;
  /** @type {number} */
  let at = -1;
  for (let i = 0; i < model.count; i += 1) if (model.kinds[i] === KIND.DOOR && at < 0) at = i;
  /** @type {number[]} */
  const zs = [];
  for (let i = 0; i < model.count; i += 1) if (model.kinds[i] === KIND.DOOR) zs.push(model.positions[i * 3 + 2]);
  return [kindCount(KIND.DOOR), round(model.normals[at * 3 + 1], 3), round(model.door.x, 2), round(model.door.y, 2), round(Math.max(...zs), 2)];
})(), [6, -1, 0, 1.92, 2.4]);
check('every triangle but the shadows turns counter-clockwise seen from its outside (back faces can be culled)', (() => {
  if (!model) return false;
  for (let i = 0; i < model.count; i += 3) {
    if (model.kinds[i] === KIND.SHADOW) continue;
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

// ---- the streets around ----
check('clipSegment keeps a segment inside the circle whole', clipSegment([-5, 0], [5, 0], 40), [[-5, 0], [5, 0]]);
check('clipSegment cuts a street crossing the base at its edge', (clipSegment([-100, 3], [100, 3], 40) || []).map((p) => p.map((v) => round(v, 3))), [[round(-Math.sqrt(1600 - 9), 3), 3], [round(Math.sqrt(1600 - 9), 3), 3]]);
check('clipSegment drops a segment off the base, and a point', [clipSegment([50, 50], [60, 50], 40), clipSegment([1, 1], [1, 1], 40)], [null, null]);
/** @type {Array<{a: [number, number], b: [number, number], name: string}>} */
const streetPieces = [
  { a: at(-80, -6), b: at(80, -6), name: 'Rue Devant' }, // the street the shop faces, 6 m south
  { a: at(12, -80), b: at(12, 80), name: 'Rue à Côté' }, // a side street, 12 m east
  { a: at(-30, 30), b: at(-20, 30), name: '' }, // a path
  { a: at(300, 300), b: at(310, 300), name: 'Rue Lointaine' }, // far away
];
/** @type {ReturnType<typeof buildStorefrontMesh>} */
const withStreets = buildStorefrontMesh(index.items[0], footprintsNear(index, LON0, LAT0, CONTEXT_METRES), LON0, LAT0, CONTEXT_METRES, streetPieces);
/**
 * Count the street triangles of a model.
 * @param {ReturnType<typeof buildStorefrontMesh>} built The model.
 * @returns {number} How many street vertices it has, divided by 3.
 */
function streetTriangles(built) {
  return built ? built.kinds.filter((k) => k === KIND.STREET).length / 3 : -1;
}
check('three street pieces on the base (the far one left out), each a ribbon of 2 triangles and two round caps', [withStreets && withStreets.streets, streetTriangles(withStreets)], [3, 3 * (2 + 2 * 8)]);
check('the streets come right after the base and lie flat on it', withStreets && [
  withStreets.streetFirst,
  withStreets.kinds.slice(withStreets.streetFirst, withStreets.shadowFirst).every((k) => k === KIND.STREET),
  (() => { for (let i = withStreets.streetFirst; i < withStreets.shadowFirst; i += 1) if (withStreets.positions[i * 3 + 2] !== 0 || withStreets.normals[i * 3 + 2] !== 1) return false; return true; })(),
], [144, true, true]);
check('a named street is drawn wider than a path', (() => {
  if (!withStreets) return null;
  /** @type {number[]} */
  const ys = [];
  for (let i = withStreets.streetFirst; i < withStreets.streetFirst + 6; i += 1) ys.push(withStreets.positions[i * 3 + 1]);
  return [STREET_WIDTH > PATH_WIDTH, round(Math.max(...ys) - Math.min(...ys), 2)];
})(), [true, PATH_WIDTH]);
check('the labels name the nearest streets first, one per name, never a path', withStreets && withStreets.labels.map((label) => label.name), ['Rue Devant', 'Rue à Côté']);
check('a label sits along its street, clear of the shop', withStreets && withStreets.labels.map((label) => [round(label.y, 1), round(Math.hypot(label.x, label.y), 0)]), [[-6, 15], [14, 18]]);
check('at most LABEL_MAX labels', streetLabels([1, 2, 3, 4, 5].map((n) => ({ a: [n * 5, -20], b: [n * 5, 20], name: `Rue ${n}` }))).length, LABEL_MAX);
check('the streets change nothing of the buildings', withStreets && model && [withStreets.count - withStreets.shadowFirst, withStreets.door], [model.count - model.shadowFirst, model.door]);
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

/* the card's way: the footprints within CARD_NEAR_METRES of each venue, from the BD TOPO tiles (the Paris file only
   where no tile is near), one index per set of files, the base CARD_RADIUS wide, and the streets of the walking
   network around */
check('the walking network builds', buildWalkNet(JSON.parse(readFileSync(path.join(ROOT, 'data/map/walk-net.json'), 'utf8'))), true);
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
/** Venues the card shows nothing for (no building near them). @type {string[]} */
const noCard = [];
/** @type {number} */
let withStreetCount = 0;
/** @type {number} */
let withLabelCount = 0;
/** @type {number} */
let cardWorst = 0;
/** @type {number} */
let cardVertices = 0;
for (const venue of venues) {
  /** @type {{features: any[], files: string[]}} */
  const near = await loadBuildingsNear(venue.lon, venue.lat, loadFile, CARD_NEAR_METRES);
  /** @type {string} */
  const key = near.files.join('|');
  if (!tileSets.has(key)) tileSets.set(key, buildFootprintIndex({ type: 'FeatureCollection', features: near.features }));
  /** @type {number} */
  const t0 = performance.now();
  /** @type {ReturnType<typeof storefrontModel>} */
  const built = storefrontModel(/** @type {ReturnType<typeof buildFootprintIndex>} */ (tileSets.get(key)), venue.lon, venue.lat, CARD_RADIUS, streetsNear(venue.lon, venue.lat, CARD_RADIUS + 8));
  cardWorst = Math.max(cardWorst, performance.now() - t0);
  /** @type {{all: number, model: number}} */
  const bucket = venue.dep === '75' ? tiled.paris : tiled.suburbs;
  bucket.all += 1;
  if (['n4055970029', 'n5173422552', 'n13063937101'].includes(venue.id)) named[venue.id] = Boolean(built);
  if (!built) {
    noCard.push(venue.id);
    continue;
  }
  bucket.model += 1;
  if (built.streets > 0) withStreetCount += 1;
  if (built.labels.length > 0) withLabelCount += 1;
  cardVertices = Math.max(cardVertices, built.count);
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
check('nearly every card draws streets around the building (at least 97 %)', withStreetCount >= (tiled.paris.model + tiled.suburbs.model) * 0.97, true);
check('a venue without a building near it gets no model, so the page shows no card (at most 10 such venues)', [noCard.length <= 10, noCard.every((id) => {
  /** @type {any} */
  const venue = venues.find((v) => v.id === id);
  return storefrontModel(buildFootprintIndex(null), venue.lon, venue.lat, CARD_RADIUS, []) === null;
})], [true, true]);
console.log(`  cards: ${tiled.paris.model + tiled.suburbs.model} of ${venues.length} venues; with streets ${withStreetCount}, with a street name ${withLabelCount}; no card: ${noCard.join(', ')}`);
console.log(`  slowest card model ${round(cardWorst, 2)} ms; largest ${cardVertices} vertices`);

// ---- the wiring of the card into the venue page (js/ui/storefront.js, js/ui/venue.js, js/ui/venue-real.js) ----
/**
 * Read a file of the app as text.
 * @param {string} file Its path from the project folder.
 * @returns {string} Its text.
 */
function source(file) {
  return readFileSync(path.join(ROOT, file), 'utf8');
}
/** @type {string} */
const ui = source('js/ui/storefront.js');
/** @type {string} */
const venueJs = source('js/ui/venue.js');
/** @type {string} */
const realJs = source('js/ui/venue-real.js');
check('the page has an empty, hidden slot for the card under the head, right after the photo strip and before the closure note', /\$\{headMarkup\(venue\)\}\s*<div class="venue-photos" data-part="photos" hidden><\/div>\s*<div class="venue-storefront" data-part="storefront" hidden><\/div>\s*<div data-part="closure">/.test(realJs), true);
check('the card is mounted only after a model was built (no model, no card, no empty box)', ui.indexOf('if (!model || stale()) return;') > 0 && ui.indexOf('if (!model || stale()) return;') < ui.indexOf('mount(slot, html`'), true);
check('no card for a new place, a venue without a place, or a device without WebGL', /venue\.source !== 'osm' \|\| !Number\.isFinite\(venue\.lon\) \|\| !Number\.isFinite\(venue\.lat\) \|\| !canDraw\(\)\) return;/.test(ui), true);
check('a failed WebGL view takes the card away', /if \(!card\.view\) \{\s*glWorks = false;\s*hideStorefront\(\);/.test(ui), true);
check('the renderer, the geometry and the building files load only when a venue page opens (no static import)', [/^import .*storefront-view\.js/m.test(ui), /^import .*\.\.\/storefront\.js/m.test(ui), /^import .*buildings\.js/m.test(ui), ui.includes("import('../storefront-view.js')")], [false, false, false, true]);
check('the WebGL context is made only while the card is on screen', ui.includes('new IntersectionObserver') && /entry\.seen && !entry\.view\) void makeCardView/.test(ui), true);
check('closing the venue gives the WebGL context back', /export function hideStorefront\(\) \{[\s\S]*?shown\.view\.dispose\(\)/.test(ui) && /function hide\(\) \{[\s\S]*?hideStorefront\(\);/.test(venueJs) && /function render\(\) \{[\s\S]*?hideStorefront\(\);/.test(venueJs), true);
check('the full view is an overlay of its own (Back and Esc close it alone) that gives its context back', [/registerOverlay\('storefront', storefrontOverlay\)/.test(ui), /variant: 'full'/.test(ui), /onClose\(\) \{[\s\S]*?big\.view\.dispose\(\)/.test(ui)], [true, true, true]);
check('the card is a button with a label, the full view\'s canvas an image with a text', [/<button class="sf-card" type="button" aria-label="\$\{t\('sf\.open'/.test(ui), /<canvas class="sf-big__canvas" tabindex="0" role="img" aria-label=/.test(ui)], [true, true]);
check('the card is never over the map: it is not put on the map stage', [ui.includes("qs('.stage')"), ui.includes('.stage')], [false, false]);
check('index.html loads the card\'s styles', source('index.html').includes('<link rel="stylesheet" href="css/storefront.css">'), true);
/** @type {string[]} */
const captions = ['zh', 'fr', 'en'].map((code) => i18n.tIn(/** @type {'zh' | 'fr' | 'en'} */ (code), 'sf.caption'));
check('the caption, in three languages', captions, ['楼体 3D · 来自开放建筑数据，仅示意', 'Bâtiment en 3D · d’après des données ouvertes, à titre indicatif', 'Building in 3D · from open building data, for illustration only']);
check('no 3D string calls the model a photo or says AI', ['zh', 'fr', 'en'].flatMap((code) => Object.entries(i18n.TABLES[/** @type {'zh' | 'fr' | 'en'} */ (code)]).filter(([key, text]) => key.startsWith('sf.') && /照片|实拍|photo|\bAI\b|\bIA\b|人工智能/i.test(String(text))).map(([key]) => `${code}:${key}`)), []);
check('the legend has three keys', ['sf.legendShop', 'sf.legendContext', 'sf.legendStreet'].map((key) => i18n.tIn('zh', key)), ['这家店所在的楼', '周围的楼', '街道']);

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
