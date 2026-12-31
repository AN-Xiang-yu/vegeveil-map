/**
 * Public-transport journeys (metro, RER, tram, Transilien and buses, Noctilien included), worked out in the browser: no
 * routing server.
 *
 * The timetable is the Île-de-France Mobilités GTFS feed (Licence Mobilités; see data/transit/SOURCES.md), built by
 * tools/build_transit.py for three service days: a weekday (data/transit/network.json for rail, read first, and
 * data/transit/bus.json for the buses, numbered after it and joined once loaded), a Saturday (network-sat.json,
 * bus-sat.json) and a Sunday (network-sun.json, bus-sun.json). serviceDayFor() picks the day from the Paris date of the
 * departure (French public holidays take the Sunday), and only that day's files are read, plus small edge files of
 * the day before (its late trips, for a departure after midnight) and of the day after (its early trips) when those
 * days are of another kind; on a Friday the weekday's late trips are replaced by the Friday's. Every file of one kind
 * has the same stop numbering. Until the buses are in, or when they cannot be read, journeys are by rail alone and
 * say so in TripPlan.buses. The search is RAPTOR (Delling, Pajor and
 * Werneck, "Round-Based Public Transit Routing", 2012): round k finds the earliest arrival at every stop with k
 * rides, so the rounds also give the choice between the fastest journey and one with fewer changes.
 *
 * The walks at both ends go to and from the stops within ACCESS_RADIUS metres (every rail stop; of the bus stops only
 * the nearest one of each line, at most ACCESS_BUS_MAX): along the streets (walk-route.js) when the street network has
 * loaded and both places are on it, else the straight line times DETOUR. Walks between stations use the transfer
 * times of the feed, and between nearby bus stops the short walks added by the build.
 *
 * Rail is preferred: the search also runs without buses, and a journey with a bus is kept only when it arrives more
 * than RAIL_PREFERENCE minutes before the rail journey with as many rides. A journey with one more ride is offered
 * only when it arrives at least MIN_SAVING minutes earlier than the best one with fewer rides, and one with fewer rides
 * only when it arrives at most OPTION_SLACK minutes (or OPTION_SLACK_SHARE of the fastest journey's duration) after
 * the fastest.
 *
 * Times are minutes after midnight of the day of the query (fractional, since the feed has times to the second);
 * a value of 1440 or more is the next day. A trip of the service day before that the feed runs at 24:30 serves a
 * query at 00:30 (Friday night into Saturday morning: the Friday's late trips).
 */
import { WALK_SPEED, streetMetres, walkNetReady, walkRoute } from './walk-route.js';

/** Metres per degree of latitude (mean Earth radius 6371008.8 m). @type {number} */
const METRES_PER_DEGREE = (6371008.8 * Math.PI) / 180;
/** Seconds in a day. @type {number} */
const DAY = 86400;
/** Stops farther than this from the start or the end, in a straight line, are not walked to (metres). @type {number} */
export const ACCESS_RADIUS = 800;
/** Straight-line distance times this gives the walking distance when no street walk is known. @type {number} */
export const DETOUR = 1.3;
/** Most changes of train in one journey. @type {number} */
export const MAX_TRANSFERS = 4;
/** A journey with fewer changes is preferred when it arrives at most this much later than the fastest (minutes). @type {number} */
export const FEWER_CHANGES_SLACK = 5;
/** With no ride at all, walking is still offered up to this distance (metres). @type {number} */
export const WALK_ONLY_MAX = 5000;
/** Of the bus stops within ACCESS_RADIUS, at most this many are walked to (the nearest of each line). @type {number} */
export const ACCESS_BUS_MAX = 24;
/** A journey with a bus must arrive more than this before the rail journey with as many rides (minutes). @type {number} */
export const RAIL_PREFERENCE = 2;
/** A journey with one more ride must arrive at least this much earlier than the best with fewer rides (minutes). @type {number} */
export const MIN_SAVING = 3;
/** A journey with fewer rides is offered only when it arrives at most this much after the fastest (minutes), ... @type {number} */
export const OPTION_SLACK = 20;
/** ... or, when more, at most this share of the fastest journey's duration after it. @type {number} */
export const OPTION_SLACK_SHARE = 0.5;
/** Modes of the bus file (route.mode): day buses and Noctilien night buses. @type {Set<string>} */
const BUS_MODES = new Set(['bus', 'night']);
/** Flag of a stop of a pattern where nobody may board. @type {number} */
const NO_BOARD = 1;
/** Flag of a stop of a pattern where nobody may alight. @type {number} */
const NO_ALIGHT = 2;
/** Label kinds of a stop in one round. @type {{NONE: number, ACCESS: number, RIDE: number, WALK: number}} */
const KIND = { NONE: 0, ACCESS: 1, RIDE: 2, WALK: 3 };
/** Every day offset a pattern can serve: the service day before (-1), of (0) and after (+1) the query's date. @type {number[]} */
const OFFSETS = [-1, 0, 1];
/** Day mask of a pattern that serves all three offsets (bit offset + 1). @type {number} */
const ALL_DAYS = 7;
/** A trip leaving its first stop at this time or later is a late trip when the file does not say (seconds). @type {number} */
const LATE_FROM = 79200;
/** The folder of the timetable files. @type {string} */
const DIR = 'data/transit/';
/** File name endings of the day kinds. @type {Record<ServiceKind, string>} */
const SUFFIX = { weekday: '', friday: '-fri', saturday: '-sat', sunday: '-sun' };
/** Weekday names, Monday first, as Intl writes them in en-GB. @type {string[]} */
const WEEKDAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/**
 * @typedef {{lon: number, lat: number, name?: string}} Place
 * @typedef {{name: string, lon: number, lat: number}} Point
 * @typedef {{short: string, long: string, color: string, text: string, mode: string}} Route
 * @typedef {{kind: 'walk', from: Point, to: Point, depart: number, arrive: number, minutes: number, meters: number,
 *   coords: Array<[number, number]>, transfer: boolean, street: boolean}} WalkLeg
 * @typedef {{name: string, lon: number, lat: number, time: number}} StopTime
 * @typedef {{kind: 'ride', route: Route, headsign: string, board: StopTime, alight: StopTime, stops: number,
 *   minutes: number, coords: Array<[number, number]>, day: number}} RideLeg day: the trip is of the service day before
 *   (-1), of (0) or after (+1) the date of the departure.
 * @typedef {{legs: Array<WalkLeg | RideLeg>, depart: number, arrive: number, minutes: number, transfers: number}} Journey
 * @typedef {'weekday' | 'saturday' | 'sunday'} ServiceDay The timetable of a date.
 * @typedef {'weekday' | 'friday' | 'saturday' | 'sunday'} ServiceKind A kind of service day of the files (a Friday
 *   has its own late trips).
 * @typedef {{serviceDay: ServiceDay, holiday: boolean, night: ServiceKind}} DayChoice What a date runs: its timetable,
 *   whether it is a French public holiday, and whose late trips its night runs.
 * @typedef {Journey & {options: Journey[], walk: Journey | null, suggestWalk: boolean, buses: boolean,
 *   serviceDay: ServiceDay, holiday: boolean, date: string}} TripPlan The plan; buses is false when the bus timetable
 *   was not part of the search (not loaded yet, or not readable); serviceDay and holiday say which timetable the date
 *   of the departure (date, YYYY-MM-DD in Paris, "" when the timetable was decoded without one) runs.
 * @typedef {{path: string, mask: number, dropLate: boolean}} Source One timetable file of a date: its path, the day
 *   offsets its trips serve (bit offset + 1) and whether its late trips are left out (a weekday file on a Friday).
 * @typedef {{key: string, choice: DayChoice, rail: Source[], bus: Source[]}} DaySources The files a date needs, rail
 *   first; key is the same for two dates that need the same files the same way.
 * @typedef {{stop: number, secs: number, meters: number, street: boolean}} Link A stop near one end of the journey
 *   and the walk to it.
 * @typedef {{kind: 'ride', pattern: number, trip: number, day: number, board: number, alight: number} |
 *   {kind: 'walk', from: number, to: number, secs: number}} Step
 * @typedef {{round: number, arrive: number, stop: number, steps: Step[], bus?: boolean}} Found One journey from the
 *   search: the stop it leaves the network at, the arrival at the end (seconds, after the last walk), its rides and
 *   walks in order, and (planTrip) whether a ride is by bus.
 */

/**
 * @typedef {{
 *   serviceDate: string, attribution: string, date: string, serviceDay: ServiceDay, holiday: boolean,
 *   routes: Route[],
 *   stopName: string[], stopLon: Float64Array, stopLat: Float64Array, change: Int32Array, railStops: number,
 *   footStart: Int32Array, footTo: Int32Array, footSecs: Int32Array,
 *   heads: string[],
 *   patRoute: Int32Array, patBus: Uint8Array, patHead: Int32Array, patLen: Int32Array, patStart: Int32Array, patStops: Int32Array,
 *   patFlags: Uint8Array, patTrips: Int32Array, patBase: Int32Array, patDays: Uint8Array, times: Int32Array,
 *   atStart: Int32Array, atPattern: Int32Array, atIndex: Int32Array
 * }} Network Decoded timetable. Pattern p visits patStops[patStart[p] ... patStart[p] + patLen[p] - 1]; trip t of it
 *   arrives at its stop i at times[patBase[p] + (t * patLen[p] + i) * 2] and leaves one place further (seconds).
 *   The patterns at stop s are atPattern/atIndex[atStart[s] ... atStart[s + 1] - 1]; the walks from stop s are
 *   footTo/footSecs[footStart[s] ... footStart[s + 1] - 1]. Stops from railStops on are bus stops; patBus[p] is 1 for a
 *   bus pattern; patDays[p] has bit d + 1 set when its trips run on the day offset d (-1, 0, +1) of the query.
 * @typedef {{part: any, mask: number, dropLate: number}} Table One file's patterns to decode: the parsed file, its day
 *   mask, and the time from which a trip counts as late and is left out (-1 to keep every trip).
 */

/** @type {Network | null} */
let net = null;
/** The rail timetable as read (network.json), kept to join the buses to it. @type {any} */
let railData = null;
/** True once the buses (bus.json) are part of the timetable. @type {boolean} */
let withBuses = false;
/** The files read and kept (rail and edge files; the large bus day files are not kept), by path. @type {Map<string, Promise<any>>} */
const kept = new Map();
/**
 * The date the timetable is being loaded or was loaded for: its files, the parsed rail files, and the loads of the
 * rail and the bus timetables. Null before the first load.
 * @type {{sources: DaySources, date: string, railFiles: any[] | null, rail: Promise<boolean> | null, bus: Promise<boolean> | null} | null}
 */
let current = null;

/**
 * Add up a delta-encoded list.
 * @param {number[]} values values[0], values[1] - values[0], ...
 * @returns {number[]} The original values.
 */
function undelta(values) {
  /** @type {number[]} */
  const out = new Array(values.length);
  /** @type {number} */
  let sum = 0;
  for (/** @type {number} */ let i = 0; i < values.length; i += 1) {
    sum += values[i];
    out[i] = sum;
  }
  return out;
}

/**
 * Tell whether a bus file belongs to a rail file: numbered right after it (and of the same service day).
 * @param {any} rail The parsed rail day file (network*.json).
 * @param {any} bus The parsed bus day file (bus*.json).
 * @returns {boolean} True when the two can be joined.
 */
function busFits(rail, bus) {
  return Boolean(bus && bus.format === 'veggie-transit-bus-1' && bus.base && bus.service_date === rail.service_date
    && (bus.rail_numbering || '') === (rail.numbering || '')
    && bus.base.stops === rail.stops.name.length && bus.base.routes === rail.routes.short.length && bus.base.headsigns === rail.headsigns.length);
}

/**
 * Tell whether an edge file (late or early trips of one day) is numbered like a day file.
 * @param {any} edge The parsed edge file (network-late*.json, bus-early*.json, ...).
 * @param {any} day The parsed day file of the same kind (rail or bus).
 * @returns {boolean} True when its trips can be joined to that day file's stops.
 */
function edgeFits(edge, day) {
  return Boolean(edge && day && edge.format === 'veggie-transit-edge-1' && edge.numbering && edge.numbering === day.numbering && edge.patterns && edge.trips);
}

/**
 * Tell the service day of a file from what it says, else from the weekday of its service date.
 * @param {any} data A parsed day file.
 * @returns {ServiceDay} Its timetable kind.
 */
function serviceDayOf(data) {
  if (data && (data.service_day === 'weekday' || data.service_day === 'saturday' || data.service_day === 'sunday')) return data.service_day;
  /** @type {number} */
  const weekday = data && data.service_date ? new Date(`${data.service_date}T12:00:00Z`).getUTCDay() : 2;
  return weekday === 6 ? 'saturday' : weekday === 0 ? 'sunday' : 'weekday';
}

/**
 * Decode network.json (format veggie-transit-1) into the arrays the search uses, optionally with the buses of
 * bus.json (format veggie-transit-bus-1, numbered after network.json) joined to it. The one day runs on the day before,
 * of and after every query (use buildForDate() for the timetables of a real date).
 * @param {any} data The parsed network.json.
 * @param {any} [bus] The parsed bus.json; left out, or not matching network.json, for rail alone.
 * @returns {boolean} True when the timetable has at least one trip.
 */
export function buildTransit(data, bus) {
  if (!data || data.format !== 'veggie-transit-1') {
    net = null;
    railData = null;
    withBuses = false;
    return false;
  }
  /** @type {any[]} */
  const statics = bus && busFits(data, bus) ? [data, bus] : [data];
  /** @type {Table[]} */
  const tables = statics.map((part) => ({ part, mask: ALL_DAYS, dropLate: -1 }));
  /** @type {boolean} */
  const ok = assemble(statics, tables, { date: '', serviceDay: serviceDayOf(data), holiday: false });
  railData = data;
  return ok;
}

/**
 * Decode the stops of the day files and the patterns of a set of files (day files and edge files, each with the day
 * offsets it serves) into the arrays the search uses.
 * @param {any[]} statics The rail day file, then optionally the bus day file joined to it (stops, lines, headsigns, walks).
 * @param {Table[]} tables The files whose patterns and trips are decoded, with their day masks.
 * @param {{date: string, serviceDay: ServiceDay, holiday: boolean}} meta The date planned for and its timetable.
 * @returns {boolean} True when the timetable has at least one trip.
 */
function assemble(statics, tables, meta) {
  net = null;
  withBuses = false;
  /** @type {any} */
  const data = statics[0];
  /** @type {number} */
  const stopCount = statics.reduce((sum, part) => sum + part.stops.name.length, 0);
  /** @type {Route[]} */
  const routes = [];
  for (const part of statics) {
    for (/** @type {number} */ let i = 0; i < part.routes.short.length; i += 1) {
      routes.push({
        short: part.routes.short[i], long: part.routes.long[i], color: `#${part.routes.color[i]}`, text: `#${part.routes.text[i]}`, mode: part.routes.mode[i],
      });
    }
  }
  /** @type {Float64Array} */
  const stopLon = Float64Array.from(statics.flatMap((part) => undelta(part.stops.lon)), (v) => v / 1e5);
  /** @type {Float64Array} */
  const stopLat = Float64Array.from(statics.flatMap((part) => undelta(part.stops.lat)), (v) => v / 1e5);
  /* walks between stops, grouped by the stop they start from */
  /** @type {number[]} */
  const footFrom = statics.flatMap((part) => undelta(part.transfers.from));
  /** @type {number[]} */
  const footToAll = statics.flatMap((part) => part.transfers.to);
  /** @type {number[]} */
  const footSecsAll = statics.flatMap((part) => part.transfers.secs);
  /** @type {Int32Array} */
  const footStart = new Int32Array(stopCount + 1);
  for (const s of footFrom) footStart[s + 1] += 1;
  for (/** @type {number} */ let s = 0; s < stopCount; s += 1) footStart[s + 1] += footStart[s];
  /** @type {Int32Array} */
  const footTo = new Int32Array(footFrom.length);
  /** @type {Int32Array} */
  const footSecs = new Int32Array(footFrom.length);
  /** @type {Int32Array} */
  const fill = footStart.slice(0, stopCount);
  for (/** @type {number} */ let i = 0; i < footFrom.length; i += 1) {
    /** @type {number} */
    const at = fill[footFrom[i]];
    fill[footFrom[i]] += 1;
    footTo[at] = footToAll[i];
    footSecs[at] = footSecsAll[i];
  }
  /* patterns and their trips, file by file; a file that leaves its late trips out drops them here */
  /** @type {number} */
  let room = 0;
  /** @type {number} */
  let stopRoom = 0;
  for (const table of tables) {
    for (/** @type {number} */ let p = 0; p < table.part.patterns.len.length; p += 1) {
      room += table.part.patterns.trips[p] * table.part.patterns.len[p] * 2;
      stopRoom += table.part.patterns.len[p];
    }
  }
  /** @type {Int32Array} */
  const timesAll = new Int32Array(room);
  /** @type {Int32Array} */
  const stopsAll = new Int32Array(stopRoom);
  /** @type {number[]} */
  const flagsAll = [];
  /** @type {number[]} */
  const lens = [];
  /** @type {number[]} */
  const tripCounts = [];
  /** @type {number[]} */
  const routeOf = [];
  /** @type {number[]} */
  const headOf = [];
  /** @type {number[]} */
  const daysOf = [];
  /** @type {number[]} */
  const bases = [0];
  /** @type {number} */
  let timeAt = 0;
  /** @type {number} */
  let stopAt = 0;
  /** @type {number} */
  let tripTotal = 0;
  for (const table of tables) {
    /** @type {any} */
    const pats = table.part.patterns;
    /* the rail files have no dwell field: their profiles always hold the dwells */
    /** @type {number[]} */
    const dwells = pats.dwell || pats.len.map(() => 1);
    /** @type {number[]} */
    const profiles = table.part.profiles;
    /** @type {number[]} */
    const tripStart = table.part.trips.start;
    /** @type {number[]} */
    const tripProfile = table.part.trips.profile;
    /** @type {number} */
    let profileAt = 0;
    /** @type {number} */
    let tripAt = 0;
    /** @type {number} */
    let deltaAt = 0;
    for (/** @type {number} */ let p = 0; p < pats.len.length; p += 1) {
      /** @type {number} */
      const len = pats.len[p];
      /** @type {boolean} */
      const waits = dwells[p] !== 0;
      /** @type {number} */
      const width = waits ? 2 * (len - 1) : len - 1;
      /** @type {number} */
      const profileBase = profileAt;
      profileAt += pats.profiles[p] * width;
      /** @type {number} */
      const first = timeAt;
      /** @type {number} */
      let count = 0;
      /** @type {number} */
      let start = 0;
      for (/** @type {number} */ let t = 0; t < pats.trips[p]; t += 1) {
        start += tripStart[tripAt];
        /** @type {number} */
        const profile = profileBase + tripProfile[tripAt] * width;
        tripAt += 1;
        /** @type {number} */
        const at = first + count * len * 2;
        /** @type {number} */
        let clock = start;
        timesAll[at] = clock;
        timesAll[at + 1] = clock;
        if (waits) {
          for (/** @type {number} */ let j = 0; j < width; j += 1) {
            clock += profiles[profile + j];
            timesAll[at + 2 + j] = clock;
          }
        } else {
          /* hops only: arrival and departure are the same at every stop */
          for (/** @type {number} */ let j = 0; j < width; j += 1) {
            clock += profiles[profile + j];
            timesAll[at + 2 + j * 2] = clock;
            timesAll[at + 3 + j * 2] = clock;
          }
        }
        /* a late trip: leaves its first stop at dropLate or later, or arrives after midnight */
        if (table.dropLate >= 0 && (start >= table.dropLate || timesAll[at + (len - 1) * 2] >= DAY)) continue;
        count += 1;
      }
      /** @type {number} */
      let stop = 0;
      for (/** @type {number} */ let i = 0; i < len; i += 1) {
        stop += pats.stops[deltaAt + i];
        if (count) stopsAll[stopAt + i] = stop;
      }
      if (count) {
        for (/** @type {number} */ let i = 0; i < len; i += 1) flagsAll.push(pats.flags[deltaAt + i]);
        lens.push(len);
        tripCounts.push(count);
        routeOf.push(pats.route[p]);
        headOf.push(pats.head[p]);
        daysOf.push(table.mask);
        timeAt += count * len * 2;
        bases.push(timeAt);
        stopAt += len;
        tripTotal += count;
      }
      deltaAt += len;
    }
  }
  /** @type {number} */
  const patCount = lens.length;
  /** @type {Int32Array} */
  const patLen = Int32Array.from(lens);
  /** @type {Int32Array} */
  const patStart = new Int32Array(patCount + 1);
  for (/** @type {number} */ let p = 0; p < patCount; p += 1) patStart[p + 1] = patStart[p] + patLen[p];
  /** @type {Int32Array} */
  const patStops = stopsAll.slice(0, stopAt);
  /* which patterns stop where */
  /** @type {Int32Array} */
  const atStart = new Int32Array(stopCount + 1);
  for (/** @type {number} */ let i = 0; i < patStops.length; i += 1) atStart[patStops[i] + 1] += 1;
  for (/** @type {number} */ let s = 0; s < stopCount; s += 1) atStart[s + 1] += atStart[s];
  /** @type {Int32Array} */
  const atPattern = new Int32Array(patStops.length);
  /** @type {Int32Array} */
  const atIndex = new Int32Array(patStops.length);
  /** @type {Int32Array} */
  const atFill = atStart.slice(0, stopCount);
  for (/** @type {number} */ let p = 0; p < patCount; p += 1) {
    for (/** @type {number} */ let i = 0; i < patLen[p]; i += 1) {
      /** @type {number} */
      const s = patStops[patStart[p] + i];
      atPattern[atFill[s]] = p;
      atIndex[atFill[s]] = i;
      atFill[s] += 1;
    }
  }
  /** @type {Int32Array} */
  const patRoute = Int32Array.from(routeOf);
  /** @type {Uint8Array} */
  const patBus = Uint8Array.from(patRoute, (r) => (BUS_MODES.has(routes[r].mode) ? 1 : 0));
  net = {
    serviceDate: data.service_date || '', attribution: data.attribution || '', date: meta.date, serviceDay: meta.serviceDay, holiday: meta.holiday, routes,
    stopName: statics.flatMap((part) => part.stops.name), stopLon, stopLat, change: Int32Array.from(statics.flatMap((part) => part.stops.change)),
    railStops: data.stops.name.length,
    footStart, footTo, footSecs, heads: statics.flatMap((part) => part.headsigns),
    patRoute, patBus, patHead: Int32Array.from(headOf), patLen, patStart, patStops,
    patFlags: Uint8Array.from(flagsAll), patTrips: Int32Array.from(tripCounts), patBase: Int32Array.from(bases), patDays: Uint8Array.from(daysOf),
    times: timesAll.slice(0, timeAt),
    atStart, atPattern, atIndex,
  };
  withBuses = statics.length > 1;
  return tripTotal > 0;
}

/**
 * Join the buses of bus.json to the rail timetable decoded by buildTransit().
 * @param {any} bus The parsed bus.json.
 * @returns {boolean} True when the buses are now part of the timetable; false (rail alone kept) when there is no rail
 *   timetable yet or the bus file does not belong to it.
 */
export function addBuses(bus) {
  if (!railData || !busFits(railData, bus)) return false;
  /** @type {any} */
  const rail = railData;
  /** @type {boolean} */
  const ok = buildTransit(rail, bus);
  if (!ok || !withBuses) {
    buildTransit(rail);
    return false;
  }
  return true;
}

/**
 * Read a date written YYYY-MM-DD.
 * @param {string} date The date.
 * @returns {{year: number, month: number, day: number, utc: number}} Its parts and its noon in UTC (milliseconds).
 */
function dateParts(date) {
  /** @type {number[]} */
  const [year, month, day] = String(date).split('-').map(Number);
  return { year, month, day, utc: Date.UTC(year, month - 1, day, 12) };
}

/**
 * Write a moment's UTC calendar day as YYYY-MM-DD.
 * @param {number} utc Milliseconds since 1970 (UTC).
 * @returns {string} The date.
 */
function dateText(utc) {
  /** @type {Date} */
  const at = new Date(utc);
  return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, '0')}-${String(at.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Move a date by some days.
 * @param {string} date The date, YYYY-MM-DD.
 * @param {number} days Days to add (negative for earlier).
 * @returns {string} The new date, YYYY-MM-DD.
 */
export function shiftDate(date, days) {
  return dateText(dateParts(date).utc + days * 86400000);
}

/**
 * Give the date of Easter Sunday (Gregorian calendar, anonymous algorithm).
 * @param {number} year The year.
 * @returns {string} The date, YYYY-MM-DD.
 */
function easter(year) {
  /** @type {number} */
  const a = year % 19;
  /** @type {number} */
  const b = Math.floor(year / 100);
  /** @type {number} */
  const c = year % 100;
  /** @type {number} */
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  /** @type {number} */
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  /** @type {number} */
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  /** @type {number} */
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  /** @type {number} */
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return dateText(Date.UTC(year, month - 1, day, 12));
}

/** The public holidays worked out so far, by year. @type {Map<number, Set<string>>} */
const holidayYears = new Map();

/**
 * List the French public holidays (jours fériés) of a year: 1 January, Easter Monday, 1 May, 8 May, Ascension, Whit
 * Monday, 14 July, 15 August, 1 November, 11 November, 25 December.
 * @param {number} year The year (worked out for any year; the app needs 2026 to 2028).
 * @returns {Set<string>} The eleven dates, YYYY-MM-DD.
 */
export function frenchHolidays(year) {
  /** @type {Set<string> | undefined} */
  const known = holidayYears.get(year);
  if (known) return known;
  /** @type {string} */
  const sunday = easter(year);
  /** @type {Set<string>} */
  const days = new Set(['01-01', '05-01', '05-08', '07-14', '08-15', '11-01', '11-11', '12-25'].map((md) => `${year}-${md}`));
  for (const after of [1, 39, 50]) days.add(shiftDate(sunday, after));
  holidayYears.set(year, days);
  return days;
}

/**
 * Tell which timetable a date runs: Monday to Friday the weekday one, Saturday the Saturday one, Sunday and French
 * public holidays the Sunday one; and whose late trips its night runs (a Friday that is not a holiday has its own).
 * @param {string} date The date in Paris, YYYY-MM-DD.
 * @returns {DayChoice} The choice.
 */
export function serviceDayFor(date) {
  /** @type {{year: number, month: number, day: number, utc: number}} */
  const parts = dateParts(date);
  /** @type {number} */
  const weekday = new Date(parts.utc).getUTCDay();
  /** @type {boolean} */
  const holiday = frenchHolidays(parts.year).has(date);
  /** @type {ServiceDay} */
  const serviceDay = holiday || weekday === 0 ? 'sunday' : weekday === 6 ? 'saturday' : 'weekday';
  return { serviceDay, holiday, night: serviceDay === 'weekday' && weekday === 5 ? 'friday' : serviceDay };
}

/**
 * Read the date and time in Paris of a moment (the Europe/Paris time zone, summer time included).
 * @param {Date} at The moment.
 * @returns {{date: string, minutes: number, weekday: number}} The Paris date (YYYY-MM-DD), minutes after its midnight
 *   and its weekday (0 = Monday).
 */
export function parisMoment(at) {
  try {
    /** @type {Intl.DateTimeFormat} */
    const format = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    /** @type {Record<string, string>} */
    const parts = {};
    for (const part of format.formatToParts(at)) parts[part.type] = part.value;
    return {
      date: `${parts.year}-${parts.month}-${parts.day}`, minutes: (Number(parts.hour) % 24) * 60 + Number(parts.minute),
      weekday: Math.max(0, WEEKDAY_NAMES.indexOf(parts.weekday)),
    };
  } catch (error) {
    /* no time zone data on this device: Paris winter time (UTC+1) is the closest plain guess */
    /** @type {Date} */
    const shifted = new Date(at.getTime() + 3600000);
    return { date: dateText(shifted.getTime()), minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(), weekday: (shifted.getUTCDay() + 6) % 7 };
  }
}

/**
 * Work out the files a date needs and how: its own day files for the day itself; the late trips of the day before for
 * a departure after midnight, and the early trips of the day after for one that waits for the first trains, taken
 * from the same day files when that day is of the same kind and else from the small late and early files.
 * @param {string} date The date in Paris, YYYY-MM-DD.
 * @returns {DaySources} The files, rail first.
 */
export function sourcesFor(date) {
  /** @type {DayChoice} */
  const choice = serviceDayFor(date);
  /** @type {DayChoice} */
  const before = serviceDayFor(shiftDate(date, -1));
  /** @type {DayChoice} */
  const after = serviceDayFor(shiftDate(date, 1));
  /** @type {boolean} */
  const ownLate = choice.night !== choice.serviceDay;

  /**
   * List the files of one kind.
   * @param {string} name "network" or "bus".
   * @returns {Source[]} Its day file first, then the edge files.
   */
  function filesOf(name) {
    /** @type {Source[]} */
    const list = [{ path: `${DIR}${name}${SUFFIX[choice.serviceDay]}.json`, mask: 2, dropLate: ownLate }];

    /**
     * Add an edge file for a day offset, or the offset to the file already listed.
     * @param {string} path The file.
     * @param {number} bit The bit of the offset.
     * @returns {void}
     */
    function add(path, bit) {
      /** @type {Source | undefined} */
      const known = list.find((source) => source.path === path);
      if (known) known.mask |= bit;
      else list.push({ path, mask: bit, dropLate: false });
    }

    if (ownLate) add(`${DIR}${name}-late${SUFFIX[choice.night]}.json`, 2);
    if (before.night === choice.serviceDay && !ownLate) list[0].mask |= 1;
    else add(`${DIR}${name}-late${SUFFIX[before.night]}.json`, 1);
    if (after.serviceDay === choice.serviceDay) list[0].mask |= 4;
    else add(`${DIR}${name}-early${SUFFIX[after.serviceDay]}.json`, 4);
    return list;
  }

  /** @type {Source[]} */
  const rail = filesOf('network');
  /** @type {Source[]} */
  const bus = filesOf('bus');
  /** @type {string} */
  const key = `${choice.serviceDay}${choice.holiday ? ' holiday' : ''}|${rail.map((source) => `${source.path}:${source.mask}${source.dropLate ? '-late' : ''}`).join(',')}`;
  return { key, choice, rail, bus };
}

/**
 * Decode the timetable of a date from its files (sourcesFor()), rail alone or with the buses. An edge file that is
 * missing or numbered otherwise is left out (its offset then has no trips); a bus file that does not fit the rail
 * file leaves rail alone.
 * @param {string} date The date in Paris, YYYY-MM-DD.
 * @param {Record<string, any>} files The parsed files by path (for example "data/transit/network-sat.json").
 * @param {boolean} [buses] False to decode rail alone even when the bus files are given (default true).
 * @returns {boolean} True when the timetable has at least one trip.
 */
export function buildForDate(date, files, buses = true) {
  /** @type {DaySources} */
  const sources = sourcesFor(date);
  /** @type {any} */
  const rail = files[sources.rail[0].path];
  railData = null;
  if (!rail || rail.format !== 'veggie-transit-1') {
    net = null;
    withBuses = false;
    return false;
  }
  /** @type {any} */
  const bus = buses ? files[sources.bus[0].path] : null;
  /** @type {boolean} */
  const joined = Boolean(bus) && busFits(rail, bus);
  /** @type {Table[]} */
  const tables = [];

  /**
   * Turn the sources of one kind into tables, keeping the edge files that fit.
   * @param {Source[]} list The sources.
   * @param {any} day The parsed day file of that kind.
   * @returns {void}
   */
  function addTables(list, day) {
    /* a day file without its late trips takes the late_from of the late file that replaces them */
    /** @type {any} */
    const lateFile = list.slice(1).map((source) => files[source.path]).find((edge) => edgeFits(edge, day) && edge.part === 'late' && edge.late_from);
    /** @type {number} */
    const lateFrom = lateFile ? Number(lateFile.late_from) : LATE_FROM;
    tables.push({ part: day, mask: list[0].mask, dropLate: list[0].dropLate ? lateFrom : -1 });
    for (const source of list.slice(1)) {
      /** @type {any} */
      const edge = files[source.path];
      if (edgeFits(edge, day)) tables.push({ part: edge, mask: source.mask, dropLate: -1 });
    }
  }

  addTables(sources.rail, rail);
  if (joined) addTables(sources.bus, bus);
  return assemble(joined ? [rail, bus] : [rail], tables, { date, serviceDay: sources.choice.serviceDay, holiday: sources.choice.holiday });
}

/**
 * Give the arrival or departure of one trip at one stop of its pattern.
 * @param {number} p The pattern.
 * @param {number} t The trip, counted inside the pattern.
 * @param {number} i The stop, counted along the pattern.
 * @param {0 | 1} which 0 for the arrival, 1 for the departure.
 * @returns {number} Seconds after the service day's midnight.
 */
function timeAt(p, t, i, which) {
  if (!net) return NaN;
  return net.times[net.patBase[p] + (t * net.patLen[p] + i) * 2 + which];
}

/**
 * Find the earliest trip of a pattern that leaves one of its stops at or after a time, on the day before, the day
 * itself or the day after, as far as the pattern runs on those days (patDays).
 * @param {number} p The pattern.
 * @param {number} i The stop, counted along the pattern.
 * @param {number} ready The earliest time to board, seconds after the query day's midnight.
 * @returns {{trip: number, day: number, dep: number} | null} The trip, its day offset (-1, 0 or 1) and its departure in
 *   seconds after the query day's midnight; null when none leaves.
 */
function earliestTrip(p, i, ready) {
  if (!net) return null;
  /** @type {number} */
  const count = net.patTrips[p];
  /** @type {{trip: number, day: number, dep: number} | null} */
  let best = null;
  /** @type {number} */
  const days = net.patDays[p];
  for (const day of OFFSETS) {
    if (!(days & (1 << (day + 1)))) continue;
    /** @type {number} */
    const want = ready - day * DAY;
    /** @type {number} */
    let lo = 0;
    /** @type {number} */
    let hi = count;
    while (lo < hi) {
      /** @type {number} */
      const mid = (lo + hi) >> 1;
      if (timeAt(p, mid, i, 1) < want) lo = mid + 1;
      else hi = mid;
    }
    if (lo < count) {
      /** @type {number} */
      const dep = timeAt(p, lo, i, 1) + day * DAY;
      if (!best || dep < best.dep) best = { trip: lo, day, dep };
    }
  }
  return best;
}

/**
 * Run RAPTOR from a set of stops reached on foot to a set of stops walked away from.
 * @param {Array<{stop: number, secs: number}>} access Stops reached from the start and the walk to each (seconds).
 * @param {Array<{stop: number, secs: number}>} egress Stops the end is reached from and the walk from each (seconds).
 * @param {number} depart Departure from the start, seconds after the query day's midnight.
 * @param {number} [maxTransfers] Most changes of train (default MAX_TRANSFERS).
 * @param {boolean} [railOnly] True to leave the buses out of the search.
 * @param {{best?: Float64Array}} [keep] When given, receives the earliest arrival at every stop (seconds; Infinity
 *   where none), for the one-to-many use of arrivalsFrom().
 * @returns {Found[]} The Pareto-best journeys, one per number of rides that arrives earlier than all journeys with
 *   fewer rides, fewest rides first; arrival is at the end (after the last walk).
 */
export function searchStops(access, egress, depart, maxTransfers = MAX_TRANSFERS, railOnly = false, keep = undefined) {
  if (!net) return [];
  /** @type {Network} */
  const n = net;
  /** @type {number} */
  const stopCount = n.stopName.length;
  /** @type {number} */
  const rounds = maxTransfers + 1;
  /** @type {Float64Array[]} */
  const tau = [];
  /** @type {Float64Array[]} */
  const rideTau = [];
  /** @type {Uint8Array[]} */
  const kind = [];
  /* ride labels: pattern, trip, day offset, boarding index, alighting index; walk labels: from stop, seconds */
  /** @type {Int32Array[]} */
  const label = [];
  /** @type {Int32Array[]} */
  const walkFrom = [];
  /** @type {Float64Array} */
  const best = new Float64Array(stopCount).fill(Infinity);
  /** @type {Map<number, number>} */
  const egressAt = new Map();
  for (const e of egress) {
    /** @type {number | undefined} */
    const known = egressAt.get(e.stop);
    if (known === undefined || e.secs < known) egressAt.set(e.stop, e.secs);
  }
  for (/** @type {number} */ let k = 0; k <= rounds; k += 1) {
    tau.push(new Float64Array(stopCount).fill(Infinity));
    rideTau.push(new Float64Array(stopCount).fill(Infinity));
    kind.push(new Uint8Array(stopCount));
    label.push(new Int32Array(stopCount * 5));
    walkFrom.push(new Int32Array(stopCount * 2));
  }
  /** @type {Set<number>} */
  let marked = new Set();
  for (const a of access) {
    /** @type {number} */
    const at = depart + a.secs;
    if (at < tau[0][a.stop]) {
      tau[0][a.stop] = at;
      best[a.stop] = Math.min(best[a.stop], at);
      kind[0][a.stop] = KIND.ACCESS;
      marked.add(a.stop);
    }
  }
  /** @type {number} */
  let target = Infinity;
  /** @type {Found[]} */
  const found = [];
  for (/** @type {number} */ let k = 1; k <= rounds && marked.size; k += 1) {
    /* the patterns through the stops improved last round, each from its first such stop */
    /** @type {Map<number, number>} */
    const queue = new Map();
    for (const s of marked) {
      for (/** @type {number} */ let j = n.atStart[s]; j < n.atStart[s + 1]; j += 1) {
        if (railOnly && n.patBus[n.atPattern[j]]) continue;
        /** @type {number | undefined} */
        const known = queue.get(n.atPattern[j]);
        if (known === undefined || n.atIndex[j] < known) queue.set(n.atPattern[j], n.atIndex[j]);
      }
    }
    /** @type {Set<number>} */
    const rideMarked = new Set();
    /** @type {Float64Array} */
    const prev = tau[k - 1];
    /** @type {Uint8Array} */
    const prevKind = kind[k - 1];
    for (const [p, first] of queue) {
      /** @type {number} */
      const base = n.patStart[p];
      /** @type {number} */
      const len = n.patLen[p];
      /** @type {number} */
      let trip = -1;
      /** @type {number} */
      let day = 0;
      /** @type {number} */
      let boardAt = -1;
      for (/** @type {number} */ let i = first; i < len; i += 1) {
        /** @type {number} */
        const s = n.patStops[base + i];
        /** @type {number} */
        const flags = n.patFlags[base + i];
        if (trip >= 0 && !(flags & NO_ALIGHT)) {
          /** @type {number} */
          const arr = timeAt(p, trip, i, 0) + day * DAY;
          if (arr < best[s] && arr < target) {
            best[s] = arr;
            tau[k][s] = arr;
            rideTau[k][s] = arr;
            kind[k][s] = KIND.RIDE;
            label[k].set([p, trip, day, boardAt, i], s * 5);
            rideMarked.add(s);
          }
        }
        if (prev[s] < Infinity && !(flags & NO_BOARD)) {
          /** @type {number} */
          const ready = prev[s] + (prevKind[s] === KIND.RIDE ? n.change[s] : 0);
          /** @type {number} */
          const current = trip >= 0 ? timeAt(p, trip, i, 1) + day * DAY : Infinity;
          if (ready < current) {
            /** @type {{trip: number, day: number, dep: number} | null} */
            const next = earliestTrip(p, i, ready);
            if (next && next.dep < current) {
              trip = next.trip;
              day = next.day;
              boardAt = i;
            }
          }
        }
      }
    }
    /* walks between stations from the stops reached by a ride this round */
    /** @type {Set<number>} */
    const nextMarked = new Set(rideMarked);
    for (const s of rideMarked) {
      for (/** @type {number} */ let j = n.footStart[s]; j < n.footStart[s + 1]; j += 1) {
        /** @type {number} */
        const to = n.footTo[j];
        /** @type {number} */
        const arr = rideTau[k][s] + n.footSecs[j];
        if (arr < best[to] && arr < target) {
          best[to] = arr;
          tau[k][to] = arr;
          kind[k][to] = KIND.WALK;
          walkFrom[k][to * 2] = s;
          walkFrom[k][to * 2 + 1] = n.footSecs[j];
          nextMarked.add(to);
        }
      }
    }
    marked = nextMarked;
    /* the end, walked to from a stop reached by a ride this round */
    /** @type {number} */
    let bestEnd = Infinity;
    /** @type {number} */
    let bestStop = -1;
    for (const [s, secs] of egressAt) {
      if (rideTau[k][s] + secs < bestEnd) {
        bestEnd = rideTau[k][s] + secs;
        bestStop = s;
      }
    }
    if (bestStop >= 0 && bestEnd < target) {
      target = bestEnd;
      found.push({ round: k, arrive: bestEnd, stop: bestStop, steps: unwind(k, bestStop, label, walkFrom, kind) });
    }
  }
  if (keep) keep.best = best;
  return found;
}

/**
 * Read a journey back from the labels of the search.
 * @param {number} round The round the last ride was found in.
 * @param {number} stop The stop the last ride alights at.
 * @param {Int32Array[]} label Ride labels per round.
 * @param {Int32Array[]} walkFrom Walk labels per round.
 * @param {Uint8Array[]} kind Label kinds per round.
 * @returns {Step[]} Rides and walks between stations, first to last.
 */
function unwind(round, stop, label, walkFrom, kind) {
  if (!net) return [];
  /** @type {Step[]} */
  const steps = [];
  /** @type {number} */
  let k = round;
  /** @type {number} */
  let s = stop;
  /** @type {boolean} */
  let rideOnly = true;
  while (k > 0) {
    if (!rideOnly && kind[k][s] === KIND.WALK) {
      /** @type {number} */
      const from = walkFrom[k][s * 2];
      steps.push({ kind: 'walk', from, to: s, secs: walkFrom[k][s * 2 + 1] });
      s = from;
      rideOnly = true;
      continue;
    }
    /** @type {Int32Array} */
    const l = label[k].subarray(s * 5, s * 5 + 5);
    steps.push({ kind: 'ride', pattern: l[0], trip: l[1], day: l[2], board: l[3], alight: l[4] });
    s = net.patStops[net.patStart[l[0]] + l[3]];
    k -= 1;
    rideOnly = false;
  }
  return steps.reverse();
}

/**
 * Give the straight-line distance between two places.
 * @param {number} lon1 Longitude of the first place.
 * @param {number} lat1 Latitude of the first place.
 * @param {number} lon2 Longitude of the second place.
 * @param {number} lat2 Latitude of the second place.
 * @returns {number} Metres (equirectangular approximation, fine at city scale).
 */
function straight(lon1, lat1, lon2, lat2) {
  /** @type {number} */
  const kx = METRES_PER_DEGREE * Math.cos((((lat1 + lat2) / 2) * Math.PI) / 180);
  return Math.hypot((lon2 - lon1) * kx, (lat2 - lat1) * METRES_PER_DEGREE);
}

/**
 * Give the walking distance between a place and a stop: along the streets when known, else straight times DETOUR.
 * @param {Place} place The start or end of the journey (the street search grows from it).
 * @param {number} stop The stop.
 * @param {boolean} [streets] False to take the straight line times DETOUR even when the street network is there
 *   (quicker, for ranking many places at once).
 * @returns {{meters: number, street: boolean}} Metres, and whether they follow the streets.
 */
function walkToStop(place, stop, streets = true) {
  if (!net) return { meters: Infinity, street: false };
  /** @type {number} */
  const flat = straight(place.lon, place.lat, net.stopLon[stop], net.stopLat[stop]);
  if (streets && walkNetReady()) {
    /** @type {number} */
    const along = streetMetres(place, { lon: net.stopLon[stop], lat: net.stopLat[stop] });
    if (Number.isFinite(along)) return { meters: along, street: true };
  }
  return { meters: flat * DETOUR, street: false };
}

/**
 * Find the stops within ACCESS_RADIUS of a place and the walk to each: every rail stop, and of the bus stops, nearest
 * first, only those where a bus pattern stops that no nearer bus stop kept already has, at most ACCESS_BUS_MAX.
 * @param {Place} place The start or end of the journey.
 * @param {boolean} [streets] False to measure the walks as the straight line times DETOUR (see walkToStop).
 * @returns {Link[]} The stops, nearest walk first.
 */
export function nearbyStops(place, streets = true) {
  if (!net) return [];
  /** @type {Network} */
  const n = net;
  /** @type {Array<{stop: number, flat: number}>} */
  const near = [];
  for (/** @type {number} */ let s = 0; s < n.stopName.length; s += 1) {
    /** @type {number} */
    const flat = straight(place.lon, place.lat, n.stopLon[s], n.stopLat[s]);
    if (flat <= ACCESS_RADIUS) near.push({ stop: s, flat });
  }
  near.sort((a, b) => a.flat - b.flat || a.stop - b.stop);
  /** @type {Set<number>} */
  const covered = new Set();
  /** @type {number} */
  let buses = 0;
  /** @type {Link[]} */
  const links = [];
  for (const { stop } of near) {
    if (stop >= n.railStops) {
      if (buses >= ACCESS_BUS_MAX) continue;
      /** @type {number[]} */
      const fresh = [];
      for (/** @type {number} */ let j = n.atStart[stop]; j < n.atStart[stop + 1]; j += 1) {
        if (!covered.has(n.atPattern[j])) fresh.push(n.atPattern[j]);
      }
      if (!fresh.length) continue;
      for (const p of fresh) covered.add(p);
      buses += 1;
    }
    /** @type {{meters: number, street: boolean}} */
    const walk = walkToStop(place, stop, streets);
    links.push({ stop, meters: walk.meters, secs: (walk.meters / WALK_SPEED) * 60, street: walk.street });
  }
  return links.sort((a, b) => a.secs - b.secs || a.stop - b.stop);
}

/**
 * Describe a stop as a point of a leg.
 * @param {number} s The stop.
 * @returns {Point} Its name and position.
 */
function pointOf(s) {
  if (!net) return { name: '', lon: 0, lat: 0 };
  return { name: net.stopName[s], lon: net.stopLon[s], lat: net.stopLat[s] };
}

/**
 * Build a walking leg drawn as a straight line (streetLines() later puts the street line in when there is one).
 * @param {Place} from Where the walk starts.
 * @param {Place} to Where the walk ends.
 * @param {number} depart When it starts, seconds after the query day's midnight.
 * @param {number} secs How long it takes, seconds.
 * @param {number} meters How long it is, metres.
 * @param {boolean} transfer True for a walk between two stations.
 * @param {boolean} street True when the metres follow the streets.
 * @returns {WalkLeg} The leg.
 */
function walkLeg(from, to, depart, secs, meters, transfer, street) {
  return {
    kind: 'walk', from: { name: from.name || '', lon: from.lon, lat: from.lat }, to: { name: to.name || '', lon: to.lon, lat: to.lat },
    depart: depart / 60, arrive: (depart + secs) / 60, minutes: Math.max(1, Math.round(secs / 60)), meters: Math.round(meters),
    coords: [[from.lon, from.lat], [to.lon, to.lat]], transfer, street,
  };
}

/**
 * Put the street lines into the first and last walks of journeys: first all walks to the end (the street search
 * still holds the tree grown from the end), then all walks from the start.
 * @param {Journey[]} journeys The journeys.
 * @param {Place} from The start.
 * @param {Place} to The end.
 * @returns {void}
 */
function streetLines(journeys, from, to) {
  if (!walkNetReady()) return;
  for (const j of journeys) {
    /** @type {WalkLeg | RideLeg} */
    const leg = j.legs[j.legs.length - 1];
    if (leg.kind !== 'walk' || !leg.street) continue;
    /** @type {{coords: Array<[number, number]>, meters: number, minutes: number} | null} */
    const route = walkRoute(to, leg.from);
    if (route) leg.coords = route.coords.slice().reverse();
  }
  for (const j of journeys) {
    /** @type {WalkLeg | RideLeg} */
    const leg = j.legs[0];
    if (leg.kind !== 'walk' || !leg.street || j.legs.length < 2) continue;
    /** @type {{coords: Array<[number, number]>, meters: number, minutes: number} | null} */
    const route = walkRoute(from, leg.to);
    if (route) leg.coords = route.coords;
  }
}

/**
 * Turn a journey found by the search into legs with names, times and lines.
 * @param {Found} f The journey.
 * @param {Place} from The start.
 * @param {Place} to The end.
 * @param {Map<number, Link>} accessAt The walks from the start, by stop.
 * @param {Map<number, Link>} egressAt The walks to the end, by stop.
 * @returns {Journey} The journey.
 */
function journeyOf(f, from, to, accessAt, egressAt) {
  /** @type {Network} */
  const n = /** @type {Network} */ (net);
  /** @type {Array<WalkLeg | RideLeg>} */
  const legs = [];
  /** @type {Step} */
  const firstStep = f.steps[0];
  /** @type {number} */
  let clock = 0;
  /** @type {number} */
  let depart = 0;
  for (const step of f.steps) {
    if (step.kind === 'walk') {
      /** @type {Point} */
      const a = pointOf(step.from);
      /** @type {Point} */
      const b = pointOf(step.to);
      legs.push(walkLeg(a, b, clock, step.secs, straight(a.lon, a.lat, b.lon, b.lat), true, false));
      clock += step.secs;
      continue;
    }
    /** @type {number} */
    const base = n.patStart[step.pattern];
    /** @type {number} */
    const boardStop = n.patStops[base + step.board];
    /** @type {number} */
    const alightStop = n.patStops[base + step.alight];
    /** @type {number} */
    const dep = timeAt(step.pattern, step.trip, step.board, 1) + step.day * DAY;
    /** @type {number} */
    const arr = timeAt(step.pattern, step.trip, step.alight, 0) + step.day * DAY;
    if (step === firstStep) {
      /** @type {Link} */
      const link = /** @type {Link} */ (accessAt.get(boardStop));
      depart = dep - link.secs;
      legs.push(walkLeg(from, pointOf(boardStop), depart, link.secs, link.meters, false, link.street));
    }
    /** @type {Array<[number, number]>} */
    const coords = [];
    for (/** @type {number} */ let i = step.board; i <= step.alight; i += 1) {
      /** @type {number} */
      const s = n.patStops[base + i];
      coords.push([n.stopLon[s], n.stopLat[s]]);
    }
    legs.push({
      kind: 'ride', route: { ...n.routes[n.patRoute[step.pattern]] }, headsign: n.heads[n.patHead[step.pattern]],
      board: { ...pointOf(boardStop), time: dep / 60 }, alight: { ...pointOf(alightStop), time: arr / 60 },
      stops: step.alight - step.board, minutes: Math.round((arr - dep) / 60), coords, day: step.day,
    });
    clock = arr;
  }
  /** @type {Link} */
  const last = /** @type {Link} */ (egressAt.get(f.stop));
  legs.push(walkLeg(pointOf(f.stop), to, clock, last.secs, last.meters, false, last.street));
  /** @type {number} */
  const arrive = clock + last.secs;
  /** @type {number} */
  const rides = legs.filter((leg) => leg.kind === 'ride').length;
  return { legs, depart: depart / 60, arrive: arrive / 60, minutes: Math.round((arrive - depart) / 60), transfers: Math.max(0, rides - 1) };
}

/**
 * Work out the walk-only journey.
 * @param {Place} from The start.
 * @param {Place} to The end.
 * @param {number} depart Departure, seconds after the query day's midnight.
 * @returns {Journey} The journey (one walking leg).
 */
function walkJourney(from, to, depart) {
  /** @type {{coords: Array<[number, number]>, meters: number, minutes: number} | null} */
  const route = walkNetReady() ? walkRoute(from, to) : null;
  /** @type {number} */
  const meters = route ? route.meters : straight(from.lon, from.lat, to.lon, to.lat) * DETOUR;
  /** @type {number} */
  const secs = (meters / WALK_SPEED) * 60;
  /** @type {WalkLeg} */
  const leg = walkLeg(from, to, depart, secs, meters, false, Boolean(route));
  if (route) leg.coords = route.coords;
  return { legs: [leg], depart: depart / 60, arrive: (depart + secs) / 60, minutes: leg.minutes, transfers: 0 };
}

/**
 * Keep the journeys worth offering, rail first: of each number of rides the earliest, a journey with a bus counting
 * RAIL_PREFERENCE minutes later than it arrives; then, fewest rides first, each only when it arrives at least
 * MIN_SAVING minutes before the one kept before it.
 * @param {Found[]} found The journeys of the searches, with or without buses (bus set on each).
 * @returns {Found[]} The journeys kept, fewest rides first, each arriving earlier than the one before.
 */
function keepBest(found) {
  /** @type {Array<{f: Found, score: number}>} */
  const scored = found.map((f) => ({ f, score: f.arrive + (f.bus ? RAIL_PREFERENCE * 60 : 0) }));
  scored.sort((a, b) => a.f.round - b.f.round || a.score - b.score || Number(Boolean(a.f.bus)) - Number(Boolean(b.f.bus)));
  /** @type {Found[]} */
  const kept = [];
  /** @type {number} */
  let best = Infinity;
  for (const { f, score } of scored) {
    if (kept.length && score > best - MIN_SAVING * 60) continue;
    kept.push(f);
    best = score;
  }
  return kept;
}

/**
 * Tell whether a journey of the search rides a bus.
 * @param {Found} f The journey.
 * @returns {boolean} True when one of its rides is on a bus pattern.
 */
function ridesBus(f) {
  if (!net) return false;
  /** @type {Network} */
  const n = net;
  return f.steps.some((step) => step.kind === 'ride' && n.patBus[step.pattern] === 1);
}

/**
 * Plan a journey by metro, RER, tram, train or bus from a place to another, leaving at a given time.
 * @param {Place} from The start, for example the user's place.
 * @param {Place} to The end, for example a venue.
 * @param {number} departMinutes Earliest departure, minutes after midnight (values of 1440 or more are the next day).
 * @returns {TripPlan | null} The recommended journey (the fastest, or one with fewer changes arriving at most
 *   FEWER_CHANGES_SLACK minutes later), with the journeys worth offering (keepBest()) in `options`, the walk-only
 *   journey in `walk`, `suggestWalk` true when walking arrives no later, `buses` true when the buses were part of
 *   the search, and the timetable of the date (`serviceDay`, `holiday`, `date`). With no ride possible, the walk-only journey when it is at most WALK_ONLY_MAX metres; else null. Also
 *   null before the timetable has loaded.
 */
export function planTrip(from, to, departMinutes) {
  if (!net) return null;
  /** @type {number} */
  const depart = departMinutes * 60;
  /* the street search keeps one tree, so do everything from the start first, then everything from the end */
  /** @type {Link[]} */
  const access = nearbyStops(from);
  /** @type {Journey} */
  const walk = walkJourney(from, to, depart);
  /** @type {Link[]} */
  const egress = nearbyStops(to);
  /** @type {Found[]} */
  const found = [];
  if (access.length && egress.length) {
    for (const f of searchStops(access, egress, depart)) found.push({ ...f, bus: ridesBus(f) });
    /* the same search without buses, so that rail wins a near tie */
    if (withBuses && found.some((f) => f.bus)) {
      for (const f of searchStops(access, egress, depart, MAX_TRANSFERS, true)) found.push({ ...f, bus: false });
    }
  }
  /** @type {boolean} */
  const walkable = walk.legs[0].meters <= WALK_ONLY_MAX;
  /** @type {{buses: boolean, serviceDay: ServiceDay, holiday: boolean, date: string}} */
  const about = { buses: withBuses, serviceDay: net.serviceDay, holiday: net.holiday, date: net.date };
  if (!found.length) return walkable ? { ...walk, options: [], walk, suggestWalk: true, ...about } : null;
  /** @type {Map<number, Link>} */
  const accessAt = new Map(access.map((link) => [link.stop, link]));
  /** @type {Map<number, Link>} */
  const egressAt = new Map(egress.map((link) => [link.stop, link]));
  /** @type {Journey[]} */
  const all = keepBest(found).map((f) => journeyOf(f, from, to, accessAt, egressAt));
  /** @type {Journey} */
  const fastest = all[all.length - 1];
  /* a journey with fewer rides that arrives hours later (the first bus of the next morning) is no choice */
  /** @type {number} */
  const slack = Math.max(OPTION_SLACK, (fastest.arrive - fastest.depart) * OPTION_SLACK_SHARE);
  /** @type {Journey[]} */
  const options = all.filter((j) => j.arrive - fastest.arrive <= slack);
  streetLines(options, from, to);
  /** @type {Journey} */
  const chosen = options.find((j) => j.arrive - fastest.arrive <= FEWER_CHANGES_SLACK) || fastest;
  return { ...chosen, options, walk: walkable ? walk : null, suggestWalk: walkable && walk.arrive <= chosen.arrive, ...about };
}

/* ---------- one-to-many searches for the planner (js/planner/): arrivals at many places, last departures home ---------- */

/**
 * @typedef {{stop: number, secs: number}} StopWalk A stop and a walk to or from it (seconds).
 * @typedef {{latest: Float64Array, round: Int8Array, tau: Float64Array[], kind: Uint8Array[], label: Int32Array[],
 *   walkTo: Int32Array[], deadline: number}} Backward The result of latestDepartures(): the latest departure from every
 *   stop that still reaches the end by the deadline (seconds after the query day's midnight; -Infinity where none), the
 *   round it was found in, and the labels to read the journey back.
 * @typedef {{route: Route, headsign: string, board: StopTime, alight: StopTime}} HomeRide One ride of a way home.
 * @typedef {{leave: number, second: number | null, rides: HomeRide[], arrive: number, walkFirst: number}} HomeWay The
 *   last way home from a place: leave (minutes after the query day's midnight) is the latest moment to set off on foot,
 *   second the same for the trip before the last one on the first line (null when the timetable has none that day),
 *   rides in order, arrive at the end, and the walk to the first stop (minutes).
 */

/** The reverse walks between stations of the network decoded last (walks into each stop), made when first needed. @type {{of: Network | null, start: Int32Array, from: Int32Array, secs: Int32Array}} */
let reverseWalks = { of: null, start: new Int32Array(0), from: new Int32Array(0), secs: new Int32Array(0) };
/** The patterns of Noctilien night buses of the network decoded last (1 for a night pattern). @type {{of: Network | null, night: Uint8Array}} */
let nightPatterns = { of: null, night: new Uint8Array(0) };

/**
 * Give the walks between stations into every stop (the feed's walks turned round), built once per decoded network.
 * @param {Network} n The network.
 * @returns {{start: Int32Array, from: Int32Array, secs: Int32Array}} For stop s, the walks from from[j] taking secs[j]
 *   seconds, j from start[s] to start[s + 1] - 1.
 */
function walksInto(n) {
  if (reverseWalks.of === n) return reverseWalks;
  /** @type {number} */
  const count = n.stopName.length;
  /** @type {Int32Array} */
  const start = new Int32Array(count + 1);
  for (/** @type {number} */ let s = 0; s < count; s += 1) {
    for (/** @type {number} */ let j = n.footStart[s]; j < n.footStart[s + 1]; j += 1) start[n.footTo[j] + 1] += 1;
  }
  for (/** @type {number} */ let s = 0; s < count; s += 1) start[s + 1] += start[s];
  /** @type {Int32Array} */
  const fill = start.slice(0, count);
  /** @type {Int32Array} */
  const from = new Int32Array(start[count]);
  /** @type {Int32Array} */
  const secs = new Int32Array(start[count]);
  for (/** @type {number} */ let s = 0; s < count; s += 1) {
    for (/** @type {number} */ let j = n.footStart[s]; j < n.footStart[s + 1]; j += 1) {
      /** @type {number} */
      const at = fill[n.footTo[j]];
      from[at] = s;
      secs[at] = n.footSecs[j];
      fill[n.footTo[j]] += 1;
    }
  }
  reverseWalks = { of: n, start, from, secs };
  return reverseWalks;
}

/**
 * Mark the patterns of Noctilien night buses (route mode "night"), built once per decoded network.
 * @param {Network} n The network.
 * @returns {Uint8Array} 1 for a night-bus pattern, by pattern.
 */
function nightOf(n) {
  if (nightPatterns.of === n) return nightPatterns.night;
  /** @type {Uint8Array} */
  const night = new Uint8Array(n.patRoute.length);
  for (/** @type {number} */ let p = 0; p < night.length; p += 1) night[p] = n.routes[n.patRoute[p]] && n.routes[n.patRoute[p]].mode === 'night' ? 1 : 0;
  nightPatterns = { of: n, night };
  return night;
}

/**
 * Find the latest trip of a pattern that reaches one of its stops at or before a time, on the day before, the day
 * itself or the day after, as far as the pattern runs on those days.
 * @param {number} p The pattern.
 * @param {number} i The stop, counted along the pattern.
 * @param {number} latest The latest arrival wanted, seconds after the query day's midnight.
 * @returns {{trip: number, day: number, arr: number} | null} The trip, its day offset and its arrival there; null when
 *   none arrives in time.
 */
function latestTrip(p, i, latest) {
  if (!net) return null;
  /** @type {number} */
  const count = net.patTrips[p];
  /** @type {number} */
  const days = net.patDays[p];
  /** @type {{trip: number, day: number, arr: number} | null} */
  let best = null;
  for (const day of OFFSETS) {
    if (!(days & (1 << (day + 1)))) continue;
    /** @type {number} */
    const want = latest - day * DAY;
    /** @type {number} */
    let lo = 0;
    /** @type {number} */
    let hi = count;
    while (lo < hi) {
      /** @type {number} */
      const mid = (lo + hi) >> 1;
      if (timeAt(p, mid, i, 0) <= want) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) {
      /** @type {number} */
      const arr = timeAt(p, lo - 1, i, 0) + day * DAY;
      if (!best || arr > best.arr) best = { trip: lo - 1, day, arr };
    }
  }
  return best;
}

/**
 * Run RAPTOR backwards from the stops near the end of a journey (a home stop): for every stop of the network, the
 * latest departure that still reaches the end by the deadline, in one search ("one to many"). Noctilien night buses
 * are left out by default: the planner names them as a warning only, never as the way home.
 * @param {StopWalk[]} egress The stops the end is reached from and the walk from each to the end (seconds).
 * @param {number} deadline The latest arrival at the end, seconds after the query day's midnight.
 * @param {{maxTransfers?: number, night?: boolean, railOnly?: boolean}} [options] Most changes (default
 *   MAX_TRANSFERS), night true to let night buses in, railOnly true to leave every bus out.
 * @returns {Backward | null} The latest departures and their labels; null before the timetable has loaded.
 */
export function latestDepartures(egress, deadline, options = {}) {
  if (!net) return null;
  /** @type {Network} */
  const n = net;
  /** @type {number} */
  const stopCount = n.stopName.length;
  /** @type {number} */
  const rounds = (options.maxTransfers === undefined ? MAX_TRANSFERS : options.maxTransfers) + 1;
  /** @type {Uint8Array} */
  const night = nightOf(n);
  /** @type {{start: Int32Array, from: Int32Array, secs: Int32Array}} */
  const into = walksInto(n);
  /** @type {Float64Array[]} */
  const tau = [];
  /** @type {Float64Array[]} */
  const rideTau = [];
  /** @type {Uint8Array[]} */
  const kind = [];
  /** @type {Int32Array[]} */
  const label = [];
  /** @type {Int32Array[]} */
  const walkTo = [];
  /** @type {Float64Array} */
  const latest = new Float64Array(stopCount).fill(-Infinity);
  /** @type {Int8Array} */
  const round = new Int8Array(stopCount).fill(-1);
  for (/** @type {number} */ let k = 0; k <= rounds; k += 1) {
    tau.push(new Float64Array(stopCount).fill(-Infinity));
    rideTau.push(new Float64Array(stopCount).fill(-Infinity));
    kind.push(new Uint8Array(stopCount));
    label.push(new Int32Array(stopCount * 5));
    walkTo.push(new Int32Array(stopCount * 2));
  }
  /** @type {Set<number>} */
  let marked = new Set();
  for (const e of egress) {
    /** @type {number} */
    const at = deadline - e.secs;
    if (at > tau[0][e.stop]) {
      tau[0][e.stop] = at;
      kind[0][e.stop] = KIND.ACCESS;
      if (at > latest[e.stop]) {
        latest[e.stop] = at;
        round[e.stop] = 0;
      }
      marked.add(e.stop);
    }
  }
  for (/** @type {number} */ let k = 1; k <= rounds && marked.size; k += 1) {
    /* the patterns through the stops improved last round, each from its last such stop */
    /** @type {Map<number, number>} */
    const queue = new Map();
    for (const s of marked) {
      for (/** @type {number} */ let j = n.atStart[s]; j < n.atStart[s + 1]; j += 1) {
        /** @type {number} */
        const p = n.atPattern[j];
        if ((options.railOnly && n.patBus[p]) || (!options.night && night[p])) continue;
        /** @type {number | undefined} */
        const known = queue.get(p);
        if (known === undefined || n.atIndex[j] > known) queue.set(p, n.atIndex[j]);
      }
    }
    /** @type {Set<number>} */
    const rideMarked = new Set();
    /** @type {Float64Array} */
    const prev = tau[k - 1];
    /** @type {Uint8Array} */
    const prevKind = kind[k - 1];
    for (const [p, last] of queue) {
      /** @type {number} */
      const base = n.patStart[p];
      /** @type {number} */
      let trip = -1;
      /** @type {number} */
      let day = 0;
      /** @type {number} */
      let alightAt = -1;
      for (/** @type {number} */ let i = last; i >= 0; i -= 1) {
        /** @type {number} */
        const s = n.patStops[base + i];
        /** @type {number} */
        const flags = n.patFlags[base + i];
        if (trip >= 0 && !(flags & NO_BOARD)) {
          /** @type {number} */
          const dep = timeAt(p, trip, i, 1) + day * DAY;
          if (dep > latest[s]) {
            latest[s] = dep;
            round[s] = k;
            tau[k][s] = dep;
            rideTau[k][s] = dep;
            kind[k][s] = KIND.RIDE;
            label[k].set([p, trip, day, i, alightAt], s * 5);
            rideMarked.add(s);
          }
        }
        if (prev[s] > -Infinity && !(flags & NO_ALIGHT)) {
          /** @type {number} */
          const by = prev[s] - (prevKind[s] === KIND.RIDE ? n.change[s] : 0);
          /** @type {number} */
          const current = trip >= 0 ? timeAt(p, trip, i, 0) + day * DAY : -Infinity;
          if (by > current) {
            /** @type {{trip: number, day: number, arr: number} | null} */
            const next = latestTrip(p, i, by);
            if (next && next.arr > current) {
              trip = next.trip;
              day = next.day;
              alightAt = i;
            }
          }
        }
      }
    }
    /* walks between stations into the stops left by a ride this round */
    /** @type {Set<number>} */
    const nextMarked = new Set(rideMarked);
    for (const s of rideMarked) {
      for (/** @type {number} */ let j = into.start[s]; j < into.start[s + 1]; j += 1) {
        /** @type {number} */
        const from = into.from[j];
        /** @type {number} */
        const at = rideTau[k][s] - into.secs[j];
        if (at > latest[from]) {
          latest[from] = at;
          round[from] = k;
          tau[k][from] = at;
          kind[k][from] = KIND.WALK;
          walkTo[k][from * 2] = s;
          walkTo[k][from * 2 + 1] = into.secs[j];
          nextMarked.add(from);
        }
      }
    }
    marked = nextMarked;
  }
  return { latest, round, tau, kind, label, walkTo, deadline };
}

/**
 * Read the way home from a stop back out of a backward search: its rides in order and the arrival at the end.
 * @param {Backward} back The search (latestDepartures()).
 * @param {number} stop The stop the way starts at.
 * @param {StopWalk[]} egress The walks from the end stops to the end, as given to the search.
 * @returns {{rides: Array<{pattern: number, trip: number, day: number, board: number, alight: number}>, walks: number,
 *   arrive: number}} The rides, the seconds walked between stations before the first ride, and the arrival at the end
 *   (seconds).
 */
function unwindHome(back, stop, egress) {
  /** @type {Network} */
  const n = /** @type {Network} */ (net);
  /** @type {Array<{pattern: number, trip: number, day: number, board: number, alight: number}>} */
  const rides = [];
  /** @type {number} */
  let k = back.round[stop];
  /** @type {number} */
  let s = stop;
  /** @type {number} */
  let walks = 0;
  /** @type {number} */
  let clock = back.latest[stop];
  /** @type {number} */
  let guard = 0;
  while (k > 0 && guard < 40) {
    guard += 1;
    if (back.kind[k][s] === KIND.WALK) {
      if (!rides.length) walks += back.walkTo[k][s * 2 + 1];
      clock += back.walkTo[k][s * 2 + 1];
      s = back.walkTo[k][s * 2];
      continue;
    }
    /** @type {Int32Array} */
    const l = back.label[k].subarray(s * 5, s * 5 + 5);
    rides.push({ pattern: l[0], trip: l[1], day: l[2], board: l[3], alight: l[4] });
    clock = timeAt(l[0], l[1], l[4], 0) + l[2] * DAY;
    s = n.patStops[n.patStart[l[0]] + l[4]];
    k -= 1;
  }
  /** @type {StopWalk | undefined} */
  const end = egress.filter((e) => e.stop === s).sort((a, b) => a.secs - b.secs)[0];
  return { rides, walks, arrive: clock + (end ? end.secs : 0) };
}

/**
 * Give the last way home from a place after a backward search: the latest moment to set off on foot to one of the
 * stops near the place, the line taken, and the moment for the trip before the last one on that first line (the
 * "second to last train": boarding an earlier trip of the same pattern reaches every later change no later, so the
 * rest of the way still holds).
 * @param {Backward} back The search (latestDepartures()).
 * @param {Place} place The place, for example a venue.
 * @param {StopWalk[]} egress The walks from the end stops to the end, as given to the search.
 * @param {boolean} [streets] False to measure the walk to the stops as the straight line times DETOUR (quicker).
 * @returns {HomeWay | null} The way; null when no ride from near the place reaches the end in time.
 */
export function lastWayHome(back, place, egress, streets = true) {
  if (!net) return null;
  /** @type {Network} */
  const n = net;
  /** @type {{stop: number, leave: number, walk: number} | null} */
  let best = null;
  for (const link of nearbyStops(place, streets)) {
    if (back.round[link.stop] < 1) continue;
    /** @type {number} */
    const leave = back.latest[link.stop] - link.secs;
    if (!best || leave > best.leave) best = { stop: link.stop, leave, walk: link.secs };
  }
  if (!best) return null;
  /** @type {{rides: Array<{pattern: number, trip: number, day: number, board: number, alight: number}>, walks: number, arrive: number}} */
  const way = unwindHome(back, best.stop, egress);
  if (!way.rides.length) return null;
  /** @type {{pattern: number, trip: number, day: number, board: number, alight: number}} */
  const first = way.rides[0];
  /** @type {number} */
  const dep = timeAt(first.pattern, first.trip, first.board, 1) + first.day * DAY;
  /** @type {number | null} */
  const before = first.trip > 0 ? timeAt(first.pattern, first.trip - 1, first.board, 1) + first.day * DAY : null;
  /** @type {HomeRide[]} */
  const rides = way.rides.map((ride) => {
    /** @type {number} */
    const base = n.patStart[ride.pattern];
    return {
      route: { ...n.routes[n.patRoute[ride.pattern]] },
      headsign: n.heads[n.patHead[ride.pattern]],
      board: { ...pointOf(n.patStops[base + ride.board]), time: (timeAt(ride.pattern, ride.trip, ride.board, 1) + ride.day * DAY) / 60 },
      alight: { ...pointOf(n.patStops[base + ride.alight]), time: (timeAt(ride.pattern, ride.trip, ride.alight, 0) + ride.day * DAY) / 60 },
    };
  });
  return {
    leave: best.leave / 60,
    second: before === null ? null : (best.leave - (dep - before)) / 60,
    rides,
    arrive: way.arrive / 60,
    walkFirst: (best.walk + way.walks) / 60,
  };
}

/**
 * Work out, in one forward search, the earliest arrival at many places from one start (the planner's candidates):
 * by public transport (the earliest arrival at a stop near each place plus the walk from it) or on foot, whichever
 * is earlier.
 * @param {Place} from The start.
 * @param {Array<{id: string, lon: number, lat: number}>} places The places.
 * @param {number} departMinutes Departure, minutes after midnight of the query day.
 * @param {boolean} [streets] True to measure the walks at the places' end along the streets (slower); by default the
 *   straight line times DETOUR, which is enough to rank them.
 * @returns {Record<string, {arrive: number, walk: boolean, minutes: number, walkMinutes: number}>} By place id: the
 *   arrival (minutes after midnight), whether walking is the way, the door-to-door minutes and the minutes on foot
 *   alone; empty before the timetable has loaded.
 */
export function arrivalsFrom(from, places, departMinutes, streets = false) {
  /** @type {Record<string, {arrive: number, walk: boolean, minutes: number, walkMinutes: number}>} */
  const out = {};
  if (!net) return out;
  /** @type {number} */
  const depart = departMinutes * 60;
  /** @type {{best?: Float64Array}} */
  const keep = {};
  /** @type {Link[]} */
  const access = nearbyStops(from);
  if (access.length) searchStops(access, [], depart, MAX_TRANSFERS, false, keep);
  for (const place of places) {
    /** @type {number} */
    const flat = straight(from.lon, from.lat, place.lon, place.lat);
    /** @type {number} */
    const walkMeters = flat <= WALK_ONLY_MAX && walkNetReady() ? streetMetres(from, place) : flat * DETOUR;
    /** @type {number} */
    const walkSecs = ((Number.isFinite(walkMeters) ? walkMeters : flat * DETOUR) / WALK_SPEED) * 60;
    /** @type {number} */
    let ride = Infinity;
    if (keep.best && flat > 400) {
      for (const link of nearbyStops(place, streets)) {
        /** @type {number} */
        const at = keep.best[link.stop] + link.secs;
        if (at < ride) ride = at;
      }
    }
    /** @type {boolean} */
    const walk = depart + walkSecs <= ride;
    /** @type {number} */
    const arrive = walk ? depart + walkSecs : ride;
    if (Number.isFinite(arrive)) out[place.id] = { arrive: arrive / 60, walk, minutes: Math.round((arrive - depart) / 60), walkMinutes: Math.round(walkSecs / 60) };
  }
  return out;
}

/**
 * List the rail stations of the timetable (metro, RER, tram, train), one entry per name, for choosing a home stop.
 * @returns {Array<{name: string, lon: number, lat: number}>} The stations, sorted by name; empty before the timetable
 *   has loaded.
 */
export function railStations() {
  if (!net) return [];
  /** @type {Map<string, {name: string, lon: number, lat: number}>} */
  const byName = new Map();
  for (/** @type {number} */ let s = 0; s < net.railStops; s += 1) {
    if (!byName.has(net.stopName[s])) byName.set(net.stopName[s], { name: net.stopName[s], lon: net.stopLon[s], lat: net.stopLat[s] });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr'));
}

/**
 * Find the stop nearest to a place, rail first: the nearest rail station within ACCESS_RADIUS, else the nearest stop
 * of any kind; used to store a home as a stop instead of an address.
 * @param {Place} place The place.
 * @returns {{name: string, lon: number, lat: number, meters: number} | null} The stop and the straight distance to it;
 *   null before the timetable has loaded.
 */
export function nearestStop(place) {
  if (!net) return null;
  /** @type {{s: number, d: number} | null} */
  let rail = null;
  /** @type {{s: number, d: number} | null} */
  let any = null;
  for (/** @type {number} */ let s = 0; s < net.stopName.length; s += 1) {
    /** @type {number} */
    const d = straight(place.lon, place.lat, net.stopLon[s], net.stopLat[s]);
    if (s < net.railStops && (!rail || d < rail.d)) rail = { s, d };
    if (!any || d < any.d) any = { s, d };
  }
  /** @type {{s: number, d: number} | null} */
  const pick = rail && rail.d <= ACCESS_RADIUS ? rail : any;
  return pick ? { ...pointOf(pick.s), meters: Math.round(pick.d) } : null;
}

/**
 * Tell whether the timetable has loaded.
 * @returns {boolean} True once buildTransit() has decoded a timetable.
 */
export function transitReady() {
  return Boolean(net);
}

/**
 * Tell whether the buses are part of the timetable.
 * @returns {boolean} True once addBuses() (or buildTransit() with a bus file) has joined them.
 */
export function busesReady() {
  return Boolean(net) && withBuses;
}

/**
 * Give what the shown journeys must credit and the day of the timetable.
 * @returns {{attribution: string, serviceDate: string, buses: boolean, serviceDay: ServiceDay, holiday: boolean, date: string} | null}
 *   The attribution text, the service day of the feed kept (YYYY-MM-DD), whether the buses are in, the timetable kind,
 *   whether the date is a public holiday and the date planned for ("" when decoded without one); null before the
 *   timetable has loaded.
 */
export function transitInfo() {
  return net ? {
    attribution: net.attribution, serviceDate: net.serviceDate, buses: withBuses, serviceDay: net.serviceDay, holiday: net.holiday, date: net.date,
  } : null;
}

/**
 * Read a file once and keep it (rail and edge files are small; they are joined again when the buses come).
 * @param {(path: string) => Promise<unknown>} load Reads a JSON file of the app.
 * @param {string} path The file.
 * @returns {Promise<any>} The parsed file, or null when it could not be read.
 */
function readKept(load, path) {
  if (!kept.has(path)) kept.set(path, load(path).catch(() => null));
  return /** @type {Promise<any>} */ (kept.get(path));
}

/**
 * Start (or find) the load of a date: a new one when the date needs other files than the one loaded last.
 * @param {string} date The date in Paris, YYYY-MM-DD.
 * @returns {{sources: DaySources, date: string, railFiles: any[] | null, rail: Promise<boolean> | null, bus: Promise<boolean> | null}} The load.
 */
function entryFor(date) {
  /** @type {DaySources} */
  const sources = sourcesFor(date);
  if (current && current.sources.key === sources.key) {
    current.date = date;
    if (net) net.date = date;
    return current;
  }
  current = { sources, date, railFiles: null, rail: null, bus: null };
  return current;
}

/**
 * Load the rail timetable of a date once (its rail day file and the edge files it needs), with the app's own JSON
 * loader; the buses come with loadBuses(). Another date of the same kind reuses it.
 * @param {(path: string) => Promise<unknown>} load Reads a JSON file of the app, for example "data/transit/network.json".
 * @param {string} [date] The date in Paris, YYYY-MM-DD (default: today in Paris).
 * @returns {Promise<boolean>} True when the timetable was decoded (false also when another date was asked for since).
 */
export function loadTransit(load, date = parisMoment(new Date()).date) {
  /** @type {{sources: DaySources, date: string, railFiles: any[] | null, rail: Promise<boolean> | null, bus: Promise<boolean> | null}} */
  const entry = entryFor(date);
  if (!entry.rail) {
    entry.rail = Promise.all(entry.sources.rail.map((source) => readKept(load, source.path)))
      .then((files) => {
        if (current !== entry) return false;
        entry.railFiles = files;
        return buildForDate(entry.date, Object.fromEntries(entry.sources.rail.map((source, i) => [source.path, files[i]])), false);
      })
      .catch(() => false);
  }
  return entry.rail;
}

/**
 * Load the bus timetable of a date once, after the rail one, and join it; journeys stay by rail alone when it fails.
 * The bus day file is not kept once joined.
 * @param {(path: string) => Promise<unknown>} load Reads a JSON file of the app, for example "data/transit/bus.json".
 * @param {string} [date] The date in Paris, YYYY-MM-DD (default: today in Paris).
 * @returns {Promise<boolean>} True when the buses are part of the timetable.
 */
export function loadBuses(load, date = parisMoment(new Date()).date) {
  /** @type {Promise<boolean>} */
  const rail = loadTransit(load, date);
  /** @type {{sources: DaySources, date: string, railFiles: any[] | null, rail: Promise<boolean> | null, bus: Promise<boolean> | null}} */
  const entry = /** @type {{sources: DaySources, date: string, railFiles: any[] | null, rail: Promise<boolean> | null, bus: Promise<boolean> | null}} */ (current);
  if (!entry.bus) {
    entry.bus = rail
      .then((ready) => {
        if (!ready) return false;
        /** @type {Source[]} */
        const list = entry.sources.bus;
        return Promise.all([load(list[0].path).catch(() => null), ...list.slice(1).map((source) => readKept(load, source.path))]).then((busFiles) => {
          if (current !== entry || !entry.railFiles || !busFiles[0]) return false;
          /** @type {Record<string, any>} */
          const files = {};
          entry.sources.rail.forEach((source, i) => { files[source.path] = /** @type {any[]} */ (entry.railFiles)[i]; });
          list.forEach((source, i) => { files[source.path] = busFiles[i]; });
          /** @type {boolean} */
          const ok = buildForDate(entry.date, files, true);
          if (ok && withBuses) return true;
          buildForDate(entry.date, files, false);
          return false;
        });
      })
      .catch(() => false);
  }
  return entry.bus;
}
