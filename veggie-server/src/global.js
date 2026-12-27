/**
 * Read a whole-network SIRI Lite answer of PRIM into an index stop -> next departures, and turn that index into the
 * ready-to-send entries of the snapshot (departures as a JSON text plus a short hash for the ETag).
 *
 * Two layouts are accepted, so the global URL can point at either PRIM service:
 * - EstimatedTimetable: Siri.ServiceDelivery.EstimatedTimetableDelivery[].EstimatedJourneyVersionFrame[]
 *   .EstimatedVehicleJourney[].EstimatedCalls.EstimatedCall[] (one journey, many stops);
 * - StopMonitoring: Siri.ServiceDelivery.StopMonitoringDelivery[].MonitoredStopVisit[] (one stop, one journey).
 * The field names follow the SIRI 2.0 standard as PRIM documents it; they were not checked on a real answer yet.
 */

/**
 * @typedef {import('./siri.js').Departure} Departure
 * @typedef {{at: string, stops: Map<string, Departure[]>, visits: number}} GlobalIndex The time of the answer, the
 *   departures of each stop ref (soonest first, at most maxPerStop), and the number of calls read.
 * @typedef {[string, string, string]} RawEntry One stop of the snapshot: its ref, its departures as JSON, and their
 *   hash.
 */

import { createHash } from 'node:crypto';
import { textOf, lineId, departureOf, MAX_DEPARTURES } from './siri.js';

/**
 * A departure whose expected time is this many milliseconds before the answer's time is dropped as gone.
 * @type {number}
 */
const GONE_MS = 60000;

/**
 * Read a time value as epoch milliseconds.
 * @param {unknown} value The raw value.
 * @returns {number} The time, or NaN when missing or malformed.
 */
function msOf(value) {
  /** @type {string} */
  const text = textOf(value);
  return text ? Date.parse(text) : NaN;
}

/**
 * Turn one EstimatedCall of a journey into a departure.
 * @param {Record<string, any>} journey The EstimatedVehicleJourney.
 * @param {string} line The GTFS route id of the journey.
 * @param {Record<string, any>} call The EstimatedCall.
 * @returns {Departure | null} The departure, or null without line or time.
 */
export function departureOfCall(journey, line, call) {
  /** @type {number} */
  let expected = msOf(call.ExpectedDepartureTime);
  if (!Number.isFinite(expected)) expected = msOf(call.ExpectedArrivalTime);
  /** @type {number} */
  let aimed = msOf(call.AimedDepartureTime);
  if (!Number.isFinite(aimed)) aimed = msOf(call.AimedArrivalTime);
  if (!Number.isFinite(expected)) expected = aimed;
  if (!line || !Number.isFinite(expected)) return null;
  return {
    line,
    direction: textOf(call.DestinationDisplay) || textOf(journey.DestinationName) || textOf(journey.DirectionName),
    expected: new Date(expected).toISOString(),
    aimed: Number.isFinite(aimed) ? new Date(aimed).toISOString() : null,
    status: textOf(call.DepartureStatus) || textOf(call.ArrivalStatus) || 'unknown',
  };
}

/**
 * Give a value as a list: itself when it is one, [value] when it is a single object, [] otherwise.
 * @param {unknown} value The raw value.
 * @returns {any[]} The list.
 */
function listOf(value) {
  if (Array.isArray(value)) return value;
  return value && typeof value === 'object' ? [value] : [];
}

/**
 * Read a whole-network answer into an index.
 * @param {unknown} json The decoded answer.
 * @param {number} nowMs The current time, used when the answer has no timestamp.
 * @param {Map<string, string>} [areas] Optional quay ref -> stop area ref, so area refs get the departures of their
 *   quays too.
 * @param {number} [maxPerStop] The most departures kept per stop.
 * @returns {GlobalIndex} The index.
 */
export function indexGlobal(json, nowMs, areas, maxPerStop = MAX_DEPARTURES) {
  /** @type {Record<string, any>} */
  const delivery = (json && typeof json === 'object' && /** @type {Record<string, any>} */ (json).Siri && /** @type {Record<string, any>} */ (json).Siri.ServiceDelivery) || {};
  /** @type {number} */
  const stamp = msOf(delivery.ResponseTimestamp);
  /** @type {number} */
  const atMs = Number.isFinite(stamp) ? stamp : nowMs;
  /** @type {Map<string, Departure[]>} */
  const stops = new Map();
  /** @type {number} */
  let visits = 0;

  /**
   * Add a departure to a stop (and to its area when known), unless it is already gone.
   * @param {string} ref The stop ref.
   * @param {Departure | null} departure The departure.
   * @returns {void}
   */
  function add(ref, departure) {
    if (!ref || !departure || Date.parse(departure.expected) < atMs - GONE_MS) return;
    visits += 1;
    /** @type {Departure[] | undefined} */
    let list = stops.get(ref);
    if (!list) stops.set(ref, (list = []));
    list.push(departure);
    /** @type {string | undefined} */
    const area = areas && areas.get(ref);
    if (area) {
      /** @type {Departure[] | undefined} */
      let areaList = stops.get(area);
      if (!areaList) stops.set(area, (areaList = []));
      areaList.push(departure);
    }
  }

  for (const part of listOf(delivery.EstimatedTimetableDelivery)) {
    for (const frame of listOf(part.EstimatedJourneyVersionFrame)) {
      for (const journey of listOf(frame.EstimatedVehicleJourney)) {
        /** @type {string} */
        const line = lineId(textOf(journey.LineRef));
        /** @type {any[]} */
        const calls = listOf(journey.EstimatedCalls && journey.EstimatedCalls.EstimatedCall);
        for (const call of calls) {
          if (call && typeof call === 'object') add(textOf(call.StopPointRef), departureOfCall(journey, line, call));
        }
      }
    }
  }
  for (const part of listOf(delivery.StopMonitoringDelivery)) {
    for (const visit of listOf(part.MonitoredStopVisit)) add(textOf(visit.MonitoringRef), departureOf(visit));
  }
  for (const list of stops.values()) {
    list.sort((a, b) => (a.expected < b.expected ? -1 : a.expected > b.expected ? 1 : 0));
    if (list.length > maxPerStop) list.length = maxPerStop;
  }
  return { at: new Date(atMs).toISOString(), stops, visits };
}

/**
 * Give the short hash used in ETags.
 * @param {string} text The text to hash.
 * @returns {string} 16 characters of base64url SHA-1.
 */
export function shortHash(text) {
  return createHash('sha1').update(text).digest('base64url').slice(0, 16);
}

/**
 * Turn departures into the ready-to-send entry of one stop.
 * @param {string} ref The stop ref.
 * @param {Departure[]} departures The departures.
 * @returns {RawEntry} The entry.
 */
export function rawEntry(ref, departures) {
  /** @type {string} */
  const json = JSON.stringify(departures);
  return [ref, json, shortHash(json)];
}

/**
 * Turn an index into the entries of the snapshot.
 * @param {GlobalIndex} index The index.
 * @returns {RawEntry[]} One entry per stop.
 */
export function entriesOf(index) {
  /** @type {RawEntry[]} */
  const entries = [];
  for (const [ref, departures] of index.stops) entries.push(rawEntry(ref, departures));
  return entries;
}

/**
 * Read a stop-areas file: JSON {"STIF:StopArea:SP:<n>:": ["STIF:StopPoint:Q:<m>:", ...]} (see jobs/stop_areas.py).
 * @param {string} text The file content.
 * @returns {Map<string, string>} quay ref -> area ref.
 */
export function areasOf(text) {
  /** @type {Map<string, string>} */
  const byQuay = new Map();
  /** @type {unknown} */
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object') return byQuay;
  for (const [area, quays] of Object.entries(/** @type {Record<string, unknown>} */ (data))) {
    if (!Array.isArray(quays)) continue;
    for (const quay of quays) if (typeof quay === 'string') byQuay.set(quay, area);
  }
  return byQuay;
}
