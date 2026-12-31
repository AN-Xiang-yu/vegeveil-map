/**
 * Data, app state, persistence and the domain rules (dietary matching, opening hours, distance).
 * Every screen reads from here and changes state only through set() and the helpers below.
 */

/**
 * @typedef {{id: string, name: string, kind: 'vegan' | 'vegetarian' | 'options' | 'pending', cat: string, cuisine: string,
 *   cuisineZh: string[], arr: number, street: string, postcode?: string, lon: number, lat: number, dep?: string,
 *   commune?: string, source: 'osm' | 'overture', level?: 'yes' | 'limited', osm?: OsmFacts, parsed?: Hours,
 *   hint?: 'vegan' | 'vegetarian', overture?: NewPlaceFacts, owner?: import('./overrides.js').OwnerFacts,
 *   site?: import('./site-facts.js').SiteUse}} Venue A venue of the open data: a place of
 *   OpenStreetMap (source 'osm', built by cleanOsmVenue) with only the facts the file has, no invented fact at all.
 *   dep is the department ("75" Paris, "92", "93" or "94" the inner ring), commune the commune ("Paris" in 75); arr
 *   (1-20) is set in Paris only, 0 elsewhere. owner is the correction of the place's owner a moderator approved
 *   (js/overrides.js), already applied to the other fields; absent without one.
 *   A new place of Overture (source 'overture', built by newPlaceVenue) has kind 'pending' (to be confirmed), hint
 *   (Overture's vegan or vegetarian category, a hint only) and overture (its Overture facts) instead of osm; its dep,
 *   commune and arr come from the boundary files ('' and 0 when the point lies in none of them).
 * @typedef {{url: string, vegan: string, veg: string, glutenFree: string, lactoseFree: string, jain: string,
 *   reservation: string, wheelchair: string, takeaway: string, outdoor: string, delivery: string, cuisine: string, website: string,
 *   phone: string, checked: string, edited: string, hoursRaw: string, dietOther: string, lifecycle?: string}} OsmFacts
 *   What OpenStreetMap says about a real venue, tag values as written there ('' when the tag is absent). dietOther
 *   holds, for a vegan or vegetarian place, the raw diet tags that contradict it (for example
 *   "diet:pescetarian=only"), joined by " · ". lifecycle holds the raw lifecycle tags that say the place may have
 *   closed (for example "disused:amenity=restaurant"), joined by " · "; the fetcher drops most closed places, so it
 *   is usually empty.
 * @typedef {import('./osm-hours.js').Hours} Hours
 * @typedef {import('./trust.js').OvertureFacts & {website: string, city: string, checked: string}} NewPlaceFacts What
 *   Overture says about a new place, with its website, its city as Overture writes it and the day of the check.
 * @typedef {import('./trust.js').NewPlaceRecord} NewPlaceRecord
 * @typedef {{dep: string, commune: string, arr: number, rings: number[][][]}} Area One polygon of the boundary files:
 *   a Paris arrondissement (dep 75) or a commune of the inner ring, with its rings of [lon, lat] points.
 * @typedef {import('./osm-hours.js').HoursState} HoursState
 * @typedef {'fits' | 'check' | 'ask' | 'no'} FitLevel
 * @typedef {{level: FitLevel, label: string, short: string, notes: string[], veganListed: boolean}} DietFit How a real
 *   venue's diet tags meet a profile (dietFit()).
 * @typedef {{open: boolean, label: string, unknown?: boolean, note?: string, holiday?: boolean}} OpenState note: what
 *   makes today's hours unusual (the public holiday's name, or "特别安排" for a date rule), when they come from such a
 *   rule; holiday: today is a public holiday the venue's hours say nothing about (the weekday's hours are used, with
 *   the note that they may differ).
 * @typedef {{day: number, minutes: number, label: string, date: import('./holidays.js').CalendarDate}} ParisNow The
 *   time in Paris: weekday (0 = Monday), minutes after midnight, a label such as "周四 21:13" and the calendar date.
 * @typedef {{base: string, avoid: string[]}} Profile
 * @typedef {{dishes: number, veg: number, vegan: number, url: string, d: string}} MenuCount One venue of
 *   data/menu-counts.json: the dishes counted on the venue's own menu (all of them), how many of those the menu labels
 *   vegetarian but not vegan (veg), how many it labels vegan, the page the menu was read on and the day it was read.
 * @typedef {{n: number, total: number, url: string, d: string, vegan?: boolean}} EatCount How many dishes the menu
 *   labels for the user's base diet (eatCount()), by the menu's labels only, not checked against every 忌口. total is
 *   every dish of the menu; url and d are the menu page and its day; vegan is true when the count is of the dishes
 *   labelled vegan (a 纯素 profile).
 * @typedef {{meters: number, minutes: number, direction: string, street: boolean}} Distance street is true when the
 *   metres are the walk along the streets (js/walk-route.js), false for the straight-line estimate
 * @typedef {{venue: Venue, distance: Distance, open: OpenState, fit: DietFit}} VenueRow One row of the results.
 * @typedef {{lon: number, lat: number, real: boolean}} Here The point distances are measured from: the device's
 *   position once the user let the page read it (real true), else the centre of Paris (real false), which is never
 *   shown or named as the user's position.
 * @typedef {{kinds: string[], openNow: boolean, cats: string[], takeaway: boolean, accessible: boolean, reserves: boolean,
 *   paris: boolean, pending: boolean}} Filters takeaway, accessible and reserves are tags of the open data, paris (只看巴黎市内:
 *   only the city of Paris, not the inner ring) and pending (也显示待确认的新店: the new places of Overture, off by default).
 * @typedef {{open?: 'yes' | 'no', veg?: 'yes' | 'no', at: string}} VenueCheck The user's own answers to 还开着吗？ and
 *   还是素的吗？ for one real venue (state.myChecks, keyed by venue id), with the time of the last answer. Prototype
 *   only: kept on this device, never sent.
 * @typedef {{venueId: string, name: string, issues: string[], note: string, at: string}} FeedbackNote One note of the
 *   给我们提意见 dialog (state.myFeedback, oldest first): the place it is about (empty for a note about the app), the
 *   place's name as it was shown, what is wrong (FEEDBACK_ISSUES), the optional words and the time. Prototype only:
 *   kept on this device, never sent.
 */

import { clearPlaces } from './places.js';
import { clearHomes } from './planner/homes.js';
import { KIND, CAT, AVOID_OPTIONS, avoidLabel, itemWord, coveredByBase, inParis, placeWords, DEPARTMENTS, foldText, departmentOfWord } from './labels.js';
import { synonymOf, synonymMatches, arrOfWord, fuzzyHit, placeIndexOf, placeOfQuery } from './search-words.js';
import { loadWalkNet, streetMetres, walkRoute, WALK_SPEED } from './walk-route.js';
import { parseHours, hoursAt, clockOf, dayNote } from './osm-hours.js';
import { addDays } from './holidays.js';
import { useFreshness, cleanNewPlaces, FRESHNESS_FILE } from './trust.js';
import { readSiteFacts, cleanSiteFacts, applySiteFacts } from './site-facts.js';
import { readOverrides, applyOverrides } from './overrides.js';
import { currentLang, LANGS, t, listSep, weekdayName, formatDistance, distanceParts, formatDate as formatCalendar } from './i18n.js';

/** @type {string} */
const STORAGE_KEY = 'veggie-map:v1';
/**
 * Where js/reports.js keeps this device's own reports and its random device id, apart from the state; removed with
 * the rest by clearSaved().
 * @type {string}
 */
export const REPORTS_KEY = 'veggie-map:reports';
/**
 * The look a visitor gets when none is saved on the device: 果冻跳跳 (css/themes/jelly.css, listed first in
 * LOOKS in js/shell.js).
 * @type {string}
 */
export const DEFAULT_LOOK = 'jelly';
/** @type {string[]} */
const PERSISTED = ['tab', 'mine', 'sort', 'filters', 'profile', 'saved', 'mapView', 'look', 'myChecks', 'myFeedback', 'lang', 'dietAsked'];
/**
 * The names some state keys are saved under on the device, when they differ from the key. 只看我能吃 (state.mine,
 * on by default) is saved as `onlyMine`. The old dock key 我能吃 saved it as `mine` and made it easy to switch off by
 * accident, so that old field is not read: a visitor who had it off starts again with the new default, and a choice
 * made with the 看全部 switch of the list is kept from then on. The look is saved as `lookPick`: the old `look`
 * field is not read, so every device starts once on the chosen look 果冻跳跳, and a look picked in 我的 from then on is
 * kept.
 * @type {Record<string, string>}
 */
const SAVED_AS = { mine: 'onlyMine', look: 'lookPick' };
/**
 * State keys that only take one of a few values; a saved value outside the list is dropped.
 * @type {Record<string, string[]>}
 */
const CHOICES = { tab: ['map', 'me'], sort: ['distance', 'fit', 'name'], sheet: ['peek', 'half', 'full'], lang: [...LANGS] };
/**
 * The file of real venues (OpenStreetMap, see tools/fetch_osm.py), relative to the page.
 * @type {string}
 */
const OSM_FILE = 'data/osm-venues.json';
/**
 * The path of the server's daily venue list (veggie-server, GET /api/venues), after the server address.
 * @type {string}
 */
const VENUES_API = '/api/venues';
/**
 * How long the app waits for the server's venue list before it reads the bundled file, in milliseconds.
 * @type {number}
 */
const VENUES_API_TIMEOUT_MS = 3000;
/**
 * Values of OpenStreetMap's reservation tag that mean the place takes bookings.
 * @type {string[]}
 */
export const RESERVES = ['yes', 'recommended', 'required'];
/**
 * The base diets the matching rules know (see dietFit); a profile with any other base keeps the current base.
 * flex is 有素就行: a vegetarian dish is enough, wherever it comes from.
 * @type {string[]}
 */
const BASES = ['vegan', 'ovo-lacto', 'lacto', 'ovo', 'flex'];
/**
 * The cuisines of OpenStreetMap whose places are built around meat or fish. For every base diet but 有素就行 (flex),
 * a place with only vegetarian options whose main (first) cuisine is one of these does not count as 适合 (see
 * meatCentred).
 * @type {string[]}
 */
export const MEAT_CUISINES = ['burger', 'chicken', 'fried_chicken', 'wings', 'kebab', 'doner', 'shawarma', 'steak_house', 'steak', 'barbecue', 'bbq', 'grill', 'rotisserie', 'hot_dog', 'meat', 'fish', 'seafood', 'fish_and_chips'];
/**
 * Two places whose walks differ by less than this many metres count as equally near: the list then puts the vegan and
 * vegetarian places before the places with options (see byDistance).
 * @type {number}
 */
export const NEAR_BAND = 400;
/**
 * The avoid codes a profile can hold (the options of the profile editor); a saved code outside the list is dropped.
 * @type {string[]}
 */
const AVOID_CODES = AVOID_OPTIONS.map((option) => option.code);
/**
 * The answers a community check (state.myChecks) can hold for each question.
 * @type {string[]}
 */
const CHECK_ANSWERS = ['yes', 'no'];
/**
 * What the 给我们提意见 dialog lets someone say is wrong, in its order: 店名或地址, 营业时间, 关门了, 素食标注, 其他; other
 * codes are dropped on load.
 * @type {string[]}
 */
export const FEEDBACK_ISSUES = ['place', 'hours', 'closed', 'veg', 'other'];
/**
 * The longest venue name and note a feedback note keeps, in characters, and the most notes kept on the device (the
 * oldest go first).
 * @type {{name: number, note: number, kept: number}}
 */
export const FEEDBACK_LIMITS = { name: 120, note: 500, kept: 100 };
/** A venue that closes within this many minutes counts as closing soon (see minutesLeft). @type {number} */
const SOON_MINUTES = 60;
/** @type {boolean} */
let saving = true;
/**
 * True once a saved state is known to be on the device: restored when the page loaded, or written by this page.
 * When it disappears after that, other code cleared the device (清除本机数据), and the store stops saving just as
 * after clearSaved().
 * @type {boolean}
 */
let stored = false;

/**
 * The centre of Paris (point zéro des routes de France, in front of Notre-Dame): where distances are measured from
 * while the page does not know the device's position. It is never drawn or named as the user's position.
 * @type {{lon: number, lat: number}}
 */
export const PARIS_CENTRE = { lon: 2.3488, lat: 48.8534 };

/**
 * Everything loaded from the data files. Filled once by loadData(). Venues are cleaned on the way in (see
 * cleanOsmVenue). meta.osm is set while the venues are loaded: the OSM base time of the snapshot, when it was fetched
 * and the credit, from the file's header; updated is the time of the server's last daily update ('' for the bundled file). here is the point distances are measured from (see Here and setHere).
 * @type {{meta: {osm: {base: string, fetched: string, updated: string, attribution: string} | null}, here: Here,
 *   venues: Venue[], newPlaces: Venue[], venueById: Map<string, Venue>}}
 */
export const data = {
  meta: { osm: null },
  here: { lon: PARIS_CENTRE.lon, lat: PARIS_CENTRE.lat, real: false },
  venues: [],
  newPlaces: [],
  venueById: new Map(),
};

/**
 * The mutable app state. Read it freely; change it with set().
 * @type {{tab: 'map' | 'me', selectedId: string | null, mine: boolean, query: string, filters: Filters,
 *   sort: 'distance' | 'fit' | 'name', profile: Profile, saved: string[], sheet: 'peek' | 'half' | 'full',
 *   mapView: {lng: number, lat: number, zoom: number} | null, look: string, walkNet: boolean,
 *   myChecks: Record<string, VenueCheck>, myFeedback: FeedbackNote[], lang: 'zh' | 'fr' | 'en', here: number,
 *   dietAsked: boolean, places: number, planner: boolean, planGo: string | null}}
 *   walkNet turns true once the street network for walking routes has loaded (not saved); here counts the changes
 *   of data.here, so screens can follow a new position (not saved: the position is never kept on the device);
 *   myChecks and myFeedback are the user's answers to the community check and feedback notes, kept on this device
 *   only; lang is the language of the interface (js/i18n.js picks it when the page loads; a switch in 我的 saves it
 *   and reloads the page). The profile starts as 蛋奶素 with nothing avoided, until the user sets their own.
 */
export const state = {
  tab: 'map',
  selectedId: null,
  mine: true,
  query: '',
  filters: { kinds: [], openNow: false, cats: [], takeaway: false, accessible: false, reserves: false, paris: false, pending: false },
  sort: 'distance',
  profile: { base: 'ovo-lacto', avoid: [] },
  saved: [],
  sheet: 'half',
  mapView: null,
  look: DEFAULT_LOOK,
  walkNet: false,
  myChecks: {},
  myFeedback: [],
  /* the language of the interface, saved as `lang` (js/i18n.js reads the same field before the page draws) */
  lang: currentLang(),
  here: 0,
  /* counts the changes of the user's saved places (js/places.js keeps them under their own key; not saved here) */
  places: 0,
  /* true once the first-visit question about the diet was answered or skipped (js/ui/profile.js) */
  dietAsked: false,
  /* true while the meal planner (js/ui/plan-sheet.js) is open on the map tab; never saved */
  planner: false,
  /* the venue of the plan in focus, for the dock's 出发 key while plans show; never saved */
  planGo: null,
};

/**
 * The same state object seen as a record keyed by name, for the few loops that copy keys by name (set, persist,
 * restore, snapshot); every value they write was checked first, by its patch type or by cleaned().
 * @type {Record<string, unknown>}
 */
const stateByKey = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (state));

/** @type {Set<(keys: Set<string>) => void>} */
const listeners = new Set();
/** @type {Map<string, DietFit>} */
const fitCache = new Map();
/**
 * The optional file of menu counts of real venues (see loadMenuCounts and MenuCount), relative to the page.
 * @type {string}
 */
export const MENU_COUNTS_FILE = 'data/menu-counts.json';
/**
 * The menu counts of the real venues, by venue id; empty when the file is missing.
 * @type {Map<string, MenuCount>}
 */
const menuCounts = new Map();

/**
 * Subscribe to state changes.
 * @param {(keys: Set<string>) => void} listener Called after every set() with the names of the changed keys.
 * @returns {() => void} Call it to unsubscribe.
 */
export function subscribe(listener) {
  listeners.add(listener);
  /**
   * Stop telling this listener about state changes.
   * @type {() => boolean}
   */
  const off = () => listeners.delete(listener);
  return off;
}

/**
 * Merge a patch into the state, save it and notify subscribers.
 * @param {Partial<typeof state>} patch Keys to change. Objects and arrays must be new values, not mutated ones.
 * @returns {void}
 */
export function set(patch) {
  /** @type {Set<string>} */
  const keys = new Set();
  for (const [key, value] of Object.entries(patch)) {
    if (stateByKey[key] !== value) {
      stateByKey[key] = value;
      keys.add(key);
    }
  }
  if (!keys.size) return;
  if (keys.has('profile')) fitCache.clear();
  persist();
  for (const listener of [...listeners]) listener(keys);
}

/**
 * Add an id to one of the id lists in the state, or remove it when present.
 * @param {'saved'} key Which list to change.
 * @param {string} id The id to toggle.
 * @returns {boolean} True when the id is in the list after the call.
 */
export function toggleIn(key, id) {
  /** @type {string[]} */
  const list = state[key];
  /** @type {boolean} */
  const had = list.includes(id);
  set({ [key]: had ? list.filter((item) => item !== id) : [...list, id] });
  return !had;
}

/**
 * Notice that the state this page saved was removed from the device by other code, and stop saving then,
 * so a later change cannot bring the cleared data back.
 * @returns {void}
 */
function noticeOutsideClear() {
  if (!saving || !stored) return;
  try {
    if (localStorage.getItem(STORAGE_KEY) === null) saving = false;
  } catch (error) {
    /* storage became unavailable; there is nothing on the device to bring back */
  }
}

/**
 * Name the field a persisted state key is saved under on the device (see SAVED_AS).
 * @param {string} key A key of PERSISTED.
 * @returns {string} The saved field name; the key itself for most keys.
 */
function savedName(key) {
  return Object.prototype.hasOwnProperty.call(SAVED_AS, key) ? SAVED_AS[key] : key;
}

/**
 * Save the persisted part of the state to localStorage; failures are ignored.
 * @param {Record<string, unknown>} [override] Values to save in place of the live state for these keys (the live
 *   state is left as it is).
 * @returns {void}
 */
function persist(override) {
  noticeOutsideClear();
  if (!saving) return;
  try {
    /** @type {Record<string, unknown>} */
    const snapshot = {};
    for (const key of PERSISTED) snapshot[savedName(key)] = override && key in override ? override[key] : stateByKey[key];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
    stored = true;
  } catch (error) {
    /* storage can be unavailable; the app works without it */
  }
}

/**
 * Remove the saved state from this device and stop saving until the page is loaded again
 * (for "清除本机数据", which reloads the page right after), the saved places (js/places.js) and the planner's saved
 * home stops (js/planner/homes.js) included.
 * @returns {void}
 */
export function clearSaved() {
  saving = false;
  try {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(REPORTS_KEY);
  } catch (error) {
    /* storage can be unavailable; then there is nothing to remove */
  }
  clearPlaces();
  clearHomes();
}

/**
 * Tell whether the store still saves the state: false after clearSaved(), and also once the state this page saved
 * was removed from the device by other code; it stays false until the page loads again.
 * @returns {boolean} True while saving.
 */
export function isSaving() {
  noticeOutsideClear();
  return saving;
}

/**
 * Read the look saved on this device without changing the state, so the page can wear it while the data loads.
 * @returns {string} The saved look id, or an empty string when none is saved or storage is unavailable.
 */
export function savedLook() {
  try {
    /** @type {string | null} */
    const text = localStorage.getItem(STORAGE_KEY);
    /** @type {unknown} */
    const saved = text ? JSON.parse(text) : null;
    /** @type {unknown} */
    const look = isPlain(saved) ? /** @type {Record<string, unknown>} */ (saved)[savedName('look')] : '';
    return typeof look === 'string' ? look : '';
  } catch (error) {
    return '';
  }
}

/**
 * Tell whether a value is a plain object (not null, not an array).
 * @param {unknown} value Any value.
 * @returns {boolean} True for objects such as {a: 1}.
 */
function isPlain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Make a usable dietary profile out of any value: a base diet the rules know and a list of avoid codes (text only,
 * no repeats). What is missing or of the wrong kind comes from the fallback.
 * @param {unknown} value A profile from the data, a save or a snapshot; possibly incomplete.
 * @param {Profile} fallback The profile whose parts fill in what the value lacks.
 * @returns {Profile} A new profile.
 */
function profileOf(value, fallback) {
  /** @type {Record<string, unknown>} */
  const source = isPlain(value) ? /** @type {Record<string, unknown>} */ (value) : {};
  /** @type {string} */
  const base = typeof source.base === 'string' && BASES.includes(source.base) ? source.base : fallback.base;
  /** @type {unknown[]} */
  const avoid = Array.isArray(source.avoid) ? source.avoid : fallback.avoid;
  return { base, avoid: knownOnce(avoid, AVOID_CODES) };
}

/**
 * Keep the entries of a list that are among the known values, each once, in their order.
 * @param {unknown} list Any value; anything but an array gives an empty list.
 * @param {string[]} known The values that may stay.
 * @returns {string[]} A new list.
 */
function knownOnce(list, known) {
  return Array.isArray(list) ? list.filter((item, index) => typeof item === 'string' && known.includes(item) && list.indexOf(item) === index) : [];
}

/**
 * Copy a filter set into a complete object that shares nothing with the original. Only known kinds and categories
 * are kept (each once, in their order) and a switch counts as on only when it is true, so a stale or broken save
 * cannot leave junk in the chips, the count badge, the list or the map.
 * @param {unknown} filters The filters to copy; missing parts become empty, and so does anything that is not an object.
 * @returns {Filters} A new filter set.
 */
export function cleanFilters(filters) {
  /** @type {Record<string, unknown>} */
  const from = isPlain(filters) ? /** @type {Record<string, unknown>} */ (filters) : {};
  return {
    kinds: knownOnce(from.kinds, Object.keys(KIND)),
    openNow: from.openNow === true,
    cats: knownOnce(from.cats, Object.keys(CAT)),
    takeaway: from.takeaway === true,
    accessible: from.accessible === true,
    reserves: from.reserves === true,
    paris: from.paris === true,
    pending: from.pending === true,
  };
}

/**
 * Keep the answers of a saved community check that have the right shape: keyed by a real venue id, each with yes or
 * no for 还开着吗？ (open) and 还是素的吗？ (veg), at least one of them, and the time of the answer.
 * @param {unknown} value The saved myChecks value.
 * @returns {Record<string, VenueCheck>} A new record; anything else is left out.
 */
export function cleanChecks(value) {
  /** @type {Record<string, VenueCheck>} */
  const checks = {};
  if (!isPlain(value)) return checks;
  for (const [id, entry] of Object.entries(/** @type {Record<string, unknown>} */ (value))) {
    if (!/^[nwr]\d+$/.test(id) || !isPlain(entry)) continue;
    /** @type {Record<string, unknown>} */
    const given = /** @type {Record<string, unknown>} */ (entry);
    /** @type {VenueCheck} */
    const check = { at: typeof given.at === 'string' ? given.at.slice(0, 40) : '' };
    if (CHECK_ANSWERS.includes(/** @type {string} */ (given.open))) check.open = /** @type {'yes' | 'no'} */ (given.open);
    if (CHECK_ANSWERS.includes(/** @type {string} */ (given.veg))) check.veg = /** @type {'yes' | 'no'} */ (given.veg);
    if (check.open || check.veg) checks[id] = check;
  }
  return checks;
}

/**
 * Make one note of the 给我们提意见 dialog: the venue id and name cut to their limits, only the known issues (each
 * once, in the order of FEEDBACK_ISSUES), the words trimmed and cut, and the time.
 * @param {unknown} given The fields as typed or as saved, of any shape.
 * @returns {FeedbackNote | null} The note, or null when it says nothing (no issue and no words) or is not an object.
 */
export function feedbackEntry(given) {
  if (!isPlain(given)) return null;
  /** @type {Record<string, unknown>} */
  const fields = /** @type {Record<string, unknown>} */ (given);
  /** @type {string[]} */
  const picked = knownOnce(fields.issues, FEEDBACK_ISSUES);
  /** @type {string[]} */
  const issues = FEEDBACK_ISSUES.filter((code) => picked.includes(code));
  /** @type {string} */
  const note = typeof fields.note === 'string' ? fields.note.trim().slice(0, FEEDBACK_LIMITS.note) : '';
  if (!issues.length && !note) return null;
  return {
    venueId: typeof fields.venueId === 'string' ? fields.venueId.slice(0, 80) : '',
    name: typeof fields.name === 'string' ? fields.name.trim().slice(0, FEEDBACK_LIMITS.name) : '',
    issues,
    note,
    at: typeof fields.at === 'string' ? fields.at.slice(0, 40) : '',
  };
}

/**
 * Keep the saved notes of the 给我们提意见 dialog that still say something, in their order, at most the newest
 * FEEDBACK_LIMITS.kept.
 * @param {unknown} value The saved myFeedback value.
 * @returns {FeedbackNote[]} A new list; anything else is left out.
 */
export function cleanFeedback(value) {
  if (!Array.isArray(value)) return [];
  /** @type {FeedbackNote[]} */
  const notes = value.map(feedbackEntry).filter((entry) => entry !== null);
  return notes.slice(-FEEDBACK_LIMITS.kept);
}

/**
 * Add one note of the 给我们提意见 dialog to a saved list, dropping the oldest past FEEDBACK_LIMITS.kept.
 * @param {unknown} list The notes saved so far.
 * @param {unknown} given The new note's fields.
 * @returns {FeedbackNote[] | null} The new list, or null when the new note says nothing.
 */
export function addFeedback(list, given) {
  /** @type {FeedbackNote | null} */
  const entry = feedbackEntry(given);
  return entry ? cleanFeedback([...cleanFeedback(list), entry]) : null;
}

/**
 * Check a saved value against the shape of the current state value, so a stale or broken save cannot break a screen.
 * Objects keep their extra fields, but a known field of the wrong type falls back to the current one.
 * @param {string} key State key.
 * @param {unknown} value The saved value.
 * @returns {unknown} The value to use, or undefined to keep the current state value.
 */
function cleaned(key, value) {
  /** @type {unknown} */
  const now = stateByKey[key];
  if (value === undefined) return undefined;
  if (CHOICES[key]) return CHOICES[key].includes(/** @type {string} */ (value)) ? value : undefined;
  if (key === 'profile') return isPlain(value) ? profileOf(value, state.profile) : undefined;
  if (key === 'filters') return isPlain(value) ? cleanFilters(value) : undefined;
  if (key === 'saved') return Array.isArray(value) ? [...new Set(value.filter((id) => typeof id === 'string' && id !== ''))] : undefined;
  if (key === 'myChecks') return isPlain(value) ? cleanChecks(value) : undefined;
  if (key === 'myFeedback') return Array.isArray(value) ? cleanFeedback(value) : undefined;
  if (key === 'selectedId') return value === null || (typeof value === 'string' && venueOf(value)) ? value : undefined;
  if (key === 'mapView') {
    /** @type {boolean} */
    const ok = isPlain(value) && ['lng', 'lat', 'zoom'].every((part) => Number.isFinite(/** @type {Record<string, unknown>} */ (value)[part]));
    return ok || value === null ? value : undefined;
  }
  if (Array.isArray(now)) return Array.isArray(value) ? value : undefined;
  if (!isPlain(now)) return typeof value === typeof now ? value : undefined;
  if (!isPlain(value)) return undefined;
  /** @type {Record<string, unknown>} */
  const merged = { .../** @type {Record<string, unknown>} */ (now), .../** @type {Record<string, unknown>} */ (value) };
  for (const [part, base] of Object.entries(/** @type {Record<string, unknown>} */ (now))) {
    /** @type {unknown} */
    const got = merged[part];
    if (Array.isArray(base) ? !Array.isArray(got) : typeof got !== typeof base) merged[part] = base;
  }
  return merged;
}

/**
 * Restore the persisted part of the state from localStorage; failures and values of the wrong shape are ignored.
 * @returns {void}
 */
function restore() {
  try {
    /** @type {string | null} */
    const text = localStorage.getItem(STORAGE_KEY);
    if (!text) return;
    stored = true;
    /** @type {unknown} */
    const saved = JSON.parse(text);
    if (!isPlain(saved)) return;
    for (const key of PERSISTED) {
      /** @type {unknown} */
      const value = cleaned(key, /** @type {Record<string, unknown>} */ (saved)[savedName(key)]);
      if (value !== undefined && value !== null) stateByKey[key] = value;
    }
  } catch (error) {
    /* a broken snapshot is dropped */
  }
}

/**
 * Copy the state that should survive a reload of the page (saved choices plus the current search and selection).
 * @returns {Record<string, unknown>} A plain JSON object.
 */
export function snapshot() {
  /** @type {Record<string, unknown>} */
  const copy = {};
  for (const key of [...PERSISTED, 'query', 'selectedId', 'sheet']) copy[key] = stateByKey[key];
  copy.lookPick = stateByKey.look;
  return JSON.parse(JSON.stringify(copy));
}

/**
 * Put back a snapshot made by snapshot(). Unknown keys are ignored.
 * @param {Record<string, unknown> | null | undefined} saved The snapshot, or nothing.
 * @returns {void}
 */
export function applySnapshot(saved) {
  if (!isPlain(saved)) return;
  for (const key of [...PERSISTED, 'query', 'selectedId', 'sheet']) {
    /** @type {unknown} */
    const value = cleaned(key, /** @type {Record<string, unknown>} */ (saved)[savedName(key) === 'lookPick' ? 'lookPick' : key]);
    if (value !== undefined) stateByKey[key] = value;
  }
  fitCache.clear();
}

/**
 * Fetch a JSON file that belongs to the app.
 * @param {string} path Relative path, for example "data/osm-venues.json".
 * @param {unknown} fallback Value returned when the file is missing or broken.
 * @returns {Promise<unknown>} The parsed content or the fallback.
 */
async function getJson(path, fallback) {
  try {
    /** @type {Response} */
    const response = await fetch(path);
    if (!response.ok) return fallback;
    return await response.json();
  } catch (error) {
    return fallback;
  }
}

/**
 * Keep the records of a list from a data file that are objects; anything else in the file is left out.
 * @param {unknown} value The list as read from the file (it may be missing or not a list).
 * @returns {Array<Record<string, unknown>>} The records, possibly none.
 */
function records(value) {
  return Array.isArray(value) ? value.filter(isPlain) : [];
}

/**
 * Keep the text entries of a list.
 * @param {unknown} value Any value; anything but an array gives an empty list.
 * @returns {string[]} A new list of the strings in it, in their order.
 */
function textList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}

/**
 * Name the point distances are measured from, in the words of the interface: the user's position once the page has
 * it, else the centre of Paris with a word that says it is not where the user is.
 * @returns {string} For example "你的位置" or "巴黎市中心（不是你的位置）".
 */
export function homeLabel() {
  return data.here.real ? t('here.mine') : t('here.centre');
}

/**
 * Tell whether distances are measured from the device's position (the user let the page read it).
 * @returns {boolean} True with a real position, false while the centre of Paris stands in.
 */
export function hereIsReal() {
  return data.here.real;
}

/**
 * Measure from the device's position from now on, or from the centre of Paris again (null), and tell the screens
 * (state key here). The position is kept for this page only, never saved on the device or sent anywhere.
 * @param {{lon: number, lat: number} | null} position The position as the browser gave it, or null.
 * @returns {boolean} True when the point changed.
 */
export function setHere(position) {
  /** @type {boolean} */
  const ok = Boolean(position) && Number.isFinite(Number(position && position.lon)) && Number.isFinite(Number(position && position.lat));
  /** @type {Here} */
  const next = ok && position ? { lon: Number(position.lon), lat: Number(position.lat), real: true } : { lon: PARIS_CENTRE.lon, lat: PARIS_CENTRE.lat, real: false };
  if (next.lon === data.here.lon && next.lat === data.here.lat && next.real === data.here.real) return false;
  data.here = next;
  /* not through set(): the position is never saved */
  state.here += 1;
  /** @type {Set<string>} */
  const keys = new Set(['here']);
  for (const listener of [...listeners]) listener(keys);
  return true;
}

/**
 * Load the venues, index them and restore saved state. Every part of the files may be missing or broken: what is
 * unusable is left out, and the saved state is restored in any case.
 * @returns {Promise<void>} Resolves when data and state are ready.
 */
export async function loadData() {
  try {
    data.meta = { osm: null };
    data.newPlaces = [];
    menuCounts.clear();
    await loadOsm();
  } finally {
    restore();
    fitCache.clear();
    startWalkNet();
    startPlaces();
  }
}

/**
 * Tidy the address of a real venue for display: OpenStreetMap's list separator ";" ("35;39bis Rue de l'Église")
 * becomes "、", and an address that is only house numbers (no street; for example "35") is dropped, so the page
 * names the commune instead of a bare number.
 * @param {string} addr The addr field of osm-venues.json (house number and street).
 * @returns {string} The address to show, or '' when it says nothing.
 */
export function streetOf(addr) {
  /** @type {string} */
  const tidy = addr.split(';').map((part) => part.trim()).filter(Boolean).join(listSep());
  return /\p{L}{2}/u.test(tidy) ? tidy : '';
}

/**
 * Read one text tag of a record of osm-venues.json.
 * @param {Record<string, unknown>} record The record.
 * @param {string} key The field name.
 * @returns {string} The trimmed text, or an empty string when the field is missing or not text.
 */
function tagOf(record, key) {
  /** @type {unknown} */
  const value = record[key];
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Make a real venue out of one record of data/osm-venues.json, or drop it. The venue is a fresh object built from the
 * OpenStreetMap fields only (the record is never spread into it), so no rating, menu, photo, booking mode or any other
 * invented fact can reach a real place, whatever the file holds. A real venue needs an OSM id (n, w or r and digits),
 * a name and finite coordinates.
 * @param {Record<string, unknown>} value One record of the venues list of osm-venues.json.
 * @returns {Venue | null} The venue, or null when the record cannot be used.
 */
export function cleanOsmVenue(value) {
  /** @type {string} */
  const id = tagOf(value, 'id');
  /** @type {string} */
  const name = tagOf(value, 'name');
  if (!/^[nwr]\d+$/.test(id) || !name || !Number.isFinite(value.lon) || !Number.isFinite(value.lat)) return null;
  /** @type {string} */
  const given = tagOf(value, 'kind');
  /** @type {'vegan' | 'vegetarian' | 'options'} */
  const kind = given === 'vegan' || given === 'vegetarian' ? given : 'options';
  /* only the cuisine words the fetcher could put in Chinese; the others stay in the raw tag (osm.cuisine) */
  /** @type {string[]} */
  const cuisineZh = textList(value.cuisineZh).map((word) => word.trim()).filter((word) => /[\u4e00-\u9fff]/.test(word));
  /** @type {string} */
  const hoursRaw = tagOf(value, 'hours');
  /* the department, only one of the four the file covers; a file from before Greater Paris has none (Paris then) */
  /** @type {string} */
  const dep = Object.prototype.hasOwnProperty.call(DEPARTMENTS, tagOf(value, 'dep')) ? tagOf(value, 'dep') : '';
  /** @type {OsmFacts} */
  const osm = {
    url: /^https:\/\/www\.openstreetmap\.org\/(node|way|relation)\/\d+$/.test(tagOf(value, 'osm')) ? tagOf(value, 'osm') : '',
    vegan: tagOf(value, 'vegan'),
    veg: tagOf(value, 'veg'),
    glutenFree: tagOf(value, 'glutenFree'),
    lactoseFree: tagOf(value, 'lactoseFree'),
    jain: tagOf(value, 'jain'),
    reservation: tagOf(value, 'reservation'),
    wheelchair: tagOf(value, 'wheelchair'),
    takeaway: tagOf(value, 'takeaway'),
    outdoor: tagOf(value, 'outdoor_seating'),
    delivery: tagOf(value, 'delivery'),
    cuisine: tagOf(value, 'cuisine'),
    website: /^https?:\/\/[^\s"'<>]+$/i.test(tagOf(value, 'website')) ? tagOf(value, 'website') : '',
    phone: /^[+\d][\d\s().-]{5,}$/.test(tagOf(value, 'phone')) ? tagOf(value, 'phone') : '',
    checked: /^\d{4}-\d\d-\d\d/.test(tagOf(value, 'checked')) ? tagOf(value, 'checked').slice(0, 10) : '',
    edited: /^\d{4}-\d\d-\d\d/.test(tagOf(value, 'edited')) ? tagOf(value, 'edited').slice(0, 10) : '',
    hoursRaw,
    dietOther: kind === 'options' ? '' : textList(value.dietOther).map((tag) => tag.trim()).filter((tag) => /^diet:[\w:-]+=[^\s<>"]{1,40}$/.test(tag)).join(' · '),
    lifecycle: textList(value.lifecycle).map((tag) => tag.trim()).filter((tag) => /^(disused|was|abandoned|closed|demolished|removed):[\w:-]+=[^<>"]{1,60}$/.test(tag)).join(' · '),
  };
  /** @type {Record<string, unknown>} */
  const venue = {
    id,
    name,
    kind,
    cat: tagOf(value, 'cat') || 'restaurant',
    cuisine: cuisineZh.length ? cuisineZh.join(listSep()) : tagOf(value, 'cuisine').split(';').map((word) => word.trim()).filter(Boolean).join(listSep()),
    cuisineZh,
    arr: Number.isInteger(value.arr) && Number(value.arr) >= 1 && Number(value.arr) <= 20 && (!dep || dep === '75') ? Number(value.arr) : 0,
    dep,
    commune: dep && dep !== '75' ? tagOf(value, 'commune').slice(0, 60) : dep ? 'Paris' : '',
    street: streetOf(tagOf(value, 'addr')),
    postcode: tagOf(value, 'postcode'),
    lon: Number(value.lon),
    lat: Number(value.lat),
    source: 'osm',
    osm,
    parsed: parseHours(hoursRaw),
  };
  if (kind === 'options') venue.level = tagOf(value, 'level') === 'limited' ? 'limited' : 'yes';
  return /** @type {Venue} */ (/** @type {unknown} */ (venue));
}

/**
 * Give the address of the server from <meta name="veggie-api" content="...">: "https://api.example" for another
 * origin, "/" for the app's own origin. Without the tag, or with it empty, there is no server (a static copy of the
 * app) and null is returned, so no request is made.
 * @returns {string | null} The address without a trailing slash ('' for the same origin), or null for no server.
 */
export function apiBase() {
  /** @type {Element | null} */
  const tag = typeof document !== 'undefined' && document.querySelector ? document.querySelector('meta[name="veggie-api"]') : null;
  /** @type {string} */
  const content = String((tag && tag.getAttribute('content')) || '').trim();
  return content ? content.replace(/\/+$/, '') : null;
}

/**
 * Read the venue list: the server's daily list (GET /api/venues) when it answers within VENUES_API_TIMEOUT_MS with
 * venues and an update time, else the bundled file data/osm-venues.json.
 * @returns {Promise<unknown>} The decoded list, shaped like data/osm-venues.json ({meta, venues}).
 */
async function readVenueList() {
  /** @type {string | null} */
  const base = apiBase();
  if (base === null) return getJson(OSM_FILE, {});
  /** @type {AbortController} */
  const controller = new AbortController();
  /** @type {ReturnType<typeof setTimeout>} */
  const timer = setTimeout(() => controller.abort(), VENUES_API_TIMEOUT_MS);
  try {
    /** @type {Response} */
    const response = await fetch(`${base}${VENUES_API}`, { signal: controller.signal });
    /** @type {unknown} */
    const value = response.ok ? await response.json() : null;
    /** @type {Record<string, unknown>} */
    const file = isPlain(value) ? /** @type {Record<string, unknown>} */ (value) : {};
    if (isPlain(file.meta) && typeof (/** @type {Record<string, unknown>} */ (file.meta)).updatedAt === 'string' && Array.isArray(file.venues) && file.venues.length) return file;
  } catch (error) {
    /* no server, a slow one or a page instead of JSON: the bundled file below */
  } finally {
    clearTimeout(timer);
  }
  return getJson(OSM_FILE, {});
}

/**
 * Load the venues (the server's daily list, else data/osm-venues.json), the menu counts, the facts of the venues' own
 * websites (the server's, else data/site-facts.json) and the new places of Overture.
 * @returns {Promise<void>} Resolves when the venues are in data.
 */
async function loadOsm() {
  /** @type {Promise<Venue[]>} */
  const newPlaces = readNewPlaces();
  /** @type {string | null} */
  const base = apiBase();
  /* the owners' corrections a moderator approved, only from a server, asked at the same time as the list */
  /** @type {Promise<Map<string, import('./overrides.js').OwnerFacts>>} */
  const corrections = base === null ? Promise.resolve(new Map()) : readOverrides(base);
  /** @type {[unknown, unknown, unknown]} */
  const [osmFile, countsFile, siteFile] = await Promise.all([readVenueList(), getJson(MENU_COUNTS_FILE, null), readSiteFacts(base, getJson)]);
  /** @type {Record<string, unknown>} */
  const file = isPlain(osmFile) ? /** @type {Record<string, unknown>} */ (osmFile) : {};
  /** @type {Record<string, unknown>} */
  const head = isPlain(file.meta) ? /** @type {Record<string, unknown>} */ (file.meta) : {};
  /** @type {string} */
  const updated = typeof head.updatedAt === 'string' ? head.updatedAt : '';
  data.meta.osm = {
    /* the date the freshness lines show: the OSM base time, else the server's update time */
    base: typeof head.osmBase === 'string' && head.osmBase ? head.osmBase : updated,
    fetched: typeof head.fetched === 'string' ? head.fetched : updated,
    updated,
    attribution: typeof head.attribution === 'string' ? head.attribution : '© OpenStreetMap contributors',
  };
  /** @type {Set<string>} */
  const ids = new Set();
  data.venues = [];
  for (const record of records(file.venues)) {
    /** @type {Venue | null} */
    const venue = cleanOsmVenue(record);
    if (!venue || ids.has(venue.id)) continue;
    ids.add(venue.id);
    data.venues.push(venue);
  }
  applyOverrides(data.venues, await corrections);
  data.venueById = new Map(data.venues.map((venue) => [venue.id, venue]));
  /* the venues' own websites: hours and phone where OpenStreetMap has none, and dated notices (js/site-facts.js) */
  applySiteFacts(data.venues, cleanSiteFacts(siteFile));
  for (const [id, count] of cleanMenuCounts(countsFile)) menuCounts.set(id, count);
  data.newPlaces = await newPlaces;
  for (const venue of data.newPlaces) data.venueById.set(venue.id, venue);
}

/**
 * Tell whether a text has the shape of a venue id: an OpenStreetMap id (n, w or r and digits) or a new place of
 * Overture ("ovt:" and its Overture id).
 * @param {string} id A venue id, for example from the address.
 * @returns {boolean} True for either shape.
 */
export function isVenueId(id) {
  return /^[nwr]\d+$/.test(String(id)) || /^ovt:[\w-]+$/.test(String(id));
}

/**
 * A fixed moment that replaces the device clock, set by the checks in dev/; null in the app.
 * @type {Date | null}
 */
let fixedNow = null;
/**
 * The last reading of the Paris clock, kept for the minute it was read in (results() asks for it once per venue).
 * @type {{minute: number, value: ParisNow} | null}
 */
let parisRead = null;
/**
 * The formatter that reads the device time in Paris; made when first needed.
 * @type {Intl.DateTimeFormat | null}
 */
let parisFormat = null;

/**
 * Replace the device clock, or go back to it. For the checks in dev/ only.
 * @param {Date | null} at The moment to use, or null for the device clock.
 * @returns {void}
 */
export function setRealClock(at) {
  fixedNow = at;
  parisRead = null;
  fitCache.clear();
}

/**
 * Read the time in Paris now (the device clock, in the Europe/Paris time zone). Venues open and close by it, so that
 * a place is never shown open or closed at a made-up time.
 * @returns {ParisNow} day: 0 = Monday; minutes after midnight; label such as "周四 21:13"; the date in Paris.
 */
export function nowParis() {
  /** @type {Date} */
  const at = fixedNow || new Date();
  /** @type {number} */
  const minute = Math.floor(at.getTime() / 60000);
  if (parisRead && parisRead.minute === minute) return parisRead.value;
  /** @type {number} */
  let day = 0;
  /** @type {number} */
  let minutes = 0;
  /** @type {import('./holidays.js').CalendarDate} */
  let date = { year: 1970, month: 1, day: 1 };
  try {
    if (!parisFormat) parisFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', weekday: 'short', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    /** @type {Record<string, string>} */
    const parts = {};
    for (const part of parisFormat.formatToParts(at)) parts[part.type] = part.value;
    day = Math.max(0, ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.weekday));
    minutes = (Number(parts.hour) % 24) * 60 + Number(parts.minute);
    date = { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day) };
  } catch (error) {
    /* no time zone data on this device: Paris winter time (UTC+1) is the closest plain guess */
    /** @type {Date} */
    const shifted = new Date(at.getTime() + 3600000);
    day = (shifted.getUTCDay() + 6) % 7;
    minutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
    date = { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
  }
  /** @type {ParisNow} */
  const value = { day, minutes, label: `${weekdayName(day)} ${clockOf(minutes)}`, date };
  parisRead = { minute, value };
  return value;
}

/**
 * Describe the clock the open states are worked out with, for the lines that say so.
 * @returns {string} For example "现在的巴黎时间 周四 21:13".
 */
export function clockNote() {
  return t('clock.paris', { time: nowParis().label });
}

/**
 * Write a closing time of a real venue; the end of the day reads 24:00, not 00:00.
 * @param {number} minutes Minutes after midnight, possibly past 1440 for a span that runs into the next day.
 * @returns {string} For example "22:30", "24:00" or "次日 02:00".
 */
function endClock(minutes) {
  if (minutes === 1440) return '24:00';
  return minutes > 1440 ? t('open.nextDay', { time: clockOf(minutes) }) : clockOf(minutes);
}

/**
 * Read the opening hours of a real venue at the Paris time now.
 * @param {Venue} venue A real venue.
 * @returns {{at: HoursState | null, now: ParisNow}} The state (null when the
 *   hours are missing or could not be read) and the moment it was read for.
 */
function realHoursNow(venue) {
  /** @type {ParisNow} */
  const now = nowParis();
  /** @type {Hours | undefined} */
  const hours = venue.parsed;
  return { at: hours && hours.ok ? hoursAt(hours, now.day, now.minutes, now.date) : null, now };
}

/**
 * Tell whether a real venue is open now in Paris and say so in words. Hours that are missing or could not be read
 * never count as open. On a public holiday the hours say nothing about, the usual hours of that weekday are used (so
 * the venue stays in the open-now filter, as the owner chose) with the note "元旦可能不同" (holiday: true).
 * @param {Venue} venue A real venue.
 * @returns {OpenState} For example {open: true, label: '营业至 22:30'}, {open: false, label: '明天 12:00 开门'} or
 *   {open: false, unknown: true, label: '营业时间只有文字说明'} (or '营业时间没有记录').
 */
function realOpenState(venue) {
  /** @type {{at: HoursState | null, now: ParisNow}} */
  const read = realHoursNow(venue);
  /** @type {HoursState | null} */
  const at = read.at;
  if (!at) return { open: false, unknown: true, label: venue.osm && venue.osm.hoursRaw ? t('open.textOnly') : t('open.noHours') };
  /** @type {boolean} */
  const maybe = Boolean(at.holiday && !at.special);
  /** @type {string} */
  const note = at.special ? dayNote({ spans: [], holiday: at.holiday, special: true })
    : maybe ? t('open.holidayMaybe', { name: t(`holiday.${at.holiday}`) }) : '';
  /** @type {{note?: string, holiday?: boolean}} */
  const extra = note ? (maybe ? { note, holiday: true } : { note }) : {};
  if (at.open) return { open: true, label: at.until === null ? t('open.allDay') : t('open.until', { time: endClock(at.until) }), ...extra };
  if (!at.next) return { open: false, label: t('open.never'), ...extra };
  /** @type {string} */
  const time = clockOf(at.next.at);
  if (at.next.ahead === 0) return { open: false, label: t('open.opensAt', { time }), ...extra };
  if (at.next.ahead === 1) return { open: false, label: t('open.opensTomorrow', { time }), ...extra };
  if (at.next.ahead < 7) return { open: false, label: t('open.opensDay', { day: weekdayName(at.next.day), time }), ...extra };
  /** @type {import('./holidays.js').CalendarDate} */
  const on = addDays(read.now.date, at.next.ahead);
  return { open: false, label: t('open.opensDate', { date: formatCalendar(on), time }), ...extra };
}

/**
 * Tell whether a venue is open at the Paris time now and say so in words.
 * @param {Venue} venue The venue to check.
 * @returns {OpenState} Open flag and a label such as "营业至 22:30" or "已打烊"; unknown is true when the hours are
 *   missing or could not be read.
 */
export function openState(venue) {
  return realOpenState(venue);
}

/**
 * Count the minutes until a venue closes, when it is open now (Paris time) and closes within the hour.
 * @param {Venue} venue The venue.
 * @returns {number} Minutes left, from 1 to 59; 0 when the venue is closed or stays open for an hour or more.
 */
export function minutesLeft(venue) {
  /** @type {{at: HoursState | null, now: ParisNow}} */
  const read = realHoursNow(venue);
  if (!read.at || !read.at.open || read.at.until === null) return 0;
  /** @type {number} */
  const left = read.at.until - read.now.minutes;
  return left > 0 && left < SOON_MINUTES ? left : 0;
}

/**
 * Measure the walk from data.here (the user's position, or the centre of Paris while there is none) to a venue: along
 * the streets once the street network has loaded and both places lie on it (js/walk-route.js), else the straight line
 * with a detour allowance.
 * @param {Venue} venue The venue to measure to.
 * @returns {Distance} Metres, estimated walking minutes, a compass word such as "东北" and whether it is a street walk.
 */
export function distanceOf(venue) {
  /** @type {{lon: number, lat: number}} */
  const from = data.here;
  /** @type {number} */
  const rad = Math.PI / 180;
  /** @type {number} */
  const x = (venue.lon - from.lon) * rad * Math.cos(from.lat * rad) * 6371008.8;
  /** @type {number} */
  const y = (venue.lat - from.lat) * rad * 6371008.8;
  /** @type {number} */
  const meters = Math.hypot(x, y);
  /** @type {number} */
  const angle = (Math.atan2(x, y) / rad + 360) % 360;
  /** @type {string} */
  const direction = t(`dir.${Math.round(angle / 45) % 8}`);
  /** @type {number} */
  const street = streetMetres(from, venue);
  if (Number.isFinite(street)) return { meters: street, minutes: Math.max(1, Math.round(street / WALK_SPEED)), direction, street: true };
  return { meters, minutes: Math.max(1, Math.round((meters * 1.3) / WALK_SPEED)), direction, street: false };
}

/**
 * Say how a distance was worked out, for the small print next to it.
 * @param {Distance | null | undefined} distance A distance from distanceOf().
 * @returns {string} "沿街道估算" for a walk along the streets, else "直线估算".
 */
export function wayWord(distance) {
  return distance && distance.street ? t('way.byStreet') : t('way.byLine');
}

/**
 * Give the walking route along the streets from the user's position to a venue, for the map.
 * @param {Venue} venue The venue.
 * @returns {{coords: Array<[number, number]>, meters: number, minutes: number} | null} The route, or null without a
 *   real position (no route is drawn from the centre of Paris), before the street network has loaded or when the
 *   venue is off it (outside Paris, for now).
 */
export function routeTo(venue) {
  return data.here.real ? walkRoute(data.here, venue) : null;
}

/**
 * Load the street network for walking routes, after the data: every distance is then worked out again along the
 * streets, and the state key walkNet turns true so the screens redraw.
 * @returns {void}
 */
function startWalkNet() {
  loadWalkNet((path) => getJson(path, null)).then((ready) => {
    if (!ready || state.walkNet) return;
    /* not through set(): the flag is not saved, and a save now could write over a newer one */
    state.walkNet = true;
    /** @type {Set<string>} */
    const keys = new Set(['walkNet']);
    for (const listener of [...listeners]) listener(keys);
  });
}

/**
 * Format a distance for display.
 * @param {number} meters Distance in metres.
 * @returns {string} For example "450 米" or "1.2 公里".
 */
export function formatMeters(meters) {
  return formatDistance(meters);
}

/**
 * Beyond this walk (minutes) the list and the venue page give the distance instead of the walking time:
 * "步行 116 分钟" says less than "8.9 公里".
 * @type {number}
 */
export const FAR_WALK = 40;

/**
 * Give the way to a venue as a fact for large type, by the same rule as the list: the walking time up to FAR_WALK
 * minutes, the distance beyond it. Both are straight-line estimates (see distanceOf). Without the user's position the
 * label says the time is from the centre of Paris (离市中心), never 步行 from where the user is.
 * @param {Distance} distance The distance to the venue, from distanceOf().
 * @returns {{label: string, value: string, unit: string}} For example {label: '步行', value: '4', unit: '分钟'} or
 *   {label: '距离', value: '8.9', unit: '公里'} (label '离市中心' without a position); value and unit are empty when
 *   the distance is unknown.
 */
export function walkFact(distance) {
  /** @type {number} */
  const meters = Number(distance && distance.meters);
  /** @type {number} */
  const minutes = Number(distance && distance.minutes);
  /** @type {string} */
  const label = data.here.real ? t('way.label.walk') : t('way.label.centre');
  if (!Number.isFinite(meters) || !Number.isFinite(minutes) || meters < 0) return { label, value: '', unit: '' };
  if (minutes <= FAR_WALK) return { label, value: String(Math.max(1, Math.round(minutes))), unit: t('fmt.unit.min') };
  /** @type {{value: string, unit: string}} */
  const parts = distanceParts(meters);
  return { label: t('way.label.far'), value: parts.value, unit: parts.unit };
}

/**
 * Give the small line under the walk fact, without repeating what the fact already says: for a walking time, the
 * direction and the distance; for a far venue, whose fact already is the distance, only the direction. Both end
 * with "直线估算", since the numbers are straight-line estimates.
 * @param {Distance} distance The distance to the venue, from distanceOf().
 * @returns {string[]} The pieces of the line, kept whole when it wraps, for example ['西 600 米', '直线估算'],
 *   ['600 m,', 'direction ouest', 'estimé par les rues'] or ['东南方向', '直线估算']; empty when the distance is unknown.
 */
export function walkNote(distance) {
  /** @type {{label: string, value: string, unit: string}} */
  const fact = walkFact(distance);
  if (!fact.value) return [];
  /** @type {string} */
  const direction = String((distance && distance.direction) || '');
  if (Number(distance.minutes) > FAR_WALK) return [direction ? t('way.heading', { direction }) : t('way.far'), wayWord(distance)];
  /** @type {string} */
  const meters = formatMeters(Number(distance.meters));
  if (!direction) return [meters, wayWord(distance)];
  /* French and English words are longer: the distance and the heading are two pieces, so the line can wrap between them */
  if (currentLang() !== 'zh') return [`${meters}${t('fmt.sep').trimEnd()}`, t('way.heading', { direction }), wayWord(distance)];
  return [t('way.dirDistance', { direction, distance: meters }), wayWord(distance)];
}

/**
 * Read the calendar date at the start of an ISO date or date-time, without converting time zones.
 * @param {string | undefined} iso Text that starts with "YYYY-MM-DD".
 * @returns {{year: number, month: number, day: number, weekday: number} | null} The parts (weekday 0 for Sunday), or null.
 */
function calendarOf(iso) {
  /** @type {RegExpMatchArray | null} */
  const parts = String(iso || '').match(/^(\d{4})-(\d\d)-(\d\d)/);
  if (!parts) return null;
  /** @type {Date} */
  const date = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])));
  return { year: Number(parts[1]), month: Number(parts[2]), day: Number(parts[3]), weekday: date.getUTCDay() };
}

/**
 * Write a past date in full, the same way on every screen (信息核对于).
 * @param {string | undefined} iso A date such as "2026-12-02"; a time part is ignored.
 * @returns {string} For example "2026 年 12 月 2 日"; the text itself when it is not a date.
 */
export function formatDate(iso) {
  /** @type {{year: number, month: number, day: number, weekday: number} | null} */
  const when = calendarOf(iso);
  return when ? formatCalendar({ year: when.year, month: when.month, day: when.day }, { year: true }) : String(iso || '');
}

/**
 * Tell whether a venue is closed for the rest of the day: not open now and no opening later today in Paris. Hours that
 * are missing or unreadable never count as closed.
 * @param {Venue} venue The venue.
 * @returns {boolean} True for "今天已打烊" and "今天休息".
 */
export function closedForToday(venue) {
  /** @type {{at: HoursState | null, now: ParisNow}} */
  const read = realHoursNow(venue);
  if (!read.at || read.at.open || (read.at.holiday && !read.at.special)) return false;
  return !(read.at.next && read.at.next.ahead === 0);
}

/**
 * Read data/menu-counts.json: {header: {date, method, source}, venues: {<venue id>: MenuCount}}. Only entries of
 * venue ids (isVenueId) with whole, non-negative counts that add up (vegan + veg at most dishes) are kept; url
 * only when it is an http(s) address, d only as a YYYY-MM-DD day. Nothing is guessed: a venue that is not in the file
 * has no count.
 * @param {unknown} file The parsed file, or anything else (a missing file gives null).
 * @returns {Map<string, MenuCount>} The usable counts by venue id; empty when the file is missing or broken.
 */
export function cleanMenuCounts(file) {
  /** @type {Map<string, MenuCount>} */
  const counts = new Map();
  if (!isPlain(file)) return counts;
  /** @type {unknown} */
  const venues = /** @type {Record<string, unknown>} */ (file).venues;
  if (!isPlain(venues)) return counts;
  for (const [id, value] of Object.entries(/** @type {Record<string, unknown>} */ (venues))) {
    if (!isVenueId(id) || !isPlain(value)) continue;
    /** @type {Record<string, unknown>} */
    const entry = /** @type {Record<string, unknown>} */ (value);
    /** @type {number[]} */
    const [dishes, veg, vegan] = [entry.dishes, entry.veg, entry.vegan].map((part) => (Number.isInteger(part) && Number(part) >= 0 ? Number(part) : -1));
    if (dishes < 0 || veg < 0 || vegan < 0 || veg + vegan > dishes) continue;
    /** @type {string} */
    const url = typeof entry.url === 'string' && /^https?:\/\/[^\s<>"]+$/.test(entry.url) ? entry.url : '';
    /** @type {string} */
    const d = typeof entry.d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(entry.d) ? entry.d : '';
    counts.set(id, { dishes, veg, vegan, url, d });
  }
  return counts;
}

/**
 * Give the menu count of a real venue, as read from data/menu-counts.json.
 * @param {Venue} venue The venue.
 * @returns {MenuCount | null} Its counts, or null when the file has none for it.
 */
export function menuCountOf(venue) {
  return (venue && menuCounts.get(venue.id)) || null;
}

/**
 * Tell how many venues have a menu count loaded.
 * @returns {number} The number of venues of data/menu-counts.json in use; 0 without the file.
 */
export function menuCountSize() {
  return menuCounts.size;
}

/**
 * Say how many dishes the user can eat at a venue: the one source of truth for the pins, the list and the venue page.
 * A venue with a menu count (data/menu-counts.json): the dishes the menu labels vegan for a 纯素 profile, vegan or
 * vegetarian for every other base (蛋奶素, 奶素, 蛋素), by the menu's labels only. Anything else is unknown: no number
 * is made up.
 * @param {Venue} venue The venue.
 * @param {Profile} [profile] The profile; the current one by default.
 * @returns {EatCount | null} The count, or null when it is not known.
 */
export function eatCount(venue, profile = state.profile) {
  /** @type {MenuCount | null} */
  const menu = venue ? menuCountOf(venue) : null;
  if (!menu) return null;
  return { n: profile.base === 'vegan' ? menu.vegan : menu.vegan + menu.veg, total: menu.dishes, url: menu.url, d: menu.d, vegan: profile.base === 'vegan' };
}

/**
 * Write a count for the inside of a pin: up to two digits as they are, more as "99+".
 * @param {number} n The count.
 * @returns {string} For example "7", "42" or "99+".
 */
export function pinNumber(n) {
  return n > 99 ? '99+' : String(Math.max(0, Math.floor(n)));
}

/**
 * Say a count in words, for the list, the venue page and the spoken label of a pin.
 * @param {EatCount} count The count (eatCount()).
 * @param {string | {cat?: string} | null} [word] The measure word as text, or the venue whose items are counted
 *   (itemWord() then gives the word in the form that fits the count: 道 or 样, "plat" or "plats"); dishes by default.
 * @returns {string} For example "菜单标素 12 道" ("菜单标纯素 12 道" for a 纯素 profile; "Au menu : 12 plats végé" in
 *   French); for 0 "菜单上没有标素的菜". It says what the menu labels, never that the user can eat it: 五辛, eggs and
 *   the rest of a profile are not on the labels.
 */
export function eatWords(count, word) {
  if (count.n <= 0) return t('eat.none.menu');
  /** @type {string} */
  const measure = typeof word === 'string' ? word : itemWord(word || null, count.n);
  return t(count.vegan ? 'eat.countMenuVegan' : 'eat.countMenu', { n: count.n, word: measure });
}

/**
 * Name what a vegetarian place leaves unknown for a base diet: eggs and dairy for 纯素, eggs for 奶素, dairy for 蛋素.
 * @param {string} base The base diet of the profile.
 * @returns {string} For example "蛋奶", "œufs et lait" or "eggs and dairy".
 */
export function unknownOfBase(base) {
  if (base === 'flex') return t('fit.unknown.ovo');
  return t(base === 'vegan' ? 'fit.unknown.vegan' : base === 'lacto' ? 'fit.unknown.lacto' : 'fit.unknown.ovo');
}

/**
 * Decide how a real venue fits a dietary profile, from its OpenStreetMap diet tags alone: OpenStreetMap has no menus,
 * so no dish is counted and nothing is upgraded on a guess. Levels: fits (a vegan place for any profile, a vegetarian
 * place for 蛋奶素), check (a vegetarian place for 纯素, 奶素 or 蛋素: eggs or dairy are not known), ask (a place
 * with vegetarian options; for 纯素 split by whether diet:vegan lists vegan options), no (only an explicit
 * diet:vegan=no for 纯素). A vegetarian place is not hidden from a vegan: its tag says nothing against vegan dishes.
 * The notes name every other thing the profile avoids: 五辛 is never tagged in OpenStreetMap (always "未知"), gluten
 * uses diet:gluten_free when present, the rest are unknown.
 * The rule for meat-centred places (meatCentred): for every base but 有素就行 (纯素, 奶素, 蛋奶素, 蛋素), a place with
 * only vegetarian options whose main cuisine is meat or fish (burger, chicken, kebab, steak house...) is level no: its
 * tags only say a meatless dish exists, and such kitchens usually share the fryer, the grill and the stock. It is not
 * counted as 适合 and is left out of the list while 只看适合我的 is on. A tag that says it has vegan dishes
 * (diet:vegan=yes or only) or is vegetarian only keeps it in. 有素就行 keeps every place with options.
 * @param {Venue} venue A real venue.
 * @param {Profile} [profile] The profile; the current one by default.
 * @returns {DietFit} The level, the line for the venue page, the short words for the list and the pins, the notes,
 *   and whether the venue lists vegan options.
 */
export function dietFit(venue, profile = state.profile) {
  if (isPending(venue)) return pendingFit(venue, profile);
  if (profile.base !== 'flex' && meatCentred(venue)) {
    return { level: 'no', label: t('fit.meat.label'), short: t('fit.meat.short'), notes: fitNotes(venue.osm || {}, profile), veganListed: false };
  }
  /** @type {boolean} */
  const current = profile === state.profile;
  /** @type {DietFit | undefined} */
  const cached = current ? fitCache.get(venue.id) : undefined;
  if (cached) return cached;
  /** @type {OsmFacts | Record<string, string>} */
  const facts = venue.osm || {};
  /** @type {string} */
  const vegan = String(facts.vegan || '');
  /** @type {boolean} */
  const veganListed = vegan === 'yes' || vegan === 'limited' || vegan === 'only';
  /** @type {string} */
  const base = profile.base;
  /** @type {DietFit} */
  let fit = { level: 'ask', label: t('kind.options'), short: t('kind.options'), notes: [], veganListed };
  if (facts.dietOther && venue.kind !== 'options') {
    /* the diet tags contradict each other (vegan only and pescetarian only, say): nothing is settled, so ask */
    fit = { level: 'check', label: t('fit.conflict.label'), short: t('fit.conflict.short'), notes: [], veganListed };
  } else if (venue.kind === 'vegan') {
    fit = { level: 'fits', label: t('fit.vegan.label'), short: t('kind.vegan'), notes: [], veganListed: true };
  } else if (base === 'vegan' && vegan === 'no') {
    fit = { level: 'no', label: t('fit.noVegan.label'), short: t('fit.noVegan.short'), notes: [], veganListed: false };
  } else if (venue.kind === 'vegetarian') {
    if (base === 'ovo-lacto' || base === 'flex') fit = { level: 'fits', label: t('fit.veg.label'), short: t('kind.vegetarian'), notes: [], veganListed };
    else if (base === 'vegan' && veganListed) fit = { level: 'ask', label: vegan === 'limited' ? t('fit.vegVeganLimited.label') : t('fit.vegVegan.label'), short: vegan === 'limited' ? t('fit.veganLimited.short') : t('fit.veganOptions.short'), notes: [], veganListed };
    else {
      /** @type {string} */
      const unknown = unknownOfBase(base);
      fit = { level: 'check', label: t('fit.vegAsk.label', { unknown }), short: t('fit.vegAsk.short', { unknown }), notes: [], veganListed };
    }
  } else if (base === 'vegan') {
    fit = veganListed
      ? { level: 'ask', label: vegan === 'limited' ? t('fit.veganOptionsLimited.label') : t('fit.veganOptions.short'), short: vegan === 'limited' ? t('fit.veganLimited.short') : t('fit.veganOptions.short'), notes: [], veganListed }
      : { level: 'ask', label: t('fit.askVegan.label'), short: t('fit.askVegan.short'), notes: [], veganListed };
  } else if (venue.level === 'limited') {
    fit = { level: 'ask', label: t('kind.optionsLimited'), short: t('kind.limitedShort'), notes: [], veganListed };
  }
  fit.notes = fitNotes(facts, profile);
  if (current) fitCache.set(venue.id, fit);
  return fit;
}

/**
 * Tell whether a real venue is built around meat or fish and only offers vegetarian options: its kind is options,
 * its main (first) cuisine tag is in MEAT_CUISINES, and its tags do not say it has vegan dishes (diet:vegan yes or
 * only) or is vegetarian only. See dietFit for what follows from it.
 * @param {Venue} venue A real venue.
 * @returns {boolean} True for such a place.
 */
export function meatCentred(venue) {
  if (venue.kind !== 'options') return false;
  /** @type {OsmFacts | Record<string, string>} */
  const facts = venue.osm || {};
  if (facts.vegan === 'yes' || facts.vegan === 'only' || facts.veg === 'only') return false;
  /** @type {string} */
  const main = String(facts.cuisine || venue.cuisine || '').split(/[;,]/)[0].trim().toLowerCase();
  return MEAT_CUISINES.includes(main);
}

/**
 * Write the lines about what else a profile avoids, for a real venue: OpenStreetMap knows nothing about 五辛 and most
 * allergens, so they are said to be unknown; only diet:gluten_free and diet:jain are read.
 * @param {OsmFacts | Record<string, string>} facts The venue's OpenStreetMap facts.
 * @param {Profile} profile The profile.
 * @returns {string[]} One line per point, in a fixed order: 五辛, 麸质, then the rest in one line.
 */
function fitNotes(facts, profile) {
  /** @type {string[]} */
  const notes = [];
  /** @type {string[]} */
  const avoid = profile.avoid.filter((code) => !coveredByBase(profile.base, code));
  if (avoid.includes('allium')) {
    notes.push(t('fit.note.allium'));
    if (facts.jain === 'yes' || facts.jain === 'only') notes.push(t('fit.note.jain'));
  }
  if (avoid.includes('gluten')) {
    /** @type {string} */
    const gluten = String(facts.glutenFree || '');
    notes.push(gluten === 'yes' || gluten === 'only' ? t('fit.note.glutenYes') : gluten === 'limited' ? t('fit.note.glutenLimited') : gluten === 'no' ? t('fit.note.glutenNo') : t('fit.note.glutenUnknown'));
  }
  /** @type {string[]} */
  const rest = avoid.filter((code) => code !== 'allium' && code !== 'gluten').map(avoidLabel);
  if (rest.length) notes.push(t('fit.note.rest', { list: rest.join(listSep()) }));
  return notes;
}

/**
 * Tell whether 只看我能吃 keeps a venue in the list: unless its diet tags say it cannot fit (dietFit level no).
 * @param {Venue} venue The venue.
 * @param {Profile} [profile] The profile; the current one by default.
 * @returns {boolean} True when the venue stays with 只看我能吃 on.
 */
export function mineKeeps(venue, profile = state.profile) {
  return dietFit(venue, profile).level !== 'no';
}

/**
 * Tell whether a real venue passes the switches of the filters that only real venues have (OpenStreetMap tags, and
 * 只看巴黎市内).
 * @param {Venue} venue A real venue.
 * @param {Filters} filters The filters.
 * @returns {boolean} True when the venue passes them.
 */
function passesTags(venue, filters) {
  /** @type {OsmFacts | Record<string, string>} */
  const facts = venue.osm || {};
  if (filters.takeaway && facts.takeaway !== 'yes' && facts.takeaway !== 'only') return false;
  if (filters.accessible && facts.wheelchair !== 'yes') return false;
  if (filters.reserves && !RESERVES.includes(String(facts.reservation || ''))) return false;
  if (filters.paris && !inParis(venue)) return false;
  return true;
}

/**
 * Give the text the search box looks through for a venue: name, cuisine (the words of the tag and the Chinese labels),
 * address, postcode and the place words of placeWords() (arrondissement "11区" in Paris, the commune outside it). Department words are matched apart
 * (departmentOfWord(), in passesFilters).
 * @param {Venue} venue The venue.
 * @returns {string} The folded text.
 */
function searchText(venue) {
  /** @type {string[]} */
  const parts = [venue.name, venue.cuisine, venue.osm ? venue.osm.cuisine.replace(/[;_]/g, ' ') : '', ...(venue.cuisineZh || []), venue.street, venue.postcode || ''];
  parts.push(...placeWords(venue));
  return fold(parts.join(' '));
}

/**
 * Lower-case a string and strip accents so searches ignore them.
 * @param {string} text Text to normalise.
 * @returns {string} The normalised text.
 */
export function fold(text) {
  return foldText(text);
}

/**
 * Tell whether a venue passes one word of the search box: a department word (departmentOfWord: "93", "93省",
 * "Seine-Saint-Denis", "塞纳-圣但尼") matches only the venue's department; an arrondissement word ("13e", "13区",
 * "75013") only the venue's arrondissement; a synonym (SYNONYMS: 素食, vegan, 麻辣烫, falafel...) the venue's kind or
 * cuisine, as a whole word; any other word is looked for in the venue's search text, and a word of FUZZY_MIN letters
 * or more may be one letter off a word of it.
 * @param {Venue} venue The venue.
 * @param {string} word One folded word of the query.
 * @param {string} hay The venue's search text (searchText).
 * @returns {boolean} True when the word matches.
 */
function wordMatches(venue, word, hay) {
  /** @type {string | null} */
  const dep = departmentOfWord(word);
  if (dep !== null) return (venue.dep || '75') === dep;
  /** @type {number} */
  const arr = arrOfWord(word);
  if (arr) return inParis(venue) && Number(venue.arr) === arr;
  /** @type {import('./search-words.js').Synonym | null} */
  const synonym = synonymOf(word);
  if (synonym) return synonymMatches(synonym, { kind: venue.kind, cuisineTags: cuisineTags(venue) });
  return hay.includes(word) || (!exactAnywhere(word) && fuzzyHit(word, hay.split(/[^\p{L}\p{N}]+/u)));
}

/** Whether a folded word is found as it is in some venue's search text, per word, for the venue list it was worked out on. @type {{venues: Venue[] | null, words: Map<string, boolean>}} */
const exactWords = { venues: null, words: new Map() };

/**
 * Tell whether a word of the search is found as it is in the search text of at least one venue. The typo tolerance
 * only helps a word that finds nothing at all ("falafal"): "marne" is not widened to "maine".
 * @param {string} word One folded word.
 * @returns {boolean} True when some venue has it.
 */
function exactAnywhere(word) {
  if (exactWords.venues !== data.venues) {
    exactWords.venues = data.venues;
    exactWords.words = new Map();
  }
  /** @type {boolean | undefined} */
  const known = exactWords.words.get(word);
  if (known !== undefined) return known;
  /** @type {boolean} */
  const found = data.venues.some((venue) => searchText(venue).includes(word));
  exactWords.words.set(word, found);
  return found;
}

/**
 * Give the cuisine tags of a venue, lower case, as OpenStreetMap writes them ("chinese", "hot_pot").
 * @param {Venue} venue The venue.
 * @returns {string[]} The tags, possibly none.
 */
function cuisineTags(venue) {
  return String((venue.osm && venue.osm.cuisine) || venue.cuisine || '').toLowerCase().split(/[;,]/).map((tag) => tag.trim()).filter(Boolean);
}

/** The communes of the inner ring by folded name and postcode (placeIndexOf), once data/map/communes.json is read. @type {Map<string, import('./search-words.js').PlaceEntry>} */
let placeIndex = new Map();

/** The communes of the real venues outside Paris, folded name -> official name, built once per venue list (used until the communes file is read). @type {{venues: Venue[] | null, names: Map<string, string>}} */
const communeIndex = { venues: null, names: new Map() };

/**
 * Use the communes of a parsed data/map/communes.json for the search box (a commune's name or postcode moves the map
 * there and lists what is around).
 * @param {unknown} file The parsed file.
 * @returns {void}
 */
export function usePlaces(file) {
  placeIndex = placeIndexOf(file);
}

/**
 * Read data/map/communes.json for the search box, without holding up the start; a missing file leaves the communes of
 * the venues themselves.
 * @returns {void}
 */
function startPlaces() {
  getJson(AREA_FILES.communes, null).then((file) => usePlaces(file));
}

/**
 * Tell what place the whole search query names, if any: a department (departmentOfWord: "93", "Val-de-Marne",
 * "塞纳-圣但尼省"), an arrondissement of Paris ("13e", "13区", "13ème", "75013"), or a commune of the inner ring or
 * its postcode ("Thiais", "choisy-le-roi", "94320"). A commune is a place to go to, not a word to find: the list then
 * shows every place that passes the filters, nearest that commune first (around), and the map moves there.
 * @param {string} [query] Search text; the current one by default.
 * @returns {{dep: string | null, commune: string | null, arr: number, around: {lon: number, lat: number} | null} | null}
 *   The department code, the official commune name or the arrondissement, and for a commune the point to list around;
 *   null when the query is not a place.
 */
export function queryPlace(query = state.query) {
  /** @type {string} */
  const needle = fold(query).trim();
  if (!needle) return null;
  /** @type {string | null} */
  const dep = /\s/.test(needle) ? null : departmentOfWord(needle);
  if (dep !== null) return { dep, commune: null, arr: 0, around: null };
  /** @type {import('./search-words.js').WordPlace | null} */
  const named = placeOfQuery(needle, placeIndex);
  if (named && named.kind === 'arr') return { dep: null, commune: null, arr: named.arr, around: null };
  if (named && named.kind === 'commune') return { dep: null, commune: named.entry.name, arr: 0, around: { lon: named.entry.lon, lat: named.entry.lat } };
  if (communeIndex.venues !== data.venues) {
    communeIndex.venues = data.venues;
    communeIndex.names = new Map(data.venues.filter((venue) => !inParis(venue) && venue.commune).map((venue) => [fold(venue.commune), String(venue.commune)]));
  }
  /** @type {string | undefined} */
  const commune = communeIndex.names.get(needle);
  if (!commune) return null;
  /** @type {Venue[]} */
  const inside = data.venues.filter((venue) => venue.commune === commune);
  return { dep: null, commune, arr: 0, around: { lon: inside.reduce((sum, venue) => sum + venue.lon, 0) / inside.length, lat: inside.reduce((sum, venue) => sum + venue.lat, 0) / inside.length } };
}

/**
 * Tell whether a venue lies in the place queryPlace() found.
 * @param {Venue} venue The venue.
 * @param {{dep: string | null, commune: string | null, arr?: number}} place The place.
 * @returns {boolean} True inside it.
 */
export function inQueryPlace(venue, place) {
  if (place.dep !== null) return (venue.dep || '75') === place.dep;
  if (place.arr) return inParis(venue) && Number(venue.arr) === place.arr;
  return !inParis(venue) && venue.commune === place.commune;
}

/**
 * Tell whether a venue passes the search box and the filters (not the 只看我能吃 setting). A whole query that names a
 * commune (queryPlace().around) filters nothing: the list is ordered around it instead (results()).
 * @param {Venue} venue The venue to test.
 * @param {string} [query] Search text; the current one by default.
 * @param {Filters} [filters] Filters; the current ones by default.
 * @returns {boolean} True when the venue should be listed.
 */
export function passesFilters(venue, query = state.query, filters = state.filters) {
  if (isPending(venue)) return passesPending(venue, query, filters);
  if (filters.kinds.length && !filters.kinds.includes(venue.kind)) return false;
  if (filters.cats.length && !filters.cats.includes(venue.cat)) return false;
  if (filters.openNow && !openState(venue).open) return false;
  if (!passesTags(venue, filters)) return false;
  /** @type {string} */
  const needle = fold(query).trim();
  if (!needle) return true;
  /** @type {{around: {lon: number, lat: number} | null} | null} */
  const place = queryPlace(query);
  if (place && place.around) return true;
  if (place && place.arr) return inQueryPlace(venue, place);
  /** @type {import('./search-words.js').Synonym | null} */
  const whole = /\s/.test(needle) ? synonymOf(needle) : null;
  if (whole) return synonymMatches(whole, { kind: venue.kind, cuisineTags: cuisineTags(venue) });
  /** @type {string} */
  const hay = searchText(venue);
  return needle.split(/\s+/).every((word) => wordMatches(venue, word, hay));
}

/**
 * Order two result rows for "离我最近": nearest first, but a place closed for the rest of the day comes after
 * every place that is open or still opens today, so the top of the list is somewhere the user can still go. Within
 * the same band of NEAR_BAND metres, vegan and vegetarian places come before places with options (kindRank): a vegan
 * place 350 m away is listed before a burger place with a salad 300 m away. Bands keep the order consistent.
 * Vegetarian places first (the owner's choice): every vegan or vegetarian place within VEG_FIRST_METERS (about a
 * 20-minute walk) comes before every place with options, nearest first; past that distance the banded order applies,
 * so where no vegetarian place is near (some suburbs) the nearest places with options still lead the list.
 * @param {VenueRow} a One row.
 * @param {VenueRow} b The other row.
 * @returns {number} Negative when a comes first.
 */
function byDistance(a, b) {
  return Number(closedForToday(a.venue)) - Number(closedForToday(b.venue))
    || Number(!vegNear(a)) - Number(!vegNear(b))
    || Math.floor(a.distance.meters / NEAR_BAND) - Math.floor(b.distance.meters / NEAR_BAND)
    || kindRank(a.venue) - kindRank(b.venue)
    || a.distance.meters - b.distance.meters;
}

/** @type {number} The distance within which vegan and vegetarian places lead the list (about a 20-minute walk). */
export const VEG_FIRST_METERS = 1600;

/**
 * Tell whether a row is a vegan or vegetarian place within VEG_FIRST_METERS.
 * @param {VenueRow} row The row of a venue.
 * @returns {boolean} True when it leads the list.
 */
function vegNear(row) {
  return kindRank(row.venue) === 0 && row.distance.meters <= VEG_FIRST_METERS;
}

/**
 * Rank a venue's kind for the order of equally near places: vegan and vegetarian places first, then the places with
 * options, then those with limited options.
 * @param {Venue} venue The venue.
 * @returns {number} 0 for a vegan or vegetarian place, 1 for options, 2 for limited options or a new place.
 */
function kindRank(venue) {
  if (venue.kind === 'vegan' || venue.kind === 'vegetarian') return 0;
  return venue.kind === 'options' && venue.level !== 'limited' ? 1 : 2;
}

/**
 * Rank a row for "最合我的": fits, check, ask with vegan options listed (for a vegan profile), ask, no.
 * @param {VenueRow} row The row of a venue.
 * @returns {number} 0 for the best fit, 4 for none.
 */
function fitRank(row) {
  if (row.fit.level === 'fits') return 0;
  if (row.fit.level === 'check') return 1;
  if (row.fit.level === 'no') return 4;
  return state.profile.base === 'vegan' && row.fit.veganListed ? 2 : 3;
}

/**
 * Order two result rows for "最合我的": best diet fit first, the nearer one first within a level.
 * @param {VenueRow} a One row.
 * @param {VenueRow} b The other row.
 * @returns {number} Negative when a comes first.
 */
function byFit(a, b) {
  return fitRank(a) - fitRank(b) || a.distance.meters - b.distance.meters;
}

/**
 * Order two result rows for "按店名": by the name without accents or case, A to Z.
 * @param {VenueRow} a One row.
 * @param {VenueRow} b The other row.
 * @returns {number} Negative when a comes first.
 */
function byName(a, b) {
  return fold(a.venue.name).localeCompare(fold(b.venue.name), 'fr') || a.distance.meters - b.distance.meters;
}

/**
 * Give the sort keys the list offers. There is no rating sort: there are no ratings.
 * @returns {Array<'distance' | 'fit' | 'name'>} Distance, fit and name.
 */
export function sortKeys() {
  return ['distance', 'fit', 'name'];
}

/**
 * Give the sort in use: the saved one when the list offers it, else distance.
 * @returns {'distance' | 'fit' | 'name'} The sort key.
 */
export function sortInUse() {
  return sortKeys().includes(state.sort) ? state.sort : 'distance';
}

/**
 * Build the rows of the current result list and map.
 * @returns {{rows: VenueRow[], listed: VenueRow[], noMatch: number}} rows: every venue that passes search and filters
 *   (the new places of Overture only with 也显示待确认的新店 on), sorted;
 *   listed: the rows to show in the list and on the map (with 只看我能吃 on, the default, only the venues whose diet
 *   tags do not mark them as unfit (mineKeeps); with 看全部 every row); noMatch: how many were left out.
 */
export function results() {
  /** @type {VenueRow[]} */
  const rows = data.venues.concat(data.newPlaces).filter((venue) => passesFilters(venue)).map((venue) => rowOf(venue));
  /** @type {Record<string, (a: VenueRow, b: VenueRow) => number>} */
  const sorters = { distance: byDistance, fit: byFit, name: byName };
  rows.sort(sorters[sortInUse()] || byDistance);
  /** @type {ReturnType<typeof queryPlace>} */
  const place = queryPlace();
  if (place && place.around) {
    /* a commune is a place to go to: what is around it comes first, its own places among them */
    /** @type {{lon: number, lat: number}} */
    const at = place.around;
    /** @type {(row: VenueRow) => number} */
    const away = (row) => Math.hypot((row.venue.lon - at.lon) * Math.cos((at.lat * Math.PI) / 180), row.venue.lat - at.lat);
    rows.sort((a, b) => away(a) - away(b));
  }
  /** @type {VenueRow[]} */
  const listed = state.mine ? rows.filter((row) => row.fit.level !== 'no') : rows;
  return { rows, listed, noMatch: rows.length - listed.length };
}

/**
 * Build the result row of one venue: its diet fit, distance and open state.
 * @param {Venue} venue The venue.
 * @returns {VenueRow} The row.
 */
export function rowOf(venue) {
  return { venue, distance: distanceOf(venue), open: openState(venue), fit: dietFit(venue) };
}

/**
 * Look up a venue by id.
 * @param {string | null} id Venue id.
 * @returns {Venue | null} The venue, or null when unknown.
 */
export function venueOf(id) {
  return (id && data.venueById.get(id)) || null;
}

/* ---------- the new places of Overture (data/freshness.json, newPlaces): candidates, never confirmed facts ---------- */

/** The boundary files the department, commune and arrondissement of a new place are read from. @type {{arr: string, communes: string}} */
const AREA_FILES = { arr: 'data/map/arrondissements.json', communes: 'data/map/communes.json' };

/**
 * Tell whether a venue is a new place of Overture, still to be confirmed (not in OpenStreetMap).
 * @param {{source?: string} | null | undefined} venue The venue.
 * @returns {boolean} True for a new place.
 */
export function isPending(venue) {
  return Boolean(venue) && /** @type {{source?: string}} */ (venue).source === 'overture';
}

/**
 * Turn the two boundary files into a flat list of polygons with the place each one is: the 20 arrondissements of
 * Paris (dep 75, commune Paris) and the communes of 92, 93 and 94. Features of another shape are left out.
 * @param {unknown} arrFile The parsed data/map/arrondissements.json.
 * @param {unknown} communeFile The parsed data/map/communes.json.
 * @returns {Area[]} The polygons, possibly none.
 */
export function areasOf(arrFile, communeFile) {
  /** @type {Area[]} */
  const areas = [];
  /**
   * Add the polygons of one feature.
   * @param {Record<string, unknown>} feature The feature.
   * @param {{dep: string, commune: string, arr: number}} place The place it is.
   * @returns {void}
   */
  /** @type {(feature: Record<string, unknown>, place: {dep: string, commune: string, arr: number}) => void} */
  const add = (feature, place) => {
    /** @type {Record<string, unknown>} */
    const geometry = isPlain(feature.geometry) ? /** @type {Record<string, unknown>} */ (feature.geometry) : {};
    /** @type {unknown[]} */
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.type === 'MultiPolygon' && Array.isArray(geometry.coordinates) ? geometry.coordinates : [];
    for (const rings of polygons) {
      if (Array.isArray(rings) && rings.length) areas.push({ ...place, rings: /** @type {number[][][]} */ (rings) });
    }
  };
  for (const feature of records(isPlain(arrFile) ? /** @type {Record<string, unknown>} */ (arrFile).features : null)) {
    /** @type {Record<string, unknown>} */
    const props = isPlain(feature.properties) ? /** @type {Record<string, unknown>} */ (feature.properties) : {};
    if (Number.isInteger(props.n) && Number(props.n) >= 1 && Number(props.n) <= 20) add(feature, { dep: '75', commune: 'Paris', arr: Number(props.n) });
  }
  for (const feature of records(isPlain(communeFile) ? /** @type {Record<string, unknown>} */ (communeFile).features : null)) {
    /** @type {Record<string, unknown>} */
    const props = isPlain(feature.properties) ? /** @type {Record<string, unknown>} */ (feature.properties) : {};
    if (typeof props.name === 'string' && props.name && ['92', '93', '94'].includes(String(props.dep))) add(feature, { dep: String(props.dep), commune: props.name, arr: 0 });
  }
  return areas;
}

/**
 * Tell whether a point lies inside a polygon given by its rings (the first the outline, the others holes), by the
 * even-odd rule.
 * @param {number} lon The longitude.
 * @param {number} lat The latitude.
 * @param {number[][][]} rings The rings of [lon, lat] points.
 * @returns {boolean} True inside.
 */
function inRings(lon, lat, rings) {
  /** @type {boolean} */
  let inside = false;
  for (const ring of rings) {
    if (!Array.isArray(ring)) continue;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
      /** @type {number[]} */
      const a = ring[i];
      /** @type {number[]} */
      const b = ring[j];
      if (a[1] > lat !== b[1] > lat && lon < ((b[0] - a[0]) * (lat - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
    }
  }
  return inside;
}

/**
 * Find the department, commune and arrondissement of a point from the boundary polygons.
 * @param {number} lon The longitude.
 * @param {number} lat The latitude.
 * @param {Area[]} areas The polygons, from areasOf().
 * @returns {{dep: string, commune: string, arr: number}} The place, or empty texts and 0 when the point lies in none
 *   (it is then shown as 大巴黎, never guessed).
 */
export function areaAt(lon, lat, areas) {
  for (const area of areas) {
    if (inRings(lon, lat, area.rings)) return { dep: area.dep, commune: area.commune, arr: area.arr };
  }
  return { dep: '', commune: '', arr: 0 };
}

/**
 * Make a venue out of one new place of Overture. Like cleanOsmVenue, it is a fresh object with only the facts the
 * file has: name, point, address, website and the Overture block. kind is 'pending' whatever Overture's category is,
 * so no filter, pin or label takes it for a confirmed vegan or vegetarian place; that category stays in hint. The
 * department and commune come from the file when it gives them, else from the boundary polygons.
 * @param {NewPlaceRecord} record One record, from cleanNewPlaces().
 * @param {Area[]} areas The boundary polygons, from areasOf().
 * @returns {Venue} The venue.
 */
export function newPlaceVenue(record, areas) {
  /** @type {{dep: string, commune: string, arr: number}} */
  const place = record.dep ? { dep: record.dep, commune: record.dep === '75' ? 'Paris' : record.commune, arr: 0 } : areaAt(record.lon, record.lat, areas);
  /** @type {Record<string, unknown>} */
  const venue = {
    id: record.id,
    name: record.name,
    kind: 'pending',
    hint: record.hint,
    cat: 'restaurant',
    cuisine: '',
    cuisineZh: [],
    arr: place.arr,
    dep: place.dep,
    commune: place.commune,
    street: streetOf(record.addr),
    postcode: record.postcode,
    lon: record.lon,
    lat: record.lat,
    source: 'overture',
    overture: { ...record.overture, website: record.website, city: record.city, checked: record.checked },
    hours: [],
    features: [],
    dishes: [],
  };
  return /** @type {Venue} */ (/** @type {unknown} */ (venue));
}

/**
 * Read the new places of data/freshness.json and put the file's checks in use (js/trust.js), with the boundary files
 * for their place. A missing or broken file means no new place and no check, never an error.
 * @returns {Promise<Venue[]>} The new places, possibly none.
 */
async function readNewPlaces() {
  /** @type {[unknown, unknown, unknown]} */
  const [file, arrFile, communeFile] = await Promise.all([getJson(FRESHNESS_FILE, {}), getJson(AREA_FILES.arr, {}), getJson(AREA_FILES.communes, {})]);
  useFreshness(file);
  /** @type {Area[]} */
  const areas = areasOf(arrFile, communeFile);
  return cleanNewPlaces(file).map((record) => newPlaceVenue(record, areas));
}

/**
 * Give the Chinese name of Overture's category of a new place.
 * @param {Venue} venue A new place.
 * @returns {string} 纯素餐厅 or 素食餐厅.
 */
export function pendingCategory(venue) {
  return venue.hint === 'vegan' ? t('fresh.cat.vegan') : t('fresh.cat.vegetarian');
}

/**
 * Tell how a new place meets a profile: always to be asked, since nobody has confirmed what Overture's category says.
 * The notes on the rest of the profile are those of a place with no tags at all.
 * @param {Venue} venue A new place.
 * @param {Profile} profile The profile.
 * @returns {DietFit} Level ask, the words of Overture's category and the notes.
 */
function pendingFit(venue, profile) {
  return { level: 'ask', label: t('fresh.category', { category: pendingCategory(venue) }), short: t('fresh.categoryShort', { category: pendingCategory(venue) }), notes: fitNotes({}, profile), veganListed: false };
}

/**
 * Tell whether a new place passes the search box and the filters. It is listed only with 也显示待确认的新店 on; a
 * kind filter then lets it through when Overture's category is that kind (the user chose to see candidates); 营业中
 * and the OpenStreetMap tag switches never do (nothing is known); 只看巴黎市内 only when its point lies in Paris. A
 * department word of the search matches only a known department.
 * @param {Venue} venue A new place.
 * @param {string} query Search text.
 * @param {Filters} filters Filters.
 * @returns {boolean} True when the place should be listed.
 */
function passesPending(venue, query, filters) {
  if (filters.pending !== true) return false;
  if (filters.kinds.length && !filters.kinds.includes(String(venue.hint)) && !filters.kinds.includes('pending')) return false;
  if (filters.cats.length && !filters.cats.includes(venue.cat)) return false;
  if (filters.openNow || filters.takeaway || filters.accessible || filters.reserves) return false;
  if (filters.paris && venue.dep !== '75') return false;
  /** @type {string} */
  const needle = fold(query).trim();
  if (!needle) return true;
  /** @type {string} */
  const hay = fold([venue.name, venue.street, venue.postcode || '', venue.overture ? venue.overture.city : '', ...placeWords(venue)].join(' '));
  return needle.split(/\s+/).every((word) => {
    /** @type {string | null} */
    const dep = departmentOfWord(word);
    return dep !== null ? venue.dep === dep : hay.includes(word);
  });
}
