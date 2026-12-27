/**
 * Read a SIRI Lite stop-monitoring answer of PRIM (JSON) into the compact shape the app shows. The layout follows
 * the PRIM documentation of the "Prochains passages" API (pages listed in README.md): Siri.ServiceDelivery
 * .StopMonitoringDelivery[].MonitoredStopVisit[].MonitoredVehicleJourney.MonitoredCall. In the JSON form of SIRI Lite
 * many texts are wrapped, either as {value: "..."} or as a list of such objects ([{value: "..."}]); textOf accepts all
 * three shapes so a change between them does not break the parser.
 */

/**
 * @typedef {{line: string, direction: string, expected: string, aimed: string | null, status: string}} Departure One
 *   next departure: the line (GTFS route id, for example IDFM:C01371), the destination shown, the expected time, the
 *   timetable time when given, and the status (onTime, delayed, cancelled, ... or unknown).
 * @typedef {{stop: string, at: string, departures: Departure[]}} Departures
 */

/**
 * The most departures returned for one stop.
 * @type {number}
 */
export const MAX_DEPARTURES = 20;
/**
 * A departure whose expected time is this many milliseconds before the answer's time is dropped as gone.
 * @type {number}
 */
const GONE_MS = 60000;

/**
 * Read a text out of a SIRI Lite value: a string, {value}, or a list whose first item is either.
 * @param {unknown} value The raw value.
 * @returns {string} The text, or '' when there is none.
 */
export function textOf(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.length ? textOf(value[0]) : '';
  if (value && typeof value === 'object' && 'value' in value) return textOf(/** @type {{value: unknown}} */ (value).value);
  return '';
}

/**
 * Turn a SIRI line reference into the GTFS route id of the IDFM feed: STIF:Line::C01742: becomes IDFM:C01742.
 * @param {string} ref The LineRef text.
 * @returns {string} The route id, or the text unchanged when it has another shape.
 */
export function lineId(ref) {
  /** @type {RegExpMatchArray | null} */
  const match = /^STIF:Line::([A-Za-z0-9]+):$/.exec(ref);
  return match ? `IDFM:${match[1]}` : ref;
}

/**
 * Turn the stop id the app sends into a PRIM MonitoringRef. Accepted: STIF:StopPoint:Q:<n>: (a platform),
 * STIF:StopArea:SP:<n>: (a stop area), and the GTFS forms IDFM:<n> and IDFM:monomodalStopPlace:<n>.
 * @param {unknown} stop The stop id from the query.
 * @returns {string | null} The MonitoringRef, or null when the id has an unknown shape.
 */
export function monitoringRef(stop) {
  if (typeof stop !== 'string' || stop.length > 64) return null;
  if (/^STIF:StopPoint:Q:\d{1,9}:$/.test(stop) || /^STIF:StopArea:SP:\d{1,9}:$/.test(stop)) return stop;
  /** @type {RegExpMatchArray | null} */
  const quay = /^IDFM:(\d{1,9})$/.exec(stop);
  if (quay) return `STIF:StopPoint:Q:${quay[1]}:`;
  /** @type {RegExpMatchArray | null} */
  const area = /^IDFM:monomodalStopPlace:(\d{1,9})$/.exec(stop);
  if (area) return `STIF:StopArea:SP:${area[1]}:`;
  return null;
}

/**
 * Read a time text as an ISO time, or null when it is missing or not a date.
 * @param {unknown} value The raw value.
 * @returns {string | null} The time in ISO form (UTC).
 */
function timeOf(value) {
  /** @type {string} */
  const text = textOf(value);
  if (!text) return null;
  /** @type {number} */
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Read one MonitoredStopVisit into a departure.
 * @param {unknown} visit The raw visit.
 * @returns {Departure | null} The departure, or null when it has no line or no time.
 */
export function departureOf(visit) {
  if (!visit || typeof visit !== 'object') return null;
  /** @type {Record<string, any>} */
  const journey = /** @type {Record<string, any>} */ (visit).MonitoredVehicleJourney || {};
  /** @type {Record<string, any>} */
  const call = journey.MonitoredCall || {};
  /** @type {string} */
  const line = lineId(textOf(journey.LineRef));
  /** @type {string | null} */
  const expected = timeOf(call.ExpectedDepartureTime) || timeOf(call.ExpectedArrivalTime) || timeOf(call.AimedDepartureTime) || timeOf(call.AimedArrivalTime);
  if (!line || !expected) return null;
  return {
    line,
    direction: textOf(call.DestinationDisplay) || textOf(journey.DestinationName) || textOf(journey.DirectionName),
    expected,
    aimed: timeOf(call.AimedDepartureTime) || timeOf(call.AimedArrivalTime),
    status: textOf(call.DepartureStatus) || textOf(call.ArrivalStatus) || 'unknown',
  };
}

/**
 * Read a whole stop-monitoring answer.
 * @param {unknown} json The decoded answer of PRIM.
 * @param {string} stop The stop id the app asked for (echoed back).
 * @param {Date} now The time of the request, used when the answer has no timestamp.
 * @returns {Departures} The departures, soonest first, at most MAX_DEPARTURES, without those already gone.
 */
export function parseStopMonitoring(json, stop, now) {
  /** @type {Record<string, any>} */
  const delivery = (json && typeof json === 'object' && /** @type {Record<string, any>} */ (json).Siri && /** @type {Record<string, any>} */ (json).Siri.ServiceDelivery) || {};
  /** @type {unknown[]} */
  const parts = Array.isArray(delivery.StopMonitoringDelivery) ? delivery.StopMonitoringDelivery : delivery.StopMonitoringDelivery ? [delivery.StopMonitoringDelivery] : [];
  /** @type {string} */
  const at = timeOf(delivery.ResponseTimestamp) || now.toISOString();
  /** @type {number} */
  const atMs = Date.parse(at);
  /** @type {Departure[]} */
  const departures = [];
  for (const part of parts) {
    /** @type {unknown} */
    const visits = part && typeof part === 'object' ? /** @type {Record<string, unknown>} */ (part).MonitoredStopVisit : null;
    if (!Array.isArray(visits)) continue;
    for (const visit of visits) {
      /** @type {Departure | null} */
      const departure = departureOf(visit);
      if (departure && Date.parse(departure.expected) >= atMs - GONE_MS) departures.push(departure);
    }
  }
  departures.sort((a, b) => a.expected.localeCompare(b.expected));
  return { stop, at, departures: departures.slice(0, MAX_DEPARTURES) };
}
