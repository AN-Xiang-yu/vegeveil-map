/**
 * The planner in Node for the checks in dev/ (not a check itself): the store with the app's files read from disk and
 * a stand-in storage, the timetable, the walking network and the buses loaded the way the worker loads them, and the
 * router answering on the spot (plannerAnswer, as js/transit-client.js does when no worker runs).
 * Import it from a check: const env = await import('./planner-env.mjs');
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** The app folder. @type {string} */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** The stand-in storage's content. @type {Map<string, string>} */
export const storage = new Map();

/**
 * Read a file of the app.
 * @param {string} file A path relative to the app folder.
 * @returns {unknown} The parsed file, or null when it is missing.
 */
export function readApp(file) {
  try {
    return JSON.parse(readFileSync(path.join(ROOT, String(file)), 'utf8'));
  } catch (error) {
    return null;
  }
}

/**
 * Answer a fetch from the disk.
 * @param {string} file A path relative to the app folder.
 * @returns {Promise<{ok: boolean, json: () => Promise<unknown>}>} The response.
 */
async function diskFetch(file) {
  /** @type {unknown} */
  const value = readApp(String(file));
  return { ok: value !== null, json: () => Promise.resolve(value) };
}

globalThis.window = /** @type {any} */ (globalThis.window || { location: { search: '' } });
globalThis.localStorage = /** @type {any} */ ({
  /**
   * Read a value.
   * @param {string} key The key.
   * @returns {string | null} The value.
   */
  getItem: (key) => (storage.has(key) ? /** @type {string} */ (storage.get(key)) : null),
  /**
   * Keep a value.
   * @param {string} key The key.
   * @param {string} value The value.
   * @returns {void}
   */
  setItem: (key, value) => {
    storage.set(key, String(value));
  },
  /**
   * Remove a value.
   * @param {string} key The key.
   * @returns {void}
   */
  removeItem: (key) => {
    storage.delete(key);
  },
});
globalThis.fetch = /** @type {any} */ (diskFetch);

/** @type {typeof import('../js/store.js')} */
export const store = await import('../js/store.js');
/** @type {typeof import('../js/transit.js')} */
export const transit = await import('../js/transit.js');
/** @type {typeof import('../js/walk-route.js')} */
const walk = await import('../js/walk-route.js');
/** @type {typeof import('../js/planner/routing.js')} */
const routing = await import('../js/planner/routing.js');
/** @type {typeof import('../js/planner/context.js')} */
export const context = await import('../js/planner/context.js');
/** @type {typeof import('../js/site-facts.js')} */
const site = await import('../js/site-facts.js');

/**
 * Read a file for the timetable loaders.
 * @param {string} file The path.
 * @returns {Promise<unknown>} The parsed file.
 */
const load = async (file) => readApp(file);

await store.loadData();
await walk.loadWalkNet(load);

/** The dates whose buses were loaded. @type {Set<string>} */
const busDates = new Set();

/**
 * The router: the planner's messages answered on the spot for a date.
 * @param {Record<string, unknown>} message The message.
 * @param {string} [date] The Paris date.
 * @returns {Promise<any>} The answer.
 */
export async function route(message, date = '2026-12-31') {
  await transit.loadTransit(load, date);
  /** @type {boolean} */
  let buses = false;
  if (message.type !== 'stations') {
    buses = await transit.loadBuses(load, date);
    busDates.add(date);
  }
  return routing.plannerAnswer(/** @type {any} */ (message), date, buses);
}

/** The planner's files. @type {import('../js/planner/context.js').PlannerData} */
export const files = await context.plannerData(load, (message) => route(message));

/**
 * Put the planner's input together for a moment and a place.
 * @param {{at: string, here?: {lon: number, lat: number} | null, homes?: import('../js/planner/leave-by.js').Home[],
 *   profile?: import('../js/store.js').Profile, feed?: import('../js/planner/service-day.js').Feed | null}} given The
 *   moment (ISO with offset), the position (null when unknown), the homes, the profile and a calendar in place of the
 *   bundled one.
 * @returns {import('../js/planner/planner.js').PlannerInput} The input.
 */
export function inputAt(given) {
  store.setRealClock(new Date(given.at));
  if (given.here) store.setHere({ lon: given.here.lon, lat: given.here.lat, accuracy: 20 });
  else store.setHere(null);
  if (given.profile) store.state.profile = given.profile;
  /** @type {import('../js/planner/planner.js').PlannerInput} */
  const input = context.plannerInput(store, files, given.homes || [], route, (venue, date) => site.siteNotice(venue, date));
  if (given.feed !== undefined) input.feed = given.feed;
  return input;
}

/**
 * A home kept the way the app keeps it: the nearest stop of a place and the walk from it.
 * @param {string} id P1 or P2.
 * @param {string} name The stop's name in the timetable.
 * @param {number} walk Minutes on foot from the stop.
 * @returns {import('../js/planner/leave-by.js').Home} The home.
 */
export function homeAt(id, name, walk) {
  /** @type {{name: string, lon: number, lat: number} | undefined} */
  const stop = files.stations.find((item) => item.name === name);
  if (!stop) throw new Error(`no station ${name}`);
  return { id, label: id, stop: { name: stop.name, lon: stop.lon, lat: stop.lat }, walk };
}
