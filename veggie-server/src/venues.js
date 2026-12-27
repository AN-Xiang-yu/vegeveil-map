/**
 * Turn an Overpass answer into the venue list of the app, exactly as veggie-map/tools/fetch_osm.py writes
 * veggie-map/data/osm-venues.json: same tag selection and area, same field names and values, same order. This is a
 * port of that tool's normalise() and of the polygons it places a venue in (the twenty arrondissements of Paris, then
 * the OSM departement and commune outlines of veggie-map/data/map). Only what OpenStreetMap says is kept; no field is
 * guessed or filled in. Standard library only.
 */

/**
 * @typedef {[number, number]} Point A (lon, lat) pair.
 * @typedef {Point[]} Ring A closed list of points.
 * @typedef {{key: string, rings: Ring[]}} Shape One polygon of a file, keyed by one property; the first ring is the
 *   outline, the others are holes.
 * @typedef {{type: string, id: number, lat?: number, lon?: number, center?: {lat?: number, lon?: number},
 *   timestamp?: string, tags?: Record<string, string>}} Element One element of an Overpass answer.
 * @typedef {Record<string, string | number | string[]>} Venue One record of the venue list (see osm-venues.json).
 * @typedef {{arrondissements: Shape[], departments: Shape[], communes: Shape[],
 *   communeNames: Map<string, {name: string, dep: string}>, communePostcodes: Map<string, Set<string>>,
 *   byKey: Map<string, string>, bbox: string}} Places The local polygons, read once.
 * @typedef {{dep: string, commune: string, arr: number | null}} Located Where a venue lies.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * The query boxes are padded by this much around the union outline (as in fetch_osm.py).
 * @type {number}
 */
const BBOX_PAD_DEG = 0.005;
/**
 * A place may take the commune its addr:city names when it lies this close to that commune, in degrees.
 * @type {number}
 */
const CITY_TOLERANCE_DEG = 0.0015;
/**
 * The diet values that make a place a candidate.
 * @type {string}
 */
const DIET_VALUES = '^(yes|only|limited)$';
/**
 * The place selectors of the query, in the tool's order.
 * @type {string[]}
 */
const SELECTORS = ['["amenity"="restaurant"]', '["amenity"="cafe"]', '["amenity"="fast_food"]', '["amenity"="ice_cream"]', '["shop"="bakery"]'];
/**
 * The departements kept, with their names.
 * @type {Record<string, string>}
 */
export const DEPARTMENT_NAMES = { 75: 'Paris', 92: 'Hauts-de-Seine', 93: 'Seine-Saint-Denis', 94: 'Val-de-Marne' };
/**
 * Short Chinese labels for the commonest OSM cuisine words (copied from fetch_osm.py); other words stay as written.
 * @type {Record<string, string>}
 */
export const CUISINE_ZH = {
  "vegan": "纯素", "vegetarian": "素食", "french": "法餐", "italian": "意大利菜", "pizza": "披萨", "japanese": "日料",
  "sushi": "寿司", "ramen": "拉面", "chinese": "中餐", "vietnamese": "越南菜", "thai": "泰餐", "korean": "韩餐", "indian": "印度菜",
  "lebanese": "黎巴嫩菜", "middle_eastern": "中东菜", "mediterranean": "地中海菜", "greek": "希腊菜", "turkish": "土耳其菜",
  "kebab": "烤肉卷", "falafel": "法拉费", "mexican": "墨西哥菜", "burger": "汉堡", "sandwich": "三明治", "crepe": "可丽饼",
  "pancake": "煎饼", "coffee_shop": "咖啡", "tea": "茶饮", "bubble_tea": "珍珠奶茶", "juice": "果汁", "ice_cream": "冰淇淋",
  "dessert": "甜品", "cake": "蛋糕", "pastry": "甜点", "bakery": "面包", "brunch": "早午餐", "breakfast": "早餐", "salad": "沙拉",
  "healthy": "轻食", "organic": "有机", "regional": "地方菜", "international": "国际菜", "asian": "亚洲菜", "african": "非洲菜",
  "ethiopian": "埃塞俄比亚菜", "moroccan": "摩洛哥菜", "american": "美式", "spanish": "西班牙菜", "tapas": "小吃",
  "portuguese": "葡萄牙菜", "peruvian": "秘鲁菜", "brazilian": "巴西菜", "israeli": "以色列菜", "syrian": "叙利亚菜", "persian": "波斯菜",
  "nepalese": "尼泊尔菜", "tibetan": "藏餐", "taiwanese": "台湾菜", "cantonese": "粤菜", "sichuan": "川菜", "noodle": "面食",
  "bagel": "贝果", "hot_dog": "热狗", "chicken": "鸡肉", "steak_house": "牛排", "seafood": "海鲜", "fish": "鱼",
  "bistro": "小酒馆", "wine": "葡萄酒", "bar": "酒吧", "raw_food": "生食", "poke": "波奇饭", "bowl": "碗餐", "soup": "汤",
  "waffle": "华夫饼", "donut": "甜甜圈", "cookies": "曲奇", "chocolate": "巧克力", "georgian": "格鲁吉亚菜", "afghan": "阿富汗菜",
  "pakistani": "巴基斯坦菜", "sri_lankan": "斯里兰卡菜", "caribbean": "加勒比菜", "creole": "克里奥尔菜", "senegalese": "塞内加尔菜",
  "cambodian": "柬埔寨菜", "laotian": "老挝菜", "filipino": "菲律宾菜", "indonesian": "印尼菜", "malaysian": "马来菜",
  "argentinian": "阿根廷菜", "colombian": "哥伦比亚菜", "russian": "俄餐", "polish": "波兰菜", "german": "德餐", "british": "英式",
  "fusion": "融合菜", "savoyard": "萨瓦菜", "breton": "布列塔尼菜", "dim_sum": "点心", "dumpling": "饺子", "tacos": "塔可",
  "french_tacos": "法式塔可", "pasta": "意面", "couscous": "古斯米", "smoothie": "果昔", "bagels": "贝果", "frozen_yogurt": "冻酸奶"
};
/**
 * Postcodes of the arrondissements of Paris (75116 is the second one of the 16th).
 * @type {Map<string, number>}
 */
const ARR_POSTCODES = new Map([...Array.from({ length: 20 }, (_, index) => /** @type {[string, number]} */ ([`750${String(index + 1).padStart(2, '0')}`, index + 1])), ['75116', 16]]);
/**
 * Lifecycle prefixes that mark a place as closed (https://wiki.openstreetmap.org/wiki/Lifecycle_prefix).
 * @type {string[]}
 */
const CLOSED_PREFIXES = ['disused:', 'was:', 'abandoned:', 'closed:', 'demolished:', 'removed:'];
/**
 * The prefix that only records history: it means closed only when no live amenity or shop key is left.
 * @type {string}
 */
const HISTORY_PREFIX = 'was:';
/**
 * Yes/no tags copied as they are when present.
 * @type {string[]}
 */
const KEEP_FLAGS = ['reservation', 'wheelchair', 'takeaway', 'outdoor_seating', 'delivery'];
/**
 * diet:* keys that say a place serves meat, fish or seafood.
 * @type {string[]}
 */
const ANIMAL_DIETS = ['diet:pescetarian', 'diet:meat', 'diet:non-vegetarian', 'diet:fish', 'diet:chicken', 'diet:seafood', 'diet:omnivore', 'diet:carne'];
/**
 * The diet levels that count.
 * @type {Set<string>}
 */
const GOOD_LEVELS = new Set(['yes', 'only', 'limited']);

/**
 * Round a number to some decimals the way Python's round() does for these coordinates (correctly rounded).
 * @param {number} value The number.
 * @param {number} digits How many decimals.
 * @returns {number} The rounded number.
 */
export function roundTo(value, digits) {
  return Number(value.toFixed(digits));
}

/**
 * Read a GeoJSON file.
 * @param {string} file The path.
 * @returns {{features: Array<{properties: Record<string, unknown>, geometry: {type: string, coordinates: unknown}}>}}
 *   The collection.
 */
function readCollection(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/**
 * List the polygons of a Polygon or MultiPolygon geometry.
 * @param {{type: string, coordinates: unknown}} geometry The geometry.
 * @returns {number[][][][]} The polygons, each a list of rings.
 */
function polygonsOf(geometry) {
  return geometry.type === 'Polygon' ? [/** @type {number[][][]} */ (geometry.coordinates)] : /** @type {number[][][][]} */ (geometry.coordinates);
}

/**
 * Read local polygons keyed by one property.
 * @param {string} file A GeoJSON FeatureCollection of Polygon or MultiPolygon features.
 * @param {string} key The property that names each feature (n, dep or insee).
 * @returns {Shape[]} One entry per polygon.
 */
export function loadShapes(file, key) {
  /** @type {Shape[]} */
  const shapes = [];
  for (const feature of readCollection(file).features) {
    for (const polygon of polygonsOf(feature.geometry)) {
      shapes.push({ key: String(feature.properties[key]), rings: polygon.map((ring) => ring.map((pair) => /** @type {Point} */ ([Number(pair[0]), Number(pair[1])]))) });
    }
  }
  return shapes;
}

/**
 * Compute the query box from the union outline: its bounds padded by 0.005 degrees, rounded to 3 decimals.
 * @param {string} file The path of greater-outline.json.
 * @returns {string} The box as "south,west,north,east".
 */
export function queryBox(file) {
  /** @type {number[]} */
  const lons = [];
  /** @type {number[]} */
  const lats = [];
  for (const feature of readCollection(file).features) {
    for (const polygon of polygonsOf(feature.geometry)) {
      for (const pair of polygon[0]) {
        lons.push(Number(pair[0]));
        lats.push(Number(pair[1]));
      }
    }
  }
  /** @type {number[]} */
  const box = [Math.min(...lats) - BBOX_PAD_DEG, Math.min(...lons) - BBOX_PAD_DEG, Math.max(...lats) + BBOX_PAD_DEG, Math.max(...lons) + BBOX_PAD_DEG];
  return box.map((value) => String(roundTo(value, 3))).join(',');
}

/**
 * Build the Overpass QL of the daily query: every place selector of fetch_osm.py, in one box, with edit metadata.
 * @param {string} bbox The box as "south,west,north,east".
 * @param {number} [timeoutSeconds] The server-side timeout written in the query.
 * @returns {string} The query text.
 */
export function buildQuery(bbox, timeoutSeconds = 180) {
  /** @type {string[]} */
  const parts = [];
  for (const selector of SELECTORS) {
    for (const type of ['node', 'way', 'relation']) {
      parts.push(`${type}${selector}["diet:vegan"~"${DIET_VALUES}"];`);
      parts.push(`${type}${selector}["diet:vegetarian"~"${DIET_VALUES}"];`);
    }
  }
  return `[out:json][timeout:${timeoutSeconds}][bbox:${bbox}];\n(\n  ${parts.join('\n  ')}\n);\nout center meta;`;
}

/**
 * Reduce a place name to a comparable key (case, accents, hyphens, Saint/St), as name_key() in the tool.
 * @param {string} text A commune name.
 * @returns {string} Lower-case ASCII letters and digits, with st/ste spelt out.
 */
export function nameKey(text) {
  /** @type {string} */
  const plain = text.normalize('NFKD').replace(/[^\x00-\x7f]/g, '').toLowerCase();
  /** @type {string[]} */
  const words = plain.match(/[a-z0-9]+/g) || [];
  return words.map((word) => (word === 'st' ? 'saint' : word === 'ste' ? 'sainte' : word)).join('');
}

/**
 * Measure how far a point lies from the edges of some rings, in rough degrees.
 * @param {number} lon Longitude.
 * @param {number} lat Latitude.
 * @param {Ring[]} rings The rings.
 * @returns {number} The smallest distance to any edge.
 */
export function distanceToRings(lon, lat, rings) {
  /** @type {number} */
  let best = Infinity;
  /** @type {number} */
  const scale = Math.cos((lat * Math.PI) / 180);
  for (const ring of rings) {
    for (let i = 0; i < ring.length - 1; i += 1) {
      /** @type {number} */
      const ax = (ring[i][0] - lon) * scale;
      /** @type {number} */
      const ay = ring[i][1] - lat;
      /** @type {number} */
      const dx = (ring[i + 1][0] - lon) * scale - ax;
      /** @type {number} */
      const dy = ring[i + 1][1] - lat - ay;
      /** @type {number} */
      const length2 = dx * dx + dy * dy;
      /** @type {number} */
      const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / length2));
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
  }
  return best;
}

/**
 * Test whether a point lies inside a ring (even-odd rule).
 * @param {number} lon Longitude.
 * @param {number} lat Latitude.
 * @param {Ring} ring The ring.
 * @returns {boolean} True inside.
 */
export function inRing(lon, lat, ring) {
  /** @type {boolean} */
  let inside = false;
  /** @type {number} */
  let j = ring.length - 1;
  for (let i = 0; i < ring.length; i += 1) {
    /** @type {Point} */
    const a = ring[i];
    /** @type {Point} */
    const b = ring[j];
    if ((a[1] > lat) !== (b[1] > lat) && lon < ((b[0] - a[0]) * (lat - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
    j = i;
  }
  return inside;
}

/**
 * Find the shape that holds a point.
 * @param {number} lon Longitude.
 * @param {number} lat Latitude.
 * @param {Shape[]} shapes The shapes.
 * @returns {string | null} The key of the first shape holding the point, or null.
 */
export function shapeAt(lon, lat, shapes) {
  for (const shape of shapes) {
    if (inRing(lon, lat, shape.rings[0]) && !shape.rings.slice(1).some((hole) => inRing(lon, lat, hole))) return shape.key;
  }
  return null;
}

/**
 * Read the polygons of veggie-map/data/map that venues are placed in.
 * @param {string} mapDir The folder holding arrondissements.json, departments.json, communes.json and
 *   greater-outline.json.
 * @returns {Places} The polygons and lookups.
 */
export function loadPlaces(mapDir) {
  /** @type {Map<string, {name: string, dep: string}>} */
  const communeNames = new Map();
  /** @type {Map<string, Set<string>>} */
  const communePostcodes = new Map();
  for (const feature of readCollection(path.join(mapDir, 'communes.json')).features) {
    /** @type {Record<string, unknown>} */
    const props = feature.properties;
    communeNames.set(String(props.insee), { name: String(props.name), dep: String(props.dep) });
    communePostcodes.set(String(props.insee), new Set((Array.isArray(props.postcodes) ? props.postcodes : []).map(String)));
  }
  /** @type {Map<string, string>} */
  const byKey = new Map();
  for (const [insee, entry] of communeNames) byKey.set(nameKey(entry.name), insee);
  return {
    arrondissements: loadShapes(path.join(mapDir, 'arrondissements.json'), 'n'),
    departments: loadShapes(path.join(mapDir, 'departments.json'), 'dep'),
    communes: loadShapes(path.join(mapDir, 'communes.json'), 'insee'),
    communeNames,
    communePostcodes,
    byKey,
    bbox: queryBox(path.join(mapDir, 'greater-outline.json')),
  };
}

/**
 * Tell whether addr:postcode lets a place take the commune addr:city names instead of its polygon's.
 * @param {Places} places The polygons.
 * @param {string | null} postcode addr:postcode, or null.
 * @param {string} named INSEE code of the commune addr:city names.
 * @param {string | null} polygon INSEE code of the polygon commune, or null.
 * @returns {boolean} True without a postcode, or when it is one of the named commune's and not of the polygon's.
 */
function postcodeAllows(places, postcode, named, polygon) {
  if (!postcode) return true;
  /** @type {string} */
  const code = postcode.trim();
  /** @type {Set<string>} */
  const own = places.communePostcodes.get(polygon || '') || new Set();
  return (places.communePostcodes.get(named) || new Set()).has(code) && !own.has(code);
}

/**
 * Place a point in a departement and a commune, as Places.locate() in the tool.
 * @param {Places} places The polygons.
 * @param {number} lon Longitude.
 * @param {number} lat Latitude.
 * @param {string | null} postcode addr:postcode (or contact:postcode).
 * @param {string | null} city addr:city.
 * @returns {Located | null} Where it lies, or null outside the four departements.
 */
export function locate(places, lon, lat, postcode, city) {
  /** @type {string | null} */
  const arrPoly = shapeAt(lon, lat, places.arrondissements);
  /** @type {string | null} */
  const dep = arrPoly !== null ? '75' : shapeAt(lon, lat, places.departments);
  if (dep === null) return null;
  if (dep === '75') {
    /** @type {number | undefined} */
    const fromCode = ARR_POSTCODES.get(postcode || '');
    if (fromCode !== undefined) return { dep: '75', commune: 'Paris', arr: fromCode };
    if (arrPoly !== null) return { dep: '75', commune: 'Paris', arr: Number(arrPoly) };
    /** @type {Shape} */
    const nearest = places.arrondissements.reduce((best, shape) => (distanceToRings(lon, lat, shape.rings) < distanceToRings(lon, lat, best.rings) ? shape : best));
    return { dep: '75', commune: 'Paris', arr: Number(nearest.key) };
  }
  /** @type {string | null} */
  let insee = shapeAt(lon, lat, places.communes);
  /** @type {string | undefined} */
  const named = city ? places.byKey.get(nameKey(city)) : undefined;
  /** @type {{name: string, dep: string} | undefined} */
  const namedEntry = named === undefined ? undefined : places.communeNames.get(named);
  if (named !== undefined && named !== insee && namedEntry && namedEntry.dep === dep && postcodeAllows(places, postcode, named, insee)) {
    /** @type {Ring[]} */
    const rings = places.communes.filter((shape) => shape.key === named).flatMap((shape) => shape.rings);
    if (distanceToRings(lon, lat, rings) <= CITY_TOLERANCE_DEG) insee = named;
  }
  if (insee === null) return null;
  return { dep, commune: /** @type {{name: string, dep: string}} */ (places.communeNames.get(insee)).name, arr: null };
}

/**
 * Tell whether the tags mark the place as closed or gone (same rules as is_closed() in the tool).
 * @param {Record<string, string>} tags The OSM tags.
 * @returns {boolean} True when closed.
 */
export function isClosed(tags) {
  /** @type {string[]} */
  const keys = Object.keys(tags);
  /** @type {boolean} */
  const hasMain = 'amenity' in tags || 'shop' in tags;
  /** @type {boolean} */
  const prefixed = keys.some((key) => CLOSED_PREFIXES.some((prefix) => key.startsWith(prefix)));
  if (tags.disused === 'yes') return true;
  if (prefixed && !hasMain) return true;
  if (keys.some((key) => CLOSED_PREFIXES.some((prefix) => key.startsWith(prefix)) && !key.startsWith(HISTORY_PREFIX) && ['amenity', 'shop'].includes(key.split(':').slice(1).join(':')))) return true;
  return ['closed', 'off'].includes(String(tags.opening_hours || '').trim().toLowerCase());
}

/**
 * Classify a place by its diet tags.
 * @param {Record<string, string>} tags The OSM tags.
 * @returns {{kind: string, vegan: string | null, veg: string | null} | null} The kind (vegan, vegetarian or
 *   options) and the kept levels, or null when neither tag says yes, only or limited.
 */
export function dietKind(tags) {
  /** @type {string | null} */
  const vegan = GOOD_LEVELS.has(tags['diet:vegan']) ? tags['diet:vegan'] : null;
  /** @type {string | null} */
  const veg = GOOD_LEVELS.has(tags['diet:vegetarian']) ? tags['diet:vegetarian'] : null;
  if (vegan === null && veg === null) return null;
  if (vegan === 'only') return { kind: 'vegan', vegan, veg };
  if (veg === 'only') return { kind: 'vegetarian', vegan, veg };
  return { kind: 'options', vegan, veg };
}

/**
 * Split the cuisine tag and label each word.
 * @param {string | undefined} raw The raw cuisine value.
 * @returns {string[]} Short labels, Chinese when known, else the word with spaces for underscores; no repeats.
 */
export function cuisineLabels(raw) {
  /** @type {string[]} */
  const labels = [];
  for (const word of String(raw || '').split(/[;,]/).map((item) => item.trim().toLowerCase()).filter(Boolean)) {
    /** @type {string} */
    const label = Object.hasOwn(CUISINE_ZH, word) ? CUISINE_ZH[word] : word.replaceAll('_', ' ');
    if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

/**
 * Keep a website only if it looks like a web address.
 * @param {string | undefined} value The raw website or contact:website tag.
 * @returns {string | null} A URL starting with http(s)://, or null.
 */
export function cleanUrl(value) {
  if (!value) return null;
  /** @type {string} */
  const first = value.split(';')[0].trim();
  if (!first) return null;
  return /^https?:\/\//i.test(first) ? first : `https://${first}`;
}

/**
 * Turn one Overpass element into a venue record, as normalise() in the tool.
 * @param {Element} element The raw element (node, or way/relation with a centre).
 * @param {Places} places The polygons.
 * @returns {Venue | null} The record, or null when the place is closed, unnamed, outside the four departements, or
 *   carries no usable diet tag.
 */
export function normaliseElement(element, places) {
  /** @type {Record<string, string>} */
  const tags = element.tags && typeof element.tags === 'object' ? element.tags : {};
  if (isClosed(tags)) return null;
  /** @type {{kind: string, vegan: string | null, veg: string | null} | null} */
  const diet = dietKind(tags);
  if (!diet) return null;
  /** @type {{lat?: number, lon?: number}} */
  const where = element.type === 'node' ? element : element.center || {};
  if (where.lat === undefined || where.lon === undefined) return null;
  /** @type {number} */
  const lat = Number(where.lat);
  /** @type {number} */
  const lon = Number(where.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  /** @type {string | null} */
  const postcode = (tags['addr:postcode'] || tags['contact:postcode']) ?? null;
  /** @type {Located | null} */
  const located = locate(places, lon, lat, postcode, tags['addr:city'] || null);
  if (!located) return null;
  /** @type {string} */
  const cuisine = tags.cuisine || '';
  /** @type {string[]} */
  const labels = cuisineLabels(cuisine);
  /** @type {string} */
  const addr = [tags['addr:housenumber'], tags['addr:street'] || tags['addr:place']].filter(Boolean).join(' ');
  /** @type {string} */
  const edited = String(element.timestamp || '').slice(0, 10);
  /** @type {string | undefined} */
  const check = tags.check_date || tags['check_date:opening_hours'];
  /** @type {string} */
  const phone = String(tags.phone || tags['contact:phone'] || '').split(';')[0].trim();
  /** @type {Record<string, unknown>} */
  const record = {
    id: `${element.type[0]}${element.id}`,
    name: (tags.name || tags.brand) ?? null,
    lat: roundTo(lat, 6),
    lon: roundTo(lon, 6),
    kind: diet.kind,
    level: diet.kind !== 'options' ? null : diet.vegan === 'yes' || diet.veg === 'yes' ? 'yes' : 'limited',
    vegan: tags['diet:vegan'],
    veg: tags['diet:vegetarian'],
    glutenFree: tags['diet:gluten_free'],
    lactoseFree: tags['diet:lactose_free'],
    jain: tags['diet:jain'],
    cat: tags.amenity || (tags.shop === 'bakery' ? 'bakery' : 'other'),
    cuisine: cuisine || null,
    cuisineZh: cuisine && labels.length ? labels : null,
    addr: addr || null,
    postcode,
    dep: located.dep,
    commune: located.commune,
    arr: located.arr,
    hours: tags.opening_hours,
    website: cleanUrl(tags.website || tags['contact:website']),
    phone: phone || null,
    checked: check ? check.slice(0, 10) : null,
    edited: edited || null,
    osm: `https://www.openstreetmap.org/${element.type}/${element.id}`,
  };
  for (const key of KEEP_FLAGS) if (tags[key]) record[key] = tags[key];
  if (diet.kind !== 'options') {
    /** @type {string[]} */
    const clash = Object.entries(tags).filter(([key, value]) => ANIMAL_DIETS.includes(key.toLowerCase()) && value.trim().toLowerCase() !== 'no').map(([key, value]) => `${key}=${value}`);
    if (clash.length) record.dietOther = clash;
  }
  if (record.name === null) return null;
  /** @type {Venue} */
  const venue = {};
  for (const [key, value] of Object.entries(record)) if (value !== null && value !== undefined) venue[key] = /** @type {string | number | string[]} */ (value);
  return venue;
}

/**
 * Compare two strings by code unit, as Python compares str (the same for every name without astral characters).
 * @param {string} a The first.
 * @param {string} b The second.
 * @returns {number} -1, 0 or 1.
 */
function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Normalise every element of an answer and sort the list as the tool does (departement, arrondissement, commune,
 * lower-case name).
 * @param {Element[]} elements The elements (duplicates by type and id are merged, the last one wins).
 * @param {Places} places The polygons.
 * @returns {Venue[]} The venues.
 */
export function normaliseAll(elements, places) {
  /** @type {Map<string, Element>} */
  const unique = new Map();
  for (const element of elements) unique.set(`${element.type}${element.id}`, element);
  /** @type {Venue[]} */
  const venues = [];
  for (const element of unique.values()) {
    /** @type {Venue | null} */
    const venue = normaliseElement(element, places);
    if (venue) venues.push(venue);
  }
  venues.sort((a, b) => compareText(String(a.dep), String(b.dep)) || Number(a.arr || 0) - Number(b.arr || 0) || compareText(String(a.commune), String(b.commune)) || compareText(String(a.name).toLowerCase(), String(b.name).toLowerCase()));
  return venues;
}

/**
 * Check an Overpass answer before it is normalised: an object with an elements list, an OSM base time and no error
 * remark (Overpass answers 200 with a remark and partial data when a query runs out of time or memory).
 * @param {unknown} answer The decoded JSON.
 * @returns {string} '' when usable, else why not.
 */
export function answerProblem(answer) {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return 'not_an_object';
  /** @type {Record<string, unknown>} */
  const body = /** @type {Record<string, unknown>} */ (answer);
  if (typeof body.remark === 'string' && /error/i.test(body.remark)) return `remark: ${body.remark.slice(0, 200)}`;
  if (!Array.isArray(body.elements)) return 'no_elements';
  /** @type {unknown} */
  const osm3s = body.osm3s;
  if (!osm3s || typeof osm3s !== 'object' || typeof (/** @type {Record<string, unknown>} */ (osm3s)).timestamp_osm_base !== 'string') return 'no_osm_base';
  for (const element of body.elements) {
    if (!element || typeof element !== 'object' || !['node', 'way', 'relation'].includes(String(element.type)) || !Number.isSafeInteger(element.id)) return 'bad_element';
  }
  return '';
}

/**
 * Check a normalised list: every record has an id like n123, a name, coordinates in the box, a known kind and one of
 * the four departements, and no id repeats.
 * @param {Venue[]} venues The list.
 * @param {string} bbox The query box "south,west,north,east".
 * @returns {string} '' when valid, else the first problem.
 */
export function listProblem(venues, bbox) {
  /** @type {number[]} */
  const [south, west, north, east] = bbox.split(',').map(Number);
  /** @type {Set<string>} */
  const seen = new Set();
  for (const venue of venues) {
    /** @type {string} */
    const id = String(venue.id);
    if (!/^[nwr]\d+$/.test(id)) return `bad_id ${id}`;
    if (seen.has(id)) return `repeated_id ${id}`;
    seen.add(id);
    if (typeof venue.name !== 'string') return `no_name ${id}`;
    if (typeof venue.lat !== 'number' || typeof venue.lon !== 'number' || venue.lat < south || venue.lat > north || venue.lon < west || venue.lon > east) return `outside_box ${id}`;
    if (!['vegan', 'vegetarian', 'options'].includes(String(venue.kind))) return `bad_kind ${id}`;
    if (!Object.hasOwn(DEPARTMENT_NAMES, String(venue.dep))) return `bad_dep ${id}`;
    if (typeof venue.commune !== 'string' || !venue.commune) return `no_commune ${id}`;
  }
  return '';
}
