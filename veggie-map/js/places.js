/**
 * The user's own saved places, like the "saved" lists of Google Maps: a marker dropped anywhere on the map (a long
 * press or a right click) or a venue saved from its page, each with a name, an optional note and one list: 想去,
 * 去过, 喜欢 or a list the user named. Everything stays on this device, in localStorage under a versioned key
 * (PLACES_KEY); nothing is sent to a server. The model is a plain object changed only through the pure functions
 * here (each returns a new object), so the storage rules can be tested without a page; the few functions at the end
 * keep the live copy, save it and tell the screens through the store's `places` counter.
 */

/**
 * @typedef {{id: string, name: string, color: string}} PlaceList A list. The built-in lists (BUILTIN_LISTS) keep an
 *   empty name: their names come from the interface language.
 * @typedef {{id: string, name: string, note: string, list: string, lon: number | null, lat: number | null,
 *   venueId: string, at: string}} Place A saved place. venueId names the venue it was saved from ('' for a marker
 *   dropped on the map); lon and lat are null only for a venue that was saved before this module existed and is not
 *   in the data any more.
 * @typedef {{v: number, lists: PlaceList[], places: Place[], only: string}} Places Everything saved: only names the
 *   list the map shows alone ('' for all of them and the venues).
 * @typedef {{name?: string, note?: string, list?: string, lon?: number | null, lat?: number | null, venueId?: string}} PlaceInput
 *   What the user typed or what a venue gives, before it is cleaned.
 * @typedef {{getItem: (key: string) => string | null, setItem: (key: string, value: string) => void,
 *   removeItem: (key: string) => void}} KeyStore The parts of localStorage used here.
 * @typedef {{name: string, lon: number, lat: number}} VenueSpot What migration needs of a venue.
 */

/** The localStorage key; the number is the version of the format (PLACES_VERSION). @type {string} */
export const PLACES_KEY = 'veggie-map:places:v1';
/** The version of the stored format, written as `v`. @type {number} */
export const PLACES_VERSION = 1;
/** The most characters kept of a name. @type {number} */
export const NAME_LIMIT = 80;
/** The most characters kept of a note. @type {number} */
export const NOTE_LIMIT = 500;
/** The most characters kept of a list's name. @type {number} */
export const LIST_NAME_LIMIT = 30;
/** The most places kept, so a broken import cannot fill the device. @type {number} */
export const PLACE_LIMIT = 2000;
/** The most lists kept. @type {number} */
export const LIST_LIMIT = 30;

/**
 * The three lists every user has, in this order: 想去 (orange), 去过 (blue), 喜欢 (pink). Their names are in the
 * i18n tables as places.list.<id>.
 * @type {PlaceList[]}
 */
export const BUILTIN_LISTS = [
  { id: 'want', name: '', color: '#e07a1f' },
  { id: 'been', name: '', color: '#2f7fc1' },
  { id: 'like', name: '', color: '#d6406f' },
];
/** The list a venue saved before lists existed (state.saved, the old 收藏 heart) goes into. @type {string} */
export const MIGRATED_LIST = 'like';
/** The colours of the lists the user names, taken in turn. @type {string[]} */
export const LIST_COLORS = ['#7c4dcc', '#0f8f80', '#b3541e', '#56657a', '#a87b00', '#c0392b'];

/**
 * Give an empty model: the built-in lists and no place.
 * @returns {Places} The model.
 */
export function emptyPlaces() {
  return { v: PLACES_VERSION, lists: BUILTIN_LISTS.map((list) => ({ ...list })), places: [], only: '' };
}

/**
 * Tidy a text the user typed: no control characters, single spaces, no spaces at the ends, at most max characters.
 * @param {unknown} value The text.
 * @param {number} max The most characters.
 * @param {boolean} [lines] True to keep line breaks (a note).
 * @returns {string} The tidy text; '' for anything that is not text.
 */
export function cleanText(value, max, lines = false) {
  if (typeof value !== 'string') return '';
  /** @type {string} */
  const plain = lines
    ? value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').replace(/[^\S\n]+/g, ' ').replace(/\n{3,}/g, '\n\n')
    : value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ');
  return Array.from(plain.trim()).slice(0, max).join('').trim();
}

/**
 * Read a coordinate.
 * @param {unknown} value The value.
 * @param {number} limit 180 for a longitude, 90 for a latitude.
 * @returns {number | null} The number, rounded to about 1 cm; null when it is not a usable coordinate.
 */
function coordOf(value, limit) {
  /** @type {number} */
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(number) && Math.abs(number) <= limit ? Math.round(number * 1e7) / 1e7 : null;
}

/**
 * Tell whether a value is a plain record.
 * @param {unknown} value The value.
 * @returns {value is Record<string, unknown>} True for a plain object.
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Make a new id that is not in use.
 * @param {string} prefix "p" for a place, "l" for a list.
 * @param {Set<string>} used The ids in use.
 * @returns {string} The id.
 */
function newId(prefix, used) {
  /** @type {string} */
  let id = '';
  do {
    id = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  } while (used.has(id));
  return id;
}

/**
 * Check a stored or imported model and keep what is usable: the built-in lists always, named lists with a name and a
 * colour, places with a name or a venue, a known list and coordinates (or a venue id). Ids stay unique.
 * @param {unknown} raw What was read.
 * @returns {Places} The clean model.
 */
export function cleanPlaces(raw) {
  /** @type {Places} */
  const clean = emptyPlaces();
  if (!isRecord(raw)) return clean;
  /** @type {Set<string>} */
  const listIds = new Set(clean.lists.map((list) => list.id));
  for (const item of Array.isArray(raw.lists) ? raw.lists : []) {
    if (!isRecord(item) || typeof item.id !== 'string' || clean.lists.length >= LIST_LIMIT) continue;
    if (BUILTIN_LISTS.some((list) => list.id === item.id)) continue;
    /** @type {string} */
    const name = cleanText(item.name, LIST_NAME_LIMIT);
    if (!name || listIds.has(item.id) || !/^[\w-]{1,40}$/.test(item.id)) continue;
    /** @type {string} */
    const color = typeof item.color === 'string' && /^#[0-9a-f]{6}$/i.test(item.color) ? item.color.toLowerCase() : LIST_COLORS[(clean.lists.length - BUILTIN_LISTS.length) % LIST_COLORS.length];
    clean.lists.push({ id: item.id, name, color });
    listIds.add(item.id);
  }
  /** @type {Set<string>} */
  const placeIds = new Set();
  for (const item of Array.isArray(raw.places) ? raw.places : []) {
    if (!isRecord(item) || clean.places.length >= PLACE_LIMIT) continue;
    /** @type {string} */
    const venueId = typeof item.venueId === 'string' && /^[\w:.-]{1,60}$/.test(item.venueId) ? item.venueId : '';
    /** @type {number | null} */
    const lon = coordOf(item.lon, 180);
    /** @type {number | null} */
    const lat = coordOf(item.lat, 90);
    /** @type {string} */
    const name = cleanText(item.name, NAME_LIMIT);
    if ((lon === null || lat === null) && !venueId) continue;
    if (!name && !venueId) continue;
    /** @type {string} */
    const id = typeof item.id === 'string' && /^[\w-]{1,40}$/.test(item.id) && !placeIds.has(item.id) ? item.id : newId('p', placeIds);
    placeIds.add(id);
    clean.places.push({
      id,
      name,
      note: cleanText(item.note, NOTE_LIMIT, true),
      list: typeof item.list === 'string' && listIds.has(item.list) ? item.list : MIGRATED_LIST,
      lon: lon === null || lat === null ? null : lon,
      lat: lon === null || lat === null ? null : lat,
      venueId,
      at: typeof item.at === 'string' && !Number.isNaN(Date.parse(item.at)) ? item.at : new Date(0).toISOString(),
    });
  }
  clean.only = typeof raw.only === 'string' && listIds.has(raw.only) ? raw.only : '';
  return clean;
}

/**
 * Put the venues of the old 收藏 heart (state.saved) into the 喜欢 list, once: each venue not saved yet becomes a
 * place with the venue's name and position. A venue that is not in the data any more is kept with its id only, so
 * nothing the user saved is lost.
 * @param {Places} model The model.
 * @param {unknown} savedIds The old list of venue ids.
 * @param {(id: string) => VenueSpot | null} venueOf Finds a venue by id.
 * @param {string} [now] The time to write, as ISO text.
 * @returns {Places} The new model (the same object when there was nothing to move).
 */
export function migrateSaved(model, savedIds, venueOf, now = new Date().toISOString()) {
  /** @type {string[]} */
  const ids = (Array.isArray(savedIds) ? savedIds : []).filter((id) => typeof id === 'string' && id !== '');
  /** @type {Set<string>} */
  const have = new Set(model.places.map((place) => place.venueId).filter(Boolean));
  /** @type {Set<string>} */
  const used = new Set(model.places.map((place) => place.id));
  /** @type {Place[]} */
  const added = [];
  for (const venueId of ids) {
    if (have.has(venueId)) continue;
    have.add(venueId);
    /** @type {VenueSpot | null} */
    const venue = venueOf(venueId);
    /** @type {string} */
    const id = newId('p', used);
    used.add(id);
    added.push({
      id,
      name: venue ? cleanText(venue.name, NAME_LIMIT) : '',
      note: '',
      list: MIGRATED_LIST,
      lon: venue ? coordOf(venue.lon, 180) : null,
      lat: venue ? coordOf(venue.lat, 90) : null,
      venueId,
      at: now,
    });
  }
  return added.length ? { ...model, places: [...model.places, ...added] } : model;
}

/**
 * Read the saved places from storage. On a device that has none yet, the old saved venues move into 喜欢
 * (migrateSaved), and the result is what the caller should store.
 * @param {KeyStore | null} storage localStorage, or null where there is none.
 * @param {unknown} savedIds The old list of saved venue ids (state.saved).
 * @param {(id: string) => VenueSpot | null} venueOf Finds a venue by id.
 * @returns {{model: Places, migrated: boolean}} The model, and whether it was made from the old list now.
 */
export function readPlaces(storage, savedIds, venueOf) {
  /** @type {string | null} */
  let text = null;
  try {
    text = storage ? storage.getItem(PLACES_KEY) : null;
  } catch (error) {
    text = null;
  }
  if (text !== null) {
    try {
      return { model: cleanPlaces(JSON.parse(text)), migrated: false };
    } catch (error) {
      return { model: emptyPlaces(), migrated: false };
    }
  }
  /** @type {Places} */
  const model = migrateSaved(emptyPlaces(), savedIds, venueOf);
  return { model, migrated: model.places.length > 0 };
}

/**
 * Write the model to storage.
 * @param {KeyStore | null} storage localStorage, or null where there is none.
 * @param {Places} model The model.
 * @returns {boolean} True when it was written.
 */
export function writePlaces(storage, model) {
  if (!storage) return false;
  try {
    storage.setItem(PLACES_KEY, JSON.stringify(model));
    return true;
  } catch (error) {
    return false;
  }
}

/**
 * Add a place.
 * @param {Places} model The model.
 * @param {PlaceInput} input Name, note, list, position and venue.
 * @param {string} [now] The time to write, as ISO text.
 * @returns {{model: Places, place: Place | null}} The new model and the place; the same model and null when the input
 *   has no name (and no venue) or no position.
 */
export function addPlace(model, input, now = new Date().toISOString()) {
  /** @type {Places} */
  const checked = cleanPlaces({ ...model, places: [{ ...input, id: '', at: now }] });
  /** @type {Place | undefined} */
  const fresh = checked.places[0];
  if (!fresh || fresh.lon === null || model.places.length >= PLACE_LIMIT) return { model, place: null };
  /** @type {Place} */
  const place = { ...fresh, id: newId('p', new Set(model.places.map((item) => item.id))), list: model.lists.some((list) => list.id === input.list) ? String(input.list) : 'want' };
  return { model: { ...model, places: [...model.places, place] }, place };
}

/**
 * Change a place's name, note or list. A place saved from a venue keeps the venue's name when the new name is empty.
 * @param {Places} model The model.
 * @param {string} id The place's id.
 * @param {{name?: string, note?: string, list?: string}} patch What to change.
 * @returns {Places} The new model (the same object when the place is not there or nothing usable changed).
 */
export function editPlace(model, id, patch) {
  /** @type {number} */
  const at = model.places.findIndex((place) => place.id === id);
  if (at < 0) return model;
  /** @type {Place} */
  const old = model.places[at];
  /** @type {Place} */
  const next = { ...old };
  if (patch.name !== undefined) {
    /** @type {string} */
    const name = cleanText(patch.name, NAME_LIMIT);
    if (name || old.venueId) next.name = name;
  }
  if (patch.note !== undefined) next.note = cleanText(patch.note, NOTE_LIMIT, true);
  if (patch.list !== undefined && model.lists.some((list) => list.id === patch.list)) next.list = patch.list;
  if (next.name === old.name && next.note === old.note && next.list === old.list) return model;
  /** @type {Place[]} */
  const places = [...model.places];
  places[at] = next;
  return { ...model, places };
}

/**
 * Delete a place.
 * @param {Places} model The model.
 * @param {string} id The place's id.
 * @returns {Places} The new model (the same object when the place is not there).
 */
export function removePlace(model, id) {
  return model.places.some((place) => place.id === id) ? { ...model, places: model.places.filter((place) => place.id !== id) } : model;
}

/**
 * Add a list the user named; a list of the same name (case and spaces aside) is reused.
 * @param {Places} model The model.
 * @param {string} name The name.
 * @param {(id: string) => string} [builtinName] Gives the shown name of a built-in list, so "想去" typed again reuses it.
 * @returns {{model: Places, list: PlaceList | null}} The new model and the list; null for an empty name or when the
 *   most lists are reached.
 */
export function addList(model, name, builtinName) {
  /** @type {string} */
  const clean = cleanText(name, LIST_NAME_LIMIT);
  if (!clean) return { model, list: null };
  /** @type {string} */
  const key = clean.toLowerCase();
  /** @type {PlaceList | undefined} */
  const same = model.lists.find((list) => (list.name || (builtinName ? builtinName(list.id) : '')).toLowerCase() === key);
  if (same) return { model, list: same };
  if (model.lists.length >= LIST_LIMIT) return { model, list: null };
  /** @type {PlaceList} */
  const list = { id: newId('l', new Set(model.lists.map((item) => item.id))), name: clean, color: LIST_COLORS[(model.lists.length - BUILTIN_LISTS.length) % LIST_COLORS.length] };
  return { model: { ...model, lists: [...model.lists, list] }, list };
}

/**
 * Delete a list the user named; its places move to 想去. The built-in lists cannot be deleted.
 * @param {Places} model The model.
 * @param {string} id The list's id.
 * @returns {Places} The new model (the same object for a built-in or unknown list).
 */
export function removeList(model, id) {
  if (BUILTIN_LISTS.some((list) => list.id === id) || !model.lists.some((list) => list.id === id)) return model;
  return {
    ...model,
    lists: model.lists.filter((list) => list.id !== id),
    places: model.places.map((place) => (place.list === id ? { ...place, list: 'want' } : place)),
    only: model.only === id ? '' : model.only,
  };
}

/**
 * Count the places of each list.
 * @param {Places} model The model.
 * @returns {Record<string, number>} The count by list id, 0 for an empty list.
 */
export function listCounts(model) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const list of model.lists) counts[list.id] = 0;
  for (const place of model.places) counts[place.list] = (counts[place.list] || 0) + 1;
  return counts;
}

/**
 * Give the places of a list, newest first.
 * @param {Places} model The model.
 * @param {string} listId The list's id.
 * @returns {Place[]} The places.
 */
export function placesIn(model, listId) {
  return model.places.filter((place) => place.list === listId).reverse();
}

/**
 * Give the place saved from a venue.
 * @param {Places} model The model.
 * @param {string} venueId The venue's id.
 * @returns {Place | null} The place, or null when the venue is not saved.
 */
export function placeOfVenue(model, venueId) {
  return (venueId && model.places.find((place) => place.venueId === venueId)) || null;
}

/**
 * Show one list alone on the map, or all again.
 * @param {Places} model The model.
 * @param {string} listId The list's id, or '' for all.
 * @returns {Places} The new model.
 */
export function showOnly(model, listId) {
  /** @type {string} */
  const only = model.lists.some((list) => list.id === listId) ? listId : '';
  return only === model.only ? model : { ...model, only };
}

/**
 * Write the model as a JSON file for 导出: the format and its version, the time, the lists and the places.
 * @param {Places} model The model.
 * @param {string} [now] The time to write, as ISO text.
 * @returns {string} The JSON text.
 */
export function exportPlaces(model, now = new Date().toISOString()) {
  return JSON.stringify({ app: 'veggie-map', kind: 'places', v: PLACES_VERSION, exported: now, lists: model.lists, places: model.places }, null, 2);
}

/**
 * Read a file made by exportPlaces and add what it holds to the model: its lists by name (a list of the same name is
 * reused), its places unless the same place (same id, or same venue, or same name at the same spot) is there already.
 * @param {Places} model The model.
 * @param {string} text The JSON text.
 * @returns {{model: Places, added: number, error: '' | 'json' | 'format'}} The new model, how many places were added,
 *   and why nothing could be read ('' when it could).
 */
export function importPlaces(model, text) {
  /** @type {unknown} */
  let raw = null;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { model, added: 0, error: 'json' };
  }
  if (!isRecord(raw) || raw.kind !== 'places' || !Array.isArray(raw.places)) return { model, added: 0, error: 'format' };
  /** @type {Places} */
  const incoming = cleanPlaces(raw);
  /** @type {Places} */
  let next = model;
  /** @type {Map<string, string>} */
  const listMap = new Map(BUILTIN_LISTS.map((list) => [list.id, list.id]));
  for (const list of incoming.lists) {
    if (listMap.has(list.id)) continue;
    /** @type {{model: Places, list: PlaceList | null}} */
    const made = addList(next, list.name);
    next = made.model;
    listMap.set(list.id, made.list ? made.list.id : 'want');
  }
  /** @type {Set<string>} */
  const ids = new Set(next.places.map((place) => place.id));
  /** @type {number} */
  let added = 0;
  /** @type {Place[]} */
  const places = [...next.places];
  for (const place of incoming.places) {
    if (places.length >= PLACE_LIMIT) break;
    /** @type {boolean} */
    const same = places.some((have) => have.id === place.id || (place.venueId && have.venueId === place.venueId)
      || (have.name === place.name && have.lon === place.lon && have.lat === place.lat));
    if (same) continue;
    /** @type {string} */
    const id = ids.has(place.id) ? newId('p', ids) : place.id;
    ids.add(id);
    places.push({ ...place, id, list: listMap.get(place.list) || 'want' });
    added += 1;
  }
  return { model: added ? { ...next, places } : next, added, error: '' };
}

/* ---------- the live copy ---------- */

/** The live model; loaded by loadPlaces(). @type {Places} */
let live = emptyPlaces();
/** Whether changes are written to storage (false after the device data was cleared). @type {boolean} */
let keeping = true;
/** Who wants to know about a change (the store's `places` counter, set by js/ui/places.js). @type {Set<() => void>} */
const watchers = new Set();

/**
 * Give localStorage, or null where the page cannot use it.
 * @returns {KeyStore | null} The storage.
 */
function deviceStore() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch (error) {
    return null;
  }
}

/**
 * Load the saved places (moving the old saved venues into 喜欢 the first time) and keep them as the live copy.
 * @param {unknown} savedIds The old list of saved venue ids (state.saved).
 * @param {(id: string) => VenueSpot | null} venueOf Finds a venue by id.
 * @returns {{model: Places, migrated: boolean}} The model and whether it was made from the old list now.
 */
export function loadPlaces(savedIds, venueOf) {
  /** @type {{model: Places, migrated: boolean}} */
  const read = readPlaces(deviceStore(), savedIds, venueOf);
  live = read.model;
  if (read.migrated) writePlaces(deviceStore(), live);
  return read;
}

/**
 * Give the live model.
 * @returns {Places} The model; do not change it, use updatePlaces.
 */
export function places() {
  return live;
}

/**
 * Change the live model with one of the functions above, save it and tell the watchers.
 * @param {(model: Places) => Places} change Gives the new model.
 * @returns {Places} The new model.
 */
export function updatePlaces(change) {
  /** @type {Places} */
  const next = change(live);
  if (next === live) return live;
  live = next;
  if (keeping) writePlaces(deviceStore(), live);
  for (const watcher of [...watchers]) watcher();
  return live;
}

/**
 * Follow the changes of the live model.
 * @param {() => void} watcher Called after each change.
 * @returns {() => void} Call it to stop.
 */
export function watchPlaces(watcher) {
  watchers.add(watcher);
  /**
   * Stop telling this watcher.
   * @type {() => boolean}
   */
  const off = () => watchers.delete(watcher);
  return off;
}

/**
 * Remove the saved places from this device (清除本机数据) and stop saving until the page loads again.
 * @returns {void}
 */
export function clearPlaces() {
  keeping = false;
  /** @type {KeyStore | null} */
  const storage = deviceStore();
  try {
    if (storage) storage.removeItem(PLACES_KEY);
  } catch (error) {
    /* nothing to remove */
  }
}
