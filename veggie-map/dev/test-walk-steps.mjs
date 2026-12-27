/**
 * Checks of js/walk-steps.js and js/voice-guide.js on made-up routes and on the real street file: run with
 * `node dev/test-walk-steps.mjs`.
 */
import { readFileSync } from 'node:fs';
import { buildWalkNet, walkRoute, walkRouteDetail } from '../js/walk-route.js';
import { walkSteps, classifyTurn, sayMeters, heading, turnAt, toLine } from '../js/walk-steps.js';
import { createVoiceGuide, createSpeaker, pickVoice, project } from '../js/voice-guide.js';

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

/** Metres per degree of latitude, as in the modules. @type {number} */
const M = (6371008.8 * Math.PI) / 180;
/** Latitude of the made-up routes. @type {number} */
const LAT0 = 48.86;
/** Longitude of the made-up routes. @type {number} */
const LON0 = 2.35;
/** Metres per degree of longitude at LAT0. @type {number} */
const KX = M * Math.cos((LAT0 * Math.PI) / 180);

/**
 * Turn local metres into [lon, lat] around the made-up origin.
 * @param {number} x East metres.
 * @param {number} y North metres.
 * @returns {[number, number]} [lon, lat].
 */
function at(x, y) {
  return [LON0 + x / KX, LAT0 + y / M];
}

/**
 * Build a made-up route from points in metres and the street of each leg.
 * @param {Array<[number, number]>} points Points as [east, north] metres.
 * @param {string[]} names The street of each leg (one fewer than points); "@" marks an access leg.
 * @returns {{coords: Array<[number, number]>, legs: Array<{name: string, access: boolean}>}} The route.
 */
function route(points, names) {
  return {
    coords: points.map(([x, y]) => at(x, y)),
    legs: names.map((name) => (name === '@' ? { name: '', access: true } : { name, access: false })),
  };
}

/**
 * Give the kinds and rounded metres of steps, for short comparisons.
 * @param {Array<{kind: string, meters: number}>} steps The steps.
 * @returns {string[]} For example ["depart 200", "left 150", "arrive 0"].
 */
function shape(steps) {
  return steps.map((step) => `${step.kind} ${Math.round(step.meters)}`);
}

/* the small helpers */
check('turn classes', [5, -5, 30, -30, 90, -90, 150, -150, 175, -178].map(classifyTurn),
  ['straight', 'straight', 'slight-left', 'slight-right', 'left', 'right', 'sharp-left', 'sharp-right', 'u-turn', 'u-turn']);
check('distances said as a guide would', [3, 44, 125, 999, 1000, 1449].map(sayMeters), ['10 米', '40 米', '130 米', '1.0 公里', '1.0 公里', '1.4 公里']);
check('compass headings', [heading(1, 0), heading(0, 1), heading(-1, 0), heading(0, -1), heading(1, 1), heading(-1, -1)], ['东', '北', '西', '南', '东北', '西南']);
check('a left turn is positive', Math.round(turnAt(toLine(route([[0, 0], [100, 0], [100, 100]], ['A', 'B'])), 100)), 90);

/* an L-turn: east on Rue A, then left (north) on Rue B */
/** @type {ReturnType<typeof walkSteps>} */
const lTurn = walkSteps(route([[0, 0], [120, 0], [200, 0], [200, 150]], ['Rue A', 'Rue A', 'Rue B']), { name: '素心' });
check('L-turn: depart, left, arrive', shape(lTurn), ['depart 200', 'left 150', 'arrive 0']);
check('L-turn: texts', lTurn.map((step) => step.text), ['沿 Rue A 向东走 200 米', '向左转，进入 Rue B，走 150 米', '到达 素心']);
check('L-turn: the turn is placed at the corner', Math.abs(lTurn[1].along - 200) < 1e-6 && Math.abs(lTurn[1].at[0] - at(200, 0)[0]) < 1e-6, true);
check('L-turn: a right turn the other way', shape(walkSteps(route([[0, 0], [200, 0], [200, -150]], ['Rue A', 'Rue B']))), ['depart 200', 'right 150', 'arrive 0']);
check('no destination name', walkSteps(route([[0, 0], [100, 0]], ['Rue A'])).pop()?.text, '到达 目的地');

/* a U-turn on the same street: the walk goes back the way it came */
/** @type {ReturnType<typeof walkSteps>} */
const uTurn = walkSteps(route([[0, 0], [100, 0], [100, 2], [20, 2]], ['Rue A', 'Rue A', 'Rue A']));
check('U-turn: depart, u-turn, arrive', shape(uTurn), ['depart 100', 'u-turn 82', 'arrive 0']);
check('U-turn: says it stays on the street', uTurn[1].cue, '向后转，继续沿 Rue A');

/* a zig-zag: an 8 m offset between two streets that go on in the same direction is no turn */
check('zig-zag to another street is "straight on"',
  shape(walkSteps(route([[0, 0], [200, 0], [200, 8], [400, 8]], ['Rue A', 'Passage X', 'Rue C']))), ['depart 200', 'straight 208', 'arrive 0']);
check('zig-zag on the same street is dropped',
  shape(walkSteps(route([[0, 0], [200, 0], [200, 8], [400, 8]], ['Rue A', 'Passage X', 'Rue A']))), ['depart 408', 'arrive 0']);
check('a short dog-leg to the left and left again is one U-turn',
  walkSteps(route([[0, 0], [200, 0], [200, 10], [50, 10]], ['Rue A', 'Passage X', 'Rue C']))[1].kind, 'u-turn');

/* merging: many edges of one street with mild kinks are one step; an unnamed straight piece joins its neighbour */
check('edges of the same street are merged',
  shape(walkSteps(route([[0, 0], [60, 3], [120, 0], [180, 6], [240, 2]], ['Rue A', 'Rue A', 'Rue A', 'Rue A']))), ['depart 241', 'arrive 0']);
check('a straight unnamed piece is no step', shape(walkSteps(route([[0, 0], [100, 0], [160, 2], [300, 2]], ['Rue A', '', 'Rue A']))), ['depart 300', 'arrive 0']);
check('a straight change of name is a "straight on" step',
  walkSteps(route([[0, 0], [100, 0], [300, 3]], ['Rue A', 'Rue B'])).map((step) => step.cue), ['沿 Rue A 向东', '直行，进入 Rue B', '到达 目的地']);
check('a sharp bend on the same street is a step', walkSteps(route([[0, 0], [100, 0], [100, 100]], ['Rue A', 'Rue A']))[1].cue, '向左转，继续沿 Rue A');

/* access walks: short ones fold into the street, and the arrival says the side */
/** @type {ReturnType<typeof walkSteps>} */
const withAccess = walkSteps(route([[0, -12], [0, 0], [200, 0], [200, 9]], ['@', 'Rue A', '@']), { name: '素心' });
check('short access walks fold into the street', shape(withAccess), ['depart 221', 'arrive 0']);
check('the departure heading is the street, not the access walk', withAccess[0].text, '沿 Rue A 向东走 220 米');
check('arrival on the left', withAccess[1].text, '到达 素心，在左侧');
check('arrival on the right', walkSteps(route([[0, 0], [200, 0], [200, -9]], ['Rue A', '@'])).pop()?.text, '到达 目的地，在右侧');
check('a long access walk stays a step', shape(walkSteps(route([[0, 0], [200, 0], [200, 90]], ['Rue A', '@']))), ['depart 200', 'left 90', 'arrive 0']);
check('a route of one point has no steps', walkSteps({ coords: [at(0, 0), at(0, 0)] }), []);
check('step lengths add up to the route', Math.round(lTurn.reduce((sum, step) => sum + step.meters, 0)), 350);

/* the voice guide on the L-turn, with a fake speaker */
/** @type {string[]} */
const heard = [];
/** @type {{speak: (text: string) => boolean, cancel: () => void, available: boolean}} */
const fake = { available: true, speak: (text) => heard.push(text) > 0, cancel: () => {} };
/** @type {{coords: Array<[number, number]>, legs: Array<{name: string, access: boolean}>}} */
const lRoute = route([[0, 0], [200, 0], [200, 150]], ['Rue A', 'Rue B']);
/** @type {number} */
let arrivals = 0;
/** @type {number} */
let offRoutes = 0;
/** @type {ReturnType<typeof createVoiceGuide>} */
const guide = createVoiceGuide(lRoute, walkSteps(lRoute, { name: '素心' }), { speaker: fake, onArrive: () => { arrivals += 1; }, onOffRoute: () => { offRoutes += 1; } });
/** @type {Array<{along: number, said: string[]}>} */
const log = [];
for (/** @type {number} */ let d = 0; d <= 350; d += 5) {
  /** @type {[number, number]} */
  const p = d <= 200 ? at(d, 3) : at(203, d - 200);
  /** @type {ReturnType<typeof guide.update>} */
  const state = guide.update({ lon: p[0], lat: p[1] });
  if (state.said.length) log.push({ along: d, said: state.said });
}
check('guide: what is said, in order', heard, ['沿 Rue A 向东走 200 米', '前方 50 米，向左转，进入 Rue B', '向左转，进入 Rue B', '沿 Rue B 走 140 米', '前方 50 米，到达 素心', '到达 素心']);
check('guide: the 50 m and 10 m cues come at the right places', log.map((entry) => entry.along), [0, 150, 190, 205, 300, 340]);
check('guide: arrival reported once', [arrivals, offRoutes, guide.state().arrived], [1, 0, true]);
check('guide: nothing more is said after arrival', guide.update({ lon: at(200, 150)[0], lat: at(200, 150)[1] }).said, []);

/* off the route: three fixes 60 m away in a row, not one stray fix, and not vague fixes */
/** @type {Array<{offset: number}>} */
const offInfo = [];
/** @type {string[]} */
const heard2 = [];
/** @type {ReturnType<typeof createVoiceGuide>} */
const guide2 = createVoiceGuide(lRoute, walkSteps(lRoute), { speaker: { available: true, speak: (text) => heard2.push(text) > 0, cancel: () => {} }, onOffRoute: (info) => offInfo.push(info) });
guide2.update({ lon: at(10, 0)[0], lat: at(10, 0)[1] });
guide2.update({ lon: at(30, 60)[0], lat: at(30, 60)[1] });
guide2.update({ lon: at(40, 0)[0], lat: at(40, 0)[1] });
check('off route: one stray fix is ignored', offInfo.length, 0);
guide2.update({ lon: at(50, 70)[0], lat: at(50, 70)[1], accuracy: 120 });
guide2.update({ lon: at(50, 70)[0], lat: at(50, 70)[1], accuracy: 120 });
guide2.update({ lon: at(50, 70)[0], lat: at(50, 70)[1], accuracy: 120 });
check('off route: vague fixes do not count', offInfo.length, 0);
guide2.update({ lon: at(50, 60)[0], lat: at(50, 60)[1] });
guide2.update({ lon: at(55, 62)[0], lat: at(55, 62)[1] });
check('off route: not after two fixes', offInfo.length, 0);
/** @type {ReturnType<typeof guide2.update>} */
const third = guide2.update({ lon: at(60, 64)[0], lat: at(60, 64)[1] });
check('off route: reported after the third fix', [offInfo.length, third.offRoute, Math.round(offInfo[0] ? offInfo[0].offset : 0)], [1, true, 64]);
guide2.update({ lon: at(65, 66)[0], lat: at(65, 66)[1] });
check('off route: reported once, said once', [offInfo.length, heard2.filter((text) => text === '已偏离路线').length], [1, 1]);
check('off route: back on the route clears it', guide2.update({ lon: at(80, 2)[0], lat: at(80, 2)[1] }).offRoute, false);
check('projection onto the route', (({ along, offset }) => [Math.round(along), Math.round(offset)])(project(toLine(lRoute), { x: 120, y: 7 })), [120, 7]);

/* speakers */
/** @type {ReturnType<typeof createSpeaker>} */
const silent = createSpeaker({ synth: null, Utterance: null });
check('no speech synthesis: a silent speaker', [silent.available, silent.speak('你好'), createSpeaker().available], [false, false, false]);
check('pick a Mandarin voice', pickVoice([{ lang: 'fr-FR' }, { lang: 'zh-TW' }, { lang: 'zh_CN', name: 'Tingting' }])?.name, 'Tingting');
check('else any Chinese voice', pickVoice([{ lang: 'en-US' }, { lang: 'zh-HK' }])?.lang, 'zh-HK');
check('else French, then English', [pickVoice([{ lang: 'en-GB' }, { lang: 'fr-FR' }])?.lang, pickVoice([{ lang: 'de-DE' }, { lang: 'en-GB' }])?.lang, pickVoice([{ lang: 'de-DE' }])], ['fr-FR', 'en-GB', null]);
/** @type {Array<{text: string, lang: string}>} */
const queued = [];
/**
 * A stand-in for SpeechSynthesisUtterance.
 * @param {string} text The sentence.
 * @returns {void}
 */
function FakeUtterance(text) {
  this.text = text;
  this.lang = '';
  this.voice = null;
}
/** @type {ReturnType<typeof createSpeaker>} */
const browserLike = createSpeaker({ synth: { speak: (u) => queued.push(u), cancel: () => {}, getVoices: () => [{ lang: 'fr-FR' }] }, Utterance: FakeUtterance });
browserLike.speak('向左转');
check('a French voice reads the Chinese text when there is no Chinese voice', queued.map((u) => [u.text, u.lang]), [['向左转', 'fr-FR']]);

/* the real street file */
/** @type {{features: Array<{properties: {nm: string}, geometry: {type: string, coordinates: unknown}}>}} */
const roads = JSON.parse(readFileSync(new URL('../data/map/roads.json', import.meta.url), 'utf8'));
check('the Paris street file builds', buildWalkNet(roads), true);
/** @type {{venues: Array<{id: string, name: string, lon: number, lat: number}>}} */
const venues = JSON.parse(readFileSync(new URL('../data/osm-venues.json', import.meta.url), 'utf8'));
/** @type {{id: string, name: string, lon: number, lat: number} | undefined} */
const soya = venues.venues.find((venue) => venue.id === 'n4055970029');
/** @type {{lon: number, lat: number}} */
const oberkampf = { lon: 2.3725, lat: 48.8655 };
check('the test venue is in the venue file', soya ? soya.name : null, 'Soya');
/** @type {ReturnType<typeof walkRouteDetail>} */
const detail = soya ? walkRouteDetail(oberkampf, soya) : null;
/** @type {ReturnType<typeof walkRoute>} */
const plain = soya ? walkRoute(oberkampf, soya) : null;
check('detail: same line and length as walkRoute()', detail && plain ? [JSON.stringify(detail.coords) === JSON.stringify(plain.coords), detail.meters === plain.meters] : null, [true, true]);
check('detail: one leg per pair of points, access walks at both ends', detail ? [detail.legs.length === detail.coords.length - 1, detail.legs[0].access, detail.legs[detail.legs.length - 1].access] : null, [true, true, true]);
check('detail: most legs have a street name', detail ? detail.legs.filter((leg) => leg.name).length / detail.legs.length > 0.6 : false, true);
/** @type {ReturnType<typeof walkSteps>} */
const real = detail && soya ? walkSteps(detail, { name: soya.name }) : [];
check('real route: starts and arrives', real.length >= 3 ? [real[0].kind, real[real.length - 1].text.startsWith('到达 Soya')] : null, ['depart', true]);
check('real route: steps add up to the walk', detail ? Math.abs(real.reduce((sum, step) => sum + step.meters, 0) - detail.meters) < 1 : false, true);
check('real route: steps in order along the route', real.every((step, i) => i === 0 || step.along > real[i - 1].along), true);
check('real route: no step shorter than a zig-zag, every turn named here', real.slice(0, -1).every((step) => step.meters >= 15) && real.slice(1, -1).every((step) => step.street), true);
console.log(`  example, Oberkampf (2.3725, 48.8655) to ${soya ? soya.name : '?'}, ${detail ? Math.round(detail.meters) : '?'} m:`);
for (const step of real) console.log(`    ${step.text}`);
/* the guide follows the real route from end to end without leaving it */
/** @type {string[]} */
const spoken = [];
/** @type {number} */
let realOff = 0;
/** @type {ReturnType<typeof createVoiceGuide>} */
const realGuide = createVoiceGuide(detail || { coords: [] }, real, { speaker: { available: true, speak: (text) => spoken.push(text) > 0, cancel: () => {} }, onOffRoute: () => { realOff += 1; } });
for (const point of detail ? detail.coords : []) realGuide.update({ lon: point[0], lat: point[1] });
check('real route: the guide arrives, never off route, and says every turn', [realGuide.state().arrived, realOff, real.slice(1).every((step) => spoken.includes(step.cue))], [true, 0, true]);

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
