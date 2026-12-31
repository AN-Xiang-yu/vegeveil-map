/**
 * What the compact map pins say, kept apart from js/map.js so it can be tested without a browser
 * (dev/test-pins.mjs): the icon of a venue by its kind and cuisine, its name cut to fit, the short grey category under
 * it, the dish-count pill and the ranking that decides which pins and labels win when they would collide (MapLibre's
 * symbol-sort-key: a lower key is placed first).
 */
import { KIND, CAT, cuisineWords, itemWord } from './labels.js';
import { t } from './i18n.js';

/**
 * @typedef {'leaf' | 'bowl' | 'pita' | 'coffee' | 'bread' | 'burger' | 'pizza' | 'fork'} PinIcon The icon inside a
 *   compact pin: a leaf for a vegan or vegetarian place, else by its cuisine or category (fork by default).
 * @typedef {{id: string, kind: string, nomatch: boolean, count: number, meters: number}} RankEntry What the ranking
 *   reads of a venue: its kind, whether its tags say it does not suit the profile, its menu count (-1 when not known)
 *   and its distance in metres (Infinity when not known).
 */

/** The longest name a pin label shows before it is cut with an ellipsis. @type {number} */
export const NAME_MAX = 18;

/**
 * OpenStreetMap cuisine values and the icon each one gets, checked in this order (the first value of the tag that is
 * listed wins).
 * @type {Array<[PinIcon, string[]]>}
 */
const CUISINE_ICONS = [
  ['pizza', ['pizza', 'italian_pizza']],
  ['burger', ['burger', 'american', 'diner']],
  ['pita', ['falafel', 'lebanese', 'syrian', 'middle_eastern', 'kebab', 'turkish', 'greek', 'arab', 'oriental', 'israeli', 'mediterranean', 'moroccan', 'couscous']],
  ['bowl', ['chinese', 'asian', 'japanese', 'vietnamese', 'thai', 'korean', 'ramen', 'noodle', 'noodles', 'sushi', 'poke', 'bowl', 'tibetan', 'nepalese', 'indonesian', 'malaysian', 'taiwanese', 'sichuan', 'hot_pot', 'mala', 'bento', 'dumpling', 'cantonese', 'indian']],
  ['coffee', ['coffee_shop', 'bubble_tea', 'tea', 'teahouse', 'juice', 'smoothie']],
  ['bread', ['bakery', 'pastry', 'cake', 'pie', 'donut', 'bagel', 'brunch', 'breakfast', 'crepe', 'pancake']],
];

/**
 * Choose the icon inside a venue's compact pin: a leaf for a vegan or vegetarian place; otherwise by the first
 * cuisine value that has an icon, then by the category (a café gets a cup, a bakery bread); a fork by default.
 * @param {{kind?: string, cat?: string, cuisine?: string, osm?: {cuisine?: string}}} venue The venue: the raw tag of
 *   OpenStreetMap (osm.cuisine, "chinese;asian") is read first.
 * @returns {PinIcon} The icon.
 */
export function pinIconOf(venue) {
  if (venue.kind === 'vegan' || venue.kind === 'vegetarian') return 'leaf';
  /** @type {string[]} */
  const values = String((venue.osm && venue.osm.cuisine) || venue.cuisine || '').toLowerCase().split(/[;,]/).map((value) => value.trim()).filter(Boolean);
  for (const value of values) {
    for (const [name, list] of CUISINE_ICONS) {
      if (list.includes(value)) return name;
    }
  }
  if (venue.cat === 'cafe') return 'coffee';
  if (venue.cat === 'bakery') return 'bread';
  return 'fork';
}

/**
 * Cut a name to fit a pin label: at most NAME_MAX characters (counted as the reader sees them), the rest replaced by
 * an ellipsis. Names are never translated. The map passes "..." because its bundled label font has no "…".
 * @param {string} name The venue's name.
 * @param {number} [max] The most characters.
 * @param {string} [ellipsis] What marks the cut.
 * @returns {string} The name, or its first characters and the ellipsis, max characters in all.
 */
export function shortName(name, max = NAME_MAX, ellipsis = '…') {
  /** @type {string[]} */
  const chars = Array.from(String(name || '').trim().replace(/\s+/g, ' '));
  if (chars.length <= max) return chars.join('');
  return `${chars.slice(0, Math.max(1, max - Array.from(ellipsis).length)).join('').trimEnd()}${ellipsis}`;
}

/**
 * Write the short grey category under a pin's name, in the language of the page: 纯素店 or 素食店 for a vegan or
 * vegetarian place, else its first cuisine word (意大利菜) or its category (咖啡馆, 餐厅).
 * @param {{kind?: string, cat?: string, cuisineZh?: string[], osm?: {cuisine?: string}}} venue The venue.
 * @returns {string} The category; '' when nothing is known.
 */
export function pinCategory(venue) {
  if (venue.kind === 'vegan' || venue.kind === 'vegetarian') return KIND[venue.kind].long;
  /** @type {string[]} */
  const words = cuisineWords(/** @type {any} */ (venue), 1);
  if (words.length) return words[0];
  return venue.cat && CAT[venue.cat] ? CAT[venue.cat].label : '';
}

/**
 * Write the dish-count pill of a pin, with its unit so it never reads as a cluster count: "8道", "8 plats", "8 dishes".
 * @param {number} n The count of dishes the menu labels for the profile.
 * @param {{cat?: string} | null} [venue] The venue, for the measure word (道 or 样).
 * @returns {string} The pill's text; '' for a count that is not a positive whole number.
 */
export function countPill(n, venue = null) {
  if (!Number.isInteger(n) || n <= 0) return '';
  return t('map.pin.count', { n: n > 99 ? '99+' : n, word: itemWord(venue || null, n) });
}

/**
 * Give the tier of a venue in the ranking: 0 for a vegan or vegetarian place, 1 for a place with options whose menu
 * labels some dishes for the profile, 2 for the other places with options, 3 for a place whose tags say it does not
 * suit the profile.
 * @param {RankEntry} entry The venue's ranking facts.
 * @returns {number} The tier; lower ranks first.
 */
function tierOf(entry) {
  if (entry.nomatch) return 3;
  if (entry.kind === 'vegan' || entry.kind === 'vegetarian') return 0;
  return entry.count > 0 ? 1 : 2;
}

/**
 * Rank the venues for the map's collision pass, like Google Maps does with its places: vegan and vegetarian places
 * first, then places with options whose menu labels dishes for the profile, then the others, then those that do not
 * suit; within a tier the larger menu count first, then the nearer place, then the id (so the order never flickers).
 * @param {RankEntry[]} entries The venues.
 * @returns {Map<string, number>} The sort key of each venue id: 0 for the first, 1 for the next, and so on.
 */
export function rankPins(entries) {
  /** @type {RankEntry[]} */
  const sorted = [...entries].sort((a, b) => tierOf(a) - tierOf(b)
    || (b.count > 0 ? b.count : -1) - (a.count > 0 ? a.count : -1)
    || (Number.isFinite(a.meters) ? a.meters : Infinity) - (Number.isFinite(b.meters) ? b.meters : Infinity)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  /** @type {Map<string, number>} */
  const keys = new Map();
  sorted.forEach((entry, index) => keys.set(entry.id, index));
  return keys;
}
