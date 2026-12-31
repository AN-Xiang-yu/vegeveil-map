/**
 * The planner: from an intent (js/planner/intent-rules.js) and the data on the phone to three honest plans, labelled
 * 最近 / 信息最全 / 最对口味 (never "best"). Steps:
 *   1. resolve the moment (service day, after midnight, 31 December, holidays) and check the bundled timetable;
 *   2. filter the venues (diet fit, area, cuisine, closure notice, open on arrival with 45 minutes to spare) and relax
 *      openly while fewer than three remain (js/planner/relax.js);
 *   3. route the best twelve in the transit worker in one batch: one forward search for every arrival, one backward
 *      search per saved home for every leave-by;
 *   4. drop venues that close too early or miss the train home, score the rest (js/planner/score.js), pick three;
 *   5. route the three in detail (the journey drawn on the map, the ways home measured along the streets, a park after
 *      the meal) and write their facts and caveats (js/planner/facts.js).
 * Deterministic and without any model call: the same data and request give the same plans. Everything outside
 * (venues, the diet fit, the menu counts, the router) is passed in, so dev/test-planner.mjs runs it in Node.
 */
import { parseHours } from '../osm-hours.js';
import { fact } from './facts.js';
import { leaveByOf } from './leave-by.js';
import { alliumRisky, dataAge, metresBetween, openWindow, relaxUntil, OPEN_MARGIN } from './relax.js';
import { cuisineTier, infoOf, nameThree, pickThree, scoreOf } from './score.js';
import { EAT_MINUTES, homeDeadline, resolveMoment, timetableCheck } from './service-day.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {import('../store.js').Profile} Profile
 * @typedef {import('./intent-rules.js').Intent} Intent
 * @typedef {import('./intent-rules.js').NamedPoint} NamedPoint
 * @typedef {import('./leave-by.js').Home} Home
 * @typedef {import('./leave-by.js').LeaveBy} LeaveBy
 * @typedef {import('./score.js').Candidate} Candidate
 * @typedef {import('./relax.js').Relaxation} Relaxation
 * @typedef {import('./facts.js').Fact} Fact
 * @typedef {import('../transit.js').TripPlan} TripPlan
 * @typedef {import('../transit.js').HomeWay} HomeWay
 * @typedef {{lon: number, lat: number}} Point
 * @typedef {{venues: Venue[], profile: Profile, now: import('./service-day.js').Clock, today: string,
 *   origin: Point & {real: boolean}, homes: Home[], feed: import('./service-day.js').Feed | null, parks: NamedPoint[],
 *   fit: (venue: Venue, profile: Profile) => import('../store.js').DietFit,
 *   count: (venue: Venue, profile: Profile) => import('../store.js').EatCount | null,
 *   notice: (venue: Venue, date: string) => {type: string, from: string, to: string} | null,
 *   route: (message: Record<string, unknown>, date: string) => Promise<any>, osmDate: string}} PlannerInput What the
 *   planner works from: the venues, the user's profile, the Paris clock and today, the start (real false when the
 *   phone's position is not known), the saved homes, the bundled timetable's calendar, the named parks, the store's
 *   rules, the router (askPlanner of js/transit-client.js) and the date of the venue data.
 * @typedef {{name: string, lon: number, lat: number, walk: number, arrive: number, leave: number}} ParkStop A park after
 *   the meal: its name, place, the walk to it (minutes) and the arrival and departure there (minutes after midnight).
 * @typedef {{key: 'A' | 'B' | 'C', label: 'nearest' | 'richest' | 'taste' | '', venue: Venue, candidate: Candidate,
 *   depart: number, arrive: number, eatStart: number, eatEnd: number, minutes: number, walkOnly: boolean,
 *   journey: TripPlan | null, park: ParkStop | null, leaveBy: LeaveBy, homeWay: HomeWay | null, caveats: string[],
 *   facts: Fact[], score: {total: number, parts: import('./score.js').ScoreParts}, info: number}} Plan One plan.
 * @typedef {{status: 'ok' | 'empty' | 'outside', intent: Intent, moment: import('./service-day.js').Moment,
 *   check: import('./service-day.js').TimetableCheck, plans: Plan[], steps: Relaxation[], notices: string[],
 *   dropped: {closed: number, late: number, far: number}, places: string[], profile: Profile, timings: Record<string, number>,
 *   origin: Point}} PlanResult
 */

/** At most this many candidates are routed in the batch. @type {number} */
export const ROUTED = 12;
/** A park after the meal is looked for within this straight distance of the venue (metres). @type {number} */
export const PARK_REACH = 1500;
/** Time spent in the park in a plan (minutes). @type {number} */
export const PARK_MINUTES = 30;
/** The kinds of green areas a park stop may be. @type {string[]} */
export const PARK_KINDS = ['park', 'garden', 'wood'];
/** Hours older than this (days) are marked "to be checked". @type {number} */
export const HOURS_OLD_DAYS = 365;

/**
 * Estimate the door-to-door minutes to a place from its straight distance, before routing: walking up to 1.2 km,
 * public transport beyond (10 minutes to wait and walk, then about 19 km/h).
 * @param {number} metres The straight distance.
 * @returns {number} Minutes.
 */
export function estimateMinutes(metres) {
  return metres <= 1200 ? (metres * 1.3) / 80 : 10 + metres / 320;
}

/**
 * Apply the intent's diet words to the profile for this request only: a base diet said in the request replaces the
 * profile's, and no 五辛 or no alcohol add to what it avoids.
 * @param {Profile} profile The saved profile.
 * @param {Intent} intent The intent.
 * @returns {Profile} The profile for this request.
 */
export function requestProfile(profile, intent) {
  /** @type {string[]} */
  const avoid = [...profile.avoid];
  if (intent.diet.noAlliums && !avoid.includes('allium')) avoid.push('allium');
  if (intent.diet.noAlcohol && !avoid.includes('alcohol')) avoid.push('alcohol');
  return { base: intent.diet.base || profile.base, avoid };
}

/**
 * Find the centre of the area an intent names: a named point, a commune's middle, or the middle of an arrondissement's
 * venues.
 * @param {Intent} intent The intent.
 * @param {Venue[]} venues All venues.
 * @returns {Point | null} The centre; null for "near me".
 */
export function areaCentre(intent, venues) {
  /** @type {import('./intent-rules.js').Area} */
  const area = intent.area;
  if (area.kind === 'commune' || area.kind === 'station' || area.kind === 'park') return { lon: area.lon, lat: area.lat };
  if (area.kind !== 'arr') return null;
  /** @type {Venue[]} */
  const inside = venues.filter((venue) => venue.dep === '75' && venue.arr === area.arr);
  if (!inside.length) return null;
  return { lon: inside.reduce((sum, venue) => sum + venue.lon, 0) / inside.length, lat: inside.reduce((sum, venue) => sum + venue.lat, 0) / inside.length };
}

/**
 * Find the nearest named park, garden or wood within PARK_REACH of a place.
 * @param {Point} place The place (the venue).
 * @param {Array<NamedPoint & {kind?: string}>} parks The named green areas.
 * @returns {(NamedPoint & {metres: number}) | null} The park and the straight distance; null when none is near.
 */
export function nearestPark(place, parks) {
  /** @type {(NamedPoint & {metres: number}) | null} */
  let best = null;
  for (const park of parks) {
    if (park.kind && !PARK_KINDS.includes(park.kind)) continue;
    /** @type {number} */
    const metres = metresBetween(place, park);
    if (metres <= PARK_REACH && (!best || metres < best.metres)) best = { ...park, metres };
  }
  return best;
}

/**
 * Give the latest arrival home the leave-by search aims at: the time said in the request (an hour in the morning
 * hours is the coming night), else the usual end of the night service.
 * @param {Intent} intent The intent.
 * @param {import('./service-day.js').Moment} moment The moment.
 * @returns {number} Minutes after midnight of the query date.
 */
export function deadlineOf(intent, moment) {
  if (intent.homeBy === null) return homeDeadline(moment);
  return intent.homeBy < 10 * 60 && moment.eatAt < 1440 && !moment.afterMidnight ? intent.homeBy + 1440 : intent.homeBy;
}

/**
 * Make the planner's facts and caveats of one plan.
 * @param {Plan} plan The plan without facts.
 * @param {{intent: Intent, profile: Profile, moment: import('./service-day.js').Moment, check: import('./service-day.js').TimetableCheck,
 *   feed: import('./service-day.js').Feed | null, today: string, osmDate: string, homes: Home[]}} about The request.
 * @returns {{facts: Fact[], caveats: string[]}} The facts and the ids of the caveats to show, in their order.
 */
export function factsOf(plan, about) {
  /** @type {Venue} */
  const venue = plan.venue;
  /** @type {string} */
  const edited = String((venue.osm && (venue.osm.checked || venue.osm.edited)) || about.osmDate || '').slice(0, 10);
  /** @type {Fact[]} */
  const facts = [
    fact('venue.name', 'name', venue.name, 'osm', edited),
    fact('venue.fit', 'text', plan.candidate.fit.level, 'osm', edited),
    fact('venue.place', 'text', venue.dep === '75' ? `75:${venue.arr}` : `${venue.dep}:${venue.commune || ''}`, 'osm', edited),
    fact('trip.depart', 'time', plan.depart, plan.walkOnly ? 'rules' : 'gtfs', about.feed ? about.feed.published : ''),
    fact('trip.arrive', 'time', plan.arrive, plan.walkOnly ? 'rules' : 'gtfs', about.feed ? about.feed.published : ''),
    fact('trip.minutes', 'minutes', plan.minutes, plan.walkOnly ? 'rules' : 'gtfs', about.feed ? about.feed.published : ''),
    fact('trip.walk', 'flag', plan.walkOnly, 'rules'),
    fact('meal.minutes', 'minutes', EAT_MINUTES, 'rules'),
    fact('venue.hours', 'text', plan.candidate.open === null ? 'unknown' : String(plan.candidate.open), 'osm', edited),
  ];
  if (plan.candidate.count) facts.push(fact('venue.dishes', 'count', plan.candidate.count.n, 'menu', plan.candidate.count.d));
  if (venue.osm && venue.osm.phone) facts.push(fact('venue.phone', 'text', venue.osm.phone, 'osm', edited));
  if (about.feed) {
    facts.push(fact('timetable.published', 'text', String(about.feed.published).slice(0, 10), 'gtfs', String(about.feed.published).slice(0, 10)));
    facts.push(fact('timetable.calendar', 'text', `${about.feed.calendar_start}-${about.feed.calendar_end}`, 'gtfs', String(about.feed.published).slice(0, 10)));
  }
  /** @type {string[]} */
  const caveats = [];
  /** @type {LeaveBy} */
  const leave = plan.leaveBy;
  /* scheduled times only: said on every plan that rides or that claims a time to leave */
  if (!plan.walkOnly || leave.status === 'ok') caveats.push('caveat.schedule');
  if (about.intent.home) {
    facts.push(fact('home.status', 'text', leave.status, 'gtfs', about.feed ? about.feed.published : ''));
    if (leave.status === 'ok') {
      facts.push(fact('home.lead', 'time', leave.lead, 'gtfs', about.feed ? about.feed.published : ''));
      facts.push(fact('home.last', 'time', leave.last, 'gtfs', about.feed ? about.feed.published : ''));
      if (about.homes.length > 1) facts.push(fact('home.whose', 'text', about.homes[leave.whose] ? about.homes[leave.whose].id : '', 'rules'));
      if (plan.homeWay) {
        facts.push(fact('home.arrive', 'time', plan.homeWay.arrive, 'gtfs', about.feed ? about.feed.published : ''));
        facts.push(fact('home.line', 'text', plan.homeWay.rides.map((ride) => ride.route.short), 'gtfs', about.feed ? about.feed.published : ''));
      }
    }
    if (leave.noctilien || leave.status === 'none') caveats.push('caveat.noctilien');
  }
  if (about.moment.special || about.moment.holiday) caveats.push('caveat.holiday');
  if (about.profile.avoid.includes('allium')) caveats.push(alliumRisky(venue) ? 'caveat.alliumRisk' : 'caveat.allium');
  else if (venue.kind === 'options') caveats.push('caveat.checkDiet');
  if (about.profile.avoid.includes('alcohol')) caveats.push('caveat.alcohol');
  if (plan.candidate.open === null) caveats.push('caveat.hoursUnknown');
  else if (dataAge(venue, about.today) > HOURS_OLD_DAYS) caveats.push('caveat.hoursOld');
  if (plan.park) {
    facts.push(fact('park.name', 'name', plan.park.name, 'green'));
    facts.push(fact('park.walk', 'minutes', plan.park.walk, 'rules'));
    caveats.push('caveat.parkHours');
  }
  for (const id of caveats) facts.push(fact(id, 'flag', true, 'rules'));
  return { facts, caveats };
}

/**
 * Plan: from an intent to up to three plans, as the module comment describes.
 * @param {Intent} intent The intent.
 * @param {PlannerInput} input The data and the router.
 * @returns {Promise<PlanResult>} The plans and what was relaxed, dropped and noted.
 */
export async function makePlans(intent, input) {
  /** @type {Record<string, number>} */
  const timings = {};
  /** @type {number} */
  let started = Date.now();
  /** @type {import('./service-day.js').Moment} */
  const moment = resolveMoment(input.now, intent.when, intent.meal);
  /** @type {import('./service-day.js').TimetableCheck} */
  const check = timetableCheck(input.feed, moment.date, input.today);
  /** @type {Profile} */
  const profile = requestProfile(input.profile, intent);
  /** @type {string[]} */
  const notices = [];
  if (intent.booking) notices.push('booking');
  if (intent.budget !== null) notices.push('budget');
  if (intent.ignored) notices.push('ignored');
  if (intent.party > 1) notices.push('party');
  /** @type {PlanResult} */
  const base = { status: 'empty', intent, moment, check, plans: [], steps: [], notices, dropped: { closed: 0, late: 0, far: 0 }, places: [], profile, timings, origin: { lon: input.origin.lon, lat: input.origin.lat } };
  if (intent.outside) return { ...base, status: 'outside' };
  /** @type {Home[]} */
  const homes = intent.home ? input.homes.slice(0, intent.twoHomes ? 2 : 1) : [];
  if (intent.home && !input.homes.length) notices.push('needHome');
  if (intent.twoHomes && input.homes.length < 2) notices.push('needSecondHome');
  if (intent.home && !check.ok) notices.push(`timetable.${check.reason}`);
  /** @type {Point | null} */
  const centre = areaCentre(intent, input.venues);
  /** @type {Point} */
  let origin = input.origin;
  if (!input.origin.real) {
    if (centre) origin = centre;
    notices.push(centre ? 'originArea' : 'originCentre');
    base.origin = { lon: origin.lon, lat: origin.lat };
  }
  /** @type {(venue: Venue) => number} */
  const estimate = (venue) => Math.max(moment.eatAt, moment.depart + estimateMinutes(metresBetween(origin, venue)));
  /** @type {{kept: import('./relax.js').Kept[], criteria: import('./relax.js').Criteria, steps: Relaxation[]}} */
  const relaxed = relaxUntil(input.venues, intent, {
    origin,
    date: moment.date,
    today: input.today,
    arriveAt: estimate,
    fit: (venue) => input.fit(venue, profile),
    notice: (venue) => input.notice(venue, moment.date),
    areaCentre: centre,
  });
  base.steps = relaxed.steps;
  timings.filter = Date.now() - started;
  if (!relaxed.kept.length) return base;
  /* the best twelve by a first score with estimated minutes */
  /** @type {Candidate[]} */
  const candidates = relaxed.kept.map((kept) => ({
    venue: kept.venue,
    fit: kept.fit,
    count: input.count(kept.venue, profile),
    cuisine: kept.cuisine,
    open: kept.open,
    minutes: estimate(kept.venue) - moment.depart,
    hoursKnown: Boolean(kept.venue.parsed && kept.venue.parsed.ok),
    dataAgeDays: dataAge(kept.venue, input.today),
    alliumRisk: profile.avoid.includes('allium') && alliumRisky(kept.venue),
    distance: kept.distance,
  }));
  candidates.sort((a, b) => cuisineTier(a) - cuisineTier(b) || scoreOf(b).total - scoreOf(a).total || a.distance - b.distance || a.venue.id.localeCompare(b.venue.id));
  /** @type {Candidate[]} */
  const routed = candidates.slice(0, ROUTED);
  /** @type {Array<{lon: number, lat: number, walk: number}>} */
  const homeStops = homes.map((home) => ({ lon: home.stop.lon, lat: home.stop.lat, walk: home.walk }));
  /** @type {number} */
  const deadline = deadlineOf(intent, moment);
  started = Date.now();
  /** @type {{arrivals: Record<string, {arrive: number, walk: boolean, minutes: number, walkMinutes?: number}>, homes: Array<Record<string, HomeWay | null>>}} */
  const batch = await input.route({
    type: 'batch', from: { lon: origin.lon, lat: origin.lat }, depart: moment.depart, deadline,
    places: routed.map((c) => ({ id: c.venue.id, lon: c.venue.lon, lat: c.venue.lat })), homes: homeStops,
  }, moment.date);
  timings.batch = Date.now() - started;
  /** @type {Array<{c: Candidate, arrive: number, eatStart: number, walkOnly: boolean, leaveBy: LeaveBy}>} */
  const usable = [];
  for (const c of routed) {
    /** @type {{arrive: number, walk: boolean, minutes: number, walkMinutes?: number} | undefined} */
    const reach = batch && batch.arrivals ? batch.arrivals[c.venue.id] : undefined;
    if (!reach) {
      base.dropped.far += 1;
      continue;
    }
    /** @type {number} */
    const onFoot = Number.isFinite(reach.walkMinutes) ? Number(reach.walkMinutes) : reach.walk ? reach.minutes : Infinity;
    if (intent.walkMinutes && onFoot > intent.walkMinutes + 1) {
      base.dropped.far += 1;
      continue;
    }
    if (intent.walkMinutes) Object.assign(reach, { walk: true, minutes: onFoot, arrive: moment.depart + onFoot });
    /** @type {number} */
    const eatStart = Math.max(reach.arrive, moment.eatAt);
    /** @type {{open: boolean | null, until: number | null}} */
    const window = openWindow(c.venue.parsed, moment.date, eatStart);
    if (window.open === false || (window.open === true && window.until !== null && window.until - eatStart < OPEN_MARGIN) || (window.open === null && c.open !== null)) {
      base.dropped.closed += 1;
      continue;
    }
    /** @type {LeaveBy} */
    const leaveBy = leaveByOf(homeStops.map((_, i) => (batch.homes[i] ? batch.homes[i][c.venue.id] || null : null)), check, eatStart);
    if (homes.length && (leaveBy.status === 'late' || leaveBy.status === 'none')) {
      base.dropped.late += 1;
      continue;
    }
    usable.push({ c: { ...c, minutes: Math.round(reach.minutes), open: window.open }, arrive: reach.arrive, eatStart, walkOnly: reach.walk, leaveBy });
  }
  if (!usable.length) return base;
  /** @type {Array<{label: 'nearest' | 'richest' | 'taste' | '', c: Candidate}>} */
  const picks = pickThree(usable.map((item) => item.c));
  /* the three in detail: the journey, the park after the meal, the ways home along the streets */
  /** @type {Map<string, NamedPoint & {metres: number}>} */
  const parkOf = new Map();
  if (intent.park) {
    for (const pick of picks) {
      /** @type {(NamedPoint & {metres: number}) | null} */
      const park = nearestPark(pick.c.venue, input.parks);
      if (park) parkOf.set(pick.c.venue.id, park);
    }
  }
  started = Date.now();
  /** @type {{plans: Record<string, TripPlan | null>, homes: Array<Record<string, HomeWay | null>>}} */
  const detail = await input.route({
    type: 'detail', from: { lon: origin.lon, lat: origin.lat }, depart: moment.depart, deadline, homes: homeStops,
    places: picks.flatMap((pick) => {
      /** @type {NamedPoint & {metres: number} | undefined} */
      const park = parkOf.get(pick.c.venue.id);
      /** @type {Array<{id: string, lon: number, lat: number}>} */
      const list = [{ id: pick.c.venue.id, lon: pick.c.venue.lon, lat: pick.c.venue.lat }];
      if (park) list.push({ id: `park:${pick.c.venue.id}`, lon: park.lon, lat: park.lat });
      return list;
    }),
  }, moment.date);
  timings.detail = Date.now() - started;
  /** @type {Array<'A' | 'B' | 'C'>} */
  const keys = ['A', 'B', 'C'];
  base.plans = picks.map((pick, i) => {
    /** @type {{c: Candidate, arrive: number, eatStart: number, walkOnly: boolean, leaveBy: LeaveBy}} */
    const item = /** @type {{c: Candidate, arrive: number, eatStart: number, walkOnly: boolean, leaveBy: LeaveBy}} */ (usable.find((entry) => entry.c.venue.id === pick.c.venue.id));
    /** @type {TripPlan | null} */
    const journey = detail && detail.plans ? detail.plans[pick.c.venue.id] || null : null;
    /** @type {number} */
    const arrive = journey && !item.walkOnly ? journey.arrive : item.arrive;
    /** @type {number} */
    const eatStart = Math.max(arrive, moment.eatAt);
    /** @type {number} */
    const eatEnd = eatStart + EAT_MINUTES;
    /** @type {(NamedPoint & {metres: number}) | undefined} */
    const green = parkOf.get(pick.c.venue.id);
    /** @type {ParkStop | null} */
    const park = green ? { name: green.name, lon: green.lon, lat: green.lat, walk: Math.max(1, Math.round((green.metres * 1.3) / 80)), arrive: 0, leave: 0 } : null;
    if (park) {
      park.arrive = eatEnd + park.walk;
      park.leave = park.arrive + PARK_MINUTES;
    }
    /** @type {string} */
    const from = park ? `park:${pick.c.venue.id}` : pick.c.venue.id;
    /** @type {Array<HomeWay | null>} */
    const ways = homeStops.map((_, h) => (detail && detail.homes && detail.homes[h] ? detail.homes[h][from] || null : null));
    /** @type {LeaveBy} */
    let leaveBy = homes.length ? (park ? leaveByOf(ways, check, park.arrive, PARK_MINUTES) : leaveByOf(ways, check, eatStart)) : item.leaveBy;
    if (homes.length && park && leaveBy.status !== 'ok' && check.ok) {
      /* no time for the park before the last train: the plan keeps the venue's own leave-by and drops the park */
      leaveBy = leaveByOf(homeStops.map((_, h) => (detail.homes[h] ? detail.homes[h][pick.c.venue.id] || null : null)), check, eatStart);
    }
    /** @type {boolean} */
    const parkKept = Boolean(park) && (!homes.length || !check.ok || leaveBy.ways === ways);
    /** @type {Plan} */
    const plan = {
      key: keys[i], label: pick.label, venue: pick.c.venue, candidate: pick.c,
      depart: journey && !item.walkOnly ? journey.depart : moment.depart,
      arrive, eatStart, eatEnd,
      minutes: journey && !item.walkOnly ? journey.minutes : pick.c.minutes,
      walkOnly: item.walkOnly, journey,
      park: parkKept ? park : null,
      leaveBy,
      homeWay: leaveBy.status === 'ok' ? leaveBy.ways[leaveBy.whose] || null : null,
      caveats: [], facts: [], score: scoreOf(pick.c), info: infoOf(pick.c),
    };
    /** @type {{facts: Fact[], caveats: string[]}} */
    const made = factsOf(plan, { intent, profile, moment, check, feed: input.feed, today: input.today, osmDate: input.osmDate, homes });
    plan.facts = made.facts;
    plan.caveats = made.caveats;
    return plan;
  });
  /* the labels again with the minutes of the detailed journeys, so 最近 stays true */
  /** @type {Array<{label: 'nearest' | 'richest' | 'taste' | '', c: Candidate}>} */
  const named = nameThree(base.plans.map((plan) => ({ ...plan.candidate, minutes: plan.minutes })));
  base.plans = named.map((pick, i) => {
    /** @type {Plan} */
    const plan = /** @type {Plan} */ (base.plans.find((item) => item.venue.id === pick.c.venue.id));
    return { ...plan, key: keys[i], label: pick.label, candidate: pick.c };
  });
  /** @type {Plan[]} */
  const matching = base.plans.filter((plan) => cuisineTier(plan.candidate) === 0);
  base.places = [...new Set((matching.length ? matching : base.plans).map((plan) => (plan.venue.dep === '75' ? `75:${plan.venue.arr}` : `${plan.venue.dep}:${plan.venue.commune || ''}`)))];
  base.status = base.plans.length ? 'ok' : 'empty';
  return base;
}

/**
 * Parse the hours of a synthetic venue (for the checks in dev/; real venues come parsed from the store).
 * @param {string} raw An opening_hours value.
 * @returns {import('../osm-hours.js').Hours} The parsed hours.
 */
export function hoursOf(raw) {
  return parseHours(raw);
}
