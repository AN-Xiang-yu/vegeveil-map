/**
 * The words of the planner's results, in the interface language, written from a plan's facts only (js/planner/facts.js):
 * the leave-by line and its "no margin" line, the dish count chip, the merged caveat line, the timeline, the 为什么
 * sources and dates, each relaxation, the notices, and the 排序依据 explanation. Negative claims always say "in our
 * data"; nothing claims "best", "guaranteed", "100%", a venue free of 五辛 or alcohol, live transit, prices or park
 * hours (dev/test-plan-text.mjs checks every text in the three languages). Venue names are inserted as they are in
 * the data, never translated. Pure apart from the i18n tables.
 */
import { t, tn, formatClock, formatMinutes, formatNumber, listJoin, ordinal, currentLang } from '../i18n.js';
import { lineBadge } from '../nav.js';
import { CUISINES } from './intent-rules.js';

/**
 * @typedef {import('./planner.js').Plan} Plan
 * @typedef {import('./planner.js').PlanResult} PlanResult
 * @typedef {import('./relax.js').Relaxation} Relaxation
 * @typedef {import('./intent-rules.js').Intent} Intent
 * @typedef {{kind: 'leave' | 'walk' | 'ride' | 'arrive' | 'eat' | 'park' | 'home', text: string, time?: string,
 *   badge?: import('../nav.js').Badge}} TimelineRow One row of a plan's timeline.
 */

/**
 * The template keys each text function uses and the fact ids it reads, for the check that no template names a fact
 * that does not exist.
 * @type {Record<string, string[]>}
 */
export const TEMPLATE_FACTS = {
  'planner.leave.lead': ['home.lead'],
  'planner.leave.last': ['home.last'],
  'planner.leave.whose': ['home.whose'],
  'planner.dishes': ['venue.dishes'],
  'planner.dishesVegan': ['venue.dishes'],
  'planner.tl.leave': ['trip.depart'],
  'planner.tl.arrive': ['trip.arrive'],
  'planner.tl.eat': ['meal.minutes'],
  'planner.tl.park': ['park.name', 'park.walk'],
  'planner.tl.home': ['home.lead', 'home.line', 'home.arrive'],
  'planner.why.venue': ['venue.name'],
  'planner.why.menu': ['venue.dishes'],
  'planner.why.timetable': ['timetable.published', 'timetable.calendar'],
};

/**
 * Write a time of a plan on the 24-hour clock; a time past midnight wraps round. Leaving times round down, so a
 * leave-by is never later than the timetable's.
 * @param {number} minutes Minutes after the query date's midnight.
 * @param {'down' | 'up' | 'near'} [round] How to round the seconds away.
 * @returns {string} For example "00:20".
 */
export function clockText(minutes, round = 'near') {
  /** @type {number} */
  const whole = round === 'down' ? Math.floor(minutes) : round === 'up' ? Math.ceil(minutes) : Math.round(minutes);
  return formatClock(((whole % 1440) + 1440) % 1440);
}

/**
 * Give the fact of a plan by id.
 * @param {Plan} plan The plan.
 * @param {string} id The fact id.
 * @returns {import('./facts.js').Fact | undefined} The fact.
 */
export function factOf(plan, id) {
  return plan.facts.find((item) => item.id === id);
}

/**
 * Name a plan's label: 最近, 信息最全 or 最对口味.
 * @param {Plan['label']} label The label.
 * @returns {string} The words ('' for a plan without a label).
 */
export function labelText(label) {
  return label ? t(`planner.tab.${label}`) : '';
}

/**
 * Write the leave-by line a card leads with when the request goes home, or why there is no such time.
 * @param {Plan} plan The plan.
 * @param {string[]} [homeNames] The names of the homes, in order (for whose leave-by it is).
 * @returns {{lead: string, last: string}} The leading line and the line under it ('' when none).
 */
export function leaveText(plan, homeNames = []) {
  /** @type {import('./leave-by.js').LeaveBy} */
  const leave = plan.leaveBy;
  if (leave.status === 'ok') {
    /** @type {import('./facts.js').Fact | undefined} */
    const lead = factOf(plan, 'home.lead');
    /** @type {import('./facts.js').Fact | undefined} */
    const last = factOf(plan, 'home.last');
    /** @type {import('./facts.js').Fact | undefined} */
    const whose = factOf(plan, 'home.whose');
    /** @type {string} */
    const who = whose && homeNames.length > 1 ? t('planner.leave.whose', { name: homeNames[leave.whose] || String(whose.value) }) : '';
    return {
      lead: t('planner.leave.lead', { time: clockText(lead ? lead.value : leave.lead, 'down') }),
      last: [t('planner.leave.last', { time: clockText(last ? last.value : leave.last, 'down') }), who].filter(Boolean).join(t('planner.sep')),
    };
  }
  if (leave.status === 'nohome') return { lead: '', last: '' };
  return { lead: t(`planner.leave.${leave.status}`), last: '' };
}

/**
 * Write the dish count chip: the dishes the menu labels for the diet, or that the count is unknown.
 * @param {Plan} plan The plan.
 * @returns {string} For example "菜单标素 6 道" or "菜数未知".
 */
export function dishText(plan) {
  /** @type {import('./facts.js').Fact | undefined} */
  const dishes = factOf(plan, 'venue.dishes');
  if (!dishes) return t('planner.dishesUnknown');
  if (Number(dishes.value) <= 0) return t('planner.dishesNone');
  return tn(plan.candidate.count && plan.candidate.count.vegan ? 'planner.dishesVegan' : 'planner.dishes', Number(dishes.value));
}

/**
 * Write the merged caveat line, in the plan's order (schedule only, special night, 五辛, alcohol, hours, park...).
 * @param {Plan} plan The plan.
 * @returns {string} The caveats joined; '' when there are none.
 */
export function caveatText(plan) {
  return plan.caveats.map((id) => t(`planner.${id}`)).join(t('planner.sep'));
}

/**
 * Name a place code of a plan ("75:3" or "93:Montreuil") the way every screen names places.
 * @param {string} code The code.
 * @returns {string} For example "巴黎 3 区" or "Montreuil（93）".
 */
export function placeText(code) {
  /** @type {string[]} */
  const [dep, rest] = code.split(':');
  if (dep === '75') return Number(rest) ? t('place.parisArr', { arr: ordinal(Number(rest)) }) : t('place.paris');
  return rest ? t('place.commune', { commune: rest, dep }) : t('place.dep', { dep });
}

/**
 * Name the area of a request, as a phrase that fits the relaxation sentence.
 * @param {Intent} intent The intent.
 * @returns {string} For example "12区", "dans le 12e", "near Gare de Lyon".
 */
export function areaText(intent) {
  /** @type {import('./intent-rules.js').Area} */
  const area = intent.area;
  if (area.kind === 'arr') return t('planner.area.arr', { arr: ordinal(area.arr), n: area.arr });
  if (area.kind === 'commune') return t('planner.area.commune', { name: area.name });
  if (area.kind === 'station' || area.kind === 'park') return t('planner.area.near', { name: area.name });
  if (intent.walkMinutes) return t('planner.area.walk', { minutes: formatNumber(intent.walkMinutes) });
  return t('planner.area.here');
}

/**
 * Name a cuisine of the parser in the interface language.
 * @param {string} key The cuisine key.
 * @returns {string} For example "麻辣烫", "mala tang", "falafel".
 */
export function cuisineText(key) {
  return key && CUISINES[key] ? t(`planner.cuisine.${key}`) : '';
}

/**
 * Write one relaxation step as a sentence that says what our data lacks and what was widened.
 * @param {Relaxation} step The step.
 * @param {PlanResult} result The result (for the request and the places reached).
 * @returns {string} For example "数据中12区没有标为麻辣烫的店，已扩大到巴黎 3 区、巴黎 13 区".
 */
export function relaxText(step, result) {
  /** @type {string} */
  const cuisine = cuisineText(result.intent.cuisine);
  if (step.step === 'area') {
    /** @type {string} */
    const what = cuisine ? t('planner.what.cuisine', { cuisine }) : t('planner.what.any');
    /** @type {string} */
    const places = result.places.length ? listJoin(result.places.map(placeText)) : t('planner.relax.wider');
    return t('planner.relax.area', { area: areaText(result.intent), what, places });
  }
  if (step.step === 'cuisine') return t(step.to.cuisineLevel >= 2 ? 'planner.relax.cuisineAny' : 'planner.relax.cuisine', { cuisine });
  if (step.step === 'diet') return t('planner.relax.diet');
  return t('planner.relax.hours');
}

/**
 * Write the timeline of a plan: leave, walk, lines, arrive, eat, a park, the way home.
 * @param {Plan} plan The plan.
 * @returns {TimelineRow[]} The rows in order.
 */
export function timelineRows(plan) {
  /** @type {TimelineRow[]} */
  const rows = [{ kind: 'leave', time: clockText(plan.depart, 'down'), text: t('planner.tl.leave', { time: clockText(plan.depart, 'down') }) }];
  if (plan.walkOnly || !plan.journey) {
    rows.push({ kind: 'walk', text: t('planner.tl.walk', { minutes: formatMinutes(plan.minutes) }) });
  } else {
    for (const leg of plan.journey.legs) {
      if (leg.kind === 'walk') {
        if (leg.minutes >= 1) rows.push({ kind: 'walk', text: t('planner.tl.walk', { minutes: formatMinutes(leg.minutes) }) });
        continue;
      }
      rows.push({ kind: 'ride', badge: lineBadge(leg.route), time: clockText(leg.board.time, 'down'), text: t('planner.tl.ride', { from: leg.board.name, to: leg.alight.name }) });
    }
  }
  rows.push({ kind: 'arrive', time: clockText(plan.arrive, 'up'), text: t('planner.tl.arrive', { time: clockText(plan.arrive, 'up') }) });
  rows.push({ kind: 'eat', text: t('planner.tl.eat', { minutes: formatMinutes(Number((factOf(plan, 'meal.minutes') || { value: 60 }).value)) }) });
  if (plan.park) rows.push({ kind: 'park', text: t('planner.tl.park', { minutes: formatMinutes(plan.park.walk), name: plan.park.name }) });
  if (plan.leaveBy.status === 'ok' && plan.homeWay) {
    /** @type {string} */
    const lines = listJoin(plan.homeWay.rides.map((ride) => lineBadge(ride.route).text));
    rows.push({ kind: 'home', time: clockText(plan.leaveBy.lead, 'down'), text: t('planner.tl.home', { time: clockText(plan.leaveBy.lead, 'down'), lines, arrive: clockText(plan.homeWay.arrive, 'up') }) });
  }
  return rows;
}

/**
 * Write the 为什么 lines of a plan: where each value comes from and how old it is, and what the plan cannot know.
 * @param {Plan} plan The plan.
 * @param {PlanResult} result The result.
 * @returns {string[]} The lines.
 */
export function whyLines(plan, result) {
  /** @type {string[]} */
  const lines = [];
  /** @type {import('./facts.js').Fact | undefined} */
  const name = factOf(plan, 'venue.name');
  lines.push(t('planner.why.venue', { date: name && name.date ? name.date : t('planner.why.noDate') }));
  /** @type {import('./facts.js').Fact | undefined} */
  const dishes = factOf(plan, 'venue.dishes');
  lines.push(dishes ? t('planner.why.menu', { date: dishes.date || t('planner.why.noDate') }) : t('planner.why.noMenu'));
  /** @type {import('./facts.js').Fact | undefined} */
  const published = factOf(plan, 'timetable.published');
  /** @type {import('./facts.js').Fact | undefined} */
  const calendar = factOf(plan, 'timetable.calendar');
  if (published && calendar) {
    /** @type {string[]} */
    const [start, end] = String(calendar.value).split('-');
    lines.push(t('planner.why.timetable', { date: String(published.value), from: dayText(start), to: dayText(end) }));
  }
  if (plan.walkOnly) lines.push(t('planner.why.walk'));
  if (result.moment.special) lines.push(t(`planner.why.special.${result.moment.special}`));
  if (plan.park) lines.push(t('planner.why.park'));
  lines.push(t('planner.why.fit', { fit: t(`planner.fit.${plan.candidate.fit.level}`) }));
  for (const step of result.steps) lines.push(relaxText(step, result));
  lines.push(t('planner.why.rules'));
  return lines;
}

/**
 * Write a day of the timetable's calendar (YYYYMMDD) short.
 * @param {string} day YYYYMMDD.
 * @returns {string} For example "2027-01-24".
 */
function dayText(day) {
  return /^\d{8}$/.test(String(day)) ? `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}` : String(day || '');
}

/**
 * Write the notices of a result: what the planner cannot do or did not know (booking, prices, a changed rule, no
 * saved home, no position, people).
 * @param {PlanResult} result The result.
 * @returns {string[]} The lines.
 */
export function noticeLines(result) {
  return result.notices.map((key) => {
    if (key === 'budget') return t('planner.notice.budget', { budget: formatNumber(Number(result.intent.budget)) });
    if (key === 'party') return t('planner.notice.party', { n: formatNumber(result.intent.party) });
    return t(`planner.notice.${key}`);
  });
}

/**
 * Write why a result has no plan, scoped to our data.
 * @param {PlanResult} result The result.
 * @returns {string[]} The lines.
 */
export function emptyLines(result) {
  if (result.status === 'outside') return [t('planner.outside', { city: result.intent.outside })];
  /** @type {string[]} */
  const lines = [t('planner.empty')];
  if (result.dropped.closed) lines.push(tn('planner.dropped.closed', result.dropped.closed));
  if (result.dropped.late) lines.push(tn('planner.dropped.late', result.dropped.late));
  if (result.dropped.far) lines.push(tn('planner.dropped.far', result.dropped.far));
  for (const step of result.steps) lines.push(relaxText(step, result));
  return lines;
}

/**
 * Write the 排序依据 explanation: how the three plans are chosen, in plain words, and that no venue pays to rank.
 * @returns {string[]} The paragraphs.
 */
export function rankingLines() {
  return ['planner.rank.filter', 'planner.rank.score', 'planner.rank.labels', 'planner.rank.relax', 'planner.rank.paid'].map((key) => t(key));
}

/**
 * Write the label the planner wears everywhere: plans computed from rules and data (no AI claim).
 * @returns {string} The label.
 */
export function plannerLabel() {
  return t('planner.label');
}

/**
 * Tell the language the texts are written in (for the checks).
 * @returns {string} The language code.
 */
export function textLang() {
  return currentLang();
}
