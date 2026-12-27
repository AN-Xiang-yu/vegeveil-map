/**
 * The central poller: the only part of the server that calls PRIM for real-time data. It fills the snapshot on its
 * own schedule, so the number of PRIM calls per day is set by the settings and by PRIM's quota, never by the number of
 * users. User requests only read the snapshot (served at once, even when old) and, in the hot and hybrid modes, mark
 * a stop as wanted; they never wait for PRIM and never cause a call themselves.
 *
 * Strategies:
 * - hot (default): one per-stop call (stop-monitoring) per wanted stop every POLL_STOP_SECONDS. A stop is wanted while
 *   a user asked for it in the last HOT_WINDOW_MINUTES; at most HOT_MAX_STOPS are kept, and when they are all taken a
 *   new stop waits for one to expire (its users see the timetable meanwhile). With STOP_AREAS_FILE, a platform is
 *   polled through its stop area: one call returns every line of the area, and every platform of it is filled.
 * - global: one whole-network call (estimated-timetable) every POLL_GLOBAL_SECONDS, parsed in a worker thread
 *   (src/global-worker.js). Not the default: on a real key the call answered an empty list; it needs IDFM's answer.
 * - hybrid: global, plus hot calls only for wanted stops that the global answer lacks.
 *
 * Keeping away from PRIM's limits (src/ratelimit.js), per API:
 * - calls at least 1 / PRIM_MAX_PER_SECOND apart (250 ms by default, under PRIM's 5 a second), at most
 *   PRIM_MAX_CONCURRENT (2) at once, one at a time per stop, a failed stop left alone for 10 s;
 * - pacing and levels from PRIM's headers on every answer: effectiveTTL = max(baseTTL, activeStops /
 *   allowedPerSecond); 80 % used: TTL doubled and only stops on screen (asked in the last ON_SCREEN_SECONDS); 95 % or
 *   the reserve: no automatic call until the reset;
 * - 429 for the day: no call to that API until the reset, never retried; 429 for the second: one retry after 1 to 2 s;
 * - a circuit breaker per API (5 failures in a row, or half of the calls in 30 s): 60 s without calls;
 * - PRIM_ENABLED=0, or the file PRIM_KILL_FILE existing, stops every call at once (checked before each one).
 * While no call is allowed, users get the last data (kept STALE_KEEP_MINUTES, marked stale) or the timetable.
 */

/**
 * @typedef {import('./config.js').Night} Night
 * @typedef {import('./snapshot.js').Snapshot} Snapshot
 * @typedef {import('./snapshot.js').Entry} Entry
 * @typedef {{now: () => number, setTimeout: (fn: () => void, ms: number) => unknown,
 *   clearTimeout: (handle: unknown) => void}} Timers
 * @typedef {(url: string, init: {headers: Record<string, string>, signal: AbortSignal}) => Promise<{status: number,
 *   ok: boolean, json: () => Promise<unknown>, headers?: {get: (name: string) => string | null}}>} PollFetch
 * @typedef {{load: (day: string) => {global: number, stop: number}, add: (day: string, kind: 'global' | 'stop')
 *   => void}} CallStore Where the day's call counts survive restarts (the SQLite store).
 * @typedef {{mode: 'global' | 'hot' | 'hybrid', apiKey: string, globalUrl: string, stopUrl: string,
 *   timeoutMs: number, globalTimeoutMs: number, globalSeconds: number, stopSeconds: number,
 *   hotWindowMinutes: number, hotMaxStops: number, maxPerSecond: number, night: Night | null, timeZone: string,
 *   worker: boolean, areasFile: string, quotaGlobal: number, quotaStop: number, snapshot: Snapshot,
 *   enabled?: boolean, killFile?: string, maxConcurrent?: number, onScreenSeconds?: number,
 *   staleKeepMinutes?: number, callStore?: CallStore, fetch?: PollFetch, timers?: Timers, random?: () => number,
 *   log?: (line: string) => void}} PollerOptions
 * @typedef {{requestedMs: number, fetchedMs: number, inFlight: boolean, retryAt: number, burstRetried: boolean}}
 *   HotStop
 * @typedef {{day: string, global: number, stop: number, failures: number, last429: string}} Calls
 * @typedef {{status: number, retryAfter: number, at: string, entries: import('./global.js').RawEntry[],
 *   visits: number, bytes: number, fetchMs: number, parseMs: number, indexMs: number, peakRss: number,
 *   error: string, rateLimit?: import('./ratelimit.js').RateLimit}} GlobalOutcome
 * @typedef {'' | 'off' | 'quota' | 'breaker' | 'full' | 'not_in_feed'} Reason Why a stop has no fresh data.
 * @typedef {{entry?: Entry, stale: boolean, pending: boolean, covered: boolean, reason: Reason}} Lookup What the
 *   snapshot holds for a stop: the entry and whether it is stale; pending when a poll for it is coming; covered false
 *   when no poll is coming (reason says why; the app then shows its own timetable).
 * @typedef {{start: () => void, stop: () => void, touch: (ref: string, nowMs: number) => void,
 *   lookup: (ref: string, nowMs: number) => Lookup, stats: (nowMs: number) => Record<string, unknown>,
 *   pollGlobal: () => Promise<GlobalOutcome>, hotTick: () => void, globalInterval: (nowMs: number) => number,
 *   stopInterval: (nowMs: number) => number, hotSize: () => number, inNight: (nowMs: number) => boolean,
 *   calls: (nowMs: number) => Calls, nextGlobalDelay: (nowMs: number) => number,
 *   hotSpacing: (nowMs: number) => number, keyOf: (ref: string) => string}} Poller
 */

import { Worker } from 'node:worker_threads';
import { readFileSync, existsSync } from 'node:fs';
import { utcDay } from './hash.js';
import { parseStopMonitoring } from './siri.js';
import { indexGlobal, entriesOf, rawEntry, areasOf } from './global.js';
import { PRIM_STOP_MONITORING } from './config.js';
import { createBudget, createBreaker, rateLimitOf } from './ratelimit.js';

/**
 * The longest wait between two global polls after failures, in milliseconds.
 * @type {number}
 */
const GLOBAL_BACKOFF_MAX_MS = 30 * 60000;
/**
 * A snapshot entry is stale when older than this many poll intervals.
 * @type {number}
 */
const STALE_INTERVALS = 3;
/**
 * How long a stop whose call failed is left alone, in milliseconds (the negative cache).
 * @type {number}
 */
const FAILED_PAUSE_MS = 10000;
/**
 * The longest single wait of the hot loop, so a pause is re-checked (kill switch, new day) at least this often.
 * @type {number}
 */
const MAX_TICK_MS = 60000;

/**
 * Give the default timers (the real clock).
 * @returns {Timers} Timers backed by Date.now and setTimeout; the handles do not keep the process alive.
 */
export function realTimers() {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => {
      /** @type {NodeJS.Timeout} */
      const handle = setTimeout(fn, ms);
      handle.unref();
      return handle;
    },
    clearTimeout: (handle) => clearTimeout(/** @type {NodeJS.Timeout} */ (handle)),
  };
}

/**
 * Count the minutes of the quiet hours.
 * @param {Night | null} night The quiet hours.
 * @returns {number} Minutes per day (0 when off).
 */
export function nightMinutes(night) {
  if (!night) return 0;
  return (night.end - night.start + 1440) % 1440;
}

/**
 * Compute how many whole-network calls a day the settings give.
 * @param {number} seconds The daytime interval.
 * @param {Night | null} night The quiet hours.
 * @returns {number} Calls per day, rounded up.
 */
export function plannedGlobalPerDay(seconds, night) {
  /** @type {number} */
  const quiet = nightMinutes(night);
  /** @type {number} */
  const quietCalls = night ? (quiet * 60) / Math.max(seconds, night.seconds) : 0;
  return Math.ceil(((1440 - quiet) * 60) / seconds + quietCalls);
}

/**
 * Compute the most per-stop calls a day the hot settings allow (every hot slot used all day), before PRIM's quota.
 * @param {number} maxStops HOT_MAX_STOPS.
 * @param {number} seconds POLL_STOP_SECONDS.
 * @param {number} maxPerSecond PRIM_MAX_PER_SECOND.
 * @param {Night | null} night The quiet hours.
 * @returns {number} Calls per day.
 */
export function plannedHotMaxPerDay(maxStops, seconds, maxPerSecond, night) {
  /** @type {number} */
  const quiet = nightMinutes(night);
  /** @type {number} */
  const dayRate = Math.min(maxStops / seconds, maxPerSecond);
  /** @type {number} */
  const nightRate = night ? Math.min(maxStops / Math.max(seconds, night.seconds), maxPerSecond) : dayRate;
  return Math.ceil(dayRate * (1440 - quiet) * 60 + nightRate * quiet * 60);
}

/**
 * Make a function that gives the local minutes after midnight of a time in a time zone.
 * @param {string} timeZone An IANA zone, for example Europe/Paris.
 * @returns {(ms: number) => number} The function.
 */
export function localMinutes(timeZone) {
  /** @type {Intl.DateTimeFormat} */
  const format = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return (ms) => {
    /** @type {Intl.DateTimeFormatPart[]} */
    const parts = format.formatToParts(new Date(ms));
    /** @type {number} */
    const hours = Number((parts.find((part) => part.type === 'hour') || { value: '0' }).value);
    /** @type {number} */
    const minutes = Number((parts.find((part) => part.type === 'minute') || { value: '0' }).value);
    return hours * 60 + minutes;
  };
}

/**
 * Give an empty global outcome.
 * @param {string} error The error code ('' for none).
 * @returns {GlobalOutcome} The outcome.
 */
function emptyOutcome(error) {
  return { status: 0, retryAfter: 0, at: '', entries: [], visits: 0, bytes: 0, fetchMs: 0, parseMs: 0, indexMs: 0, peakRss: 0, error };
}

/**
 * Make the poller.
 * @param {PollerOptions} options The settings, the snapshot to fill and, for tests, a fetch, timers and a random source.
 * @returns {Poller} The poller (not started).
 */
export function createPoller(options) {
  /** @type {Timers} */
  const timers = options.timers || realTimers();
  /** @type {PollFetch} */
  const doFetch = options.fetch || /** @type {PollFetch} */ (/** @type {unknown} */ (globalThis.fetch));
  /** @type {() => number} */
  const random = options.random || Math.random;
  /** @type {Snapshot} */
  const snapshot = options.snapshot;
  /** @type {(ms: number) => number} */
  const minutesAt = localMinutes(options.timeZone);
  /** @type {Map<string, HotStop>} */
  const hot = new Map();
  /** @type {Calls} */
  const counter = { day: '', global: 0, stop: 0, failures: 0, last429: '' };
  /** @type {Map<string, string> | undefined} */
  const areas = options.areasFile ? areasOf(readFileSync(options.areasFile, 'utf8')) : undefined;
  /** @type {number} */
  const maxConcurrent = options.maxConcurrent || 2;
  /** @type {number} */
  const onScreenMs = (options.onScreenSeconds || 90) * 1000;
  /** @type {number} */
  const staleKeepMs = (options.staleKeepMinutes || 30) * 60000;
  /** @type {import('./ratelimit.js').Budget} */
  const globalBudget = createBudget(options.quotaGlobal, options.log);
  /** @type {import('./ratelimit.js').Budget} */
  const stopBudget = createBudget(options.quotaStop, options.log);
  /** @type {import('./ratelimit.js').Breaker} */
  const globalBreaker = createBreaker();
  /** @type {import('./ratelimit.js').Breaker} */
  const stopBreaker = createBreaker();
  /** @type {boolean} */
  const usesGlobal = options.mode === 'global' || options.mode === 'hybrid';
  /** @type {boolean} */
  const usesHot = options.mode === 'hot' || options.mode === 'hybrid';
  /** @type {boolean} */
  let stopped = true;
  /** @type {unknown} */
  let globalTimer = null;
  /** @type {unknown} */
  let hotTimer = null;
  /** @type {number} */
  let globalFailures = 0;
  /** @type {number} */
  let lastGlobalOkMs = 0;
  /** @type {boolean} */
  let globalLoaded = false;
  /** @type {Record<string, unknown>} */
  let lastGlobal = {};
  /** @type {number} */
  let inFlight = 0;
  /** @type {number} */
  let refused = 0;
  /** @type {number} */
  let lastPrune = 0;
  /** @type {number} */
  let burstRetries = 0;
  /** @type {number} */
  let globalRetryUntil = 0;
  /** @type {number} */
  let lastStopCallMs = -Infinity;

  /**
   * Give today's call counter, starting again (from the stored counts, if any) on a new UTC day.
   * @param {number} nowMs The current time.
   * @returns {Calls} The counter (the live object).
   */
  function calls(nowMs) {
    /** @type {string} */
    const day = utcDay(new Date(nowMs));
    if (counter.day !== day) {
      /** @type {{global: number, stop: number}} */
      const stored = options.callStore ? options.callStore.load(day) : { global: 0, stop: 0 };
      counter.day = day;
      counter.global = stored.global;
      counter.stop = stored.stop;
      counter.failures = 0;
    }
    return counter;
  }

  /**
   * Count one PRIM call, in memory and in the store.
   * @param {'global' | 'stop'} kind Which service.
   * @param {number} nowMs The time.
   * @returns {void}
   */
  function count(kind, nowMs) {
    /** @type {Calls} */
    const today = calls(nowMs);
    today[kind] += 1;
    if (options.callStore) {
      try {
        options.callStore.add(today.day, kind);
      } catch {
        /* counting must never stop polling */
      }
    }
  }

  /**
   * Tell whether the kill switch is on (PRIM_ENABLED=0, or the kill file exists).
   * @returns {boolean} True when no call may be made.
   */
  function killed() {
    if (options.enabled === false) return true;
    return Boolean(options.killFile) && existsSync(/** @type {string} */ (options.killFile));
  }

  /**
   * Give the key a stop is polled and kept hot under: its stop area when the areas file knows it, else itself.
   * @param {string} ref The stop ref.
   * @returns {string} The key.
   */
  function keyOf(ref) {
    return (areas && areas.get(ref)) || ref;
  }

  /**
   * Tell whether a time falls in the quiet hours.
   * @param {number} nowMs The time.
   * @returns {boolean} True at night.
   */
  function inNight(nowMs) {
    /** @type {Night | null} */
    const night = options.night;
    if (!night) return false;
    /** @type {number} */
    const minute = minutesAt(nowMs);
    return night.start < night.end ? minute >= night.start && minute < night.end : minute >= night.start || minute < night.end;
  }

  /**
   * Give the current global interval.
   * @param {number} nowMs The time.
   * @returns {number} Seconds.
   */
  function globalInterval(nowMs) {
    return options.night && inNight(nowMs) ? Math.max(options.globalSeconds, options.night.seconds) : options.globalSeconds;
  }

  /**
   * Give the current per-stop interval (the base TTL), doubled when PRIM's quota is 80 % used.
   * @param {number} nowMs The time.
   * @returns {number} Seconds.
   */
  function stopInterval(nowMs) {
    /** @type {number} */
    const base = options.night && inNight(nowMs) ? Math.max(options.stopSeconds, options.night.seconds) : options.stopSeconds;
    return stopBudget.level(calls(nowMs).stop, nowMs) === 'tight' ? base * 2 : base;
  }

  /**
   * Run one whole-network poll in a worker thread.
   * @param {number} nowMs The time of the poll.
   * @returns {Promise<GlobalOutcome>} What the worker found.
   */
  function globalInWorker(nowMs) {
    return new Promise((resolve) => {
      /** @type {Worker} */
      const worker = new Worker(new URL('./global-worker.js', import.meta.url), {
        workerData: { url: options.globalUrl, apiKey: options.apiKey, timeoutMs: options.globalTimeoutMs, nowMs, areasFile: options.areasFile },
        resourceLimits: { maxOldGenerationSizeMb: 4096 },
      });
      /** @type {boolean} */
      let done = false;
      /**
       * Settle once.
       * @param {GlobalOutcome} outcome The result.
       * @returns {void}
       */
      function finish(outcome) {
        if (done) return;
        done = true;
        resolve(outcome);
      }
      worker.once('message', (outcome) => finish(/** @type {GlobalOutcome} */ (outcome)));
      worker.once('error', (error) => finish(emptyOutcome(error.name || 'worker')));
      worker.once('exit', () => finish(emptyOutcome('worker_exit')));
    });
  }

  /**
   * Run one whole-network poll in this thread (tests and small answers).
   * @param {number} nowMs The time of the poll.
   * @returns {Promise<GlobalOutcome>} What was found.
   */
  async function globalInline(nowMs) {
    /** @type {GlobalOutcome} */
    const outcome = emptyOutcome('');
    try {
      /** @type {Awaited<ReturnType<PollFetch>>} */
      const response = await doFetch(options.globalUrl, { headers: { apikey: options.apiKey, accept: 'application/json', 'accept-encoding': 'gzip' }, signal: AbortSignal.timeout(options.globalTimeoutMs) });
      outcome.status = response.status;
      outcome.rateLimit = rateLimitOf(response.headers);
      outcome.retryAfter = outcome.rateLimit.retryAfter;
      if (!response.ok) return outcome;
      /** @type {number} */
      const started = performance.now();
      /** @type {import('./global.js').GlobalIndex} */
      const index = indexGlobal(await response.json(), nowMs, areas);
      outcome.entries = entriesOf(index);
      outcome.at = index.at;
      outcome.visits = index.visits;
      outcome.indexMs = performance.now() - started;
    } catch (error) {
      outcome.error = error instanceof Error ? error.name : 'error';
    }
    return outcome;
  }

  /**
   * Run one whole-network poll and write the snapshot.
   * @returns {Promise<GlobalOutcome>} What was found (entries emptied once written).
   */
  async function pollGlobal() {
    /** @type {number} */
    const nowMs = timers.now();
    count('global', nowMs);
    /** @type {GlobalOutcome} */
    const outcome = options.worker ? await globalInWorker(nowMs) : await globalInline(nowMs);
    /** @type {number} */
    const writeStart = performance.now();
    /** @type {number} */
    const doneMs = timers.now();
    if (outcome.rateLimit) globalBudget.note(outcome.rateLimit, outcome.status, doneMs);
    if (outcome.status === 200 && !outcome.error) {
      snapshot.setGlobal(outcome.entries, outcome.at, doneMs);
      lastGlobalOkMs = doneMs;
      globalLoaded = true;
      globalFailures = 0;
      globalBreaker.success(doneMs);
      if (options.mode === 'hybrid') {
        for (const ref of hot.keys()) {
          if (snapshot.hasGlobal(ref)) {
            hot.delete(ref);
            snapshot.dropStop(ref);
          }
        }
      }
    } else {
      calls(nowMs).failures += 1;
      if (outcome.status === 429) {
        counter.last429 = new Date(nowMs).toISOString();
        /* a daily 429 already paused the budget; a per-second one waits Retry-After (at least 2 s) */
        globalRetryUntil = doneMs + Math.max(2, outcome.retryAfter) * 1000;
      } else {
        /* 401/403: the key is wrong or not subscribed; retry rarely */
        globalFailures = outcome.status === 401 || outcome.status === 403 ? 99 : globalFailures + 1;
        globalBreaker.failure(doneMs);
      }
    }
    /** @type {{global: number, stop: number}} */
    const size = snapshot.size();
    lastGlobal = {
      at: outcome.at || null, ok: outcome.status === 200 && !outcome.error, status: outcome.status, error: outcome.error || null,
      stops: outcome.entries.length, visits: outcome.visits, bytes: outcome.bytes, fetchMs: Math.round(outcome.fetchMs),
      parseMs: Math.round(outcome.parseMs), indexMs: Math.round(outcome.indexMs), workerPeakRss: outcome.peakRss,
      mainThreadMs: Math.round(performance.now() - writeStart), snapshotStops: size.global,
    };
    outcome.entries = [];
    return outcome;
  }

  /**
   * Give the wait before the next global poll: the interval, stretched by PRIM's quota (pacing, 80 % doubling),
   * longer after failures, and until the reset when no call is allowed.
   * @param {number} nowMs The time.
   * @returns {number} Milliseconds.
   */
  function nextGlobalDelay(nowMs) {
    /** @type {number} */
    const used = calls(nowMs).global;
    /** @type {number} */
    const pause = globalBudget.pauseLeft(used, nowMs);
    /* paused: wait for the reset, then work out the pace from the new figures */
    if (pause > 0) return Math.max(pause, globalRetryUntil - nowMs);
    /** @type {number} */
    const base = globalInterval(nowMs) * 1000 * (globalBudget.level(used, nowMs) === 'tight' ? 2 : 1);
    /** @type {number} */
    let delay = Math.max(base, Math.min(globalBudget.gapMs(used, nowMs), 86400000));
    if (globalFailures) delay = Math.max(delay, Math.min(GLOBAL_BACKOFF_MAX_MS, globalInterval(nowMs) * 1000 * 2 ** Math.min(globalFailures, 6)));
    return Math.max(delay, globalRetryUntil - nowMs);
  }

  /**
   * Schedule the next global poll; when it falls due, poll unless the kill switch or the breaker says no.
   * @param {number} delay Milliseconds from now.
   * @returns {void}
   */
  function scheduleGlobal(delay) {
    if (stopped) return;
    globalTimer = timers.setTimeout(() => {
      /** @type {number} */
      const started = timers.now();
      if (killed() || globalBudget.pauseLeft(calls(started).global, started) > 0 || !globalBreaker.allow(started)) {
        scheduleGlobal(Math.min(MAX_TICK_MS, Math.max(1000, globalBudget.pauseLeft(calls(started).global, started))));
        return;
      }
      pollGlobal().then(() => {
        /** @type {number} */
        const now = timers.now();
        scheduleGlobal(Math.max(0, nextGlobalDelay(started) - (now - started)));
      });
    }, delay);
  }

  /**
   * Write the departures of one per-stop answer: every platform it names, its stop area when known, and the stop
   * that was asked.
   * @param {string} ref The stop that was polled.
   * @param {unknown} json The answer.
   * @param {number} nowMs The time of the answer.
   * @returns {void}
   */
  function writeStopAnswer(ref, json, nowMs) {
    /** @type {import('./siri.js').Departures} */
    const whole = parseStopMonitoring(json, ref, new Date(nowMs));
    /** @type {import('./global.js').GlobalIndex} */
    const parts = indexGlobal(json, nowMs, areas);
    for (const [part, departures] of parts.stops) {
      if (part === ref) continue;
      /** @type {import('./global.js').RawEntry} */
      const entry = rawEntry(part, departures);
      snapshot.setStop(part, entry[1], entry[2], whole.at, nowMs);
    }
    /** @type {import('./global.js').RawEntry} */
    const own = rawEntry(ref, whole.departures);
    snapshot.setStop(ref, own[1], own[2], whole.at, nowMs);
  }

  /**
   * Ask PRIM for one hot stop and write the snapshot.
   * @param {string} ref The stop key.
   * @param {HotStop} state Its hot state.
   * @returns {Promise<void>} Resolves when done.
   */
  async function pollStop(ref, state) {
    /** @type {number} */
    const nowMs = timers.now();
    count('stop', nowMs);
    lastStopCallMs = nowMs;
    state.inFlight = true;
    state.fetchedMs = nowMs;
    state.retryAt = 0;
    inFlight += 1;
    try {
      /** @type {Awaited<ReturnType<PollFetch>>} */
      const response = await doFetch(`${options.stopUrl}?MonitoringRef=${encodeURIComponent(ref)}`, { headers: { apikey: options.apiKey, accept: 'application/json', 'accept-encoding': 'gzip' }, signal: AbortSignal.timeout(options.timeoutMs) });
      /** @type {number} */
      const doneMs = timers.now();
      /** @type {'ok' | 'daily' | 'burst'} */
      const kind = stopBudget.note(rateLimitOf(response.headers), response.status, doneMs);
      if (response.status === 200) {
        stopBreaker.success(doneMs);
        state.burstRetried = false;
        /** @type {unknown} */
        const json = await response.json();
        if (hot.has(ref)) writeStopAnswer(ref, json, doneMs);
      } else if (response.status === 429) {
        counter.last429 = new Date(doneMs).toISOString();
        calls(nowMs).failures += 1;
        /* per-second limit: one retry after 1 to 2 s; daily quota: the budget pauses the API, never retried */
        if (kind === 'burst' && !state.burstRetried) {
          state.burstRetried = true;
          state.retryAt = doneMs + 1000 + Math.floor(random() * 1000);
          burstRetries += 1;
          wakeAt(state.retryAt);
        }
      } else {
        calls(nowMs).failures += 1;
        stopBreaker.failure(doneMs);
        state.retryAt = doneMs + FAILED_PAUSE_MS;
      }
    } catch {
      /** @type {number} */
      const doneMs = timers.now();
      calls(nowMs).failures += 1;
      stopBreaker.failure(doneMs);
      state.retryAt = doneMs + FAILED_PAUSE_MS;
    } finally {
      state.inFlight = false;
      inFlight -= 1;
    }
  }

  /**
   * Drop from the hot set the stops nobody asked for within the window (the map is ordered by last request, oldest
   * first), and, once a minute, forget data older than STALE_KEEP_MINUTES.
   * @param {number} nowMs The time.
   * @returns {void}
   */
  function pruneHot(nowMs) {
    /** @type {number} */
    const windowMs = options.hotWindowMinutes * 60000;
    for (const [ref, state] of hot) {
      if (nowMs - state.requestedMs <= windowMs) break;
      hot.delete(ref);
    }
    if (nowMs - lastPrune >= 60000) {
      lastPrune = nowMs;
      snapshot.pruneStops(nowMs - staleKeepMs, (ref) => hot.has(keyOf(ref)));
    }
  }

  /**
   * Tell whether a hot stop is refreshed at the current level (at 80 % used, only stops on screen are).
   * @param {HotStop} state The stop.
   * @param {number} nowMs The time.
   * @returns {boolean} True when it is.
   */
  function refreshed(state, nowMs) {
    return stopBudget.level(calls(nowMs).stop, nowMs) !== 'tight' || nowMs - state.requestedMs <= onScreenMs;
  }

  /**
   * Give the spacing between two per-stop calls now: effectiveTTL / activeStops, never under 1 / PRIM_MAX_PER_SECOND,
   * and never under what PRIM's remaining quota allows (1 / allowedPerSecond).
   * @param {number} nowMs The time.
   * @returns {number} Milliseconds.
   */
  function hotSpacing(nowMs) {
    /** @type {number} */
    let active = 0;
    for (const state of hot.values()) if (refreshed(state, nowMs)) active += 1;
    /** @type {number} */
    const even = (stopInterval(nowMs) * 1000) / Math.max(1, active);
    return Math.min(MAX_TICK_MS, Math.max(1000 / options.maxPerSecond, even, stopBudget.gapMs(calls(nowMs).stop, nowMs)));
  }

  /**
   * Schedule the next hot step.
   * @param {number} delay Milliseconds from now.
   * @returns {void}
   */
  function scheduleHot(delay) {
    hotTimer = timers.setTimeout(hotTick, Math.max(0, Math.min(MAX_TICK_MS, delay)));
  }

  /**
   * Bring the next hot step forward to a time (a new stop, a burst retry), never closer to the last call than
   * 1 / PRIM_MAX_PER_SECOND nor than the quota allows.
   * @param {number} atMs The wanted time.
   * @returns {void}
   */
  function wakeAt(atMs) {
    if (stopped) return;
    /** @type {number} */
    const nowMs = timers.now();
    /** @type {number} */
    const earliest = Math.max(atMs, lastStopCallMs + Math.max(1000 / options.maxPerSecond, Math.min(MAX_TICK_MS, stopBudget.gapMs(calls(nowMs).stop, nowMs))));
    if (hotTimer !== null) timers.clearTimeout(hotTimer);
    scheduleHot(earliest - nowMs);
  }

  /**
   * One step of the hot loop: drop expired stops, schedule the next step, and call PRIM for the stop that waited
   * longest if one is due and every guard (kill switch, quota, breaker, concurrency) allows it.
   * @returns {void}
   */
  function hotTick() {
    hotTimer = null;
    if (stopped) return;
    /** @type {number} */
    const nowMs = timers.now();
    pruneHot(nowMs);
    if (!hot.size) {
      /* nothing to poll: wake once a minute only while old data is left to forget */
      if (snapshot.size().stop) scheduleHot(MAX_TICK_MS);
      return;
    }
    if (killed()) return scheduleHot(5000);
    /** @type {number} */
    const pause = stopBudget.pauseLeft(calls(nowMs).stop, nowMs);
    if (pause > 0) return scheduleHot(pause);
    /** @type {number} */
    const spacing = hotSpacing(nowMs);
    scheduleHot(spacing);
    if (inFlight >= maxConcurrent) return;
    /** @type {number} */
    const dueBefore = nowMs - stopInterval(nowMs) * 1000 + spacing / 2;
    /** @type {string} */
    let pick = '';
    /** @type {HotStop | null} */
    let pickState = null;
    for (const [ref, state] of hot) {
      if (state.inFlight || !refreshed(state, nowMs)) continue;
      /** @type {boolean} */
      const retry = state.retryAt > 0 && state.burstRetried && nowMs >= state.retryAt;
      if (state.retryAt > nowMs || (!retry && state.fetchedMs > dueBefore)) continue;
      if (retry) {
        pick = ref;
        pickState = state;
        break;
      }
      if (!pickState || state.fetchedMs < pickState.fetchedMs) {
        pick = ref;
        pickState = state;
      }
    }
    if (pickState && stopBreaker.allow(nowMs)) pollStop(pick, pickState);
  }

  /**
   * Note that a user asked for a stop. In hot and hybrid modes this makes the stop (or its stop area) hot (hybrid:
   * only when the whole-network answer lacks it). Never calls PRIM itself: the next hot step, at least
   * 1 / PRIM_MAX_PER_SECOND later, does.
   * @param {string} ref The stop ref.
   * @param {number} nowMs The time of the request.
   * @returns {void}
   */
  function touch(ref, nowMs) {
    if (!usesHot || !options.apiKey) return;
    if (options.mode === 'hybrid' && (!globalLoaded || snapshot.hasGlobal(ref))) return;
    /** @type {string} */
    const key = keyOf(ref);
    /** @type {HotStop | undefined} */
    const known = hot.get(key);
    if (known) {
      /** @type {boolean} */
      const wasOff = nowMs - known.requestedMs > onScreenMs;
      known.requestedMs = nowMs;
      hot.delete(key);
      hot.set(key, known);
      /* back on screen after a while: when the quota is tight it was not refreshed, so look again now */
      if (wasOff) wakeAt(nowMs);
      return;
    }
    if (hot.size >= options.hotMaxStops) pruneHot(nowMs);
    if (hot.size >= options.hotMaxStops) {
      /* full: the stop waits for a free slot (the app shows its timetable meanwhile). Evicting the least recently
         asked stop instead was measured to thrash: past HOT_MAX_STOPS wanted stops, slots changed hands before
         their first poll and almost no request was served (see LOADTEST.md). */
      refused += 1;
      return;
    }
    /** @type {Entry | undefined} */
    const kept = snapshot.get(key);
    hot.set(key, { requestedMs: nowMs, fetchedMs: kept && kept.source === 'stop' ? kept.fetchedAtMs : 0, inFlight: false, retryAt: 0, burstRetried: false });
    wakeAt(nowMs);
  }

  /**
   * Tell why no poll is coming for a stop right now, if one is not.
   * @param {number} nowMs The time.
   * @returns {Reason} The reason, or '' when polls go on.
   */
  function blocked(nowMs) {
    if (!options.apiKey || killed()) return 'off';
    if (stopBudget.pauseLeft(calls(nowMs).stop, nowMs) > 0) return 'quota';
    if (/** @type {{state: string}} */ (stopBreaker.view(nowMs)).state === 'open') return 'breaker';
    return '';
  }

  /**
   * Tell what the snapshot holds for a stop. Data is given even when old (marked stale), so users never wait.
   * @param {string} ref The stop ref.
   * @param {number} nowMs The time.
   * @returns {Lookup} The entry, staleness, whether a poll is coming, and why not.
   */
  function lookup(ref, nowMs) {
    /** @type {Entry | undefined} */
    const entry = snapshot.get(ref);
    /** @type {string} */
    const key = keyOf(ref);
    if (entry) {
      /** @type {number} */
      const limit = STALE_INTERVALS * (entry.source === 'global' ? globalInterval(nowMs) : stopInterval(nowMs)) * 1000;
      /** @type {boolean} */
      const stale = nowMs - entry.fetchedAtMs > limit;
      return { entry, stale, pending: false, covered: true, reason: stale && usesHot ? blocked(nowMs) : '' };
    }
    if (usesGlobal && globalLoaded && !hot.has(key)) return { stale: false, pending: false, covered: false, reason: 'not_in_feed' };
    if (usesHot) {
      /** @type {Reason} */
      const why = blocked(nowMs);
      if (why) return { stale: false, pending: false, covered: false, reason: why };
      if (hot.has(key)) return { stale: false, pending: true, covered: true, reason: '' };
      if (hot.size >= options.hotMaxStops) return { stale: false, pending: false, covered: false, reason: 'full' };
    }
    return { stale: false, pending: true, covered: true, reason: '' };
  }

  /**
   * Give the figures shown in /healthz.
   * @param {number} nowMs The time.
   * @returns {Record<string, unknown>} The figures.
   */
  function stats(nowMs) {
    /** @type {{global: number, stop: number}} */
    const size = snapshot.size();
    /** @type {Calls} */
    const today = calls(nowMs);
    return {
      mode: options.mode,
      running: !stopped,
      killSwitch: killed(),
      callsToday: { ...today },
      plannedGlobalPerDay: usesGlobal ? plannedGlobalPerDay(options.globalSeconds, options.night) : 0,
      hotMaxPerDay: usesHot ? plannedHotMaxPerDay(options.hotMaxStops, options.stopSeconds, options.maxPerSecond, options.night) : 0,
      night: inNight(nowMs),
      globalIntervalSeconds: usesGlobal ? globalInterval(nowMs) : null,
      nextGlobalDelayMs: usesGlobal ? Math.round(nextGlobalDelay(nowMs)) : null,
      lastGlobalOk: lastGlobalOkMs ? new Date(lastGlobalOkMs).toISOString() : null,
      globalStale: usesGlobal ? !lastGlobalOkMs || nowMs - lastGlobalOkMs > STALE_INTERVALS * globalInterval(nowMs) * 1000 : null,
      globalFailuresInRow: globalFailures,
      lastGlobal,
      hot: { size: hot.size, max: options.hotMaxStops, refused, stopIntervalSeconds: usesHot ? stopInterval(nowMs) : null, spacingMs: usesHot ? Math.round(hotSpacing(nowMs)) : null, inFlight, burstRetries },
      primQuota: { stop: stopBudget.view(today.stop, nowMs), global: globalBudget.view(today.global, nowMs) },
      breaker: { stop: stopBreaker.view(nowMs), global: globalBreaker.view(nowMs) },
      snapshot: { stops: size.global + size.stop, global: size.global, stop: size.stop, bytes: snapshot.bytes(), listeners: snapshot.listeners() },
    };
  }

  /**
   * Start polling (nothing happens without an API key or with PRIM_ENABLED=0).
   * @returns {void}
   */
  function start() {
    if (!options.apiKey || options.enabled === false || !stopped) return;
    stopped = false;
    /** @type {number} */
    const nowMs = timers.now();
    /** @type {number} */
    const wait = globalBudget.pauseLeft(calls(nowMs).global, nowMs);
    /* poll at once, unless the stored count says today's quota is nearly spent */
    if (usesGlobal) scheduleGlobal(Math.min(wait, MAX_TICK_MS));
    if (hot.size && hotTimer === null) scheduleHot(0);
  }

  /**
   * Stop polling; a running call finishes but schedules nothing more.
   * @returns {void}
   */
  function stop() {
    stopped = true;
    if (globalTimer !== null) timers.clearTimeout(globalTimer);
    if (hotTimer !== null) timers.clearTimeout(hotTimer);
    globalTimer = null;
    hotTimer = null;
  }

  return { start, stop, touch, lookup, stats, pollGlobal, hotTick, globalInterval, stopInterval, hotSize: () => hot.size, inNight, calls, nextGlobalDelay, hotSpacing, keyOf };
}

/**
 * Make the poller from the server settings.
 * @param {import('./config.js').Config} config The settings (primMode must not be ondemand).
 * @param {Snapshot} snapshot The snapshot to fill.
 * @param {CallStore} [callStore] Where the day's call counts are kept.
 * @param {{fetch?: PollFetch, timers?: Timers, random?: () => number}} [extra] For tests: a fake PRIM, a fake clock
 *   and a random source.
 * @returns {Poller} The poller (not started).
 */
export function pollerFromConfig(config, snapshot, callStore, extra = {}) {
  return createPoller({
    mode: /** @type {'global' | 'hot' | 'hybrid'} */ (config.primMode),
    apiKey: config.primApiKey,
    globalUrl: config.primGlobalUrl,
    stopUrl: config.primBaseUrl || PRIM_STOP_MONITORING,
    timeoutMs: config.primTimeoutMs,
    globalTimeoutMs: config.globalTimeoutMs,
    globalSeconds: config.pollGlobalSeconds,
    stopSeconds: config.pollStopSeconds,
    hotWindowMinutes: config.hotWindowMinutes,
    hotMaxStops: config.hotMaxStops,
    maxPerSecond: config.primMaxPerSecond,
    night: config.night,
    timeZone: config.timeZone,
    worker: config.globalWorker,
    areasFile: config.stopAreasFile,
    quotaGlobal: config.primQuotaGlobal,
    quotaStop: config.primQuotaStop,
    enabled: config.primEnabled,
    killFile: config.primKillFile,
    maxConcurrent: config.primMaxConcurrent,
    onScreenSeconds: config.onScreenSeconds,
    staleKeepMinutes: config.staleKeepMinutes,
    snapshot,
    callStore,
    fetch: extra.fetch,
    timers: extra.timers,
    random: extra.random,
  });
}
