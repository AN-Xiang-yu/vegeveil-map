/**
 * Checks of js/osm-hours.js (the reader of OpenStreetMap opening_hours), plus a count of how many opening_hours values
 * in data/osm-venues.json it can read.
 * Run from the project folder: node dev/test-osm-hours.mjs
 */
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { parseHours, hoursAt, hoursOn, weekLines, weekRows, clockOf } from '../js/osm-hours.js';
import { easterSunday, publicHolidays, holidayOn, addDays, weekdayOf } from '../js/holidays.js';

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
 * Write a state of the ordinary week (no date given) the short way: no holiday, no special rule.
 * @param {boolean} open Open at that moment.
 * @param {number | null} until Closing time when open.
 * @param {{day: number, at: number, ahead: number} | null} next The next opening when closed.
 * @returns {import('../js/osm-hours.js').HoursState} The state hoursAt() should give.
 */
function plain(open, until, next) {
  return { open, until, next, holiday: null, special: false };
}

/**
 * Make a calendar date.
 * @param {string} iso For example "2027-01-01".
 * @returns {import('../js/holidays.js').CalendarDate} The date.
 */
function on(iso) {
  /** @type {number[]} */
  const [year, month, day] = iso.split('-').map(Number);
  return { year, month, day };
}

/**
 * Read the state of a schedule at a time of a date.
 * @param {string} text The opening_hours value (must be readable).
 * @param {string} iso The date, for example "2027-01-01".
 * @param {string} clock The time, for example "12:00".
 * @returns {import('../js/osm-hours.js').HoursState | null} What hoursAt() gives.
 */
function stateOn(text, iso, clock) {
  /** @type {import('../js/holidays.js').CalendarDate} */
  const date = on(iso);
  /** @type {number[]} */
  const [hour, minute] = clock.split(':').map(Number);
  return hoursAt(readable(text), weekdayOf(date), hour * 60 + minute, date);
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

check('the ordinary week leaves PH rules out, PH inside a day list keeps the weekdays', () => {
  assert.deepEqual(readable('Tu-Sa 12:00-22:00; PH off').week[1], [[720, 1320]]);
  assert.deepEqual(readable('Mo-Fr,PH 09:00-17:00').week[0], [[540, 1020]]);
});

check('week wrap and past-midnight spans', () => {
  /** @type {{ok: true, always: boolean, week: Array<Array<[number, number]>>}} */
  const hours = readable('Fr-Mo 19:00-02:00');
  assert.deepEqual(hours.week[6], [[1140, 1560]]);
  assert.deepEqual(hours.week[2], []);
  /* Sunday 19:00-02:00 keeps it open at 01:00 on Monday */
  assert.deepEqual(hoursAt(hours, 0, 60), plain(true, 120, null));
  assert.deepEqual(hoursAt(hours, 1, 60), plain(true, 120, null));
  assert.deepEqual(hoursAt(hours, 1, 180), plain(false, null, { day: 4, at: 1140, ahead: 3 }));
  assert.deepEqual(readable('Mo 18:00-26:00').week[0], [[1080, 1560]]);
});

check('open now, closing time and next opening', () => {
  /** @type {{ok: true, always: boolean, week: Array<Array<[number, number]>>}} */
  const hours = readable('Mo-Fr 12:00-14:30,19:00-22:30');
  assert.deepEqual(hoursAt(hours, 0, 13 * 60), plain(true, 870, null));
  assert.deepEqual(hoursAt(hours, 0, 15 * 60), plain(false, null, { day: 0, at: 1140, ahead: 0 }));
  assert.deepEqual(hoursAt(hours, 4, 23 * 60), plain(false, null, { day: 0, at: 720, ahead: 3 }));
  assert.equal(hoursAt(parseHours('Mo 12:00'), 0, 0), null);
});

check('a span that ends at midnight carries on into the next day when that day opens at 00:00', () => {
  /** @type {{ok: true, always: boolean, week: Array<Array<[number, number]>>}} */
  const madison = readable('Mo 11:00-24:00; Tu-Sa 00:00-02:00,11:00-24:00');
  assert.deepEqual(hoursAt(madison, 0, 20 * 60), plain(true, 1560, null));
  assert.deepEqual(hoursAt(madison, 5, 20 * 60), plain(true, 1440, null));
  assert.deepEqual(hoursAt(readable('Mo-Su 00:00-24:00'), 2, 600), plain(true, null, null));
  assert.deepEqual(hoursAt(readable('Mo-Su 12:00-24:00'), 2, 1300), plain(true, 1440, null));
});

check('unknown forms are refused, never guessed', () => {
  for (const text of ['', 'Mo-Fr 12h-14h', 'SH off', 'sunrise-sunset',
    'Mo-Fr 18:00+', 'Mo-Fr 10:00-18:00 "sur rendez-vous"', 'Mo-Fr 10:00-18:00 || "by appointment"',
    'Mo-Fr', 'week 1-53/2 Fr 09:00-12:00', 'ouvert tous les jours', 'Mo 25:00-26:00', 'PH off', 'PH open',
    'PH Mo-Sa 11:30-14:30', 'Dec 32 off', 'Feb 30 off', 'Jan-Jun 15 off', 'Dec 24', 'Mo-Sa 10:00-19:00; Easter off',
    '2027 Jan 05-2026 Dec 01 off', 'Dec 24-26-28 off']) {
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

check('Easter and the public holidays of 2026 to 2028', () => {
  assert.deepEqual([2026, 2027, 2028].map(easterSunday), [on('2026-04-05'), on('2027-03-28'), on('2028-04-16')]);
  /** @type {(year: number) => string[]} */
  const list = (year) => publicHolidays(year).map((day) => `${day.month}-${day.day} ${day.key}`);
  assert.deepEqual(list(2026), ['1-1 newYear', '4-6 easterMonday', '5-1 labour', '5-8 victory', '5-14 ascension',
    '5-25 whitMonday', '7-14 bastille', '8-15 assumption', '11-1 allSaints', '11-11 armistice', '12-25 christmas']);
  assert.deepEqual(list(2027).slice(1, 6), ['3-29 easterMonday', '5-1 labour', '5-6 ascension', '5-8 victory', '5-17 whitMonday']);
  assert.deepEqual(list(2028).slice(1, 6), ['4-17 easterMonday', '5-1 labour', '5-8 victory', '5-25 ascension', '6-5 whitMonday']);
  assert.equal(holidayOn(on('2027-01-01')), 'newYear');
  assert.equal(holidayOn(on('2026-12-24')), null);
  assert.equal(holidayOn(on('2026-12-26')), null);
  assert.deepEqual(addDays(on('2026-12-31'), 1), on('2027-01-01'));
  assert.deepEqual(addDays(on('2028-03-01'), -1), on('2028-02-29'));
  assert.equal(weekdayOf(on('2027-01-01')), 4);
});

check('PH rules on a holiday, and weekday hours on other days', () => {
  /* 2027-01-01 is a Friday and New Year's Day; 2027-01-08 an ordinary Friday */
  assert.deepEqual(stateOn('Mo-Fr 12:00-22:00; PH off', '2027-01-01', '13:00'),
    { open: false, until: null, next: { day: 0, at: 720, ahead: 3 }, holiday: 'newYear', special: true });
  assert.deepEqual(stateOn('Mo-Fr 12:00-22:00; PH off', '2027-01-08', '13:00'), plain(true, 1320, null));
  assert.deepEqual(stateOn('Mo-Fr 09:00-18:00; PH 10:00-14:00', '2027-01-01', '13:00'),
    { open: true, until: 840, next: null, holiday: 'newYear', special: true });
  assert.deepEqual(stateOn('Mo-Sa 12:00-23:00; Su,PH 12:00-16:00', '2027-01-01', '17:00'),
    { open: false, until: null, next: { day: 5, at: 720, ahead: 1 }, holiday: 'newYear', special: true });
  /* no rule for holidays: the weekday hours, flagged as a holiday without a rule */
  assert.deepEqual(stateOn('Mo-Su 12:00-23:00', '2027-01-01', '13:00'),
    { open: true, until: 1380, next: null, holiday: 'newYear', special: false });
  /* Easter Monday 2027 (29 March), Whit Monday 2028 (5 June) */
  assert.equal(stateOn('Mo-Sa 10:00-19:00; PH off', '2027-03-29', '12:00').open, false);
  assert.equal(stateOn('Mo-Sa 10:00-19:00; PH off', '2028-06-05', '12:00').open, false);
  assert.equal(stateOn('Mo-Sa 10:00-19:00; PH off', '2028-06-06', '12:00').open, true);
});

check('later rules override earlier ones, holiday and date rules included', () => {
  /* PH off, then a weekday rule naming Friday: the later rule wins on a Friday holiday */
  assert.deepEqual(stateOn('PH off; Mo-Fr 12:00-22:00', '2027-01-01', '13:00'),
    { open: true, until: 1320, next: null, holiday: 'newYear', special: false });
  assert.equal(stateOn('Fr-We,PH 10:30-16:45; Th 11:00-15:30', '2027-05-06', '16:00').open, false);
  assert.equal(stateOn('Mo-Su 10:00-22:00; Dec 24 10:00-15:00; Dec 24 Fr 10:00-12:00', '2027-12-24', '13:00').open, false);
  assert.equal(stateOn('Dec 24 off; Mo-Su 10:00-22:00', '2026-12-24', '13:00').open, true);
});

check('month and date rules, with and without a year', () => {
  assert.equal(stateOn('Tu-Sa 09:00-23:30; Su-Mo off; Aug off', '2027-08-10', '12:00').open, false);
  assert.deepEqual(stateOn('Tu-Sa 09:00-23:30; Su-Mo off; Aug off', '2027-08-10', '12:00').next, { day: 2, at: 540, ahead: 22 });
  assert.equal(stateOn('Tu-Sa 09:00-23:30; Su-Mo off; Aug off', '2027-09-01', '12:00').open, true);
  assert.equal(stateOn('Mo-Su 10:00-20:00; Aug 01-Aug 20 off', '2027-08-20', '12:00').open, false);
  assert.equal(stateOn('Mo-Su 10:00-20:00; Aug 01-Aug 20 off', '2027-08-21', '12:00').open, true);
  assert.deepEqual(hoursOn(readable('Mo-Su 10:00-20:00; Dec 24-26 12:00-15:00'), on('2026-12-26')), { spans: [[720, 900]], holiday: null, special: true });
  assert.deepEqual(hoursOn(readable('Mo-Su 10:00-20:00; Dec 24-26 12:00-15:00'), on('2026-12-27')), { spans: [[600, 1200]], holiday: null, special: false });
  assert.deepEqual(hoursOn(readable('Mo-Su 10:00-20:00; Dec 24-Jan 02 off'), on('2027-01-02')).spans, []);
  assert.deepEqual(hoursOn(readable('Mo-Su 10:00-20:00; 2026 Dec 24 12:00-15:00'), on('2026-12-24')).spans, [[720, 900]]);
  assert.deepEqual(hoursOn(readable('Mo-Su 10:00-20:00; 2026 Dec 24 12:00-15:00'), on('2027-12-24')).spans, [[600, 1200]]);
  assert.deepEqual(hoursOn(readable('We-Sa 08:00-18:00; Su 08:00-17:00; 2026 Dec 25-2027 Jan 01 off'), on('2026-12-30')).spans, []);
  assert.deepEqual(hoursOn(readable('We-Sa 08:00-18:00; Su 08:00-17:00; 2026 Dec 25-2027 Jan 01 off'), on('2027-12-30')).spans, [[480, 1080]]);
  /* seasons, months with weekdays, a colon after the selectors, additional rules with their own months */
  /** @type {string} */
  const seasons = 'Oct-Apr Mo-Fr 10:30-17:30,Su 10:30-18:00; May-Sep Mo-Su 10:30-00:00';
  assert.deepEqual(hoursOn(readable(seasons), on('2027-01-05')).spans, [[630, 1050]]);
  assert.deepEqual(hoursOn(readable(seasons), on('2027-06-05')).spans, [[630, 1440]]);
  assert.deepEqual(hoursOn(readable('Oct 1-Mar 31: Th-Su 09:00-18:00; Apr 1-Sep 30: Th-Su 10:00-20:00'), on('2027-04-01')).spans, [[600, 1200]]);
  /** @type {string} */
  const summer = 'Sep-Jun: Mo-Sa 12:00-15:00,19:00-23:00, Sep-Jun: Su 19:00-23:00, Jul-Aug: Mo-Sa 12:00-15:00,19:00-23:00';
  assert.deepEqual(hoursOn(readable(summer), on('2027-01-03')).spans, [[1140, 1380]]);
  assert.deepEqual(hoursOn(readable(summer), on('2027-07-04')).spans, []);
  assert.deepEqual(hoursOn(readable('Dec Mo-Fr 10:00-18:00; Jan-Nov Mo-Fr 09:00-17:00'), on('2026-12-31')).spans, [[600, 1080]]);
  /* the rules that name dates are kept for the venue page's fine print */
  assert.deepEqual(readable('Mo-Sa 10:00-19:00; Aug off').dated, ['Aug off']);
});

check('midnight spans across a holiday, next opening after a closed holiday', () => {
  /* New Year's Eve 19:00-02:00 keeps the place open at 01:00 on New Year's Day: the evening before rules */
  assert.deepEqual(stateOn('Mo-Su 19:00-02:00; PH off', '2027-01-01', '01:00'), plain(true, 120, null));
  assert.deepEqual(stateOn('Mo-Su 19:00-02:00; PH off', '2027-01-01', '03:00'),
    { open: false, until: null, next: { day: 5, at: 1140, ahead: 1 }, holiday: 'newYear', special: true });
  /* the holiday's own span runs past midnight into an ordinary day */
  assert.deepEqual(stateOn('Mo-Su 12:00-14:00; PH 18:00-03:00', '2027-01-02', '02:00'), plain(true, 180, null));
  /* Christmas on a Friday 2026, closed Christmas and Sunday: next is Saturday */
  assert.deepEqual(stateOn('Mo-Sa 12:00-22:00; Su off; PH off', '2026-12-25', '12:30').next, { day: 5, at: 720, ahead: 1 });
  /* closed from 10 December to 10 January: the next opening is weeks ahead */
  assert.deepEqual(stateOn('Mo 18:00-22:00; Tu-Sa 11:30-15:45,18:00-22:00; 2026 Dec 10-2027 Jan 10 closed', '2026-12-24', '12:00').next, { day: 0, at: 1080, ahead: 18 });
});

check('the real week around a date marks holidays and date rules', () => {
  assert.deepEqual(weekRows(readable('Mo-Fr 12:00-22:00; PH off'), on('2027-01-01')), [
    { days: '周一至周四', times: '12:00–22:00', from: 0, to: 3, note: '' },
    { days: '周五', times: '休息', from: 4, to: 4, note: '元旦' },
    { days: '周六、周日', times: '休息', from: 5, to: 6, note: '' },
  ]);
  assert.deepEqual(weekRows(readable('Mo-Su 12:00-22:00; Dec 24 12:00-15:00'), on('2026-12-24')).map((row) => [row.days, row.times, row.note]), [
    ['周一至周三', '12:00–22:00', ''], ['周四', '12:00–15:00', '特别安排'], ['周五', '12:00–22:00', '圣诞节'], ['周六、周日', '12:00–22:00', ''],
  ]);
  assert.deepEqual(weekRows(readable('Mo-Su 12:00-22:00'), on('2027-01-13')), [{ days: '每天', times: '12:00–22:00', from: 0, to: 6, note: '' }]);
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
  /** @type {Array<{ok: true, always: boolean, week: Array<Array<[number, number]>>, rules: Array<{holiday: boolean}>, dated: string[], holidays: boolean}>} */
  const read = /** @type {Array<{ok: true, always: boolean, week: Array<Array<[number, number]>>, rules: Array<{holiday: boolean}>, dated: string[], holidays: boolean}>} */ (values.map((text) => parseHours(text)).filter((hours) => hours.ok));
  console.log(`readable with a PH rule: ${read.filter((hours) => hours.holidays).length}, with a date or month rule: ${read.filter((hours) => hours.dated.length).length}`);
  if (process.argv.includes('--show')) for (const text of refused.slice(0, 60)) console.log('   ', text);
}
console.log(`\n${passed} checks passed`);
