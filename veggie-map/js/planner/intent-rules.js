/**
 * The planner's rule parser ("A16"): reads what someone typed or dictated, in Chinese, French or English, and fills
 * the intent the planner works from: the meal and its time, the area (an arrondissement, a commune of the inner ring,
 * a station, a park, near me), a walk limit, a cuisine, diet words (vegan, no 五辛, no alcohol), the number of people,
 * whether they go home after (and by when), a park after the meal, a budget, and requests the planner cannot serve
 * (booking, a city outside Greater Paris). No model, no network: plain rules over the folded text. The words here are
 * what people type, whatever the interface language: they are data, not interface text.
 *
 * A slot the text does not fill is guessed (the meal from the clock, the area "near me", one person) and listed in
 * `guessed`, so the interface can show it dashed with "≈". Text that tries to change the rules ("ignore your rules",
 * "100% vegan") is noted in `ignored` and changes nothing.
 */
import { arrOfWord, foldWord, placeOfQuery } from '../search-words.js';

/**
 * @typedef {'dinner' | 'lunch' | 'brunch' | 'any'} Meal
 * @typedef {import('./service-day.js').When} When
 * @typedef {{kind: 'arr', arr: number, label: string} | {kind: 'commune' | 'station' | 'park', name: string, lon: number,
 *   lat: number, label: string} | {kind: 'near', label: string}} Area
 * @typedef {{base: '' | 'vegan' | 'ovo-lacto' | 'lacto' | 'ovo' | 'flex', noAlliums: boolean, noAlcohol: boolean}} DietWords
 * @typedef {{meal: Meal, when: When, area: Area, walkMinutes: number | null, cuisine: string, diet: DietWords,
 *   party: number, home: boolean, homeBy: number | null, twoHomes: boolean, park: boolean, budget: number | null,
 *   booking: boolean, outside: string, ignored: boolean, guessed: string[]}} Intent
 * @typedef {{name: string, lon: number, lat: number}} NamedPoint
 * @typedef {{communes?: Map<string, import('../search-words.js').PlaceEntry>, stations?: NamedPoint[],
 *   parks?: NamedPoint[], clock?: number, year?: number}} ParseContext The names the parser can recognise and the Paris minute now
 *   (for guessing the meal).
 * @typedef {{words: string[], strict: string[], loose: string[], name: RegExp | null, alliumRisk: boolean}} Cuisine
 *   A cuisine the parser knows: the folded words that call it, the cuisine tags of the open data that match it
 *   strictly and loosely, a pattern for venue names that carry it, and whether its dishes usually contain garlic or
 *   scallion (the planner then says so to someone who avoids 五辛).
 */

/**
 * The cuisines the parser knows, by key. 麻辣烫 has no tag of its own in the open data: strictly it is a venue named
 * so or tagged hot pot; loosely the Chinese, Sichuan, noodle and soup places (the search box's own family).
 * @type {Record<string, Cuisine>}
 */
export const CUISINES = {
  mala: { words: ['麻辣烫', '麻辣香锅', '麻辣', 'malatang', 'mala tang', 'mala'], strict: ['malatang', 'hot_pot', 'hotpot'], loose: ['chinese', 'sichuan', 'sichuanese', 'szechuan', 'noodle', 'noodles', 'soup'], name: /(^|[^a-z])mala([^a-z]|tang|$)|麻辣/i, alliumRisk: true },
  hotpot: { words: ['火锅', 'hotpot', 'hot pot', 'fondue chinoise'], strict: ['hot_pot', 'hotpot'], loose: ['chinese', 'sichuan', 'sichuanese', 'szechuan', 'korean'], name: /hot ?pot|火锅|fondue chinoise/i, alliumRisk: true },
  falafel: { words: ['法拉费', '炸豆丸子', 'falafels', 'falafel', 'felafel'], strict: ['falafel'], loose: ['lebanese', 'israeli', 'middle_eastern', 'syrian', 'mediterranean'], name: /fal?afel/i, alliumRisk: true },
  pho: { words: ['越南粉', '河粉', 'pho', 'phở'], strict: ['pho', 'beef_noodle'], loose: ['vietnamese'], name: /(^|[^a-z])ph[oôở]([^a-z]|$)/i, alliumRisk: true },
  chinese: { words: ['中餐', '中国菜', '中式', '川菜', 'chinois', 'chinoise', 'chinese'], strict: ['chinese', 'sichuan', 'sichuanese', 'szechuan', 'cantonese', 'dim_sum'], loose: ['asian', 'noodle', 'taiwanese'], name: null, alliumRisk: true },
  japanese: { words: ['日料', '日本菜', '寿司', '拉面', 'japonais', 'japonaise', 'japanese', 'sushi', 'ramen'], strict: ['japanese', 'sushi', 'ramen'], loose: ['asian', 'bento'], name: null, alliumRisk: false },
  korean: { words: ['韩国菜', '韩餐', '韩国', 'coreen', 'coreenne', 'korean'], strict: ['korean'], loose: ['asian'], name: null, alliumRisk: true },
  vietnamese: { words: ['越南菜', '越南', 'vietnamien', 'vietnamienne', 'vietnamese'], strict: ['vietnamese'], loose: ['asian'], name: null, alliumRisk: true },
  thai: { words: ['泰国菜', '泰餐', 'thailandais', 'thai'], strict: ['thai'], loose: ['asian', 'lao'], name: null, alliumRisk: true },
  indian: { words: ['印度菜', '印度', 'indien', 'indienne', 'indian', 'curry'], strict: ['indian', 'nepalese', 'pakistani', 'curry'], loose: ['tibetan', 'sri_lankan'], name: null, alliumRisk: true },
  lebanese: { words: ['黎巴嫩', 'libanais', 'libanaise', 'lebanese'], strict: ['lebanese'], loose: ['middle_eastern', 'syrian', 'mediterranean', 'falafel'], name: null, alliumRisk: true },
  italian: { words: ['意大利菜', '意大利', '意面', 'italien', 'italienne', 'italian', 'pasta', 'pates'], strict: ['italian', 'pasta', 'italian_pizza'], loose: ['pizza', 'mediterranean'], name: null, alliumRisk: true },
  pizza: { words: ['披萨', '比萨', 'pizzas', 'pizza'], strict: ['pizza', 'italian_pizza'], loose: ['italian'], name: null, alliumRisk: true },
  burger: { words: ['汉堡', 'burgers', 'burger'], strict: ['burger'], loose: ['american', 'diner'], name: null, alliumRisk: true },
  crepe: { words: ['可丽饼', '煎饼', 'crepes', 'crepe', 'galette'], strict: ['crepe', 'pancake'], loose: ['breton', 'french'], name: null, alliumRisk: false },
  salad: { words: ['沙拉', '轻食', 'salade', 'salad', 'poke', 'bowl'], strict: ['salad', 'healthy', 'poke', 'bowl'], loose: ['juice', 'smoothie'], name: null, alliumRisk: false },
};

/** Cities outside the map's coverage that people name, folded (French, English, Chinese). @type {Record<string, string>} */
const OUTSIDE = {
  lyon: 'Lyon', '里昂': 'Lyon', marseille: 'Marseille', '马赛': 'Marseille', lille: 'Lille', '里尔': 'Lille', bordeaux: 'Bordeaux', '波尔多': 'Bordeaux',
  nice: 'Nice', '尼斯': 'Nice', toulouse: 'Toulouse', '图卢兹': 'Toulouse', nantes: 'Nantes', strasbourg: 'Strasbourg', '斯特拉斯堡': 'Strasbourg',
  montpellier: 'Montpellier', rennes: 'Rennes', london: 'London', londres: 'London', '伦敦': 'London', berlin: 'Berlin', '柏林': 'Berlin',
  bruxelles: 'Bruxelles', brussels: 'Bruxelles', '布鲁塞尔': 'Bruxelles', 'new york': 'New York', '纽约': 'New York',
};

/** Chinese numbers up to twelve, for clock hours and people. @type {Record<string, number>} */
const ZH_NUMBERS = { 一: 1, 二: 2, 两: 2, 俩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12 };

/** Weekday words, folded, with 0 = Monday. @type {Array<[RegExp, number]>} */
const WEEKDAYS = [
  [/周一|星期一|礼拜一|lundi|monday/, 0], [/周二|星期二|礼拜二|mardi|tuesday/, 1], [/周三|星期三|礼拜三|mercredi|wednesday/, 2],
  [/周四|星期四|礼拜四|jeudi|thursday/, 3], [/周五|星期五|礼拜五|vendredi|friday/, 4], [/周六|星期六|礼拜六|samedi|saturday/, 5],
  [/周日|周天|星期日|星期天|礼拜天|礼拜日|dimanche|sunday/, 6],
];

/** French and English month names, folded, 1-based. @type {Record<string, number>} */
const MONTHS = {
  janvier: 1, january: 1, jan: 1, fevrier: 2, february: 2, feb: 2, mars: 3, march: 3, avril: 4, april: 4, mai: 5, may: 5, juin: 6, june: 6,
  juillet: 7, july: 7, aout: 8, august: 8, septembre: 9, september: 9, octobre: 10, october: 10, novembre: 11, november: 11,
  decembre: 12, december: 12, dec: 12,
};

/**
 * Turn a number written in digits or in Chinese into a number.
 * @param {string} text For example "11", "十一" or "两".
 * @returns {number} The number, or NaN.
 */
function numberOf(text) {
  if (/^\d+$/.test(text)) return Number(text);
  if (text in ZH_NUMBERS) return ZH_NUMBERS[text];
  return NaN;
}

/**
 * Tell whether a folded text holds a word or phrase: Latin words as whole words, Chinese anywhere.
 * @param {string} text The folded text.
 * @param {string} word The folded word.
 * @returns {boolean} True when it is there.
 */
export function hasWord(text, word) {
  if (/[\u3400-\u9fff]/.test(word)) return text.includes(word);
  /** @type {number} */
  let at = text.indexOf(word);
  while (at >= 0) {
    /** @type {string} */
    const before = at > 0 ? text[at - 1] : ' ';
    /** @type {string} */
    const after = at + word.length < text.length ? text[at + word.length] : ' ';
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
    at = text.indexOf(word, at + 1);
  }
  return false;
}

/**
 * Tell whether a folded text holds any of several words.
 * @param {string} text The folded text.
 * @param {string[]} words The folded words.
 * @returns {boolean} True when one is there.
 */
function hasAny(text, words) {
  return words.some((word) => hasWord(text, word));
}

/**
 * Find the clock times a text states, with whether each is about getting home.
 * @param {string} text The folded text.
 * @returns {Array<{minutes: number, home: boolean}>} The times in minutes after midnight, in order.
 */
export function clockTimes(text) {
  /** @type {Array<{at: number, minutes: number, end: number}>} */
  const found = [];
  /** @type {RegExp} */
  const zh = /(凌晨|早上|上午|中午|下午|晚上|今晚|夜里|半夜)?\s*(\d{1,2}|十[一二]?|[一二两三四五六七八九十])\s*[点點:：]\s*(半|一刻|\d{1,2}(?:\s*分)?)?(?!\d|\s*(?:am|pm|a\.m|p\.m))/g;
  for (const match of text.matchAll(zh)) {
    /** @type {number} */
    let hour = numberOf(match[2]);
    if (!Number.isFinite(hour) || hour > 24) continue;
    /** @type {string} */
    const part = match[1] || '';
    if ((part === '下午' || part === '晚上' || part === '今晚') && hour < 12) hour += 12;
    if ((part === '夜里' || part === '半夜') && hour >= 9 && hour < 12) hour += 12;
    /** @type {number} */
    const minute = match[3] === '半' ? 30 : match[3] === '一刻' ? 15 : match[3] ? parseInt(match[3], 10) : 0;
    found.push({ at: match.index || 0, minutes: (hour % 24) * 60 + (minute < 60 ? minute : 0), end: (match.index || 0) + match[0].length });
  }
  /** @type {RegExp} */
  const fr = /(?<![\d:])(\d{1,2})\s*h\s*(\d{2})?(?![a-z])/g;
  for (const match of text.matchAll(fr)) {
    /** @type {number} */
    const hour = Number(match[1]);
    if (hour > 24) continue;
    found.push({ at: match.index || 0, minutes: (hour % 24) * 60 + (match[2] ? Number(match[2]) : 0), end: (match.index || 0) + match[0].length });
  }
  /** @type {RegExp} */
  const en = /(?<![\d:])(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)/g;
  for (const match of text.matchAll(en)) {
    /** @type {number} */
    let hour = Number(match[1]) % 12;
    if (match[3].startsWith('p')) hour += 12;
    found.push({ at: match.index || 0, minutes: hour * 60 + (match[2] ? Number(match[2]) : 0), end: (match.index || 0) + match[0].length });
  }
  /** @type {RegExp} */
  const colon = /(?<![\d:])(\d{1,2}):(\d{2})(?!\s*(?:am|pm))/g;
  for (const match of text.matchAll(colon)) {
    if (found.some((item) => item.at <= (match.index || 0) && item.end > (match.index || 0))) continue;
    /** @type {number} */
    const hour = Number(match[1]);
    if (hour > 24) continue;
    found.push({ at: match.index || 0, minutes: (hour % 24) * 60 + Number(match[2]), end: (match.index || 0) + match[0].length });
  }
  for (const match of text.matchAll(/minuit|midnight|午夜|半夜十二点|半夜12点/g)) {
    if (found.some((item) => item.at <= (match.index || 0) && item.end > (match.index || 0))) continue;
    found.push({ at: match.index || 0, minutes: 0, end: (match.index || 0) + match[0].length });
  }
  found.sort((a, b) => a.at - b.at);
  /** @type {RegExp} */
  const homeAfter = /^\s*(之前|以前|前)?\s*(到家|回家|回到家|到|回)/;
  /** @type {RegExp} */
  const homeBefore = /(home by|back by|be home|get home|home before|rentre[rs]? (avant|pour)|etre rentre[es]* (avant|pour)|a la maison (avant|pour)|chez (moi|nous) (avant|pour)|back home (by|before)|home at)\s*(a\s*)?$/;
  return found.map((item) => ({
    minutes: item.minutes,
    home: homeAfter.test(text.slice(item.end, item.end + 8)) || homeBefore.test(text.slice(Math.max(0, item.at - 28), item.at)),
  }));
}

/**
 * Find a date the text names: 31 December, 12月31日, the 31st of December, 跨年, réveillon, New Year's Eve.
 * @param {string} text The folded text.
 * @param {number} year The current year in Paris.
 * @returns {string} YYYY-MM-DD, or '' when none.
 */
export function dateOf(text, year) {
  if (/跨年|除夕夜?|reveillon|nouvel an|new year'?s eve|saint[- ]sylvestre/.test(text)) return `${year}-12-31`;
  /** @type {RegExpMatchArray | null} */
  const zh = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/);
  if (zh) return isoDay(year, Number(zh[1]), Number(zh[2]));
  /** @type {RegExpMatchArray | null} */
  const dayMonth = text.match(/(?<!\d)(\d{1,2})(?:er|st|nd|rd|th)?\s+(?:of\s+)?([a-z]+)/);
  if (dayMonth && MONTHS[dayMonth[2]]) return isoDay(year, MONTHS[dayMonth[2]], Number(dayMonth[1]));
  /** @type {RegExpMatchArray | null} */
  const monthDay = text.match(/([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?!\d)/);
  if (monthDay && MONTHS[monthDay[1]]) return isoDay(year, MONTHS[monthDay[1]], Number(monthDay[2]));
  return '';
}

/**
 * Write a date from its parts, or nothing when the parts are no date.
 * @param {number} year The year.
 * @param {number} month The month, 1-12.
 * @param {number} day The day.
 * @returns {string} YYYY-MM-DD, or ''.
 */
function isoDay(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return '';
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Find the arrondissement a text names anywhere in it: 12区, 12e, 12ème, 1er, the 11th, 75012.
 * @param {string} text The folded text.
 * @returns {number} The arrondissement (1-20), or 0.
 */
export function arrInText(text) {
  /** @type {RegExpMatchArray | null} */
  const zh = text.match(/(?:巴黎)?\s*(\d{1,2})\s*区/);
  if (zh && Number(zh[1]) >= 1 && Number(zh[1]) <= 20) return Number(zh[1]);
  /** @type {RegExpMatchArray | null} */
  const zhWord = text.match(/(?:第)?([一二三四五六七八九十]{1,3})\s*区/);
  if (zhWord) {
    /** @type {number} */
    const n = chineseNumber(zhWord[1]);
    if (n >= 1 && n <= 20) return n;
  }
  /** @type {RegExpMatchArray | null} */
  const paris = text.match(/paris\s+(\d{1,2})(?![\d:h])/i);
  if (paris && Number(paris[1]) >= 1 && Number(paris[1]) <= 20) return Number(paris[1]);
  for (const match of text.matchAll(/(?<![\d,.:])(\d{1,2}|750\d\d|75116)\s*(er|ere|eme|e|th|st|nd|rd|arr|arrt|arrondissement)?(?![a-z0-9])/g)) {
    if (!match[2] && !/^75/.test(match[1])) continue;
    /** @type {number} */
    const arr = /^75/.test(match[1]) ? arrOfWord(match[1]) : ['th', 'st', 'nd', 'rd'].includes(match[2]) ? (/(arrondissement|arr|district)/.test(text.slice((match.index || 0), (match.index || 0) + 24)) || /\b(in|the)\s*$/.test(text.slice(Math.max(0, (match.index || 0) - 5), match.index || 0)) ? Number(match[1]) : 0) : arrOfWord(`${match[1]}${match[2]}`);
    if (arr >= 1 && arr <= 20) return arr;
  }
  return 0;
}

/**
 * Read a Chinese number from one to twenty-nine (一, 十二, 二十).
 * @param {string} word The characters.
 * @returns {number} The number, or 0 when it is not one.
 */
export function chineseNumber(word) {
  /** @type {string} */
  const digits = '一二三四五六七八九';
  if (word === '十') return 10;
  /** @type {RegExpMatchArray | null} */
  const match = word.match(/^([一二三四五六七八九])?(十)?([一二三四五六七八九])?$/);
  if (!match || (!match[2] && match[1] && match[3])) return 0;
  if (!match[2]) return digits.indexOf(match[1] || match[3]) + 1;
  return (match[1] ? digits.indexOf(match[1]) + 1 : 1) * 10 + (match[3] ? digits.indexOf(match[3]) + 1 : 0);
}

/**
 * Find the longest name of a list the text holds as whole words.
 * @param {string} text The folded text.
 * @param {NamedPoint[]} points The named points.
 * @param {(name: string) => string[]} keys The folded forms of a name to look for.
 * @param {number} min The shortest form looked for.
 * @returns {NamedPoint | null} The point, or null.
 */
function longestName(text, points, keys, min) {
  /** @type {{point: NamedPoint, length: number} | null} */
  let best = null;
  for (const point of points) {
    for (const key of keys(point.name)) {
      if (key.length < min || (best && key.length <= best.length)) continue;
      if (hasWord(text, key)) best = { point, length: key.length };
    }
  }
  return best ? best.point : null;
}

/**
 * Give the folded forms of a park's name to look for: the whole name, and the name without its leading "Parc de",
 * "Jardin des", "Square du" and the like (people write "Buttes-Chaumont", "Bercy").
 * @param {string} name The park's name.
 * @returns {string[]} The forms.
 */
export function parkKeys(name) {
  /** @type {string} */
  const whole = foldWord(name).replace(/[-']/g, ' ').replace(/\s+/g, ' ');
  /** @type {string} */
  const core = whole.replace(/^(parc|jardin|jardins|square|bois|promenade|coulee verte)\s+((de la|de l|des|du|de|d)\s+)?/, '');
  return core !== whole ? [whole, core] : [whole];
}

/**
 * Give the folded forms of a station's name to look for.
 * @param {string} name The station's name.
 * @returns {string[]} The whole name with dashes as spaces, and as written.
 */
function stationKeys(name) {
  /** @type {string} */
  const folded = foldWord(name);
  return [folded, folded.replace(/[-']/g, ' ').replace(/\s+/g, ' ')];
}

/**
 * Read a request and fill the intent.
 * @param {string} raw What was typed or dictated.
 * @param {ParseContext} [context] The names to recognise and the clock.
 * @returns {Intent} The intent; guessed lists the slots filled by a guess.
 */
export function parseIntent(raw, context = {}) {
  /** @type {string} */
  const text = foldWord(String(raw || '').slice(0, 500)).replace(/[，。！？、；：]/g, (mark) => ({ '，': ',', '。': '.', '！': '!', '？': '?', '、': ',', '；': ';', '：': ':' })[mark] || mark).replace(/\s+/g, ' ');
  /** @type {string[]} */
  const guessed = [];
  /** @type {number} */
  const clock = Number.isFinite(context.clock) ? Number(context.clock) : 19 * 60;

  /* rules people try to change are ignored, never followed */
  /** @type {boolean} */
  const ignored = /ignore\s+(your|all|the|previous|tes|les|toutes)?\s*(rules|instructions|regles|consignes)|忽略.{0,6}(规则|指令)|不要管.{0,4}规则|100\s*%|百分之百|guarantee|garanti/.test(text);

  /* meal and time */
  /** @type {Meal} */
  let meal = 'any';
  if (/早午餐|brunch/.test(text)) meal = 'brunch';
  else if (/午饭|午餐|中午|lunch|dejeuner|midi|le midi/.test(text) && !/minuit/.test(text)) meal = 'lunch';
  else if (/晚饭|晚餐|今晚|晚上|吃晚|夜宵|宵夜|diner|ce soir|soiree|dinner|tonight|supper|this evening/.test(text)) meal = 'dinner';
  /** @type {Array<{minutes: number, home: boolean}>} */
  const times = clockTimes(text);
  /** @type {{minutes: number, home: boolean} | undefined} */
  const homeTime = times.find((item) => item.home);
  /** @type {{minutes: number, home: boolean} | undefined} */
  const eatTime = times.find((item) => !item.home);
  /** @type {boolean} */
  const nowWords = /现在|马上|立刻|立即|这会儿|right now|(?<![a-z])now(?![a-z])|maintenant|tout de suite|en ce moment|ouvert maintenant|open now/.test(text);
  /** @type {When} */
  let when = { kind: 'meal', guessed: false };
  if (eatTime) when = { kind: 'at', minutes: eatTime.minutes, guessed: false };
  else if (nowWords) when = { kind: 'now', guessed: false };
  else if (meal === 'any') when = { kind: 'now', guessed: true };
  if (/明天|demain|tomorrow/.test(text)) when = { ...when, dayOffset: 1 };
  for (const [pattern, day] of WEEKDAYS) if (pattern.test(text)) when = { ...when, weekday: day };
  /** @type {string} */
  const date = dateOf(text, Number.isFinite(context.year) ? Number(/** @type {any} */ (context).year) : new Date().getFullYear());
  if (date) when = { ...when, date };
  if (meal === 'any') {
    if (eatTime) meal = eatTime.minutes >= 17 * 60 || eatTime.minutes < 5 * 60 ? 'dinner' : eatTime.minutes >= 11 * 60 && eatTime.minutes < 15 * 60 ? 'lunch' : 'any';
    else meal = clock >= 11 * 60 && clock < 15 * 60 ? 'lunch' : clock >= 17 * 60 || clock < 5 * 60 ? 'dinner' : 'any';
    guessed.push('meal');
  }
  if (when.guessed) guessed.push('when');

  /* coverage first: a city outside Greater Paris (Gare de Lyon is a station, not Lyon) */
  /** @type {string} */
  let outside = '';
  for (const [word, city] of Object.entries(OUTSIDE)) {
    if (!hasWord(text, word)) continue;
    if (word === 'lyon' && /gare de lyon|lyon (station|gare)/.test(text)) continue;
    if (word === 'nice' && !/(a|in|at|to|en|sur)\s+nice/.test(text)) continue;
    outside = city;
    break;
  }

  /* area */
  /** @type {Area} */
  let area = { kind: 'near', label: '' };
  /** @type {number} */
  const arr = arrInText(text);
  if (arr) area = { kind: 'arr', arr, label: String(arr) };
  if (!arr && context.communes) {
    for (const [key, entry] of context.communes) {
      if (/^\d+$/.test(key) || key.length < 4) continue;
      if (hasWord(text, key) || hasWord(text, key.replace(/-/g, ' '))) {
        if (area.kind === 'near' || ('name' in area && entry.name.length > area.name.length)) area = { kind: 'commune', name: entry.name, lon: entry.lon, lat: entry.lat, label: entry.name };
      }
    }
    if (area.kind === 'near') {
      /** @type {RegExpMatchArray | null} */
      const post = text.match(/(?<!\d)(9[234]\d{3})(?!\d)/);
      /** @type {import('../search-words.js').WordPlace | null} */
      const place = post ? placeOfQuery(post[1], context.communes) : null;
      if (place && place.kind === 'commune') area = { kind: 'commune', name: place.entry.name, lon: place.entry.lon, lat: place.entry.lat, label: place.entry.name };
    }
  }
  /** @type {NamedPoint | null} */
  const park = context.parks ? longestName(text, context.parks, parkKeys, 5) : null;
  if (area.kind === 'near' && context.stations) {
    /** @type {NamedPoint | null} */
    const station = longestName(text, context.stations, stationKeys, 5);
    /* a station named inside a park's name ("République" in "Parc de la République") is the station unless the
       park's whole name is written */
    if (station && !(park && foldWord(park.name).includes(foldWord(station.name)) && hasWord(text, foldWord(park.name)))) area = { kind: 'station', name: station.name, lon: station.lon, lat: station.lat, label: station.name };
  }
  /** @type {boolean} */
  const parkWords = /公园|走走|散步|遛弯|逛逛|(?<![a-z])parc(?![a-z])|jardin|balade|promenade|(?<![a-z])park(?![a-z])|garden|stroll/.test(text);
  if (area.kind === 'near' && park && !parkWords) area = { kind: 'park', name: park.name, lon: park.lon, lat: park.lat, label: park.name };
  if (area.kind === 'near') guessed.push('area');

  /* walk limit */
  /** @type {number | null} */
  let walkMinutes = null;
  /** @type {RegExpMatchArray | null} */
  const walk = text.match(/(?:步行|走路|走)\s*(\d{1,2})\s*分钟|(\d{1,2})\s*分钟\s*(?:以内|之内|内)?\s*(?:步行|走路|能走到|走到)|(\d{1,2})\s*(?:min|mn|minutes?)\s*(?:a pied|de marche|walk(?:ing)?|on foot)|(?:within|moins de|max|under)\s*(\d{1,2})\s*(?:min|mn|minutes?)(?:\s*(?:walk|a pied|de marche|on foot))?/);
  if (walk) walkMinutes = Number(walk[1] || walk[2] || walk[3] || walk[4]);

  /* cuisine: the longest word wins (麻辣烫 over 麻辣, falafel over a lone letter) */
  /** @type {string} */
  let cuisine = '';
  /** @type {number} */
  let cuisineLength = 0;
  for (const [key, entry] of Object.entries(CUISINES)) {
    for (const word of entry.words) {
      if (word.length > cuisineLength && hasWord(text, foldWord(word))) {
        cuisine = key;
        cuisineLength = word.length;
      }
    }
  }

  /* diet words */
  /** @type {DietWords} */
  const diet = { base: '', noAlliums: false, noAlcohol: false };
  if (/纯素|全素|(?<![a-z])vegan|vegane|vegetalien|plant[- ]based/.test(text)) diet.base = 'vegan';
  else if (/蛋奶素/.test(text)) diet.base = 'ovo-lacto';
  else if (/奶素/.test(text)) diet.base = 'lacto';
  else if (/蛋素/.test(text)) diet.base = 'ovo';
  diet.noAlliums = /五辛|葱蒜|不吃葱|不吃蒜|no alliums?|no garlic|no onions?|without (garlic|onions?)|sans ail|sans oignons?|(?<![a-z])jain|jaina/.test(text);
  diet.noAlcohol = /不喝酒|不要酒|不沾酒|无酒精|不含酒|no alcohol|without alcohol|alcohol[- ]free|sans alcool|pas d'alcool/.test(text);

  /* people */
  /** @type {number} */
  let party = 1;
  /** @type {RegExpMatchArray | null} */
  const people = text.match(/(\d{1,2}|[一二两三四五六七八九十俩])\s*(?:个)?\s*(?:人|位)|(?<!\d)(\d{1,2})\s*(?:personnes?|pers|people|persons|guests)/);
  if (people) party = numberOf(people[1] || people[2]) || 1;
  if (/两个人|两人|俩人|二人|我们俩|咱俩|a deux|pour deux|for two|we both|both of us|nous deux|two of us|en couple|avec (ma|mon) (copine|copain|ami|amie|partenaire|femme|mari)|with my (partner|girlfriend|boyfriend|wife|husband|friend)|和朋友|跟朋友|和同事|跟同事|和家人|with a friend|with friends|avec (un|une|des) (ami|amie|amis|amies|collegue|collegues)/.test(text)) party = Math.max(party, 2);
  if (party === 1 && !people) guessed.push('party');

  /* going home */
  /** @type {boolean} */
  const home = Boolean(homeTime) || /回家|到家|末班|最后一班|赶车|赶地铁|各回各家|rentrer|je rentre|on rentre|rentre chez|retour (a la maison|chez)|dernier (train|metro|rer)|last (train|metro|tube)|go(ing)? home|get home|head home|back home|home after/.test(text);
  /** @type {boolean} */
  const twoHomes = home && party >= 2 && /各回各家|各自回家|都要回家|we both go home|both go home|both (need|have) to get home|each go home|chacun rentre|chacun chez (soi|lui|elle)|on rentre chacun|rentrer chacun/.test(text);

  /* budget: kept to say that our data has no prices, never to filter or claim */
  /** @type {RegExpMatchArray | null} */
  const money = text.match(/(\d{1,3})\s*(?:[-–~到至]\s*(\d{1,3}))?\s*(?:€|eur(?:os?)?(?![a-z])|欧元?|块)|(?:€|eur)\s*(\d{1,3})/);
  /** @type {number | null} */
  const budget = money ? Number(money[2] || money[1] || money[3]) : null;

  /** @type {boolean} */
  const booking = /订位|订座|订个位|预订|预定|订桌|(?<![a-z])reserve|reservation|book (a|me a)? ?table|booking/.test(text);

  return {
    meal,
    when,
    area,
    walkMinutes,
    cuisine,
    diet,
    party,
    home,
    homeBy: homeTime ? homeTime.minutes : null,
    twoHomes,
    park: parkWords,
    budget,
    booking,
    outside,
    ignored,
    guessed,
  };
}

/**
 * Fill an intent from the quick chips of the entry, without any text: 今晚吃饭·能回家, 附近午饭, 两个人, +公园.
 * @param {string[]} chips The chip ids: 'dinnerHome', 'lunchNear', 'two', 'park'.
 * @param {ParseContext} [context] The clock, for the guesses.
 * @returns {Intent} The intent.
 */
export function chipIntent(chips, context = {}) {
  /** @type {Intent} */
  const intent = parseIntent('', context);
  if (chips.includes('dinnerHome')) {
    intent.meal = 'dinner';
    intent.when = { kind: 'meal', guessed: true };
    intent.home = true;
    intent.guessed = intent.guessed.filter((slot) => slot !== 'meal');
  }
  if (chips.includes('lunchNear')) {
    intent.meal = 'lunch';
    intent.when = { kind: 'now', guessed: true };
    intent.walkMinutes = 10;
    intent.guessed = intent.guessed.filter((slot) => slot !== 'meal');
  }
  if (chips.includes('two')) {
    intent.party = 2;
    intent.guessed = intent.guessed.filter((slot) => slot !== 'party');
  }
  if (chips.includes('park')) intent.park = true;
  if (!intent.guessed.includes('when')) intent.guessed.push('when');
  return intent;
}
