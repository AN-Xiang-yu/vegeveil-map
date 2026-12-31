/**
 * The interactive map of the prototype.
 *
 * A MapLibre GL base map of Greater Paris (Paris and the inner ring: departments 75, 92, 93 and 94) is drawn from
 * local data files, Paris from the City of Paris open data and the inner ring from OpenStreetMap (no tiles, nothing
 * from other hosts), and
 * painted with the --map-* theme tokens. On top of it stand HTML markers: one pin per venue of the current
 * results with the number of dishes that fit the user's diet (a small dot where pins would overlap, and for every
 * venue where nothing fits) and, once the user let the page read it, the user's own position. The markers stay upright when
 * the map leans or turns, and each one stands on a soft contact shadow. Markers far outside the view are taken off
 * the page until the camera comes near them. The module also fills the two map buttons (#map-tools) and the scope
 * line (#scope).
 *
 * Light 3D: the look decides how far the map leans away and turns (--map-pitch and --map-bearing on the root
 * element, in degrees). When the look leans the map, data/map/buildings.json is loaded (once; a missing file means
 * no buildings) and white building blocks rise from zoom 14 (--map-building, --map-building-opacity); towards the
 * edge of the area the file covers they sink into the ground. The flat looks set the same tokens to 0.
 *
 * Camera rule: the interface covers part of the map, so every camera move aims at the part that stays free
 * (freeBox(), built from the shell's mapPadding()). The MapLibre camera itself carries no padding: the offsets
 * are worked out here with the perspective camera MapLibre uses (lensOf, groundOf, screenOfGround), so that
 * easeTo, flyTo, jumpTo, fitting, the pan limits and the collision pass agree at any pitch and bearing.
 * Inside the free part, the scope line and the map buttons are measured too (measureChrome()), so a selected pin
 * and its name tag are never left under them. After a selection's camera move, checkFrame() checks the result as drawn
 * (the pin, its tag and the hop arc's top against the chips, the scope line, the sheet and the map buttons, measured
 * from the page) and corrects the camera when something is hidden (geometry in js/frame.js).
 * Pan limit: the ground in the middle of the free part stays on Greater Paris (inside the outline of the four
 * departments, once it has loaded; "the city" below means this whole area), and along each screen axis at most
 * OUTSIDE_SHARE of the free part shows what lies beyond the city box,
 * judged on screen (constrain(), which MapLibre calls for every camera change); maxBounds is the coarse outer fence.
 */
import { data, state, set, subscribe, results, passesFilters, rowOf, distanceOf, venueOf, formatMeters, FAR_WALK, nowParis, wayWord, routeTo, queryPlace, inQueryPlace, setHere, PARIS_CENTRE } from './store.js';
import { showVenue, mapPadding, onLayout, toast, isDesktop, setSheet } from './shell.js';
import { html, raw, mount, on, qs, qsa, reducedMotion } from './dom.js';
import { icon } from './icons.js';
import { avatar, avatarFoot } from './avatars.js';
import { KIND, realKindLabel } from './labels.js';
import { isPending } from './store.js';
import { eatCount, eatWords } from './store.js';
import { addPendingLayers, feedPending, repaintPending, PENDING_HIT } from './map-pending.js';
import { t, formatMinutes } from './i18n.js';
import { homeLabel } from './store.js';
import { askPosition, positionIfGranted } from './ui/venue-nav.js';
import { createHop, riseFor } from './map-hop.js';
import { frameShift, hopInset, tapsQuietUntil } from './frame.js';
import { pinIconOf, pinCategory, shortName, countPill, rankPins } from './pin-labels.js';
import { badgeId, readBadgeId, drawBadge, readMarkId, drawBookmark, BADGE_RATIO, BADGE_SIZE, BADGE_TOP, MARK_HEIGHT } from './pin-badges.js';
import { addPlaceLayers, placeFeatures as savedPlaceFeatures, savedVenueIds, watchLongPress, MY_PINS, MY_PLACES } from './map-places.js';
import { places } from './places.js';

/**
 * @typedef {import('./store.js').Venue} Venue
 * @typedef {import('./store.js').VenueRow} VenueRow
 * @typedef {{lng: number, lat: number}} LngLat
 * @typedef {{x: number, y: number}} Pixel
 * @typedef {{mx: number, my: number}} Spot
 * @typedef {{lng: number, lat: number, zoom: number, pitch?: number, bearing?: number}} View
 * @typedef {{pitch: number, bearing: number}} Lean
 * @typedef {{d: number, cosP: number, sinP: number, cosB: number, sinB: number}} Lens
 * @typedef {{west: number, south: number, east: number, north: number}} GeoBox
 * @typedef {{left: number, top: number, right: number, bottom: number}} Rect
 * @typedef {{top: number, right: number, bottom: number, left: number}} Insets
 * @typedef {'outside' | 'land' | 'green' | 'water' | 'road' | 'casing' | 'boundary' | 'label' | 'halo' | 'building'} ColorKey
 * @typedef {{colors: Record<ColorKey, string>, pin: number, pinSelected: number, lift: number, foot: number, lean: Lean,
 *   buildingOpacity: number, hop: boolean, dots: Record<DotKey, string>, dotShine: number}} Look
 * @typedef {'vegan' | 'vegetarian' | 'options' | 'optionsEdge' | 'edge' | 'nomatch' | 'route' | 'pending' | 'ink' | 'optionsRing' | 'pillInk'} DotKey
 * @typedef {{type: 'FeatureCollection', features: object[]}} FeatureCollection
 * @typedef {{t: 'arr' | 'quartier' | 'landmark' | 'commune', name: string, lon: number, lat: number, rank: number}} PlaceLabel
 * @typedef {{id: string, type: string, source?: string, minzoom?: number, maxzoom?: number, filter?: unknown[],
 *   layout?: Record<string, unknown>, paint: Record<string, unknown>}} StyleLayer
 * @typedef {{version: number, glyphs: string, light: Record<string, unknown>, sources: Record<string, object>, layers: StyleLayer[]}} MapStyle
 * @typedef {{center?: [number, number], zoom?: number, pitch?: number, bearing?: number, duration?: number, curve?: number}} CameraOptions
 * @typedef {{addTo: (map: MapLike) => MarkerLike, remove: () => MarkerLike, setLngLat: (at: [number, number]) => MarkerLike,
 *   setOffset: (offset: [number, number]) => MarkerLike}} MarkerLike
 * @typedef {{
 *   on: (type: string, listener: (event: any) => void) => MapLike,
 *   once: (type: string, listener: (event: any) => void) => MapLike,
 *   getZoom: () => number, getMinZoom: () => number, getCenter: () => LngLat, getPitch: () => number,
 *   getBearing: () => number, isMoving: () => boolean, unproject: (point: [number, number]) => LngLat,
 *   getSource: (id: string) => ({setData: (content: FeatureCollection) => void} | undefined),
 *   getLayer: (id: string) => (object | undefined),
 *   setPaintProperty: (layer: string, name: string, value: unknown) => MapLike,
 *   setLayoutProperty: (layer: string, name: string, value: unknown) => MapLike,
 *   getLayoutProperty: (layer: string, name: string) => unknown,
 *   setMaxBounds: (bounds: [[number, number], [number, number]]) => MapLike,
 *   setMinZoom: (zoom: number) => MapLike,
 *   jumpTo: (options: CameraOptions) => MapLike, easeTo: (options: CameraOptions) => MapLike,
 *   flyTo: (options: CameraOptions) => MapLike,
 *   project: (at: [number, number]) => {x: number, y: number},
 *   getCanvasContainer: () => HTMLElement
 * }} MapLike
 * @typedef {{Map: new (options: object) => MapLike, Marker: new (options: object) => MarkerLike,
 *   LngLat: new (lng: number, lat: number) => LngLat,
 *   addProtocol: (name: string, load: (request: {url: string}) => Promise<{data: ArrayBuffer}>) => void}} MapLibrary
 * @typedef {{id: string, venue: Venue, el: HTMLButtonElement, num: HTMLElement, tag: HTMLElement, marker: MarkerLike,
 *   mx: number, my: number, rank: number, seq: number, on: boolean, attached: boolean, dot: boolean, nomatch: boolean,
 *   selected: boolean, tab: boolean, count: number, label: string, tagWidth: number}} Pin
 * @typedef {{owner: string, x: number, y: number, r: number}} Disc
 * @typedef {{owner: string, left: number, top: number, right: number, bottom: number}} Slab
 * @typedef {{lo: number, hi: number}} Range
 */

/**
 * Every data file the map reads, in one place; the paths are relative to the page, like the store's.
 * (The glyph module is a static import at the top of this file.) buildings is optional: when it is missing,
 * the map simply has no buildings. The Paris files come from the City of Paris; the inner ring (departments 92, 93
 * and 94) has its own files from OpenStreetMap with the same schemas (communes, departments, greater-*), which go
 * into the same sources as the Paris ones; outline is the outline of all four departments (land fill and pan limit).
 * At start the map loads the Paris files, the outline and the departments; the inner-ring files (greater) follow
 * once the map has drawn itself (loadGreater), and the residential streets of the inner ring (streets: the index of
 * its tiles, greater-streets-C-R.json) only tile by tile, in view, from STREETS_ZOOM on (loadStreets).
 * @type {{arrondissements: string, departments: string, outline: string, water: string, green: string, roads: string, labels: string, buildings: string, streets: string, greater: {communes: string, water: string, green: string, roads: string, labels: string}}}
 */
const FILES = {
  arrondissements: 'data/map/arrondissements.json',
  departments: 'data/map/departments.json',
  outline: 'data/map/greater-outline.json',
  water: 'data/map/water.json',
  green: 'data/map/green.json',
  roads: 'data/map/roads.json',
  labels: 'data/map/labels.json',
  buildings: 'data/map/buildings.json',
  streets: 'data/map/greater-streets.json',
  greater: {
    communes: 'data/map/communes.json',
    water: 'data/map/greater-water.json',
    green: 'data/map/greater-green.json',
    roads: 'data/map/greater-roads.json',
    labels: 'data/map/greater-labels.json',
  },
};
/** The source of the residential streets of the inner ring (tiles loaded in view, see loadStreets). @type {string} */
const STREETS = 'streets';
/** From this zoom on the residential street tiles of the inner ring in view are loaded (Paris's own start at 13.5). @type {number} */
const STREETS_ZOOM = 13;
/**
 * The layers of the STREETS source. They stay hidden while the view touches no street tile, so a drag inside Paris
 * does not make MapLibre cut tiles for a source that has nothing there (see loadStreets).
 * @type {string[]}
 */
const STREET_LAYERS = ['street-minor-casing', 'street-minor', 'label-street-greater'];

/** Name of the protocol that serves label glyphs from vendor/glyphs/glyphs.js. @type {string} */
const GLYPH_PROTOCOL = 'vmglyph';
/** @type {string[]} */
const FONT = ['noto-sans-medium'];

/**
 * Theme tokens the map paint reads: [colour key, token, token used when the first one is missing].
 * @type {Array<[ColorKey, string, string]>}
 */
const TOKENS = [
  ['outside', '--map-outside', '--paper-3'],
  ['land', '--map-land', '--paper-2'],
  ['green', '--map-green', '--accent-soft'],
  ['water', '--map-water', '--line'],
  ['road', '--map-road', '--paper'],
  ['casing', '--map-road-casing', '--line'],
  ['boundary', '--map-boundary', '--line'],
  ['label', '--map-label', '--ink-3'],
  ['halo', '--map-label-halo', '--paper-2'],
  ['building', '--map-building', '--paper'],
];

/**
 * How much the tiles of the green, water and road sources are simplified (MapLibre's GeoJSON tolerance; its default
 * is 0.375) and how far a tile's shapes reach past its edge (default 128, in 1/4096 of a tile). With the inner ring
 * these sources hold several times more shapes; a leaning map shows tiles of low zoom towards the horizon, where the
 * extra detail cannot be seen but costs every frame of a drag.
 * @type {number}
 */
const TOLERANCE = 0.8;
/** @type {number} */
const TILE_BUFFER = 64;

/** Id of the layer of 3D buildings and of its source. @type {string} */
const BUILDINGS = 'buildings-3d';

/**
 * The real venues (OpenStreetMap) are many (about 2200 in Greater Paris): every listed one is a dot drawn by the GPU in these layers
 * (the source of the same name holds one point per venue), and only a capped set of them get a DOM pin.
 * @type {string}
 */
const DOTS = 'venue-dots';
/** The source of the walking route to the selected venue (js/walk-route.js). @type {string} */
const ROUTE = 'walk-route';
/** What the route source holds now: the venue id and the number of points, or empty. @type {string} */
let routeKey = '';
/** True while syncRoute() waits for the style to load. @type {boolean} */
let routeWaiting = false;
/** The invisible, larger circle layer under the dots that catches taps on them. @type {string} */
const DOT_HIT = 'venue-dots-hit';
/**
 * The compact pins of the real venues: a symbol layer on the dots' source, with a round jelly badge (js/pin-badges.js)
 * and beside it the name and, nearer in, a short grey category. MapLibre hides the pins and labels that would collide,
 * best rank first (symbol-sort-key, js/pin-labels.js rankPins), so the map stays calm at every zoom; the dots stay
 * under them for the places that lose.
 * @type {string}
 */
const PINS = 'venue-pins';
/** From this zoom on, pins show the name of the place. @type {number} */
const NAME_ZOOM = 14;
/** From this zoom on, pins also show the short category under the name. @type {number} */
const CATEGORY_ZOOM = 15;
/** From this zoom on, pins show their dish-count pill ("8道"). @type {number} */
const COUNT_ZOOM = 14.5;
/** Below this zoom, only vegan and vegetarian places get a pin; the others stay dots. @type {number} */
const OPTIONS_BADGE_ZOOM = 14;
/** Half the side of the square around a tap in which a pin or dot counts as tapped (a 44px target). @type {number} */
const TAP_REACH = 22;
/** The jelly layers of the dots: a soft shadow under each dot and a small light on its upper left. @type {string} */
const DOT_SHADOW = 'venue-dots-shadow';
/** @type {string} */
const DOT_SHINE = 'venue-dots-shine';
/**
 * Below this zoom the map shows the whole area or most of it (Greater Paris is about 30 km across): only the GPU dots
 * and the compact pins of the vegan and vegetarian places that have room, and the user's figure is drawn smaller without its ring
 * and its label 我 (data-far on the map element, css/map.css), which would cover half of Paris there.
 * @type {number}
 */
const FAR_VIEW_ZOOM = 11;
/**
 * On a phone, a zoom by hand below this zoom with the half sheet up drops the sheet to its peek height, and so does a
 * fit that ends below it: the whole area then gets the screen instead of a 190 pixel strip.
 * @type {number}
 */
const PEEK_ZOOM = 10.5;
/**
 * The colours of the GPU dots, read from the same tokens as the pins: [key, token, fallback token].
 * @type {Array<[DotKey, string, string]>}
 */
const DOT_TOKENS = [
  ['vegan', '--pin-vegan', '--accent'],
  ['vegetarian', '--pin-vegetarian', '--accent'],
  ['options', '--map-dot-options', '--pin-options'],
  /* a grey edge, not the ink of the options pins: the many dots of places with options must not outshine the fits
     (the jelly look gives them a soft mint body and edge instead, as little jelly beads) */
  ['optionsEdge', '--map-dot-options-edge', '--ink-3'],
  ['edge', '--paper', '--paper'],
  ['nomatch', '--map-nomatch', '--line'],
  /* the walking route: the look's own colour when it sets one, else its accent */
  ['route', '--map-route', '--accent'],
  /* the hollow rings of the new places of Overture, still to be confirmed (js/map-pending.js) */
  ['pending', '--map-dot-pending', '--ink-2'],
  /* the compact pins (js/pin-badges.js): the icon and label ink, the ring of a place with options, the pill's text */
  ['ink', '--pin-options-ink', '--ink'],
  ['optionsRing', '--accent-text', '--ink-2'],
  ['pillInk', '--accent-text', '--ink'],
];

/**
 * Where each colour goes: [layer id, paint property, colour key]. Used to build the style and to repaint it.
 * @type {Array<[string, string, ColorKey]>}
 */
const PAINT = [
  ['outside', 'background-color', 'outside'],
  ['land', 'fill-color', 'land'],
  ['green', 'fill-color', 'green'],
  ['water', 'fill-color', 'water'],
  ['boundary', 'line-color', 'boundary'],
  ['city-edge', 'line-color', 'boundary'],
  ['dep-edge', 'line-color', 'boundary'],
  ['road-minor-casing', 'line-color', 'casing'],
  ['road-mid-casing', 'line-color', 'casing'],
  ['road-major-casing', 'line-color', 'casing'],
  ['road-minor', 'line-color', 'road'],
  ['street-minor-casing', 'line-color', 'casing'],
  ['street-minor', 'line-color', 'road'],
  ['label-street-greater', 'text-color', 'label'],
  ['label-street-greater', 'text-halo-color', 'halo'],
  ['road-mid', 'line-color', 'road'],
  ['road-major', 'line-color', 'road'],
  [BUILDINGS, 'fill-extrusion-color', 'building'],
  ['label-street-minor', 'text-color', 'label'],
  ['label-street-minor', 'text-halo-color', 'halo'],
  ['label-street-mid', 'text-color', 'label'],
  ['label-street-mid', 'text-halo-color', 'halo'],
  ['label-street-major', 'text-color', 'label'],
  ['label-street-major', 'text-halo-color', 'halo'],
  ['label-quartier', 'text-color', 'label'],
  ['label-quartier', 'text-halo-color', 'halo'],
  ['label-landmark-minor', 'text-color', 'label'],
  ['label-landmark-minor', 'text-halo-color', 'halo'],
  ['label-landmark', 'text-color', 'label'],
  ['label-landmark', 'text-halo-color', 'halo'],
  ['label-arr', 'text-color', 'label'],
  ['label-arr', 'text-halo-color', 'halo'],
  ['label-commune', 'text-color', 'label'],
  ['label-commune', 'text-halo-color', 'halo'],
  ['label-commune-minor', 'text-color', 'label'],
  ['label-commune-minor', 'text-halo-color', 'halo'],
];

/**
 * The three road classes of the roads file (property c), thinnest first: the zoom from which the class is drawn,
 * the zoom from which its street names are shown (never below 15.5), and the line width in pixels at a few zooms.
 * @type {Array<{c: number, name: string, from: number, names: number, width: Array<[number, number]>}>}
 */
const ROADS = [
  { c: 3, name: 'minor', from: 13.5, names: 17, width: [[13.5, 0.3], [14, 0.6], [15, 1.3], [16, 2.6], [17, 4.6], [18, 8]] },
  { c: 2, name: 'mid', from: 12, names: 16.3, width: [[12, 0.4], [13, 0.8], [14, 1.5], [15, 2.6], [16, 4.2], [17, 7], [18, 12]] },
  { c: 1, name: 'major', from: 9, names: 15.5, width: [[9, 0.5], [12, 1.1], [14, 2.6], [15, 4], [16, 6.5], [17, 11], [18, 18]] },
];

/**
 * The bounding box of the outline of Greater Paris (data/map/greater-outline.json: Paris and the departments 92, 93
 * and 94). Panning stops when more than OUTSIDE_SHARE of the free part of the map would show what lies beyond this
 * box (per axis).
 * @type {GeoBox}
 */
const CITY = { west: 2.1457, south: 48.6876, east: 2.6158, north: 49.0124 };
/** @type {number} */
const OUTSIDE_SHARE = 0.3;
/** Ground closer to the camera than this many pixels counts as behind it, for the pan limit. @type {number} */
const NEAR = 60;
/** The four corners of the city box in Web Mercator units, for fitting the whole city and for the pan limit. @type {Spot[]} */
const CITY_SPOTS = [
  { mx: mercX(CITY.west), my: mercY(CITY.north) },
  { mx: mercX(CITY.east), my: mercY(CITY.north) },
  { mx: mercX(CITY.east), my: mercY(CITY.south) },
  { mx: mercX(CITY.west), my: mercY(CITY.south) },
];
/** Size of the world in pixels at zoom 0, as MapLibre counts it. @type {number} */
const TILE = 512;
/** MapLibre's vertical field of view in radians (its Transform._fov): the camera stands 1.5 map heights from the middle. @type {number} */
const FOV = 0.6435011087932844;
/** The steepest lean in degrees, for a look and for two-finger gestures. @type {number} */
const MAX_PITCH = 70;
/** How long the camera takes to lean and turn to a new look. @type {number} */
const LEAN_TIME = 600;
/** A camera seen straight from above, north up. @type {Lean} */
const FLAT = { pitch: 0, bearing: 0 };
/** The buildings appear from this zoom and reach their full height over the next BUILDING_RISE zoom levels. @type {number} */
const BUILDING_ZOOM = 14;
/** @type {number} */
const BUILDING_RISE = 0.6;

/**
 * How long the 3D buildings take to fade out when a hand starts moving the map and back in when it stops, in ms.
 * The extrusions are the costliest layer to draw; while a finger drags the map they are left out (MapLibre skips a
 * fill-extrusion layer at opacity 0), so the drag stays smooth, and they rise back once the map rests.
 * @type {number}
 */
const DRAG_FADE = 160;
/**
 * The buildings file covers a round area; over this many metres inside its edge the blocks sink into the ground,
 * so the area ends softly instead of at a sharp circle.
 * @type {number}
 */
const BUILDING_FADE = 250;
/** Blocks that sink lower than this many metres are left out. @type {number} */
const BUILDING_LOWEST = 1;
/** Metres per degree of latitude, and of longitude at the equator, for short distances on the ground. @type {number} */
const METRES_PER_DEGREE = 111320;
/**
 * When the middle of the free part has left the city outline, it is brought back this far inside the outline at
 * most (200 metres, in Web Mercator units at the latitude of Paris), and never more than CITY_INSET_SHARE of the
 * smaller half of the free part.
 * @type {number}
 */
const CITY_INSET = 200 / (METRES_PER_DEGREE * 360 * Math.cos((((CITY.south + CITY.north) / 2) * Math.PI) / 180));
/** @type {number} */
const CITY_INSET_SHARE = 0.15;
/** How strongly the one light (from the upper left) shades the walls of the buildings: soft, so they stay white. @type {number} */
const LIGHT = 0.16;
/** The zoom of the view around the user's own position. @type {number} */
const HOME_ZOOM = 14.6;
/** The zoom of the starting view on the centre of Paris, while the page does not know the user's position. @type {number} */
const CENTRE_ZOOM = 12.6;
/**
 * Lowest zoom on a screen where the whole of Greater Paris fits at that zoom; smaller screens go lower, down to
 * MIN_ZOOM_FLOOR (see applyLimits): a phone needs about zoom 9 to show the four departments at once.
 * @type {number}
 */
const MIN_ZOOM = 11;
/** @type {number} */
const MIN_ZOOM_FLOOR = 8;
/** @type {number} */
const MAX_ZOOM = 18;
/** Below this zoom a newly selected venue is brought closer. @type {number} */
const SELECT_MIN_ZOOM = 14.5;
/** @type {number} */
const SELECT_ZOOM = 15;
/**
 * At most this much closer a selected venue is brought, so that its raised pin and name tag leave the user's own
 * figure free; more would lose the view around it. Where that is not enough, the selected pin is drawn over the figure.
 * @type {number}
 */
const ME_ROOM_ZOOM = 0.5;
/** Steps in which that zoom is tried. @type {number} */
const ME_ROOM_STEP = 0.25;
/** @type {number} */
const FIT_MAX_ZOOM = 16;
/**
 * In a look with the hop arc, a newly selected venue up to this walk (minutes) is framed together with the user's own
 * place, so the arc can be seen whole; farther venues are brought into view as usual, and when the user's place is
 * then off the visible map the arc is a short stub from a 我 badge that points the way (js/map-hop.js).
 * @type {number}
 */
const HOP_FRAME_WALK = 25;
/**
 * The user's place and the selected venue are framed at least this far apart on screen (pixels), so even the nearest
 * venue gets a hop with several dots and a landing, and its raised pin stands clear of the user's figure.
 * @type {number}
 */
const HOP_MIN_SPAN = 150;
/** Framing a near venue never comes closer than this zoom. @type {number} */
const HOP_MAX_ZOOM = 17.5;
/** Pixels kept free above the top of the arc. @type {number} */
const HOP_TOP_GAP = 8;
/** At most this many degrees the map turns so a hop that would run straight up or down the screen runs across it. @type {number} */
const HOP_TURN_MAX = 45;
/** Pixels the arc starts above the user's spot (START_UP in js/map-hop.js). @type {number} */
const HOP_START_UP = 6;
/** The shortest band of the free part kept for the two places of the hop when a phone's map strip is short. @type {number} */
const HOP_BAND_MIN = 12;
/** Pixels kept between the chip row (and the search bar) and anything the camera frames below them. @type {number} */
const CLEAR_TOP_GAP = 12;
/** Corrections the post-move check may make for one selection before it gives up. @type {number} */
const FRAME_ROUNDS = 6;
/** Milliseconds the post-move check waits after the camera stops (the name tag and the arc settle). @type {number} */
const FRAME_WAIT = 90;
/** Milliseconds between tries while the sheet is still moving, and how many tries at most. @type {{every: number, tries: number}} */
const FRAME_RETRY = { every: 120, tries: 20 };
/** Zoom steps a picture is made smaller by on each correction after the second, so the check always comes to rest. @type {number} */
const FRAME_SETTLE = 0.15;
/** Pixels the dotted arc's stroke and halo reach beyond its centre line. @type {number} */
const ARC_STROKE = 4;
/** A fitted camera at this zoom or below is flat: the look's tilt squeezes the whole city into a thin band. @type {number} */
const FLAT_ZOOM = 11.5;
/**
 * Below FLAT_ZOOM the tilt is also capped when the user zooms out by hand: it eases from the look's full pitch at
 * FLAT_ZOOM to flat at this zoom, so the whole of Greater Paris is seen from above instead of as a thin band at the
 * horizon (pitchCap()). Zooming back in brings the tilt back the same way. At Paris zooms nothing changes.
 * @type {number}
 */
const CAP_FLAT_ZOOM = 9.5;
/** From this zoom on a fitted camera has the look's full tilt; in between it is eased. @type {number} */
const LEAN_ZOOM = 13.5;
/** How long a plain camera ease lasts (milliseconds). @type {number} */
const EASE_TIME = 420;
/** Quiet time after the results change before the map checks that one of them is in view (milliseconds). @type {number} */
const NEARBY_DELAY = 450;
/** After a fit or a selection, the map leaves the view alone for this long (milliseconds). @type {number} */
const NEARBY_CALM = 1500;
/** How many of the nearest results the map shows with the user's spot when none is in view. @type {number} */
const NEARBY_COUNT = 3;

/** How many of the nearest listed places the locate button frames with the user. @type {number} */
const LOCATE_COUNT = 5;

/** The locate frame takes the nearest places up to this many kilometres away (the nearest one always). @type {number} */
const AROUND_KM = 2;

/** A search that lists at most this many places marks them all, so each one gets a pin. @type {number} */
const MARK_ALL_MAX = 400;
/** State keys that change which venues are results. @type {string[]} */
const RESULT_KEYS = ['query', 'filters', 'mine', 'profile'];
/** @type {number} */
const SAVE_DELAY = 400;
/** Pins further than this outside the window are left as they are by the collision pass. @type {number} */
const PASS_MARGIN = 160;
/** Free pixels kept between two pins. @type {number} */
const PIN_GAP = 2;
/** A pin changes between dot and full form only when it clears the limit by this much, so it does not flicker. @type {number} */
const PIN_SLACK = 1.5;
/** Radius a dot is given in the collision pass. @type {number} */
const DOT_RADIUS = 8;
/** Height of the name tag under the selected pin, with the gap above it. @type {number} */
const TAG_ROOM = 36;
/**
 * Sizes of the "me" marker relative to the pin size, as in css/map.css (--map-me-halo-size, --map-me-figure):
 * the ring on the ground and the standing figure.
 * @type {{halo: number, figure: number}}
 */
const ME_SHAPE = { halo: 1.7, figure: 1.25 };
/**
 * The body of the standing figure as the collision pass sees it, in shares of the figure's height: a disc whose
 * middle is this far above the figure's foot, with this radius. It leaves out the narrow lowest part (a root tip,
 * feet), which a pin standing in front of the figure may cover.
 * @type {{at: number, r: number}}
 */
const ME_BODY = { at: 0.55, r: 0.4 };
/**
 * Room the map buttons take on the right of the free part and the scope line at its bottom (at its top in a short
 * wide window), until measureChrome() has measured them.
 * @type {{top: number, right: number, bottom: number}}
 */
const CHROME_ROOM = { top: 0, right: 72, bottom: 48 };
/** Free pixels kept between a pin or its name tag and the scope line or the map buttons. @type {number} */
const CHROME_GAP = 6;
/** Pixels the label of the "me" marker may reach beyond the sides of the free part (the margin there is still map). @type {number} */
const LABEL_EDGE = 16;
/** Owner name of the shapes of the "me" marker in the collision pass. @type {string} */
const ME = 'me';
/** The vegetable figure that marks the user's own position (js/avatars.js). @type {{kind: string, bg: number}} */
const ME_FACE = { kind: 'radish', bg: 2 };
/** While the map moves, markers are put on or taken off the page at most this often (milliseconds). @type {number} */
const CULL_EVERY = 150;
/**
 * How far beyond the view a marker stays on the page: this share of the view's width to each side and of its height
 * below it; beyond its far edge, this share of the depth of ground the view shows.
 * @type {number}
 */
const CULL_REACH = 0.5;
/** The pins in view drop in over this many milliseconds on first load. @type {number} */
const DROP_SPREAD = 220;
/** For this long after the start, layout changes re-centre the starting view (the top bar is filled after the map starts). @type {number} */
const HOMING_TIME = 4000;
/** If the map has not loaded after this long while the page is visible, the fallback message is shown. @type {number} */
const WATCHDOG = 12000;
/** @type {string} */
const FALLBACK_TEXT = t('map.noDevice');
/** Name shown for a venue whose name is missing. @type {string} */
const UNNAMED = t('map.unnamed');
/** State keys that change which pins are shown or what they say. @type {string[]} */
const REFRESH_KEYS = ['query', 'filters', 'mine', 'sort', 'profile', 'selectedId'];
/**
 * Every marker stands on its spot (the bottom middle of its element) and stays upright when the map leans or turns.
 * @type {{anchor: string, pitchAlignment: string, rotationAlignment: string}}
 */
const STANDING = { anchor: 'bottom', pitchAlignment: 'viewport', rotationAlignment: 'viewport' };

/** @type {HTMLElement | null} */
let mapEl = null;
/** @type {MapLibrary | null} */
let gl = null;
/** @type {MapLike | null} */
let map = null;

/**
 * False while a hand moves the map and the 3D buildings are faded out (restBuildings).
 * @type {boolean}
 */
let buildingsResting = true;
/** @type {Look | null} */
let look = null;
/** The hop arc from the user's place to the selected venue (js/map-hop.js), or null before the map runs. @type {import('./map-hop.js').Hop | null} */
let hop = null;
/** The venue the hop arc last leapt to, so a new selection draws it in again. @type {string | null} */
let hopId = null;
/** @type {boolean} */
let started = false;
/** True once the first view is in place; map moves are saved only after that. @type {boolean} */
let settled = false;
/** True once the map has drawn its first full frame; before that a new look is applied without animation. @type {boolean} */
let loaded = false;
/** True while the map still shows its starting view (the centre of Paris or the user's place, or the saved view). @type {boolean} */
let homing = false;
/** The saved view the map started on (its place is the middle of the free part), or null for the home view. @type {View | null} */
let startView = null;
/**
 * The place seen in the middle of the free part when the map last came to rest, so that a new window size (a phone
 * turned, a window made narrower) keeps it in the middle; null until the map has come to rest once.
 * @type {LngLat | null}
 */
let anchor = null;
/** True while the module itself corrects the camera (limits, starting view); such a jump does not end the homing phase. @type {boolean} */
let tidying = false;
/** True while the camera leans to a new look; the other camera checks wait until it has arrived. @type {boolean} */
let leaning = false;
/** @type {number} */
let leanTimer = 0;
/** True once the buildings file has been asked for (the first time a look leans the map). @type {boolean} */
let buildingsAsked = false;
/** True once the buildings file has been put on the map. @type {boolean} */
let buildingsReady = false;
/** Resolves when the style can take data; null before the map starts. @type {Promise<void> | null} */
let styleReady = null;
/** True once the style was built with the GPU dot source of the real venues (real data set only). @type {boolean} */
let dotsBuilt = false;
/** True while feedDots() waits for the style once; a second miss gives up instead of retrying. @type {boolean} */
let dotsWaiting = false;
/** The outer rings of the city outline in Web Mercator units, once its file has arrived. @type {Spot[][]} */
let cityRings = [];
/** Size of the map container. @type {{w: number, h: number}} */
const size = { w: 0, h: 0 };
/** The part of the container the interface leaves free, as of the last measure(). @type {Rect} */
let free = { left: 0, top: 0, right: 0, bottom: 0 };
/**
 * Pixels of the free part that the map buttons cover on its right and the scope line covers at its bottom or its
 * top, with the gap kept from them; measured by measureChrome() whenever they rest in place.
 * @type {{top: number, right: number, bottom: number}}
 */
const chrome = { ...CHROME_ROOM };
/** When markers were last put on or taken off the page, from performance.now(). @type {number} */
let culledAt = -Infinity;
/** @type {Map<string, Pin>} */
const pins = new Map();
/** The listed venues with a place, as the last syncPins() read them. @type {VenueRow[]} */
let listedRows = [];
/** Pins on the map, most important first. @type {Pin[]} */
let order = [];
/** @type {HTMLElement | null} */
let meEl = null;
/** The marker that carries meEl, while the user's position is on the map. @type {MarkerLike | null} */
let meMarker = null;
/** Size of the label of the "me" marker, measured once per look. @type {{w: number, h: number}} */
const meLabel = { w: 0, h: 0 };
/** Where the label of the "me" marker is: under it, over it, beside it (right or left) or hidden (all covered). @type {'down' | 'up' | 'right' | 'left' | 'none'} */
let meLabelPlace = 'down';
/** @type {string | null} */
let hoverId = null;
/**
 * Venues framed by the last vm:fit that named them (在地图上看 on a list) and passing the filters: they keep a pin
 * even when 只看我能吃 leaves them out of the list (grey then), drawn in full with a ring and placed first, until the
 * next selection, filter change or other fit.
 * @type {Set<string>}
 */
const marked = new Set();
/** When the last fit started (performance.now()), so the check for results in view does not undo it. @type {number} */
let fittedAt = -Infinity;

/** True while the locate button sets the position, so onHere leaves the camera to frameAround. @type {boolean} */
let framingHere = false;
/** Timer of the pending check for results in view, or 0. @type {number} */
let nearbyTimer = 0;
/**
 * Until when (performance.now()) taps on pins and check-ins are ignored: while the map slides by itself after a filter
 * change (showNearby(), fitResults()), the pins move under the finger. A move by hand ends it.
 * @type {number}
 */
let tapsQuiet = 0;
/** True from the start of a move made by hand (drag, pinch, wheel, rotate) until the map comes to rest. @type {boolean} */
let handMove = false;
/**
 * The tilt the user last chose by hand with a tilt gesture (right-drag, two-finger drag), or null for the look's own
 * pitch. A zoom by hand (wheel, pinch, double tap) never changes it: the tilt follows pitchCap() down when zooming
 * out and climbs back towards this value when zooming in, whatever the gesture. 回到我的位置 and a new look reset it.
 * @type {number | null}
 */
let tiltWanted = null;
/** How much of the way back to the wanted tilt a zoom by hand of one zoom step climbs (the rest comes with more zoom). @type {number} */
const TILT_CLIMB = 2;
/**
 * True from a turn of the mouse wheel or a double click on the map until the map comes to rest. MapLibre runs the
 * animated zoom of these gestures without an originalEvent, so handMove misses them; until then every camera change
 * counts as a zoom by hand for the tilt (cappedPitch).
 * @type {boolean}
 */
let wheeling = false;
/** @type {boolean} */
let passQueued = false;
/** @type {boolean} */
let cameraQueued = false;
/** What the next camera check should do for the selected venue. @type {'none' | 'layout' | 'select'} */
let revealMode = 'none';
/**
 * The venue chosen while the sheet covered the map (a phone, sheet at full height): its camera move waits until the
 * sheet is lowered, since fitting it into the sliver of map above a full sheet zoomed out to department level.
 * @type {string | null}
 */
let revealLaterId = null;
/** The venue the camera is currently travelling to, if any. @type {string | null} */
let revealingId = null;
/**
 * The post-move check of the selection in progress: the venue, how many corrections it has made, how many times it has
 * waited for the sheet, and its timer. Null when no check is due.
 * @type {{id: string, rounds: number, tries: number, timer: number} | null}
 */
let framing = null;
/** The outer fence last given to MapLibre, as text, so it is set again only when it changes. @type {string} */
let fenceKey = '';
/** True when the fence changed while the map was moving; it is then set when the move ends. @type {boolean} */
let fenceLate = false;
/** @type {number} */
let saveTimer = 0;
/** Data files still on their way into the map. @type {number} */
let pendingFiles = 0;
/** Where the pointer went down, to tell a click on a marker from the end of a drag. @type {Pixel} */
const press = { x: 0, y: 0 };

/* ---------- Web Mercator ---------- */

/**
 * Convert a longitude to a Web Mercator x in the range 0 to 1.
 * @param {number} lng Longitude in degrees.
 * @returns {number} The x coordinate.
 */
function mercX(lng) {
  return (180 + lng) / 360;
}

/**
 * Convert a latitude to a Web Mercator y in the range 0 to 1 (0 is north).
 * @param {number} lat Latitude in degrees.
 * @returns {number} The y coordinate.
 */
function mercY(lat) {
  return (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / 360;
}

/**
 * Convert a Web Mercator x back to a longitude.
 * @param {number} x The x coordinate, 0 to 1.
 * @returns {number} Longitude in degrees.
 */
function lngOf(x) {
  return x * 360 - 180;
}

/**
 * Convert a Web Mercator y back to a latitude.
 * @param {number} y The y coordinate, 0 to 1.
 * @returns {number} Latitude in degrees.
 */
function latOf(y) {
  return (360 / Math.PI) * Math.atan(Math.exp(((180 - y * 360) * Math.PI) / 180)) - 90;
}

/**
 * Give the width of the whole world in pixels at a zoom.
 * @param {number} zoom Map zoom.
 * @returns {number} Pixels.
 */
function worldSize(zoom) {
  return TILE * 2 ** zoom;
}

/**
 * Keep a number inside a range.
 * @param {number} value The number.
 * @param {number} low Smallest allowed value.
 * @param {number} high Largest allowed value.
 * @returns {number} The number, moved into the range when needed.
 */
function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

/**
 * Bring an angle into the range from -180 to 180 degrees.
 * @param {number} degrees Any angle in degrees.
 * @returns {number} The same direction, between -180 and 180.
 */
function wrapAngle(degrees) {
  return ((((degrees + 180) % 360) + 360) % 360) - 180;
}

/**
 * Read a number from a custom property value.
 * @param {string} text The computed value, for example " 50" or "-12".
 * @returns {number} The number, or 0 when the value is missing or not a number.
 */
function numberOf(text) {
  /** @type {number} */
  const value = Number.parseFloat(String(text || '').trim());
  return Number.isFinite(value) ? value : 0;
}

/* ---------- the perspective camera ---------- */

/**
 * Describe MapLibre's camera for a lean, at the current size of the map: the camera distance in pixels and the
 * sines and cosines of the pitch and the bearing. Without padding, MapLibre looks at the middle of the container.
 * @param {Lean} lean Pitch and bearing in degrees.
 * @returns {Lens} The numbers the projections below need.
 */
function lensOf(lean) {
  /** @type {number} */
  const pitch = (clamp(Number(lean.pitch) || 0, 0, MAX_PITCH) * Math.PI) / 180;
  /** @type {number} */
  const bearing = ((Number(lean.bearing) || 0) * Math.PI) / 180;
  return {
    d: (0.5 / Math.tan(FOV / 2)) * Math.max(1, size.h),
    cosP: Math.cos(pitch),
    sinP: Math.sin(pitch),
    cosB: Math.cos(bearing),
    sinB: Math.sin(bearing),
  };
}

/**
 * Give how far towards the viewer (positive) or away (negative) the ground lies that is seen at a height of the
 * screen, measured along the ground in world pixels from the middle of the map. A height above the horizon is
 * treated as a height just below it.
 * @param {Lens} lens The camera.
 * @param {number} sy Pixels below the middle of the container (negative above it).
 * @returns {number} The distance along the ground, in world pixels.
 */
function depthOf(lens, sy) {
  /** @type {number} */
  const horizon = lens.sinP > 1e-6 ? ((-lens.d * lens.cosP) / lens.sinP) * 0.96 : -Infinity;
  /** @type {number} */
  const y = Math.max(sy, horizon);
  return (y * lens.d) / (lens.d * lens.cosP + y * lens.sinP);
}

/**
 * Find the ground seen at a pixel of the container, as an offset from the place in the middle of the map.
 * The offset is in world pixels (Web Mercator units times the world size of the zoom), east and south positive,
 * and it does not depend on the zoom.
 * @param {Lens} lens The camera.
 * @param {number} sx Pixels right of the middle of the container.
 * @param {number} sy Pixels below the middle of the container.
 * @returns {Pixel} The offset on the ground.
 */
function groundOf(lens, sx, sy) {
  /** @type {number} */
  const v = depthOf(lens, sy);
  /** @type {number} */
  const u = (sx * (lens.d - lens.sinP * v)) / lens.d;
  return { x: lens.cosB * u - lens.sinB * v, y: lens.sinB * u + lens.cosB * v };
}

/**
 * Find where a place on the ground is seen, the inverse of groundOf().
 * @param {Lens} lens The camera.
 * @param {number} gx World pixels east of the place in the middle of the map.
 * @param {number} gy World pixels south of the place in the middle of the map.
 * @returns {Pixel | null} Pixels from the middle of the container, or null for ground behind the camera.
 */
function screenOfGround(lens, gx, gy) {
  /** @type {number} */
  const u = lens.cosB * gx + lens.sinB * gy;
  /** @type {number} */
  const v = -lens.sinB * gx + lens.cosB * gy;
  /** @type {number} */
  const q = lens.d - lens.sinP * v;
  if (q <= 1) return null;
  return { x: (lens.d * u) / q, y: (lens.d * lens.cosP * v) / q };
}

/**
 * Give the pitch and bearing the camera has right now.
 * @returns {Lean} The current lean; flat when the map is not running.
 */
function currentLean() {
  return map ? { pitch: map.getPitch(), bearing: map.getBearing() } : FLAT;
}

/**
 * Give the pitch and bearing the active look asks for.
 * @returns {Lean} The look's lean; flat before the look is read.
 */
function lookLean() {
  return look ? look.lean : FLAT;
}

/**
 * Capture the current camera in a function that tells where a place is seen in the container.
 * @returns {(mx: number, my: number) => (Pixel | null)} Gives container pixels for Web Mercator units, or null behind the camera.
 */
function projector() {
  /** @type {Lens} */
  const lens = lensOf(currentLean());
  /** @type {LngLat} */
  const center = map ? map.getCenter() : { lng: 0, lat: 0 };
  /** @type {number} */
  const world = worldSize(map ? map.getZoom() : 0);
  /** @type {number} */
  const cx = mercX(center.lng);
  /** @type {number} */
  const cy = mercY(center.lat);
  /**
   * Project a point on the ground, in Mercator units, to container pixels with the camera of this moment.
   * @type {(mx: number, my: number) => Pixel | null}
   */
  const project = (mx, my) => {
    /** @type {Pixel | null} */
    const at = screenOfGround(lens, (mx - cx) * world, (my - cy) * world);
    return at ? { x: at.x + size.w / 2, y: at.y + size.h / 2 } : null;
  };
  return project;
}

/* ---------- theme ---------- */

/**
 * Turn any CSS colour into a form MapLibre can read.
 * @param {string} value A computed colour such as "rgb(246, 246, 243)" or "color(srgb 0.9 0.9 0.9)".
 * @returns {string} The colour as "rgb(…)" or "rgba(…)".
 */
function plainColor(value) {
  if (/^rgba?\(/.test(value)) return value;
  /** @type {HTMLCanvasElement} */
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  /** @type {CanvasRenderingContext2D | null} */
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return value;
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  /** @type {Uint8ClampedArray} */
  const pixel = context.getImageData(0, 0, 1, 1).data;
  return `rgba(${pixel[0]}, ${pixel[1]}, ${pixel[2]}, ${(pixel[3] / 255).toFixed(3)})`;
}

/**
 * Read everything the map takes from the active look: the paint colours, the pin sizes, how far a selected pin
 * rises, the lean of the camera and the opacity of the buildings. Also hands the size ratio of a selected pin and
 * whether the look leans the map to the stylesheet (--map-grow, data-tilt on the map element).
 * @param {HTMLElement} host The map container; the values are read where the map lives.
 * @returns {Look} The current look.
 */
function readLook(host) {
  /** @type {HTMLElement} */
  const probe = document.createElement('i');
  probe.className = 'map-probe';
  probe.setAttribute('aria-hidden', 'true');
  host.appendChild(probe);
  /** @type {Partial<Record<ColorKey, string>>} */
  const colors = {};
  for (const [key, token, spare] of TOKENS) {
    probe.style.color = `var(${token}, var(${spare}))`;
    colors[key] = plainColor(getComputedStyle(probe).color);
  }
  /** @type {Partial<Record<DotKey, string>>} */
  const dots = {};
  for (const [key, token, spare] of DOT_TOKENS) {
    probe.style.color = `var(${token}, var(${spare}))`;
    dots[key] = plainColor(getComputedStyle(probe).color);
  }
  /** @type {CSSStyleDeclaration} */
  const box = getComputedStyle(probe);
  /** @type {CSSStyleDeclaration} */
  const root = getComputedStyle(document.documentElement);
  /** @type {Look} */
  const result = {
    colors: /** @type {Record<ColorKey, string>} */ (colors),
    pin: probe.offsetWidth || 40,
    pinSelected: probe.offsetHeight || 56,
    lift: numberOf(box.marginTop),
    foot: numberOf(box.marginLeft),
    lean: { pitch: clamp(numberOf(root.getPropertyValue('--map-pitch')), 0, MAX_PITCH), bearing: wrapAngle(numberOf(root.getPropertyValue('--map-bearing'))) },
    buildingOpacity: clamp(numberOf(root.getPropertyValue('--map-building-opacity')), 0, 1),
    hop: numberOf(root.getPropertyValue('--map-hop')) > 0,
    dots: /** @type {Record<DotKey, string>} */ (dots),
    dotShine: clamp(numberOf(root.getPropertyValue('--map-dot-shine')), 0, 1),
  };
  probe.remove();
  host.style.setProperty('--map-grow', (result.pinSelected / result.pin).toFixed(3));
  host.dataset.tilt = String(result.lean.pitch > 0);
  return result;
}

/**
 * Repaint the map and re-measure the markers after the theme tokens changed, then lean the camera the way the
 * new look asks. The map itself is kept.
 * @returns {void}
 */
function applyTheme() {
  if (!mapEl) return;
  look = readLook(mapEl);
  if (!map) return;
  for (const [layer, name, key] of PAINT) {
    if (map.getLayer(layer)) map.setPaintProperty(layer, name, look.colors[key]);
  }
  if (map.getLayer(DOTS)) {
    map.setPaintProperty(DOTS, 'circle-color', dotColor(look));
    map.setPaintProperty(DOTS, 'circle-stroke-color', dotEdge(look));
  }
  repaintPending(map, look);
  if (map.getLayer(PINS)) {
    map.setPaintProperty(PINS, 'text-color', look.dots.ink);
    dropBadges();
  }
  if (map.getLayer('walk-route-edge')) map.setPaintProperty('walk-route-edge', 'line-color', look.dots.edge);
  if (map.getLayer('walk-route-line')) map.setPaintProperty('walk-route-line', 'line-color', look.dots.route);
  if (map.getLayer(DOT_SHINE)) map.setPaintProperty(DOT_SHINE, 'circle-opacity', buildingsResting ? shineOpacity(look) : 0);
  if (map.getLayer(DOT_SHADOW)) map.setPaintProperty(DOT_SHADOW, 'circle-opacity', buildingsResting ? shadowOpacity(look) : 0);
  showBuildings();
  for (const pin of pins.values()) pin.tagWidth = 0;
  meLabel.w = 0;
  tiltWanted = null;
  leanTo(look.lean);
  requestCamera('layout');
  syncHop();
}

/**
 * Lean and turn the camera to a look's pitch and bearing, keeping the place in the middle of the free part where it
 * is. Animated over LEAN_TIME, except under reduced motion and before the map has loaded.
 * @param {Lean} lean The pitch and bearing to reach.
 * @returns {void}
 */
function leanTo(lean) {
  if (!map) return;
  /** @type {Lean} */
  const now = currentLean();
  if (Math.abs(now.pitch - lean.pitch) < 0.05 && Math.abs(wrapAngle(now.bearing - lean.bearing)) < 0.05) return;
  measure();
  /** @type {LngLat} */
  const keep = map.unproject([(free.left + free.right) / 2, (free.top + free.bottom) / 2]);
  /** @type {View} */
  const view = cameraAt(keep.lng, keep.lat, map.getZoom(), lean, 0);
  /** @type {CameraOptions} */
  const options = { center: [view.lng, view.lat], pitch: lean.pitch, bearing: lean.bearing };
  if (reducedMotion() || !loaded) {
    tidy(options);
    return;
  }
  leaning = true;
  window.clearTimeout(leanTimer);
  leanTimer = window.setTimeout(() => {
    leaning = false;
  }, LEAN_TIME + 400);
  map.easeTo({ ...options, duration: LEAN_TIME });
}

/**
 * Show the buildings only when their file is on the map and the look leans the map, with the look's opacity.
 * The file itself is asked for the first time a look leans the map, so the flat looks never load it.
 * @returns {void}
 */
function showBuildings() {
  if (!map || !look || !map.getLayer(BUILDINGS)) return;
  /** @type {boolean} */
  const wanted = look.lean.pitch > 0;
  if (wanted && !buildingsAsked && styleReady) {
    buildingsAsked = true;
    feed(BUILDINGS, FILES.buildings, styleReady, sinkEdge, true).then((done) => {
      buildingsReady = done;
      showBuildings();
    });
  }
  map.setLayoutProperty(BUILDINGS, 'visibility', buildingsReady && wanted ? 'visible' : 'none');
  map.setPaintProperty(BUILDINGS, 'fill-extrusion-opacity', buildingsResting ? look.buildingOpacity : 0);
}

/**
 * Fade the 3D buildings and the jelly light of the dots out while a hand moves the map, and back once it rests
 * (the buildings with DRAG_FADE).
 * @param {boolean} resting True when the map has come to rest.
 * @returns {void}
 */
function restBuildings(resting) {
  if (buildingsResting === resting) return;
  buildingsResting = resting;
  if (!map || !look) return;
  if (map.getLayer(BUILDINGS)) map.setPaintProperty(BUILDINGS, 'fill-extrusion-opacity', resting ? look.buildingOpacity : 0);
  /* the jelly light and shadow of the dots are left out while dragging too: three layers of about 2200 circles each */
  if (map.getLayer(DOT_SHINE)) map.setPaintProperty(DOT_SHINE, 'circle-opacity', resting ? shineOpacity(look) : 0);
  if (map.getLayer(DOT_SHADOW)) map.setPaintProperty(DOT_SHADOW, 'circle-opacity', resting ? shadowOpacity(look) : 0);
}

/**
 * Give a point that stands for a footprint: the average of the corners of its first outer ring.
 * @param {{type?: string, coordinates?: any}} geometry A Polygon or MultiPolygon geometry.
 * @returns {LngLat | null} The point, or null for any other or broken geometry.
 */
function footprintCentre(geometry) {
  /** @type {unknown} */
  const rings = geometry && geometry.type === 'MultiPolygon' && Array.isArray(geometry.coordinates)
    ? geometry.coordinates[0]
    : geometry && geometry.type === 'Polygon' ? geometry.coordinates : null;
  /** @type {unknown} */
  const ring = Array.isArray(rings) ? rings[0] : null;
  if (!Array.isArray(ring) || !ring.length) return null;
  /** @type {number} */
  let lng = 0;
  /** @type {number} */
  let lat = 0;
  /** @type {number} */
  let count = 0;
  for (const corner of ring) {
    if (!Array.isArray(corner) || !Number.isFinite(corner[0]) || !Number.isFinite(corner[1])) continue;
    lng += corner[0];
    lat += corner[1];
    count += 1;
  }
  return count ? { lng: lng / count, lat: lat / count } : null;
}

/**
 * Let the buildings sink into the ground towards the edge of the round area the file covers: the middle of the
 * area and its radius are taken from the blocks themselves, and over the last BUILDING_FADE metres a block's
 * height h goes smoothly down to nothing. Blocks that end up lower than BUILDING_LOWEST are left out.
 * @param {any} content The parsed buildings file.
 * @returns {FeatureCollection | null} The blocks with their new heights, or null when the file is not usable.
 */
function sinkEdge(content) {
  if (!content || content.type !== 'FeatureCollection' || !Array.isArray(content.features)) return null;
  /** @type {Array<{feature: any, at: LngLat, h: number}>} */
  const blocks = [];
  for (const feature of content.features) {
    /** @type {LngLat | null} */
    const at = feature && feature.properties ? footprintCentre(feature.geometry) : null;
    /** @type {number} */
    const h = feature && feature.properties ? Number(feature.properties.h) : Number.NaN;
    if (at && Number.isFinite(h) && h > 0) blocks.push({ feature, at, h });
  }
  if (!blocks.length) return { type: 'FeatureCollection', features: [] };
  /** @type {GeoBox} */
  const bounds = { west: Infinity, south: Infinity, east: -Infinity, north: -Infinity };
  for (const block of blocks) {
    bounds.west = Math.min(bounds.west, block.at.lng);
    bounds.east = Math.max(bounds.east, block.at.lng);
    bounds.south = Math.min(bounds.south, block.at.lat);
    bounds.north = Math.max(bounds.north, block.at.lat);
  }
  /** @type {LngLat} */
  const middle = { lng: (bounds.west + bounds.east) / 2, lat: (bounds.south + bounds.north) / 2 };
  /** @type {number} */
  const across = METRES_PER_DEGREE * Math.cos((middle.lat * Math.PI) / 180);
  /** @type {number[]} */
  const far = blocks.map((block) => Math.hypot((block.at.lng - middle.lng) * across, (block.at.lat - middle.lat) * METRES_PER_DEGREE));
  /** @type {number} */
  const radius = far.reduce((most, value) => Math.max(most, value), 0);
  /** @type {number} */
  const fade = Math.min(BUILDING_FADE, radius / 2);
  /** @type {object[]} */
  const features = [];
  blocks.forEach((block, index) => {
    /** @type {number} */
    const t = clamp((radius - far[index]) / fade, 0, 1);
    /** @type {number} */
    const h = Math.round(block.h * t * t * (3 - 2 * t) * 10) / 10;
    if (h >= BUILDING_LOWEST) features.push({ type: 'Feature', geometry: block.feature.geometry, properties: { h } });
  });
  return { type: 'FeatureCollection', features };
}

/**
 * Tell the stylesheet how much the map leans right now, so rings that lie on the ground (--map-squash) look round
 * from above and oval when the map leans.
 * @returns {void}
 */
function updateSquash() {
  if (!map || !mapEl) return;
  /** @type {string} */
  const value = Math.cos((map.getPitch() * Math.PI) / 180).toFixed(2);
  if (mapEl.style.getPropertyValue('--map-squash') !== value) mapEl.style.setProperty('--map-squash', value);
}

/**
 * Tell the stylesheet whether the map is out at the whole-area zooms (below FAR_VIEW_ZOOM): data-far on the map
 * element shrinks the user's figure and hides its ring and label.
 * @returns {void}
 */
function updateFar() {
  if (!map || !mapEl) return;
  /** @type {string} */
  const far = String(map.getZoom() < FAR_VIEW_ZOOM);
  if (mapEl.dataset.far !== far) mapEl.dataset.far = far;
}

/**
 * On a phone, drop the half sheet to its peek height when the camera is out at the whole-area zooms (below
 * PEEK_ZOOM) with nothing selected on the map tab, so the four departments get the screen.
 * @param {number} zoom The zoom the camera is at or goes to.
 * @returns {boolean} True when the sheet was dropped.
 */
function peekForWholeArea(zoom) {
  if (isDesktop() || zoom >= PEEK_ZOOM || state.sheet !== 'half' || state.selectedId || state.tab !== 'map') return false;
  setSheet('peek');
  return true;
}

/* ---------- style ---------- */

/**
 * Build a width expression for a line layer from a list of zoom stops.
 * @param {Array<[number, number]>} stops Pairs of zoom and width in pixels.
 * @param {(zoom: number) => number} [extra] Pixels to add at each zoom, for casings.
 * @returns {unknown[]} A MapLibre "interpolate" expression.
 */
function widthByZoom(stops, extra) {
  /** @type {unknown[]} */
  const expression = ['interpolate', ['exponential', 1.5], ['zoom']];
  for (const [zoom, width] of stops) expression.push(zoom, width + (extra ? extra(zoom) : 0));
  return expression;
}

/**
 * Say how much wider than the road its casing is at a zoom (both edges together).
 * @param {number} zoom Map zoom.
 * @returns {number} Extra width in pixels.
 */
function casingExtra(zoom) {
  return clamp(0.6 + (zoom - 11) * 0.25, 0.6, 2);
}

/**
 * Build an opacity expression that lets a layer appear gradually from its first zoom.
 * @param {number} from The zoom at which the layer starts.
 * @returns {unknown[]} A MapLibre "interpolate" expression going from 0 to 1 over half a zoom level.
 */
function fadeIn(from) {
  return ['interpolate', ['linear'], ['zoom'], from, 0, from + 0.5, 1];
}

/**
 * Build the MapLibre style: empty GeoJSON sources (filled when the files arrive) and the layers, bottom to top.
 * Labels stay small and sparse: arrondissement numbers when far out, quartier names in between, a few landmarks,
 * street names only from zoom 15.5. The buildings sit above land and roads and below the labels, hidden until
 * their file has arrived; one soft light from the upper left shades their walls.
 * @param {Look} current Colours from the theme.
 * @returns {MapStyle} The style object.
 */
function buildStyle(current) {
  /** @type {FeatureCollection} */
  const empty = { type: 'FeatureCollection', features: [] };
  /** @type {Record<string, object>} */
  const sources = {
    outline: { type: 'geojson', data: empty, maxzoom: 14 },
    departments: { type: 'geojson', data: empty, maxzoom: 14 },
    arrondissements: { type: 'geojson', data: empty, maxzoom: 14 },
    green: { type: 'geojson', data: empty, maxzoom: 16, tolerance: TOLERANCE, buffer: TILE_BUFFER },
    water: { type: 'geojson', data: empty, maxzoom: 16, tolerance: TOLERANCE, buffer: TILE_BUFFER },
    roads: { type: 'geojson', data: empty, maxzoom: 16, tolerance: TOLERANCE, buffer: TILE_BUFFER },
    [STREETS]: { type: 'geojson', data: empty, maxzoom: 16, tolerance: TOLERANCE, buffer: TILE_BUFFER },
    places: { type: 'geojson', data: empty, maxzoom: 14 },
    [BUILDINGS]: { type: 'geojson', data: empty, maxzoom: 16 },
  };
  sources[ROUTE] = { type: 'geojson', data: empty };
  sources[DOTS] = { type: 'geojson', data: empty };
  dotsBuilt = true;
  /** @type {StyleLayer[]} */
  const layers = [
    { id: 'outside', type: 'background', paint: {} },
    { id: 'land', type: 'fill', source: 'outline', paint: {} },
    { id: 'green', type: 'fill', source: 'green', paint: {} },
    { id: 'water', type: 'fill', source: 'water', paint: {} },
    {
      id: 'boundary', type: 'line', source: 'arrondissements', maxzoom: 16.5,
      layout: { 'line-join': 'round' },
      paint: { 'line-width': 1, 'line-dasharray': [3, 2], 'line-opacity': ['interpolate', ['linear'], ['zoom'], 15, 1, 16.5, 0] },
    },
    {
      id: 'dep-edge', type: 'line', source: 'departments',
      layout: { 'line-join': 'round' },
      paint: { 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 0.6, 15, 1.2], 'line-opacity': 0.8 },
    },
    {
      id: 'city-edge', type: 'line', source: 'outline',
      layout: { 'line-join': 'round' },
      paint: { 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1, 15, 1.6] },
    },
  ];
  /* the residential streets of the inner ring (source STREETS) are drawn with Paris's own minor streets, same widths */
  for (const road of ROADS) {
    layers.push({
      id: `road-${road.name}-casing`, type: 'line', source: 'roads', minzoom: road.from, filter: ['==', ['get', 'c'], road.c],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-width': widthByZoom(road.width, casingExtra), 'line-opacity': fadeIn(road.from) },
    });
    if (road.c === 3) {
      layers.push({
        id: 'street-minor-casing', type: 'line', source: STREETS, minzoom: road.from,
        layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-width': widthByZoom(road.width, casingExtra), 'line-opacity': fadeIn(road.from) },
      });
    }
  }
  for (const road of ROADS) {
    layers.push({
      id: `road-${road.name}`, type: 'line', source: 'roads', minzoom: road.from, filter: ['==', ['get', 'c'], road.c],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-width': widthByZoom(road.width), 'line-opacity': fadeIn(road.from) },
    });
    if (road.c === 3) {
      layers.push({
        id: 'street-minor', type: 'line', source: STREETS, minzoom: road.from,
        layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-width': widthByZoom(road.width), 'line-opacity': fadeIn(road.from) },
      });
    }
  }
  layers.push({
    id: BUILDINGS, type: 'fill-extrusion', source: BUILDINGS, minzoom: BUILDING_ZOOM,
    layout: { visibility: 'none' },
    paint: {
      'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], BUILDING_ZOOM, 0, BUILDING_ZOOM + BUILDING_RISE, ['to-number', ['get', 'h'], 0]],
      'fill-extrusion-base': 0,
      'fill-extrusion-opacity': current.buildingOpacity,
      'fill-extrusion-opacity-transition': { duration: DRAG_FADE, delay: 0 },
      'fill-extrusion-vertical-gradient': false,
    },
  });
  for (const road of ROADS) {
    layers.push({
      id: `label-street-${road.name}`, type: 'symbol', source: 'roads', minzoom: road.names,
      filter: ['all', ['==', ['get', 'c'], road.c], ['has', 'nm']],
      layout: {
        'symbol-placement': 'line', 'symbol-spacing': 380, 'text-field': ['get', 'nm'], 'text-font': FONT,
        'text-size': 11, 'text-letter-spacing': 0.02, 'text-max-angle': 30, 'text-padding': 5,
      },
      paint: { 'text-halo-width': 1.3 },
    });
    if (road.c === 3) {
      layers.push({
        id: 'label-street-greater', type: 'symbol', source: STREETS, minzoom: road.names, filter: ['has', 'nm'],
        layout: {
          visibility: 'none', 'symbol-placement': 'line', 'symbol-spacing': 380, 'text-field': ['get', 'nm'], 'text-font': FONT,
          'text-size': 11, 'text-letter-spacing': 0.02, 'text-max-angle': 30, 'text-padding': 5,
        },
        paint: { 'text-halo-width': 1.3 },
      });
    }
  }
  layers.push({
    id: 'label-quartier', type: 'symbol', source: 'places', minzoom: 13, filter: ['==', ['get', 't'], 'quartier'],
    layout: {
      'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': 11, 'text-transform': 'uppercase',
      'text-letter-spacing': 0.12, 'text-max-width': 8, 'text-line-height': 1.3, 'text-padding': 14,
    },
    paint: { 'text-halo-width': 1.5, 'text-opacity': fadeIn(13) },
  });
  layers.push({
    id: 'label-landmark-minor', type: 'symbol', source: 'places', minzoom: 13.6,
    filter: ['all', ['==', ['get', 't'], 'landmark'], ['>', ['get', 'rank'], 1]],
    layout: {
      'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': 11, 'text-max-width': 8, 'text-line-height': 1.25,
      'text-padding': 10,
    },
    paint: { 'text-halo-width': 1.5, 'text-opacity': fadeIn(13.6) },
  });
  layers.push({
    id: 'label-landmark', type: 'symbol', source: 'places', minzoom: 12,
    filter: ['all', ['==', ['get', 't'], 'landmark'], ['<=', ['get', 'rank'], 1]],
    layout: {
      'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': 11, 'text-max-width': 8, 'text-line-height': 1.25,
      'text-padding': 10,
    },
    paint: { 'text-halo-width': 1.5 },
  });
  /* the communes of the inner ring: the big ones (rank 1) from the whole-area view on, the others from zoom 11.2;
     there are no quartier names outside Paris, so they stay until street zoom */
  layers.push({
    id: 'label-commune', type: 'symbol', source: 'places', maxzoom: 15.5,
    filter: ['all', ['==', ['get', 't'], 'commune'], ['<=', ['get', 'rank'], 1]],
    layout: { 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': 12, 'text-max-width': 8, 'text-padding': 6 },
    paint: { 'text-halo-width': 1.5, 'text-opacity': ['interpolate', ['linear'], ['zoom'], 15, 1, 15.5, 0] },
  });
  layers.push({
    id: 'label-commune-minor', type: 'symbol', source: 'places', minzoom: 11.2, maxzoom: 15.5,
    filter: ['all', ['==', ['get', 't'], 'commune'], ['>', ['get', 'rank'], 1]],
    layout: { 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': 11, 'text-max-width': 8, 'text-padding': 6 },
    paint: { 'text-halo-width': 1.5, 'text-opacity': ['interpolate', ['linear'], ['zoom'], 11.2, 0, 11.7, 1, 15, 1, 15.5, 0] },
  });
  layers.push({
    id: 'label-arr', type: 'symbol', source: 'places', minzoom: 10.6, maxzoom: 13.4, filter: ['==', ['get', 't'], 'arr'],
    layout: { 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': 12, 'text-padding': 8 },
    paint: { 'text-halo-width': 1.5, 'text-opacity': ['interpolate', ['linear'], ['zoom'], 12.9, 1, 13.4, 0] },
  });
  layers.push(...routeLayers(current));
  layers.push(...dotLayers(current));
  addPendingLayers(sources, layers, current);
  addPlaceLayers(sources, layers, { inkColor: current.dots.ink, font: FONT });
  /** @type {Map<string, StyleLayer>} */
  const byId = new Map(layers.map((layer) => [layer.id, layer]));
  for (const [id, name, key] of PAINT) {
    /** @type {StyleLayer | undefined} */
    const layer = byId.get(id);
    if (layer) layer.paint[name] = current.colors[key];
  }
  return {
    version: 8,
    glyphs: `${GLYPH_PROTOCOL}://{fontstack}/{range}`,
    light: { anchor: 'viewport', position: [1.2, 315, 40], intensity: LIGHT },
    sources,
    layers,
  };
}

/**
 * Give the fill colour of the GPU dots as a style expression: the kind colour, grey for a venue OpenStreetMap marks
 * as unfit for the profile (property g).
 * @param {Look} current The look.
 * @returns {unknown[]} The expression.
 */
function dotColor(current) {
  return ['case', ['==', ['get', 'g'], 1], current.dots.nomatch, ['match', ['get', 'k'], 'vegan', current.dots.vegan, 'vegetarian', current.dots.vegetarian, current.dots.options]];
}

/**
 * Give the edge colour of the GPU dots as a style expression: a light edge on the coloured dots, the ink on the
 * white dots of the places with vegetarian options (as on their pins).
 * @param {Look} current The look.
 * @returns {unknown[]} The expression.
 */
function dotEdge(current) {
  return ['match', ['get', 'k'], 'options', current.dots.optionsEdge, current.dots.edge];
}

/**
 * Build the two layers of the walking route to the selected venue: a light edge under a line of the look's route
 * colour, both with round ends, above the buildings so the way stays visible on a leaning map.
 * @param {Look} current The look.
 * @returns {StyleLayer[]} The layers.
 */
function routeLayers(current) {
  return [
    {
      id: 'walk-route-edge', type: 'line', source: ROUTE,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': current.dots.edge, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 6, 17, 13], 'line-opacity': 0.95 },
    },
    {
      id: 'walk-route-line', type: 'line', source: ROUTE,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': current.dots.route, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 3.5, 17, 8], 'line-opacity': 0.95 },
    },
  ];
}

/**
 * Draw the walking route from the user's place to the selected venue along the streets, or clear it: it shows while a
 * venue with a place is selected on the map tab and the street network has loaded; a venue off the network (outside
 * Paris, for now) gets no route, and its walking time stays a straight-line estimate.
 * @returns {void}
 */
function syncRoute() {
  if (!map) return;
  /** @type {{setData?: (value: unknown) => void} | undefined} */
  const source = /** @type {{setData?: (value: unknown) => void} | undefined} */ (map.getSource(ROUTE));
  if (!source || typeof source.setData !== 'function') {
    /* the style is still loading: try again once the map has settled */
    if (!routeWaiting) {
      routeWaiting = true;
      map.once('idle', () => {
        routeWaiting = false;
        syncRoute();
      });
    }
    return;
  }
  /** @type {Venue | null} */
  const venue = state.selectedId ? venueOf(state.selectedId) : null;
  /** @type {{coords: Array<[number, number]>, meters: number, minutes: number} | null} */
  const route = venue && hasPlace(venue) && state.tab === 'map' ? routeTo(venue) : null;
  /** @type {string} */
  const key = route && venue ? `${venue.id}:${route.coords.length}` : '';
  if (key === routeKey) return;
  routeKey = key;
  source.setData({
    type: 'FeatureCollection',
    features: route ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: route.coords } }] : [],
  });
}

/**
 * Build the two layers of the real venues' dots: an invisible wider circle that catches taps, and the dot itself,
 * larger with the zoom, the vegan and vegetarian places a little larger than the places with options, a limited
 * offer fainter.
 * @param {Look} current The look.
 * @returns {StyleLayer[]} The layers, to put above everything else of the base map.
 */
function dotLayers(current) {
  /** @type {unknown[]} */
  const radius = dotRadius(1);
  /* the places with options are the bulk of the map: drawn small and faint, so the few vegan and vegetarian places
     stand out in every look; fainter still when the offer is limited */
  /** @type {unknown[]} */
  const options = ['==', ['get', 'k'], 'options'];
  /** @type {unknown[]} */
  const limited = ['==', ['get', 'l'], 1];
  /** @type {unknown[]} */
  const opacity = ['interpolate', ['linear'], ['zoom'], 11, ['case', limited, 0.35, options, 0.5, 1], 15, ['case', limited, 0.55, options, 0.8, 1]];
  return [
    {
      id: DOT_HIT, type: 'circle', source: DOTS,
      paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 6, 15, 12], 'circle-color': '#000000', 'circle-opacity': 0.01, 'circle-pitch-alignment': 'map' },
    },
    {
      id: DOT_SHADOW, type: 'circle', source: DOTS,
      paint: {
        'circle-radius': dotRadius(1.25),
        'circle-color': '#0b3d22',
        'circle-blur': 0.9,
        'circle-opacity': shadowOpacity(current),
        'circle-translate': ['interpolate', ['linear'], ['zoom'], 11, ['literal', [0, 1.5]], 17, ['literal', [0, 3.5]]],
        'circle-translate-anchor': 'viewport',
        'circle-pitch-alignment': 'map',
      },
    },
    {
      id: DOTS, type: 'circle', source: DOTS,
      paint: {
        'circle-radius': radius,
        'circle-color': dotColor(current),
        'circle-opacity': opacity,
        'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 11, ['case', options, 0.4, 0.6], 15, ['case', options, 0.9, 1.2]],
        'circle-stroke-color': dotEdge(current),
        'circle-stroke-opacity': opacity,
        'circle-pitch-alignment': 'map',
      },
    },
    {
      id: DOT_SHINE, type: 'circle', source: DOTS,
      paint: {
        'circle-radius': dotRadius(0.36),
        'circle-color': '#ffffff',
        'circle-blur': 0.35,
        'circle-opacity': shineOpacity(current),
        'circle-translate': ['interpolate', ['linear'], ['zoom'], 11, ['literal', [-0.8, -0.9]], 14, ['literal', [-1.3, -1.5]], 17, ['literal', [-1.8, -2.1]]],
        'circle-translate-anchor': 'viewport',
        'circle-pitch-alignment': 'map',
      },
    },
    pinLayer(current),
  ];
}

/**
 * Build the layer of the compact pins (PINS) on the dots' source. The badge image of each venue is named in its
 * properties (b without, bc with the count pill; js/pin-badges.js draws it when MapLibre asks); the label is its
 * name (nm) from NAME_ZOOM on, with the grey category (ct) under it from CATEGORY_ZOOM on, to the right of the badge
 * or, when there is no room, to its left. Pins and labels never overlap: the lower-ranked ones (r) are hidden, and a
 * label that does not fit is dropped while its badge stays (text-optional). The selected venue has its own larger
 * DOM pin, so its symbol is filtered out (syncPinFilter).
 * @param {Look} current The look.
 * @returns {StyleLayer} The layer.
 */
function pinLayer(current) {
  /** @type {unknown[]} */
  const withCategory = ['case', ['==', ['get', 'ct'], ''], ['get', 'nm'],
    ['format', ['get', 'nm'], {}, '\n', {}, ['get', 'ct'], { 'font-scale': 0.84, 'text-color': current.colors.label }]];
  return {
    id: PINS, type: 'symbol', source: DOTS, minzoom: MIN_ZOOM,
    filter: ['!=', ['get', 'id'], ''],
    layout: {
      'icon-image': ['step', ['zoom'], ['case', ['==', ['get', 'k'], 'options'], '', ['get', 'b']], OPTIONS_BADGE_ZOOM, ['get', 'b'], COUNT_ZOOM, ['get', 'bc']],
      'icon-size': ['interpolate', ['linear'], ['zoom'], MIN_ZOOM, 0.62, OPTIONS_BADGE_ZOOM, 0.8, COUNT_ZOOM, 1],
      'icon-anchor': 'top',
      'icon-offset': [0, -(BADGE_TOP + BADGE_SIZE / 2)],
      'icon-padding': 2,
      'icon-allow-overlap': false,
      'icon-pitch-alignment': 'viewport',
      'icon-rotation-alignment': 'viewport',
      'text-field': ['step', ['zoom'], '', NAME_ZOOM, ['get', 'nm'], CATEGORY_ZOOM, withCategory],
      'text-font': FONT,
      'text-size': ['interpolate', ['linear'], ['zoom'], NAME_ZOOM, 11.5, 17, 13],
      'text-line-height': 1.15,
      'text-max-width': 11,
      'text-variable-anchor': ['left', 'right'],
      'text-radial-offset': 1.25,
      'text-justify': 'auto',
      'text-padding': 2,
      'text-optional': true,
      'text-pitch-alignment': 'viewport',
      'text-rotation-alignment': 'viewport',
      'symbol-sort-key': ['get', 'r'],
      'symbol-z-order': 'auto',
    },
    paint: {
      'text-color': current.dots.ink,
      'text-halo-color': '#ffffff',
      'text-halo-width': 1.6,
      'text-halo-blur': 0.4,
    },
  };
}

/**
 * Give the colours of a badge of a tone, from the look: the ring of the diet level, a light tint of it for the body,
 * the icon's ink, and the count pill's text and edge.
 * @param {Look} current The look.
 * @param {string} tone "vegan", "vegetarian", "options" or "nomatch".
 * @returns {import('./pin-badges.js').BadgeColors} The colours.
 */
function badgeColors(current, tone) {
  /** @type {string} */
  const ring = tone === 'vegan' ? current.dots.vegan : tone === 'vegetarian' ? current.dots.vegetarian : tone === 'nomatch' ? current.dots.nomatch : current.dots.optionsRing;
  return { ring, ink: tone === 'nomatch' ? current.dots.optionsEdge : current.dots.ink, tint: tintOf(ring, tone === 'options' ? 0.1 : 0.3), pillInk: current.dots.pillInk, pillEdge: current.dots.vegan };
}

/**
 * Mix a colour with white.
 * @param {string} color A colour as "rgb(…)" or "rgba(…)".
 * @param {number} amount How much of the colour to keep, 0 to 1.
 * @returns {string} The light colour as "rgb(…)"; white when the colour cannot be read.
 */
function tintOf(color, amount) {
  /** @type {number[]} */
  const parts = (String(color).match(/[\d.]+/g) || []).slice(0, 3).map(Number);
  if (parts.length < 3) return '#ffffff';
  return `rgb(${parts.map((part) => Math.round(255 - (255 - part) * amount)).join(', ')})`;
}

/** The badge images added to the map so far, dropped again when the look changes. @type {Set<string>} */
const badgeImages = new Set();

/**
 * Draw a badge image MapLibre is missing (its styleimagemissing event), so only the badges in use are ever drawn.
 * @param {{id?: unknown}} event The event, with the image id.
 * @returns {void}
 */
function addMissingBadge(event) {
  /** @type {string} */
  const id = String(event && event.id ? event.id : '');
  /** @type {import('./pin-badges.js').BadgeSpec | null} */
  const spec = readBadgeId(id);
  /** @type {{color: string, icon: string} | null} */
  const mark = spec ? null : readMarkId(id);
  if (!map || (!spec && !mark) || !look || badgeImages.has(id)) return;
  /** @type {import('./pin-badges.js').BadgeImage | null} */
  const image = spec ? drawBadge(spec, badgeColors(look, spec.tone)) : mark ? drawBookmark(mark.color, mark.icon) : null;
  if (!image) return;
  /** @type {any} */
  const live = map;
  live.addImage(id, image, { pixelRatio: BADGE_RATIO });
  badgeImages.add(id);
}

/**
 * Drop the badge images drawn in the colours of the last look; MapLibre asks for them again in the new colours.
 * @returns {void}
 */
function dropBadges() {
  /** @type {any} */
  const live = map;
  for (const id of badgeImages) {
    if (live && live.hasImage(id)) live.removeImage(id);
  }
  badgeImages.clear();
}

/**
 * Hide the compact pin of the selected venue, which has its own larger DOM pin with its name always shown, and of the
 * saved venues, whose bookmark stands in its place.
 * @returns {void}
 */
function syncPinFilter() {
  if (!map || !map.getLayer(PINS)) return;
  /** @type {any} */
  const live = map;
  /** @type {string[]} */
  const hidden = [state.selectedId || '', ...savedVenueIds(places())];
  live.setFilter(PINS, ['!', ['in', ['get', 'id'], ['literal', hidden]]]);
}

/** The long-press watch of the map's canvas (watchLongPress), once the map runs. @type {{quietClick: () => boolean} | null} */
let pressWatch = null;
/** The marker being added (its sheet is open), or null. @type {{lon: number, lat: number, name: string} | null} */
let placeDraft = null;
/** The layers of the venues, hidden while one list of saved places is shown alone. @type {string[]} */
const VENUE_LAYERS = [DOT_HIT, DOT_SHADOW, DOTS, DOT_SHINE, PINS, PENDING_HIT, 'pending-dots'];

/**
 * Hand the saved places (js/places.js) to their bookmark layer, hide the badges of the saved venues, and hide the
 * venues while one list is shown alone. Waits for the style when it is not ready.
 * @returns {void}
 */
function feedPlaces() {
  /** @type {{setData: (content: FeatureCollection) => void} | undefined} */
  const source = map ? map.getSource(MY_PLACES) : undefined;
  if (!source) {
    if (styleReady) styleReady.then(() => map && map.getSource(MY_PLACES) && feedPlaces());
    return;
  }
  /** @type {import('./places.js').Places} */
  const model = places();
  source.setData(savedPlaceFeatures(model, venueOf, placeDraft, placeDraft ? placeDraft.name : ''));
  syncPinFilter();
  for (const id of VENUE_LAYERS) {
    if (map && map.getLayer(id)) map.setLayoutProperty(id, 'visibility', model.only ? 'none' : 'visible');
  }
  if (mapEl) mapEl.dataset.only = model.only ? 'true' : 'false';
}

/**
 * Bring a saved place into the middle of the free part of the map, at street zoom.
 * @param {number} lon Longitude.
 * @param {number} lat Latitude.
 * @returns {void}
 */
export function showSpot(lon, lat) {
  if (!map || !Number.isFinite(lon) || !Number.isFinite(lat)) return;
  measure();
  moveTo(cameraAt(lon, lat, Math.max(map.getZoom(), 16), currentLean(), 0), 'fly');
}

/**
 * Frame the places of a list shown alone (在地图上只看这个列表) in the free part of the map; one place is brought
 * to the middle at street zoom.
 * @param {Array<{lon: number, lat: number}>} spots The places.
 * @returns {void}
 */
function fitSpots(spots) {
  /** @type {Array<{lon: number, lat: number}>} */
  const usable = spots.filter((spot) => Number.isFinite(spot.lon) && Number.isFinite(spot.lat));
  if (!map || !look || !usable.length) return;
  if (usable.length === 1) {
    showSpot(usable[0].lon, usable[0].lat);
    return;
  }
  measure();
  measureChrome();
  moveTo(fitView(usable.map((spot) => ({ mx: mercX(spot.lon), my: mercY(spot.lat) })), inset(free, fitRoom(look))), 'ease');
}

/**
 * Give the place in the middle of the free part of the map (where 添加标记 drops a marker without a pointer).
 * @returns {{lon: number, lat: number} | null} The place, or null while the map is not running.
 */
export function freeCentre() {
  if (!map) return null;
  measure();
  /** @type {LngLat} */
  const spot = map.unproject([(free.left + free.right) / 2, (free.top + free.bottom) / 2]);
  return { lon: spot.lng, lat: spot.lat };
}

/**
 * Ask for a new saved place at a point: js/ui/places.js opens its sheet (event vm:drop).
 * @param {{lon: number, lat: number}} spot The place.
 * @returns {void}
 */
function dropAt(spot) {
  document.dispatchEvent(new CustomEvent('vm:drop', { detail: { lon: spot.lon, lat: spot.lat } }));
}

/**
 * Give the radius of the dots as a style expression, scaled: larger with the zoom, the vegan and vegetarian places
 * a little larger than the places with options.
 * @param {number} scale How much of the dot's radius, 1 for the dot itself.
 * @returns {unknown[]} The expression.
 */
function dotRadius(scale) {
  /** @type {[number, number, number][]} */
  const steps = [[11, 1.7, 3.6], [14, 2.8, 4.8], [17, 4.6, 6.2]];
  /** @type {unknown[]} */
  const expr = ['interpolate', ['linear'], ['zoom']];
  for (const [zoom, options, full] of steps) expr.push(zoom, ['case', ['==', ['get', 'k'], 'options'], +(options * scale).toFixed(2), +(full * scale).toFixed(2)]);
  return expr;
}

/**
 * Give the opacity of the small light on the dots: the look's --map-dot-shine (the jelly look gives its dots a
 * glossy top), fainter on the faint dots of places with options.
 * @param {Look} current The look.
 * @returns {unknown[] | number} The expression, or 0 when the look has no light.
 */
function shineOpacity(current) {
  if (!(current.dotShine > 0)) return 0;
  return ['case', ['==', ['get', 'k'], 'options'], +(current.dotShine * 0.5).toFixed(2), current.dotShine];
}

/**
 * Give the opacity of the soft shadow under the dots: only in a look with a light on its dots, so the dot seems to
 * float a little above the street, like the jelly pins.
 * @param {Look} current The look.
 * @returns {unknown[] | number} The expression, or 0 when the look has no light.
 */
function shadowOpacity(current) {
  if (!(current.dotShine > 0)) return 0;
  return ['case', ['==', ['get', 'k'], 'options'], 0.12, 0.28];
}

/**
 * Turn the list of place labels into point features, dropping a quartier that repeats a landmark's name.
 * @param {PlaceLabel[]} list Content of the labels file.
 * @returns {FeatureCollection} One point per label with the properties t, name and rank.
 */
function placeFeatures(list) {
  /** @type {PlaceLabel[]} */
  const items = Array.isArray(list) ? list : [];
  /** @type {Set<string>} */
  const landmarks = new Set(items.filter((item) => item.t === 'landmark').map((item) => String(item.name).toLowerCase()));
  /** @type {object[]} */
  const features = [];
  for (const item of items) {
    if (!item || !item.name || !Number.isFinite(item.lon) || !Number.isFinite(item.lat)) continue;
    if (item.t === 'quartier' && landmarks.has(String(item.name).toLowerCase())) continue;
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [item.lon, item.lat] },
      properties: { t: item.t, name: item.name, rank: Number(item.rank) || 3 },
    });
  }
  return { type: 'FeatureCollection', features };
}

/* ---------- files ---------- */

/**
 * Fetch one of the map's JSON files on the main thread.
 * @param {string} path Path from the FILES table.
 * @param {boolean} quiet True for an optional file: a missing file is then not reported.
 * @returns {Promise<any | null>} The parsed content, or null when the file is missing or broken.
 */
async function loadJson(path, quiet) {
  /** @type {Promise<any | null> | undefined} */
  const kept = keptFiles.get(path);
  if (kept) return kept;
  /** @type {Promise<any | null>} */
  const loading = fetchJson(path, quiet);
  if (KEPT_PATHS.has(path) && !greaterAsked) keptFiles.set(path, loading);
  return loading;
}

/**
 * The Paris files that are joined again with their inner-ring files once those come (loadGreater): their parsed
 * content is kept until then, so they are fetched and parsed once.
 * @type {Set<string>}
 */
const KEPT_PATHS = new Set([FILES.arrondissements, FILES.water, FILES.green, FILES.roads, FILES.labels]);
/** The parsed Paris files kept for loadGreater, by path; emptied once the inner-ring files are in. @type {Map<string, Promise<any | null>>} */
const keptFiles = new Map();
/** True once the inner-ring files have been asked for. @type {boolean} */
let greaterAsked = false;

/**
 * Fetch and parse one JSON file.
 * @param {string} path Path from the FILES table.
 * @param {boolean} quiet True for an optional file: a missing file is then not reported.
 * @returns {Promise<any | null>} The parsed content, or null when the file is missing or broken.
 */
async function fetchJson(path, quiet) {
  try {
    /** @type {Response} */
    const response = await fetch(path);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } catch (error) {
    if (!quiet) console.warn(`[veggie-map] map data not loaded: ${path}`, error);
    return null;
  }
}

/**
 * Put the contents of several map files of one kind together: the features of GeoJSON files in one collection, the
 * items of list files (the labels) in one list. Files that could not be loaded are left out.
 * @param {Array<any | null>} contents The parsed files, in order.
 * @returns {any | null} The joined content, or null when none was loaded.
 */
function joinContents(contents) {
  /** @type {any[]} */
  const loaded = contents.filter((content) => content !== null && content !== undefined);
  if (loaded.length <= 1) return loaded.length ? loaded[0] : null;
  if (loaded.every((content) => Array.isArray(content))) return loaded.flat();
  return {
    type: 'FeatureCollection',
    features: loaded.flatMap((content) => (content && content.type === 'FeatureCollection' && Array.isArray(content.features) ? content.features : [])),
  };
}

/**
 * Load a data file (or several of the same kind, joined by joinContents) and hand its content to a map source as soon
 * as both the files and the style are there.
 * @param {string} source Source id in the style.
 * @param {string | string[]} path Path from the FILES table, or several.
 * @param {Promise<void>} style Resolves when the style can take data.
 * @param {((content: any) => (FeatureCollection | null)) | null} shape Converts or adjusts the file content (null when
 *   the content is not usable); without it the file must be GeoJSON already.
 * @param {boolean} quiet True for an optional file that may be missing.
 * @returns {Promise<boolean>} Resolves to true when the source has its data, false when the file could not be used.
 */
async function feed(source, path, style, shape, quiet) {
  /** @type {boolean} */
  let done = false;
  pendingFiles += 1;
  try {
    /** @type {any | null} */
    const content = Array.isArray(path) ? joinContents(await Promise.all(path.map((one) => loadJson(one, quiet)))) : await loadJson(path, quiet);
    await style;
    /** @type {{setData: (content: FeatureCollection) => void} | undefined} */
    const target = map ? map.getSource(source) : undefined;
    /** @type {FeatureCollection | null} */
    const shaped = content ? (shape ? shape(content) : content) : null;
    if (target && shaped && shaped.type === 'FeatureCollection' && Array.isArray(shaped.features)) {
      target.setData(shaped);
      done = true;
    }
  } catch (error) {
    if (!quiet) console.warn(`[veggie-map] map data not shown: ${String(path)}`, error);
  }
  pendingFiles -= 1;
  return done;
}

/**
 * Load the inner ring's own files (communes, water, green, roads, commune labels) and join each with its Paris file in
 * the same source. Called once, when the map is first ready (drawn, with the start files in): the first view never waits for them (about 2.9 MB, 0.5 MB
 * gzipped). The Paris files are taken from keptFiles, not fetched again.
 * @param {Promise<void>} style Resolves when the style can take data.
 * @returns {Promise<void>} Resolves when every source has its joined data.
 */
async function loadGreater(style) {
  if (greaterAsked) return;
  greaterAsked = true;
  await Promise.all([
    feed('arrondissements', [FILES.arrondissements, FILES.greater.communes], style, null, false),
    feed('water', [FILES.water, FILES.greater.water], style, null, false),
    feed('green', [FILES.green, FILES.greater.green], style, null, false),
    feed('places', [FILES.labels, FILES.greater.labels], style, placeFeatures, false),
    feed('roads', [FILES.roads, FILES.greater.roads], style, null, false),
  ]);
  keptFiles.clear();
  if (mapEl) mapEl.dataset.greater = 'ready';
}

/** The index of the street tiles (FILES.streets), once loaded; null before, or when it is missing. @type {Array<{f: string, box: number[]}> | null} */
let streetTiles = null;
/** True while the index of the street tiles is being fetched or failed for good. @type {boolean} */
let streetIndexAsked = false;
/** The street tiles loaded or being loaded, by file name: their features once in. @type {Map<string, any[] | null>} */
const streetFeatures = new Map();

/**
 * Load the residential street tiles of the inner ring that the view touches, from STREETS_ZOOM on, and draw every
 * loaded tile in the STREETS source. A tile is fetched once and kept; nothing is loaded below STREETS_ZOOM or while
 * the view touches no tile (inside Paris, whose own streets come from the City of Paris). The layers of the source are
 * shown only while the view touches a tile (STREET_LAYERS).
 * @param {Promise<void>} style Resolves when the style can take data.
 * @returns {Promise<void>} Resolves when the tiles in view are drawn.
 */
async function loadStreets(style) {
  if (!map) return;
  if (map.getZoom() < STREETS_ZOOM) {
    showStreets(false);
    return;
  }
  if (!streetTiles) {
    if (streetIndexAsked) return;
    streetIndexAsked = true;
    /** @type {any | null} */
    const index = await fetchJson(FILES.streets, true);
    if (!index || !Array.isArray(index.tiles)) return;
    streetTiles = index.tiles.filter((tile) => tile && typeof tile.f === 'string' && /^greater-streets-\d+-\d+\.json$/.test(tile.f) && Array.isArray(tile.box) && tile.box.length === 4);
    streetIndexAsked = false;
  }
  if (!map) return;
  /** @type {{getWest: () => number, getEast: () => number, getSouth: () => number, getNorth: () => number}} */
  const view = map.getBounds();
  /** @type {Array<{f: string, box: number[]}>} */
  const touched = (streetTiles || []).filter((tile) => tile.box[0] <= view.getEast() && tile.box[2] >= view.getWest() && tile.box[1] <= view.getNorth() && tile.box[3] >= view.getSouth());
  showStreets(touched.length > 0);
  /** @type {Array<{f: string, box: number[]}>} */
  const wanted = touched.filter((tile) => !streetFeatures.has(tile.f));
  if (!wanted.length) return;
  for (const tile of wanted) streetFeatures.set(tile.f, null);
  pendingFiles += 1;
  /** @type {Array<any | null>} */
  const contents = await Promise.all(wanted.map((tile) => fetchJson(`data/map/${tile.f}`, false)));
  pendingFiles -= 1;
  wanted.forEach((tile, index) => {
    /** @type {any | null} */
    const content = contents[index];
    streetFeatures.set(tile.f, content && Array.isArray(content.features) ? content.features : []);
  });
  await style;
  /** @type {{setData: (content: FeatureCollection) => void} | undefined} */
  const target = map ? map.getSource(STREETS) : undefined;
  /** @type {any[]} */
  const features = [...streetFeatures.values()].flatMap((list) => list || []);
  if (target) target.setData({ type: 'FeatureCollection', features });
}

/**
 * Show or hide the layers of the residential streets of the inner ring (STREET_LAYERS).
 * @param {boolean} wanted True to show them.
 * @returns {void}
 */
function showStreets(wanted) {
  if (!map) return;
  /** @type {string} */
  const value = wanted ? 'visible' : 'none';
  for (const id of STREET_LAYERS) {
    if (map.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== value) map.setLayoutProperty(id, 'visibility', value);
  }
}

/**
 * The bundled glyph module, loaded the first time MapLibre asks for a label glyph, so the map, its pins and the list
 * never wait for the 277 KB file; null when it could not be loaded (the labels are then left out).
 * @type {Promise<{glyphBuffer: (range: string) => ArrayBuffer | null} | null> | null}
 */
let glyphModule = null;

/**
 * Load the bundled glyph module once.
 * @returns {Promise<{glyphBuffer: (range: string) => ArrayBuffer | null} | null>} The module, or null when it failed.
 */
function loadGlyphs() {
  if (!glyphModule) glyphModule = import('../vendor/glyphs/glyphs.js').catch(() => null);
  return glyphModule;
}

/**
 * Serve the label glyphs to MapLibre from the bundled module instead of the network.
 * A range the module does not have, or a module that failed to load, gives an empty answer, so the map is drawn
 * without those characters (or without labels) instead of not at all.
 * @param {MapLibrary} library The MapLibre library.
 * @returns {void}
 */
function registerGlyphs(library) {
  library.addProtocol(GLYPH_PROTOCOL, async (request) => {
    /** @type {string} */
    const range = String(request.url).split('?')[0].split('/').pop() || '';
    /** @type {ArrayBuffer} */
    let buffer = new ArrayBuffer(0);
    try {
      /** @type {{glyphBuffer: (range: string) => ArrayBuffer | null} | null} */
      const glyphs = await loadGlyphs();
      buffer = (glyphs && glyphs.glyphBuffer(range)) || buffer;
    } catch (error) {
      buffer = new ArrayBuffer(0);
    }
    return { data: buffer };
  });
}

/* ---------- camera ---------- */

/**
 * Work out which part of the map container the interface leaves free.
 * @returns {Rect} The free rectangle in container pixels; a side pair whose padding leaves almost nothing is ignored.
 */
function freeBox() {
  /** @type {Insets} */
  const pad = mapPadding();
  /** @type {Rect} */
  const box = { left: pad.left, top: pad.top, right: size.w - pad.right, bottom: size.h - pad.bottom };
  if (box.right - box.left < 64) {
    box.left = 0;
    box.right = size.w;
  }
  if (box.bottom - box.top < 64) {
    box.top = 0;
    box.bottom = size.h;
  }
  return box;
}

/**
 * Remember the size of the map container and the part of it that is free.
 * @returns {void}
 */
function measure() {
  if (!mapEl) return;
  size.w = mapEl.clientWidth;
  size.h = mapEl.clientHeight;
  free = freeBox();
  /* the hop arc decides from the free part whether 我 is on screen: redraw it with the new one */
  if (hop && hop.visible()) hop.update();
}

/**
 * Shrink a rectangle by the room pins need, without letting it collapse.
 * @param {Rect} box The rectangle.
 * @param {Insets} room Pixels to take off each side.
 * @returns {Rect} The smaller rectangle; a side pair that would be left with under 40 pixels is not shrunk.
 */
function inset(box, room) {
  /** @type {Rect} */
  const result = { ...box };
  if (box.right - box.left - room.left - room.right >= 40) {
    result.left += room.left;
    result.right -= room.right;
  }
  if (box.bottom - box.top - room.top - room.bottom >= 40) {
    result.top += room.top;
    result.bottom -= room.bottom;
  }
  return result;
}

/**
 * Give the box of an element of the interface when it is shown and resting in place: not hidden, and not being
 * moved by a transition (the sheet carries the scope line and the map buttons along when it moves).
 * @param {HTMLElement | null} el The element.
 * @returns {DOMRect | null} Its box in window pixels, or null when it cannot be measured now.
 */
function restingBox(el) {
  if (!el) return null;
  /** @type {DOMRect} */
  const box = el.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0 || getComputedStyle(el).visibility === 'hidden') return null;
  if (typeof el.getAnimations === 'function' && el.getAnimations().some((animation) => animation.playState === 'running')) return null;
  return box;
}

/**
 * Measure how much of the free part the scope line covers (at its bottom, where it wraps to two lines on a phone; at
 * its top in a short wide window) and the map buttons on its right, with CHROME_GAP to spare. On a phone both move
 * with the sheet but keep their distance to the bottom of the free part, so a value measured while they rest holds
 * for every sheet height; while they move or are hidden, the last value is kept.
 * @returns {void}
 */
function measureChrome() {
  if (!mapEl) return;
  /** @type {DOMRect} */
  const host = mapEl.getBoundingClientRect();
  /** @type {DOMRect | null} */
  const line = restingBox(qs('#scope'));
  if (line) {
    /** @type {number} */
    const top = line.top - host.top;
    /** @type {number} */
    const bottom = line.bottom - host.top;
    /** @type {boolean} */
    const low = top + bottom > free.top + free.bottom;
    chrome.bottom = low ? Math.round(clamp(free.bottom - top + CHROME_GAP, 0, size.h / 2)) : 0;
    chrome.top = low ? 0 : Math.round(clamp(bottom - free.top + CHROME_GAP, 0, size.h / 2));
  }
  /** @type {DOMRect | null} */
  const tools = restingBox(qs('#map-tools'));
  if (tools) chrome.right = Math.round(clamp(free.right - (tools.left - host.left) + CHROME_GAP, 0, size.w / 2));
}

/**
 * Give the width of a pin's name tag, measuring it when it is not known yet.
 * @param {Pin} pin The pin.
 * @returns {number} The width in pixels (a typical width while the tag cannot be measured).
 */
function tagWidthOf(pin) {
  if (!pin.tagWidth && pin.attached) pin.tagWidth = pin.tag.offsetWidth;
  return pin.tagWidth || 120;
}

/**
 * Say how much room the selected pin needs around its spot: above it the raised pin (and the scope line when that
 * sits at the top); below it the name tag and then the scope line; to the sides half the name tag (half the raised
 * pin when the name is short), and on the right at least the map buttons.
 * @param {Look | null} current The active look.
 * @param {Pin | undefined} pin The selected pin, for the width of its name tag.
 * @returns {Insets} Pixels to keep free on each side of the spot.
 */
function pinRoom(current, pin) {
  /** @type {number} */
  const rise = current ? current.foot + current.lift + current.pinSelected : 70;
  /** @type {number} */
  const half = current ? current.pinSelected / 2 : 28;
  /** @type {number} */
  const side = Math.max(half, pin ? tagWidthOf(pin) / 2 : 0) + 8;
  return {
    top: Math.round(rise + 6 + chrome.top),
    right: Math.round(Math.max(chrome.right, side)),
    bottom: Math.round(TAG_ROOM + 8 + chrome.bottom),
    left: Math.round(side),
  };
}

/**
 * Say how much room the pins of a fitted view need around their spots: above them a raised pin, below them a dot,
 * the scope line where it sits, to the sides half a raised pin, and on the right the map buttons plus half a pin, so
 * no fitted pin ends up under a button.
 * @param {Look | null} current The active look.
 * @returns {Insets} Pixels to keep free on each side of a spot.
 */
function fitRoom(current) {
  /** @type {number} */
  const rise = current ? current.foot + current.lift + current.pinSelected : 70;
  /** @type {number} */
  const half = current ? current.pinSelected / 2 : 28;
  return {
    top: Math.round(rise + 6 + chrome.top),
    right: Math.round(Math.max(chrome.right + half, half + 8)),
    bottom: Math.round(DOT_RADIUS + chrome.bottom),
    left: Math.round(half + 8),
  };
}

/**
 * Say where the spot of the selected venue should land when the camera brings it into view: in the middle of the
 * part of the free area where the raised pin and its name tag both fit, so they are centred together and stay clear
 * of the scope line; across, in the middle of the free part when that is allowed.
 * @param {Rect} safe Where the spot may be, in container pixels (the free part less the room of the pin).
 * @returns {Pixel} The target in container pixels.
 */
function aimAt(safe) {
  return {
    x: clamp((free.left + free.right) / 2, safe.left, Math.max(safe.left, safe.right)),
    y: (safe.top + safe.bottom) / 2,
  };
}

/**
 * Find where a falling function crosses zero inside a range, by halving the range.
 * @param {(value: number) => number} fn A function that never rises over the range.
 * @param {number} low Start of the range.
 * @param {number} high End of the range.
 * @returns {number} The crossing, or the end of the range nearest to it.
 */
function crossing(fn, low, high) {
  if (!(high > low)) return low;
  if (fn(low) <= 0) return low;
  if (fn(high) >= 0) return high;
  /** @type {number} */
  let a = low;
  /** @type {number} */
  let b = high;
  for (/** @type {number} */ let step = 0; step < 48; step += 1) {
    /** @type {number} */
    const middle = (a + b) / 2;
    if (fn(middle) > 0) a = middle;
    else b = middle;
  }
  return (a + b) / 2;
}

/**
 * Find the camera that shows a set of places inside a rectangle of the container, for a given lean, centred in it.
 * Seen through a leaning camera, the rectangle covers a trapezoid of ground that is wider far away; the places
 * have to fit into it. In the camera's own axes (a: right on the screen, b: towards the viewer) that is a set of
 * linear limits on the camera centre. For each zoom tried, the centre along b is the one that centres the places
 * vertically on screen; the closest zoom at which that centre meets the limits wins. The centre along a then
 * centres them horizontally.
 * @param {Spot[]} spots The places, in Web Mercator units; at least one.
 * @param {Rect} area The rectangle they should fill, in container pixels.
 * @param {number} maxZoom Closest zoom allowed (used for a single place or a tight group).
 * @param {Lean} lean Pitch and bearing of the camera.
 * @returns {View} Map centre and zoom.
 */
function cameraFor(spots, area, maxZoom, lean) {
  /** @type {Lens} */
  const lens = lensOf(lean);
  /** @type {number[]} */
  const a = spots.map((spot) => lens.cosB * spot.mx + lens.sinB * spot.my);
  /** @type {number[]} */
  const b = spots.map((spot) => -lens.sinB * spot.mx + lens.cosB * spot.my);
  /** @type {number} */
  const left = area.left - size.w / 2;
  /** @type {number} */
  const right = Math.max(area.right - size.w / 2, left + 1);
  /** @type {number} */
  const syTop = area.top - size.h / 2;
  /** @type {number} */
  const syBottom = Math.max(area.bottom - size.h / 2, syTop + 1);
  /** @type {number} */
  const vTop = depthOf(lens, syTop);
  /** @type {number} */
  const vBottom = depthOf(lens, syBottom);
  /** @type {number} */
  const k = lens.sinP / lens.d;
  /** @type {number} */
  const bMin = Math.min(...b);
  /** @type {number} */
  const bMax = Math.max(...b);
  /** @type {number} */
  const reachRight = Math.max(...a.map((value, index) => value + right * k * b[index]));
  /** @type {number} */
  const reachLeft = Math.min(...a.map((value, index) => value + left * k * b[index]));

  /**
   * Give the screen height of a place for a camera centre along b.
   * @param {number} value The place along b.
   * @param {number} centre The camera centre along b.
   * @param {number} world World size of the zoom, in pixels.
   * @returns {number} Pixels below the middle of the container.
   */
  function heightOf(value, centre, world) {
    /** @type {number} */
    const v = (value - centre) * world;
    return (lens.d * lens.cosP * v) / Math.max(1, lens.d - lens.sinP * v);
  }

  /**
   * Give the camera centre along b that centres the places vertically in the area, at a zoom.
   * @param {number} world World size of the zoom, in pixels.
   * @returns {number} The centre along b.
   */
  function middleAlongB(world) {
    return crossing(
      (centre) => (heightOf(bMin, centre, world) + heightOf(bMax, centre, world)) / 2 - (syTop + syBottom) / 2,
      bMax - depthOf(lens, size.h) / world,
      bMin - depthOf(lens, -size.h) / world,
    );
  }

  /**
   * Give the camera centre along b that shows the places centred and inside the area at a zoom, if there is one.
   * @param {number} zoom The zoom to try.
   * @returns {number | null} The centre along b, or null when the places do not fit at that zoom.
   */
  function fitsAt(zoom) {
    /** @type {number} */
    const world = worldSize(zoom);
    /** @type {number} */
    let lo = bMax - vBottom / world;
    /** @type {number} */
    const hi = bMin - vTop / world;
    /** @type {number} */
    const spare = (right - left) / world - (reachRight - reachLeft);
    if (k > 1e-12) lo = Math.max(lo, -spare / ((right - left) * k));
    else if (spare < 0) return null;
    if (lo > hi) return null;
    /** @type {number} */
    const centre = middleAlongB(world);
    /** @type {number} */
    const slack = 1e-3 / world;
    return centre >= lo - slack && centre <= hi + slack ? clamp(centre, lo, hi) : null;
  }

  /** @type {number} */
  let low = 0;
  /** @type {number} */
  let high = maxZoom;
  if (fitsAt(high) !== null) {
    low = high;
  } else {
    for (/** @type {number} */ let step = 0; step < 40; step += 1) {
      /** @type {number} */
      const middle = (low + high) / 2;
      if (fitsAt(middle) !== null) low = middle;
      else high = middle;
    }
  }
  /** @type {number} */
  const zoom = low;
  /** @type {number} */
  const world = worldSize(zoom);
  /** @type {number | null} */
  const found = fitsAt(zoom);
  /** @type {number} */
  const cb = found === null ? middleAlongB(world) : found;
  /** @type {number[]} */
  const depth = b.map((value) => Math.max(1, lens.d - lens.sinP * (value - cb) * world));
  /** @type {number} */
  const caLo = reachRight - right / world - right * k * cb;
  /** @type {number} */
  const caHi = reachLeft - left / world - left * k * cb;

  /**
   * Say how far right of the middle of the area the places are centred on screen, for a camera centre along a.
   * @param {number} centre The camera centre along a.
   * @returns {number} Pixels; positive when the places sit right of the middle.
   */
  function offCentre(centre) {
    /** @type {number} */
    let most = -Infinity;
    /** @type {number} */
    let least = Infinity;
    a.forEach((value, index) => {
      /** @type {number} */
      const x = (lens.d * (value - centre) * world) / depth[index];
      most = Math.max(most, x);
      least = Math.min(least, x);
    });
    return (most + least) / 2 - (left + right) / 2;
  }

  /** @type {number} */
  const ca = caLo <= caHi ? crossing(offCentre, caLo, caHi) : (caLo + caHi) / 2;
  return { lng: lngOf(lens.cosB * ca - lens.sinB * cb), lat: latOf(lens.sinB * ca + lens.cosB * cb), zoom };
}

/**
 * Find the camera that shows a place at a given pixel of the container.
 * @param {number} lng Longitude of the place.
 * @param {number} lat Latitude of the place.
 * @param {number} zoom Zoom to show it at.
 * @param {Lean} lean Pitch and bearing of the camera.
 * @param {Pixel} target Where the place should land, in container pixels.
 * @returns {View} Map centre and zoom.
 */
function cameraOn(lng, lat, zoom, lean, target) {
  /** @type {Pixel} */
  const offset = groundOf(lensOf(lean), target.x - size.w / 2, target.y - size.h / 2);
  /** @type {number} */
  const world = worldSize(zoom);
  return { lng: lngOf(mercX(lng) - offset.x / world), lat: latOf(mercY(lat) - offset.y / world), zoom };
}

/**
 * Find the camera that puts a place in the middle of the free part of the map.
 * @param {number} lng Longitude of the place.
 * @param {number} lat Latitude of the place.
 * @param {number} zoom Zoom to show it at.
 * @param {Lean} lean Pitch and bearing of the camera.
 * @param {number} drop Pixels below the middle of the free part where the place should land.
 * @returns {View} Map centre and zoom.
 */
function cameraAt(lng, lat, zoom, lean, drop) {
  return cameraOn(lng, lat, zoom, lean, { x: (free.left + free.right) / 2, y: (free.top + free.bottom) / 2 + drop });
}

/**
 * Give the starting view, leaning the way the look asks: the user's position in the middle of the free part of the
 * map once the page has it, else the centre of Paris from farther out (no "me" is drawn there).
 * @returns {View} Map centre and zoom.
 */
function homeView() {
  if (data.here.real) return cameraAt(data.here.lon, data.here.lat, HOME_ZOOM, lookLean(), 0);
  return cameraAt(PARIS_CENTRE.lon, PARIS_CENTRE.lat, CENTRE_ZOOM, lookLean(), 0);
}

/**
 * Check a saved view before using it.
 * @param {View | null} view The view from the saved state.
 * @returns {View | null} The view when it is complete and near Paris, otherwise null.
 */
function usableView(view) {
  if (!view || ![view.lng, view.lat, view.zoom].every((value) => typeof value === 'number' && Number.isFinite(value))) return null;
  if (view.lng < CITY.west - 0.3 || view.lng > CITY.east + 0.3 || view.lat < CITY.south - 0.3 || view.lat > CITY.north + 0.3) return null;
  return { lng: view.lng, lat: view.lat, zoom: clamp(view.zoom, 8, MAX_ZOOM) };
}

/**
 * Say how far the city must move on screen, along one axis, so that at most OUTSIDE_SHARE of the free part shows
 * what lies beyond it on either side; a city smaller than the free part allows is centred instead.
 * @param {number} low Where the city starts on screen along the axis, in container pixels.
 * @param {number} high Where it ends.
 * @param {number} start Where the free part starts.
 * @param {number} end Where the free part ends.
 * @returns {number} Pixels to move the city by (positive: right or down), 0 when it is fine.
 */
function cityShift(low, high, start, end) {
  /** @type {number} */
  const room = OUTSIDE_SHARE * (end - start);
  if (high - low < end - start - 2 * room) return (start + end) / 2 - (low + high) / 2;
  if (low > start + room) return start + room - low;
  if (high < end - room) return end - room - high;
  return 0;
}

/**
 * Find where the city box is seen across the middle of the free part: from where to where it covers the row
 * through the middle (left, right) and the column through the middle (top, bottom). The part of the box behind
 * the camera is cut away first (when the map leans, the ground right under the viewer is not on screen). Where the
 * box does not cross that row or column, the extent of its corners is used instead.
 * @param {Lens} lens The camera.
 * @param {number} cx Mercator x of the place in the middle of the container.
 * @param {number} cy Mercator y of the place in the middle of the container.
 * @param {number} world World size of the zoom, in pixels.
 * @returns {Rect} The extents in container pixels.
 */
function seenCity(lens, cx, cy, world) {
  /** @type {Array<{u: number, v: number}>} */
  const corners = CITY_SPOTS.map((corner) => {
    /** @type {number} */
    const gx = (corner.mx - cx) * world;
    /** @type {number} */
    const gy = (corner.my - cy) * world;
    return { u: lens.cosB * gx + lens.sinB * gy, v: -lens.sinB * gx + lens.cosB * gy };
  });
  /** @type {number} */
  const limit = lens.sinP > 1e-6 ? (lens.d - NEAR) / lens.sinP : Infinity;
  /** @type {Pixel[]} */
  const shape = [];
  corners.forEach((point, index) => {
    /** @type {{u: number, v: number}} */
    const next = corners[(index + 1) % corners.length];
    /** @type {Array<{u: number, v: number}>} */
    const keep = [];
    if (point.v <= limit) keep.push(point);
    if ((point.v <= limit) !== (next.v <= limit)) {
      /** @type {number} */
      const t = (limit - point.v) / (next.v - point.v);
      keep.push({ u: point.u + t * (next.u - point.u), v: limit });
    }
    for (const kept of keep) {
      /** @type {number} */
      const q = lens.d - lens.sinP * kept.v;
      shape.push({ x: (lens.d * kept.u) / q + size.w / 2, y: (lens.d * lens.cosP * kept.v) / q + size.h / 2 });
    }
  });
  if (!shape.length) return { left: -Infinity, top: size.h * 4, right: Infinity, bottom: Infinity };
  /** @type {Range} */
  const across = spanAt(shape, 'y', (free.top + free.bottom) / 2);
  /** @type {Range} */
  const down = spanAt(shape, 'x', (free.left + free.right) / 2);
  return { left: across.lo, right: across.hi, top: down.lo, bottom: down.hi };
}

/**
 * Give where a convex shape on screen crosses a horizontal or vertical line.
 * @param {Pixel[]} shape The corners of the shape, in order.
 * @param {'x' | 'y'} axis "y" for a horizontal line (the answer is along x), "x" for a vertical one.
 * @param {number} at Where the line is.
 * @returns {Range} From where to where the shape covers the line; the extent of the corners when it misses it.
 */
function spanAt(shape, axis, at) {
  /** @type {'x' | 'y'} */
  const other = axis === 'y' ? 'x' : 'y';
  /** @type {Range} */
  const span = { lo: Infinity, hi: -Infinity };
  shape.forEach((point, index) => {
    /** @type {Pixel} */
    const next = shape[(index + 1) % shape.length];
    if ((point[axis] - at) * (next[axis] - at) > 0 || point[axis] === next[axis]) return;
    /** @type {number} */
    const value = point[other] + ((at - point[axis]) / (next[axis] - point[axis])) * (next[other] - point[other]);
    span.lo = Math.min(span.lo, value);
    span.hi = Math.max(span.hi, value);
  });
  if (span.lo <= span.hi) return span;
  return { lo: Math.min(...shape.map((point) => point[other])), hi: Math.max(...shape.map((point) => point[other])) };
}

/**
 * Keep the outer rings of the city outline in Web Mercator units, for the pan limit, and check the camera again
 * now that the limit knows the outline. The file itself goes to the map unchanged.
 * @param {any} content The parsed outline file.
 * @returns {FeatureCollection | null} The same content, or null when it is not GeoJSON.
 */
function keepOutline(content) {
  if (!content || content.type !== 'FeatureCollection' || !Array.isArray(content.features)) return null;
  /** @type {Spot[][]} */
  const rings = [];
  for (const feature of content.features) {
    /** @type {{type?: string, coordinates?: any} | null} */
    const geometry = feature && feature.geometry ? feature.geometry : null;
    /** @type {unknown} */
    const polygons = geometry && geometry.type === 'Polygon' ? [geometry.coordinates] : geometry && geometry.type === 'MultiPolygon' ? geometry.coordinates : [];
    for (const polygon of Array.isArray(polygons) ? polygons : []) {
      /** @type {unknown} */
      const ring = Array.isArray(polygon) ? polygon[0] : null;
      if (!Array.isArray(ring)) continue;
      /** @type {Spot[]} */
      const spots = ring
        .filter((corner) => Array.isArray(corner) && Number.isFinite(corner[0]) && Number.isFinite(corner[1]))
        .map((corner) => ({ mx: mercX(corner[0]), my: mercY(corner[1]) }));
      if (spots.length >= 3) rings.push(spots);
    }
  }
  cityRings = rings;
  if (map) requestCamera('layout');
  return content;
}

/**
 * Tell whether a place lies inside the city outline.
 * @param {number} mx Web Mercator x of the place.
 * @param {number} my Web Mercator y of the place.
 * @returns {boolean} True inside the outline (also true while the outline is not known).
 */
function insideCity(mx, my) {
  if (!cityRings.length) return true;
  /** @type {boolean} */
  let inside = false;
  for (const ring of cityRings) {
    for (/** @type {number} */ let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
      /** @type {Spot} */
      const a = ring[i];
      /** @type {Spot} */
      const b = ring[j];
      if ((a.my > my) !== (b.my > my) && mx < ((b.mx - a.mx) * (my - a.my)) / (b.my - a.my) + a.mx) inside = !inside;
    }
  }
  return inside;
}

/**
 * Find the point of the city outline nearest to a place.
 * @param {number} mx Web Mercator x of the place.
 * @param {number} my Web Mercator y of the place.
 * @returns {Spot | null} The nearest point on the outline, or null while the outline is not known.
 */
function nearestOnCity(mx, my) {
  /** @type {Spot | null} */
  let best = null;
  /** @type {number} */
  let bestFar = Infinity;
  for (const ring of cityRings) {
    ring.forEach((a, index) => {
      /** @type {Spot} */
      const b = ring[(index + 1) % ring.length];
      /** @type {number} */
      const dx = b.mx - a.mx;
      /** @type {number} */
      const dy = b.my - a.my;
      /** @type {number} */
      const length = dx * dx + dy * dy;
      /** @type {number} */
      const t = length > 0 ? clamp(((mx - a.mx) * dx + (my - a.my) * dy) / length, 0, 1) : 0;
      /** @type {Spot} */
      const point = { mx: a.mx + t * dx, my: a.my + t * dy };
      /** @type {number} */
      const far = (point.mx - mx) ** 2 + (point.my - my) ** 2;
      if (far < bestFar) {
        bestFar = far;
        best = point;
      }
    });
  }
  return best;
}

/**
 * Give how far the ground in the middle of the free part lies from the nearest middle of one of its edges.
 * @param {Lens} lens The camera.
 * @param {number} midX Pixels right of the middle of the container, of the middle of the free part.
 * @param {number} midY Pixels below the middle of the container, of the middle of the free part.
 * @returns {number} The distance along the ground, in world pixels.
 */
function freeReach(lens, midX, midY) {
  /** @type {Pixel} */
  const centre = groundOf(lens, midX, midY);
  /** @type {Pixel[]} */
  const edges = [
    groundOf(lens, free.left - size.w / 2, midY),
    groundOf(lens, free.right - size.w / 2, midY),
    groundOf(lens, midX, free.top - size.h / 2),
    groundOf(lens, midX, free.bottom - size.h / 2),
  ];
  return Math.min(...edges.map((edge) => Math.hypot(edge.x - centre.x, edge.y - centre.y)));
}

/**
 * Keep the free part of the map on the city: the ground in its middle stays inside the city outline (once the
 * outline has loaded), along each screen axis at most OUTSIDE_SHARE of the free part may show what lies beyond the
 * city box, and when the whole city is smaller than that allows, it stays in the middle.
 * Judged on screen, from where the corners of the city box are seen, so a leaning or turned map is judged by what
 * it really shows; the camera is moved back a few times, because a leaning view does not move evenly.
 * MapLibre calls this for every camera change (map option transformCameraUpdate), so the rule holds at every zoom,
 * pitch and bearing, for gestures, animations and jumps alike; only the small push inside the outline is left out
 * while the user moves the map by hand.
 * @param {{center: LngLat, zoom: number, pitch?: number, bearing?: number}} next The camera MapLibre is about to apply.
 * @returns {{center?: LngLat}} A corrected centre, or an empty object when the camera is fine.
 */
function constrain(next) {
  if (!gl || !size.w || !size.h) return {};
  /** @type {number} */
  const asked = Number(next.pitch) || 0;
  /** @type {number} */
  const pitch = cappedPitch(asked, next.zoom);
  /** @type {Lens} */
  const lens = lensOf({ pitch, bearing: Number(next.bearing) || 0 });
  /** @type {number} */
  const world = worldSize(next.zoom);
  /** @type {number} */
  const midX = (free.left + free.right) / 2 - size.w / 2;
  /** @type {number} */
  const midY = (free.top + free.bottom) / 2 - size.h / 2;
  /** @type {number} */
  let cx = mercX(next.center.lng);
  /** @type {number} */
  let cy = mercY(next.center.lat);
  /** @type {Pixel} */
  const reach = groundOf(lens, midX, midY);
  /** @type {number} */
  const gx = cx + reach.x / world;
  /** @type {number} */
  const gy = cy + reach.y / world;
  /** @type {number} */
  const inX = clamp(gx, CITY_SPOTS[0].mx, CITY_SPOTS[1].mx);
  /** @type {number} */
  const inY = clamp(gy, CITY_SPOTS[0].my, CITY_SPOTS[2].my);
  /* far outside (a jump, a saved view): first bring the ground in the middle of the free part onto the city */
  /** @type {boolean} */
  let moved = inX !== gx || inY !== gy;
  cx += inX - gx;
  cy += inY - gy;
  /* the city is not a box: where the box reaches beyond the outline, bring the middle back a little inside it */
  if (!insideCity(cx + reach.x / world, cy + reach.y / world)) {
    /** @type {Spot | null} */
    const edge = nearestOnCity(cx + reach.x / world, cy + reach.y / world);
    if (edge) {
      /** @type {number} */
      const dx = edge.mx - (cx + reach.x / world);
      /** @type {number} */
      const dy = edge.my - (cy + reach.y / world);
      /** @type {number} */
      const far = Math.hypot(dx, dy);
      /* a hand move stops on the outline itself: pushing it inward on every frame would make the map jump back
         under the finger; jumps, animations and saved views end a little inside */
      /** @type {number} */
      const inward = far > 0 && !handMove ? Math.min(CITY_INSET, (CITY_INSET_SHARE * freeReach(lens, midX, midY)) / world) / far : 0;
      cx += dx * (1 + inward);
      cy += dy * (1 + inward);
      moved = true;
    }
  }
  for (/** @type {number} */ let step = 0; step < 4; step += 1) {
    /** @type {Rect} */
    const seen = seenCity(lens, cx, cy, world);
    /** @type {number} */
    const dx = cityShift(seen.left, seen.right, free.left, free.right);
    /** @type {number} */
    const dy = cityShift(seen.top, seen.bottom, free.top, free.bottom);
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) break;
    /** @type {Pixel} */
    const from = groundOf(lens, midX, midY);
    /** @type {Pixel} */
    const to = groundOf(lens, midX + dx, midY + dy);
    cx += (from.x - to.x) / world;
    cy += (from.y - to.y) / world;
    moved = true;
  }
  /** @type {{center?: LngLat, pitch?: number}} */
  const change = moved ? { center: new gl.LngLat(lngOf(cx), latOf(cy)) } : {};
  if (Math.abs(pitch - asked) > 0.01) change.pitch = pitch;
  return change;
}

/**
 * Give the steepest tilt allowed at a zoom: the look's full pitch from FLAT_ZOOM on, flat at CAP_FLAT_ZOOM and below,
 * eased in between.
 * @param {number} zoom The zoom.
 * @returns {number} The cap in degrees.
 */
function pitchCap(zoom) {
  return lookLean().pitch * clamp((zoom - CAP_FLAT_ZOOM) / (FLAT_ZOOM - CAP_FLAT_ZOOM), 0, 1);
}

/**
 * Apply pitchCap() to the tilt a camera change asks for. A zoom by hand (wheel, pinch, double click, any gesture)
 * makes the tilt follow the zoom: zooming out it comes down to the cap, zooming in it climbs back towards the wanted
 * tilt (tiltWanted: the look's pitch unless the user tilted by hand), smoothly, TILT_CLIMB of the remaining way per
 * zoom step. A tilt gesture is only held under the cap (it changes no zoom, see watchTilt). A camera move made by the
 * code (fits, jumps) keeps the pitch it was given, held under the cap.
 * @param {number} asked The pitch the camera change asks for, in degrees.
 * @param {number} zoom The zoom of the camera change.
 * @returns {number} The pitch to use.
 */
function cappedPitch(asked, zoom) {
  /** @type {number} */
  const cap = pitchCap(zoom);
  if (!map || tidying || !byHand()) return Math.min(asked, cap);
  /** @type {number} */
  const zoomed = zoom - map.getZoom();
  /** @type {number} */
  const target = Math.min(tiltWanted === null ? lookLean().pitch : tiltWanted, cap);
  /* the wheel's zoom animation asks, on every frame, for the pitch it started with, not the one the last frame got:
     go on from the pitch the map has now */
  /** @type {number} */
  const from = wheeling ? Math.max(asked, map.getPitch()) : asked;
  if (zoomed > 0.0001 && from < target) return from + (target - from) * Math.min(1, zoomed * TILT_CLIMB);
  return Math.min(from, cap);
}

/**
 * Tell whether the camera is moving because of the user's hand: a gesture with an originalEvent (handMove), or the
 * animation of a wheel turn or double click, which MapLibre runs without one (wheeling).
 * @returns {boolean} True for a move by hand.
 */
function byHand() {
  return handMove || wheeling;
}

/**
 * Remember the tilt the user chooses by hand: a tilt change by hand that leaves the zoom alone is a tilt gesture
 * (the cap only changes the tilt along with the zoom), and its end becomes the wanted tilt (tiltWanted).
 * @param {MapLike} live The map.
 * @returns {void}
 */
function watchTilt(live) {
  /** @type {number} */
  let zoomAtStart = live.getZoom();
  live.on('pitchstart', () => {
    zoomAtStart = live.getZoom();
  });
  live.on('pitchend', () => {
    if (handMove && Math.abs(live.getZoom() - zoomAtStart) < 0.01) tiltWanted = live.getPitch();
  });
}

/**
 * Set the zoom floor and the outer fence (maxBounds) for the current layout, then bring the view inside the limits.
 * The floor is MIN_ZOOM, or lower when the whole of Greater Paris would not fit the free part of the map at that zoom,
 * seen with the tilt pitchCap() allows down there (flat; a phone needs about zoom 9, a desktop about 10). The fence is the city box widened by the
 * canvas and by the farthest the camera centre can sit from the middle of the free part (at the steepest lean), so
 * MapLibre's own flat check never stops a camera that constrain() allows.
 * @returns {void}
 */
function applyLimits() {
  if (!map || !size.w || !size.h) return;
  /** @type {number} */
  /** @type {Rect} */
  const room = inset(free, { top: 8, right: 8, bottom: 8, left: 8 });
  /** @type {number} */
  let whole = cameraFor(CITY_SPOTS, room, MAX_ZOOM, FLAT).zoom;
  /* the tilt allowed at that zoom may be more than flat: frame again with it (twice is close enough) */
  for (/** @type {number} */ let round = 0; round < 2; round += 1) whole = cameraFor(CITY_SPOTS, room, MAX_ZOOM, { pitch: pitchCap(whole), bearing: 0 }).zoom;
  /** @type {number} */
  const floor = clamp(Math.min(MIN_ZOOM, whole), MIN_ZOOM_FLOOR, MIN_ZOOM);
  if (Math.abs(map.getMinZoom() - floor) > 0.005) map.setMinZoom(floor);
  /** @type {number} */
  const world = worldSize(floor);
  /** @type {Pixel} */
  const reach = groundOf(lensOf({ pitch: MAX_PITCH, bearing: 0 }), (free.left + free.right) / 2 - size.w / 2, (free.top + free.bottom) / 2 - size.h / 2);
  /** @type {number} */
  const far = Math.hypot(reach.x, reach.y);
  /** @type {number} */
  const padX = (far + size.w / 2) / world;
  /** @type {number} */
  const padY = (far + size.h / 2) / world;
  /** @type {[[number, number], [number, number]]} */
  const fence = [
    [lngOf(mercX(CITY.west) - padX), latOf(mercY(CITY.south) + padY)],
    [lngOf(mercX(CITY.east) + padX), latOf(mercY(CITY.north) - padY)],
  ];
  /** @type {string} */
  const key = fence.flat().map((value) => value.toFixed(5)).join(',');
  /** @type {LngLat} */
  const before = map.getCenter();
  if (key !== fenceKey) {
    /* During a move MapLibre works on a copy of the camera that carries the old fence, so a new one would be lost. */
    fenceLate = map.isMoving();
    if (!fenceLate) {
      fenceKey = key;
      map.setMaxBounds(fence);
    }
  }
  /** @type {LngLat} */
  const now = map.getCenter();
  /** @type {LngLat} */
  const wanted = constrain({ center: now, zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing() }).center || now;
  if (Math.abs(wanted.lng - before.lng) > 1e-7 || Math.abs(wanted.lat - before.lat) > 1e-7) tidy({ center: [wanted.lng, wanted.lat] });
}

/**
 * Jump the camera as part of the module's own housekeeping (limits, starting view, a look applied at once).
 * Unlike every other camera change, such a jump does not end the homing phase.
 * @param {CameraOptions} options Centre, zoom, pitch and/or bearing to jump to.
 * @returns {void}
 */
function tidy(options) {
  if (!map) return;
  tidying = true;
  try {
    map.jumpTo(options);
  } finally {
    tidying = false;
  }
}

/**
 * Move the camera, animated unless the user asked for reduced motion. Pitch and bearing change only when the view
 * names them.
 * @param {View} view Target centre and zoom, optionally pitch and bearing.
 * @param {'ease' | 'fly'} how A plain ease, or a flight for long trips.
 * @returns {void}
 */
function moveTo(view, how) {
  if (!map) return;
  homing = false;
  /** @type {CameraOptions} */
  const options = { center: [view.lng, view.lat], zoom: clamp(view.zoom, map.getMinZoom(), MAX_ZOOM) };
  if (view.pitch !== undefined) options.pitch = view.pitch;
  if (view.bearing !== undefined) options.bearing = view.bearing;
  if (reducedMotion()) map.jumpTo(options);
  else if (how === 'fly') map.flyTo({ ...options, curve: 1.2, duration: 900 });
  else map.easeTo({ ...options, duration: EASE_TIME });
}

/**
 * Bring the selected venue into the free part of the map when its raised pin or its name tag would be hidden (off
 * the free part, under the scope line or under the map buttons), and closer when the map is far out. Right after a
 * selection the map also comes a little closer (see roomyZoom) when the pin or its tag would cover the user's own
 * marker. The camera never zooms out, keeps its lean and does not move when the pin and its tag are already in full
 * view and leave the marker free.
 * @param {boolean} closer True right after a selection: also zoom in when the zoom is below SELECT_MIN_ZOOM, or to make
 *   room for the user's own marker.
 * @returns {void}
 */
function reveal(closer) {
  /** @type {Venue | null} */
  const venue = venueOf(state.selectedId);
  if (!map || !venue || !hasPlace(venue)) return;
  if (!closer && revealingId === venue.id && map.isMoving()) return;
  /** @type {View | null} */
  const framed = closer ? hopFrame(venue) || routeFrame(venue) : null;
  if (framed) {
    revealingId = venue.id;
    moveTo(framed, 'ease');
    return;
  }
  /** @type {number} */
  const zoom = map.getZoom();
  /** @type {Pixel | null} */
  const at = projector()(mercX(venue.lon), mercY(venue.lat));
  /** @type {Rect} */
  const safe = inset(free, pinRoom(look, pins.get(venue.id)));
  /** @type {boolean} */
  const inView = at !== null && at.x >= safe.left && at.x <= safe.right && at.y >= safe.top && at.y <= safe.bottom;
  /** @type {boolean} */
  const far = closer && zoom < SELECT_MIN_ZOOM;
  /* coming in from city zoom (after a flat fit, see leanFor) the camera takes the lean of the street zoom again */
  /** @type {Lean} */
  const lean = far ? leanFor(SELECT_ZOOM) : currentLean();
  /* a pin already in view stays where it is, unless a new selection stands on the user's own marker: then the map
     comes closer around it, so the two move apart (only for a new selection, so a later zoom by hand is kept) */
  /** @type {Pixel} */
  const aim = at && inView && !far ? at : aimAt(safe);
  /** @type {number} */
  const base = far ? SELECT_ZOOM : zoom;
  /** @type {number} */
  const roomy = closer ? roomyZoom(venue, base, lean, aim) : base;
  if (inView && !far && roomy === base) return;
  revealingId = venue.id;
  moveTo(far ? { ...cameraOn(venue.lon, venue.lat, roomy, lean, aim), pitch: lean.pitch, bearing: lean.bearing } : cameraOn(venue.lon, venue.lat, roomy, lean, aim), 'ease');
}

/**
 * Find the camera that shows a newly selected far venue together with the user's place and the whole walking route
 * between them (venues past HOP_FRAME_WALK minutes, which hopFrame leaves out): the route's points, the user's place
 * and the venue are fitted into the free part of the map, leaving room for the raised pin. Nothing moves when all of
 * them are already in view.
 * @param {Venue} venue The selected venue.
 * @returns {View | null} The camera, or null to bring the venue into view as usual.
 */
function routeFrame(venue) {
  if (!map || !look || !data.here.real) return null;
  /** @type {{meters: number, minutes: number, direction: string}} */
  const away = distanceOf(venue);
  if (!(away.meters > 0)) return null;
  /** @type {{coords: Array<[number, number]>, meters: number, minutes: number} | null} */
  const route = routeTo(venue);
  /** @type {Array<[number, number]>} */
  const line = route ? route.coords : [];
  /** @type {number} */
  const step = Math.max(1, Math.floor(line.length / 60));
  /** @type {Spot[]} */
  const spots = [
    { mx: mercX(venue.lon), my: mercY(venue.lat) },
    { mx: mercX(data.here.lon), my: mercY(data.here.lat) },
  ];
  for (/** @type {number} */ let index = 0; index < line.length; index += step) {
    spots.push({ mx: mercX(line[index][0]), my: mercY(line[index][1]) });
  }
  /** @type {Rect} */
  const area = inset(free, pinRoom(look, pins.get(venue.id)));
  if (area.right - area.left < 48 || area.bottom - area.top < 48) return null;
  /** @type {(mx: number, my: number) => (Pixel | null)} */
  const project = projector();
  /** @type {boolean} */
  const allSeen = spots.every((spot) => {
    /** @type {Pixel | null} */
    const seen = project(spot.mx, spot.my);
    return seen !== null && inBox(seen, area);
  });
  if (allSeen) return null;
  return fitView(spots, area, SELECT_ZOOM);
}

/**
 * In a look with the hop arc, find the camera that shows a newly selected venue together with the user's own place,
 * with room above them for the whole arc (the same rise rule as js/map-hop.js) and at least HOP_MIN_SPAN pixels
 * between the arc's two ends, so the hop and its landings can be seen and the raised pin stands clear of the user's
 * figure. Only for venues within HOP_FRAME_WALK minutes, and only when the current camera does not already show all
 * of that. The camera comes closer only as far as a near venue needs (at most HOP_MAX_ZOOM) and never leaves either
 * place out. When the two lie one behind the other on screen (a venue just south of the user, on a phone's short map
 * band) closeness alone cannot part them: then the map also turns, by at most HOP_TURN_MAX degrees, so the hop runs
 * more across the screen.
 * @param {Venue} venue The selected venue.
 * @returns {View | null} The camera, or null to bring the venue into view as usual.
 */
function hopFrame(venue) {
  /* the frame is kept without the dotted arc too: 我, the venue and the route between them stay in view */
  if (!map || !look || !meEl) return null;
  /** @type {{meters: number, minutes: number, direction: string}} */
  const away = distanceOf(venue);
  if (!(away.minutes <= HOP_FRAME_WALK) || !(away.meters > 0)) return null;
  /** @type {Insets} */
  const room = pinRoom(look, pins.get(venue.id));
  /** @type {Spot} */
  const there = { mx: mercX(venue.lon), my: mercY(venue.lat) };
  /** @type {Spot} */
  const here = { mx: mercX(data.here.lon), my: mercY(data.here.lat) };
  /** @type {Lean} */
  const now = currentLean();
  /** @type {View} */
  const current = { lng: map.getCenter().lng, lat: map.getCenter().lat, zoom: map.getZoom() };
  /** @type {number} */
  const span = hopSpan(current, now, there, here);
  /** @type {Rect} */
  const area = hopArea(room, span);
  if (area.right - area.left < 48 || area.bottom - area.top < HOP_BAND_MIN - 1) return null;
  /** @type {(mx: number, my: number) => (Pixel | null)} */
  const project = projector();
  /** @type {Pixel | null} */
  const seenThere = project(there.mx, there.my);
  /** @type {Pixel | null} */
  const seenHere = project(here.mx, here.my);
  if (span >= HOP_MIN_SPAN && seenThere && seenHere && inBox(seenThere, area) && inBox(seenHere, area)) return null;
  /** @type {View} */
  const kept = hopCamera(there, here, room, now.bearing, span);
  /** @type {number} */
  const keptSpan = hopSpan(kept, { pitch: kept.pitch ?? now.pitch, bearing: now.bearing }, there, here);
  if (keptSpan >= HOP_MIN_SPAN) return kept;
  /** @type {number} */
  const turned = turnAcross(there, here, now.bearing);
  if (Math.abs(turned - now.bearing) < 1) return kept;
  /** @type {View} */
  const view = hopCamera(there, here, room, turned, span);
  return hopSpan(view, { pitch: view.pitch ?? now.pitch, bearing: turned }, there, here) > keptSpan ? view : kept;
}

/**
 * Give the part of the free map the user's place and the selected venue must lie in for the hop: the room the raised
 * pin and its tag need (on the right also half the label of the user's figure beyond the map buttons), plus room above
 * for the top of the arc. On a phone's short map strip the arc's room gives way
 * first so a band of HOP_BAND_MIN pixels is kept (hopInset in js/frame.js); the post-move check (checkFrame) then
 * makes the picture smaller if the arc still reaches the chips.
 * @param {Insets} room The room the selected pin needs around its spot (pinRoom).
 * @param {number} span The distance between the arc's two ends on screen, in pixels.
 * @returns {Rect} The rectangle in container pixels.
 */
function hopArea(room, span) {
  /** @type {{top: number, bottom: number}} */
  const cut = hopInset(free.bottom - free.top, room.top, riseFor(span) + HOP_TOP_GAP, room.bottom, HOP_BAND_MIN);
  /* the user's figure and its label 我 stand on their spot too, so on the right they keep half the label
     clear of the map buttons as well (a short phone otherwise puts the figure under the expand button) */
  /** @type {number} */
  const meSide = chrome.right + (meLabel.w || 90) / 2;
  /** @type {Rect} */
  const across = inset(free, { ...room, right: Math.max(room.right, meSide), top: 0, bottom: 0 });
  return { left: across.left, right: across.right, top: free.top + cut.top, bottom: free.bottom - cut.bottom };
}

/**
 * Frame the user's place and the selected venue with a given bearing: close enough for HOP_MIN_SPAN pixels between
 * the arc's ends where that fits (at most HOP_MAX_ZOOM), never farther out than now or than SELECT_MIN_ZOOM unless
 * that is needed to show both, and with room above for the arc.
 * @param {Spot} there The venue.
 * @param {Spot} here The user's place.
 * @param {Insets} room The room the selected pin needs around its spot.
 * @param {number} bearing The bearing of the camera, in degrees.
 * @param {number} span The distance between the arc's ends with the current camera, in pixels.
 * @returns {View} The camera, with pitch and bearing named.
 */
function hopCamera(there, here, room, bearing, span) {
  /** @type {number} */
  const zoom = map ? map.getZoom() : SELECT_ZOOM;
  /** @type {Rect} */
  let area = hopArea(room, span);
  /** @type {View} */
  let view = { lng: 0, lat: 0, zoom };
  /* the arc's room depends on the span the new camera gives, and that on the room: two rounds settle it */
  for (/** @type {number} */ let round = 0; round < 2; round += 1) {
    /** @type {View} */
    const fitted = fitView([there, here], area, HOP_MAX_ZOOM, bearing);
    /** @type {number} */
    const wanted = Math.min(fitted.zoom, hopZoom(fitted, bearing, there, here, Math.max(zoom, SELECT_MIN_ZOOM)));
    /* a farther-out zoom is framed again around the area: zooming out about the container's middle (under the sheet
       on a phone) would drag both places towards the sheet */
    view = wanted < fitted.zoom - 1e-3 ? fitView([there, here], area, wanted, bearing) : fitted;
    area = hopArea(room, hopSpan(view, { pitch: view.pitch ?? 0, bearing }, there, here));
  }
  return view;
}

/**
 * Find the farthest-out zoom, from a lowest one up to the fitted one, at which the hop arc's ends lie HOP_MIN_SPAN
 * pixels apart. The ends do not part in step with the zoom (the venue's end sits a fixed height above its spot), so
 * the zoom is tried in steps of ME_ROOM_STEP.
 * @param {View} fitted The camera that frames both places as close as they fit.
 * @param {number} bearing The camera's bearing, in degrees.
 * @param {Spot} there The venue.
 * @param {Spot} here The user's place.
 * @param {number} lowest The farthest-out zoom to use when it already parts the ends.
 * @returns {number} The zoom (the fitted zoom when no lower step parts the ends enough).
 */
function hopZoom(fitted, bearing, there, here, lowest) {
  /** @type {Lean} */
  const lean = { pitch: fitted.pitch ?? 0, bearing };
  for (/** @type {number} */ let next = Math.min(lowest, fitted.zoom); next < fitted.zoom; next += ME_ROOM_STEP) {
    if (hopSpan({ ...fitted, zoom: next }, lean, there, here) >= HOP_MIN_SPAN) return next;
  }
  return fitted.zoom;
}

/**
 * Measure how far apart the two ends of the hop arc would be on screen for a camera: from just above the user's
 * place to the top of the venue's raised pin, where js/map-hop.js draws them.
 * @param {View} view The camera's centre and zoom.
 * @param {Lean} lean Its pitch and bearing.
 * @param {Spot} there The venue.
 * @param {Spot} here The user's place.
 * @returns {number} The distance in pixels (0 when a place would lie behind the camera).
 */
function hopSpan(view, lean, there, here) {
  if (!look) return 0;
  /** @type {Lens} */
  const lens = lensOf(lean);
  /** @type {number} */
  const world = worldSize(view.zoom);
  /** @type {number} */
  const cx = mercX(view.lng);
  /** @type {number} */
  const cy = mercY(view.lat);
  /** @type {Pixel | null} */
  const end = screenOfGround(lens, (there.mx - cx) * world, (there.my - cy) * world);
  /** @type {Pixel | null} */
  const start = screenOfGround(lens, (here.mx - cx) * world, (here.my - cy) * world);
  if (!end || !start) return 0;
  return Math.hypot(end.x - start.x, end.y - hopEndRise() - (start.y - HOP_START_UP));
}

/**
 * Say how high above the venue's spot the hop arc ends: at the top of its raised pin.
 * @returns {number} Pixels.
 */
function hopEndRise() {
  return look ? look.foot + look.lift + look.pinSelected * 0.9 : 70;
}

/**
 * Find the bearing that turns the line from the user's place to the venue towards running across the screen,
 * turning the map from its current bearing by at most HOP_TURN_MAX degrees.
 * @param {Spot} there The venue.
 * @param {Spot} here The user's place.
 * @param {number} bearing The current bearing, in degrees.
 * @returns {number} The new bearing, in degrees.
 */
function turnAcross(there, here, bearing) {
  /* compass direction of the line, clockwise from north (Mercator y grows southwards) */
  /** @type {number} */
  const heading = (Math.atan2(there.mx - here.mx, here.my - there.my) * 180) / Math.PI;
  /** @type {number} */
  let best = bearing;
  /** @type {number} */
  let bestTurn = Infinity;
  for (const across of [heading - 90, heading + 90]) {
    /** @type {number} */
    const turn = ((((across - bearing) % 360) + 540) % 360) - 180;
    if (Math.abs(turn) < Math.abs(bestTurn)) {
      bestTurn = turn;
      best = bearing + clamp(turn, -HOP_TURN_MAX, HOP_TURN_MAX);
    }
  }
  return best;
}

/**
 * Tell whether a pixel lies inside a rectangle.
 * @param {Pixel} at The pixel.
 * @param {Rect} box The rectangle.
 * @returns {boolean} True when it lies inside or on the edge.
 */
function inBox(at, box) {
  return at.x >= box.left && at.x <= box.right && at.y >= box.top && at.y <= box.bottom;
}

/**
 * Tell whether the raised pin and the name tag of a selected venue would cover the user's own figure (the ring on the
 * ground may lie under them), for a camera that shows the venue at a given pixel.
 * @param {Venue} venue The selected venue.
 * @param {number} zoom Zoom of the camera.
 * @param {Lean} lean Pitch and bearing of the camera.
 * @param {Pixel} aim Where the venue is seen, in container pixels.
 * @returns {boolean} True when they would touch.
 */
function coversMe(venue, zoom, lean, aim) {
  if (!meEl || !look) return false;
  /** @type {Lens} */
  const lens = lensOf(lean);
  /** @type {number} */
  const world = worldSize(zoom);
  /** @type {Pixel} */
  const offset = groundOf(lens, aim.x - size.w / 2, aim.y - size.h / 2);
  /** @type {Pixel | null} */
  const seen = screenOfGround(
    lens,
    offset.x + (mercX(data.here.lon) - mercX(venue.lon)) * world,
    offset.y + (mercY(data.here.lat) - mercY(venue.lat)) * world,
  );
  if (!seen) return false;
  /** @type {{discs: Disc[], slabs: Slab[]}} */
  const me = meShapes({ x: seen.x + size.w / 2, y: seen.y + size.h / 2 }, lean.pitch);
  /** @type {Pin | undefined} */
  const pin = pins.get(venue.id);
  /** @type {number} */
  const half = (pin ? tagWidthOf(pin) : 120) / 2 + 2;
  /** @type {Slab} */
  const tag = { owner: venue.id, left: aim.x - half, right: aim.x + half, top: aim.y - 2, bottom: aim.y + TAG_ROOM };
  return blocked(aim.x, aim.y - look.foot - look.lift - look.pinSelected / 2, look.pinSelected / 2 + 3, me.discs, []) || slabBlocked(tag, me.discs, []);
}

/**
 * Find the zoom at which a selected venue's raised pin and name tag leave the user's own figure free: the given zoom
 * when they already do, else the first step closer (at most ME_ROOM_ZOOM closer) that makes room. When no such step
 * does, the given zoom is kept (the selected pin is then drawn over the marker).
 * @param {Venue} venue The selected venue.
 * @param {number} zoom The zoom the camera would use.
 * @param {Lean} lean Pitch and bearing of the camera.
 * @param {Pixel} aim Where the venue is seen, in container pixels.
 * @returns {number} The zoom to use.
 */
function roomyZoom(venue, zoom, lean, aim) {
  /** @type {number} */
  const most = Math.min(MAX_ZOOM, zoom + ME_ROOM_ZOOM);
  for (/** @type {number} */ let next = zoom; next <= most + 1e-6; next += ME_ROOM_STEP) {
    if (!coversMe(venue, next, lean, aim)) return next;
  }
  return zoom;
}

/* ---------- the post-move check of a selection ---------- */

/**
 * Turn a window box into container pixels.
 * @param {DOMRect} box A box from getBoundingClientRect().
 * @param {DOMRect} host The map container's box.
 * @returns {Rect} The box in container pixels.
 */
function local(box, host) {
  return { left: box.left - host.left, top: box.top - host.top, right: box.right - host.left, bottom: box.bottom - host.top };
}

/**
 * Measure the clear part of the map from the interface as it is drawn now: below the search bar and the chips with
 * CLEAR_TOP_GAP to spare, above the scope line and (on a phone) the sheet's top edge with CHROME_GAP, inside the free
 * part. Only pieces that lie over the free part count, so the card of a wide window, which holds the chips, does not.
 * @returns {Rect | null} The clear part in container pixels, or null while the sheet or the scope line is moving.
 */
function clearArea() {
  if (!mapEl) return null;
  /** @type {DOMRect} */
  const host = mapEl.getBoundingClientRect();
  /** @type {Rect} */
  const box = { ...free };
  /**
   * Tell whether a box lies over the free part across the screen.
   * @param {Rect} r The box, in container pixels.
   * @returns {boolean} True when it overlaps the free part's width.
   */
  /** @type {(r: Rect) => boolean} */
  const across = (r) => r.right > free.left && r.left < free.right && r.bottom > 0 && r.top < size.h;
  for (const el of qsa('.filters-search, .filters-chips .chip')) {
    if (!el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') continue;
    /** @type {Rect} */
    const r = local(el.getBoundingClientRect(), host);
    if (across(r) && r.bottom < size.h / 2) box.top = Math.max(box.top, r.bottom + CLEAR_TOP_GAP);
  }
  /** @type {HTMLElement | null} */
  const scope = qs('#scope');
  if (scope && scope.getClientRects().length && getComputedStyle(scope).visibility !== 'hidden') {
    /** @type {DOMRect | null} */
    const line = restingBox(scope);
    if (!line) return null;
    /** @type {Rect} */
    const r = local(line, host);
    if (across(r)) {
      if (r.top + r.bottom > box.top + box.bottom) box.bottom = Math.min(box.bottom, r.top - CHROME_GAP);
      else box.top = Math.max(box.top, r.bottom + CHROME_GAP);
    }
  }
  if (!isDesktop()) {
    /** @type {HTMLElement | null} */
    const panel = qs('.panel');
    if (panel && panel.getClientRects().length) {
      /** @type {DOMRect | null} */
      const sheet = restingBox(panel);
      if (!sheet) return null;
      /** @type {Rect} */
      const r = local(sheet, host);
      if (across(r) && r.top < size.h) box.bottom = Math.min(box.bottom, r.top - CHROME_GAP);
    }
  }
  return box;
}

/**
 * Give the boxes nothing solid of the selection may cover: the map buttons and the 楼体 3D card, with CHROME_GAP
 * around them.
 * @returns {Rect[]} The boxes in container pixels.
 */
function keepOutBoxes() {
  if (!mapEl) return [];
  /** @type {DOMRect} */
  const host = mapEl.getBoundingClientRect();
  /** @type {Rect[]} */
  const boxes = [];
  for (const el of qsa('#map-tools > .icon-btn')) {
    if (!el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') continue;
    /** @type {Rect} */
    const r = local(el.getBoundingClientRect(), host);
    boxes.push({ left: r.left - CHROME_GAP, top: r.top - CHROME_GAP, right: r.right + CHROME_GAP, bottom: r.bottom + CHROME_GAP });
  }
  return boxes;
}

/**
 * Give the boxes of a selection that must be seen, as drawn with the camera of this moment: the raised pin (from the
 * look's sizes, so its landing squash does not count), its name tag, the top of the hop arc (as a strip over the pin,
 * so only its height counts) and, while the whole arc shows, the user's figure. The pin, its tag and the figure must
 * also stay off the map buttons (solid).
 * @param {Venue} venue The selected venue.
 * @returns {{parts: Rect[], solid: Rect[], spot: Pixel} | null} The boxes in container pixels and the venue's spot, or
 *   null when the pin cannot be measured now.
 */
function selectionBoxes(venue) {
  if (!map || !mapEl || !look) return null;
  /** @type {Pixel} */
  const spot = projectPlace(venue.lon, venue.lat);
  /** @type {DOMRect} */
  const host = mapEl.getBoundingClientRect();
  /** @type {number} */
  const half = look.pinSelected / 2;
  /** @type {Rect} */
  const pin = { left: spot.x - half, right: spot.x + half, top: spot.y - look.foot - look.lift - look.pinSelected, bottom: spot.y };
  /** @type {Pin | undefined} */
  const marker = pins.get(venue.id);
  /** @type {Rect} */
  let tag = { left: spot.x - 60, right: spot.x + 60, top: spot.y, bottom: spot.y + TAG_ROOM };
  if (marker && marker.attached && marker.tag.getClientRects().length) {
    /** @type {Rect} */
    const drawn = local(marker.tag.getBoundingClientRect(), host);
    if (drawn.right - drawn.left > 0) tag = drawn;
  }
  /** @type {Rect[]} */
  const parts = [pin, tag];
  /** @type {Rect[]} */
  const solid = [pin, tag];
  if (hop && hop.visible()) {
    /** @type {SVGGraphicsElement | null} */
    const dots = hop.element.querySelector('.map-hop__dots');
    /** @type {SVGGraphicsElement | null} */
    const badge = hop.element.querySelector('.map-hop__badge');
    if (dots) {
      /** @type {Rect} */
      const arc = local(dots.getBoundingClientRect(), host);
      if (arc.bottom > arc.top) parts.push({ left: pin.left, right: pin.right, top: arc.top - ARC_STROKE, bottom: pin.top });
    }
    /** @type {HTMLElement | null} */
    const figure = meEl ? meEl.querySelector('.map-me__figure') : null;
    if (badge && badge.style.display === 'none' && figure && figure.getClientRects().length) {
      /** @type {Rect} */
      const me = local(figure.getBoundingClientRect(), host);
      /* the figure is where the hop starts: it must not hide under the map buttons either */
      if (me.right > me.left) {
        parts.push(me);
        solid.push(me);
      }
    }
  }
  return { parts, solid, spot };
}

/**
 * Start the post-move check for a new selection (it runs once the camera has stopped).
 * @param {string} id The selected venue.
 * @returns {void}
 */
function startFrameCheck(id) {
  if (framing) window.clearTimeout(framing.timer);
  framing = { id, rounds: 0, tries: 0, timer: 0 };
  if (mapEl) mapEl.dataset.frame = 'moving';
  scheduleFrameCheck(FRAME_WAIT * 6);
}

/**
 * Run the post-move check after a pause, replacing a check already waiting.
 * @param {number} wait Milliseconds to wait.
 * @returns {void}
 */
function scheduleFrameCheck(wait) {
  if (!framing) return;
  window.clearTimeout(framing.timer);
  framing.timer = window.setTimeout(checkFrame, wait);
}

/**
 * Stop the post-move check, noting how it ended on the map element (data-frame: ok, fixed, short or dropped) for tests.
 * @param {string} how How it ended.
 * @returns {void}
 */
function endFrameCheck(how) {
  if (framing) window.clearTimeout(framing.timer);
  framing = null;
  if (mapEl) mapEl.dataset.frame = how;
}

/**
 * After the camera has framed a new selection, check the result as drawn: the raised pin, its name tag and the top of
 * the hop arc (and the user's figure while the whole arc shows) must lie in the clear part of the map (clearArea())
 * and the pin and its tag off the map buttons. When they do not, slide the picture, or make it smaller around the
 * venue, and check again, at most FRAME_ROUNDS times. A move by hand, a new selection or leaving the map ends it.
 * @returns {void}
 */
function checkFrame() {
  if (!framing || !map || !mapEl || !look) return;
  if (state.selectedId !== framing.id || state.tab !== 'map' || handMove) {
    endFrameCheck('dropped');
    return;
  }
  if (map.isMoving()) return;
  /** @type {Venue | null} */
  const venue = venueOf(framing.id);
  if (!venue || !hasPlace(venue)) {
    endFrameCheck('dropped');
    return;
  }
  measure();
  /** @type {Rect | null} */
  const clear = clearArea();
  /** @type {{parts: Rect[], solid: Rect[], spot: Pixel} | null} */
  const boxes = selectionBoxes(venue);
  if (!clear || !boxes) {
    framing.tries += 1;
    if (framing.tries > FRAME_RETRY.tries) endFrameCheck('short');
    else scheduleFrameCheck(FRAME_RETRY.every);
    return;
  }
  /** @type {{dx: number, dy: number, shrink: number, ok: boolean}} */
  const shift = frameShift(boxes.parts, boxes.solid, keepOutBoxes(), clear);
  if (shift.ok) {
    endFrameCheck(framing.rounds ? 'fixed' : 'ok');
    return;
  }
  if (framing.rounds >= FRAME_ROUNDS) {
    endFrameCheck('short');
    return;
  }
  framing.rounds += 1;
  /* through a leaning camera a slide also changes how big things look, so a picture that needed two slides already is
     made a little smaller as well, which always brings it to rest */
  /** @type {number} */
  const out = (shift.shrink > 1 ? Math.log2(shift.shrink) + 0.05 : 0) + (framing.rounds > 2 ? FRAME_SETTLE : 0);
  /** @type {number} */
  const zoom = clamp(map.getZoom() - out, map.getMinZoom(), MAX_ZOOM);
  /** @type {Pixel} */
  const target = { x: boxes.spot.x + shift.dx, y: boxes.spot.y + shift.dy };
  revealingId = venue.id;
  moveTo(cameraOn(venue.lon, venue.lat, zoom, currentLean(), target), 'ease');
  if (!map.isMoving()) scheduleFrameCheck(FRAME_WAIT);
}

/**
 * Show a set of venues at once: the ones named that have a pin on the map (else all the ones named), or every
 * listed result. The camera keeps its lean. The named venues that pass the filters are marked (see marked) until the
 * next selection, filter change or fit, and get a pin while marked even when 只看我能吃 hides them from the list (then
 * grey), so 在地图上看 on a list frames every place of the list that the filters let through.
 * @param {string[] | null} ids Venue ids to show (from vm:fit), or null for the listed results.
 * @returns {void}
 */
function fitResults(ids) {
  if (!map) return;
  measure();
  measureChrome();
  clearMarks();
  fittedAt = performance.now();
  /** @type {Venue[]} */
  const named = [];
  for (const id of ids || []) {
    /** @type {Venue | null} */
    const venue = venueOf(String(id));
    if (venue && hasPlace(venue)) named.push(venue);
  }
  for (const venue of named) {
    if (passesFilters(venue)) marked.add(venue.id);
  }
  syncPins();
  /** @type {Venue[]} */
  const shown = named.filter((venue) => Boolean(pins.get(venue.id) && /** @type {Pin} */ (pins.get(venue.id)).on));
  /** @type {Venue[]} */
  const listed = results().listed.map((row) => row.venue).filter(hasPlace);
  /* a search for a commune or a postcode of the inner ring moves the map there and frames what is around */
  /** @type {ReturnType<typeof queryPlace>} */
  const place = ids ? null : queryPlace();
  if (place && place.around) {
    frameAround(place.around, LOCATE_COUNT * 2);
    return;
  }
  /* a search draws every place it lists: each one is marked, so it gets a pin whatever the zoom */
  if (!ids && listed.length <= MARK_ALL_MAX) {
    for (const venue of listed) marked.add(venue.id);
    syncPins();
    for (const venue of listed) {
      /** @type {Pin | undefined} */
      const pin = pins.get(venue.id);
      if (pin && pin.on) {
        pin.el.classList.add('is-marked');
        attach(pin, true);
      }
    }
  }
  /** @type {Venue[]} */
  const venues = shown.length ? shown : named.length ? named : listed;
  if (!venues.length) {
    toast(t('map.noResults'));
    return;
  }
  for (const venue of shown) {
    /** @type {Pin} */
    const pin = /** @type {Pin} */ (pins.get(venue.id));
    pin.el.classList.add('is-marked');
    attach(pin, true);
  }
  if (mapEl) mapEl.classList.toggle('has-marks', marked.size > 0);
  /** @type {Spot[]} */
  const spots = venues.map((venue) => ({ mx: mercX(venue.lon), my: mercY(venue.lat) }));
  /** @type {View} */
  const view = fitView(spots, inset(free, fitRoom(look)));
  /* the sheet stays where the user put it: a search fit frames in the part of the map that can be seen */
  moveTo(view, 'ease');
  tapsQuiet = tapsQuietUntil(performance.now(), EASE_TIME, reducedMotion());
  requestPass();
}

/**
 * After the results change, check once things are quiet that a listed result can be seen in the free part of the map.
 * @returns {void}
 */
function requestNearby() {
  if (nearbyTimer) window.clearTimeout(nearbyTimer);
  nearbyTimer = window.setTimeout(() => {
    nearbyTimer = 0;
    showNearby();
  }, NEARBY_DELAY);
}

/**
 * When none of the listed results lies in the free part of the map, zoom out just enough to show the user's spot with
 * the nearest few results, clear of the map buttons and the scope line, so the list's "步行 7 分钟" never sits next
 * to an empty map. Only on the map tab with nothing selected or framed, while the map can be seen and is at rest, and
 * not right after a fit; it never zooms in and keeps the lean the user has.
 * @returns {void}
 */
function showNearby() {
  if (!map || !mapEl || !look || state.tab !== 'map' || state.selectedId || marked.size) return;
  if (handMove || map.isMoving() || performance.now() - fittedAt < NEARBY_CALM) return;
  if (!isDesktop() && state.sheet === 'full') return;
  measure();
  measureChrome();
  /** @type {VenueRow[]} */
  const rows = results().listed.filter((row) => hasPlace(row.venue));
  if (!rows.length) return;
  /** @type {(mx: number, my: number) => Pixel | null} */
  const project = projector();
  /** @type {Rect} */
  const room = inset(free, fitRoom(look));
  /** @type {(row: VenueRow) => boolean} */
  const inRoom = (row) => {
    /** @type {Pixel | null} */
    const at = project(mercX(row.venue.lon), mercY(row.venue.lat));
    return at !== null && at.x >= room.left && at.x <= room.right && at.y >= room.top && at.y <= room.bottom;
  };
  /* a search for a commune or a department ("Saint-Denis", "93") frames that place's own venues when none of them is
     in view, not the Paris places on a street named after it */
  /** @type {{dep: string | null, commune: string | null} | null} */
  const place = queryPlace();
  /** @type {VenueRow[]} */
  const inside = place ? rows.filter((row) => inQueryPlace(row.venue, place)) : [];
  if (inside.length && !inside.some(inRoom)) {
    /** @type {View} */
    const view = fitView(inside.map((row) => ({ mx: mercX(row.venue.lon), my: mercY(row.venue.lat) })), room);
    /* a whole department on a phone: lower the sheet first, then frame again in the larger free part */
    if (peekForWholeArea(view.zoom)) {
      window.setTimeout(showNearby, reducedMotion() ? 0 : 380);
      return;
    }
    moveTo(view, 'ease');
    tapsQuiet = tapsQuietUntil(performance.now(), EASE_TIME, reducedMotion());
    return;
  }
  if (rows.some(inRoom)) return;
  /** @type {VenueRow[]} */
  const nearest = [...rows].sort((a, b) => a.distance.meters - b.distance.meters).slice(0, NEARBY_COUNT);
  /** @type {Spot[]} */
  const spots = nearest.map((row) => ({ mx: mercX(row.venue.lon), my: mercY(row.venue.lat) }));
  /* the user's own place joins them only when the page knows it; the centre of Paris is never framed as "me" */
  if (data.here.real) spots.unshift({ mx: mercX(data.here.lon), my: mercY(data.here.lat) });
  if (!spots.length) return;
  moveTo(cameraFor(spots, room, Math.min(FIT_MAX_ZOOM, map.getZoom()), currentLean()), 'ease');
  tapsQuiet = tapsQuietUntil(performance.now(), EASE_TIME, reducedMotion());
}

/**
 * Lean a fitted camera by its zoom: flat at city zoom, where the look's tilt would squeeze Paris into a thin band,
 * the look's full pitch from street zoom on (LEAN_ZOOM), eased in between. The bearing stays as the user has it.
 * @param {number} zoom The zoom of the camera.
 * @returns {Lean} Pitch and bearing for that zoom.
 */
function leanFor(zoom) {
  /** @type {number} */
  const share = clamp((zoom - FLAT_ZOOM) / (LEAN_ZOOM - FLAT_ZOOM), 0, 1);
  return { pitch: lookLean().pitch * share, bearing: currentLean().bearing };
}

/**
 * Frame spots with the lean that suits the zoom the frame ends at (leanFor). Lean and zoom depend on each other, so
 * the frame is worked out up to three times, each time with the lean of the zoom found before.
 * @param {Spot[]} spots The places to frame.
 * @param {Rect} area The part of the map they must fit in, in container pixels.
 * @param {number} [maxZoom] The closest zoom the frame may use (FIT_MAX_ZOOM unless named).
 * @param {number} [bearing] The bearing to frame with, in degrees (the current one unless named).
 * @returns {View} The camera, with its pitch and bearing named so moveTo() applies them.
 */
function fitView(spots, area, maxZoom = FIT_MAX_ZOOM, bearing = currentLean().bearing) {
  /** @type {Lean} */
  let lean = { ...leanFor(FLAT_ZOOM), bearing };
  /** @type {View} */
  let view = cameraFor(spots, area, maxZoom, lean);
  for (/** @type {number} */ let round = 0; round < 3; round += 1) {
    /** @type {Lean} */
    const next = { ...leanFor(view.zoom), bearing };
    if (Math.abs(next.pitch - lean.pitch) < 0.5) break;
    lean = next;
    view = cameraFor(spots, area, maxZoom, lean);
  }
  return { ...view, pitch: lean.pitch, bearing: lean.bearing };
}

/**
 * Take the marks of the last fit off the pins.
 * @returns {void}
 */
function clearMarks() {
  if (!marked.size) return;
  for (const id of marked) {
    /** @type {Pin | undefined} */
    const pin = pins.get(id);
    if (pin) pin.el.classList.remove('is-marked');
  }
  marked.clear();
  if (mapEl) mapEl.classList.remove('has-marks');
  requestPass();
}

/**
 * Fly to the home view (homeView: the user's position, or the centre of Paris), lean and turn the way the look asks,
 * and let the ring around "me" pulse.
 * @returns {void}
 */
function goHome() {
  if (!map) return;
  measure();
  /** @type {Lean} */
  const lean = lookLean();
  tiltWanted = null;
  moveTo({ ...homeView(), pitch: lean.pitch, bearing: lean.bearing }, 'fly');
  pulseMe();
}

/**
 * Handle the locate button: ask the browser for the position (the browser asks the user first; js/ui/venue-nav.js
 * holds the one call), measure from it and fly there; without it, say so and show the centre of Paris. The position
 * is used on this page only, never saved or sent.
 * @param {HTMLElement} button The button, disabled while the browser answers.
 * @returns {void}
 */
function locate(button) {
  if (button.getAttribute('aria-disabled') === 'true') return;
  button.setAttribute('aria-disabled', 'true');
  askPosition().then((position) => {
    button.removeAttribute('aria-disabled');
    if (!position) {
      toast(t('map.locate.failed'));
      goHome();
      return;
    }
    framingHere = true;
    setHere(position);
    framingHere = false;
    frameAround(position, LOCATE_COUNT);
  });
}

/**
 * Frame the user's position with the nearest listed places once the map can move: at once when it is loaded, else
 * when it first settles.
 * @param {{lon: number, lat: number}} point The user's position.
 * @returns {void}
 */
function frameWhenReady(point) {
  if (map && map.loaded()) {
    frameAround(point, LOCATE_COUNT);
    return;
  }
  window.setTimeout(() => frameWhenReady(point), 300);
}

/**
 * Frame a point with the nearest listed places, clear of the map buttons: the locate button frames the user with the
 * 5 nearest places, a search for a commune frames the commune's centre with the nearest ones.
 * @param {{lon: number, lat: number}} point The point.
 * @param {number} howMany How many of the nearest listed places join it.
 * @returns {void}
 */
function frameAround(point, howMany) {
  if (!map) return;
  measure();
  measureChrome();
  /** @type {(venue: Venue) => number} */
  const far = (venue) => (venue.lon - point.lon) ** 2 * Math.cos((point.lat * Math.PI) / 180) ** 2 + (venue.lat - point.lat) ** 2;
  /** @type {Venue[]} */
  const sorted = results().listed.map((row) => row.venue).filter(hasPlace).sort((a, b) => far(a) - far(b));
  /* in the sparse suburbs the fifth nearest place can be 4 km away: the frame keeps to AROUND_KM (at least one
     place), so the map stays at a zoom where the places there get pins */
  /** @type {number} */
  const reach = (AROUND_KM / 111) ** 2;
  /** @type {Venue[]} */
  const nearest = sorted.slice(0, howMany).filter((venue, index) => index === 0 || far(venue) <= reach);
  /** @type {Spot[]} */
  const spots = [{ mx: mercX(point.lon), my: mercY(point.lat) }, ...nearest.map((venue) => ({ mx: mercX(venue.lon), my: mercY(venue.lat) }))];
  fittedAt = performance.now();
  moveTo(fitView(spots, inset(free, fitRoom(look))), 'ease');
  tapsQuiet = tapsQuietUntil(performance.now(), EASE_TIME, reducedMotion());
  pulseMe();
}

/**
 * Follow a new point of data.here: put "me" on the map at the user's position (or take it off when there is none),
 * draw the scope line again and fly to the new home view.
 * @returns {void}
 */
function onHere() {
  mountScope(!mapEl || mapEl.dataset.state !== 'failed');
  /* a venue page (a deep link) keeps its camera: only the distances change */
  if (!map || !gl) return;
  if (data.here.real) {
    if (meMarker) meMarker.setLngLat([data.here.lon, data.here.lat]);
    else addMe(gl);
  } else if (meMarker) {
    meMarker.remove();
    meMarker = null;
    meEl = null;
  }
  syncPins();
  syncHop();
  if (!framingHere && !state.selectedId) goHome();
}

/**
 * Ask for one camera check on the next frame: limits first, then the starting view or the selected venue; after a
 * new window size, the place that was in the middle of the free part is put back there.
 * While the camera leans to a new look the check waits; it runs when the camera has arrived.
 * @param {'layout' | 'select'} mode Why the check is needed; "select" wins over "layout".
 * @returns {void}
 */
function requestCamera(mode) {
  if (mode === 'select' || revealMode === 'none') revealMode = mode;
  if (cameraQueued) return;
  cameraQueued = true;
  window.requestAnimationFrame(() => {
    cameraQueued = false;
    if (!map) return;
    if (leaning && map.isMoving()) {
      requestPass();
      return;
    }
    /** @type {'none' | 'layout' | 'select'} */
    const why = revealMode;
    revealMode = 'none';
    /** @type {boolean} */
    const resized = Boolean(mapEl) && (/** @type {HTMLElement} */ (mapEl).clientWidth !== size.w || /** @type {HTMLElement} */ (mapEl).clientHeight !== size.h);
    measure();
    measureChrome();
    applyLimits();
    if (state.selectedId) {
      if (sheetCoversMap()) {
        if (why === 'select') revealLaterId = state.selectedId;
      } else {
        /** @type {boolean} */
        const closer = why === 'select' || revealLaterId === state.selectedId;
        revealLaterId = null;
        reveal(closer);
        if (closer) startFrameCheck(state.selectedId);
      }
    } else if (homing) {
      /** @type {View} */
      const home = startView ? cameraAt(startView.lng, startView.lat, startView.zoom, lookLean(), 0) : homeView();
      tidy({ center: [home.lng, home.lat], zoom: home.zoom, pitch: lookLean().pitch, bearing: lookLean().bearing });
    } else if (resized && anchor) {
      /** @type {View} */
      const kept = cameraAt(anchor.lng, anchor.lat, map.getZoom(), currentLean(), 0);
      tidy({ center: [kept.lng, kept.lat] });
    }
    requestPass();
  });
}

/**
 * Tell whether the sheet covers the map: on a phone, at full height.
 * @returns {boolean} True when there is no usable map to frame a venue in.
 */
function sheetCoversMap() {
  return !isDesktop() && state.sheet === 'full';
}

/**
 * Give the place seen in the middle of the free part of the map.
 * @returns {LngLat | null} The place, or null while the map is not running.
 */
function middlePlace() {
  if (!map) return null;
  /** @type {LngLat} */
  const place = map.unproject([(free.left + free.right) / 2, (free.top + free.bottom) / 2]);
  return { lng: place.lng, lat: place.lat };
}

/**
 * Save the current view to the state a moment after the map stopped moving: the place in the middle of the free part
 * and the zoom, so the view comes back right in another layout too (a phone's sheet or a desktop's side card).
 * @returns {void}
 */
function saveViewSoon() {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    /** @type {LngLat | null} */
    const place = middlePlace();
    if (!map || !place) return;
    set({ mapView: { lng: Number(place.lng.toFixed(5)), lat: Number(place.lat.toFixed(5)), zoom: Number(map.getZoom().toFixed(2)) } });
  }, SAVE_DELAY);
}

/* ---------- pins ---------- */

/**
 * Tell whether a venue has usable coordinates.
 * @param {Venue} venue The venue to check.
 * @returns {boolean} True when longitude and latitude are numbers.
 */
function hasPlace(venue) {
  return Number.isFinite(venue.lon) && Number.isFinite(venue.lat);
}

/**
 * Give the kind of a venue, falling back to "options" for an unknown value.
 * @param {Venue} venue The venue.
 * @returns {'vegan' | 'vegetarian' | 'options'} A kind that has a pin style.
 */
function kindOf(venue) {
  return venue.kind === 'vegan' || venue.kind === 'vegetarian' ? venue.kind : 'options';
}

/**
 * Give the name to show for a venue.
 * @param {Venue} venue The venue.
 * @returns {string} Its name, or a plain stand-in when it has none.
 */
function nameOf(venue) {
  return String(venue.name || '').trim() || UNNAMED;
}

/* ---------- the count inside a pin (能吃几道) ---------- */

/**
 * The count field of a pin before its first paintCount.
 * @type {number}
 */
const COUNT_UNDRAWN = -2;
/**
 * The count field of a pin that shows its kind's icon because the count is not known.
 * @type {number}
 */
const COUNT_UNKNOWN = -1;

/**
 * Draw the face of a pin: the kind's icon. A number on a pin would read as a cluster, so the menu's dish count is
 * said on the list row and the venue page, never on the pin (count is kept in the signature for the callers and
 * the spoken label). Classes: is-nocount for the icon (the grey is-nomatch, for a place whose tags say it does not
 * suit the profile, is set by updatePin). Only the standing body shows the face; the small dot form never does.
 * Touches the element only when the shown face changes.
 * @param {Pin} pin The pin.
 * @param {import('./store.js').EatCount | null} _count The count (eatCount()); not drawn.
 * @returns {void}
 */
function paintCount(pin, _count) {
  if (pin.count === COUNT_UNKNOWN) return;
  pin.count = COUNT_UNKNOWN;
  /** @type {DOMTokenList} */
  const classes = pin.el.classList;
  classes.remove('has-count', 'is-zero', 'is-long');
  classes.add('is-nocount');
  mount(pin.num, icon(KIND[isPending(pin.venue) ? 'pending' : kindOf(pin.venue)].icon, { size: 18 }));
}

/**
 * Say the count of a row in words for the spoken label of its pin.
 * @param {VenueRow} row The venue with its match.
 * @returns {string} For example "能吃 7 道", "能吃 12 道（按菜单标注）", "没有符合你忌口的菜" or "菜单上没有标注你能吃的"
 *   (eatWords()); empty when the count is not known.
 */
function countLabel(row) {
  /** @type {import('./store.js').EatCount | null} */
  const count = eatCount(row.venue);
  return count ? eatWords(count, row.venue) : '';
}

/**
 * Create the marker of a venue: a contact shadow on the ground, the small dot form, the standing body with the
 * number of dishes the user can eat (or, while that is not known, the kind's icon; see paintCount) and the name
 * tag. The element is built once; afterwards only its classes and texts change.
 * @param {MapLibrary} library The MapLibre library.
 * @param {Venue} venue The venue.
 * @returns {Pin} The pin record, not yet on the map.
 */
function createPin(library, venue) {
  /** @type {HTMLButtonElement} */
  const el = document.createElement('button');
  el.type = 'button';
  el.className = `map-pin map-pin--${kindOf(venue)} is-dot`;
  el.dataset.id = venue.id;
  el.tabIndex = -1;
  /* the face (a number or the kind's icon) is drawn by paintCount at the first updatePin */
  el.classList.add('map-pin--real');
  if (isPending(venue)) el.classList.add('map-pin--pending');
  if (venue.level === 'limited') el.classList.add('map-pin--limited');
  mount(el, html`<span class="map-pin__ground"></span><span class="map-pin__dot"></span><span class="map-pin__in"><span class="map-pin__body"><span class="map-pin__num"></span></span></span><span class="map-pin__tag">${nameOf(venue)}</span>`);
  /** @type {MarkerLike} */
  const marker = new library.Marker({ element: el, ...STANDING }).setLngLat([venue.lon, venue.lat]);
  return {
    id: venue.id,
    venue,
    el,
    num: /** @type {HTMLElement} */ (el.querySelector('.map-pin__num')),
    tag: /** @type {HTMLElement} */ (el.querySelector('.map-pin__tag')),
    marker,
    mx: mercX(venue.lon),
    my: mercY(venue.lat),
    rank: 0,
    seq: 0,
    on: false,
    attached: false,
    dot: true,
    nomatch: false,
    selected: false,
    tab: false,
    count: COUNT_UNDRAWN,
    label: '',
    tagWidth: 0,
  };
}

/**
 * Write the spoken label of a pin: name, kind, how many dishes fit the user's diet (as the list says it) and the
 * walk, which is a straight-line estimate.
 * @param {VenueRow} row The venue with its match and distance.
 * @returns {string} For example "Daimant Saint-Honoré，纯素店，步行约 21 分钟（直线估算）" (straight line where the
 *   street network does not reach), with "能吃 12 道（按菜单标注）" before the walk when its menu count is known.
 */
function pinLabel(row) {
  /** @type {string} */
  const way = pinWay(row);
  /** @type {string} */
  const kind = realKindLabel(row.venue);
  return [nameOf(row.venue), kind, kind.includes(row.fit.short) ? '' : row.fit.short, countLabel(row), way].filter(Boolean).join(t('fmt.sep'));
}

/**
 * Say the way to a venue for the spoken label of its pin: the walking time up to FAR_WALK minutes, the distance
 * beyond it, and how it was estimated.
 * @param {VenueRow} row The venue with its distance.
 * @returns {string} For example "步行约 4 分钟（沿街道估算）" or "直线距离 8.9 公里".
 */
function pinWay(row) {
  if (row.distance.minutes > FAR_WALK) return t(row.distance.street ? 'map.pin.walkDistance' : 'map.pin.lineDistance', { distance: formatMeters(row.distance.meters) });
  return t('map.pin.walk', { minutes: formatMinutes(row.distance.minutes), how: wayWord(row.distance) });
}

/**
 * Switch a pin between its full form and its small dot.
 * @param {Pin} pin The pin.
 * @param {boolean} dot True for the dot.
 * @returns {void}
 */
function setDot(pin, dot) {
  if (pin.dot === dot) return;
  pin.dot = dot;
  pin.el.classList.toggle('is-dot', dot);
}

/**
 * Make a pin reachable with the Tab key or take it out of the tab order.
 * @param {Pin} pin The pin.
 * @param {boolean} tab True to make it reachable.
 * @returns {void}
 */
function setTab(pin, tab) {
  if (pin.tab === tab) return;
  pin.tab = tab;
  pin.el.tabIndex = tab ? 0 : -1;
}

/**
 * Bring a pin in line with its row: number, grey "nothing fits" state (a dot; such pins are on the map only with
 * 看全部 on, or when the venue is selected), selected state and spoken label.
 * @param {Pin} pin The pin to update.
 * @param {VenueRow} row The venue with its match and distance.
 * @returns {void}
 */
function updatePin(pin, row) {
  paintCount(pin, eatCount(row.venue));
  pin.rank = realRank(row);
  /** @type {boolean} */
  const nomatch = row.fit.level === 'no';
  if (pin.nomatch !== nomatch) {
    pin.nomatch = nomatch;
    pin.el.classList.toggle('is-nomatch', nomatch);
  }
  /** @type {boolean} */
  const selected = pin.id === state.selectedId;
  if (pin.selected !== selected) {
    pin.selected = selected;
    pin.el.classList.toggle('is-selected', selected);
    if (selected) {
      pin.el.setAttribute('aria-current', 'true');
      setDot(pin, false);
    } else {
      pin.el.removeAttribute('aria-current');
    }
  }
  /** @type {string} */
  const label = pinLabel(row);
  if (pin.label !== label) {
    pin.label = label;
    pin.el.setAttribute('aria-label', label);
  }
}

/**
 * Bring the pins in line with the current results: add, update and remove markers, reusing their elements.
 * The map shows the listed venues: with 只看我能吃 on (the default) only those with a fitting dish, with 看全部 also
 * the grey pins of the others. The venues marked by the last fit (a list's 在地图上看) keep their pins too, grey when
 * they have no fitting dish, and so does the selected venue, even when the filters would hide it.
 * Every listed venue is a GPU dot and a compact pin of the symbol layer PINS (feedDots; MapLibre hides the pins and
 * labels that would collide), and only the selected, the highlighted and the marked ones get a larger DOM pin.
 * @param {boolean} [fresh] False to keep the listed rows of the last call and only choose the DOM pins again (after a
 *   camera move); true (the default) to read the results again.
 * @returns {void}
 */
function syncPins(fresh = true) {
  if (!map || !mapEl || !gl) return;
  if (fresh) {
    listedRows = results().listed.filter((row) => hasPlace(row.venue));
    feedDots(listedRows);
  }
  syncPinFilter();
  /** @type {Map<string, VenueRow>} */
  const wanted = new Map();
  for (const id of marked) {
    /** @type {Venue | null} */
    const venue = venueOf(id);
    if (venue && hasPlace(venue) && !wanted.has(id)) wanted.set(id, rowOf(venue));
  }
  /** @type {Venue | null} */
  const chosen = venueOf(state.selectedId);
  if (chosen && hasPlace(chosen) && !wanted.has(chosen.id)) wanted.set(chosen.id, rowOf(chosen));
  /** @type {Venue | null} */
  const hovered = venueOf(hoverId);
  if (hovered && hasPlace(hovered) && !wanted.has(hovered.id)) wanted.set(hovered.id, rowOf(hovered));
  /** @type {number} */
  let seq = 0;
  for (const [id, row] of wanted) {
    /** @type {Pin} */
    const pin = pins.get(id) || createPin(gl, row.venue);
    pins.set(id, pin);
    updatePin(pin, row);
    pin.on = true;
    pin.seq = seq;
    seq += 1;
  }
  for (const pin of pins.values()) {
    if (!wanted.has(pin.id)) pin.on = false;
  }
  order = [...pins.values()].filter((pin) => pin.on).sort((a, b) => b.rank - a.rank || (a.id < b.id ? -1 : 1));
  cull(true);
  sortPins();
  if (hoverId) setHover(hoverId);
  requestPass();
}

/**
 * Rank a real venue's pin for the collision pass and the cap: the best diet fit first, then the vegan places, the
 * vegetarian ones, the places with options and those with limited options.
 * @param {VenueRow} row The row of a real venue.
 * @returns {number} Larger for a more important pin.
 */
function realRank(row) {
  /** @type {Record<string, number>} */
  const fit = { fits: 30, check: 20, ask: 10, no: 0 };
  /** @type {number} */
  const kind = row.venue.kind === 'vegan' ? 3 : row.venue.kind === 'vegetarian' ? 2 : row.venue.level === 'limited' ? 0 : 1;
  return (fit[row.fit.level] || 0) + kind + (row.fit.veganListed && state.profile.base === 'vegan' ? 5 : 0);
}

/**
 * Hand the listed real venues to the GPU dot layer: one point per venue with its kind (k), whether OpenStreetMap
 * marks it unfit for the profile (g) and whether its offer is limited (l). Waits for the style when it is not ready.
 * @param {VenueRow[]} rows The listed real venues with a place.
 * @returns {void}
 */
function feedDots(rows) {
  /** @type {{setData: (content: FeatureCollection) => void} | undefined} */
  const source = map ? map.getSource(DOTS) : undefined;
  if (!source) {
    /* wait for the style once, and only when it was built with the dots */
    if (styleReady && dotsBuilt && !dotsWaiting) {
      dotsWaiting = true;
      styleReady.then(() => {
        dotsWaiting = false;
        if (map && map.getSource(DOTS)) feedDots(listedRows);
      });
    }
    return;
  }
  /** @type {Map<string, number>} */
  const ranks = rankPins(rows.map((row) => {
    /** @type {import('./store.js').EatCount | null} */
    const count = eatCount(row.venue);
    return { id: row.venue.id, kind: kindOf(row.venue), nomatch: Boolean(row.fit && row.fit.level === 'no'), count: count ? count.n : -1, meters: row.distance ? row.distance.meters : Infinity };
  }));
  /** @type {FeatureCollection} */
  const content = {
    type: 'FeatureCollection',
    features: rows.filter((row) => !isPending(row.venue)).map((row) => pinFeature(row, ranks)),
  };
  source.setData(content);
  feedPending(map, rows);
}

/**
 * Build the point of a listed real venue for the dots and the compact pins: its kind (k), whether OpenStreetMap marks
 * it unfit for the profile (g), whether its offer is limited (l), its rank (r, rankPins), its short name (nm), its
 * grey category (ct) and its two badge images, without (b) and with (bc) the dish-count pill.
 * @param {VenueRow} row The venue with its fit.
 * @param {Map<string, number>} ranks The sort keys of rankPins().
 * @returns {object} The GeoJSON feature.
 */
function pinFeature(row, ranks) {
  /** @type {Venue} */
  const venue = row.venue;
  /** @type {boolean} */
  const nomatch = Boolean(row.fit && row.fit.level === 'no');
  /** @type {string} */
  const tone = nomatch ? 'nomatch' : kindOf(venue);
  /** @type {string} */
  const iconName = pinIconOf(venue);
  /** @type {import('./store.js').EatCount | null} */
  const count = eatCount(venue);
  /** @type {string} */
  const pill = count && !nomatch ? countPill(count.n, venue) : '';
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [venue.lon, venue.lat] },
    properties: {
      id: venue.id, k: kindOf(venue), g: nomatch ? 1 : 0, l: venue.level === 'limited' ? 1 : 0,
      r: ranks.has(venue.id) ? ranks.get(venue.id) : ranks.size,
      nm: shortName(nameOf(venue), undefined, '...'), ct: pinCategory(venue),
      b: badgeId(iconName, tone, ''), bc: badgeId(iconName, tone, pill),
    },
  };
}

/**
 * Open the venue whose pin, dot or ring lies under a tap or click on the map: the nearest one within TAP_REACH pixels
 * of it (a 44px target, larger than the drawn badge), a shown compact pin before a bare dot.
 * @param {{point?: {x: number, y: number}}} event The MapLibre click event.
 * @returns {void}
 */
function onMapTap(event) {
  if (!map || !event || !event.point || performance.now() < tapsQuiet || (pressWatch && pressWatch.quietClick())) return;
  /** @type {{x: number, y: number}} */
  const at = event.point;
  /** @type {any} */
  const live = map;
  if (openPlaceAt(at)) return;
  if (places().only) return;
  /** @type {string[]} */
  const layers = [PINS, DOT_HIT, PENDING_HIT].filter((id) => live.getLayer(id));
  /** @type {Array<{properties?: {id?: unknown}, layer?: {id?: string}, geometry?: {coordinates?: number[]}}>} */
  const found = live.queryRenderedFeatures([[at.x - TAP_REACH, at.y - TAP_REACH], [at.x + TAP_REACH, at.y + TAP_REACH]], { layers });
  /** @type {string | null} */
  let best = null;
  /** @type {number} */
  let bestScore = Infinity;
  for (const feature of found) {
    /** @type {unknown} */
    const id = feature.properties ? feature.properties.id : null;
    /** @type {number[] | undefined} */
    const coords = feature.geometry ? feature.geometry.coordinates : undefined;
    if (typeof id !== 'string' || !coords || !venueOf(id)) continue;
    /** @type {{x: number, y: number}} */
    const spot = map.project([coords[0], coords[1]]);
    /** @type {number} */
    const score = Math.hypot(spot.x - at.x, spot.y - at.y) - (feature.layer && feature.layer.id === PINS ? 8 : 0);
    if (score < bestScore) {
      bestScore = score;
      best = id;
    }
  }
  if (best) showVenue(best);
}

/**
 * Open the saved place whose bookmark lies under a tap: the nearest bookmark within TAP_REACH pixels of its middle
 * (the bookmark stands above its place). A saved venue opens its page; a marker opens its card (event vm:place).
 * @param {{x: number, y: number}} at The tap, in the map's pixels.
 * @returns {boolean} True when a bookmark was under the tap.
 */
function openPlaceAt(at) {
  /** @type {any} */
  const live = map;
  if (!live || !live.getLayer(MY_PINS)) return false;
  /** @type {Array<{properties?: {pid?: unknown, vid?: unknown}, geometry?: {coordinates?: number[]}}>} */
  const found = live.queryRenderedFeatures([[at.x - TAP_REACH, at.y - TAP_REACH], [at.x + TAP_REACH, at.y + TAP_REACH + MARK_HEIGHT]], { layers: [MY_PINS] });
  /** @type {{pid: string, vid: string} | null} */
  let best = null;
  /** @type {number} */
  let bestScore = Infinity;
  for (const feature of found) {
    /** @type {Record<string, unknown>} */
    const props = feature.properties || {};
    /** @type {number[] | undefined} */
    const coords = feature.geometry ? feature.geometry.coordinates : undefined;
    if (typeof props.pid !== 'string' || !props.pid || !coords) continue;
    /** @type {{x: number, y: number}} */
    const spot = live.project([coords[0], coords[1]]);
    /** @type {number} */
    const score = Math.hypot(spot.x - at.x, spot.y - MARK_HEIGHT / 2 - at.y);
    if (score <= TAP_REACH + MARK_HEIGHT / 2 && score < bestScore) {
      bestScore = score;
      best = { pid: props.pid, vid: typeof props.vid === 'string' ? props.vid : '' };
    }
  }
  if (!best) return false;
  if (best.vid && venueOf(best.vid)) showVenue(best.vid);
  else document.dispatchEvent(new CustomEvent('vm:place', { detail: { id: best.pid } }));
  return true;
}

/**
 * Put the pins on the page in the order of the result list, so that Tab visits them in that order. The pin that has
 * the keyboard focus stays where it is (moving it would drop the focus).
 * @returns {void}
 */
function sortPins() {
  /** @type {HTMLElement | null} */
  const parent = mapEl ? qs('.maplibregl-canvas-container', mapEl) : null;
  if (!parent) return;
  /** @type {Pin[]} */
  const shown = [];
  for (const node of parent.querySelectorAll(':scope > .map-pin')) {
    /** @type {Pin | undefined} */
    const pin = pins.get(/** @type {HTMLElement} */ (node).dataset.id || '');
    if (pin) shown.push(pin);
  }
  if (shown.every((pin, index) => index === 0 || shown[index - 1].seq <= pin.seq)) return;
  for (const pin of [...shown].sort((a, b) => a.seq - b.seq)) {
    if (pin.el !== document.activeElement) parent.appendChild(pin.el);
  }
}

/**
 * Move a pin just put on the page to its place among the other pins (MapLibre adds every marker at the end), so that
 * Tab still visits the pins in the order of the result list.
 * @param {Pin} pin The pin just put on the page.
 * @returns {void}
 */
function placeInOrder(pin) {
  /** @type {ParentNode | null} */
  const parent = pin.el.parentNode;
  if (!parent) return;
  for (const node of parent.children) {
    /** @type {Pin | undefined} */
    const other = node !== pin.el && node.classList.contains('map-pin') ? pins.get(/** @type {HTMLElement} */ (node).dataset.id || '') : undefined;
    if (other && other.seq > pin.seq) {
      parent.insertBefore(pin.el, node);
      return;
    }
  }
}

/**
 * Put a pin's marker on the page or take it off. A marker on the page is moved by MapLibre on every frame, so the
 * ones far outside the view are taken off.
 * @param {Pin} pin The pin.
 * @param {boolean} attached True to put it on the page.
 * @returns {void}
 */
function attach(pin, attached) {
  if (!map || pin.attached === attached) return;
  pin.attached = attached;
  if (!attached) {
    pin.marker.remove();
    return;
  }
  pin.marker.addTo(map);
  placeInOrder(pin);
  /* addTo() writes the library's own spoken name ("Map marker") over the venue's */
  if (pin.label) pin.el.setAttribute('aria-label', pin.label);
}

/**
 * Capture the current camera in a test that tells whether a place is near enough to the view for its marker to stay
 * on the page: within CULL_REACH of the view's width to each side and of its height below it, and beyond its far
 * edge within CULL_REACH of the depth of ground the view shows. (On a leaning map the far ground crowds together
 * under the horizon, so that side is judged on the ground, not on screen.)
 * @returns {(mx: number, my: number) => boolean} True for a place in Web Mercator units that is near the view.
 */
function nearTest() {
  /** @type {Lens} */
  const lens = lensOf(currentLean());
  /** @type {LngLat} */
  const center = map ? map.getCenter() : { lng: 0, lat: 0 };
  /** @type {number} */
  const world = worldSize(map ? map.getZoom() : 0);
  /** @type {number} */
  const cx = mercX(center.lng);
  /** @type {number} */
  const cy = mercY(center.lat);
  /** @type {number} */
  const top = depthOf(lens, -size.h / 2);
  /** @type {number} */
  const farthest = top - CULL_REACH * (depthOf(lens, size.h / 2) - top);
  /** @type {number} */
  const nearest = lens.sinP > 1e-6 ? (lens.d - NEAR) / lens.sinP : Infinity;
  /** @type {number} */
  const across = size.w * (0.5 + CULL_REACH);
  /** @type {number} */
  const below = size.h * (0.5 + CULL_REACH);
  /**
   * Tell whether a place, in Web Mercator units, is near the view captured above.
   * @type {(mx: number, my: number) => boolean}
   */
  const near = (mx, my) => {
    /** @type {number} */
    const gx = (mx - cx) * world;
    /** @type {number} */
    const gy = (my - cy) * world;
    /** @type {number} */
    const v = -lens.sinB * gx + lens.cosB * gy;
    if (v < farthest || v > nearest) return false;
    /** @type {number} */
    const q = lens.d - lens.sinP * v;
    return Math.abs((lens.d * (lens.cosB * gx + lens.sinB * gy)) / q) <= across && (lens.d * lens.cosP * v) / q <= below;
  };
  return near;
}

/**
 * Put the markers of the pins near the view on the page and take the others off; the selected pin, the highlighted
 * one and one that has keyboard focus always stay. While the map moves this runs at most every CULL_EVERY.
 * @param {boolean} force True to run now, whatever the time since the last run.
 * @returns {void}
 */
function cull(force) {
  if (!map || !size.w || !size.h) return;
  /** @type {number} */
  const now = performance.now();
  if (!force && now - culledAt < CULL_EVERY) return;
  culledAt = now;
  /** @type {(mx: number, my: number) => boolean} */
  const near = nearTest();
  for (const pin of pins.values()) {
    attach(pin, pin.on && (pin.selected || pin.id === hoverId || pin.el === document.activeElement || near(pin.mx, pin.my)));
  }
}

/**
 * Highlight the pin of a venue (slightly larger, in full, on top), or clear the highlight.
 * @param {string | null} id Venue id, or null for none.
 * @returns {void}
 */
function setHover(id) {
  /** @type {Pin | undefined} */
  const previous = hoverId ? pins.get(hoverId) : undefined;
  if (previous && hoverId !== id) previous.el.classList.remove('is-hover');
  hoverId = id;
  /** @type {Pin | undefined} */
  const found = id ? pins.get(id) : undefined;
  /* a real venue that is only a dot gets its DOM pin while the list highlights it */
  if (id && (!found || !found.on) && listedRows.some((row) => row.venue.id === id)) {
    syncPins(false);
    return;
  }
  /** @type {Pin | undefined} */
  const next = found;
  if (!next) return;
  next.el.classList.add('is-hover');
  if (next.on) attach(next, true);
}

/* ---------- collision pass ---------- */

/**
 * Tell whether a round pin would touch something already placed.
 * @param {number} x Centre of the pin, container pixels.
 * @param {number} y Centre of the pin, container pixels.
 * @param {number} r Radius the pin needs.
 * @param {Disc[]} discs Placed pins.
 * @param {Slab[]} slabs Placed rectangles.
 * @returns {boolean} True when the pin overlaps one of them.
 */
function blocked(x, y, r, discs, slabs) {
  for (const disc of discs) {
    /** @type {number} */
    const reach = disc.r + r;
    /** @type {number} */
    const dx = disc.x - x;
    /** @type {number} */
    const dy = disc.y - y;
    if (dx * dx + dy * dy < reach * reach) return true;
  }
  for (const slab of slabs) {
    /** @type {number} */
    const dx = x - clamp(x, slab.left, slab.right);
    /** @type {number} */
    const dy = y - clamp(y, slab.top, slab.bottom);
    if (dx * dx + dy * dy < r * r) return true;
  }
  return false;
}

/**
 * Tell whether a round shape overlaps one of a set of rectangles.
 * @param {number} x Centre of the shape, container pixels.
 * @param {number} y Centre of the shape, container pixels.
 * @param {number} r Its radius.
 * @param {Rect[]} boxes The rectangles.
 * @returns {boolean} True when it overlaps one of them.
 */
function discUnder(x, y, r, boxes) {
  for (const box of boxes) {
    /** @type {number} */
    const dx = x - clamp(x, box.left, box.right);
    /** @type {number} */
    const dy = y - clamp(y, box.top, box.bottom);
    if (dx * dx + dy * dy < r * r) return true;
  }
  return false;
}

/**
 * Give the boxes of the controls that float over the map, as drawn now: the scope plate, each map button and the
 * 楼体 3D card, in container pixels. A pin under one of them cannot take the keyboard focus,
 * which would be hidden there. Hidden controls are left out.
 * @returns {Rect[]} The boxes.
 */
function chromeBoxes() {
  if (!mapEl) return [];
  /** @type {DOMRect} */
  const host = mapEl.getBoundingClientRect();
  /** @type {Rect[]} */
  const boxes = [];
  /** @type {HTMLElement | null} */
  const scope = qs('#scope');
  /** @type {HTMLElement | null} */
  const tools = qs('#map-tools');
  /** @type {HTMLElement[]} */
  const parts = [...(scope ? [scope] : []), ...(tools ? /** @type {HTMLElement[]} */ ([...tools.children]) : [])];
  for (const el of parts) {
    /** @type {DOMRect} */
    const box = el.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0 || getComputedStyle(el).visibility === 'hidden') continue;
    boxes.push({ left: box.left - host.left, top: box.top - host.top, right: box.right - host.left, bottom: box.bottom - host.top });
  }
  return boxes;
}

/**
 * Tell whether a rectangle touches something that belongs to another venue.
 * @param {Slab} slab The rectangle to test.
 * @param {Disc[]} discs Round things in the way.
 * @param {Slab[]} slabs Rectangles in the way.
 * @returns {boolean} True when it overlaps one of them.
 */
function slabBlocked(slab, discs, slabs) {
  for (const disc of discs) {
    /** @type {number} */
    const dx = disc.x - clamp(disc.x, slab.left, slab.right);
    /** @type {number} */
    const dy = disc.y - clamp(disc.y, slab.top, slab.bottom);
    if (disc.owner !== slab.owner && dx * dx + dy * dy < disc.r * disc.r) return true;
  }
  for (const other of slabs) {
    if (other.owner !== slab.owner && slab.left < other.right && slab.right > other.left && slab.top < other.bottom && slab.bottom > other.top) return true;
  }
  return false;
}

/**
 * The collision pass, in screen space. Every marker stands on its spot, so a pin's body is a disc above the spot.
 * The selected pin with its name tag comes first, then the user's own figure (the ring on the ground around it may
 * lie under pins), then the pins marked by the last fit, then the other pins in order of importance (hero venues,
 * then by rating): each is placed if its body touches nothing placed before it; otherwise it shows as a small dot on
 * its spot. Dots may overlap. Pins well outside the window or behind the camera are skipped and keep their state.
 * A pin takes the keyboard focus only in full form, inside the free part and clear of the scope plate and the map
 * buttons, so the focus is never hidden. The label of the user's marker then takes a free place under or over it.
 * Only classes and tabindex change, and only when the outcome differs.
 * @returns {void}
 */
function declutter() {
  passQueued = false;
  if (!map || !look || !size.w || !size.h) return;
  /** @type {(mx: number, my: number) => (Pixel | null)} */
  const project = projector();
  /** @type {number} */
  const zoom = map.getZoom();
  /** @type {Disc[]} */
  const discs = [];
  /** @type {Disc[]} */
  const specks = [];
  /** @type {Disc[]} */
  const greys = [];
  /** @type {Slab[]} */
  const slabs = [];
  /** @type {number} */
  const radius = look.pin / 2 + PIN_GAP / 2;
  /** @type {number} */
  const stand = look.foot + look.pin / 2;
  /* read the controls' boxes before any class changes, so the pass forces no extra layout */
  /** @type {Rect[]} */
  const covers = chromeBoxes();

  /** @type {Pin | undefined} */
  const chosen = state.selectedId ? pins.get(state.selectedId) : undefined;
  if (chosen && chosen.on) {
    /** @type {Pixel | null} */
    const at = project(chosen.mx, chosen.my);
    if (at) {
      /** @type {number} */
      const r = look.pinSelected / 2 + 3 + PIN_GAP / 2;
      /** @type {number} */
      const half = tagWidthOf(chosen) / 2 + 2;
      discs.push({ owner: chosen.id, x: at.x, y: at.y - look.foot - look.lift - look.pinSelected / 2, r });
      slabs.push({ owner: chosen.id, left: at.x - half, right: at.x + half, top: at.y - 2, bottom: at.y + TAG_ROOM });
    }
    setDot(chosen, false);
    setTab(chosen, true);
  }

  /** @type {Pixel | null} */
  const here = meEl ? project(mercX(data.here.lon), mercY(data.here.lat)) : null;
  /** @type {Slab[]} */
  const ground = [];
  if (here) {
    /** @type {{discs: Disc[], slabs: Slab[]}} */
    const me = meShapes(here, map.getPitch());
    discs.push(...me.discs);
    ground.push(...me.slabs);
  }

  /** @type {Pin[]} */
  const queue = marked.size ? [...order.filter((pin) => marked.has(pin.id)), ...order.filter((pin) => !marked.has(pin.id))] : order;
  for (const pin of queue) {
    if (pin === chosen) continue;
    /** @type {Pixel | null} */
    const at = pin.attached ? project(pin.mx, pin.my) : null;
    if (!at || at.x < -PASS_MARGIN || at.y < -PASS_MARGIN || at.x > size.w + PASS_MARGIN || at.y > size.h + PASS_MARGIN) {
      setTab(pin, false);
      continue;
    }
    /** @type {boolean} */
    const dot = (marked.size > 0 ? !marked.has(pin.id) : pin.nomatch) || blocked(at.x, at.y - stand, radius + (pin.dot ? PIN_SLACK : -PIN_SLACK), discs, slabs);
    if (dot) (pin.nomatch ? greys : specks).push({ owner: pin.id, x: at.x, y: at.y, r: DOT_RADIUS });
    else discs.push({ owner: pin.id, x: at.x, y: at.y - stand, r: radius });
    setDot(pin, dot);
    /** @type {number} */
    const body = look.pin / 2;
    /** @type {boolean} */
    const seen = at.x - body >= 0 && at.x + body <= size.w && at.x >= free.left && at.x <= free.right && at.y >= free.top && at.y <= free.bottom;
    setTab(pin, !dot && seen && !discUnder(at.x, at.y - stand, body, covers));
  }

  if (here) placeMeLabel(here, discs, specks, greys, slabs);
}

/**
 * Give the shapes the "me" marker covers on screen, for the collision pass: the body of the standing figure (see
 * ME_BODY; or the round avatar), which venue pins keep clear of, and, when the look leans the map, the ring on the
 * ground around the spot, which pins may stand on; in a flat look the ring is drawn round the avatar.
 * @param {Pixel} here Where the user's position is seen, in container pixels.
 * @param {number} pitch The pitch of the camera, in degrees (the ring looks flatter the more the map leans).
 * @returns {{discs: Disc[], slabs: Slab[]}} The shapes, all owned by ME.
 */
function meShapes(here, pitch) {
  if (!look) return { discs: [], slabs: [] };
  /** @type {number} */
  const ring = (ME_SHAPE.halo * look.pin) / 2;
  if (!(look.lean.pitch > 0)) {
    return { discs: [{ owner: ME, x: here.x, y: here.y - look.foot - look.pin / 2, r: ring + PIN_GAP / 2 }], slabs: [] };
  }
  /** @type {boolean} */
  const bare = Boolean(meEl && meEl.classList.contains('map-me--bare'));
  /** @type {number} */
  const tall = bare ? ME_SHAPE.figure * look.pin : look.pin;
  /** @type {number} */
  const base = bare ? look.foot / 2 : look.foot;
  /** @type {number} */
  const squash = Math.cos((pitch * Math.PI) / 180);
  /** @type {number} */
  const middle = bare ? tall * ME_BODY.at : tall / 2;
  /** @type {number} */
  const reach = bare ? tall * ME_BODY.r : tall / 2;
  return {
    discs: [{ owner: ME, x: here.x, y: here.y - base - middle, r: reach + PIN_GAP / 2 }],
    slabs: [{ owner: ME, left: here.x - ring, right: here.x + ring, top: here.y - ring * squash, bottom: here.y + ring * squash }],
  };
}

/**
 * Put the label of the "me" marker in a free place in view: under the marker, else over it. Where both are taken it
 * may cover the grey dots of places with nothing to eat, then any dot (the marker is drawn over dots), but never a pin
 * or a name tag; where that is not possible either, or both places are out of view (under the top bar, the sheet or
 * the side card), the label is hidden (the marker keeps its spoken label).
 * @param {Pixel} here Where the user's position is seen, in container pixels.
 * @param {Disc[]} discs The bodies of the pins shown in full (and the marker's own shapes, which do not count).
 * @param {Disc[]} specks The pins shown as dots that have something to eat.
 * @param {Disc[]} greys The dots of places with nothing to eat.
 * @param {Slab[]} slabs The name tag of the selected pin.
 * @returns {Slab | null} The rectangle the label covers, or null when it is hidden or there is no "me" marker.
 */
function placeMeLabel(here, discs, specks, greys, slabs) {
  if (!meEl || !look || !map) return null;
  /** @type {HTMLElement | null} */
  const text = meEl.querySelector('.map-me__label');
  if (!meLabel.w && text) {
    meLabel.w = text.offsetWidth;
    meLabel.h = text.offsetHeight;
  }
  /** @type {number} */
  const half = (meLabel.w || 90) / 2 + 2;
  /** @type {number} */
  const tall = meLabel.h || 22;
  /** @type {number} */
  const below = here.y + (look.lean.pitch > 0 ? (ME_SHAPE.halo * look.pin * Math.cos((map.getPitch() * Math.PI) / 180)) / 2 + 2 : 6 - look.foot);
  /** @type {number} */
  const figure = meEl.classList.contains('map-me--bare') && look.lean.pitch > 0 ? look.foot / 2 + ME_SHAPE.figure * look.pin : look.foot + look.pin;
  /** @type {number} */
  const above = here.y - figure - 4 - tall;
  /** @type {Slab} */
  const low = { owner: ME, left: here.x - half, right: here.x + half, top: below, bottom: below + tall };
  /** @type {Slab} */
  const high = { owner: ME, left: here.x - half, right: here.x + half, top: above, bottom: above + tall };
  /* beside the figure, at its middle height: used when the places under and over it are taken, or when the hop arc
     rises out of the figure towards the venue and would run through a label over it */
  /** @type {number} */
  const side = figure * 0.36 + 6;
  /** @type {number} */
  const middle = here.y - figure / 2 - tall / 2;
  /** @type {Slab} */
  const right = { owner: ME, left: here.x + side, right: here.x + side + 2 * half, top: middle, bottom: middle + tall };
  /** @type {Slab} */
  const left = { owner: ME, left: here.x - side - 2 * half, right: here.x - side, top: middle, bottom: middle + tall };
  /** @type {Disc[][]} */
  const levels = [[...discs, ...specks, ...greys], [...discs, ...specks], discs];
  /* a place under the top bar, the sheet or the side card is no place: the label would be cut off there; nor is one
     under the scope line, whose backing would cover it (chrome holds the room the line takes at the bottom or top) */
  /** @type {number} */
  const roof = free.top + chrome.top;
  /** @type {number} */
  const floor = free.bottom - chrome.bottom;
  /**
   * Tell whether a label rectangle lies in a place where it can be read in full.
   * @param {Slab} slab The rectangle.
   * @returns {boolean} True when it fits.
   */
  /** @type {(slab: Slab) => boolean} */
  const fits = (slab) => slab.top >= roof && slab.bottom <= floor && slab.left >= free.left - LABEL_EDGE && slab.right <= free.right + LABEL_EDGE;
  /* with the hop arc showing, the side away from the venue comes before the place over the figure, which the arc's
     start crosses; the side towards the venue comes last */
  /** @type {Venue | null} */
  const venue = hop && hop.visible() && state.selectedId ? venueOf(state.selectedId) : null;
  /** @type {boolean} */
  const venueRight = venue && hasPlace(venue) ? projectPlace(venue.lon, venue.lat).x >= here.x : true;
  /** @type {Array<['down' | 'up' | 'right' | 'left', Slab]>} */
  const order = venue
    ? [['down', low], venueRight ? ['left', left] : ['right', right], ['up', high], venueRight ? ['right', right] : ['left', left]]
    : [['down', low], ['up', high], ['right', right], ['left', left]];
  /** @type {'down' | 'up' | 'right' | 'left' | 'none'} */
  let place = 'none';
  /** @type {Slab | null} */
  let chosen = null;
  for (const shapes of levels) {
    for (const [name, slab] of order) {
      if (fits(slab) && !slabBlocked(slab, shapes, slabs)) {
        place = name;
        chosen = slab;
        break;
      }
    }
    if (place !== 'none') break;
  }
  if (place !== meLabelPlace) {
    meLabelPlace = place;
    meEl.classList.toggle('is-label-up', place === 'up');
    meEl.classList.toggle('is-label-right', place === 'right');
    meEl.classList.toggle('is-label-left', place === 'left');
    meEl.classList.toggle('is-label-hidden', place === 'none');
  }
  return chosen;
}

/**
 * Ask for one collision pass on the next frame.
 * @returns {void}
 */
function requestPass() {
  if (passQueued) return;
  passQueued = true;
  window.requestAnimationFrame(declutter);
}

/**
 * Let the pins in view drop in one after another, nearest to the middle first. Used once, on first load.
 * @returns {void}
 */
function dropIn() {
  if (!map || reducedMotion()) return;
  /** @type {(mx: number, my: number) => (Pixel | null)} */
  const project = projector();
  /** @type {Array<{pin: Pin, far: number}>} */
  const seen = [];
  /** @type {number} */
  const cx = (free.left + free.right) / 2;
  /** @type {number} */
  const cy = (free.top + free.bottom) / 2;
  for (const pin of order) {
    /** @type {Pixel | null} */
    const at = project(pin.mx, pin.my);
    if (!at || at.x < -30 || at.y < -30 || at.x > size.w + 30 || at.y > size.h + 30) continue;
    seen.push({ pin, far: Math.hypot(at.x - cx, at.y - cy) });
  }
  seen.sort((a, b) => a.far - b.far);
  /** @type {number} */
  const step = Math.min(28, DROP_SPREAD / Math.max(1, seen.length - 1));
  seen.forEach((entry, index) => {
    entry.pin.el.style.setProperty('--map-drop-delay', `${Math.round(index * step)}ms`);
    entry.pin.el.classList.add('is-dropping');
  });
  window.setTimeout(() => {
    for (const entry of seen) {
      entry.pin.el.classList.remove('is-dropping');
      entry.pin.el.style.removeProperty('--map-drop-delay');
    }
  }, DROP_SPREAD + 500);
}

/* ---------- other markers ---------- */

/**
 * Give the user's vegetable figure without its round background (the bare variant of js/avatars.js), with where it
 * touches the ground.
 * @param {{kind: string, bg: number}} face The user's avatar.
 * @returns {{markup: string, sole: number, shadow: number}} The figure's markup, the share of its box below its lowest
 *   point and the width of a good contact shadow (both relative to the box).
 */
function bareFigure(face) {
  /** @type {{x: number, y: number, w: number}} */
  const foot = avatarFoot(face.kind);
  return { markup: avatar(face.kind, face.bg, 48, { bare: true }), sole: clamp(1 - foot.y, 0, 0.3), shadow: clamp(foot.w, 0.2, 1) };
}

/**
 * Add the user's own position (data.here, only once the user let the page read it): a ring on the ground, the avatar
 * standing on its contact shadow (the bare figure when the look leans the map, the round avatar in the flat looks) and
 * a short label.
 * @param {MapLibrary} library The MapLibre library.
 * @returns {void}
 */
function addMe(library) {
  if (!map) return;
  /** @type {{lon: number, lat: number, label: string}} */
  const place = data.here;
  /** @type {{kind: string, bg: number}} */
  const face = ME_FACE;
  /** @type {{markup: string, sole: number, shadow: number}} */
  const bare = bareFigure(face);
  /** @type {HTMLDivElement} */
  const el = document.createElement('div');
  el.className = 'map-me map-me--bare';
  el.style.setProperty('--map-me-sole', bare.sole.toFixed(3));
  el.style.setProperty('--map-me-shadow', bare.shadow.toFixed(3));
  mount(el, html`<span class="map-me__halo"></span><span class="map-me__ground"></span><span class="map-me__face" aria-hidden="true">${raw(avatar(face.kind, face.bg, 40))}</span><span class="map-me__figure" aria-hidden="true">${raw(bare.markup)}</span><span class="map-me__label" aria-hidden="true">${t('map.me.label')}</span>`);
  meMarker = new library.Marker({ element: el, ...STANDING }).setLngLat([place.lon, place.lat]).addTo(map);
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', t('map.me.aria'));
  meEl = el;
}

/**
 * Project a place on the ground with the camera of this moment, for the hop arc.
 * @param {number} lng Longitude.
 * @param {number} lat Latitude.
 * @returns {{x: number, y: number}} Its pixel in the map container (0, 0 before the map runs).
 */
function projectPlace(lng, lat) {
  if (!map) return { x: 0, y: 0 };
  /** @type {{x: number, y: number}} */
  const at = map.project([lng, lat]);
  return { x: at.x, y: at.y };
}

/**
 * Tell how round a circle on the ground looks with the camera of this moment, for the hop arc's shadows.
 * @returns {number} cos(pitch): 1 seen from straight above, smaller as the map leans.
 */
function groundSquash() {
  return map ? Math.cos((map.getPitch() * Math.PI) / 180) : 1;
}

/**
 * Give the part of the map the user can see for the hop arc: the free part, without the scope line at its foot.
 * When 我 lies outside it, the arc becomes a short stub that points the way (js/map-hop.js).
 * @returns {Rect} The rectangle in container pixels.
 */
function hopBox() {
  return { left: free.left, top: free.top, right: free.right, bottom: Math.max(free.top + 40, free.bottom - chrome.bottom) };
}

/**
 * Show the hop arc from the user's place to the selected venue, or hide it: it shows while the look asks for it
 * (--map-hop), a venue with a place is selected and the map tab is open. A newly selected venue draws the arc in
 * again; its pin lands with the look's squash (css/map.css, --pin-land-time). There is no arc without the user's
 * position (meEl). On a phone the arc hides while the sheet is fully open, so no stray dot pokes out above the
 * sheet's top edge.
 * @returns {void}
 */
function syncHop() {
  syncRoute();
  if (!hop || !map || !look) return;
  /** @type {Venue | null} */
  const venue = state.selectedId ? venueOf(state.selectedId) : null;
  /** @type {boolean} */
  const sheetOver = !isDesktop() && state.sheet === 'full';
  if (!look.hop || !venue || !hasPlace(venue) || state.tab !== 'map' || !meEl || sheetOver) {
    if (hop.visible()) requestPass();
    hop.hide();
    /* under a full phone sheet the arc only waits: it comes back without drawing itself in again */
    if (!sheetOver || !venue || venue.id !== hopId) hopId = null;
    if (mapEl) mapEl.classList.remove('has-hop');
    return;
  }
  if (mapEl) mapEl.classList.add('has-hop');
  /** @type {{lon: number, lat: number}} */
  const place = data.here;
  /** @type {boolean} */
  const fresh = hopId !== venue.id;
  hopId = venue.id;
  hop.show({
    from: { lng: place.lon, lat: place.lat },
    to: { lng: venue.lon, lat: venue.lat },
    rise: hopEndRise(),
  }, fresh);
  requestPass();
}

/**
 * Let the ring around the user's position pulse a few times (see --map-pulses in css/map.css).
 * @returns {void}
 */
function pulseMe() {
  if (!meEl || reducedMotion()) return;
  meEl.classList.remove('is-pulsing');
  if (meEl.offsetWidth >= 0) meEl.classList.add('is-pulsing');
}

/* ---------- controls and text ---------- */

/**
 * Fill #map-tools with the two round buttons.
 * @returns {void}
 */
function mountTools() {
  /** @type {HTMLElement | null} */
  const tools = qs('#map-tools');
  if (!tools) return;
  mount(tools, html`
    <button class="icon-btn icon-btn--float" type="button" data-map-act="fit" aria-label="${t('map.fit')}" title="${t('map.fit')}">${raw(icon('fit', { size: 22 }))}</button>
    <button class="icon-btn icon-btn--float" type="button" data-map-act="home" aria-label="${t('map.home')}" title="${t('map.home')}">${raw(icon('locate', { size: 22 }))}</button>
    <button class="btn map-add" type="button" data-map-act="add" aria-haspopup="dialog">${raw(icon('bookmark', { size: 18 }))}<span>${t('places.add')}</span></button>`);
  on(tools, 'click', '[data-map-act]', (_event, target) => {
    if (target.dataset.mapAct === 'fit') fitResults(null);
    else if (target.dataset.mapAct === 'add') {
      /** @type {{lon: number, lat: number} | null} */
      const spot = freeCentre();
      if (spot) dropAt(spot);
    } else locate(target);
  });
}

/** The separator between two parts of a line of the scope panel. @type {string} */
const SEP = '<span class="map-scope-sep" aria-hidden="true">·</span>';
/** The page of OpenStreetMap that gives the copyright and the licence (ODbL) of its data. @type {string} */
const OSM_COPYRIGHT = 'https://www.openstreetmap.org/copyright';
/** How long the short credit stays beside the info button after the map opens, in milliseconds. @type {number} */
const CREDIT_SHOW_MS = 5000;
/** Whether the short credit is folded into the info button (after CREDIT_SHOW_MS or the first move by hand). @type {boolean} */
let creditFolded = false;
/** Whether the panel with the full sources and licences is open. @type {boolean} */
let scopeOpen = false;
/** The timer that folds the short credit, or 0 once it has run or before it is set. @type {number} */
let creditTimer = 0;

/**
 * Fill #scope: an info button and, beside it, the short credit "© OpenStreetMap · Ville de Paris" (OpenStreetMap
 * linked to its copyright page), which folds into the button after CREDIT_SHOW_MS or at the first move of the map by
 * hand (the OpenStreetMap attribution guidelines allow both). The button opens a panel with the rest: what the data
 * is (大巴黎真实店铺) and its date, where distances are measured from, the Paris time, and the full credit for the
 * venues and the map: OpenStreetMap contributors (the real venues and the base map outside Paris) and the City of
 * Paris (the base map inside Paris), under the ODbL.
 * @param {boolean} withMap False when the map could not be shown; the map credit is then left out.
 * @returns {void}
 */
function mountScope(withMap) {
  /** @type {HTMLElement | null} */
  const scope = qs('#scope');
  if (!scope) return;
  /** @type {string} */
  const day = data.meta.osm && data.meta.osm.base ? data.meta.osm.base.slice(0, 10) : '';
  /** @type {string[]} */
  const facts = [t('map.scope.real'), day ? t('map.scope.data', { day }) : '', t('map.scope.place', { place: homeLabel() }), t('map.scope.now', { time: nowParis().label.split(' ').slice(-1)[0] })].filter(Boolean);
  /** @type {string} */
  const osmLink = html`<a href="${OSM_COPYRIGHT}" target="_blank" rel="noopener">© OpenStreetMap contributors<span class="sr-only">${t('a11y.copyright')}</span></a>`;
  /** @type {string} */
  const credit = withMap
    ? html`${t('map.scope.leadBoth')} ${raw(osmLink)}${t('map.scope.join')}Ville de Paris${t('map.scope.odbl')}`
    : html`${t('map.scope.leadPlaces')} ${raw(osmLink)}${t('map.scope.odbl')}`;
  /** @type {string} */
  const short = html`© <a href="${OSM_COPYRIGHT}" target="_blank" rel="noopener">OpenStreetMap<span class="sr-only">${t('a11y.copyright')}</span></a>${withMap ? ' · Ville de Paris' : ''}`;
  mount(scope, html`
    <span class="map-scope-line${creditFolded && !scopeOpen ? ' is-folded' : ''}">
      <button class="map-scope-info" type="button" aria-expanded="${scopeOpen ? 'true' : 'false'}" aria-controls="scope-panel" aria-label="${t('map.scope.info')}" title="${t('map.scope.info')}">${raw(icon('info', { size: 16 }))}</button>
      <span class="map-scope-credit">${raw(short)}</span>
    </span>
    <span class="map-scope-panel" id="scope-panel"${scopeOpen ? '' : ' hidden'}>
      <span class="map-scope-row">${raw(facts.map((fact, index) => html`<span class="map-scope-part">${fact}${index < facts.length - 1 ? raw(SEP) : ''}</span>`).join(''))}</span>
      <span class="map-scope-row">${raw(credit)}</span>
    </span>`);
  if (!creditTimer && !creditFolded) creditTimer = window.setTimeout(() => foldCredit(), CREDIT_SHOW_MS);
  if (!scope.dataset.wired) {
    scope.dataset.wired = '1';
    on(scope, 'click', '.map-scope-info', () => toggleScope(!scopeOpen));
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && scopeOpen) toggleScope(false);
    });
  }
}

/**
 * Open or close the panel of sources and licences, drawing #scope again and keeping the keyboard focus on the info
 * button (the redraw replaces it).
 * @param {boolean} open True to open the panel, false to close it.
 * @returns {void}
 */
function toggleScope(open) {
  scopeOpen = open;
  mountScope(!mapEl || mapEl.dataset.state !== 'failed');
  /** @type {HTMLElement | null} */
  const button = qs('#scope .map-scope-info');
  if (button) button.focus();
}

/**
 * Fold the short credit into the info button and close the panel: after CREDIT_SHOW_MS, or when the user moves the
 * map by hand. The full credit stays one tap away, behind the button.
 * @returns {void}
 */
function foldCredit() {
  if (creditTimer) window.clearTimeout(creditTimer);
  creditTimer = 0;
  if (creditFolded && !scopeOpen) return;
  creditFolded = true;
  scopeOpen = false;
  mountScope(!mapEl || mapEl.dataset.state !== 'failed');
}

/**
 * Show a plain message instead of the map. The list and every other screen keep working.
 * @returns {void}
 */
function showFallback() {
  if (!mapEl || mapEl.querySelector('.map-fallback')) return;
  /** @type {HTMLParagraphElement} */
  const note = document.createElement('p');
  note.className = 'map-fallback';
  note.setAttribute('role', 'status');
  note.textContent = FALLBACK_TEXT;
  mapEl.appendChild(note);
  mapEl.dataset.state = 'failed';
  /** @type {HTMLElement | null} */
  const tools = qs('#map-tools');
  if (tools) tools.hidden = true;
  mountScope(false);
}

/**
 * Take the fallback message away again (the map did come up after all).
 * @returns {void}
 */
function hideFallback() {
  /** @type {Element | null} */
  const note = mapEl ? mapEl.querySelector('.map-fallback') : null;
  if (!mapEl || !note) return;
  note.remove();
  mapEl.dataset.state = 'loading';
  /** @type {HTMLElement | null} */
  const tools = qs('#map-tools');
  if (tools) tools.hidden = false;
  mountScope(true);
}

/* ---------- start ---------- */

/**
 * Give the MapLibre library that index.html loads.
 * @returns {MapLibrary | null} The library, or null when its script did not load.
 */
function mapLibrary() {
  /** @type {MapLibrary | undefined} */
  const library = /** @type {{maplibregl?: MapLibrary}} */ (/** @type {unknown} */ (window)).maplibregl;
  return library && typeof library.Map === 'function' && typeof library.Marker === 'function' ? library : null;
}

/**
 * Tell whether a click on a marker is the end of a map drag rather than a real click.
 * @param {MouseEvent} event The click event.
 * @returns {boolean} True when the pointer travelled since it went down (keyboard clicks never count).
 */
function wasDrag(event) {
  return event.detail !== 0 && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8;
}

/**
 * Wire the markers: a click opens the venue, and a double click on a marker does not also zoom the map.
 * @param {HTMLElement} host The map container.
 * @returns {void}
 */
function wireMarkers(host) {
  host.addEventListener('pointerdown', (event) => {
    press.x = event.clientX;
    press.y = event.clientY;
  }, true);
  host.addEventListener('dblclick', (event) => {
    if (event.target instanceof Element && event.target.closest('.map-pin')) event.stopPropagation();
  }, true);
  on(host, 'click', '.map-pin', (event, target) => {
    /** @type {string | undefined} */
    const id = target.dataset.id;
    if (!id || wasDrag(/** @type {MouseEvent} */ (event))) return;
    /* the map is still sliding after a filter change: the pin under the finger is not the one that was aimed at */
    if (performance.now() < tapsQuiet) return;
    showVenue(id);
  });
}

/**
 * Check the camera again whenever the top bar changes size: it is filled after the map starts and it sets
 * how much of the map is free on a phone.
 * @returns {void}
 */
function watchTopbar() {
  /** @type {HTMLElement | null} */
  const bar = qs('#topbar');
  if (!bar || typeof ResizeObserver !== 'function') return;
  /** @type {ResizeObserver} */
  const observer = new ResizeObserver(() => {
    if (map) requestCamera('layout');
  });
  observer.observe(bar);
}

/**
 * Create the MapLibre map in the container: restricted to Greater Paris, leaning and turned the way the look asks, without
 * the attribution control (the credit is in the scope line). Touch, mouse and keyboard may also turn and tilt it.
 * @param {MapLibrary} library The MapLibre library.
 * @param {HTMLElement} host The map container.
 * @param {Look} current Colours and lean from the theme.
 * @returns {MapLike} The map.
 */
function createMap(library, host, current) {
  /** @type {View | null} */
  const saved = usableView(state.mapView);
  /** @type {View} */
  const view = saved ? cameraAt(saved.lng, saved.lat, saved.zoom, current.lean, 0) : homeView();
  startView = saved;
  homing = true;
  return new library.Map({
    container: host,
    style: buildStyle(current),
    center: [view.lng, view.lat],
    zoom: view.zoom,
    pitch: current.lean.pitch,
    bearing: current.lean.bearing,
    minZoom: MIN_ZOOM_FLOOR,
    maxZoom: MAX_ZOOM,
    maxPitch: MAX_PITCH,
    attributionControl: false,
    renderWorldCopies: false,
    /* the leaning look is the heaviest path: past 2 device pixels per CSS pixel the map gets slow and looks no better */
    pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
    transformCameraUpdate: constrain,
    fadeDuration: reducedMotion() ? 0 : 240,
    locale: { 'Map.Title': t('map.title') },
  });
}

/**
 * Start the map: glyphs, the map itself and its markers at once, then the data files as they arrive.
 * @returns {void}
 */
function startMap() {
  if (!mapEl) return;
  gl = mapLibrary();
  if (!gl) {
    showFallback();
    return;
  }
  mapEl.dataset.state = 'loading';
  performance.mark('vm-map-start');
  measure();
  look = readLook(mapEl);
  try {
    registerGlyphs(gl);
    map = createMap(gl, mapEl, look);
  } catch (error) {
    console.warn('[veggie-map] map not started:', error);
    map = null;
    mapEl.textContent = '';
    showFallback();
    return;
  }
  /** @type {MapLike} */
  const live = map;
  /** @type {Promise<void>} */
  const style = new Promise((resolve) => {
    live.once('style.load', () => resolve());
  });
  styleReady = style;
  live.on('error', (event) => {
    console.warn('[veggie-map] map:', event && event.error ? event.error.message || event.error : event);
  });
  live.on('movestart', (event) => {
    if (!tidying) homing = false;
    if (event && event.originalEvent) {
      handMove = true;
      foldCredit();
      tapsQuiet = 0;
      restBuildings(false);
    }
  });
  live.on('move', () => {
    cull(false);
    if (hop && hop.visible()) hop.update();
    declutter();
  });
  live.on('pitch', updateSquash);
  watchTilt(live);
  /* the wheel and double-click zooms run without an originalEvent: remember them for the tilt (cappedPitch) */
  for (const type of ['wheel', 'dblclick']) {
    live.getCanvasContainer().addEventListener(type, () => {
      wheeling = true;
    }, { passive: true });
  }
  live.on('zoom', updateFar);
  /** @type {any} */
  const layered = live;
  layered.on('click', onMapTap);
  pressWatch = watchLongPress(live.getCanvasContainer(), (point) => {
    if (state.tab !== 'map') return;
    /** @type {LngLat} */
    const spot = live.unproject([point.x, point.y]);
    dropAt({ lon: spot.lng, lat: spot.lat });
  });
  layered.on('mouseenter', MY_PINS, () => {
    live.getCanvasContainer().style.cursor = 'pointer';
  });
  layered.on('mouseleave', MY_PINS, () => {
    live.getCanvasContainer().style.cursor = '';
  });
  layered.on('styleimagemissing', addMissingBadge);
  layered.on('mouseenter', PINS, () => {
    live.getCanvasContainer().style.cursor = 'pointer';
  });
  layered.on('mouseleave', PINS, () => {
    live.getCanvasContainer().style.cursor = '';
  });
  layered.on('mouseenter', PENDING_HIT, () => {
    live.getCanvasContainer().style.cursor = 'pointer';
  });
  layered.on('mouseleave', PENDING_HIT, () => {
    live.getCanvasContainer().style.cursor = '';
  });
  layered.on('mouseenter', DOT_HIT, () => {
    live.getCanvasContainer().style.cursor = 'pointer';
  });
  layered.on('mouseleave', DOT_HIT, () => {
    live.getCanvasContainer().style.cursor = '';
  });
  live.on('moveend', () => {
    if (framing) {
      if (handMove) endFrameCheck('dropped');
      else scheduleFrameCheck(FRAME_WAIT);
    }
    if (byHand()) peekForWholeArea(map ? map.getZoom() : MAX_ZOOM);
    handMove = false;
    wheeling = false;
    restBuildings(true);
    revealingId = null;
    if (mapEl && mapEl.clientWidth === size.w && mapEl.clientHeight === size.h) anchor = middlePlace();
    syncPins(false);
    cull(true);
    requestPass();
    if (settled) saveViewSoon();
    if (leaning) {
      leaning = false;
      window.clearTimeout(leanTimer);
      requestCamera('layout');
    }
    if (fenceLate) requestCamera('layout');
  });
  live.on('resize', () => {
    measure();
    requestCamera('layout');
    if (hop && hop.visible()) hop.update();
  });
  live.once('render', () => performance.mark('vm-map-first-render'));
  updateSquash();
  updateFar();
  applyLimits();
  wireMarkers(mapEl);
  if (data.here.real) addMe(gl);
  hop = createHop(live.getCanvasContainer(), projectPlace, groundSquash, hopBox);
  syncPins();
  declutter();
  dropIn();
  syncHop();
  if (state.selectedId) requestCamera('select');
  watchTopbar();
  window.setTimeout(() => {
    settled = true;
  }, 0);
  window.setTimeout(() => {
    homing = false;
  }, HOMING_TIME);

  /** @type {number} */
  const watchdog = window.setInterval(() => {
    if (document.visibilityState === 'visible') showFallback();
  }, WATCHDOG);
  live.once('load', () => {
    window.clearInterval(watchdog);
    loaded = true;
    hideFallback();
    pulseMe();
    feedPlaces();
  });
  live.on('idle', () => {
    if (!mapEl || pendingFiles > 0 || mapEl.dataset.state !== 'loading') return;
    mapEl.dataset.state = 'ready';
    performance.mark('vm-map-ready');
    loadGreater(style);
    loadStreets(style);
  });

  feed('outline', FILES.outline, style, keepOutline, false);
  feed('departments', FILES.departments, style, null, false);
  feed('arrondissements', FILES.arrondissements, style, null, false);
  feed('water', FILES.water, style, null, false);
  feed('green', FILES.green, style, null, false);
  feed('places', FILES.labels, style, placeFeatures, false);
  feed('roads', FILES.roads, style, null, false);
  /* the inner ring's own files come once the map has drawn itself; its streets tile by tile from street zoom on */
  live.on('moveend', () => loadStreets(style));
  /* the buildings are asked for only when a look leans the map (see showBuildings) */
  style.then(showBuildings);
}

/* ---------- the public-transport journey and the voice guide's route (js/ui/venue-nav.js) ---------- */

/**
 * @typedef {{venueId: string | null, lines: FeatureCollection | null}} JourneyDetail What the venue page asks the map to
 *   draw instead of its walking route: features of kind "ride" (property color), "walk", "stop" (color) and "path".
 * @typedef {MapLike & {addSource: (id: string, source: object) => void, addLayer: (layer: object, before?: string) => void,
 *   getStyle: () => {layers: Array<{id: string}>}}} MapWithLayers
 */

/** The source of the journey drawn instead of the walking route. @type {string} */
const JOURNEY = 'transit-journey';
/** The layers of the journey, bottom to top. @type {string[]} */
const JOURNEY_LAYERS = ['transit-journey-edge', 'transit-journey-ride', 'transit-journey-walk', 'transit-journey-path', 'transit-journey-stop'];
/** What the venue page asked for last. @type {JourneyDetail} */
let journeyAsked = { venueId: null, lines: null };
/** What the lines last framed held (journeyKey), so the camera moves once per journey. @type {string} */
let journeyFramed = '';
/** True while syncJourney() waits for the style to load. @type {boolean} */
let journeyWaiting = false;

/**
 * Build the layers of a journey: a light edge under every line, the rides in their line colours, the walks dashed in
 * the look's route colour, the voice guide's route solid like the walking route, and a small dot at each station.
 * @param {Look} current The look.
 * @returns {StyleLayer[]} The layers, bottom to top (ids JOURNEY_LAYERS).
 */
function journeyLayers(current) {
  /** @type {unknown[]} */
  const lines = ['==', ['geometry-type'], 'LineString'];
  return [
    {
      id: 'transit-journey-edge', type: 'line', source: JOURNEY, filter: ['all', lines, ['!=', ['get', 'kind'], 'walk']],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': current.dots.edge, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 5, 17, 13], 'line-opacity': 0.95 },
    },
    {
      id: 'transit-journey-ride', type: 'line', source: JOURNEY, filter: ['==', ['get', 'kind'], 'ride'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['get', 'color'], 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 3, 17, 8] },
    },
    {
      id: 'transit-journey-walk', type: 'line', source: JOURNEY, filter: ['==', ['get', 'kind'], 'walk'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': current.dots.route, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 3.5, 17, 6], 'line-dasharray': [0.1, 1.8] },
    },
    {
      id: 'transit-journey-path', type: 'line', source: JOURNEY, filter: ['==', ['get', 'kind'], 'path'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': current.dots.route, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 3.5, 17, 8], 'line-opacity': 0.95 },
    },
    {
      id: 'transit-journey-stop', type: 'circle', source: JOURNEY, filter: ['==', ['get', 'kind'], 'stop'],
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 3, 17, 6],
        'circle-color': current.dots.edge,
        'circle-stroke-color': ['get', 'color'],
        'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 11, 2, 17, 3],
        'circle-pitch-alignment': 'map',
      },
    },
  ];
}

/**
 * Add the journey's source and layers to the map once, right above the walking route (so the venue dots stay on top).
 * @returns {boolean} True when they are there; false while the style is still loading.
 */
function ensureJourney() {
  if (!map || !look) return false;
  /** @type {MapWithLayers} */
  const live = /** @type {MapWithLayers} */ (map);
  if (live.getSource(JOURNEY)) return true;
  if (!live.getLayer('walk-route-line')) return false;
  /** @type {Array<{id: string}>} */
  const order = live.getStyle().layers;
  /** @type {number} */
  const at = order.findIndex((layer) => layer.id === 'walk-route-line');
  /** @type {string | undefined} */
  const before = at >= 0 && at + 1 < order.length ? order[at + 1].id : undefined;
  live.addSource(JOURNEY, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  for (const layer of journeyLayers(look)) live.addLayer(layer, before);
  return true;
}

/**
 * Draw what the venue page asked for, or clear it: shown while that venue is selected on the map tab; while it shows,
 * the walking route hides. A new journey is framed once in the free part of the map.
 * @returns {void}
 */
function syncJourney() {
  if (!map) return;
  /** @type {FeatureCollection | null} */
  const lines = journeyAsked.lines && journeyAsked.venueId && journeyAsked.venueId === state.selectedId && state.tab === 'map' ? journeyAsked.lines : null;
  if (!ensureJourney()) {
    if (lines && !journeyWaiting) {
      journeyWaiting = true;
      map.once('idle', () => {
        journeyWaiting = false;
        syncJourney();
      });
    }
    return;
  }
  /** @type {{setData: (content: FeatureCollection) => void} | undefined} */
  const source = map.getSource(JOURNEY);
  if (source) source.setData(lines || { type: 'FeatureCollection', features: [] });
  for (const id of ['walk-route-edge', 'walk-route-line']) {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', lines ? 'none' : 'visible');
  }
  if (!lines) {
    journeyFramed = '';
    return;
  }
  /** @type {string} */
  const key = journeyKey(lines);
  if (journeyFramed === key) return;
  journeyFramed = key;
  frameJourney(lines);
}

/**
 * Sum up a journey's lines in a short text, to tell a new journey from the same one sent again.
 * @param {FeatureCollection} lines The journey's features.
 * @returns {string} The venue, the number of features and the ends of each line.
 */
function journeyKey(lines) {
  /** @type {string[]} */
  const parts = [String(journeyAsked.venueId), String(lines.features.length)];
  for (const feature of /** @type {Array<{geometry: {type: string, coordinates: any}}>} */ (lines.features)) {
    /** @type {Array<[number, number]>} */
    const points = feature.geometry.type === 'Point' ? [feature.geometry.coordinates] : feature.geometry.coordinates;
    parts.push(`${points[0]}`, `${points[points.length - 1]}`);
  }
  return parts.join('|');
}

/**
 * Frame the lines of a journey in the free part of the map, clear of the sheet and the buttons.
 * @param {FeatureCollection} lines The journey's features.
 * @returns {void}
 */
function frameJourney(lines) {
  /** @type {Spot[]} */
  const spots = [];
  for (const feature of /** @type {Array<{geometry: {type: string, coordinates: any}}>} */ (lines.features)) {
    /** @type {Array<[number, number]>} */
    const points = feature.geometry.type === 'Point' ? [feature.geometry.coordinates] : feature.geometry.coordinates;
    for (const [lon, lat] of points) spots.push({ mx: mercX(lon), my: mercY(lat) });
  }
  if (spots.length < 2) return;
  measure();
  measureChrome();
  moveTo(fitView(spots, inset(free, fitRoom(look))), 'ease');
}

/**
 * Paint the journey's layers again in the colours of the new look (the ride colours are the lines' own).
 * @returns {void}
 */
function paintJourney() {
  if (!map || !look) return;
  if (map.getLayer('transit-journey-edge')) map.setPaintProperty('transit-journey-edge', 'line-color', look.dots.edge);
  if (map.getLayer('transit-journey-walk')) map.setPaintProperty('transit-journey-walk', 'line-color', look.dots.route);
  if (map.getLayer('transit-journey-path')) map.setPaintProperty('transit-journey-path', 'line-color', look.dots.route);
  if (map.getLayer('transit-journey-stop')) map.setPaintProperty('transit-journey-stop', 'circle-color', look.dots.edge);
}

/**
 * Follow the venue page's journey (event vm:journey), the selection and the tab, and the change of look.
 * @returns {void}
 */
function watchJourney() {
  document.addEventListener('vm:journey', (event) => {
    /** @type {Partial<JourneyDetail> | null} */
    const detail = /** @type {CustomEvent} */ (event).detail;
    journeyAsked = { venueId: detail && detail.venueId ? String(detail.venueId) : null, lines: detail && detail.lines ? detail.lines : null };
    syncJourney();
  });
  /* registered after applyTheme's listener, so the look is read again first */
  document.addEventListener('vm:theme', () => paintJourney());
  subscribe((keys) => {
    if (keys.has('selectedId') || keys.has('tab')) syncJourney();
  });
}

/**
 * Give the MapLibre map, for tests and for other modules that want to look at it.
 * @returns {MapLike | null} The map, or null when it is not running.
 */
export function mapInstance() {
  return map;
}

/**
 * Start the map module: the buttons, the scope line, the wiring to the state and to the other modules, then the map.
 * The base map loads in the background, so the other screens do not wait for it.
 * @returns {void}
 */
export function init() {
  if (started) return;
  started = true;
  mapEl = qs('#map');
  mountTools();
  mountScope(true);
  if (!mapEl) return;

  subscribe((keys) => {
    if (!map) return;
    if (REFRESH_KEYS.some((key) => keys.has(key))) {
      clearMarks();
      syncPins();
    }
    if (RESULT_KEYS.some((key) => keys.has(key))) requestNearby();
    if (keys.has('selectedId') && state.selectedId) requestCamera('select');
    else if (keys.has('sheet')) requestCamera('layout');
    if (keys.has('selectedId') || keys.has('tab') || keys.has('sheet')) syncHop();
    if (keys.has('walkNet')) syncRoute();
  });
  /* a new position (the locate button) moves "me" and the distances; without the map only the scope line changes */
  subscribe((keys) => {
    if (keys.has('here')) onHere();
    if (keys.has('places') && map) feedPlaces();
  });
  document.addEventListener('vm:place-draft', (event) => {
    /** @type {{lon?: number, lat?: number, name?: string} | null} */
    const detail = /** @type {CustomEvent} */ (event).detail;
    placeDraft = detail && Number.isFinite(detail.lon) && Number.isFinite(detail.lat) ? { lon: Number(detail.lon), lat: Number(detail.lat), name: String(detail.name || '') } : null;
    if (map) feedPlaces();
  });
  document.addEventListener('vm:place-fit', (event) => {
    /** @type {{spots?: Array<{lon: number, lat: number}>} | null} */
    const detail = /** @type {CustomEvent} */ (event).detail;
    fitSpots(detail && Array.isArray(detail.spots) ? detail.spots : []);
  });
  document.addEventListener('vm:place-show', (event) => {
    /** @type {{lon?: number, lat?: number} | null} */
    const detail = /** @type {CustomEvent} */ (event).detail;
    if (detail) showSpot(Number(detail.lon), Number(detail.lat));
  });
  onLayout(() => {
    if (map) requestCamera('layout');
  });
  document.addEventListener('vm:hover', (event) => {
    /** @type {{id?: string | null} | null} */
    const detail = /** @type {CustomEvent} */ (event).detail;
    setHover(detail && detail.id ? detail.id : null);
  });
  document.addEventListener('vm:fit', (event) => {
    /** @type {{ids?: unknown} | null} */
    const detail = /** @type {CustomEvent} */ (event).detail;
    fitResults(detail && Array.isArray(detail.ids) ? detail.ids.map(String) : null);
  });
  document.addEventListener('vm:theme', () => applyTheme());
  watchJourney();
  /* the scope line names the Paris time with the real venues; their open states change with it */
  document.addEventListener('vm:minute', () => {
    mountScope(!mapEl || mapEl.dataset.state !== 'failed');
    if (map) syncPins();
  });

  try {
    startMap();
  } catch (error) {
    console.warn('[veggie-map] map not started:', error);
    showFallback();
  }
  /* a user who already allowed this site to use the position gets distances from it at once, deep links included */
  positionIfGranted().then((position) => {
    if (!position) return;
    framingHere = true;
    setHere(position);
    framingHere = false;
    if (!state.selectedId) frameWhenReady(position);
  });
}
