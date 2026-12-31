/**
 * Checks of the rules added for the simpler app: the diet rule for meat-centred places (js/store.js meatCentred,
 * dietFit), the order of equally near places, the search words (js/search-words.js: synonyms, arrondissements,
 * communes and postcodes, one-letter typos), how 看路线 starts (js/nav.js routeMode) and whether a place is open when
 * the journey arrives (js/nav.js openOnArrival). Run from the project folder: node dev/test-simple.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** @type {string} */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Answer a fetch of a file of the app from the disk, as the browser would from the site.
 * @param {string} file A path relative to the app folder.
 * @returns {Promise<{ok: boolean, json: () => Promise<unknown>}>} The parsed file, or a failed response.
 */
async function diskFetch(file) {
  /** @type {unknown} */
  let value = null;
  /** @type {boolean} */
  let ok = true;
  try {
    value = JSON.parse(readFileSync(path.join(ROOT, String(file)), 'utf8'));
  } catch (error) {
    ok = false;
  }
  return {
    ok,
    /**
     * Give the body, already parsed.
     * @returns {Promise<unknown>} The value.
     */
    json() {
      return Promise.resolve(value);
    },
  };
}

/** @type {Map<string, string>} */
const storage = new Map();
globalThis.window = /** @type {any} */ ({ location: { search: '' } });
globalThis.localStorage = /** @type {any} */ ({
  /**
   * Read a value.
   * @param {string} key The key.
   * @returns {string | null} The value.
   */
  getItem(key) {
    return storage.has(key) ? /** @type {string} */ (storage.get(key)) : null;
  },
  /**
   * Keep a value.
   * @param {string} key The key.
   * @param {string} value The value.
   * @returns {void}
   */
  setItem(key, value) {
    storage.set(key, value);
  },
  /**
   * Drop a value.
   * @param {string} key The key.
   * @returns {void}
   */
  removeItem(key) {
    storage.delete(key);
  },
});
globalThis.fetch = /** @type {any} */ (diskFetch);

/** @type {typeof import('../js/store.js')} */
const store = await import('../js/store.js');
/** @type {typeof import('../js/search-words.js')} */
const words = await import('../js/search-words.js');
/** @type {typeof import('../js/nav.js')} */
const nav = await import('../js/nav.js');
/** @type {typeof import('../js/osm-hours.js')} */
const hours = await import('../js/osm-hours.js');

/** @type {{passed: number, failed: string[]}} */
const tally = { passed: 0, failed: [] };

/**
 * Record one check.
 * @param {string} name What is checked.
 * @param {unknown} actual The value the code produced.
 * @param {unknown} expected The value it should produce.
 * @returns {void}
 */
function check(name, actual, expected) {
  /** @type {string} */
  const a = JSON.stringify(actual);
  /** @type {string} */
  const e = JSON.stringify(expected);
  if (a === e) tally.passed += 1;
  else tally.failed.push(`${name}: got ${a}, expected ${e}`);
}

await store.loadData();
store.usePlaces(JSON.parse(readFileSync(path.join(ROOT, 'data/map/communes.json'), 'utf8')));

/**
 * Build a real venue from a few OpenStreetMap fields.
 * @param {Record<string, unknown>} patch The fields.
 * @returns {import('../js/store.js').Venue} The cleaned venue.
 */
function venue(patch) {
  return /** @type {import('../js/store.js').Venue} */ (store.cleanOsmVenue({ id: 'n1', name: 'Test', lat: 48.85, lon: 2.35, kind: 'options', veg: 'yes', cat: 'fast_food', dep: '75', commune: 'Paris', arr: 1, ...patch }));
}

// ---- the diet rule: meat-centred places with only options are not 适合 for a strict diet ----
/** @type {import('../js/store.js').Venue} */
const burger = venue({ id: 'n11', cuisine: 'burger' });
/** @type {import('../js/store.js').Venue} */
const kebabVegan = venue({ id: 'n12', cuisine: 'kebab', vegan: 'yes' });
/** @type {import('../js/store.js').Venue} */
const frenchBurger = venue({ id: 'n13', cuisine: 'french;burger' });
/** @type {import('../js/store.js').Venue} */
const veganBurger = venue({ id: 'n14', cuisine: 'burger', kind: 'vegan', vegan: 'only', veg: 'yes' });
check('a burger place with only a veg option is meat-centred', store.meatCentred(burger), true);
check('a vegan tag keeps a kebab place in', store.meatCentred(kebabVegan), false);
check('only the main (first) cuisine counts', store.meatCentred(frenchBurger), false);
check('a vegan burger place is never meat-centred', store.meatCentred(veganBurger), false);
for (const base of ['vegan', 'lacto', 'ovo-lacto', 'ovo']) {
  check(`${base}: a meat-centred place is level no, worded as such`, [store.dietFit(burger, { base, avoid: [] }).level, store.dietFit(burger, { base, avoid: [] }).short], ['no', '以肉为主']);
}
check('有素就行 keeps a meat-centred place as one to ask', store.dietFit(burger, { base: 'flex', avoid: [] }).level, 'ask');
check('有素就行 takes a vegetarian place as a fit', store.dietFit(venue({ id: 'n15', kind: 'vegetarian', veg: 'only' }), { base: 'flex', avoid: [] }).level, 'fits');
check('a place with options that is not meat-centred stays one to ask', store.dietFit(frenchBurger, { base: 'ovo-lacto', avoid: [] }).level, 'ask');
store.set({ profile: { base: 'ovo-lacto', avoid: [] }, query: '', filters: store.cleanFilters(null), mine: true, sort: 'distance' });
check('蛋奶素: a listed place with options and a meat cuisine first always has a vegan tag (McDonald\u2019s tagged diet:vegan=yes stays)', store.results().listed.filter((row) => row.venue.kind === 'options' && store.MEAT_CUISINES.includes(String(row.venue.osm && row.venue.osm.cuisine).split(';')[0]) && !['yes', 'only'].includes(String(row.venue.osm && row.venue.osm.vegan))).length, 0);
store.set({ profile: { base: 'flex', avoid: [] } });
check('有素就行: they come back', store.results().listed.some((row) => /^(KFC|Burger King)/i.test(row.venue.name)), true);
store.set({ profile: { base: 'ovo-lacto', avoid: [] } });

// ---- equally near places: vegan and vegetarian first ----
store.setHere({ lon: 2.3793, lat: 48.8366 });
/** @type {import('../js/store.js').VenueRow[]} */
const near = store.results().listed;
/** @type {boolean} */
let banded = true;
for (let i = 1; i < near.length; i += 1) {
  /** @type {import('../js/store.js').VenueRow} */
  const a = near[i - 1];
  /** @type {import('../js/store.js').VenueRow} */
  const b = near[i];
  if (store.closedForToday(a.venue) !== store.closedForToday(b.venue)) continue;
  if (Math.floor(a.distance.meters / store.NEAR_BAND) === Math.floor(b.distance.meters / store.NEAR_BAND) && a.venue.kind === 'options' && (b.venue.kind === 'vegan' || b.venue.kind === 'vegetarian')) banded = false;
}
check('within a band of NEAR_BAND metres no place with options comes before a vegan or vegetarian one', banded, true);
store.setHere(null);

// ---- the search words ----
/**
 * Search the real venues and give what is listed.
 * @param {string} query The search text.
 * @returns {import('../js/store.js').VenueRow[]} The listed rows.
 */
function search(query) {
  store.set({ query, mine: false });
  return store.results().listed;
}
check('素食 finds the vegan and vegetarian places only', [search('素食').length, search('素食').every((row) => row.venue.kind === 'vegan' || row.venue.kind === 'vegetarian')], [124, true]);
check('vegetarian and végétarien say the same', [search('vegetarian').length, search('Végétarien').length, search('素').length], [124, 124, 124]);
check('纯素, vegan and végane find the vegan places', [search('纯素').length, search('vegan').length, search('végane').length, search('vegan').every((row) => row.venue.kind === 'vegan')], [76, 76, 76, true]);
/** @type {import('../js/store.js').VenueRow[]} */
const mala = search('麻辣烫');
check('麻辣烫 finds Chinese, Sichuan, noodle and soup places', [mala.length > 40, mala.every((row) => /chinese|sichuan|szechuan|hot_?pot|noodle|soup|malatang/i.test((row.venue.osm && row.venue.osm.cuisine) || row.venue.cuisine))], [true, true]);
check('mala, 火锅 and hot pot say the same as 麻辣烫', [search('mala').length, search('火锅').length, search('hot pot').length], [mala.length, mala.length, mala.length]);
check('mala never finds Himalaya', search('mala').some((row) => /himalaya/i.test(row.venue.name)), false);
check('中餐, chinois and chinese say the same', [search('中餐').length > 50, search('chinois').length, search('chinese').length], [true, search('中餐').length, search('中餐').length]);
/** @type {number} */
const falafel = search('falafel').length;
check('falafel, 法拉费 and the typo falafal find the falafel places', [falafel > 0, search('法拉费').length, search('falafal').length >= falafel], [true, falafel, true]);
check('a typo is forgiven only when the word finds nothing as it is: marne is not maine', search('Marne').every((row) => /marne/i.test(`${row.venue.commune} ${row.venue.name} ${row.venue.street}`)), true);
for (const query of ['13e', '13区', '13ème', '13eme', '75013', 'Paris 13', '巴黎13区']) {
  /** @type {import('../js/store.js').VenueRow[]} */
  const rows = search(query);
  check(`"${query}" is the 13th arrondissement`, [rows.length > 30, rows.every((row) => row.venue.arr === 13)], [true, true]);
}
check('1er is the 1st arrondissement', search('1er').every((row) => row.venue.arr === 1), true);
check('a bare 13 is a department, not an arrondissement', search('13').length, 0);
for (const query of ['Thiais', 'choisy-le-roi', '94320', 'Choisy le Roi']) {
  store.set({ query, mine: false });
  /** @type {ReturnType<typeof store.queryPlace>} */
  const place = store.queryPlace();
  check(`"${query}" moves to the commune and lists what is around, unfiltered`, [Boolean(place && place.around), store.results().listed.length, store.results().listed[0].venue.dep], [true, 2189, '94']);
}
check('94320 is Thiais', store.queryPlace('94320') && /** @type {any} */ (store.queryPlace('94320')).commune, 'Thiais');
check('arrOfWord', [words.arrOfWord('13e'), words.arrOfWord('20eme'), words.arrOfWord('75116'), words.arrOfWord('21e'), words.arrOfWord('13'), words.arrOfWord('75021')], [13, 20, 16, 0, 0, 0]);
check('withinOne', [words.withinOne('falafel', 'falafal'), words.withinOne('falafel', 'falfel'), words.withinOne('falafel', 'aflafel'), words.withinOne('falafel', 'falafelxx')], [true, true, true, false]);
store.set({ query: '', mine: true });

// ---- 看路线: walking under 2 km, public transport first beyond ----
check('routeMode', [nav.routeMode(300), nav.routeMode(1999), nav.routeMode(2000), nav.routeMode(2001), nav.routeMode(8000), nav.routeMode(NaN)], ['walk', 'walk', 'walk', 'transit', 'transit', 'walk']);

// ---- open when the journey arrives ----
/** @type {import('../js/osm-hours.js').Hours} */
const lunch = hours.parseHours('Mo-Sa 12:00-14:30');
/** @type {{year: number, month: number, day: number}} */
const thursday = { year: 2026, month: 12, day: 31 };
check('open on arrival at 13:00 on a Thursday', nav.openOnArrival(lunch, thursday, 13 * 60), true);
check('closed on arrival at 14:45', nav.openOnArrival(lunch, thursday, 14 * 60 + 45), false);
check('closed on arrival at 11:50, before it opens', nav.openOnArrival(lunch, thursday, 11 * 60 + 50), false);
check('an arrival after midnight falls on the next day (a public holiday the hours say nothing about: unknown)', nav.openOnArrival(lunch, thursday, 24 * 60 + 13 * 60), null);
check('a Sunday arrival is closed', nav.openOnArrival(lunch, { year: 2027, month: 1, day: 3 }, 13 * 60), false);
check('a public holiday the hours name is read', nav.openOnArrival(hours.parseHours('Mo-Su 12:00-22:00; PH off'), { year: 2027, month: 1, day: 1 }, 13 * 60), false);
check('hours that cannot be read say nothing', [nav.openOnArrival(hours.parseHours('sur rendez-vous'), thursday, 600), nav.openOnArrival(undefined, thursday, 600)], [null, null]);

// ---- the diet card (js/diet-card-text.js) ----
/** @type {typeof import('../js/diet-card-text.js')} */
const card = await import('../js/diet-card-text.js');
check('五辛 is the full list on the Chinese card', card.cardNote({ base: 'vegan', avoid: ['allium'] }, 'zh').includes('葱、蒜、韭菜、洋葱、薤（藠头）、兴渠'), true);
check('the French card names every allium, asa-fœtida included', ['ail', 'oignon', 'oignon vert', 'échalote', 'poireau', 'ciboulette', 'asa-fœtida'].every((word) => card.cardNote({ base: 'lacto', avoid: ['allium'] }, 'fr').includes(word)), true);
check('a strict diet adds broth, animal fat, gelatine and fish sauce in each language; 有素就行 does not', [card.cardNote({ base: 'vegan', avoid: [] }, 'fr').includes('gélatine'), card.cardNote({ base: 'ovo', avoid: [] }, 'en').includes('fish sauce'), card.cardNote({ base: 'lacto', avoid: [] }, 'zh').includes('鱼露'), card.cardNote({ base: 'flex', avoid: [] }, 'fr').includes('gélatine')], [true, true, true, false]);
check('French card typography: a no-break space before ? and :', /\u00a0\?/.test(card.cardNote({ base: 'vegan', avoid: [] }, 'fr')) && /\u00a0:/.test(card.cardNote({ base: 'vegan', avoid: [] }, 'fr')), true);
check('honey is said once for a vegan', card.cardNote({ base: 'vegan', avoid: ['honey'] }, 'en').split('honey').length - 1, 1);
check('the card has three languages', card.CARD_LANGS, ['fr', 'en', 'zh']);

for (const line of tally.failed) console.log(`  FAILED ${line}`);
console.log(`${tally.passed} passed, ${tally.failed.length} failed`);
process.exit(tally.failed.length ? 1 : 0);
