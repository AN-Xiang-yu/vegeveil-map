/**
 * Checks of the phone sheet's snapping (js/frame.js snapTarget, venueHalfStop): a short drag or a flick moves to the
 * next resting state like Google Maps, anything else falls back, and the half state rises for an open venue page.
 * Run from the project folder: node dev/test-sheet.mjs
 */
import { snapTarget, venueHalfStop, SNAP_DISTANCE, SNAP_FLICK } from '../js/frame.js';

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

/** The resting positions of a 412 x 915 phone. @type {{peek: number, half: number, full: number}} */
const stops = { full: 140, half: 422, peek: 633 };

check('the distance threshold is 24px', SNAP_DISTANCE, 24);
check('the flick threshold is 0.4 px/ms', SNAP_FLICK, 0.4);
check('a 23px drag up from half falls back to half', snapTarget(stops, 422, 399, 0), 'half');
check('a 24px drag up from half goes to full', snapTarget(stops, 422, 398, 0), 'full');
check('a 24px drag down from half goes to peek', snapTarget(stops, 422, 446, 0), 'peek');
check('a 30px drag up from peek goes to half', snapTarget(stops, 633, 603, 0), 'half');
check('a long drag up from peek past half, nearer full, goes to full', snapTarget(stops, 633, 200, 0), 'full');
check('a long drag up from peek just past half goes to half', snapTarget(stops, 633, 400, 0), 'half');
check('a 10px flick up from half goes to full', snapTarget(stops, 422, 412, -0.6), 'full');
check('a 10px flick down from half goes to peek', snapTarget(stops, 422, 432, 0.6), 'peek');
check('a slow 10px move stays', snapTarget(stops, 422, 412, -0.2), 'half');
check('a flick up from full stays at full', snapTarget(stops, 140, 130, -1), 'full');
check('a flick down from peek stays at peek', snapTarget(stops, 633, 640, 1), 'peek');
check('a drag up then a flick down goes down from where the sheet is', snapTarget(stops, 633, 300, 0.8), 'half');
check('a drag down at full of 24px goes to half', snapTarget(stops, 140, 164, 0), 'half');
check('the half state rises for a tall venue head', venueHalfStop(422, 140, 827, 450), 377);
check('the half state never sinks for a short venue head', venueHalfStop(422, 140, 827, 200), 422);
check('the half state never goes above full', venueHalfStop(422, 140, 827, 900), 140);
check('no venue page: the plain half state', venueHalfStop(422, 140, 827, 0), 422);

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
