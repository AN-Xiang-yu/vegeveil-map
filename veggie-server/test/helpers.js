/**
 * Shared set-up of the tests: start the handler on a random local port with an in-memory database, a settable clock
 * and a fake PRIM, and give small helpers to call it.
 */

import { createServer } from 'node:http';
import { loadConfig } from '../src/config.js';
import { openStore } from '../src/db.js';
import { createDepartures } from '../src/departures.js';
import { createHandler } from '../src/app.js';
import { createSnapshot } from '../src/snapshot.js';
import { pollerFromConfig } from '../src/poller.js';
import { createVirtualClock } from './virtual-clock.js';

/**
 * @typedef {{base: string, clock: {now: Date}, store: import('../src/db.js').Store,
 *   departures: import('../src/departures.js').DeparturesService, poller?: import('../src/poller.js').Poller,
 *   snapshot: import('../src/snapshot.js').Snapshot, timers: import('./virtual-clock.js').VirtualClock,
 *   close: () => Promise<void>}} Running
 * @typedef {{status: number, headers: Headers, body: any}} Answer
 */

/**
 * Start a test server. In the global, hot and hybrid modes a poller runs on a virtual clock (move it with
 * app.timers.advance(ms)); it is not started unless env.START_POLLER is '1'. The whole-network parse runs inline.
 * @param {Record<string, string>} [env] Variables on top of the test defaults.
 * @param {import('../src/departures.js').FetchLike} [fetch] A fake PRIM (for the ondemand proxy and the poller).
 * @param {import('../src/venues-job.js').VenuesJob} [venues] The daily venue job behind /api/venues, if any.
 * @param {import('../src/sitefacts-job.js').SiteFactsJob} [siteFacts] The website check behind /api/site-facts, if any.
 * @returns {Promise<Running>} The running server.
 */
export async function start(env = {}, fetch, venues, siteFacts) {
  /** @type {import('../src/config.js').Config} */
  const config = loadConfig({ HASH_SECRET: 'test-secret-not-real', ALLOWED_ORIGINS: 'https://app.example', GLOBAL_PARSE_WORKER: '0', ...env });
  /** @type {{now: Date}} */
  const clock = { now: new Date('2027-01-19T08:00:00Z') };
  /** @type {import('../src/db.js').Store} */
  const store = openStore(':memory:', config);
  /** @type {import('../src/departures.js').DeparturesService} */
  const departures = createDepartures({ apiKey: config.primApiKey, baseUrl: config.primBaseUrl, cacheSeconds: config.primCacheSeconds, dailyLimit: config.primDailyLimit, timeoutMs: config.primTimeoutMs, fetch });
  /** @type {import('./virtual-clock.js').VirtualClock} */
  const timers = createVirtualClock(clock);
  /** @type {import('../src/snapshot.js').Snapshot} */
  const snapshot = createSnapshot();
  /** @type {import('../src/poller.js').Poller | undefined} */
  const poller = config.primMode === 'ondemand' ? undefined : pollerFromConfig(config, snapshot, { load: store.primCalls, add: store.addPrimCall }, { fetch: /** @type {import('../src/poller.js').PollFetch | undefined} */ (fetch), timers });
  if (poller && env.START_POLLER === '1') poller.start();
  /** @type {import('node:http').Server} */
  const server = createServer(createHandler({ config, store, departures, poller, snapshot, venues, siteFacts, now: () => clock.now }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  /** @type {import('node:net').AddressInfo} */
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    base: `http://127.0.0.1:${address.port}`,
    clock,
    store,
    departures,
    poller,
    snapshot,
    timers,
    close: () => new Promise((resolve) => server.close(() => {
      if (poller) poller.stop();
      store.close();
      resolve(undefined);
    })),
  };
}

/**
 * Call the test server.
 * @param {string} url The full URL.
 * @param {{method?: string, body?: unknown, raw?: string, headers?: Record<string, string>}} [options] The method,
 *   a value sent as JSON, or a raw text body, and headers.
 * @returns {Promise<Answer>} The status, headers and decoded body (null when empty).
 */
export async function call(url, options = {}) {
  /** @type {Record<string, string>} */
  const headers = { ...(options.body !== undefined || options.raw !== undefined ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) };
  /** @type {Response} */
  const response = await fetch(url, { method: options.method || (options.body !== undefined || options.raw !== undefined ? 'POST' : 'GET'), headers, body: options.raw !== undefined ? options.raw : options.body !== undefined ? JSON.stringify(options.body) : undefined });
  /** @type {string} */
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}
