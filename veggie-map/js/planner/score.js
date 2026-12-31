/**
 * How the planner ranks its candidates, in plain terms the 排序依据 sheet repeats (js/ui/ranking-info.js): a fixed
 * score S from the diet fit, the menu's labelled dishes (capped, never guessed), the cuisine asked for, the opening
 * hours on arrival, how complete and recent the data is, the travel time, contradicting tags, old data and, for
 * someone who avoids 五辛, cuisines whose dishes usually hold garlic or scallion. No venue pays to rank higher; there
 * is no paid ranking at all. Pure.
 */

/**
 * @typedef {{venue: import('../store.js').Venue, fit: import('../store.js').DietFit, count: import('../store.js').EatCount | null,
 *   cuisine: 'strict' | 'loose' | 'any' | 'none', open: boolean | null, minutes: number, hoursKnown: boolean,
 *   dataAgeDays: number, alliumRisk: boolean, distance: number}} Candidate One venue being considered: its fit, its menu
 *   count, how it meets the cuisine asked for ('none' when no cuisine was asked), whether it is open on arrival (null:
 *   unknown), the door-to-door minutes, whether its hours are known, the age of its last check or edit (days), whether
 *   its cuisine is a garlic-and-scallion risk for this request, and the straight distance from the start (metres).
 * @typedef {{fit: number, menu: number, cuisine: number, open: number, confidence: number, travel: number,
 *   conflicts: number, stale: number, allium: number}} ScoreParts
 */

/** The weights of the score, named as the ranking sheet explains them. @type {Record<string, number>} */
export const WEIGHTS = { fit: 3, menu: 1.5, cuisine: 1.5, open: 1, confidence: 1, travel: 1, conflicts: 1, stale: 0.5, allium: 1.5 };
/** The menu count counts up to this many dishes, so a long menu cannot outweigh everything else. @type {number} */
export const MENU_CAP = 10;
/** Every this many minutes of travel costs one point. @type {number} */
export const TRAVEL_STEP = 15;
/** Data older than this (days) counts as old. @type {number} */
export const STALE_AFTER = 3 * 365;

/**
 * Turn a diet fit level into a number.
 * @param {import('../store.js').DietFit} fit The fit.
 * @returns {number} 1 fits, 0.7 options that list vegan dishes, 0.6 options, 0.4 to be checked, 0 no.
 */
function fitValue(fit) {
  if (fit.level === 'fits') return 1;
  if (fit.level === 'ask') return fit.veganListed ? 0.7 : 0.6;
  if (fit.level === 'check') return 0.4;
  return 0;
}

/**
 * Score one candidate: S = 3·fit + 1.5·min(dishes, 10)/10 + 1.5·cuisine + open + confidence − travel/15 − conflicts
 * − 0.5·stale − 1.5·allium risk. The menu term is 0 without a count (never imputed).
 * @param {Candidate} c The candidate.
 * @returns {{total: number, parts: ScoreParts}} The score and its parts (each already weighted).
 */
export function scoreOf(c) {
  /** @type {ScoreParts} */
  const parts = {
    fit: WEIGHTS.fit * fitValue(c.fit),
    menu: c.count ? (WEIGHTS.menu * Math.min(c.count.n, MENU_CAP)) / MENU_CAP : 0,
    cuisine: WEIGHTS.cuisine * (c.cuisine === 'strict' ? 1 : c.cuisine === 'loose' ? 0.4 : 0),
    open: WEIGHTS.open * (c.open === true ? 1 : c.open === null ? 0.3 : 0),
    confidence: WEIGHTS.confidence * ((c.hoursKnown ? 0.5 : 0) + (c.dataAgeDays <= 2 * 365 ? 0.5 : 0)),
    travel: -WEIGHTS.travel * (Math.max(0, c.minutes) / TRAVEL_STEP),
    conflicts: c.venue.osm && c.venue.osm.dietOther ? -WEIGHTS.conflicts : 0,
    stale: c.dataAgeDays > STALE_AFTER ? -WEIGHTS.stale : 0,
    allium: c.alliumRisk ? -WEIGHTS.allium : 0,
  };
  /** @type {number} */
  const total = Object.values(parts).reduce((sum, value) => sum + value, 0);
  return { total, parts };
}

/**
 * Measure how complete a candidate's information is, for the plan labelled 信息最全: known hours, a menu count, a
 * phone, a website, a recent check. A menu count weighs as much as known hours, so a place without one (most places
 * outside central Paris) can still lead.
 * @param {Candidate} c The candidate.
 * @returns {number} From 0 to 5.
 */
export function infoOf(c) {
  /** @type {import('../store.js').OsmFacts | Record<string, string>} */
  const osm = c.venue.osm || {};
  return (c.hoursKnown ? 1 : 0) + (c.count ? 1 : 0) + (osm.phone ? 1 : 0) + (osm.website ? 1 : 0) + (c.dataAgeDays <= 365 ? 1 : 0);
}

/**
 * Rank a candidate's cuisine match: 0 the cuisine asked for (or none asked), 1 its family, 2 another cuisine.
 * @param {Candidate} c The candidate.
 * @returns {number} The tier.
 */
export function cuisineTier(c) {
  return c.cuisine === 'loose' ? 1 : c.cuisine === 'any' ? 2 : 0;
}

/** The labels in the order the plans are shown. @type {Array<'nearest' | 'richest' | 'taste'>} */
export const LABELS = ['nearest', 'richest', 'taste'];

/**
 * Order two candidates by one label's property, best first: fewest minutes (最近), most complete information
 * (信息最全), closest cuisine match then highest score (最对口味).
 * @param {'nearest' | 'richest' | 'taste'} label The label.
 * @param {Candidate} a One candidate.
 * @param {Candidate} b The other.
 * @returns {number} Negative when a comes first.
 */
export function labelOrder(label, a, b) {
  if (label === 'nearest') return a.minutes - b.minutes || scoreOf(b).total - scoreOf(a).total;
  if (label === 'richest') return infoOf(b) - infoOf(a) || scoreOf(b).total - scoreOf(a).total || a.minutes - b.minutes;
  return cuisineTier(a) - cuisineTier(b) || scoreOf(b).total - scoreOf(a).total || a.minutes - b.minutes;
}

/**
 * Tell whether a candidate holds a label truly among the plans shown: none of the others is ahead of it on that
 * property (a tie keeps the label).
 * @param {'nearest' | 'richest' | 'taste'} label The label.
 * @param {Candidate} c The candidate.
 * @param {Candidate[]} shown The candidates shown.
 * @returns {boolean} True when the label is true of it.
 */
export function labelHolds(label, c, shown) {
  /** @type {(x: Candidate) => number[]} */
  const key = (x) => (label === 'nearest' ? [x.minutes] : label === 'richest' ? [-infoOf(x)] : [cuisineTier(x), -scoreOf(x).total]);
  /** @type {number[]} */
  const mine = key(c);
  return shown.every((other) => {
    /** @type {number[]} */
    const theirs = key(other);
    for (let i = 0; i < mine.length; i += 1) if (theirs[i] !== mine[i]) return theirs[i] > mine[i];
    return true;
  });
}

/**
 * Pick up to three different plans, then name them. The venues: for each label in turn (最近, 信息最全, 最对口味) the
 * best free candidate on its property, among the closest cuisine match still free, so the cuisine asked for is kept
 * while any is left. The names: each label goes to a plan only when it is true among the plans shown (of all the ways
 * to hand the three labels out, the one with the most true labels); a plan for which no label is true shows none.
 * None of the labels claims to be the best.
 * @param {Candidate[]} candidates The candidates still in (open, home in time).
 * @returns {Array<{label: 'nearest' | 'richest' | 'taste' | '', c: Candidate}>} The picks, in the order 最近, 信息最全,
 *   最对口味, a plan without a label last.
 */
export function pickThree(candidates) {
  /** @type {Set<string>} */
  const taken = new Set();
  /** @type {Candidate[]} */
  const chosen = [];
  for (const label of LABELS) {
    /** @type {Candidate[]} */
    const free = candidates.filter((c) => !taken.has(c.venue.id));
    if (!free.length) break;
    /** @type {number} */
    const tier = Math.min(...free.map(cuisineTier));
    /** @type {Candidate} */
    const next = free.filter((c) => cuisineTier(c) === tier).sort((a, b) => labelOrder(label, a, b) || a.venue.id.localeCompare(b.venue.id))[0];
    taken.add(next.venue.id);
    chosen.push(next);
  }
  return nameThree(chosen);
}

/**
 * Hand the three labels out to the plans shown: each label goes to a plan only when it is true among them (of all
 * the ways to hand them out, the one with the most true labels); a plan for which no label is true shows none.
 * @param {Candidate[]} chosen The plans shown (their minutes as the plans say them).
 * @returns {Array<{label: 'nearest' | 'richest' | 'taste' | '', c: Candidate}>} The plans in the order 最近, 信息最全,
 *   最对口味, a plan without a label last.
 */
export function nameThree(chosen) {
  /** @type {Array<Array<'nearest' | 'richest' | 'taste'>>} */
  const orders = [['nearest', 'richest', 'taste'], ['nearest', 'taste', 'richest'], ['richest', 'nearest', 'taste'], ['richest', 'taste', 'nearest'], ['taste', 'nearest', 'richest'], ['taste', 'richest', 'nearest']];
  /** @type {Array<'nearest' | 'richest' | 'taste' | ''>} */
  let best = chosen.map(() => '');
  /** @type {number} */
  let bestTrue = -1;
  for (const order of orders) {
    /** @type {Array<'nearest' | 'richest' | 'taste' | ''>} */
    const labels = chosen.map((c, i) => (labelHolds(order[i], c, chosen) ? order[i] : ''));
    /** @type {number} */
    const count = labels.filter(Boolean).length;
    if (count > bestTrue) {
      best = labels;
      bestTrue = count;
    }
  }
  /** @type {Array<{label: 'nearest' | 'richest' | 'taste' | '', c: Candidate}>} */
  const picks = chosen.map((c, i) => ({ label: best[i], c }));
  /** @type {(label: string) => number} */
  const rank = (label) => (label ? LABELS.indexOf(/** @type {'nearest'} */ (label)) : LABELS.length);
  return picks.sort((a, b) => rank(a.label) - rank(b.label));
}
