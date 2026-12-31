/**
 * The French public holidays (jours fériés) for any year, and the small date sums the opening hours need.
 *
 * The eleven national holidays: 1 January, Easter Monday, 1 May, 8 May, Ascension Thursday, Whit Monday, 14 July,
 * 15 August, 1 November, 11 November and 25 December. Easter Sunday comes from the anonymous Gregorian algorithm
 * (Meeus/Jones/Butcher). Alsace-Moselle's two extra days (Good Friday, 26 December) do not apply in Greater Paris and
 * are left out.
 *
 * Dates are plain calendar days in Paris ({year, month, day}, month 1 to 12): js/store.js reads today's one from the
 * device clock in the Europe/Paris time zone (nowParis()). Pure functions, no DOM, no clock.
 */

/**
 * @typedef {{year: number, month: number, day: number}} CalendarDate A day of the calendar; month 1 = January.
 * @typedef {'newYear' | 'easterMonday' | 'labour' | 'victory' | 'ascension' | 'whitMonday' | 'bastille' |
 *   'assumption' | 'allSaints' | 'armistice' | 'christmas'} HolidayKey The name of a holiday, as an i18n key suffix
 *   ("holiday.newYear").
 * @typedef {CalendarDate & {key: HolidayKey}} Holiday One public holiday.
 */

/** @type {Array<[number, number, HolidayKey]>} */
const FIXED = [[1, 1, 'newYear'], [5, 1, 'labour'], [5, 8, 'victory'], [7, 14, 'bastille'], [8, 15, 'assumption'],
  [11, 1, 'allSaints'], [11, 11, 'armistice'], [12, 25, 'christmas']];

/** @type {Array<[number, HolidayKey]>} */
const AFTER_EASTER = [[1, 'easterMonday'], [39, 'ascension'], [50, 'whitMonday']];

/** @type {Map<number, Holiday[]>} */
const byYear = new Map();

/**
 * Find Easter Sunday of a year, by the anonymous Gregorian algorithm.
 * @param {number} year The year, 1583 or later.
 * @returns {CalendarDate} For example {year: 2026, month: 4, day: 5}.
 */
export function easterSunday(year) {
  /** @type {number} */
  const a = year % 19;
  /** @type {number} */
  const b = Math.floor(year / 100);
  /** @type {number} */
  const c = year % 100;
  /** @type {number} */
  const d = Math.floor(b / 4);
  /** @type {number} */
  const e = b % 4;
  /** @type {number} */
  const f = Math.floor((b + 8) / 25);
  /** @type {number} */
  const g = Math.floor((b - f + 1) / 3);
  /** @type {number} */
  const h = (19 * a + b - d - g + 15) % 30;
  /** @type {number} */
  const i = Math.floor(c / 4);
  /** @type {number} */
  const k = c % 4;
  /** @type {number} */
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  /** @type {number} */
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  /** @type {number} */
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  /** @type {number} */
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return { year, month, day };
}

/**
 * Move a date by a number of days.
 * @param {CalendarDate} date The date.
 * @param {number} days Days to add; negative to go back.
 * @returns {CalendarDate} The new date.
 */
export function addDays(date, days) {
  /** @type {Date} */
  const at = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: at.getUTCFullYear(), month: at.getUTCMonth() + 1, day: at.getUTCDate() };
}

/**
 * Give the weekday of a date.
 * @param {CalendarDate} date The date.
 * @returns {number} 0 = Monday ... 6 = Sunday.
 */
export function weekdayOf(date) {
  return (new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay() + 6) % 7;
}

/**
 * Tell whether two dates are the same day.
 * @param {CalendarDate} one A date.
 * @param {CalendarDate} other Another date.
 * @returns {boolean} True for the same year, month and day.
 */
export function sameDay(one, other) {
  return one.year === other.year && one.month === other.month && one.day === other.day;
}

/**
 * List the public holidays of a year, in calendar order.
 * @param {number} year The year.
 * @returns {Holiday[]} The eleven holidays.
 */
export function publicHolidays(year) {
  /** @type {Holiday[] | undefined} */
  const known = byYear.get(year);
  if (known) return known;
  /** @type {CalendarDate} */
  const easter = easterSunday(year);
  /** @type {Holiday[]} */
  const list = [
    ...FIXED.map(([month, day, key]) => ({ year, month, day, key })),
    ...AFTER_EASTER.map(([offset, key]) => ({ ...addDays(easter, offset), key })),
  ].sort((one, other) => one.month - other.month || one.day - other.day);
  byYear.set(year, list);
  return list;
}

/**
 * Name the public holiday that falls on a date.
 * @param {CalendarDate} date The date.
 * @returns {HolidayKey | null} The holiday, or null on an ordinary day.
 */
export function holidayOn(date) {
  /** @type {Holiday | undefined} */
  const found = publicHolidays(date.year).find((holiday) => holiday.month === date.month && holiday.day === date.day);
  return found ? found.key : null;
}
