/**
 * The in-memory snapshot of next departures that every user request reads from. Only the poller writes to it. Each
 * stop is kept ready to send: its departures already serialised as JSON, a hash for the ETag, and the time of the
 * PRIM answer it came from. Whole-network polls replace the global part at once; per-stop polls write one stop.
 * Listeners (the Server-Sent Events streams) are told which stops changed after each write.
 */

/**
 * @typedef {{json: string, etag: string, at: string, atMs: number, fetchedAtMs: number, source: 'global' | 'stop'}}
 *   Entry One stop ready to send: at is PRIM's answer time (it may be about 30 s old when PRIM answered from its own
 *   cache), fetchedAtMs is when our server received it (staleness is measured from it).
 * @typedef {(changed: Set<string>) => void} Listener
 * @typedef {{get: (ref: string) => Entry | undefined, setGlobal: (entries: import('./global.js').RawEntry[],
 *   at: string, fetchedAtMs?: number) => Set<string>, setStop: (ref: string, json: string, etag: string, at: string,
 *   fetchedAtMs?: number) => boolean, dropStop: (ref: string) => void,
 *   pruneStops: (beforeMs: number, keep: (ref: string) => boolean) => number, hasGlobal: (ref: string) => boolean, size: () => {global: number, stop: number},
 *   bytes: () => number, onChange: (listener: Listener) => () => void, listeners: () => number}} Snapshot
 */

/**
 * Make an empty snapshot.
 * @returns {Snapshot} The snapshot.
 */
export function createSnapshot() {
  /** @type {Map<string, Entry>} */
  let globalPart = new Map();
  /** @type {Map<string, Entry>} */
  const stopPart = new Map();
  /** @type {Set<Listener>} */
  const listeners = new Set();
  /** @type {number} */
  let globalBytes = 0;

  /**
   * Tell the listeners which stops changed.
   * @param {Set<string>} changed The refs.
   * @returns {void}
   */
  function emit(changed) {
    if (!changed.size) return;
    for (const listener of listeners) {
      try {
        listener(changed);
      } catch {
        /* one broken stream must not stop the others */
      }
    }
  }

  /**
   * Give the freshest entry of a stop, from the per-stop part or the global part.
   * @param {string} ref The stop ref.
   * @returns {Entry | undefined} The entry.
   */
  function get(ref) {
    /** @type {Entry | undefined} */
    const fromStop = stopPart.get(ref);
    /** @type {Entry | undefined} */
    const fromGlobal = globalPart.get(ref);
    if (fromStop && fromGlobal) return fromStop.atMs >= fromGlobal.atMs ? fromStop : fromGlobal;
    return fromStop || fromGlobal;
  }

  /**
   * Replace the global part with the result of a whole-network poll.
   * @param {import('./global.js').RawEntry[]} entries The stops of the poll.
   * @param {string} at The time of the PRIM answer (ISO).
   * @param {number} [fetchedAtMs] When the answer was received (defaults to at).
   * @returns {Set<string>} The refs whose departures changed, appeared or disappeared.
   */
  function setGlobal(entries, at, fetchedAtMs) {
    /** @type {number} */
    const atMs = Date.parse(at);
    /** @type {number} */
    const fetched = fetchedAtMs ?? atMs;
    /** @type {Map<string, Entry>} */
    const next = new Map();
    /** @type {Set<string>} */
    const changed = new Set();
    /** @type {number} */
    let bytes = 0;
    for (const [ref, json, etag] of entries) {
      next.set(ref, { json, etag, at, atMs, fetchedAtMs: fetched, source: 'global' });
      bytes += ref.length + json.length + etag.length + 64;
      /** @type {Entry | undefined} */
      const before = globalPart.get(ref);
      if (!before || before.etag !== etag) changed.add(ref);
    }
    for (const ref of globalPart.keys()) if (!next.has(ref)) changed.add(ref);
    globalPart = next;
    globalBytes = bytes;
    emit(changed);
    return changed;
  }

  /**
   * Write one stop from a per-stop poll.
   * @param {string} ref The stop ref.
   * @param {string} json The departures as JSON.
   * @param {string} etag Their hash.
   * @param {string} at The time of the PRIM answer (ISO).
   * @param {number} [fetchedAtMs] When the answer was received (defaults to at).
   * @returns {boolean} Whether the departures changed.
   */
  function setStop(ref, json, etag, at, fetchedAtMs) {
    /** @type {Entry | undefined} */
    const before = stopPart.get(ref);
    /** @type {number} */
    const atMs = Date.parse(at);
    stopPart.set(ref, { json, etag, at, atMs, fetchedAtMs: fetchedAtMs ?? atMs, source: 'stop' });
    /** @type {boolean} */
    const changed = !before || before.etag !== etag;
    if (changed) emit(new Set([ref]));
    return changed;
  }

  /**
   * Forget a stop of the per-stop part (it is no longer hot).
   * @param {string} ref The stop ref.
   * @returns {void}
   */
  function dropStop(ref) {
    stopPart.delete(ref);
  }

  /**
   * Forget per-stop entries received before a time, except those still wanted.
   * @param {number} beforeMs Entries received before this are dropped.
   * @param {(ref: string) => boolean} keep Tells which stops to keep whatever their age.
   * @returns {number} How many were dropped.
   */
  function pruneStops(beforeMs, keep) {
    /** @type {number} */
    let dropped = 0;
    for (const [ref, entry] of stopPart) {
      if (entry.fetchedAtMs < beforeMs && !keep(ref)) {
        stopPart.delete(ref);
        dropped += 1;
      }
    }
    return dropped;
  }

  /**
   * Tell whether the last whole-network poll had a stop.
   * @param {string} ref The stop ref.
   * @returns {boolean} True when it did.
   */
  function hasGlobal(ref) {
    return globalPart.has(ref);
  }

  /**
   * Count the stops held.
   * @returns {{global: number, stop: number}} The size of each part.
   */
  function size() {
    return { global: globalPart.size, stop: stopPart.size };
  }

  /**
   * Estimate the memory the entries' texts take (two bytes per character at most is not counted: V8 keeps ASCII
   * texts at one byte each).
   * @returns {number} The bytes.
   */
  function bytes() {
    /** @type {number} */
    let total = globalBytes;
    for (const [ref, entry] of stopPart) total += ref.length + entry.json.length + entry.etag.length + 64;
    return total;
  }

  /**
   * Listen to changes.
   * @param {Listener} listener Called with the changed refs after each write.
   * @returns {() => void} A function that stops listening.
   */
  function onChange(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  /**
   * Count the listeners.
   * @returns {number} The count.
   */
  function listenerCount() {
    return listeners.size;
  }

  return { get, setGlobal, setStop, dropStop, pruneStops, hasGlobal, size, bytes, onChange, listeners: listenerCount };
}
