/**
 * Checks of the compact map pins (js/pin-labels.js): the icon by kind and cuisine, the cut of long names, the short
 * category, the dish-count pill with its unit and the ranking that decides which pins and labels win a collision.
 * Run from the project folder: node dev/test-pins.mjs
 */
import { pinIconOf, shortName, pinCategory, countPill, rankPins, NAME_MAX } from '../js/pin-labels.js';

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

check('icon: a vegan place gets the leaf whatever its cuisine', pinIconOf({ kind: 'vegan', cat: 'restaurant', osm: { cuisine: 'pizza' } }), 'leaf');
check('icon: a vegetarian place gets the leaf', pinIconOf({ kind: 'vegetarian', cat: 'restaurant' }), 'leaf');
check('icon: chinese and mala get the bowl', [pinIconOf({ kind: 'options', osm: { cuisine: 'chinese;hot_pot' } }), pinIconOf({ kind: 'options', osm: { cuisine: 'mala' } })], ['bowl', 'bowl']);
check('icon: falafel and lebanese get the pita', [pinIconOf({ kind: 'options', osm: { cuisine: 'falafel' } }), pinIconOf({ kind: 'options', osm: { cuisine: 'lebanese' } })], ['pita', 'pita']);
check('icon: pizza, burger', [pinIconOf({ kind: 'options', osm: { cuisine: 'italian_pizza' } }), pinIconOf({ kind: 'options', osm: { cuisine: 'burger' } })], ['pizza', 'burger']);
check('icon: the first cuisine with an icon wins', pinIconOf({ kind: 'options', osm: { cuisine: 'french;burger;pizza' } }), 'burger');
check('icon: a café and a bakery by category', [pinIconOf({ kind: 'options', cat: 'cafe' }), pinIconOf({ kind: 'options', cat: 'bakery' })], ['coffee', 'bread']);
check('icon: the fork by default', pinIconOf({ kind: 'options', cat: 'restaurant', osm: { cuisine: 'french' } }), 'fork');
check('icon: the raw tag wins over the display words', pinIconOf({ kind: 'options', cuisine: '汉堡', osm: { cuisine: 'burger' } }), 'burger');

check('name: short names stay whole', shortName('Riz Riz'), 'Riz Riz');
check('name: 18 characters stay whole', shortName('Le Daily Syrien Ve'), 'Le Daily Syrien Ve');
check('name: longer names are cut with an ellipsis, 18 characters in all', [shortName('Le Daily Syrien Veggie'), Array.from(shortName('Le Daily Syrien Veggie')).length], ['Le Daily Syrien V…', NAME_MAX]);
check('name: the map form ends with three dots', shortName('Le Céleste Gourmand du Marais', undefined, '...'), 'Le Céleste Gour...');
check('name: CJK characters count as one each', shortName('素食天地素食天地素食天地素食天地素食天地'), '素食天地素食天地素食天地素食天地素…');
check('name: spaces are tidied', shortName('  Chez   Hanna '), 'Chez Hanna');

check('category: a vegan place says so', pinCategory({ kind: 'vegan', cat: 'restaurant' }), '纯素店');
check('category: a place with options says its first cuisine', pinCategory({ kind: 'options', cat: 'restaurant', cuisineZh: ['意大利菜', '披萨'], osm: { cuisine: 'italian;pizza' } }), '意大利菜');
check('category: without a cuisine, its category', pinCategory({ kind: 'options', cat: 'cafe', cuisineZh: [], osm: { cuisine: '' } }), '咖啡馆');

check('pill: the count with its unit, never a bare number', [countPill(8), countPill(1), countPill(120)], ['8道', '1道', '99+道']);
check('pill: nothing for 0 or an unknown count', [countPill(0), countPill(-1), countPill(NaN)], ['', '', '']);

/** @type {Map<string, number>} */
const ranks = rankPins([
  { id: 'opt-near', kind: 'options', nomatch: false, count: -1, meters: 50 },
  { id: 'opt-menu-3', kind: 'options', nomatch: false, count: 3, meters: 900 },
  { id: 'opt-menu-9', kind: 'options', nomatch: false, count: 9, meters: 2000 },
  { id: 'veg-far', kind: 'vegetarian', nomatch: false, count: -1, meters: 3000 },
  { id: 'vegan-near', kind: 'vegan', nomatch: false, count: -1, meters: 300 },
  { id: 'vegan-menu', kind: 'vegan', nomatch: false, count: 12, meters: 5000 },
  { id: 'nomatch', kind: 'options', nomatch: true, count: 20, meters: 10 },
  { id: 'opt-far', kind: 'options', nomatch: false, count: -1, meters: 800 },
  { id: 'opt-zero', kind: 'options', nomatch: false, count: 0, meters: 20 },
]);
/** @type {string[]} */
const order = [...ranks.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id);
check('rank: vegan and vegetarian first (menu count, then distance), then options with a count, then the rest by distance, unfit last', order,
  ['vegan-menu', 'vegan-near', 'veg-far', 'opt-menu-9', 'opt-menu-3', 'opt-zero', 'opt-near', 'opt-far', 'nomatch']);
check('rank: keys are 0..n-1', [...ranks.values()].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
check('rank: an unknown distance goes after the known ones, ties by id', [...rankPins([
  { id: 'b', kind: 'options', nomatch: false, count: -1, meters: Infinity },
  { id: 'a', kind: 'options', nomatch: false, count: -1, meters: Infinity },
  { id: 'c', kind: 'options', nomatch: false, count: -1, meters: 10 },
]).entries()].sort((x, y) => x[1] - y[1]).map(([id]) => id), ['c', 'a', 'b']);

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
