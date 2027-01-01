/**
 * The venue page: the real venue's page (js/ui/venue-real.js) or the page of a new place still to be confirmed
 * (js/ui/fresh.js), with its actions (保存, 分享, 电话, 给店员看), the photo strip of a real venue (js/ui/photos.js:
 * the street photo from Panoramax and dish photos), the 3D view of its building (js/ui/storefront.js) and the way there (js/ui/venue-nav.js), which the dock's centre key 出发 opens.
 * The app has no ratings, sample reviews or booking flow: a page only shows what the venue's own listing says.
 */
import { state, subscribe, venueOf, distanceOf } from '../store.js';
import { saveVenue, venueSaveState } from './places.js';
import { routeMode } from '../nav.js';
import { registerScreen, openOverlay, hideVenue, toast, setSheet, isDesktop } from '../shell.js';
import { html, raw, mount, qs, on, reducedMotion } from '../dom.js';
import { icon } from '../icons.js';
import { realPageMarkup, drawRealFit, drawRealOpen, realShareText, realAddress } from './venue-real.js';
import { startNav, stopNav, pauseNav } from './venue-nav.js';
import { newPlacePageMarkup, newPlaceShareText } from './fresh.js';
import { showStorefront, hideStorefront, init as initStorefront } from './storefront.js';
import { showPhotos, hidePhotos, attachPhotos, init as initPhotos } from './photos.js';
import { t } from '../i18n.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 */

/**
 * A phone window under about 700 px tall, where a half-open sheet shows little more than the head above the dock:
 * there the action row moves up, straight under the head, before the closure note (placeActions()). The conditions are the
 * phone layout of SPEC.md ("Layouts") with a height of at most 700 px.
 * @type {MediaQueryList}
 */
const SHORT_PHONE = window.matchMedia('(max-width: 599.98px) and (max-height: 700px), (max-width: 810.98px) and (min-height: 560px) and (max-height: 700px)');

/** @type {HTMLElement | null} */
let root = null;

/** @type {boolean} */
let active = false;

/** @type {boolean} */
let stale = false;

/** @type {string | null} */
let drawnId = null;

/** @type {import('../store.js').Profile | null} */
let drawnProfile = null;

/**
 * Play the one-shot pop of an element that was just chosen or whose number just changed.
 * @param {Element | null} node The element to pop; nothing happens without one.
 * @returns {void}
 */
function pop(node) {
  if (!node || reducedMotion()) return;
  node.removeAttribute('data-pop');
  node.getBoundingClientRect();
  node.setAttribute('data-pop', '');
}


/**
 * Write the short text that "分享" copies. It never contains the address of the page.
 * @param {Venue} venue The venue to describe.
 * @returns {string} Name, address and its listing for a real venue; name, address and 待确认的新店 for a new place.
 */
function shareText(venue) {
  return venue.source === 'overture' ? newPlaceShareText(venue) : realShareText(venue);
}

/**
 * Draw the parts of the page that depend on the dietary profile (the diet fit of js/ui/venue-real.js) and the pill of
 * the sticky top row.
 * @param {Venue} venue The venue on the page.
 * @returns {void}
 */
function drawMine(venue) {
  if (!root) return;
  drawnProfile = state.profile;
  drawRealFit(root, venue);
}

/**
 * Build the page shown when the selected venue does not exist.
 * @returns {string} A back button and a short explanation.
 */
function missingMarkup() {
  return html`
    <article class="venue-page">
      <div class="venue-top"><button class="venue-top__back" type="button" data-act="back">${raw(icon('back', { size: 18 }))}${t('venue.back')}</button></div>
      <div class="empty">
        <h1 class="title-m" tabindex="-1">${t('venue.missing')}</h1>
        <p>${t('venue.missing.osm')}</p>
      </div>
    </article>`;
}

/**
 * Show whether the venue is saved, and in which list, on its 保存 button; the heart pops once when it was just saved.
 * @returns {void}
 */
function syncSaved() {
  /** @type {HTMLElement | null} */
  const button = root ? qs('[data-act="save"]', root) : null;
  /** @type {HTMLElement | null} */
  const label = button ? qs('[data-part="save-label"]', button) : null;
  if (!button || !drawnId) return;
  /** @type {{saved: boolean, label: string}} */
  const saved = venueSaveState(drawnId);
  if (saved.saved && button.getAttribute('aria-pressed') === 'false' && button.dataset.drawn === drawnId) pop(qs('.venue-act__icon', button));
  button.dataset.drawn = drawnId;
  button.setAttribute('aria-pressed', String(saved.saved));
  button.setAttribute('aria-label', saved.label);
  button.title = saved.label;
  if (label) label.textContent = saved.saved ? t('venue.saved') : t('venue.save');
}

/**
 * Draw the page for the selected venue.
 * @returns {void}
 */
function render() {
  if (!root) return;
  /** @type {Venue | null} */
  const venue = venueOf(state.selectedId);
  drawnId = state.selectedId;
  drawnProfile = state.profile;
  stale = false;
  hideStorefront();
  hidePhotos();
  if (!venue) {
    stopNav();
    mount(root, missingMarkup());
    return;
  }
  mount(root, venue.source === 'overture' ? newPlacePageMarkup(venue) : realPageMarkup(venue));
  placeActions();
  startNav(root, venue);
  drawMine(venue);
  syncSaved();
  if (venue.source === 'osm') {
    void showPhotos(root, venue);
    void showStorefront(root, venue);
  }
}

/**
 * Put the action row where the window wants it: on a short phone straight after the head (name, diet line, menu chip,
 * open line), before the closure note, so 给店员看 comes right after them; elsewhere at its
 * place after the closure note (the hidden actions-at mark), as the page draws it. The row is moved, not drawn again,
 * so the DOM order (and the keyboard order) always matches what is seen; focus inside the row stays where it was.
 * @returns {void}
 */
function placeActions() {
  if (!root) return;
  /** @type {HTMLElement | null} */
  const row = qs('.venue-actions', root);
  /** @type {HTMLElement | null} */
  const anchor = SHORT_PHONE.matches ? qs('.venue-head', root) : qs('[data-part="actions-at"]', root);
  if (!row || !anchor || anchor.nextElementSibling === row) return;
  /** @type {Element | null} */
  const focused = document.activeElement;
  anchor.after(row);
  if (focused instanceof HTMLElement && row.contains(focused) && document.activeElement !== focused) focused.focus({ preventScroll: true });
}

/**
 * Follow the window into or out of the short-phone size: move the action row.
 * @returns {void}
 */
function onShortPhone() {
  placeActions();
}

/**
 * Copy the share text of a venue. Must be called from a click handler; a refusal shows the text for manual copying.
 * @param {Venue} venue The venue to share.
 * @returns {void}
 */
function share(venue) {
  /** @type {string} */
  const text = shareText(venue);
  /** @type {HTMLElement | null} */
  const panel = root ? qs('[data-part="share"]', root) : null;
  /** @type {HTMLTextAreaElement | null} */
  const field = panel ? /** @type {HTMLTextAreaElement | null} */ (qs('textarea', panel)) : null;
  /**
   * Say that the name and address were copied, and hide the manual copy field.
   * @type {() => void}
   */
  const copied = () => {
    if (panel) panel.hidden = true;
    toast(t('share.copied'));
  };
  /**
   * Show the text in a field to copy by hand when the browser refuses the clipboard.
   * @type {() => void}
   */
  const refused = () => {
    toast(t('share.refused'));
    if (!panel || !field) return;
    panel.hidden = false;
    field.value = text;
    scrollPanelTo(panel, 12);
    field.focus({ preventScroll: true });
    field.select();
  };
  try {
    if (!navigator.clipboard || !navigator.clipboard.writeText) refused();
    else navigator.clipboard.writeText(text).then(copied, refused);
  } catch (error) {
    refused();
  }
}

/**
 * Copy the address of a venue, from a click; a refusal says so in a toast.
 * @param {Venue} venue The venue.
 * @returns {void}
 */
function copyAddress(venue) {
  /** @type {string} */
  const text = venue.source === 'overture' ? '' : realAddress(venue);
  if (!text) return;
  try {
    if (!navigator.clipboard || !navigator.clipboard.writeText) toast(t('share.refused'));
    else navigator.clipboard.writeText(text).then(() => toast(t('venue.copied')), () => toast(t('share.refused')));
  } catch (error) {
    toast(t('share.refused'));
  }
}

/**
 * Scroll the panel so that a part of the page sits just under the row with the back button.
 * Only the panel moves: the scroll position is set on the panel itself, never through scrollIntoView.
 * @param {Element} node The part of the page to bring up.
 * @param {number} gap Space to leave between the top row and the part, in pixels.
 * @param {boolean} [instant] Jump instead of scrolling smoothly.
 * @returns {void}
 */
function scrollPanelTo(node, gap, instant = false) {
  /** @type {Element | null} */
  const body = root ? root.closest('#panel-body') : null;
  /** @type {HTMLElement | null} */
  const bar = root ? qs('.venue-top', root) : null;
  if (!body) return;
  /** @type {number} */
  const top = body.scrollTop + node.getBoundingClientRect().top - body.getBoundingClientRect().top - (bar ? bar.offsetHeight : 0) - gap;
  body.scrollTo({ top: Math.max(0, top), behavior: instant || reducedMotion() ? 'auto' : 'smooth' });
}

/**
 * Scroll the panel just enough that a part of the page sits between the sticky back row and the dock
 * (on desktop, the bottom edge of the panel). Only the panel moves, never the page around it.
 * @param {Element} node The part of the page to keep in view.
 * @returns {void}
 */
function keepInView(node) {
  /** @type {Element | null} */
  const body = root ? root.closest('#panel-body') : null;
  /** @type {HTMLElement | null} */
  const bar = root ? qs('.venue-top', root) : null;
  /** @type {HTMLElement | null} */
  const dock = qs('#dock');
  if (!(body instanceof HTMLElement)) return;
  /** @type {DOMRect} */
  const box = node.getBoundingClientRect();
  /** @type {DOMRect} */
  const frame = body.getBoundingClientRect();
  /** @type {number} */
  const top = frame.top + (bar ? bar.offsetHeight : 0) + 12;
  /** @type {number} */
  const dockTop = dock ? dock.getBoundingClientRect().top : Infinity;
  /** @type {number} */
  const bottom = Math.min(frame.bottom, dockTop) - 16;
  /** @type {number} */
  let delta = box.bottom > bottom ? box.bottom - bottom : 0;
  if (box.top - delta < top) delta = box.top - top;
  if (Math.abs(delta) >= 1) body.scrollBy({ top: delta, behavior: reducedMotion() ? 'auto' : 'smooth' });
}

/**
 * Put keyboard focus on an element of the page after its surroundings were redrawn, and keep it in view.
 * @param {string} selector Selector of the element to focus, inside the page.
 * @returns {void}
 */
function refocus(selector) {
  /** @type {HTMLElement | null} */
  const node = root ? qs(selector, root) : null;
  if (!node) return;
  node.focus({ preventScroll: true });
  keepInView(node);
}

/**
 * Run the action of a button on the venue page.
 * @param {string} act The action name from the button's data-act attribute.
 * @param {HTMLElement} button The button that was pressed.
 * @returns {void}
 */
function runAction(act, button) {
  if (act === 'back') {
    hideVenue();
    return;
  }
  /** @type {Venue | null} */
  const venue = venueOf(drawnId);
  if (!venue) return;
  if (act === 'profile') openOverlay('profile');
  else if (act === 'card') {
    button.focus({ preventScroll: true }); /* a browser that does not focus a clicked button still gets the focus back here */
    openOverlay('card');
  } else if (act === 'copy-address') copyAddress(venue);
  else if (act === 'share') share(venue);
  else if (act === 'save') {
    button.focus({ preventScroll: true });
    saveVenue(venue.id);
  } else if (act === 'share-close') {
    /** @type {HTMLElement | null} */
    const panel = root ? qs('[data-part="share"]', root) : null;
    if (panel) panel.hidden = true;
    refocus('[data-act="share"]');
  }
}

/**
 * Show the way to the venue: open 怎么去 on walking under about 2 km, on public transport beyond (routeMode), and
 * bring it up. The dock's centre key 出发 asks for this (event vm:go from js/shell.js).
 * @param {Venue} venue The venue on the page.
 * @returns {void}
 */
function startRoute(venue) {
  /** @type {HTMLElement | null} */
  const box = root ? qs('[data-part="nav-box"]', root) : null;
  if (!box) return;
  box.hidden = false;
  /** @type {HTMLElement | null} */
  const tab = root ? qs(`[data-nav="tab"][data-tab="${routeMode(distanceOf(venue).meters)}"]`, root) : null;
  if (tab && tab.getAttribute('aria-pressed') !== 'true') tab.click();
  bringUp('#nav-title');
}

/**
 * Answer the dock's 出发: start the way to the venue whose page is open.
 * @param {Event} event The vm:go event, with the venue id in its detail.
 * @returns {void}
 */
function onGo(event) {
  /** @type {unknown} */
  const id = event instanceof CustomEvent && event.detail ? event.detail.id : null;
  if (!active || !root || id !== drawnId) return;
  /** @type {Venue | null} */
  const venue = venueOf(drawnId);
  if (!venue) return;
  /* 出发 lifts the sheet all the way up by itself, so the whole way (summary, steps, line badges) shows without a
     drag; the route stays drawn on the map, which one flick down brings back */
  if (!isDesktop()) setSheet('full');
  startRoute(venue);
  followRoute(venue.id);
}

/**
 * Keep the route heading up under the back row while the way is still being worked out: the sheet rises, then the
 * journey summary and the 3D card arrive and the page grows, which cuts a single scroll short. Each growth in the
 * first 3 seconds brings the heading up again, until the person touches or scrolls the panel.
 * @param {string} id The venue's id.
 * @returns {void}
 */
function followRoute(id) {
  /** @type {Element | null} */
  const body = root ? root.closest('#panel-body') : null;
  if (!root || !body || typeof ResizeObserver !== 'function') return;
  /** @type {boolean} */
  let done = false;
  /** @type {() => void} */
  const stop = () => {
    if (done) return;
    done = true;
    watch.disconnect();
    body.removeEventListener('pointerdown', stop);
    body.removeEventListener('wheel', stop);
    body.removeEventListener('touchstart', stop);
  };
  /** @type {ResizeObserver} */
  const watch = new ResizeObserver(() => {
    if (!active || drawnId !== id) { stop(); return; }
    bringUp('#nav-title', true);
  });
  watch.observe(root);
  body.addEventListener('pointerdown', stop, { passive: true });
  body.addEventListener('wheel', stop, { passive: true });
  body.addEventListener('touchstart', stop, { passive: true });
  window.setTimeout(stop, 3000);
}

/**
 * Bring a heading of the page up under the back row and give it the keyboard focus.
 * @param {string} selector Selector of the heading, inside the page.
 * @param {boolean} [instant] Jump without the smooth scroll (used after the sheet rose, when a smooth scroll is cut
 *   short by the page still settling).
 * @returns {void}
 */
function bringUp(selector, instant = false) {
  /** @type {HTMLElement | null} */
  const heading = root ? qs(selector, root) : null;
  if (!heading) return;
  if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
  scrollPanelTo(heading, 8, instant);
  heading.focus({ preventScroll: true });
}

/**
 * Build the venue view once: remember the root and attach its listeners.
 * @param {HTMLElement} node The root element of the venue view.
 * @returns {void}
 */
function mountVenue(node) {
  root = node;
  node.classList.add('venue-view');
  on(node, 'click', '[data-act]', (_event, button) => runAction(button.dataset.act || '', button));
  attachPhotos(node);
}

/**
 * Show the venue view: draw the selected venue when needed and move focus to its heading.
 * @returns {void}
 */
function show() {
  active = true;
  if (stale || drawnId !== state.selectedId || drawnProfile !== state.profile) render();
  else {
    /** @type {Venue | null} */
    const venue = venueOf(drawnId);
    if (root && venue && venue.source === 'osm') {
      void showPhotos(root, venue);
      void showStorefront(root, venue);
    }
  }
  /** @type {HTMLElement | null} */
  const title = root ? qs('h1', root) : null;
  if (title && document.documentElement.dataset.ready === 'true') title.focus({ preventScroll: true });
}

/**
 * Note that the venue view is hidden.
 * @returns {void}
 */
function hide() {
  active = false;
  pauseNav();
  hideStorefront();
}

/**
 * React to state changes: the profile redraws the diet fit, the saved list the save button.
 * @param {Set<string>} keys Names of the changed state keys.
 * @returns {void}
 */
function onState(keys) {
  if (!active) {
    if (['profile', 'mine', 'walkNet', 'here'].some((key) => keys.has(key))) stale = true;
    return;
  }
  /** @type {Venue | null} */
  const venue = venueOf(drawnId);
  if (!venue || drawnId !== state.selectedId) return;
  if (keys.has('profile') || keys.has('mine')) drawMine(venue);
  /* a position read after the page was drawn (a deep link) changes the walk of the open line */
  if (keys.has('here') && root) drawRealOpen(root, venue);
  if (keys.has('places')) syncSaved();
}

/**
 * Follow the Paris clock on a venue's page: its open state is drawn again for the new minute.
 * @returns {void}
 */
function onMinute() {
  /** @type {Venue | null} */
  const venue = venueOf(drawnId);
  if (!root || !active || !venue || drawnId !== state.selectedId) return;
  drawRealOpen(root, venue);
}

/**
 * Register the venue screen.
 * @returns {void}
 */
export function init() {
  subscribe(onState);
  document.addEventListener('vm:minute', onMinute);
  document.addEventListener('vm:go', onGo);
  registerScreen('venue', { mount: mountVenue, show, hide });
  initStorefront();
  initPhotos();
  SHORT_PHONE.addEventListener('change', onShortPhone);
}
