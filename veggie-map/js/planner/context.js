/**
 * What the planner works from, gathered once: the rail stations of the timetable (for station names in requests and
 * the home picker), the communes of data/map/communes.json, and the bundled timetable's calendar (data/transit/feed.json). Everything is read from the app's own files; nothing goes
 * to a network service.
 */
import { placeIndexOf } from '../search-words.js';

/**
 * @typedef {import('./intent-rules.js').NamedPoint} NamedPoint
 * @typedef {(file: string) => Promise<unknown>} Loader
 * @typedef {{stations: NamedPoint[],
 *   communes: Map<string, import('../search-words.js').PlaceEntry>, feed: import('./service-day.js').Feed | null}} PlannerData
 */

/** The timetable's calendar. @type {string} */
export const FEED_FILE = 'data/transit/feed.json';
/** The communes of the inner ring. @type {string} */
export const COMMUNES_FILE = 'data/map/communes.json';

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
 * Read the planner's files once (communes, calendar) and the station names from the router.
 * @param {Loader} load Reads a file of the app as parsed JSON (null when missing).
 * @param {(message: Record<string, unknown>) => Promise<any>} route The router (askPlanner).
 * @returns {Promise<PlannerData>} The data.
 */
export function plannerData(load, route) {
  if (!reading) {
    reading = (async () => {
      /** @type {unknown[]} */
      const [communes, feed] = await Promise.all([COMMUNES_FILE, FEED_FILE].map((file) => load(file).catch(() => null)));
      /** @type {NamedPoint[]} */
      let stations = [];
      try {
        /** @type {unknown} */
        const answer = await route({ type: 'stations' });
        stations = Array.isArray(answer) ? /** @type {NamedPoint[]} */ (answer) : [];
      } catch (error) {
        stations = [];
      }
      return { stations, communes: placeIndexOf(communes), feed: cleanFeed(feed) };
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
    fit: (venue, profile) => store.dietFit(venue, profile),
    count: (venue, profile) => store.eatCount(venue, profile),
    notice,
    route,
    osmDate: String((store.data.meta.osm && store.data.meta.osm.base) || '').slice(0, 10),
  };
}

/**
 * Put together what the rule parser can recognise: communes and stations by name, the Paris minute and year.
 * @param {PlannerData} files The planner's files.
 * @param {import('./service-day.js').Clock} now The Paris clock.
 * @returns {import('./intent-rules.js').ParseContext} The context.
 */
export function parseContext(files, now) {
  return { communes: files.communes, stations: files.stations, clock: now.minutes, year: now.date.year };
}
