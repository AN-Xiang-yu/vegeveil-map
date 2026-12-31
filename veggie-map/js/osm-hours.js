/**
 * A small, strict reader of OpenStreetMap opening_hours strings, for real venues.
 *
 * It understands the common forms only: rules separated by ";" (a later rule replaces the days it names), optional
 * weekday selectors (Mo, Mo-Fr, Sa,Su, Fr-Mo across the week's end), time spans separated by "," (HH:MM-HH:MM, an end
 * past midnight such as 19:00-02:00 or 18:00-26:00 runs into the next day), "off" / "closed", "24/7", a break such
 * as "Mo-Fr 15:00-18:30 closed" (taken out of the hours earlier rules gave those days), and an additional rule after
 * "," (as in "Mo-Fr 10:00-19:00, Sa 10:00-18:00", which adds to the days it names).
 *
 * Public holidays (js/holidays.js) and dates are read too: "PH off", "PH 10:00-14:00", "Su,PH 10:00-14:00" (Sundays
 * and public holidays); months and days of the year before the weekdays: "Aug off", "Jan-Jun Mo-Fr 10:00-18:00",
 * "Dec 24 off", "Dec 24-26 12:00-15:00", "Aug 01-Aug 20 off", "Dec 24-Jan 02 off", "Oct 1-Mar 31: Th-Su ...", each
 * with an optional year ("2026 Dec 24 12:00-15:00", "2026 Dec 25-2027 Jan 01 off"). As the specification says, the
 * rules are applied in order to each date and a later rule that matches a date replaces what earlier ones gave it.
 * Anything else (weeks, school holidays "SH", "PH Mo-Sa", sunrise, open ends "+", comments, "||" fallbacks, "12h-14h")
 * makes the whole string unreadable: the caller then shows the raw text ("营业时间只有文字说明") and never guesses.
 *
 * Days are numbered 0 = Monday ... 6 = Sunday; times are minutes after midnight; dates are {year, month, day} in
 * Paris. No DOM; the week rows are written in the language of the interface (js/i18n.js).
 */

import { t, weekdayName, listSep } from './i18n.js';
import { addDays, weekdayOf, holidayOn } from './holidays.js';

/**
 * @typedef {import('./holidays.js').CalendarDate} CalendarDate
 * @typedef {import('./holidays.js').HolidayKey} HolidayKey
 * @typedef {Array<Array<[number, number]>>} Week Seven lists (Monday first) of [from, to] minute spans; to may exceed
 *   1440 when a span runs past midnight.
 * @typedef {{from: number, to: number, year: boolean}} DateRange Days of the year from .. to (both included), written
 *   month * 100 + day (1224 for 24 December), or year * 10000 + month * 100 + day when the range names a year; a range
 *   without a year whose start is after its end runs over the new year.
 * @typedef {{text: string, add: boolean, years: [number, number] | null, dates: DateRange[] | null, days: number[] | null,
 *   holiday: boolean, dated: boolean, kind: 'set' | 'off' | 'cut', spans: Array<[number, number]>}} Rule One rule:
 *   its selectors (null when absent; days are weekdays, holiday is true when PH is named), dated when it names days
 *   of the year (or closes whole months), and what it does to the days it matches.
 * @typedef {{ok: true, always: boolean, week: Week, rules: Rule[], dated: string[], holidays: boolean} |
 *   {ok: false, raw: string}} Hours What parseHours() gives: week is the ordinary week (the rules without dates or
 *   holidays), dated the texts of the rules that name dates, holidays whether a rule names PH.
 * @typedef {{spans: Array<[number, number]>, holiday: HolidayKey | null, special: boolean}} DayHours The hours of one
 *   date: special is true when they come from a holiday rule or a date rule.
 * @typedef {{open: boolean, until: number | null, next: {day: number, at: number, ahead: number} | null,
 *   holiday: HolidayKey | null, special: boolean}} HoursState Whether the place is open at a moment; until: minutes
 *   after midnight of that day when it closes (may exceed 1440); next: the next opening (weekday, minutes after its
 *   midnight, days ahead, 0 for today); holiday: today's public holiday when the state depends on today's hours
 *   (null on other days and when a span from the evening before keeps the place open); special: today's hours come
 *   from a holiday or date rule.
 */

/** @type {string[]} */
const DAY_CODES = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

/** @type {string[]} */
const MONTH_CODES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** @type {number[]} */
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** @type {RegExp} */
const TIME_SPAN = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/;

/** @type {RegExp} */
const DAY_PART = /^(Mo|Tu|We|Th|Fr|Sa|Su|PH)(\s*-\s*(Mo|Tu|We|Th|Fr|Sa|Su))?$/;

/** @type {RegExp} */
const DAY_LIST = /(?:^|\s)((?:Mo|Tu|We|Th|Fr|Sa|Su|PH)(?:\s*-\s*(?:Mo|Tu|We|Th|Fr|Sa|Su))?(?:\s*,\s*(?:Mo|Tu|We|Th|Fr|Sa|Su|PH)(?:\s*-\s*(?:Mo|Tu|We|Th|Fr|Sa|Su))?)*)$/;

/** @type {RegExp} */
const DATE_ITEM = /^(?:(\d{4})\s+)?(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)(?:\s+(\d{1,2}))?(?:\s*-\s*(?:(?:(\d{4})\s+)?(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)(?:\s+(\d{1,2}))?|(\d{1,2})))?$/;

/** @type {RegExp} */
const BODY_START = /(?<![\d:])\d{1,2}:\d{2}\s*-|\b(?:off|closed)\b|24\/7/;

/** @type {RegExp} */
const RULE_START = /^(?:\d{4}\s|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|Mo|Tu|We|Th|Fr|Sa|Su|PH)\b)/;

/** @type {RegExp} */
const RULE_END = /(?:\d{1,2}:\d{2}|\boff|\bclosed|24\/7)\s*$/;

/** @type {number} */
const HORIZON = 100;

/**
 * Make an empty week.
 * @returns {Week} Seven empty lists.
 */
function emptyWeek() {
  /** @type {Week} */
  const week = [[], [], [], [], [], [], []];
  return week;
}

/**
 * Read a weekday selector such as "Mo-Fr,Su" or "Su,PH".
 * @param {string} text The selector.
 * @returns {{days: number[], holiday: boolean} | null} The days named (Monday = 0) and whether PH was named; null when
 *   the text is not a weekday selector.
 */
function readDays(text) {
  /** @type {Set<number>} */
  const days = new Set();
  /** @type {boolean} */
  let holiday = false;
  for (const piece of text.split(',')) {
    /** @type {RegExpMatchArray | null} */
    const part = piece.trim().match(DAY_PART);
    if (!part) return null;
    if (part[1] === 'PH') {
      if (part[2]) return null;
      holiday = true;
      continue;
    }
    /** @type {number} */
    const from = DAY_CODES.indexOf(part[1]);
    /** @type {number} */
    const to = part[3] ? DAY_CODES.indexOf(part[3]) : from;
    for (let step = 0; step < 7; step += 1) {
      /** @type {number} */
      const day = (from + step) % 7;
      days.add(day);
      if (day === to) break;
    }
  }
  return { days: [...days].sort((a, b) => a - b), holiday };
}

/**
 * Read a list of days of the year such as "Dec 24-26", "Aug 01-Aug 20", "Jan-Jun" or "2026 Dec 25-2027 Jan 01".
 * @param {string} text The selector, items separated by ",".
 * @returns {{ranges: DateRange[], days: boolean} | null} The ranges and whether one of them names days (not whole
 *   months); null when the text is not such a list or names an impossible day.
 */
function readDates(text) {
  /** @type {DateRange[]} */
  const ranges = [];
  /** @type {boolean} */
  let days = false;
  for (const piece of text.split(',')) {
    /** @type {RegExpMatchArray | null} */
    const part = piece.trim().match(DATE_ITEM);
    if (!part) return null;
    /** @type {number} */
    const fromMonth = MONTH_CODES.indexOf(part[2]) + 1;
    /** @type {boolean} */
    const named = Boolean(part[3]);
    if (part[5] && Boolean(part[6]) !== named) return null;
    if (part[7] && !named) return null;
    if (part[4] && !part[1]) return null;
    /** @type {number} */
    const toMonth = part[5] ? MONTH_CODES.indexOf(part[5]) + 1 : fromMonth;
    /** @type {number} */
    const fromDay = named ? Number(part[3]) : 1;
    /** @type {number} */
    const toDay = part[6] ? Number(part[6]) : part[7] ? Number(part[7]) : named ? fromDay : MONTH_DAYS[toMonth - 1];
    if (fromDay < 1 || fromDay > MONTH_DAYS[fromMonth - 1] || toDay < 1 || toDay > MONTH_DAYS[toMonth - 1]) return null;
    /** @type {number} */
    const fromYear = part[1] ? Number(part[1]) : 0;
    /** @type {number} */
    const toYear = part[4] ? Number(part[4]) : fromYear;
    /** @type {DateRange} */
    const range = { from: fromYear * 10000 + fromMonth * 100 + fromDay, to: toYear * 10000 + toMonth * 100 + toDay, year: fromYear > 0 };
    if (range.year && range.from > range.to) return null;
    ranges.push(range);
    days = days || named;
  }
  return { ranges, days };
}

/**
 * Read a list of time spans such as "12:00-14:30,19:00-22:30".
 * @param {string} text The spans.
 * @returns {Array<[number, number]> | null} The spans in minutes, the end moved past midnight when it is not after the
 *   start; null when one span is not of the HH:MM-HH:MM form or a time is impossible.
 */
function readTimes(text) {
  /** @type {Array<[number, number]>} */
  const spans = [];
  for (const piece of text.split(',')) {
    /** @type {RegExpMatchArray | null} */
    const part = piece.trim().match(TIME_SPAN);
    if (!part) return null;
    /** @type {number} */
    const fromH = Number(part[1]);
    /** @type {number} */
    const fromM = Number(part[2]);
    /** @type {number} */
    const toH = Number(part[3]);
    /** @type {number} */
    const toM = Number(part[4]);
    if (fromH > 24 || toH > 48 || fromM > 59 || toM > 59) return null;
    /** @type {number} */
    const from = fromH * 60 + fromM;
    /** @type {number} */
    let to = toH * 60 + toM;
    if (to <= from) to += 1440;
    if (to - from > 1440) return null;
    spans.push([from, to]);
  }
  return spans;
}

/**
 * Take time gaps out of a day's spans.
 * @param {Array<[number, number]>} spans The day's spans, in minutes.
 * @param {Array<[number, number]>} gaps The spans to remove.
 * @returns {Array<[number, number]>} What is left, in order, empty pieces dropped.
 */
function cutSpans(spans, gaps) {
  /** @type {Array<[number, number]>} */
  let left = spans.map(([from, to]) => /** @type {[number, number]} */ ([from, to]));
  for (const [gapFrom, gapTo] of gaps) {
    /** @type {Array<[number, number]>} */
    const next = [];
    for (const [from, to] of left) {
      if (gapTo <= from || gapFrom >= to) {
        next.push([from, to]);
        continue;
      }
      if (gapFrom > from) next.push([from, gapFrom]);
      if (gapTo < to) next.push([gapTo, to]);
    }
    left = next;
  }
  return left;
}

/**
 * Split a string into rules: at ";" always, and at a "," that ends a whole rule (time spans, "off" or "closed") and is
 * followed by selectors (an additional rule, which adds to the days it names instead of replacing them), never at
 * the "," between two time spans, two weekdays or two dates.
 * @param {string} text The whole opening_hours value.
 * @returns {Array<{text: string, add: boolean}>} The rules, trimmed, empty ones left out; add is true for a rule
 *   that came after a ",".
 */
function splitRules(text) {
  /** @type {Array<{text: string, add: boolean}>} */
  const rules = [];
  for (const chunk of text.split(';')) {
    /** @type {string[]} */
    const parts = [];
    for (const piece of chunk.split(',')) {
      /** @type {string} */
      const trimmed = piece.trim();
      if (parts.length && RULE_END.test(parts[parts.length - 1]) && RULE_START.test(trimmed)) parts.push(trimmed);
      else if (parts.length) parts[parts.length - 1] += `,${piece}`;
      else parts.push(piece);
    }
    parts.forEach((part, index) => {
      if (part.trim()) rules.push({ text: part.trim(), add: index > 0 });
    });
  }
  return rules;
}

/**
 * Read one rule: its selectors (years, days of the year, weekdays and PH) and what it does.
 * @param {string} text The rule, trimmed.
 * @param {boolean} add True for an additional rule (after a ",").
 * @returns {Rule | null} The rule; null when a part of it is of a form this reader does not know.
 */
function readRule(text, add) {
  /** @type {RegExpMatchArray | null} */
  const start = text.match(BODY_START);
  if (!start || start.index === undefined) return null;
  /** @type {string} */
  let selector = text.slice(0, start.index).trim().replace(/:$/, '').trim();
  /** @type {string} */
  let body = text.slice(start.index).trim();
  /** @type {{days: number[], holiday: boolean} | null} */
  let days = null;
  /** @type {RegExpMatchArray | null} */
  const dayList = selector.match(DAY_LIST);
  if (dayList) {
    days = readDays(dayList[1]);
    if (!days) return null;
    selector = selector.slice(0, selector.length - dayList[1].length).trim().replace(/:$/, '').trim();
  }
  /** @type {[number, number] | null} */
  let years = null;
  /** @type {{ranges: DateRange[], days: boolean} | null} */
  let dates = null;
  /** @type {RegExpMatchArray | null} */
  const yearOnly = selector.match(/^(\d{4})(?:\s*-\s*(\d{4}))?$/);
  if (yearOnly) years = [Number(yearOnly[1]), Number(yearOnly[2] || yearOnly[1])];
  else if (selector) {
    dates = readDates(selector);
    if (!dates) return null;
  }
  if (body === '24/7') body = '00:00-24:00';
  /** @type {'set' | 'off' | 'cut'} */
  let kind = 'set';
  /** @type {Array<[number, number]> | null} */
  let spans = [];
  if (body === 'off' || body === 'closed') kind = 'off';
  else {
    /** @type {RegExpMatchArray | null} */
    const cut = body.match(/^(.+?)\s+(?:off|closed)$/);
    if (cut) kind = 'cut';
    spans = readTimes(cut ? cut[1] : body);
  }
  if (!spans) return null;
  return {
    text,
    add,
    years,
    dates: dates ? dates.ranges : null,
    days: days && days.days.length ? days.days : days && days.holiday ? [] : null,
    holiday: Boolean(days && days.holiday),
    dated: Boolean(dates && (dates.days || kind === 'off')),
    kind,
    spans,
  };
}

/**
 * Parse an OSM opening_hours value.
 * @param {unknown} value The raw tag value.
 * @returns {Hours} The rules and the ordinary week, or {ok: false} with the raw text when the value uses a form this
 *   reader does not know, or only speaks of public holidays (or is empty).
 */
export function parseHours(value) {
  /** @type {string} */
  const raw = typeof value === 'string' ? value.trim() : '';
  /** @type {Hours} */
  const fail = { ok: false, raw };
  if (!raw || raw.includes('||') || raw.includes('"')) return fail;
  if (raw === '24/7') {
    /** @type {Week} */
    const all = emptyWeek().map(() => /** @type {Array<[number, number]>} */ ([[0, 1440]]));
    return { ok: true, always: true, week: all, rules: [], dated: [], holidays: false };
  }
  /** @type {Rule[]} */
  const rules = [];
  for (const { text, add } of splitRules(raw)) {
    /** @type {Rule | null} */
    const rule = readRule(text, add);
    if (!rule) return fail;
    rules.push(rule);
  }
  if (!rules.some((rule) => !(rule.holiday && rule.days && !rule.days.length))) return fail;
  /** @type {Week} */
  const week = emptyWeek();
  for (let day = 0; day < 7; day += 1) {
    week[day] = applyRules(rules.filter((rule) => !rule.years && !rule.dates), (rule) => (rule.days === null || rule.days.includes(day) ? 'plain' : null)).spans;
  }
  return {
    ok: true,
    always: false,
    week,
    rules,
    dated: rules.filter((rule) => rule.years || rule.dates).map((rule) => rule.text),
    holidays: rules.some((rule) => rule.holiday),
  };
}

/**
 * Apply rules in order to one day: a matching rule replaces the day's spans (or, after ",", adds to them; with
 * "... off" after times, cuts them out).
 * @param {Rule[]} rules The rules, in the order of the string.
 * @param {(rule: Rule) => 'plain' | 'special' | null} test Tests a rule against the day: null when it does not
 *   match, 'special' when it matches as a holiday or date rule, 'plain' otherwise.
 * @returns {{spans: Array<[number, number]>, special: boolean}} The day's spans, and whether a special rule made them.
 */
function applyRules(rules, test) {
  /** @type {Array<[number, number]>} */
  let spans = [];
  /** @type {boolean} */
  let special = false;
  for (const rule of rules) {
    /** @type {'plain' | 'special' | null} */
    const hit = test(rule);
    if (!hit) continue;
    /** @type {Array<[number, number]>} */
    const fresh = rule.spans.map(([from, to]) => /** @type {[number, number]} */ ([from, to]));
    if (rule.kind === 'off') {
      spans = [];
      special = hit === 'special';
    } else if (rule.kind === 'cut') {
      spans = cutSpans(spans, fresh);
      special = special || hit === 'special';
    } else if (rule.add) {
      spans = [...spans, ...fresh].sort((a, b) => a[0] - b[0]);
      special = special || hit === 'special';
    } else {
      spans = fresh;
      special = hit === 'special';
    }
  }
  return { spans, special };
}

/**
 * Tell whether a date lies in a range of days of the year.
 * @param {DateRange} range The range.
 * @param {CalendarDate} date The date.
 * @returns {boolean} True when the date is inside, both ends included.
 */
function inRange(range, date) {
  /** @type {number} */
  const key = (range.year ? date.year * 10000 : 0) + date.month * 100 + date.day;
  return range.from <= range.to ? key >= range.from && key <= range.to : key >= range.from || key <= range.to;
}

/**
 * Give the hours of a parsed schedule on one date, public holidays and date rules included.
 * @param {Hours} hours What parseHours() gave.
 * @param {CalendarDate} date The date in Paris.
 * @returns {DayHours} The spans of that date, its public holiday (or null) and whether a holiday or date rule set
 *   them; no spans when the hours could not be read.
 */
export function hoursOn(hours, date) {
  /** @type {HolidayKey | null} */
  const holiday = holidayOn(date);
  if (!hours.ok) return { spans: [], holiday, special: false };
  if (hours.always) return { spans: [[0, 1440]], holiday, special: false };
  /** @type {number} */
  const weekday = weekdayOf(date);
  /** @type {{spans: Array<[number, number]>, special: boolean}} */
  const day = applyRules(hours.rules, (rule) => {
    if (rule.years && (date.year < rule.years[0] || date.year > rule.years[1])) return null;
    if (rule.dates && !rule.dates.some((range) => inRange(range, date))) return null;
    /** @type {boolean} */
    const byHoliday = rule.holiday && holiday !== null;
    if (rule.days !== null && !rule.days.includes(weekday) && !byHoliday) return null;
    return byHoliday || rule.dated ? 'special' : 'plain';
  });
  return { spans: day.spans, holiday, special: day.special };
}

/**
 * Follow a span that ends at midnight into the days after it, when the next day opens at 00:00: "Mo 11:00-24:00;
 * Tu 00:00-02:00" stays open on Monday until 02:00, and a whole week of 00:00-24:00 never closes.
 * @param {(offset: number) => Array<[number, number]>} spansOf Gives the spans of the day so many days after the span's.
 * @param {number} to The end of the span in minutes after that day's midnight.
 * @returns {number | null} The end in minutes after that day's midnight (past 1440 when carried); null when the chain
 *   runs on for a whole week.
 */
function carriedEnd(spansOf, to) {
  /** @type {number} */
  let end = to;
  for (let step = 1; step <= 7; step += 1) {
    if (end !== 1440 * step) return end;
    /** @type {[number, number] | undefined} */
    const next = spansOf(step).find(([from]) => from === 0);
    if (!next) return end;
    end = 1440 * step + next[1];
  }
  return null;
}

/**
 * Tell whether a parsed schedule is open at a moment, and when it closes or next opens. A span that runs past
 * midnight keeps the place open in the first hours of the next day. With a date, public holidays and date rules count
 * and the next opening is looked for up to HORIZON days ahead; without one, the ordinary week is used.
 * @param {Hours} hours What parseHours() gave.
 * @param {number} day The weekday, 0 = Monday.
 * @param {number} minutes Minutes after midnight, 0 to 1439.
 * @param {CalendarDate} [date] The date in Paris (its weekday must be day).
 * @returns {HoursState | null} The state; null when the hours could not be read (the caller must not guess).
 */
export function hoursAt(hours, day, minutes, date) {
  if (!hours.ok) return null;
  /** @type {Map<number, DayHours>} */
  const seen = new Map();
  /** @type {(offset: number) => DayHours} */
  const dayAt = (offset) => {
    /** @type {DayHours | undefined} */
    let known = seen.get(offset);
    if (!known) {
      known = date ? hoursOn(hours, addDays(date, offset)) : { spans: hours.week[(((day + offset) % 7) + 7) % 7], holiday: null, special: false };
      seen.set(offset, known);
    }
    return known;
  };
  /** @type {DayHours} */
  const today = dayAt(0);
  if (hours.always) return { open: true, until: null, next: null, holiday: null, special: false };
  for (const [, to] of dayAt(-1).spans) {
    if (to > 1440 && minutes < to - 1440) return { open: true, until: to - 1440, next: null, holiday: null, special: false };
  }
  /** @type {{holiday: HolidayKey | null, special: boolean}} */
  const basis = { holiday: today.holiday, special: today.special };
  for (const [from, to] of today.spans) {
    if (minutes >= from && minutes < to) return { open: true, until: carriedEnd((offset) => dayAt(offset).spans, to), next: null, ...basis };
  }
  /** @type {number} */
  const horizon = date ? HORIZON : 8;
  for (let ahead = 0; ahead < horizon; ahead += 1) {
    /** @type {Array<[number, number]>} */
    const later = dayAt(ahead).spans.filter(([from]) => ahead > 0 || from > minutes);
    if (later.length) return { open: false, until: null, next: { day: (day + ahead) % 7, at: Math.min(...later.map(([from]) => from)), ahead }, ...basis };
  }
  return { open: false, until: null, next: null, ...basis };
}

/**
 * Write a minute count as a clock time.
 * @param {number} minutes Minutes after midnight; values past 1440 wrap to the next day.
 * @returns {string} For example "02:00".
 */
export function clockOf(minutes) {
  /** @type {number} */
  const wrapped = ((minutes % 1440) + 1440) % 1440;
  return `${String(Math.floor(wrapped / 60)).padStart(2, '0')}:${String(wrapped % 60).padStart(2, '0')}`;
}

/**
 * Name what makes a date's hours unusual, for the week rows and the open line: the public holiday, else "特别安排"
 * when a date rule set them.
 * @param {DayHours} day The hours of the date (hoursOn()).
 * @returns {string} For example "元旦" or "特别安排"; empty on an ordinary day.
 */
export function dayNote(day) {
  if (day.holiday) return t(`holiday.${day.holiday}`);
  return day.special ? t('hours.special') : '';
}

/**
 * Write the spans of one day for the week rows.
 * @param {Array<[number, number]>} spans The day's spans.
 * @returns {string} For example "12:00–14:30、19:00–22:30", or "休息" for none.
 */
export function spansText(spans) {
  return spans.length ? spans.map(([from, to]) => `${clockOf(from)}–${to === 1440 ? '24:00' : clockOf(to)}`).join(listSep()) : t('hours.closed');
}

/**
 * Write the week of a parsed schedule as rows for the venue page, joining neighbouring days with the same hours, and
 * say which days each row covers (so the page can mark today's row). With a date, the rows are those of the real week
 * (Monday to Sunday) around it: holidays and date rules count, and a row carries the note of its days (the holiday's
 * name, or "特别安排"), so only days with the same hours and the same note are joined. Without one, the ordinary week.
 * @param {Hours} hours What parseHours() gave.
 * @param {CalendarDate} [date] A date of the week to show, in Paris (usually today).
 * @returns {Array<{days: string, times: string, from: number, to: number, note: string}>} For example
 *   [{days: '周一至周五', times: '12:00–14:30、19:00–22:30', from: 0, to: 4, note: ''}]; from and to are weekdays
 *   (0 = Monday); empty when the hours could not be read.
 */
export function weekRows(hours, date) {
  if (!hours.ok) return [];
  /** @type {DayHours[]} */
  const days = date
    ? Array.from({ length: 7 }, (_, index) => hoursOn(hours, addDays(date, index - weekdayOf(date))))
    : hours.week.map((spans) => ({ spans, holiday: null, special: false }));
  /** @type {string[]} */
  const notes = days.map(dayNote);
  if (hours.always && !notes.some(Boolean)) return [{ days: t('hours.everyDay'), times: t('hours.allDay'), from: 0, to: 6, note: '' }];
  /** @type {string[]} */
  const texts = days.map((day) => (hours.always ? t('hours.allDay') : spansText(day.spans)));
  /** @type {Array<{days: string, times: string, from: number, to: number, note: string}>} */
  const rows = [];
  /** @type {number} */
  let start = 0;
  for (let day = 1; day <= 7; day += 1) {
    if (day < 7 && texts[day] === texts[start] && notes[day] === notes[start]) continue;
    /** @type {number} */
    const end = day - 1;
    /** @type {string} */
    const label = start === 0 && end === 6 ? t('hours.everyDay') : start === end ? weekdayName(start) : end === start + 1 ? `${weekdayName(start)}${listSep()}${weekdayName(end)}` : t('hours.range', { from: weekdayName(start), to: weekdayName(end) });
    rows.push({ days: label, times: texts[start], from: start, to: end, note: notes[start] });
    start = day;
  }
  return rows;
}

/**
 * Write the week of a parsed schedule as lines for the venue page, joining neighbouring days with the same hours.
 * @param {Hours} hours What parseHours() gave.
 * @returns {Array<{days: string, times: string}>} For example [{days: '周一至周五', times: '12:00–14:30、19:00–22:30'},
 *   {days: '周六、周日', times: '休息'}]; empty when the hours could not be read.
 */
export function weekLines(hours) {
  return weekRows(hours).map((row) => ({ days: row.days, times: row.times }));
}
