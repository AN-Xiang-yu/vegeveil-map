/**
 * Keep the poller inside PRIM's own daily quota and away from a failing PRIM. Not a cap of ours: it only avoids
 * hitting PRIM's (see QUOTA research in README.md).
 *
 * The quota comes from the headers PRIM puts on every answer (measured on a real key, 2026-12-27):
 * x-ratelimit-limit-day / x-ratelimit-remaining-day (also ratelimit-limit / ratelimit-remaining) and
 * ratelimit-reset (seconds until the counter restarts, at 00:00 UTC). Answers served from PRIM's own cache
 * (x-cache-status: Hit) also cost one call. Each API (stop-monitoring, estimated-timetable) has its own budget.
 *
 * Pacing, before each call:
 *   reserve = max(50, 5 % of the daily limit)
 *   allowedPerSecond = (remaining - reserve) / seconds until reset
 *   so a call may start at most every 1 / allowedPerSecond seconds (the poller turns this into
 *   effectiveTTL = max(baseTTL, activeStops / allowedPerSecond)).
 * Levels, from the share of the day's quota used:
 *   under 50 %: normal; 50 %: one log line; 80 %: TTLs doubled and only stops on screen are refreshed;
 *   95 %, or remaining at or under the reserve: no automatic call until the reset (users get the last data, marked
 *   stale, or the timetable).
 * 429: when the daily quota is spent (remaining 0 or not given), pause this API until ratelimit-reset and never
 * retry; when the day still has calls left it was the per-second limit, and the caller may retry once after 1 to 2 s.
 * Before PRIM has answered once, the configured quota and our own count (kept in SQLite) stand in.
 *
 * The circuit breaker opens for 60 s after 5 failures in a row, or when at least half of 4 or more calls in the last
 * 30 s failed; then one trial call decides whether it closes again.
 */

/**
 * @typedef {{limit: number, remaining: number, resetSeconds: number, retryAfter: number, cacheStatus: string}}
 *   RateLimit What one answer says (NaN when a header is missing; retryAfter 0 when missing).
 * @typedef {'normal' | 'watch' | 'tight' | 'stop'} Level
 * @typedef {{note: (info: RateLimit, status: number, nowMs: number) => 'ok' | 'daily' | 'burst',
 *   level: (counted: number, nowMs: number) => Level, allowedPerSecond: (counted: number, nowMs: number) => number,
 *   gapMs: (counted: number, nowMs: number) => number, pauseLeft: (counted: number, nowMs: number) => number,
 *   view: (counted: number, nowMs: number) => Record<string, unknown>}} Budget
 * @typedef {{allow: (nowMs: number) => boolean, success: (nowMs: number) => void, failure: (nowMs: number) => void,
 *   view: (nowMs: number) => Record<string, unknown>}} Breaker
 */

/**
 * The share of the day's quota used at which a line is logged.
 * @type {number}
 */
export const WATCH_SHARE = 0.5;
/**
 * The share used at which TTLs double and only stops on screen are refreshed.
 * @type {number}
 */
export const TIGHT_SHARE = 0.8;
/**
 * The share used at which automatic calls stop until the reset.
 * @type {number}
 */
export const STOP_SHARE = 0.95;
/**
 * The smallest reserve of calls kept for manual checks.
 * @type {number}
 */
const MIN_RESERVE = 50;
/**
 * How long the circuit breaker stays open, in milliseconds.
 * @type {number}
 */
export const BREAKER_OPEN_MS = 60000;
/**
 * The window over which the breaker counts the failure rate, in milliseconds.
 * @type {number}
 */
const BREAKER_WINDOW_MS = 30000;

/**
 * Give the milliseconds left until the next UTC midnight.
 * @param {number} nowMs The time.
 * @returns {number} Milliseconds (at least 1).
 */
export function msToUtcMidnight(nowMs) {
  return Math.max(1, 86400000 - (nowMs % 86400000));
}

/**
 * Give the reserve of a daily limit.
 * @param {number} limit The daily limit.
 * @returns {number} max(50, 5 % of the limit).
 */
export function reserveOf(limit) {
  return Math.max(MIN_RESERVE, Math.ceil(limit * 0.05));
}

/**
 * Compute how many calls a second the rest of a quota allows until the reset.
 * @param {number} remaining Calls left.
 * @param {number} limit The daily limit.
 * @param {number} secondsLeft Seconds until the reset.
 * @returns {number} Calls a second (0 when the reserve is reached).
 */
export function allowedRate(remaining, limit, secondsLeft) {
  return Math.max(0, remaining - reserveOf(limit)) / Math.max(1, secondsLeft);
}

/**
 * Read a header as a number.
 * @param {{get: (name: string) => string | null} | undefined} headers The headers.
 * @param {string[]} names Names to try, in order.
 * @returns {number} The first value that is a number, or NaN.
 */
function numberHeader(headers, names) {
  if (!headers) return NaN;
  for (const name of names) {
    /** @type {string | null} */
    const text = headers.get(name);
    if (text !== null && text !== '' && Number.isFinite(Number(text))) return Number(text);
  }
  return NaN;
}

/**
 * Read PRIM's rate-limit headers.
 * @param {{get: (name: string) => string | null} | undefined} headers The answer's headers.
 * @returns {RateLimit} What they say.
 */
export function rateLimitOf(headers) {
  /** @type {number} */
  const retryAfter = numberHeader(headers, ['retry-after']);
  return {
    limit: numberHeader(headers, ['x-ratelimit-limit-day', 'ratelimit-limit']),
    remaining: numberHeader(headers, ['x-ratelimit-remaining-day', 'ratelimit-remaining']),
    resetSeconds: numberHeader(headers, ['ratelimit-reset']),
    retryAfter: Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 86400) : 0,
    cacheStatus: headers ? String(headers.get('x-cache-status') || '') : '',
  };
}

/**
 * Make the budget of one PRIM API.
 * @param {number} configuredQuota The daily quota to assume before PRIM has said (0 = unknown: no pacing).
 * @param {(line: string) => void} [log] Where the 50 % line goes.
 * @returns {Budget} The budget.
 */
export function createBudget(configuredQuota, log = (line) => console.warn(line)) {
  /** @type {{limit: number, remaining: number, resetAt: number, pausedUntil: number, cacheStatus: string,
   *   loggedDay: number}} */
  const known = { limit: 0, remaining: 0, resetAt: 0, pausedUntil: 0, cacheStatus: '', loggedDay: -1 };

  /**
   * Tell whether the header figures still hold (PRIM said something and the reset has not come).
   * @param {number} nowMs The time.
   * @returns {boolean} True when they do.
   */
  function fresh(nowMs) {
    return known.limit > 0 && nowMs < known.resetAt;
  }

  /**
   * Give the limit, the calls left and the milliseconds to the reset, from the headers or, before them, from the
   * configured quota and our count.
   * @param {number} counted Our own count of today's calls.
   * @param {number} nowMs The time.
   * @returns {{limit: number, remaining: number, msLeft: number}} The figures (limit 0 = unknown).
   */
  function figures(counted, nowMs) {
    if (fresh(nowMs)) return { limit: known.limit, remaining: known.remaining, msLeft: known.resetAt - nowMs };
    return { limit: configuredQuota, remaining: Math.max(0, configuredQuota - counted), msLeft: msToUtcMidnight(nowMs) };
  }

  /**
   * Record what an answer said.
   * @param {RateLimit} info The headers read.
   * @param {number} status The HTTP status.
   * @param {number} nowMs The time of the answer.
   * @returns {'ok' | 'daily' | 'burst'} For a 429: daily when the day's quota is spent (never retry), burst when calls
   *   are left (the per-second limit: one retry allowed); ok otherwise.
   */
  function note(info, status, nowMs) {
    /** @type {number} */
    const resetAt = nowMs + (Number.isFinite(info.resetSeconds) && info.resetSeconds >= 0 ? info.resetSeconds * 1000 : msToUtcMidnight(nowMs));
    known.cacheStatus = info.cacheStatus;
    if (Number.isFinite(info.limit) && info.limit > 0 && Number.isFinite(info.remaining)) {
      known.limit = info.limit;
      known.remaining = Math.max(0, info.remaining);
      known.resetAt = resetAt;
      /** @type {number} */
      const day = Math.floor(nowMs / 86400000);
      if (1 - known.remaining / known.limit >= WATCH_SHARE && known.loggedDay !== day) {
        known.loggedDay = day;
        log(`PRIM quota: ${known.limit - known.remaining} of ${known.limit} calls used today`);
      }
    }
    if (status !== 429) return 'ok';
    if (Number.isFinite(info.remaining) && info.remaining > 0) return 'burst';
    known.pausedUntil = Math.max(known.pausedUntil, resetAt, nowMs + info.retryAfter * 1000);
    if (known.limit) known.remaining = 0;
    return 'daily';
  }

  /**
   * Give the level of the quota.
   * @param {number} counted Our own count of today's calls.
   * @param {number} nowMs The time.
   * @returns {Level} normal, watch (50 %), tight (80 %) or stop (95 %, at the reserve, or after a daily 429).
   */
  function level(counted, nowMs) {
    if (known.pausedUntil > nowMs) return 'stop';
    /** @type {{limit: number, remaining: number, msLeft: number}} */
    const now = figures(counted, nowMs);
    if (!now.limit) return 'normal';
    /** @type {number} */
    const used = 1 - now.remaining / now.limit;
    if (used >= STOP_SHARE || now.remaining <= reserveOf(now.limit)) return 'stop';
    if (used >= TIGHT_SHARE) return 'tight';
    if (used >= WATCH_SHARE) return 'watch';
    return 'normal';
  }

  /**
   * Give the calls a second the rest of the quota allows.
   * @param {number} counted Our own count of today's calls.
   * @param {number} nowMs The time.
   * @returns {number} Calls a second (Infinity when the quota is unknown).
   */
  function allowedPerSecond(counted, nowMs) {
    /** @type {{limit: number, remaining: number, msLeft: number}} */
    const now = figures(counted, nowMs);
    if (!now.limit) return Infinity;
    return allowedRate(now.remaining, now.limit, now.msLeft / 1000);
  }

  /**
   * Give the smallest gap between two calls that keeps the quota until the reset.
   * @param {number} counted Our own count of today's calls.
   * @param {number} nowMs The time.
   * @returns {number} Milliseconds (0 when unknown, Infinity when nothing is left).
   */
  function gapMs(counted, nowMs) {
    /** @type {number} */
    const rate = allowedPerSecond(counted, nowMs);
    return rate === Infinity ? 0 : rate > 0 ? 1000 / rate : Infinity;
  }

  /**
   * Give the time to wait before any automatic call is allowed.
   * @param {number} counted Our own count of today's calls.
   * @param {number} nowMs The time.
   * @returns {number} Milliseconds, 0 when calls may go on.
   */
  function pauseLeft(counted, nowMs) {
    if (known.pausedUntil > nowMs) return known.pausedUntil - nowMs;
    if (level(counted, nowMs) === 'stop') return figures(counted, nowMs).msLeft + 1000;
    return 0;
  }

  /**
   * Give the figures shown in /healthz.
   * @param {number} counted Our own count of today's calls.
   * @param {number} nowMs The time.
   * @returns {Record<string, unknown>} The figures.
   */
  function view(counted, nowMs) {
    /** @type {{limit: number, remaining: number, msLeft: number}} */
    const now = figures(counted, nowMs);
    /** @type {number} */
    const pause = pauseLeft(counted, nowMs);
    /** @type {number} */
    const rate = allowedPerSecond(counted, nowMs);
    return {
      level: level(counted, nowMs),
      fromPrim: fresh(nowMs),
      limit: now.limit || null,
      remaining: now.limit ? now.remaining : null,
      reserve: now.limit ? reserveOf(now.limit) : null,
      allowedPerSecond: rate === Infinity ? null : Math.round(rate * 1000) / 1000,
      resetAt: new Date(nowMs + now.msLeft).toISOString(),
      pausedUntil: pause ? new Date(nowMs + pause).toISOString() : null,
      lastCacheStatus: known.cacheStatus || null,
    };
  }

  return { note, level, allowedPerSecond, gapMs, pauseLeft, view };
}

/**
 * Make a circuit breaker for one PRIM API.
 * @returns {Breaker} The breaker (closed).
 */
export function createBreaker() {
  /** @type {{state: 'closed' | 'open' | 'half', openUntil: number, inRow: number, trial: boolean, opened: number}} */
  const status = { state: 'closed', openUntil: 0, inRow: 0, trial: false, opened: 0 };
  /** @type {Array<{at: number, ok: boolean}>} */
  let recent = [];

  /**
   * Open the breaker.
   * @param {number} nowMs The time.
   * @returns {void}
   */
  function open(nowMs) {
    status.state = 'open';
    status.openUntil = nowMs + BREAKER_OPEN_MS;
    status.trial = false;
    status.opened += 1;
    recent = [];
  }

  /**
   * Tell whether a call may start now (when the open time is over, one trial call is let through).
   * @param {number} nowMs The time.
   * @returns {boolean} True when it may.
   */
  function allow(nowMs) {
    if (status.state === 'closed') return true;
    if (status.state === 'open' && nowMs >= status.openUntil) status.state = 'half';
    if (status.state === 'half' && !status.trial) {
      status.trial = true;
      return true;
    }
    return false;
  }

  /**
   * Record a call in the window.
   * @param {number} nowMs The time.
   * @param {boolean} ok Whether it worked.
   * @returns {void}
   */
  function record(nowMs, ok) {
    recent.push({ at: nowMs, ok });
    recent = recent.filter((item) => nowMs - item.at <= BREAKER_WINDOW_MS);
  }

  /**
   * Record a success.
   * @param {number} nowMs The time.
   * @returns {void}
   */
  function success(nowMs) {
    status.inRow = 0;
    if (status.state !== 'closed') {
      status.state = 'closed';
      status.trial = false;
      recent = [];
    }
    record(nowMs, true);
  }

  /**
   * Record a failure (network error, timeout, 5xx, 401/403).
   * @param {number} nowMs The time.
   * @returns {void}
   */
  function failure(nowMs) {
    status.inRow += 1;
    if (status.state === 'half') {
      open(nowMs);
      return;
    }
    record(nowMs, false);
    /** @type {number} */
    const failed = recent.filter((item) => !item.ok).length;
    if (status.inRow >= 5 || (recent.length >= 4 && failed / recent.length >= 0.5)) open(nowMs);
  }

  /**
   * Give the figures shown in /healthz.
   * @param {number} nowMs The time.
   * @returns {Record<string, unknown>} The figures.
   */
  function view(nowMs) {
    return { state: status.state === 'open' && nowMs >= status.openUntil ? 'half' : status.state, openUntil: status.state === 'open' ? new Date(status.openUntil).toISOString() : null, failuresInRow: status.inRow, opened: status.opened };
  }

  return { allow, success, failure, view };
}
