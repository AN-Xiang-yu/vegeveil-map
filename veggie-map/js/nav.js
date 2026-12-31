/**
 * Pure helpers of the 怎么去 section of a real venue's page (js/ui/venue-nav.js): clock times, line badges, journey
 * summaries, the choice of journeys, the step list and the map lines of a journey. No DOM, no map, no clock: every
 * input is passed in, so dev/test-nav.mjs checks them in Node.
 *
 * Journeys are those of planTrip() in js/transit.js; walking routes and steps those of js/walk-route.js and
 * js/walk-steps.js.
 */
import { serviceDayFor, shiftDate } from './transit.js';
import { hoursAt } from './osm-hours.js';
import { addDays } from './holidays.js';
import { t, tn, currentLang, weekdayName, formatNumber, formatMinutes } from './i18n.js';

/**
 * @typedef {import('./transit.js').Journey} Journey
 * @typedef {import('./transit.js').TripPlan} TripPlan
 * @typedef {import('./transit.js').WalkLeg} WalkLeg
 * @typedef {import('./transit.js').RideLeg} RideLeg
 * @typedef {import('./transit.js').Route} Route
 * @typedef {import('./transit.js').DayChoice} DayChoice
 * @typedef {import('./walk-steps.js').WalkStep} WalkStep
 * @typedef {{text: string, bg: string, fg: string, mode: string, bus: boolean}} Badge A line badge: its words ("RER A",
 *   "M 1", "公交 38", "夜班 N12"), its colours (#rrggbb), the mode word ("RER", "地铁", "公交"...) and whether the line
 *   is a bus.
 * @typedef {{label: string, journey: Journey, chosen: boolean}} Choice One journey offered in the choice row.
 * @typedef {{kind: 'walk', minutes: number, meters: number, to: string, transfer: boolean} |
 *   {kind: 'ride', badge: Badge, headsign: string, board: string, boardTime: string, alight: string, alightTime: string,
 *   stops: string, minutes: number}} LegRow One row of the leg list, words ready to show.
 * @typedef {{type: 'FeatureCollection', features: Array<{type: 'Feature', properties: Record<string, string>,
 *   geometry: {type: 'LineString' | 'Point', coordinates: any}}>}} Lines
 */

/**
 * Up to this walk (metres), 看路线 opens on walking; beyond it, on public transport first.
 * @type {number}
 */
export const WALK_FIRST_METERS = 2000;

/**
 * Choose how 看路线 starts: walking for a short way, public transport first for a longer one.
 * @param {number} meters The walk to the venue, from the same origin as the rest of the page (distanceOf()).
 * @returns {'walk' | 'transit'} The tab to open on; walking when the distance is not known.
 */
export function routeMode(meters) {
  return Number.isFinite(meters) && meters > WALK_FIRST_METERS ? 'transit' : 'walk';
}

/**
 * Tell whether a venue will be open when the journey arrives, by its opening hours on the day of arrival (public
 * holidays and date rules count). An arrival after midnight falls on the next day.
 * @param {import('./osm-hours.js').Hours | undefined} hours The venue's parsed hours (venue.parsed).
 * @param {{year: number, month: number, day: number}} date The Paris date of the departure.
 * @param {number} arrive The arrival, in minutes after that date's midnight (1440 or more is the next day).
 * @returns {boolean | null} True open, false closed, null when the hours are not known or cannot be read, or when the
 *   arrival falls on a public holiday the hours say nothing about.
 */
export function openOnArrival(hours, date, arrive) {
  if (!hours || !hours.ok || !Number.isFinite(arrive)) return null;
  /** @type {number} */
  const days = Math.floor(arrive / 1440);
  /** @type {{year: number, month: number, day: number}} */
  const day = days ? addDays(date, days) : date;
  /** @type {number} */
  const weekday = (new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay() + 6) % 7;
  /** @type {import('./osm-hours.js').HoursState | null} */
  const state = hoursAt(hours, weekday, Math.round(arrive - days * 1440) % 1440, day);
  if (!state || (state.holiday && !state.special)) return null;
  return state.open;
}

/** Steps shown before the list is opened. @type {number} */
export const STEPS_SHOWN = 3;
/** Beyond this straight distance from the venue, the voice guide is not offered for the current fix (metres). @type {number} */
export const GUIDE_MAX = 5000;
/** Metres per degree of latitude (mean Earth radius 6371008.8 m). @type {number} */
const METRES_PER_DEGREE = (6371008.8 * Math.PI) / 180;
/** What every journey credits after the timetable's day. @type {string} */
export const TRANSIT_SOURCE = t('nav.source');
/** Words of the timetables of js/transit.js (serviceDay). @type {Record<string, string>} */
const SERVICE_WORDS = { weekday: t('nav.service.weekday'), saturday: t('nav.service.saturday'), sunday: t('nav.service.sunday') };
/** Words of the modes of the timetable (route.mode of js/transit.js). @type {Record<string, string>} */
const MODE_WORDS = { metro: t('mode.metro'), rer: t('mode.rer'), tram: t('mode.tram'), train: t('mode.train'), cable: t('mode.cable'), funicular: t('mode.funicular'), bus: t('mode.bus'), night: t('mode.bus') };

/**
 * Write minutes after midnight as a clock time; the next day wraps round.
 * @param {number} minutes Minutes after midnight, fractional allowed (1440 or more is the next day).
 * @returns {string} For example "09:05"; "" when the value is not a number.
 */
export function clockText(minutes) {
  if (!Number.isFinite(minutes)) return '';
  /** @type {number} */
  const whole = ((Math.floor(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(whole / 60)).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}`;
}

/**
 * Write a walking distance in short words: tens of metres, then kilometres with one decimal.
 * @param {number} meters Metres.
 * @returns {string} For example "450 米" or "1.2 公里".
 */
export function metersText(meters) {
  if (!Number.isFinite(meters)) return '';
  return meters < 950 ? t('fmt.meters', { n: formatNumber(Math.max(10, Math.round(meters / 10) * 10)) }) : t('fmt.km', { n: formatNumber(meters / 1000, 1) });
}

/**
 * Give the badge of a line: the way the network writes its lines, in its own colours.
 * @param {Route} route The line, as js/transit.js gives it.
 * @returns {Badge} For example {text: "RER A", bg: "#FF1400", fg: "#FFFFFF", mode: "RER", bus: false}; metro "M 1", tram
 *   "T3a", Transilien "Transilien H", other trains their short name ("TER"), bus "公交 38", Noctilien "夜班 N12".
 */
export function lineBadge(route) {
  /** @type {string} */
  const short = String(route.short || route.long || '').trim();
  /** @type {string} */
  const mode = String(route.mode || '');
  /** @type {string} */
  let text = short;
  if (mode === 'metro') text = `M ${short}`;
  else if (mode === 'rer') text = `RER ${short}`;
  else if (mode === 'train' && /^[A-Z]$/.test(short)) text = `Transilien ${short}`;
  else if (mode === 'cable') text = `Câble ${short}`;
  else if (mode === 'funicular') text = 'Funiculaire';
  else if (mode === 'bus') text = t('nav.badge.bus', { line: short });
  else if (mode === 'night') text = t('nav.badge.night', { line: short });
  return { text, bg: hexColor(route.color, '#5b6b62'), fg: hexColor(route.text, '#ffffff'), mode: MODE_WORDS[mode] || '', bus: mode === 'bus' || mode === 'night' };
}

/**
 * Keep a colour only when it is a plain #rrggbb.
 * @param {string} value The colour.
 * @param {string} spare The colour to use otherwise.
 * @returns {string} The colour.
 */
function hexColor(value, spare) {
  return /^#[0-9a-f]{6}$/i.test(String(value || '')) ? String(value).toUpperCase() : spare;
}

/**
 * Count the rides of a journey.
 * @param {Journey} journey The journey.
 * @returns {number} How many legs are rides.
 */
export function rideCount(journey) {
  return journey.legs.filter((leg) => leg.kind === 'ride').length;
}

/**
 * Say in one line how long a journey takes and how often it changes.
 * @param {Journey} journey The journey.
 * @returns {string} For example "32 分钟 · 换乘 1 次", "18 分钟 · 直达" or "12 分钟 · 步行".
 */
export function journeyLine(journey) {
  /** @type {number} */
  const rides = rideCount(journey);
  /** @type {string} */
  const how = !rides ? t('nav.walkOnly') : journey.transfers ? tn('nav.transfers', journey.transfers) : t('nav.direct');
  return t('nav.journey', { minutes: formatMinutes(journey.minutes), how });
}

/**
 * Tell whether two journeys are the same one.
 * @param {Journey | null} a One journey.
 * @param {Journey | null} b The other.
 * @returns {boolean} True when both leave and arrive at the same times with the same number of rides.
 */
export function sameJourney(a, b) {
  return Boolean(a && b && a.depart === b.depart && a.arrive === b.arrive && a.transfers === b.transfers && a.legs.length === b.legs.length);
}

/**
 * Name the journeys of a plan for the choice row: the recommended one first, then the others, fewest changes first.
 * @param {TripPlan} plan The plan.
 * @returns {Choice[]} One entry per journey with a ride; a single journey gives one entry "推荐"; empty when there
 *   is no ride at all.
 */
export function journeyChoices(plan) {
  /** @type {Journey[]} */
  const options = (plan.options || []).filter((journey) => rideCount(journey) > 0);
  if (!options.length) return [];
  /** @type {Journey} */
  const fastest = options[options.length - 1];
  /** @type {Journey} */
  const fewest = options[0];
  /** @type {Choice[]} */
  const choices = options.map((journey) => {
    /** @type {boolean} */
    const chosen = sameJourney(journey, plan);
    /** @type {string} */
    let label = journey.transfers ? tn('nav.transfers', journey.transfers) : t('nav.direct');
    if (journey === fastest && journey === fewest) label = t('nav.best');
    else if (journey === fastest) label = t('nav.fastest');
    else if (journey === fewest) label = journey.transfers ? t('nav.fewest') : t('nav.direct');
    return { label, journey, chosen };
  });
  return [...choices.filter((choice) => choice.chosen), ...choices.filter((choice) => !choice.chosen)];
}

/**
 * Turn the legs of a journey into rows with words ready to show. Walks under one minute between two rides of the
 * same station are kept: they are the change itself.
 * @param {Journey} journey The journey.
 * @returns {LegRow[]} One row per leg, in order.
 */
export function legRows(journey) {
  return journey.legs.map((leg) => {
    if (leg.kind === 'walk') return { kind: 'walk', minutes: leg.minutes, meters: leg.meters, to: leg.to.name, transfer: leg.transfer };
    return {
      kind: 'ride',
      badge: lineBadge(leg.route),
      headsign: leg.headsign,
      board: leg.board.name,
      boardTime: clockText(leg.board.time),
      alight: leg.alight.name,
      alightTime: clockText(leg.alight.time),
      stops: tn('nav.stops', leg.stops),
      minutes: leg.minutes,
    };
  });
}

/**
 * Say what a walking leg of a journey is.
 * @param {LegRow & {kind: 'walk'}} row The row.
 * @param {boolean} last True for the last leg (the walk to the venue).
 * @returns {string} For example "步行 6 分钟 · 450 米，到 Nation" or "步行 4 分钟到店".
 */
export function walkRowText(row, last) {
  /** @type {string} */
  const head = t('way.walk', { minutes: formatMinutes(row.minutes) });
  if (last) return t('nav.walk.last', { head, distance: metersText(row.meters) });
  if (row.transfer) return t('nav.walk.transfer', { head, to: row.to });
  return t('nav.walk.to', { head, distance: metersText(row.meters), to: row.to });
}

/**
 * Pick the steps shown in the step list.
 * @param {WalkStep[]} steps All steps.
 * @param {boolean} open True when the whole list is open.
 * @returns {{shown: WalkStep[], hidden: number}} The steps to show and how many stay hidden.
 */
export function stepsShown(steps, open) {
  if (open || steps.length <= STEPS_SHOWN + 1) return { shown: steps, hidden: 0 };
  return { shown: steps.slice(0, STEPS_SHOWN), hidden: steps.length - STEPS_SHOWN };
}

/**
 * Give the straight distance between two places.
 * @param {{lon: number, lat: number}} a One place.
 * @param {{lon: number, lat: number}} b The other.
 * @returns {number} Metres (equirectangular, fine at city scale).
 */
export function straightMeters(a, b) {
  /** @type {number} */
  const kx = METRES_PER_DEGREE * Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
  return Math.hypot((b.lon - a.lon) * kx, (b.lat - a.lat) * METRES_PER_DEGREE);
}

/**
 * Say why the voice guide cannot follow the position, from a geolocation error code.
 * @param {number} code The code of a GeolocationPositionError (1 denied, 2 unavailable, 3 timeout).
 * @returns {string} One short line.
 */
export function geoErrorText(code) {
  if (code === 1) return t('nav.geo.denied');
  if (code === 3) return t('nav.geo.timeout');
  return t('nav.geo.none');
}

/**
 * Build the map lines of a journey: each ride a line in its line colour, each walk a dashed line, and a dot at every
 * station where a ride starts or ends.
 * @param {Journey} journey The journey.
 * @returns {Lines} Features with properties kind ("ride", "walk" or "stop"), color (#rrggbb, rides and stops) and
 *   name (stops).
 */
export function journeyLines(journey) {
  /** @type {Lines} */
  const out = { type: 'FeatureCollection', features: [] };
  /** @type {Set<string>} */
  const seen = new Set();
  for (const leg of journey.legs) {
    if (!leg.coords || leg.coords.length < 2) continue;
    if (leg.kind === 'walk') {
      out.features.push({ type: 'Feature', properties: { kind: 'walk' }, geometry: { type: 'LineString', coordinates: leg.coords } });
      continue;
    }
    /** @type {Badge} */
    const badge = lineBadge(leg.route);
    out.features.push({ type: 'Feature', properties: { kind: 'ride', color: badge.bg }, geometry: { type: 'LineString', coordinates: leg.coords } });
    for (const stop of [leg.board, leg.alight]) {
      /** @type {string} */
      const key = `${stop.lon},${stop.lat}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.features.push({ type: 'Feature', properties: { kind: 'stop', color: badge.bg, name: stop.name }, geometry: { type: 'Point', coordinates: [stop.lon, stop.lat] } });
    }
  }
  return out;
}

/**
 * Build the map line of a walking route alone, for the voice guide's live route.
 * @param {Array<[number, number]>} coords The points of the route.
 * @returns {Lines} One feature of kind "path" (drawn solid, like the walking route).
 */
export function pathLines(coords) {
  return { type: 'FeatureCollection', features: coords.length > 1 ? [{ type: 'Feature', properties: { kind: 'path' }, geometry: { type: 'LineString', coordinates: coords } }] : [] };
}

/**
 * Name the timetable a date runs: 工作日, 周六, 周日, or 节假日（周日） on a French public holiday.
 * @param {string} date The Paris date, YYYY-MM-DD.
 * @returns {string} The words.
 */
export function serviceDayWords(date) {
  /** @type {DayChoice} */
  const choice = serviceDayFor(date);
  return choice.holiday ? t('nav.service.holiday') : SERVICE_WORDS[choice.serviceDay];
}

/**
 * Name the night of a date, whose late trips run after its midnight: its weekday ("周五夜间"), or 节假日（周日）夜间.
 * @param {string} date The Paris date of the evening, YYYY-MM-DD.
 * @returns {string} The words.
 */
function nightWords(date) {
  if (serviceDayFor(date).holiday) return t('nav.night', { day: t('nav.service.holiday') });
  /** @type {number} */
  const sundayFirst = new Date(`${date}T12:00:00Z`).getUTCDay();
  return t('nav.night', { day: weekdayName((sundayFirst + 6) % 7, currentLang() !== 'zh') });
}

/**
 * Say which planned timetable a journey uses, with the credit of the data: the date's own ("按周六计划时刻"), and the
 * night before when a ride is a late trip of the day before ("按周五夜间及周六计划时刻"), or the next day when a ride
 * runs after midnight on the next day's trips.
 * @param {string} date The Paris date of the departure, YYYY-MM-DD; "" when not known.
 * @param {Journey | null} [journey] The journey shown; left out before there is one.
 * @returns {string} For example "按周六计划时刻，非实时 · 数据：Île-de-France Mobilités（Licence Mobilités）", or
 *   "按节假日（周日）计划时刻，……" on a public holiday.
 */
export function timetableLine(date, journey) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return t('nav.timetablePlain', { source: TRANSIT_SOURCE });
  /** @type {Set<number>} */
  const days = new Set();
  for (const leg of journey ? journey.legs : []) {
    if (leg.kind === 'ride') days.add(Number(leg.day) || 0);
  }
  if (!days.size) days.add(0);
  /** @type {string[]} */
  const words = [];
  if (days.has(-1)) words.push(nightWords(shiftDate(date, -1)));
  if (days.has(0)) words.push(serviceDayWords(date));
  if (days.has(1)) words.push(t('nav.nextDay', { day: serviceDayWords(shiftDate(date, 1)) }));
  return t('nav.timetable', { days: words.join(t('nav.and')), source: TRANSIT_SOURCE });
}
