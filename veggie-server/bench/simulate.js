/**
 * Simulate one day of users on a time-compressed (virtual) clock and count the PRIM calls of each design:
 * - ondemand (the old design): one call per stop each time a user asks and the 45 s cache has run out (the rule of
 *   src/departures.js);
 * - hot: the real poller of src/poller.js in hot mode, fed with every user request;
 * - global: the real poller in global mode (requests only read).
 * Both pollers run on the same virtual clock as the requests, with a fake PRIM that answers at once.
 *
 * Request model (assumptions, all in MODEL below): each daily user opens 3 venues; each venue view shows 2 to 4
 * nearby stops and lasts 1 to 4 minutes, and the app asks again every 30 s while the view is open; venue popularity
 * follows a Zipf law over 3,000 venues; each venue's 4 nearest stops come from a pool of 12,000 stop points (Paris and
 * the inner suburbs), neighbouring venues sharing stops; views start following a day curve with lunch and dinner
 * peaks (Paris time).
 *
 * Usage: node veggie-server/bench/simulate.js <out.json> [users,users,...]
 */

import { writeFileSync } from 'node:fs';
import { createPoller } from '../src/poller.js';
import { createSnapshot } from '../src/snapshot.js';
import { createVirtualClock } from '../test/virtual-clock.js';
import { seeded } from '../test/fake-prim.js';

/**
 * @typedef {{users: number, views: number, requests: number, peakRequestsPerSecond: number,
 *   distinctStops: number, ondemandCalls: number, cdnOriginRequests: number, hotCalls: number,
 *   hotPeakSize: number, hotServedShare: number, hotRefused: number, globalCalls: number, seconds: number}} Result
 * @typedef {{stops: number[], requestsLeft: number}} View
 */

/**
 * The request model.
 * @type {{venuesPerUser: number, venues: number, stopPool: number, stopsPerVenue: number, minStops: number,
 *   maxStops: number, minViewSeconds: number, maxViewSeconds: number, refreshSeconds: number, zipf: number,
 *   hourWeights: number[], cacheSeconds: number, cdnSeconds: number}}
 */
const MODEL = {
  venuesPerUser: 3,
  venues: 3000,
  stopPool: 12000,
  stopsPerVenue: 4,
  minStops: 2,
  maxStops: 4,
  minViewSeconds: 60,
  maxViewSeconds: 240,
  refreshSeconds: 30,
  zipf: 1,
  /* share of the day's venue views started in each local hour 0..23: lunch 12-14 and dinner 19-21 peaks */
  hourWeights: [0.4, 0.2, 0.1, 0.1, 0.1, 0.2, 0.6, 1.5, 2.5, 3, 3.5, 6, 11, 10, 5, 3.5, 3.5, 4.5, 7, 11, 10, 7, 4, 1.6],
  cacheSeconds: 45,
  cdnSeconds: 45,
};

/**
 * HOT_WINDOW_MINUTES of the simulated hot poller (environment variable of the same name, default 15).
 * @type {number}
 */
const HOT_WINDOW = Number(process.env.HOT_WINDOW_MINUTES || 15);
/**
 * HOT_MAX_STOPS of the simulated hot poller (environment variable of the same name, default 300).
 * @type {number}
 */
const HOT_MAX = Number(process.env.HOT_MAX_STOPS || 300);

/**
 * PRIM's daily stop-monitoring quota assumed by the simulated hot poller (PRIM_QUOTA_STOP, default 1,000,000).
 * @type {number}
 */
const QUOTA_STOP = Number(process.env.PRIM_QUOTA_STOP || 1000000);

/**
 * Draw from a Poisson law (normal approximation above 50).
 * @param {number} mean The mean.
 * @param {() => number} random A uniform source.
 * @returns {number} The draw.
 */
function poisson(mean, random) {
  if (mean > 50) {
    /** @type {number} */
    const normal = Math.sqrt(-2 * Math.log(random() || 1e-12)) * Math.cos(2 * Math.PI * random());
    return Math.max(0, Math.round(mean + Math.sqrt(mean) * normal));
  }
  /** @type {number} */
  const limit = Math.exp(-mean);
  /** @type {number} */
  let product = random();
  /** @type {number} */
  let count = 0;
  while (product > limit) {
    count += 1;
    product *= random();
  }
  return count;
}

/**
 * Build the cumulative Zipf weights of the venues, for drawing a venue by popularity.
 * @param {number} count The venues.
 * @param {number} exponent The Zipf exponent.
 * @returns {Float64Array} Cumulative weights ending at 1.
 */
function zipfTable(count, exponent) {
  /** @type {Float64Array} */
  const table = new Float64Array(count);
  /** @type {number} */
  let sum = 0;
  for (/** @type {number} */ let index = 0; index < count; index += 1) {
    sum += 1 / (index + 1) ** exponent;
    table[index] = sum;
  }
  for (/** @type {number} */ let index = 0; index < count; index += 1) table[index] /= sum;
  return table;
}

/**
 * Draw an index from a cumulative table.
 * @param {Float64Array} table Cumulative weights.
 * @param {number} value A uniform draw.
 * @returns {number} The index.
 */
function drawFrom(table, value) {
  /** @type {number} */
  let low = 0;
  /** @type {number} */
  let high = table.length - 1;
  while (low < high) {
    /** @type {number} */
    const middle = (low + high) >> 1;
    if (table[middle] < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * Give each venue its nearest stops: venues are spread along the pool so neighbours share stops.
 * @param {() => number} random A uniform source.
 * @returns {number[][]} The stops of each venue (pool indexes).
 */
function venueStops(random) {
  /** @type {number[][]} */
  const stops = [];
  /** @type {number[]} */
  const order = Array.from({ length: MODEL.venues }, (_, index) => index);
  for (/** @type {number} */ let index = order.length - 1; index > 0; index -= 1) {
    /** @type {number} */
    const other = Math.floor(random() * (index + 1));
    [order[index], order[other]] = [order[other], order[index]];
  }
  for (/** @type {number} */ let venue = 0; venue < MODEL.venues; venue += 1) {
    /** @type {number} */
    const centre = Math.floor((order[venue] / MODEL.venues) * MODEL.stopPool);
    /** @type {number[]} */
    const near = [];
    while (near.length < MODEL.stopsPerVenue) {
      /** @type {number} */
      const stop = (centre + Math.floor(random() * 12) + MODEL.stopPool) % MODEL.stopPool;
      if (!near.includes(stop)) near.push(stop);
    }
    stops.push(near);
  }
  return stops;
}

/**
 * Make a fake PRIM that answers at once with a tiny answer.
 * @returns {import('../src/poller.js').PollFetch} The fake.
 */
function instantPrim() {
  /** @type {Record<string, unknown>} */
  const stopAnswer = { Siri: { ServiceDelivery: { ResponseTimestamp: '', StopMonitoringDelivery: [{ MonitoredStopVisit: [] }] } } };
  /** @type {Record<string, unknown>} */
  const globalAnswer = { Siri: { ServiceDelivery: { EstimatedTimetableDelivery: [] } } };
  return async (url) => ({ status: 200, ok: true, headers: { get: () => null }, json: async () => (url.includes('estimated') ? globalAnswer : stopAnswer) });
}

/**
 * Run one simulated day.
 * @param {number} users Daily users.
 * @param {number} seed The random seed.
 * @returns {Promise<Result>} The counts.
 */
async function simulateDay(users, seed) {
  /** @type {number} */
  const wallStart = performance.now();
  /** @type {() => number} */
  const random = seeded(seed);
  /** @type {Float64Array} */
  const zipf = zipfTable(MODEL.venues, MODEL.zipf);
  /** @type {number[][]} */
  const nearStops = venueStops(random);
  /** @type {number} */
  const dayStart = Date.parse('2027-01-19T00:00:00Z');
  /** @type {{now: Date}} */
  const holder = { now: new Date(dayStart) };
  /** @type {import('../test/virtual-clock.js').VirtualClock} */
  const clock = createVirtualClock(holder);
  /** @type {import('../src/poller.js').PollFetch} */
  const prim = instantPrim();
  /** @type {import('../src/snapshot.js').Snapshot} */
  const hotSnapshot = createSnapshot();
  /** @type {Omit<import('../src/poller.js').PollerOptions, 'mode' | 'snapshot'>} */
  const common = { apiKey: 'k', globalUrl: 'https://prim.example/estimated-timetable', stopUrl: 'https://prim.example/stop-monitoring', timeoutMs: 5000, globalTimeoutMs: 60000, globalSeconds: 90, stopSeconds: 60, hotWindowMinutes: HOT_WINDOW, hotMaxStops: HOT_MAX, maxPerSecond: Number(process.env.PRIM_MAX_PER_SECOND || 4), night: { start: 90, end: 300, seconds: 300 }, timeZone: 'Europe/Paris', worker: false, areasFile: '', quotaGlobal: 1500, quotaStop: QUOTA_STOP, fetch: prim, timers: clock, log: () => {} };
  /** @type {import('../src/poller.js').Poller} */
  const hot = createPoller({ ...common, mode: 'hot', snapshot: hotSnapshot });
  /** @type {import('../src/poller.js').Poller} */
  const global = createPoller({ ...common, mode: 'global', snapshot: createSnapshot() });
  hot.start();
  global.start();
  /** @type {string[]} */
  const refs = Array.from({ length: MODEL.stopPool }, (_, index) => `STIF:StopPoint:Q:${100000 + index}:`);
  /** @type {Float64Array} */
  const ondemandAt = new Float64Array(MODEL.stopPool).fill(-1e15);
  /** @type {Float64Array} */
  const cdnAt = new Float64Array(MODEL.stopPool).fill(-1e15);
  /** @type {Uint8Array} */
  const seen = new Uint8Array(MODEL.stopPool);
  /** @type {number} */
  const weightSum = MODEL.hourWeights.reduce((a, b) => a + b, 0);
  /** @type {number} */
  const ring = 600;
  /** @type {View[][]} */
  const due = Array.from({ length: ring }, () => []);
  /** @type {Result} */
  const result = { users, views: 0, requests: 0, peakRequestsPerSecond: 0, distinctStops: 0, ondemandCalls: 0, cdnOriginRequests: 0, hotCalls: 0, hotPeakSize: 0, hotServedShare: 0, hotRefused: 0, globalCalls: 0, seconds: 0 };
  /** @type {number} */
  let served = 0;
  for (/** @type {number} */ let second = 0; second < 86400; second += 1) {
    await clock.advance(second === 0 ? 0 : 1000);
    /** @type {number} */
    const nowMs = dayStart + second * 1000;
    /** @type {number} */
    const localHour = (Math.floor(second / 3600) + 1) % 24;
    /** @type {number} */
    const starts = poisson((users * MODEL.venuesPerUser * MODEL.hourWeights[localHour]) / weightSum / 3600, random);
    /** @type {View[]} */
    const bucket = due[second % ring];
    for (/** @type {number} */ let index = 0; index < starts; index += 1) {
      /** @type {number[]} */
      const near = nearStops[drawFrom(zipf, random())];
      /** @type {number} */
      const shown = MODEL.minStops + Math.floor(random() * (MODEL.maxStops - MODEL.minStops + 1));
      /** @type {number} */
      const length = MODEL.minViewSeconds + random() * (MODEL.maxViewSeconds - MODEL.minViewSeconds);
      bucket.push({ stops: near.slice(0, shown), requestsLeft: 1 + Math.floor(length / MODEL.refreshSeconds) });
      result.views += 1;
    }
    /** @type {number} */
    let thisSecond = 0;
    for (const view of bucket) {
      for (const stop of view.stops) {
        thisSecond += 1;
        seen[stop] = 1;
        if (nowMs - ondemandAt[stop] >= MODEL.cacheSeconds * 1000) {
          ondemandAt[stop] = nowMs;
          result.ondemandCalls += 1;
        }
        if (nowMs - cdnAt[stop] >= MODEL.cdnSeconds * 1000) {
          cdnAt[stop] = nowMs;
          result.cdnOriginRequests += 1;
        }
        hot.touch(refs[stop], nowMs);
        global.touch(refs[stop], nowMs);
        global.lookup(refs[stop], nowMs);
        if (hot.lookup(refs[stop], nowMs).entry) served += 1;
      }
      view.requestsLeft -= 1;
      if (view.requestsLeft > 0) due[(second + MODEL.refreshSeconds) % ring].push(view);
    }
    due[second % ring] = [];
    result.requests += thisSecond;
    result.peakRequestsPerSecond = Math.max(result.peakRequestsPerSecond, thisSecond);
    result.hotPeakSize = Math.max(result.hotPeakSize, hot.hotSize());
  }
  /** @type {number} */
  const endMs = dayStart + 86399 * 1000;
  result.hotCalls = hot.calls(endMs).stop;
  result.globalCalls = global.calls(endMs).global;
  result.hotRefused = Number(/** @type {{refused: number}} */ (hot.stats(endMs).hot).refused);
  result.hotServedShare = result.requests ? Math.round((served / result.requests) * 1000) / 1000 : 0;
  result.distinctStops = seen.reduce((sum, value) => sum + value, 0);
  result.seconds = Math.round((performance.now() - wallStart) / 100) / 10;
  hot.stop();
  global.stop();
  return result;
}

/**
 * Run the simulation for each load and write the JSON.
 * @returns {Promise<void>} Resolves when written.
 */
async function main() {
  /** @type {string} */
  const out = process.argv[2] || 'simulate.json';
  /** @type {number[]} */
  const loads = (process.argv[3] || '10,1000,10000,100000,1000000').split(',').map(Number);
  /** @type {Result[]} */
  const results = [];
  for (const users of loads) {
    /** @type {Result} */
    const result = await simulateDay(users, 42);
    results.push(result);
    console.log(JSON.stringify(result));
  }
  writeFileSync(out, JSON.stringify({ model: MODEL, settings: { globalSeconds: 90, night: '01:30-05:00 every 300 s', stopSeconds: 60, hotWindowMinutes: HOT_WINDOW, hotMaxStops: HOT_MAX, maxPerSecond: 5, quotaStop: QUOTA_STOP, ondemandCacheSeconds: 45 }, results }, null, 1));
}

main();
