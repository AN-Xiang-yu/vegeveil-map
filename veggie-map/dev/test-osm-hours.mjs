/**
 * Checks of js/osm-hours.js (the reader of OpenStreetMap opening_hours), plus a count of how many opening_hours values
 * in data/osm-venues.json it can read.
 * Run from the project folder: node dev/test-osm-hours.mjs
 */
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { parseHours, hoursAt, weekLines, clockOf } from '../js/osm-hours.js';

/** @type {string} */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** @type {number} */
let passed = 0;

/**
 * Run one named check and count it.
 * @param {string} name What is checked.
 * @param {() => void} body The check; throws on failure.
 * @returns {void}
 */
function check(name, body) {
  body();
  passed += 1;
  console.log(`ok  ${name}`);
}

/**
 * Parse a value that must be readable.
 * @param {string} text The opening_hours value.
 * @returns {{ok: true, always: boolean, week: Array<Array<[number, number]>>}} The parsed schedule.
 */
function readable(text) {
  /** @type {import('../js/osm-hours.js').Hours} */
  const hours = parseHours(text);
  assert.equal(hours.ok, true, `should read: ${text}`);
  return /** @type {{ok: true, always: boolean, week: Array<Array<[number, number]>>}} */ (hours);
}

check('two services on weekdays', () => {
  /** @type {{ok: true, always: boolean, week: Array<Array<[number, number]>>}} */
  const hours = readable('Mo-Fr 12:00-14:30,19:00-22:30');
  assert.deepEqual(hours.week[0], [[720, 870], [1140, 1350]]);
  assert.deepEqual(hours.week[4], [[720, 870], [1140, 1350]]);
  assert.deepEqual(hours.week[5], []);
  assert.deepEqual(hours.week[6], []);
});

check('rules separated by ; and a later rule replaces its days', () => {
  /** @type {{ok: true, always: boolean, week: Array<Array<[number, number]>>}} */
  const hours = readable('Mo-Su 10:00-22:00; We off; Sa,Su 11:00-23:00');
  assert.deepEqual(hours.week[0], [[600, 1320]]);
  assert.deepEqual(hours.week[2], []);
  assert.deepEqual(hours.week[5], [[660, 1380]]);
});

check('additional rule after a comma, spaces after commas', () => {
  /** @type {{ok: true, always: boolean, week: Array<Array<[number, number]>>}} */
  const hours = readable('Mo-Fr 10:00-14:00, 18:00-22:00, Sa 10:00-18:00');
  assert.deepEqual(hours.week[1], [[600, 840], [1080, 1320]]);
  assert.deepEqual(hours.week[5], [[600, 1080]]);
  assert.deepEqual(hours.week[6], []);
});

check('a closed break inside earlier hours', () => {
  /** @type {{ok: true, always: boolean, week: Array<Array<[number, number]>>}} */
  const hours = readable('Mo-Sa 11:30-22:00; Mo-Fr 15:00-18:30 closed');
  assert.deepEqual(hours.week[0], [[690, 900], [1110, 1320]]);
  assert.deepEqual(hours.week[5], [[690, 1320]]);
  assert.deepEqual(readable('Mo 11:30-15:00 off; Tu-Fr 11:30-15:00, 19:00-23:00').week[0], []);
});

check('24/7 and no weekday selector', () => {
  assert.equal(readable('24/7').always, true);
  assert.deepEqual(readable('08:00-20:00').week[6], [[480, 1200]]);
});

check('PH rules are ignored, PH inside a day list is dropped', () => {
  assert.deepEqual(readable('Tu-Sa 12:00-22:00; PH off').week[1], [[720, 1320]]);
  assert.deepEqual(readable('Mo-Fr,PH 09:00-17:00').week[0], [[540, 1020]]);
});

check('week wrap and past-midnight spans', () => {
  /** @type {{ok: true, always: boolean, week: Array<Array<[number, number]>>}} */
  const hours = readable('Fr-Mo 19:00-02:00');
  assert.deepEqual(hours.week[6], [[1140, 1560]]);
  assert.deepEqual(hours.week[2], []);
  /* Sunday 19:00-02:00 keeps it open at 01:00 on Monday */
  assert.deepEqual(hoursAt(hours, 0, 60), { open: true, until: 120, next: null });
  assert.deepEqual(hoursAt(hours, 1, 60), { open: true, until: 120, next: null });
  assert.deepEqual(hoursAt(hours, 1, 180), { open: false, until: null, next: { day: 4, at: 1140 } });
  assert.deepEqual(readable('Mo 18:00-26:00').week[0], [[1080, 1560]]);
});

check('open now, closing time and next opening', () => {
  /** @type {{ok: true, always: boolean, week: Array<Array<[number, number]>>}} */
  const hours = readable('Mo-Fr 12:00-14:30,19:00-22:30');
  assert.deepEqual(hoursAt(hours, 0, 13 * 60), { open: true, until: 870, next: null });
  assert.deepEqual(hoursAt(hours, 0, 15 * 60), { open: false, until: null, next: { day: 0, at: 1140 } });
  assert.deepEqual(hoursAt(hours, 4, 23 * 60), { open: false, until: null, next: { day: 0, at: 720 } });
  assert.equal(hoursAt(parseHours('Mo 12:00'), 0, 0), null);
});

check('a span that ends at midnight carries on into the next day when that day opens at 00:00', () => {
  /** @type {{ok: true, always: boolean, week: Array<Array<[number, number]>>}} */
  const madison = readable('Mo 11:00-24:00; Tu-Sa 00:00-02:00,11:00-24:00');
  assert.deepEqual(hoursAt(madison, 0, 20 * 60), { open: true, until: 1560, next: null });
  assert.deepEqual(hoursAt(madison, 5, 20 * 60), { open: true, until: 1440, next: null });
  assert.deepEqual(hoursAt(readable('Mo-Su 00:00-24:00'), 2, 600), { open: true, until: null, next: null });
  assert.deepEqual(hoursAt(readable('Mo-Su 12:00-24:00'), 2, 1300), { open: true, until: 1440, next: null });
});

check('unknown forms are refused, never guessed', () => {
  for (const text of ['', 'Mo-Fr 12h-14h', 'Jan-Mar Mo 10:00-12:00', 'Aug off', 'SH off', 'sunrise-sunset',
    'Mo-Fr 18:00+', 'Mo-Fr 10:00-18:00 "sur rendez-vous"', 'Mo-Fr 10:00-18:00 || "by appointment"',
    'Mo-Fr', 'week 1-53/2 Fr 09:00-12:00', 'Mo-Sa 10:00-19:00; Aug off', 'ouvert tous les jours', 'Mo 25:00-26:00']) {
    /** @type {import('../js/osm-hours.js').Hours} */
    const hours = parseHours(text);
    assert.equal(hours.ok, false, `should refuse: ${text}`);
  }
});

check('week lines join days with the same hours', () => {
  assert.deepEqual(weekLines(parseHours('Mo-Fr 12:00-14:30,19:00-22:30')), [
    { days: '周一至周五', times: '12:00–14:30、19:00–22:30' },
    { days: '周六、周日', times: '休息' },
  ]);
  assert.deepEqual(weekLines(parseHours('Mo-Su 00:00-24:00')), [{ days: '每天', times: '00:00–24:00' }]);
  assert.equal(clockOf(1560), '02:00');
});

/** @type {string} */
const file = path.join(ROOT, 'data', 'osm-venues.json');
if (existsSync(file)) {
  /** @type {{venues: Array<{hours?: string}>}} */
  const osm = JSON.parse(readFileSync(file, 'utf8'));
  /** @type {string[]} */
  const values = osm.venues.map((venue) => venue.hours || '').filter(Boolean);
  /** @type {string[]} */
  const refused = values.filter((text) => !parseHours(text).ok);
  console.log(`\nopening_hours in data/osm-venues.json: ${osm.venues.length} venues, ${values.length} with a value, ` +
    `${values.length - refused.length} read (${((100 * (values.length - refused.length)) / Math.max(1, values.length)).toFixed(1)}%), ${refused.length} shown raw`);
  /** @type {Map<string, number>} */
  const kinds = new Map();
  for (const text of refused) {
    /** @type {string} */
    const key = /\|\||"/.test(text) ? 'fallback or comment' : /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/.test(text) ? 'months or dates'
      : /\bSH\b/.test(text) ? 'school holidays' : /\+/.test(text) ? 'open end' : /\d+h/.test(text) ? 'French style 12h' : 'other';
    kinds.set(key, (kinds.get(key) || 0) + 1);
  }
  console.log('refused by form:', Object.fromEntries(kinds));
  if (process.argv.includes('--show')) for (const text of refused.slice(0, 60)) console.log('   ', text);
}
console.log(`\n${passed} checks passed`);
