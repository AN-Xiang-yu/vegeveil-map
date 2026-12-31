/**
 * Display labels for the codes used in the data files, the French sentences of the dietary card, and the few pieces
 * of wording that several screens share (the counter word of a menu, the clock line).
 */

import { t, currentLang, listSep, ordinal, weekdayName, formatClock, formatDistance, formatMinutes } from './i18n.js';

/** @type {Record<string, {label: string, long: string, icon: string, mark: string}>} */
export const KIND = {
  vegan: { label: t('kind.vegan'), long: t('kind.vegan.long'), icon: 'leaf', mark: 'vegan' },
  vegetarian: { label: t('kind.vegetarian'), long: t('kind.vegetarian.long'), icon: 'carrot', mark: 'vegetarian' },
  options: { label: t('kind.options'), long: t('kind.options.long'), icon: 'fork', mark: 'options' },
  /* a new place of Overture that OpenStreetMap does not have: its vegan or vegetarian category is a hint to confirm */
  pending: { label: t('kind.pending'), long: t('kind.pending.long'), icon: 'question', mark: 'pending' },
};

/** @type {Record<string, {label: string, icon: string}>} */
export const CAT = {
  restaurant: { label: t('cat.restaurant'), icon: 'bowl' },
  cafe: { label: t('cat.cafe'), icon: 'coffee' },
  bakery: { label: t('cat.bakery'), icon: 'bread' },
  grocery: { label: t('cat.grocery'), icon: 'basket' },
  market: { label: t('cat.market'), icon: 'store' },
  fast_food: { label: t('cat.fast_food'), icon: 'takeaway' },
  ice_cream: { label: t('cat.ice_cream'), icon: 'drop' },
};

/**
 * The categories the real venues (OpenStreetMap) use, in the order of the filter dialog.
 * @type {string[]}
 */
export const REAL_CATS = ['restaurant', 'cafe', 'fast_food', 'bakery', 'ice_cream'];

/**
 * Words for the values of OpenStreetMap tags that the venue page and the list show. A value missing here is shown as
 * written in OpenStreetMap.
 * @type {Record<string, Record<string, string>>}
 */
export const OSM_WORDS = {
  takeaway: { yes: t('osm.takeaway.yes'), only: t('osm.takeaway.only'), no: t('osm.takeaway.no') },
  delivery: { yes: t('osm.delivery.yes'), only: t('osm.delivery.only'), no: t('osm.delivery.no') },
  outdoor: { yes: t('osm.outdoor.yes'), no: t('osm.outdoor.no'), terrace: t('osm.outdoor.terrace'), pedestrian_zone: t('osm.outdoor.pedestrian_zone'), sidewalk: t('osm.outdoor.sidewalk'), garden: t('osm.outdoor.garden'), veranda: t('osm.outdoor.veranda'), patio: t('osm.outdoor.patio') },
  wheelchair: { yes: t('osm.wheelchair.yes'), limited: t('osm.wheelchair.limited'), no: t('osm.wheelchair.no') },
  reservation: { yes: t('osm.reservation.yes'), recommended: t('osm.reservation.recommended'), required: t('osm.reservation.required'), no: t('osm.reservation.no') },
  glutenFree: { yes: t('osm.glutenFree.yes'), only: t('osm.glutenFree.only'), limited: t('osm.glutenFree.limited'), no: t('osm.glutenFree.no') },
  lactoseFree: { yes: t('osm.lactoseFree.yes'), only: t('osm.lactoseFree.only'), limited: t('osm.lactoseFree.limited'), no: t('osm.lactoseFree.no') },
};

/**
 * Put the value of an OpenStreetMap tag into words.
 * @param {string} tag A key of OSM_WORDS, such as "takeaway".
 * @param {string} value The value as written in OpenStreetMap.
 * @returns {string} The words, or the value itself when it has none; empty when there is no value.
 */
export function osmWord(tag, value) {
  /** @type {Record<string, string>} */
  const words = OSM_WORDS[tag] || {};
  return Object.prototype.hasOwnProperty.call(words, value) ? words[value] : String(value || '');
}

/**
 * Give the cuisine words of a real venue in the language of the interface. In Chinese they are the words the fetcher
 * wrote (venue.cuisineZh, tools/fetch_osm.py); in French and English the same OpenStreetMap cuisine words are looked up
 * in the tables (cuisine.<word>). As in Chinese, a word the tables do not know is left out (the raw tag stays on the
 * venue page).
 * @param {{cuisineZh?: string[], osm?: {cuisine: string}}} venue The venue.
 * @param {number} [max] The most words to give.
 * @returns {string[]} The words, each once, in the order of the tag.
 */
export function cuisineWords(venue, max = Infinity) {
  if (currentLang() === 'zh' || !venue.osm) return (venue.cuisineZh || []).slice(0, max);
  /** @type {string[]} */
  const words = [];
  for (const raw of String(venue.osm.cuisine || '').split(/[;,]/)) {
    /** @type {string} */
    const key = `cuisine.${raw.trim().toLowerCase()}`;
    /** @type {string} */
    const word = t(key);
    if (word !== key && !words.includes(word)) words.push(word);
  }
  return words.slice(0, max);
}

/**
 * Name a real venue's kind the way its page head does: 纯素店, 素食店, or 有素食选项 with "（有限）" when OpenStreetMap
 * says the options are limited; 待确认的新店 for a new place of Overture.
 * @param {{kind?: string, level?: string}} venue The venue.
 * @returns {string} The words.
 */
export function realKindLabel(venue) {
  if (venue.kind === 'vegan' || venue.kind === 'vegetarian' || venue.kind === 'pending') return KIND[venue.kind].long;
  return venue.level === 'limited' ? t('kind.optionsLimited') : t('kind.options');
}

/** @type {Record<string, {label: string, hint: string}>} */
export const BASE = {
  vegan: { label: t('base.vegan'), hint: t('base.vegan.hint') },
  'ovo-lacto': { label: t('base.ovo-lacto'), hint: t('base.ovo-lacto.hint') },
  lacto: { label: t('base.lacto'), hint: t('base.lacto.hint') },
  ovo: { label: t('base.ovo'), hint: t('base.ovo.hint') },
  /* 有素就行: a vegetarian dish is enough; the strict rule on meat-centred places does not apply (js/store.js dietFit) */
  flex: { label: t('base.flex'), hint: t('base.flex.hint') },
};

/** @type {Record<string, string>} */
export const ALLERGEN = {
  gluten: t('avoid.gluten'),
  crustaceans: t('avoid.crustaceans'),
  eggs: t('avoid.eggs'),
  fish: t('avoid.fish'),
  peanuts: t('avoid.peanuts'),
  soy: t('avoid.soy'),
  milk: t('avoid.milk'),
  nuts: t('avoid.nuts'),
  celery: t('avoid.celery'),
  mustard: t('avoid.mustard'),
  sesame: t('avoid.sesame'),
  sulphites: t('avoid.sulphites'),
  lupin: t('avoid.lupin'),
  molluscs: t('avoid.molluscs'),
};

/** @type {Record<string, string>} */
export const FLAG = {
  allium: t('avoid.allium'),
  alcohol: t('avoid.alcohol'),
  honey: t('avoid.honey'),
};

/** @type {Array<{code: string, label: string, hint: string}>} */
export const AVOID_OPTIONS = [
  { code: 'allium', label: t('avoid.allium'), hint: t('avoid.allium.hint') },
  { code: 'alcohol', label: t('avoid.alcohol'), hint: t('avoid.alcohol.hint') },
  { code: 'honey', label: t('avoid.honey'), hint: '' },
  { code: 'spicy', label: t('avoid.spicy'), hint: '' },
  { code: 'gluten', label: t('avoid.gluten'), hint: t('avoid.gluten.hint') },
  { code: 'nuts', label: t('avoid.nuts'), hint: t('avoid.nuts.hint') },
  { code: 'peanuts', label: t('avoid.peanuts'), hint: '' },
  { code: 'soy', label: t('avoid.soy'), hint: t('avoid.soy.hint') },
  { code: 'sesame', label: t('avoid.sesame'), hint: '' },
  { code: 'mustard', label: t('avoid.mustard'), hint: '' },
  { code: 'celery', label: t('avoid.celery'), hint: '' },
];

/** @type {Record<string, string>} */
export const FR_BASE = {
  vegan: 'Je suis végane\u00a0: je ne mange ni viande, ni poisson, ni œufs, ni produits laitiers, ni miel.',
  'ovo-lacto': 'Je suis végétarien(ne)\u00a0: je ne mange ni viande ni poisson. Je mange des œufs et des produits laitiers.',
  lacto: 'Je suis végétarien(ne)\u00a0: je ne mange ni viande, ni poisson, ni œufs. Je mange des produits laitiers.',
  ovo: 'Je suis végétarien(ne)\u00a0: je ne mange ni viande, ni poisson, ni produits laitiers. Je mange des œufs.',
};

/** @type {Record<string, string>} */
export const FR_AVOID = {
  allium: "Je ne mange pas d'ail, d'oignon, d'oignon vert, d'échalote, de poireau ni de ciboulette.",
  alcohol: "Pas d'alcool, y compris dans la cuisson.",
  honey: 'Pas de miel.',
  spicy: 'Pas de piment.',
  gluten: 'Pas de gluten (blé, orge, seigle).',
  nuts: 'Pas de fruits à coque (noix, amandes, noisettes).',
  peanuts: "Pas d'arachides.",
  soy: 'Pas de soja.',
  sesame: 'Pas de sésame.',
  mustard: 'Pas de moutarde.',
  celery: 'Pas de céleri.',
};

/**
 * The request that closes the French side of the ordering card (a no-break space before the question mark, as French
 * typography wants).
 * @type {string}
 */
export const FR_CLOSE = "Pourriez-vous m'indiquer les plats qui me conviennent\u00a0? Merci beaucoup.";

/**
 * Give the short label of an avoid code, allergen or flag, in the language of the interface.
 * @param {string} code A code such as "allium", "gluten" or "spicy".
 * @returns {string} The label, or the code itself when unknown.
 */
export function avoidLabel(code) {
  if (code === 'spicy') return t('avoid.spicy');
  return FLAG[code] || ALLERGEN[code] || code;
}

/**
 * Describe a dietary profile in one short line; an unknown base reads as 蛋奶素 and a missing list as nothing avoided.
 * In French and English the things avoided are written in lower case after the base ("Végétarien · sans ail et oignon").
 * @param {{base: string, avoid: string[]}} profile The profile to describe.
 * @returns {string} For example "蛋奶素 · 不吃五辛".
 */
export function profileLine(profile) {
  /** @type {string} */
  const base = (Object.prototype.hasOwnProperty.call(BASE, profile.base) ? BASE[profile.base] : BASE['ovo-lacto']).label;
  /** @type {string[]} */
  const avoid = Array.isArray(profile.avoid) ? profile.avoid.filter((code) => typeof code === 'string') : [];
  if (!avoid.length) return base;
  /** @type {string[]} */
  const words = avoid.map(avoidLabel).map((word) => (currentLang() === 'zh' ? word : word.toLowerCase()));
  return t('profile.line', { base, avoid: words.join(listSep()) });
}

/**
 * The departments the real venues come from (Paris and the inner ring, the core of the Métropole du Grand Paris):
 * code, Chinese name and French name.
 * @type {Record<string, {zh: string, fr: string}>}
 */
export const DEPARTMENTS = {
  '75': { zh: '巴黎', fr: 'Paris' },
  '92': { zh: '上塞纳省', fr: 'Hauts-de-Seine' },
  '93': { zh: '塞纳-圣但尼省', fr: 'Seine-Saint-Denis' },
  '94': { zh: '马恩河谷省', fr: 'Val-de-Marne' },
};

/**
 * Word the distance of a venue for a list row: the walking time, or past the far limit the distance. From the
 * centre of Paris (no shared position) the words say so ("离市中心步行 12 分钟"), never a plain "步行" that reads as
 * the user's own walk.
 * @param {{meters: number, minutes: number, street?: boolean}} distance The distance (distanceOf()).
 * @param {boolean} real True when it is measured from the user's shared position.
 * @param {number} far Minutes past which the distance is given instead of the time (FAR_WALK).
 * @returns {string} The words, or '' when the distance is not known.
 */
export function wayWords(distance, real, far) {
  if (!Number.isFinite(distance.minutes)) return '';
  if (distance.minutes > far) {
    /** @type {string} */
    const away = formatDistance(distance.meters);
    if (!real) return t('way.centreFar', { distance: away });
    return t(distance.street ? 'way.walkFar' : 'way.straight', { distance: away });
  }
  return t(real ? 'way.walk' : 'way.centre', { minutes: formatMinutes(distance.minutes) });
}

/**
 * Tell whether a venue lies in the city of Paris (department 75). A venue without a department (a file from before
 * Greater Paris) counts as Paris.
 * @param {{dep?: string}} venue The venue.
 * @returns {boolean} True inside Paris.
 */
export function inParis(venue) {
  return !venue.dep || venue.dep === '75';
}

/**
 * Name where a venue is, in the one form every screen uses (here in Chinese; "Paris 11e" and "Montreuil (93)" in
 * French): "巴黎 11 区" in Paris (or "巴黎" without a known
 * arrondissement), the commune's own name and its department number outside it, for example "Montreuil（93）".
 * @param {{dep?: string, commune?: string, arr?: number}} venue The venue.
 * @returns {string} The place, or '' when nothing is known.
 */
export function placeLabel(venue) {
  if (inParis(venue)) return Number(venue.arr) ? t('place.parisArr', { arr: ordinal(Number(venue.arr)) }) : venue.dep ? t('place.paris') : '';
  return venue.commune ? t('place.commune', { commune: venue.commune, dep: String(venue.dep) }) : t('place.dep', { dep: String(venue.dep) });
}

/**
 * Give the words the search box may match as plain text for a venue's place: the arrondissement ("11区", "巴黎11区")
 * in Paris, the commune's name outside it. The department (its number "93", "93省" and its whole name, French or
 * Chinese) is not plain text: departmentOfWord() matches a whole search word against venue.dep, so "Saint-Denis" does
 * not find every place of Seine-Saint-Denis and "93" does not find "93 Rue Montorgueil".
 * @param {{dep?: string, commune?: string, arr?: number}} venue The venue.
 * @returns {string[]} The words.
 */
export function placeWords(venue) {
  /** @type {string[]} */
  const words = [];
  if (Number(venue.arr)) words.push(`${venue.arr}区 ${venue.arr} 区 巴黎${venue.arr}区`);
  if (venue.dep && venue.dep !== '75' && venue.commune) words.push(venue.commune);
  return words;
}

/**
 * Lower-case a string and strip accents so searches ignore them.
 * @param {string} text Text to normalise.
 * @returns {string} The normalised text.
 */
export function foldText(text) {
  return String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * The whole names of each department as a search word may spell them, folded (foldText): the French name, the
 * Chinese name with and without 省; Paris also as 巴黎市内.
 * @type {Record<string, string[]>}
 */
const DEPARTMENT_WORDS = Object.fromEntries(Object.entries(DEPARTMENTS).map(([code, named]) => [
  code,
  [named.fr, named.zh, named.zh.replace(/省$/, ''), ...(code === '75' ? ['巴黎市内'] : [])].map(foldText),
]));

/**
 * Tell which department one whole search word names: a bare two-digit number ("93", also "93省"; any two digits
 * count, so "77" finds nothing instead of street numbers) or the whole name of one of the four departments, French
 * or Chinese, with or without 省 ("seine-saint-denis", "塞纳-圣但尼").
 * @param {string} word One folded word of the query (foldText, no spaces).
 * @returns {string | null} The department code, or null when the word is plain text.
 */
export function departmentOfWord(word) {
  /** @type {RegExpExecArray | null} */
  const number = /^(\d{2})省?$/.exec(word);
  if (number) return number[1];
  /** @type {[string, string[]] | undefined} */
  const named = Object.entries(DEPARTMENT_WORDS).find(([, words]) => words.includes(word));
  return named ? named[0] : null;
}

/**
 * Give the words of the list's two modes: 只看可能适合 (on by default, hides only the places whose diet tags mark them
 * as unfit, so it does not claim 能吃: "可能适合你的 N 家") and 看全部 (every venue that passes search and filters,
 * the others with grey pins; the heading reads "大巴黎 N 家", because the venues cover the whole of Greater Paris).
 * The switch is named after what pressing it does next.
 * ("大巴黎可能适合你的 2189 家" would wrap on a phone; the scope line on the map already says 大巴黎真实店铺.)
 * @param {boolean} mine True while only venues that may fit are listed (state.mine).
 * @returns {{lead: string, toggle: string}} lead: the words before the count in the heading ("我能吃的" 86 家 or
 *   "附近" 120 家); toggle: the words on the switch.
 */
export function scopeWords(mine) {
  return mine ? { lead: t('scope.realMine'), toggle: t('scope.all') } : { lead: t('scope.realAll'), toggle: t('scope.onlyMaybe') };
}

/**
 * Write the French note that explains a dietary profile to restaurant staff.
 * @param {{base: string, avoid: string[]}} profile The profile to explain.
 * @returns {string} One or more French sentences.
 */
export function profileFrench(profile) {
  /** @type {string[]} */
  const parts = [FR_BASE[profile.base] || FR_BASE['ovo-lacto']];
  for (const code of profile.avoid) {
    if (coveredByBase(profile.base, code)) continue;
    if (FR_AVOID[code]) parts.push(FR_AVOID[code]);
  }
  return parts.join(' ');
}

/**
 * Give the counter word for the items on a venue's menu: 样 for the goods of a grocery or a market, 道 for dishes
 * (in French and English the noun, in the form that fits the count: "plat" or "plats", "dish" or "dishes").
 * @param {{cat?: string} | null | undefined} venue The venue whose menu is counted.
 * @param {number} [count] The number the word follows; without it the plural form.
 * @returns {string} "样" or "道"; for example "plats" in French.
 */
export function itemWord(venue, count) {
  /** @type {string} */
  const key = venue && (venue.cat === 'grocery' || venue.cat === 'market') ? 'item.goods' : 'item.dish';
  return count === undefined ? t(key) : t(key, { count });
}

/**
 * Give the address of a web page that may be linked, or nothing.
 * Creative Commons pages, which some credits name over plain http, are asked for over https.
 * @param {unknown} url The text to check.
 * @returns {string} The address to link, or an empty string when the text is not an http or https address.
 */
export function webLink(url) {
  /** @type {string} */
  const text = String(url || '').trim();
  if (!/^https?:\/\/[^\s"'<>]+$/i.test(text)) return '';
  return text.replace(/^http:\/\/creativecommons\.org\//i, 'https://creativecommons.org/');
}

/**
 * Tell whether a thing to avoid is already ruled out by a base diet, so the editor can show it as included and the
 * notes for the restaurant do not say it twice: 纯素 already rules out honey.
 * @param {string} base The base diet code.
 * @param {string} code The avoid code.
 * @returns {boolean} True when the base diet already excludes it.
 */
export function coveredByBase(base, code) {
  return base === 'vegan' && code === 'honey';
}

/**
 * Write the spoken name of the list heading's diet line, which opens the diet card for the waiter.
 * @param {string} line The visible line, such as "蛋奶素 · 不吃五辛" (profileLine()).
 * @returns {string} For example "蛋奶素 · 不吃五辛，打开忌口卡给店员看".
 */
export function dietLineLabel(line) {
  return t('dietLine.label', { line });
}

/**
 * Say which clock the opening states follow: the Paris time now.
 * @param {{day: number, minutes: number}} now The Paris time now (day 0 is Monday).
 * @returns {string} For example "现在的巴黎时间 周日 06:59" or "heure de Paris : dim. 06:59".
 */
export function clockWords(now) {
  return t('clock.paris', { time: `${weekdayName(now.day)} ${formatClock(now.minutes)}` });
}
