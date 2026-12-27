/**
 * Checks of js/walk-route.js on a small made-up street grid, on the Paris street file and on the walking network of
 * Paris and the inner ring (data/map/walk-net.json): run with `node dev/test-walk-route.mjs`.
 */
import { readFileSync } from 'node:fs';
import { buildWalkNet, loadWalkNet, streetMetres, walkRoute, walkRouteDetail, walkNetReady } from '../js/walk-route.js';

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

check('nothing is ready before a network is built', walkNetReady(), false);
check('no route before a network is built', walkRoute({ lon: 2.35, lat: 48.86 }, { lon: 2.36, lat: 48.86 }), null);

/* an L-shaped street: east along 48.860, then north along 2.360; the straight line would cut the corner */
/** @type {{features: Array<{geometry: {type: string, coordinates: number[][]}}>}} */
const grid = { features: [
  { geometry: { type: 'LineString', coordinates: [[2.35, 48.86], [2.355, 48.86], [2.36, 48.86]] } },
  { geometry: { type: 'LineString', coordinates: [[2.36, 48.86], [2.36, 48.865]] } },
] };
check('a network is built from street lines', buildWalkNet(grid), true);
/** @type {{lon: number, lat: number}} */
const from = { lon: 2.35, lat: 48.86 };
/** @type {{lon: number, lat: number}} */
const to = { lon: 2.36, lat: 48.865 };
/** @type {number} */
const meters = streetMetres(from, to);
/** @type {number} */
const east = (0.01 * Math.PI / 180) * 6371008.8 * Math.cos((48.8617 * Math.PI) / 180);
/** @type {number} */
const north = (0.005 * Math.PI / 180) * 6371008.8;
check('the walk follows the corner, not the straight line', Math.abs(meters - (east + north)) < 3, true);
/** @type {{coords: Array<[number, number]>, meters: number, minutes: number} | null} */
const route = walkRoute(from, to);
check('the route starts at the user and ends at the venue', route ? [route.coords[0], route.coords[route.coords.length - 1]] : null, [[2.35, 48.86], [2.36, 48.865]]);
check('the route passes the corner', route ? route.coords.some(([lon, lat]) => Math.abs(lon - 2.36) < 1e-6 && Math.abs(lat - 48.86) < 1e-6) : false, true);
check('minutes at 80 m a minute', route ? route.minutes : 0, Math.round(meters / 80));
check('a place far from every street has no street walk', Number.isNaN(streetMetres(from, { lon: 2.5, lat: 48.9 })), true);

/* the real file: most of Paris is one connected network */
/** @type {{features: Array<{geometry: {type: string, coordinates: unknown}}>}} */
const roads = JSON.parse(readFileSync(new URL('../data/map/roads.json', import.meta.url), 'utf8'));
check('the Paris street file builds', buildWalkNet(roads), true);
/** @type {{lon: number, lat: number}} */
const oberkampf = { lon: 2.3725, lat: 48.8655 };
/** @type {{coords: Array<[number, number]>, meters: number, minutes: number} | null} */
const toTowerSide = walkRoute(oberkampf, { lon: 2.2945, lat: 48.8584 });
check('a walk across Paris is found and is longer than the straight line', toTowerSide ? toTowerSide.meters > 5800 && toTowerSide.meters < 9000 : false, true);

/* the walking network of Paris and the inner ring, stitched at the Paris outline */
/**
 * Give the straight distance between two places, as js/walk-route.js measures it near Paris.
 * @param {{lon: number, lat: number}} a One place.
 * @param {{lon: number, lat: number}} b The other place.
 * @returns {number} Metres.
 */
function straight(a, b) {
  /** @type {number} */
  const k = (Math.PI / 180) * 6371008.8;
  return Math.hypot((a.lon - b.lon) * k * Math.cos((48.86 * Math.PI) / 180), (a.lat - b.lat) * k);
}

/**
 * Tell whether a route is one unbroken line: no step between consecutive points longer than a street segment can be.
 * @param {{coords: Array<[number, number]>} | null} route The route.
 * @param {number} longest The longest step allowed, metres.
 * @returns {boolean} True when every step is at most that long.
 */
function unbroken(route, longest) {
  if (!route) return false;
  for (/** @type {number} */ let i = 1; i < route.coords.length; i += 1) {
    /** @type {[number, number]} */
    const [lon0, lat0] = route.coords[i - 1];
    /** @type {[number, number]} */
    const [lon1, lat1] = route.coords[i];
    if (straight({ lon: lon0, lat: lat0 }, { lon: lon1, lat: lat1 }) > longest) return false;
  }
  return true;
}

/** @type {number} */
const started = performance.now();
/** @type {unknown} */
const walkNet = JSON.parse(readFileSync(new URL('../data/map/walk-net.json', import.meta.url), 'utf8'));
check('the walking network of Paris and the inner ring builds', buildWalkNet(/** @type {Parameters<typeof buildWalkNet>[0]} */ (walkNet)), true);
/** @type {number} */
const builtIn = performance.now() - started;
/** @type {{lon: number, lat: number}} */
const montreuilCentre = { lon: 2.4417, lat: 48.8615 };
/** @type {{lon: number, lat: number, id: string}} */
const bigBowl = { lon: 2.437656, lat: 48.858316, id: 'n3541592626' };
/** @type {number} */
const searchStart = performance.now();
/** @type {number} */
const toBowl = streetMetres(montreuilCentre, bigBowl);
/** @type {number} */
const searchIn = performance.now() - searchStart;
check('a Montreuil venue gets a street walk from Montreuil', Number.isFinite(toBowl) && toBowl >= straight(montreuilCentre, bigBowl), true);
/** @type {ReturnType<typeof walkRouteDetail>} */
const bowlRoute = walkRouteDetail(montreuilCentre, bigBowl);
check('the Montreuil walk names its suburban streets', bowlRoute ? bowlRoute.legs.some((leg) => !leg.access && leg.name.length > 0) : false, true);
check('the Montreuil walk is at most 1.6 times the straight line', toBowl <= 1.6 * straight(montreuilCentre, bigBowl), true);
/** @type {{lon: number, lat: number}} */
const porteDeMontreuil = { lon: 2.4105, lat: 48.8536 };
/** @type {ReturnType<typeof walkRouteDetail>} */
const across = walkRouteDetail(porteDeMontreuil, montreuilCentre);
check('a walk across the Paris boundary is found', Boolean(across), true);
check('the walk across the boundary is one unbroken line', unbroken(across, 250), true);
check('the walk across the boundary is at most 1.6 times the straight line', across ? across.meters <= 1.6 * straight(porteDeMontreuil, montreuilCentre) : false, true);
check('the walk across the boundary uses a Paris street and a Montreuil one',
  across ? ['Boulevard Davout', 'Rue de Paris'].map((name) => across.legs.some((leg) => leg.name === name)) : null, [true, true]);
/** @type {{lon: number, lat: number}} */
const vitry = { lon: 2.386631, lat: 48.793206 };
/** @type {{lon: number, lat: number}} */
const boulogne = { lon: 2.2399, lat: 48.8353 };
check('one search reaches both ends of the inner ring', [vitry, boulogne].map((p) => Number.isFinite(streetMetres(oberkampf, p))), [true, true]);
/** @type {{lon: number, lat: number}} */
const deckEast = { lon: 2.248744, lat: 48.889244 };
/** @type {{lon: number, lat: number}} */
const deckWest = { lon: 2.245714, lat: 48.890908 };
check('a walk far longer than the straight line (La Défense deck, missing from the network) is no street walk',
  [Number.isNaN(streetMetres(deckWest, deckEast)), walkRoute(deckWest, deckEast)], [true, null]);
console.log(`  walk-net.json: build ${builtIn.toFixed(0)} ms (parse included), one full search ${searchIn.toFixed(0)} ms`);

/* the loader reads walk-net.json first, and falls back to roads.json when it cannot be read */
/** @type {string[]} */
const asked = [];
/** @type {boolean} */
const loaded = await loadWalkNet((path) => {
  asked.push(path);
  return path.endsWith('walk-net.json') ? Promise.reject(new Error('not found')) : Promise.resolve(roads);
});
check('the loader falls back to the Paris street file', [loaded, asked], [true, ['data/map/walk-net.json', 'data/map/roads.json']]);

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
