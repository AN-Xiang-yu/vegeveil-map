/**
 * The languages of the interface: Chinese, French and English. Every screen asks t() for its words, and the helpers
 * below write numbers, distances, minutes, clock times and dates the way each language does.
 * Names that belong to the data are never translated: restaurant names, street names, line and station names are
 * shown as the data writes them.
 * The language is fixed when the page loads (see detectLang); a switch in 我的 saves the choice and reloads the page,
 * so every screen, including the words computed when a module loads, starts again in the new language.
 */

import { STRINGS as ZH } from './i18n/zh.js';
import { STRINGS as FR } from './i18n/fr.js';
import { STRINGS as EN } from './i18n/en.js';

/**
 * @typedef {'zh' | 'fr' | 'en'} Lang
 * @typedef {string | {one: string, other: string}} Entry One string of a table: plain text, or the two forms of a
 *   counted phrase (the form is chosen by the number given as the n parameter).
 * @typedef {Record<string, Entry>} Table
 * @typedef {Record<string, string | number>} Params
 */

/**
 * The languages the interface speaks, in the order of the switch in 我的.
 * @type {Lang[]}
 */
export const LANGS = ['zh', 'fr', 'en'];

/**
 * The name of each language in that language, for the switch (each label is written in its own language).
 * @type {Record<Lang, string>}
 */
export const LANG_NAMES = { zh: '中文', fr: 'Français', en: 'English' };

/**
 * The language tags of each language, for the lang attribute of the page.
 * @type {Record<Lang, string>}
 */
export const LANG_TAGS = { zh: 'zh-CN', fr: 'fr-FR', en: 'en-GB' };

/**
 * The string tables by language. Every table has the same keys (dev/test-i18n.mjs checks it).
 * @type {Record<Lang, Table>}
 */
export const TABLES = { zh: ZH, fr: FR, en: EN };

/**
 * Where the app saves its state on the device (the same key as js/store.js); the language is its `lang` field.
 * @type {string}
 */
const STORAGE_KEY = 'veggie-map:v1';

/**
 * Tell whether a value is one of the languages.
 * @param {unknown} value Any value.
 * @returns {boolean} True for 'zh', 'fr' or 'en'.
 */
export function isLang(value) {
  return typeof value === 'string' && /** @type {string[]} */ (LANGS).includes(value);
}

/**
 * Pick the language for a browser language tag: fr* gives French, zh* Chinese, anything else English.
 * @param {string} tag A tag such as "fr-FR", "zh-Hans-CN" or "en-US".
 * @returns {Lang} The language.
 */
export function langOfTag(tag) {
  /** @type {string} */
  const lower = String(tag || '').toLowerCase();
  if (lower.startsWith('fr')) return 'fr';
  if (lower.startsWith('zh')) return 'zh';
  return 'en';
}

/**
 * Work out the language to start in: the `lang` of the address (used when the device cannot save), then the choice
 * saved on this device, then the browser's language. Outside a browser (the tests in dev/) it is Chinese, the
 * language the prototype was written in.
 * @returns {Lang} The language.
 */
export function detectLang() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return 'zh';
  try {
    /** @type {string | null} */
    const asked = new URL(window.location.href).searchParams.get('lang');
    if (isLang(asked)) return /** @type {Lang} */ (asked);
  } catch (error) {
    /* no usable address: go on with the saved choice */
  }
  try {
    /** @type {unknown} */
    const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '{}');
    /** @type {unknown} */
    const picked = saved && typeof saved === 'object' ? /** @type {Record<string, unknown>} */ (saved).lang : '';
    if (isLang(picked)) return /** @type {Lang} */ (picked);
  } catch (error) {
    /* no storage on this device, or a broken save: go on with the browser's language */
  }
  /** @type {string} */
  const tag = typeof navigator !== 'undefined' && navigator.language ? navigator.language : '';
  return langOfTag(tag);
}

/** @type {Lang} */
let current = detectLang();

/**
 * Name the language the interface speaks now.
 * @returns {Lang} The language.
 */
export function currentLang() {
  return current;
}

/**
 * Use another language from now on (the page sets it once at load; the tests switch it to check each table). It sets
 * the lang attribute of the page too. Words already on screen are not redrawn: the app reloads instead.
 * @param {string} code 'zh', 'fr' or 'en'; anything else is ignored.
 * @returns {Lang} The language now in use.
 */
export function useLang(code) {
  if (isLang(code)) current = /** @type {Lang} */ (code);
  if (typeof document !== 'undefined' && document.documentElement) document.documentElement.lang = LANG_TAGS[current];
  return current;
}

/**
 * Put the parameters into a string: every {name} becomes the value of that parameter; a name without a value stays.
 * @param {string} text The string with its {name} slots.
 * @param {Params} params The values.
 * @returns {string} The text.
 */
function fill(text, params) {
  return text.replace(/\{(\w+)\}/g, (slot, name) => (Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : slot));
}

/** @type {Map<Lang, Intl.PluralRules | null>} */
const pluralRules = new Map();

/**
 * Tell which form of a counted phrase a number takes in a language: French counts 0 and 1 as one ("0 plat",
 * "1 plat"), English only 1 ("0 dishes", "1 dish").
 * @param {Lang} code The language.
 * @param {number} n The number.
 * @returns {'one' | 'other'} The form.
 */
export function pluralForm(code, n) {
  if (!pluralRules.has(code)) {
    try {
      pluralRules.set(code, new Intl.PluralRules(LANG_TAGS[code]));
    } catch (error) {
      pluralRules.set(code, null);
    }
  }
  /** @type {Intl.PluralRules | null | undefined} */
  const rules = pluralRules.get(code);
  if (rules) return rules.select(n) === 'one' ? 'one' : 'other';
  if (code === 'fr') return Math.abs(n) < 2 ? 'one' : 'other';
  return n === 1 ? 'one' : 'other';
}

/**
 * Give the words of a key in the current language, with its parameters put in. A counted phrase takes the form
 * that fits params.count, or params.n when no count is given (without either it takes the form other). A key missing from the current table falls back to Chinese, then to the key itself.
 * @param {string} key A key of the tables, for example "dock.map".
 * @param {Params} [params] The values of the {name} slots.
 * @returns {string} The words.
 */
export function t(key, params = {}) {
  return tIn(current, key, params);
}

/**
 * Give the words of a key in a given language (t() for the current one).
 * @param {Lang} code The language.
 * @param {string} key A key of the tables.
 * @param {Params} [params] The values of the {name} slots.
 * @returns {string} The words.
 */
export function tIn(code, key, params = {}) {
  /** @type {Table} */
  const table = TABLES[code] || ZH;
  /** @type {Entry | undefined} */
  const entry = Object.prototype.hasOwnProperty.call(table, key) ? table[key] : Object.prototype.hasOwnProperty.call(ZH, key) ? ZH[key] : undefined;
  if (entry === undefined) return key;
  if (typeof entry === 'string') return fill(entry, params);
  /** @type {string | number | undefined} */
  const counted = params.count !== undefined ? params.count : params.n;
  /** @type {number} */
  const n = Number(counted);
  return fill(entry[counted !== undefined && Number.isFinite(n) ? pluralForm(code, n) : 'other'], params);
}

/**
 * Give a counted phrase: t() with n set, written with the number style of the language.
 * @param {string} key A key whose entry may have the two forms one and other.
 * @param {number} n The count.
 * @param {Params} [params] Other values of the {name} slots.
 * @returns {string} For example "2 plats" or "2 道".
 */
export function tn(key, n, params = {}) {
  return t(key, { ...params, n: formatNumber(n), count: n });
}

/**
 * Tell whether a key exists in the tables.
 * @param {string} key A key.
 * @returns {boolean} True when the Chinese table has it (every table has the same keys).
 */
export function hasKey(key) {
  return Object.prototype.hasOwnProperty.call(ZH, key);
}

/**
 * Write a number the way the language does: French uses a comma for decimals and a narrow no-break space between
 * thousands; English and Chinese a dot and no thousands separator under 10 000.
 * @param {number} value The number.
 * @param {number} [digits] Decimals to keep (0 by default).
 * @returns {string} For example "1,4" in French, "1.4" in English.
 */
export function formatNumber(value, digits = 0) {
  /** @type {number} */
  const number = Number(value);
  if (!Number.isFinite(number)) return '';
  /** @type {string} */
  const fixed = number.toFixed(digits);
  /** @type {[string, string]} */
  const [whole, part] = /** @type {[string, string]} */ ([fixed.split('.')[0], fixed.split('.')[1] || '']);
  /** @type {string} */
  const sign = whole.startsWith('-') ? '-' : '';
  /** @type {string} */
  const digitsOnly = sign ? whole.slice(1) : whole;
  /** @type {string} */
  const grouped = current === 'fr' && digitsOnly.length > 4
    ? digitsOnly.replace(/\B(?=(\d{3})+(?!\d))/g, '\u202f')
    : current === 'en' && digitsOnly.length > 4 ? digitsOnly.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : digitsOnly;
  return `${sign}${grouped}${part ? (current === 'fr' ? ',' : '.') + part : ''}`;
}

/**
 * Write a distance: metres rounded to ten under 950 m, kilometres with one decimal from there.
 * @param {number} meters The distance in metres.
 * @returns {string} For example "400 m" or "1,4 km" in French, "1.4 km" in English, "400 米" or "1.4 公里" in Chinese.
 */
export function formatDistance(meters) {
  /** @type {number} */
  const value = Number(meters);
  if (!Number.isFinite(value)) return '';
  if (value < 950) return t('fmt.meters', { n: formatNumber(Math.round(value / 10) * 10) });
  return t('fmt.km', { n: formatNumber(value / 1000, 1) });
}

/**
 * Split a distance into its number and its unit, for large type.
 * @param {number} meters The distance in metres.
 * @returns {{value: string, unit: string}} For example {value: '1,4', unit: 'km'}.
 */
export function distanceParts(meters) {
  /** @type {number} */
  const value = Number(meters);
  if (!Number.isFinite(value)) return { value: '', unit: '' };
  if (value < 950) return { value: formatNumber(Math.round(value / 10) * 10), unit: t('fmt.unit.m') };
  return { value: formatNumber(value / 1000, 1), unit: t('fmt.unit.km') };
}

/**
 * Write a number of minutes.
 * @param {number} minutes The minutes (rounded).
 * @returns {string} For example "12 min" in French and English, "12 分钟" in Chinese.
 */
export function formatMinutes(minutes) {
  return t('fmt.minutes', { n: formatNumber(Math.round(Number(minutes) || 0)) });
}

/**
 * Write a clock time on the 24-hour clock (French, Chinese and, for a Paris audience, English too).
 * @param {number} minutes Minutes after midnight; past 1440 runs into the next day and 1440 itself reads 24:00.
 * @returns {string} For example "19:40".
 */
export function formatClock(minutes) {
  /** @type {number} */
  const value = Math.max(0, Math.round(Number(minutes) || 0));
  if (value === 1440) return '24:00';
  /** @type {number} */
  const inDay = value % 1440;
  return `${String(Math.floor(inDay / 60)).padStart(2, '0')}:${String(inDay % 60).padStart(2, '0')}`;
}

/**
 * Name a day of the week, Monday first as in the opening hours (0 Monday ... 6 Sunday).
 * @param {number} day 0 to 6.
 * @param {boolean} [long] The whole name ("lundi", "Monday", "周一") instead of the short one ("lun.", "Mon").
 * @returns {string} The name.
 */
export function weekdayName(day, long = false) {
  return t(`fmt.day${long ? 'Long' : ''}.${((Math.round(day) % 7) + 7) % 7}`);
}

/**
 * Write a date: day and month, with the weekday when given and the year when it is not this one.
 * @param {{year: number, month: number, day: number, weekday?: number}} when The date; weekday 0 Monday ... 6 Sunday.
 * @param {{year?: boolean}} [options] year: write the year.
 * @returns {string} For example "26 déc." in French, "26 Dec" in English, "12 月 26 日" in Chinese, with the weekday
 *   first in French and English ("sam. 26 déc.") and last in Chinese ("12 月 26 日 周六").
 */
export function formatDate(when, options = {}) {
  /** @type {string} */
  const month = t(`fmt.month.${Math.min(12, Math.max(1, Math.round(when.month)))}`);
  /** @type {string} */
  const base = t(options.year ? 'fmt.dateYear' : 'fmt.date', { day: when.day, month, monthNumber: when.month, year: when.year });
  if (when.weekday === undefined) return base;
  return t('fmt.dateWeekday', { date: base, weekday: weekdayName(when.weekday) });
}

/**
 * Join a list of words the way the language does: "、" in Chinese, commas and a last "et" or "and" in French and
 * English.
 * @param {string[]} items The words.
 * @returns {string} For example "麸质、坚果" or "gluten et noix".
 */
export function listJoin(items) {
  /** @type {string[]} */
  const words = items.filter((item) => item !== '');
  if (current === 'zh') return words.join('、');
  if (words.length < 2) return words.join('');
  return `${words.slice(0, -1).join(', ')} ${t('fmt.and')} ${words[words.length - 1]}`;
}

/**
 * Give the separator of a plain list of words without "and": "、" in Chinese, ", " in French and English.
 * @returns {string} The separator.
 */
export function listSep() {
  return current === 'zh' ? '、' : ', ';
}

/**
 * Write an ordinal number the way the language does, for an arrondissement of Paris: "11" in Chinese (the counter
 * goes in the sentence), "1er" and "11e" in French, "1st" and "11th" in English.
 * @param {number} n The number.
 * @returns {string} The ordinal.
 */
export function ordinal(n) {
  /** @type {number} */
  const value = Math.round(Number(n) || 0);
  if (current === 'fr') return value === 1 ? '1er' : `${value}e`;
  if (current === 'en') {
    /** @type {number} */
    const tens = value % 100;
    /** @type {string} */
    const suffix = tens >= 11 && tens <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][value % 10] || 'th';
    return `${value}${suffix}`;
  }
  return String(value);
}

/**
 * Quote words the way the language does: “…” in Chinese and English, « … » in French.
 * @param {string} text The words.
 * @returns {string} The quoted words.
 */
export function quote(text) {
  return t('fmt.quote', { text });
}

/**
 * Put the words of the interface into the fixed markup of index.html: an element with data-i18n="key" gets the words
 * of that key as its text; data-i18n-attr="aria-label:key; content:key2" sets attributes.
 * @param {Document | Element} root Where to look.
 * @returns {void}
 */
export function translateStatic(root) {
  for (const element of root.querySelectorAll('[data-i18n]')) {
    element.textContent = t(element.getAttribute('data-i18n') || '');
  }
  for (const element of root.querySelectorAll('[data-i18n-attr]')) {
    for (const pair of String(element.getAttribute('data-i18n-attr') || '').split(';')) {
      /** @type {string[]} */
      const [attribute, key] = pair.split(':').map((part) => part.trim());
      if (attribute && key) element.setAttribute(attribute, t(key));
    }
  }
}

useLang(current);
