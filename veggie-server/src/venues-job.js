/**
 * The daily venue list: one Overpass query a day, run by the server for everyone, so users never call OpenStreetMap
 * services. The answer is normalised exactly as veggie-map/tools/fetch_osm.py writes data/osm-venues.json
 * (src/venues.js), checked, and kept on disk as the last good list; GET /api/venues serves it (src/app.js).
 *
 * Overpass usage policy (https://wiki.openstreetmap.org/wiki/Overpass_API#Public_Overpass_API_instances, and
 * https://dev.overpass-api.de/overpass-doc/en/preface/commons.html): one query a day, a User-Agent naming the app, a
 * server-side timeout in the query and a client timeout, at most 3 attempts a day, a pause after a failure (longer
 * after the second, and Retry-After when given), and the second public instance only after the first failed.
 *
 * Sanity guard: an empty list, a list more than VENUES_MAX_SHRINK_PERCENT (10) smaller than the last good one, or a
 * list that fails validation is not served; the last good list stays and the reason is logged. A change log keeps the
 * ids added, removed and changed per day for 30 days.
 */

/**
 * @typedef {import('./venues.js').Venue} Venue
 * @typedef {import('./venues.js').Places} Places
 * @typedef {import('./poller.js').Timers} Timers
 * @typedef {{updatedAt: string, source: string, count: number, osmBase: string, attribution: string}} ListMeta
 * @typedef {{meta: ListMeta, venues: Venue[]}} List The body of GET /api/venues, also the file on disk.
 * @typedef {{list: List, body: string, gzip: Buffer, etag: string, gzipEtag: string}} Served The list ready to send.
 * @typedef {{day: string, at: string, osmBase: string, count: number, added: string[], removed: string[],
 *   changed: string[]}} ChangeDay One day of the change log.
 * @typedef {{day: string, attempts: number, nextAt: number, done: boolean, last: string}} DayState What the job did
 *   today (Paris day), kept on disk so a restart cannot add attempts.
 * @typedef {{ok: boolean, status: number, retryAfter: number, answer: unknown, error: string}} Fetched One attempt.
 * @typedef {'off' | 'early' | 'waiting' | 'done' | 'limit' | 'busy' | 'updated' | 'rejected' | 'failed'} TickResult
 * @typedef {(url: string, init: {method: string, headers: Record<string, string>, body: string,
 *   signal: AbortSignal}) => Promise<{status: number, ok: boolean, headers: {get: (name: string) => string | null},
 *   text: () => Promise<string>}>} OverpassFetch
 * @typedef {{enabled: boolean, hour: number, timeZone: string, file: string, changesFile: string, stateFile: string,
 *   seedFile: string, mapDir: string, urls: string[], timeoutMs: number, maxShrinkPercent: number}} JobSettings
 * @typedef {{settings: JobSettings, fetch?: OverpassFetch, timers?: Timers, log?: (line: string) => void,
 *   places?: Places}} JobOptions
 * @typedef {{start: () => void, stop: () => void, tick: () => Promise<TickResult>, served: () => Served | null,
 *   changes: () => ChangeDay[], stats: () => Record<string, unknown>}} VenuesJob
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { localMinutes, realTimers } from './poller.js';
import { answerProblem, buildQuery, listProblem, loadPlaces, normaliseAll } from './venues.js';

/**
 * The source line of the list.
 * @type {string}
 */
export const VENUES_SOURCE = 'OpenStreetMap contributors (ODbL)';
/**
 * The User-Agent sent to Overpass: names the app, nothing about any person.
 * @type {string}
 */
export const USER_AGENT = 'veggie-map-server/0.1 (daily refresh of a vegetarian venue map; one query a day)';
/**
 * The most Overpass attempts in one Paris day, whatever happens.
 * @type {number}
 */
export const MAX_ATTEMPTS = 3;
/**
 * How many days the change log keeps.
 * @type {number}
 */
export const KEEP_DAYS = 30;
/**
 * The pause after the first and after the second failed attempt, in milliseconds.
 * @type {number[]}
 */
export const BACKOFF_MS = [10 * 60000, 60 * 60000];
/**
 * The longest pause a Retry-After header can ask for, in milliseconds.
 * @type {number}
 */
const MAX_BACKOFF_MS = 3 * 3600000;
/**
 * How often the job looks at the clock, in milliseconds (no network call unless an attempt is due).
 * @type {number}
 */
const CHECK_EVERY_MS = 5 * 60000;

/**
 * Give the calendar day of a time in a time zone.
 * @param {number} ms The time.
 * @param {string} timeZone An IANA zone.
 * @returns {string} The day as YYYY-MM-DD.
 */
export function localDay(ms, timeZone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

/**
 * Compare two lists by id.
 * @param {Venue[]} before The last good list.
 * @param {Venue[]} after The new list.
 * @returns {{added: string[], removed: string[], changed: string[]}} Sorted ids.
 */
export function diffLists(before, after) {
  /** @type {Map<string, string>} */
  const old = new Map(before.map((venue) => [String(venue.id), JSON.stringify(venue)]));
  /** @type {Map<string, string>} */
  const now = new Map(after.map((venue) => [String(venue.id), JSON.stringify(venue)]));
  /** @type {string[]} */
  const added = [...now.keys()].filter((id) => !old.has(id)).sort();
  /** @type {string[]} */
  const removed = [...old.keys()].filter((id) => !now.has(id)).sort();
  /** @type {string[]} */
  const changed = [...now.keys()].filter((id) => old.has(id) && old.get(id) !== now.get(id)).sort();
  return { added, removed, changed };
}

/**
 * Keep the change log entries of the last KEEP_DAYS days, newest first.
 * @param {ChangeDay[]} days The entries.
 * @param {string} today The current day, YYYY-MM-DD.
 * @returns {ChangeDay[]} The entries kept.
 */
export function trimChanges(days, today) {
  /** @type {number} */
  const oldest = Date.parse(`${today}T00:00:00Z`) - (KEEP_DAYS - 1) * 86400000;
  return days.filter((entry) => Date.parse(`${entry.day}T00:00:00Z`) >= oldest).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/**
 * Tell whether a new list may replace the last good one.
 * @param {number} before The count of the last good list (0 when there is none).
 * @param {Venue[]} venues The new list.
 * @param {string} bbox The query box.
 * @param {number} maxShrinkPercent The largest drop allowed, in percent.
 * @returns {string} '' when it may, else why not.
 */
export function guardProblem(before, venues, bbox, maxShrinkPercent) {
  if (!venues.length) return 'empty list';
  if (before > 0 && venues.length < before * (1 - maxShrinkPercent / 100)) return `list shrinks from ${before} to ${venues.length}, more than ${maxShrinkPercent}%`;
  /** @type {string} */
  const invalid = listProblem(venues, bbox);
  return invalid ? `validation failed: ${invalid}` : '';
}

/**
 * Prepare a list for sending: the JSON text, its gzip and a strong ETag for each.
 * @param {List} list The list.
 * @returns {Served} The prepared list.
 */
export function prepare(list) {
  /** @type {string} */
  const body = JSON.stringify(list);
  /** @type {string} */
  const hash = createHash('sha256').update(body).digest('base64url').slice(0, 27);
  return { list, body, gzip: gzipSync(body), etag: `"${hash}"`, gzipEtag: `"${hash}-gz"` };
}

/**
 * Read a JSON file, or nothing.
 * @param {string} file The path ('' for none).
 * @returns {unknown} The value, or null when missing or broken.
 */
function readJson(file) {
  if (!file || !existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Write a file in one step (a temporary file renamed over it), so a crash never leaves half a list.
 * @param {string} file The path.
 * @param {string} text The content.
 * @returns {void}
 */
function writeAtomic(file, text) {
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  /** @type {string} */
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, file);
}

/**
 * Read a list file: the job's own file ({meta: {updatedAt...}, venues}) or the bundled osm-venues.json
 * ({meta: {fetched, osmBase...}, venues}).
 * @param {unknown} value The decoded file.
 * @returns {List | null} The list, or null when it has no venues.
 */
export function listOf(value) {
  if (!value || typeof value !== 'object') return null;
  /** @type {Record<string, unknown>} */
  const file = /** @type {Record<string, unknown>} */ (value);
  /** @type {Record<string, unknown>} */
  const meta = file.meta && typeof file.meta === 'object' ? /** @type {Record<string, unknown>} */ (file.meta) : {};
  if (!Array.isArray(file.venues) || !file.venues.length) return null;
  /** @type {Venue[]} */
  const venues = /** @type {Venue[]} */ (file.venues);
  /** @type {string} */
  const updatedAt = String(meta.updatedAt || meta.fetched || '');
  return { meta: { updatedAt, source: VENUES_SOURCE, count: venues.length, osmBase: String(meta.osmBase || ''), attribution: '© OpenStreetMap contributors' }, venues };
}

/**
 * Read a Retry-After header as seconds.
 * @param {string | null} value The header.
 * @param {number} nowMs The current time.
 * @returns {number} Seconds (0 when absent or unreadable).
 */
export function retryAfterSeconds(value, nowMs) {
  if (!value) return 0;
  if (/^\d+$/.test(value.trim())) return Number(value.trim());
  /** @type {number} */
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, Math.round((at - nowMs) / 1000)) : 0;
}

/**
 * Send the query to one Overpass instance.
 * @param {OverpassFetch} doFetch The fetch function.
 * @param {string} url The interpreter URL.
 * @param {string} query The Overpass QL.
 * @param {number} timeoutMs The client timeout.
 * @param {number} nowMs The current time (for a dated Retry-After).
 * @returns {Promise<Fetched>} The outcome; never throws.
 */
export async function askOverpass(doFetch, url, query, timeoutMs, nowMs) {
  try {
    /** @type {Awaited<ReturnType<OverpassFetch>>} */
    const response = await doFetch(url, {
      method: 'POST',
      headers: { 'user-agent': USER_AGENT, 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', accept: 'application/json' },
      body: new URLSearchParams({ data: query }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    /** @type {string} */
    const text = await response.text();
    if (!response.ok) return { ok: false, status: response.status, retryAfter: retryAfterSeconds(response.headers.get('retry-after'), nowMs), answer: null, error: `http ${response.status}` };
    /** @type {unknown} */
    let answer;
    try {
      answer = JSON.parse(text);
    } catch {
      return { ok: false, status: response.status, retryAfter: 0, answer: null, error: 'not json' };
    }
    /** @type {string} */
    const problem = answerProblem(answer);
    if (problem) return { ok: false, status: response.status, retryAfter: 0, answer: null, error: `malformed answer: ${problem}` };
    return { ok: true, status: response.status, retryAfter: 0, answer, error: '' };
  } catch (error) {
    return { ok: false, status: 0, retryAfter: 0, answer: null, error: `network: ${error instanceof Error ? error.name : 'error'}` };
  }
}

/**
 * Make the daily job. It loads the last good list (or the bundled seed) at once, so GET /api/venues can answer even
 * when the job is off.
 * @param {JobOptions} options The settings and, for tests, a fetch, timers, a log and the polygons.
 * @returns {VenuesJob} The job.
 */
export function createVenuesJob(options) {
  /** @type {JobSettings} */
  const settings = options.settings;
  /** @type {Timers} */
  const timers = options.timers || realTimers();
  /** @type {OverpassFetch} */
  const doFetch = options.fetch || /** @type {OverpassFetch} */ (/** @type {unknown} */ (globalThis.fetch));
  /** @type {(line: string) => void} */
  const log = options.log || ((line) => console.log(line));
  /** @type {(ms: number) => number} */
  const minutesAt = localMinutes(settings.timeZone);
  /** @type {Places | null} */
  let places = options.places || null;
  /** @type {List | null} */
  const initial = listOf(readJson(settings.file)) || listOf(readJson(settings.seedFile));
  /** @type {Served | null} */
  let current = initial ? prepare(initial) : null;
  /** @type {ChangeDay[]} */
  let changeLog = Array.isArray(readJson(settings.changesFile)) ? /** @type {ChangeDay[]} */ (readJson(settings.changesFile)) : [];
  /** @type {DayState} */
  let state = { day: '', attempts: 0, nextAt: 0, done: false, last: '', ...(/** @type {Partial<DayState>} */ (readJson(settings.stateFile) || {})) };
  /** @type {unknown} */
  let timer = null;
  /** @type {boolean} */
  let running = false;
  /** @type {boolean} */
  let stopped = true;

  /**
   * Save the day's state.
   * @returns {void}
   */
  function saveState() {
    if (settings.stateFile) writeAtomic(settings.stateFile, JSON.stringify(state));
  }

  /**
   * Accept a new list: write it, log the changes, serve it.
   * @param {Venue[]} venues The new list.
   * @param {string} osmBase The OSM base time of the answer.
   * @param {number} nowMs The current time.
   * @returns {void}
   */
  function accept(venues, osmBase, nowMs) {
    /** @type {string} */
    const at = new Date(nowMs).toISOString();
    /** @type {List} */
    const list = { meta: { updatedAt: at, source: VENUES_SOURCE, count: venues.length, osmBase, attribution: '© OpenStreetMap contributors' }, venues };
    /** @type {{added: string[], removed: string[], changed: string[]}} */
    const diff = diffLists(current ? current.list.venues : [], venues);
    writeAtomic(settings.file, JSON.stringify(list));
    changeLog = trimChanges([{ day: state.day, at, osmBase, count: venues.length, ...diff }, ...changeLog], state.day);
    if (settings.changesFile) writeAtomic(settings.changesFile, JSON.stringify(changeLog));
    current = prepare(list);
    log(`venues: updated, ${venues.length} venues (OSM base ${osmBase}); ${diff.added.length} added, ${diff.removed.length} removed, ${diff.changed.length} changed`);
  }

  /**
   * Run one attempt if one is due: the hour is reached, today has no good result yet, fewer than 3 attempts were made
   * and the pause after a failure is over.
   * @returns {Promise<TickResult>} What happened.
   */
  async function tick() {
    if (!settings.enabled) return 'off';
    if (running) return 'busy';
    /** @type {number} */
    const nowMs = timers.now();
    /** @type {string} */
    const day = localDay(nowMs, settings.timeZone);
    if (state.day !== day) state = { day, attempts: 0, nextAt: 0, done: false, last: '' };
    if (state.done) return 'done';
    if (state.attempts >= MAX_ATTEMPTS) return 'limit';
    if (minutesAt(nowMs) < settings.hour * 60) return 'early';
    if (nowMs < state.nextAt) return 'waiting';
    running = true;
    try {
      if (!places) places = loadPlaces(settings.mapDir);
      /** @type {string} */
      const url = settings.urls[state.attempts === 1 && settings.urls.length > 1 ? 1 : 0];
      state.attempts += 1;
      saveState();
      /** @type {Fetched} */
      const fetched = await askOverpass(doFetch, url, buildQuery(places.bbox), settings.timeoutMs, nowMs);
      /** @type {number} */
      const doneMs = timers.now();
      if (!fetched.ok) {
        /** @type {number} */
        const pause = Math.min(MAX_BACKOFF_MS, Math.max(BACKOFF_MS[Math.min(state.attempts - 1, BACKOFF_MS.length - 1)], fetched.retryAfter * 1000));
        state.nextAt = doneMs + pause;
        state.last = `failed: ${fetched.error} from ${new URL(url).host}`;
        saveState();
        log(`venues: attempt ${state.attempts}/${MAX_ATTEMPTS} ${state.last}; ${state.attempts < MAX_ATTEMPTS ? `next try in ${Math.round(pause / 60000)} min` : 'no more tries today, keeping the last good list'}`);
        return 'failed';
      }
      /** @type {Record<string, unknown>} */
      const answer = /** @type {Record<string, unknown>} */ (fetched.answer);
      /** @type {Venue[]} */
      const venues = normaliseAll(/** @type {import('./venues.js').Element[]} */ (answer.elements), places);
      /** @type {string} */
      const osmBase = String((/** @type {Record<string, unknown>} */ (answer.osm3s)).timestamp_osm_base);
      /** @type {string} */
      const problem = guardProblem(current ? current.list.venues.length : 0, venues, places.bbox, settings.maxShrinkPercent);
      state.done = true;
      if (problem) {
        state.last = `rejected: ${problem}`;
        saveState();
        log(`venues: new list not served (${problem}); keeping the last good list of ${current ? current.list.venues.length : 0}`);
        return 'rejected';
      }
      accept(venues, osmBase, doneMs);
      state.last = `updated: ${venues.length}`;
      saveState();
      return 'updated';
    } catch (error) {
      state.nextAt = timers.now() + BACKOFF_MS[0];
      state.last = `error: ${error instanceof Error ? error.message : String(error)}`;
      saveState();
      log(`venues: ${state.last}`);
      return 'failed';
    } finally {
      running = false;
    }
  }

  /**
   * Look at the clock now and then: run tick(), then wait CHECK_EVERY_MS (or less when an attempt falls due sooner).
   * @returns {void}
   */
  function loop() {
    if (stopped) return;
    tick().finally(() => {
      if (stopped) return;
      /** @type {number} */
      const untilNext = state.nextAt > timers.now() ? state.nextAt - timers.now() : CHECK_EVERY_MS;
      timer = timers.setTimeout(loop, Math.max(1000, Math.min(CHECK_EVERY_MS, untilNext)));
    });
  }

  return {
    /**
     * Start looking at the clock (nothing happens when VENUES_ENABLED=0).
     * @returns {void}
     */
    start() {
      if (!settings.enabled) {
        log('venues: VENUES_ENABLED=0, no Overpass query; serving the last good list');
        return;
      }
      stopped = false;
      loop();
    },
    /**
     * Stop the clock loop; an attempt already on its way finishes.
     * @returns {void}
     */
    stop() {
      stopped = true;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
    },
    tick,
    served: () => current,
    changes: () => changeLog,
    stats: () => ({ enabled: settings.enabled, hour: settings.hour, count: current ? current.list.venues.length : 0, updatedAt: current ? current.list.meta.updatedAt : null, today: { ...state } }),
  };
}
