/**
 * The time side of the planner: which Paris date and minute a request is about (now, tonight, a stated hour, after
 * midnight, a weekday, 31 December), which timetable that date runs (weekday, Saturday, Sunday and public holidays),
 * whether the night is special (New Year's Eve, a public holiday, the night before one), and whether the bundled
 * timetable may be used for a leave-by claim at all (data/transit/feed.json: its calendar and its publication day).
 * Pure: every input is passed in, so dev/test-service-day.mjs checks it in Node.
 */
import { serviceDayFor, shiftDate } from '../transit.js';

/**
 * @typedef {{year: number, month: number, day: number}} CalendarDate
 * @typedef {{date: CalendarDate, minutes: number, day: number}} Clock The Paris clock: its date, minutes after midnight
 *   and weekday (0 = Monday), as nowParis() of js/store.js gives it.
 * @typedef {{kind: 'now' | 'at' | 'meal', minutes?: number, dayOffset?: number, weekday?: number, date?: string,
 *   guessed: boolean}} When What the request says about the time: now, a stated hour (minutes after midnight; an hour
 *   before 05:00 said in the evening is after midnight), or only the meal; a day ahead (dayOffset), a weekday or a date.
 * @typedef {{date: string, depart: number, eatAt: number, serviceDay: string, holiday: boolean, special: string,
 *   night: string, guessed: boolean, afterMidnight: boolean}} Moment The moment planned for: the Paris date of the
 *   query (YYYY-MM-DD), the departure and the meal in minutes after its midnight (1440 or more is the next day), the
 *   timetable kind and holiday flag of that date, special: '' or 'nye' (31 December), 'holiday' (the date is a public
 *   holiday), 'eve' (the night runs into a public holiday); the kind of night service, whether the time was guessed,
 *   and whether the meal is after midnight.
 * @typedef {{calendar_start: string, calendar_end: string, published: string}} Feed The bundled timetable's calendar
 *   (YYYYMMDD) and publication time (ISO), from data/transit/feed.json.
 * @typedef {{ok: boolean, reason: '' | 'stale' | 'outside' | 'missing', ageDays: number}} TimetableCheck
 */

/** Dinner is planned from this minute of the day when nothing else is said (19:30). @type {number} */
export const DINNER_AT = 19 * 60 + 30;
/** Lunch is planned for this minute of the day when nothing else is said (12:15). @type {number} */
export const LUNCH_AT = 12 * 60 + 15;
/** Brunch is planned for this minute of the day when nothing else is said (11:30). @type {number} */
export const BRUNCH_AT = 11 * 60 + 30;
/** A meal lasts about this long in a plan (minutes). @type {number} */
export const EAT_MINUTES = 60;
/** The bundled timetable gives no leave-by claim once it is older than this (days). @type {number} */
export const STALE_DAYS = 30;
/** People leave this long before the meal starts at the latest, in a plan (minutes). @type {number} */
export const LEAD_MINUTES = 30;

/**
 * Write a calendar date as YYYY-MM-DD.
 * @param {CalendarDate} date The date.
 * @returns {string} For example "2026-12-31".
 */
export function isoOf(date) {
  return `${date.year}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`;
}

/**
 * Give the weekday of a date.
 * @param {string} date YYYY-MM-DD.
 * @returns {number} 0 = Monday ... 6 = Sunday.
 */
export function weekdayOfIso(date) {
  return (new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7;
}

/**
 * Count the days from one date to another.
 * @param {string} from YYYY-MM-DD.
 * @param {string} to YYYY-MM-DD.
 * @returns {number} Whole days (negative when to is earlier).
 */
export function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000);
}

/**
 * Tell how special a night is for the timetable: New Year's Eve, a public holiday, or the night before one. The
 * bundled timetable holds ordinary days only, so a plan on such a night says that the times may differ.
 * @param {string} date The date of the evening, YYYY-MM-DD.
 * @returns {'' | 'nye' | 'holiday' | 'eve'} The kind; '' for an ordinary night.
 */
export function specialNight(date) {
  if (date.slice(5) === '12-31') return 'nye';
  if (serviceDayFor(date).holiday) return 'holiday';
  if (serviceDayFor(shiftDate(date, 1)).holiday) return 'eve';
  return '';
}

/**
 * Resolve the moment of a request against the Paris clock. Now (or nothing said while the meal is under way) leaves
 * now; a meal later today is planned for its usual hour (dinner 19:30, lunch 12:15), leaving LEAD_MINUTES before; a
 * stated hour is the start of the meal. An hour before 05:00 said after noon, or a meal asked for after midnight, is
 * on the next day and written as 1440 or more after today's midnight, which the timetable reads as the night of
 * today. A weekday or a date moves the query date.
 * @param {Clock} now The Paris clock.
 * @param {When} when What the request says about the time.
 * @param {'dinner' | 'lunch' | 'brunch' | 'any'} meal The meal.
 * @returns {Moment} The moment.
 */
export function resolveMoment(now, when, meal) {
  /** @type {string} */
  let date = isoOf(now.date);
  /** @type {number} */
  const clock = now.minutes;
  /** @type {boolean} */
  let ahead = false;
  if (when.date) {
    ahead = when.date !== date;
    date = when.date;
  } else if (Number.isInteger(when.weekday)) {
    /** @type {number} */
    const shift = (Number(when.weekday) - now.day + 7) % 7;
    date = shiftDate(date, shift);
    ahead = shift > 0;
  } else if (when.dayOffset) {
    date = shiftDate(date, when.dayOffset);
    ahead = true;
  }
  /** @type {number} */
  let eatAt = clock;
  /** @type {boolean} */
  let guessed = when.guessed;
  if (when.kind === 'at' && Number.isFinite(when.minutes)) {
    eatAt = Number(when.minutes);
    /* "凌晨1点" or "1 h du matin" said in the evening: the coming night */
    if (!ahead && eatAt < 5 * 60 && clock >= 12 * 60) eatAt += 1440;
    else if (!ahead && eatAt + 60 < clock && eatAt < 12 * 60 && clock >= 12 * 60) eatAt += 1440;
  } else if (when.kind === 'meal' || (when.kind === 'now' && ahead)) {
    /** @type {number} */
    const usual = meal === 'lunch' ? LUNCH_AT : meal === 'brunch' ? BRUNCH_AT : meal === 'dinner' ? DINNER_AT : clock;
    eatAt = ahead ? usual : Math.max(clock, usual);
    /* dinner asked for after midnight: the meal is now, in the night */
    if (!ahead && meal === 'dinner' && clock < 5 * 60) eatAt = clock;
    if (!ahead && meal === 'lunch' && clock > 15 * 60) eatAt = clock;
    guessed = guessed || eatAt !== clock;
  }
  /** @type {number} */
  const depart = ahead || eatAt > clock ? Math.max(ahead ? 0 : clock, eatAt - LEAD_MINUTES) : clock;
  /** @type {import('../transit.js').DayChoice} */
  const choice = serviceDayFor(date);
  /** @type {string} */
  const evening = clock < 5 * 60 && !ahead && eatAt < 1440 ? shiftDate(date, -1) : date;
  return {
    date,
    depart,
    eatAt,
    serviceDay: choice.serviceDay,
    holiday: choice.holiday,
    special: specialNight(evening),
    night: choice.night,
    guessed,
    afterMidnight: eatAt >= 1440 || (clock < 5 * 60 && !ahead && eatAt < 5 * 60),
  };
}

/**
 * Tell whether the bundled timetable may back a leave-by time: it must have been published at most STALE_DAYS days
 * before today, and the evening and the night after it must lie inside its calendar.
 * @param {Feed | null} feed The bundled timetable's calendar and publication (data/transit/feed.json); null when the
 *   file is missing.
 * @param {string} date The date of the plan, YYYY-MM-DD.
 * @param {string} today Today in Paris, YYYY-MM-DD.
 * @returns {TimetableCheck} ok, the reason when not ('stale', 'outside', 'missing') and the age in days.
 */
export function timetableCheck(feed, date, today) {
  if (!feed || !/^\d{8}$/.test(String(feed.calendar_start)) || !/^\d{8}$/.test(String(feed.calendar_end)) || !/^\d{4}-\d{2}-\d{2}/.test(String(feed.published))) {
    return { ok: false, reason: 'missing', ageDays: Infinity };
  }
  /** @type {string} */
  const published = String(feed.published).slice(0, 10);
  /** @type {number} */
  const ageDays = daysBetween(published, today);
  if (ageDays > STALE_DAYS) return { ok: false, reason: 'stale', ageDays };
  /** @type {string} */
  const start = `${feed.calendar_start.slice(0, 4)}-${feed.calendar_start.slice(4, 6)}-${feed.calendar_start.slice(6, 8)}`;
  /** @type {string} */
  const end = `${feed.calendar_end.slice(0, 4)}-${feed.calendar_end.slice(4, 6)}-${feed.calendar_end.slice(6, 8)}`;
  if (date < start || shiftDate(date, 1) > end) return { ok: false, reason: 'outside', ageDays };
  return { ok: true, reason: '', ageDays };
}

/**
 * Give the latest arrival home the leave-by search aims at when the request names none: 01:30 after a weekday or
 * Sunday evening, 02:30 after a Friday or Saturday evening (the metro runs about an hour later), as minutes after the
 * query date's midnight. A meal after midnight keeps the same night.
 * @param {Moment} moment The moment.
 * @returns {number} Minutes after midnight of moment.date (1440 or more is the next day).
 */
export function homeDeadline(moment) {
  /** @type {number} */
  const nightOffset = moment.eatAt >= 1440 || moment.afterMidnight ? (moment.eatAt >= 1440 ? 1440 : 0) : 1440;
  /** @type {string} */
  const evening = moment.afterMidnight && moment.eatAt < 1440 ? shiftDate(moment.date, -1) : moment.date;
  /** @type {number} */
  const weekday = weekdayOfIso(evening);
  /** @type {number} */
  const late = weekday === 4 || weekday === 5 ? 150 : 90;
  return nightOffset + late;
}
