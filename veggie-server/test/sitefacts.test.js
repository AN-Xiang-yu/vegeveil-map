/**
 * Tests of the website check (src/sitefacts-job.js) and of GET /api/site-facts, against fake sites
 * (test/fake-sites.js) on a virtual clock; no real network. A fake reader stands in for the Python tool in most tests;
 * one test runs the real reader (veggie-map/tools/freshness/site_facts.py --extract) when python3 is there.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { createSiteFactsJob, slotOf, parseRobots, robotsAllows, noticeSoon, ROBOTS_TOKEN, PERIOD_MS } from '../src/sitefacts-job.js';
import { startFakeSites } from './fake-sites.js';
import { start, call } from './helpers.js';

/**
 * @typedef {import('../src/sitefacts-job.js').SiteFactsJob} SiteFactsJob
 * @typedef {import('../src/sitefacts-job.js').SiteFactsSettings} SiteFactsSettings
 * @typedef {import('../src/sitefacts-job.js').RunSummary} RunSummary
 * @typedef {{job: SiteFactsJob, clock: {ms: number}, lines: string[], reads: string[], settings: SiteFactsSettings,
 *   venues: Array<Record<string, unknown>>}} Setup
 */

/**
 * 02:10 in Paris on Tuesday 19 January 2027 (UTC+1), inside the default window that starts at 2:00.
 * @type {number}
 */
const NIGHT = Date.parse('2027-01-19T01:10:00Z');
/**
 * One day in milliseconds.
 * @type {number}
 */
const DAY = 86400000;

/**
 * Make a made-up venue with a website.
 * @param {string} id Its id.
 * @param {string} website Its website.
 * @returns {Record<string, unknown>} The venue.
 */
function venue(id, website) {
  return { id, name: `Test place ${id}`, website, kind: 'vegetarian', addr: '1 Rue de Test', postcode: '75011' };
}

/**
 * Make a page with links, as a fake site serves it.
 * @param {string} words Some words.
 * @param {string[]} [links] Hrefs.
 * @returns {string} The HTML.
 */
function page(words, links = []) {
  return `<!doctype html><html><head><title>${words}</title></head><body><p>${words}</p>${links.map((href) => `<a href="${href}">${href}</a>`).join('')}</body></html>`;
}

/**
 * A reader that does not need Python: a page's summary is its URL and, for a home page, its same-site links; an
 * entry lists how many pages were read.
 * @param {string[]} reads Where the addresses of the pages read are written.
 * @returns {() => import('../src/sitefacts-job.js').Extractor} A maker of readers.
 */
function fakeReader(reads) {
  return () => ({
    page: async (request) => {
      reads.push(String(request.url));
      /** @type {string} */
      const html = Buffer.from(String(request.body), 'base64').toString('utf8');
      /** @type {string[]} */
      const links = [...html.matchAll(/href="([^"]+)"/g)].map((match) => new URL(match[1], String(request.url)).toString());
      return { url: request.url, words: [], ...(request.home ? { extra: links.slice(0, 3) } : {}) };
    },
    venue: async (request) => {
      /** @type {Record<string, unknown> | null} */
      const site = /** @type {Record<string, unknown> | null} */ (request.site);
      if (!site) return { url: /** @type {Record<string, unknown>} */ (request.venue).website, kind: request.kind };
      return { url: site.url, d: site.d, http: site.http, robots: site.robots, kind: 'site', pages: Array.isArray(site.pages) ? site.pages.length : 0, ...(site.http === 404 ? { review: 'gone' } : {}) };
    },
    classify: async (url) => (/instagram/.test(url) ? 'social' : 'site'),
    close: () => undefined,
  });
}

/**
 * Make a job on a virtual clock (sleep moves it) against the fake sites.
 * @param {import('./fake-sites.js').FakeSites} fake The fake sites.
 * @param {Array<Record<string, unknown>>} venues The venue list.
 * @param {Record<string, string>} [env] Settings on top of the defaults.
 * @param {boolean} [realReader] Use the real Python reader.
 * @returns {Setup} The job and its parts.
 */
function setup(fake, venues, env = {}, realReader = false) {
  /** @type {string} */
  const folder = mkdtempSync(path.join(tmpdir(), 'sitefacts-'));
  /** @type {SiteFactsSettings} */
  const settings = { ...loadConfig(env).siteFacts, file: path.join(folder, 'facts.json'), stateFile: path.join(folder, 'state.json'), seedFile: '' };
  /** @type {{ms: number}} */
  const clock = { ms: NIGHT };
  /** @type {string[]} */
  const lines = [];
  /** @type {string[]} */
  const reads = [];
  /** @type {SiteFactsJob} */
  const job = createSiteFactsJob({
    settings,
    venues: () => /** @type {any} */ (venues),
    fetch: fake.fetch(clock),
    timers: { now: () => clock.ms, setTimeout: () => 0, clearTimeout: () => undefined },
    sleep: async (ms) => {
      clock.ms += ms;
    },
    log: (line) => lines.push(line),
    ...(realReader ? {} : { extractor: fakeReader(reads) }),
  });
  return { job, clock, lines, reads, settings, venues };
}

/**
 * Run the job once and give its counters.
 * @param {SiteFactsJob} job The job.
 * @returns {Promise<RunSummary>} The counters.
 */
async function run(job) {
  /** @type {RunSummary | string} */
  const result = await job.tick();
  assert.equal(typeof result, 'object', `expected a run, got ${String(result)}`);
  return /** @type {RunSummary} */ (result);
}

test('each venue gets a stable weekday and hour; the week is evenly loaded', () => {
  assert.deepEqual(slotOf('n123', 2, 4), slotOf('n123', 2, 4));
  /** @type {number[]} */
  const perDay = [0, 0, 0, 0, 0, 0, 0];
  for (let n = 0; n < 1400; n += 1) {
    /** @type {{weekday: number, hour: number}} */
    const slot = slotOf(`n${n}`, 2, 4);
    perDay[slot.weekday] += 1;
    assert.ok(slot.hour >= 2 && slot.hour < 6);
  }
  for (const count of perDay) assert.ok(count > 150 && count < 250, `uneven week: ${perDay.join(',')}`);
});

test('robots.txt: our group wins over *, longest rule wins, Crawl-delay read', () => {
  /** @type {{rules: import('../src/sitefacts-job.js').RobotsRule[], delayMs: number}} */
  const ours = parseRobots('User-agent: *\nDisallow: /\n\nUser-agent: VeggieMapPrototype\nDisallow: /private\nAllow: /private/hours\nCrawl-delay: 10\n', ROBOTS_TOKEN);
  assert.equal(ours.delayMs, 10000);
  assert.equal(robotsAllows(ours.rules, '/'), true);
  assert.equal(robotsAllows(ours.rules, '/private/menu'), false);
  assert.equal(robotsAllows(ours.rules, '/private/hours'), true);
  /** @type {{rules: import('../src/sitefacts-job.js').RobotsRule[], delayMs: number}} */
  const star = parseRobots('User-agent: *\nDisallow: /*.pdf$\nDisallow: /admin\n', ROBOTS_TOKEN);
  assert.equal(robotsAllows(star.rules, '/carte.pdf'), false);
  assert.equal(robotsAllows(star.rules, '/carte.pdf?x=1'), true);
  assert.equal(robotsAllows(star.rules, '/admin/x'), false);
  assert.equal(robotsAllows(parseRobots('', ROBOTS_TOKEN).rules, '/x'), true);
});

test('schedule: new venues at the start of the window, nothing outside it, a notice in the next 30 days every night', async () => {
  /** @type {import('./fake-sites.js').FakeSites} */
  const fake = await startFakeSites();
  try {
    fake.route('a.test', '/', { body: page('A') });
    /** @type {Setup} */
    const s = setup(fake, [venue('n1', 'http://a.test/')]);
    assert.deepEqual(s.job.due(Date.parse('2027-01-18T20:00:00Z')), [], 'no check at 21:00');
    assert.deepEqual(s.job.due(NIGHT), ['n1']);
    await run(s.job);
    assert.deepEqual(s.job.due(NIGHT + 60000), [], 'checked tonight');
    assert.deepEqual(s.job.due(NIGHT + DAY), [], 'not due the next night');
    assert.deepEqual(s.job.due(NIGHT + 9 * DAY), ['n1'], 'due again within 8 days whatever the slot');
    assert.equal(noticeSoon({ notices: [{ type: 'closed', from: '2027-02-10', to: '2027-02-12' }] }, '2027-01-19'), true);
    assert.equal(noticeSoon({ notices: [{ type: 'closed', from: '2027-03-10', to: '2027-03-12' }] }, '2027-01-19'), false);
    assert.equal(noticeSoon({ notices: [{ type: 'closed', from: '2027-01-02', to: '2027-01-10' }] }, '2027-01-19'), false);
  } finally {
    await fake.close();
  }
});

test('an unchanged page is not read again: 304 on If-None-Match, or the same hash', async () => {
  /** @type {import('./fake-sites.js').FakeSites} */
  const fake = await startFakeSites();
  try {
    fake.route('a.test', '/', { body: page('Accueil', ['/horaires']), etag: true });
    fake.route('a.test', '/horaires', { body: page('Horaires') });
    /** @type {Setup} */
    const s = setup(fake, [venue('n1', 'http://a.test/')]);
    /** @type {RunSummary} */
    const first = await run(s.job);
    assert.equal(first.changed, 2);
    assert.deepEqual(s.reads, ['http://a.test/', 'http://a.test/horaires']);
    s.clock.ms += 9 * DAY;
    /** @type {RunSummary} */
    const second = await run(s.job);
    assert.equal(second.notModified, 1, 'home page answered 304');
    assert.equal(second.sameHash, 1, 'hours page has the same hash');
    assert.equal(second.changed, 0);
    assert.equal(second.factsChanged, 0);
    assert.equal(s.reads.length, 2, 'nothing read again');
    /** @type {import('./fake-sites.js').Seen | undefined} */
    const conditional = fake.calls.filter((item) => item.path === '/').at(-1);
    assert.match(String(conditional && conditional.headers['if-none-match']), /^"[0-9a-f]{16}"$/);
    assert.match(String(conditional && conditional.headers['user-agent']), /^VeggieMapPrototype\/0\.1 \(\+https?:\/\//);
    assert.match(s.lines.at(-1) || '', /run done: 1 venues, visited 2, 304 1, same hash 1, changed 0, failed 0, facts changed 0/);
    /** @type {import('../src/sitefacts-job.js').CrawlState} */
    const state = s.job.state();
    assert.ok(!JSON.stringify(state).includes('Horaires</p>'), 'no page text in the state');
  } finally {
    await fake.close();
  }
});

test('a 429 with Retry-After waits as asked; three 503 in a row give up for this run', async () => {
  /** @type {import('./fake-sites.js').FakeSites} */
  const fake = await startFakeSites();
  try {
    fake.route('a.test', '/', [{ status: 429, body: '', headers: { 'retry-after': '30' } }, { body: page('A') }]);
    fake.route('b.test', '/', { status: 503, body: 'busy' });
    /** @type {Setup} */
    const s = setup(fake, [venue('n1', 'http://a.test/'), venue('n2', 'http://b.test/')], { SITEFACTS_CONCURRENCY: '1' });
    /** @type {RunSummary} */
    const summary = await run(s.job);
    /** @type {number[]} */
    const times = fake.calls.filter((item) => item.host === 'a.test' && item.path === '/').map((item) => item.at);
    assert.equal(times.length, 2);
    assert.ok(times[1] - times[0] >= 30000, `waited ${times[1] - times[0]} ms`);
    /** @type {number[]} */
    const busy = fake.calls.filter((item) => item.host === 'b.test' && item.path === '/').map((item) => item.at);
    assert.equal(busy.length, 3, 'at most 3 tries');
    assert.ok(busy[1] - busy[0] >= 5000 && busy[2] - busy[1] >= 5000, 'backoff and the host gap between tries');
    assert.equal(summary.failed, 1);
  } finally {
    await fake.close();
  }
});

test('robots.txt: a disallowed site gets no page request; Crawl-delay spaces the requests', async () => {
  /** @type {import('./fake-sites.js').FakeSites} */
  const fake = await startFakeSites();
  try {
    fake.route('a.test', '/robots.txt', { body: 'User-agent: VeggieMapPrototype\nDisallow: /\n', headers: { 'content-type': 'text/plain' } });
    fake.route('a.test', '/', { body: page('A') });
    fake.route('b.test', '/robots.txt', { body: 'User-agent: *\nCrawl-delay: 12\nDisallow: /prive\n', headers: { 'content-type': 'text/plain' } });
    fake.route('b.test', '/', { body: page('B', ['/carte', '/prive', '/contact']) });
    fake.route('b.test', '/carte', { body: page('Carte') });
    fake.route('b.test', '/contact', { body: page('Contact') });
    /** @type {Setup} */
    const s = setup(fake, [venue('n1', 'http://a.test/'), venue('n2', 'http://b.test/')]);
    await run(s.job);
    assert.deepEqual(fake.calls.filter((item) => item.host === 'a.test').map((item) => item.path), ['/robots.txt']);
    /** @type {import('./fake-sites.js').Seen[]} */
    const b = fake.calls.filter((item) => item.host === 'b.test');
    assert.deepEqual(b.map((item) => item.path), ['/robots.txt', '/', '/carte', '/contact']);
    for (let index = 1; index < b.length; index += 1) assert.ok(b[index].at - b[index - 1].at >= 12000, `gap ${b[index].at - b[index - 1].at} ms`);
  } finally {
    await fake.close();
  }
});

test('failures are counted: after 4 failed passes the site is unreachable and checked monthly; a 404 home page is flagged', async () => {
  /** @type {import('./fake-sites.js').FakeSites} */
  const fake = await startFakeSites();
  try {
    fake.route('a.test', '/', { status: 503, body: '' });
    fake.route('g.test', '/', { status: 404, body: 'gone' });
    /** @type {Setup} */
    const s = setup(fake, [venue('n1', 'http://a.test/'), venue('n9', 'http://g.test/')], { SITEFACTS_TRIES: '1' });
    for (let pass = 0; pass < 4; pass += 1) {
      assert.ok(s.job.due(s.clock.ms).includes('n1'), `due on pass ${pass + 1}`);
      await run(s.job);
      s.clock.ms += 9 * DAY;
    }
    assert.equal(s.job.state().venues.n1.fails, 4);
    assert.equal(s.job.state().venues.n1.unreachable, true);
    assert.equal(s.job.served()?.list.venues.n1.unreachable, true);
    assert.equal(s.job.served()?.list.venues.n9.review, 'gone');
    /** @type {number} */
    const last = s.job.state().venues.n1.last;
    assert.ok(!s.job.due(last + 9 * DAY).includes('n1'), 'not weekly any more');
    assert.ok(s.job.due(last + PERIOD_MS.monthCatchUp + 3600000).includes('n1'), 'monthly');
    fake.route('a.test', '/', { body: page('back') });
    s.clock.ms = last + PERIOD_MS.monthCatchUp + 3600000;
    await run(s.job);
    assert.equal(s.job.state().venues.n1.unreachable, false);
    assert.equal(s.job.served()?.list.venues.n1.unreachable, undefined);
  } finally {
    await fake.close();
  }
});

test('the nightly budget stops the run; the rest stays due; the kill switch stops everything', async () => {
  /** @type {import('./fake-sites.js').FakeSites} */
  const fake = await startFakeSites();
  try {
    /** @type {Array<Record<string, unknown>>} */
    const venues = [];
    for (let n = 1; n <= 6; n += 1) {
      fake.route(`s${n}.test`, '/', { body: page(`S${n}`) });
      venues.push(venue(`n${n}`, `http://s${n}.test/`));
    }
    /** @type {Setup} */
    const s = setup(fake, venues, { SITEFACTS_MAX_REQUESTS: '5', SITEFACTS_CONCURRENCY: '1' });
    /** @type {RunSummary} */
    const summary = await run(s.job);
    assert.equal(summary.budgetStop, true);
    assert.ok(fake.calls.length <= 5, `${fake.calls.length} requests`);
    assert.equal(s.job.due(s.clock.ms).length, 4, 'two checked (robots + home each), four left');
    assert.equal(await s.job.tick(), 'budget');
    /** @type {Setup} */
    const off = setup(fake, venues, { SITEFACTS_ENABLED: '0' });
    /** @type {number} */
    const before = fake.calls.length;
    assert.equal(await off.job.tick(), 'off');
    assert.equal(fake.calls.length, before);
  } finally {
    await fake.close();
  }
});

test('social links are not fetched; GET /api/site-facts sends the facts with an ETag and 304', async () => {
  /** @type {import('./fake-sites.js').FakeSites} */
  const fake = await startFakeSites();
  try {
    /** @type {Setup} */
    const s = setup(fake, [venue('n1', 'https://www.instagram.com/test')]);
    await run(s.job);
    assert.equal(fake.calls.length, 0);
    /** @type {import('./helpers.js').Running} */
    const app = await start({}, undefined, undefined, s.job);
    try {
      /** @type {import('./helpers.js').Answer} */
      const first = await call(`${app.base}/api/site-facts`);
      assert.equal(first.status, 200);
      assert.equal(first.body.venues.n1.kind, 'social');
      /** @type {string} */
      const etag = String(first.headers.get('etag'));
      /** @type {import('./helpers.js').Answer} */
      const again = await call(`${app.base}/api/site-facts`, { headers: { 'if-none-match': etag } });
      assert.equal(again.status, 304);
    } finally {
      await app.close();
    }
  } finally {
    await fake.close();
  }
});

/**
 * True when python3 can run the reader.
 * @type {boolean}
 */
const HAS_PYTHON = spawnSync('python3', ['--version']).status === 0;

test('end to end with the real reader: notices, text hours and the phone come from the pages, no page text kept', { skip: !HAS_PYTHON && 'python3 not found' }, async () => {
  /** @type {import('./fake-sites.js').FakeSites} */
  const fake = await startFakeSites();
  try {
    fake.route('p.test', '/', {
      etag: true,
      body: '<!doctype html><html><head><title>Le Potager des Tests</title><meta charset="utf-8"></head><body>'
        + '<p>Fermeture exceptionnelle du 1er au 3 février.</p><h2>Horaires</h2><p>Du mardi au samedi de 12h à 14h30 et de 19h à 22h30</p>'
        + '<p>Tél. : 01 43 55 26 18</p><a href="/contact">Contact</a></body></html>',
    });
    fake.route('p.test', '/contact', { body: '<html><body><p>Écrire à quelqu-un@p.test</p></body></html>' });
    /** @type {Array<Record<string, unknown>>} */
    const venues = [{ ...venue('n1', 'http://p.test/'), name: 'Le Potager des Tests' }];
    /** @type {Setup} */
    const s = setup(fake, venues, {}, true);
    /** @type {RunSummary} */
    const summary = await run(s.job);
    assert.equal(summary.failed, 0);
    /** @type {Record<string, unknown>} */
    const entry = /** @type {Record<string, unknown>} */ (s.job.served()?.list.venues.n1);
    assert.equal(entry.hours, 'Tu-Sa 12:00-14:30,19:00-22:30');
    assert.equal(entry.hoursFrom, 'text');
    assert.equal(entry.phone, '+33 1 43 55 26 18');
    assert.deepEqual(/** @type {Array<Record<string, unknown>>} */ (entry.notices).map((item) => [item.type, item.from, item.to]), [['closed', '2027-02-01', '2027-02-03']]);
    assert.equal(entry.pages, 2);
    /** @type {string} */
    const stored = JSON.stringify(s.job.state()) + JSON.stringify(entry);
    assert.ok(!stored.includes('@p.test') && !stored.includes('Fermeture exceptionnelle'), 'no e-mail and no page text stored');
    s.clock.ms += 9 * DAY;
    venues[0].phone = '+33 1 40 00 00 01';
    /** @type {RunSummary} */
    const second = await run(s.job);
    assert.equal(second.notModified, 1);
    assert.equal((/** @type {Record<string, unknown>} */ (s.job.served()?.list.venues.n1)).phoneAgree, false, 'a change in our data rebuilds the entry without reading the pages again');
  } finally {
    await fake.close();
  }
});

test('the bundled file is served until the first run', () => {
  /** @type {string} */
  const folder = mkdtempSync(path.join(tmpdir(), 'sitefacts-seed-'));
  /** @type {string} */
  const seedFile = path.join(folder, 'seed.json');
  writeFileSync(seedFile, JSON.stringify({ meta: { built: '2026-12-31' }, venues: { n5: { url: 'https://x.test/', d: '2026-12-31', kind: 'site' } } }));
  /** @type {SiteFactsJob} */
  const job = createSiteFactsJob({ settings: { ...loadConfig({}).siteFacts, file: path.join(folder, 'none.json'), stateFile: '', seedFile }, venues: () => [], log: () => undefined });
  assert.equal(job.served()?.list.venues.n5.kind, 'site');
});
