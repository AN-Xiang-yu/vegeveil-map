/**
 * The planner's saved homes: at most two, each kept as its nearest stop (a public place: a station's name and
 * position) and the walk from that stop to the door in minutes, never as an address or the door's position. They stay
 * on this device under their own key (HOMES_KEY), are left out of Android's backup (allowBackup="false" in the app's
 * manifest), and 清除本机数据 or the planner's 删除家 control removes them.
 */

/**
 * @typedef {import('./leave-by.js').Home} Home
 * @typedef {{getItem: (key: string) => string | null, setItem: (key: string, value: string) => void,
 *   removeItem: (key: string) => void}} KeyStore
 */

/** Where the homes are kept on the device. @type {string} */
export const HOMES_KEY = 'veggie-map:homes:v1';
/** At most this many homes (you and one other person). @type {number} */
export const HOMES_MAX = 2;
/** Longest name of a home. @type {number} */
export const HOME_NAME_LIMIT = 24;
/** Longest walk from the stop that is kept (minutes). @type {number} */
export const WALK_LIMIT = 30;

/** False once the homes were removed by 清除本机数据, until the page loads again. @type {boolean} */
let keeping = true;

/**
 * Give the device storage, or null when it is missing or refused.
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
 * Clean a list of homes read from the device: known fields only, a stop with a name and a usable position inside
 * Île-de-France, a walk of 0 to WALK_LIMIT minutes, ids P1 then P2.
 * @param {unknown} raw What was read.
 * @returns {Home[]} The homes, at most HOMES_MAX.
 */
export function cleanHomes(raw) {
  /** @type {unknown[]} */
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray(/** @type {{homes?: unknown}} */ (raw).homes) ? /** @type {unknown[]} */ (/** @type {{homes: unknown[]}} */ (raw).homes) : [];
  /** @type {Home[]} */
  const homes = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    /** @type {Record<string, any>} */
    const entry = /** @type {Record<string, any>} */ (item);
    /** @type {Record<string, any>} */
    const stop = entry.stop && typeof entry.stop === 'object' ? entry.stop : {};
    /** @type {number} */
    const lon = Number(stop.lon);
    /** @type {number} */
    const lat = Number(stop.lat);
    if (typeof stop.name !== 'string' || !stop.name.trim() || !(lon > 1.4 && lon < 3.6 && lat > 48.1 && lat < 49.3)) continue;
    /** @type {number} */
    const walk = Math.round(Number(entry.walk));
    homes.push({
      id: `P${homes.length + 1}`,
      label: String(entry.label || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, HOME_NAME_LIMIT),
      stop: { name: stop.name.trim().slice(0, 80), lon: Math.round(lon * 1e5) / 1e5, lat: Math.round(lat * 1e5) / 1e5 },
      walk: Number.isFinite(walk) ? Math.min(WALK_LIMIT, Math.max(0, walk)) : 0,
    });
    if (homes.length >= HOMES_MAX) break;
  }
  return homes;
}

/**
 * Read the saved homes.
 * @param {KeyStore | null} [storage] The storage (the device's by default).
 * @returns {Home[]} The homes; none when nothing usable is saved.
 */
export function readHomes(storage = deviceStore()) {
  try {
    return storage ? cleanHomes(JSON.parse(storage.getItem(HOMES_KEY) || '[]')) : [];
  } catch (error) {
    return [];
  }
}

/**
 * Save the homes (cleaned first); nothing is saved after 清除本机数据 until the page loads again.
 * @param {Home[]} homes The homes.
 * @param {KeyStore | null} [storage] The storage (the device's by default).
 * @returns {Home[]} What was saved.
 */
export function writeHomes(homes, storage = deviceStore()) {
  /** @type {Home[]} */
  const clean = cleanHomes(homes);
  if (!keeping || !storage) return clean;
  try {
    if (clean.length) storage.setItem(HOMES_KEY, JSON.stringify({ version: 1, homes: clean.map((home) => ({ label: home.label, stop: home.stop, walk: home.walk })) }));
    else storage.removeItem(HOMES_KEY);
  } catch (error) {
    /* storage full or refused: the homes last for this page only */
  }
  return clean;
}

/**
 * Add a home after the others (at most HOMES_MAX).
 * @param {Home[]} homes The homes.
 * @param {{label: string, stop: {name: string, lon: number, lat: number}, walk: number}} home The new home.
 * @returns {Home[]} The new list (the same list when it is full or the home is not usable).
 */
export function addHome(homes, home) {
  if (homes.length >= HOMES_MAX) return homes;
  /** @type {Home[]} */
  const next = cleanHomes([...homes, { ...home, id: '' }]);
  return next.length > homes.length ? next : homes;
}

/**
 * Remove one home; the others keep their order and are numbered again.
 * @param {Home[]} homes The homes.
 * @param {string} id The id of the home to remove.
 * @returns {Home[]} The new list.
 */
export function removeHome(homes, id) {
  return cleanHomes(homes.filter((home) => home.id !== id));
}

/**
 * Remove the homes from this device (清除本机数据) and stop saving until the page loads again.
 * @param {KeyStore | null} [storage] The storage (the device's by default).
 * @returns {void}
 */
export function clearHomes(storage = deviceStore()) {
  keeping = false;
  try {
    if (storage) storage.removeItem(HOMES_KEY);
  } catch (error) {
    /* nothing to remove */
  }
}
