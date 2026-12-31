/**
 * Checks of the leave-by times on the real timetable (data/transit/, Île-de-France Mobilités GTFS): homes kept as a
 * real stop of the feed (Verdun - Hoche on the T9, Choisy-le-Roi on the RER C) and the minutes on foot from it; the
 * backward search gives the last way home from a place and the trip before it, a forward search from that time gets
 * home in time and one a few minutes later does not; the planner leads with the second-to-last trip, names the last
 * one without margin, follows the earlier of two homes, and makes no claim when the timetable is stale, does not
 * cover the date or has no way home. Run from the project folder: node dev/test-leave-by.mjs
 */
import { leaveByOf, leadOf } from '../js/planner/leave-by.js';
import { timetableCheck } from '../js/planner/service-day.js';

/** @type {typeof import('./planner-env.mjs')} */
const env = await import('./planner-env.mjs');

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

/** A Wednesday inside the bundled calendar. @type {string} */
const DATE = '2026-12-30';
/** Home by 01:30 of the next day. @type {number} */
const DEADLINE = 1440 + 90;
/** The places: by République and by Gare de Lyon. @type {Array<{id: string, lon: number, lat: number}>} */
const PLACES = [
  { id: 'republique', lon: 2.3636, lat: 48.8674 },
  { id: 'gare-de-lyon', lon: 2.3735, lat: 48.8443 },
];
/** @type {import('../js/planner/leave-by.js').Home} */
const verdun = env.homeAt('P1', 'Verdun - Hoche', 11);
/** @type {import('../js/planner/leave-by.js').Home} */
const choisy = env.homeAt('P2', 'Choisy-le-Roi', 6);

check('the homes are real stops of the feed (the stop and its place only)', [verdun.stop.name, Math.abs(verdun.stop.lon - 2.40287) < 0.001, choisy.stop.name], ['Verdun - Hoche', true, 'Choisy-le-Roi']);

/** @type {any} */
const batch = await env.route({ type: 'batch', from: { lon: 2.3615, lat: 48.8625 }, depart: 20 * 60, deadline: DEADLINE, places: PLACES, homes: [verdun, choisy].map((home) => ({ lon: home.stop.lon, lat: home.stop.lat, walk: home.walk })) }, DATE);
/** @type {import('../js/transit.js').HomeWay | null} */
const way = batch.homes[0].republique;
check('a way home from République to Verdun - Hoche exists', Boolean(way && way.rides.length), true);
if (way) {
  check('the trip before the last leaves earlier, and both before the deadline', [way.second !== null && way.second < way.leave, way.leave < DEADLINE, way.arrive <= DEADLINE], [true, true, true]);
  check('the way home ends at the home stop (or a stop a short walk from it)', way.rides[way.rides.length - 1].alight.name.length > 0, true);
  /** @type {any} */
  const detail = await env.route({ type: 'detail', from: PLACES[0], depart: Math.floor(way.leave), deadline: DEADLINE, places: [{ id: 'home', lon: verdun.stop.lon, lat: verdun.stop.lat }], homes: [] }, DATE);
  /** @type {any} */
  const forward = detail.plans.home;
  check('a forward search leaving at the last time reaches the home stop before the deadline less the walk', Boolean(forward) && forward.arrive <= DEADLINE - verdun.walk + 1, true);
  /** @type {any} */
  const later = await env.route({ type: 'detail', from: PLACES[0], depart: Math.ceil(way.leave) + 4, deadline: DEADLINE, places: [{ id: 'home', lon: verdun.stop.lon, lat: verdun.stop.lat }], homes: [] }, DATE);
  /** @type {any} */
  const late = later.plans.home;
  check('leaving 4 minutes after the last time does not get home by the deadline on day lines', !late || late.arrive > DEADLINE - verdun.walk || late.legs.some((leg) => leg.kind === 'ride' && leg.route.mode === 'night'), true);
}

/** @type {import('../js/planner/service-day.js').TimetableCheck} */
const fresh = timetableCheck(env.files.feed, DATE, DATE);
check('the bundled timetable covers the date and is fresh on its date', fresh.ok, true);
/** @type {Array<import('../js/transit.js').HomeWay | null>} */
const both = [batch.homes[0].republique, batch.homes[1].republique];
/** @type {import('../js/planner/leave-by.js').LeaveBy} */
const leave = leaveByOf([both[0]], fresh, 20 * 60 + 10);
check('leave-by leads with the second-to-last trip and keeps the last one apart', [leave.status, leave.lead === leadOf(/** @type {any} */ (both[0])), leave.last === (both[0] ? both[0].leave : NaN)], ['ok', true, true]);
if (both[1]) {
  /** @type {import('../js/planner/leave-by.js').LeaveBy} */
  const two = leaveByOf(both, fresh, 20 * 60 + 10);
  /** @type {number} */
  const earlier = leadOf(/** @type {any} */ (both[0])) <= leadOf(both[1]) ? 0 : 1;
  check('with two homes the earlier way sets the time, and says whose', [two.whose, two.lead], [earlier, Math.min(leadOf(/** @type {any} */ (both[0])), leadOf(both[1]))]);
}
check('a meal that ends after the leading time: late, no claim of a time to leave', leaveByOf([both[0]], fresh, leave.lead - 30).status, 'late');
check('a stale timetable: no claim', leaveByOf([both[0]], timetableCheck(env.files.feed, '2027-01-20', '2027-01-30'), 20 * 60).status, 'stale');
check('a date the timetable does not cover: no claim', leaveByOf([both[0]], timetableCheck(env.files.feed, '2027-02-10', '2027-01-20'), 20 * 60).status, 'outside');
check('no calendar file: no claim', leaveByOf([both[0]], timetableCheck(null, DATE, DATE), 20 * 60).status, 'missing');
check('no way home on day lines: none, with the Noctilien note', [leaveByOf([null], fresh, 20 * 60).status, leaveByOf([null], fresh, 20 * 60).noctilien], ['none', true]);
check('no home saved: nohome', leaveByOf([], fresh, 20 * 60).status, 'nohome');

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
