/**
 * Tests of the daily venue list (src/venues-job.js, src/venues.js) and of GET /api/venues, against a fake Overpass
 * (test/fake-overpass.js); no real network. The places are made up (names "Test place N" at points inside Paris);
 * only the polygons of veggie-map/data/map are real.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { createVenuesJob, MAX_ATTEMPTS, USER_AGENT, BACKOFF_MS, VENUES_SOURCE } from '../src/venues-job.js';
import { loadPlaces, normaliseAll, buildQuery } from '../src/venues.js';
import { startFakeOverpass, answerWith } from './fake-overpass.js';
import { start, call } from './helpers.js';

/**
 * @typedef {import('../src/venues.js').Element} Element
 * @typedef {{job: import('../src/venues-job.js').VenuesJob, clock: {ms: number}, lines: string[],
 *   dir: string, settings: import('../src/venues-job.js').JobSettings}} Setup
 */

/**
 * The polygons, read once for the whole file.
 * @type {import('../src/venues.js').Places}
 */
const PLACES = loadPlaces(loadConfig({}).venues.mapDir);
/**
 * 05:10 in Paris on a winter day (UTC+1), past the default VENUES_HOUR of 5.
 * @type {number}
 */
const MORNING = Date.parse('2027-01-19T04:10:00Z');

/**
 * Make one made-up node inside Paris.
 * @param {number} n Its number (also its OSM id).
 * @param {Record<string, string>} [extra] More tags.
 * @returns {Element} The element.
 */
function place(n, extra = {}) {
  return { type: 'node', id: n, lat: 48.85 + n * 0.0004, lon: 2.34 + n * 0.0004, timestamp: '2027-01-10T10:00:00Z', tags: { amenity: 'restaurant', name: `Test place ${n}`, 'diet:vegetarian': 'yes', ...extra } };
}

/**
 * Make the made-up places 1 to count.
 * @param {number} count How many.
 * @returns {Element[]} The elements.
 */
function places(count) {
  return Array.from({ length: count }, (_, index) => place(index + 1));
}

/**
 * Write a seed list (shaped like osm-venues.json) and make a job on a settable clock.
 * @param {import('./fake-overpass.js').FakeOverpass} fake The fake Overpass.
 * @param {Element[]} seed The elements of the seed list.
 * @param {string} [dir] A folder to reuse (to test a restart).
 * @returns {Setup} The job and its parts.
 */
function setup(fake, seed, dir) {
  /** @type {string} */
  const folder = dir || mkdtempSync(path.join(tmpdir(), 'venues-'));
  /** @type {string} */
  const seedFile = path.join(folder, 'seed.json');
  if (!dir) writeFileSync(seedFile, JSON.stringify({ meta: { fetched: '2027-01-18T19:30:31Z', osmBase: '2027-01-18T19:28:32Z' }, venues: normaliseAll(seed, PLACES) }));
  /** @type {import('../src/venues-job.js').JobSettings} */
  const settings = { ...loadConfig({}).venues, file: path.join(folder, 'latest.json'), changesFile: path.join(folder, 'changes.json'), stateFile: path.join(folder, 'state.json'), seedFile, urls: [fake.url('a'), fake.url('b')], timeoutMs: 5000 };
  /** @type {{ms: number}} */
  const clock = { ms: MORNING };
  /** @type {string[]} */
  const lines = [];
  /** @type {import('../src/venues-job.js').VenuesJob} */
  const job = createVenuesJob({ settings, places: PLACES, log: (line) => lines.push(line), timers: { now: () => clock.ms, setTimeout: () => 0, clearTimeout: () => undefined } });
  return { job, clock, lines, dir: folder, settings };
}

test('the JS port gives the bundled box and the same query as tools/fetch_osm.py', () => {
  assert.equal(PLACES.bbox, JSON.parse(readFileSync(loadConfig({}).venues.seedFile, 'utf8')).meta.bbox);
  assert.match(buildQuery(PLACES.bbox), /^\[out:json\]\[timeout:180\]\[bbox:48\.683,2\.141,49\.017,2\.621\];/);
  /** @type {import('../src/venues.js').Venue[]} */
  const venues = normaliseAll([place(1, { 'addr:postcode': '75004', cuisine: 'vegan;thai', website: 'example.org', phone: '+33 1 00 00 00 00;+33 1 11', takeaway: 'yes' }), place(2, { disused: 'yes' }), place(3, { name: '' }), { ...place(4), lat: 48.70, lon: 2.20 }], PLACES);
  assert.deepEqual(venues, [{ id: 'n1', name: 'Test place 1', lat: 48.8504, lon: 2.3404, kind: 'options', level: 'yes', veg: 'yes', cat: 'restaurant', cuisine: 'vegan;thai', cuisineZh: ['纯素', '泰餐'], postcode: '75004', dep: '75', commune: 'Paris', arr: 4, website: 'https://example.org', phone: '+33 1 00 00 00 00', edited: '2027-01-10', osm: 'https://www.openstreetmap.org/node/1', takeaway: 'yes' }]);
});

test('a normal day: one query, the new list is served, the change log lists added, removed and changed ids', async () => {
  /** @type {import('./fake-overpass.js').FakeOverpass} */
  const fake = await startFakeOverpass();
  /** @type {Setup} */
  const s = setup(fake, places(20));
  /** @type {Element[]} */
  const next = places(21).filter((element) => element.id !== 5).map((element) => (element.id === 7 ? place(7, { opening_hours: 'Mo-Fr 12:00-14:00' }) : element));
  fake.queue('a', answerWith(next));
  assert.equal(await s.job.tick(), 'updated');
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].instance, 'a');
  assert.equal(fake.calls[0].userAgent, USER_AGENT);
  assert.doesNotMatch(USER_AGENT, /@/);
  assert.equal(fake.calls[0].query, buildQuery(PLACES.bbox));
  /** @type {import('../src/venues-job.js').Served} */
  const served = /** @type {import('../src/venues-job.js').Served} */ (s.job.served());
  assert.equal(served.list.meta.count, 20);
  assert.equal(served.list.meta.source, VENUES_SOURCE);
  assert.equal(served.list.meta.updatedAt, new Date(MORNING).toISOString());
  assert.equal(served.list.meta.osmBase, '2027-01-19T03:59:00Z');
  /** @type {import('../src/venues-job.js').ChangeDay[]} */
  const days = s.job.changes();
  assert.equal(days.length, 1);
  assert.deepEqual({ day: days[0].day, added: days[0].added, removed: days[0].removed, changed: days[0].changed }, { day: '2027-01-19', added: ['n21'], removed: ['n5'], changed: ['n7'] });
  assert.equal(JSON.parse(readFileSync(s.settings.file, 'utf8')).venues.length, 20);
  assert.equal(await s.job.tick(), 'done');
  s.clock.ms += 6 * 3600000;
  assert.equal(await s.job.tick(), 'done');
  assert.equal(fake.calls.length, 1, 'never more than one query on a good day');
  s.clock.ms = MORNING + 86400000;
  fake.queue('a', answerWith(next));
  assert.equal(await s.job.tick(), 'updated');
  assert.equal(s.job.changes().length, 2);
  s.clock.ms = MORNING + 40 * 86400000;
  fake.queue('a', answerWith(next));
  assert.equal(await s.job.tick(), 'updated');
  assert.deepEqual(s.job.changes().map((entry) => entry.day), ['2027-02-28'], 'entries older than 30 days are dropped');
  await fake.close();
});

test('nothing is asked before VENUES_HOUR, Paris time', async () => {
  /** @type {import('./fake-overpass.js').FakeOverpass} */
  const fake = await startFakeOverpass();
  /** @type {Setup} */
  const s = setup(fake, places(20));
  s.clock.ms = Date.parse('2027-01-19T03:30:00Z');
  assert.equal(await s.job.tick(), 'early');
  assert.equal(fake.calls.length, 0);
  assert.equal(s.job.served()?.list.meta.updatedAt, '2027-01-18T19:30:31Z', 'the seed is served meanwhile');
  await fake.close();
});

test('429 then success: waits, then asks the second instance once', async () => {
  /** @type {import('./fake-overpass.js').FakeOverpass} */
  const fake = await startFakeOverpass();
  /** @type {Setup} */
  const s = setup(fake, places(20));
  fake.queue('a', { status: 429, body: 'rate_limited', headers: { 'retry-after': '1200' } });
  fake.queue('b', answerWith(places(20)));
  assert.equal(await s.job.tick(), 'failed');
  assert.match(s.lines.join('\n'), /attempt 1\/3 failed: http 429/);
  assert.equal(await s.job.tick(), 'waiting');
  s.clock.ms += BACKOFF_MS[0] + 60000;
  assert.equal(await s.job.tick(), 'waiting', 'Retry-After (20 min) is longer than the first pause and wins');
  s.clock.ms = MORNING + 1200000 + 1000;
  assert.equal(await s.job.tick(), 'updated');
  assert.deepEqual(fake.calls.map((seen) => seen.instance), ['a', 'b']);
  await fake.close();
});

test('never more than 3 attempts a day, even across a restart', async () => {
  /** @type {import('./fake-overpass.js').FakeOverpass} */
  const fake = await startFakeOverpass();
  fake.setDefault({ status: 504, body: 'gateway timeout' });
  /** @type {Setup} */
  const s = setup(fake, places(20));
  for (let round = 0; round < 6; round += 1) {
    await s.job.tick();
    s.clock.ms += 4 * 3600000;
    if (round === 1) s.clock.ms = MORNING + 5 * 3600000;
  }
  assert.equal(fake.calls.length, MAX_ATTEMPTS);
  assert.deepEqual(fake.calls.map((seen) => seen.instance), ['a', 'b', 'a']);
  /** @type {Setup} */
  const again = setup(fake, [], s.dir);
  again.clock.ms = MORNING + 12 * 3600000;
  assert.equal(await again.job.tick(), 'limit');
  assert.equal(fake.calls.length, MAX_ATTEMPTS);
  assert.equal(again.job.served()?.list.venues.length, 20, 'the last good list (the seed) is still served');
  await fake.close();
});

test('shrink guard: an empty list or one more than 10% smaller is not served', async () => {
  /** @type {import('./fake-overpass.js').FakeOverpass} */
  const fake = await startFakeOverpass();
  /** @type {Setup} */
  const s = setup(fake, places(20));
  fake.queue('a', answerWith(places(17)));
  assert.equal(await s.job.tick(), 'rejected');
  assert.equal(s.job.served()?.list.venues.length, 20);
  assert.match(s.lines.join('\n'), /shrinks from 20 to 17, more than 10%/);
  assert.equal(existsSync(s.settings.file), false);
  assert.equal(await s.job.tick(), 'done', 'no second query the same day after a rejection');
  s.clock.ms += 86400000;
  fake.queue('a', answerWith([]));
  assert.equal(await s.job.tick(), 'rejected');
  assert.match(s.lines.join('\n'), /empty list/);
  s.clock.ms += 86400000;
  fake.queue('a', answerWith(places(18)));
  assert.equal(await s.job.tick(), 'updated', 'a 10% drop is allowed');
  assert.equal(fake.calls.length, 3);
  await fake.close();
});

test('malformed replies count as failed attempts and keep the last good list', async () => {
  /** @type {import('./fake-overpass.js').FakeOverpass} */
  const fake = await startFakeOverpass();
  /** @type {Setup} */
  const s = setup(fake, places(20));
  fake.queue('a', { status: 200, body: '<html>busy</html>' });
  fake.queue('b', answerWith(places(20).slice(0, 3), undefined, 'runtime error: Query timed out in "query" at line 3 after 181 seconds.'));
  fake.queue('a', { status: 200, body: JSON.stringify({ elements: [{ type: 'node' }] }) });
  assert.equal(await s.job.tick(), 'failed');
  s.clock.ms += BACKOFF_MS[0];
  assert.equal(await s.job.tick(), 'failed');
  s.clock.ms += BACKOFF_MS[1];
  assert.equal(await s.job.tick(), 'failed');
  assert.equal(await s.job.tick(), 'limit');
  /** @type {string} */
  const text = s.lines.join('\n');
  assert.match(text, /not json/);
  assert.match(text, /malformed answer: remark: runtime error/);
  assert.match(text, /malformed answer: no_osm_base/);
  assert.equal(s.job.served()?.list.meta.updatedAt, '2027-01-18T19:30:31Z');
  await fake.close();
});

test('GET /api/venues: gzip, strong ETag, 304 on If-None-Match, a day of cache; /api/venues/changes', async () => {
  /** @type {import('./fake-overpass.js').FakeOverpass} */
  const fake = await startFakeOverpass();
  /** @type {Setup} */
  const s = setup(fake, places(20));
  fake.queue('a', answerWith(places(21)));
  await s.job.tick();
  /** @type {import('./helpers.js').Running} */
  const app = await start({}, undefined, s.job);
  /** @type {Response} */
  const zipped = await fetch(`${app.base}/api/venues`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(zipped.status, 200);
  assert.equal(zipped.headers.get('content-encoding'), 'gzip');
  assert.equal(zipped.headers.get('cache-control'), 'public, max-age=3600, stale-while-revalidate=86400');
  assert.match(String(zipped.headers.get('vary')), /Accept-Encoding/);
  /** @type {string} */
  const etag = String(zipped.headers.get('etag'));
  assert.match(etag, /^"[\w-]+"$/, 'a strong ETag');
  /** @type {{meta: {updatedAt: string, source: string, count: number}, venues: unknown[]}} */
  const body = await zipped.json();
  assert.equal(body.meta.count, 21);
  assert.equal(body.meta.source, 'OpenStreetMap contributors (ODbL)');
  assert.equal(body.venues.length, 21);
  /** @type {Response} */
  const again = await fetch(`${app.base}/api/venues`, { headers: { 'accept-encoding': 'gzip', 'if-none-match': etag } });
  assert.equal(again.status, 304);
  assert.equal(again.headers.get('etag'), etag);
  /** @type {Response} */
  const plain = await fetch(`${app.base}/api/venues`, { headers: { 'accept-encoding': 'identity', 'if-none-match': etag } });
  assert.equal(plain.status, 200, 'the plain body has its own ETag');
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.notEqual(plain.headers.get('etag'), etag);
  assert.equal((await plain.json()).meta.count, 21);
  /** @type {import('./helpers.js').Answer} */
  const changes = await call(`${app.base}/api/venues/changes`);
  assert.equal(changes.status, 200);
  assert.deepEqual(changes.body.days[0].added, ['n21']);
  assert.equal((await call(`${app.base}/api/venues`, { body: {} })).status, 405);
  await app.close();
  /** @type {import('./helpers.js').Running} */
  const bare = await start({});
  assert.equal((await call(`${bare.base}/api/venues`)).status, 503);
  await bare.close();
  await fake.close();
});
