/**
 * Checks of js/buildings.js (finding the building of a place) on made-up footprints and on the real files: one place
 * in Montreuil and one in Paris (BD TOPO tiles; the Paris one also in data/map/buildings.json). Also counts how many
 * venues have a building within 15 m, and that the tiles hold every block the venue page's 3D card draws. Run from the
 * project folder: node dev/test-buildings.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  INDEX_FILE, PARIS_FILE, buildingAt, footprintArea, footprintMetres, loadBuildingsNear, makeLoader, tileRows, tilesInBox, tilesNear,
} from '../js/buildings.js';
import { CARD_RADIUS, CARD_NEAR_METRES } from '../js/storefront.js';

/** @type {string} */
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
 * Build a square footprint around a point.
 * @param {number} lon Longitude of the middle.
 * @param {number} lat Latitude of the middle.
 * @param {number} halfMetres Half the side, metres.
 * @param {number} h Height.
 * @returns {{type: string, properties: {h: number}, geometry: {type: string, coordinates: number[][][]}}} The feature.
 */
function square(lon, lat, halfMetres, h) {
  /** @type {number} */
  const dLat = halfMetres / 111132;
  /** @type {number} */
  const dLon = halfMetres / (111320 * Math.cos((lat * Math.PI) / 180));
  return {
    type: 'Feature',
    properties: { h },
    geometry: {
      type: 'Polygon',
      coordinates: [[[lon - dLon, lat - dLat], [lon + dLon, lat - dLat], [lon + dLon, lat + dLat], [lon - dLon, lat + dLat], [lon - dLon, lat - dLat]]],
    },
  };
}

/**
 * Move a point east by some metres.
 * @param {number} lon Longitude.
 * @param {number} lat Latitude.
 * @param {number} metres Distance east.
 * @returns {number} The new longitude.
 */
function east(lon, lat, metres) {
  return lon + metres / (111320 * Math.cos((lat * Math.PI) / 180));
}

/* ---------- made-up footprints ---------- */

/** @type {number} */
const LON = 2.44;
/** @type {number} */
const LAT = 48.86;
/** @type {any} */
const big = square(LON, LAT, 20, 12);
/** @type {any} */
const small = square(LON, LAT, 5, 7.5);
/** @type {any} */
const holed = square(east(LON, LAT, 200), LAT, 20, 9);
holed.geometry.coordinates.push(square(east(LON, LAT, 200), LAT, 6, 0).geometry.coordinates[0].slice().reverse());

check('area of a 40 m square', Math.round(footprintArea(big)), 1600);
check('area with a hole', Math.round(footprintArea(holed)), 1600 - 144);
check('the smallest footprint holding the point wins', buildingAt([big, small], LON, LAT), { feature: small, h: 7.5, metres: 0, inside: true });
check('inside the big one only', buildingAt([big, small], east(LON, LAT, 12), LAT).h, 12);
/** @type {any} */
const outside = buildingAt([big], east(LON, LAT, 25), LAT);
check('5 m east of the big one: near, not inside', [outside.h, Math.round(outside.metres * 10) / 10, outside.inside], [12, 5, false]);
check('30 m away: nothing within 15 m', buildingAt([big], east(LON, LAT, 50), LAT), null);
check('30 m away with 40 m allowed', buildingAt([big], east(LON, LAT, 50), LAT, 40).h, 12);
/** @type {any} */
const inHole = buildingAt([holed], east(LON, LAT, 200), LAT);
check('in a courtyard: the building around it, 6 m away', [inHole.h, Math.round(inHole.metres), inHole.inside], [9, 6, false]);
check('no footprints', buildingAt([], LON, LAT), null);
/** @type {any} */
const local = footprintMetres(big);
check('local metres of a 40 m square', [local.h, local.polygons[0][0][0].map(Math.round)], [12, [-20, -20]]);

/** @type {any} */
const index = {
  v: 1,
  tiles: [
    { f: 'greater-buildings-8-24.json', box: [2.43, 48.85, 2.45, 48.87], n: 2 },
    { f: 'greater-buildings-0-0.json', box: [2.2, 48.8, 2.21, 48.81], n: 1 },
    { f: '../secret.json', box: [2.43, 48.85, 2.45, 48.87] },
    { f: 'greater-buildings-1-1.json', box: [2.2, 'x', 2.21, 48.81] },
  ],
};
check('rows with a bad name or box are ignored', tileRows(index).map((row) => row.f), ['greater-buildings-8-24.json', 'greater-buildings-0-0.json']);
check('tiles in a view', tilesInBox(tileRows(index), 2.19, 48.79, 2.205, 48.805).map((row) => row.f), ['greater-buildings-0-0.json']);
check('tiles near a point just past a box', tilesNear(tileRows(index), east(2.45, 48.86, 10), 48.86, 15).map((row) => row.f), ['greater-buildings-8-24.json']);
check('no tile 1 km away', tilesNear(tileRows(index), east(2.45, 48.86, 1000), 48.86, 15), []);

/** @type {Map<string, any>} */
const files = new Map([
  [INDEX_FILE, index],
  ['data/map/greater-buildings-8-24.json', { type: 'FeatureCollection', features: [big, small] }],
  [PARIS_FILE, { type: 'FeatureCollection', features: [square(2.37, 48.865, 10, 18)] }],
]);
/** @type {string[]} */
const asked = [];
/** @type {(file: string) => Promise<any>} */
const load = makeLoader(async (file) => {
  asked.push(file);
  return files.has(file) ? { ok: true, json: async () => files.get(file) } : { ok: false, json: async () => null };
});
/** @type {any} */
const nearMontreuil = await loadBuildingsNear(LON, LAT, load);
check('a tile near the point is loaded', [nearMontreuil.files, nearMontreuil.features.length], [['data/map/greater-buildings-8-24.json'], 2]);
/** @type {any} */
const nearParis = await loadBuildingsNear(2.37, 48.865, load);
check('no tile near: the Paris file', [nearParis.files, buildingAt(nearParis.features, 2.37, 48.865).h], [[PARIS_FILE], 18]);
await loadBuildingsNear(LON, LAT, load);
check('each file is asked for once', asked, [INDEX_FILE, 'data/map/greater-buildings-8-24.json', PARIS_FILE]);
/** @type {any} */
const missing = await loadBuildingsNear(2.2, 48.8, load);
check('a missing tile gives no footprints and no file', [missing.files, missing.features], [[], []]);

/* ---------- the real files ---------- */

/** @type {(file: string) => Promise<any>} */
const disk = makeLoader(async (file) => {
  try {
    /** @type {string} */
    const text = readFileSync(path.join(ROOT, file), 'utf8');
    return { ok: true, json: async () => JSON.parse(text) };
  } catch (error) {
    return { ok: false, json: async () => null };
  }
});

/** @type {any} */
const realIndex = await disk(INDEX_FILE);
check('the real index has tiles', tileRows(realIndex).length > 0, true);
/* the venue page's 3D card draws every block within CARD_RADIUS of the venue: the tiles must hold them all */
check('the tiles hold every block the 3D card draws (its base within the tiles\' radius, read with a margin)', [realIndex.radius >= CARD_RADIUS, CARD_NEAR_METRES > CARD_RADIUS], [true, true]);
check('every real tile is a file under 400 KB', tileRows(realIndex).every((row) => {
  try {
    return readFileSync(path.join(ROOT, 'data/map', row.f)).length <= 400000;
  } catch (error) {
    return false;
  }
}), true);

/* Otto, 41 boulevard Rouget-de-Lisle, Montreuil (OSM node of data/osm-venues.json) */
/** @type {any} */
const montreuil = await loadBuildingsNear(2.438245, 48.859232, disk);
/** @type {any} */
const ottoBuilding = buildingAt(montreuil.features, 2.438245, 48.859232);
check('Montreuil: read from an inner-ring tile', montreuil.files.length > 0 && montreuil.files.every((file) => /greater-buildings-\d+-\d+\.json$/.test(file)), true);
check('Montreuil: a building within 15 m, of a plausible height', Boolean(ottoBuilding) && ottoBuilding.h >= 3 && ottoBuilding.h <= 60, true);
if (ottoBuilding) console.log(`  Montreuil (Otto): h ${ottoBuilding.h} m, ${ottoBuilding.inside ? 'inside' : `${ottoBuilding.metres.toFixed(1)} m away`}, ${Math.round(footprintArea(ottoBuilding.feature))} m²`);

/* Maythai, 32 avenue de la République, Paris 11e: in the tiles, and in the older Paris file */
/** @type {any} */
const paris = await loadBuildingsNear(2.371252, 48.865715, disk);
/** @type {any} */
const maythaiBuilding = buildingAt(paris.features, 2.371252, 48.865715);
check('Paris: read from the tiles', paris.files.length > 0 && paris.files.every((file) => /greater-buildings-\d+-\d+\.json$/.test(file)), true);
check('Paris: a building within 15 m, of a plausible height', Boolean(maythaiBuilding) && maythaiBuilding.h >= 3 && maythaiBuilding.h <= 60, true);
if (maythaiBuilding) console.log(`  Paris (Maythai), BD TOPO: h ${maythaiBuilding.h} m, ${maythaiBuilding.inside ? 'inside' : `${maythaiBuilding.metres.toFixed(1)} m away`}`);
/** @type {any} */
const oldParis = buildingAt((await disk(PARIS_FILE)).features, 2.371252, 48.865715);
check('Paris: the older file has it too, height a multiple of 3 m', Boolean(oldParis) && oldParis.h % 3 === 0, true);
if (oldParis) console.log(`  Paris (Maythai), City of Paris file: h ${oldParis.h} m`);

/* every venue */
/** @type {any[]} */
const venues = JSON.parse(readFileSync(path.join(ROOT, 'data/osm-venues.json'), 'utf8')).venues;
/** @type {Map<string, number[]>} */
const tally = new Map();
for (const venue of venues) {
  /** @type {any} */
  const around = await loadBuildingsNear(venue.lon, venue.lat, disk);
  /** @type {any} */
  const hit = buildingAt(around.features, venue.lon, venue.lat);
  /** @type {string} */
  const group = String(venue.dep) === '75' ? 'Paris' : 'inner ring';
  /** @type {number[]} */
  const counts = tally.get(group) || [0, 0, 0];
  counts[0] += 1;
  if (hit) counts[1] += 1;
  if (hit && hit.inside) counts[2] += 1;
  tally.set(group, counts);
}
/** @type {number} */
let within = 0;
for (const [group, counts] of tally) {
  console.log(`  ${group}: ${counts[1]} of ${counts[0]} venues with a building within 15 m (${counts[2]} inside one)`);
  within += counts[1];
}
check('at least 95 % of the venues have a building within 15 m', within >= venues.length * 0.95, true);

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
