/**
 * The owners' corrections a moderator approved (GET /api/overrides of veggie-server, written by its
 * scripts/moderate.js), applied on top of the venue data when the app runs with a server: the hours (an
 * opening_hours text), the phone, the website and the offer (all vegan, all vegetarian, has options, with a few dish
 * names), and the holiday or annual closures. Each venue keeps what was applied in venue.owner, so the page can label
 * it 店家提供 · <date>. Nothing here is ever shown without a moderator's approval; without a server there is nothing.
 */

import { parseHours } from './osm-hours.js';

/**
 * @typedef {import('./store.js').Venue} Venue
 * @typedef {{from: string, to: string}} Closure One closure, first and last day included (YYYY-MM-DD).
 * @typedef {{level: 'vegan' | 'vegetarian' | 'options', dishes: string[]}} Offer
 * @typedef {{at: string, hours: string, closures: Closure[], phone: string, website: string, offer: Offer | null}}
 *   OwnerFacts One venue's approved correction: the day of the approval and the corrected fields ('' or empty when
 *   not corrected).
 * @typedef {(url: string, init?: RequestInit) => Promise<Response>} Fetcher
 */

/**
 * The address of the approved corrections on the server.
 * @type {string}
 */
export const OVERRIDES_API = '/api/overrides';
/**
 * How long the start of the app waits for the corrections, in milliseconds; then it goes on without them.
 * @type {number}
 */
export const OVERRIDES_TIMEOUT_MS = 2500;

/**
 * Tell whether a value is a plain object.
 * @param {unknown} value Any value.
 * @returns {boolean} True for an object that is not null or an array.
 */
function isPlain(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read one text field, cut to a length.
 * @param {unknown} value The value.
 * @param {number} max The most characters.
 * @returns {string} The trimmed text, or '' when it is not text.
 */
function textOf(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/**
 * Read one approved correction: a day of approval and at least one field of the right shape.
 * @param {unknown} value The entry of the file.
 * @returns {OwnerFacts | null} The correction, or null when it cannot be used.
 */
export function cleanOwnerFacts(value) {
  if (!isPlain(value)) return null;
  /** @type {Record<string, unknown>} */
  const given = /** @type {Record<string, unknown>} */ (value);
  /** @type {string} */
  const at = typeof given.at === 'string' && /^\d{4}-\d\d-\d\d$/.test(given.at) ? given.at : '';
  if (!at) return null;
  /** @type {string} */
  const hours = textOf(given.hours, 300);
  /** @type {Closure[]} */
  const closures = Array.isArray(given.closures)
    ? given.closures.filter((range) => isPlain(range) && /^\d{4}-\d\d-\d\d$/.test(String(range.from)) && /^\d{4}-\d\d-\d\d$/.test(String(range.to)) && String(range.from) <= String(range.to)).slice(0, 4).map((range) => ({ from: String(range.from), to: String(range.to) }))
    : [];
  /** @type {string} */
  const phone = /^\+?[\d\s().-]{6,25}$/.test(textOf(given.phone, 30)) ? textOf(given.phone, 30) : '';
  /** @type {string} */
  const website = /^https?:\/\/[^\s"'<>]+$/i.test(textOf(given.website, 200)) ? textOf(given.website, 200) : '';
  /** @type {Offer | null} */
  let offer = null;
  if (isPlain(given.offer)) {
    /** @type {Record<string, unknown>} */
    const raw = /** @type {Record<string, unknown>} */ (given.offer);
    if (raw.level === 'vegan' || raw.level === 'vegetarian' || raw.level === 'options') {
      offer = { level: raw.level, dishes: Array.isArray(raw.dishes) ? raw.dishes.map((dish) => textOf(dish, 60)).filter(Boolean).slice(0, 5) : [] };
    }
  }
  if (!hours && !closures.length && !phone && !website && !offer) return null;
  return { at, hours: hours && parseHours(hours).ok ? hours : '', closures, phone, website, offer };
}

/**
 * Read the file of approved corrections into usable entries.
 * @param {unknown} file The file, of any shape ({updatedAt, venues: {id: entry}}).
 * @returns {Map<string, OwnerFacts>} The corrections by venue id.
 */
export function cleanOverrides(file) {
  /** @type {Map<string, OwnerFacts>} */
  const found = new Map();
  if (!isPlain(file) || !isPlain(/** @type {Record<string, unknown>} */ (file).venues)) return found;
  for (const [id, entry] of Object.entries(/** @type {Record<string, unknown>} */ (/** @type {Record<string, unknown>} */ (file).venues))) {
    if (!/^[nwr]\d+$/.test(id)) continue;
    /** @type {OwnerFacts | null} */
    const facts = cleanOwnerFacts(entry);
    if (facts) found.set(id, facts);
  }
  return found;
}

/**
 * Apply one approved correction to a real venue: its hours, phone and website replace those of the data, its offer
 * sets the kind and the diet tags that say it (so the map, the filters and the diet fit follow), and venue.owner
 * keeps it for the label 店家提供.
 * @param {Venue} venue A real venue (changed in place).
 * @param {OwnerFacts} facts The correction.
 * @returns {void}
 */
export function applyOwnerFacts(venue, facts) {
  if (!venue.osm) return;
  venue.owner = facts;
  if (facts.hours) {
    venue.osm.hoursRaw = facts.hours;
    venue.parsed = parseHours(facts.hours);
  }
  if (facts.phone) venue.osm.phone = facts.phone;
  if (facts.website) venue.osm.website = facts.website;
  if (facts.offer) {
    /** @type {import('./store.js').OsmFacts} */
    const osm = venue.osm;
    if (facts.offer.level === 'vegan') {
      venue.kind = 'vegan';
      osm.vegan = 'only';
      osm.veg = 'only';
    } else if (facts.offer.level === 'vegetarian') {
      venue.kind = 'vegetarian';
      osm.veg = 'only';
      if (osm.vegan === 'only') osm.vegan = 'yes';
    } else {
      venue.kind = 'options';
      venue.level = 'yes';
      if (!osm.veg || osm.veg === 'only' || osm.veg === 'no') osm.veg = 'yes';
      if (osm.vegan === 'only') osm.vegan = 'yes';
    }
    osm.dietOther = '';
  }
}

/**
 * Apply the corrections to the venues they name.
 * @param {Venue[]} venues The real venues.
 * @param {Map<string, OwnerFacts>} corrections The corrections by venue id.
 * @returns {number} How many venues took one.
 */
export function applyOverrides(venues, corrections) {
  /** @type {number} */
  let applied = 0;
  for (const venue of venues) {
    /** @type {OwnerFacts | undefined} */
    const facts = corrections.get(venue.id);
    if (facts && venue.source === 'osm') {
      applyOwnerFacts(venue, facts);
      applied += 1;
    }
  }
  return applied;
}

/**
 * Give the closure of a venue's owner that covers a day, if any.
 * @param {Venue} venue The venue.
 * @param {string} day The Paris day, YYYY-MM-DD.
 * @returns {Closure | null} The closure, or null.
 */
export function closureOn(venue, day) {
  /** @type {OwnerFacts | undefined} */
  const facts = venue.owner;
  return (facts && facts.closures.find((range) => range.from <= day && day <= range.to)) || null;
}

/**
 * Give the closures of a venue's owner that are not over yet.
 * @param {Venue} venue The venue.
 * @param {string} day The Paris day, YYYY-MM-DD.
 * @returns {Closure[]} The closures that end on that day or later.
 */
export function closuresAhead(venue, day) {
  return venue.owner ? venue.owner.closures.filter((range) => range.to >= day) : [];
}

/**
 * Fetch the approved corrections from the server with a short time limit; a slow, missing or broken answer gives
 * none, silently.
 * @param {string} base The address of the server ('' for the same origin).
 * @param {Fetcher} [fetcher] The fetch to use; the browser's by default.
 * @returns {Promise<Map<string, OwnerFacts>>} The corrections by venue id.
 */
export async function readOverrides(base, fetcher) {
  /** @type {AbortController} */
  const controller = new AbortController();
  /** @type {ReturnType<typeof setTimeout>} */
  const timer = setTimeout(() => controller.abort(), OVERRIDES_TIMEOUT_MS);
  try {
    /** @type {Response} */
    const response = await (fetcher || ((url, init) => fetch(url, init)))(`${base}${OVERRIDES_API}`, { signal: controller.signal });
    return response.ok ? cleanOverrides(await response.json()) : new Map();
  } catch (error) {
    return new Map();
  } finally {
    clearTimeout(timer);
  }
}
