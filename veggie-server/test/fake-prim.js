/**
 * A local fake of PRIM for tests and load tests: it answers the per-stop stop-monitoring call and the whole-network
 * estimated-timetable call with made-up SIRI Lite JSON shaped like PRIM's (every id, name and time is generated; no
 * real data). Per-stop answers are sized like the real ones measured on 2026-12-27 (a platform: 4 visits, about 5 KB;
 * a big stop area such as Châtelet: 75 visits, about 91 KB). The whole-network answer can be sized like the third-party
 * measure (25 MB raw / 2 MB gzip) or like the GTFS peak (about 424,000 calls in the next two hours over 31,000
 * stop points); the real whole-network call is not verified yet.
 *
 * Run alone: node veggie-server/test/fake-prim.js [port] [targetMegabytes]
 */

import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';

/**
 * @typedef {{journeys: number, callsPerJourney: number, quays: number, nowMs: number, seed: number}} GlobalShape
 * @typedef {{url: string, stopUrl: string, globalUrl: string, calls: {stop: number, global: number, unauthorised:
 *   number, burst: number}, setStatus: (kind: 'stop' | 'global', status: number, retryAfter?: number) => void,
 *   setDelay: (kind: 'stop' | 'global', ms: number) => void, maxPerSecondSeen: () => number,
 *   setGlobal: (shape: GlobalShape) => {raw: number, gzip: number}, close: () => Promise<void>}} FakePrim
 * @typedef {{port?: number, global?: GlobalShape, visits?: number, now?: () => number,
 *   limits?: {stop: number, global: number}, perSecond?: number}} FakeOptions
 */

/**
 * The key the fake accepts.
 * @type {string}
 */
export const FAKE_KEY = 'fake-key-for-tests';

/**
 * Make a small seeded random generator (mulberry32), so payloads are the same on every run.
 * @param {number} seed The seed.
 * @returns {() => number} A function giving numbers in [0, 1).
 */
export function seeded(seed) {
  /** @type {number} */
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    /** @type {number} */
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Give an ISO time a number of seconds after a base time.
 * @param {number} baseMs The base time.
 * @param {number} seconds The offset.
 * @returns {string} The ISO time.
 */
function iso(baseMs, seconds) {
  return new Date(baseMs + Math.round(seconds) * 1000).toISOString();
}

/**
 * Build a per-stop stop-monitoring answer with a few visits.
 * @param {string} ref The MonitoringRef asked for.
 * @param {number} nowMs The time of the answer.
 * @param {number} visits How many visits.
 * @returns {Record<string, unknown>} The SIRI Lite JSON.
 */
export function stopMonitoringAnswer(ref, nowMs, visits) {
  /** @type {Array<Record<string, unknown>>} */
  const list = [];
  for (/** @type {number} */ let index = 0; index < visits; index += 1) {
    /** @type {number} */
    const aimed = 60 + index * 240;
    /** @type {number} */
    const delay = (index * 37) % 120;
    list.push({
      RecordedAtTime: iso(nowMs, -10),
      ItemIdentifier: `FAKE:Item::${index}:LOC`,
      MonitoringRef: { value: ref },
      MonitoredVehicleJourney: {
        LineRef: { value: `STIF:Line::C0${1000 + (index % 7)}:` },
        OperatorRef: { value: 'FAKE.OPERATOR' },
        FramedVehicleJourneyRef: { DataFrameRef: { value: 'any' }, DatedVehicleJourneyRef: `FAKE:VehicleJourney::${index}:LOC` },
        DirectionName: [{ value: `Direction ${index % 2 ? 'A' : 'B'}` }],
        DestinationRef: { value: 'STIF:StopPoint:Q:9:' },
        DestinationName: [{ value: `Terminus ${index % 2 ? 'A' : 'B'}` }],
        JourneyNote: [],
        MonitoredCall: {
          StopPointName: [{ value: 'Fake Stop' }],
          VehicleAtStop: false,
          DestinationDisplay: [{ value: `Terminus ${index % 2 ? 'A' : 'B'}` }],
          AimedDepartureTime: iso(nowMs, aimed),
          ExpectedDepartureTime: iso(nowMs, aimed + delay),
          DepartureStatus: delay > 60 ? 'delayed' : 'onTime',
        },
      },
    });
  }
  return { Siri: { ServiceDelivery: { ResponseTimestamp: iso(nowMs, 0), ProducerRef: 'FAKE', StopMonitoringDelivery: [{ ResponseTimestamp: iso(nowMs, 0), Version: '2.0', Status: 'true', MonitoredStopVisit: list }] } } };
}

/**
 * Build the text of a whole-network estimated-timetable answer, journey by journey (the parts are joined once, so a
 * 150 MB answer does not need 150 MB of small strings at once).
 * @param {GlobalShape} shape How many journeys, calls per journey and distinct quays, the time and a seed.
 * @returns {string} The JSON text.
 */
export function estimatedTimetableText(shape) {
  /** @type {() => number} */
  const random = seeded(shape.seed);
  /** @type {string[]} */
  const parts = [];
  /** @type {string} */
  const now = iso(shape.nowMs, 0);
  for (/** @type {number} */ let journey = 0; journey < shape.journeys; journey += 1) {
    /** @type {number} */
    const line = 1000 + Math.floor(random() * 1900);
    /** @type {number} */
    const firstQuay = Math.floor(random() * shape.quays);
    /** @type {number} */
    const step = 1 + Math.floor(random() * 7);
    /** @type {number} */
    let clock = -120 + random() * 3600;
    /** @type {string[]} */
    const calls = [];
    for (/** @type {number} */ let order = 0; order < shape.callsPerJourney; order += 1) {
      /** @type {number} */
      const quay = 1 + ((firstQuay + order * step * 131) % shape.quays);
      /** @type {number} */
      const delay = Math.floor(random() * 180);
      /** @type {string} */
      const aimed = iso(shape.nowMs, clock);
      /** @type {string} */
      const expected = iso(shape.nowMs, clock + delay);
      calls.push(`{"StopPointRef":{"value":"STIF:StopPoint:Q:${400000 + quay}:"},"Order":${order + 1},"VehicleAtStop":false,"DestinationDisplay":[{"value":"Terminus ${line}"}],"AimedArrivalTime":"${aimed}","ExpectedArrivalTime":"${expected}","ArrivalStatus":"${delay > 60 ? 'delayed' : 'onTime'}","AimedDepartureTime":"${aimed}","ExpectedDepartureTime":"${expected}","DepartureStatus":"${delay > 60 ? 'delayed' : 'onTime'}","ArrivalPlatformName":{"value":"${1 + (quay % 4)}"}}`);
      clock += 60 + random() * 120;
    }
    parts.push(`{"RecordedAtTime":"${now}","LineRef":{"value":"STIF:Line::C0${line}:"},"DirectionRef":{"value":"${journey % 2 ? 'Aller' : 'Retour'}"},"FramedVehicleJourneyRef":{"DataFrameRef":{"value":"any"},"DatedVehicleJourneyRef":"FAKE:VehicleJourney::${journey}-${line}:LOC"},"DestinationRef":{"value":"STIF:StopPoint:Q:${400000 + firstQuay}:"},"DestinationName":[{"value":"Terminus ${line}"}],"OperatorRef":{"value":"FAKE.OPERATOR:${line % 40}"},"EstimatedCalls":{"EstimatedCall":[${calls.join(',')}]}}`);
  }
  return `{"Siri":{"ServiceDelivery":{"ResponseTimestamp":"${now}","ProducerRef":"FAKE","ResponseMessageIdentifier":"FAKE:ResponseMessage::1:LOC","EstimatedTimetableDelivery":[{"ResponseTimestamp":"${now}","Version":"2.0","Status":"true","EstimatedJourneyVersionFrame":[{"RecordedAtTime":"${now}","EstimatedVehicleJourney":[${parts.join(',')}]}]}]}}}`;
}

/**
 * Choose a shape whose answer is about a given size (one call is about 450 bytes).
 * @param {number} megabytes The wanted raw size.
 * @param {number} nowMs The time of the answer.
 * @returns {GlobalShape} The shape.
 */
export function shapeForMegabytes(megabytes, nowMs) {
  /** @type {number} */
  const callsPerJourney = 22;
  return { journeys: Math.max(1, Math.round((megabytes * 1e6) / (450 * callsPerJourney))), callsPerJourney, quays: 35000, nowMs, seed: 7 };
}

/**
 * Start the fake on a local port.
 * Like PRIM, every answer carries the day's quota headers (x-ratelimit-limit-day, x-ratelimit-remaining-day,
 * ratelimit-limit, ratelimit-remaining, ratelimit-reset) and x-cache-status (Hit when the same stop was asked in the
 * last 30 s), counted per API; every call that passes the key check costs one, cache hits included (as measured on
 * PRIM); a spent quota answers 429 with remaining 0, and more than perSecond calls in one second answers 429 with
 * calls left. setStatus forces a status (500, 503...), setDelay holds answers back (for timeouts).
 * @param {FakeOptions} [options] The port (0 = random), the whole-network shape, the visits per stop answer, a clock,
 *   the daily quota of each API (default 1,000,000 and 1,500) and the per-second limit (default 5).
 * @returns {Promise<FakePrim>} The running fake.
 */
export async function startFakePrim(options = {}) {
  /** @type {() => number} */
  const now = options.now || (() => Date.now());
  /** @type {{stop: number, global: number, unauthorised: number}} */
  const calls = { stop: 0, global: 0, unauthorised: 0, burst: 0 };
  /** @type {Record<string, number>} */
  const delays = { stop: 0, global: 0 };
  /** @type {number} */
  const perSecond = options.perSecond || 5;
  /** @type {Record<string, {second: number, n: number}>} */
  const window = { stop: { second: -1, n: 0 }, global: { second: -1, n: 0 } };
  /** @type {Map<string, number>} */
  const lastAsked = new Map();
  /** @type {number} */
  let busiest = 0;
  /** @type {Record<string, {status: number, retryAfter: number}>} */
  const forced = { stop: { status: 200, retryAfter: 0 }, global: { status: 200, retryAfter: 0 } };
  /** @type {{raw: Buffer, gzip: Buffer}} */
  let globalBody = { raw: Buffer.alloc(0), gzip: Buffer.alloc(0) };
  /** @type {{stop: number, global: number}} */
  const limits = options.limits || { stop: 1000000, global: 1500 };

  /**
   * Give the quota headers of an API after one more call.
   * @param {'stop' | 'global'} kind The API.
   * @returns {Record<string, string>} The headers.
   */
  function quotaHeaders(kind) {
    /** @type {number} */
    const remaining = Math.max(0, limits[kind] - calls[kind]);
    /** @type {string} */
    const reset = String(Math.ceil((86400000 - (now() % 86400000)) / 1000));
    return { 'x-ratelimit-limit-day': String(limits[kind]), 'x-ratelimit-remaining-day': String(remaining), 'ratelimit-limit': String(limits[kind]), 'ratelimit-remaining': String(remaining), 'ratelimit-reset': reset };
  }

  /**
   * Build and keep the whole-network answer.
   * @param {GlobalShape} shape The shape.
   * @returns {{raw: number, gzip: number}} The sizes in bytes.
   */
  function setGlobal(shape) {
    /** @type {Buffer} */
    const raw = Buffer.from(estimatedTimetableText(shape));
    globalBody = { raw, gzip: gzipSync(raw, { level: 6 }) };
    return { raw: raw.length, gzip: globalBody.gzip.length };
  }

  setGlobal(options.global || { journeys: 50, callsPerJourney: 10, quays: 200, nowMs: now(), seed: 1 });
  /** @type {import('node:http').Server} */
  const server = createServer(async (req, res) => {
    /** @type {URL} */
    const url = new URL(req.url || '/', 'http://fake');
    /** @type {'stop' | 'global' | ''} */
    const kind = url.pathname.endsWith('/stop-monitoring') ? 'stop' : url.pathname.endsWith('/estimated-timetable') ? 'global' : '';
    if (!kind) {
      res.writeHead(404).end();
      return;
    }
    calls[kind] += 1;
    if (req.headers.apikey !== FAKE_KEY) {
      calls.unauthorised += 1;
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorised"}');
      return;
    }
    /** @type {number} */
    const second = Math.floor(now() / 1000);
    if (window[kind].second !== second) window[kind] = { second, n: 0 };
    window[kind].n += 1;
    busiest = Math.max(busiest, window[kind].n);
    if (window[kind].n > perSecond) {
      calls[kind] -= 1;
      calls.burst += 1;
      res.writeHead(429, { ...quotaHeaders(kind), 'retry-after': '1' }).end('{"error":"burst"}');
      return;
    }
    /** @type {string} */
    const asked = url.searchParams.get('MonitoringRef') || url.search;
    /** @type {number | undefined} */
    const before = lastAsked.get(asked);
    lastAsked.set(asked, now());
    /** @type {Record<string, string>} */
    const quota = { ...quotaHeaders(kind), 'x-cache-status': before !== undefined && now() - before < 30000 ? 'Hit' : 'Miss' };
    if (calls[kind] > limits[kind]) {
      res.writeHead(429, quota).end('{"error":"quota"}');
      return;
    }
    if (delays[kind]) await new Promise((resolve) => setTimeout(resolve, delays[kind]));
    if (res.destroyed) return;
    if (forced[kind].status !== 200) {
      res.writeHead(forced[kind].status, { ...quota, ...(forced[kind].retryAfter ? { 'retry-after': String(forced[kind].retryAfter) } : {}) }).end('{}');
      return;
    }
    if (kind === 'stop') {
      /** @type {string} */
      const text = JSON.stringify(stopMonitoringAnswer(url.searchParams.get('MonitoringRef') || '', now(), options.visits || 8));
      res.writeHead(200, { 'content-type': 'application/json', ...quota }).end(text);
      return;
    }
    /** @type {boolean} */
    const gzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
    /** @type {Buffer} */
    const body = gzip ? globalBody.gzip : globalBody.raw;
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(body.length), ...quota, ...(gzip ? { 'content-encoding': 'gzip' } : {}) });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(options.port || 0, '127.0.0.1', () => resolve(undefined)));
  /** @type {import('node:net').AddressInfo} */
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  /** @type {string} */
  const base = `http://127.0.0.1:${address.port}/marketplace`;
  return {
    url: base,
    stopUrl: `${base}/stop-monitoring`,
    globalUrl: `${base}/estimated-timetable?LineRef=ALL`,
    calls,
    setStatus: (kind, status, retryAfter = 0) => {
      forced[kind] = { status, retryAfter };
    },
    setDelay: (kind, ms) => {
      delays[kind] = ms;
    },
    maxPerSecondSeen: () => busiest,
    setGlobal,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve(undefined));
    }),
  };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  /** @type {number} */
  const port = Number(process.argv[2] || 9797);
  /** @type {number} */
  const megabytes = Number(process.argv[3] || 25);
  startFakePrim({ port, global: shapeForMegabytes(megabytes, Date.now()) }).then((fake) => {
    console.log(`fake PRIM on ${fake.url} (global ${megabytes} MB)`);
  });
}
