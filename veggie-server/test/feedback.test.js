/**
 * POST /api/feedback, GET /api/feedback/summary, rate limit, body limits, CORS and health.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start, call } from './helpers.js';

test('feedback is stored and only counts come back', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start();
  try {
    /** @type {import('./helpers.js').Answer} */
    const saved = await call(`${app.base}/api/feedback`, { body: { venueId: 'n42', issues: ['hours', 'veg'], note: 'Fermé le lundi', appVersion: '0.3.0' } });
    assert.equal(saved.status, 201);
    assert.equal(saved.body.ok, true);
    await call(`${app.base}/api/feedback`, { body: { venueId: 'n42', issues: ['hours'] } });
    /** @type {import('./helpers.js').Answer} */
    const summary = await call(`${app.base}/api/feedback/summary?venue=n42`);
    assert.equal(summary.status, 200);
    assert.deepEqual(summary.body, { venue: 'n42', total: 2, issues: { place: 0, hours: 2, closed: 0, veg: 1, other: 0 }, last: '2027-01-19T08:00:00.000Z' });
    assert.ok(!JSON.stringify(summary.body).includes('lundi'), 'the words never come back');
    assert.equal((await call(`${app.base}/api/feedback/summary?venue=v1`)).status, 400);
    assert.equal((await call(`${app.base}/api/feedback/summary`)).status, 400);
    assert.equal((await call(`${app.base}/api/feedback/summary?venue=`)).body.total, 0);
  } finally {
    await app.close();
  }
});

test('invalid feedback is refused', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start();
  try {
    assert.deepEqual((await call(`${app.base}/api/feedback`, { body: { venueId: 'n1', issues: ['price'] } })).body, { error: 'unknown_issue' });
    assert.equal((await call(`${app.base}/api/feedback`, { raw: '{not json' })).status, 400);
    assert.equal((await call(`${app.base}/api/feedback`, { raw: '{}', headers: { 'content-type': 'text/plain' } })).status, 415);
    assert.equal((await call(`${app.base}/api/feedback`, { body: { venueId: 'n1', note: 'x'.repeat(5000) } })).status, 413);
    assert.equal((await call(`${app.base}/api/feedback`)).status, 405);
    assert.equal((await call(`${app.base}/nope`)).status, 404);
  } finally {
    await app.close();
  }
});

test('feedback is rate limited per hashed IP, and the limit lifts after the hour', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start({ FEEDBACK_PER_HOUR: '3' });
  try {
    for (let index = 0; index < 3; index += 1) assert.equal((await call(`${app.base}/api/feedback`, { body: { venueId: 'n1', issues: ['other'] } })).status, 201);
    /** @type {import('./helpers.js').Answer} */
    const refused = await call(`${app.base}/api/feedback`, { body: { venueId: 'n1', issues: ['other'] } });
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get('retry-after'), '3600');
    app.clock.now = new Date(app.clock.now.getTime() + 3600000);
    assert.equal((await call(`${app.base}/api/feedback`, { body: { venueId: 'n1', issues: ['other'] } })).status, 201);
  } finally {
    await app.close();
  }
});

test('CORS: only the configured origins', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start();
  try {
    /** @type {import('./helpers.js').Answer} */
    const good = await call(`${app.base}/api/feedback/summary?venue=n1`, { headers: { origin: 'https://app.example' } });
    assert.equal(good.headers.get('access-control-allow-origin'), 'https://app.example');
    /** @type {import('./helpers.js').Answer} */
    const bad = await call(`${app.base}/api/feedback`, { body: { venueId: 'n1', issues: ['other'] }, headers: { origin: 'https://evil.example' } });
    assert.equal(bad.status, 403);
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
    /** @type {Response} */
    const preflight = await fetch(`${app.base}/api/feedback`, { method: 'OPTIONS', headers: { origin: 'https://app.example', 'access-control-request-method': 'POST' } });
    assert.equal(preflight.status, 204);
    assert.match(String(preflight.headers.get('access-control-allow-methods')), /POST/);
    assert.equal((await fetch(`${app.base}/api/feedback`, { method: 'OPTIONS', headers: { origin: 'https://evil.example' } })).status, 403);
  } finally {
    await app.close();
  }
});

test('health answers with db state, PRIM state and quota, no secrets', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start();
  try {
    /** @type {import('./helpers.js').Answer} */
    const health = await call(`${app.base}/healthz`);
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.prim, false);
    assert.deepEqual(health.body.quota, { used: 0, limit: 0, day: '2027-01-19' });
    assert.ok(!JSON.stringify(health.body).includes('test-secret'));
  } finally {
    await app.close();
  }
});

test('purge deletes feedback past its retention', async () => {
  /** @type {import('./helpers.js').Running} */
  const app = await start({ FEEDBACK_RETENTION_DAYS: '30' });
  try {
    await call(`${app.base}/api/feedback`, { body: { venueId: 'n7', issues: ['closed'] } });
    assert.deepEqual(app.store.purge(new Date('2027-02-10T00:00:00Z')), { feedback: 0, checks: 0 });
    assert.deepEqual(app.store.purge(new Date('2027-02-20T00:00:00Z')), { feedback: 1, checks: 0 });
    assert.equal(app.store.feedbackSummary('n7').total, 0);
  } finally {
    await app.close();
  }
});
