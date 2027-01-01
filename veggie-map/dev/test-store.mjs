/**
 * Checks of the domain rules in js/store.js (diet fit, opening hours, distance, result list) and of the
 * framing geometry in js/frame.js (the post-move check of a selection on the map).
 * Run from the project folder: node dev/test-store.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** @type {string} */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** @type {Map<string, string>} */
const storage = new Map();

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
 * Answer a fetch of a file of the app from the disk, as the browser would from the site.
 * @param {string} file A path relative to the app folder.
 * @returns {Promise<{ok: boolean, json: () => Promise<unknown>}>} The parsed file, or a failed response.
 */
async function diskFetch(file) {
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

/* the app has one data set, the real venues; nothing is set before the load */
await store.loadData();

// ---- where distances are measured from: the centre of Paris until the user shares a position ----
check('without a position the start is the centre of Paris, not the user', [store.data.here, store.hereIsReal(), store.homeLabel()], [{ lon: store.PARIS_CENTRE.lon, lat: store.PARIS_CENTRE.lat, real: false }, false, '巴黎市中心（不是你的位置）']);
check('the centre of Paris is never written down as the user\u2019s place', [store.walkFact({ meters: 300, minutes: 5, direction: '东', street: false }).label, store.routeTo(/** @type {any} */ ({ id: 'n1', lon: 2.35, lat: 48.86 }))], ['离市中心', null]);
/** @type {string[][]} */
const hereHeard = [];
/** @type {() => boolean} */
const hereDeaf = store.subscribe((keys) => hereHeard.push([...keys]));
check('a shared position becomes the start, and the listeners hear "here"', [store.setHere({ lon: 2.3725, lat: 48.8655 }), store.data.here, store.hereIsReal(), store.homeLabel(), hereHeard], [true, { lon: 2.3725, lat: 48.8655, real: true }, true, '你的位置', [['here']]]);
check('the same position again changes nothing', store.setHere({ lon: 2.3725, lat: 48.8655 }), false);
check('the position is never saved on the device', ['here' in JSON.parse(storage.get('veggie-map:v1') || '{}'), JSON.stringify(store.snapshot()).includes('48.8655')], [false, false]);
/** @type {import('../js/store.js').Distance} */
const north = store.distanceOf(/** @type {any} */ ({ lon: 2.3725, lat: 48.8665 }));
check('about 111 m to the north', [Math.round(north.meters), north.direction, north.minutes], [111, '北', 2]);
/** @type {import('../js/store.js').Distance} */
const east = store.distanceOf(/** @type {any} */ ({ lon: 2.3825, lat: 48.8655 }));
check('about 732 m to the east', [Math.round(east.meters / 10) * 10, east.direction], [730, '东']);
check('south-west word', store.distanceOf(/** @type {any} */ ({ lon: 2.3625, lat: 48.8589 })).direction, '西南');
check('format metres', [store.formatMeters(444), store.formatMeters(949), store.formatMeters(1234)], ['440 米', '950 米', '1.2 公里']);
check('a position that cannot be read puts the start back on the centre of Paris', [store.setHere(null), store.data.here.real, store.setHere(/** @type {any} */ ({ lon: 'x', lat: 48 })), store.data.here.lon], [true, false, false, store.PARIS_CENTRE.lon]);
hereDeaf();
check('a list row from the centre of Paris never says a plain 步行: it says 离市中心', [labels.wayWords({ meters: 400, minutes: 6, street: true }, false, store.FAR_WALK), labels.wayWords({ meters: 9000, minutes: 120, street: true }, false, store.FAR_WALK)], ['离市中心步行 6 分钟', '离市中心 9.0 公里']);
check('a list row from the user\u2019s position is a walk', [labels.wayWords({ meters: 400, minutes: 6, street: true }, true, store.FAR_WALK), labels.wayWords({ meters: 9000, minutes: 120, street: true }, true, store.FAR_WALK), labels.wayWords({ meters: NaN, minutes: NaN }, true, store.FAR_WALK)], ['步行 6 分钟', '步行 9.0 公里', '']);

// ---- search and results on the real data ----
check('fold strips accents', store.fold('Crème Brûlée'), 'creme brulee');
check('data loaded', store.data.venues.length > 0, true);
/** @type {{rows: import('../js/store.js').VenueRow[], listed: import('../js/store.js').VenueRow[], noMatch: number}} */
const all = store.results();
check('listed plus left out equals rows', all.listed.length + all.noMatch, all.rows.length);
/**
 * Tell whether a row's venue is known to be closed for the rest of the day.
 * @param {import('../js/store.js').VenueRow} row A result row.
 * @returns {boolean} True for a venue that neither is open nor opens later today.
 */
function doneToday(row) {
  return store.closedForToday(row.venue);
}
/** @type {number} */
const firstDone = all.rows.findIndex(doneToday);
check('default sort puts every place closed for the rest of today last', firstDone < 0 || all.rows.slice(firstDone).every(doneToday), true);
/**
 * Tell whether a row is a vegan or vegetarian place within the distance where those lead the list.
 * @param {import('../js/store.js').VenueRow} row A result row.
 * @returns {boolean} True for a vegetarian place near enough to come first.
 */
function vegFirst(row) {
  return (row.venue.kind === 'vegan' || row.venue.kind === 'vegetarian') && row.distance.meters <= store.VEG_FIRST_METERS;
}
/** @type {import('../js/store.js').VenueRow[]} */
const openRows = all.rows.filter((row) => !doneToday(row));
/** @type {number} */
const firstOther = openRows.findIndex((row) => !vegFirst(row));
check('nearby vegan and vegetarian places come before every other open place', firstOther < 0 || openRows.slice(firstOther).every((row) => !vegFirst(row)), true);
check('nearby vegetarian places lead, then other places are sorted by distance bands', openRows.length > 0 && openRows.some(vegFirst), true);
check('default sort is by distance bands within each part', all.rows.every((row, index) => index === 0 || doneToday(all.rows[index - 1]) !== doneToday(row) || vegFirst(all.rows[index - 1]) !== vegFirst(row) || Math.floor(all.rows[index - 1].distance.meters / store.NEAR_BAND) <= Math.floor(row.distance.meters / store.NEAR_BAND)), true);
check('只看我能吃 is on by default', store.state.mine, true);
check('the default profile is plain 蛋奶素, not a sample person\u2019s', store.state.profile, { base: 'ovo-lacto', avoid: [] });
check('with 只看我能吃 on no listed venue is marked unfit', all.listed.every((row) => row.fit.level !== 'no'), true);
check('a row carries the diet fit and no dish match or rating', Object.keys(all.rows[0]).sort(), ['distance', 'fit', 'open', 'venue']);
store.set({ mine: false });
check('with 看全部 everything is listed', [store.results().noMatch, store.results().listed.length], [0, all.rows.length]);
check('the list header has no big 可能适合你的 headline any more', 'scopeWords' in labels, false);
check('the sorts are distance, fit and name: there is no rating sort', store.sortKeys(), ['distance', 'fit', 'name']);
store.set({ mine: true, profile: { base: 'vegan', avoid: ['gluten', 'soy', 'nuts'] } });
/** @type {number} */
const strict = store.results().listed.length;
store.set({ profile: { base: 'ovo-lacto', avoid: [] } });
/** @type {number} */
const loose = store.results().listed.length;
check('a stricter profile never lists more venues', strict <= loose, true);
store.set({ filters: { ...store.cleanFilters(null), kinds: ['vegan'] } });
check('kind filter', store.results().rows.every((row) => row.venue.kind === 'vegan'), true);
store.set({ filters: store.cleanFilters(null), query: 'zzzz-no-such-place' });
check('a search with no match lists nothing', store.results().rows.length, 0);
/** @type {import('../js/store.js').Venue} */
const sample = store.data.venues[0];
store.set({ query: store.fold(sample.name).slice(0, 5) });
check('search by the start of a name finds the venue', store.results().rows.some((row) => row.venue.id === sample.id), true);
store.set({ query: '' });


// ---- persistence and snapshots ----
store.set({ saved: ['v01'] });
check('state is saved', JSON.parse(storage.get('veggie-map:v1') || '{}').saved, ['v01']);
check('toggle removes', [store.toggleIn('saved', 'v01'), store.state.saved], [false, []]);
check('toggle adds', [store.toggleIn('saved', 'v02'), store.state.saved], [true, ['v02']]);
/** @type {Record<string, unknown>} */
const snap = store.snapshot();
store.set({ saved: [], query: 'abc' });
store.applySnapshot(snap);
check('snapshot restores', [store.state.saved, store.state.query], [['v02'], '']);
store.applySnapshot({ tab: 'nowhere', sheet: 'full', selectedId: 'no-such-venue', filters: { kinds: 'vegan', openNow: true } });
check('a snapshot with wrong values keeps the good ones', [store.state.tab, store.state.sheet, store.state.selectedId, Array.isArray(store.state.filters.kinds), store.state.filters.openNow], ['map', 'full', null, true, true]);
store.set({ filters: store.cleanFilters(null) });

// ---- a stale or broken save on the device ----
storage.set('veggie-map:v1', JSON.stringify({ tab: 'nowhere', sort: 'rating', filters: { kinds: 'vegan', cats: ['cafe'] }, saved: 'v01', mapView: { lng: 'x' }, source: 'demo', following: ['n5'], myBookings: [{ id: 'b1' }], myReviews: [{ id: 'r' }] }));
await store.loadData();
check('broken saved values are dropped, good ones restored', [store.state.tab, store.state.sort, store.state.filters.kinds, store.state.filters.cats, store.state.saved, store.state.mapView], ['map', 'distance', [], ['cafe'], ['v02'], null]);
check('keys of the old sample content are not read back', ['source', 'following', 'myBookings', 'myReviews', 'privacy', 'likedReviews', 'chatLog', 'myClaims'].filter((key) => key in store.state), []);
check('feed and meet are no tabs any more: a saved one opens the map', (store.applySnapshot({ tab: 'feed' }), store.state.tab), 'map');
storage.set('veggie-map:v1', '{not json');
await store.loadData();
check('an unreadable save is ignored', store.data.venues.length > 0, true);

// ---- the saved look, read before the data loads ----
storage.set('veggie-map:v1', JSON.stringify({ lookPick: 'sticker' }));
check('the saved look can be read before the data loads', store.savedLook(), 'sticker');
storage.set('veggie-map:v1', JSON.stringify({ look: 'fresh' }));
check('a look saved under the old name is not read, so the page starts on 果冻跳跳', store.savedLook(), '');
storage.set('veggie-map:v1', '{not json');
check('an unreadable save has no look', store.savedLook(), '');

// ---- a saved profile keeps only what the rules know ----
storage.set('veggie-map:v1', JSON.stringify({ profile: { base: 'carnivore', avoid: ['allium', 3, 'allium'] } }));
await store.loadData();
check('a saved profile keeps a known base and its words to avoid', store.state.profile, { base: 'ovo-lacto', avoid: ['allium'] });

// ---- saved lists keep only entries of the right shape ----
storage.set('veggie-map:v1', JSON.stringify({
  filters: { kinds: ['vegan', 'zzz', 'vegan', 3], cats: ['cafe', 'toString'], openNow: 'yes', bookable: true, has3d: 1, takeaway: true },
  saved: ['v03', 1, {}, 'v03', ''],
  profile: { base: 'toString', avoid: [{}, 'allium', 'zzz'] },
}));
await store.loadData();
check('saved filters keep known kinds and categories and real switches', store.state.filters, { kinds: ['vegan'], openNow: false, cats: ['cafe'], takeaway: true, accessible: false, reserves: false, paris: false, pending: false });
check('saved id lists keep text ids, each once', store.state.saved, ['v03']);
check('a saved profile drops an inherited base name and unknown codes', store.state.profile, { base: 'ovo-lacto', avoid: ['allium'] });
check('a missing filter set becomes an empty one', store.cleanFilters(null), { kinds: [], openNow: false, cats: [], takeaway: false, accessible: false, reserves: false, paris: false, pending: false });
store.set({ filters: store.cleanFilters(null) });

// ---- the same words for dates on every screen ----
check('a past date', [store.formatDate('2026-12-02'), store.formatDate('unknown')], ['2026 年 12 月 2 日', 'unknown']);

// ---- the data folder can only be a folder of this site ----
globalThis.window.location.search = '?data=https://example.invalid/x';
await store.loadData();
check('a data address on another host is refused', store.data.venues.length > 0, true);
globalThis.window.location.search = '?data=../elsewhere';
await store.loadData();
check('a data folder outside the site is refused', store.data.venues.length > 0, true);
globalThis.window.location.search = '';

// ---- clearing the device (keep this last: it stops saving) ----
store.set({ saved: ['v09'] });
check('saved before clearing', JSON.parse(storage.get('veggie-map:v1') || '{}').saved, ['v09']);
check('the store saves until cleared', store.isSaving(), true);
store.clearSaved();
check('clearing removes the saved state', storage.has('veggie-map:v1'), false);
check('the store says it stopped saving', store.isSaving(), false);
store.set({ saved: ['v10'] });
check('nothing is saved again until the page reloads', storage.has('veggie-map:v1'), false);

// ---- other code clearing the device (fresh copies of the store, as after a reload) ----
/** @type {typeof import('../js/store.js')} */
const second = await import('../js/store.js?second-page');
storage.set('veggie-map:v1', JSON.stringify({ saved: ['v11'] }));
await second.loadData();
check('a new page restores the save', second.state.saved, ['v11']);
storage.delete('veggie-map:v1');
check('a save removed by other code stops the saving', second.isSaving(), false);
second.set({ saved: ['v12'] });
check('a removed save is not written back', storage.has('veggie-map:v1'), false);
/** @type {typeof import('../js/store.js')} */
const third = await import('../js/store.js?first-visit');
await third.loadData();
check('a first visit with nothing saved yet still saves', third.isSaving(), true);
third.set({ saved: ['v13'] });
check('and writes its first save', JSON.parse(storage.get('veggie-map:v1') || '{}').saved, ['v13']);

// ---- 只看我能吃: on by default, a choice made with the 看全部 switch is kept, the old key's save is not read ----
/** @type {typeof import('../js/store.js')} */
const fifth = await import('../js/store.js?only-mine');
storage.delete('veggie-map:v1');
await fifth.loadData();
check('a first visit starts with 只看我能吃 on', fifth.state.mine, true);
storage.set('veggie-map:v1', JSON.stringify({ mine: false, saved: ['v04'] }));
await fifth.loadData();
check('a save from the old 我能吃 key does not switch the new default off', [fifth.state.mine, fifth.state.saved], [true, ['v04']]);
fifth.set({ mine: false });
check('看全部 is saved under its own name, not the old one', [JSON.parse(storage.get('veggie-map:v1') || '{}').onlyMine, 'mine' in JSON.parse(storage.get('veggie-map:v1') || '{}')], [false, false]);
fifth.set({ mine: true });
fifth.set({ mine: false });
/** @type {typeof import('../js/store.js')} */
const sixth = await import('../js/store.js?only-mine-reload');
await sixth.loadData();
check('a saved 看全部 survives a reload', sixth.state.mine, false);
storage.set('veggie-map:v1', JSON.stringify({ onlyMine: 'no' }));
await sixth.loadData();
check('a saved setting of the wrong kind is dropped and the current one kept', sixth.state.mine, false);
storage.set('veggie-map:v1', JSON.stringify({ onlyMine: true }));
await sixth.loadData();
check('a saved 只看我能吃 is restored', sixth.state.mine, true);
check('a hand-over snapshot keeps the setting', [sixth.snapshot().mine, 'onlyMine' in sixth.snapshot()], [true, false]);

// ---- the default look and the walk fact of the venue spotlight ----
/** @type {typeof import('../js/store.js')} */
const fourth = await import('../js/store.js?no-saved-look');
storage.delete('veggie-map:v1');
check('the default look is 果冻跳跳', [fourth.DEFAULT_LOOK, fourth.state.look], ['jelly', 'jelly']);
await fourth.loadData();
check('a visitor with nothing saved wears the default look', fourth.state.look, 'jelly');
storage.set('veggie-map:v1', JSON.stringify({ lookPick: 'fresh' }));
await fourth.loadData();
check('a saved look wins over the default', fourth.state.look, 'fresh');
fourth.set({ look: 'jelly' });
storage.set('veggie-map:v1', JSON.stringify({ look: 'fresh' }));
await fourth.loadData();
check('a look saved under the old name is dropped once: 果冻跳跳 again', fourth.state.look, 'jelly');
check('a hand-over carries the look under its new name', [fourth.snapshot().lookPick, (fourth.applySnapshot({ look: 'clean' }), fourth.state.look)], ['jelly', 'jelly']);
check('from the centre of Paris the fact never says 步行 from the user', fourth.walkFact({ meters: 300, minutes: 5, direction: '东', street: false }), { label: '离市中心', value: '5', unit: '分钟' });
fourth.setHere({ lon: 2.3725, lat: 48.8655 });
check('a short way is a walking time', fourth.walkFact({ meters: 300, minutes: 5, direction: '东' }), { label: '步行', value: '5', unit: '分钟' });
check('the walk at the limit is still a time', fourth.walkFact({ meters: 2460, minutes: fourth.FAR_WALK, direction: '东' }), { label: '步行', value: String(fourth.FAR_WALK), unit: '分钟' });
check('beyond the limit the distance is given', fourth.walkFact({ meters: 8900, minutes: 145, direction: '西' }), { label: '距离', value: '8.9', unit: '公里' });
check('a far way under a kilometre keeps metres', fourth.walkFact({ meters: 900, minutes: 41, direction: '西' }), { label: '距离', value: '900', unit: '米' });
check('an unknown distance gives no value', fourth.walkFact(/** @type {any} */ ({ meters: NaN, minutes: NaN, direction: '' })), { label: '步行', value: '', unit: '' });
/**
 * Tell whether the walk fact of the first venue in the data reads the same as the list's words for it.
 * @returns {boolean} True when the two agree.
 */
function walkFactMatchesList() {
  /** @type {import('../js/store.js').Venue} */
  const venue = fourth.data.venues[0];
  /** @type {{meters: number, minutes: number, direction: string}} */
  const away = fourth.distanceOf(venue);
  /** @type {{label: string, value: string, unit: string}} */
  const fact = fourth.walkFact(away);
  return away.minutes > fourth.FAR_WALK ? `${fact.label} ${fact.value} ${fact.unit}` === `距离 ${fourth.formatMeters(away.meters)}` : `${fact.label} ${fact.value} ${fact.unit}` === `步行 ${away.minutes} 分钟`;
}
check('a real venue gives the same words as the list', walkFactMatchesList(), true);
check('under a walking time the note gives direction and distance', fourth.walkNote({ meters: 600, minutes: 10, direction: '西' }), ['西 600 米', '直线估算']);
check('under a far distance the note does not repeat it', fourth.walkNote({ meters: 2500, minutes: 42, direction: '东南' }), ['东南方向', '直线估算']);
check('an unknown distance gives no note', fourth.walkNote(/** @type {any} */ ({ meters: NaN, minutes: NaN, direction: '' })), []);

// ---- framing a selected venue (js/frame.js) ----
/** @type {typeof import('../js/frame.js')} */
const frame = await import('../js/frame.js');
/** @type {{left: number, top: number, right: number, bottom: number}} */
const clearMap = { left: 16, top: 128, right: 374, bottom: 360 };
/** @type {{left: number, top: number, right: number, bottom: number}} */
const pinBox = { left: 170, top: 200, right: 228, bottom: 270 };
/** @type {{left: number, top: number, right: number, bottom: number}} */
const tagBox = { left: 150, top: 272, right: 250, bottom: 298 };
check('a pin and tag already in the clear map need nothing', frame.frameShift([pinBox, tagBox], [pinBox, tagBox], [], clearMap), { dx: 0, dy: 0, shrink: 1, ok: true });
check('a tag under the scope line slides the picture up', frame.frameShift([pinBox, { ...tagBox, top: 352, bottom: 378 }], [pinBox], [], clearMap).dy, -18);
check('an arc top under the chips slides the picture down', frame.frameShift([pinBox, tagBox, { left: 170, top: 100, right: 228, bottom: 200 }], [pinBox, tagBox], [], clearMap).dy, 28);
/** @type {{dx: number, dy: number, shrink: number, ok: boolean}} */
const dodge = frame.frameShift([{ left: 300, top: 220, right: 358, bottom: 290 }], [{ left: 300, top: 220, right: 358, bottom: 290 }], [{ left: 324, top: 298, right: 384, bottom: 416 }, { left: 324, top: 200, right: 384, bottom: 260 }], clearMap);
check('a pin on a map button slides off it, inside the clear map', [dodge.ok, dodge.dx, dodge.dy], [false, -34, 0]);
/** @type {{dx: number, dy: number, shrink: number, ok: boolean}} */
const tall = frame.frameShift([{ left: 100, top: 40, right: 200, bottom: 400 }], [], [], clearMap);
check('a picture taller than the clear map is made smaller', [tall.ok, tall.shrink > 1.5, tall.dy], [false, true, 24]);
check('a pin boxed in by buttons on every side asks for a smaller picture', frame.frameShift([pinBox], [pinBox], [{ left: 0, top: 0, right: 400, bottom: 240 }], { left: 160, top: 190, right: 240, bottom: 280 }).shrink, 1.15);
check('a tall free part keeps the arc its whole room', frame.hopInset(500, 90, 80, 100, 12), { top: 170, bottom: 100 });
check('a short free part lets the arc give way first', frame.hopInset(274, 90, 80, 98, 12), { top: 164, bottom: 98 });
check('with no room left over, the pin gives way before its tag', frame.hopInset(112, 90, 80, 100, 12), { top: 0, bottom: 100 });
/** @type {{top: number, bottom: number}} */
const squeezed = frame.hopInset(100, 90, 80, 100, 12);
check('a very short free part shares what is left between pin and tag', [Math.round(squeezed.top), Math.round(squeezed.bottom)], [42, 46]);
check('boxes join into one', frame.unionOf([pinBox, tagBox]), { left: 150, top: 200, right: 250, bottom: 298 });

// ---- small phones: the half sheet, the sampled hop arc, taps while the map settles (js/frame.js) ----
check('on a 390 x 844 phone the half sheet stays at half the window', frame.halfStop(844, 132, 594, 140, 290), 422);
check('on a 375 x 667 phone the half sheet rests lower, keeping the map strip', frame.halfStop(667, 132, 462, 140, 290), 422);
check('on a tall phone the half sheet keeps half the window', frame.halfStop(932, 132, 680, 140, 290), 466);
check('the half sheet never rests below peek', frame.halfStop(560, 132, 360, 140, 290), 360);
check('the half sheet never rises above full', frame.halfStop(200, 20, 300, 160, 10), 160);
/** @type {Array<{x: number, y: number}>} */
const arc = frame.curvePoints({ x: 0, y: 100 }, { x: 100, y: -100 }, { x: 200, y: 100 }, 4);
check('a sampled curve runs from its start to its end', [arc.length, arc[0], arc[4]], [5, { x: 0, y: 100 }, { x: 200, y: 100 }]);
check('a quadratic curve peaks halfway, half way to its control point', arc[2], { x: 100, y: 0 });
check('taps wait for the settle move and a little after it', frame.tapsQuietUntil(1000, 420, false), 1000 + 420 + frame.TAP_SETTLE_MARGIN);
check('under reduced motion the map jumps and no tap waits', frame.tapsQuietUntil(1000, 420, true), 1000);

// ---- the hop's 我 badge points the way along the ground, not at a mirrored projection (js/frame.js) ----
/** @type {{lng: number, lat: number}} */
const venueSpot = { lng: 2.3700, lat: 48.8650 };
/** @type {{lng: number, lat: number}} */
const farEast = { lng: 2.4670, lat: 48.8650 };
/** @type {{place: {lng: number, lat: number}, share: number}} */
const toward = frame.towardPlace(venueSpot, farEast, 300);
check('a point 300 m towards a place 7 km east lies east of the venue, at the matching share', [toward.place.lng > venueSpot.lng, toward.place.lat === venueSpot.lat, Math.round(toward.share * 1000)], [true, true, 42]);
check('a place closer than the step is reached itself', frame.towardPlace(venueSpot, { lng: 2.3710, lat: 48.8652 }, 300), { place: { lng: 2.3710, lat: 48.8652 }, share: 1 });
check('the same place gives itself', frame.towardPlace(venueSpot, venueSpot, 300).share, 1);
/** @type {{place: {lng: number, lat: number}, share: number}} */
const southWest = frame.towardPlace(venueSpot, { lng: 2.30, lat: 48.80 }, 300);
check('the step keeps the bearing (south-west stays south-west)', [southWest.place.lng < venueSpot.lng, southWest.place.lat < venueSpot.lat], [true, true]);

// ---- the profile editor (js/labels.js) ----
check('纯素 already rules out honey, and nothing else', [labels.coveredByBase('vegan', 'honey'), labels.coveredByBase('vegan', 'allium'), labels.coveredByBase('ovo-lacto', 'honey')], [true, false, false]);
check('the French note does not repeat honey for a vegan', labels.profileFrench({ base: 'vegan', avoid: ['honey'] }).split('miel').length - 1, 1);

// ---- where the diet card opens (js/labels.js, js/shell.js, the four looks) ----
check('给店员看 has no dish-count limit any more', 'CARD_NUDGE_MAX' in labels, false);
/** @type {string} */
const shellSource = readFileSync(path.join(ROOT, 'js/shell.js'), 'utf8');
/** @type {string[]} */
const lookFiles = ['css/theme.css', 'css/themes/jelly.css', 'css/themes/clean.css', 'css/themes/sticker.css'];
/** @type {string[]} */
const lookNames = lookFiles.map((file) => [...readFileSync(path.join(ROOT, file), 'utf8').matchAll(/^\s*(--[\w-]+)\s*:/gm)].map((hit) => hit[1]).sort().join(' '));
check('the four looks set exactly the same names', lookNames.every((names) => names === lookNames[0]), true);
/** @type {string[]} */
const mineTokens = ['--mine-size', '--mine-icon', '--mine-lift', '--mine-border', '--mine-radius', '--mine-width', '--mine-flow', '--mine-on-ring', '--mine-on-bg', '--mine-on-shadow', '--mine-ink', '--mine-glass', '--mine-shine', '--mine-font', '--mine-pad'];
check('every look sets the tokens of the centre key 忌口卡', lookNames.every((names) => mineTokens.every((name) => names.split(' ').includes(name))), true);
check('the dock draws the centre key 吃什么 that opens the meal planner (not the diet card)', [/id="diet-card-key"/.test(shellSource), /'#diet-card-key'[^]*?vm:plan-open/.test(shellSource), /'#diet-card-key'[^]*?openOverlay\('card'\)[^]*?syncKey\(\);/.test(shellSource), /\.dock__mine \{/.test(readFileSync(path.join(ROOT, 'css/app.css'), 'utf8'))], [true, true, false, true]);
/** @type {string} */
const venueSource = readFileSync(path.join(ROOT, 'js/ui/venue-real.js'), 'utf8');
check('the venue page has 给店员看, no 路线 of its own (the dock\'s 出发 starts the way) and no zero-match link', [venueSource.includes('data-act="card">${raw(icon(\'dietcard\', { size: 18 }))}${t(\'venue.showStaff\')}'), venueSource.includes('data-act="go"'), venueSource.includes('给服务员看我的忌口')], [true, false, false]);
check('the centre key becomes 出发 on an open venue and starts the way there', [/data-mode="go"|dataset\.mode = mode/.test(shellSource), /mode === 'go'\) goVenue\(\)/.test(shellSource), /CustomEvent\('vm:go'/.test(shellSource), readFileSync(path.join(ROOT, 'js/ui/venue.js'), 'utf8').includes("addEventListener('vm:go', onGo)")], [true, true, true, true]);
/** @type {string} */
const mainSource = readFileSync(path.join(ROOT, 'js/main.js'), 'utf8');
check('the dock has 地图 and 我的 only: no feed, meet-ups, booking or 3D module is loaded', [/const TABS = \[[^\]]*'(feed|meet)'/.test(shellSource), ['feed', 'meetups', 'booking', 'viewer3d'].filter((name) => mainSource.includes(`./ui/${name}.js`))], [false, []]);
/** @type {string} */
const navSource = readFileSync(path.join(ROOT, 'js/ui/venue-nav.js'), 'utf8');
check('without a shared position 怎么去 gives no route: it asks for the position, on walk and transit', [navSource.includes("t('vnav.needPosition')"), navSource.includes("t('vnav.needPositionTransit')"), (navSource.match(/data-nav="locate"/g) || []).length >= 2, (navSource.match(/navigator\.geolocation/g) || []).length > 0], [true, true, true, true]);
check('the position is read only where the user asks for it: no other module touches the geolocation API', ['js/map.js', 'js/store.js', 'js/ui/list.js', 'js/ui/venue.js', 'js/ui/me.js'].filter((file) => readFileSync(path.join(ROOT, file), 'utf8').includes('navigator.geolocation')), []);
check('an old link to the feed or meet tab opens the start view', /GONE_ROUTES = \['feed', 'meet'\]/.test(shellSource), true);
check('the list header diet chip is a button that opens the diet editor', readFileSync(path.join(ROOT, 'js/ui/list.js'), 'utf8').includes('<button class="list-diet" type="button" data-act="profile"'), true);

// ---- real venues (OpenStreetMap): the diet-level fit, the Paris clock, the honesty rules ----
/**
 * Build a real venue record as data/osm-venues.json holds it.
 * @param {Record<string, unknown>} patch Fields that differ from a plain vegetarian-options restaurant.
 * @returns {Record<string, unknown>} The record.
 */
function osmRecord(patch) {
  return { id: 'n1', name: 'Réel', lat: 48.8655, lon: 2.3725, kind: 'options', level: 'yes', veg: 'yes', cat: 'restaurant', arr: 11, edited: '2026-08-23', osm: 'https://www.openstreetmap.org/node/1', ...patch };
}
/**
 * Clean a hand-made record into a real venue; the check fails loudly when the record is refused.
 * @param {Record<string, unknown>} patch Fields that differ from osmRecord().
 * @returns {import('../js/store.js').Venue} The venue.
 */
function realVenue(patch) {
  return /** @type {import('../js/store.js').Venue} */ (store.cleanOsmVenue(osmRecord(patch)));
}
/** @type {import('../js/store.js').Venue} */
const veganPlace = realVenue({ id: 'n2', kind: 'vegan', vegan: 'only', level: undefined });
/** @type {import('../js/store.js').Venue} */
const vegPlace = realVenue({ id: 'n3', kind: 'vegetarian', veg: 'only', level: undefined });
/** @type {import('../js/store.js').Venue} */
const vegPlaceVeganYes = realVenue({ id: 'n4', kind: 'vegetarian', veg: 'only', vegan: 'yes', level: undefined });
/** @type {import('../js/store.js').Venue} */
const optionsPlace = realVenue({ id: 'w5' });
/** @type {import('../js/store.js').Venue} */
const optionsVeganYes = realVenue({ id: 'w6', vegan: 'yes' });
/** @type {import('../js/store.js').Venue} */
const optionsVeganNo = realVenue({ id: 'r7', vegan: 'no' });
/** @type {import('../js/store.js').Venue} */
const optionsLimited = realVenue({ id: 'n8', level: 'limited', veg: 'limited' });
/** @type {import('../js/store.js').Profile} */
const plainVegan = { base: 'vegan', avoid: [] };
/** @type {import('../js/store.js').Profile} */
const plainOvoLacto = { base: 'ovo-lacto', avoid: [] };
/**
 * Give the level and the short words of a diet fit.
 * @param {import('../js/store.js').Venue} venue A real venue.
 * @param {import('../js/store.js').Profile} profile The profile.
 * @returns {string[]} [level, short].
 */
function fitOf(venue, profile) {
  /** @type {import('../js/store.js').DietFit} */
  const fit = store.dietFit(venue, profile);
  return [fit.level, fit.short];
}
check('fit: a vegan place fits every base', ['vegan', 'ovo-lacto', 'lacto', 'ovo'].map((base) => store.dietFit(veganPlace, { base, avoid: [] }).level), ['fits', 'fits', 'fits', 'fits']);
check('fit: a vegetarian place fits 蛋奶素', fitOf(vegPlace, plainOvoLacto), ['fits', '素食']);
check('fit: a vegetarian place is to be checked for vegan, lacto and ovo', [fitOf(vegPlace, plainVegan), fitOf(vegPlace, { base: 'lacto', avoid: [] }), fitOf(vegPlace, { base: 'ovo', avoid: [] })], [['check', '素食店 · 蛋奶要问'], ['check', '素食店 · 蛋要问'], ['check', '素食店 · 奶要问']]);
check('fit: a vegetarian place is never hidden from a vegan', store.dietFit(vegPlace, plainVegan).level !== 'no', true);
check('fit: a vegetarian place that lists vegan options asks', fitOf(vegPlaceVeganYes, plainVegan), ['ask', '有纯素选项']);
check('fit: an options place asks, never fits', [fitOf(optionsPlace, plainOvoLacto), fitOf(optionsLimited, plainOvoLacto), fitOf(optionsVeganYes, plainVegan), fitOf(optionsPlace, plainVegan)], [['ask', '有素食选项'], ['ask', '素食选项有限'], ['ask', '有纯素选项'], ['ask', '纯素要问']]);
check('fit: diet:vegan=no gives no for a vegan, ask for others', [fitOf(optionsVeganNo, plainVegan), store.dietFit(optionsVeganNo, plainOvoLacto).level], [['no', '无纯素选项'], 'ask']);
check('fit: 五辛 is always unknown when avoided', [store.dietFit(veganPlace, { base: 'vegan', avoid: ['allium'] }).notes[0], store.dietFit(veganPlace, plainVegan).notes.length], ['五辛：未知，点菜时给店员看忌口卡', 0]);
check('fit: gluten reads diet:gluten_free, other avoids are unknown', [
  store.dietFit(realVenue({ id: 'n9', glutenFree: 'yes' }), { base: 'ovo-lacto', avoid: ['gluten'] }).notes,
  store.dietFit(optionsPlace, { base: 'ovo-lacto', avoid: ['gluten', 'alcohol', 'nuts'] }).notes,
  store.dietFit(optionsPlace, { base: 'vegan', avoid: ['honey'] }).notes,
], [['麸质：标注有不含麸质的选项'], ['麸质：未知', '酒精、坚果：未知，请问店员'], []]);
check('fit: diet:jain is a fact, it does not change the level', [store.dietFit(realVenue({ id: 'n10', jain: 'yes' }), { base: 'ovo-lacto', avoid: ['allium'] }).notes, store.dietFit(realVenue({ id: 'n10', jain: 'yes' }), { base: 'ovo-lacto', avoid: ['allium'] }).level], [['五辛：未知，点菜时给店员看忌口卡', '素食标注：有耆那素（不用葱蒜）'], 'ask']);

/** @type {string[]} */
const INVENTED = ['rating', 'reviewCount', 'sub', 'price', 'cover', 'has3d', 'booking', 'followers', 'verified', 'blurb', 'note', 'isNew', 'hero', 'vegMenu', 'sharedKitchen'];
/** @type {import('../js/store.js').Venue} */
const stuffed = realVenue({ id: 'n11', rating: 4.8, reviewCount: 120, price: 2, cover: 'img/v01.webp', has3d: true, booking: 'instant', followers: 9, verified: '2026-12-01', dishes: [{ id: 'd', fr: 'Plat' }], hours: [[12, 14]] });
check('honesty: a real venue never carries an invented field', INVENTED.filter((key) => key in stuffed), []);
check('honesty: a real venue has no dishes, slots or features', ['dishes', 'hours', 'features'].filter((key) => key in stuffed), []);
check('honesty: a record without an OSM id, a name or a place is refused', [store.cleanOsmVenue(osmRecord({ id: 'v01' })), store.cleanOsmVenue(osmRecord({ name: ' ' })), store.cleanOsmVenue(osmRecord({ lat: 'x' }))], [null, null, null]);
check('honesty: links that are not web or tel addresses are dropped', [realVenue({ website: 'javascript:alert(1)' }).osm.website, realVenue({ phone: 'call us' }).osm.phone, realVenue({ website: 'https://example.org/a' }).osm.website], ['', '', 'https://example.org/a']);

store.setRealClock(new Date('2026-12-24T20:30:00Z'));
check('the Paris clock reads the device time in Paris', store.nowParis(), { day: 3, minutes: 1290, label: '周四 21:30', date: { year: 2026, month: 12, day: 24 } });
check('real hours: a date rule closes the place until a date weeks ahead', store.openState(realVenue({ hours: 'Mo 18:00-22:00; Tu-Sa 11:30-15:45,18:00-22:00; 2026 Dec 10-2027 Jan 10 closed' })), { open: false, label: '1 月 11 日 18:00 开门', note: '特别安排' });
check('real hours: open until', store.openState(realVenue({ hours: 'Mo-Su 12:00-23:00' })), { open: true, label: '营业至 23:00' });
check('real hours: closing soon counts minutes', store.minutesLeft(realVenue({ hours: 'Mo-Su 12:00-22:00' })), 30);
check('real hours: opens tomorrow', store.openState(realVenue({ hours: 'Mo-Su 12:00-15:00' })), { open: false, label: '明天 12:00 开门' });
check('real hours: opens on another day', store.openState(realVenue({ hours: 'Mo 12:00-15:00' })), { open: false, label: '周一 12:00 开门' });
check('real hours: the end of the day reads 24:00', store.openState(realVenue({ hours: 'Mo-Su 12:00-00:00' })).label, '营业至 24:00');
check('real hours: unreadable hours are unknown, never open', [store.openState(realVenue({ hours: 'every day from12 to 23' })), store.openState(realVenue({}))], [{ open: false, unknown: true, label: '营业时间只有文字说明' }, { open: false, unknown: true, label: '营业时间没有记录' }]);
check('real hours: closed for today only when known', [store.closedForToday(realVenue({ hours: 'Mo-Su 12:00-15:00' })), store.closedForToday(realVenue({ hours: 'Mo-Su 22:00-23:00' })), store.closedForToday(realVenue({ hours: 'nonsense' }))], [true, false, false]);
check('real hours: unknown hours do not pass 营业中', store.passesFilters(realVenue({ hours: 'see website' }), '', { ...store.cleanFilters(null), openNow: true }), false);

/* 1 January 2027, a Friday and a public holiday, at noon in Paris */
store.setRealClock(new Date('2027-01-01T11:00:00Z'));
check('holiday: the Paris clock gives the date', store.nowParis().date, { year: 2027, month: 1, day: 1 });
check('holiday: without a holiday rule the weekday hours are used, marked as possibly different', store.openState(realVenue({ hours: 'Mo-Su 11:00-23:00' })), { open: true, label: '营业至 23:00', note: '元旦可能不同', holiday: true });
check('holiday: a PH rule is used and named', store.openState(realVenue({ hours: 'Mo-Fr 09:00-18:00; PH 11:30-23:00' })), { open: true, label: '营业至 23:00', note: '元旦' });
check('holiday: PH off skips to the next opening', store.openState(realVenue({ hours: 'Mo-Fr 12:00-14:00; PH off' })), { open: false, label: '周一 12:00 开门', note: '元旦' });
check('holiday: a date rule for today counts as a holiday rule', store.openState(realVenue({ hours: 'Mo-Su 12:00-23:00; Jan 01 off' })), { open: false, label: '明天 12:00 开门', note: '元旦' });
check('holiday: 营业中 keeps venues with and without a holiday rule', [store.passesFilters(realVenue({ hours: 'Mo-Su 11:00-23:00' }), '', { ...store.cleanFilters(null), openNow: true }), store.passesFilters(realVenue({ hours: 'Mo-Su,PH 11:00-23:00' }), '', { ...store.cleanFilters(null), openNow: true })], [true, true]);
check('holiday: a venue without a holiday rule is not closed for today', store.closedForToday(realVenue({ hours: 'Sa 12:00-15:00' })), false);
store.setRealClock(new Date('2026-12-24T20:30:00Z'));

check('every id of the app is a real one', [store.isVenueId('n13226610760'), store.isVenueId('w1'), store.isVenueId('ovt:ab-12'), store.isVenueId('v03'), store.isVenueId('nearby')], [true, true, true, false, false]);
storage.set('veggie-map:v1', JSON.stringify({ source: 'demo' }));
globalThis.window.location.search = '?source=demo';
await store.loadData();
globalThis.window.location.search = '';
storage.delete('veggie-map:v1');
/** @type {import('../js/store.js').Venue[]} */
const real = store.data.venues;
check('the real venues load, whatever an old link or save asks for', [real.length, real.every((venue) => venue.source === 'osm'), Boolean(store.data.meta.osm && store.data.meta.osm.base)], [2189, true, true]);
check('honesty: no loaded real venue carries an invented field', real.filter((venue) => INVENTED.some((key) => key in venue) || 'dishes' in venue || 'features' in venue).length, 0);
check('honesty: no sample person, review, check-in or meetup exists in the data', ['me', 'users', 'reviews', 'checkins', 'meetups', 'stories', 'questions', 'bookings', 'credits'].filter((key) => key in store.data), []);
/** @type {Record<string, number>} */
const kinds = {};
for (const venue of real) kinds[`${venue.kind}${venue.level ? `-${venue.level}` : ''}`] = (kinds[`${venue.kind}${venue.level ? `-${venue.level}` : ''}`] || 0) + 1;
check('real venues by kind', Object.fromEntries(Object.entries(kinds).sort()), { 'options-limited': 19, 'options-yes': 2046, vegan: 76, vegetarian: 48 });
store.set({ query: '', filters: store.cleanFilters(null), mine: true, profile: { base: 'ovo-lacto', avoid: ['allium'] }, sort: 'distance' });
check('蛋奶素: the 132 meat-centred places with only options are left out', [store.results().listed.length, store.results().noMatch], [2057, 132]);
/** @type {Record<string, number>} */
const levels = {};
for (const row of store.results().rows) levels[/** @type {import('../js/store.js').DietFit} */ (row.fit).level] = (levels[/** @type {import('../js/store.js').DietFit} */ (row.fit).level] || 0) + 1;
/* La Bonne Heure carries diet:vegan=only and diet:pescetarian=only, so it is to be checked, not a fit */
check('蛋奶素: fits and ask counts', Object.fromEntries(Object.entries(levels).sort()), { ask: 1933, check: 1, fits: 123, no: 132 });
store.set({ profile: { base: 'vegan', avoid: [] } });
check('纯素: OpenStreetMap\u2019s diet:vegan=no and the meat-centred places leave 435 out', [store.results().listed.length, store.results().noMatch], [1754, 435]);
/** @type {Record<string, number>} */
const veganLevels = {};
for (const row of store.results().rows) veganLevels[/** @type {import('../js/store.js').DietFit} */ (row.fit).level] = (veganLevels[/** @type {import('../js/store.js').DietFit} */ (row.fit).level] || 0) + 1;
check('纯素: fits, check, ask and no counts', Object.fromEntries(Object.entries(veganLevels).sort()), { ask: 1663, check: 16, fits: 75, no: 435 });
check('纯素: with 看全部 they come back', (store.set({ mine: false }), store.results().listed.length), 2189);
store.set({ mine: true, profile: { base: 'ovo-lacto', avoid: ['allium'] } });
check('a saved 评分 sort reads as distance', (store.set({ sort: /** @type {any} */ ('rating') }), store.sortInUse()), 'distance');
store.set({ sort: 'fit' });
check('最合我的 puts the vegan and vegetarian places first', store.results().listed.slice(0, 124).every((row) => row.venue.kind !== 'options'), true);
store.set({ sort: 'name' });
check('按店名 sorts A to Z', store.results().listed.slice(0, 50).every((row, index, list) => index === 0 || store.fold(list[index - 1].venue.name).localeCompare(store.fold(row.venue.name), 'fr') <= 0), true);
store.set({ sort: 'distance', query: 'daimant' });
check('search finds a real venue by name', store.results().listed.map((row) => row.venue.name).includes('Daimant Saint-Honoré'), true);
store.set({ query: '11区' });
check('search finds real venues by arrondissement', store.results().listed.length > 0 && store.results().listed.every((row) => row.venue.arr === 11), true);
store.set({ query: '', filters: { ...store.cleanFilters(null), reserves: true } });
check('接受订位 keeps the places with a positive reservation tag', store.results().rows.length, 66);
/* Greater Paris: Paris and the inner ring (92, 93, 94); every real venue names its department and commune */
check('real venues by department', Object.fromEntries(['75', '92', '93', '94'].map((dep) => [dep, real.filter((venue) => venue.dep === dep).length])), { 75: 1721, 92: 238, 93: 97, 94: 133 });
check('a real venue outside Paris has a commune and no arrondissement; one in Paris has both', [real.filter((venue) => venue.dep !== '75').every((venue) => venue.commune && venue.commune !== 'Paris' && venue.arr === 0), real.filter((venue) => venue.dep === '75').every((venue) => venue.commune === 'Paris' && venue.arr >= 1)], [true, true]);
store.set({ filters: { ...store.cleanFilters(null), paris: true } });
check('只看巴黎市内 keeps the 1721 places of the city', [store.results().rows.length, store.results().rows.every((row) => row.venue.dep === '75')], [1721, true]);
store.set({ filters: store.cleanFilters(null), query: 'montreuil' });
/* "Rue de Montreuil" in Paris matches too: every place of the commune must be among the results, and come first */
/** @type {import('../js/store.js').VenueRow[]} */
const montreuilRows = store.results().listed;
/** @type {number} */
const montreuilCount = montreuilRows.filter((row) => row.venue.commune === 'Montreuil').length;
check('a commune is a place to go to: nothing is filtered, its own places come first', [montreuilCount, montreuilRows.length, montreuilRows[0].venue.commune, montreuilRows.slice(0, 10).every((row) => row.venue.commune === 'Montreuil'), Boolean(store.queryPlace() && /** @type {any} */ (store.queryPlace()).around), store.queryPlace() && /** @type {any} */ (store.queryPlace()).commune], [24, store.results().listed.length, 'Montreuil', true, true, 'Montreuil']);
check('Chez Élise & Pierre (in the Montreuil polygon, postcode 93100) is in Montreuil despite addr:city=Bagnolet', [store.venueOf('n12605250696') && /** @type {import('../js/store.js').Venue} */ (store.venueOf('n12605250696')).commune], ['Montreuil']);
store.set({ query: 'Saint-Denis' });
/** @type {import('../js/store.js').VenueRow[]} */
const saintDenisRows = store.results().rows;
/** @type {number} */
const saintDenisCount = real.filter((venue) => venue.commune === 'Saint-Denis').length;
check('Saint-Denis lists around the commune, not all of Seine-Saint-Denis first', [saintDenisCount, saintDenisRows[0].venue.commune === 'Saint-Denis' || saintDenisRows[0].venue.commune === "L'Île-Saint-Denis", saintDenisRows.slice(0, saintDenisCount).filter((row) => row.venue.dep === '93').length >= saintDenisCount - 3], [13, true, true]);
store.set({ query: 'Marne' });
check('Marne does not pull in all of Val-de-Marne', store.results().rows.every((row) => /marne/i.test(`${row.venue.commune} ${row.venue.name} ${row.venue.street}`)), true);
for (const [query, dep, count] of /** @type {Array<[string, string, number]>} */ ([['93', '93', 97], ['93省', '93', 97], ['92', '92', 238], ['94', '94', 133], ['塞纳-圣但尼', '93', 97], ['塞纳-圣但尼省', '93', 97], ['Seine-Saint-Denis', '93', 97], ['val-de-marne', '94', 133], ['Hauts-de-Seine', '92', 238]])) {
  store.set({ query });
  check(`search by department "${query}" finds exactly the places of ${dep}`, [store.results().rows.length, store.results().rows.every((row) => row.venue.dep === dep), store.queryPlace()], [count, true, { dep, commune: null, arr: 0, around: null }]);
}
store.set({ query: '77' });
check('a two-digit number is a department: 77 finds nothing instead of street numbers', store.results().rows.length, 0);
store.set({ query: 'Montreuil 93' });
check('a department number narrows a commune search', [store.results().rows.length, store.results().rows.every((row) => row.venue.commune === 'Montreuil')], [24, true]);
store.set({ query: '' });
store.set({ filters: { ...store.cleanFilters(null), openNow: true } });
check('营业中 leaves out every place whose hours are unknown', store.results().listed.every((row) => row.open.open && !row.open.unknown), true);
store.set({ filters: store.cleanFilters(null) });
/** @type {import('../js/store.js').Venue} */
const daimant = /** @type {import('../js/store.js').Venue} */ (store.venueOf('n13226610760'));
check('Daimant Saint-Honoré is a vegan place with its OSM facts', [daimant.kind, daimant.osm && daimant.osm.edited, daimant.osm && daimant.osm.website, store.dietFit(daimant).short], ['vegan', '2026-08-23', 'https://www.daimant.co/daimant-saint-honore.html', '纯素']);
check('a sample id is not found among the real venues', store.venueOf('v03'), null);

/* the page of a real venue: only OpenStreetMap facts, the real next steps, no invented content */
/** @type {typeof import('../js/ui/venue-real.js')} */
const page = await import('../js/ui/venue-real.js');
/** @type {string} */
const daimantPage = String(page.realPageMarkup(daimant, true));
/** @type {import('../js/store.js').Venue} */
const pasta = /** @type {import('../js/store.js').Venue} */ (store.venueOf('n6972324503'));
/** @type {string} */
const pastaPage = String(page.realPageMarkup(pasta, false));
check('信息核对于 shows exactly when OpenStreetMap has a check date', [daimantPage.includes('信息核对于'), pastaPage.includes(`信息核对于 ${pasta.osm && pasta.osm.checked}`)], [Boolean(daimant.osm && daimant.osm.checked), Boolean(pasta.osm && pasta.osm.checked)]);
check('a real page names its facts, dates and credit, all but the head behind 更多信息', ['纯素店', '最后编辑于 2026-08-23', '© OpenStreetMap contributors', '我是店主', 'data-trust="feedback"', '<details class="venue-more"', 'diet:vegan=only'].map((text) => daimantPage.includes(text)), [true, true, true, true, true, true, false]);
/** @type {(text: string) => string} */
const visibleText = (text) => text.replace(/<[^>]*>/g, ' ');
check('a real page names OpenStreetMap only in its credit, and links there only for the licence', [visibleText(daimantPage + pastaPage).replace(/© OpenStreetMap contributors/g, '').match(/OpenStreetMap|OSM/g), [...(daimantPage + pastaPage).matchAll(/href="(https:\/\/www\.openstreetmap\.org[^"]*)"/g)].map((match) => match[1]).filter((href) => href !== 'https://www.openstreetmap.org/copyright')], [null, []]);
check('a real page carries no invented content', ['评分', '条评价', '道菜', '3D', '问答', '关注', '粉丝', 'data-act="book"', 'data-act="view3d"', 'data-act="follow"', '★'].filter((text) => daimantPage.includes(text) || pastaPage.includes(text)), []);
check('every outside link of a real page opens apart with rel=noopener', [...(daimantPage + pastaPage).matchAll(/<a [^>]*href="(https?:[^"]*)"[^>]*>/g)].every((match) => match[0].includes('rel="noopener"') && match[0].includes('target="_blank"')), true);
check('a place that takes bookings still gets plain 官网 and 电话, never booking words', [page.contactLinks(pasta).map((link) => [link.label, link.web]), pastaPage.includes('订位')], [[['官网', true]].concat(pasta.osm && pasta.osm.phone ? [['电话', false]] : []), false]);
check('a place without a reservation tag gets plain contact actions and never a booking', [page.contactLinks(daimant).map((link) => link.label), daimantPage.includes('订位</a>'), /data-act="book"|一键订位|立即预订/.test(daimantPage + pastaPage)], [['官网'].concat(daimant.osm && daimant.osm.phone ? ['电话'] : []), false, false]);
check('a place with neither website nor phone gets no contact action', page.contactLinks(realVenue({ id: 'n40', website: '', phone: '' })), []);
check('a call is a tel: link of the listed number', page.contactLinks(realVenue({ id: 'n41', phone: '+33 1 86 90 50 92' })), [{ href: 'tel:+33186905092', label: '电话', web: false }]);
check('给店员看 leads unless the tags settle the diet and nothing is avoided (then 路线 leads)', [page.cardLeads(daimant), page.cardLeads(optionsPlace)], [store.state.profile.avoid.length > 0 || store.dietFit(daimant).level !== 'fits', true]);
check('no reviews section and no empty state: one 信息不对？ button, never a star or a reviewer', [daimantPage.includes('还没有评价'), daimantPage.includes('信息不对？'), /★|分（|条评价|data-act="write"/.test(daimantPage)], [false, true, false]);
/** @type {import('../js/store.js').Profile} */
const profileBefore = store.state.profile;
/** @type {import('../js/store.js').Venue[]} */
const meansPlaces = [veganPlace, vegPlace, vegPlaceVeganYes, realVenue({ id: 'n9', kind: 'vegetarian', veg: 'only', vegan: 'no', level: undefined }), realVenue({ id: 'n10', kind: 'vegetarian', veg: 'only', vegan: 'limited', level: undefined }), optionsPlace, optionsVeganYes, optionsVeganNo, optionsLimited];
/** @type {Set<string>} */
const meansPairs = new Set();
/** @type {string[]} */
const meansWrong = [];
for (const profile of [plainVegan, plainOvoLacto, { base: 'lacto', avoid: [] }, { base: 'ovo', avoid: ['allium'] }]) {
  store.set({ profile });
  for (const venue of meansPlaces) {
    /** @type {import('../js/store.js').DietFit} */
    const fit = store.dietFit(venue);
    /** @type {string} */
    const means = page.fitMeans(venue, fit);
    meansPairs.add(`${venue.kind}×${fit.level}`);
    /** @type {boolean} */
    const right = venue.kind === 'options' ? means.startsWith('不是素食店') : !means.includes('不是素食店') && means.startsWith('按店家的素食标注，整家店没有肉') === (fit.level === 'fits') && (venue.kind === 'vegan' || means.includes('整家店没有肉'));
    if (!right || (fit.level === 'no') !== means.includes('没有纯素的菜') || (fit.level === 'fits' && venue.kind === 'vegetarian' && means.includes('蛋'))) meansWrong.push(`${profile.base} ${venue.id} ${fit.level}: ${means}`);
  }
}
check('the means line is true for every kind×level pair', [meansWrong, [...meansPairs].sort()], [[], ['options×ask', 'options×no', 'vegan×fits', 'vegetarian×ask', 'vegetarian×check', 'vegetarian×fits', 'vegetarian×no']]);
store.set({ profile: plainVegan });
check('the head says the fit in one sentence, and 给店员看 steps back where nothing fits', [page.dietSentence(optionsVeganNo, store.dietFit(optionsVeganNo)), page.cardLeads(optionsVeganNo), page.dietSentence(vegPlace, store.dietFit(vegPlace)), page.dietSentence(veganPlace, store.dietFit(veganPlace))], [store.dietFit(optionsVeganNo).short, false, '蛋奶要问店员', '✓ 合你的吃法']);
/* the menu chip under the diet sentence: counts by the menu's labels, a link to the menu, the honest note */
/** @type {import('../js/store.js').Venue | null} */
const dailySyrien = store.venueOf('n3969301650');
/** @type {import('../js/store.js').Venue | null} */
const foresta = store.venueOf('n4845270221');
if (dailySyrien && store.menuCountOf(dailySyrien) && foresta) {
  /**
   * Read the visible words of a chip's markup.
   * @param {string} markup The markup.
   * @returns {string} Its text without tags or hidden words.
   */
  const chipText = (markup) => markup.replace(/<span class="sr-only">[^<]*<\/span>/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  store.set({ profile: { base: 'ovo-lacto', avoid: [] } });
  check('menu chip: a vegetarian profile leads with every labelled dish, then the vegan ones, and links the menu', [chipText(page.menuChipMarkup(dailySyrien)), /href="https:\/\//.test(page.menuChipMarkup(dailySyrien)), /target="_blank"/.test(page.menuChipMarkup(dailySyrien))], ['菜单标素 13 道 · 纯素 1 道看菜单', true, true]);
  store.set({ profile: { base: 'vegan', avoid: [] } });
  check('menu chip: a vegan profile leads with the vegan count', chipText(page.menuChipMarkup(dailySyrien)), '菜单标纯素 1 道 · 另有蛋奶素 12 道看菜单');
  store.set({ profile: { base: 'lacto', avoid: ['allium'] } });
  check('menu chip: 五辛 and eggs are not on the labels, and it says so', chipText(page.menuChipMarkup(dailySyrien)).endsWith('菜单只标素食，没标五辛和蛋，点菜前问店员'), true);
  check('menu chip: no menu data is one small grey line', chipText(page.menuChipMarkup(foresta)), '暂无菜单数据');
  check('menu chip: the diet sentence no longer repeats the count', page.dietSentence(dailySyrien, store.dietFit(dailySyrien)).includes('道'), false);
  store.set({ profile: plainVegan });
} else check('menu chip: the test venues are in the data', false, true);
/** @type {import('../js/store.js').Venue} */
const bonne = /** @type {import('../js/store.js').Venue} */ (store.venueOf('w78493947'));
/** @type {string} */
const bonnePage = String(page.realPageMarkup(bonne, true));
check('conflicting diet tags keep the place from fitting outright and are said in words', [bonne.kind, bonne.osm && bonne.osm.dietOther, store.dietFit(bonne).level, page.dietSentence(bonne, store.dietFit(bonne)).startsWith('素食标注互相矛盾'), page.fitMeans(bonne, store.dietFit(bonne)).includes('吃荤')], ['vegan', 'diet:pescetarian=only', 'check', true, true]);
check('the diet words are one per level: no 全素 anywhere on a real page', [daimantPage, pastaPage, bonnePage, String(page.realPageMarkup(vegPlace, true))].some((text) => text.includes('全素')), false);
store.set({ profile: profileBefore });
check('the share text of a real place is name, address and its own website', page.realShareText(daimant), 'Daimant Saint-Honoré · 24-26 Place du Marché Saint-Honoré，75001，巴黎 1 区 · https://www.daimant.co/daimant-saint-honore.html');
check('the hours table marks today', daimantPage.includes('class="is-today"'), true);
/** @type {import('../js/store.js').Venue} */
const appuchi = /** @type {import('../js/store.js').Venue} */ (store.venueOf('w81760985'));
check('a place outside Paris names its commune and department everywhere', [labels.placeLabel(appuchi), page.realAddress(appuchi), page.realShareText(appuchi), String(page.realPageMarkup(appuchi, true)).includes('Montreuil（93）'), String(page.realPageMarkup(appuchi, true)).includes('巴黎 0 区')], ['Montreuil（93）', '6 Rue Claude Bernard，93100，Montreuil（93）', `Appuchi · 6 Rue Claude Bernard，93100，Montreuil（93）${appuchi.osm && appuchi.osm.website ? ` · ${labels.webLink(appuchi.osm.website)}` : ''}`, true, false]);
check('the place label in Paris and for a place without a department', [labels.placeLabel(daimant), labels.placeLabel({ arr: 11 }), labels.placeLabel({ dep: '75', arr: 0 }), labels.placeLabel({ dep: '94', commune: '' }), labels.inParis({}), labels.inParis({ dep: '92' })], ['巴黎 1 区', '巴黎 11 区', '巴黎', '94 省', true, false]);
check('the cuisine of a real place lists only words in Chinese', store.data.venues.every((venue) => (venue.cuisineZh || []).every((word) => /[\u4e00-\u9fff]/.test(word))), true);
// ---- trust prototype (js/trust.js, the myChecks key, the parts of a real venue's page) ----
/** @type {typeof import('../js/trust.js')} */
const trust = await import('../js/trust.js');
/** @type {Date} */
const trustNow = new Date('2026-12-26T12:00:00Z');
check('trust: whole months between dates', [trust.monthsSince('2025-06-26', trustNow), trust.monthsSince('2025-06-27', trustNow), trust.monthsSince('2026-12', trustNow), trust.monthsSince('soon', trustNow)], [18, 17, 0, -1]);
/** @type {import('../js/store.js').Venue} */
const oldPlace = realVenue({ id: 'n20', checked: '2025-03-14', edited: '2025-05-02' });
/** @type {import('../js/store.js').Venue} */
const freshPlace = realVenue({ id: 'n21', checked: '2021-09-26', edited: '2026-10-03' });
check('trust: the facts line gives check and edit dates as year and month', trust.factAgeText(trust.factAge(oldPlace, trustNow)), '信息核对于 2025-03 · 最后编辑于 2025-05');
check('trust: older than 18 months by the newer date is 可能过时, a recent edit is not', [trust.factAge(oldPlace, trustNow).stale, trust.factAge(oldPlace, trustNow).months, trust.factAge(freshPlace, trustNow).stale], [true, 19, false]);
check('trust: no date gives an empty line and no flag', [trust.factAge(realVenue({ id: 'n22', edited: '' }), trustNow).parts, trust.factAge(realVenue({ id: 'n22', edited: '' }), trustNow).stale], [[], false]);
check('trust: lifecycle tags are kept raw and checked', [realVenue({ id: 'n23', lifecycle: ['disused:amenity=restaurant', 'name=x', 'was:shop=bakery'] }).osm.lifecycle, realVenue({ id: 'n24' }).osm.lifecycle], ['disused:amenity=restaurant · was:shop=bakery', '']);
check('trust: a lifecycle tag says the place may have closed, from the place\u2019s tags', [trust.closureSignal(realVenue({ id: 'n23', lifecycle: ['disused:amenity=restaurant'] })).source, trust.closureSignal(realVenue({ id: 'n23', lifecycle: ['disused:amenity=restaurant'] })).tag], ['店铺标注', 'disused:amenity=restaurant']);
check('trust: no signal without a lifecycle tag or a freshness file', [trust.closureSignal(oldPlace), String(page.closureMarkup(oldPlace))], [null, '']);
check('trust: a missing freshness file is no signal and no error', await trust.loadFreshness(/** @type {any} */ (async () => ({ ok: false, status: 404, json: async () => ({}) }))), false);
trust.useFreshness({});
check('trust: the freshness file keeps only usable SIRENE records', [...trust.cleanFreshness({ venues: { n20: { sirene: { etat: 'F', siret: '123 456 789 00012', date: '2025-11-30' } }, n21: { sirene: { etat: 'A' } }, v01: { sirene: { etat: 'F' } }, n25: { sirene: 'F' }, n26: {} } }).entries()], [['n20', { etat: 'F', siret: '12345678900012', date: '2025-11-30', sure: true, editedAfter: false }], ['n21', { etat: 'A', siret: '', date: '', sure: true, editedAfter: false }]]);
check('trust: the se block of tools/freshness is read, and only a sure closure with no later OSM edit is a signal', (() => {
  trust.useFreshness({ venues: {
    n30: { se: { siret: '12345678900012', st: 'F', closed: '2024-02-01', conf: 'high' } },
    n31: { se: { siret: '12345678900013', st: 'F', closed: '2024-02-01', conf: 'medium' } },
    n32: { se: { siret: '12345678900014', st: 'F', closed: '2024-02-01', conf: 'high', edAfter: true } },
  } });
  /** @type {boolean[]} */
  const shown = ['n30', 'n31', 'n32'].map((id) => Boolean(trust.closureSignal(realVenue({ id }))));
  trust.useFreshness({});
  return shown;
})(), [true, false, false]);
check('trust: a broken freshness file gives no records', [trust.cleanFreshness(null).size, trust.cleanFreshness({ venues: [] }).size, trust.cleanFreshness('x').size], [0, 0, 0]);
trust.useFreshness({ venues: { n20: { sirene: { etat: 'F', siret: '12345678900012', date: '2025-11-30' } }, n21: { sirene: { etat: 'A' } } } });
/** @type {import('../js/trust.js').ClosureSignal | null} */
const sireneSignal = trust.closureSignal(oldPlace);
check('trust: SIRENE state F says the place may have closed, with its source and link', [sireneSignal && sireneSignal.source, sireneSignal && sireneSignal.href, trust.closureSignal(freshPlace)], ['INSEE SIRENE', 'https://annuaire-entreprises.data.gouv.fr/etablissement/12345678900012', null]);
check('trust: the page shows the calm closure note with the reason and the source', ['可能已经关门', 'INSEE SIRENE', 'etat=F'].every((word) => String(page.closureMarkup(oldPlace)).includes(word)), true);
trust.useFreshness(null);
check('trust: the questions follow the kind of place', [veganPlace, vegPlace, optionsPlace].map((venue) => trust.questionsFor(venue).map((question) => question.ask).join(' ')), ['还开着吗？ 还是纯素的吗？', '还开着吗？ 还是素食店吗？', '还开着吗？ 还有素食的菜吗？']);
check('trust: one tap answers, a second tap on the same answer takes it back', [trust.answerCheck(undefined, 'open', 'yes', 't1'), trust.answerCheck({ open: 'yes', at: 't1' }, 'veg', 'no', 't2'), trust.answerCheck({ open: 'yes', at: 't1' }, 'open', 'no', 't2'), trust.answerCheck({ open: 'yes', at: 't1' }, 'open', 'yes', 't2')], [{ at: 't1', open: 'yes' }, { open: 'yes', at: 't2', veg: 'no' }, { open: 'no', at: 't2' }, null]);
check('trust: a fact needs two people; the prototype only knows the user', [trust.CONFIRMS_NEEDED, trust.confirmLine(undefined), trust.confirmLine('yes'), trust.confirmLine('no')], [2, '还没有确认', '你说是 · 还要 1 人确认，才算社区确认', '你说不是 · 还要 1 人确认，才算社区确认']);
check('trust: the tally counts only the user\'s own answers, newest place first', trust.checkTally({ n1: { open: 'yes', veg: 'yes', at: '2026-12-01' }, n2: { open: 'no', at: '2026-12-20' } }), { answers: 3, venues: 2, ids: ['n2', 'n1'] });
check('trust: saved checks keep only real ids and yes or no', store.cleanChecks({ n1: { open: 'yes', veg: 'maybe', at: 't' }, v01: { open: 'yes' }, w2: { at: 't' }, r3: 'yes', n4: { veg: 'no' } }), { n1: { at: 't', open: 'yes' }, n4: { at: '', veg: 'no' } });
store.set({ myChecks: { [daimant.id]: { open: 'yes', at: '2026-12-26T10:00:00Z' } } });
check('trust: answers are a persisted key, handed over in a snapshot', store.snapshot().myChecks, { [daimant.id]: { open: 'yes', at: '2026-12-26T10:00:00Z' } });
/** @type {string} */
const checkedPage = String(page.realPageMarkup(daimant, true));
check('trust: the page has the check with its one-tap reports, says reports stay on this phone without a server, and has the small owner link', ['还开着吗？还是素的吗？', '只存在这台手机上', 'data-report="closed_today"', 'data-report="veg_yes"', 'data-report="veg_no"', 'data-report="more"', 'data-owner="open"', 'data-part="trust-dates"', 'data-trust="answer"'].map((word) => checkedPage.includes(word)), [true, true, true, true, true, true, true, true, false]);
check('trust: the page never shows a count of other people', /\d+ 人确认过|\d+ 位用户|\d+ 人说/.test(checkedPage), false);
check('trust: one 信息不对？ button (and the sheet behind 更多)', (checkedPage.match(/data-trust="feedback"/g) || []).length, 1);
check('feedback: a note keeps known issues once in order, trims and cuts its texts', store.feedbackEntry({ venueId: 'n1', name: '  Daimant ', issues: ['other', 'hours', 'hours', 'prices', 3], note: ` ${'x'.repeat(600)} `, at: 't' }), { venueId: 'n1', name: 'Daimant', issues: ['hours', 'other'], note: 'x'.repeat(500), at: 't' });
check('feedback: a note that says nothing is refused', [store.feedbackEntry({ venueId: 'n1', issues: [], note: '  ' }), store.feedbackEntry('hours'), store.feedbackEntry(null), store.addFeedback([], { venueId: 'n1', issues: ['prices'] })], [null, null, null, null]);
check('feedback: a note about the app has no place, and a new place of Overture keeps its id', [store.feedbackEntry({ note: '看不懂' }), store.feedbackEntry({ venueId: 'ovt:aa814f2f', issues: ['closed'] }).venueId], [{ venueId: '', name: '', issues: [], note: '看不懂', at: '' }, 'ovt:aa814f2f']);
check('feedback: adding keeps the order and only the newest notes', [store.addFeedback([{ venueId: 'n1', issues: ['hours'], at: 'a' }, 'broken'], { venueId: 'n2', issues: ['veg'], at: 'b' }).map((entry) => entry.venueId), store.addFeedback(Array.from({ length: store.FEEDBACK_LIMITS.kept }, (_, index) => ({ venueId: `n${index}`, issues: ['other'] })), { venueId: 'last', issues: ['other'] }).map((entry) => entry.venueId).slice(0, 1).concat(['last']), store.addFeedback(Array.from({ length: store.FEEDBACK_LIMITS.kept }, (_, index) => ({ venueId: `n${index}`, issues: ['other'] })), { venueId: 'last', issues: ['other'] }).length], [['n1', 'n2'], ['n1', 'last'], store.FEEDBACK_LIMITS.kept]);
check('feedback: saved notes keep the good ones', store.cleanFeedback([{ venueId: 'n1', issues: ['place'], note: '', at: 't' }, { issues: [] }, 7, { venueId: 5, issues: ['closed'] }]), [{ venueId: 'n1', name: '', issues: ['place'], note: '', at: 't' }, { venueId: '', name: '', issues: ['closed'], note: '', at: '' }]);
/** @type {string | undefined} */
const savedBeforeTrust = storage.get('veggie-map:v1');
storage.set('veggie-map:v1', JSON.stringify({ myChecks: { n1: { open: 'yes', at: 't' }, x9: { open: 'yes' } }, myClaims: 'broken', myFeedback: [{ venueId: 'n1', name: 'A', issues: ['hours'], note: '', at: 't' }, { issues: [] }] }));
await store.loadData();
check('trust: a stale save keeps the good answers and drops the rest', [store.state.myChecks, 'myClaims' in store.state, store.state.myFeedback], [{ n1: { at: 't', open: 'yes' } }, false, [{ venueId: 'n1', name: 'A', issues: ['hours'], note: '', at: 't' }]]);
store.set({ myFeedback: [{ venueId: 'n2', name: 'B', issues: ['closed'], note: '', at: 't' }] });
check('feedback: notes are a persisted key, handed over in a snapshot', store.snapshot().myFeedback, [{ venueId: 'n2', name: 'B', issues: ['closed'], note: '', at: 't' }]);
store.set({ myChecks: {}, myFeedback: [] });
if (savedBeforeTrust === undefined) storage.delete('veggie-map:v1');
else storage.set('veggie-map:v1', savedBeforeTrust);
store.setRealClock(null);

// ---- the server's daily venue list comes first, the bundled file is the fallback ----
/**
 * Answer like the site with a server that sends a daily list of two venues (made-up names) on /api/venues.
 * @param {string} file A path relative to the app folder, or /api/venues.
 * @returns {Promise<{ok: boolean, json: () => Promise<unknown>}>} The response.
 */
async function dailyServer(file) {
  if (String(file) !== '/api/venues') return diskFetch(file);
  return answer(true, {
    meta: { updatedAt: '2027-01-19T04:10:00.000Z', source: 'OpenStreetMap contributors (ODbL)', count: 2, osmBase: '2027-01-19T03:59:00Z' },
    venues: [
      { id: 'n1', name: 'Test place 1', lat: 48.8504, lon: 2.3404, kind: 'vegan', vegan: 'only', cat: 'restaurant', dep: '75', commune: 'Paris', arr: 4, edited: '2027-01-10', osm: 'https://www.openstreetmap.org/node/1' },
      { id: 'n2', name: 'Test place 2', lat: 48.8508, lon: 2.3408, kind: 'options', level: 'yes', veg: 'yes', cat: 'cafe', dep: '75', commune: 'Paris', arr: 4, edited: '2027-01-10', osm: 'https://www.openstreetmap.org/node/2' },
    ],
  });
}
/**
 * Answer like the site with a server that never answers /api/venues (it only gives up when the app aborts).
 * @param {string} file A path relative to the app folder, or /api/venues.
 * @param {{signal?: AbortSignal}} [init] The fetch options.
 * @returns {Promise<{ok: boolean, json: () => Promise<unknown>}>} The response.
 */
function silentServer(file, init) {
  if (String(file) !== '/api/venues') return diskFetch(file);
  return new Promise((resolve, reject) => {
    if (init && init.signal) init.signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
}
/** @type {string[]} */
const asked = [];
globalThis.fetch = /** @type {any} */ ((/** @type {string} */ file) => { asked.push(String(file)); return dailyServer(file); });
await store.loadData();
check('without <meta name="veggie-api"> (a static copy) no server is asked', [asked.includes('/api/venues'), store.data.venues.length], [false, 2189]);
/** @type {unknown} */
const documentBefore = /** @type {any} */ (globalThis).document;
/** @type {any} */ (globalThis).document = { querySelector: (/** @type {string} */ selector) => (selector === 'meta[name="veggie-api"]' ? { getAttribute: () => '/' } : null) };
storage.set('veggie-map:v1', JSON.stringify({ source: 'osm' }));
globalThis.fetch = /** @type {any} */ (dailyServer);
await store.loadData();
check('the daily list of the server is used when it answers', [store.data.venues.map((venue) => venue.id), store.data.meta.osm && store.data.meta.osm.updated, store.data.meta.osm && store.data.meta.osm.base], [['n1', 'n2'], '2027-01-19T04:10:00.000Z', '2027-01-19T03:59:00Z']);
globalThis.fetch = /** @type {any} */ (silentServer);
/** @type {number} */
const askedAt = Date.now();
await store.loadData();
check('a silent server gives way to the bundled file after the short timeout', [store.data.venues.length, store.data.meta.osm && store.data.meta.osm.updated, Date.now() - askedAt < 6000], [2189, '', true]);
globalThis.fetch = /** @type {any} */ (diskFetch);
/** @type {any} */ (globalThis).document = documentBefore;
storage.delete('veggie-map:v1');

console.log(`${tally.passed} passed, ${tally.failed.length} failed`);
for (const line of tally.failed) console.log(`  FAILED ${line}`);
process.exit(tally.failed.length ? 1 : 0);