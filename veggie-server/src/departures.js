/**
 * The next-departures proxy: asks PRIM stop-monitoring for one stop, with the API key in the apikey header (the key
 * never reaches the browser), keeps each answer in memory for 30 to 60 seconds, counts the calls of each day (an
 * optional cap of our own, off by default), and falls back to the last answer (marked stale) when PRIM fails.
 */

/**
 * @typedef {import('./siri.js').Departures} Departures
 * @typedef {{status: number, body: Record<string, unknown>}} Reply What the route should send.
 * @typedef {{at: number, data: Departures}} CacheEntry One kept answer and when it was fetched (ms).
 * @typedef {{used: number, limit: number, day: string}} Quota The calls made to PRIM today (UTC) and the cap of our own
 *   (0 = none).
 * @typedef {(url: string, init: {headers: Record<string, string>, signal: AbortSignal}) => Promise<{status: number,
 *   ok: boolean, json: () => Promise<unknown>}>} FetchLike The part of fetch the proxy uses.
 * @typedef {{get: (stop: unknown, now: Date) => Promise<Reply>, quota: (now: Date) => Quota, configured: boolean,
 *   cacheSize: () => number}} DeparturesService
 * @typedef {{apiKey: string, baseUrl: string, cacheSeconds: number, dailyLimit: number, timeoutMs: number,
 *   fetch?: FetchLike}} DeparturesOptions
 */

import { parseStopMonitoring, monitoringRef } from './siri.js';
import { utcDay } from './hash.js';

/**
 * Make the proxy.
 * @param {DeparturesOptions} options The PRIM key ('' when none), endpoint, cache time, daily budget, timeout and,
 *   for tests, a fetch stand-in.
 * @returns {DeparturesService} The service.
 */
export function createDepartures(options) {
  /** @type {FetchLike} */
  const doFetch = options.fetch || /** @type {FetchLike} */ (/** @type {unknown} */ (globalThis.fetch));
  /** @type {Map<string, CacheEntry>} */
  const cache = new Map();
  /** @type {Map<string, Promise<Reply>>} */
  const pending = new Map();
  /** @type {Quota} */
  const counter = { used: 0, limit: options.dailyLimit, day: '' };

  /**
   * Give today's quota counter, starting again at 0 on a new UTC day.
   * @param {Date} now The current time.
   * @returns {Quota} The counter (a copy).
   */
  function quota(now) {
    /** @type {string} */
    const day = utcDay(now);
    if (counter.day !== day) {
      counter.day = day;
      counter.used = 0;
    }
    return { ...counter };
  }

  /**
   * Answer with the kept data of a stop marked stale, or with an error when nothing is kept.
   * @param {string} ref The MonitoringRef.
   * @param {number} status The error status to use when nothing is kept.
   * @param {string} error The error code.
   * @returns {Reply} The reply.
   */
  function staleOr(ref, status, error) {
    /** @type {CacheEntry | undefined} */
    const kept = cache.get(ref);
    if (kept) return { status: 200, body: { ...kept.data, stale: true, error } };
    return { status, body: { error } };
  }

  /**
   * Ask PRIM for one stop and keep the answer.
   * @param {string} ref The MonitoringRef.
   * @param {string} stop The stop id as the app sent it.
   * @param {Date} now The current time.
   * @returns {Promise<Reply>} The reply.
   */
  async function fetchStop(ref, stop, now) {
    quota(now); /* roll the counter over to today before counting this call */
    counter.used += 1;
    /** @type {string} */
    const url = `${options.baseUrl}?MonitoringRef=${encodeURIComponent(ref)}`;
    /** @type {AbortSignal} */
    const signal = AbortSignal.timeout(options.timeoutMs);
    try {
      /** @type {{status: number, ok: boolean, json: () => Promise<unknown>}} */
      const response = await doFetch(url, { headers: { apikey: options.apiKey, accept: 'application/json' }, signal });
      if (response.status === 429) return staleOr(ref, 503, 'upstream_quota');
      if (response.status === 401 || response.status === 403) return staleOr(ref, 503, 'upstream_auth');
      if (!response.ok) return staleOr(ref, 502, 'upstream_error');
      /** @type {Departures} */
      const data = parseStopMonitoring(await response.json(), stop, now);
      cache.set(ref, { at: now.getTime(), data });
      return { status: 200, body: { ...data, stale: false } };
    } catch {
      return staleOr(ref, 502, 'upstream_unreachable');
    }
  }

  /**
   * Give the next departures of a stop.
   * @param {unknown} stop The stop id from the query.
   * @param {Date} now The current time.
   * @returns {Promise<Reply>} 200 with departures, 400 for a bad id, 503 without key or budget, 502 when PRIM fails
   *   and nothing is kept.
   */
  async function get(stop, now) {
    if (!options.apiKey) return { status: 503, body: { error: 'no_key', message: 'PRIM_API_KEY is not set on the server' } };
    /** @type {string | null} */
    const ref = monitoringRef(stop);
    if (!ref) return { status: 400, body: { error: 'bad_stop' } };
    /** @type {CacheEntry | undefined} */
    const kept = cache.get(ref);
    if (kept && now.getTime() - kept.at < options.cacheSeconds * 1000) return { status: 200, body: { ...kept.data, stop: String(stop), stale: false, cached: true } };
    /** @type {Promise<Reply> | undefined} */
    const running = pending.get(ref);
    if (running) return running;
    /* a cap of our own only when one is set (limit > 0); by default the calls are only counted */
    if (counter.limit > 0 && quota(now).used >= counter.limit) return staleOr(ref, 503, 'quota');
    if (cache.size > 5000) cache.clear();
    /** @type {Promise<Reply>} */
    const call = fetchStop(ref, String(stop), now).finally(() => pending.delete(ref));
    pending.set(ref, call);
    return call;
  }

  /**
   * Count the stops kept in the cache.
   * @returns {number} The number of entries.
   */
  function cacheSize() {
    return cache.size;
  }

  return { get, quota, configured: Boolean(options.apiKey), cacheSize };
}
