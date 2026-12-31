/**
 * The rules of the two ways real people correct a venue, kept apart from the routes and the store so they can be
 * tested alone: the one-tap user reports (今天没开, 永久关门了, 营业时间不对, 电话不对, 能吃素, 其实不能吃素) with
 * the thresholds that decide what the public may see, and the owner's correction form (我是店主), checked here and
 * turned into the override the app applies once a moderator approved it.
 *
 * REPORT_KINDS, REPORT_NOTE_MAX and REPORT_RULES are copies of the same names in veggie-map/js/reports.js
 * (test/reports.test.js fails when they drift).
 */

/**
 * @typedef {'closed_today' | 'closed_forever' | 'hours_wrong' | 'phone_wrong' | 'veg_yes' | 'veg_no'} ReportKind
 * @typedef {{venue: string, kind: ReportKind, note: string, device: string}} ReportInput A valid report.
 * @typedef {{ok: true, value: ReportInput} | {ok: false, error: string}} ReportResult
 * @typedef {{todayStrong: number, goneNeeded: number, goneDays: number, infoNeeded: number, vegNeeded: number,
 *   windowDays: number}} ReportRules The display thresholds: from how many devices "closed today" gets the stronger
 *   words, how many devices within goneDays days it takes before "closed for good" shows, how many devices with
 *   hours or phone wrong before "may be wrong" shows, how many veg answers before their counts show, and the window
 *   of the last three, in days.
 * @typedef {{n: number, last: string}} TodayTally Devices that said closed today (Paris day) and the newest time.
 * @typedef {{yes: number, no: number}} VegTally Devices that said has vegetarian dishes, or not.
 * @typedef {{venue: string, day: string, today: TodayTally | null, gone: boolean, info: boolean,
 *   veg: VegTally | null}} PublicSummary What anyone may see of a venue's reports: only what passed its threshold.
 * @typedef {{kind: string, devices: number, last: string, day: string}} KindCount The devices of one kind of report
 *   in its window, the newest time and its Paris day.
 * @typedef {'mo' | 'tu' | 'we' | 'th' | 'fr' | 'sa' | 'su'} DayKey
 * @typedef {{from: string, to: string}} Closure One holiday or annual closure, first and last day included.
 * @typedef {{level: 'vegan' | 'vegetarian' | 'options', dishes: string[]}} Offer What the place offers.
 * @typedef {{venue: string, hours?: Record<DayKey, string>, closures?: Closure[], phone?: string, website?: string,
 *   offer?: Offer, note: string, email: string}} OwnerInput A valid owner correction; email is '' when not given.
 * @typedef {{ok: true, value: OwnerInput} | {ok: false, error: string}} OwnerResult
 * @typedef {{at: string, ref: number, hours?: string, closures?: Closure[], phone?: string, website?: string,
 *   offer?: Offer}} Override What the app applies on top of a venue once approved: the day of the approval, the id of
 *   the submission, the hours as an OpenStreetMap opening_hours text, and the other corrected fields.
 */

import { isPlain, isVenueId, DEVICE_ID } from './rules.js';

/**
 * The kinds of one-tap report, in the order the app shows them.
 * @type {ReportKind[]}
 */
export const REPORT_KINDS = ['closed_today', 'closed_forever', 'hours_wrong', 'phone_wrong', 'veg_yes', 'veg_no'];
/**
 * The most characters of the optional words of a report (only "hours wrong" takes words: the actual hours).
 * @type {number}
 */
export const REPORT_NOTE_MAX = 80;
/**
 * The display thresholds, shared with the app.
 * @type {ReportRules}
 */
export const REPORT_RULES = { todayStrong: 2, goneNeeded: 3, goneDays: 30, infoNeeded: 2, vegNeeded: 2, windowDays: 90 };
/**
 * The two kinds that answer the same question: a device keeps only its latest of them.
 * @type {ReportKind[]}
 */
export const VEG_KINDS = ['veg_yes', 'veg_no'];
/**
 * The days of the owner's hours editor, Monday first, with their OpenStreetMap names.
 * @type {Array<[DayKey, string]>}
 */
export const DAYS = [['mo', 'Mo'], ['tu', 'Tu'], ['we', 'We'], ['th', 'Th'], ['fr', 'Fr'], ['sa', 'Sa'], ['su', 'Su']];
/**
 * The limits of the owner form.
 * @type {{spans: number, closures: number, closureDays: number, dishes: number, dish: number, note: number,
 *   email: number, website: number}}
 */
export const OWNER_LIMITS = { spans: 3, closures: 4, closureDays: 120, dishes: 5, dish: 60, note: 300, email: 120, website: 200 };
/**
 * One day of opening: "off", or one to three spans "HH:MM-HH:MM" joined by commas.
 * @type {RegExp}
 */
const SPAN = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-4]):([0-5]\d)$/;
/**
 * A phone number as a person writes it: digits, spaces, dots, dashes, brackets, a leading plus.
 * @type {RegExp}
 */
const PHONE = /^\+?[\d\s().-]{6,25}$/;
/**
 * A web address the app may link to.
 * @type {RegExp}
 */
const WEBSITE = /^https?:\/\/[^\s"'<>]+$/i;
/**
 * The shape of an email address, kept loose on purpose (it is only used to write back to the sender).
 * @type {RegExp}
 */
const EMAIL = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,63}\.[^\s@<>"]{2,24}$/;
/**
 * A calendar day.
 * @type {RegExp}
 */
const DAY = /^\d{4}-\d\d-\d\d$/;

/**
 * The formatter that reads a moment in Paris; made once.
 * @type {Intl.DateTimeFormat}
 */
const PARIS = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' });

/**
 * Give the calendar day of a moment in Paris: "closed today" counts for that day only.
 * @param {Date} at The moment.
 * @returns {string} The day, YYYY-MM-DD.
 */
export function parisDay(at) {
  return PARIS.format(at);
}

/**
 * Read one free text of a form: trimmed, inner runs of white space made one space, control characters dropped.
 * @param {unknown} value The value.
 * @returns {string | null} The text ('' when missing), or null when it is not text.
 */
function textOf(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') return null;
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Check one report as sent by the app.
 * @param {unknown} body The decoded JSON body.
 * @returns {ReportResult} The clean report, or the code of the first problem.
 */
export function validateReport(body) {
  if (!isPlain(body)) return { ok: false, error: 'body_not_object' };
  /** @type {Record<string, unknown>} */
  const given = /** @type {Record<string, unknown>} */ (body);
  if (!isVenueId(given.venueId)) return { ok: false, error: 'bad_venue' };
  if (typeof given.kind !== 'string' || !REPORT_KINDS.includes(/** @type {ReportKind} */ (given.kind))) return { ok: false, error: 'unknown_kind' };
  if (typeof given.device !== 'string' || !DEVICE_ID.test(given.device)) return { ok: false, error: 'bad_device' };
  /** @type {string | null} */
  const note = textOf(given.note);
  if (note === null) return { ok: false, error: 'bad_note' };
  if (note.length > REPORT_NOTE_MAX) return { ok: false, error: 'note_too_long' };
  if (note && given.kind !== 'hours_wrong') return { ok: false, error: 'note_not_taken' };
  return { ok: true, value: { venue: /** @type {string} */ (given.venueId), kind: /** @type {ReportKind} */ (given.kind), note, device: given.device } };
}

/**
 * Turn the counts of a venue's reports into what the public may see: "closed today" only for today's Paris day,
 * "closed for good" only from goneNeeded devices in goneDays days, "may be wrong" only from infoNeeded devices, the
 * veg counts only from vegNeeded answers. A count below its threshold is never given.
 * @param {string} venue The venue id.
 * @param {{today: TodayTally, gone: number, info: number, veg: VegTally}} counts The devices per kind in each window
 *   (today: on today's Paris day).
 * @param {string} day Today's Paris day.
 * @returns {PublicSummary} The summary.
 */
export function publicSummary(venue, counts, day) {
  return {
    venue,
    day,
    today: counts.today.n >= 1 ? { n: counts.today.n, last: counts.today.last } : null,
    gone: counts.gone >= REPORT_RULES.goneNeeded,
    info: counts.info >= REPORT_RULES.infoNeeded,
    veg: counts.veg.yes + counts.veg.no >= REPORT_RULES.vegNeeded ? { yes: counts.veg.yes, no: counts.veg.no } : null,
  };
}

/**
 * Tell whether a summary has anything to show, so the compact list of all venues can leave it out.
 * @param {PublicSummary} summary The summary.
 * @returns {boolean} True when one line at least would show.
 */
export function hasAnything(summary) {
  return Boolean(summary.today || summary.gone || summary.info || summary.veg);
}

/**
 * Read one day of the owner's hours: "off", or spans "HH:MM-HH:MM" joined by commas, each ending after it starts.
 * @param {unknown} value The value.
 * @returns {string | null} The day in OpenStreetMap form ("off" or "12:00-14:30,19:00-22:30"), or null when unusable.
 */
export function cleanDay(value) {
  if (typeof value !== 'string') return null;
  /** @type {string} */
  const text = value.replace(/[–—]/g, '-').replace(/\s+/g, '').toLowerCase();
  if (text === 'off' || text === 'closed') return 'off';
  /** @type {string[]} */
  const parts = text.split(',').filter(Boolean);
  if (!parts.length || parts.length > OWNER_LIMITS.spans) return null;
  /** @type {number} */
  let last = -1;
  for (const part of parts) {
    /** @type {RegExpExecArray | null} */
    const match = SPAN.exec(part);
    if (!match) return null;
    /** @type {number} */
    const from = Number(match[1]) * 60 + Number(match[2]);
    /** @type {number} */
    const to = Number(match[3]) * 60 + Number(match[4]);
    if (to > 1440 || to <= from || from < last) return null;
    last = to;
  }
  return parts.join(',');
}

/**
 * Write the week of the owner's hours as one OpenStreetMap opening_hours text, joining nothing (one rule per day).
 * @param {Record<DayKey, string>} hours The seven days, each "off" or spans.
 * @returns {string} For example "Mo 12:00-14:30; Tu off; ...".
 */
export function osmHours(hours) {
  return DAYS.map(([key, name]) => `${name} ${hours[key]}`).join('; ');
}

/**
 * Count the days from one calendar day to another.
 * @param {string} from The first day, YYYY-MM-DD.
 * @param {string} to The last day, YYYY-MM-DD.
 * @returns {number} The difference in days (negative when to is before from), NaN when a day does not exist.
 */
function daysBetween(from, to) {
  /** @type {number} */
  const a = Date.parse(`${from}T00:00:00Z`);
  /** @type {number} */
  const b = Date.parse(`${to}T00:00:00Z`);
  if (new Date(a).toISOString().slice(0, 10) !== from || new Date(b).toISOString().slice(0, 10) !== to) return NaN;
  return Math.round((b - a) / 86400000);
}

/**
 * Check the corrections an owner sends: the role and consent boxes must be ticked; each field is optional but at
 * least one must be given, and each must have its shape (seven days of hours, at most four closures of at most 120
 * days, a phone number, a web address, the offer with at most five dish names); the email is optional and loose.
 * @param {unknown} body The decoded JSON body.
 * @returns {OwnerResult} The clean correction, or the code of the first problem.
 */
export function validateOwnerUpdate(body) {
  if (!isPlain(body)) return { ok: false, error: 'body_not_object' };
  /** @type {Record<string, unknown>} */
  const given = /** @type {Record<string, unknown>} */ (body);
  if (!isVenueId(given.venueId)) return { ok: false, error: 'bad_venue' };
  if (given.role !== true) return { ok: false, error: 'role_not_confirmed' };
  if (given.consent !== true) return { ok: false, error: 'no_consent' };
  /** @type {OwnerInput} */
  const value = { venue: /** @type {string} */ (given.venueId), note: '', email: '' };
  if (given.hours !== undefined) {
    if (!isPlain(given.hours)) return { ok: false, error: 'bad_hours' };
    /** @type {Record<string, unknown>} */
    const week = /** @type {Record<string, unknown>} */ (given.hours);
    /** @type {Record<string, string>} */
    const clean = {};
    for (const [key] of DAYS) {
      /** @type {string | null} */
      const day = cleanDay(week[key]);
      if (day === null) return { ok: false, error: `bad_hours_${key}` };
      clean[key] = day;
    }
    if (Object.keys(week).some((key) => !DAYS.some(([day]) => day === key))) return { ok: false, error: 'bad_hours' };
    value.hours = /** @type {Record<DayKey, string>} */ (clean);
  }
  if (given.closures !== undefined) {
    if (!Array.isArray(given.closures) || given.closures.length > OWNER_LIMITS.closures) return { ok: false, error: 'bad_closures' };
    /** @type {Closure[]} */
    const closures = [];
    for (const entry of given.closures) {
      if (!isPlain(entry)) return { ok: false, error: 'bad_closures' };
      /** @type {Record<string, unknown>} */
      const range = /** @type {Record<string, unknown>} */ (entry);
      if (typeof range.from !== 'string' || typeof range.to !== 'string' || !DAY.test(range.from) || !DAY.test(range.to)) return { ok: false, error: 'bad_closure_day' };
      /** @type {number} */
      const span = daysBetween(range.from, range.to);
      if (!(span >= 0 && span <= OWNER_LIMITS.closureDays)) return { ok: false, error: 'bad_closure_range' };
      closures.push({ from: range.from, to: range.to });
    }
    if (closures.length) value.closures = closures.sort((a, b) => a.from.localeCompare(b.from));
  }
  if (given.phone !== undefined && given.phone !== '') {
    /** @type {string | null} */
    const phone = textOf(given.phone);
    if (!phone || !PHONE.test(phone)) return { ok: false, error: 'bad_phone' };
    value.phone = phone;
  }
  if (given.website !== undefined && given.website !== '') {
    /** @type {string | null} */
    const site = textOf(given.website);
    if (!site || site.length > OWNER_LIMITS.website || !WEBSITE.test(site)) return { ok: false, error: 'bad_website' };
    value.website = site;
  }
  if (given.offer !== undefined) {
    if (!isPlain(given.offer)) return { ok: false, error: 'bad_offer' };
    /** @type {Record<string, unknown>} */
    const offer = /** @type {Record<string, unknown>} */ (given.offer);
    if (offer.level !== 'vegan' && offer.level !== 'vegetarian' && offer.level !== 'options') return { ok: false, error: 'bad_offer_level' };
    /** @type {unknown} */
    const dishes = offer.dishes === undefined ? [] : offer.dishes;
    if (!Array.isArray(dishes) || dishes.length > OWNER_LIMITS.dishes) return { ok: false, error: 'bad_dishes' };
    /** @type {string[]} */
    const names = [];
    for (const dish of dishes) {
      /** @type {string | null} */
      const name = textOf(dish);
      if (name === null || name.length > OWNER_LIMITS.dish) return { ok: false, error: 'bad_dishes' };
      if (name && !names.includes(name)) names.push(name);
    }
    value.offer = { level: offer.level, dishes: names };
  }
  /** @type {string | null} */
  const note = textOf(given.note);
  if (note === null || note.length > OWNER_LIMITS.note) return { ok: false, error: 'bad_note' };
  value.note = note;
  /** @type {string | null} */
  const email = textOf(given.email);
  if (email === null || email.length > OWNER_LIMITS.email || (email && !EMAIL.test(email))) return { ok: false, error: 'bad_email' };
  value.email = email;
  if (!value.hours && !value.closures && !value.phone && !value.website && !value.offer) return { ok: false, error: 'nothing_to_change' };
  return { ok: true, value };
}

/**
 * Build the override of an approved correction: what the app applies on top of the venue's data.
 * @param {OwnerInput} update The correction, as stored (the email is not used).
 * @param {number} ref The id of the submission.
 * @param {Date} at The moment of the approval.
 * @returns {Override} The override.
 */
export function overrideOf(update, ref, at) {
  /** @type {Override} */
  const override = { at: at.toISOString().slice(0, 10), ref };
  if (update.hours) override.hours = osmHours(update.hours);
  if (update.closures) override.closures = update.closures;
  if (update.phone) override.phone = update.phone;
  if (update.website) override.website = update.website;
  if (update.offer) override.offer = update.offer;
  return override;
}
