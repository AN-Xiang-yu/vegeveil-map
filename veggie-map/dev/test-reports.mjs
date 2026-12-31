/**
 * Checks of the user reports and the owners' corrections in the app: the display thresholds of js/reports.js (and
 * that a forged or stale answer of the server cannot show more), the one-day life of "closed today" on this device,
 * the offline fallback (no server: the report stays on this device, no request is made, no number of other people
 * is shown; a server that does not answer: kept on this device, silently), the corrections of js/overrides.js
 * applied to the venue data with the label 店家提供, and the markup of the report block and the owner's form.
 * Run from the project folder: node dev/test-reports.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** @type {string} */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** @type {Map<string, string>} */
const storage = new Map();
/**
 * The address the stand-in <meta name="veggie-api"> gives; '' means the tag is empty (the static build).
 * @type {{api: string}}
 */
const page = { api: '' };
/**
 * The requests the stand-in fetch saw, by address.
 * @type {string[]}
 */
const asked = [];
/**
 * What the stand-in fetch answers for an address of the server; a file of the app is read from the disk.
 * @type {(url: string, init?: RequestInit) => Promise<Response>}
 */
let server = async () => /** @type {Response} */ (/** @type {unknown} */ ({ ok: false, status: 404, json: async () => ({}) }));

/**
 * Answer a fetch like the site: the app's files from the disk, the server's addresses from `server`.
 * @param {string} url A path relative to the app folder, or an address of the server.
 * @param {RequestInit} [init] The request.
 * @returns {Promise<Response>} The response.
 */
async function fakeFetch(url, init) {
  asked.push(String(url));
  if (String(url).startsWith('http')) return server(String(url), init);
  /** @type {unknown} */
  let value = null;
  /** @type {boolean} */
  let ok = true;
  try {
    value = JSON.parse(readFileSync(path.join(ROOT, String(url)), 'utf8'));
  } catch (error) {
    ok = false;
  }
  return /** @type {Response} */ (/** @type {unknown} */ ({ ok, status: ok ? 200 : 404, json: () => Promise.resolve(value) }));
}

/**
 * Make a JSON response.
 * @param {number} status The status.
 * @param {unknown} body The body.
 * @returns {Response} The response.
 */
function answer(status, body) {
  return /** @type {Response} */ (/** @type {unknown} */ ({ ok: status >= 200 && status < 300, status, json: async () => body }));
}

globalThis.window = /** @type {any} */ ({ location: { search: '?lang=zh', href: 'http://localhost/?lang=zh' } });
globalThis.document = /** @type {any} */ ({
  /**
   * Find the meta tag of the server, as the page would give it.
   * @param {string} selector The selector.
   * @returns {{getAttribute: (name: string) => string} | null} The tag.
   */
  querySelector(selector) {
    return selector === 'meta[name="veggie-api"]' ? { getAttribute: () => page.api } : null;
  },
});
globalThis.localStorage = /** @type {any} */ ({
  /**
   * Read a value from the stand-in storage.
   * @param {string} key The storage key.
   * @returns {string | null} The value, or null.
   */
  getItem(key) {
    return storage.has(key) ? /** @type {string} */ (storage.get(key)) : null;
  },
  /**
   * Keep a value in the stand-in storage.
   * @param {string} key The storage key.
   * @param {string} value The value.
   * @returns {void}
   */
  setItem(key, value) {
    storage.set(key, value);
  },
  /**
   * Remove a value from the stand-in storage.
   * @param {string} key The storage key.
   * @returns {void}
   */
  removeItem(key) {
    storage.delete(key);
  },
});
globalThis.fetch = /** @type {any} */ (fakeFetch);

/** @type {typeof import('../js/store.js')} */
const store = await import('../js/store.js');
/** @type {typeof import('../js/reports.js')} */
const reports = await import('../js/reports.js');
/** @type {typeof import('../js/overrides.js')} */
const overrides = await import('../js/overrides.js');
/** @type {typeof import('../js/ui/report-view.js')} */
const view = await import('../js/ui/report-view.js');
/** @type {typeof import('../js/ui/owner-view.js')} */
const ownerView = await import('../js/ui/owner-view.js');
/** @type {typeof import('../js/ui/venue-real.js')} */
const venuePage = await import('../js/ui/venue-real.js');
/** @type {{passed: number, failed: string[]}} */
const tally = { passed: 0, failed: [] };

/**
 * Record one check.
 * @param {string} name What is being checked.
 * @param {unknown} actual The value the code produced.
 * @param {unknown} expected The value it should produce.
 * @returns {void}
 */
function check(name, actual, expected) {
  /** @type {string} */
  const a = JSON.stringify(actual);
  /** @type {string} */
  const e = JSON.stringify(expected);
  if (a === e) tally.passed += 1;
  else tally.failed.push(`${name}: got ${a}, expected ${e}`);
}

/**
 * Give the texts of the lines of a venue.
 * @param {import('../js/reports.js').PublicSummary | null} summary The server's summary.
 * @param {Partial<Record<import('../js/reports.js').ReportKind, import('../js/reports.js').MyReport>>} mine The
 *   device's reports.
 * @param {boolean} connected Whether there is a server.
 * @returns {string[]} The texts, each with its tone.
 */
function lines(summary, mine, connected) {
  return reports.reportLines(summary, mine, connected).map((line) => `${line.tone}: ${line.text}`);
}

/** @type {Date} */
const noon = new Date('2027-01-19T13:20:00Z'); /* 14:20 in Paris */
/** @type {import('../js/reports.js').PublicSummary} */
const empty = { venue: 'n1', day: '2027-01-19', today: null, gone: false, info: false, veg: null };

// ---- the Paris day and clock ----
check('the Paris day turns at Paris midnight', [reports.parisDayOf(new Date('2027-01-19T22:59:00Z')), reports.parisDayOf(new Date('2027-01-19T23:01:00Z'))], ['2027-01-19', '2027-01-20']);
check('the Paris clock of a report', [reports.parisClock('2027-01-19T13:20:00Z'), reports.parisClock('2027-07-19T13:20:00Z'), reports.parisClock('soon')], ['14:20', '15:20', '']);

// ---- the display thresholds ----
check('one report of closed today shows with its time', lines({ ...empty, today: { n: 1, last: '2027-01-19T13:20:00Z' } }, {}, true), ['warn: 有人报告今天没开（14:20）']);
check('two devices give the stronger words', lines({ ...empty, today: { n: 2, last: '2027-01-19T13:20:00Z' } }, {}, true), ['warn: 2 人分别报告今天没开（最近 14:20），去之前最好先打个电话']);
check('closed for good, may be wrong and the veg counts', lines({ ...empty, gone: true, info: true, veg: { yes: 3, no: 1 } }, {}, true), ['warn: 多人报告已永久关门，待核实', 'info: 有人报告信息可能有误', 'info: 3 人说能吃素 · 1 人说不能吃素']);
check('a veg count of zero is left out', lines({ ...empty, veg: { yes: 2, no: 0 } }, {}, true), ['info: 2 人说能吃素']);
check('an empty summary gives no line', lines(empty, {}, true), []);
check('the device\u2019s own reports that no public line covers, in one muted line', lines({ ...empty, today: { n: 1, last: '2027-01-19T13:20:00Z' } }, { closed_today: { at: '2027-01-19T13:20:00Z', sent: true }, phone_wrong: { at: '2027-01-19T13:00:00Z', sent: true } }, true), ['warn: 有人报告今天没开（14:20）', 'mine: 你报告了：电话不对']);
check('without a server only the device\u2019s own reports show, never a number of other people', lines({ ...empty, today: { n: 5, last: '2027-01-19T13:20:00Z' }, gone: true, veg: { yes: 9, no: 0 } }, { closed_today: { at: '2027-01-19T13:20:00Z', sent: false }, veg_yes: { at: '2027-01-19T13:00:00Z', sent: false } }, false), ['mine: 你报告了：今天没开（14:20）、能吃素']);

// ---- a summary from the server is read again with the thresholds ----
check('a summary of the right shape is kept', reports.cleanSummary({ venue: 'n1', day: '2027-01-19', today: { n: 2, last: '2027-01-19T12:00:00Z' }, gone: true, info: false, veg: { yes: 1, no: 1 } }, 'n1', noon), { venue: 'n1', day: '2027-01-19', today: { n: 2, last: '2027-01-19T12:00:00Z' }, gone: true, info: false, veg: { yes: 1, no: 1 } });
check('a veg count under the threshold is dropped, whatever the server says', reports.cleanSummary({ venue: 'n1', day: '2027-01-19', veg: { yes: 1, no: 0 } }, 'n1', noon).veg, null);
check('closed today of another day is dropped (a summary kept past midnight)', [reports.cleanSummary({ venue: 'n1', day: '2027-01-18', today: { n: 3, last: '2027-01-18T12:00:00Z' } }, 'n1', noon).today, reports.cleanSummary({ venue: 'n1', day: '2027-01-19', today: { n: 3, last: '2027-01-18T12:00:00Z' } }, 'n1', noon).today], [null, null]);
check('forged counts and other venues give nothing', [reports.cleanSummary({ venue: 'n1', day: '2027-01-19', today: { n: -2, last: '2027-01-19T12:00:00Z' }, gone: 'yes', veg: { yes: 1.5, no: 4 } }, 'n1', noon), reports.cleanSummary({ venue: 'n2', day: '2027-01-19' }, 'n1', noon), reports.cleanSummary(null, 'n1', noon)], [{ venue: 'n1', day: '2027-01-19', today: null, gone: false, info: false, veg: { yes: 0, no: 4 } }, null, null]);
check('the compact list of all venues', [...reports.cleanCompact({ day: '2027-01-19', venues: { n1: { today: [1, '2027-01-19T12:00:00Z'] }, n2: { veg: [1, 0] }, w3: { gone: 1, info: 1 }, n4: 'x' } }, noon).entries()], [['n1', { venue: 'n1', day: '2027-01-19', today: { n: 1, last: '2027-01-19T12:00:00Z' }, gone: false, info: false, veg: null }], ['w3', { venue: 'w3', day: '2027-01-19', today: null, gone: true, info: true, veg: null }]]);
check('the thresholds are those of the server', reports.REPORT_RULES, { todayStrong: 2, goneNeeded: 3, goneDays: 30, infoNeeded: 2, vegNeeded: 2, windowDays: 90 });

// ---- this device's own reports ----
/** @type {import('../js/reports.js').MyReports} */
let mine = reports.recordMine({}, 'n1', 'closed_today', '2027-01-19T22:30:00Z', false);
check('closed today on this device lasts for the rest of its Paris day', [Boolean(reports.mineFor(mine, 'n1', new Date('2027-01-19T22:59:00Z')).closed_today), Boolean(reports.mineFor(mine, 'n1', new Date('2027-01-19T23:01:00Z')).closed_today)], [true, false]);
mine = reports.recordMine(mine, 'n1', 'veg_yes', '2027-01-19T22:31:00Z', false);
mine = reports.recordMine(mine, 'n1', 'veg_no', '2027-01-19T22:32:00Z', false);
check('a veg answer replaces the other one', Object.keys(mine.n1).sort(), ['closed_today', 'veg_no']);
check('saved reports keep only real ids, known kinds and times inside 90 days', reports.cleanMine({ n1: { closed_forever: { at: '2027-01-01T00:00:00Z', sent: true }, open: { at: '2027-01-01T00:00:00Z' } }, n2: { veg_yes: { at: '2026-09-01T00:00:00Z' } }, x3: { veg_yes: { at: '2027-01-01T00:00:00Z' } } }, noon), { n1: { closed_forever: { at: '2027-01-01T00:00:00Z', sent: true } } });

// ---- the offline fallback: no server ----
asked.length = 0;
page.api = '';
/** @type {import('../js/reports.js').SendResult} */
let sent = await reports.sendReport('n1', 'closed_today', '', undefined, noon);
check('without a server a report makes no request and stays on this device', [sent, asked.length, reports.mineFor(reports.readSaved(noon).venues, 'n1', noon).closed_today, reports.readSaved(noon).device], [{ ok: false, status: -1, summary: null }, 0, { at: noon.toISOString(), sent: false }, '']);
check('without a server no summary is loaded and nothing is asked', [await reports.loadSummaries(undefined, noon), await reports.fetchSummary('n1', undefined, noon), asked.length], [0, null, 0]);

// ---- a server that answers, refuses or does not answer ----
page.api = 'https://api.example';
storage.delete(store.REPORTS_KEY);
/** @type {Array<{url: string, body: Record<string, unknown>}>} */
const posted = [];
server = async (url, init) => {
  if (url.endsWith('/api/reports') && init && init.method === 'POST') {
    posted.push({ url, body: JSON.parse(String(init.body)) });
    return answer(201, { ok: true, summary: { venue: 'n1', day: '2027-01-19', today: { n: 1, last: noon.toISOString() }, gone: false, info: false, veg: null } });
  }
  return answer(404, {});
};
sent = await reports.sendReport('n1', 'hours_wrong', `  ${'x'.repeat(100)}  `, undefined, noon);
check('with a server a report is sent anonymously with a random device id, the words cut', [sent.ok, posted[0].url, Object.keys(posted[0].body).sort(), /^[0-9a-f]{32}$/.test(String(posted[0].body.device)), String(posted[0].body.note).length], [true, 'https://api.example/api/reports', ['device', 'kind', 'note', 'venueId'], true, 80]);
check('the server\u2019s summary is kept, and the device keeps its id for the next report', [reports.summaryOf('n1') && reports.summaryOf('n1').today, reports.readSaved(noon).device === posted[0].body.device, reports.readSaved(noon).venues.n1.hours_wrong.sent], [{ n: 1, last: noon.toISOString() }, true, true]);
await reports.sendReport('n1', 'veg_yes', 'words', undefined, noon);
check('words are only sent with hours wrong', 'note' in posted[1].body, false);
server = async () => answer(429, { error: 'rate_limited' });
sent = await reports.sendReport('n2', 'closed_forever', '', undefined, noon);
check('a refused report is not kept as reported', [sent.status, reports.readSaved(noon).venues.n2], [429, undefined]);
server = async () => {
  throw new TypeError('network down');
};
sent = await reports.sendReport('n3', 'phone_wrong', '', undefined, noon);
check('an unreachable server: the report stays on this device, not marked as sent', [sent.status, reports.readSaved(noon).venues.n3.phone_wrong.sent], [0, false]);
check('an unreachable server gives no summaries, silently', [await reports.loadSummaries(undefined, noon), await reports.fetchSummary('n9', undefined, noon)], [1, null]);
server = async (url, init) => new Promise((resolve, reject) => {
  if (init && init.signal) init.signal.addEventListener('abort', () => reject(new Error('aborted')));
});
/** @type {number} */
const started = Date.now();
check('a slow server: the summaries give up after the timeout', [await reports.loadSummaries(undefined, noon), Date.now() - started >= reports.SUMMARY_TIMEOUT_MS - 50, Date.now() - started < reports.SUMMARY_TIMEOUT_MS + 1500], [1, true, true]);
server = async (url) => (url.endsWith('/api/reports/summary') ? answer(200, { day: reports.parisDayOf(new Date()), venues: { n5: { veg: [2, 1] } } }) : answer(404, {}));
check('the compact list replaces the summaries', [await reports.loadSummaries(), reports.summaryOf('n5') && reports.summaryOf('n5').veg, reports.summaryOf('n1')], [1, { yes: 2, no: 1 }, null]);

// ---- the owners' corrections ----
check('a correction keeps only usable fields', overrides.cleanOverrides({ venues: {
  n1: { at: '2027-01-20', hours: 'Mo off; Tu 12:00-14:30,19:00-22:30; We 12:00-14:30; Th 12:00-14:30; Fr 12:00-23:00; Sa 12:00-23:00; Su off', phone: '+33 1 23 45 67 89', website: 'javascript:alert(1)', offer: { level: 'vegan', dishes: ['Bowl', '', 3] }, closures: [{ from: '2027-08-01', to: '2027-08-20' }, { from: '2027-09-02', to: '2027-09-01' }] },
  n2: { at: 'soon', phone: '0123456789' },
  n3: { at: '2027-01-20' },
  v4: { at: '2027-01-20', phone: '0123456789' },
} }).size, 1);
/** @type {import('../js/overrides.js').OwnerFacts} */
const facts = /** @type {import('../js/overrides.js').OwnerFacts} */ (overrides.cleanOwnerFacts({ at: '2027-01-20', hours: 'Mo off; Tu 12:00-14:30,19:00-22:30; We 12:00-14:30; Th 12:00-14:30; Fr 12:00-23:00; Sa 12:00-23:00; Su off', phone: '+33 1 23 45 67 89', offer: { level: 'vegan', dishes: ['Bowl'] }, closures: [{ from: '2027-01-19', to: '2027-01-21' }] }));
check('an unreadable hours text is not applied', overrides.cleanOwnerFacts({ at: '2027-01-20', hours: 'sometimes', phone: '0123456789' }).hours, '');

// the store applies the corrections only with a server, at load time
page.api = '';
asked.length = 0;
await store.loadData();
check('without a server the corrections are never asked for', asked.filter((url) => url.includes('/api/overrides')).length, 0);
/** @type {import('../js/store.js').Venue} */
const before = /** @type {import('../js/store.js').Venue} */ (store.data.venues.find((venue) => venue.kind === 'options' && venue.parsed && venue.parsed.ok));
/** @type {string} */
const target = before.id;
page.api = 'https://api.example';
server = async (url) => {
  if (url.endsWith('/api/overrides')) return answer(200, { updatedAt: '2027-01-20T09:00:00Z', venues: { [target]: { at: '2027-01-20', ref: 1, hours: 'Mo off; Tu 12:00-14:30,19:00-22:30; We 12:00-14:30; Th 12:00-14:30; Fr 12:00-23:00; Sa 12:00-23:00; Su off', phone: '+33 1 23 45 67 89', offer: { level: 'vegan', dishes: ['Bowl'] }, closures: [{ from: '2027-01-19', to: '2027-01-21' }] } } });
  return answer(404, {});
};
await store.loadData();
/** @type {import('../js/store.js').Venue} */
const after = /** @type {import('../js/store.js').Venue} */ (store.venueOf(target));
check('with a server an approved correction is applied: hours, phone, kind and diet tags', [after.owner && after.owner.at, after.osm && after.osm.phone, after.kind, after.osm && after.osm.vegan, after.parsed && after.parsed.ok, after.parsed && after.parsed.ok && after.parsed.week[0].length, after.parsed && after.parsed.ok && after.parsed.week[1]], ['2027-01-20', '+33 1 23 45 67 89', 'vegan', 'only', true, 0, [[720, 870], [1140, 1350]]]);
check('a closure of the owner covers its days', [Boolean(overrides.closureOn(after, '2027-01-20')), Boolean(overrides.closureOn(after, '2027-01-22')), overrides.closuresAhead(after, '2027-01-22').length], [true, false, 0]);
/** @type {string} */
const correctedPage = String(venuePage.realPageMarkup(after, true));
check('the page labels the correction 店家提供 with its date and what it changed', ['店家提供 · 2027-01-20', '店家更正了：营业时间、电话', '全部纯素 · Bowl', 'data-part="owner-facts"'].map((text) => correctedPage.includes(text)), [true, true, true, true]);
server = async () => {
  throw new TypeError('network down');
};
await store.loadData();
check('a server that does not answer: the bundled data, silently, no correction', [store.venueOf(target) && store.venueOf(target).owner, store.data.venues.length > 1000], [undefined, true]);
check('the owner editor shows each day of the current hours', [ownerView.dayOf(after, 0), ownerView.dayOf(after, 1), ownerView.dayOf(/** @type {any} */ ({ parsed: { ok: false } }), 1)], [{ text: '', off: true }, { text: '12:00-14:30, 19:00-22:30', off: false }, { text: '', off: false }]);
check('the owner form: role, consent, the hours editor and a disabled send button without a server', (() => {
  page.api = '';
  /** @type {string} */
  const form = String(ownerView.ownerFormMarkup(after));
  return ['name="role"', 'name="consent"', 'name="day-su"', 'name="from-1"', 'name="email"', '90 天', 'data-owner="send" disabled', '这个版本没有连接服务器'].map((text) => form.includes(text));
})(), [true, true, true, true, true, true, true, true]);
check('an override never names a person', JSON.stringify(facts).includes('@'), false);

// ---- the report block of the page ----
page.api = '';
storage.delete(store.REPORTS_KEY);
/** @type {import('../js/store.js').Venue} */
const plain = /** @type {import('../js/store.js').Venue} */ (store.data.venues.find((venue) => venue.id !== target));
/** @type {string} */
let block = String(view.reportsMarkup(plain));
check('the block: one row of three chips and 更多, nothing pressed, the line for this phone', [(block.match(/data-report="/g) || []).length, block.includes('aria-pressed="true"'), block.includes('只存在这台手机上'), block.includes('report-lines')], [4, false, true, false]);
await reports.sendReport(plain.id, 'closed_today', '');
block = String(view.reportsMarkup(plain));
check('after a local report the chip is pressed and the line names it, with no count', [block.includes('aria-pressed="true" data-report="closed_today"'), block.includes('你报告了：今天没开（'), /\d+ 人/.test(block)], [true, true, false]);
check('the sheet behind 更多 has closed for good, phone wrong, the hours form and 给我们提意见', ['data-report="closed_forever"', 'data-report="phone_wrong"', 'data-report-form="hours"', 'data-report="feedback"', 'maxlength="80"'].map((text) => String(view.moreMarkup(plain)).includes(text)), [true, true, true, true, true]);
page.api = 'https://api.example';
check('with a server the block says reports are sent anonymously', String(view.reportsMarkup(plain)).includes('匿名发送'), true);

if (tally.failed.length) for (const line of tally.failed) console.log(`  FAILED ${line}`);
console.log(`${tally.passed} passed, ${tally.failed.length} failed`);
process.exit(tally.failed.length ? 1 : 0);
