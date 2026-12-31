/**
 * The routing work of the planner, the same in the transit worker (js/transit-worker.js) and on the page when no
 * worker runs (js/transit-client.js): arrivals at many candidate places in one forward search, and for each saved home
 * one backward search read out for every place (the last way home and the trip before it). Pure apart from the
 * timetable state of js/transit.js; no DOM.
 */
import { arrivalsFrom, lastWayHome, latestDepartures, nearbyStops, nearestStop, planTrip, railStations } from '../transit.js';

/**
 * @typedef {{lon: number, lat: number, walk: number}} HomeStop A home as the planner keeps it: its stop and the walk on.
 * @typedef {{egress: Array<{stop: number, secs: number}>, back: import('../transit.js').Backward | null}} HomeSearch
 */

/** The backward searches of the last homes, by date, home and deadline. @type {Map<string, HomeSearch>} */
const homeSearches = new Map();
/** Keep at most this many backward searches. @type {number} */
const HOME_SEARCHES_KEPT = 4;

/**
 * Run (or find) the backward search of one home: the latest departures from every stop that reach its stop by the
 * deadline and then walk on.
 * @param {HomeStop} home The home.
 * @param {number} deadline The latest arrival at the door, minutes after midnight of the date.
 * @param {string} date The Paris date.
 * @returns {HomeSearch} The walks from the stops near the home stop and the search.
 */
function homeSearch(home, deadline, date) {
  /** @type {string} */
  const key = `${date}|${home.lon}|${home.lat}|${home.walk}|${deadline}`;
  /** @type {HomeSearch | undefined} */
  const known = homeSearches.get(key);
  if (known) return known;
  /** @type {Array<{stop: number, secs: number}>} */
  const egress = nearbyStops({ lon: home.lon, lat: home.lat }).map((link) => ({ stop: link.stop, secs: link.secs + Math.max(0, Number(home.walk) || 0) * 60 }));
  /** @type {HomeSearch} */
  const search = { egress, back: latestDepartures(egress, deadline * 60, { maxTransfers: 3 }) };
  homeSearches.set(key, search);
  while (homeSearches.size > HOME_SEARCHES_KEPT) homeSearches.delete(/** @type {string} */ (homeSearches.keys().next().value));
  return search;
}

/**
 * Read the way home from every place for every home.
 * @param {Array<{id: string, lon: number, lat: number}>} places The places.
 * @param {HomeStop[]} homes The homes.
 * @param {number} deadline The latest arrival at the door, minutes after midnight.
 * @param {string} date The Paris date.
 * @param {boolean} streets Whether the walks to the stops follow the streets.
 * @returns {Array<Record<string, import('../transit.js').HomeWay | null>>} One record per home, by place id.
 */
function waysHome(places, homes, deadline, date, streets) {
  return homes.map((home) => {
    /** @type {HomeSearch} */
    const search = homeSearch(home, deadline, date);
    /** @type {Record<string, import('../transit.js').HomeWay | null>} */
    const out = {};
    for (const place of places) out[place.id] = search.back ? lastWayHome(search.back, place, search.egress, streets) : null;
    return out;
  });
}

/**
 * Work out the answer to one of the planner's messages, once the timetable is in.
 * @param {Record<string, any>} ask The message.
 * @param {string} date The Paris date.
 * @param {boolean} buses Whether the buses are part of the timetable.
 * @returns {unknown} The result.
 */
export function plannerAnswer(ask, date, buses) {
  if (ask.type === 'stations') return railStations();
  if (ask.type === 'nearest') return ask.at ? nearestStop(ask.at) : null;
  /** @type {Array<{id: string, lon: number, lat: number, depart?: number}>} */
  const places = Array.isArray(ask.places) ? ask.places : [];
  /** @type {HomeStop[]} */
  const homes = Array.isArray(ask.homes) ? ask.homes : [];
  /** @type {number} */
  const deadline = Number(ask.deadline) || 1530;
  /** @type {number} */
  const depart = Number(ask.depart) || 0;
  if (ask.type === 'batch') {
    return { arrivals: ask.from ? arrivalsFrom(ask.from, places, depart) : {}, homes: waysHome(places, homes, deadline, date, false), buses };
  }
  /** @type {Record<string, import('../transit.js').TripPlan | null>} */
  const plans = {};
  for (const place of places) plans[place.id] = ask.from ? planTrip(ask.from, place, Number.isFinite(place.depart) ? Number(place.depart) : depart) : null;
  return { plans, homes: waysHome(places, homes, deadline, date, true), buses };
}

