/**
 * Checks of js/transit.js: RAPTOR on a tiny made-up network, then journeys on the real timetable (rail alone from
 * data/transit/network.json, then with the buses of data/transit/bus.json joined) with and without the street network;
 * then the choice of the timetable by date (weekday, Saturday, Sunday, public holidays, after midnight) and journeys
 * on the Saturday and Sunday files. Run with `node dev/test-transit.mjs`.
 */
import { readFileSync } from 'node:fs';
import {
  addBuses, buildForDate, buildTransit, busesReady, frenchHolidays, loadBuses, loadTransit, nearbyStops, parisMoment, planTrip, searchStops,
  serviceDayFor, shiftDate, sourcesFor, transitInfo, transitReady, ACCESS_BUS_MAX,
} from '../js/transit.js';
import { buildWalkNet } from '../js/walk-route.js';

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

/**
 * Write minutes after midnight as HH:MM (next-day times wrap round).
 * @param {number} minutes Minutes after midnight.
 * @returns {string} For example "10:08".
 */
function clock(minutes) {
  /** @type {number} */
  const whole = Math.floor(minutes);
  return `${String(Math.floor(whole / 60) % 24).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}`;
}

/**
 * Describe a journey in one line per leg, for the log.
 * @param {any} plan A journey as planTrip() returns it.
 * @returns {string} The description.
 */
function describe(plan) {
  if (!plan) return '    (none)';
  /** @type {string[]} */
  const lines = [`    ${clock(plan.depart)} -> ${clock(plan.arrive)}, ${plan.minutes} min, ${plan.transfers} change(s)`];
  for (const leg of plan.legs) {
    if (leg.kind === 'walk') lines.push(`      walk ${leg.minutes} min (${leg.meters} m${leg.street ? ', streets' : ''}) ${leg.from.name || 'start'} -> ${leg.to.name || 'end'}`);
    else lines.push(`      ${leg.route.mode} ${leg.route.short} towards ${leg.headsign}: ${leg.board.name} ${clock(leg.board.time)} -> ${leg.alight.name} ${clock(leg.alight.time)} (${leg.stops} stops)`);
  }
  return lines.join('\n');
}

/**
 * Tell whether the times along a journey never go backwards and every ride takes time.
 * @param {any} plan A journey as planTrip() returns it.
 * @returns {boolean} True when every ride leaves before it arrives and each leg starts no earlier than the one before ends.
 */
function timesIncrease(plan) {
  /** @type {number} */
  let last = plan.depart;
  for (const leg of plan.legs) {
    /** @type {number} */
    const start = leg.kind === 'walk' ? leg.depart : leg.board.time;
    /** @type {number} */
    const end = leg.kind === 'walk' ? leg.arrive : leg.alight.time;
    if (start < last - 1e-9 || end < start) return false;
    if (leg.kind === 'ride' && !(leg.alight.time > leg.board.time)) return false;
    last = end;
  }
  return Math.abs(last - plan.arrive) < 1e-9;
}

/* ---------- RAPTOR on a tiny network ----------
 * Stops A(0) B(1) C(2) D(3) E(4); walk B -> E 60 s; change time 120 s everywhere.
 * p0 line X: A 08:00 / 08:10 -> B +5 min -> C +5 min      p1 line Y: C 08:12 / 08:20 -> D +10 min
 * p2 line X: A 08:05 -> D +50 min (direct, slow)          p3 line Y: E 08:07 -> D +1 min
 * p4 line Y: A 24:30 -> C +10 min (after midnight of the service day) */

/**
 * Make the tiny network in the format of network.json.
 * @param {{p3Flags?: number[], change?: number[]}} [options] Boarding flags of p3 and change times to use instead.
 * @returns {object} The network.
 */
function tiny(options = {}) {
  return {
    format: 'veggie-transit-1', service_date: '2027-01-19', attribution: 'test',
    routes: { short: ['X', 'Y'], long: ['X', 'Y'], color: ['FF0000', '00AA00'], text: ['FFFFFF', '000000'], mode: ['metro', 'tram'] },
    stops: { name: ['A', 'B', 'C', 'D', 'E'], lon: [230000, 1000, 1000, 1000, -2000], lat: [4885000, 0, 0, 0, 0], change: options.change || [120, 120, 120, 120, 120] },
    transfers: { from: [1], to: [4], secs: [60] },
    headsigns: ['C', 'D'],
    patterns: {
      route: [0, 1, 0, 1, 1], head: [0, 1, 1, 1, 0], len: [3, 2, 2, 2, 2],
      stops: [0, 1, 1, 2, 1, 0, 3, 4, -1, 0, 2], flags: [0, 0, 0, 0, 0, 0, 0, ...(options.p3Flags || [0, 0]), 0, 0],
      profiles: [1, 1, 1, 1, 1], trips: [2, 2, 1, 1, 1],
    },
    profiles: [300, 0, 300, 0, 600, 0, 3000, 0, 60, 0, 600, 0],
    trips: { start: [28800, 600, 29520, 480, 29100, 29220, 88200], profile: [0, 0, 0, 0, 0, 0, 0] },
  };
}

check('nothing is ready before a timetable is decoded', transitReady(), false);
check('no plan before a timetable is decoded', planTrip({ lon: 2.35, lat: 48.86 }, { lon: 2.36, lat: 48.86 }, 600), null);
check('a file of another format is refused', buildTransit({ format: 'other' }), false);
check('the tiny network decodes', buildTransit(tiny()), true);

/** @type {Array<{round: number, arrive: number, stop: number, steps: any[]}>} */
let found = searchStops([{ stop: 0, secs: 0 }], [{ stop: 3, secs: 0 }], 28800);
check('two Pareto journeys: direct, then faster with one change', found.map((f) => [f.round, f.arrive]), [[1, 32100], [2, 29280]]);
check('the faster one rides X to B, walks to E, rides Y', found[1].steps.map((s) => (s.kind === 'walk' ? `walk ${s.from}-${s.to}` : `ride p${s.pattern} ${s.board}-${s.alight}`)), ['ride p0 0-1', 'walk 1-4', 'ride p3 0-1']);
check('no changes allowed: only the direct ride', searchStops([{ stop: 0, secs: 0 }], [{ stop: 3, secs: 0 }], 28800, 0).map((f) => f.arrive), [32100]);

buildTransit(tiny({ p3Flags: [1, 0] }));
found = searchStops([{ stop: 0, secs: 0 }], [{ stop: 3, secs: 0 }], 28800);
check('with no boarding at E, the change at C (120 s) catches the 08:12 to D', found.map((f) => f.arrive), [32100, 30120]);
buildTransit(tiny({ p3Flags: [1, 0], change: [120, 120, 200, 120, 120] }));
found = searchStops([{ stop: 0, secs: 0 }], [{ stop: 3, secs: 0 }], 28800);
check('with 200 s to change at C, the 08:12 is missed and the 08:20 taken', found.map((f) => f.arrive), [32100, 30600]);

buildTransit(tiny());
found = searchStops([{ stop: 0, secs: 0 }], [{ stop: 2, secs: 0 }], 1200);
check('at 00:20 the service day before still runs: the 24:30 trip leaves at 00:30, arrives 00:40', found.map((f) => [f.arrive, f.steps[0].day]), [[2400, -1]]);
found = searchStops([{ stop: 0, secs: 0 }], [{ stop: 2, secs: 0 }], 82800);
check('at 23:00 the 24:30 trip is the next one; arrival 00:40 the next day', found.map((f) => [f.arrive, f.steps[0].day]), [[88800, 0]]);
found = searchStops([{ stop: 0, secs: 0 }], [{ stop: 3, secs: 0 }], 30000);
check('after the last 08:xx trips, the next morning is used (day + 1)', found.length > 0 && found[found.length - 1].arrive > 86400 && found[found.length - 1].steps[0].day === 1, true);
found = searchStops([{ stop: 0, secs: 120 }], [{ stop: 3, secs: 30 }], 28600);
check('walks at both ends are added: 120 s to A (in time for 08:00), 30 s from D', found.map((f) => f.arrive), [32130, 29310]);

/* ---------- the real timetable ---------- */
/** @type {any} */
const network = JSON.parse(readFileSync(new URL('../data/transit/network.json', import.meta.url), 'utf8'));
check('the real timetable decodes', buildTransit(network), true);
check('the attribution names Île-de-France Mobilités and the Licence Mobilités', /Île-de-France Mobilités.*Licence Mobilités/.test((transitInfo() || { attribution: '' }).attribution), true);
check('the service day is a Tuesday', new Date(`${network.service_date}T12:00:00Z`).getUTCDay(), 2);
check('only rail modes, no buses', [...new Set(network.routes.mode)].every((mode) => ['tram', 'metro', 'rer', 'train', 'cable', 'funicular'].includes(mode)), true);
check('every line has a colour and a text colour', network.routes.color.concat(network.routes.text).every((/** @type {string} */ c) => /^[0-9A-F]{6}$/.test(c)), true);
check('metro 1 to 14, RER A to E and trams T1 to T3b are there', ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', 'A', 'B', 'C', 'D', 'E', 'T1', 'T2', 'T3a', 'T3b'].every((s) => network.routes.short.includes(s)), true);

/** @type {{lon: number, lat: number}} */
const chatelet = { lon: 2.347, lat: 48.8585 };
/** @type {{lon: number, lat: number, name: string}} */
const defense = { lon: 2.2385, lat: 48.892, name: 'La Défense' };
/** @type {{lon: number, lat: number}} */
const vincennes = { lon: 2.439, lat: 48.844 };
/** @type {{lon: number, lat: number}} */
const creteil = { lon: 2.459, lat: 48.79 };
/** @type {{lon: number, lat: number}} */
const oberkampf = { lon: 2.3725, lat: 48.8655 };

check('stops near Châtelet are found within 800 m', nearbyStops(chatelet).length > 3, true);

/** @type {any} */
let plan = planTrip(chatelet, defense, 600);
console.log('  Châtelet -> La Défense, 10:00:\n' + describe(plan));
/** @type {any[]} */
let rides = plan ? plan.legs.filter((/** @type {any} */ leg) => leg.kind === 'ride') : [];
check('Châtelet -> La Défense rides RER A or metro 1', rides.length > 0 && ['A', '1'].includes(rides[0].route.short), true);
check('Châtelet -> La Défense takes under 35 minutes door to door', plan ? plan.minutes < 35 : false, true);
check('Châtelet -> La Défense leaves at or after 10:00', plan ? plan.depart >= 600 : false, true);
check('the ride line runs through every stop of the ride', rides.length ? rides[0].coords.length === rides[0].stops + 1 : false, true);
check('the route colour comes from the feed (RER A red, metro 1 yellow)', rides.length ? ['#FF1400', '#FFBE00'].includes(rides[0].route.color) : false, true);
check('the times along the journey never go backwards', plan ? timesIncrease(plan) : false, true);
check('the last walk ends at the venue', plan ? plan.legs[plan.legs.length - 1].to : null, { name: 'La Défense', lon: 2.2385, lat: 48.892 });

plan = planTrip(vincennes, creteil, 480);
console.log('  Château de Vincennes -> Créteil, 08:00:\n' + describe(plan));
rides = plan ? plan.legs.filter((/** @type {any} */ leg) => leg.kind === 'ride') : [];
check('Vincennes -> Créteil needs a change', plan ? plan.transfers >= 1 && rides.length === plan.transfers + 1 : false, true);
check('Vincennes -> Créteil changes between two different lines', rides.length > 1 ? rides[0].route.short !== rides[1].route.short : false, true);
check('Vincennes -> Créteil: times never go backwards', plan ? timesIncrease(plan) : false, true);
check('Vincennes -> Créteil: every option is in order, fewer changes arriving later', plan ? plan.options.every((/** @type {any} */ o, /** @type {number} */ i, /** @type {any[]} */ all) => i === 0 || (o.transfers > all[i - 1].transfers && o.arrive < all[i - 1].arrive)) : false, true);

plan = planTrip(chatelet, defense, 30);
console.log('  Châtelet -> La Défense, 00:30:\n' + describe(plan));
check('at 00:30 the night trips of the day before run: arrival before 01:30', plan ? plan.arrive < 90 && plan.legs.some((/** @type {any} */ leg) => leg.kind === 'ride') : false, true);
check('at 00:30: times never go backwards', plan ? timesIncrease(plan) : false, true);
plan = planTrip(chatelet, defense, 1430);
check('at 23:50 the arrival is after midnight (1440 or more)', plan ? plan.arrive >= 1440 && plan.depart >= 1430 : false, true);
check('at 23:50: times never go backwards', plan ? timesIncrease(plan) : false, true);
plan = planTrip(chatelet, defense, 180);
check('at 03:00 the first morning trip is used (after 04:30)', plan ? plan.legs.find((/** @type {any} */ leg) => leg.kind === 'ride').board.time > 270 : false, true);

/* far from every station */
/** @type {{lon: number, lat: number}} */
const forest = { lon: 1.82, lat: 48.6 };
check('a place in the Rambouillet forest has no stop within 800 m', nearbyStops(forest).length, 0);
check('from there to Châtelet there is no journey at all', planTrip(forest, chatelet, 600), null);
/** @type {any} */
const forestWalk = planTrip(forest, { lon: 1.83, lat: 48.6 }, 600);
check('from there to a place 700 m away: walk only, and walking is suggested', forestWalk ? [forestWalk.legs.length, forestWalk.legs[0].kind, forestWalk.suggestWalk, forestWalk.options.length] : null, [1, 'walk', true, 0]);

/* a short hop: walking is not slower */
/** @type {any} */
const hop = planTrip(oberkampf, { lon: 2.3765, lat: 48.8655 }, 600);
check('a 300 m hop suggests walking', hop ? hop.suggestWalk : null, true);

/* ---------- with the buses ---------- */
/** @type {any} */
const busFile = JSON.parse(readFileSync(new URL('../data/transit/bus.json', import.meta.url), 'utf8'));
check('the bus file is of the bus format and the same service day', [busFile.format, busFile.service_date], ['veggie-transit-bus-1', network.service_date]);
check('the bus file is numbered right after the rail file', [busFile.base.stops, busFile.base.routes, busFile.base.headsigns], [network.stops.name.length, network.routes.short.length, network.headsigns.length]);
check('the bus file holds only buses and Noctilien night buses', [...new Set(busFile.routes.mode)].sort(), ['bus', 'night']);
check('bus 38 is a day bus and N12 a Noctilien line', [busFile.routes.mode[busFile.routes.short.indexOf('38')], busFile.routes.mode[busFile.routes.short.indexOf('N12')]], ['bus', 'night']);
check('every bus line has a colour and a text colour', busFile.routes.color.concat(busFile.routes.text).every((/** @type {string} */ c) => /^[0-9A-F]{6}$/.test(c)), true);
check('every bus transfer joins a bus stop', (() => {
  /** @type {number} */
  let from = 0;
  return busFile.transfers.from.every((/** @type {number} */ d, /** @type {number} */ i) => {
    from += d;
    return from >= busFile.base.stops || busFile.transfers.to[i] >= busFile.base.stops;
  });
})(), true);
check('a bus file of another rail file is refused and rail alone stays', [addBuses({ ...busFile, base: { ...busFile.base, stops: 1 } }), busesReady(), transitReady()], [false, false, true]);

/** @type {{lon: number, lat: number, name: string}} */
const haru = { lon: 2.488368, lat: 48.821409, name: 'Haru Coffee' };
/* two places in Seine-Saint-Denis: Aubervilliers (Dame Jeanne) and Bobigny (Krishna Bhavan), joined by bus 173 */
/** @type {{lon: number, lat: number, name: string}} */
const aubervilliers = { lon: 2.383332, lat: 48.914742, name: 'Aubervilliers' };
/** @type {{lon: number, lat: number, name: string}} */
const bobigny = { lon: 2.413425, lat: 48.919184, name: 'Bobigny' };
/** @type {any} */
const suburbRail = planTrip(aubervilliers, bobigny, 600);
console.log('  Aubervilliers -> Bobigny, 10:00, rail alone:\n' + describe(suburbRail));
check('by rail alone the plan says the buses were not in', suburbRail ? suburbRail.buses : null, false);
check('by rail alone there is no journey to Haru Coffee in Champigny (no station within 800 m)', planTrip(oberkampf, haru, 600), null);
check('the buses join the rail timetable', [addBuses(busFile), busesReady(), (transitInfo() || { buses: false }).buses], [true, true, true]);
/** @type {any} */
const suburbBus = planTrip(aubervilliers, bobigny, 600);
console.log('  Aubervilliers -> Bobigny, 10:00, with buses:\n' + describe(suburbBus));
check('Aubervilliers -> Bobigny rides a bus', suburbBus ? suburbBus.legs.some((/** @type {any} */ leg) => leg.kind === 'ride' && leg.route.mode === 'bus') : false, true);
check('with the bus it arrives at least 15 minutes earlier than by rail alone', suburbBus && suburbRail ? suburbRail.arrive - suburbBus.arrive >= 15 : false, true);
check('Aubervilliers -> Bobigny with buses: times never go backwards', suburbBus ? timesIncrease(suburbBus) && suburbBus.options.every(timesIncrease) : false, true);
/** @type {any} */
const withBus = planTrip(oberkampf, haru, 600);
console.log('  Oberkampf -> Champigny-sur-Marne (Haru Coffee), 10:00, with buses:\n' + describe(withBus));
check('with buses the plan says so', withBus ? withBus.buses : null, true);
check('Oberkampf -> Champigny is found with a bus, in under 70 minutes', withBus ? withBus.legs.some((/** @type {any} */ leg) => leg.kind === 'ride' && leg.route.mode === 'bus') && withBus.minutes < 70 : false, true);
check('Oberkampf -> Champigny with buses: times never go backwards', withBus ? timesIncrease(withBus) && withBus.options.every(timesIncrease) : false, true);
check('Oberkampf -> Champigny: options in order, more changes arriving earlier', withBus ? withBus.options.every((/** @type {any} */ o, /** @type {number} */ i, /** @type {any[]} */ all) => i === 0 || (o.transfers > all[i - 1].transfers && o.arrive < all[i - 1].arrive)) : false, true);
check(`at most ${ACCESS_BUS_MAX} bus stops are walked to from one place`, nearbyStops(haru).filter((link) => link.stop >= busFile.base.stops).length <= ACCESS_BUS_MAX, true);
check('the bus stop of Haru Coffee is among the stops walked to', nearbyStops(haru).some((link) => link.stop >= busFile.base.stops), true);

plan = planTrip(chatelet, haru, 90);
console.log('  Châtelet -> Champigny-sur-Marne, 01:30 (night):\n' + describe(plan));
rides = plan ? plan.legs.filter((/** @type {any} */ leg) => leg.kind === 'ride') : [];
check('at 01:30 the journey rides a Noctilien night bus', rides.some((/** @type {any} */ leg) => leg.route.mode === 'night' && /^N[0-9]+$/.test(leg.route.short)), true);
check('at 01:30 it leaves at or after 01:30 and arrives before 04:00', plan ? plan.depart >= 90 && plan.arrive < 240 : false, true);
check('at 01:30: times never go backwards', plan ? timesIncrease(plan) : false, true);

plan = planTrip(chatelet, defense, 600);
console.log('  Châtelet -> La Défense, 10:00, with buses:\n' + describe(plan));
rides = plan ? plan.legs.filter((/** @type {any} */ leg) => leg.kind === 'ride') : [];
check('with buses, Châtelet -> La Défense still rides RER A or metro 1, no bus', rides.length > 0 && ['A', '1'].includes(rides[0].route.short) && rides.every((/** @type {any} */ leg) => leg.route.mode !== 'bus'), true);
check('with buses, Châtelet -> La Défense still takes under 35 minutes', plan ? plan.minutes < 35 : false, true);

plan = planTrip(vincennes, creteil, 480);
check('with buses, Vincennes -> Créteil: times never go backwards, every option too', plan ? timesIncrease(plan) && plan.options.every(timesIncrease) : false, true);
check('with buses, no journey has more than 5 rides', plan ? plan.options.every((/** @type {any} */ o) => o.transfers <= 4) : false, true);

/* with the street network */
/** @type {{features: Array<{geometry: {type: string, coordinates: unknown}}>}} */
const roads = JSON.parse(readFileSync(new URL('../data/map/roads.json', import.meta.url), 'utf8'));
check('the Paris street file builds', buildWalkNet(roads), true);
/** @type {number} */
let t0 = performance.now();
plan = planTrip(oberkampf, { lon: 2.35, lat: 48.853 }, 600);
/** @type {number} */
const firstMs = performance.now() - t0;
console.log('  Oberkampf -> Notre-Dame side, 10:00, along the streets:\n' + describe(plan));
check('the first walk follows the streets', plan ? plan.legs[0].street && plan.legs[0].coords.length > 2 : false, true);
check('the walk-only journey is offered too', plan ? Boolean(plan.walk) && plan.walk.legs[0].street : false, true);
check('with streets: times never go backwards', plan ? timesIncrease(plan) : false, true);
t0 = performance.now();
plan = planTrip(oberkampf, defense, 600);
/** @type {number} */
const secondMs = performance.now() - t0;
console.log('  Oberkampf -> La Défense, 10:00, along the streets:\n' + describe(plan));
check('Oberkampf -> La Défense is found', plan ? plan.legs.some((/** @type {any} */ leg) => leg.kind === 'ride') : false, true);
t0 = performance.now();
planTrip(oberkampf, defense, 610);
/** @type {number} */
const thirdMs = performance.now() - t0;
console.log(`  planTrip timings: ${firstMs.toFixed(1)} ms, ${secondMs.toFixed(1)} ms, ${thirdMs.toFixed(1)} ms (same places again)`);

/* ---------- the timetable of a date ---------- */

/**
 * Read a file of the app.
 * @param {string} path For example "data/transit/network-sat.json".
 * @returns {any} The parsed file.
 */
function readData(path) {
  return JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
}

/**
 * Decode the timetable of a date from the files it needs (sourcesFor()), with the buses.
 * @param {string} date The Paris date, YYYY-MM-DD.
 * @returns {boolean} What buildForDate() says.
 */
function buildDate(date) {
  /** @type {Record<string, any>} */
  const files = {};
  /** @type {any} */
  const sources = sourcesFor(date);
  for (const source of [...sources.rail, ...sources.bus]) files[source.path] = readData(source.path);
  return buildForDate(date, files);
}

/**
 * Describe the rides of a journey in short, for the checks: mode, line and the day offset of the trip.
 * @param {any} journey A journey as planTrip() returns it.
 * @returns {string[]} For example ["metro 1 -1", "night N33 0"].
 */
function ridesOf(journey) {
  return journey ? journey.legs.filter((/** @type {any} */ leg) => leg.kind === 'ride').map((/** @type {any} */ leg) => `${leg.route.mode} ${leg.route.short} ${leg.day}`) : [];
}

/**
 * Count the trips of one line in a timetable file that leave their first stop inside a time window.
 * @param {any} file A parsed day file.
 * @param {number} route The line's index (in the file's numbering).
 * @param {number} from Start of the window, seconds after midnight.
 * @param {number} to End of the window (excluded).
 * @returns {number} The trips.
 */
function tripsInWindow(file, route, from, to) {
  /** @type {number} */
  let count = 0;
  /** @type {number} */
  let at = 0;
  file.patterns.trips.forEach((/** @type {number} */ trips, /** @type {number} */ p) => {
    /** @type {number} */
    let start = 0;
    for (/** @type {number} */ let t = 0; t < trips; t += 1) {
      start += file.trips.start[at];
      at += 1;
      if (file.patterns.route[p] === route && start >= from && start < to) count += 1;
    }
  });
  return count;
}

/* public holidays and the choice of the day */
check('holidays 2026: Easter Monday 6 Apr, Ascension 14 May, Whit Monday 25 May', ['2026-04-06', '2026-05-14', '2026-05-25'].every((d) => frenchHolidays(2026).has(d)), true);
check('holidays 2027: the eleven days', [...frenchHolidays(2027)].sort(), ['2027-01-01', '2027-03-29', '2027-05-01', '2027-05-06', '2027-05-08', '2027-05-17', '2027-07-14', '2027-08-15', '2027-11-01', '2027-11-11', '2027-12-25']);
check('holidays 2028: Easter Monday 17 Apr, Ascension 25 May, Whit Monday 5 Jun', ['2028-04-17', '2028-05-25', '2028-06-05'].every((d) => frenchHolidays(2028).has(d)), true);
check('holidays: Easter Sunday itself is not on the list, nor 24 Dec', [frenchHolidays(2027).has('2027-03-28'), frenchHolidays(2026).has('2026-12-24')], [false, false]);
check('day: Tuesday 2027-01-19 runs the weekday timetable', serviceDayFor('2027-01-19'), { serviceDay: 'weekday', holiday: false, night: 'weekday' });
check('day: a Friday runs the weekday timetable with the Friday night', serviceDayFor('2027-01-15'), { serviceDay: 'weekday', holiday: false, night: 'friday' });
check('day: Saturday and Sunday', [serviceDayFor('2027-01-16').serviceDay, serviceDayFor('2027-01-17').serviceDay], ['saturday', 'sunday']);
check('day: 14 July 2027 (a Wednesday) runs the Sunday timetable as a holiday', serviceDayFor('2027-07-14'), { serviceDay: 'sunday', holiday: true, night: 'sunday' });
check('day: Easter Monday 2027 and Christmas 2026 (a Friday) run the Sunday timetable', [serviceDayFor('2027-03-29').serviceDay, serviceDayFor('2026-12-25').serviceDay, serviceDayFor('2026-12-25').night], ['sunday', 'sunday', 'sunday']);
check('day: 1 May 2027 is a Saturday and a holiday: Sunday timetable', serviceDayFor('2027-05-01'), { serviceDay: 'sunday', holiday: true, night: 'sunday' });
check('dates shift across months and years', [shiftDate('2027-01-01', -1), shiftDate('2028-02-28', 1), shiftDate('2028-02-29', 1)], ['2026-12-31', '2028-02-29', '2028-03-01']);
check('Paris time in winter (UTC+1): 2027-01-16 00:30 is 2027-01-15 23:30 UTC', parisMoment(new Date('2027-01-15T23:30:00Z')), { date: '2027-01-16', minutes: 30, weekday: 5 });
check('Paris time in summer (UTC+2): 2027-07-14 01:10 is 2027-07-13 23:10 UTC', parisMoment(new Date('2027-07-13T23:10:00Z')), { date: '2027-07-14', minutes: 70, weekday: 2 });

/* which files a date needs */
/**
 * Write the files of a date as path:mask, for the checks.
 * @param {string} date The Paris date.
 * @returns {string[]} For example ["network-sat.json:2", "network-late-fri.json:1"].
 */
function filesOf(date) {
  return sourcesFor(date).rail.map((source) => `${source.path.replace('data/transit/', '')}:${source.mask}${source.dropLate ? ' without late' : ''}`);
}
check('files: a Tuesday needs network.json alone, for the day before, of and after', filesOf('2027-01-19'), ['network.json:7']);
check('files: a Saturday: its own, the Friday late trips (day before), the Sunday early trips (day after)', filesOf('2027-01-16'), ['network-sat.json:2', 'network-late-fri.json:1', 'network-early-sun.json:4']);
check('files: a Sunday: its own, the Saturday late trips, the weekday early trips', filesOf('2027-01-17'), ['network-sun.json:2', 'network-late-sat.json:1', 'network-early.json:4']);
check('files: a Monday: the weekday file serves the day itself and Tuesday; the Sunday late trips the night before', filesOf('2027-01-18'), ['network.json:6', 'network-late-sun.json:1']);
check('files: a Friday: the weekday file without its late trips plus the Friday ones; Thursday night; Saturday morning', filesOf('2027-01-15'), ['network.json:2 without late', 'network-late-fri.json:2', 'network-late.json:1', 'network-early-sat.json:4']);
check('files: 14 July 2027 (Wednesday holiday): the Sunday file, the weekday late and early trips', filesOf('2027-07-14'), ['network-sun.json:2', 'network-late.json:1', 'network-early.json:4']);
check('files: the bus files follow the rail ones', sourcesFor('2027-01-16').bus.map((source) => source.path.replace('data/transit/', '')), ['bus-sat.json', 'bus-late-fri.json', 'bus-early-sun.json']);
/** @type {string[]} */
const allFiles = ['network.json', 'network-sat.json', 'network-sun.json', 'network-late.json', 'network-early.json', 'network-late-fri.json', 'network-late-sat.json', 'network-early-sat.json', 'network-late-sun.json', 'network-early-sun.json'];
/** @type {any[]} */
const railFiles = allFiles.map((name) => readData(`data/transit/${name}`));
check('every rail file has the same numbering', new Set(railFiles.map((file) => file.numbering)).size, 1);
check('every bus file has the same numbering, after the rail one', [...new Set(allFiles.map((name) => readData(`data/transit/${name.replace('network', 'bus')}`).numbering))].length, 1);
check('the three rail day files share their stops', [railFiles[1].stops.name.length, railFiles[2].stops.name.length, JSON.stringify(railFiles[1].stops) === JSON.stringify(railFiles[0].stops)], [railFiles[0].stops.name.length, railFiles[0].stops.name.length, true]);
check('the day files say their day', railFiles.slice(0, 3).map((file) => [file.service_day, new Date(`${file.service_date}T12:00:00Z`).getUTCDay()]), [['weekday', 2], ['saturday', 6], ['sunday', 0]]);

/* a real difference: metro 1 and RER A run far less on a Saturday or Sunday morning than on a weekday */
/** @type {number} */
const metro1 = railFiles[0].routes.short.findIndex((/** @type {string} */ s, /** @type {number} */ i) => s === '1' && railFiles[0].routes.mode[i] === 'metro');
/** @type {number[]} */
const m1Morning = railFiles.slice(0, 3).map((file) => tripsInWindow(file, metro1, 7 * 3600, 9 * 3600));
console.log(`  metro 1 trips leaving 07:00-09:00: weekday ${m1Morning[0]}, Saturday ${m1Morning[1]}, Sunday ${m1Morning[2]}`);
check('metro 1 07:00-09:00: the weekday runs more than twice the Saturday trips, the Saturday at least the Sunday', m1Morning[0] > 2 * m1Morning[1] && m1Morning[1] >= m1Morning[2], true);
/** @type {any[]} */
const busDays = ['bus.json', 'bus-sat.json', 'bus-sun.json'].map((name) => readData(`data/transit/${name}`));
/** @type {number} */
const bus109 = busDays[0].base.routes + busDays[0].routes.short.indexOf('109');
check('bus 109 runs on the weekday only', busDays.map((file) => tripsInWindow(file, bus109, 0, 2 * 86400) > 0), [true, false, false]);
/** @type {number} */
const n01 = busDays[0].base.routes + busDays[0].routes.short.indexOf('N01');
check('Noctilien N01 runs more than twice as often on Saturday night as on a weekday night', tripsInWindow(busDays[1], n01, 0, 2 * 86400) > 2 * tripsInWindow(busDays[0], n01, 0, 2 * 86400), true);

/* journeys on the timetable of a date */
check('the Saturday 2027-01-16 decodes, with its buses', [buildDate('2027-01-16'), busesReady(), (transitInfo() || {}).serviceDay, (transitInfo() || {}).date], [true, true, 'saturday', '2027-01-16']);
/** @type {{lon: number, lat: number}} */
const nation = { lon: 2.3959, lat: 48.8483 };
/** @type {{lon: number, lat: number}} */
const bastille = { lon: 2.369, lat: 48.8531 };
plan = planTrip(chatelet, defense, 75);
console.log('  Saturday 2027-01-16 01:15, Châtelet -> La Défense:\n' + describe(plan));
check('Saturday 01:15: the plan says the Saturday timetable', plan ? [plan.serviceDay, plan.holiday, plan.date] : null, ['saturday', false, '2027-01-16']);
check('Saturday 01:15: metro 1 still runs, on a late trip of Friday (day -1)', ridesOf(plan).includes('metro 1 -1'), true);
check('Saturday 01:15: times never go backwards', plan ? timesIncrease(plan) : false, true);
/** @type {any} */
const satHop = planTrip(nation, bastille, 75);
check('Saturday 01:15: Nation -> Bastille rides the metro of Friday night', ridesOf(satHop).some((r) => r.startsWith('metro') && r.endsWith('-1')), true);
plan = planTrip(chatelet, defense, 600);
check('Saturday 10:00: Châtelet -> La Défense rides RER A or metro 1 of the day itself', ridesOf(plan).length > 0 && ['rer A 0', 'metro 1 0'].includes(ridesOf(plan)[0]), true);

check('Wednesday 2027-01-20 decodes on the weekday file', [buildDate('2027-01-20'), (transitInfo() || {}).serviceDay], [true, 'weekday']);
plan = planTrip(chatelet, defense, 75);
console.log('  Wednesday 2027-01-20 01:15, Châtelet -> La Défense:\n' + describe(plan));
check('Wednesday 01:15: no metro any more (it stops about 00:40 on weekday nights): a Noctilien instead', [ridesOf(plan).some((r) => r.startsWith('metro')), ridesOf(plan).some((r) => r.startsWith('night'))], [false, true]);
check('Wednesday 01:15: Nation -> Bastille has no metro either', ridesOf(planTrip(nation, bastille, 75)).some((r) => r.startsWith('metro')), false);

check('Friday 2027-01-15 decodes (weekday without its late trips, plus the Friday ones)', [buildDate('2027-01-15'), (transitInfo() || {}).serviceDay], [true, 'weekday']);
plan = planTrip(chatelet, defense, 1500);
check('Friday night, 01:00 (1500 minutes): metro 1 runs on a Friday late trip (day 0)', ridesOf(plan).includes('metro 1 0'), true);
check('Thursday 2027-01-14 decodes', buildDate('2027-01-14'), true);
plan = planTrip(chatelet, defense, 1500);
check('Thursday night, 01:00: no metro, a Noctilien of the next service day', [ridesOf(plan).some((r) => r.startsWith('metro')), ridesOf(plan).some((r) => r.startsWith('night'))], [false, true]);

check('Sunday 2027-01-17 decodes', [buildDate('2027-01-17'), (transitInfo() || {}).serviceDay], [true, 'sunday']);
plan = planTrip(chatelet, haru, 1425);
console.log('  Sunday 2027-01-17 23:45, Châtelet -> Champigny (Haru Coffee):\n' + describe(plan));
check('Sunday 23:45: Châtelet -> Champigny is found, and arrives before 02:00', plan ? plan.arrive < 1560 && timesIncrease(plan) : false, true);
plan = planTrip(chatelet, defense, 1300);
check('Sunday 21:40: Châtelet -> La Défense on the Sunday trips', ridesOf(plan).length > 0 && ridesOf(plan).every((r) => r.endsWith(' 0')), true);
check('Monday 2027-01-18 decodes (Sunday late trips for the night before)', [buildDate('2027-01-18'), (transitInfo() || {}).serviceDay], [true, 'weekday']);
plan = planTrip(chatelet, haru, 90);
console.log('  Monday 2027-01-18 01:30 (Sunday night), Châtelet -> Champigny (Haru Coffee):\n' + describe(plan));
check('Sunday night, Monday 01:30: Châtelet -> Champigny rides a Noctilien', ridesOf(plan).some((r) => /^night N[0-9]+ /.test(r)), true);
check('Sunday night, Monday 01:30: no metro (Sunday nights end as early as weekdays)', ridesOf(planTrip(nation, bastille, 90)).some((r) => r.startsWith('metro')), false);
check('Monday 01:30: times never go backwards', plan ? timesIncrease(plan) : false, true);
plan = planTrip(chatelet, defense, 30);
check('Monday 00:30: the last RER A of Sunday night (day -1) or a Noctilien', ridesOf(plan).some((r) => r === 'rer A -1' || r.startsWith('night')), true);

check('14 July 2027 decodes on the Sunday files as a holiday', [buildDate('2027-07-14'), (transitInfo() || {}).serviceDay, (transitInfo() || {}).holiday], [true, 'sunday', true]);
plan = planTrip(chatelet, defense, 600);
check('14 July 10:00: the plan says holiday, Sunday timetable', plan ? [plan.serviceDay, plan.holiday] : null, ['sunday', true]);

/* the loaders: only the files of the date are read, and another date of the same kind reuses them */
/** @type {string[]} */
const asked = [];
/**
 * Read a file for the loaders, writing down its name.
 * @param {string} path The file.
 * @returns {Promise<unknown>} The parsed file.
 */
function loadLogged(path) {
  asked.push(path.replace('data/transit/', ''));
  return Promise.resolve(readData(path));
}
check('loader: a Saturday reads its rail files', [await loadTransit(loadLogged, '2027-01-16'), asked.slice()], [true, ['network-sat.json', 'network-late-fri.json', 'network-early-sun.json']]);
check('loader: then its bus files', [await loadBuses(loadLogged, '2027-01-16'), asked.slice(3), busesReady()], [true, ['bus-sat.json', 'bus-late-fri.json', 'bus-early-sun.json'], true]);
check('loader: the next Saturday reads nothing more', [await loadTransit(loadLogged, '2027-01-23'), await loadBuses(loadLogged, '2027-01-23'), asked.length, (transitInfo() || {}).date], [true, true, 6, '2027-01-23']);
check('loader: a Tuesday reads network.json, then bus.json', [await loadTransit(loadLogged, '2027-01-19'), await loadBuses(loadLogged, '2027-01-19'), asked.slice(6)], [true, true, ['network.json', 'bus.json']]);

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
