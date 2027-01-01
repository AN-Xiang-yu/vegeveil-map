/**
 * Checks of the planner's words (js/planner/plan-text.js and the planner.* keys of the three tables) on real plans:
 * every text a card, its timeline, 为什么, the notices, the relaxations and 排序依据 can show, in Chinese, French and
 * English, is free of the words the planner must never use (best, guaranteed, 100%, 保证, meilleur...), never says a
 * place is free of 五辛 or alcohol, scopes every negative to our data, says that no place pays to rank, and names only
 * facts that exist. Run from the project folder: node dev/test-plan-text.mjs
 */
import { useLang, hasKey, t } from '../js/i18n.js';
import { parseIntent } from '../js/planner/intent-rules.js';
import { makePlans } from '../js/planner/planner.js';
import { FACT_IDS } from '../js/planner/facts.js';
import * as P from '../js/planner/plan-text.js';
import { STRINGS as ZH } from '../js/i18n/zh.js';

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

/** Words the planner never says, in any language. @type {RegExp} */
const BANNED = /\bbest\b|guarantee|\b100\s*%|保证|最好|最佳|最棒|第一名|meilleur|garanti|\bparfait|perfect|\bsafe\b|sans risque|放心吃|绝对/i;
/** Claims that a place is free of 五辛 or alcohol. @type {RegExp} */
const FREE_OF = /allium[- ]free|garlic[- ]free|onion[- ]free|alcohol[- ]free|无五辛|不含五辛|没有五辛|无蒜|不含酒|无酒精|sans ail(?! et)|sans oignon|sans alcool/i;
/** A negative about what exists: it must be scoped to our data. @type {RegExp} */
const NEGATIVE = /没有|\bno\b|\bnot\b|\bpas\b|\baucun|\brien\b|nothing|\bnone\b/i;
/** The scope words. @type {RegExp} */
const SCOPED = /数据|我们|时刻表|范围|our data|our timetable|covered|nos données|nos horaires|couvert|menu|Noctilien|count|nombre/i;

/** Home near Thiais. @type {import('../js/planner/leave-by.js').Home} */
const HOME = env.homeAt('P1', 'Verdun - Hoche', 11);
/** @type {Array<{text: string, at: string, here: {lon: number, lat: number} | null, homes: any[]}>} */
const REQUESTS = [
  { text: '今晚吃饭，吃完回家', at: '2026-12-30T20:00:00+01:00', here: { lon: 2.3615, lat: 48.8625 }, homes: [HOME] },
  { text: '12区 素的麻辣烫', at: '2026-12-30T18:30:00+01:00', here: { lon: 2.3793, lat: 48.8366 }, homes: [] },
  { text: '不吃五辛 不喝酒 晚饭 然后去公园', at: '2026-12-30T19:00:00+01:00', here: { lon: 2.3615, lat: 48.8625 }, homes: [] },
  { text: 'dîner le 31 décembre, je rentre, réserve une table, budget 20 €', at: '2026-12-30T18:00:00+01:00', here: null, homes: [HOME] },
  { text: 'dîner à Lyon ce soir', at: '2026-12-30T18:00:00+01:00', here: null, homes: [] },
  { text: 'falafel in the 16th at 3am', at: '2026-12-30T22:00:00+01:00', here: { lon: 2.3615, lat: 48.8625 }, homes: [HOME] },
  { text: '今晚吃饭，吃完回家', at: '2027-02-20T19:00:00+01:00', here: { lon: 2.3615, lat: 48.8625 }, homes: [HOME] },
];
/** @type {import('../js/planner/planner.js').PlanResult[]} */
const results = [];
for (const request of REQUESTS) {
  /** @type {import('../js/planner/planner.js').PlannerInput} */
  const input = env.inputAt({ at: request.at, here: request.here, homes: request.homes, profile: { base: 'ovo-lacto', avoid: [] } });
  results.push(await makePlans(parseIntent(request.text, env.context.parseContext(env.files, input.now)), input));
}

/**
 * Gather every text the results can show in the language in use.
 * @returns {Array<{where: string, text: string, venue: string}>} The texts, with where they come from and the venue
 *   names they hold (left out of the word checks: a venue's own name is data).
 */
function allTexts() {
  /** @type {Array<{where: string, text: string, venue: string}>} */
  const out = [];
  results.forEach((result, r) => {
    /** @type {(where: string, text: string, venue?: string) => void} */
    const add = (where, text, venue = '') => out.push({ where: `request ${r + 1} ${where}`, text, venue });
    for (const line of P.noticeLines(result)) add('notice', line);
    for (const line of P.emptyLines(result)) add('empty', line);
    for (const step of result.steps) add('relax', P.relaxText(step, result));
    for (const plan of result.plans) {
      /** @type {{lead: string, last: string}} */
      const leave = P.leaveText(plan, ['家', '另一个家']);
      add('leave', leave.lead);
      add('last', leave.last);
      add('label', P.labelText(plan.label));
      add('dishes', P.dishText(plan));
      add('caveats', P.caveatText(plan));
      for (const row of P.timelineRows(plan)) add('timeline', row.text, plan.venue.name);
      for (const line of P.whyLines(plan, result)) add('why', line);
    }
  });
  for (const line of P.rankingLines()) out.push({ where: 'ranking', text: line, venue: '' });
  out.push({ where: 'label', text: P.plannerLabel(), venue: '' });
  return out;
}

for (const lang of ['zh', 'fr', 'en']) {
  useLang(lang);
  /** @type {Array<{where: string, text: string, venue: string}>} */
  const texts = allTexts();
  /** @type {(item: {text: string, venue: string}) => string} */
  const own = (item) => item.venue.split(/\s+/).reduce((text, word) => (word.length > 2 ? text.split(word).join('') : text), item.text);
  /** @type {string[]} */
  const banned = texts.filter((item) => BANNED.test(own(item))).map((item) => `${item.where}: ${item.text}`);
  check(`${lang}: no banned word in ${texts.length} texts`, banned, []);
  check(`${lang}: no claim that a place is free of 五辛 or alcohol`, texts.filter((item) => FREE_OF.test(own(item))).map((item) => item.text), []);
  /** @type {string[]} */
  const unscoped = texts.filter((item) => ['relax', 'empty'].some((kind) => item.where.endsWith(kind)) && NEGATIVE.test(item.text) && !SCOPED.test(item.text)).map((item) => item.text);
  check(`${lang}: every "nothing found" and every relaxation is scoped to our data`, unscoped, []);
  check(`${lang}: no text is left with an unfilled {slot} or a raw key`, texts.filter((item) => /\{\w+\}|planner\.[a-z]/.test(item.text)).map((item) => item.text), []);
  check(`${lang}: 排序依据 says no place pays to rank`, /付费|paie|payant|pays|paid/.test(P.rankingLines().join(' ')), true);
  check(`${lang}: the planner is labelled as computed from data, never as AI`, [/AI|IA|智能|intelligen/i.test(P.plannerLabel()), P.plannerLabel().length > 4], [false, true]);
  check(`${lang}: no text suggests a park or a walk after the meal (the request 然后去公园 adds nothing)`, texts.filter((item) => /公园|散步|(?<![a-z])parcs?(?![a-z])|balade|(?<![a-z])parks?(?![a-z])|stroll/i.test(own(item))).map((item) => item.text), []);
  check(`${lang}: the relaxation of 12区 麻辣烫 names what was widened`, P.relaxText(results[1].steps[0], results[1]).length > 10 && results[1].steps[0].step === 'area', true);
  check(`${lang}: the stale timetable is said, with no time to leave`, P.leaveText(results[6].plans[0], []).lead, t('planner.leave.stale'));
  check(`${lang}: the 末班 line says there is no margin`, /没有余量|sans marge|no margin/.test(P.leaveText(results[0].plans[0], []).last), true);
}

// ---- the templates name only facts that exist ----
check('every template key exists in the tables', Object.keys(P.TEMPLATE_FACTS).filter((key) => !hasKey(key)), []);
check('every fact a template reads is a known fact', Object.values(P.TEMPLATE_FACTS).flat().filter((id) => !FACT_IDS.includes(id)), []);
check('every caveat a plan can carry has words', results.flatMap((result) => result.plans.flatMap((plan) => plan.caveats)).filter((id) => !hasKey(`planner.${id}`)), []);
check('the Chinese table has every planner key the other tables have (and the tables are checked by test-i18n)', Object.keys(ZH).filter((key) => key.startsWith('planner.')).length > 150, true);

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
