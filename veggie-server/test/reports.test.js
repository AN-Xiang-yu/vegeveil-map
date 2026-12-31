/**
 * User reports and owner corrections: the rules and their match with the app, every route, the rate limits per IP
 * and per device, the display thresholds, the one-day life of "closed today", the moderation script (approve,
 * reject, revoke) and the deletion of the owners' emails after 90 days.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start, call } from './helpers.js';
import { REPORT_KINDS, REPORT_NOTE_MAX, REPORT_RULES, validateReport, validateOwnerUpdate, cleanDay, osmHours, parisDay, overrideOf } from '../src/reports.js';
import { run } from '../scripts/moderate.js';

/**
 * Made-up device ids, as the app would generate them.
 * @type {string[]}
 */
const DEVICES = ['device-aaaaaaaaaaaaaa', 'device-bbbbbbbbbbbbbb', 'device-cccccccccccccc', 'device-dddddddddddddd'];
/**
 * A full week of hours for the owner form.
 * @type {Record<string, string>}
 */
const WEEK = { mo: 'off', tu: '12:00-14:30, 19:00-22:30', we: '12:00-14:30,19:00-22:30', th: '12:00-14:30,19:00-22:30', fr: '12:00-23:00', sa: '12:00-23:00', su: 'off' };

/**
 * Make a temporary folder for an overrides file.
 * @returns {{file: string, done: () => void}} The file path and a function that removes the folder.
 */
function tempOverrides() {
  /** @type {string} */
  const dir = mkdtempSync(path.join(tmpdir(), 'veggie-overrides-'));
  return { file: path.join(dir, 'owner-overrides.json'), done: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Send one report.
 * @param {import('./helpers.js').Running} app The test server.
 * @param {string} venueId The venue.
 * @param {string} kind The kind.
 * @param {string} device The device id.
 * @param {string} [note] The optional words.
 * @returns {Promise<import('./helpers.js').Answer>} The answer.
 */
function report(app, venueId, kind, device, note) {
  return call(`${app.base}/api/reports`, { body: { venueId, kind, device, ...(note === undefined ? {} : { note }) } });
}

test('constants match veggie-map/js/reports.js', () => {
  /** @type {string} */
  const app = readFileSync(new URL('../../veggie-map/js/reports.js', import.meta.url), 'utf8');
  /** @type {RegExpMatchArray | null} */
  const kinds = /export const REPORT_KINDS = (\[[^\]]*\]);/.exec(app);
  /** @type {RegExpMatchArray | null} */
  const max = /export const REPORT_NOTE_MAX = (\d+);/.exec(app);
  /** @type {RegExpMatchArray | null} */
  const rules = /export const REPORT_RULES = (\{[^}]*\});/.exec(app);
  assert.ok(kinds && max && rules, 'the app constants were found');
  assert.deepEqual(JSON.parse(kinds[1].replaceAll("'", '"')), REPORT_KINDS);
  assert.equal(Number(max[1]), REPORT_NOTE_MAX);
  assert.deepEqual(JSON.parse(rules[1].replace(/(\w+):/g, '"$1":')), REPORT_RULES);
});

test('validateReport: kinds, device, words only for the hours', () => {
  assert.deepEqual(validateReport({ venueId: 'n1', kind: 'closed_today', device: DEVICES[0] }), { ok: true, value: { venue: 'n1', kind: 'closed_today', note: '', device: DEVICES[0] } });
  assert.deepEqual(validateReport({ venueId: 'n1', kind: 'hours_wrong', device: DEVICES[0], note: '  Mo-Fr\n 12-15  ' }).value, { venue: 'n1', kind: 'hours_wrong', note: 'Mo-Fr 12-15', device: DEVICES[0] });
  assert.equal(validateReport({ venueId: 'x1', kind: 'closed_today', device: DEVICES[0] }).error, 'bad_venue');
  assert.equal(validateReport({ venueId: 'n1', kind: 'open', device: DEVICES[0] }).error, 'unknown_kind');
  assert.equal(validateReport({ venueId: 'n1', kind: 'veg_yes', device: 'short' }).error, 'bad_device');
  assert.equal(validateReport({ venueId: 'n1', kind: 'veg_yes', device: DEVICES[0], note: 'hi' }).error, 'note_not_taken');
  assert.equal(validateReport({ venueId: 'n1', kind: 'hours_wrong', device: DEVICES[0], note: 'x'.repeat(81) }).error, 'note_too_long');
  assert.equal(validateReport({ venueId: 'n1', kind: 'hours_wrong', device: DEVICES[0], note: 5 }).error, 'bad_note');
  assert.equal(validateReport([1]).error, 'body_not_object');
});

test('the Paris day turns at Paris midnight, not at UTC midnight', () => {
  assert.equal(parisDay(new Date('2027-01-19T22:59:00Z')), '2027-01-19');
  assert.equal(parisDay(new Date('2027-01-19T23:01:00Z')), '2027-01-20');
  assert.equal(parisDay(new Date('2027-07-19T21:59:00Z')), '2027-07-19');
  assert.equal(parisDay(new Date('2027-07-19T22:01:00Z')), '2027-07-20');
});

test('closed today: one device shows, the same device twice is one, two devices are two; no device ids come back', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start();
  try {
    /** @type {import('./helpers.js').Answer} */
    let answer = await report(app, 'n5', 'closed_today', DEVICES[0]);
    assert.equal(answer.status, 201);
    assert.deepEqual(answer.body.summary, { venue: 'n5', day: '2027-01-19', today: { n: 1, last: '2027-01-19T08:00:00.000Z' }, gone: false, info: false, veg: null });
    app.clock.now = new Date('2027-01-19T13:20:00Z');
    answer = await report(app, 'n5', 'closed_today', DEVICES[0]);
    assert.deepEqual(answer.body.summary.today, { n: 1, last: '2027-01-19T13:20:00.000Z' });
    answer = await report(app, 'n5', 'closed_today', DEVICES[1]);
    assert.equal(answer.body.summary.today.n, 2);
    /** @type {import('./helpers.js').Answer} */
    const read = await call(`${app.base}/api/reports/summary?venue=n5`);
    assert.equal(read.status, 200);
    assert.deepEqual(read.body, answer.body.summary);
    assert.equal(read.headers.get('cache-control'), 'public, max-age=60');
    assert.ok(!JSON.stringify(read.body).includes('device'), 'no device id or hash');
    assert.equal((await call(`${app.base}/api/reports/summary?venue=bad`)).status, 400);
    assert.deepEqual((await call(`${app.base}/api/reports/summary?venue=n6`)).body, { venue: 'n6', day: '2027-01-19', today: null, gone: false, info: false, veg: null });
  } finally {
    await app.close();
  }
});

test('closed today lasts for the rest of its Paris day only, and is purged after two days', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start();
  try {
    app.clock.now = new Date('2027-01-19T22:30:00Z'); /* 23:30 in Paris */
    await report(app, 'n7', 'closed_today', DEVICES[0]);
    app.clock.now = new Date('2027-01-19T22:55:00Z');
    assert.equal((await call(`${app.base}/api/reports/summary?venue=n7`)).body.today.n, 1, 'still the same day in Paris');
    app.clock.now = new Date('2027-01-19T23:05:00Z'); /* 00:05 the next day in Paris */
    /** @type {import('./helpers.js').Answer} */
    const next = await call(`${app.base}/api/reports/summary?venue=n7`);
    assert.deepEqual([next.body.day, next.body.today], ['2027-01-20', null]);
    assert.deepEqual((await call(`${app.base}/api/reports/summary`)).body.venues, {}, 'gone from the list of all venues too');
    assert.equal(app.store.reports.purge(new Date('2027-01-21T08:00:00Z')).reports, 0, 'kept two days');
    assert.equal(app.store.reports.purge(new Date('2027-01-21T23:00:00Z')).reports, 1);
  } finally {
    await app.close();
  }
});

test('closed for good shows only from three devices within 30 days', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start();
  try {
    app.clock.now = new Date('2027-01-01T10:00:00Z');
    await report(app, 'w8', 'closed_forever', DEVICES[0]);
    app.clock.now = new Date('2027-01-19T10:00:00Z');
    await report(app, 'w8', 'closed_forever', DEVICES[1]);
    /** @type {import('./helpers.js').Answer} */
    let answer = await report(app, 'w8', 'closed_forever', DEVICES[1]);
    assert.equal(answer.body.summary.gone, false, 'two devices are not enough');
    answer = await report(app, 'w8', 'closed_forever', DEVICES[2]);
    assert.equal(answer.body.summary.gone, true);
    app.clock.now = new Date('2027-02-01T10:00:00Z');
    assert.equal((await call(`${app.base}/api/reports/summary?venue=w8`)).body.gone, false, 'the first report is now 31 days old');
  } finally {
    await app.close();
  }
});

test('hours or phone wrong: no public line below two devices, never the words; the words go to the queue', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start();
  try {
    /** @type {import('./helpers.js').Answer} */
    let answer = await report(app, 'n9', 'hours_wrong', DEVICES[0], 'Mo-Sa 12:00-15:00');
    assert.equal(answer.body.summary.info, false);
    answer = await report(app, 'n9', 'hours_wrong', DEVICES[0]);
    assert.equal(answer.body.summary.info, false, 'the same device again');
    answer = await report(app, 'n9', 'phone_wrong', DEVICES[1]);
    assert.equal(answer.body.summary.info, true);
    assert.ok(!JSON.stringify(answer.body).includes('Mo-Sa'));
    /** @type {import('../src/reports-db.js').QueueRow[]} */
    const queue = app.store.reports.queue(app.clock.now);
    assert.deepEqual(queue.map((row) => [row.venue, row.hours, row.phone]), [['n9', 1, 1]]);
    await report(app, 'n9', 'hours_wrong', DEVICES[2], 'Mo-Sa 12:00-15:00');
    assert.deepEqual(app.store.reports.queue(app.clock.now)[0].notes, ['Mo-Sa 12:00-15:00']);
  } finally {
    await app.close();
  }
});

test('veg answers: counts only from two answers, a device keeps only its latest', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start();
  try {
    /** @type {import('./helpers.js').Answer} */
    let answer = await report(app, 'n10', 'veg_yes', DEVICES[0]);
    assert.equal(answer.body.summary.veg, null);
    answer = await report(app, 'n10', 'veg_no', DEVICES[0]);
    assert.equal(answer.body.summary.veg, null, 'the device changed its answer: still one');
    answer = await report(app, 'n10', 'veg_yes', DEVICES[1]);
    assert.deepEqual(answer.body.summary.veg, { yes: 1, no: 1 });
    answer = await report(app, 'n10', 'veg_yes', DEVICES[2]);
    assert.deepEqual(answer.body.summary.veg, { yes: 2, no: 1 });
  } finally {
    await app.close();
  }
});

test('the compact list of all venues: only what shows, with an ETag and 304', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start();
  try {
    await report(app, 'n1', 'closed_today', DEVICES[0]);
    await report(app, 'n2', 'veg_yes', DEVICES[0]);
    await report(app, 'n3', 'veg_yes', DEVICES[0]);
    await report(app, 'n3', 'veg_no', DEVICES[1]);
    /** @type {import('./helpers.js').Answer} */
    const all = await call(`${app.base}/api/reports/summary`);
    assert.equal(all.status, 200);
    assert.deepEqual(all.body, { day: '2027-01-19', rules: REPORT_RULES, venues: { n1: { today: [1, '2027-01-19T08:00:00.000Z'] }, n3: { veg: [1, 1] } } });
    /** @type {string} */
    const etag = String(all.headers.get('etag'));
    assert.match(etag, /^"[0-9a-f]{32}"$/);
    /** @type {import('./helpers.js').Answer} */
    const again = await call(`${app.base}/api/reports/summary`, { headers: { 'if-none-match': etag } });
    assert.equal(again.status, 304);
    await report(app, 'n2', 'veg_yes', DEVICES[1]);
    assert.equal((await call(`${app.base}/api/reports/summary`, { headers: { 'if-none-match': etag } })).status, 200, 'changed');
  } finally {
    await app.close();
  }
});

test('reports: refused input, wrong method, and the limits per device and per IP', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start({ REPORTS_PER_DEVICE_HOUR: '3', REPORTS_PER_HOUR: '6' });
  try {
    assert.equal((await report(app, 'n1', 'maybe', DEVICES[0])).body.error, 'unknown_kind');
    assert.equal((await call(`${app.base}/api/reports`)).status, 405);
    assert.equal((await call(`${app.base}/api/reports`, { raw: '{' })).body.error, 'bad_json');
    /* two of the six per IP are used by the refused bodies; the device limit counts valid reports only */
    for (const venue of ['n1', 'n2']) assert.equal((await report(app, venue, 'closed_today', DEVICES[0])).status, 201);
    /** @type {import('./helpers.js').Answer} */
    const third = await report(app, 'n3', 'closed_today', DEVICES[0]);
    assert.equal(third.status, 201);
    /** @type {import('./helpers.js').Answer} */
    const fourth = await report(app, 'n4', 'closed_today', DEVICES[0]);
    assert.equal(fourth.status, 429);
    assert.ok(Number(fourth.headers.get('retry-after')) > 0);
    assert.equal((await report(app, 'n4', 'closed_today', DEVICES[1])).status, 429, 'the IP used its six');
    app.clock.now = new Date('2027-01-19T09:00:01Z');
    assert.equal((await report(app, 'n4', 'closed_today', DEVICES[1])).status, 201, 'a new hour');
  } finally {
    await app.close();
  }
});

test('validateOwnerUpdate: boxes, fields and their shapes', () => {
  /** @type {Record<string, unknown>} */
  const base = { venueId: 'n1', role: true, consent: true };
  assert.equal(validateOwnerUpdate({ ...base, role: false, phone: '01 23 45 67 89' }).error, 'role_not_confirmed');
  assert.equal(validateOwnerUpdate({ ...base, consent: undefined, phone: '01 23 45 67 89' }).error, 'no_consent');
  assert.equal(validateOwnerUpdate(base).error, 'nothing_to_change');
  assert.equal(validateOwnerUpdate({ ...base, hours: { ...WEEK, su: undefined } }).error, 'bad_hours_su');
  assert.equal(validateOwnerUpdate({ ...base, hours: { ...WEEK, mo: '14:00-12:00' } }).error, 'bad_hours_mo');
  assert.equal(validateOwnerUpdate({ ...base, hours: { ...WEEK, xx: 'off' } }).error, 'bad_hours');
  assert.equal(validateOwnerUpdate({ ...base, closures: [{ from: '2027-08-20', to: '2027-08-01' }] }).error, 'bad_closure_range');
  assert.equal(validateOwnerUpdate({ ...base, closures: [{ from: '2027-02-30', to: '2027-03-01' }] }).error, 'bad_closure_range');
  assert.equal(validateOwnerUpdate({ ...base, phone: 'call me' }).error, 'bad_phone');
  assert.equal(validateOwnerUpdate({ ...base, website: 'javascript:alert(1)' }).error, 'bad_website');
  assert.equal(validateOwnerUpdate({ ...base, offer: { level: 'meat' } }).error, 'bad_offer_level');
  assert.equal(validateOwnerUpdate({ ...base, offer: { level: 'vegan', dishes: ['a', 'b', 'c', 'd', 'e', 'f'] } }).error, 'bad_dishes');
  assert.equal(validateOwnerUpdate({ ...base, phone: '0123456789', email: 'not an email' }).error, 'bad_email');
  /** @type {import('../src/reports.js').OwnerResult} */
  const good = validateOwnerUpdate({ ...base, hours: WEEK, closures: [{ from: '2027-12-24', to: '2028-01-02' }, { from: '2027-08-01', to: '2027-08-20' }], phone: ' +33 1 23 45 67 89 ', website: 'https://example.org/', offer: { level: 'options', dishes: ['Curry de légumes', ' ', 'Curry de légumes', 'Dal'] }, email: 'owner@example.org' });
  assert.ok(good.ok);
  assert.deepEqual(good.value.hours, { mo: 'off', tu: '12:00-14:30,19:00-22:30', we: '12:00-14:30,19:00-22:30', th: '12:00-14:30,19:00-22:30', fr: '12:00-23:00', sa: '12:00-23:00', su: 'off' });
  assert.deepEqual(good.value.closures.map((range) => range.from), ['2027-08-01', '2027-12-24'], 'sorted');
  assert.deepEqual(good.value.offer, { level: 'options', dishes: ['Curry de légumes', 'Dal'] });
  assert.equal(good.value.phone, '+33 1 23 45 67 89');
  assert.equal(osmHours(good.value.hours), 'Mo off; Tu 12:00-14:30,19:00-22:30; We 12:00-14:30,19:00-22:30; Th 12:00-14:30,19:00-22:30; Fr 12:00-23:00; Sa 12:00-23:00; Su off');
  assert.deepEqual(Object.keys(overrideOf(good.value, 4, new Date('2027-01-20T10:00:00Z'))), ['at', 'ref', 'hours', 'closures', 'phone', 'website', 'offer'], 'no email in an override');
  assert.deepEqual([cleanDay('12:00–24:00'), cleanDay('Closed'), cleanDay('9:00-12:00'), cleanDay('10:00-11:00,10:30-12:00'), cleanDay('')], ['12:00-24:00', 'off', null, null, null]);
});

test('owner corrections: kept as pending and never public; approve publishes, reject does not; emails are deleted', async () => {
  /** @type {{file: string, done: () => void}} */
  const temp = tempOverrides();
  /** @type {import('./helpers.js').Running} */
  const app = await start({ OVERRIDES_FILE: temp.file, OWNER_UPDATES_PER_DAY: '3' });
  /** @type {string[]} */
  const lines = [];
  /** @type {import('../scripts/moderate.js').Context} */
  const context = { store: app.store, overridesFile: temp.file, now: () => app.clock.now, print: (line) => lines.push(line) };
  try {
    /** @type {import('./helpers.js').Answer} */
    let overrides = await call(`${app.base}/api/overrides`);
    assert.deepEqual([overrides.status, overrides.body], [200, { updatedAt: null, venues: {} }]);
    /** @type {import('./helpers.js').Answer} */
    const sent = await call(`${app.base}/api/owner-updates`, { body: { venueId: 'n11', role: true, consent: true, hours: WEEK, offer: { level: 'vegan', dishes: ['Bowl'] }, email: 'owner@example.org' } });
    assert.deepEqual([sent.status, sent.body], [201, { ok: true, id: 1, status: 'pending' }]);
    assert.equal((await call(`${app.base}/api/owner-updates`, { body: { venueId: 'n12', role: true, consent: true, phone: '0123456789' } })).status, 201);
    assert.equal((await call(`${app.base}/api/owner-updates`, { body: { venueId: 'n12', role: true } })).body.error, 'no_consent');
    assert.equal((await call(`${app.base}/api/owner-updates`, { body: { venueId: 'n13', role: true, consent: true, phone: '0123456789' } })).status, 429, 'three a day per IP, the refused one counted');
    assert.equal((await call(`${app.base}/api/owner-updates`)).status, 405);
    overrides = await call(`${app.base}/api/overrides`);
    assert.deepEqual(overrides.body.venues, {}, 'nothing is published before a moderator approves');
    assert.equal(app.store.reports.ownerUpdate(1).email, 'owner@example.org');

    assert.equal(run(['list'], context), 0);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^#1 +pending +n11 /);
    lines.length = 0;
    assert.equal(run(['show', '1'], context), 0);
    assert.ok(lines.some((line) => line.includes('owner@example.org')));
    app.clock.now = new Date('2027-01-20T09:00:00Z');
    lines.length = 0;
    assert.equal(run(['approve', '1'], context), 0);
    assert.match(lines[0], /店家提供 · 2027-01-20/);
    assert.equal(app.store.reports.ownerUpdate(1).email, '', 'the email is deleted on approval');
    assert.equal(run(['approve', '1'], context), 1, 'already decided');
    overrides = await call(`${app.base}/api/overrides`);
    assert.deepEqual(overrides.body.venues.n11, { at: '2027-01-20', ref: 1, hours: osmHours(/** @type {any} */ (validateOwnerUpdate({ venueId: 'n11', role: true, consent: true, hours: WEEK }).value).hours), offer: { level: 'vegan', dishes: ['Bowl'] } });
    assert.ok(!JSON.stringify(overrides.body).includes('example.org'), 'no email published');
    /** @type {string} */
    const etag = String(overrides.headers.get('etag'));
    assert.equal((await call(`${app.base}/api/overrides`, { headers: { 'if-none-match': etag } })).status, 304);
    assert.equal(run(['reject', '2', 'cannot', 'verify'], context), 0);
    assert.equal(app.store.reports.ownerUpdate(2).status, 'rejected');
    assert.equal(app.store.reports.ownerUpdate(2).reason, 'cannot verify');
    assert.deepEqual(Object.keys((await call(`${app.base}/api/overrides`)).body.venues), ['n11'], 'a rejected correction is not published');
    assert.deepEqual(app.store.reports.purge(new Date('2027-02-18T09:00:00Z')), { reports: 0, emails: 0, owner: 0 });
    assert.equal(app.store.reports.purge(new Date('2027-02-20T09:00:01Z')).owner, 1, 'rejected rows go 30 days after the decision');
    assert.equal(run(['revoke', 'n11'], context), 0);
    assert.deepEqual((await call(`${app.base}/api/overrides`)).body.venues, {});
    assert.equal(run(['revoke', 'n11'], context), 1);
    assert.equal(run(['nonsense'], context), 1);
  } finally {
    await app.close();
    temp.done();
  }
});

test('an owner email still pending is deleted after 90 days, the correction stays in the queue', async () => {
  /** @type {{file: string, done: () => void}} */
  const temp = tempOverrides();
  /** @type {import('./helpers.js').Running} */
  const app = await start({ OVERRIDES_FILE: temp.file });
  try {
    await call(`${app.base}/api/owner-updates`, { body: { venueId: 'n14', role: true, consent: true, website: 'https://example.org/', email: 'owner@example.org' } });
    assert.equal(app.store.reports.purge(new Date('2027-04-19T07:59:00Z')).emails, 0, 'day 89');
    assert.equal(app.store.reports.ownerUpdate(1).email, 'owner@example.org');
    assert.equal(app.store.reports.purge(new Date('2027-04-19T08:00:01Z')).emails, 1, 'day 90');
    assert.deepEqual([app.store.reports.ownerUpdate(1).email, app.store.reports.ownerUpdate(1).status], ['', 'pending']);
  } finally {
    await app.close();
    temp.done();
  }
});

test('the moderation queue lists the reports of the closed-for-good flag', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start();
  /** @type {string[]} */
  const lines = [];
  try {
    for (const device of DEVICES.slice(0, 3)) await report(app, 'r15', 'closed_forever', device);
    await report(app, 'n16', 'phone_wrong', DEVICES[0]);
    assert.equal(run(['reports'], { store: app.store, overridesFile: '/nonexistent/none.json', now: () => app.clock.now, print: (line) => lines.push(line) }), 0);
    assert.match(lines.join('\n'), /n16 +hours 0 {2}phone 1/);
    assert.match(lines.join('\n'), /closed for good.*: r15/);
  } finally {
    await app.close();
  }
});
