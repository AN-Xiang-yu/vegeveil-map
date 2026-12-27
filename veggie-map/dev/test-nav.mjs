/**
 * Checks of js/nav.js, the pure helpers of the 怎么去 section: clock times, badges, summaries, the choice of journeys,
 * the step list, the map lines and the line that says which timetable is used; then real journeys from the timetable
 * (rail, then with buses; a Saturday night and a holiday). Run with `node dev/test-nav.mjs`.
 */
import { readFileSync } from 'node:fs';
import {
  clockText, metersText, lineBadge, rideCount, journeyLine, sameJourney, journeyChoices, legRows, walkRowText,
  stepsShown, straightMeters, geoErrorText, journeyLines, pathLines, serviceDayWords, timetableLine, STEPS_SHOWN, TRANSIT_SOURCE,
} from '../js/nav.js';
import { addBuses, buildForDate, buildTransit, planTrip, sourcesFor } from '../js/transit.js';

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
 * Make a walking leg for the made-up journeys.
 * @param {number} minutes Its minutes.
 * @param {string} to The name of where it ends.
 * @param {boolean} transfer True for a change between stations.
 * @returns {any} The leg.
 */
function walk(minutes, to, transfer = false) {
  return { kind: 'walk', from: { name: '', lon: 2.37, lat: 48.86 }, to: { name: to, lon: 2.38, lat: 48.85 }, depart: 0, arrive: minutes, minutes, meters: minutes * 80, coords: [[2.37, 48.86], [2.38, 48.85]], transfer, street: true };
}

/**
 * Make a ride for the made-up journeys.
 * @param {any} route The line.
 * @param {number} board Boarding time, minutes after midnight.
 * @param {number} alight Alighting time.
 * @returns {any} The leg.
 */
function ride(route, board, alight) {
  return {
    kind: 'ride', route, headsign: 'Boissy-Saint-Léger', stops: 3, minutes: alight - board,
    board: { name: 'Nation', lon: 2.395, lat: 48.848, time: board }, alight: { name: 'Vincennes', lon: 2.433, lat: 48.847, time: alight },
    coords: [[2.395, 48.848], [2.41, 48.847], [2.433, 48.847]],
  };
}

/** @type {any} */
const RER_A = { short: 'A', long: 'A', color: '#FF1400', text: '#ffffff', mode: 'rer' };
/** @type {any} */
const M1 = { short: '1', long: '1', color: '#FFBE00', text: '#000000', mode: 'metro' };

/* clock and distances */
check('clock: morning', clockText(485.7), '08:05');
check('clock: next day wraps', clockText(1440 + 30), '00:30');
check('clock: not a number', clockText(NaN), '');
check('metres: short', metersText(447), '450 米');
check('metres: never 0', metersText(2), '10 米');
check('metres: long', metersText(1234), '1.2 公里');

/* badges */
check('badge: RER', lineBadge(RER_A), { text: 'RER A', bg: '#FF1400', fg: '#FFFFFF', mode: 'RER', bus: false });
check('badge: bus 38 in its feed colours', lineBadge({ short: '38', long: '38', color: '#0055C8', text: '#FFFFFF', mode: 'bus' }), { text: '公交 38', bg: '#0055C8', fg: '#FFFFFF', mode: '公交', bus: true });
check('badge: Noctilien N12', lineBadge({ short: 'N12', long: 'N12', color: '#DC9600', text: '#000000', mode: 'night' }), { text: '夜班 N12', bg: '#DC9600', fg: '#000000', mode: '公交', bus: true });
check('badge: metro', lineBadge(M1).text, 'M 1');
check('badge: tram keeps its name', lineBadge({ short: 'T3a', long: 'T3a', color: '#FF5A00', text: '#000000', mode: 'tram' }).text, 'T3a');
check('badge: Transilien', lineBadge({ short: 'H', long: 'H', color: '#6E491E', text: '#FFFFFF', mode: 'train' }).text, 'Transilien H');
check('badge: TER', lineBadge({ short: 'TER', long: 'TER Normandie', color: '#AAAAAA', text: '#000000', mode: 'train' }).text, 'TER');
check('badge: a broken colour falls back', lineBadge({ short: '2', long: '2', color: 'blue', text: '', mode: 'metro' }).bg, '#5b6b62');

/* summaries */
/** @type {any} */
const direct = { legs: [walk(5, 'Nation'), ride(RER_A, 500, 507), walk(4, '')], depart: 495, arrive: 511, minutes: 16, transfers: 0 };
/** @type {any} */
const change = { legs: [walk(3, 'Oberkampf'), ride(M1, 498, 502), walk(2, 'Nation', true), ride(RER_A, 505, 509), walk(3, '')], depart: 495, arrive: 512, minutes: 17, transfers: 1 };
/** @type {any} */
const walkOnly = { legs: [walk(12, '')], depart: 495, arrive: 507, minutes: 12, transfers: 0 };
check('rides counted', [rideCount(direct), rideCount(change), rideCount(walkOnly)], [1, 2, 0]);
check('line: direct', journeyLine(direct), '16 分钟 · 直达');
check('line: one change', journeyLine(change), '17 分钟 · 换乘 1 次');
check('line: walk only', journeyLine(walkOnly), '12 分钟 · 步行');
check('same journey', [sameJourney(direct, { ...direct }), sameJourney(direct, change), sameJourney(null, direct)], [true, false, false]);

/* choices: options come fewest rides first, the fastest last */
/** @type {any} */
const faster = { ...change, arrive: 509, minutes: 14 };
check('choices: one journey is 推荐', journeyChoices(/** @type {any} */ ({ ...direct, options: [direct], walk: null, suggestWalk: false })).map((c) => [c.label, c.chosen]), [['推荐', true]]);
check('choices: chosen direct first, then the fastest', journeyChoices(/** @type {any} */ ({ ...direct, options: [direct, faster], walk: null, suggestWalk: false })).map((c) => [c.label, c.chosen]), [['直达', true], ['最快', false]]);
/** @type {any} */
const twoChanges = { ...faster, transfers: 2, legs: [...faster.legs, walk(1, '')] };
check('choices: chosen fastest first, then fewer changes', journeyChoices(/** @type {any} */ ({ ...twoChanges, options: [change, twoChanges], walk: null, suggestWalk: false })).map((c) => [c.label, c.chosen]), [['最快', true], ['少换乘', false]]);
check('choices: none without a ride', journeyChoices(/** @type {any} */ ({ ...walkOnly, options: [], walk: walkOnly, suggestWalk: true })), []);

/* leg rows */
/** @type {any[]} */
const rows = legRows(change);
check('rows: kinds', rows.map((row) => row.kind), ['walk', 'ride', 'walk', 'ride', 'walk']);
check('rows: a ride', [rows[3].badge.text, rows[3].board, rows[3].boardTime, rows[3].alight, rows[3].alightTime, rows[3].stops, rows[3].headsign], ['RER A', 'Nation', '08:25', 'Vincennes', '08:29', '3 站', 'Boissy-Saint-Léger']);
check('rows: walk words', [walkRowText(rows[0], false), walkRowText(rows[2], false), walkRowText(rows[4], true)], ['步行 3 分钟 · 240 米，到 Oberkampf', '步行 2 分钟，换乘到 Nation', '步行 3 分钟 · 240 米，到店']);

/* step list */
/** @type {any[]} */
const steps = Array.from({ length: 7 }, (_, i) => ({ text: `step ${i}` }));
check('steps: first ones, the rest hidden', [stepsShown(steps, false).shown.length, stepsShown(steps, false).hidden], [STEPS_SHOWN, 7 - STEPS_SHOWN]);
check('steps: open shows all', stepsShown(steps, true).shown.length, 7);
check('steps: one more than shown is not hidden', stepsShown(steps.slice(0, STEPS_SHOWN + 1), false).hidden, 0);

/* distances and errors */
check('straight: 1 km north', Math.round(straightMeters({ lon: 2.35, lat: 48.86 }, { lon: 2.35, lat: 48.86 + 1000 / ((6371008.8 * Math.PI) / 180) })), 1000);
check('geo errors', [geoErrorText(1).startsWith('没有定位权限'), geoErrorText(3).startsWith('定位太久'), geoErrorText(2).startsWith('现在拿不到定位')], [true, true, true]);

/* map lines */
/** @type {any} */
const lines = journeyLines(change);
check('lines: kinds', lines.features.map((/** @type {any} */ f) => f.properties.kind), ['walk', 'ride', 'stop', 'stop', 'walk', 'ride', 'walk']);
check('lines: ride colour', lines.features[1].properties.color, '#FFBE00');
check('lines: a shared station has one dot', lines.features.filter((/** @type {any} */ f) => f.properties.kind === 'stop').length, 2);
check('path: one solid line', pathLines([[2.3, 48.8], [2.31, 48.81]]).features.map((f) => f.properties.kind), ['path']);
check('path: none for one point', pathLines([[2.3, 48.8]]).features.length, 0);

/* one real journey from the timetable: Nation to Châtelet area, leaving 09:00 */
buildTransit(JSON.parse(readFileSync(new URL('../data/transit/network.json', import.meta.url), 'utf8')));
/** @type {any} */
const plan = planTrip({ lon: 2.3959, lat: 48.8483 }, { lon: 2.3470, lat: 48.8585, name: 'Soya' }, 540);
check('real: a plan with rides', plan ? rideCount(plan) > 0 : null, true);
/** @type {any[]} */
const realRows = plan ? legRows(plan) : [];
check('real: rows start and end with a walk', realRows.length ? [realRows[0].kind, realRows[realRows.length - 1].kind] : null, ['walk', 'walk']);
check('real: every ride badge has a colour and a clock time', realRows.filter((row) => row.kind === 'ride').every((row) => /^#[0-9A-F]{6}$/.test(row.badge.bg) && /^\d\d:\d\d$/.test(row.boardTime)), true);
check('real: the chosen journey is among the choices, first', plan ? journeyChoices(plan)[0].chosen : null, true);
check('real: map lines are lines and stops only', plan ? journeyLines(plan).features.every((/** @type {any} */ f) => ['walk', 'ride', 'stop'].includes(f.properties.kind)) : null, true);
if (plan) console.log(`  real: ${clockText(plan.depart)} -> ${clockText(plan.arrive)}, ${journeyLine(plan)}, ${realRows.filter((r) => r.kind === 'ride').map((r) => r.badge.text).join(' + ')}`);

/* one real journey with a bus: Oberkampf to Champigny-sur-Marne (Haru Coffee), leaving 10:00 */
check('real: the buses join the timetable', addBuses(JSON.parse(readFileSync(new URL('../data/transit/bus.json', import.meta.url), 'utf8'))), true);
/** @type {any} */
const busPlan = planTrip({ lon: 2.3725, lat: 48.8655 }, { lon: 2.488368, lat: 48.821409, name: 'Haru Coffee' }, 600);
/** @type {any[]} */
const busRows = busPlan ? legRows(busPlan).filter((row) => row.kind === 'ride' && row.badge.bus) : [];
check('real: a bus row with the badge 公交 <line> in the feed colours', busRows.length ? [/^公交 \S+$/.test(busRows[0].badge.text), busRows[0].badge.mode, /^#[0-9A-F]{6}$/.test(busRows[0].badge.bg)] : null, [true, '公交', true]);
check('real: the bus ride is drawn in its colour', busPlan ? journeyLines(busPlan).features.some((/** @type {any} */ f) => f.properties.kind === 'ride' && f.properties.color === busRows[0].badge.bg) : null, true);
if (busPlan) console.log(`  real with a bus: ${clockText(busPlan.depart)} -> ${clockText(busPlan.arrive)}, ${journeyLine(busPlan)}, ${legRows(busPlan).filter((r) => r.kind === 'ride').map((r) => (r.kind === 'ride' ? r.badge.text : '')).join(' + ')}`);
/** @type {any} */
const nightPlan = planTrip({ lon: 2.347, lat: 48.8585 }, { lon: 2.488368, lat: 48.821409, name: 'Haru Coffee' }, 90);
check('real: at 01:30 a night bus row with the badge 夜班 N<number>', nightPlan ? legRows(nightPlan).some((row) => row.kind === 'ride' && /^夜班 N[0-9]+$/.test(row.badge.text)) : null, true);

/* the line that says which timetable is used */
/** @type {string} */
const credit = '，非实时 · 数据：Île-de-France Mobilités（Licence Mobilités）';
check('timetable words: weekday, Saturday, Sunday, holiday', ['2027-01-19', '2027-01-16', '2027-01-17', '2027-07-14'].map(serviceDayWords), ['工作日', '周六', '周日', '节假日（周日）']);
check('timetable line: a Saturday with no journey yet', timetableLine('2027-01-16', null), `按周六计划时刻${credit}`);
check('timetable line: the credit ends every line', timetableLine('2027-01-19', null).endsWith(TRANSIT_SOURCE), true);
check('timetable line: a holiday says so', timetableLine('2027-05-08', null), `按节假日（周日）计划时刻${credit}`);
check('timetable line: a Sunday journey on its own trips', timetableLine('2027-01-17', /** @type {any} */ ({ ...direct, legs: [walk(5, 'Nation'), { ...ride(RER_A, 500, 507), day: 0 }, walk(4, '')] })), `按周日计划时刻${credit}`);
check('timetable line: Saturday 01:15 on a Friday late trip', timetableLine('2027-01-16', /** @type {any} */ ({ ...direct, legs: [walk(5, 'Nation'), { ...ride(M1, 75, 90), day: -1 }, walk(4, '')] })), `按周五夜间计划时刻${credit}`);
check('timetable line: a Friday late trip, then a Saturday bus', timetableLine('2027-01-16', /** @type {any} */ ({ ...change, legs: [walk(3, ''), { ...ride(M1, 75, 90), day: -1 }, { ...ride(RER_A, 95, 100), day: 0 }, walk(3, '')] })), `按周五夜间及周六计划时刻${credit}`);
check('timetable line: Saturday 23:50, then the Sunday early trips', timetableLine('2027-01-16', /** @type {any} */ ({ ...change, legs: [walk(3, ''), { ...ride(M1, 1430, 1440), day: 0 }, { ...ride(RER_A, 1460, 1470), day: 1 }, walk(3, '')] })), `按周六及次日周日计划时刻${credit}`);
check('timetable line: the night after a holiday', timetableLine('2027-07-15', /** @type {any} */ ({ ...direct, legs: [walk(5, ''), { ...ride(M1, 60, 70), day: -1 }, walk(4, '')] })), `按节假日（周日）夜间计划时刻${credit}`);
check('timetable line: no date known', timetableLine('', null), `按计划时刻${credit}`);

/* a real Saturday night: the metro of Friday night, and the line says so */
/**
 * Decode the timetable of a date from the files it needs.
 * @param {string} date The Paris date, YYYY-MM-DD.
 * @returns {boolean} What buildForDate() says.
 */
function buildDate(date) {
  /** @type {Record<string, any>} */
  const files = {};
  for (const source of [...sourcesFor(date).rail, ...sourcesFor(date).bus]) files[source.path] = JSON.parse(readFileSync(new URL(`../${source.path}`, import.meta.url), 'utf8'));
  return buildForDate(date, files);
}
check('real Saturday: 2027-01-16 decodes', buildDate('2027-01-16'), true);
/** @type {any} */
const satPlan = planTrip({ lon: 2.3959, lat: 48.8483 }, { lon: 2.369, lat: 48.8531, name: 'Bastille' }, 75);
check('real Saturday 01:15: a metro badge', satPlan ? legRows(satPlan).some((row) => row.kind === 'ride' && row.badge.text.startsWith('M ')) : null, true);
check('real Saturday 01:15: the line names the Friday night', satPlan ? timetableLine(satPlan.date, satPlan) : null, `按周五夜间计划时刻${credit}`);
/** @type {any} */
const satDay = planTrip({ lon: 2.3959, lat: 48.8483 }, { lon: 2.3470, lat: 48.8585, name: 'Soya' }, 600);
check('real Saturday 10:00: the line says Saturday', satDay ? [satDay.serviceDay, timetableLine(satDay.date, satDay)] : null, ['saturday', `按周六计划时刻${credit}`]);
check('real holiday: 14 July 2027 (a Wednesday) decodes on the Sunday files', buildDate('2027-07-14'), true);
/** @type {any} */
const holidayPlan = planTrip({ lon: 2.3959, lat: 48.8483 }, { lon: 2.3470, lat: 48.8585, name: 'Soya' }, 600);
check('real holiday 10:00: the line says 节假日（周日）', holidayPlan ? timetableLine(holidayPlan.date, holidayPlan) : null, `按节假日（周日）计划时刻${credit}`);

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
