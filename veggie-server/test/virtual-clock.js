/**
 * A virtual clock for the poller: timers run only when the test (or the simulation in bench/) moves the time forward,
 * so a day of polling takes milliseconds. The time is kept in a holder {now: Date} shared with the app under test.
 */

/**
 * @typedef {{id: number, at: number, fn: () => void}} Pending One timer waiting to run.
 * @typedef {import('../src/poller.js').Timers & {advance: (ms: number) => Promise<void>, pending: () => number,
 *   fired: () => number}} VirtualClock
 */

/**
 * Let the promise callbacks queued so far run (so a poll that awaited a fake fetch finishes).
 * @returns {Promise<void>} Resolves on the next turn of the event loop.
 */
export function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Make a virtual clock.
 * @param {{now: Date}} holder Where the current time lives (read by now(), written by advance()).
 * @returns {VirtualClock} The clock.
 */
export function createVirtualClock(holder) {
  /** @type {Pending[]} */
  let queue = [];
  /** @type {number} */
  let nextId = 1;
  /** @type {number} */
  let firedCount = 0;

  /**
   * Move the time forward, running every timer that falls due on the way, in time order.
   * @param {number} ms How far to move.
   * @returns {Promise<void>} Resolves once the time is reached and the timers ran.
   */
  async function advance(ms) {
    /** @type {number} */
    const target = holder.now.getTime() + ms;
    await flush();
    for (;;) {
      /** @type {Pending | undefined} */
      let first;
      for (const item of queue) if (item.at <= target && (!first || item.at < first.at || (item.at === first.at && item.id < first.id))) first = item;
      if (!first) break;
      /** @type {Pending} */
      const due = first;
      queue = queue.filter((item) => item !== due);
      if (due.at > holder.now.getTime()) holder.now = new Date(due.at);
      firedCount += 1;
      due.fn();
      await flush();
    }
    holder.now = new Date(target);
  }

  return {
    now: () => holder.now.getTime(),
    setTimeout: (fn, ms) => {
      /** @type {number} */
      const id = nextId;
      nextId += 1;
      queue.push({ id, at: holder.now.getTime() + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout: (handle) => {
      queue = queue.filter((item) => item.id !== handle);
    },
    advance,
    pending: () => queue.length,
    fired: () => firedCount,
  };
}
