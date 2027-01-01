/**
 * 楼体 3D on the venue page: right under the head of a real venue's page, the building the venue is in, drawn as a
 * light 3D model from open data (js/storefront.js, js/storefront-view.js): its block in the brand green with the door
 * and a pin where the venue's point meets the facade, the neighbours within the round base in soft white, the streets
 * around (the walking network, js/walk-route.js streetsNear) and the names of the nearest ones. A compact legend of
 * three items sits in the card and one caption under it ("楼体 3D · 来自开放建筑数据，仅示意"); it is never called a photo.
 * A tap opens the full-screen view (overlay "storefront"): drag to turn, pinch or the wheel to zoom, a reset button,
 * the legend and the data sources; Back and Esc close that view only (the shell gives every overlay its own history
 * entry).
 *
 * The card takes nothing from the map: it lives in the page, never over the pins. Nothing loads before a venue page
 * opens: then the building tiles near the venue are read (js/buildings.js; IGN BD TOPO, else the older City of Paris
 * file), the model is built after the sheet has settled, and the WebGL context is made only while the card is on
 * screen (an IntersectionObserver); it is given back when the venue page closes. Without a building near the venue,
 * or without WebGL, the page shows nothing at all (no empty box).
 */
import { state, subscribe, venueOf } from '../store.js';
import { registerOverlay, openOverlay } from '../shell.js';
import { html, raw, mount, qs, reducedMotion } from '../dom.js';
import { icon } from '../icons.js';
import { streetsNear, walkNetReady } from '../walk-route.js';
import { t } from '../i18n.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {import('../storefront.js').FootprintIndex} FootprintIndex
 * @typedef {import('../storefront.js').StorefrontMesh} StorefrontMesh
 * @typedef {import('../storefront-view.js').ModelView} ModelView
 * @typedef {import('../storefront-view.js').Palette} Palette
 * @typedef {import('../storefront-view.js').Frame} Frame
 * @typedef {import('../storefront-view.js').Rgb} Rgb
 * @typedef {typeof import('../storefront.js')} GeometryModule
 * @typedef {typeof import('../buildings.js')} BuildingsModule
 * @typedef {typeof import('../storefront-view.js')} ViewModule
 * @typedef {{index: FootprintIndex, ign: boolean}} Blocks The footprint index of a venue's surroundings, and whether
 *   it came from the BD TOPO tiles (true) or from the City of Paris file (false).
 * @typedef {{mesh: StorefrontMesh, ign: boolean, withStreets: boolean}} Model A venue's model, where its footprints came
 *   from, and whether the street network was there when it was built.
 * @typedef {{id: string, name: string, slot: HTMLElement, card: HTMLElement, canvas: HTMLCanvasElement,
 *   view: ModelView | null, observer: IntersectionObserver | null, seen: boolean, model: Model}} Shown The card on the
 *   page now.
 */

/** The card's camera frames this many metres around the door. @type {number} */
const CARD_FIT = 28;
/** The full-screen camera frames this many metres around the door. @type {number} */
const BIG_FIT = 34;
/** The card swings at most about 15 frames a second (the swing is slow), the full view about 30. @type {number} */
const CARD_FRAME_GAP = 64;
/** Shortest time between two frames of the full view's swing, in ms. @type {number} */
const BIG_FRAME_GAP = 32;
/** The card swings twice there and back (about 48 s), then rests. @type {number} */
const CARD_SWINGS = 2;
/** The sheet takes about this long to settle when a venue opens; the model is built after it (ms). @type {number} */
const SETTLE_MS = 360;
/** A pointer that moves farther than this many pixels is a drag, not a tap. @type {number} */
const DRAG_SLOP = 5;
/** Radians the camera turns per pixel dragged. @type {number} */
const TURN_PER_PIXEL = 0.01;
/** Radians one press of an arrow key turns the camera. @type {number} */
const TURN_PER_KEY = 0.2;
/** Zoom factor of one press of + or −. @type {number} */
const ZOOM_PER_KEY = 1.2;
/** Models kept for the venues opened last. @type {number} */
const MODELS_KEPT = 6;

/** The geometry, the building files and the renderer, loaded the first time a venue page opens. @type {Promise<[GeometryModule, BuildingsModule, ViewModule]> | null} */
let modules = null;
/** Reads the building files, each once (js/buildings.js makeLoader), once the modules are loaded. @type {((path: string) => Promise<any | null>) | null} */
let loadFile = null;
/** The footprint index of each set of files already read, by the joined file names. @type {Map<string, Promise<Blocks | null>>} */
const blockSets = new Map();
/** The models of the venues opened last, by venue id. @type {Map<string, Model>} */
const models = new Map();
/** Whether this device can draw WebGL, once known. @type {boolean | null} */
let glWorks = null;
/** The card on the page now, or null. @type {Shown | null} */
let shown = null;
/** Counts the requests to show a venue, so an older answer that arrives late is dropped. @type {number} */
let ticket = 0;
/** True while the full-screen view is open (the card then rests). @type {boolean} */
let bigOpen = false;
/** A 2D context used to turn any CSS colour into numbers. @type {CanvasRenderingContext2D | null} */
let colorPad = null;
/**
 * Times of the last card, for checks in the browser (ms): from the page opening to the model built and to its first
 * frame; the work on the main thread of indexing the building files (0 when they were indexed before), of building
 * the mesh, and of the last frame of the card.
 * @type {{model: number, frame: number, index: number, mesh: number, draw: number}}
 */
export const timings = { model: 0, frame: 0, index: 0, mesh: 0, draw: 0 };

/**
 * Load the geometry, the building files' module and the renderer once.
 * @returns {Promise<[GeometryModule, BuildingsModule, ViewModule]>} The three modules.
 */
function loadModules() {
  if (!modules) {
    modules = Promise.all([import('../storefront.js'), import('../buildings.js'), import('../storefront-view.js')]);
    modules.then(([, buildings]) => {
      loadFile = buildings.makeLoader((file) => fetch(file));
    }, () => {
      modules = null;
    });
  }
  return modules;
}

/**
 * Wait until the browser has a quiet moment after the sheet settled, so building the model never holds a frame of
 * the sheet's movement.
 * @returns {Promise<void>} Resolves then.
 */
function settled() {
  return new Promise((resolve) => {
    window.setTimeout(() => {
      /** @type {any} */
      const host = window;
      if (typeof host.requestIdleCallback === 'function') host.requestIdleCallback(() => resolve(), { timeout: 400 });
      else resolve();
    }, reducedMotion() ? 0 : SETTLE_MS);
  });
}

/**
 * Load the footprints around a venue and index them: the BD TOPO tiles near it, else the City of Paris file. Each
 * set of files is indexed once and shared by every venue that needs the same set.
 * @param {Venue} venue The venue.
 * @param {GeometryModule} geometry js/storefront.js.
 * @param {BuildingsModule} buildings js/buildings.js.
 * @param {() => boolean} stale Tells when the answer is no longer wanted (the index is then not built).
 * @returns {Promise<Blocks | null>} The index and its source; null when no file could be read.
 */
async function loadBlocks(venue, geometry, buildings, stale) {
  if (!loadFile) return null;
  /** @type {{features: any[], files: string[]}} */
  const near = await buildings.loadBuildingsNear(venue.lon, venue.lat, loadFile, geometry.CARD_NEAR_METRES);
  if (!near.files.length) return null;
  /** @type {string} */
  const key = near.files.join('|');
  /** @type {Promise<Blocks | null> | undefined} */
  const known = blockSets.get(key);
  if (known) return known;
  await settled();
  if (stale()) return null;
  /** @type {number} */
  const started = performance.now();
  /** @type {Promise<Blocks | null>} */
  const made = Promise.resolve({ index: geometry.buildFootprintIndex({ type: 'FeatureCollection', features: near.features }), ign: !near.files.includes(buildings.PARIS_FILE) });
  timings.index = performance.now() - started;
  blockSets.set(key, made);
  return made;
}

/**
 * Build (or give back) the model of a venue: its block, the neighbours and the streets around.
 * @param {Venue} venue The venue.
 * @param {() => boolean} stale Tells when the answer is no longer wanted.
 * @returns {Promise<Model | null>} The model, or null when no building is near the venue or a file is missing.
 */
async function modelFor(venue, stale) {
  /** @type {Model | undefined} */
  const kept = models.get(venue.id);
  if (kept && (kept.withStreets || !walkNetReady())) return kept;
  /** @type {[GeometryModule, BuildingsModule, ViewModule]} */
  const [geometry, buildings] = await loadModules();
  /** @type {Blocks | null} */
  const blocks = await loadBlocks(venue, geometry, buildings, stale).catch(() => null);
  if (!blocks || stale()) return null;
  /** @type {number} */
  const started = performance.now();
  /** @type {StorefrontMesh | null} */
  const mesh = geometry.storefrontModel(blocks.index, venue.lon, venue.lat, geometry.CARD_RADIUS, streetsNear(venue.lon, venue.lat, geometry.CARD_RADIUS + 8));
  timings.mesh = performance.now() - started;
  if (!mesh) return null;
  /** @type {Model} */
  const model = { mesh, ign: blocks.ign, withStreets: walkNetReady() };
  models.delete(venue.id);
  models.set(venue.id, model);
  while (models.size > MODELS_KEPT) models.delete(/** @type {string} */ (models.keys().next().value));
  return model;
}

/**
 * Tell whether this device can draw WebGL, trying once with a small canvas that is given back at once.
 * @returns {boolean} True when it can.
 */
function canDraw() {
  if (glWorks !== null) return glWorks;
  try {
    /** @type {HTMLCanvasElement} */
    const probe = document.createElement('canvas');
    /** @type {WebGLRenderingContext | null} */
    const gl = probe.getContext('webgl');
    glWorks = Boolean(gl);
    /** @type {WEBGL_lose_context | null} */
    const loser = gl ? gl.getExtension('WEBGL_lose_context') : null;
    if (loser) loser.loseContext();
  } catch (error) {
    glWorks = false;
  }
  return glWorks;
}

/**
 * Turn a CSS colour into 0..1 channels (the shader works on the sRGB values as they are).
 * @param {string} value Any CSS colour.
 * @param {Rgb} fallback The colour to use when the value cannot be read.
 * @returns {Rgb} The colour.
 */
function rgbOf(value, fallback) {
  if (!colorPad) colorPad = document.createElement('canvas').getContext('2d');
  if (!colorPad || !value.trim()) return fallback;
  colorPad.fillStyle = '#000000';
  colorPad.fillStyle = value.trim();
  /** @type {string} */
  const text = String(colorPad.fillStyle);
  /** @type {RegExpMatchArray | null} */
  const hex = text.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  if (hex) return [parseInt(hex[1], 16) / 255, parseInt(hex[2], 16) / 255, parseInt(hex[3], 16) / 255];
  /** @type {RegExpMatchArray | null} */
  const rgb = text.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/);
  if (rgb) return [Number(rgb[1]) / 255, Number(rgb[2]) / 255, Number(rgb[3]) / 255];
  return fallback;
}

/**
 * Read the model's colours from the look's tokens (--storefront-*).
 * @returns {Palette} The colours.
 */
function readPalette() {
  /** @type {CSSStyleDeclaration} */
  const root = getComputedStyle(document.documentElement);
  /**
   * Read one token as a colour.
   * @type {(name: string, fallback: Rgb) => Rgb}
   */
  const token = (name, fallback) => rgbOf(root.getPropertyValue(`--storefront-${name}`), fallback);
  /** @type {Rgb} */
  const wall = token('wall', [0.62, 0.92, 0.76]);
  return {
    ground: token('ground', [0.91, 0.95, 0.92]),
    street: token('street', [1, 1, 1]),
    context: token('context', [0.97, 0.98, 0.96]),
    contextRoof: token('context-roof', [0.91, 0.93, 0.92]),
    contextGlass: token('context-glass', [0.83, 0.88, 0.86]),
    wall,
    floor: wall,
    roofBand: token('roof-band', [0.37, 0.88, 0.63]),
    roof: token('roof', [0.24, 0.86, 0.54]),
    shop: token('shop', [0.13, 0.76, 0.45]),
    glass: token('glass', [0.9, 1, 0.95]),
    door: token('door', [0.05, 0.42, 0.24]),
    outline: token('outline', [0.07, 0.5, 0.29]),
    shadow: token('shadow', [0.04, 0.23, 0.13]),
  };
}

/**
 * Build the compact legend: the venue's building, the buildings around, the streets.
 * @param {string} cls The class of the list.
 * @returns {string} The markup.
 */
function legendMarkup(cls) {
  return html`<span class="${cls}">
    <span class="sf-key"><i class="sf-key__swatch sf-key__swatch--shop"></i>${t('sf.legendShop')}</span>
    <span class="sf-key"><i class="sf-key__swatch sf-key__swatch--context"></i>${t('sf.legendContext')}</span>
    <span class="sf-key"><i class="sf-key__swatch sf-key__swatch--street"></i>${t('sf.legendStreet')}</span>
  </span>`;
}

/**
 * Build the spots over the canvas: the shop's pin and one label per street the mesh names.
 * @param {StorefrontMesh} mesh The model.
 * @returns {string} The markup.
 */
function spotsMarkup(mesh) {
  return html`<span class="sf-pin" data-part="pin" aria-hidden="true">${raw(icon('store', { size: 12 }))}</span>${raw(mesh.labels.map((label) => html`<span class="sf-street" data-part="street" aria-hidden="true">${label.name}</span>`).join(''))}`;
}

/**
 * Say in words what the canvas shows, for a screen reader.
 * @param {string} name The venue's name.
 * @param {StorefrontMesh} mesh The model.
 * @returns {string} The text.
 */
function altText(name, mesh) {
  return mesh.labels.length ? t('sf.altStreet', { name, street: mesh.labels[0].name }) : t('sf.alt', { name });
}

/**
 * Move the pin and the street labels to where the last frame drew them; the pin fades while its facade faces away,
 * and a label that would run off the canvas or into another one is hidden.
 * @param {HTMLElement} host The element that holds the canvas and the spots.
 * @param {Frame} frame Where they are.
 * @returns {void}
 */
function placeSpots(host, frame) {
  /** @type {HTMLElement | null} */
  const pin = qs('[data-part="pin"]', host);
  if (pin) {
    pin.style.transform = `translate(${frame.pin.x.toFixed(1)}px, ${frame.pin.y.toFixed(1)}px)`;
    pin.style.opacity = String(Math.max(0, Math.min(1, (frame.pin.facing + 0.1) * 4)));
  }
  /** @type {Array<{x: number, y: number}>} */
  const placed = [];
  host.querySelectorAll('[data-part="street"]').forEach((node, i) => {
    /** @type {HTMLElement} */
    const label = /** @type {HTMLElement} */ (node);
    /** @type {import('../storefront-view.js').ScreenSpot | undefined} */
    const spot = frame.labels[i];
    /** @type {boolean} */
    const clear = Boolean(spot && spot.visible) && placed.every((p) => Math.abs(p.x - spot.x) > 90 || Math.abs(p.y - spot.y) > 22)
      && Math.hypot(spot.x - frame.pin.x, spot.y - frame.pin.y) > 34;
    label.style.opacity = clear ? '1' : '0';
    if (!spot) return;
    label.style.transform = `translate(${spot.x.toFixed(1)}px, ${spot.y.toFixed(1)}px) translate(-50%, -50%)`;
    if (clear) placed.push(spot);
  });
}

/**
 * Take the card away and give its drawing context back.
 * @returns {void}
 */
export function hideStorefront() {
  ticket += 1;
  if (!shown) return;
  if (shown.observer) shown.observer.disconnect();
  if (shown.view) shown.view.dispose();
  mount(shown.slot, '');
  shown.slot.hidden = true;
  shown = null;
}

/**
 * Start or rest the card's drawing: it draws only while on screen, the page is visible and the full view is closed.
 * @returns {void}
 */
function syncRunning() {
  if (!shown || !shown.view) return;
  if (shown.seen && !document.hidden && !bigOpen) shown.view.start();
  else shown.view.stop();
}

/**
 * Make the card's model view the first time the card comes on screen; a device that cannot draw it loses the card.
 * @param {Shown} card The card.
 * @returns {Promise<void>} Resolves when the view is made (or the card removed).
 */
async function makeCardView(card) {
  if (card.view || shown !== card) return;
  /** @type {[GeometryModule, BuildingsModule, ViewModule]} */
  const [, , viewModule] = await loadModules();
  if (shown !== card || card.view) return;
  /** @type {number} */
  const opened = performance.now();
  /** @type {boolean} */
  let first = true;
  card.view = viewModule.createModelView(card.canvas, readPalette(), {
    fit: CARD_FIT,
    sway: !reducedMotion(),
    frameGap: CARD_FRAME_GAP,
    swings: CARD_SWINGS,
    onFrame: (frame) => {
      placeSpots(card.card, frame);
      if (card.view) timings.draw = card.view.frameMs();
      if (first) {
        first = false;
        timings.frame = timings.model + performance.now() - opened;
        card.card.classList.add('is-drawn');
      }
    },
  });
  if (!card.view) {
    glWorks = false;
    hideStorefront();
    return;
  }
  card.view.setMesh(card.model.mesh);
  syncRunning();
}

/**
 * Show the 3D card of a real venue under the head of its page, or nothing when there is no building near it or the
 * device cannot draw it. Calling it again for the venue already shown only wakes the card.
 * @param {HTMLElement} root The venue view.
 * @param {Venue} venue The venue on the page.
 * @returns {Promise<void>} Resolves when the card is up (or known not to come).
 */
export async function showStorefront(root, venue) {
  /** @type {HTMLElement | null} */
  const slot = qs('[data-part="storefront"]', root);
  if (shown && shown.id === venue.id && shown.slot === slot && slot && slot.isConnected) {
    syncRunning();
    return;
  }
  hideStorefront();
  if (!slot || venue.source !== 'osm' || !Number.isFinite(venue.lon) || !Number.isFinite(venue.lat) || !canDraw()) return;
  /** @type {number} */
  const mine = ticket;
  /** @type {number} */
  const started = performance.now();
  timings.index = 0;
  /** @type {() => boolean} */
  const stale = () => mine !== ticket || !slot.isConnected;
  /** @type {Model | null} */
  const model = await modelFor(venue, stale).catch(() => null);
  if (!model || stale()) return;
  timings.model = performance.now() - started;
  mount(slot, html`
    <button class="sf-card" type="button" aria-label="${t('sf.open', { name: venue.name })}">
      <span class="sf-card__stage">
        <canvas class="sf-card__canvas" aria-hidden="true"></canvas>
        ${raw(spotsMarkup(model.mesh))}
        <span class="sf-card__grow" aria-hidden="true">${raw(icon('fit', { size: 14 }))}</span>
        ${raw(legendMarkup('sf-legend sf-legend--card'))}
      </span>
      <span class="sf-card__caption">${t('sf.caption')}</span>
    </button>`);
  slot.hidden = false;
  /** @type {HTMLElement} */
  const card = /** @type {HTMLElement} */ (qs('.sf-card', slot));
  card.addEventListener('click', () => openOverlay('storefront', { venueId: venue.id }));
  /** @type {Shown} */
  const entry = { id: venue.id, name: venue.name, slot, card, canvas: /** @type {HTMLCanvasElement} */ (qs('canvas', card)), view: null, observer: null, seen: false, model };
  shown = entry;
  if (typeof IntersectionObserver === 'function') {
    entry.observer = new IntersectionObserver((records) => {
      entry.seen = records.some((record) => record.isIntersecting);
      if (entry.seen && !entry.view) void makeCardView(entry);
      else syncRunning();
    }, { rootMargin: '80px 0px' });
    entry.observer.observe(card);
  } else {
    entry.seen = true;
    void makeCardView(entry);
  }
}

/**
 * Let one finger (or the mouse) turn a model view, two fingers pinch it, the wheel zoom it, and the arrow keys and
 * + and − do the same from the keyboard.
 * @param {HTMLElement} el The element that takes the pointer and the keys.
 * @param {() => ModelView | null} viewOf Gives the view.
 * @returns {void}
 */
function wireGestures(el, viewOf) {
  /** @type {Map<number, {x: number, y: number}>} */
  const pointers = new Map();
  /** @type {{spread: number, moved: boolean}} */
  const drag = { spread: 0, moved: false };
  /**
   * Measure how far apart the first two pointers are, in pixels (0 with fewer than two).
   * @type {() => number}
   */
  const spread = () => {
    /** @type {Array<{x: number, y: number}>} */
    const two = [...pointers.values()].slice(0, 2);
    return two.length < 2 ? 0 : Math.hypot(two[0].x - two[1].x, two[0].y - two[1].y);
  };
  el.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    el.setPointerCapture(event.pointerId);
    drag.spread = spread();
    drag.moved = false;
  });
  el.addEventListener('pointermove', (event) => {
    /** @type {{x: number, y: number} | undefined} */
    const last = pointers.get(event.pointerId);
    /** @type {ModelView | null} */
    const view = viewOf();
    if (!last || !view) return;
    /** @type {number} */
    const dx = event.clientX - last.x;
    /** @type {number} */
    const dy = event.clientY - last.y;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_SLOP) return;
    drag.moved = true;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size >= 2) {
      /** @type {number} */
      const now = spread();
      if (drag.spread > 0 && now > 0) view.zoom(now / drag.spread);
      drag.spread = now;
      return;
    }
    view.turn(-dx * TURN_PER_PIXEL, dy * TURN_PER_PIXEL);
  });
  /**
   * Forget a pointer that went up or away.
   * @type {(event: PointerEvent) => void}
   */
  const end = (event) => {
    pointers.delete(event.pointerId);
    drag.spread = spread();
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('wheel', (event) => {
    /** @type {ModelView | null} */
    const view = viewOf();
    if (!view) return;
    event.preventDefault();
    view.zoom(Math.exp(-event.deltaY * 0.0015));
  }, { passive: false });
  el.addEventListener('keydown', (event) => {
    /** @type {ModelView | null} */
    const view = viewOf();
    if (!view) return;
    /** @type {Record<string, () => void>} */
    const keys = {
      ArrowLeft: () => view.turn(TURN_PER_KEY, 0),
      ArrowRight: () => view.turn(-TURN_PER_KEY, 0),
      ArrowUp: () => view.turn(0, TURN_PER_KEY / 2),
      ArrowDown: () => view.turn(0, -TURN_PER_KEY / 2),
      '+': () => view.zoom(ZOOM_PER_KEY),
      '=': () => view.zoom(ZOOM_PER_KEY),
      '-': () => view.zoom(1 / ZOOM_PER_KEY),
    };
    /** @type {(() => void) | undefined} */
    const act = keys[event.key];
    if (!act) return;
    event.preventDefault();
    act();
  });
}

/**
 * Fill the full-screen view: the model of one venue, with its pin and street names, a reset button, the legend, how
 * to move it and the data sources.
 * @param {HTMLElement} host The overlay card to fill.
 * @param {Record<string, any>} params Overlay parameters; `venueId` names the venue.
 * @param {() => void} _close Closes the overlay (its close button carries data-overlay-close instead).
 * @returns {{label: string, variant: string, onClose: () => void}} Overlay settings for the shell.
 */
function storefrontOverlay(host, params, _close) {
  /** @type {Venue | null} */
  const found = venueOf(String(params.venueId || ''));
  /** @type {Venue | null} */
  const venue = found && found.source === 'osm' ? found : null;
  /** @type {string} */
  const name = venue ? venue.name : t('sf.thisPlace');
  /** @type {boolean} */
  const touch = window.matchMedia('(pointer: coarse)').matches;
  mount(host, html`
    <div class="overlay__head sf-big__head">
      <div class="sf-big__title">
        <h2 class="sf-big__name truncate">${name}</h2>
        <p class="sf-big__sub">${t('sf.caption')}</p>
      </div>
      <button class="icon-btn" type="button" aria-label="${t('a11y.close')}" data-overlay-close>${raw(icon('close'))}</button>
    </div>
    <div class="sf-big__stage" data-stage>
      <p class="sf-big__empty">${t('sf.drawing')}</p>
    </div>
    <div class="sf-big__foot">
      ${raw(legendMarkup('sf-legend sf-legend--big'))}
      <p class="sf-big__hint">${t(touch ? 'sf.hintTouch' : 'sf.hintKeys')}</p>
      <p class="sf-big__credit" data-credit></p>
    </div>`);
  /** @type {HTMLElement} */
  const stage = /** @type {HTMLElement} */ (qs('[data-stage]', host));
  /** @type {{view: ModelView | null, closed: boolean}} */
  const big = { view: null, closed: false };
  bigOpen = true;
  syncRunning();

  /**
   * Say in the stage that there is nothing to draw.
   * @param {string} text What to say.
   * @returns {void}
   */
  function empty(text) {
    mount(stage, html`<p class="sf-big__empty">${text}</p>`);
  }

  Promise.all([venue ? modelFor(venue, () => big.closed).catch(() => null) : Promise.resolve(null), loadModules()]).then(([model, [, , viewModule]]) => {
    if (big.closed) return;
    if (!venue || !model) {
      empty(t('sf.noData'));
      return;
    }
    /** @type {HTMLElement | null} */
    const credit = qs('[data-credit]', host);
    if (credit) credit.textContent = `${t(model.ign ? 'sf.creditIgn' : 'sf.creditParis')} · ${t('sf.creditStreets')}`;
    mount(stage, html`
      <canvas class="sf-big__canvas" tabindex="0" role="img" aria-label="${altText(venue.name, model.mesh)}"></canvas>
      ${raw(spotsMarkup(model.mesh))}
      <button class="sf-big__reset" type="button" data-act="sf-reset">${raw(icon('compass', { size: 16 }))}<span>${t('sf.reset')}</span></button>`);
    /** @type {HTMLCanvasElement} */
    const canvas = /** @type {HTMLCanvasElement} */ (qs('canvas', stage));
    big.view = viewModule.createModelView(canvas, readPalette(), { fit: BIG_FIT, sway: !reducedMotion(), frameGap: BIG_FRAME_GAP, swings: 1, onFrame: (frame) => placeSpots(stage, frame) });
    if (!big.view) {
      empty(t('sf.no3d'));
      return;
    }
    big.view.setMesh(model.mesh);
    big.view.start();
    wireGestures(canvas, () => big.view);
    /** @type {HTMLElement | null} */
    const reset = qs('[data-act="sf-reset"]', stage);
    if (reset) reset.addEventListener('click', () => big.view && big.view.reset());
  });

  /**
   * Keep the canvas sharp when the window changes size.
   * @type {() => void}
   */
  const onResize = () => {
    if (big.view) big.view.resize();
  };
  window.addEventListener('resize', onResize);
  return {
    label: t('sf.label', { name }),
    variant: 'full',
    /**
     * Give the full view's drawing context back and let the card draw again.
     * @returns {void}
     */
    onClose() {
      big.closed = true;
      window.removeEventListener('resize', onResize);
      if (big.view) big.view.dispose();
      big.view = null;
      bigOpen = false;
      syncRunning();
    },
  };
}

/**
 * Start the module: register the full view, follow the look, the page's visibility and the street network (a model
 * built before the streets loaded is built again with them).
 * @returns {void}
 */
export function init() {
  registerOverlay('storefront', storefrontOverlay);
  document.addEventListener('vm:theme', () => {
    if (shown && shown.view) shown.view.setPalette(readPalette());
  });
  document.addEventListener('visibilitychange', syncRunning);
  window.addEventListener('resize', () => {
    if (shown && shown.view) shown.view.resize();
  });
  subscribe((keys) => {
    if (!keys.has('walkNet') || !shown || shown.model.withStreets) return;
    /** @type {Shown} */
    const card = shown;
    /** @type {Venue | null} */
    const venue = venueOf(card.id);
    if (!venue || state.selectedId !== card.id) return;
    void modelFor(venue, () => shown !== card).then((model) => {
      if (!model || shown !== card) return;
      card.model = model;
      card.card.querySelectorAll('[data-part="pin"], [data-part="street"]').forEach((node) => node.remove());
      card.canvas.insertAdjacentHTML('afterend', spotsMarkup(model.mesh));
      if (card.view) card.view.setMesh(model.mesh);
    });
  });
}
