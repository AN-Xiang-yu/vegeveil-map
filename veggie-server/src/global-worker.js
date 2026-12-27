/**
 * One whole-network poll, run in a worker thread so that downloading and parsing an answer of tens of megabytes never
 * blocks the thread that serves users. The worker gets the URL and key, fetches, parses, builds the snapshot entries
 * (already serialised, with their hash) and posts them back as plain strings, then exits, which frees all the memory
 * the parse needed.
 *
 * Message in (workerData): {url, apiKey, timeoutMs, nowMs, areasFile}.
 * Message out: {status, retryAfter, rateLimit, at, entries, visits, bytes, fetchMs, parseMs, indexMs, peakRss, error}.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { indexGlobal, entriesOf, areasOf } from './global.js';
import { rateLimitOf } from './ratelimit.js';

/**
 * @typedef {{url: string, apiKey: string, timeoutMs: number, nowMs: number, areasFile: string}} Job
 * @typedef {{status: number, retryAfter: number, at: string, entries: import('./global.js').RawEntry[],
 *   visits: number, bytes: number, fetchMs: number, parseMs: number, indexMs: number, peakRss: number,
 *   error: string, rateLimit?: import('./ratelimit.js').RateLimit}} Outcome
 */

/**
 * Run the poll.
 * @param {Job} job What to fetch.
 * @returns {Promise<Outcome>} The result.
 */
async function run(job) {
  /** @type {Outcome} */
  const outcome = { status: 0, retryAfter: 0, at: '', entries: [], visits: 0, bytes: 0, fetchMs: 0, parseMs: 0, indexMs: 0, peakRss: 0, error: '' };
  /** @type {number} */
  const started = performance.now();
  try {
    /** @type {Response} */
    const response = await fetch(job.url, { headers: { apikey: job.apiKey, accept: 'application/json', 'accept-encoding': 'gzip' }, signal: AbortSignal.timeout(job.timeoutMs) });
    outcome.status = response.status;
    outcome.rateLimit = rateLimitOf(response.headers);
    outcome.retryAfter = outcome.rateLimit.retryAfter;
    if (!response.ok) {
      await response.arrayBuffer().catch(() => undefined);
      return outcome;
    }
    /** @type {string} */
    const text = await response.text();
    outcome.bytes = Buffer.byteLength(text);
    outcome.fetchMs = performance.now() - started;
    /** @type {number} */
    const parseStart = performance.now();
    /** @type {unknown} */
    const json = JSON.parse(text);
    outcome.parseMs = performance.now() - parseStart;
    outcome.peakRss = process.memoryUsage().rss;
    /** @type {number} */
    const indexStart = performance.now();
    /** @type {Map<string, string> | undefined} */
    const areas = job.areasFile ? areasOf(readFileSync(job.areasFile, 'utf8')) : undefined;
    /** @type {import('./global.js').GlobalIndex} */
    const index = indexGlobal(json, job.nowMs, areas);
    outcome.entries = entriesOf(index);
    outcome.at = index.at;
    outcome.visits = index.visits;
    outcome.indexMs = performance.now() - indexStart;
    outcome.peakRss = Math.max(outcome.peakRss, process.memoryUsage().rss);
  } catch (error) {
    outcome.error = error instanceof Error ? error.name : 'error';
  }
  return outcome;
}

if (parentPort) {
  /** @type {import('node:worker_threads').MessagePort} */
  const port = parentPort;
  run(/** @type {Job} */ (workerData)).then((outcome) => port.postMessage(outcome));
}
