/**
 * The planner's candidate filter and its open relaxation. The strict filter keeps venues in the area asked for, of
 * the cuisine asked for, whose diet tags may suit (fits, or options to ask about), with a closure notice of their
 * website not in force, open on arrival with at least 45 minutes before closing. When fewer than three remain it
 * relaxes in a fixed order: widen the area, loosen the cuisine, let in places to be checked, let in unknown hours.
 * Every step taken is returned so the plan card can say what was relaxed and why, scoped to "in our data". Pure.
 */
import { hoursAt } from '../osm-hours.js';
import { CUISINES } from './intent-rules.js';
import { daysBetween } from './service-day.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {import('./intent-rules.js').Intent} Intent
 * @typedef {{areaLevel: number, cuisineLevel: number, allowCheck: boolean, allowUnknownHours: boolean}} Criteria
 *   areaLevel 0 is the area asked for, 1 to 3 wider rings around it; cuisineLevel 0 strict, 1 loose (the family of
 *   the cuisine), 2 any.
 * @typedef {{step: 'area' | 'cuisine' | 'diet' | 'hours', from: Criteria, to: Criteria, before: number, after: number}}
 *   Relaxation One step taken: the criteria before and after it and how many venues each kept.
 * @typedef {{lon: number, lat: number}} Point
 * @typedef {{origin: Point, date: string, today: string, arriveAt: (venue: Venue) => number, fit: (venue: Venue) => import('../store.js').DietFit,
 *   notice: (venue: Venue) => {type: string, from: string, to: string} | null, areaCentre: Point | null}} FilterContext What the filter
 *   needs: the start, the query date and today, an estimate of the arrival at a venue (minutes after the date's
 *   midnight), the diet fit, the website's notice in force, and the centre of the area asked for.
 * @typedef {{venue: Venue, open: boolean | null, until: number | null, cuisine: 'strict' | 'loose' | 'any' | 'none',
 *   distance: number, fit: import('../store.js').DietFit}} Kept A venue the filter kept, with what it found.
 */

/** The order of the relaxation steps. @type {Array<'area' | 'cuisine' | 'diet' | 'hours'>} */
export const RELAX_STEPS = ['area', 'cuisine', 'diet', 'hours'];
/** A venue must stay open at least this long after the arrival (minutes). @type {number} */
export const OPEN_MARGIN = 45;
/** The plans wanted: relax until at least this many venues are in. @type {number} */
export const ENOUGH = 3;
/** The rings around a named point or an area's centre, by area level (metres). @type {number[]} */
export const RINGS = [1000, 2000, 4000, 8000];
/** The default reach of "near me" for dinner and for lunch, before relaxing (metres, straight). @type {{dinner: number, lunch: number}} */
export const NEAR = { dinner: 4000, lunch: 1200 };
/** Walking speed used to turn a walk limit into a straight distance (metres per minute, with the detour). @type {number} */
const WALK_STRAIGHT = 80 / 1.3;

/**
 * Give the straight distance between two points.
 * @param {Point} a One point.
 * @param {Point} b The other.
 * @returns {number} Metres.
 */
export function metresBetween(a, b) {
  /** @type {number} */
  const kx = 111195 * Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
  return Math.hypot((a.lon - b.lon) * kx, (a.lat - b.lat) * 111195);
}

/**
 * Tell whether a venue is open at an arrival and until when, on the arrival's own day (public holidays and date
 * rules count; an arrival of 1440 or more is the next day).
 * @param {import('../osm-hours.js').Hours | undefined} hours The venue's parsed hours.
 * @param {string} date The query date, YYYY-MM-DD.
 * @param {number} arrive The arrival, minutes after the date's midnight.
 * @returns {{open: boolean | null, until: number | null}} open null when the hours are unknown, unreadable, or say
 *   nothing about a public holiday; until in minutes after the date's midnight (null when open all day or closed).
 */
export function openWindow(hours, date, arrive) {
  if (!hours || !hours.ok || !Number.isFinite(arrive)) return { open: null, until: null };
  /** @type {number} */
  const days = Math.floor(arrive / 1440);
  /** @type {Date} */
  const at = new Date(Date.parse(`${date}T12:00:00Z`) + days * 86400000);
  /** @type {{year: number, month: number, day: number}} */
  const day = { year: at.getUTCFullYear(), month: at.getUTCMonth() + 1, day: at.getUTCDate() };
  /** @type {import('../osm-hours.js').HoursState | null} */
  const state = hoursAt(hours, (at.getUTCDay() + 6) % 7, Math.floor(arrive - days * 1440) % 1440, day);
  if (!state || (state.holiday && !state.special)) return { open: null, until: null };
  return { open: state.open, until: state.open && state.until !== null ? state.until + days * 1440 : null };
}

/**
 * Tell how a venue meets the cuisine asked for.
 * @param {Venue} venue The venue.
 * @param {string} key The cuisine key (CUISINES), or '' when none was asked.
 * @returns {'strict' | 'loose' | 'any' | 'none'} strict: tagged or named so; loose: of its family; any: neither;
 *   none: no cuisine was asked.
 */
export function cuisineMatch(venue, key) {
  if (!key || !CUISINES[key]) return 'none';
  /** @type {import('./intent-rules.js').Cuisine} */
  const entry = CUISINES[key];
  /** @type {string[]} */
  const tags = cuisineTags(venue);
  if ((entry.name && entry.name.test(venue.name || '')) || tags.some((tag) => entry.strict.includes(tag))) return 'strict';
  if (tags.some((tag) => entry.loose.includes(tag))) return 'loose';
  return 'any';
}

/**
 * Give a venue's cuisine tags as OpenStreetMap writes them ("chinese;soup"): the raw tag kept in osm.cuisine, and the
 * venue's own cuisine field when it holds tags too.
 * @param {Venue} venue The venue.
 * @returns {string[]} The tags, lower case.
 */
export function cuisineTags(venue) {
  /** @type {string} */
  const raw = `${(venue.osm && venue.osm.cuisine) || ''};${/^[a-z_;, ]+$/i.test(String(venue.cuisine || '')) ? venue.cuisine : ''}`;
  return raw.toLowerCase().split(/[;,]/).map((tag) => tag.trim()).filter(Boolean);
}

/**
 * Tell whether a venue's cuisine is one whose dishes usually hold garlic or scallion: the cuisine asked for when it is
 * such a cuisine, else the venue's own tags.
 * @param {Venue} venue The venue.
 * @returns {boolean} True for such a cuisine.
 */
export function alliumRisky(venue) {
  /** @type {string[]} */
  const tags = cuisineTags(venue);
  return Object.values(CUISINES).some((entry) => entry.alliumRisk && (tags.some((tag) => entry.strict.includes(tag)) || Boolean(entry.name && entry.name.test(venue.name || ''))));
}

/**
 * Give the days since the venue's data was last checked or edited.
 * @param {Venue} venue The venue.
 * @param {string} today Today, YYYY-MM-DD.
 * @returns {number} Days; Infinity when no date is known.
 */
export function dataAge(venue, today) {
  /** @type {string} */
  const day = String((venue.osm && (venue.osm.checked || venue.osm.edited)) || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? daysBetween(day, today) : Infinity;
}

/**
 * Tell whether a venue lies in the area asked for at an area level.
 * @param {Venue} venue The venue.
 * @param {Intent} intent The intent.
 * @param {number} level 0 for the area itself, 1 to 3 for wider rings.
 * @param {FilterContext} ctx The context (start and the area's centre).
 * @returns {{inside: boolean, distance: number}} Whether it is in, and its distance from the start.
 */
export function inArea(venue, intent, level, ctx) {
  /** @type {number} */
  const distance = metresBetween(ctx.origin, venue);
  /** @type {import('./intent-rules.js').Area} */
  const area = intent.area;
  if (area.kind === 'near') {
    /** @type {number} */
    const base = intent.walkMinutes ? intent.walkMinutes * WALK_STRAIGHT : intent.meal === 'lunch' ? NEAR.lunch : NEAR.dinner;
    return { inside: distance <= base * [1, 1.6, 2.5, 4][Math.min(level, 3)], distance };
  }
  if (level === 0 && area.kind === 'arr') return { inside: venue.arr === area.arr && venue.dep === '75', distance };
  if (level === 0 && area.kind === 'commune') return { inside: venue.commune === area.name, distance };
  /** @type {Point | null} */
  const centre = ctx.areaCentre;
  if (!centre) return { inside: false, distance };
  /** @type {number} */
  const ring = area.kind === 'arr' || area.kind === 'commune' ? RINGS[Math.min(level, 3)] * 1.25 : RINGS[Math.min(level, 3)];
  return { inside: metresBetween(centre, venue) <= ring, distance };
}

/**
 * Keep the venues that pass the criteria.
 * @param {Venue[]} venues All venues.
 * @param {Intent} intent The intent.
 * @param {Criteria} criteria The criteria.
 * @param {FilterContext} ctx The context.
 * @returns {Kept[]} The venues kept.
 */
export function filterVenues(venues, intent, criteria, ctx) {
  /** @type {Kept[]} */
  const kept = [];
  for (const venue of venues) {
    if (venue.source !== 'osm' || !Number.isFinite(venue.lon) || !Number.isFinite(venue.lat)) continue;
    /** @type {{inside: boolean, distance: number}} */
    const where = inArea(venue, intent, criteria.areaLevel, ctx);
    if (!where.inside) continue;
    /** @type {'strict' | 'loose' | 'any' | 'none'} */
    const cuisine = cuisineMatch(venue, intent.cuisine);
    if ((criteria.cuisineLevel === 0 && cuisine !== 'strict' && cuisine !== 'none') || (criteria.cuisineLevel === 1 && cuisine === 'any')) continue;
    /** @type {import('../store.js').DietFit} */
    const fit = ctx.fit(venue);
    if (fit.level === 'no' || (fit.level === 'check' && !criteria.allowCheck)) continue;
    /** @type {{type: string, from: string, to: string} | null} */
    const notice = ctx.notice(venue);
    if (notice && notice.type === 'closed' && (notice.from || ctx.date) <= ctx.date && notice.to >= ctx.date) continue;
    /** @type {number} */
    const arrive = ctx.arriveAt(venue);
    /** @type {{open: boolean | null, until: number | null}} */
    const window = openWindow(venue.parsed, ctx.date, arrive);
    if (window.open === false) continue;
    if (window.open === true && window.until !== null && window.until - arrive < OPEN_MARGIN) continue;
    if (window.open === null && !criteria.allowUnknownHours) continue;
    kept.push({ venue, open: window.open, until: window.until, cuisine, distance: where.distance, fit });
  }
  return kept;
}

/**
 * Apply one relaxation step to criteria.
 * @param {Criteria} criteria The criteria.
 * @param {'area' | 'cuisine' | 'diet' | 'hours'} step The step.
 * @param {Intent} intent The intent (a cuisine step does nothing without a cuisine).
 * @returns {Criteria | null} The relaxed criteria, or null when this step can relax no further.
 */
export function relaxOnce(criteria, step, intent) {
  if (step === 'area') return criteria.areaLevel < 3 ? { ...criteria, areaLevel: criteria.areaLevel + 1 } : null;
  if (step === 'cuisine') return intent.cuisine && criteria.cuisineLevel < 2 ? { ...criteria, cuisineLevel: criteria.cuisineLevel + 1 } : null;
  if (step === 'diet') return criteria.allowCheck ? null : { ...criteria, allowCheck: true };
  return criteria.allowUnknownHours ? null : { ...criteria, allowUnknownHours: true };
}

/**
 * Filter strictly, then relax step by step in the fixed order (each step as far as it goes before the next one)
 * until at least ENOUGH venues are in or nothing is left to relax.
 * @param {Venue[]} venues All venues.
 * @param {Intent} intent The intent.
 * @param {FilterContext} ctx The context.
 * @param {number} [enough] How many venues are enough (default ENOUGH).
 * @returns {{kept: Kept[], criteria: Criteria, steps: Relaxation[]}} The venues, the final criteria and the steps.
 */
export function relaxUntil(venues, intent, ctx, enough = ENOUGH) {
  /** @type {Criteria} */
  let criteria = { areaLevel: 0, cuisineLevel: 0, allowCheck: false, allowUnknownHours: false };
  /** @type {Kept[]} */
  let kept = filterVenues(venues, intent, criteria, ctx);
  /** @type {Relaxation[]} */
  const steps = [];
  for (const step of RELAX_STEPS) {
    while (kept.length < enough) {
      /** @type {Criteria | null} */
      const next = relaxOnce(criteria, step, intent);
      if (!next) break;
      /** @type {Kept[]} */
      const wider = filterVenues(venues, intent, next, ctx);
      steps.push({ step, from: criteria, to: next, before: kept.length, after: wider.length });
      criteria = next;
      kept = wider;
    }
  }
  return { kept, criteria, steps: mergeSteps(steps) };
}

/**
 * Merge consecutive steps of the same kind into one (the area widened twice reads as one widening).
 * @param {Relaxation[]} steps The steps in order.
 * @returns {Relaxation[]} The merged steps.
 */
function mergeSteps(steps) {
  /** @type {Relaxation[]} */
  const merged = [];
  for (const step of steps) {
    /** @type {Relaxation | undefined} */
    const last = merged[merged.length - 1];
    if (last && last.step === step.step) merged[merged.length - 1] = { ...last, to: step.to, after: step.after };
    else merged.push(step);
  }
  return merged;
}
