/**
 * The central poller on a virtual clock: call counts per day, spacing of per-stop calls, the hot set and its expiry,
 * back-off, quiet hours, pacing to PRIM's quota and its levels, 429 handling, the circuit breaker, the kill switch,
 * concurrency and per-second limits, stop areas, and the count kept across restarts. PRIM is a fake fetch.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPoller, plannedGlobalPerDay, plannedHotMaxPerDay, localMinutes } from '../src/poller.js';
import { createBudget, createBreaker, allowedRate, reserveOf, rateLimitOf } from '../src/ratelimit.js';
import { createSnapshot } from '../src/snapshot.js';
import { indexGlobal, areasOf } from '../src/global.js';
import { openStore } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { createVirtualClock } from './virtual-clock.js';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { estimatedTimetableText, stopMonitoringAnswer } from './fake-prim.js';

/**
 * @typedef {{url: string, at: number}} Logged
 * @typedef {{poller: import('../src/poller.js').Poller, clock: import('./virtual-clock.js').VirtualClock,
 *   snapshot: import('../src/snapshot.js').Snapshot}} Made
 * @typedef {{fetch: import('../src/poller.js').PollFetch, log: Logged[], set: (kind: 'stop' | 'global',
 *   status: number, retryAfter?: number) => void, headers: Record<string, Record<string, string>>,
 *   hold: {ms: number, timers: import('../src/poller.js').Timers | null}, open: () => number,
 *   most: () => number}} FakeFetch
 */

/**
 * The night of the defaults: 01:30 to 05:00 Paris time, every 300 s.
 * @type {import('../src/config.js').Night}
 */
const NIGHT = { start: 90, end: 300, seconds: 300 };

/**
 * Make a fake PRIM as a fetch function that logs each call with the virtual time.
 * @param {{now: Date}} holder The clock holder.
 * @returns {FakeFetch} The fake.
 */
function fakeFetch(holder) {
  /** @type {Logged[]} */
  const log = [];
  /** @type {Record<string, {status: number, retryAfter: number}>} */
  const forced = { stop: { status: 200, retryAfter: 0 }, global: { status: 200, retryAfter: 0 } };
  /** @type {Record<string, Record<string, string>>} */
  const headers = { stop: {}, global: {} };
  /** @type {{ms: number, timers: import('../src/poller.js').Timers | null}} */
  const hold = { ms: 0, timers: null };
  /** @type {{open: number, most: number}} */
  const running = { open: 0, most: 0 };
  return {
    log,
    headers,
    hold,
    open: () => running.open,
    most: () => running.most,
    set: (kind, status, retryAfter = 0) => {
      forced[kind] = { status, retryAfter };
    },
    fetch: async (url) => {
      /** @type {number} */
      const at = holder.now.getTime();
      log.push({ url, at });
      /** @type {'stop' | 'global'} */
      const kind = url.includes('estimated-timetable') ? 'global' : 'stop';
      /** @type {{status: number, retryAfter: number}} */
      const answer = forced[kind];
      /** @type {string} */
      const ref = decodeURIComponent(url.split('MonitoringRef=')[1] || '');
      running.open += 1;
      running.most = Math.max(running.most, running.open);
      if (hold.ms && hold.timers) {
        /** @type {import('../src/poller.js').Timers} */
        const timers = hold.timers;
        await new Promise((resolve) => timers.setTimeout(() => resolve(undefined), hold.ms));
      }
      running.open -= 1;
      return {
        status: answer.status,
        ok: answer.status === 200,
        headers: { get: (name) => (name === 'retry-after' && answer.retryAfter ? String(answer.retryAfter) : headers[kind][name] ?? null) },
        json: async () => (kind === 'global' ? JSON.parse(estimatedTimetableText({ journeys: 20, callsPerJourney: 5, quays: 50, nowMs: at, seed: Math.floor(at / 1000) })) : stopMonitoringAnswer(ref, at, 4)),
      };
    },
  };
}

/**
 * Make a poller with test defaults.
 * @param {{now: Date}} holder The clock holder.
 * @param {FakeFetch} prim The fake PRIM.
 * @param {Partial<import('../src/poller.js').PollerOptions>} [over] Settings to change.
 * @returns {Made} The poller, its clock and snapshot.
 */
function make(holder, prim, over = {}) {
  /** @type {import('./virtual-clock.js').VirtualClock} */
  const clock = createVirtualClock(holder);
  /** @type {import('../src/snapshot.js').Snapshot} */
  const snapshot = createSnapshot();
  /** @type {import('../src/poller.js').Poller} */
  const poller = createPoller({
    mode: 'global', apiKey: 'k', globalUrl: 'https://prim.example/estimated-timetable', stopUrl: 'https://prim.example/stop-monitoring',
    timeoutMs: 1000, globalTimeoutMs: 1000, globalSeconds: 90, stopSeconds: 60, hotWindowMinutes: 15, hotMaxStops: 300,
    maxPerSecond: 5, night: null, timeZone: 'Europe/Paris', worker: false, areasFile: '', quotaGlobal: 0, quotaStop: 0,
    snapshot, fetch: prim.fetch, timers: clock, ...over,
  });
  return { poller, clock, snapshot };
}

/**
 * Give the gaps between consecutive logged calls.
 * @param {Logged[]} log The calls.
 * @returns {number[]} Milliseconds.
 */
function gaps(log) {
  return log.slice(1).map((entry, index) => entry.at - log[index].at);
}

test('day-count formulas', () => {
  assert.equal(plannedGlobalPerDay(60, null), 1440);
  assert.equal(plannedGlobalPerDay(90, null), 960);
  assert.equal(plannedGlobalPerDay(90, NIGHT), 862, '20.5 h at 90 s + 3.5 h at 300 s');
  assert.equal(plannedHotMaxPerDay(300, 60, 5, null), 432000);
  assert.equal(plannedHotMaxPerDay(1000, 60, 5, null), 432000, 'capped by 5 calls a second');
  assert.equal(plannedHotMaxPerDay(100, 60, 5, null), 144000);
  assert.equal(localMinutes('Europe/Paris')(Date.parse('2027-01-19T00:30:00Z')), 90, 'UTC+1 in winter');
  assert.equal(localMinutes('Europe/Paris')(Date.parse('2027-07-19T00:30:00Z')), 150, 'UTC+2 in summer');
});

test('global: one call per interval, constant, whatever the requests', async () => {
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T08:00:00Z') };
  /** @type {FakeFetch} */
  const prim = fakeFetch(holder);
  /** @type {Made} */
  const { poller, clock, snapshot } = make(holder, prim);
  poller.start();
  await clock.advance(3600000);
  assert.equal(prim.log.length, 41, 'at 0 s and every 90 s for an hour');
  assert.ok(gaps(prim.log).every((gap) => gap === 90000));
  assert.ok(snapshot.size().global > 10);
  /* a thousand user lookups cause no call */
  for (/** @type {number} */ let index = 0; index < 1000; index += 1) {
    poller.touch(`STIF:StopPoint:Q:${index}:`, clock.now());
    poller.lookup(`STIF:StopPoint:Q:${index}:`, clock.now());
  }
  await clock.advance(1000);
  assert.equal(prim.log.length, 41);
  assert.equal(poller.hotSize(), 0, 'global mode keeps no hot set');
  assert.equal(poller.calls(clock.now()).global, 41);
  poller.stop();
});

test('global: quiet hours slow the poll down', async () => {
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T00:00:00Z') };
  /** @type {FakeFetch} */
  const prim = fakeFetch(holder);
  /** @type {Made} */
  const { poller, clock } = make(holder, prim, { night: NIGHT });
  assert.equal(poller.inNight(Date.parse('2027-01-19T00:30:00Z')), true, '01:30 Paris');
  assert.equal(poller.inNight(Date.parse('2027-01-19T04:00:00Z')), false, '05:00 Paris');
  poller.start();
  await clock.advance(86400000);
  assert.ok(Math.abs(prim.log.length - plannedGlobalPerDay(90, NIGHT)) <= 2, `${prim.log.length} calls in a day`);
  /** @type {number[]} */
  const nightGaps = gaps(prim.log.filter((entry) => entry.at >= Date.parse('2027-01-19T00:40:00Z') && entry.at < Date.parse('2027-01-19T03:50:00Z')));
  assert.ok(nightGaps.length > 30 && nightGaps.every((gap) => gap === 300000));
  poller.stop();
});

test('global: back-off on 5xx, Retry-After on a per-second 429, pause until reset on a daily 429', async () => {
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T08:00:00Z') };
  /** @type {FakeFetch} */
  const prim = fakeFetch(holder);
  /** @type {Made} */
  const { poller, clock } = make(holder, prim);
  prim.set('global', 503);
  poller.start();
  await clock.advance(1);
  assert.equal(poller.nextGlobalDelay(clock.now()), 180000, 'one failure: twice the interval');
  await clock.advance(180000);
  assert.equal(poller.nextGlobalDelay(clock.now()), 360000, 'two failures: four times');
  prim.set('global', 429, 1200);
  prim.headers.global = { 'x-ratelimit-limit-day': '1500', 'x-ratelimit-remaining-day': '700', 'ratelimit-reset': '50000' };
  await clock.advance(360000);
  assert.ok(Math.abs(poller.nextGlobalDelay(clock.now()) - 1200000) <= 1000, 'per-second 429: Retry-After 1200 s wins');
  prim.set('global', 200);
  await clock.advance(1200000);
  assert.equal(poller.nextGlobalDelay(clock.now()), 90000);
  assert.equal(prim.log.length, 4);
  assert.equal(poller.calls(clock.now()).failures, 3);
  /* the day's quota spent: no call until ratelimit-reset, never retried */
  prim.set('global', 429);
  prim.headers.global = { 'x-ratelimit-limit-day': '1500', 'x-ratelimit-remaining-day': '0', 'ratelimit-reset': '20000' };
  await clock.advance(90000);
  assert.equal(prim.log.length, 5);
  await clock.advance(19000000);
  assert.equal(prim.log.length, 5, 'paused until the reset');
  prim.set('global', 200);
  await clock.advance(2000000);
  assert.ok(prim.log.length > 5, 'calls again after the reset');
  poller.stop();
});

test('global: the snapshot turns stale after three intervals without success', async () => {
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T08:00:00Z') };
  /** @type {FakeFetch} */
  const prim = fakeFetch(holder);
  /** @type {Made} */
  const { poller, clock, snapshot } = make(holder, prim);
  await poller.pollGlobal();
  /** @type {string} */
  const ref = /** @type {string} */ ([...Array(60).keys()].map((index) => `STIF:StopPoint:Q:${400001 + index}:`).find((item) => snapshot.get(item)));
  assert.equal(poller.lookup(ref, clock.now()).stale, false);
  assert.equal(poller.lookup('STIF:StopPoint:Q:1:', clock.now()).covered, false, 'a stop the global answer lacks');
  assert.equal(poller.lookup(ref, clock.now() + 270000).stale, false);
  assert.equal(poller.lookup(ref, clock.now() + 270001).stale, true);
});

test('hot: calls spread evenly over the interval, one stop at a time', async () => {
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T08:00:00Z') };
  /** @type {FakeFetch} */
  const prim = fakeFetch(holder);
  /** @type {Made} */
  const { poller, clock, snapshot } = make(holder, prim, { mode: 'hot' });
  poller.start();
  for (/** @type {number} */ let index = 0; index < 10; index += 1) poller.touch(`STIF:StopPoint:Q:${index + 1}:`, clock.now());
  assert.equal(prim.log.length, 0, 'touch never calls PRIM itself');
  /** @type {number} */
  const startMs = clock.now();
  for (/** @type {number} */ let minute = 0; minute < 10; minute += 1) {
    for (/** @type {number} */ let index = 0; index < 10; index += 1) poller.touch(`STIF:StopPoint:Q:${index + 1}:`, clock.now());
    await clock.advance(60000);
  }
  assert.ok(prim.log.length >= 100 && prim.log.length <= 102, `${prim.log.length} calls for 10 stops x 10 minutes`);
  /** @type {number[]} */
  const steady = gaps(prim.log.filter((entry) => entry.at - startMs > 60000));
  assert.ok(steady.every((gap) => gap === 6000), 'one call every 60 s / 10 stops');
  assert.ok(snapshot.get('STIF:StopPoint:Q:3:'));
  /* a minute with 600 hot stops: capped at 5 calls a second */
  /** @type {import('../src/poller.js').Poller} */
  const busy = make(holder, prim, { mode: 'hot', hotMaxStops: 1000 }).poller;
  for (/** @type {number} */ let index = 0; index < 600; index += 1) busy.touch(`STIF:StopPoint:Q:${index + 1}:`, clock.now());
  assert.equal(busy.hotSpacing(clock.now()), 200);
  poller.stop();
});

test('hot: stops expire after the window; old data is kept a while; when full, new stops wait', async () => {
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T08:00:00Z') };
  /** @type {FakeFetch} */
  const prim = fakeFetch(holder);
  /** @type {Made} */
  const { poller, clock, snapshot } = make(holder, prim, { mode: 'hot', hotMaxStops: 3 });
  poller.start();
  for (/** @type {number} */ let index = 1; index <= 4; index += 1) {
    poller.touch(`STIF:StopPoint:Q:${index}:`, clock.now());
    await clock.advance(1000);
  }
  assert.equal(poller.hotSize(), 3);
  assert.deepEqual(poller.lookup('STIF:StopPoint:Q:4:', clock.now()), { stale: false, pending: false, covered: false, reason: 'full' }, 'full: timetable hint, no call');
  assert.equal(/** @type {{refused: number}} */ (poller.stats(clock.now()).hot).refused, 1);
  assert.ok(!prim.log.some((entry) => entry.url.includes('Q%3A4%3A')));
  await clock.advance(19 * 60000);
  assert.equal(poller.hotSize(), 0);
  /** @type {import('../src/poller.js').Lookup} */
  const old = poller.lookup('STIF:StopPoint:Q:1:', clock.now());
  assert.ok(old.entry && old.stale, 'old data is still served, marked stale');
  /** @type {number} */
  const before = prim.log.length;
  await clock.advance(30 * 60000);
  assert.equal(prim.log.length, before, 'no calls once nobody asks');
  assert.equal(snapshot.size().stop, 0, 'data older than STALE_KEEP_MINUTES is dropped');
  poller.touch('STIF:StopPoint:Q:4:', clock.now());
  await clock.advance(1);
  assert.ok(prim.log.some((entry) => entry.url.includes('Q%3A4%3A')), 'a freed slot takes the waiting stop at once');
  poller.stop();
});

test('hot: a failed stop is left alone 10 s; the circuit breaker opens after 5 failures in a row', async () => {
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T08:00:00Z') };
  /** @type {FakeFetch} */
  const prim = fakeFetch(holder);
  /** @type {Made} */
  const { poller, clock } = make(holder, prim, { mode: 'hot', stopSeconds: 10 });
  poller.start();
  prim.set('stop', 500);
  poller.touch('STIF:StopPoint:Q:1:', clock.now());
  await clock.advance(9000);
  assert.equal(prim.log.length, 1, 'one failure, then 10 s without asking again');
  /** @type {number} */
  const want = 20;
  for (/** @type {number} */ let index = 2; index <= want; index += 1) poller.touch(`STIF:StopPoint:Q:${index}:`, clock.now());
  await clock.advance(5000);
  /** @type {number} */
  const atOpen = prim.log.length;
  assert.equal(atOpen, 4, 'half of 4 calls in 30 s failed (all of them)');
  assert.equal(/** @type {any} */ (poller.stats(clock.now())).breaker.stop.state, 'open');
  assert.equal(poller.lookup('STIF:StopPoint:Q:9:', clock.now()).reason, 'breaker');
  for (/** @type {number} */ let step = 0; step < 5; step += 1) {
    for (/** @type {number} */ let index = 1; index <= want; index += 1) poller.touch(`STIF:StopPoint:Q:${index}:`, clock.now());
    await clock.advance(10000);
  }
  assert.equal(prim.log.length, atOpen, 'open: no call for 60 s');
  prim.set('stop', 200);
  await clock.advance(12000);
  assert.ok(prim.log.length > atOpen + 1, 'the trial call worked: closed again');
  assert.equal(/** @type {any} */ (poller.stats(clock.now())).breaker.stop.state, 'closed');
  poller.stop();
});

test('hot: a per-second 429 is retried once after 1 to 2 s; a daily 429 is never retried', async () => {
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T08:00:00Z') };
  /** @type {FakeFetch} */
  const prim = fakeFetch(holder);
  /** @type {Made} */
  const { poller, clock } = make(holder, prim, { mode: 'hot', random: () => 0.5 });
  poller.start();
  prim.set('stop', 429);
  prim.headers.stop = { 'x-ratelimit-limit-day': '1000000', 'x-ratelimit-remaining-day': '900000', 'ratelimit-reset': '50000' };
  poller.touch('STIF:StopPoint:Q:1:', clock.now());
  await clock.advance(1499);
  assert.equal(prim.log.length, 1);
  await clock.advance(1);
  assert.equal(prim.log.length, 2, 'retried 1.5 s later');
  await clock.advance(30000);
  assert.equal(prim.log.length, 2, 'only once');
  prim.headers.stop = { 'x-ratelimit-limit-day': '1000000', 'x-ratelimit-remaining-day': '0', 'ratelimit-reset': '7200' };
  poller.touch('STIF:StopPoint:Q:1:', clock.now());
  await clock.advance(40000);
  assert.equal(prim.log.length, 3);
  assert.equal(poller.lookup('STIF:StopPoint:Q:2:', clock.now()).reason, 'quota');
  for (/** @type {number} */ let step = 0; step < 14; step += 1) {
    poller.touch('STIF:StopPoint:Q:1:', clock.now());
    await clock.advance(500000);
  }
  assert.equal(prim.log.length, 3, 'daily 429: nothing until ratelimit-reset');
  poller.stop();
});

test('hot: at most PRIM_MAX_CONCURRENT calls at once and 4 a second, one per stop, even with slow answers', async () => {
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T08:00:00Z') };
  /** @type {FakeFetch} */
  const prim = fakeFetch(holder);
  /** @type {Made} */
  const { poller, clock } = make(holder, prim, { mode: 'hot', maxPerSecond: 4, maxConcurrent: 2, hotMaxStops: 1000, timeoutMs: 30000 });
  prim.hold.timers = clock;
  prim.hold.ms = 2000;
  poller.start();
  for (/** @type {number} */ let minute = 0; minute < 3; minute += 1) {
    for (/** @type {number} */ let index = 1; index <= 500; index += 1) poller.touch(`STIF:StopPoint:Q:${index}:`, clock.now());
    await clock.advance(60000);
  }
  assert.ok(prim.most() <= 2, `${prim.most()} at once`);
  /** @type {Map<number, number>} */
  const perSecond = new Map();
  for (const entry of prim.log) perSecond.set(Math.floor(entry.at / 1000), (perSecond.get(Math.floor(entry.at / 1000)) || 0) + 1);
  assert.ok(Math.max(...perSecond.values()) <= 4, 'never more than 4 in one second');
  /** @type {Set<string>} */
  const seen = new Set(prim.log.map((entry) => entry.url));
  assert.equal(seen.size, prim.log.length, 'with 500 stops, no stop was asked twice in 3 minutes');
  prim.hold.ms = 0;
  prim.log.length = 0;
  for (/** @type {number} */ let index = 1; index <= 500; index += 1) poller.touch(`STIF:StopPoint:Q:${index}:`, clock.now());
  await clock.advance(10000);
  assert.ok(prim.log.length >= 38 && prim.log.length <= 41, `fast answers: 4 a second (${prim.log.length} in 10 s)`);
  poller.stop();
});

test('kill switch: PRIM_ENABLED=0 or the kill file stops every call', async () => {
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T08:00:00Z') };
  /** @type {FakeFetch} */
  const prim = fakeFetch(holder);
  /** @type {Made} */
  const off = make(holder, prim, { mode: 'hot', enabled: false });
  off.poller.start();
  off.poller.touch('STIF:StopPoint:Q:1:', off.clock.now());
  await off.clock.advance(120000);
  assert.equal(prim.log.length, 0);
  assert.equal(off.poller.lookup('STIF:StopPoint:Q:1:', off.clock.now()).reason, 'off');
  /** @type {string} */
  const file = join(mkdtempSync(join(tmpdir(), 'kill-')), 'stop');
  /** @type {Made} */
  const { poller, clock } = make(holder, prim, { mode: 'hot', killFile: file });
  poller.start();
  poller.touch('STIF:StopPoint:Q:1:', clock.now());
  await clock.advance(1);
  assert.equal(prim.log.length, 1);
  writeFileSync(file, '');
  for (/** @type {number} */ let step = 0; step < 5; step += 1) {
    poller.touch('STIF:StopPoint:Q:1:', clock.now());
    await clock.advance(60000);
  }
  assert.equal(prim.log.length, 1, 'no call while the file exists');
  assert.equal(/** @type {any} */ (poller.stats(clock.now())).killSwitch, true);
  rmSync(file);
  poller.touch('STIF:StopPoint:Q:1:', clock.now());
  await clock.advance(10000);
  assert.equal(prim.log.length, 2, 'back without a restart');
  poller.stop();
});

test('hot: a platform is polled through its stop area, and one answer fills every platform of it', async () => {
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T08:00:00Z') };
  /** @type {FakeFetch} */
  const prim = fakeFetch(holder);
  /** @type {string} */
  const file = join(mkdtempSync(join(tmpdir(), 'areas-')), 'areas.json');
  writeFileSync(file, JSON.stringify({ 'STIF:StopArea:SP:71264:': ['STIF:StopPoint:Q:1:', 'STIF:StopPoint:Q:2:'] }));
  /** @type {Made} */
  const { poller, clock, snapshot } = make(holder, prim, { mode: 'hot', areasFile: file });
  poller.start();
  poller.touch('STIF:StopPoint:Q:1:', clock.now());
  poller.touch('STIF:StopPoint:Q:2:', clock.now());
  assert.equal(poller.hotSize(), 1, 'one hot key for the two platforms');
  assert.equal(poller.keyOf('STIF:StopPoint:Q:2:'), 'STIF:StopArea:SP:71264:');
  await clock.advance(1000);
  assert.equal(prim.log.length, 1);
  assert.ok(prim.log[0].url.endsWith(`MonitoringRef=${encodeURIComponent('STIF:StopArea:SP:71264:')}`));
  assert.ok(snapshot.get('STIF:StopArea:SP:71264:'));
  assert.equal(poller.lookup('STIF:StopPoint:Q:1:', clock.now()).pending, true, 'the fake answer has no visit for Q:1, so it waits');
  poller.stop();
});

test('budget: reserve, allowed rate, levels at 50 / 80 / 95 % and the reserve, daily and burst 429', () => {
  assert.equal(reserveOf(1000), 50);
  assert.equal(reserveOf(1000000), 50000);
  assert.equal(allowedRate(900, 1000, 57600), 850 / 57600, 'the research example: 9 am Paris, 900 left');
  assert.ok(Math.abs(5 / allowedRate(900, 1000, 57600) - 339) < 1, '5 stops: TTL about 340 s');
  /** @type {string[]} */
  const lines = [];
  /** @type {import('../src/ratelimit.js').Budget} */
  const budget = createBudget(1000, (line) => lines.push(line));
  /** @type {number} */
  const nowMs = Date.parse('2027-01-19T08:00:00Z');
  assert.equal(budget.level(0, nowMs), 'normal', 'before PRIM said anything: the configured quota');
  assert.equal(budget.level(960, nowMs), 'stop', 'our own count at 96 %');
  /**
   * Feed one answer with the day's figures.
   * @param {number} remaining Calls left.
   * @param {number} [status] The HTTP status.
   * @returns {'ok' | 'daily' | 'burst'} What the budget made of it.
   */
  function said(remaining, status = 200) {
    /** @type {Map<string, string>} */
    const headers = new Map([['x-ratelimit-limit-day', '1000'], ['x-ratelimit-remaining-day', String(remaining)], ['ratelimit-reset', '57600'], ['x-cache-status', 'Hit']]);
    return budget.note(rateLimitOf({ get: (name) => headers.get(name) ?? null }), status, nowMs);
  }
  said(600);
  assert.equal(budget.level(0, nowMs), 'normal');
  said(450);
  assert.equal(budget.level(0, nowMs), 'watch');
  said(400);
  assert.equal(lines.length, 1, 'one log line a day at 50 %');
  said(150);
  assert.equal(budget.level(0, nowMs), 'tight');
  said(51);
  assert.equal(budget.level(0, nowMs), 'tight', '94.9 % used, above the reserve');
  said(45);
  assert.equal(budget.level(0, nowMs), 'stop', '95 % used');
  /** @type {import('../src/ratelimit.js').Budget} */
  const big = createBudget(0);
  /** @type {Map<string, string>} */
  const headers = new Map([['x-ratelimit-limit-day', '1000000'], ['x-ratelimit-remaining-day', '50000'], ['ratelimit-reset', '3600']]);
  big.note(rateLimitOf({ get: (name) => headers.get(name) ?? null }), 200, nowMs);
  assert.equal(big.level(0, nowMs), 'stop', 'at the reserve: no automatic call');
  assert.equal(big.pauseLeft(0, nowMs), 3601000);
  assert.equal(big.level(0, nowMs + 3601000), 'normal', 'after the reset');
  assert.equal(said(400, 429), 'burst', 'calls left: the per-second limit');
  assert.equal(said(0, 429), 'daily');
  assert.equal(budget.view(0, nowMs).lastCacheStatus, 'Hit');
});

test('breaker: opens on 5 in a row or half of 4+ calls in 30 s, one trial after 60 s', () => {
  /** @type {import('../src/ratelimit.js').Breaker} */
  const breaker = createBreaker();
  /** @type {number} */
  let nowMs = 0;
  for (/** @type {number} */ let index = 0; index < 4; index += 1) breaker.failure((nowMs += 40000));
  assert.equal(breaker.allow(nowMs), true, '4 in a row, spread out: still closed');
  breaker.failure((nowMs += 40000));
  assert.equal(breaker.allow(nowMs), false, '5 in a row: open');
  assert.equal(breaker.allow(nowMs + 59999), false);
  assert.equal(breaker.allow(nowMs + 60000), true, 'one trial');
  assert.equal(breaker.allow(nowMs + 60001), false, 'only one');
  breaker.failure(nowMs + 61000);
  assert.equal(breaker.allow(nowMs + 62000), false, 'trial failed: open again');
  breaker.success(nowMs + 122000);
  assert.equal(breaker.allow(nowMs + 122001), true);
  /** @type {import('../src/ratelimit.js').Breaker} */
  const rate = createBreaker();
  rate.success(1000);
  rate.failure(2000);
  rate.success(3000);
  assert.equal(rate.allow(3500), true);
  rate.failure(4000);
  assert.equal(rate.allow(4500), false, '2 of 4 in 30 s failed');
});

test("PRIM's headers drive the hot loop: tight doubles the TTL for stops on screen only, stop waits for the reset", async () => {
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T08:00:00Z') };
  /** @type {FakeFetch} */
  const prim = fakeFetch(holder);
  /** @type {Made} */
  const { poller, clock } = make(holder, prim, { mode: 'hot', quotaStop: 1000000 });
  poller.start();
  /**
   * Keep the 60 stops wanted.
   * @returns {void}
   */
  function want() {
    for (/** @type {number} */ let index = 1; index <= 60; index += 1) poller.touch(`STIF:StopPoint:Q:${index}:`, clock.now());
  }
  /**
   * Make PRIM say how much is left.
   * @param {number} remaining Calls left today.
   * @returns {void}
   */
  function left(remaining) {
    prim.headers.stop = { 'x-ratelimit-limit-day': '1000000', 'x-ratelimit-remaining-day': String(remaining), 'ratelimit-limit': '1000000', 'ratelimit-remaining': String(remaining), 'ratelimit-reset': '3600' };
  }
  left(600000);
  want();
  await clock.advance(3000);
  assert.equal(poller.hotSpacing(clock.now()), 1000, '40 % used: normal');
  left(150000);
  await clock.advance(1000);
  assert.equal(poller.stopInterval(clock.now()), 120, '85 % used: TTL doubled');
  assert.equal(poller.hotSpacing(clock.now()), 2000);
  assert.equal(/** @type {any} */ (poller.stats(clock.now())).primQuota.stop.level, 'tight');
  await clock.advance(91000);
  /** @type {number} */
  const idle = prim.log.length;
  await clock.advance(60000);
  assert.equal(prim.log.length, idle, 'nobody on screen for 90 s: no refresh while tight');
  want();
  await clock.advance(10000);
  assert.ok(prim.log.length > idle, 'back on screen: refreshed');
  left(40000);
  await clock.advance(3000);
  /** @type {number} */
  const before = prim.log.length;
  for (/** @type {number} */ let step = 0; step < 6; step += 1) {
    want();
    await clock.advance(5 * 60000);
  }
  assert.equal(prim.log.length, before, '96 % used: no call before the reset');
  left(1000000);
  for (/** @type {number} */ let step = 0; step < 4; step += 1) {
    want();
    await clock.advance(8 * 60000);
  }
  assert.ok(prim.log.length > before + 10, 'calls resume after the reset');
  poller.stop();
  /* global pacing from the header's numbers: 900 of 1,000 left at noon, reserve 50 */
  /** @type {{now: Date}} */
  const noon = { now: new Date('2027-01-19T12:00:00Z') };
  /** @type {FakeFetch} */
  const small = fakeFetch(noon);
  small.headers.global = { 'x-ratelimit-limit-day': '1000', 'x-ratelimit-remaining-day': '900', 'ratelimit-reset': '43200' };
  /** @type {Made} */
  const paced = make(noon, small, { globalSeconds: 30 });
  await paced.poller.pollGlobal();
  assert.ok(Math.abs(paced.poller.nextGlobalDelay(paced.clock.now()) - 43200000 / 850) < 5);
  small.headers.global['x-ratelimit-remaining-day'] = '150';
  await paced.poller.pollGlobal();
  assert.ok(Math.abs(paced.poller.nextGlobalDelay(paced.clock.now()) - 43200000 / 100) < 5, '85 % used: 100 calls planned for 12 h');
});

test('hybrid: hot calls only for stops the global answer lacks', async () => {
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T08:00:00Z') };
  /** @type {FakeFetch} */
  const prim = fakeFetch(holder);
  /** @type {Made} */
  const { poller, clock, snapshot } = make(holder, prim, { mode: 'hybrid' });
  poller.touch('STIF:StopPoint:Q:1:', clock.now());
  assert.equal(poller.hotSize(), 0, 'nothing is hot before the first global answer');
  poller.start();
  await clock.advance(1);
  /** @type {string} */
  const known = /** @type {string} */ ([...Array(60).keys()].map((index) => `STIF:StopPoint:Q:${400001 + index}:`).find((item) => snapshot.hasGlobal(item)));
  poller.touch(known, clock.now());
  poller.touch('STIF:StopPoint:Q:1:', clock.now());
  assert.equal(poller.hotSize(), 1);
  await clock.advance(1000);
  assert.ok(prim.log.some((entry) => entry.url.includes('MonitoringRef=STIF%3AStopPoint%3AQ%3A1%3A')));
  assert.ok(!prim.log.some((entry) => entry.url.includes(encodeURIComponent(known))));
  poller.stop();
});

test("PRIM's quota paces the calls; the day's count survives a restart", async () => {
  assert.equal(createBudget(0).gapMs(999, 0), 0, 'no pacing without a quota');
  assert.ok(Math.abs(createBudget(1500).gapMs(0, Date.parse('2027-01-19T00:00:00Z')) - 86400000 / 1425) < 1);
  assert.equal(createBudget(1000).pauseLeft(980, Date.parse('2027-01-19T23:00:00Z')), 3601000, 'spent: wait for the next day');
  /** @type {import('../src/db.js').Store} */
  const store = openStore(':memory:', loadConfig({ HASH_SECRET: 'x' }));
  /** @type {{now: Date}} */
  const holder = { now: new Date('2027-01-19T12:00:00Z') };
  /** @type {FakeFetch} */
  const prim = fakeFetch(holder);
  /** @type {import('../src/poller.js').CallStore} */
  const callStore = { load: store.primCalls, add: store.addPrimCall };
  /** @type {Made} */
  const first = make(holder, prim, { quotaGlobal: 100, callStore });
  first.poller.start();
  await first.clock.advance(30 * 60000);
  first.poller.stop();
  /** @type {number} */
  const made = prim.log.length;
  assert.equal(store.primCalls('2027-01-19').global, made);
  assert.ok(made <= 3, `paced to the 50 calls above the reserve for 12 h: ${made} in 30 min`);
  /** @type {Made} */
  const second = make(holder, prim, { quotaGlobal: 100, callStore });
  assert.equal(second.poller.calls(second.clock.now()).global, made, 'restart: the count is read back');
  store.close();
});

test('indexGlobal reads EstimatedTimetable and StopMonitoring layouts and fills stop areas', () => {
  /** @type {number} */
  const nowMs = Date.parse('2027-01-19T08:00:00Z');
  /** @type {unknown} */
  const json = {
    Siri: { ServiceDelivery: {
      ResponseTimestamp: '2027-01-19T08:00:00Z',
      EstimatedTimetableDelivery: [{ EstimatedJourneyVersionFrame: [{ EstimatedVehicleJourney: [
        { LineRef: { value: 'STIF:Line::C01742:' }, DestinationName: [{ value: 'Nord' }], EstimatedCalls: { EstimatedCall: [
          { StopPointRef: { value: 'STIF:StopPoint:Q:1:' }, ExpectedDepartureTime: '2027-01-19T08:05:00Z', AimedDepartureTime: '2027-01-19T08:04:00Z', DepartureStatus: 'delayed' },
          { StopPointRef: { value: 'STIF:StopPoint:Q:2:' }, ExpectedArrivalTime: '2027-01-19T08:09:00Z' },
          { StopPointRef: { value: 'STIF:StopPoint:Q:3:' }, ExpectedDepartureTime: '2027-01-19T07:50:00Z' },
        ] } },
      ] }] }],
      StopMonitoringDelivery: [{ MonitoredStopVisit: [{ MonitoringRef: { value: 'STIF:StopPoint:Q:2:' }, MonitoredVehicleJourney: { LineRef: { value: 'STIF:Line::C00001:' }, MonitoredCall: { ExpectedDepartureTime: '2027-01-19T08:01:00Z' } } }] }],
    } },
  };
  /** @type {import('../src/global.js').GlobalIndex} */
  const index = indexGlobal(json, nowMs, areasOf('{"STIF:StopArea:SP:9:": ["STIF:StopPoint:Q:1:", "STIF:StopPoint:Q:2:"]}'));
  assert.deepEqual(index.stops.get('STIF:StopPoint:Q:1:'), [{ line: 'IDFM:C01742', direction: 'Nord', expected: '2027-01-19T08:05:00.000Z', aimed: '2027-01-19T08:04:00.000Z', status: 'delayed' }]);
  assert.deepEqual(index.stops.get('STIF:StopPoint:Q:2:')?.map((item) => item.line), ['IDFM:C00001', 'IDFM:C01742'], 'soonest first, both layouts');
  assert.equal(index.stops.has('STIF:StopPoint:Q:3:'), false, 'gone more than a minute ago');
  assert.equal(index.stops.get('STIF:StopArea:SP:9:')?.length, 3, 'the area gets the departures of its quays');
  assert.equal(index.visits, 3);
  assert.deepEqual(indexGlobal(null, nowMs).stops.size, 0);
});
