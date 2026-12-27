/**
 * Pooled community checks: the 2-distinct-device rule, take-backs, disagreement, the recency window and purge.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start, call } from './helpers.js';
import { confirmedAnswer } from '../src/db.js';

/**
 * Three made-up device ids, as the app would generate them.
 * @type {string[]}
 */
const DEVICES = ['device-aaaaaaaaaaaaaa', 'device-bbbbbbbbbbbbbb', 'device-cccccccccccccc'];

test('confirmedAnswer: two agreeing devices and a majority', () => {
  assert.equal(confirmedAnswer(1, 0), null);
  assert.equal(confirmedAnswer(2, 0), 'yes');
  assert.equal(confirmedAnswer(2, 2), null);
  assert.equal(confirmedAnswer(1, 3), 'no');
});

test('one device is not enough, the same device twice is still one, two devices confirm', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start();
  try {
    /** @type {import('./helpers.js').Answer} */
    let answer = await call(`${app.base}/api/checks`, { body: { venue: 'n5', device: DEVICES[0], open: 'yes', veg: 'yes' } });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.open, { yes: 1, no: 0, confirmed: null, last: '2027-01-19T08:00:00.000Z' });
    assert.equal(answer.body.needed, 2);
    answer = await call(`${app.base}/api/checks`, { body: { venue: 'n5', device: DEVICES[0], open: 'yes' } });
    assert.equal(answer.body.open.yes, 1);
    assert.equal(answer.body.open.confirmed, null);
    answer = await call(`${app.base}/api/checks`, { body: { venue: 'n5', device: DEVICES[1], open: 'yes' } });
    assert.equal(answer.body.open.yes, 2);
    assert.equal(answer.body.open.confirmed, 'yes');
    assert.equal(answer.body.veg.confirmed, null, 'veg only has one answer');
    /** @type {import('./helpers.js').Answer} */
    const read = await call(`${app.base}/api/checks?venue=n5`);
    assert.deepEqual(read.body, answer.body);
    assert.ok(!JSON.stringify(read.body).includes('device-'), 'device ids never come back');
  } finally {
    await app.close();
  }
});

test('a device can change or take back its answer; disagreement confirms nothing', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start();
  try {
    await call(`${app.base}/api/checks`, { body: { venue: 'n6', device: DEVICES[0], open: 'yes' } });
    await call(`${app.base}/api/checks`, { body: { venue: 'n6', device: DEVICES[1], open: 'yes' } });
    /** @type {import('./helpers.js').Answer} */
    let answer = await call(`${app.base}/api/checks`, { body: { venue: 'n6', device: DEVICES[1], open: null } });
    assert.deepEqual([answer.body.open.yes, answer.body.open.confirmed], [1, null]);
    await call(`${app.base}/api/checks`, { body: { venue: 'n6', device: DEVICES[1], open: 'no' } });
    await call(`${app.base}/api/checks`, { body: { venue: 'n6', device: DEVICES[2], open: 'no' } });
    answer = await call(`${app.base}/api/checks?venue=n6`);
    assert.deepEqual([answer.body.open.yes, answer.body.open.no, answer.body.open.confirmed], [1, 2, 'no']);
    await call(`${app.base}/api/checks`, { body: { venue: 'n6', device: DEVICES[0], open: 'no' } });
    assert.equal((await call(`${app.base}/api/checks?venue=n6`)).body.open.no, 3);
  } finally {
    await app.close();
  }
});

test('answers older than the window stop counting and are purged', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start({ CHECK_WINDOW_DAYS: '30' });
  try {
    await call(`${app.base}/api/checks`, { body: { venue: 'w8', device: DEVICES[0], veg: 'yes' } });
    app.clock.now = new Date('2027-02-10T08:00:00Z');
    /** @type {import('./helpers.js').Answer} */
    let answer = await call(`${app.base}/api/checks`, { body: { venue: 'w8', device: DEVICES[1], veg: 'yes' } });
    assert.equal(answer.body.veg.confirmed, 'yes', 'both inside 30 days');
    app.clock.now = new Date('2027-02-20T08:00:00Z');
    answer = await call(`${app.base}/api/checks?venue=w8`);
    assert.deepEqual([answer.body.veg.yes, answer.body.veg.confirmed], [1, null], 'the first answer is 32 days old');
    assert.deepEqual(app.store.purge(app.clock.now), { feedback: 0, checks: 1 });
  } finally {
    await app.close();
  }
});

test('bad checks are refused and checks are rate limited', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start({ CHECKS_PER_HOUR: '2' });
  try {
    assert.deepEqual((await call(`${app.base}/api/checks`, { body: { venue: 'n1', device: 'x', open: 'yes' } })).body, { error: 'bad_device' });
    assert.equal((await call(`${app.base}/api/checks?venue=nope`)).status, 400);
    assert.equal((await call(`${app.base}/api/checks`, { body: { venue: 'n1', device: DEVICES[0], open: 'yes' } })).status, 200);
    assert.equal((await call(`${app.base}/api/checks`, { body: { venue: 'n1', device: DEVICES[1], open: 'yes' } })).status, 429);
  } finally {
    await app.close();
  }
});
