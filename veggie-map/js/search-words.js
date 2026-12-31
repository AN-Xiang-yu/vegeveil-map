/**
 * The words the search box understands beyond plain text: synonyms that stand for a kind of place or a family of
 * cuisines (素食, vegan, 麻辣烫, falafel...), arrondissements written the ways people write them (13e, 13区, 13ème,
 * 75013), the communes of the inner ring and their postcodes (Thiais, 94320), and a typo tolerance of one letter for
 * longer words (falafal finds falafel). The words are what people type, in Chinese, French or English, whatever the
 * language of the interface: they are data, not interface text. Everything here is pure; js/store.js uses it.
 */

/**
 * @typedef {{words: string[], kinds?: string[], cuisines?: string[]}} Synonym One search meaning: the folded words
 *   (foldWord) that call it, and what it matches instead of plain text: venue kinds, or cuisine tags of OpenStreetMap
 *   (a venue matches when one of its cuisine tags is in the list).
 * @typedef {{name: string, dep: string, lon: number, lat: number, postcodes: string[]}} PlaceEntry One commune of the
 *   inner ring with the middle of its outline and its postcodes.
 * @typedef {{kind: 'commune', entry: PlaceEntry} | {kind: 'arr', arr: number}} WordPlace What a whole query names.
 */

/**
 * The synonyms of the search box. 素食 means the vegan and the vegetarian places (a vegan place is vegetarian too);
 * 纯素 only the vegan ones. 麻辣烫 and 火锅 have no tag of their own in OpenStreetMap: they find the Chinese, Sichuan,
 * hot pot, noodle and soup places, where such dishes are served. A synonym is matched as a whole word, so "mala" never
 * finds "Himalaya".
 * @type {Synonym[]}
 */
export const SYNONYMS = [
  { words: ['素食', '素', '素食店', '吃素', 'vegetarian', 'vegetarien', 'vegetarienne', 'veggie', 'vege', 'veg'], kinds: ['vegan', 'vegetarian'] },
  { words: ['纯素', '全素', 'vegan', 'vegane', 'vegetalien', 'vegetalienne'], kinds: ['vegan'] },
  { words: ['麻辣烫', '麻辣', '火锅', 'mala', 'hotpot', 'hot pot', 'fondue chinoise'], cuisines: ['chinese', 'sichuan', 'szechuan', 'hot_pot', 'hotpot', 'noodle', 'noodles', 'soup', 'malatang'] },
  { words: ['中餐', '中国菜', '中餐馆', '中式', 'chinois', 'chinoise', 'chinese', 'cuisine chinoise'], cuisines: ['chinese', 'sichuan', 'szechuan', 'cantonese', 'hot_pot', 'hotpot', 'dim_sum', 'malatang'] },
  { words: ['法拉费', '炸豆丸子', 'falafel', 'felafel', 'falafels'], cuisines: ['falafel'] },
];

/** Words at least this long may differ from a word of the venue by one letter and still match. @type {number} */
export const FUZZY_MIN = 5;

/**
 * Lower-case a string and strip its accents, as the search does (the same rule as foldText in js/labels.js).
 * @param {string} text Any text.
 * @returns {string} The folded text.
 */
export function foldWord(text) {
  return String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
}

/**
 * Find the synonym a whole folded query or word stands for.
 * @param {string} word A folded word or the whole folded query ("hot pot" is two words).
 * @returns {Synonym | null} The synonym, or null.
 */
export function synonymOf(word) {
  return SYNONYMS.find((entry) => entry.words.includes(word)) || null;
}

/**
 * Tell whether a venue matches a synonym: by its kind, or by one of its cuisine tags.
 * @param {Synonym} synonym The synonym.
 * @param {{kind?: string, cuisineTags: string[]}} venue The venue's kind and its cuisine tags, lower case.
 * @returns {boolean} True when it matches.
 */
export function synonymMatches(synonym, venue) {
  if (synonym.kinds) return synonym.kinds.includes(String(venue.kind || ''));
  return Boolean(synonym.cuisines) && venue.cuisineTags.some((tag) => /** @type {string[]} */ (synonym.cuisines).includes(tag));
}

/**
 * Tell which arrondissement of Paris a whole word names: "13e", "13eme", "13ème", "1er", "13区", "13arr" or a postcode
 * 75001-75020 (75116 is the 16th too). A bare number is not an arrondissement: two digits name a department.
 * @param {string} word One folded word, without spaces.
 * @returns {number} The arrondissement (1-20), or 0 when the word names none.
 */
export function arrOfWord(word) {
  /** @type {RegExpExecArray | null} */
  const post = /^75(?:0(\d\d)|1(16))$/.exec(word);
  /** @type {number} */
  const number = post ? Number(post[1] || post[2]) : 0;
  if (post) return number >= 1 && number <= 20 ? number : 0;
  /** @type {RegExpExecArray | null} */
  const named = /^(\d{1,2})\s*(?:e|eme|er|ere|re|区|arr|arrt|arrondissement)$/.exec(word);
  /** @type {number} */
  const arr = named ? Number(named[1]) : 0;
  return arr >= 1 && arr <= 20 ? arr : 0;
}

/**
 * Tell whether two words differ by at most one letter (one added, dropped, changed, or two neighbours swapped).
 * @param {string} a One word.
 * @param {string} b The other word.
 * @returns {boolean} True when they are that close.
 */
export function withinOne(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  /** @type {number} */
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  if (a.length === b.length) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  /** @type {string} */
  const longer = a.length > b.length ? a : b;
  /** @type {string} */
  const shorter = a.length > b.length ? b : a;
  return longer.slice(i + 1) === shorter.slice(i);
}

/**
 * Tell whether a word of the query matches a venue's text with the typo tolerance: words of FUZZY_MIN letters or
 * more may match a word of the text that is one letter off.
 * @param {string} word One folded word of the query.
 * @param {string[]} tokens The folded words of the venue's text.
 * @returns {boolean} True when one of the words is close enough.
 */
export function fuzzyHit(word, tokens) {
  if (word.length < FUZZY_MIN || !/^[a-z]+$/.test(word)) return false;
  return tokens.some((token) => token.length >= FUZZY_MIN - 1 && withinOne(word, token));
}

/**
 * Build the index of the communes of the inner ring from data/map/communes.json: each commune by its folded name
 * and by its postcodes, with the middle of its outline (the average of the outline's points, enough to move the map
 * there).
 * @param {unknown} file The parsed communes file; anything else gives an empty index.
 * @returns {Map<string, PlaceEntry>} The communes by folded name and by postcode.
 */
export function placeIndexOf(file) {
  /** @type {Map<string, PlaceEntry>} */
  const index = new Map();
  /** @type {unknown[]} */
  const features = file && typeof file === 'object' && Array.isArray(/** @type {{features?: unknown}} */ (file).features) ? /** @type {unknown[]} */ (/** @type {{features: unknown[]}} */ (file).features) : [];
  for (const feature of features) {
    /** @type {{properties?: Record<string, unknown>, geometry?: {type?: string, coordinates?: unknown}}} */
    const item = feature && typeof feature === 'object' ? /** @type {any} */ (feature) : {};
    /** @type {Record<string, unknown>} */
    const props = item.properties || {};
    if (typeof props.name !== 'string' || !['92', '93', '94'].includes(String(props.dep))) continue;
    /** @type {number[][]} */
    const ring = outerRing(item.geometry);
    if (!ring.length) continue;
    /** @type {PlaceEntry} */
    const entry = {
      name: props.name,
      dep: String(props.dep),
      lon: ring.reduce((sum, point) => sum + point[0], 0) / ring.length,
      lat: ring.reduce((sum, point) => sum + point[1], 0) / ring.length,
      postcodes: Array.isArray(props.postcodes) ? props.postcodes.map(String) : [],
    };
    index.set(foldWord(entry.name), entry);
    for (const code of entry.postcodes) if (!index.has(code)) index.set(code, entry);
  }
  return index;
}

/**
 * Give the outline of a commune's geometry: the outer ring of a polygon, or of the largest polygon of a multipolygon.
 * @param {{type?: string, coordinates?: unknown} | undefined} geometry The geometry.
 * @returns {number[][]} The [lon, lat] points; empty for anything else.
 */
function outerRing(geometry) {
  if (!geometry || !Array.isArray(geometry.coordinates)) return [];
  /** @type {unknown[]} */
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.type === 'MultiPolygon' ? geometry.coordinates : [];
  /** @type {number[][]} */
  let best = [];
  for (const polygon of polygons) {
    /** @type {unknown} */
    const ring = Array.isArray(polygon) ? polygon[0] : null;
    if (Array.isArray(ring) && ring.length > best.length) best = /** @type {number[][]} */ (ring.filter((point) => Array.isArray(point) && point.length >= 2));
  }
  return best;
}

/**
 * Tell what place a whole folded query names: a commune of the inner ring or its postcode (Thiais, choisy-le-roi,
 * 94320), or an arrondissement of Paris (13e, 13区, 75013).
 * @param {string} needle The whole folded query.
 * @param {Map<string, PlaceEntry>} index The communes (placeIndexOf()).
 * @returns {WordPlace | null} The place, or null.
 */
export function placeOfQuery(needle, index) {
  /** @type {string} */
  const compact = needle.replace(/\s+/g, '');
  /** @type {string} */
  const rest = compact.replace(/^(?:paris|巴黎)/, '');
  /** @type {number} */
  const arr = arrOfWord(compact) || (rest !== compact ? arrOfWord(rest) || (/^\d{1,2}$/.test(rest) ? arrOfWord(`${rest}e`) : 0) : 0);
  if (arr) return { kind: 'arr', arr };
  /** @type {PlaceEntry | undefined} */
  const entry = index.get(needle) || index.get(needle.replace(/\s+/g, '-')) || index.get(compact);
  return entry ? { kind: 'commune', entry } : null;
}
