/**
 * What the planner works from, gathered once: the named parks, gardens and woods of data/map/green.json and
 * greater-green.json (as points along their edges, so a big wood is near wherever its edge is), the rail stations of
 * the timetable (for station names in requests and the home picker), the communes of data/map/communes.json, and the
 * bundled timetable's calendar (data/transit/feed.json). Everything is read from the app's own files; nothing goes
 * to a network service.
 */
import { placeIndexOf } from '../search-words.js';

/**
 * @typedef {import('./intent-rules.js').NamedPoint} NamedPoint
 * @typedef {NamedPoint & {kind: string}} ParkPoint
 * @typedef {(file: string) => Promise<unknown>} Loader
 * @typedef {{parks: ParkPoint[], parkNames: NamedPoint[], stations: NamedPoint[],
 *   communes: Map<string, import('../search-words.js').PlaceEntry>, feed: import('./service-day.js').Feed | null}} PlannerData
 */

/** The files of named green areas. @type {string[]} */
export const GREEN_FILES = ['data/map/green.json', 'data/map/greater-green.json'];
/** The timetable's calendar. @type {string} */
export const FEED_FILE = 'data/transit/feed.json';
/** The communes of the inner ring. @type {string} */
export const COMMUNES_FILE = 'data/map/communes.json';
/** Kept points of one green area's edge, at most. @type {number} */
export const EDGE_POINTS = 24;

/**
 * Turn the features of green files into named points: the centre of each area and up to EDGE_POINTS points of its
 * outer edge; areas without a name are left out (a plan never names a park that has no name).
 * @param {unknown[]} files The parsed files (a missing one is null).
 * @returns {{parks: ParkPoint[], parkNames: NamedPoint[]}} The points, and one point per name (for the parser).
 */
export function parkPointsOf(files) {
  /** @type {ParkPoint[]} */
  const parks = [];
  /** @type {Map<string, NamedPoint>} */
  const names = new Map();
  for (const file of files) {
    /** @type {unknown[]} */
    const features = file && typeof file === 'object' && Array.isArray(/** @type {{features?: unknown}} */ (file).features) ? /** @type {unknown[]} */ (/** @type {{features: unknown[]}} */ (file).features) : [];
    for (const raw of features) {
      /** @type {Record<string, any>} */
      const feature = raw && typeof raw === 'object' ? /** @type {Record<string, any>} */ (raw) : {};
      /** @type {Record<string, any>} */
      const props = feature.properties || {};
      /** @type {string} */
      const name = typeof props.name === 'string' ? props.name.trim() : '';
      if (!name || !feature.geometry) continue;
      /** @type {number[][]} */
      const ring = outerRing(feature.geometry);
      if (ring.length < 3) continue;
      /** @type {number} */
      const lon = ring.reduce((sum, point) => sum + point[0], 0) / ring.length;
      /** @type {number} */
      const lat = ring.reduce((sum, point) => sum + point[1], 0) / ring.length;
      /** @type {string} */
      const kind = String(props.kind || 'park');
      parks.push({ name, lon, lat, kind });
      /** @type {number} */
      const step = Math.max(1, Math.ceil(ring.length / EDGE_POINTS));
      for (let i = 0; i < ring.length; i += step) parks.push({ name, lon: ring[i][0], lat: ring[i][1], kind });
      if (!names.has(name)) names.set(name, { name, lon, lat });
    }
  }
  return { parks, parkNames: [...names.values()] };
}

/**
 * Give the largest outer ring of a polygon or multipolygon.
 * @param {{type?: string, coordinates?: any}} geometry The geometry.
 * @returns {number[][]} The ring's points [lon, lat]; empty for other geometries.
 */
function outerRing(geometry) {
  if (geometry.type === 'Polygon' && Array.isArray(geometry.coordinates)) return geometry.coordinates[0] || [];
  if (geometry.type === 'MultiPolygon' && Array.isArray(geometry.coordinates)) {
    /** @type {number[][]} */
    let best = [];
    for (const polygon of geometry.coordinates) if (polygon && polygon[0] && polygon[0].length > best.length) best = polygon[0];
    return best;
  }
  return [];
}

/**
 * Check the calendar file: two YYYYMMDD days and an ISO publication time.
 * @param {unknown} file The parsed file.
 * @returns {import('./service-day.js').Feed | null} The calendar, or null when it is missing or broken (then no
 *   leave-by is given).
 */
export function cleanFeed(file) {
  if (!file || typeof file !== 'object') return null;
  /** @type {Record<string, unknown>} */
  const value = /** @type {Record<string, unknown>} */ (file);
  if (!/^\d{8}$/.test(String(value.calendar_start)) || !/^\d{8}$/.test(String(value.calendar_end))) return null;
  if (!Number.isFinite(Date.parse(String(value.published)))) return null;
  return { calendar_start: String(value.calendar_start), calendar_end: String(value.calendar_end), published: String(value.published) };
}

/** The data once read. @type {Promise<PlannerData> | null} */
let reading = null;

/**
 * Read the planner's files once (parks, communes, calendar) and the station names from the router.
 * @param {Loader} load Reads a file of the app as parsed JSON (null when missing).
 * @param {(message: Record<string, unknown>) => Promise<any>} route The router (askPlanner).
 * @returns {Promise<PlannerData>} The data.
 */
export function plannerData(load, route) {
  if (!reading) {
    reading = (async () => {
      /** @type {unknown[]} */
      const [green, greater, communes, feed] = await Promise.all([...GREEN_FILES, COMMUNES_FILE, FEED_FILE].map((file) => load(file).catch(() => null)));
      /** @type {NamedPoint[]} */
      let stations = [];
      try {
        /** @type {unknown} */
        const answer = await route({ type: 'stations' });
        stations = Array.isArray(answer) ? /** @type {NamedPoint[]} */ (answer) : [];
      } catch (error) {
        stations = [];
      }
      return { ...parkPointsOf([green, greater]), stations, communes: placeIndexOf(communes), feed: cleanFeed(feed) };
    })();
    reading.catch(() => {
      reading = null;
    });
  }
  return reading;
}

/**
 * Forget the data read (for the checks).
 * @returns {void}
 */
export function forgetPlannerData() {
  reading = null;
}

/**
 * Give today's Paris date of a clock (YYYY-MM-DD).
 * @param {import('./service-day.js').Clock} now The clock.
 * @returns {string} The date.
 */
export function todayOf(now) {
  return `${now.date.year}-${String(now.date.month).padStart(2, '0')}-${String(now.date.day).padStart(2, '0')}`;
}

/**
 * Put together what makePlans() works from, out of the store, the planner's files, the saved homes and the router.
 * @param {{data: typeof import('../store.js').data, state: typeof import('../store.js').state,
 *   nowParis: () => import('./service-day.js').Clock, dietFit: typeof import('../store.js').dietFit,
 *   eatCount: typeof import('../store.js').eatCount}} store The store module (or a stand-in in the checks).
 * @param {PlannerData} files The planner's files.
 * @param {import('./leave-by.js').Home[]} homes The saved homes.
 * @param {(message: Record<string, unknown>, date: string) => Promise<any>} route The router.
 * @param {(venue: import('../store.js').Venue, date: string) => {type: string, from: string, to: string} | null} notice
 *   A venue's closure notice (siteNotice of js/site-facts.js).
 * @returns {import('./planner.js').PlannerInput} The input.
 */
export function plannerInput(store, files, homes, route, notice) {
  /** @type {import('./service-day.js').Clock} */
  const now = store.nowParis();
  return {
    venues: store.data.venues,
    profile: store.state.profile,
    now,
    today: todayOf(now),
    origin: { lon: store.data.here.lon, lat: store.data.here.lat, real: Boolean(store.data.here.real) },
    homes,
    feed: files.feed,
    parks: files.parks,
    fit: (venue, profile) => store.dietFit(venue, profile),
    count: (venue, profile) => store.eatCount(venue, profile),
    notice,
    route,
    osmDate: String((store.data.meta.osm && store.data.meta.osm.base) || '').slice(0, 10),
  };
}

/**
 * Put together what the rule parser can recognise: communes, stations and parks by name, the Paris minute and year.
 * @param {PlannerData} files The planner's files.
 * @param {import('./service-day.js').Clock} now The Paris clock.
 * @returns {import('./intent-rules.js').ParseContext} The context.
 */
export function parseContext(files, now) {
  return { communes: files.communes, stations: files.stations, parks: files.parkNames, clock: now.minutes, year: now.date.year };
}
