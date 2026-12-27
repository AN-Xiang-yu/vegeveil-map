/**
 * The new places of Overture on the map (data/freshness.json, newPlaces): places that Overture Maps files as vegan or
 * vegetarian restaurants and OpenStreetMap does not have. Nobody has confirmed them, so they are drawn apart from the
 * real venues' dots: a hollow ring of the look's --map-dot-pending on the paper colour, the same size at every kind,
 * with no light and no shadow. They are on the map only while 也显示待确认的新店 is on (they are then in the results).
 * js/map.js builds the style, feeds the rows and repaints through the functions here.
 */
import { isPending } from './store.js';

/**
 * @typedef {import('./store.js').VenueRow} VenueRow
 * @typedef {{type: 'FeatureCollection', features: object[]}} FeatureCollection
 * @typedef {{id: string, type: string, source: string, paint: Record<string, unknown>}} PendingLayer
 * @typedef {{dots: {edge: string, pending: string}}} PendingLook The colours of the look the layers use: the paper
 *   (dots.edge) for the inside of the ring, dots.pending for the ring.
 * @typedef {{getLayer: (id: string) => unknown, getSource: (id: string) => unknown,
 *   setPaintProperty: (layer: string, name: string, value: unknown) => void}} PendingMap The parts of the MapLibre map
 *   used here.
 */

/** The source of the new places' rings: one point per listed new place. @type {string} */
export const PENDING_DOTS = 'pending-dots';
/** The invisible, larger circle under the rings that catches taps on them. @type {string} */
export const PENDING_HIT = 'pending-dots-hit';

/**
 * Give the radius of the rings as a style expression, larger with the zoom: as large as the dots of the vegan and
 * vegetarian places, so a ring reads as a place of the same weight, only not confirmed.
 * @returns {unknown[]} The expression.
 */
function ringRadius() {
  return ['interpolate', ['linear'], ['zoom'], 11, 3.8, 14, 5, 17, 6.6];
}

/**
 * Give the width of the rings' line as a style expression, larger with the zoom.
 * @returns {unknown[]} The expression.
 */
function ringWidth() {
  return ['interpolate', ['linear'], ['zoom'], 11, 1.6, 14, 2.2, 17, 2.8];
}

/**
 * Add the source and the two layers of the new places to a style being built: the tap layer and the rings, above
 * the real venues' dots.
 * @param {Record<string, object>} sources The style's sources; the source of the rings is added.
 * @param {object[]} layers The style's layers, in drawing order; the two layers are added at the end.
 * @param {PendingLook} current The look.
 * @returns {void}
 */
export function addPendingLayers(sources, layers, current) {
  sources[PENDING_DOTS] = { type: 'geojson', data: { type: 'FeatureCollection', features: [] } };
  /** @type {PendingLayer[]} */
  const added = [
    {
      id: PENDING_HIT, type: 'circle', source: PENDING_DOTS,
      paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 7, 15, 13], 'circle-color': '#000000', 'circle-opacity': 0.01, 'circle-pitch-alignment': 'map' },
    },
    {
      id: PENDING_DOTS, type: 'circle', source: PENDING_DOTS,
      paint: {
        'circle-radius': ringRadius(),
        'circle-color': current.dots.edge,
        'circle-opacity': 0.92,
        'circle-stroke-width': ringWidth(),
        'circle-stroke-color': current.dots.pending,
        'circle-stroke-opacity': 1,
        'circle-pitch-alignment': 'map',
      },
    },
  ];
  layers.push(...added);
}

/**
 * Hand the listed new places to their layer; the other rows are left to the real venues' dots.
 * @param {PendingMap | null} map The map, or null before it exists.
 * @param {VenueRow[]} rows The listed rows with a place (of every kind).
 * @returns {void}
 */
export function feedPending(map, rows) {
  /** @type {{setData: (content: FeatureCollection) => void} | undefined} */
  const source = map ? /** @type {{setData: (content: FeatureCollection) => void} | undefined} */ (map.getSource(PENDING_DOTS)) : undefined;
  if (!source) return;
  /** @type {FeatureCollection} */
  const content = {
    type: 'FeatureCollection',
    features: rows.filter((row) => isPending(row.venue)).map((row) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [row.venue.lon, row.venue.lat] },
      properties: { id: row.venue.id },
    })),
  };
  source.setData(content);
}

/**
 * Paint the rings again in the colours of a new look.
 * @param {PendingMap | null} map The map, or null before it exists.
 * @param {PendingLook} current The look.
 * @returns {void}
 */
export function repaintPending(map, current) {
  if (!map || !map.getLayer(PENDING_DOTS)) return;
  map.setPaintProperty(PENDING_DOTS, 'circle-color', current.dots.edge);
  map.setPaintProperty(PENDING_DOTS, 'circle-stroke-color', current.dots.pending);
}
