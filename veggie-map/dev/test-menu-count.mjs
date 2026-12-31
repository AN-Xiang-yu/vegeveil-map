/**
 * Checks of the one source of truth for "能吃几道" in js/store.js (eatCount, cleanMenuCounts, pinNumber, eatWords):
 * a venue's count comes only from data/menu-counts.json (here a fixture served in place of the file, never written
 * to data/); a venue without a count stays null, so its pin keeps the icon and never shows a made-up number.
 * Run from the project folder: node dev/test-menu-count.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** @type {string} */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** @type {Map<string, string>} */
const storage = new Map();
/**
 * The menu-count file the stand-in fetch serves in place of data/menu-counts.json; null serves the file on disk.
 * @type {{file: unknown}}
 */
const fixture = { file: null };

/**
 * Build a minimal fetch response.
 * @param {boolean} ok Whether the request succeeded.
 * @param {unknown} value What json() gives.
 * @returns {{ok: boolean, json: () => Promise<unknown>}} The response.
 */
function answer(ok, value) {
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

/**
 * Answer a fetch of a file of the app from the disk, or the fixture for the menu-count file when one is set.
 * @param {string} file A path relative to the app folder.
 * @returns {Promise<{ok: boolean, json: () => Promise<unknown>}>} The parsed file, or a failed response.
 */
async function diskFetch(file) {
  if (String(file) === 'data/menu-counts.json' && fixture.file !== null) return answer(true, fixture.file);
  try {
    return answer(true, JSON.parse(readFileSync(path.join(ROOT, String(file)), 'utf8')));
  } catch (error) {
    return answer(false, null);
  }
}

globalThis.window = /** @type {any} */ ({ location: { search: '' } });
globalThis.localStorage = /** @type {any} */ ({
  /**
   * Read a value from the stand-in storage.
   * @param {string} key The storage key.
   * @returns {string | null} The value, or null when nothing is stored.
   */
  getItem(key) {
    return storage.has(key) ? /** @type {string} */ (storage.get(key)) : null;
  },
  /**
   * Keep a value in the stand-in storage.
   * @param {string} key The storage key.
   * @param {string} value The value.
   * @returns {void}
   */
  setItem(key, value) {
    storage.set(key, value);
  },
  /**
   * Remove a value from the stand-in storage.
   * @param {string} key The storage key.
   * @returns {void}
   */
  removeItem(key) {
    storage.delete(key);
  },
});
globalThis.fetch = /** @type {any} */ (diskFetch);

/** @type {typeof import('../js/store.js')} */
const store = await import('../js/store.js');

/** @type {{passed: number, failed: string[]}} */
const tally = { passed: 0, failed: [] };

/**
 * Record one check.
 * @param {string} name What is being checked.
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

/** @type {import('../js/store.js').Profile} */
const vegan = { base: 'vegan', avoid: [] };
/** @type {import('../js/store.js').Profile} */
const ovoLacto = { base: 'ovo-lacto', avoid: [] };
/** @type {import('../js/store.js').Profile} */
const lacto = { base: 'lacto', avoid: [] };
/** @type {import('../js/store.js').Profile} */
const strict = { base: 'vegan', avoid: ['allium', 'gluten', 'nuts', 'soy', 'spicy'] };

/* pure helpers */
check('pin number: one and two digits as they are', [store.pinNumber(0), store.pinNumber(7), store.pinNumber(42), store.pinNumber(99)], ['0', '7', '42', '99']);
check('pin number: past 99 is capped', [store.pinNumber(100), store.pinNumber(250)], ['99+', '99+']);
check('words: a menu count says what the menu labels, never 能吃', store.eatWords({ n: 12, total: 30, url: '', d: '' }), '菜单标素 12 道');
check('words: a count with its measure word', store.eatWords({ n: 3, total: 9, url: '', d: '' }, '样'), '菜单标素 3 样');
check('words: nothing labelled for the user', store.eatWords({ n: 0, total: 9, url: '', d: '' }), '菜单上没有标素的菜');
check('clean: a missing or broken file gives no counts', [store.cleanMenuCounts(null).size, store.cleanMenuCounts('x').size, store.cleanMenuCounts({ venues: [] }).size, store.cleanMenuCounts({ header: {} }).size], [0, 0, 0, 0]);
/** @type {Map<string, import('../js/store.js').MenuCount>} */
const cleaned = store.cleanMenuCounts({
  header: { date: '2026-12-01', method: 'test', source: 'test' },
  venues: {
    n1: { dishes: 20, veg: 5, vegan: 7, url: 'https://example.org/menu', d: '2026-12-01' },
    w2: { dishes: 4, veg: 3, vegan: 2 },
    r3: { dishes: 10, veg: -1, vegan: 2 },
    n4: { dishes: 10, veg: 1.5, vegan: 2 },
    n5: { dishes: '10', veg: 1, vegan: 2 },
    v01: { dishes: 10, veg: 1, vegan: 2 },
    'ovt:ab12': { dishes: 6, veg: 0, vegan: 6, url: 'javascript:alert(1)', d: 'yesterday' },
    n6: 'broken',
  },
});
check('clean: only whole counts that add up, of real ids', [...cleaned.keys()], ['n1', 'ovt:ab12']);
check('clean: url only http(s), day only YYYY-MM-DD', [cleaned.get('n1'), cleaned.get('ovt:ab12')], [{ dishes: 20, veg: 5, vegan: 7, url: 'https://example.org/menu', d: '2026-12-01' }, { dishes: 6, veg: 0, vegan: 6, url: '', d: '' }]);

/* the shipped file (tools/freshness/menu_counts.py): every count is usable, sourced and dated; unlabelled menus give none */
/** @type {{header: object, venues: Record<string, Record<string, unknown>>, unlabelled: Record<string, Record<string, unknown>>}} */
const shipped = JSON.parse(readFileSync(path.join(ROOT, 'data/menu-counts.json'), 'utf8'));
/** @type {string[]} */
const shippedIds = Object.keys(shipped.venues);
check('shipped file: a header and some venues', [Object.keys(shipped.header).sort(), shippedIds.length > 0], [['date', 'method', 'source'], true]);
check('shipped file: every entry is kept by cleanMenuCounts', store.cleanMenuCounts(shipped).size, shippedIds.length);
check('shipped file: every entry has its menu page, its day and how it was counted', shippedIds.every((id) => {
  /** @type {Record<string, unknown>} */
  const entry = shipped.venues[id];
  return /^https?:\/\//.test(String(entry.url)) && /^\d{4}-\d{2}-\d{2}$/.test(String(entry.d)) && ['labels', 'veg-only venue'].includes(String(entry.by));
}), true);
check('shipped file: a count by labels has at least one labelled dish; a veg-only venue counts every dish', shippedIds.every((id) => {
  /** @type {Record<string, unknown>} */
  const entry = shipped.venues[id];
  return entry.by === 'labels' ? Number(entry.veg) + Number(entry.vegan) > 0 : Number(entry.veg) + Number(entry.vegan) === Number(entry.dishes);
}), true);
check('shipped file: an unlabelled menu is never also counted', Object.keys(shipped.unlabelled || {}).some((id) => id in shipped.venues), false);

/* real venues, with a fixture count file in place of data/menu-counts.json */
storage.set('veggie-map:v1', JSON.stringify({}));
await store.loadData();
/** @type {import('../js/store.js').Venue | undefined} */
const shippedVenue = store.data.venues.find((venue) => venue.id in shipped.venues);
check('real: the shipped file gives a menu count to its venues', Boolean(shippedVenue) && /^https?:/.test(/** @type {any} */ (store.eatCount(/** @type {import('../js/store.js').Venue} */ (shippedVenue), ovoLacto)).url), true);
/** @type {import('../js/store.js').Venue | undefined} */
const unlabelledVenue = store.data.venues.find((venue) => venue.id in (shipped.unlabelled || {}));
check('real: a venue whose menu has no labels stays unknown (not 0)', Boolean(unlabelledVenue) && store.eatCount(/** @type {import('../js/store.js').Venue} */ (unlabelledVenue), ovoLacto), null);

/* real venues, with a fixture count file in place of data/menu-counts.json */
fixture.file = { header: { date: '2026-12-01', method: 'test fixture', source: 'test' }, venues: {} };
await store.loadData();
/** @type {import('../js/store.js').Venue} */
const first = store.data.venues[0];
/** @type {import('../js/store.js').Venue} */
const second = store.data.venues[1];
check('real: without counts in the file every real venue is unknown', store.data.venues.every((venue) => store.eatCount(venue, vegan) === null), true);
fixture.file = { header: { date: '2026-12-01', method: 'test fixture', source: 'test' }, venues: { [first.id]: { dishes: 20, veg: 5, vegan: 7, url: 'https://example.org/menu', d: '2026-12-01' } } };
await store.loadData();
check('real: loaded with the fixture', store.data.venues.length, 2189);
/** @type {import('../js/store.js').Venue} */
const counted = /** @type {import('../js/store.js').Venue} */ (store.venueOf(first.id));
check('real: 纯素 counts the vegan labels only', store.eatCount(counted, vegan), { n: 7, total: 20, url: 'https://example.org/menu', d: '2026-12-01', vegan: true });
check('real: 蛋奶素 and 奶素 count vegan and vegetarian labels', [/** @type {any} */ (store.eatCount(counted, ovoLacto)).n, /** @type {any} */ (store.eatCount(counted, lacto)).n], [12, 12]);
check('real: 忌口 do not change a count by menu labels (it says so)', [/** @type {any} */ (store.eatCount(counted, strict)).n, store.eatWords(/** @type {any} */ (store.eatCount(counted, strict)))], [7, '菜单标纯素 7 道']);
check('real: the number of counted venues', store.menuCountSize(), 1);
check('real: a venue not in the file stays unknown', store.eatCount(/** @type {import('../js/store.js').Venue} */ (store.venueOf(second.id)), vegan), null);
check('real: an id outside the real venues never gets a count', store.eatCount(/** @type {any} */ ({ id: 'v01', source: 'osm' }), vegan), null);
fixture.file = { venues: { [first.id]: { dishes: 8, veg: 0, vegan: 0 } } };
await store.loadData();
check('real: a menu with nothing labelled gives 0, not unknown', [store.eatCount(/** @type {import('../js/store.js').Venue} */ (store.venueOf(first.id)), vegan), store.eatWords(/** @type {any} */ (store.eatCount(/** @type {import('../js/store.js').Venue} */ (store.venueOf(first.id)), vegan)))], [{ n: 0, total: 8, url: '', d: '', vegan: true }, '菜单上没有标素的菜']);
fixture.file = null;
await store.loadData();
check('real: counts of an earlier load are not kept', store.eatCount(/** @type {import('../js/store.js').Venue} */ (store.venueOf(first.id)), vegan), null);

console.log(`${tally.passed} passed, ${tally.failed.length} failed`);
for (const line of tally.failed) console.log(`  FAILED ${line}`);
process.exit(tally.failed.length ? 1 : 0);
