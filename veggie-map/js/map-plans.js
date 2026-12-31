/**
 * The planner's layer on the map: the three plans drawn at once. The focused plan's route is a 6 px line in its own
 * colour (rides solid, walks dotted) over a white edge, with A, B or C pins at its venue; the other routes are thin
 * ghosts, and a tap on one focuses it. While plans are shown the venue dots and pins of the map are dimmed (their
 * opacity is put back afterwards), and the camera fits all three routes once. The plan colours are the tokens
 * --plan-a, --plan-b and --plan-c of css/planner.css.
 *
 * Events: vm:plans {plans: PlanLine[], focus} draws (an empty list clears); vm:plan-focus {key} changes the focus;
 * this module sends vm:plan-pick {key} when a ghost route or a letter pin is tapped.
 */
import { mapInstance } from './map.js';
import { t } from './i18n.js';

/**
 * @typedef {{type: 'FeatureCollection', features: Array<{type: 'Feature', properties: Record<string, unknown>,
 *   geometry: {type: string, coordinates: any}}>}} Lines
 * @typedef {{key: 'A' | 'B' | 'C', name: string, lon: number, lat: number, lines: Lines}} PlanLine One plan as the map
 *   draws it: its letter, venue name and place, and the lines of the way there (js/nav.js journeyLines or pathLines).
 * @typedef {{on: Function, off: Function, getSource: Function, addSource: Function, addLayer: Function,
 *   getLayer: Function, getStyle: Function, setPaintProperty: Function, getPaintProperty: Function,
 *   setLayoutProperty: Function, getCanvasContainer: () => HTMLElement}} PlanMap
 */

/** The source of the routes. @type {string} */
const SOURCE = 'plan-routes';
/** The layers, bottom to top. @type {string[]} */
const LAYERS = ['plan-ghost-hit', 'plan-ghost', 'plan-edge', 'plan-ride', 'plan-walk'];
/** The venue layers dimmed while plans show, with the paint property and the dimmed value. @type {Array<[string, string, number]>} */
const DIMMED = [
  ['venue-dots', 'circle-opacity', 0.25],
  ['venue-dots', 'circle-stroke-opacity', 0.25],
  ['venue-pins', 'icon-opacity', 0.25],
  ['venue-pins', 'text-opacity', 0.3],
  ['venue-dots-shine', 'circle-opacity', 0],
  ['venue-dots-shadow', 'circle-opacity', 0],
];

/** What is drawn now. @type {{plans: PlanLine[], focus: string}} */
const shown = { plans: [], focus: 'A' };
/** The paint values before dimming, by layer and property. @type {Map<string, unknown>} */
const saved = new Map();
/** The letter pins on the map. @type {Array<{key: string, marker: {remove: () => void, getElement: () => HTMLElement}}>} */
let pins = [];
/** True once the ghost tap is wired. @type {boolean} */
let wired = false;
/** True while waiting for the style to load. @type {boolean} */
let waiting = false;

/**
 * Read a plan colour from the page's tokens.
 * @param {string} key A, B or C.
 * @returns {string} The colour.
 */
export function planColor(key) {
  /** @type {string} */
  const value = typeof document === 'undefined' ? '' : getComputedStyle(document.documentElement).getPropertyValue(`--plan-${key.toLowerCase()}`).trim();
  return value || '#1f8a52';
}

/**
 * Put the plans' lines in one collection: every line tagged with its plan's letter and whether it is focused.
 * @param {PlanLine[]} plans The plans.
 * @param {string} focus The focused plan's letter.
 * @returns {Lines} The lines (stops are left out: the letter pins mark the venues).
 */
export function planFeatures(plans, focus) {
  /** @type {Lines} */
  const out = { type: 'FeatureCollection', features: [] };
  for (const plan of plans) {
    for (const feature of plan.lines.features) {
      if (feature.geometry.type !== 'LineString') continue;
      out.features.push({ type: 'Feature', properties: { ...feature.properties, plan: plan.key, focus: plan.key === focus, color: planColor(plan.key) }, geometry: feature.geometry });
    }
  }
  return out;
}

/**
 * Build the layers: a wide invisible line that catches taps on ghosts, the ghosts, then the focused route's edge, its
 * rides and its walks.
 * @returns {object[]} The layers.
 */
function layers() {
  /** @type {unknown[]} */
  const focused = ['==', ['get', 'focus'], true];
  /** @type {unknown[]} */
  const ghost = ['==', ['get', 'focus'], false];
  return [
    { id: 'plan-ghost-hit', type: 'line', source: SOURCE, filter: ghost, paint: { 'line-color': '#000000', 'line-opacity': 0, 'line-width': 22 } },
    {
      id: 'plan-ghost', type: 'line', source: SOURCE, filter: ghost, layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['get', 'color'], 'line-opacity': 0.4, 'line-width': 3 },
    },
    {
      id: 'plan-edge', type: 'line', source: SOURCE, filter: focused, layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#ffffff', 'line-opacity': 0.95, 'line-width': 10 },
    },
    {
      id: 'plan-ride', type: 'line', source: SOURCE, filter: ['all', focused, ['!=', ['get', 'kind'], 'walk']], layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['get', 'color'], 'line-width': 6 },
    },
    {
      id: 'plan-walk', type: 'line', source: SOURCE, filter: ['all', focused, ['==', ['get', 'kind'], 'walk']], layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['get', 'color'], 'line-width': 6, 'line-dasharray': [0.1, 1.6] },
    },
  ];
}

/**
 * Add the source and layers once, under the venue dots.
 * @param {PlanMap} map The map.
 * @returns {boolean} True when they are there.
 */
function ensure(map) {
  if (map.getSource(SOURCE)) return true;
  /** @type {Array<{id: string}>} */
  const order = map.getStyle().layers || [];
  if (!order.length) return false;
  /** @type {{id: string} | undefined} */
  const dots = order.find((layer) => layer.id === 'venue-dots-shadow' || layer.id === 'venue-dots');
  map.addSource(SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  for (const layer of layers()) map.addLayer(layer, dots ? dots.id : undefined);
  if (!wired) {
    wired = true;
    map.on('click', 'plan-ghost-hit', (/** @type {{features?: Array<{properties: {plan?: string}}>}} */ event) => {
      /** @type {string} */
      const key = event.features && event.features[0] ? String(event.features[0].properties.plan || '') : '';
      if (key) document.dispatchEvent(new CustomEvent('vm:plan-pick', { detail: { key } }));
    });
  }
  return true;
}

/**
 * Dim the venue layers, or put their paint back.
 * @param {PlanMap} map The map.
 * @param {boolean} dim True to dim.
 * @returns {void}
 */
function dimVenues(map, dim) {
  for (const [layer, property, value] of DIMMED) {
    if (!map.getLayer(layer)) continue;
    /** @type {string} */
    const key = `${layer}|${property}`;
    if (dim) {
      if (!saved.has(key)) saved.set(key, map.getPaintProperty(layer, property));
      map.setPaintProperty(layer, property, value);
    } else if (saved.has(key)) {
      map.setPaintProperty(layer, property, saved.get(key) === undefined ? null : saved.get(key));
      saved.delete(key);
    }
  }
  /** @type {HTMLElement | null} */
  const host = document.getElementById('map');
  if (host) {
    if (dim) host.dataset.planning = 'true';
    else delete host.dataset.planning;
  }
}

/**
 * Place the letter pins at the venues, the focused one on top.
 * @returns {void}
 */
function syncPins() {
  for (const pin of pins) pin.marker.remove();
  pins = [];
  /** @type {any} */
  const gl = /** @type {any} */ (window).maplibregl;
  /** @type {PlanMap | null} */
  const map = /** @type {PlanMap | null} */ (/** @type {unknown} */ (mapInstance()));
  if (!gl || !map) return;
  for (const plan of shown.plans) {
    /** @type {HTMLButtonElement} */
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'plan-pin';
    button.dataset.key = plan.key;
    button.dataset.focus = String(plan.key === shown.focus);
    button.style.setProperty('--pin-color', planColor(plan.key));
    button.textContent = plan.key;
    button.setAttribute('aria-label', t('planner.pinLabel', { key: plan.key, name: plan.name }));
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      document.dispatchEvent(new CustomEvent('vm:plan-pick', { detail: { key: plan.key } }));
    });
    /** @type {{remove: () => void, getElement: () => HTMLElement, setLngLat: Function, addTo: Function}} */
    const marker = new gl.Marker({ element: button, anchor: 'bottom' }).setLngLat([plan.lon, plan.lat]).addTo(map);
    pins.push({ key: plan.key, marker });
  }
}

/**
 * Draw what is shown now: the lines, the pins, the dimming.
 * @param {boolean} frame True to fit the camera to all the routes.
 * @returns {void}
 */
function draw(frame) {
  /** @type {PlanMap | null} */
  const map = /** @type {PlanMap | null} */ (/** @type {unknown} */ (mapInstance()));
  if (!map) return;
  if (!ensure(map)) {
    if (!waiting) {
      waiting = true;
      map.on('idle', function again() {
        map.off('idle', again);
        waiting = false;
        draw(frame);
      });
    }
    return;
  }
  /** @type {{setData: (data: Lines) => void}} */
  const source = map.getSource(SOURCE);
  source.setData(planFeatures(shown.plans, shown.focus));
  dimVenues(map, shown.plans.length > 0);
  syncPins();
  if (frame && shown.plans.length) {
    /** @type {Array<{lon: number, lat: number}>} */
    const spots = [];
    for (const plan of shown.plans) {
      spots.push({ lon: plan.lon, lat: plan.lat });
      for (const feature of plan.lines.features) {
        if (feature.geometry.type !== 'LineString') continue;
        /** @type {Array<[number, number]>} */
        const coords = feature.geometry.coordinates;
        /** @type {number} */
        const step = Math.max(1, Math.floor(coords.length / 12));
        for (let i = 0; i < coords.length; i += step) spots.push({ lon: coords[i][0], lat: coords[i][1] });
        spots.push({ lon: coords[coords.length - 1][0], lat: coords[coords.length - 1][1] });
      }
    }
    document.dispatchEvent(new CustomEvent('vm:place-fit', { detail: { spots } }));
  }
}

/**
 * Start listening to the planner.
 * @returns {void}
 */
export function init() {
  document.addEventListener('vm:plans', (event) => {
    /** @type {{plans?: PlanLine[], focus?: string} | null} */
    const detail = /** @type {CustomEvent} */ (event).detail;
    shown.plans = detail && Array.isArray(detail.plans) ? detail.plans : [];
    shown.focus = detail && detail.focus ? String(detail.focus) : 'A';
    draw(shown.plans.length > 0);
  });
  document.addEventListener('vm:plan-focus', (event) => {
    /** @type {{key?: string} | null} */
    const detail = /** @type {CustomEvent} */ (event).detail;
    if (!detail || !detail.key || detail.key === shown.focus) return;
    shown.focus = String(detail.key);
    draw(false);
  });
  document.addEventListener('vm:theme', () => {
    saved.clear();
    if (shown.plans.length) draw(false);
  });
}
