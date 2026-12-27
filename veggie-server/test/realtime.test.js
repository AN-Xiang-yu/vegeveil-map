/**
 * The real-time routes in the central modes: users read only the snapshot (never a PRIM call), ETag and 304,
 * Cache-Control for a CDN, pending and not-covered answers, the stale flag, Server-Sent Events, and the call counter
 * in /healthz. One test runs the whole-network poll in a worker thread against the local fake PRIM server.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { start, call } from './helpers.js';
import { startFakePrim, FAKE_KEY, estimatedTimetableText, stopMonitoringAnswer } from './fake-prim.js';
import { createSnapshot } from '../src/snapshot.js';
import { createPoller } from '../src/poller.js';

/**
 * @typedef {{events: string[], status: number, close: () => void, wait: (count: number, ms?: number) => Promise<void>}} Stream
 */

/**
 * Make a fake PRIM fetch that counts calls; the global answer changes with the seed.
 * @param {{now: Date}} holder The clock holder (the tests turn its now into a getter of the app's clock).
 * @param {{seed: number, calls: number}} state The seed of the next global answer and the call count.
 * @returns {import('../src/departures.js').FetchLike} The fake.
 */
function countingFetch(holder, state) {
  return /** @type {import('../src/departures.js').FetchLike} */ (/** @type {unknown} */ (async (/** @type {string} */ url) => {
    state.calls += 1;
    /** @type {number} */
    const at = holder.now.getTime();
    /** @type {unknown} */
    const body = url.includes('estimated-timetable') ? JSON.parse(estimatedTimetableText({ journeys: 30, callsPerJourney: 6, quays: 40, nowMs: at, seed: state.seed })) : stopMonitoringAnswer(decodeURIComponent(url.split('MonitoringRef=')[1]), at, 3);
    return { status: 200, ok: true, headers: { get: () => null }, json: async () => body };
  }));
}

/**
 * Open a Server-Sent Events stream and collect its events.
 * @param {string} url The stream URL.
 * @returns {Promise<Stream>} The stream once the headers came.
 */
function openStream(url) {
  return new Promise((resolve) => {
    /** @type {string[]} */
    const events = [];
    /** @type {string} */
    let buffer = '';
    /** @type {Array<() => void>} */
    const waiters = [];
    /** @type {import('node:http').ClientRequest} */
    const req = request(url, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        /** @type {number} */
        let end = buffer.indexOf('\n\n');
        while (end >= 0) {
          events.push(buffer.slice(0, end));
          buffer = buffer.slice(end + 2);
          end = buffer.indexOf('\n\n');
        }
        for (const waiter of waiters.splice(0)) waiter();
      });
      res.on('error', () => undefined);
      resolve({
        events,
        status: res.statusCode || 0,
        close: () => req.destroy(),
        wait: (count, ms = 3000) => new Promise((done, fail) => {
          /** @type {NodeJS.Timeout} */
          const timer = setTimeout(() => fail(new Error(`only ${events.length} events`)), ms);
          /**
           * Check whether enough events came.
           * @returns {void}
           */
          function check() {
            if (events.length >= count) {
              clearTimeout(timer);
              done(undefined);
            } else waiters.push(check);
          }
          check();
        }),
      });
    });
    req.on('error', () => undefined);
    req.end();
  });
}

test('global mode: users read the snapshot, never PRIM; ETag, 304 and CDN headers', async () => {
  /** @type {{seed: number, calls: number}} */
  const state = { seed: 1, calls: 0 };
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T08:00:00Z') };
  /** @type {import('./helpers.js').Running} */
  const app = await start({ PRIM_API_KEY: 'fake-key-for-tests', PRIM_MODE: 'global', DEPARTURES_PER_MINUTE: '1000' }, countingFetch(holder, state));
  Object.defineProperty(holder, 'now', { get: () => app.clock.now });
  try {
    /** @type {import('./helpers.js').Answer} */
    const early = await call(`${app.base}/api/departures?stop=IDFM:400001`);
    assert.equal(early.status, 200);
    assert.equal(early.body.pending, true, 'before the first poll: pending, no call');
    assert.equal(state.calls, 0);
    await app.poller?.pollGlobal();
    assert.equal(state.calls, 1);
    /** @type {string} */
    const knownQuay = /** @type {string} */ ([...Array(40).keys()].map((index) => `${400001 + index}`).find((id) => app.snapshot.get(`STIF:StopPoint:Q:${id}:`)));
    /** @type {import('./helpers.js').Answer} */
    const first = await call(`${app.base}/api/departures?stop=IDFM:${knownQuay}`);
    assert.equal(first.status, 200);
    assert.equal(first.body.stop, `IDFM:${knownQuay}`);
    assert.equal(first.body.stale, false);
    assert.equal(first.body.source, 'global');
    assert.match(first.body.credit, /Licence Mobilités/);
    assert.ok(first.body.departures.length > 0);
    assert.equal(first.headers.get('cache-control'), 'public, max-age=15, stale-while-revalidate=30, stale-if-error=300', 'no s-maxage (Cloudflare)');
    assert.equal(first.body.fetchedAt, app.clock.now.toISOString(), 'when our server got it');
    /** @type {string} */
    const etag = /** @type {string} */ (first.headers.get('etag'));
    assert.match(etag, /^W\/"[A-Za-z0-9_-]{16}"$/);
    /** @type {import('./helpers.js').Answer} */
    const again = await call(`${app.base}/api/departures?stop=IDFM:${knownQuay}`, { headers: { 'if-none-match': etag } });
    assert.equal(again.status, 304);
    assert.equal(again.body, null);
    assert.equal(again.headers.get('etag'), etag);
    for (/** @type {number} */ let index = 0; index < 200; index += 1) await call(`${app.base}/api/departures?stop=IDFM:${400001 + (index % 40)}`);
    assert.equal(state.calls, 1, '200 reads, still one PRIM call');
    /** @type {import('./helpers.js').Answer} */
    const missing = await call(`${app.base}/api/departures?stop=IDFM:999999`);
    assert.deepEqual([missing.body.covered, missing.body.pending, missing.body.hint, missing.body.reason], [false, false, 'timetable', 'not_in_feed']);
    /* stale: no success for more than three intervals */
    app.clock.now = new Date(app.clock.now.getTime() + 271000);
    /** @type {import('./helpers.js').Answer} */
    const stale = await call(`${app.base}/api/departures?stop=IDFM:${knownQuay}`, { headers: { 'if-none-match': etag } });
    assert.equal(stale.status, 200, 'the ETag changes when the data turns stale');
    assert.equal(stale.body.stale, true);
    assert.equal(stale.headers.get('cache-control'), 'public, max-age=5, stale-if-error=300');
    /** @type {import('./helpers.js').Answer} */
    const health = await call(`${app.base}/healthz`);
    assert.equal(health.body.mode, 'global');
    assert.equal(health.body.realtime.callsToday.global, 1);
    assert.equal(health.body.realtime.plannedGlobalPerDay, 862);
    assert.equal(health.body.quota.used, 1);
    assert.ok(!JSON.stringify(health.body).includes('fake-key'), 'no secret in health');
    assert.equal(app.store.primCalls('2027-01-19').global, 1, 'the count is stored');
  } finally {
    await app.close();
  }
});

test('hot mode: an unknown stop is pending and polled by the scheduler, not by the request', async () => {
  /** @type {{seed: number, calls: number}} */
  const state = { seed: 1, calls: 0 };
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T08:00:00Z') };
  /** @type {import('./helpers.js').Running} */
  const app = await start({ PRIM_API_KEY: 'fake-key-for-tests', PRIM_MODE: 'hot', START_POLLER: '1' }, countingFetch(holder, state));
  Object.defineProperty(holder, 'now', { get: () => app.clock.now });
  try {
    /** @type {import('./helpers.js').Answer} */
    const first = await call(`${app.base}/api/departures?stop=IDFM:473921`);
    assert.equal(first.body.pending, true);
    assert.equal(first.headers.get('cache-control'), 'public, max-age=5');
    assert.equal(state.calls, 0, 'the request itself never calls PRIM');
    await app.timers.advance(1);
    assert.equal(state.calls, 1, 'the scheduler did');
    /** @type {import('./helpers.js').Answer} */
    const second = await call(`${app.base}/api/departures?stop=STIF:StopPoint:Q:473921:`);
    assert.equal(second.body.source, 'stop');
    assert.equal(second.body.departures.length, 3);
    assert.equal(second.headers.get('cache-control'), 'public, max-age=15, stale-while-revalidate=30, stale-if-error=300');
    assert.equal((await call(`${app.base}/api/departures?stop=bad`)).status, 400);
  } finally {
    await app.close();
  }
});

test('without a key: 503 and no poll in the central modes', async () => {
  /** @type {{seed: number, calls: number}} */
  const state = { seed: 1, calls: 0 };
  /** @type {import('./helpers.js').Running} */
  const app = await start({ PRIM_MODE: 'hot', START_POLLER: '1' }, countingFetch({ now: new Date() }, state));
  try {
    assert.equal((await call(`${app.base}/api/departures?stop=IDFM:1`)).status, 503);
    await app.timers.advance(600000);
    assert.equal(state.calls, 0);
  } finally {
    await app.close();
  }
});

test('Server-Sent Events: first data at once, a push when the snapshot changes, heartbeat, limits', async () => {
  /** @type {{seed: number, calls: number}} */
  const state = { seed: 1, calls: 0 };
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T08:00:00Z') };
  /** @type {import('./helpers.js').Running} */
  const app = await start({ PRIM_API_KEY: 'fake-key-for-tests', PRIM_MODE: 'global', STREAMS_MAX: '10', STREAMS_PER_IP: '1', STREAM_HEARTBEAT_SECONDS: '1' }, countingFetch(holder, state));
  Object.defineProperty(holder, 'now', { get: () => app.clock.now });
  try {
    await app.poller?.pollGlobal();
    /** @type {string} */
    const quay = /** @type {string} */ ([...Array(40).keys()].map((index) => `${400001 + index}`).find((id) => app.snapshot.get(`STIF:StopPoint:Q:${id}:`)));
    assert.equal((await call(`${app.base}/api/departures/stream?stops=${Array(11).fill('IDFM:1').join(',')}`)).status, 400, 'at most 10 stops');
    /** @type {Stream} */
    const stream = await openStream(`${app.base}/api/departures/stream?stops=IDFM:${quay},IDFM:999999`);
    assert.equal(stream.status, 200);
    await stream.wait(2);
    assert.match(stream.events[0], /^retry: /);
    assert.match(stream.events[1], /^event: departures\nid: [A-Za-z0-9_-]{16}\ndata: \{"stop":"IDFM:/);
    /** @type {Stream} */
    const refused = await openStream(`${app.base}/api/departures/stream?stops=IDFM:${quay}`);
    assert.equal(refused.status, 429, 'one stream per IP here');
    refused.close();
    state.seed = 2;
    await app.poller?.pollGlobal();
    await stream.wait(3);
    assert.match(stream.events[2], /^event: departures\n/);
    assert.equal(state.calls, 2, 'streams add no PRIM call');
    await stream.wait(4, 2500);
    assert.ok(stream.events.slice(3).some((event) => event === ': ping'));
    stream.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await call(`${app.base}/healthz`)).body.streams, 0, 'closed streams are released');
  } finally {
    await app.close();
  }
  /** @type {import('./helpers.js').Running} */
  const off = await start({ PRIM_API_KEY: 'fake-key-for-tests' });
  try {
    assert.equal((await call(`${off.base}/api/departures/stream?stops=IDFM:1`)).status, 404, 'off by default');
  } finally {
    await off.close();
  }
});

test('worker thread: the whole-network poll against the local fake PRIM server (gzip)', async () => {
  /** @type {import('./fake-prim.js').FakePrim} */
  const fake = await startFakePrim({ global: { journeys: 400, callsPerJourney: 20, quays: 2000, nowMs: Date.now(), seed: 3 } });
  try {
    /** @type {import('../src/snapshot.js').Snapshot} */
    const snapshot = createSnapshot();
    /** @type {import('../src/poller.js').Poller} */
    const poller = createPoller({
      mode: 'global', apiKey: FAKE_KEY, globalUrl: fake.globalUrl, stopUrl: fake.stopUrl, timeoutMs: 5000, globalTimeoutMs: 20000,
      globalSeconds: 90, stopSeconds: 60, hotWindowMinutes: 15, hotMaxStops: 300, maxPerSecond: 5, night: null, timeZone: 'Europe/Paris',
      worker: true, areasFile: '', quotaGlobal: 0, quotaStop: 0, snapshot,
    });
    /** @type {import('../src/poller.js').GlobalOutcome} */
    const outcome = await poller.pollGlobal();
    assert.equal(outcome.status, 200);
    assert.equal(outcome.error, '');
    assert.ok(snapshot.size().global > 1000, `${snapshot.size().global} stops`);
    assert.equal(fake.calls.global, 1);
    assert.deepEqual([/** @type {any} */ (poller.stats(Date.now())).primQuota.global.fromPrim, /** @type {any} */ (poller.stats(Date.now())).primQuota.global.remaining], [true, 1499], 'quota read from the headers');
    fake.setStatus('global', 429, 60);
    assert.equal((await poller.pollGlobal()).status, 429);
    assert.ok(snapshot.size().global > 1000, 'a failure keeps the last snapshot');
    /** @type {import('../src/poller.js').Poller} */
    const wrongKey = createPoller({
      mode: 'global', apiKey: 'wrong', globalUrl: fake.globalUrl, stopUrl: fake.stopUrl, timeoutMs: 5000, globalTimeoutMs: 20000,
      globalSeconds: 90, stopSeconds: 60, hotWindowMinutes: 15, hotMaxStops: 300, maxPerSecond: 5, night: null, timeZone: 'Europe/Paris',
      worker: true, areasFile: '', quotaGlobal: 0, quotaStop: 0, snapshot: createSnapshot(),
    });
    fake.setStatus('global', 200);
    assert.equal((await wrongKey.pollGlobal()).status, 401);
  } finally {
    await fake.close();
  }
});

test('hot mode against the fake PRIM server: no per-second 429, cache hits counted, stops at the reserve, timeouts and 500', async () => {
  /** @type {import('./fake-prim.js').FakePrim} */
  const fake = await startFakePrim();
  /** @type {import('./fake-prim.js').FakePrim} */
  const tight = await startFakePrim({ limits: { stop: 51, global: 1500 } });
  /** @type {import('../src/poller.js').Poller[]} */
  const pollers = [];
  /** @type {import('../src/poller.js').Poller | null} */
  let broken = null;
  /**
   * Make a hot poller against a fake, one stop every second.
   * @param {import('./fake-prim.js').FakePrim} prim The fake.
   * @returns {{poller: import('../src/poller.js').Poller, snapshot: import('../src/snapshot.js').Snapshot}} The poller.
   */
  function hotOn(prim) {
    /** @type {import('../src/snapshot.js').Snapshot} */
    const snapshot = createSnapshot();
    /** @type {import('../src/poller.js').Poller} */
    const made = createPoller({
      mode: 'hot', apiKey: FAKE_KEY, globalUrl: prim.globalUrl, stopUrl: prim.stopUrl, timeoutMs: 2000, globalTimeoutMs: 2000,
      globalSeconds: 90, stopSeconds: 1, hotWindowMinutes: 15, hotMaxStops: 300, maxPerSecond: 4, night: null, timeZone: 'Europe/Paris',
      worker: false, areasFile: '', quotaGlobal: 0, quotaStop: 0, snapshot, log: () => {},
    });
    pollers.push(made);
    made.start();
    return { poller: made, snapshot };
  }
  /**
   * Keep three stops on screen for a while.
   * @param {import('../src/poller.js').Poller} poller The poller.
   * @param {number} ms How long.
   * @returns {Promise<void>} Resolves after it.
   */
  async function watch(poller, ms) {
    for (/** @type {number} */ let waited = 0; waited < ms; waited += 250) {
      for (/** @type {number} */ let index = 1; index <= 3; index += 1) poller.touch(`STIF:StopPoint:Q:${index}:`, Date.now());
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  try {
    /** @type {{poller: import('../src/poller.js').Poller, snapshot: import('../src/snapshot.js').Snapshot}} */
    const open = hotOn(fake);
    await watch(open.poller, 2500);
    assert.ok(fake.calls.stop >= 5 && fake.calls.stop <= 10, `${fake.calls.stop} calls in 2.5 s for 3 stops every second`);
    assert.equal(fake.calls.burst, 0, 'never over 5 a second');
    assert.ok(fake.maxPerSecondSeen() <= 4);
    /** @type {any} */
    const quota = open.poller.stats(Date.now()).primQuota;
    assert.equal(quota.stop.remaining, 1000000 - fake.calls.stop, 'remaining read from the headers');
    assert.equal(quota.stop.lastCacheStatus, 'Hit', 'a stop asked again within 30 s is a PRIM cache hit, and still counted');
    assert.ok(open.snapshot.get('STIF:StopPoint:Q:1:'));
    /** @type {{poller: import('../src/poller.js').Poller, snapshot: import('../src/snapshot.js').Snapshot}} */
    const low = hotOn(tight);
    await watch(low.poller, 1500);
    assert.ok(tight.calls.stop >= 1 && tight.calls.stop <= 2, `${tight.calls.stop}: one answer says 50 left, the reserve`);
    assert.equal(/** @type {any} */ (low.poller.stats(Date.now())).primQuota.stop.level, 'stop');
    assert.equal(low.poller.lookup('STIF:StopPoint:Q:2:', Date.now()).reason, 'quota', 'the app is told why: timetable');
    /* slow and failing answers */
    /** @type {import('./fake-prim.js').FakePrim} */
    const slow = await startFakePrim();
    try {
      slow.setDelay('stop', 1500);
      broken = createPoller({
        mode: 'hot', apiKey: FAKE_KEY, globalUrl: slow.globalUrl, stopUrl: slow.stopUrl, timeoutMs: 200, globalTimeoutMs: 2000,
        globalSeconds: 90, stopSeconds: 1, hotWindowMinutes: 15, hotMaxStops: 300, maxPerSecond: 4, night: null, timeZone: 'Europe/Paris',
        worker: false, areasFile: '', quotaGlobal: 0, quotaStop: 0, snapshot: createSnapshot(), log: () => {},
      });
      broken.start();
      broken.touch('STIF:StopPoint:Q:1:', Date.now());
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.equal(broken.calls(Date.now()).failures, 1, 'a timeout is a failure');
      assert.equal(broken.lookup('STIF:StopPoint:Q:1:', Date.now()).pending, true, 'no data yet: still pending, the user is not kept waiting');
      slow.setDelay('stop', 0);
      slow.setStatus('stop', 500);
      for (/** @type {number} */ let index = 2; index <= 6; index += 1) broken.touch(`STIF:StopPoint:Q:${index}:`, Date.now());
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(/** @type {any} */ (broken.stats(Date.now())).breaker.stop.state, 'open', '500s open the breaker');
      broken.stop();
    } finally {
      await slow.close();
    }
  } finally {
    for (const made of pollers) made.stop();
    if (broken) broken.stop();
    await fake.close();
    await tight.close();
  }
});
