/**
 * The user's own saved places on the map (js/places.js): a bookmark in the list's colour with the place's name under
 * it, placed under the same collision rules as the venues' compact pins (a label that does not fit is dropped, the
 * bookmark stays), and above them in priority. A venue that is saved shows its bookmark instead of its own badge.
 * While 在地图上只看这个列表 is on, only that list's bookmarks show and the venues are hidden. js/map.js builds the
 * style, feeds the source and asks for the images through the functions here; the long press that drops a marker is
 * wired here too.
 */
import { markId, MARK_HEIGHT } from './pin-badges.js';
import { shortName } from './pin-labels.js';

/**
 * @typedef {import('./places.js').Places} Places
 * @typedef {import('./places.js').Place} Place
 * @typedef {{type: 'FeatureCollection', features: object[]}} FeatureCollection
 * @typedef {{getLayer: (id: string) => unknown, getSource: (id: string) => unknown,
 *   setFilter: (layer: string, filter: unknown) => void,
 *   setLayoutProperty: (layer: string, name: string, value: unknown) => void}} PlacesMap The parts of the MapLibre map
 *   used here.
 * @typedef {{lon: number, lat: number}} Spot
 */

/** The source of the bookmarks. @type {string} */
export const MY_PLACES = 'my-places';
/** The layer of the bookmarks and their names. @type {string} */
export const MY_PINS = 'my-places-pins';
/** Below this zoom the bookmarks show without their names. @type {number} */
const MARK_NAME_ZOOM = 12.5;
/** The icon inside the bookmark of each built-in list; the lists the user named get the bookmark icon. @type {Record<string, string>} */
export const LIST_ICONS = { want: 'flag', been: 'check', like: 'heart' };
/** How long a finger must rest on the map to drop a marker, in milliseconds. @type {number} */
export const LONG_PRESS_MS = 500;
/** How far the finger may move during the long press, in pixels. @type {number} */
const PRESS_SLOP = 10;

/**
 * Give the icon inside the bookmark of a list.
 * @param {string} listId The list's id.
 * @returns {string} An alias of js/icons.js.
 */
export function listIcon(listId) {
  return LIST_ICONS[listId] || 'bookmark';
}

/**
 * Add the source and the layer of the bookmarks to a style being built, at the end (on top of the venues' pins, so
 * a bookmark wins a collision with them).
 * @param {Record<string, object>} sources The style's sources.
 * @param {object[]} layers The style's layers, in drawing order.
 * @param {{inkColor: string, font: string[]}} current The ink of the labels and the font.
 * @returns {void}
 */
export function addPlaceLayers(sources, layers, current) {
  sources[MY_PLACES] = { type: 'geojson', data: { type: 'FeatureCollection', features: [] } };
  layers.push({
    id: MY_PINS, type: 'symbol', source: MY_PLACES,
    layout: {
      'icon-image': ['get', 'img'],
      'icon-anchor': 'bottom',
      'icon-offset': [0, 4],
      'icon-allow-overlap': true,
      'icon-ignore-placement': false,
      'icon-pitch-alignment': 'viewport',
      'icon-rotation-alignment': 'viewport',
      'text-field': ['step', ['zoom'], '', MARK_NAME_ZOOM, ['get', 'nm']],
      'text-font': current.font,
      'text-size': ['interpolate', ['linear'], ['zoom'], MARK_NAME_ZOOM, 11, 17, 12.5],
      'text-anchor': 'top',
      'text-offset': [0, 0.35],
      'text-max-width': 10,
      'text-padding': 2,
      'text-optional': true,
      'text-pitch-alignment': 'viewport',
      'text-rotation-alignment': 'viewport',
      'symbol-sort-key': ['get', 'r'],
    },
    paint: {
      'text-color': ['get', 'col'],
      'text-halo-color': '#ffffff',
      'text-halo-width': 1.6,
      'text-halo-blur': 0.4,
    },
  });
}

/**
 * Build the features of the bookmarks: every saved place with a position (or, for a venue that moved, its venue's
 * position), the draft marker being added, and only the list shown alone when one is.
 * @param {Places} model The saved places.
 * @param {(venueId: string) => {name: string, lon: number, lat: number} | null} venueOf Finds a venue by id.
 * @param {Spot | null} draft The marker being added, or null.
 * @param {string} draftName The name shown under the draft marker.
 * @returns {FeatureCollection} The features.
 */
export function placeFeatures(model, venueOf, draft, draftName) {
  /** @type {Map<string, string>} */
  const colors = new Map(model.lists.map((list) => [list.id, list.color]));
  /** @type {object[]} */
  const features = [];
  model.places.forEach((place, index) => {
    if (model.only && place.list !== model.only) return;
    /** @type {{name: string, lon: number, lat: number} | null} */
    const venue = place.venueId ? venueOf(place.venueId) : null;
    /** @type {number | null} */
    const lon = venue ? venue.lon : place.lon;
    /** @type {number | null} */
    const lat = venue ? venue.lat : place.lat;
    if (lon === null || lat === null || !Number.isFinite(lon) || !Number.isFinite(lat)) return;
    /** @type {string} */
    const color = colors.get(place.list) || '#56657a';
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [lon, lat] },
      properties: { pid: place.id, vid: venue ? place.venueId : '', img: markId(color, listIcon(place.list)), nm: shortName(place.name || (venue ? venue.name : ''), undefined, '...'), col: color, r: model.places.length - index },
    });
  });
  if (draft) {
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [draft.lon, draft.lat] },
      properties: { pid: '', vid: '', img: markId('draft', 'plus'), nm: shortName(draftName, undefined, '...'), col: '#56657a', r: -1 },
    });
  }
  return { type: 'FeatureCollection', features };
}

/**
 * Give the ids of the venues whose bookmark replaces their own badge (every saved venue that is drawn).
 * @param {Places} model The saved places.
 * @returns {string[]} The venue ids.
 */
export function savedVenueIds(model) {
  return model.places.filter((place) => place.venueId && (!model.only || place.list === model.only)).map((place) => place.venueId);
}

/**
 * Give the room a bookmark takes above its place, for the tap test: its height in CSS pixels.
 * @returns {number} Pixels.
 */
export function markReach() {
  return MARK_HEIGHT;
}

/**
 * Watch a map's canvas for a long press (one finger resting LONG_PRESS_MS without moving more than PRESS_SLOP) and
 * a right click, and call back with the point. A long press is also followed by the browser's own context menu on
 * some phones: one drop per second at most, and the lift that ends the press clicks nothing.
 * @param {HTMLElement} surface The canvas container.
 * @param {(point: {x: number, y: number}) => void} drop Called with the point in the container's pixels.
 * @returns {{quietClick: () => boolean}} Tells whether a click right now ends a long press (and should be ignored).
 */
export function watchLongPress(surface, drop) {
  /** @type {number} */
  let timer = 0;
  /** @type {{x: number, y: number} | null} */
  let start = null;
  /** @type {number} */
  let droppedAt = -Infinity;
  /** Whether the finger that is down made a drop (its lift must not click what the sheet put under it). @type {boolean} */
  let pressed = false;
  /**
   * Drop once at a point of the container (x, y): the second of two ways to say it within a second is ignored.
   * @type {(x: number, y: number) => void}
   */
  const fire = (x, y) => {
    if (performance.now() - droppedAt < 1000) return;
    droppedAt = performance.now();
    drop({ x, y });
  };
  /**
   * Stop waiting for the press.
   * @type {() => void}
   */
  const cancel = () => {
    window.clearTimeout(timer);
    timer = 0;
    start = null;
  };
  /**
   * Read a touch's point in the container's pixels.
   * @type {(touch: Touch) => {x: number, y: number}}
   */
  const pointOf = (touch) => {
    /** @type {DOMRect} */
    const box = surface.getBoundingClientRect();
    return { x: touch.clientX - box.left, y: touch.clientY - box.top };
  };
  surface.addEventListener('touchstart', (event) => {
    cancel();
    pressed = false;
    if (event.touches.length !== 1) return;
    start = pointOf(event.touches[0]);
    /** @type {{x: number, y: number}} */
    const at = start;
    timer = window.setTimeout(() => {
      timer = 0;
      start = null;
      if (navigator.vibrate) navigator.vibrate(15);
      pressed = true;
      fire(at.x, at.y);
    }, LONG_PRESS_MS);
  }, { passive: true });
  surface.addEventListener('touchmove', (event) => {
    if (!start) return;
    /** @type {{x: number, y: number}} */
    const now = pointOf(event.touches[0]);
    if (event.touches.length !== 1 || Math.hypot(now.x - start.x, now.y - start.y) > PRESS_SLOP) cancel();
  }, { passive: true });
  /* the lift after a drop: no click (the sheet that opened lies under the finger, and its backdrop closes it) */
  surface.addEventListener('touchend', (event) => {
    cancel();
    if (pressed && event.cancelable) event.preventDefault();
    pressed = false;
  }, { passive: false });
  surface.addEventListener('touchcancel', cancel, { passive: true });
  surface.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    cancel();
    /** @type {DOMRect} */
    const box = surface.getBoundingClientRect();
    fire(event.clientX - box.left, event.clientY - box.top);
  });
  /**
   * Tell whether a click right now ends a long press.
   * @type {() => boolean}
   */
  const quietClick = () => performance.now() - droppedAt < 700;
  return { quietClick };
}
