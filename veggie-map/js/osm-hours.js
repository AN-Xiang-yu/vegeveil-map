/**
 * A small, strict reader of OpenStreetMap opening_hours strings, for real venues.
 *
 * It understands the common forms only: rules separated by ";" (a later rule replaces the days it names), optional
 * weekday selectors (Mo, Mo-Fr, Sa,Su, Fr-Mo across the week's end), time spans separated by "," (HH:MM-HH:MM, an end
 * past midnight such as 19:00-02:00 or 18:00-26:00 runs into the next day), "off" / "closed", "24/7", a break such
 * as "Mo-Fr 15:00-18:30 closed" (taken out of the hours earlier rules gave those days), and a bare
 * weekday list followed by another rule after "," (an additional rule, as in "Mo-Fr 10:00-19:00, Sa 10:00-18:00",
 * which adds to the days it names). Public-holiday rules
 * ("PH off", "PH 10:00-14:00") are ignored, since the prototype does not know the holidays. Anything else (months,
 * dates, weeks, school holidays, sunrise, open ends "+", comments, "||" fallbacks, "12h-14h") makes the whole string
 * unreadable: the caller then shows the raw text ("营业时间只有文字说明") and never guesses.
 *
 * Days are numbered 0 = Monday ... 6 = Sunday; times are minutes after midnight. No DOM; the week rows are written in
 * the language of the interface (js/i18n.js).
 */

import { t, weekdayName, listSep } from './i18n.js';

/**
 * @typedef {Array<Array<[number, number]>>} Week Seven lists (Monday first) of [from, to] minute spans; to may exceed
 *   1440 when a span runs past midnight.
 * @typedef {{ok: true, always: boolean, week: Week} | {ok: false, raw: string}} Hours What parseHours() gives.
 * @typedef {{open: boolean, until: number | null, next: {day: number, at: number} | null}} HoursState Whether the
 *   place is open at a moment; until: minutes after midnight of that day when it closes (may exceed 1440); next: the
 *   next opening within the coming seven days.
 */

/** @type {string[]} */
const DAY_CODES = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

/** @type {RegExp} */
const TIME_SPAN = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/;

/** @type {RegExp} */
const DAY_PART = /^(Mo|Tu|We|Th|Fr|Sa|Su|PH)(\s*-\s*(Mo|Tu|We|Th|Fr|Sa|Su))?$/;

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
 * Read a weekday selector such as "Mo-Fr,Su" or "PH".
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
 * Split a string into rules: at ";" always, and at a "," that is followed by a weekday selector and time spans
 * (an additional rule, which adds to the days it names instead of replacing them), never at the "," between two
 * time spans.
 * @param {string} text The whole opening_hours value.
 * @returns {Array<{text: string, add: boolean}>} The rules, trimmed, empty ones left out; add is true for a rule
 *   that came after a ",".
 */
function splitRules(text) {
  /** @type {Array<{text: string, add: boolean}>} */
  const rules = [];
  for (const chunk of text.split(';')) {
    /** @type {string[]} */
    const parts = chunk.split(/(?<=\d|\boff|\bclosed)\s*,(?=\s*(?:Mo|Tu|We|Th|Fr|Sa|Su|PH)\b(?:\s*-\s*\w\w)?(?:\s*,\s*(?:Mo|Tu|We|Th|Fr|Sa|Su|PH)(?:\s*-\s*\w\w)?)*\s*:?\s+(?:\d|off\b|closed\b))/);
    parts.forEach((part, index) => {
      if (part.trim()) rules.push({ text: part.trim(), add: index > 0 });
    });
  }
  return rules;
}

/**
 * Parse an OSM opening_hours value.
 * @param {unknown} value The raw tag value.
 * @returns {Hours} The weekly schedule, or {ok: false} with the raw text when the value uses a form this reader does
 *   not know (or is empty).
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
    return { ok: true, always: true, week: all };
  }
  /** @type {Week} */
  const week = emptyWeek();
  /** @type {boolean} */
  let anyRule = false;
  for (const { text: rule, add } of splitRules(raw)) {
    /** @type {RegExpMatchArray | null} */
    const shape = rule.match(/^(?:([A-Za-z]{2}(?:\s*-\s*[A-Za-z]{2})?(?:\s*,\s*[A-Za-z]{2}(?:\s*-\s*[A-Za-z]{2})?)*)\s*:?\s+)?(.+)$/);
    /** @type {string} */
    const selector = shape && shape[1] ? shape[1] : '';
    /** @type {string} */
    let body = shape ? shape[2].trim() : rule;
    /** @type {{days: number[], holiday: boolean} | null} */
    let days = selector ? readDays(selector) : { days: [0, 1, 2, 3, 4, 5, 6], holiday: false };
    if (!selector && readDays(body)) return fail;
    if (!days) return fail;
    if (days.holiday && !days.days.length) {
      /* a rule about public holidays only: ignored, but its body must still be a known form */
      if (body !== 'off' && body !== 'closed' && !readTimes(body)) return fail;
      continue;
    }
    if (body === '24/7') body = '00:00-24:00';
    if (body === 'off' || body === 'closed') {
      for (const day of days.days) week[day] = [];
      anyRule = true;
      continue;
    }
    /** @type {RegExpMatchArray | null} */
    const cut = body.match(/^(.+?)\s+(?:off|closed)$/);
    if (cut) {
      /* "Mo-Fr 15:00-18:30 closed": a break inside hours an earlier rule gave */
      /** @type {Array<[number, number]> | null} */
      const gaps = readTimes(cut[1]);
      if (!gaps) return fail;
      for (const day of days.days) week[day] = cutSpans(week[day], gaps);
      anyRule = true;
      continue;
    }
    /** @type {Array<[number, number]> | null} */
    const spans = readTimes(body);
    if (!spans) return fail;
    for (const day of days.days) {
      /** @type {Array<[number, number]>} */
      const fresh = spans.map(([from, to]) => /** @type {[number, number]} */ ([from, to]));
      week[day] = add ? [...week[day], ...fresh].sort((a, b) => a[0] - b[0]) : fresh;
    }
    anyRule = true;
  }
  return anyRule ? { ok: true, always: false, week } : fail;
}

/**
 * Follow a span that ends at midnight into the days after it, when the next day opens at 00:00: "Mo 11:00-24:00;
 * Tu 00:00-02:00" stays open on Monday until 02:00, and a whole week of 00:00-24:00 never closes.
 * @param {Week} week The parsed week.
 * @param {number} day The weekday of the span, 0 = Monday.
 * @param {number} to The end of the span in minutes after that day's midnight.
 * @returns {number | null} The end in minutes after that day's midnight (past 1440 when carried); null when the chain
 *   runs round the whole week.
 */
function carriedEnd(week, day, to) {
  /** @type {number} */
  let end = to;
  for (let step = 1; step <= 7; step += 1) {
    if (end !== 1440 * step) return end;
    /** @type {[number, number] | undefined} */
    const next = week[(day + step) % 7].find(([from]) => from === 0);
    if (!next) return end;
    end = 1440 * step + next[1];
  }
  return null;
}

/**
 * Tell whether a parsed schedule is open at a moment, and when it closes or next opens. A span that runs past
 * midnight keeps the place open in the first hours of the next day.
 * @param {Hours} hours What parseHours() gave.
 * @param {number} day The weekday, 0 = Monday.
 * @param {number} minutes Minutes after midnight, 0 to 1439.
 * @returns {HoursState | null} The state; null when the hours could not be read (the caller must not guess).
 */
export function hoursAt(hours, day, minutes) {
  if (!hours.ok) return null;
  if (hours.always) return { open: true, until: null, next: null };
  /** @type {number} */
  const yesterday = (day + 6) % 7;
  for (const [from, to] of hours.week[yesterday]) {
    if (to > 1440 && minutes < to - 1440) return { open: true, until: to - 1440, next: null };
  }
  for (const [from, to] of hours.week[day]) {
    if (minutes >= from && minutes < to) return { open: true, until: carriedEnd(hours.week, day, to), next: null };
  }
  for (let ahead = 0; ahead < 8; ahead += 1) {
    /** @type {number} */
    const d = (day + ahead) % 7;
    /** @type {Array<[number, number]>} */
    const later = hours.week[d].filter(([from]) => ahead > 0 || from > minutes);
    if (later.length) return { open: false, until: null, next: { day: d, at: Math.min(...later.map(([from]) => from)) } };
  }
  return { open: false, until: null, next: null };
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
 * Write the week of a parsed schedule as rows for the venue page, joining neighbouring days with the same hours, and
 * say which days each row covers (so the page can mark today's row).
 * @param {Hours} hours What parseHours() gave.
 * @returns {Array<{days: string, times: string, from: number, to: number}>} For example
 *   [{days: '周一至周五', times: '12:00–14:30、19:00–22:30', from: 0, to: 4}]; from and to are weekdays (0 = Monday);
 *   empty when the hours could not be read.
 */
export function weekRows(hours) {
  if (!hours.ok) return [];
  if (hours.always) return [{ days: t('hours.everyDay'), times: t('hours.allDay'), from: 0, to: 6 }];
  /** @type {string[]} */
  const texts = hours.week.map((spans) => (spans.length ? spans.map(([from, to]) => `${clockOf(from)}–${to === 1440 ? '24:00' : clockOf(to)}`).join(listSep()) : t('hours.closed')));
  /** @type {Array<{days: string, times: string, from: number, to: number}>} */
  const rows = [];
  /** @type {number} */
  let start = 0;
  for (let day = 1; day <= 7; day += 1) {
    if (day < 7 && texts[day] === texts[start]) continue;
    /** @type {number} */
    const end = day - 1;
    /** @type {string} */
    const label = start === 0 && end === 6 ? t('hours.everyDay') : start === end ? weekdayName(start) : end === start + 1 ? `${weekdayName(start)}${listSep()}${weekdayName(end)}` : t('hours.range', { from: weekdayName(start), to: weekdayName(end) });
    rows.push({ days: label, times: texts[start], from: start, to: end });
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
