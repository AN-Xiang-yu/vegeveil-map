/**
 * Checks of the freshness signals on screen: the cleaning of data/freshness.json in js/trust.js (hygiene, website
 * keywords, new places of Overture), the new places in js/store.js (their place from the boundary files, the
 * 也显示待确认的新店 switch, the filters, search and diet fit), and the markup of js/ui/fresh.js and of a real
 * venue's page.
 * Run from the project folder: node dev/test-freshness-ui.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** @type {string} */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** @type {Map<string, string>} */
const storage = new Map();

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
/** @type {typeof import('../js/trust.js')} */
const trust = await import('../js/trust.js');
/** @type {typeof import('../js/labels.js')} */
const labels = await import('../js/labels.js');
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

/**
 * Give a venue that must be in the data.
 * @param {string} id Its id.
 * @returns {import('../js/store.js').Venue} The venue.
 */
function mustVenue(id) {
  /** @type {import('../js/store.js').Venue | null} */
  const venue = store.venueOf(id);
  if (!venue) throw new Error(`missing venue ${id}`);
  return venue;
}

/**
 * Give the new place of a name, which must be in the data.
 * @param {string} name Its name.
 * @returns {import('../js/store.js').Venue} The new place.
 */
function newPlaceNamed(name) {
  /** @type {import('../js/store.js').Venue | undefined} */
  const venue = store.data.newPlaces.find((place) => place.name === name);
  if (!venue) throw new Error(`missing new place ${name}`);
  return venue;
}

/** @type {Record<string, any>} */
const file = JSON.parse(readFileSync(path.join(ROOT, 'data/freshness.json'), 'utf8'));

// ---- cleaning of the hygiene and website blocks (js/trust.js) ----
check('hygiene: the four official levels in literal Chinese', Object.entries(trust.HYGIENE_LEVELS), [['Très satisfaisant', '非常满意'], ['Satisfaisant', '满意'], ['A améliorer', '有待改进'], ['A corriger de manière urgente', '需紧急整改']]);
check('hygiene: a usable block keeps its date, level and match', trust.cleanHygiene({ d: '2026-05-12', lvl: 'Satisfaisant', by: 'siret' }), { date: '2026-05-12', level: 'Satisfaisant', levelZh: '满意', by: 'siret' });
check('hygiene: an unknown level, a broken date or no block gives nothing', [trust.cleanHygiene({ d: '2026-05-12', lvl: 'Bien' }), trust.cleanHygiene({ d: 'mai 2026', lvl: 'Satisfaisant' }), trust.cleanHygiene(null), trust.cleanHygiene('Satisfaisant')], [null, null, null, null]);
check('hygiene: the line names the month and the level', trust.hygieneText(/** @type {any} */ (trust.cleanHygiene({ d: '2026-05-12', lvl: 'A corriger de manière urgente', by: 'name' }))), '卫生检查：2026-05 · 需紧急整改');
check('web: a page that names keywords gives at most three known words, once each', trust.cleanWebSignal({ url: 'https://example.org/', d: '2026-12-26', http: 200, kw: true, words: ['vegan', 'vegan', 'jambon', 'végétalien', 'végétarien', 'vegetarian'] }), { url: 'https://example.org/', date: '2026-12-26', words: ['vegan', 'végétalien', 'végétarien'] });
check('web: no keyword, an error, an unreachable host or a robots.txt refusal gives nothing', [
  trust.cleanWebSignal({ url: 'https://example.org/', http: 200, kw: false }),
  trust.cleanWebSignal({ url: 'https://example.org/', http: 404 }),
  trust.cleanWebSignal({ url: 'https://example.org/', http: 0 }),
  trust.cleanWebSignal({ url: 'https://example.org/', robots: 'disallow', http: 200, kw: true, words: ['vegan'] }),
  trust.cleanWebSignal({ url: 'javascript:alert(1)', http: 200, kw: true, words: ['vegan'] }),
  trust.cleanWebSignal({ url: 'https://example.org/', http: 200, kw: true, words: ['jambon'] }),
], [null, null, null, null, null, null]);

// ---- cleaning of the new places (js/trust.js) ----
/** @type {Record<string, unknown>} */
const goodPlace = { id: 'ovt:aa814f2f-83c7-4b87-ac32-4d03cde64088', name: ' A ', lon: 2.33, lat: 48.87, kindHint: 'vegan', overture: { id: 'aa814f2f-83c7-4b87-ac32-4d03cde64088', conf: 0.9, st: 'open', src: ['meta'], lic: ['CDLA-Permissive-2.0'], upd: '2026-11-11' }, postcode: '7500', website: 'ftp://x' };
check('new places: only usable entries, each once', trust.cleanNewPlaces({ newPlaces: [
  goodPlace,
  goodPlace,
  { ...goodPlace, id: 'ovt:nope' },
  { ...goodPlace, id: 'ovt:bb814f2f-83c7-4b87-ac32-4d03cde64088' },
  { ...goodPlace, id: 'ovt:cc814f2f-83c7-4b87-ac32-4d03cde64088', overture: { id: 'cc814f2f-83c7-4b87-ac32-4d03cde64088' }, lon: 3.1 },
  { ...goodPlace, id: 'ovt:dd814f2f-83c7-4b87-ac32-4d03cde64088', overture: { id: 'dd814f2f-83c7-4b87-ac32-4d03cde64088' }, kindHint: 'vegetarian_restaurant' },
  { ...goodPlace, id: 'ovt:ee814f2f-83c7-4b87-ac32-4d03cde64088', overture: { id: 'ee814f2f-83c7-4b87-ac32-4d03cde64088' }, name: '' },
  'x',
] }).map((place) => [place.id, place.name, place.hint, place.postcode, place.website, place.overture.st]), [['ovt:aa814f2f-83c7-4b87-ac32-4d03cde64088', 'A', 'vegan', '', '', 'open']]);
check('new places: a broken file gives none', [trust.cleanNewPlaces(null).length, trust.cleanNewPlaces({ newPlaces: {} }).length], [0, 0]);
check('new places: all 119 of the file are usable', trust.cleanNewPlaces(file).length, 119);
check('the recorded licences are the ones the page credits', [file.meta.sources.find((source) => source.id === 'alimconfiance').licence.startsWith('Licence Ouverte'), file.meta.sources.find((source) => source.id === 'overture').licence.startsWith('CDLA-Permissive-2.0'), [...new Set(file.newPlaces.flatMap((place) => place.overture.lic))].sort()], [true, true, ['Apache-2.0', 'CDLA-Permissive-2.0']]);
check('nothing from Sirene but the SIRET, the state and dates (no company or person name)', [...new Set([...Object.values(file.venues), ...file.newPlaces].flatMap((entry) => (entry.se ? Object.keys(entry.se) : [])))].sort(), ['closed', 'conf', 'edAfter', 'siret', 'st']);

// ---- the new places in the store ----
await store.loadData();
check('the real venues stay 2189; the 119 new places are kept apart', [store.data.venues.length, store.data.newPlaces.length, store.data.venues.every((venue) => venue.source === 'osm')], [2189, 119, true]);
check('every new place is a pending place with its Overture block and no OpenStreetMap facts', store.data.newPlaces.every((venue) => venue.kind === 'pending' && venue.source === 'overture' && store.isPending(venue) && !venue.osm && Boolean(venue.overture) && (venue.hint === 'vegan' || venue.hint === 'vegetarian')), true);
check('the new places are found by id, and their ids are venue ids', [Boolean(store.venueOf('ovt:aa814f2f-83c7-4b87-ac32-4d03cde64088')), store.isVenueId('ovt:aa814f2f-83c7-4b87-ac32-4d03cde64088')], [true, true]);
/** @type {Record<string, number>} */
const byDep = {};
for (const venue of store.data.newPlaces) byDep[venue.dep || '?'] = (byDep[venue.dep || '?'] || 0) + 1;
check('the place of a new place comes from the boundary files; 4 airport points lie in none', byDep, { 75: 97, 92: 11, 93: 6, 94: 1, '?': 4 });
check('in Paris a new place has its arrondissement, outside its commune', [store.data.newPlaces.filter((venue) => venue.dep === '75').every((venue) => venue.commune === 'Paris' && venue.arr >= 1 && venue.arr <= 20), newPlaceNamed('Casa Poblano').commune, newPlaceNamed('Casa Poblano').arr], [true, 'Montreuil', 0]);
check('a point inside no boundary is not guessed', store.areaAt(2.0, 48.0, store.areasOf({}, {})), { dep: '', commune: '', arr: 0 });

/** @type {import('../js/store.js').Filters} */
const none = store.cleanFilters(null);
store.set({ query: '', filters: none, mine: true, sort: 'distance', profile: { base: 'vegan', avoid: [] } });
check('by default (switch off) no new place is listed or counted (vegan: 331 tagged no, 104 more meat-centred)', [store.results().rows.some((row) => store.isPending(row.venue)), store.results().listed.length], [false, 2189 - 331 - 104]);
store.set({ filters: { ...none, pending: true } });
check('也显示待确认的新店 adds the 119, kept by 只看可能适合', [store.results().listed.filter((row) => store.isPending(row.venue)).length, store.results().listed.length], [119, 2189 - 331 - 104 + 119]);
store.set({ filters: { ...none, kinds: ['vegan'] } });
check('纯素店 alone never lists a new place', store.results().rows.some((row) => store.isPending(row.venue)), false);
store.set({ filters: { ...none, kinds: ['vegan'], pending: true } });
check('纯素店 with the switch on lists only the places Overture files as vegan', [store.results().rows.filter((row) => store.isPending(row.venue)).length, store.results().rows.filter((row) => store.isPending(row.venue)).every((row) => row.venue.hint === 'vegan')], [46, true]);
store.set({ filters: { ...none, pending: true, openNow: true } });
check('营业中 never lists a new place (no hours are known)', store.results().rows.some((row) => store.isPending(row.venue)), false);
store.set({ filters: { ...none, pending: true, takeaway: true } });
check('OpenStreetMap tag switches never list a new place', store.results().rows.some((row) => store.isPending(row.venue)), false);
store.set({ filters: { ...none, pending: true, paris: true } });
check('只看巴黎市内 keeps only the new places inside Paris', store.results().rows.filter((row) => store.isPending(row.venue)).length, 97);
store.set({ filters: { ...none, pending: true }, query: '3 bio' });
check('search finds a new place by name', store.results().rows.map((row) => row.venue.name).includes('3 Bio'), true);
store.set({ query: '93' });
check('a department word finds only the new places known to lie there', [store.results().rows.filter((row) => store.isPending(row.venue)).length, store.results().rows.filter((row) => store.isPending(row.venue)).every((row) => row.venue.dep === '93')], [6, true]);
store.set({ query: '', filters: none });
/** @type {import('../js/store.js').Venue} */
const bio = newPlaceNamed('3 Bio');
check('a new place always has to be asked, in the words of Overture', [store.dietFit(bio).level, store.dietFit(bio).short, store.dietFit(bio).label, store.mineKeeps(bio)], ['ask', 'Overture 分类：纯素餐厅', 'Overture 分类：纯素餐厅，要向店员确认', true]);
check('a new place has unknown hours, never open', [store.openState(bio).open, store.openState(bio).unknown], [false, true]);
check('its kind names it as to be confirmed', [labels.realKindLabel(bio), labels.KIND.pending.long], ['待确认的新店', '待确认的新店']);

// ---- the markup (js/ui/fresh.js, js/ui/venue-real.js) ----
/** @type {typeof import('../js/ui/fresh.js')} */
const fresh = await import('../js/ui/fresh.js');
/** @type {typeof import('../js/ui/venue-real.js')} */
const page = await import('../js/ui/venue-real.js');
/** @type {string} */
const funda = String(page.realPageMarkup(mustVenue('n10036143582'), true));
check('a real page shows the hygiene line, its source and licence', ['卫生检查：2026-06 · 非常满意', 'Alim\'confiance（法国农业部）', 'Licence Ouverte', '按店名和位置对上这家店', 'https://dgal.opendatasoft.com/explore/dataset/export_alimconfiance/'].map((text) => funda.includes(text)), [true, true, true, true, true]);
check('a real page shows the website keywords with the site and the day of the check', ['店家官网提到：vegan、végétarien', 'href="https://chezfunda.fr/fr/contact"', 'chezfunda.fr', '2026-12-26 查过'].map((text) => funda.includes(text)), [true, true, true, true]);
check('at most three keywords are named', String(fresh.webSignalMarkup(mustVenue('n11208849941'))).includes('店家官网提到：vegan、végétalien、végétarien<'), true);
check('no website line when robots.txt said no, or when no keyword was found', [String(fresh.freshMarkup(mustVenue('n1330574426'))).includes('店家官网提到'), String(fresh.freshMarkup(mustVenue('n10049022922'))).includes('店家官网提到'), String(fresh.freshMarkup(mustVenue('n10049022922'))).includes('卫生检查：2026-05 · 满意')], [false, false, true]);
check('a page with no signal draws only an empty hidden slot', String(fresh.freshMarkup(mustVenue('n13226610760'))), '<div data-part="fresh" hidden></div>');
/** @type {string} */
const bioPage = String(fresh.newPlacePageMarkup(bio));
check('the page of a new place says what it is and where it comes from', ['待确认的新店', 'Overture 分类：纯素餐厅，要向店员确认', '来源：Overture Maps Foundation（CDLA-Permissive-2.0）', '还没有收录 · 没有人核实过', '巴黎 9 区', '44 rue de Provence，75009，Paris', '去过了？给我们提意见', 'data-act="card"', 'data-act="save"'].map((text) => bioPage.includes(text)), [true, true, true, true, true, true, true, true, true]);
check('a closed registration shows the calm note, without the community check', [bioPage.includes('可能已经关门'), bioPage.includes('data-trust="answer"'), bioPage.includes('还开着吗？</span>')], [true, false, false]);
check('a new place with Foursquare data credits Apache-2.0 too', fresh.newPlaceCredit(newPlaceNamed('Chennai Dosai')), '来源：Overture Maps Foundation（Apache-2.0、CDLA-Permissive-2.0）');
check('a new place outside every boundary is 大巴黎', [fresh.newPlaceArea(store.data.newPlaces.filter((venue) => !venue.dep)[0]), String(fresh.newPlacePageMarkup(store.data.newPlaces.filter((venue) => !venue.dep)[0])).includes('大巴黎')], ['大巴黎', true]);
check('a new place with a hygiene inspection shows it', String(fresh.newPlacePageMarkup(newPlaceNamed('Soa'))).includes('卫生检查：2025-12 · 满意'), true);
check('the page of a new place carries no rating, menu or OpenStreetMap claim', ['评分', '道菜', 'OpenStreetMap', 'OSM', 'openstreetmap.org', '★'].filter((text) => bioPage.includes(text)), []);
check('every outside link of a new place opens apart with rel=noopener', [...bioPage.matchAll(/<a [^>]*href="(https?:[^"]*)"[^>]*>/g)].every((match) => match[0].includes('rel="noopener"') && match[0].includes('target="_blank"')), true);
check('the share text of a new place says it is to be confirmed', fresh.newPlaceShareText(bio), '3 Bio · 44 rue de Provence，75009，Paris · 待确认的新店（Overture）');

console.log(`${tally.passed} passed, ${tally.failed.length} failed`);
for (const line of tally.failed) console.log(`  FAILED ${line}`);
process.exit(tally.failed.length ? 1 : 0);
