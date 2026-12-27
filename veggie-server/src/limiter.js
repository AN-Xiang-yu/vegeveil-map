/**
 * A fixed-window rate limiter kept in memory, keyed by the hashed IP. It forgets everything on a restart, which is
 * fine for a small server: it is there to stop floods, not to count exactly.
 */

/**
 * @typedef {{count: number, start: number}} Bucket The requests of one key in the current window.
 * @typedef {{allowed: boolean, remaining: number, retryAfter: number}} Verdict Whether a request may go on, how many
 *   more fit in the window and, when refused, how many seconds until the window ends.
 * @typedef {{take: (key: string, nowMs: number) => Verdict, size: () => number}} Limiter
 */

/**
 * Make a limiter that lets each key make at most `limit` requests per window.
 * @param {number} limit Requests allowed per window.
 * @param {number} windowMs Length of the window in milliseconds.
 * @returns {Limiter} The limiter.
 */
export function createLimiter(limit, windowMs) {
  /** @type {Map<string, Bucket>} */
  const buckets = new Map();
  /** @type {number} */
  let lastSweep = 0;

  /**
   * Drop the buckets whose window is over, so the map does not grow without end.
   * @param {number} nowMs The current time in milliseconds.
   * @returns {void}
   */
  function sweep(nowMs) {
    for (const [key, bucket] of buckets) if (nowMs - bucket.start >= windowMs) buckets.delete(key);
  }

  /**
   * Count one request of a key.
   * @param {string} key The hashed IP (or any key).
   * @param {number} nowMs The current time in milliseconds.
   * @returns {Verdict} The verdict.
   */
  function take(key, nowMs) {
    /* sweep at most once a second: with more than 10,000 callers in a window, sweeping on every request made each
       request scan the whole map (measured: throughput fell from over 2,000 to under 1,000 requests a second) */
    if (buckets.size > 10000 && nowMs - lastSweep >= 1000) {
      lastSweep = nowMs;
      sweep(nowMs);
    }
    /** @type {Bucket | undefined} */
    let bucket = buckets.get(key);
    if (!bucket || nowMs - bucket.start >= windowMs) {
      bucket = { count: 0, start: nowMs };
      buckets.set(key, bucket);
    }
    /** @type {number} */
    const retryAfter = Math.max(1, Math.ceil((bucket.start + windowMs - nowMs) / 1000));
    if (bucket.count >= limit) return { allowed: false, remaining: 0, retryAfter };
    bucket.count += 1;
    return { allowed: true, remaining: limit - bucket.count, retryAfter: 0 };
  }

  /**
   * Count the keys held now.
   * @returns {number} The number of buckets.
   */
  function size() {
    return buckets.size;
  }

  return { take, size };
}
