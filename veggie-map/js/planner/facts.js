/**
 * Fact records of a plan: every value a plan card shows (times, the dish count, the hours, the line home, a
 * relaxation, a caveat) is a fact with an id, a kind, the value, its source and the source's date. The texts
 * (js/planner/plan-text.js) are written from these facts only, so nothing on a card is made up; venue names are put in
 * on the phone as they are in the data, never translated. Pure.
 */

/**
 * @typedef {{id: string, kind: 'time' | 'count' | 'text' | 'flag' | 'name' | 'minutes', value: any, source: string,
 *   date: string}} Fact
 */

/**
 * Every fact id a plan may carry. The texts may name only these (dev/test-plan-text.mjs checks it).
 * @type {string[]}
 */
export const FACT_IDS = [
  'venue.name', 'venue.fit', 'venue.dishes', 'venue.hours', 'venue.phone', 'venue.place',
  'trip.depart', 'trip.arrive', 'trip.minutes', 'trip.walk',
  'meal.minutes',
  'home.lead', 'home.last', 'home.whose', 'home.status', 'home.arrive', 'home.line',
  'timetable.published', 'timetable.calendar',
  'park.name', 'park.walk',
  'caveat.schedule', 'caveat.holiday', 'caveat.allium', 'caveat.alliumRisk', 'caveat.alcohol', 'caveat.hoursUnknown',
  'caveat.hoursOld', 'caveat.parkHours', 'caveat.noctilien', 'caveat.checkDiet',
];

/** The sources facts name, by key (shown behind 为什么 with their dates). @type {Record<string, string>} */
export const SOURCES = {
  osm: 'osm',
  menu: 'menu',
  gtfs: 'gtfs',
  rules: 'rules',
  green: 'green',
};

/**
 * Make one fact.
 * @param {string} id The fact id (one of FACT_IDS).
 * @param {Fact['kind']} kind The kind of value.
 * @param {any} value The value.
 * @param {string} source The source key (SOURCES).
 * @param {string} [date] The source's date, YYYY-MM-DD or ISO; '' when it has none.
 * @returns {Fact} The fact.
 * @throws {Error} When the id is not one of FACT_IDS (a programming error, caught by the checks).
 */
export function fact(id, kind, value, source, date = '') {
  if (!FACT_IDS.includes(id)) throw new Error(`unknown fact id ${id}`);
  return { id, kind, value, source, date: String(date || '') };
}

/**
 * Index facts by id.
 * @param {Fact[]} facts The facts.
 * @returns {Record<string, Fact>} The facts by id (the last of an id wins).
 */
export function byId(facts) {
  /** @type {Record<string, Fact>} */
  const out = {};
  for (const item of facts) out[item.id] = item;
  return out;
}
