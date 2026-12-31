/**
 * Checks of the planner's filter and its open relaxation (js/planner/relax.js), on synthetic venues (made up for the
 * check, not real places): the strict filter first, then the fixed order area, cuisine, diet, hours, each step taken
 * only while fewer than three venues are in, every step recorded so the card can say it; closing times keep a
 * 45-minute margin, a closure the website announces drops the venue, and the cuisine tags are read from the raw tag.
 * Run from the project folder: node dev/test-relax.mjs
 */
import * as R from '../js/planner/relax.js';
import { parseIntent } from '../js/planner/intent-rules.js';
import { parseHours } from '../js/osm-hours.js';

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
 * Make a synthetic venue.
 * @param {string} id The id.
 * @param {Partial<Record<string, any>>} given What differs from a plain vegan place open every day 11:00-23:00 in the 12e.
 * @returns {any} The venue.
 */
function venue(id, given = {}) {
  return {
    id, name: `Test ${id}`, source: 'osm', kind: 'vegan', dep: '75', arr: 12, lon: 2.39, lat: 48.84,
    parsed: parseHours(given.hours === undefined ? 'Mo-Su 11:00-23:00' : given.hours),
    osm: { cuisine: given.cuisine || '', checked: '2026-10-01' }, fitLevel: 'fits', ...given,
  };
}

/** The context: Wednesday 30 December 2026, the start in the 12e, arrival 19:30 everywhere. @type {R.FilterContext} */
const CTX = {
  origin: { lon: 2.39, lat: 48.84 },
  date: '2026-12-30',
  today: '2026-12-30',
  arriveAt: () => 19 * 60 + 30,
  fit: (item) => ({ level: item.fitLevel, reasons: [] }),
  notice: (item) => item.notice || null,
  areaCentre: { lon: 2.395, lat: 48.84 },
};

/** The intent of "12区 素的麻辣烫". @type {any} */
const MALA = parseIntent('12区 素的麻辣烫', { clock: 18 * 60, year: 2026 });

// ---- cuisine tags ----
check('the raw cuisine tag decides: chinese;soup is the family of 麻辣烫, a name with Mala is the dish', [
  R.cuisineMatch(venue('a', { cuisine: 'chinese;soup' }), 'mala'),
  R.cuisineMatch(venue('b', { name: 'Mala Test' }), 'mala'),
  R.cuisineMatch(venue('c', { cuisine: 'italian' }), 'mala'),
  R.cuisineMatch(venue('d'), ''),
], ['loose', 'strict', 'any', 'none']);
check('Malakoff is not mala', R.cuisineMatch(venue('e', { name: 'Palais Malakoff' }), 'mala'), 'any');

// ---- the strict filter ----
/** @type {any[]} */
const strictSet = [venue('m1', { name: 'Mala One', arr: 12 }), venue('m2', { name: 'Mala Two', arr: 12 }), venue('m3', { name: 'Mala Three', arr: 12 })];
/** @type {any} */
const enough = R.relaxUntil(strictSet, MALA, CTX);
check('three matches in the 12e: nothing is relaxed', [enough.kept.length, enough.steps.length], [3, 0]);

// ---- area first ----
/** @type {any[]} */
const elsewhere = [
  venue('far1', { name: 'Mala Far', arr: 13, lon: 2.36, lat: 48.83 }),
  venue('far2', { name: 'Mala Farther', arr: 11, lon: 2.38, lat: 48.86 }),
  venue('far3', { name: 'Mala Third', arr: 20, lon: 2.40, lat: 48.86 }),
  venue('near-chinese', { cuisine: 'chinese', arr: 12 }),
];
/** @type {any} */
const widened = R.relaxUntil(elsewhere, MALA, CTX);
check('no 麻辣烫 in the 12e: the area widens first, and only the area', widened.steps.map((step) => step.step), ['area']);
check('the step records the counts before and after', [widened.steps[0].before, widened.steps[0].after >= 3], [0, true]);
check('a widened area keeps the dish asked for, not the Chinese place next door', widened.kept.every((item) => item.cuisine === 'strict'), true);

// ---- then the cuisine ----
/** @type {any[]} */
const fewDishes = [venue('one', { name: 'Mala Only', arr: 13, lon: 2.36, lat: 48.83 }), venue('ch1', { cuisine: 'chinese' }), venue('ch2', { cuisine: 'sichuan', arr: 11, lon: 2.38, lat: 48.86 })];
/** @type {any} */
const family = R.relaxUntil(fewDishes, MALA, CTX);
check('too few even after the widest area: the cuisine family comes in next', family.steps.map((step) => step.step), ['area', 'cuisine']);
check('the cuisine step stops at the family when that is enough', family.criteria.cuisineLevel, 1);
check('the widenings of one kind read as one step', family.steps.filter((step) => step.step === 'area').length, 1);

// ---- then places to be checked, then unknown hours ----
/** @type {any[]} */
const doubtful = [venue('v1'), venue('v2', { fitLevel: 'check' }), venue('v3', { hours: '' }), venue('v4', { fitLevel: 'no' })];
/** @type {any} */
const plain = parseIntent('12区晚饭', { clock: 18 * 60, year: 2026 });
/** @type {any} */
const last = R.relaxUntil(doubtful, plain, CTX);
check('the order of the steps without a cuisine: area, diet, hours', last.steps.map((step) => step.step), ['area', 'diet', 'hours']);
check('a place that does not suit the diet never comes in', last.kept.map((item) => item.venue.id).sort(), ['v1', 'v2', 'v3']);
check('the order of all the steps is fixed', R.RELAX_STEPS, ['area', 'cuisine', 'diet', 'hours']);

// ---- hours ----
check('closing 30 minutes after the arrival: out; 45 minutes after: in', [
  R.filterVenues([venue('late', { hours: 'Mo-Su 11:00-20:00' })], plain, { areaLevel: 0, cuisineLevel: 0, allowCheck: false, allowUnknownHours: false }, CTX).length,
  R.filterVenues([venue('ok', { hours: 'Mo-Su 11:00-20:15' })], plain, { areaLevel: 0, cuisineLevel: 0, allowCheck: false, allowUnknownHours: false }, { ...CTX, arriveAt: () => 19 * 60 }).length,
], [0, 1]);
check('closed on that weekday: out', R.filterVenues([venue('we', { hours: 'Th-Su 11:00-23:00' })], plain, { areaLevel: 0, cuisineLevel: 0, allowCheck: false, allowUnknownHours: true }, CTX).length, 0);
check('an evening past midnight is still open', R.openWindow(parseHours('Mo-Su 18:00-02:00'), '2026-12-30', 23 * 60 + 30), { open: true, until: 26 * 60 });
check('the website says closed for the holidays: out', R.filterVenues([venue('shut', { notice: { type: 'closed', from: '2026-12-24', to: '2027-01-04' } })], plain, { areaLevel: 0, cuisineLevel: 0, allowCheck: true, allowUnknownHours: true }, CTX).length, 0);
check('only the map data counts (a listed place without an OSM source is left out)', R.filterVenues([venue('ov', { source: 'overture' })], plain, { areaLevel: 3, cuisineLevel: 2, allowCheck: true, allowUnknownHours: true }, CTX).length, 0);

// ---- near me ----
/** @type {any} */
const walk = parseIntent('午饭 走路10分钟以内', { clock: 12 * 60, year: 2026 });
check('a walk limit of 10 minutes keeps a place 600 m away and leaves one 1.5 km away', [
  R.inArea(venue('w1', { lon: 2.39 + 0.008, lat: 48.84 }), walk, 0, CTX).inside,
  R.inArea(venue('w2', { lon: 2.39 + 0.02, lat: 48.84 }), walk, 0, CTX).inside,
], [true, false]);
check('allium risk is read from the venue’s own tags (hot pot yes, salad no)', [R.alliumRisky(venue('r1', { cuisine: 'hot_pot' })), R.alliumRisky(venue('r2', { cuisine: 'salad' }))], [true, false]);

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
