/**
 * Validation rules, and that they still match the app's own constants.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FEEDBACK_ISSUES, FEEDBACK_LIMITS, CONFIRMS_NEEDED, validateFeedback, validateCheck, isVenueId } from '../src/rules.js';
import { ipHash, deviceHash } from '../src/hash.js';
import { loadConfig, intBetween } from '../src/config.js';

/**
 * The app's folder, next to this server's folder.
 * @type {URL}
 */
const APP = new URL('../../veggie-map/js/', import.meta.url);

test('constants match veggie-map/js/store.js and trust.js', () => {
  /** @type {string} */
  const store = readFileSync(new URL('store.js', APP), 'utf8');
  /** @type {string} */
  const trust = readFileSync(new URL('trust.js', APP), 'utf8');
  /** @type {RegExpMatchArray | null} */
  const issues = /export const FEEDBACK_ISSUES = (\[[^\]]*\]);/.exec(store);
  /** @type {RegExpMatchArray | null} */
  const limits = /export const FEEDBACK_LIMITS = \{ name: (\d+), note: (\d+), kept: (\d+) \};/.exec(store);
  /** @type {RegExpMatchArray | null} */
  const needed = /export const CONFIRMS_NEEDED = (\d+);/.exec(trust);
  assert.ok(issues && limits && needed, 'the app constants were found');
  assert.deepEqual(JSON.parse(issues[1].replaceAll("'", '"')), FEEDBACK_ISSUES);
  assert.deepEqual({ name: Number(limits[1]), note: Number(limits[2]), kept: Number(limits[3]) }, FEEDBACK_LIMITS);
  assert.equal(Number(needed[1]), CONFIRMS_NEEDED);
});

test('venue ids: OSM and Overture only', () => {
  assert.ok(isVenueId('n123'));
  assert.ok(isVenueId('w9'));
  assert.ok(isVenueId('ovt:0a1b2c3d-0000-4000-8000-00000000abcd'));
  assert.ok(!isVenueId('v12'));
  assert.ok(!isVenueId('n'));
  assert.ok(!isVenueId(42));
});

test('feedback: valid notes are cleaned, issues ordered as in the app', () => {
  /** @type {import('../src/rules.js').FeedbackResult} */
  const result = validateFeedback({ venueId: 'n1', issues: ['veg', 'hours'], note: '  closed on Mondays ', appVersion: '0.3.1', name: 'ignored' });
  assert.deepEqual(result, { ok: true, value: { venue: 'n1', issues: ['hours', 'veg'], note: 'closed on Mondays', appVersion: '0.3.1' } });
  assert.deepEqual(validateFeedback({ note: 'about the app' }), { ok: true, value: { venue: '', issues: [], note: 'about the app', appVersion: '' } });
});

test('feedback: every kind of bad input is refused with its code', () => {
  /** @type {Array<[unknown, string]>} */
  const cases = [
    [null, 'body_not_object'],
    [[], 'body_not_object'],
    [{ venueId: 'v1', issues: ['hours'] }, 'bad_venue'],
    [{ venueId: 'n1', issues: 'hours' }, 'bad_issues'],
    [{ venueId: 'n1', issues: ['price'] }, 'unknown_issue'],
    [{ venueId: 'n1', issues: ['hours', 'hours'] }, 'repeated_issue'],
    [{ issues: ['hours'] }, 'issues_need_venue'],
    [{ venueId: 'n1', note: 5 }, 'bad_note'],
    [{ venueId: 'n1', note: 'x'.repeat(FEEDBACK_LIMITS.note + 1) }, 'note_too_long'],
    [{ venueId: 'n1', note: '   ' }, 'empty'],
    [{ venueId: 'n1', issues: ['other'], appVersion: '<script>' }, 'bad_app_version'],
  ];
  for (const [body, error] of cases) assert.deepEqual(validateFeedback(body), { ok: false, error }, JSON.stringify(body));
  assert.equal(validateFeedback({ venueId: 'n1', note: 'x'.repeat(FEEDBACK_LIMITS.note) }).ok, true);
});

test('checks: answers, withdrawals and bad input', () => {
  /** @type {string} */
  const device = 'abcdefghijklmnop';
  assert.deepEqual(validateCheck({ venue: 'n1', device, open: 'yes' }), { ok: true, value: { venue: 'n1', device, open: 'yes' } });
  assert.deepEqual(validateCheck({ venue: 'n1', device, open: null, veg: 'no' }), { ok: true, value: { venue: 'n1', device, open: null, veg: 'no' } });
  assert.deepEqual(validateCheck({ venue: 'n1', device }), { ok: false, error: 'no_answer' });
  assert.deepEqual(validateCheck({ venue: 'n1', device: 'short', open: 'yes' }), { ok: false, error: 'bad_device' });
  assert.deepEqual(validateCheck({ venue: 'x', device, open: 'yes' }), { ok: false, error: 'bad_venue' });
  assert.deepEqual(validateCheck({ venue: 'n1', device, veg: 'maybe' }), { ok: false, error: 'bad_veg' });
});

test('hashes: IP salt changes each UTC day, device hash is stable', () => {
  /** @type {string} */
  const day1 = ipHash('s', '203.0.113.7', new Date('2027-01-19T23:59:59Z'));
  assert.equal(day1, ipHash('s', '203.0.113.7', new Date('2027-01-19T00:00:00Z')));
  assert.notEqual(day1, ipHash('s', '203.0.113.7', new Date('2027-01-20T00:00:00Z')));
  assert.ok(!day1.includes('203'));
  assert.equal(deviceHash('s', 'abcdefghijklmnop'), deviceHash('s', 'abcdefghijklmnop'));
  assert.notEqual(deviceHash('s', 'abcdefghijklmnop'), deviceHash('t', 'abcdefghijklmnop'));
});

test('config: defaults, clamping and the PRIM cache bounds', () => {
  /** @type {import('../src/config.js').Config} */
  const config = loadConfig({ PRIM_CACHE_SECONDS: '5' });
  assert.equal(config.primCacheSeconds, 30);
  assert.equal(loadConfig({ PRIM_CACHE_SECONDS: '600' }).primCacheSeconds, 60);
  assert.equal(config.primApiKey, '');
  assert.equal(config.hashSecretGiven, false);
  assert.equal(intBetween('abc', 7, 1, 10), 7);
});
