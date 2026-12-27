/**
 * The SIRI Lite parser (on a hand-made fixture) and the PRIM proxy: missing key, cache, quota, upstream errors.
 * The fixture test/fixtures/stop-monitoring.json was written by hand after the layout PRIM documents for its
 * "Prochains passages" API (links in README.md); every id, name and time in it is a placeholder, nothing was fetched.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseStopMonitoring, monitoringRef, textOf, lineId } from '../src/siri.js';
import { createDepartures } from '../src/departures.js';
import { start, call } from './helpers.js';

/**
 * The hand-made SIRI Lite answer.
 * @type {unknown}
 */
const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/stop-monitoring.json', import.meta.url), 'utf8'));

/**
 * Make a fake PRIM that answers with the fixture (or a given status) and records each call.
 * @param {number} [status] The HTTP status to answer with.
 * @returns {{fetch: import('../src/departures.js').FetchLike, calls: Array<{url: string, headers: Record<string, string>}>}}
 *   The fake and its call log.
 */
function fakePrim(status = 200) {
  /** @type {Array<{url: string, headers: Record<string, string>}>} */
  const calls = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, headers: init.headers });
      return { status, ok: status >= 200 && status < 300, json: async () => FIXTURE };
    },
  };
}

test('textOf reads plain, wrapped and listed values', () => {
  assert.equal(textOf('a'), 'a');
  assert.equal(textOf({ value: 'b' }), 'b');
  assert.equal(textOf([{ value: 'c' }, { value: 'd' }]), 'c');
  assert.equal(textOf([]), '');
  assert.equal(textOf(undefined), '');
  assert.equal(lineId('STIF:Line::C01742:'), 'IDFM:C01742');
});

test('monitoringRef accepts PRIM and GTFS stop ids only', () => {
  assert.equal(monitoringRef('STIF:StopPoint:Q:473921:'), 'STIF:StopPoint:Q:473921:');
  assert.equal(monitoringRef('STIF:StopArea:SP:43135:'), 'STIF:StopArea:SP:43135:');
  assert.equal(monitoringRef('IDFM:473921'), 'STIF:StopPoint:Q:473921:');
  assert.equal(monitoringRef('IDFM:monomodalStopPlace:43135'), 'STIF:StopArea:SP:43135:');
  assert.equal(monitoringRef('STIF:StopPoint:Q:1:&x=1'), null);
  assert.equal(monitoringRef(''), null);
  assert.equal(monitoringRef(null), null);
});

test('parseStopMonitoring maps the fixture to the compact shape', () => {
  /** @type {import('../src/siri.js').Departures} */
  const parsed = parseStopMonitoring(FIXTURE, 'IDFM:1', new Date('2027-01-19T08:00:00Z'));
  assert.deepEqual(parsed, {
    stop: 'IDFM:1',
    at: '2027-01-19T08:00:05.120Z',
    departures: [
      { line: 'IDFM:C00000', direction: 'Terminus B', expected: '2027-01-19T08:01:30.000Z', aimed: null, status: 'onTime' },
      { line: 'IDFM:C00000', direction: 'Terminus A', expected: '2027-01-19T08:06:00.000Z', aimed: '2027-01-19T08:04:00.000Z', status: 'delayed' },
      { line: 'IDFM:C99999', direction: 'Terminus C', expected: '2027-01-19T08:12:00.000Z', aimed: null, status: 'onTime' },
    ],
  });
});

test('parseStopMonitoring survives empty and broken answers', () => {
  /** @type {Date} */
  const now = new Date('2027-01-19T08:00:00Z');
  assert.deepEqual(parseStopMonitoring({}, 's', now), { stop: 's', at: now.toISOString(), departures: [] });
  assert.deepEqual(parseStopMonitoring(null, 's', now).departures, []);
  assert.deepEqual(parseStopMonitoring({ Siri: { ServiceDelivery: { StopMonitoringDelivery: [{ MonitoredStopVisit: [null, 3, {}] }] } } }, 's', now).departures, []);
});

test('without PRIM_API_KEY the route answers 503 and never calls PRIM', async () => {
  /** @type {{fetch: import('../src/departures.js').FetchLike, calls: Array<{url: string, headers: Record<string, string>}>}} */
  const prim = fakePrim();
  /** @type {import('./helpers.js').Running} */
  const app = await start({}, prim.fetch);
  try {
    /** @type {import('./helpers.js').Answer} */
    const answer = await call(`${app.base}/api/departures?stop=IDFM:473921`);
    assert.equal(answer.status, 503);
    assert.equal(answer.body.error, 'no_key');
    assert.equal(prim.calls.length, 0);
  } finally {
    await app.close();
  }
});

test('ondemand mode (dev only): the route sends the key in the apikey header, caches per stop, and refetches after the TTL', async () => {
  /** @type {{fetch: import('../src/departures.js').FetchLike, calls: Array<{url: string, headers: Record<string, string>}>}} */
  const prim = fakePrim();
  /** @type {import('./helpers.js').Running} */
  const app = await start({ PRIM_MODE: 'ondemand', PRIM_API_KEY: 'fake-key-for-tests', PRIM_CACHE_SECONDS: '45' }, prim.fetch);
  try {
    /** @type {import('./helpers.js').Answer} */
    const first = await call(`${app.base}/api/departures?stop=IDFM:473921`);
    assert.equal(first.status, 200);
    assert.equal(first.body.departures.length, 3);
    assert.equal(first.body.stale, false);
    assert.equal(prim.calls.length, 1);
    assert.equal(prim.calls[0].headers.apikey, 'fake-key-for-tests');
    assert.equal(prim.calls[0].url, 'https://prim.iledefrance-mobilites.fr/marketplace/stop-monitoring?MonitoringRef=STIF%3AStopPoint%3AQ%3A473921%3A');
    assert.ok(!JSON.stringify(first.body).includes('fake-key'), 'the key never reaches the client');
    app.clock.now = new Date(app.clock.now.getTime() + 44000);
    assert.equal((await call(`${app.base}/api/departures?stop=STIF:StopPoint:Q:473921:`)).body.cached, true);
    assert.equal(prim.calls.length, 1, 'same stop under both id forms, one call');
    await call(`${app.base}/api/departures?stop=IDFM:473922`);
    assert.equal(prim.calls.length, 2, 'another stop is another call');
    app.clock.now = new Date(app.clock.now.getTime() + 2000);
    await call(`${app.base}/api/departures?stop=IDFM:473921`);
    assert.equal(prim.calls.length, 3, 'past 45 s the stop is asked again');
    assert.equal((await call(`${app.base}/healthz`)).body.quota.used, 3);
    assert.equal((await call(`${app.base}/api/departures?stop=bad`)).status, 400);
  } finally {
    await app.close();
  }
});

test('concurrent requests for one stop share one PRIM call', async () => {
  /** @type {{fetch: import('../src/departures.js').FetchLike, calls: Array<{url: string, headers: Record<string, string>}>}} */
  const prim = fakePrim();
  /** @type {import('../src/departures.js').DeparturesService} */
  const service = createDepartures({ apiKey: 'k', baseUrl: 'https://prim.example/sm', cacheSeconds: 30, dailyLimit: 10, timeoutMs: 1000, fetch: prim.fetch });
  /** @type {Date} */
  const now = new Date('2027-01-19T08:00:00Z');
  /** @type {import('../src/departures.js').Reply[]} */
  const replies = await Promise.all([service.get('IDFM:1', now), service.get('IDFM:1', now), service.get('IDFM:1', now)]);
  assert.deepEqual(replies.map((reply) => reply.status), [200, 200, 200]);
  assert.equal(prim.calls.length, 1);
});

test('the daily budget: 503 when spent with nothing kept, stale data when kept, reset on a new UTC day', async () => {
  /** @type {{fetch: import('../src/departures.js').FetchLike, calls: Array<{url: string, headers: Record<string, string>}>}} */
  const prim = fakePrim();
  /** @type {import('../src/departures.js').DeparturesService} */
  const service = createDepartures({ apiKey: 'k', baseUrl: 'https://prim.example/sm', cacheSeconds: 30, dailyLimit: 1, timeoutMs: 1000, fetch: prim.fetch });
  /** @type {Date} */
  const now = new Date('2027-01-19T08:00:00Z');
  assert.equal((await service.get('IDFM:1', now)).status, 200);
  assert.deepEqual(await service.get('IDFM:2', now), { status: 503, body: { error: 'quota' } });
  /** @type {import('../src/departures.js').Reply} */
  const stale = await service.get('IDFM:1', new Date('2027-01-19T08:05:00Z'));
  assert.equal(stale.status, 200);
  assert.equal(stale.body.stale, true);
  assert.equal(stale.body.error, 'quota');
  assert.equal(prim.calls.length, 1);
  assert.equal((await service.get('IDFM:2', new Date('2027-01-20T00:00:01Z'))).status, 200);
  assert.equal(service.quota(new Date('2027-01-20T00:00:02Z')).used, 1);
});

test('PRIM errors: 429 and 401 become 503, other failures 502', async () => {
  /** @type {Array<[number, number, string]>} */
  const cases = [[429, 503, 'upstream_quota'], [401, 503, 'upstream_auth'], [500, 502, 'upstream_error']];
  for (const [upstream, status, error] of cases) {
    /** @type {import('../src/departures.js').DeparturesService} */
    const service = createDepartures({ apiKey: 'k', baseUrl: 'https://prim.example/sm', cacheSeconds: 30, dailyLimit: 10, timeoutMs: 1000, fetch: fakePrim(upstream).fetch });
    assert.deepEqual(await service.get('IDFM:1', new Date()), { status, body: { error } });
  }
  /** @type {import('../src/departures.js').DeparturesService} */
  const down = createDepartures({ apiKey: 'k', baseUrl: 'https://prim.example/sm', cacheSeconds: 30, dailyLimit: 10, timeoutMs: 1000, fetch: async () => { throw new Error('offline'); } });
  assert.deepEqual(await down.get('IDFM:1', new Date()), { status: 502, body: { error: 'upstream_unreachable' } });
});

test('departures are rate limited per hashed IP', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start({ PRIM_MODE: 'ondemand', PRIM_API_KEY: 'fake-key-for-tests', DEPARTURES_PER_MINUTE: '2' }, fakePrim().fetch);
  try {
    assert.equal((await call(`${app.base}/api/departures?stop=IDFM:1`)).status, 200);
    assert.equal((await call(`${app.base}/api/departures?stop=IDFM:1`)).status, 200);
    assert.equal((await call(`${app.base}/api/departures?stop=IDFM:1`)).status, 429);
  } finally {
    await app.close();
  }
});

test('no cap of our own by default: calls go on past any count', async () => {
  /** @type {{fetch: import('../src/departures.js').FetchLike, calls: Array<{url: string, headers: Record<string, string>}>}} */
  const prim = fakePrim();
  /** @type {import('../src/departures.js').DeparturesService} */
  const service = createDepartures({ apiKey: 'k', baseUrl: 'https://prim.example/sm', cacheSeconds: 30, dailyLimit: 0, timeoutMs: 1000, fetch: prim.fetch });
  /** @type {Date} */
  const now = new Date('2027-01-19T08:00:00Z');
  for (/** @type {number} */ let index = 0; index < 5; index += 1) {
    assert.equal((await service.get(`IDFM:${index + 1}`, now)).status, 200);
  }
  assert.equal(service.quota(now).used, 5);
});

test('the parser reads a real PRIM answer (Châtelet, metro 4, 2026-12-27; Île-de-France Mobilités, Licence Mobilités)', () => {
  /** @type {any} */
  const real = JSON.parse(readFileSync(new URL('./fixtures/prim-real-stop-point.json', import.meta.url), 'utf8'));
  /** @type {any} */
  const parsed = parseStopMonitoring(real, 'STIF:StopPoint:Q:22364:', new Date('2026-12-27T06:32:10Z'));
  assert.equal(parsed.at, '2026-12-27T06:32:03.916Z');
  assert.equal(parsed.departures.length, 2);
  assert.deepEqual(parsed.departures.map((d) => d.expected), ['2026-12-27T06:31:48.582Z', '2026-12-27T06:36:06.593Z']);
  assert.ok(parsed.departures.every((d) => d.line === 'IDFM:C01377' && d.direction === 'La Courneuve-8-Mai-1945' && d.status === 'onTime'));
});
