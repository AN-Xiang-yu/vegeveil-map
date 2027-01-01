/**
 * Checks of the interface languages (js/i18n.js and the tables in js/i18n/): the three tables have the same keys and
 * the same {params}, French and English carry no Chinese, the number, distance, time and date helpers write each
 * language's way, and the files already converted keep no Chinese interface text in their code. Run with
 * `node dev/test-i18n.mjs`.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as i18n from '../js/i18n.js';

/** @type {string} */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

/** @type {RegExp} */
const CJK = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;

/**
 * List the {param} names of one table entry, both plural forms together.
 * @param {string | {one: string, other: string}} entry The entry.
 * @returns {string[]} The names, sorted, without repeats.
 */
function paramsOf(entry) {
  /** @type {string} */
  const text = typeof entry === 'string' ? entry : `${entry.one} ${entry.other}`;
  return [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]))].sort();
}

/**
 * Give every text of one table entry.
 * @param {string | {one: string, other: string}} entry The entry.
 * @returns {string[]} One text, or the two plural forms.
 */
function textsOf(entry) {
  return typeof entry === 'string' ? [entry] : [entry.one, entry.other];
}

/* Chinese writes the month as a number ({monthNumber}), French and English as a word ({month}) */
/** @type {string[]} */
const DATE_KEYS = ['fmt.date', 'fmt.dateYear'];

/* the three tables */
/** @type {string[]} */
const zhKeys = Object.keys(i18n.TABLES.zh).sort();
check('the Chinese table is not empty', zhKeys.length > 500, true);
for (const code of ['fr', 'en']) {
  /** @type {Record<string, string | {one: string, other: string}>} */
  const table = i18n.TABLES[/** @type {'fr' | 'en'} */ (code)];
  check(`${code}: the same keys as Chinese`, Object.keys(table).sort(), zhKeys);
  /** @type {string[]} */
  const params = zhKeys.filter((key) => key in table && !DATE_KEYS.includes(key) && JSON.stringify(paramsOf(table[key])) !== JSON.stringify(paramsOf(i18n.TABLES.zh[key])));
  check(`${code}: the same {params} as Chinese in every entry`, params, []);
  /** @type {string[]} */
  const plural = zhKeys.filter((key) => typeof table[key] !== 'string' && JSON.stringify(paramsOf(/** @type {{one: string, other: string}} */ (table[key]).one)) !== JSON.stringify(paramsOf(/** @type {{one: string, other: string}} */ (table[key]).other)) && !['n', 'count'].some((name) => paramsOf(table[key]).includes(name)));
  check(`${code}: both plural forms use the same {params}, the count aside`, plural, []);
  /** @type {string[]} */
  const chinese = zhKeys.filter((key) => textsOf(table[key]).some((text) => /[\u3400-\u9fff]/.test(text)));
  check(`${code}: no Chinese words`, chinese, []);
  /** @type {string[]} */
  const marks = zhKeys.filter((key) => textsOf(table[key]).some((text) => /[\uff08\uff09\uff0c\uff1a\u3001\u3002]/.test(text)));
  check(`${code}: no Chinese punctuation`, marks, []);
  /** @type {string[]} */
  const empty = zhKeys.filter((key) => textsOf(table[key]).some((text) => text.trim() === '' && i18n.TABLES.zh[key] !== ''));
  check(`${code}: no empty entry where Chinese has words`, empty, []);
}
/** @type {string[]} */
const spaces = Object.entries(i18n.TABLES.fr).filter(([, entry]) => textsOf(entry).some((text) => / [:;?!»]|« /.test(text))).map(([key]) => key);
check('fr: a no-break space before : ; ? ! » and after «', spaces, []);
/** @type {string[]} */
const plainVous = Object.entries(i18n.TABLES.fr).filter(([, entry]) => textsOf(entry).some((text) => /\b(vous|votre|vos)\b/i.test(text))).map(([key]) => key);
check('fr: tutoiement throughout (no vous, votre, vos)', plainVous, []);
/** @type {string[]} */
const noOsm = Object.entries(i18n.TABLES.en).concat(Object.entries(i18n.TABLES.fr), Object.entries(i18n.TABLES.zh)).filter(([key, entry]) => key !== 'credit.osm' && textsOf(entry).some((text) => /openstreetmap|\bOSM\b/i.test(text) && !/© OpenStreetMap contributors/.test(text))).map(([key]) => key);
check('no OpenStreetMap wording beyond the bare attribution', [...new Set(noOsm)], []);

/* t(), plurals and the fallbacks */
check('the default outside a browser is Chinese', i18n.currentLang(), 'zh');
check('detectLang reads the tag of a navigator', [i18n.langOfTag('fr-CA'), i18n.langOfTag('zh-Hant-TW'), i18n.langOfTag('en-US'), i18n.langOfTag('de-DE'), i18n.langOfTag('')], ['fr', 'zh', 'en', 'en', 'en']);
check('isLang knows the three codes only', [i18n.isLang('zh'), i18n.isLang('fr'), i18n.isLang('en'), i18n.isLang('de'), i18n.isLang(undefined)], [true, true, true, false, false]);
check('the language names are written in their own language', i18n.LANG_NAMES, { zh: '中文', fr: 'Français', en: 'English' });
check('an unknown key reads as the key itself', i18n.t('no.such.key'), 'no.such.key');
check('French plurals: 0 and 1 are one', [i18n.pluralForm('fr', 0), i18n.pluralForm('fr', 1), i18n.pluralForm('fr', 2)], ['one', 'one', 'other']);
check('English plurals: only 1 is one', [i18n.pluralForm('en', 0), i18n.pluralForm('en', 1), i18n.pluralForm('en', 2)], ['other', 'one', 'other']);
check('tn picks the form and writes the number', [i18n.tIn('fr', 'list.unit', { count: 1 }), i18n.tIn('fr', 'list.unit', { count: 3 }), i18n.tIn('en', 'list.unit', { count: 1 }), i18n.tIn('en', 'list.unit', { count: 3 })], ['lieu', 'lieux', 'place', 'places']);
check('without a count, the plural form is used', [i18n.tIn('en', 'item.dish'), i18n.tIn('fr', 'item.dish')], [i18n.tIn('en', 'item.dish', { count: 2 }), i18n.tIn('fr', 'item.dish', { count: 2 })]);

/* the helpers, per language */
/**
 * Run a helper in one language and come back to Chinese.
 * @template T
 * @param {'zh' | 'fr' | 'en'} code The language.
 * @param {() => T} run The helper call.
 * @returns {T} What the helper returned.
 */
function inLang(code, run) {
  i18n.useLang(code);
  try {
    return run();
  } finally {
    i18n.useLang('zh');
  }
}
check('zh distances', inLang('zh', () => [i18n.formatDistance(400), i18n.formatDistance(1400), i18n.formatDistance(12345)]), ['400 米', '1.4 公里', '12.3 公里']);
check('fr distances', inLang('fr', () => [i18n.formatDistance(400), i18n.formatDistance(1400), i18n.formatDistance(12345)]), ['400 m', '1,4 km', '12,3 km']);
check('en distances', inLang('en', () => [i18n.formatDistance(400), i18n.formatDistance(1400), i18n.formatDistance(12345)]), ['400 m', '1.4 km', '12.3 km']);
check('short distances round to 10 m', inLang('en', () => [i18n.formatDistance(44), i18n.formatDistance(946)]), ['40 m', '950 m']);
check('large numbers', [inLang('fr', () => i18n.formatNumber(12345)), inLang('en', () => i18n.formatNumber(12345)), inLang('fr', () => i18n.formatNumber(2189))], ['12\u202f345', '12,345', '2189']);
check('minutes', [inLang('zh', () => i18n.formatMinutes(12)), inLang('fr', () => i18n.formatMinutes(12)), inLang('en', () => i18n.formatMinutes(12))], ['12 分钟', '12 min', '12 min']);
check('the 24-hour clock in every language', [inLang('zh', () => i18n.formatClock(19 * 60 + 5)), inLang('fr', () => i18n.formatClock(19 * 60 + 5)), inLang('en', () => i18n.formatClock(19 * 60 + 5)), inLang('en', () => i18n.formatClock(1440))], ['19:05', '19:05', '19:05', '24:00']);
check('dates', [inLang('zh', () => i18n.formatDate({ year: 2026, month: 12, day: 26, weekday: 5 })), inLang('fr', () => i18n.formatDate({ year: 2026, month: 12, day: 26, weekday: 5 })), inLang('en', () => i18n.formatDate({ year: 2026, month: 12, day: 26, weekday: 5 }))], ['12 月 26 日 周六', 'sam. 26 déc.', 'Sat 26 Dec']);
check('dates with the year', [inLang('fr', () => i18n.formatDate({ year: 2027, month: 1, day: 3 }, { year: true })), inLang('en', () => i18n.formatDate({ year: 2027, month: 1, day: 3 }, { year: true }))], ['3 janv. 2027', '3 Jan 2027']);
check('lists', [inLang('zh', () => i18n.listJoin(['麸质', '坚果'])), inLang('fr', () => i18n.listJoin(['gluten', 'noix', 'soja'])), inLang('en', () => i18n.listJoin(['gluten', 'nuts']))], ['麸质、坚果', 'gluten, noix et soja', 'gluten and nuts']);
check('ordinals', [inLang('fr', () => [i18n.ordinal(1), i18n.ordinal(11)]), inLang('en', () => [i18n.ordinal(1), i18n.ordinal(2), i18n.ordinal(3), i18n.ordinal(11), i18n.ordinal(21)]), inLang('zh', () => i18n.ordinal(11))], [['1er', '11e'], ['1st', '2nd', '3rd', '11th', '21st'], '11']);
check('quotes', [inLang('zh', () => i18n.quote('x')), inLang('fr', () => i18n.quote('x')), inLang('en', () => i18n.quote('x'))], ['“x”', '«\u00a0x\u00a0»', '“x”']);
check('useLang comes back to Chinese', i18n.currentLang(), 'zh');

/* no Chinese interface text left in the converted files */
/** @type {Record<string, RegExp[]>} */
const ALLOWED = {
  /* search words: people type place names in Chinese whatever the interface language */
  'js/labels.js': [/zh: '/, /words\.push\(`\$\{venue\.arr\}区/, /named\.zh\.replace\(\/省\$\/, ''\)/, /\/\^\(\\d\{2\}\)省\?\$\//],
  /* the list separator of Chinese */
  'js/i18n.js': [/^if \(current === 'zh'\) return words\.join\('、'\);$/, /^return current === 'zh' \? '、' : ', ';$/],
  /* splitting the fit label at its separators, which are the Chinese comma and colon in the Chinese table */
  'js/ui/venue-real.js': [/fit\.label\.replace\(\/\\s\*\[，：:,\]\\s\*\/g, ' · '\)/],
  /* the static page keeps the Chinese text as a fallback; data-i18n replaces it when the script runs */
  'index.html': [/data-i18n/, /name="claude:search"/],
};
/** @type {string[]} */
const FILES = ['index.html', 'js/shell.js', 'js/labels.js', 'js/dom.js', 'js/frame.js', 'js/i18n.js', 'js/ui/filters.js', 'js/ui/list.js', 'js/ui/me.js', 'js/ui/profile.js', 'js/ui/trust.js', 'js/ui/fresh.js',
  'js/store.js', 'js/map.js', 'js/map-hop.js', 'js/nav.js', 'js/walk-steps.js', 'js/voice-guide.js', 'js/ui/venue.js', 'js/ui/venue-real.js', 'js/ui/storefront.js', 'js/photos.js', 'js/ui/photos.js', 'js/storefront.js', 'js/storefront-view.js',
  'js/ui/venue-nav.js', 'js/trust.js', 'js/avatars.js', 'js/osm-hours.js', 'js/holidays.js', 'js/site-facts.js', 'js/main.js',
  'js/reports.js', 'js/overrides.js', 'js/ui/report-view.js', 'js/ui/reports.js', 'js/ui/owner-view.js', 'js/ui/owner.js', 'js/pin-labels.js', 'js/pin-badges.js', 'js/places.js', 'js/map-places.js', 'js/ui/places.js',
  'js/map-plans.js', 'js/ui/plan-entry.js', 'js/ui/plan-sheet.js', 'js/ui/plan-card.js', 'js/planner/plan-text.js', 'js/planner/homes.js', 'js/planner/context.js',
  'js/planner/planner.js', 'js/planner/facts.js', 'js/planner/leave-by.js', 'js/planner/service-day.js', 'js/planner/score.js', 'js/planner/relax.js', 'js/planner/routing.js'];

/**
 * Drop the comments of a JavaScript file, keeping the line count.
 * @param {string} text The source.
 * @returns {string} The source with every comment blanked.
 */
function withoutComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

/**
 * Drop the comments of an HTML file, keeping the line count.
 * @param {string} text The page.
 * @returns {string} The page with every comment blanked.
 */
function withoutHtmlComments(text) {
  return text.replace(/<!--[\s\S]*?-->/g, (block) => block.replace(/[^\n]/g, ' '));
}

for (const file of FILES) {
  /** @type {string} */
  const source = readFileSync(path.join(ROOT, file), 'utf8');
  /** @type {string[]} */
  const lines = (file.endsWith('.html') ? withoutHtmlComments(source) : withoutComments(source)).split('\n');
  /** @type {RegExp[]} */
  const allowed = ALLOWED[file] || [];
  /** @type {string[]} */
  const left = lines
    .map((line, index) => ({ line, at: index + 1 }))
    .filter(({ line }) => CJK.test(line.replace(/'中文'/g, '')) && !allowed.some((pattern) => pattern.test(line.trim())))
    .map(({ line, at }) => `${at}: ${line.trim().slice(0, 80)}`);
  check(`${file}: no Chinese interface text in the code`, left, []);
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
