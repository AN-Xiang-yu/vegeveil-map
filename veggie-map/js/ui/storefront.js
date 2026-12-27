/**
 * 楼体 3D: when a real venue is open on the map, a small card in the map's top-right corner shows the building it is
 * in as a light 3D model drawn from open data (js/storefront.js, js/storefront-view.js): the block's footprint at its
 * height, the neighbours within 40 m in faint grey, the ground floor of the facade nearest the venue's point in the
 * accent green and a pin on it. A tap opens a bigger view with what the model is and is not, and the credit.
 * The footprints come from js/buildings.js: the IGN BD TOPO tiles of Paris and the inner ring (every block within
 * 50 m of a venue; height from the ground to the gutter), else, where no tile is near, the older City of Paris file
 * (data/map/buildings.json, around Oberkampf; height from the storeys). The credit and the note on heights follow
 * the file the footprints came from. Where there is no footprint the card does not show at all.
 * The map's own 3D layer (js/map.js) keeps the City of Paris file; only this card reads the tiles.
 *
 * Later real assets: data/storefront.json may name a photo (shown in place of the model) or a splat (not drawn yet:
 * the model shows until a viewer for it is wired here, see showAsset).
 */
import { state, subscribe, venueOf } from '../store.js';
import { registerOverlay, openOverlay, onLayout, isDesktop } from '../shell.js';
import { html, raw, mount, qs, reducedMotion } from '../dom.js';
import { icon } from '../icons.js';
import { buildFootprintIndex, storefrontModel, storefrontAsset, CONTEXT_METRES } from '../storefront.js';
import { createModelView } from '../storefront-view.js';
import { mapInstance } from '../map.js';
import { makeLoader, loadBuildingsNear, PARIS_FILE, INDEX_FILE } from '../buildings.js';
import { t } from '../i18n.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {import('../storefront.js').FootprintIndex} FootprintIndex
 * @typedef {import('../storefront.js').StorefrontMesh} StorefrontMesh
 * @typedef {import('../storefront.js').StorefrontAsset} StorefrontAsset
 * @typedef {import('../storefront-view.js').ModelView} ModelView
 * @typedef {import('../storefront-view.js').Palette} Palette
 * @typedef {import('../storefront-view.js').PinSpot} PinSpot
 * @typedef {import('../storefront-view.js').Rgb} Rgb
 * @typedef {{on: (type: string, fn: () => void) => void, off: (type: string, fn: () => void) => void}} MapEvents
 * @typedef {{index: FootprintIndex, ign: boolean}} Blocks The footprint index of a venue's surroundings, and whether
 *   it came from the BD TOPO tiles (true) or from the City of Paris file (false).
 */

/** How far around a venue the footprints are read: the neighbours of the model and a margin (metres). @type {number} */
const NEAR_METRES = 50;
/** The list of real storefront assets per venue. @type {string} */
const ASSETS_FILE = 'data/storefront.json';
/** The camera of the small card frames this many metres around the venue. @type {number} */
const CARD_FIT = 27;
/** The camera of the big view frames most of the round base (its fading edge may leave the frame). @type {number} */
const BIG_FIT = CONTEXT_METRES - 6;
/** The card swings at most about 15 frames a second (the swing is slow), the big view about 30. @type {number} */
const CARD_FRAME_GAP = 64;
/** Shortest time between two frames of the big view's swing, in ms. @type {number} */
const BIG_FRAME_GAP = 32;
/** The card swings twice there and back (about 50 s), then rests until it is dragged or another venue opens. @type {number} */
const CARD_SWINGS = 2;
/** A pointer that moves farther than this many pixels is a drag, not a tap. @type {number} */
const DRAG_SLOP = 5;
/** Radians the camera turns per pixel dragged. @type {number} */
const TURN_PER_PIXEL = 0.012;
/** Radians one press of an arrow key turns the camera. @type {number} */
const TURN_PER_KEY = 0.2;
/** Longest wait before the index of the building tiles is loaded ahead of use, in ms. @type {number} */
const PREFETCH_WAIT = 2500;
/** Gap between the search bar and the card on a phone, in pixels. @type {number} */
const TOP_GAP = 10;
/** The honest line every view of the model carries. @type {string} */
const HONEST = t('sf.honest');

/** Reads the building files, each once (js/buildings.js). @type {(path: string) => Promise<any | null>} */
const loadFile = makeLoader((file) => fetch(file));
/** The footprint index of each set of files already read, by the joined file names. @type {Map<string, Promise<Blocks | null>>} */
const blockSets = new Map();
/** @type {Promise<any> | null} */
let assetsLoad = null;
/** @type {HTMLElement | null} */
let card = null;
/** @type {ModelView | null} */
let cardView = null;
/** The venue whose model the card shows, or '' for none. @type {string} */
let shownId = '';
/** Counts the requests to show a venue, so an older answer that arrives late is dropped. @type {number} */
let ticket = 0;
/** True while the big view is open (the card then rests). @type {boolean} */
let bigOpen = false;
/** True while the map is being moved (the card then rests, so the map keeps every frame). @type {boolean} */
let mapMoving = false;
/** The map whose movement the card listens to, once known. @type {MapEvents | null} */
let watchedMap = null;
/** A 2D context used to turn any CSS colour into numbers. @type {CanvasRenderingContext2D | null} */
let colorPad = null;

/**
 * Load the footprints around a venue and index them: the BD TOPO tiles near it, else the City of Paris file. Each
 * set of files is indexed once and shared by every venue that needs the same set.
 * @param {{lon: number, lat: number}} venue The venue.
 * @returns {Promise<Blocks | null>} The index and its source; null when no file could be read.
 */
async function loadBlocks(venue) {
  /** @type {{features: any[], files: string[]}} */
  const near = await loadBuildingsNear(venue.lon, venue.lat, loadFile, NEAR_METRES);
  if (!near.files.length) return null;
  /** @type {string} */
  const key = near.files.join('|');
  /** @type {Promise<Blocks | null> | undefined} */
  const known = blockSets.get(key);
  if (known) return known;
  /** @type {Promise<Blocks | null>} */
  const made = Promise.resolve({ index: buildFootprintIndex({ type: 'FeatureCollection', features: near.features }), ign: !near.files.includes(PARIS_FILE) });
  blockSets.set(key, made);
  return made;
}

/**
 * Load the footprints around a venue without ever failing: a broken file means no model for it.
 * @param {{lon: number, lat: number} | null} venue The venue, or null.
 * @returns {Promise<Blocks | null>} The index and its source, or null.
 */
function blocksFor(venue) {
  return venue ? loadBlocks(venue).catch(() => null) : Promise.resolve(null);
}

/**
 * Load the list of real storefront assets once; a missing file means none.
 * @returns {Promise<any>} The parsed list, or null.
 */
function loadAssets() {
  if (!assetsLoad) {
    assetsLoad = fetch(ASSETS_FILE)
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null);
  }
  return assetsLoad;
}

/**
 * Turn a CSS colour into linear-free 0..1 channels (the shader works on the sRGB values as they are).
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
 * Mix a colour towards white.
 * @param {Rgb} color The colour.
 * @param {number} amount 0 keeps it, 1 gives white.
 * @returns {Rgb} The lighter colour.
 */
function lighter(color, amount) {
  return [color[0] + (1 - color[0]) * amount, color[1] + (1 - color[1]) * amount, color[2] + (1 - color[2]) * amount];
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
  const token = (name, fallback) => rgbOf(root.getPropertyValue(name), fallback);
  /** @type {Rgb} */
  const context = token('--storefront-context', [0.89, 0.92, 0.9]);
  /** @type {Rgb} */
  const roof = token('--storefront-roof', [0.79, 0.87, 0.83]);
  return {
    ground: token('--storefront-ground', [0.9, 0.96, 0.92]),
    context,
    contextRoof: lighter(context, 0.45),
    wall: token('--storefront-wall', [0.98, 0.99, 0.98]),
    roofBand: roof,
    roof: lighter(roof, 0.15),
    floor: token('--storefront-floor', [0.77, 0.95, 0.85]),
    shop: token('--storefront-shop', [0.24, 0.86, 0.54]),
    outline: token('--storefront-outline', [0.04, 0.48, 0.27]),
  };
}

/**
 * Give the real venue that is open on the map now, if any.
 * @returns {Venue | null} The venue, or null (another tab or nothing selected).
 */
function openVenue() {
  if (state.tab !== 'map' || !state.selectedId) return null;
  /** @type {Venue | null} */
  const venue = venueOf(state.selectedId);
  return venue && venue.source === 'osm' ? venue : null;
}

/**
 * Build the card element once and put it on the map stage.
 * @returns {HTMLElement | null} The card, or null when the page has no map stage.
 */
function ensureCard() {
  if (card) return card;
  /** @type {HTMLElement | null} */
  const stage = qs('.stage');
  if (!stage) return null;
  card = document.createElement('div');
  card.className = 'storefront';
  card.hidden = true;
  stage.appendChild(card);
  return card;
}

/**
 * Put the card just below the search bar on a phone (the bar's height depends on the screen); on a wide screen the
 * stylesheet places it.
 * @returns {void}
 */
function placeCard() {
  if (!card) return;
  if (isDesktop()) {
    card.style.top = '';
    return;
  }
  /** @type {HTMLElement | null} */
  const search = qs('.filters-search') || qs('#topbar');
  /** @type {DOMRect | null} */
  const box = search && search.getClientRects().length ? search.getBoundingClientRect() : null;
  card.style.top = box ? `${Math.round(box.bottom + TOP_GAP)}px` : '';
}

/**
 * Show where the shop's pin is over a model view, and hide it while its facade faces away.
 * @param {HTMLElement | null} pin The pin element.
 * @param {PinSpot} spot Where the pin is.
 * @returns {void}
 */
function placePin(pin, spot) {
  if (!pin) return;
  pin.style.transform = `translate(${spot.x.toFixed(1)}px, ${spot.y.toFixed(1)}px)`;
  pin.style.opacity = String(Math.max(0, Math.min(1, (spot.facing + 0.05) * 4)));
}

/**
 * Let a drag on an element turn a model view, and a plain tap do something else.
 * @param {HTMLElement} el The element that takes the pointer.
 * @param {() => ModelView | null} viewOf Gives the view to turn.
 * @param {(() => void) | null} onTap Called on a tap (no drag); null to do nothing.
 * @returns {void}
 */
function wireDrag(el, viewOf, onTap) {
  /** @type {{id: number, x: number, y: number, moved: boolean}} */
  const drag = { id: -1, x: 0, y: 0, moved: false };
  el.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    drag.id = event.pointerId;
    drag.x = event.clientX;
    drag.y = event.clientY;
    drag.moved = false;
  });
  el.addEventListener('pointermove', (event) => {
    if (event.pointerId !== drag.id) return;
    /** @type {number} */
    const dx = event.clientX - drag.x;
    /** @type {number} */
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_SLOP) return;
    if (!drag.moved) {
      drag.moved = true;
      el.setPointerCapture(event.pointerId);
    }
    drag.x = event.clientX;
    drag.y = event.clientY;
    /** @type {ModelView | null} */
    const view = viewOf();
    if (view) view.turn(-dx * TURN_PER_PIXEL, dy * TURN_PER_PIXEL);
  });
  /**
   * End a drag (or a tap) of this pointer.
   * @type {(event: PointerEvent) => void}
   */
  const end = (event) => {
    if (event.pointerId !== drag.id) return;
    drag.id = -1;
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('click', (event) => {
    if (drag.moved) {
      event.preventDefault();
      event.stopPropagation();
      drag.moved = false;
      return;
    }
    if (onTap) onTap();
  });
}

/**
 * Let the arrow keys turn a model view while an element has focus.
 * @param {HTMLElement} el The element.
 * @param {() => ModelView | null} viewOf Gives the view to turn.
 * @returns {void}
 */
function wireKeys(el, viewOf) {
  el.addEventListener('keydown', (event) => {
    /** @type {Record<string, [number, number]>} */
    const turns = { ArrowLeft: [TURN_PER_KEY, 0], ArrowRight: [-TURN_PER_KEY, 0], ArrowUp: [0, TURN_PER_KEY / 2], ArrowDown: [0, -TURN_PER_KEY / 2] };
    /** @type {[number, number] | undefined} */
    const step = turns[event.key];
    /** @type {ModelView | null} */
    const view = viewOf();
    if (!step || !view) return;
    event.preventDefault();
    view.turn(step[0], step[1]);
  });
}

/**
 * Start or rest the card's drawing: it draws only while shown, the page is visible, the map stands still and the big
 * view is closed.
 * @returns {void}
 */
function syncRunning() {
  if (!cardView || !card) return;
  if (!card.hidden && !document.hidden && !mapMoving && !bigOpen) cardView.start();
  else cardView.stop();
}

/**
 * Listen to the map's movement once it exists, so the card rests while a hand or the camera moves the map.
 * @returns {void}
 */
function watchMap() {
  if (watchedMap) return;
  /** @type {MapEvents | null} */
  const found = /** @type {MapEvents | null} */ (/** @type {unknown} */ (mapInstance()));
  if (!found || typeof found.on !== 'function') return;
  watchedMap = found;
  found.on('movestart', () => {
    mapMoving = true;
    syncRunning();
  });
  found.on('moveend', () => {
    mapMoving = false;
    syncRunning();
  });
}

/**
 * Take the card away and free its drawing context.
 * @returns {void}
 */
function hideCard() {
  shownId = '';
  if (cardView) cardView.dispose();
  cardView = null;
  if (!card) return;
  card.hidden = true;
  mount(card, '');
}

/**
 * Fill the card with a real photo of the storefront named in data/storefront.json. A splat entry has no viewer here
 * yet, so it falls back to the model (returns false).
 * @param {HTMLElement} el The card.
 * @param {Venue} venue The venue.
 * @param {StorefrontAsset} asset The asset.
 * @returns {boolean} True when the asset is on the card.
 */
function showAsset(el, venue, asset) {
  if (asset.kind !== 'photo') return false;
  mount(el, html`
    <button class="storefront__open" type="button" aria-label="${t('sf.photoOpen', { name: venue.name })}">
      <img class="storefront__photo" src="${asset.src}" alt="" decoding="async">
      <span class="storefront__tag">${t('sf.photoTag')}</span>
    </button>`);
  /** @type {HTMLElement | null} */
  const open = qs('.storefront__open', el);
  if (open) open.addEventListener('click', () => openOverlay('storefront', { venueId: venue.id }));
  return true;
}

/**
 * Show the card for the venue open on the map, or hide it: loads the files on first use, finds the block, and builds
 * the model; a venue without a block hides the card.
 * @returns {Promise<void>} Resolves when the card is up to date.
 */
async function syncCard() {
  /** @type {Venue | null} */
  const venue = openVenue();
  ticket += 1;
  /** @type {number} */
  const mine = ticket;
  if (!venue) {
    hideCard();
    return;
  }
  if (venue.id === shownId && card && !card.hidden) {
    syncRunning();
    return;
  }
  /** @type {[Blocks | null, any]} */
  const [blocks, assets] = await Promise.all([blocksFor(venue), loadAssets()]);
  if (mine !== ticket) return;
  /** @type {HTMLElement | null} */
  const el = ensureCard();
  if (!el) return;
  hideCard();
  /** @type {StorefrontAsset | null} */
  const asset = storefrontAsset(assets, venue.id);
  if (asset && showAsset(el, venue, asset)) {
    shownId = venue.id;
    el.hidden = false;
    placeCard();
    return;
  }
  /** @type {StorefrontMesh | null} */
  const mesh = blocks ? storefrontModel(blocks.index, venue.lon, venue.lat) : null;
  if (!mesh) return;
  mount(el, html`
    <button class="storefront__open" type="button" aria-label="${t('sf.modelOpen', { name: venue.name })}" title="${t('sf.modelTitle')}">
      <canvas class="storefront__canvas" aria-hidden="true"></canvas>
      <span class="storefront__pin" aria-hidden="true">${raw(icon('store', { size: 12 }))}</span>
      <span class="storefront__tag" aria-hidden="true">${t('sf.tag')}</span>
      <span class="storefront__grow" aria-hidden="true">${raw(icon('fit', { size: 14 }))}</span>
    </button>`);
  el.hidden = false;
  placeCard();
  /** @type {HTMLCanvasElement} */
  const canvas = /** @type {HTMLCanvasElement} */ (qs('.storefront__canvas', el));
  /** @type {HTMLElement | null} */
  const pin = qs('.storefront__pin', el);
  cardView = createModelView(canvas, readPalette(), { fit: CARD_FIT, sway: !reducedMotion(), frameGap: CARD_FRAME_GAP, swings: CARD_SWINGS, onFrame: (spot) => placePin(pin, spot) });
  if (!cardView) {
    hideCard();
    return;
  }
  cardView.setMesh(mesh);
  shownId = venue.id;
  /** @type {HTMLElement} */
  const open = /** @type {HTMLElement} */ (qs('.storefront__open', el));
  wireDrag(open, () => cardView, () => openOverlay('storefront', { venueId: venue.id }));
  watchMap();
  syncRunning();
}

/**
 * Fill the big view: the model (or the real photo) of one venue, what it shows and what it does not, and the credit.
 * @param {HTMLElement} host The overlay card to fill.
 * @param {Record<string, any>} params Overlay parameters; `venueId` names the venue.
 * @param {() => void} _close Closes the overlay (its close button carries data-overlay-close instead).
 * @returns {{label: string, onClose: () => void}} Overlay settings for the shell.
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
    <div class="overlay__head storefront-big__head">
      <div class="storefront-big__title">
        <h2 class="storefront-big__name truncate">${name}</h2>
        <p class="storefront-big__sub">${t('sf.sub')}</p>
      </div>
      <button class="icon-btn" type="button" aria-label="${t('a11y.close')}" data-overlay-close>${raw(icon('close'))}</button>
    </div>
    <div class="overlay__body storefront-big__body">
      <div class="storefront-big__stage" data-stage>
        <p class="storefront-big__empty" data-empty>${t('sf.drawing')}</p>
      </div>
      <p class="storefront-big__honest">${HONEST}${t('fresh.foot.stop').trim()}</p>
      <ul class="storefront-big__legend" data-legend hidden>
        <li><span class="storefront-big__swatch storefront-big__swatch--shop"></span>${t('sf.legendShop')}</li>
        <li><span class="storefront-big__swatch storefront-big__swatch--floor"></span>${t('sf.legendFloor')}</li>
        <li><span class="storefront-big__swatch storefront-big__swatch--context"></span>${t('sf.legendContext', { n: CONTEXT_METRES })}</li>
      </ul>
      <p class="storefront-big__fine" data-fine hidden></p>
      <p class="storefront-big__credit" data-credit></p>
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
    mount(stage, html`<p class="storefront-big__empty">${text}</p>`);
  }

  Promise.all([blocksFor(venue), loadAssets()]).then(([blocks, assets]) => {
    if (big.closed) return;
    if (!venue) {
      empty(t('sf.notFound'));
      return;
    }
    /** @type {StorefrontAsset | null} */
    const asset = storefrontAsset(assets, venue.id);
    if (asset && asset.kind === 'photo') {
      mount(stage, html`<img class="storefront-big__photo" src="${asset.src}" alt="${t('sf.photoAlt', { name: venue.name })}">`);
      /** @type {HTMLElement | null} */
      const credit = qs('[data-credit]', host);
      if (credit) credit.textContent = t('sf.photoCredit', { credit: asset.credit, licence: asset.licence });
      /** @type {HTMLElement | null} */
      const honest = qs('.storefront-big__honest', host);
      if (honest) honest.hidden = true;
      return;
    }
    /** @type {StorefrontMesh | null} */
    const mesh = blocks ? storefrontModel(blocks.index, venue.lon, venue.lat) : null;
    if (!blocks || !mesh) {
      empty(t('sf.noData'));
      return;
    }
    /* the note on heights and the credit follow the file the footprints came from */
    /** @type {HTMLElement | null} */
    const fine = qs('[data-fine]', host);
    if (fine) fine.textContent = `${t(blocks.ign ? 'sf.fineIgn' : 'sf.fineParis')}${t(touch ? 'sf.dragTouch' : 'sf.dragKeys')}`;
    /** @type {HTMLElement | null} */
    const credit = qs('[data-credit]', host);
    if (credit) credit.textContent = t(blocks.ign ? 'sf.creditIgn' : 'sf.creditParis');
    mount(stage, html`
      <canvas class="storefront-big__canvas" tabindex="0" role="img" aria-label="${t(touch ? 'sf.canvasTouch' : 'sf.canvasKeys', { name: venue.name })}"></canvas>
      <span class="storefront__pin storefront__pin--big" aria-hidden="true">${raw(icon('store', { size: 16 }))}</span>`);
    /** @type {HTMLCanvasElement} */
    const canvas = /** @type {HTMLCanvasElement} */ (qs('canvas', stage));
    /** @type {HTMLElement | null} */
    const pin = qs('.storefront__pin', stage);
    big.view = createModelView(canvas, readPalette(), { fit: BIG_FIT, sway: !reducedMotion(), frameGap: BIG_FRAME_GAP, swings: Infinity, onFrame: (spot) => placePin(pin, spot) });
    if (!big.view) {
      empty(t('sf.no3d'));
      return;
    }
    big.view.setMesh(mesh);
    big.view.start();
    wireDrag(canvas, () => big.view, null);
    wireKeys(canvas, () => big.view);
    for (const part of [qs('[data-legend]', host), qs('[data-fine]', host)]) if (part) part.hidden = false;
  });

  /**
   * Keep the big canvas sharp when the window changes size.
   * @type {() => void}
   */
  const onResize = () => {
    if (big.view) big.view.resize();
  };
  window.addEventListener('resize', onResize);
  return {
    label: t('sf.label', { name }),
    /**
     * Free the big view's drawing context and let the card draw again.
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
 * Start the module: the card follows the selection, the tab, the look and the layout; the big view is registered.
 * @returns {void}
 */
export function init() {
  registerOverlay('storefront', storefrontOverlay);
  subscribe((keys) => {
    if (keys.has('selectedId') || keys.has('tab') || keys.has('source')) void syncCard();
  });
  document.addEventListener('vm:theme', () => {
    if (cardView) cardView.setPalette(readPalette());
  });
  document.addEventListener('visibilitychange', syncRunning);
  onLayout(() => {
    placeCard();
    if (cardView) cardView.resize();
  });
  void syncCard();
  prefetchSoon();
}

/**
 * Load the index of the building tiles while the page is idle after start-up, so the first venue opened only waits
 * for its own tile (each tile is a few hundred kB; they are fetched when a venue in them is opened).
 * @returns {void}
 */
function prefetchSoon() {
  /** @type {any} */
  const host = /** @type {any} */ (window);
  /**
   * Start the load.
   * @type {() => void}
   */
  const go = () => {
    void loadFile(INDEX_FILE);
  };
  if (typeof host.requestIdleCallback === 'function') host.requestIdleCallback(go, { timeout: PREFETCH_WAIT * 2 });
  else window.setTimeout(go, PREFETCH_WAIT);
}
