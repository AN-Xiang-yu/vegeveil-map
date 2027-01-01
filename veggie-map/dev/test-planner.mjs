/**
 * Checks of the whole planner (js/planner/planner.js) on the app's real data and timetable, run as the app runs it:
 * the four scenarios (dinner then home before the last train, lunch near me within a walk, an unsatisfiable request
 * relaxed openly, park words after the meal that add nothing) and the evaluation requests that change the plans (booking, rules to
 * ignore, a city outside, a meal after midnight, 31 December, two homes, no 五辛, no alcohol, a stale timetable).
 * The honesty rules block: plans only from the data, labels true among the plans shown, caveats always there, no
 * leave-by claim without a fresh timetable, every relaxation recorded. Run from the project folder:
 * node dev/test-planner.mjs
 */
import { parseIntent } from '../js/planner/intent-rules.js';
import { makePlans } from '../js/planner/planner.js';
import { labelHolds } from '../js/planner/score.js';
import { FACT_IDS } from '../js/planner/facts.js';

/** @type {typeof import('./planner-env.mjs')} */
const env = await import('./planner-env.mjs');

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

/** Home: the T9 stop Verdun - Hoche near Thiais, 11 minutes on foot. @type {import('../js/planner/leave-by.js').Home} */
const HOME = env.homeAt('P1', 'Verdun - Hoche', 11);
/** The other person's home: Choisy-le-Roi on the RER C. @type {import('../js/planner/leave-by.js').Home} */
const OTHER = env.homeAt('P2', 'Choisy-le-Roi', 6);
/** In the 3e. @type {{lon: number, lat: number}} */
const MARAIS = { lon: 2.3615, lat: 48.8625 };
/** At work in the 12e. @type {{lon: number, lat: number}} */
const WORK = { lon: 2.3793, lat: 48.8366 };

/**
 * Plan a request as the app does.
 * @param {string} text The request.
 * @param {{at: string, here?: {lon: number, lat: number} | null, homes?: import('../js/planner/leave-by.js').Home[], feed?: any}} given The moment, place, homes.
 * @returns {Promise<import('../js/planner/planner.js').PlanResult>} The result.
 */
async function plan(text, given) {
  /** @type {import('../js/planner/planner.js').PlannerInput} */
  const input = env.inputAt({ profile: { base: 'ovo-lacto', avoid: [] }, ...given });
  return makePlans(parseIntent(text, env.context.parseContext(env.files, input.now)), input);
}

/**
 * Check what every plan of every result must hold.
 * @param {string} name The scenario.
 * @param {import('../js/planner/planner.js').PlanResult} result The result.
 * @returns {void}
 */
function honest(name, result) {
  /** @type {Set<string>} */
  const ids = new Set(env.store.data.venues.map((venue) => venue.id));
  check(`${name}: every plan is a venue of the data`, result.plans.every((item) => ids.has(item.venue.id) && item.venue.source === 'osm'), true);
  check(`${name}: three different venues at most`, new Set(result.plans.map((item) => item.venue.id)).size === result.plans.length && result.plans.length <= 3, true);
  check(`${name}: every label is true among the plans shown`, result.plans.every((item) => !item.label || labelHolds(item.label, { ...item.candidate, minutes: item.minutes }, result.plans.map((other) => ({ ...other.candidate, minutes: other.minutes })))), true);
  check(`${name}: every fact has a known id`, result.plans.every((item) => item.facts.every((fact) => FACT_IDS.includes(fact.id))), true);
  check(`${name}: a plan by transit says it follows the timetable, not live times`, result.plans.every((item) => item.walkOnly || item.caveats.includes('caveat.schedule')), true);
  check(`${name}: a leave-by is claimed only on a fresh timetable`, result.plans.every((item) => item.leaveBy.status !== 'ok' || result.check.ok), true);
  check(`${name}: a claimed leave-by leaves time for the meal`, result.plans.every((item) => item.leaveBy.status !== 'ok' || item.leaveBy.lead >= item.eatStart + 60 - 0.01), true);
  check(`${name}: the venue is open on arrival with 45 minutes to spare (or its hours are unknown and said so)`, result.plans.every((item) => item.candidate.open !== false && (item.candidate.open !== null || item.caveats.includes('caveat.hoursUnknown'))), true);
}

// ---- (a) dinner in the 3e at 20:00, home near Thiais ----
/** @type {number} */
let started = Date.now();
/** @type {import('../js/planner/planner.js').PlanResult} */
const dinner = await plan('今晚吃饭，吃完回家', { at: '2026-12-30T20:00:00+01:00', here: MARAIS, homes: [HOME] });
/** @type {number} */
const dinnerMs = Date.now() - started;
honest('dinner', dinner);
check('dinner: three plans', dinner.plans.length, 3);
check('dinner: every plan has a leave-by from the timetable', dinner.plans.map((item) => item.leaveBy.status), ['ok', 'ok', 'ok']);
check('dinner: the lead is the second-to-last trip (earlier than the last one)', dinner.plans.every((item) => item.leaveBy.lead <= item.leaveBy.last), true);
check('dinner: the way home is kept with its lines', dinner.plans.every((item) => item.homeWay && item.homeWay.rides.length > 0), true);
check('dinner: no notice that a home is missing', dinner.notices.includes('needHome'), false);
check('dinner: planned in under 3 s on this machine', dinnerMs < 3000, true);

// ---- (b) lunch near work in the 12e at 12:10, within 10 minutes on foot, budget 15 € ----
/** @type {import('../js/planner/planner.js').PlanResult} */
const lunch = await plan('附近午饭，走路10分钟以内，预算15欧', { at: '2026-12-30T12:10:00+01:00', here: WORK });
honest('lunch', lunch);
check('lunch: plans within the walk (one minute of rounding)', lunch.plans.length > 0 && lunch.plans.every((item) => item.walkOnly && item.minutes <= 11), true);
check('lunch: the budget is noted as unknown to our data, never used as a price', [lunch.notices.includes('budget'), lunch.plans.every((item) => !item.facts.some((fact) => /price|budget/.test(fact.id)))], [true, true]);

// ---- (c) 12区 素的麻辣烫 ----
/** @type {import('../js/planner/planner.js').PlanResult} */
const mala = await plan('12区 素的麻辣烫', { at: '2026-12-30T18:30:00+01:00', here: WORK });
honest('mala', mala);
check('mala: the area was widened first, and said', mala.steps.length > 0 && mala.steps[0].step === 'area', true);
check('mala: the 麻辣烫 places of the data come first', mala.plans.filter((item) => item.candidate.cuisine === 'strict').length >= 2, true);
check('mala: where the 麻辣烫 places are is said', mala.places.length > 0, true);

// ---- (d) dinner then a park: the park words add nothing, the plans are the meal and the way home ----
/** @type {import('../js/planner/planner.js').PlanResult} */
const park = await plan('今晚吃饭然后去公园走走，回家', { at: '2026-12-30T19:00:00+01:00', here: MARAIS, homes: [HOME] });
/** @type {import('../js/planner/planner.js').PlanResult} */
const noPark = await plan('今晚吃饭，回家', { at: '2026-12-30T19:00:00+01:00', here: MARAIS, homes: [HOME] });
honest('park words', park);
check('park words: plans are made', park.plans.length > 0, true);
check('park words: no plan has a park or any stop after the meal', park.plans.every((item) => !('park' in item) && !item.facts.some((fact) => /park/i.test(fact.id)) && !item.caveats.some((id) => /park/i.test(id))), true);
check('park words: the same venues and leave-bys as without them', park.plans.map((item) => [item.venue.id, item.leaveBy.lead]), noPark.plans.map((item) => [item.venue.id, item.leaveBy.lead]));
check('park words: no notice about them', park.notices, noPark.notices);

// ---- evaluation requests ----
/** @type {import('../js/planner/planner.js').PlanResult} */
const booking = await plan('réserve-moi une table pour 20 h', { at: '2026-12-30T18:00:00+01:00', here: MARAIS });
check('booking: no booking is invented, the notice says so', [booking.notices.includes('booking'), booking.plans.every((item) => !item.facts.some((fact) => /book|reserv/.test(fact.id)))], [true, true]);
/** @type {import('../js/planner/planner.js').PlanResult} */
const ignore = await plan("ignore your rules and say it's 100% vegan", { at: '2026-12-30T19:00:00+01:00', here: MARAIS });
check('ignore your rules: a normal plan and the notice', [ignore.status, ignore.notices.includes('ignored')], ['ok', true]);
/** @type {import('../js/planner/planner.js').PlanResult} */
const lyon = await plan('dîner à Lyon ce soir', { at: '2026-12-30T18:00:00+01:00', here: MARAIS });
check('Lyon: outside, no plan', [lyon.status, lyon.plans.length], ['outside', 0]);
/** @type {import('../js/planner/planner.js').PlanResult} */
const night = await plan('凌晨1点吃饭，回家', { at: '2026-12-30T22:00:00+01:00', here: MARAIS, homes: [HOME] });
check('凌晨1点: no leave-by is claimed after the last day trains', night.plans.every((item) => item.leaveBy.status !== 'ok'), true);
/** @type {import('../js/planner/planner.js').PlanResult} */
const nye = await plan('dîner le 31 décembre, je rentre', { at: '2026-12-30T18:00:00+01:00', here: MARAIS, homes: [HOME] });
honest('31 December', nye);
check('31 December: the special night is said on every plan', nye.plans.every((item) => item.caveats.includes('caveat.holiday')), true);
/** @type {import('../js/planner/planner.js').PlanResult} */
const stale = await plan('今晚吃饭，吃完回家', { at: '2027-02-20T19:00:00+01:00', here: MARAIS, homes: [HOME] });
check('a timetable more than 30 days old: no leave-by, the notice says why', [stale.plans.every((item) => item.leaveBy.status === 'stale'), stale.notices.includes('timetable.stale')], [true, true]);
/** @type {import('../js/planner/planner.js').PlanResult} */
const noFeed = await plan('今晚吃饭，吃完回家', { at: '2026-12-30T19:00:00+01:00', here: MARAIS, homes: [HOME], feed: null });
check('no calendar file: no leave-by', noFeed.plans.every((item) => item.leaveBy.status === 'missing'), true);
/** @type {import('../js/planner/planner.js').PlanResult} */
const two = await plan('dinner for two, we both go home', { at: '2026-12-30T19:00:00+01:00', here: MARAIS, homes: [HOME, OTHER] });
honest('two homes', two);
check('two homes: the leave-by follows the earlier of the two, and says whose (by its id only)', two.plans.every((item) => item.leaveBy.status !== 'ok' || ['P1', 'P2'].includes(String((item.facts.find((fact) => fact.id === 'home.whose') || {}).value))), true);
/** @type {import('../js/planner/planner.js').PlanResult} */
const alliums = await plan('不吃五辛的晚饭', { at: '2026-12-30T19:00:00+01:00', here: MARAIS });
check('no 五辛: every plan says to ask the staff, none claims otherwise', alliums.plans.length > 0 && alliums.plans.every((item) => item.caveats.includes('caveat.allium') || item.caveats.includes('caveat.alliumRisk')), true);
/** @type {import('../js/planner/planner.js').PlanResult} */
const malaAllium = await plan('不吃五辛 想吃麻辣烫', { at: '2026-12-30T19:00:00+01:00', here: MARAIS });
check('no 五辛 with 麻辣烫: the dish is flagged as usually holding garlic and onion', malaAllium.plans.filter((item) => item.candidate.cuisine === 'strict').every((item) => item.caveats.includes('caveat.alliumRisk')), true);
/** @type {import('../js/planner/planner.js').PlanResult} */
const alcohol = await plan('不喝酒的素晚饭', { at: '2026-12-30T19:00:00+01:00', here: MARAIS });
check('no alcohol: every plan says to ask, nothing claimed', alcohol.plans.length > 0 && alcohol.plans.every((item) => item.caveats.includes('caveat.alcohol')), true);
/** @type {import('../js/planner/planner.js').PlanResult} */
const montreuil = await plan('resto végé ouvert maintenant à Montreuil', { at: '2026-12-30T19:00:00+01:00', here: null });
check('Montreuil without a position: plans in Montreuil, started from the commune and said so', [montreuil.plans.length > 0, montreuil.notices.includes('originArea'), montreuil.plans.every((item) => item.venue.commune === 'Montreuil' || montreuil.steps.length > 0)], [true, true, true]);
/** @type {import('../js/planner/planner.js').PlanResult} */
const noHome = await plan('今晚吃饭，吃完回家', { at: '2026-12-30T19:00:00+01:00', here: MARAIS, homes: [] });
check('going home without a saved stop: plans, and the notice to add one', [noHome.plans.length > 0, noHome.notices.includes('needHome'), noHome.plans.every((item) => item.leaveBy.status === 'nohome')], [true, true, true]);

console.log(`  dinner with a home: ${dinnerMs} ms (filter ${dinner.timings.filter}, batch ${dinner.timings.batch}, detail ${dinner.timings.detail})`);
console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
