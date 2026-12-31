/**
 * Leave-by times of the planner, per venue and per saved home: the second-to-last train leads (a margin), the last
 * one follows as "no margin", two homes take the earlier of the two and say whose it is, and no claim is made when
 * the bundled timetable is stale or does not cover the date. The searches themselves run in the transit worker
 * (latestDepartures and lastWayHome in js/transit.js); this module only reads their results. Pure.
 */
import { EAT_MINUTES } from './service-day.js';

/**
 * @typedef {import('../transit.js').HomeWay} HomeWay
 * @typedef {{id: string, label: string, stop: {name: string, lon: number, lat: number}, walk: number}} Home A saved
 *   home: an id ('P1' or 'P2'), the name the user gave it, its stop (a public place, never the address) and the walk
 *   from the stop to the door in minutes.
 * @typedef {{status: 'ok' | 'stale' | 'outside' | 'missing' | 'none' | 'late' | 'nohome', lead: number, last: number,
 *   whose: number, ways: Array<HomeWay | null>, noctilien: boolean}} LeaveBy The leave-by of one venue: ok with the
 *   time to lead with (the second-to-last train, or the last when there is no earlier trip that day) and the last one
 *   (minutes after the query date's midnight), whose way sets it (index of the home); or why there is no claim:
 *   stale / outside / missing timetable, none (no train or day bus home after the meal in the timetable), late (the
 *   leading train leaves before the meal is over), nohome (no home saved). noctilien is true when only night buses
 *   might remain.
 */

/**
 * Work out the leave-by of one venue from the ways home of every home.
 * @param {Array<HomeWay | null>} ways The last way home from the venue, one per home (lastWayHome()).
 * @param {{ok: boolean, reason: string}} check The timetable check (timetableCheck()).
 * @param {number} arrive The arrival at the venue, minutes after the query date's midnight.
 * @param {number} [eat] How long the meal lasts (default EAT_MINUTES).
 * @returns {LeaveBy} The leave-by.
 */
export function leaveByOf(ways, check, arrive, eat = EAT_MINUTES) {
  /** @type {LeaveBy} */
  const empty = { status: 'nohome', lead: NaN, last: NaN, whose: -1, ways, noctilien: false };
  if (!ways.length) return empty;
  if (!check.ok) return { ...empty, status: /** @type {'stale' | 'outside' | 'missing'} */ (check.reason || 'missing') };
  if (ways.some((way) => !way)) return { ...empty, status: 'none', noctilien: true };
  /** @type {HomeWay[]} */
  const known = /** @type {HomeWay[]} */ (ways);
  /** @type {number} */
  let whose = 0;
  for (let i = 1; i < known.length; i += 1) if (leadOf(known[i]) < leadOf(known[whose])) whose = i;
  /** @type {number} */
  const lead = leadOf(known[whose]);
  /** @type {number} */
  const last = Math.min(...known.map((way) => way.leave));
  if (lead < arrive + eat) return { status: 'late', lead, last, whose, ways, noctilien: last < arrive + eat };
  return { status: 'ok', lead, last, whose, ways, noctilien: false };
}

/**
 * Give the time a way home leads with: the trip before the last one, or the last one when there is none.
 * @param {HomeWay} way The way.
 * @returns {number} Minutes after the query date's midnight.
 */
export function leadOf(way) {
  return way.second !== null && Number.isFinite(way.second) ? way.second : way.leave;
}

/**
 * Give the moment a reminder should ring before leaving: 30 minutes before the leading time.
 * @param {LeaveBy} leaveBy The leave-by.
 * @returns {number} Minutes after the query date's midnight; NaN when there is no claim.
 */
export function reminderAt(leaveBy) {
  return leaveBy.status === 'ok' ? leaveBy.lead - 30 : NaN;
}
