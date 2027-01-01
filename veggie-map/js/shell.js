/**
 * App shell: the navigation dock, tab and view switching, the draggable result sheet on phones,
 * overlays (dialogs), the address (hash routes), the looks and the toast.
 * Screens plug in through registerScreen() and registerOverlay().
 */
import { state, set, subscribe, venueOf, nowParis, isSaving } from './store.js';
import { t, currentLang, isLang, translateStatic } from './i18n.js';
import { icon } from './icons.js';
import { html, raw, mount, on, qs, qsa, reducedMotion } from './dom.js';
import { halfStop, venueHalfStop, snapTarget } from './frame.js';

/**
 * @typedef {{mount: (root: HTMLElement) => void, show?: () => void, hide?: () => void}} Screen
 * @typedef {{label?: string, variant?: 'sheet' | 'full' | 'wide', onClose?: () => void}} OverlayInfo
 * @typedef {(card: HTMLElement, params: Record<string, any>, close: () => void) => (OverlayInfo | void)} OverlayFactory
 * @typedef {{layer: HTMLElement, info: OverlayInfo, opener: Element | null, signature: string, name: string, params: Record<string, any>,
 *   openedAt: number}} OpenOverlay
 * @typedef {{at: number, x: number, y: number}} Tap
 * @typedef {'peek' | 'half' | 'full'} SheetState
 * @typedef {{id: string, label: string, note: string, href: string, bar: string}} Look
 */

/**
 * The side-card layout: windows 811px and wider, and short wide windows (at least 600px wide and under 560px tall,
 * such as a phone turned sideways), where a bottom sheet would leave no room for the map or the list.
 * css/app.css uses the same two conditions.
 * @type {MediaQueryList}
 */
const DESKTOP = window.matchMedia('(min-width: 811px), (min-width: 600px) and (max-height: 559.98px)');
/** Windows under this height (pixels) are short: the map buttons then take most of the right edge. @type {number} */
const SHORT_HEIGHT = 560;
/**
 * The tabs of the dock. There is no 动态 (feed) or 约饭 (meet-ups) tab: there are no real posts, people or meet-ups
 * to show, so an empty tab would only be a dead end.
 * @type {Array<{tab: string, label: string, icon: string}>}
 */
const TABS = [
  { tab: 'map', label: t('tab.map'), icon: 'map' },
  { tab: 'me', label: t('tab.me'), icon: 'me' },
];
/**
 * Address of the start view (the map with the result list). It is not "map": that is the id of the map element,
 * and writing an element's id into the address makes the browser drop the keyboard focus.
 * @type {string}
 */
const START_ROUTE = 'nearby';
/** @type {string[]} */
const TAB_ROUTES = ['me'];
/**
 * Addresses of tabs that no longer exist (动态 and 约饭); a link to one opens the start view.
 * @type {string[]}
 */
const GONE_ROUTES = ['feed', 'meet'];
/** How often the Paris clock is looked at, in milliseconds. @type {number} */
const CLOCK_EVERY = 20000;
/** @type {SheetState[]} */
const SHEET_ORDER = ['peek', 'half', 'full'];
/** @type {Record<SheetState, string>} */
const SHEET_LABELS = {
  peek: t('sheet.peek'),
  half: t('sheet.half'),
  full: t('sheet.full'),
};
/**
 * How much of the peeking sheet stays above the dock: the handle (24px) and the list heading with its sort line (96px).
 * @type {number}
 */
const PEEK_SHOWN = 120;
/** @type {number} */
const PEEK_GAP = 8;
/** Pixels kept clear between the head of an open venue page and the dock at the half state. @type {number} */
const VENUE_HEAD_GAP = 10;
/**
 * The shortest strip of map the half sheet leaves under the top bar on a phone: on a 390 x 844 phone half the window
 * already leaves it; on shorter or narrower ones (375 x 667, 360 x 800) the half sheet rests lower, so a chosen pin,
 * its name tag, the hop arc and the scope line fit between the chips and the sheet.
 * @type {number}
 */
const MAP_STRIP = 290;
/**
 * Milliseconds after a dialog opens in which a click on its backdrop is taken for the second tap of a double tap
 * on the control that opened it, not for a wish to close it.
 * @type {number}
 */
const SCRIM_GRACE = 350;
/**
 * How long, in milliseconds, a second tap on the same spot is ignored when the browser counts it as the second
 * click of a double click or double tap, after a tap that changed what lies under the finger (see guardTaps).
 * @type {number}
 */
const TAP_GUARD_MS = 450;
/**
 * How long, in milliseconds, after such a tap any second tap on the same spot is ignored, whatever its click count:
 * some quick double taps reach the page with a click count of 1. Deliberate taps come later than this.
 * @type {number}
 */
const TAP_QUICK_MS = 200;
/**
 * How far, in CSS pixels, a second tap may land from the first and still count as the same spot.
 * @type {number}
 */
const TAP_GUARD_PX = 40;
/**
 * Data attributes that tell the state of a control rather than which control it is; a redrawn control may differ in them.
 * @type {string[]}
 */
const STATE_ATTRIBUTES = ['data-pop', 'data-on', 'data-base'];
/**
 * Milliseconds after a drag of the sheet handle in which the click that ends it is not taken for a tap.
 * @type {number}
 */
const DRAG_CLICK_GRACE = 400;
/**
 * The spoken name of the clear jelly key in the middle of the dock while no venue or plan is open: 吃什么, which opens
 * the meal planner (the diet card stays on the venue page's 给店员看 and in 我的).
 * @type {string}
 */
const CARD_KEY_LABEL = t('dock.askLabel');
/** @type {string} */
const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex]';
/** @type {string} */
const BEHIND_OVERLAYS = '.skip, .stage, #topbar, #panel, #dock';
/**
 * The looks the page can wear. The one without `href` is css/theme.css itself; the others are extra stylesheets
 * that override its variables. The first one is the default (DEFAULT_LOOK in js/store.js): a visitor with no saved
 * look, or with a saved id that names no look, gets it; index.html links its sheet from the start, so the page wears
 * it before any script runs. `bar` names the theme token whose colour the browser bar takes.
 * @type {Look[]}
 */
export const LOOKS = [
  { id: 'jelly', label: t('look.jelly'), note: t('look.jelly.note'), href: 'css/themes/jelly.css', bar: '--paper' },
  { id: 'fresh', label: t('look.fresh'), note: t('look.fresh.note'), href: '', bar: '--paper' },
  { id: 'clean', label: t('look.clean'), note: t('look.clean.note'), href: 'css/themes/clean.css', bar: '--paper' },
  { id: 'sticker', label: t('look.sticker'), note: t('look.sticker.note'), href: 'css/themes/sticker.css', bar: '--map-land' },
];
/** @type {Map<string, Screen>} */
const screens = new Map();
/* the fixed words of index.html (skip link, landmarks, the start-up line) in the language of the interface */
if (typeof document !== 'undefined') translateStatic(document);
/** @type {Set<string>} */
const mounted = new Set();
/** @type {Map<string, OverlayFactory>} */
const factories = new Map();
/** @type {OpenOverlay[]} */
const stack = [];
/** @type {Map<string, number>} */
const scrollMemory = new Map();
/** @type {Set<() => void>} */
const layoutListeners = new Set();
/** @type {string} */
let currentView = 'list';
/** @type {number} */
let toastTimer = 0;
/** When the toast on screen was shown (performance.now()), so a move made by the same tap does not clear it. @type {number} */
let toastShownAt = 0;
/** How long a toast stays: short, one line read at a glance (ms). @type {number} */
const TOAST_MS = 2400;
/** A toast younger than this survives a move to another screen: it reports the tap that made the move (ms). @type {number} */
const TOAST_KEEP_MS = 400;
/** @type {boolean} */
let booted = false;
/** @type {boolean} */
let started = false;
/** @type {boolean} */
let followingAddress = false;

/** Back presses the app made itself to drop the history entries of closed dialogs; their popstate is ignored. @type {number} */
let ownBacks = 0;

/** True while a check of the dialog history entries is queued (syncOverlayHistory). @type {boolean} */
let historyQueued = false;
/**
 * The last pointer tap on the page, and the tap whose result is being protected (see guardTaps), if any.
 * @type {{last: Tap, guard: Tap | null}}
 */
const taps = { last: { at: -Infinity, x: 0, y: 0 }, guard: null };
/**
 * The venue whose page this app added to the history right on top of the start view, while that is still the entry
 * shown: closing that page goes back one step instead of adding the list again (see hideVenue).
 * @type {string | null}
 */
let venueOverList = null;
/**
 * Bottom edge of the top bar in pixels, as last measured. While another tab is shown the bar has no box,
 * so the full sheet keeps using this value instead of a wrong one.
 * @type {number}
 */
let topbarBottom = 0;

/**
 * Tell whether the side-card (desktop) layout is active.
 * @returns {boolean} True at 811px and wider, and in windows at least 600px wide and under 560px tall.
 */
export function isDesktop() {
  return DESKTOP.matches;
}

/**
 * Register the screen that fills one of the panel views.
 * @param {'list' | 'venue' | 'me'} view View name; its root element is #view-<name>.
 * @param {Screen} screen mount() runs once before the first show; show() and hide() run on every switch.
 * @returns {void}
 */
export function registerScreen(view, screen) {
  screens.set(view, screen);
  if (view === currentView) activate(view);
}

/**
 * Register a dialog that openOverlay() can show by name.
 * @param {string} name Overlay name, for example "profile" or "card".
 * @param {OverlayFactory} factory Fills the card element and may return a label, a variant and an onClose callback.
 * @returns {void}
 */
export function registerOverlay(name, factory) {
  factories.set(name, factory);
}

/**
 * Listen for layout changes (sheet moved, window resized, desktop/phone switch).
 * @param {() => void} listener Called after the layout settles.
 * @returns {() => void} Call it to stop listening.
 */
export function onLayout(listener) {
  layoutListeners.add(listener);
  /**
   * Stop telling this listener about layout changes.
   * @type {() => boolean}
   */
  const off = () => layoutListeners.delete(listener);
  return off;
}

/**
 * Note that every feature module has had its turn: from now on a view whose screen never registered
 * shows a short message instead of staying blank. The sheet is measured again, now that the top bar is filled.
 * @returns {void}
 */
export function finishBoot() {
  booted = true;
  if (!screens.has(currentView)) activate(currentView);
  setSheet(state.sheet);
  noMapNote();
}

/**
 * Tell the screens when the minute of the Paris clock changes (vm:minute), while the page can be seen, so open
 * states follow the real time.
 * @returns {void}
 */
function startClock() {
  /** @type {string} */
  let shown = nowParis().label;
  /**
   * Look at the clock and tell the screens when the minute changed.
   * @type {() => void}
   */
  const look = () => {
    if (document.visibilityState !== 'visible') return;
    /** @type {string} */
    const now = nowParis().label;
    if (now === shown) return;
    shown = now;
    document.dispatchEvent(new CustomEvent('vm:minute'));
  };
  window.setInterval(look, CLOCK_EVERY);
  document.addEventListener('visibilitychange', look);
}

/**
 * Say so on the stage when the map module never started (its file failed to load), the same way the map itself says
 * so when the device cannot draw it, instead of leaving an empty tint. A map that started marks #map with data-state.
 * @returns {void}
 */
function noMapNote() {
  /** @type {HTMLElement | null} */
  const stage = qs('#map');
  if (!stage || stage.dataset.state || stage.querySelector('.map-fallback')) return;
  /** @type {HTMLParagraphElement} */
  const note = document.createElement('p');
  note.className = 'map-fallback';
  note.setAttribute('role', 'status');
  note.textContent = t('map.failed');
  stage.appendChild(note);
  stage.dataset.state = 'failed';
  /** @type {HTMLElement | null} */
  const tools = qs('#map-tools');
  if (tools) tools.hidden = true;
}

/**
 * Mount a view's screen once and call its show(); a view without a working screen gets a short message.
 * @param {string} view View name.
 * @returns {void}
 */
function activate(view) {
  /** @type {Screen | undefined} */
  const screen = screens.get(view);
  /** @type {HTMLElement | null} */
  const root = qs(`#view-${view}`);
  if (!root) return;
  if (!screen) {
    if (booted) showMissing(root);
    return;
  }
  try {
    if (!mounted.has(view)) {
      mounted.add(view);
      screen.mount(root);
    }
    if (screen.show) screen.show();
  } catch (error) {
    console.warn(`[veggie-map] view ${view} failed:`, error);
    showMissing(root);
  }
}

/**
 * Fill a view with a short note that it did not load, so the page never stays blank. A view that holds only
 * the start-up line of index.html counts as empty.
 * @param {HTMLElement} root The view element.
 * @returns {void}
 */
function showMissing(root) {
  /** @type {Element | null} */
  const first = root.firstElementChild;
  if (first && !(root.childElementCount === 1 && first.hasAttribute('data-boot-note'))) return;
  mount(root, html`<div class="empty">
    <h1 class="title-m" tabindex="-1">${t('missing.title')}</h1>
    <p class="small">${t('missing.text')}</p>
  </div>`);
}

/**
 * Work out which view the state asks for.
 * @returns {string} "list", "venue" or "me".
 */
function wantedView() {
  if (state.tab !== 'map') return state.tab;
  if (state.selectedId) return 'venue';
  return state.planner ? 'plan' : 'list';
}

/**
 * Show the view the state asks for, keeping each view's scroll position.
 * @returns {void}
 */
function syncView() {
  /** @type {HTMLElement | null} */
  const app = qs('#app');
  /** @type {HTMLElement | null} */
  const body = qs('#panel-body');
  if (!app || !body) return;
  /** @type {string} */
  const next = wantedView();
  app.dataset.tab = state.tab;
  /* css/app.css hides the quick filter chips while a venue is open: they do nothing on its page */
  app.dataset.view = next;
  for (const button of qsa('.dock__tab')) {
    if (button.dataset.tab === state.tab) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  if (next !== currentView) {
    scrollMemory.set(currentView, body.scrollTop);
    /** @type {Screen | undefined} */
    const previous = screens.get(currentView);
    try {
      if (previous && previous.hide && mounted.has(currentView)) previous.hide();
    } catch (error) {
      console.warn(`[veggie-map] view ${currentView} did not hide:`, error);
    }
    currentView = next;
  }
  for (const section of qsa('.view', body)) section.hidden = section.dataset.view !== currentView;
  syncInert();
  activate(currentView);
  body.scrollTop = currentView === 'venue' ? 0 : scrollMemory.get(currentView) || 0;
  layoutChanged();
}

/**
 * Switch to a tab; a name that is not one of the dock's tabs is ignored, so the panel never ends up empty.
 * @param {'map' | 'me'} tab The tab to show.
 * @returns {void}
 */
export function go(tab) {
  if (!TABS.some((entry) => entry.tab === tab)) return;
  set({ tab });
}

/**
 * Open a venue in the panel and select it on the map.
 * @param {string} id Venue id.
 * @returns {void}
 */
export function showVenue(id) {
  set({ tab: 'map', selectedId: id });
  if (!isDesktop() && state.sheet === 'peek') setSheet('half');
}

/**
 * Leave the venue view and return to the result list. When the venue was opened from the list, the address goes back
 * one step, so Back afterwards does not reopen the venue just closed; otherwise the list gets a new history entry.
 * @returns {void}
 */
export function hideVenue() {
  /** @type {string | null} */
  const id = state.selectedId;
  if (id && venueOverList === id && window.location.hash === `#${id}`) {
    venueOverList = null;
    try {
      window.history.back();
    } catch (error) {
      /* the history cannot be used in this frame: close the venue directly below */
    }
    /* Back changes the address and applyRoute closes the venue; if the host does not let it, close it anyway */
    window.setTimeout(() => {
      if (state.selectedId === id && window.location.hash === `#${id}`) set({ selectedId: null });
    }, 250);
    return;
  }
  set({ selectedId: null });
}

/**
 * Look at every click on the page before anything else handles it. The second tap of a quick double tap whose first
 * tap changed what lies under the finger (guardTaps) is swallowed: a tap on the same spot that the browser counts as
 * a double click or double tap, or that comes very soon. Any other tap is remembered and ends the protection.
 * Clicks made with the keyboard or by a script (detail 0) always go through.
 * @param {MouseEvent} event A click or double click, seen on window in the capture phase.
 * @returns {void}
 */
function watchTap(event) {
  if (event.detail === 0) return;
  /** @type {number} */
  const now = window.performance.now();
  /** @type {Tap | null} */
  const guard = taps.guard;
  if (guard && Math.hypot(event.clientX - guard.x, event.clientY - guard.y) <= TAP_GUARD_PX) {
    /** @type {number} */
    const since = now - guard.at;
    if (since < TAP_QUICK_MS || (event.detail > 1 && since < TAP_GUARD_MS)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
  }
  if (event.type !== 'click') return;
  taps.guard = null;
  taps.last = { at: now, x: event.clientX, y: event.clientY };
}

/**
 * Protect what the tap being handled right now made appear: for a moment, another tap on the same spot is ignored,
 * so a double tap cannot skip a step, confirm at once or press what lies behind a dialog that just opened or closed.
 * Opening and closing a dialog do this by themselves; call it after other changes under the finger.
 * @returns {void}
 */
export function guardTaps() {
  taps.guard = { ...taps.last };
}

/**
 * Describe a control by its id, or by its tag and the data attributes that name it, so an equal control can be found
 * after its screen was redrawn.
 * @param {Element | null} node The control.
 * @returns {string} A selector such as 'button[data-open="m1"]'; empty when the control has neither.
 */
function signatureOf(node) {
  if (!(node instanceof HTMLElement)) return '';
  if (node.id) return `#${CSS.escape(node.id)}`;
  /** @type {string[]} */
  const parts = Array.from(node.attributes)
    .filter((attribute) => attribute.name.startsWith('data-') && !STATE_ATTRIBUTES.includes(attribute.name))
    .map((attribute) => `[${attribute.name}="${CSS.escape(attribute.value)}"]`);
  return parts.length ? node.tagName.toLowerCase() + parts.join('') : '';
}

/**
 * Measure the bottom edge of the top bar, or keep the last measurement while the bar has no box (another tab is shown).
 * @returns {number} Pixels from the top of the window; 0 when the bar was never seen.
 */
function measureTopbar() {
  /** @type {HTMLElement | null} */
  const topbar = qs('#topbar');
  if (topbar && topbar.getClientRects().length) {
    /** @type {DOMRect} */
    const box = topbar.getBoundingClientRect();
    if (box.height > 0) topbarBottom = Math.round(box.bottom);
  }
  return topbarBottom;
}

/**
 * Compute the three resting positions of the sheet in pixels from the top of the window.
 * Full reaches just below the top bar; peek keeps the handle and the list heading just above the dock;
 * half covers half the window, or less where that would leave under MAP_STRIP pixels of map below the top bar.
 * On a very short window the three are kept in order.
 * @returns {{peek: number, half: number, full: number}} Positions for the three states.
 */
function sheetStops() {
  /** @type {number} */
  const height = window.innerHeight;
  /** @type {HTMLElement | null} */
  const dock = qs('#dock');
  /** @type {number} */
  const dockTop = dock && dock.getClientRects().length ? Math.round(dock.getBoundingClientRect().top) : height - 78;
  /** @type {number} */
  const bar = measureTopbar();
  /** @type {number} */
  const full = Math.max(bar ? bar + 8 : 120, 96);
  /** @type {number} */
  const peek = Math.max(full, dockTop - PEEK_GAP - PEEK_SHOWN);
  /** @type {HTMLElement | null} */
  const key = qs('#diet-card-key');
  /** @type {number} */
  const keyTop = key && key.getClientRects().length ? Math.round(key.getBoundingClientRect().top) : dockTop;
  /* the jelly key rises above the dock: the venue head keeps clear of its top */
  return { peek, half: venueHalfStop(halfStop(height, bar || full - 8, peek, full, MAP_STRIP), full, Math.min(dockTop, keyTop) - VENUE_HEAD_GAP, venueHeadNeed()), full };
}

/**
 * Measure how much of the sheet, from its top edge, an open venue page needs above the dock so that its head shows
 * whole at the half state: the handle, the top row with the back button and the head (name, kind line, diet line,
 * menu chip, open-and-walk line), as laid out with the page scrolled to its top.
 * @returns {number} Pixels; 0 when no venue page is shown.
 */
function venueHeadNeed() {
  /** @type {HTMLElement | null} */
  const body = qs('#panel-body');
  /** @type {HTMLElement | null} */
  const head = state.selectedId && state.tab === 'map' ? qs('#view-venue:not([hidden]) .venue-head') : null;
  if (!body || !head || !head.getClientRects().length) return 0;
  /** @type {number} */
  const inBody = head.getBoundingClientRect().bottom - body.getBoundingClientRect().top + body.scrollTop;
  /** @type {HTMLElement | null} */
  const grab = qs('#panel-grab');
  return Math.ceil(inBody + (grab ? grab.offsetHeight : 24));
}

/**
 * Move the sheet to one of its resting states.
 * @param {'peek' | 'half' | 'full'} name The state to rest in.
 * @returns {void}
 */
export function setSheet(name) {
  /** @type {HTMLElement | null} */
  const app = qs('#app');
  /** @type {HTMLElement | null} */
  const grab = qs('#panel-grab');
  if (!app) return;
  /** @type {SheetState} */
  const rest = SHEET_ORDER.includes(name) ? name : 'half';
  if (isDesktop()) {
    app.style.removeProperty('--sheet-y');
    app.style.removeProperty('--sheet-rest');
  } else {
    /** @type {number} */
    const y = sheetStops()[rest];
    app.style.setProperty('--sheet-y', `${y}px`);
    app.style.setProperty('--sheet-rest', `${y}px`);
  }
  app.dataset.sheet = rest;
  if (grab) {
    grab.setAttribute('aria-label', SHEET_LABELS[rest]);
    grab.setAttribute('aria-expanded', String(rest === 'full'));
  }
  if (state.sheet !== rest) set({ sheet: rest });
  syncInert();
  window.setTimeout(layoutChanged, reducedMotion() ? 0 : 340);
}

/**
 * Lay the sheet out again when a venue page opens or closes and that moves the half state (venueHeadNeed()); nothing
 * happens when the sheet would stay where it is.
 * @returns {void}
 */
function restOnVenue() {
  /** @type {HTMLElement | null} */
  const app = qs('#app');
  if (!app || isDesktop() || state.tab !== 'map') return;
  /** @type {number} */
  const now = parseFloat(app.style.getPropertyValue('--sheet-y'));
  if (!Number.isFinite(now) || Math.abs(sheetStops()[state.sheet] - now) >= 1) setSheet(state.sheet);
}

/**
 * Tell layout listeners that sizes changed.
 * @returns {void}
 */
function layoutChanged() {
  for (const listener of [...layoutListeners]) listener();
}

/**
 * Say how much of the map is covered by the interface, for map padding.
 * @returns {{top: number, right: number, bottom: number, left: number}} Covered pixels on each side.
 */
export function mapPadding() {
  if (isDesktop()) {
    /** @type {HTMLElement | null} */
    const side = qs('.side');
    /** @type {number} */
    const cardRight = side && side.getClientRects().length ? side.getBoundingClientRect().right : 408 + 16;
    /* in a short window (a phone turned sideways) the round map buttons fill most of the right edge: keep the
       column they stand in clear, so the user's figure and its label never sit under them */
    /** @type {HTMLElement | null} */
    const tools = window.innerHeight < SHORT_HEIGHT ? qs('#map-tools') : null;
    /** @type {number} */
    const toolsLeft = tools && tools.getClientRects().length ? tools.getBoundingClientRect().left : window.innerWidth;
    return { top: 24, right: Math.max(24, Math.round(window.innerWidth - toolsLeft) + 12), bottom: 24, left: Math.round(cardRight) + 24 };
  }
  /** @type {{peek: number, half: number, full: number}} */
  const stops = sheetStops();
  /** @type {number} */
  const rest = state.sheet === 'full' ? stops.half : stops[state.sheet];
  return { top: stops.full, right: 16, bottom: Math.max(0, window.innerHeight - rest) + 8, left: 16 };
}

/**
 * Name the sheet state one step higher or lower than the current one.
 * @param {number} step +1 for higher (more list), -1 for lower (more map).
 * @returns {SheetState} The neighbouring state, or the current one at either end.
 */
function sheetStep(step) {
  /** @type {number} */
  const index = SHEET_ORDER.indexOf(state.sheet);
  return SHEET_ORDER[Math.min(SHEET_ORDER.length - 1, Math.max(0, (index < 0 ? 1 : index) + step))];
}

/**
 * Name the state a tap on the handle moves to: up from peek and half, back to half from full.
 * @returns {SheetState} The next state.
 */
function sheetTapTarget() {
  return state.sheet === 'full' ? 'half' : sheetStep(1);
}

/**
 * @typedef {{startY: number, startTop: number, y: number, samples: Array<{y: number, t: number}>, moved: boolean,
 *   source: 'pointer' | 'touch', id: number}} SheetDrag A drag of the phone sheet in progress: where the finger and
 *   the sheet started, where the sheet is now, the last positions of the finger with their times (for the speed at
 *   release), whether it moved far enough to be a drag rather than a tap, and which events drive it.
 */

/** Pixels a finger may move before a press on the sheet head counts as a drag rather than a tap. @type {number} */
const TAP_SLOP = 6;
/** Milliseconds of finger positions kept to measure the speed of a flick at release. @type {number} */
const FLICK_WINDOW = 90;
/** The parts of the sheet a drag may start from anywhere: the handle, the list heading, the venue page's top row. @type {string} */
const SHEET_HEAD = '.panel__grab, .list-head, .venue-top';
/** Controls inside the sheet head that a tap presses instead of moving the sheet. @type {string} */
const HEAD_CONTROLS = 'button:not(.panel__grab), a[href], input, select, textarea, summary, label, [role="button"]';

/**
 * Give the speed of the finger at the end of a drag, from the positions of the last FLICK_WINDOW milliseconds.
 * @param {Array<{y: number, t: number}>} samples Positions and times, oldest first.
 * @returns {number} Pixels per millisecond; negative is upwards.
 */
function flickSpeed(samples) {
  if (samples.length < 2) return 0;
  /** @type {{y: number, t: number}} */
  const last = samples[samples.length - 1];
  /** @type {{y: number, t: number}} */
  const first = samples.find((sample) => last.t - sample.t <= FLICK_WINDOW) || samples[0];
  /** @type {number} */
  const dt = last.t - first.t;
  return dt > 0 ? (last.y - first.y) / dt : 0;
}

/**
 * Wire the phone sheet so it moves like the one of Google Maps. A drag on the handle, the list heading or the venue
 * page's top row moves the sheet with the finger (a transform, nothing is laid out again); at release a drag of
 * SNAP_DISTANCE pixels or a flick goes on to the next resting state, anything else falls back to the nearest one
 * (snapTarget() in js/frame.js). Inside the list, a drag down while the list is at its top folds the sheet, and on a
 * folded sheet a drag up opens it; otherwise the list scrolls. A tap on the handle, or on the heading outside its
 * controls, steps peek → half → full → half; Enter and Space on the handle do the same, the arrow keys move one state.
 * Pointer events drive the head (touch-action: none there, so Android WebView does not take the gesture); touch
 * events drive the list, where the browser must keep its own scrolling until the sheet takes over.
 * @returns {void}
 */
function initSheetDrag() {
  /** @type {HTMLElement | null} */
  const app = qs('#app');
  /** @type {HTMLElement | null} */
  const panel = qs('#panel');
  /** @type {HTMLElement | null} */
  const grab = qs('#panel-grab');
  /** @type {HTMLElement | null} */
  const body = qs('#panel-body');
  if (!app || !panel || !grab || !body) return;
  /** @type {SheetDrag | null} */
  let drag = null;
  /** @type {number} */
  let draggedAt = -Infinity;
  /** @type {{x: number, y: number, inHead: boolean, onControl: boolean} | null} */
  let press = null;

  /**
   * Tell whether the sheet can be moved by hand now: a phone layout with the map tab shown.
   * @returns {boolean} True when it can.
   */
  const movable = () => !isDesktop() && state.tab === 'map';

  /**
   * Begin a drag at a finger position.
   * @param {number} y The finger's position, in pixels from the top of the window.
   * @param {number} time The event's time stamp, in milliseconds.
   * @param {'pointer' | 'touch'} source Which events drive it.
   * @param {number} id The pointer or touch id.
   * @returns {void}
   */
  const begin = (y, time, source, id) => {
    /** @type {number} */
    const top = sheetStops()[state.sheet];
    drag = { startY: y, startTop: top, y: top, samples: [{ y, t: time }], moved: false, source, id };
  };

  /**
   * Move the sheet with the finger, 1:1 between full and peek, with a soft resistance past either end.
   * @param {number} y The finger's position.
   * @param {number} time The event's time stamp.
   * @returns {void}
   */
  const follow = (y, time) => {
    if (!drag) return;
    /** @type {{peek: number, half: number, full: number}} */
    const stops = sheetStops();
    /** @type {number} */
    let top = drag.startTop + y - drag.startY;
    if (top < stops.full) top = stops.full - Math.sqrt(stops.full - top) * 2;
    else if (top > stops.peek) top = stops.peek + Math.sqrt(top - stops.peek) * 2;
    drag.y = top;
    drag.samples.push({ y, t: time });
    if (drag.samples.length > 12) drag.samples.shift();
    if (!drag.moved) {
      drag.moved = true;
      panel.classList.add('is-dragging');
    }
    panel.style.transform = `translateY(${top}px)`;
  };

  /**
   * End a drag: the sheet settles on the state snapTarget() chooses, with a short ease (none under reduced motion).
   * @returns {void}
   */
  const settle = () => {
    if (!drag) return;
    /** @type {SheetDrag} */
    const done = drag;
    drag = null;
    if (!done.moved) return;
    draggedAt = performance.now();
    /** @type {SheetState} */
    const target = snapTarget(sheetStops(), done.startTop, done.y, flickSpeed(done.samples));
    panel.classList.remove('is-dragging');
    panel.style.removeProperty('transform');
    setSheet(target);
  };

  /* ---- the head: pointer events (touch, mouse, pen) ---- */
  panel.addEventListener('pointerdown', (event) => {
    if (!movable() || drag || (event.pointerType === 'mouse' && event.button !== 0)) return;
    /** @type {Element | null} */
    const target = event.target instanceof Element ? event.target : null;
    /** @type {boolean} */
    const inHead = Boolean(target && target.closest(SHEET_HEAD));
    press = { x: event.clientX, y: event.clientY, inHead, onControl: Boolean(target && target.closest(HEAD_CONTROLS)) };
    /* in the list, touch is left to the touch events below; a mouse may drag the list down from its top too */
    if (!inHead && event.pointerType !== 'mouse') return;
    begin(event.clientY, event.timeStamp, 'pointer', event.pointerId);
  }, { passive: true });
  panel.addEventListener('pointermove', (event) => {
    if (!drag || drag.source !== 'pointer' || drag.id !== event.pointerId) return;
    /** @type {number} */
    const dy = event.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.abs(dy) < TAP_SLOP) return;
      /* a mouse press inside the list moves the sheet only downwards from the top of the list */
      if (press && !press.inHead && !(dy > 0 && body.scrollTop <= 0) && state.sheet !== 'peek') {
        drag = null;
        return;
      }
      try {
        panel.setPointerCapture(event.pointerId);
      } catch (error) {
        /* the pointer is already gone: the drag still follows the events that come */
      }
    }
    follow(event.clientY, event.timeStamp);
  }, { passive: true });
  /**
   * End the pointer drag of the head.
   * @type {(event: PointerEvent) => void}
   */
  const pointerEnd = (event) => {
    if (!drag || drag.source !== 'pointer' || drag.id !== event.pointerId) return;
    if (event.type === 'pointerup' && drag.moved) follow(event.clientY, event.timeStamp);
    settle();
  };
  panel.addEventListener('pointerup', pointerEnd, { passive: true });
  panel.addEventListener('pointercancel', pointerEnd, { passive: true });

  /* ---- the list: touch events, so the list keeps its native scrolling until the sheet takes the gesture ---- */
  body.addEventListener('touchstart', (event) => {
    if (!movable() || drag || event.touches.length !== 1) return;
    /** @type {Element | null} */
    const target = event.target instanceof Element ? event.target : null;
    if (target && target.closest(SHEET_HEAD)) return;
    /** @type {Touch} */
    const touch = event.touches[0];
    begin(touch.clientY, event.timeStamp, 'touch', touch.identifier);
  }, { passive: true });
  /* not passive: once the sheet takes the gesture, the list must not scroll as well */
  body.addEventListener('touchmove', (event) => {
    if (!drag || drag.source !== 'touch') return;
    /** @type {Touch | undefined} */
    const touch = Array.from(event.changedTouches).find((item) => item.identifier === drag?.id);
    if (!touch) return;
    if (!drag.moved) {
      /** @type {number} */
      const dy = touch.clientY - drag.startY;
      if (Math.abs(dy) < TAP_SLOP) return;
      /** @type {boolean} */
      const takes = (dy > 0 && body.scrollTop <= 0 && state.sheet !== 'peek') || (dy < 0 && state.sheet === 'peek');
      if (!takes) {
        drag = null;
        return;
      }
    }
    if (event.cancelable) event.preventDefault();
    follow(touch.clientY, event.timeStamp);
  }, { passive: false });
  /**
   * End the touch drag of the list.
   * @type {(event: TouchEvent) => void}
   */
  const touchEnd = (event) => {
    if (!drag || drag.source !== 'touch') return;
    if (!Array.from(event.changedTouches).some((item) => item.identifier === drag?.id)) return;
    settle();
  };
  body.addEventListener('touchend', touchEnd, { passive: true });
  body.addEventListener('touchcancel', touchEnd, { passive: true });

  /* ---- taps ---- */
  /* the click that ends a drag presses nothing */
  panel.addEventListener('click', (event) => {
    if (performance.now() - draggedAt < DRAG_CLICK_GRACE && event.detail !== 0) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
  grab.addEventListener('click', () => {
    if (!movable() || performance.now() - draggedAt < DRAG_CLICK_GRACE) return;
    setSheet(sheetTapTarget());
  });
  /* a tap on the list heading or the venue page's top row, outside their controls, steps the sheet like the handle */
  panel.addEventListener('click', (event) => {
    /** @type {Element | null} */
    const target = event.target instanceof Element ? event.target : null;
    if (!movable() || !target || event.detail === 0 || target.closest('.panel__grab')) return;
    if (!target.closest('.list-head, .venue-top') || target.closest(HEAD_CONTROLS)) return;
    if (!press || Math.hypot(event.clientX - press.x, event.clientY - press.y) > TAP_SLOP) return;
    setSheet(sheetTapTarget());
  });
  grab.addEventListener('keydown', (event) => {
    /** @type {SheetState | null} */
    let target = null;
    if (event.key === 'ArrowUp' || event.key === 'PageUp') target = sheetStep(1);
    else if (event.key === 'ArrowDown' || event.key === 'PageDown') target = sheetStep(-1);
    else if (event.key === 'Home') target = 'full';
    else if (event.key === 'End') target = 'peek';
    if (!target) return;
    event.preventDefault();
    setSheet(target);
  });
}

/**
 * Measure the sheet again whenever the top bar changes size: when its content first appears, when the fonts arrive,
 * and when the map tab comes back after another tab (the bar has no box meanwhile).
 * @returns {void}
 */
function watchTopbar() {
  /** @type {HTMLElement | null} */
  const topbar = qs('#topbar');
  if (!topbar || typeof ResizeObserver !== 'function') return;
  /** @type {number} */
  let last = -1;
  /** @type {ResizeObserver} */
  const watcher = new ResizeObserver(() => {
    if (isDesktop() || !topbar.getClientRects().length) return;
    /** @type {number} */
    const bottom = Math.round(topbar.getBoundingClientRect().bottom);
    if (bottom === last) return;
    last = bottom;
    setSheet(state.sheet);
  });
  watcher.observe(topbar);
}

/**
 * Show a short message above the dock. The same message twice in a row is read out again.
 * @param {string} message Text to show for about two and a half seconds.
 * @returns {void}
 */
export function toast(message) {
  /** @type {HTMLElement | null} */
  const node = qs('#toast');
  if (!node) return;
  node.textContent = node.textContent === message ? `${message}\u200b` : message;
  node.classList.add('is-on');
  toastShownAt = performance.now();
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => node.classList.remove('is-on'), TOAST_MS);
}

/**
 * Take the toast away when the user moves to another screen or venue, unless it was shown by the same tap.
 * @returns {void}
 */
function clearToast() {
  /** @type {HTMLElement | null} */
  const node = qs('#toast');
  if (!node || !node.classList.contains('is-on') || performance.now() - toastShownAt < TOAST_KEEP_MS) return;
  window.clearTimeout(toastTimer);
  node.classList.remove('is-on');
}

/**
 * Tell whether an element can take keyboard focus right now.
 * @param {HTMLElement} node The element to test.
 * @param {boolean} tabbable True to also require a place in the Tab order (no negative tabindex).
 * @returns {boolean} True when it is enabled, shown and not inside hidden or inert content.
 */
function canFocus(node, tabbable) {
  if (node.matches(':disabled') || node.closest('[hidden], [inert]')) return false;
  if (tabbable && node.tabIndex < 0) return false;
  if (!node.getClientRects().length) return false;
  return window.getComputedStyle(node).visibility !== 'hidden';
}

/**
 * List the elements inside a container that can take keyboard focus, in document order.
 * @param {ParentNode} root The container.
 * @param {boolean} tabbable True to list only elements in the Tab order.
 * @returns {HTMLElement[]} The elements, possibly none.
 */
function focusTargets(root, tabbable) {
  return qsa(FOCUSABLE, root).filter((node) => canFocus(node, tabbable));
}

/**
 * Put keyboard focus into an overlay card: an [autofocus] element, else the first heading, else the first control.
 * @param {HTMLElement} card The overlay card.
 * @returns {void}
 */
function focusInto(card) {
  /** @type {HTMLElement | undefined} */
  const auto = qsa('[autofocus]', card).find((node) => canFocus(node, false));
  /** @type {HTMLElement | undefined} */
  const heading = qsa('h1, h2', card).find((node) => !node.closest('[hidden]') && node.getClientRects().length > 0);
  if (!auto && heading && !heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
  /** @type {HTMLElement} */
  const target = auto || heading || focusTargets(card, true)[0] || card;
  target.focus({ preventScroll: true });
}

/**
 * Move keyboard focus to the heading of the view on screen, or to the panel when it has none.
 * @returns {void}
 */
function focusView() {
  /** @type {HTMLElement | null} */
  const root = qs(`#view-${currentView}`);
  /** @type {HTMLElement | undefined} */
  const heading = root ? qsa('h1', root).find((node) => node.getClientRects().length > 0) : undefined;
  if (heading && !heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
  /** @type {HTMLElement | null} */
  const target = heading || qs('#panel');
  if (target) target.focus({ preventScroll: true });
}

/**
 * Make the parts of the page that cannot be seen or used right now inert (no focus, no clicks, hidden from assistive
 * technology): everything behind an open dialog, and on a phone the map while a full-page tab or the full sheet
 * covers it. Everything else is made live again.
 * @returns {void}
 */
function syncInert() {
  /** @type {OpenOverlay | undefined} */
  const top = stack[stack.length - 1];
  /** @type {boolean} */
  const mapCovered = !isDesktop() && (state.tab !== 'map' || state.sheet === 'full');
  for (const node of qsa(BEHIND_OVERLAYS)) node.inert = Boolean(top) || (mapCovered && node.classList.contains('stage'));
  for (const entry of stack) entry.layer.inert = entry !== top;
}

/**
 * Open a registered overlay as a dialog on top of the app.
 * @param {string} name Overlay name given to registerOverlay().
 * @param {Record<string, any>} [params] Values passed to the overlay factory.
 * @returns {void}
 */
export function openOverlay(name, params = {}) {
  /** @type {OverlayFactory | undefined} */
  const factory = factories.get(name);
  /** @type {HTMLElement | null} */
  const host = qs('#overlays');
  if (!factory || !host) {
    toast(t('overlay.missing'));
    return;
  }
  /** @type {HTMLElement} */
  const layer = document.createElement('div');
  layer.className = 'overlay';
  layer.setAttribute('role', 'dialog');
  layer.setAttribute('aria-modal', 'true');
  mount(layer, html`<button class="overlay__scrim" type="button" tabindex="-1" aria-hidden="true" data-overlay-close></button><div class="overlay__card" tabindex="-1"></div>`);
  /** @type {HTMLElement} */
  const card = /** @type {HTMLElement} */ (layer.querySelector('.overlay__card'));
  /** @type {Element | null} */
  const active = document.activeElement;
  /** @type {OpenOverlay} */
  const entry = { layer, info: {}, opener: active === document.body ? null : active, signature: signatureOf(active), name, params, openedAt: performance.now() };
  /**
   * Close this overlay; handed to its factory.
   * @type {() => void}
   */
  const close = () => closeOverlay(entry);
  try {
    entry.info = factory(card, params, close) || {};
  } catch (error) {
    console.warn(`[veggie-map] overlay ${name} failed:`, error);
    toast(t('overlay.failed'));
    return;
  }
  if (entry.info.variant === 'full') layer.classList.add('overlay--full');
  if (entry.info.variant === 'wide') layer.classList.add('overlay--wide');
  layer.setAttribute('aria-label', entry.info.label || t('overlay.label'));
  on(layer, 'click', '[data-overlay-close]', (_event, target) => {
    if (target.classList.contains('overlay__scrim') && performance.now() - entry.openedAt < SCRIM_GRACE) return;
    close();
  });
  host.appendChild(layer);
  stack.push(entry);
  pushOverlayEntry();
  syncInert();
  guardTaps();
  focusInto(card);
}

/**
 * Close an overlay; without an argument the top one. Focus goes back to the control that opened it.
 * @param {OpenOverlay} [entry] The overlay to close.
 * @returns {void}
 */
export function closeOverlay(entry) {
  queueOverlayHistory();
  /** @type {OpenOverlay | undefined} */
  const target = entry || stack[stack.length - 1];
  if (!target) return;
  /** @type {number} */
  const index = stack.indexOf(target);
  if (index < 0) return;
  /** @type {boolean} */
  const wasTop = index === stack.length - 1;
  stack.splice(index, 1);
  try {
    if (target.info.onClose) target.info.onClose();
  } catch (error) {
    console.warn(`[veggie-map] overlay ${target.name} did not close cleanly:`, error);
  }
  target.layer.remove();
  syncInert();
  guardTaps();
  if (!wasTop) return;
  /** @type {OpenOverlay | undefined} */
  const below = stack[stack.length - 1];
  /** @type {Element | null} */
  const opener = target.opener instanceof HTMLElement && target.opener.isConnected
    ? target.opener
    : target.signature ? (below ? below.layer : document).querySelector(target.signature) : null;
  if (opener instanceof HTMLElement && canFocus(opener, false)) opener.focus({ preventScroll: true });
  else if (below) focusInto(/** @type {HTMLElement} */ (below.layer.querySelector('.overlay__card')));
  else focusView();
}

/**
 * Give each open dialog its own history entry, so the phone's Back closes one layer at a time. The entry keeps the
 * address; an entry left at this depth by a dialog just closed is reused.
 * @returns {void}
 */
function pushOverlayEntry() {
  /** @type {number} */
  const depth = stack.length;
  /** @type {{vmOverlay?: number, vmPlanner?: boolean} | null} */
  const current = window.history.state;
  /** @type {{vmOverlay: number, vmPlanner?: boolean}} */
  const entry = state.planner ? { vmOverlay: depth, vmPlanner: true } : { vmOverlay: depth };
  try {
    if (current && current.vmOverlay === depth) window.history.replaceState(entry, '', window.location.href);
    else window.history.pushState(entry, '', window.location.href);
  } catch (error) {
    /* the history cannot be used in this frame; Esc and the close buttons still work */
  }
}

/**
 * After dialogs closed by a button, Esc or the scrim, go back over their history entries once things settle, so the
 * next Back leaves the view instead of doing nothing. Queued, so a dialog that replaces another keeps the entry.
 * @returns {void}
 */
function queueOverlayHistory() {
  if (historyQueued) return;
  historyQueued = true;
  window.setTimeout(() => {
    historyQueued = false;
    /** @type {{vmOverlay?: number} | null} */
    const current = window.history.state;
    /** @type {number} */
    const extra = (current && typeof current.vmOverlay === 'number' ? current.vmOverlay : 0) - stack.length;
    if (extra <= 0) return;
    ownBacks += 1;
    try {
      window.history.go(-extra);
    } catch (error) {
      ownBacks -= 1;
    }
  }, 0);
}

/**
 * Follow the phone's Back (and Forward): close the top dialog when one is open; a Back the app made itself is
 * ignored. A change of address is handled by applyRoute.
 * @returns {void}
 */
function onPopState() {
  if (ownBacks > 0) {
    ownBacks -= 1;
    return;
  }
  /** @type {{vmOverlay?: number, vmPlanner?: boolean} | null} */
  const current = window.history.state;
  /** @type {number} */
  const depth = current && typeof current.vmOverlay === 'number' ? current.vmOverlay : 0;
  if (stack.length > depth) {
    while (stack.length > depth) closeOverlay(stack[stack.length - 1]);
    return;
  }
  /* Back with no dialog open leaves the planner layer (and only it) when its entry is gone */
  if (state.planner && !(current && current.vmPlanner) && !state.selectedId) set({ planner: false, planGo: null });
}

/**
 * Open the meal planner's layer on the map tab, with its own history entry so the phone's Back closes it alone.
 * @returns {void}
 */
export function openPlanner() {
  if (!state.planner) {
    try {
      window.history.pushState({ vmPlanner: true }, '', window.location.href);
    } catch (error) {
      /* the history cannot be used in this frame; Esc and the close button still work */
    }
  }
  set({ tab: 'map', selectedId: null, planner: true });
  if (!isDesktop() && state.sheet === 'peek') setSheet('half');
}

/**
 * Close the meal planner's layer (its close button, Esc), dropping its history entry.
 * @returns {void}
 */
export function closePlanner() {
  if (!state.planner) return;
  /** @type {{vmPlanner?: boolean, vmOverlay?: number} | null} */
  const current = window.history.state;
  set({ planner: false, planGo: null });
  if (current && current.vmPlanner && !current.vmOverlay) {
    ownBacks += 1;
    try {
      window.history.back();
    } catch (error) {
      ownBacks -= 1;
    }
  }
}

/**
 * Close the top overlay on Escape and keep Tab and Shift+Tab inside it (everything behind it is inert).
 * @param {KeyboardEvent} event The keydown event.
 * @returns {void}
 */
function overlayKeys(event) {
  /** @type {OpenOverlay | undefined} */
  const top = stack[stack.length - 1];
  if (!top || event.isComposing) return;
  if (event.key === 'Escape') {
    if (event.defaultPrevented) return;
    event.preventDefault();
    closeOverlay(top);
    return;
  }
  if (event.key !== 'Tab') return;
  /** @type {HTMLElement[]} */
  const items = focusTargets(top.layer, true);
  /** @type {Element | null} */
  const active = document.activeElement;
  if (!items.length) {
    event.preventDefault();
    return;
  }
  /** @type {boolean} */
  const inside = Boolean(active && top.layer.contains(active));
  /** @type {number} */
  const toward = event.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
  /** @type {boolean} */
  const more = inside && items.some((node) => node !== active && Boolean(/** @type {Element} */ (active).compareDocumentPosition(node) & toward));
  if (more) return;
  event.preventDefault();
  (event.shiftKey ? items[items.length - 1] : items[0]).focus();
}

/**
 * Leave the venue page on Escape, as its 返回列表 button does, when no dialog is open and the key was pressed on the
 * page itself (not in a text field, not on the map, and not while an input method is choosing characters).
 * @param {KeyboardEvent} event The keydown event.
 * @returns {void}
 */
function viewKeys(event) {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || stack.length) return;
  if (state.tab === 'map' && !state.selectedId && state.planner) {
    /* Esc closes the planner layer only, from anywhere on the page, its text field included */
    event.preventDefault();
    closePlanner();
    return;
  }
  if (state.tab !== 'map' || !state.selectedId) return;
  /** @type {EventTarget | null} */
  const target = event.target;
  /** @type {HTMLElement | null} */
  const view = qs('#view-venue');
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return;
  if (target !== document.body && !(view && target instanceof Node && view.contains(target))) return;
  event.preventDefault();
  hideVenue();
}

/**
 * Tell whether a form field is a checkbox or a radio button, whose state is a checked flag rather than text.
 * @param {HTMLInputElement | HTMLTextAreaElement} field The field.
 * @returns {boolean} True for checkboxes and radio buttons.
 */
function isChoice(field) {
  return field instanceof HTMLInputElement && (field.type === 'checkbox' || field.type === 'radio');
}

/**
 * Describe the open overlays so they can be reopened after the page reloads.
 * @returns {Array<{name: string, params: Record<string, any>, fields: Array<string | boolean>}>} One entry per open overlay, bottom first.
 */
export function overlaySnapshot() {
  return stack.map((entry) => ({
    name: entry.name,
    params: JSON.parse(JSON.stringify(entry.params || {})),
    fields: /** @type {Array<HTMLInputElement | HTMLTextAreaElement>} */ (Array.from(entry.layer.querySelectorAll('input, textarea')))
      .map((field) => (isChoice(field) ? /** @type {HTMLInputElement} */ (field).checked : field.value)),
  }));
}

/**
 * Reopen overlays described by overlaySnapshot() and put back typed text and checked boxes and radio buttons
 * where the fields still line up. Each restored field fires the event a user's edit would fire
 * ("input" for text, "change" for a choice), so the dialog updates what depends on it.
 * @param {Array<{name: string, params: Record<string, any>, fields: Array<string | boolean>}> | undefined} list The saved description.
 * @returns {void}
 */
export function restoreOverlays(list) {
  if (!Array.isArray(list)) return;
  for (const saved of list) {
    if (!saved || !factories.has(saved.name)) continue;
    openOverlay(saved.name, saved.params || {});
    /** @type {OpenOverlay | undefined} */
    const entry = stack[stack.length - 1];
    if (!entry || entry.name !== saved.name || !Array.isArray(saved.fields)) continue;
    /** @type {Array<HTMLInputElement | HTMLTextAreaElement>} */
    const fields = Array.from(entry.layer.querySelectorAll('input, textarea'));
    if (fields.length !== saved.fields.length) continue;
    fields.forEach((field, index) => {
      /** @type {string | boolean} */
      const value = saved.fields[index];
      if (isChoice(field)) {
        /** @type {HTMLInputElement} */
        const box = /** @type {HTMLInputElement} */ (field);
        if (typeof value !== 'boolean' || box.checked === value) return;
        box.checked = value;
        if (value || box.type === 'checkbox') box.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (typeof value === 'string' && field.value !== value) {
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
  }
}

/**
 * Name the current view for the address: the start view, a tab, or the id of the open venue.
 * @returns {string} For example "nearby", "me" or "n4421390498".
 */
function routeName() {
  return state.tab === 'map' ? state.selectedId || START_ROUTE : state.tab;
}

/**
 * Show the view named in the address; an empty address means the start view. A name the app does not know
 * leaves the view as it is. The old name "map" still opens the start view. Any rewrite of the address that
 * follows (an empty or old name becoming "nearby") replaces the history entry, so Back keeps working.
 * Dialogs belong to the view they were opened on: when the address names another view (Back, Forward),
 * they close first, and focus goes to the heading of the new view.
 * @returns {void}
 */
function applyRoute() {
  /** @type {string} */
  const name = window.location.hash.replace(/^#/, '');
  if (name === routeName()) return;
  /** @type {boolean} */
  const start = !name || name === START_ROUTE || name === 'map' || GONE_ROUTES.includes(name);
  if (!start && !TAB_ROUTES.includes(name) && !venueOf(name)) return;
  /** @type {boolean} */
  const hadDialog = stack.length > 0;
  while (stack.length) closeOverlay(stack[stack.length - 1]);
  followingAddress = true;
  try {
    if (start) set({ tab: 'map', selectedId: null });
    else if (TAB_ROUTES.includes(name)) set({ tab: /** @type {'me'} */ (name) });
    else set({ tab: 'map', selectedId: name });
    if (!name || name === 'map' || GONE_ROUTES.includes(name)) writeRoute(true);
  } finally {
    followingAddress = false;
  }
  if (hadDialog) focusView();
}

/**
 * Write the current view into the address so the Back button and copied links follow it.
 * @param {boolean} replace True to replace the current history entry instead of adding one.
 * @returns {void}
 */
function writeRoute(replace) {
  /** @type {string} */
  const name = routeName();
  /** @type {string} */
  const was = window.location.hash.replace(/^#/, '');
  if (was === name) return;
  /** @type {boolean} */
  const adding = !replace && !followingAddress;
  venueOverList = adding && was === START_ROUTE && name === state.selectedId ? name : null;
  try {
    if (!adding) window.history.replaceState(null, '', `#${name}`);
    else window.location.hash = name;
  } catch (error) {
    venueOverList = null;
    /* the address cannot be changed in this frame; the app works without it */
  }
}

/**
 * Draw the navigation dock: the two tabs and, between them, the clear jelly key. With no venue open the key is
 * 忌口卡 and opens the diet card for the waiter (the 'card' overlay of js/ui/profile.js) from any tab, without leaving
 * the page. While a real venue's page is open it becomes 出发 and one tap starts the way there (syncKey(), goVenue()).
 * The card also opens from the venue page (给店员看), the list heading's diet line and 我的.
 * @returns {void}
 */
function initDock() {
  /** @type {HTMLElement | null} */
  const dock = qs('#dock');
  if (!dock) return;
  /**
   * Build the button of one dock tab, with its line and filled icon.
   * @type {(entry: {tab: string, label: string, icon: string}) => string}
   */
  const tabButton = (entry) => html`<button class="dock__tab" type="button" data-tab="${entry.tab}">${raw(icon(entry.icon, { size: 24, cls: 'dock__line' }))}${raw(icon(entry.icon, { size: 24, fill: true, cls: 'dock__fill' }))}<span>${entry.label}</span></button>`;
  mount(dock, html`${tabButton(TABS[0])}
    <button class="dock__mine" id="diet-card-key" type="button" data-mode="card" aria-label="${CARD_KEY_LABEL}"><span class="dock__faces"><span class="dock__face dock__face--card">${raw(icon('chat', { size: 22 }))}<span>${t('dock.ask')}</span></span><span class="dock__face dock__face--go" aria-hidden="true">${raw(icon('walk', { size: 22 }))}<span>${t('dock.go')}</span></span></span></button>
    ${tabButton(TABS[1])}`);
  on(dock, 'click', '.dock__tab', (_event, target) => pickTab(/** @type {'map' | 'me'} */ (target.dataset.tab)));
  on(dock, 'click', '#diet-card-key', (_event, key) => {
    key.focus({ preventScroll: true }); /* a browser that does not focus a clicked button still gets the focus back here */
    if (key.dataset.mode === 'go' && planKey()) document.dispatchEvent(new CustomEvent('vm:plan-go', { detail: { id: state.planGo } }));
    else if (key.dataset.mode === 'go') goVenue();
    else document.dispatchEvent(new CustomEvent('vm:plan-open', { detail: { chips: [] } }));
  });
  syncKey();
}

/**
 * Name the venue the centre key leads to: the real venue whose page is open on the map tab.
 * @returns {import('./store.js').Venue | null} The venue, or null when the key is 忌口卡.
 */
function keyVenue() {
  if (state.tab !== 'map' || !state.selectedId) return null;
  /** @type {import('./store.js').Venue | null} */
  const venue = venueOf(state.selectedId);
  return venue && venue.source !== 'overture' && Number.isFinite(venue.lon) && Number.isFinite(venue.lat) ? venue : null;
}

/**
 * Name the venue of the plan in focus while the planner's plans show on the map tab (js/ui/plan-sheet.js sets
 * state.planGo); the centre key then reads 出发 for that plan.
 * @returns {import('./store.js').Venue | null} The venue, or null.
 */
function planKey() {
  if (state.tab !== 'map' || state.selectedId || !state.planner || !state.planGo) return null;
  return venueOf(state.planGo);
}

/**
 * Make the centre key fit what is on screen: 出发 with a walking figure while a real venue's page is open or a plan
 * is in focus, 忌口卡 otherwise. Both faces are drawn; css/app.css crossfades between them. The spoken name follows.
 * @returns {void}
 */
function syncKey() {
  /** @type {HTMLElement | null} */
  const key = qs('#diet-card-key');
  if (!key) return;
  /** @type {import('./store.js').Venue | null} */
  const planned = planKey();
  /** @type {import('./store.js').Venue | null} */
  const venue = planned || keyVenue();
  /** @type {'go' | 'card'} */
  const mode = venue ? 'go' : 'card';
  key.dataset.mode = mode;
  /** @type {string} */
  const planLetter = planned ? String(document.body.dataset.planFocus || '') : '';
  key.setAttribute('aria-label', planned ? t('planner.dockGo', { key: planLetter, name: planned.name || t('map.unnamed') }) : venue ? t('dock.goLabel', { name: venue.name || t('map.unnamed') }) : CARD_KEY_LABEL);
  /** @type {HTMLElement | null} */
  const card = qs('.dock__face--card', key);
  /** @type {HTMLElement | null} */
  const go = qs('.dock__face--go', key);
  if (card) card.setAttribute('aria-hidden', String(mode !== 'card'));
  if (go) go.setAttribute('aria-hidden', String(mode !== 'go'));
}

/**
 * Start the way to the open venue, as its page's route section does: walking under about 2 km, public transport
 * beyond (js/nav.js routeMode). js/ui/venue.js answers the vm:go event; a folded sheet comes up to half first so the
 * route shows.
 * @returns {void}
 */
function goVenue() {
  if (!keyVenue()) return;
  if (!isDesktop() && state.sheet === 'peek') setSheet('half');
  document.dispatchEvent(new CustomEvent('vm:go', { detail: { id: state.selectedId } }));
}

/**
 * Handle a tap on a dock tab: switch to it, or, on the tab already shown, go back to its start
 * (from a venue to the list, otherwise to the top of the page).
 * @param {'map' | 'me'} tab The tab that was tapped.
 * @returns {void}
 */
function pickTab(tab) {
  if (tab !== state.tab) {
    go(tab);
    return;
  }
  if (tab === 'map' && state.selectedId) {
    hideVenue();
    return;
  }
  /** @type {HTMLElement | null} */
  const body = qs('#panel-body');
  if (body) body.scrollTo({ top: 0, behavior: reducedMotion() ? 'auto' : 'smooth' });
}

/**
 * Make the skip link move focus to the content on screen without changing the address.
 * @returns {void}
 */
function initSkip() {
  /** @type {HTMLElement | null} */
  const link = qs('.skip');
  if (!link) return;
  link.addEventListener('click', (event) => {
    event.preventDefault();
    focusView();
  });
}

/**
 * Find a look by id.
 * @param {string} id A look id.
 * @returns {Look | undefined} The look, or undefined when no look has that id.
 */
function findLook(id) {
  return LOOKS.find((item) => item.id === id);
}

/**
 * Find the look whose extra stylesheet is a given file.
 * @param {string} href The stylesheet's address as written in the page ('' for 清新绿, which has none).
 * @returns {Look | undefined} The look, or undefined for a file no look uses.
 */
function lookOfSheet(href) {
  for (const item of LOOKS) {
    if (item.href === href) return item;
  }
  return undefined;
}

/**
 * Give the browser bar the colour of the look's bar token.
 * @param {Look} look The look on screen.
 * @returns {void}
 */
function paintBar(look) {
  /** @type {HTMLMetaElement | null} */
  let meta = /** @type {HTMLMetaElement | null} */ (document.querySelector('meta[name="theme-color"]'));
  /** @type {string} */
  const colour = window.getComputedStyle(document.documentElement).getPropertyValue(look.bar).trim();
  if (!colour) return;
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.append(meta);
  }
  meta.content = colour;
}

/**
 * Finish a switch of look: recolour the browser bar and tell every screen (the map repaints from the tokens).
 * @param {Look} look The look now on screen.
 * @returns {void}
 */
function lookChanged(look) {
  paintBar(look);
  document.dispatchEvent(new CustomEvent('vm:theme'));
}

/**
 * Remove the extra look stylesheets: every one, or every one but the given one.
 * @param {HTMLElement | null} keep The stylesheet to keep, or null.
 * @returns {void}
 */
function dropLookSheets(keep) {
  for (const link of qsa('link#look-sheet')) {
    if (link !== keep) link.remove();
  }
}

/**
 * Put a look's own stylesheet on the page, right after css/theme.css. When it has loaded and is still wanted,
 * the other look sheets go and the change is announced.
 * @param {Look} look A look with its own stylesheet.
 * @param {() => boolean} wanted Tells, once the sheet has loaded, whether this look is still the one asked for.
 * @param {() => void} failed Called after the sheet could not be loaded (it is removed again first).
 * @returns {void}
 */
function addLookSheet(look, wanted, failed) {
  /** @type {HTMLLinkElement} */
  const sheet = document.createElement('link');
  /** @type {Element | null} */
  const base = document.querySelector('link[href="css/theme.css"]');
  sheet.id = 'look-sheet';
  sheet.rel = 'stylesheet';
  sheet.href = look.href;
  sheet.addEventListener('load', () => {
    if (!sheet.isConnected || !wanted()) return;
    dropLookSheets(sheet);
    lookChanged(look);
  });
  sheet.addEventListener('error', () => {
    sheet.remove();
    failed();
  });
  if (base) base.after(sheet);
  else document.head.append(sheet);
}

/**
 * Make the page wear the look named in the state: add or remove the extra stylesheet, then announce the change.
 * An id that names no look (an old save, a hand-over) becomes the first look. When the stylesheet cannot be loaded,
 * the previous look comes back. A switch made while a stylesheet is still loading wins over it.
 * @returns {void}
 */
function applyLook() {
  /** @type {Look} */
  const look = findLook(state.look) || LOOKS[0];
  if (state.look !== look.id) set({ look: look.id });
  /** @type {HTMLLinkElement | null} */
  const old = /** @type {HTMLLinkElement | null} */ (document.getElementById('look-sheet'));
  /** @type {string} */
  const oldHref = old ? old.getAttribute('href') || '' : '';
  document.documentElement.dataset.look = look.id;
  if (oldHref === look.href) {
    paintBar(look);
    return;
  }
  if (!look.href) {
    dropLookSheets(null);
    lookChanged(look);
    return;
  }
  addLookSheet(look, () => state.look === look.id, () => {
    /** @type {Look} */
    const back = LOOKS.find((item) => item.href === oldHref) || LOOKS[0];
    toast(t('look.failed'));
    set({ look: back.id });
  });
}

/**
 * Wear a saved look before the state is ready (js/main.js calls it while the data loads), so the page does not show
 * the default look first. It changes no state; initShell() later confirms the look or switches to the right one.
 * No saved look, or an id that names no look, means the default look (LOOKS[0]), whose sheet index.html already links.
 * @param {string} id The saved look id, or an empty string.
 * @returns {void}
 */
export function applySavedLook(id) {
  if (started) return;
  /** @type {Look} */
  const look = findLook(id) || LOOKS[0];
  /** @type {HTMLLinkElement | null} */
  const current = /** @type {HTMLLinkElement | null} */ (document.getElementById('look-sheet'));
  /** @type {string} */
  const currentHref = current ? current.getAttribute('href') || '' : '';
  /** @type {Look} */
  const before = lookOfSheet(currentHref) || LOOKS[0];
  document.documentElement.dataset.look = look.id;
  if (currentHref === look.href) return;
  if (!look.href) {
    dropLookSheets(null);
    return;
  }
  addLookSheet(look, () => !started || state.look === look.id, () => {
    if (!started) document.documentElement.dataset.look = before.id;
  });
}

/**
 * Switch the look of the whole page; the choice is remembered.
 * @param {string} id One of the ids in LOOKS.
 * @returns {void}
 */
export function setLook(id) {
  if (!findLook(id)) return;
  set({ look: id });
}

/**
 * Switch the language of the interface (中文, Français or English): the store keeps the choice, and the page reloads
 * at the same address so every screen starts again in the new language, the same way a switch of the data set does.
 * When the device cannot save, the choice rides in the address (?lang=) so the reload cannot lose it.
 * @param {string} code 'zh', 'fr' or 'en'.
 * @returns {void}
 */
export function setLanguage(code) {
  if (!isLang(code) || code === currentLang()) return;
  set({ lang: /** @type {'zh' | 'fr' | 'en'} */ (code) });
}

/**
 * Reload the page in the language the state now names (see setLanguage).
 * @returns {void}
 */
function reloadForLanguage() {
  if (state.lang === currentLang()) return;
  try {
    /** @type {URL} */
    const address = new URL(window.location.href);
    if (!isSaving() || address.searchParams.has('lang')) address.searchParams.set('lang', state.lang);
    window.history.replaceState(null, '', address.href);
    window.location.reload();
  } catch (error) {
    toast(t('lang.reload'));
  }
}

/**
 * Start the shell: look, dock, sheet, skip link, overlays, address and state wiring. Call once after loadData().
 * @returns {void}
 */
export function initShell() {
  started = true;
  /* the words on screen are in the language the page loaded in; the state follows it (an address ?lang= wins) */
  if (state.lang !== currentLang()) set({ lang: currentLang() });
  applyLook();
  initDock();
  initSheetDrag();
  initSkip();
  document.addEventListener('keydown', overlayKeys);
  document.addEventListener('keydown', viewKeys);
  window.addEventListener('click', watchTap, true);
  window.addEventListener('dblclick', watchTap, true);
  subscribe((keys) => {
    if (keys.has('planner') || keys.has('planGo')) {
      syncView();
      syncKey();
    }
    if (keys.has('tab') || keys.has('selectedId')) {
      clearToast();
      syncView();
      writeRoute(false);
      if (keys.has('tab') && state.tab === 'map') setSheet(state.sheet);
      else if (keys.has('selectedId')) restOnVenue();
      syncKey();
    }
    if (keys.has('look')) applyLook();
    if (keys.has('lang')) reloadForLanguage();
  });
  window.addEventListener('hashchange', applyRoute);
  window.addEventListener('popstate', onPopState);
  applyRoute();
  writeRoute(true);
  /**
   * Lay the sheet out again for the new window size.
   * @type {() => void}
   */
  const relayout = () => setSheet(state.sheet);
  window.addEventListener('resize', relayout);
  DESKTOP.addEventListener('change', relayout);
  watchTopbar();
  syncView();
  setSheet(state.sheet);
  startClock();
}
