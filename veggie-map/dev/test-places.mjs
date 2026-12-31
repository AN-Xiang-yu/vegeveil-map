/**
 * Checks of the user's saved places (js/places.js) and their map features (js/map-places.js): adding, editing and
 * deleting places, lists and their counts, the move of the old saved venues (state.saved) into 喜欢, the versioned
 * storage key, cleaning of what storage or an import holds, export and import, and the bookmarks fed to the map.
 * Run from the project folder: node dev/test-places.mjs
 */
import * as P from '../js/places.js';
import { placeFeatures, savedVenueIds, listIcon } from '../js/map-places.js';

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
 * Make a stand-in for localStorage.
 * @returns {{store: P.KeyStore, map: Map<string, string>}} The storage and what it holds.
 */
function fakeStorage() {
  /** @type {Map<string, string>} */
  const map = new Map();
  return { map, store: { getItem: (key) => (map.has(key) ? String(map.get(key)) : null), setItem: (key, value) => map.set(key, String(value)), removeItem: (key) => map.delete(key) } };
}

/** The venues migration and the map can find. @type {Record<string, {name: string, lon: number, lat: number}>} */
const VENUES = { n1: { name: 'Le Daily Syrien Veggie', lon: 2.3561, lat: 48.8712 }, n2: { name: 'Foresta', lon: 2.3499, lat: 48.8790 } };
/**
 * Find one of VENUES by id.
 * @type {(id: string) => {name: string, lon: number, lat: number} | null}
 */
const venueOf = (id) => VENUES[id] || null;
/** @type {string} */
const NOW = '2026-12-31T12:00:00.000Z';

check('the key is versioned', [P.PLACES_KEY, P.PLACES_VERSION], ['veggie-map:places:v1', 1]);
check('an empty model has the three built-in lists and nothing else', P.emptyPlaces(), { v: 1, lists: [{ id: 'want', name: '', color: '#e07a1f' }, { id: 'been', name: '', color: '#2f7fc1' }, { id: 'like', name: '', color: '#d6406f' }], places: [], only: '' });

// ---- add ----
/** @type {P.Places} */
let model = P.emptyPlaces();
/** @type {{model: P.Places, place: P.Place | null}} */
let step = P.addPlace(model, { name: '  朋友家  楼下 ', note: '周六\r\n中午', list: 'want', lon: 2.35281234567, lat: 48.8812 }, NOW);
check('add: a marker is added with tidy text and rounded coordinates', step.place && [step.place.name, step.place.note, step.place.list, step.place.lon, step.place.lat, step.place.venueId, step.place.at], ['朋友家 楼下', '周六\n中午', 'want', 2.3528123, 48.8812, '', NOW]);
check('add: the model is new, the old one unchanged', [step.model.places.length, model.places.length], [1, 0]);
model = step.model;
/** @type {string} */
const firstId = step.place ? step.place.id : '';
check('add: no name and no venue is refused', P.addPlace(model, { name: '   ', lon: 2.35, lat: 48.88 }).place, null);
check('add: no position is refused', P.addPlace(model, { name: 'x', lon: null, lat: null }).place, null);
check('add: a position off the globe is refused', P.addPlace(model, { name: 'x', lon: 200, lat: 48 }).place, null);
check('add: an unknown list falls back to 想去', P.addPlace(model, { name: 'x', list: 'nope', lon: 2.3, lat: 48.8 }).place?.list, 'want');
check('add: a long name is cut', Array.from(P.addPlace(model, { name: '名'.repeat(200), lon: 2.3, lat: 48.8 }).place?.name || '').length, P.NAME_LIMIT);
step = P.addPlace(model, { name: 'Foresta', list: 'like', lon: 2.3499, lat: 48.879, venueId: 'n2' }, NOW);
model = step.model;
/** @type {string} */
const venuePlaceId = step.place ? step.place.id : '';
check('add: ids are unique', new Set(model.places.map((place) => place.id)).size, 2);
check('a venue is found by its id', P.placeOfVenue(model, 'n2')?.id, venuePlaceId);
check('an unsaved venue is not found', P.placeOfVenue(model, 'n1'), null);

// ---- lists ----
/** @type {{model: P.Places, list: P.PlaceList | null}} */
const made = P.addList(model, ' 周末 ');
check('a named list gets an id, its name and the first free colour', made.list && [made.list.name, made.list.color, made.list.id.startsWith('l')], ['周末', P.LIST_COLORS[0], true]);
model = made.model;
check('the same name (case and spaces aside) reuses the list', P.addList(model, '周末').list?.id, made.list?.id);
check('a built-in list typed by its shown name is reused', P.addList(model, 'Want to go', (id) => ({ want: 'Want to go', been: 'Been there', like: 'Favourites' })[id]).list?.id, 'want');
check('an empty list name is refused', P.addList(model, '  ').list, null);

// ---- edit ----
model = P.editPlace(model, firstId, { name: '朋友家', note: '  带水果 ', list: made.list ? made.list.id : '' });
/** @type {P.Place | undefined} */
const edited = model.places.find((place) => place.id === firstId);
check('edit: name, note and list change', edited && [edited.name, edited.note, edited.list], ['朋友家', '带水果', made.list?.id]);
check('edit: an empty name is refused for a marker', P.editPlace(model, firstId, { name: ' ' }).places.find((place) => place.id === firstId)?.name, '朋友家');
check('edit: an unknown list is ignored', P.editPlace(model, firstId, { list: 'nope' }), model);
check('edit: an unknown place changes nothing', P.editPlace(model, 'nope', { name: 'x' }), model);
check('edit: the same values give the same model', P.editPlace(model, firstId, { name: '朋友家' }), model);

// ---- counts ----
check('counts per list, 0 for an empty one', P.listCounts(model), { want: 0, been: 0, like: 1, [made.list?.id || '']: 1 });
check('the places of a list', P.placesIn(model, 'like').map((place) => place.name), ['Foresta']);

// ---- delete ----
/** @type {P.Places} */
const without = P.removePlace(model, venuePlaceId);
check('delete: the place goes, the counts follow', [without.places.length, P.listCounts(without).like], [1, 0]);
check('delete: an unknown place changes nothing', P.removePlace(model, 'nope'), model);
/** @type {P.Places} */
const listGone = P.removeList(P.showOnly(model, made.list?.id || ''), made.list?.id || '');
check('deleting a named list moves its places to 想去 and ends 只看', [listGone.lists.length, listGone.places.find((place) => place.id === firstId)?.list, listGone.only], [3, 'want', '']);
check('a built-in list cannot be deleted', P.removeList(model, 'like'), model);

// ---- only ----
check('只看 a known list, then all again', [P.showOnly(model, 'like').only, P.showOnly(P.showOnly(model, 'like'), '').only, P.showOnly(model, 'nope').only], ['like', '', '']);

// ---- migration of the old 收藏 heart (state.saved) ----
/** @type {P.Places} */
const moved = P.migrateSaved(P.emptyPlaces(), ['n1', 'gone', 'n1', '', 7], venueOf, NOW);
check('migration: saved venues go into 喜欢 with their name and position, a gone venue keeps its id', moved.places.map((place) => [place.name, place.list, place.venueId, place.lon, place.lat]),
  [['Le Daily Syrien Veggie', 'like', 'n1', 2.3561, 48.8712], ['', 'like', 'gone', null, null]]);
check('migration: a venue already saved is not added twice', P.migrateSaved(moved, ['n1'], venueOf), moved);
check('migration: nothing to move gives the same model', P.migrateSaved(model, [], venueOf), model);
/** @type {{store: P.KeyStore, map: Map<string, string>}} */
const disk = fakeStorage();
/** @type {{model: P.Places, migrated: boolean}} */
const first = P.readPlaces(disk.store, ['n1'], venueOf);
check('first read on a device without the key migrates', [first.migrated, first.model.places.length, P.listCounts(first.model).like], [true, 1, 1]);
check('write and read again: nothing migrates twice, the old list is ignored', (P.writePlaces(disk.store, first.model), P.readPlaces(disk.store, ['n1', 'n2'], venueOf)).model.places.map((place) => place.venueId), ['n1']);
check('a device with no old list and no key starts empty', P.readPlaces(fakeStorage().store, [], venueOf), { model: P.emptyPlaces(), migrated: false });
disk.map.set(P.PLACES_KEY, '{broken');
check('unreadable storage starts empty, never migrates over it', P.readPlaces(disk.store, ['n1'], venueOf), { model: P.emptyPlaces(), migrated: false });
check('no storage at all still works', P.readPlaces(null, ['n1'], venueOf).model.places.length, 1);

// ---- cleaning ----
/** @type {P.Places} */
const cleaned = P.cleanPlaces({
  v: 1,
  lists: [{ id: 'want', name: 'hijack', color: '#000000' }, { id: 'l1', name: ' 咖啡 ', color: '#ABCDEF' }, { id: 'l1', name: 'dup' }, { id: 'bad id!', name: 'x' }, { id: 'l2', name: '' }, 'x'],
  places: [
    { id: 'a', name: 'ok', note: 3, list: 'l1', lon: '2.3', lat: 48.8, venueId: '', at: 'not a date' },
    { id: 'a', name: 'dup id', list: 'like', lon: 2.31, lat: 48.81 },
    { id: 'b', name: 'no position', lon: null, lat: null },
    { id: 'c', name: '', venueId: 'n9', lon: null, lat: null },
    { id: 'd', name: 'unknown list', list: 'zz', lon: 2.32, lat: 48.82 },
    null,
  ],
  only: 'l9',
});
check('cleaning keeps built-in lists as they are, one list per id, real names and colours', cleaned.lists.map((list) => [list.id, list.name, list.color]), [['want', '', '#e07a1f'], ['been', '', '#2f7fc1'], ['like', '', '#d6406f'], ['l1', '咖啡', '#abcdef']]);
check('cleaning keeps usable places, gives a repeated id a new one, drops places with no position and no venue', cleaned.places.map((place) => [place.name, place.list, place.lon, place.note, place.venueId]),
  [['ok', 'l1', 2.3, '', ''], ['dup id', 'like', 2.31, '', ''], ['', 'like', null, '', 'n9'], ['unknown list', 'like', 2.32, '', '']]);
check('cleaning: unique ids, a bad date replaced, an unknown 只看 dropped', [new Set(cleaned.places.map((place) => place.id)).size, cleaned.places[0].at, cleaned.only], [4, '1970-01-01T00:00:00.000Z', '']);
check('cleaning something that is not a model gives an empty one', [P.cleanPlaces(null), P.cleanPlaces([1, 2])], [P.emptyPlaces(), P.emptyPlaces()]);

// ---- export and import ----
/** @type {Record<string, any>} */
const file = JSON.parse(P.exportPlaces(model, NOW));
check('export: format, version, time, lists and places', [file.app, file.kind, file.v, file.exported, file.lists.length, file.places.length], ['veggie-map', 'places', 1, NOW, 4, 2]);
/** @type {{model: P.Places, added: number, error: string}} */
const again = P.importPlaces(model, P.exportPlaces(model));
check('import of the same file adds nothing', [again.added, again.error, again.model === model], [0, '', true]);
/** @type {{model: P.Places, added: number, error: string}} */
const other = P.importPlaces(P.emptyPlaces(), JSON.stringify({ ...file, lists: [...file.lists, { id: 'lz', name: '咖啡', color: '#123456' }], places: [...file.places, { id: 'z', name: '新地方', list: 'lz', lon: 2.36, lat: 48.88 }] }));
check('import into another device: lists by name, places by list', [other.added, other.model.lists.map((list) => list.name || list.id), P.listCounts(other.model).like], [3, ['want', 'been', 'like', '周末', '咖啡'], 1]);
check('import: the same venue is not added twice', P.importPlaces(other.model, JSON.stringify({ kind: 'places', places: [{ id: 'other', name: 'Foresta again', venueId: 'n2', lon: 2.3499, lat: 48.879 }] })).added, 0);
check('import: not JSON, wrong format', [P.importPlaces(model, '{x').error, P.importPlaces(model, '{"kind":"other","places":[]}').error, P.importPlaces(model, '[]').error], ['json', 'format', 'format']);

// ---- the bookmarks on the map ----
/** @type {P.Places} */
const onMap = P.addPlace(P.migrateSaved(P.emptyPlaces(), ['n1', 'gone'], venueOf, NOW), { name: 'Un endroit avec un nom très long', list: 'want', lon: 2.36, lat: 48.88 }, NOW).model;
/** @type {any} */
const features = placeFeatures(onMap, venueOf, { lon: 2.37, lat: 48.87 }, '');
check('map: a bookmark per place with a position (the gone venue has none), plus the draft', features.features.length, 3);
check('map: a saved venue stands at its venue, in its list colour, with the venue id', [features.features[0].geometry.coordinates, features.features[0].properties.vid, features.features[0].properties.img, features.features[0].properties.nm], [[2.3561, 48.8712], 'n1', 'vmp|#d6406f|heart', 'Le Daily Syrien...']);
check('map: a marker has no venue id, its name cut with three dots, the newest ranks first', [features.features[1].properties.vid, features.features[1].properties.nm, features.features[1].properties.r < features.features[0].properties.r], ['', 'Un endroit avec...', true]);
check('map: the draft is grey with a plus', features.features[2].properties.img, 'vmp|draft|plus');
check('map: 只看 one list keeps only its bookmarks', placeFeatures(P.showOnly(onMap, 'want'), venueOf, null, '').features.length, 1);
check('map: saved venues hide their own badge, except outside the list shown alone', [savedVenueIds(onMap), savedVenueIds(P.showOnly(onMap, 'want'))], [['n1', 'gone'], []]);
check('map: the icons of the lists', ['want', 'been', 'like', 'l123'].map(listIcon), ['flag', 'check', 'heart', 'bookmark']);

// ---- the live copy ----
/** @type {{store: P.KeyStore, map: Map<string, string>}} */
const live = fakeStorage();
/** @type {any} */ (globalThis).localStorage = live.store;
P.loadPlaces(['n1'], venueOf);
check('live: loading migrates and stores the result under the versioned key', JSON.parse(live.map.get(P.PLACES_KEY) || '{}').places.length, 1);
/** @type {number} */
let told = 0;
P.watchPlaces(() => { told += 1; });
P.updatePlaces((current) => P.addPlace(current, { name: 'x', lon: 2.3, lat: 48.8 }).model);
P.updatePlaces((current) => current);
check('live: a change is stored and told once; no change tells nobody', [JSON.parse(live.map.get(P.PLACES_KEY) || '{}').places.length, told], [2, 1]);
P.clearPlaces();
P.updatePlaces((current) => P.addPlace(current, { name: 'y', lon: 2.3, lat: 48.8 }).model);
check('live: after 清除本机数据 the key is gone and nothing is stored again', live.map.has(P.PLACES_KEY), false);

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
