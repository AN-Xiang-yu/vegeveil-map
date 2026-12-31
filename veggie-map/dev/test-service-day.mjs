/**
 * Checks of the planner's moments (js/planner/service-day.js): which date and minute a request means at 23:50, at
 * 00:30, on 31 December and on a public holiday, which night the timetable and the caveats follow, how late the way
 * home may arrive, and when the bundled timetable is too old or does not cover the date (then no leave-by is given).
 * Run from the project folder: node dev/test-service-day.mjs
 */
import * as S from '../js/planner/service-day.js';

/** @type {number} */
let passed = 0;
/** @type {number} */
let failed = 0;

/**
 * Compare a value with the expected one and count the result.
 * @param {string} name What is checked.
 * @param {unknown} got The value.
 * @param {unknown} want The expected value.
 * @returns {void}
 */
function check(name, got, want) {
  /** @type {boolean} */
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) passed += 1;
  else {
    failed += 1;
    console.log(`  FAILED ${name}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
  }
}

/**
 * Build a Paris clock.
 * @param {string} iso The date, YYYY-MM-DD.
 * @param {string} time The time, HH:MM.
 * @returns {S.Clock} The clock.
 */
function clock(iso, time) {
  /** @type {number[]} */
  const [year, month, day] = iso.split('-').map(Number);
  /** @type {number[]} */
  const [h, m] = time.split(':').map(Number);
  return { date: { year, month, day }, minutes: h * 60 + m, day: S.weekdayOfIso(iso) };
}

/** The bundled calendar as data/transit/feed.json has it. @type {S.Feed} */
const FEED = { calendar_start: '20261223', calendar_end: '20270124', published: '2026-12-26T16:53:00Z' };

// ---- 23:50 ----
/** @type {S.Moment} */
const late = S.resolveMoment(clock('2027-01-13', '23:50'), { kind: 'now', guessed: false }, 'dinner');
check('23:50 now: the same date, leave now, eat now', [late.date, late.depart, late.eatAt, late.afterMidnight], ['2027-01-13', 1430, 1430, false]);
check('23:50 on a Wednesday: home by 01:30 (minutes after the date’s midnight)', S.homeDeadline(late), 1440 + 90);
/** @type {S.Moment} */
const lateSaid = S.resolveMoment(clock('2027-01-15', '23:50'), { kind: 'at', minutes: 60, guessed: false }, 'dinner');
check('23:50 on a Friday, "1 点吃": the coming night, 25:00 on the same date', [lateSaid.date, lateSaid.eatAt, lateSaid.afterMidnight], ['2027-01-15', 1500, true]);
check('a Friday night may run to 02:30 of the next day', S.homeDeadline(lateSaid), 1440 + 150);

// ---- 00:30 ----
/** @type {S.Moment} */
const night = S.resolveMoment(clock('2027-01-14', '00:30'), { kind: 'now', guessed: false }, 'dinner');
check('00:30 now: the new date, eat now, after midnight', [night.date, night.eatAt, night.afterMidnight], ['2027-01-14', 30, true]);
check('00:30 on Thursday: the deadline is 01:30 of the same date (the Wednesday night)', S.homeDeadline(night), 90);
/** @type {S.Moment} */
const nightDinner = S.resolveMoment(clock('2027-01-14', '00:30'), { kind: 'meal', guessed: false }, 'dinner');
check('00:30 "晚饭": dinner now, not 19:30 the next evening', nightDinner.eatAt, 30);
/** @type {S.Moment} */
const satNight = S.resolveMoment(clock('2027-01-16', '00:30'), { kind: 'now', guessed: false }, 'dinner');
check('00:30 on a Saturday is still Friday night: the late deadline', S.homeDeadline(satNight), 150);

// ---- meals by name ----
/** @type {S.Moment} */
const lunch = S.resolveMoment(clock('2027-01-12', '10:00'), { kind: 'meal', guessed: false }, 'lunch');
check('lunch asked at 10:00: eat 12:15, leave 30 minutes before', [lunch.eatAt, lunch.depart, lunch.guessed], [S.LUNCH_AT, S.LUNCH_AT - S.LEAD_MINUTES, true]);
/** @type {S.Moment} */
const dinnerNow = S.resolveMoment(clock('2027-01-12', '20:10'), { kind: 'meal', guessed: false }, 'dinner');
check('dinner asked at 20:10: now, not 19:30', [dinnerNow.eatAt, dinnerNow.depart], [1210, 1210]);
/** @type {S.Moment} */
const tomorrow = S.resolveMoment(clock('2027-01-12', '22:00'), { kind: 'meal', dayOffset: 1, guessed: false }, 'lunch');
check('lunch tomorrow: the next date at 12:15', [tomorrow.date, tomorrow.eatAt], ['2027-01-13', S.LUNCH_AT]);
/** @type {S.Moment} */
const sunday = S.resolveMoment(clock('2027-01-13', '09:00'), { kind: 'meal', weekday: 6, guessed: false }, 'brunch');
check('brunch on Sunday: the coming Sunday, its timetable', [sunday.date, sunday.serviceDay, sunday.eatAt], ['2027-01-17', 'sunday', S.BRUNCH_AT]);

// ---- 31 December ----
/** @type {S.Moment} */
const nye = S.resolveMoment(clock('2026-12-31', '19:00'), { kind: 'meal', guessed: false }, 'dinner');
check('31 December: special night nye', nye.special, 'nye');
check('the special nights', ['2026-12-31', '2027-01-01', '2026-12-24', '2027-01-12'].map(S.specialNight), ['nye', 'holiday', 'eve', '']);
/** @type {S.Moment} */
const nyeAfter = S.resolveMoment(clock('2027-01-01', '00:30'), { kind: 'now', guessed: false }, 'dinner');
check('00:30 on 1 January still belongs to the night of the 31st', nyeAfter.special, 'nye');

// ---- public holiday ----
/** @type {S.Moment} */
const holiday = S.resolveMoment(clock('2027-01-01', '12:00'), { kind: 'meal', guessed: false }, 'lunch');
check('1 January: a holiday on the Sunday timetable', [holiday.holiday, holiday.serviceDay, holiday.special], [true, 'sunday', 'holiday']);
/** @type {S.Moment} */
const easter = S.resolveMoment(clock('2027-03-29', '12:00'), { kind: 'meal', guessed: false }, 'lunch');
check('Easter Monday 2027 is a holiday', easter.holiday, true);

// ---- the timetable's calendar ----
check('inside the calendar, 5 days old: claims allowed', S.timetableCheck(FEED, '2026-12-31', '2026-12-31'), { ok: true, reason: '', ageDays: 5 });
check('older than 30 days: stale, no claim', S.timetableCheck(FEED, '2027-01-20', '2027-01-26').reason, 'stale');
check('30 days exactly is still fresh', S.timetableCheck(FEED, '2027-01-20', '2027-01-25').ok, true);
check('a date before the calendar: outside', S.timetableCheck(FEED, '2026-12-20', '2026-12-27').reason, 'outside');
check('the last calendar day: its night runs past the end, outside', S.timetableCheck(FEED, '2027-01-24', '2027-01-20').reason, 'outside');
check('no calendar file: missing', S.timetableCheck(null, '2026-12-31', '2026-12-31').reason, 'missing');
check('a broken calendar: missing', S.timetableCheck({ calendar_start: 'x', calendar_end: '20270124', published: '2026-12-26' }, '2026-12-31', '2026-12-31').reason, 'missing');

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
