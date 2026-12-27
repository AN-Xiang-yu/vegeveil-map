/**
 * The venue page: the real venue's page (js/ui/venue-real.js) or the page of a new place still to be confirmed
 * (js/ui/fresh.js), with its actions (保存, 分享, 给店员看, 怎么去) and the way there (js/ui/venue-nav.js).
 * The app has no ratings, sample reviews or booking flow: a page only shows what the venue's own listing says.
 */
import { state, subscribe, toggleIn, venueOf } from '../store.js';
import { registerScreen, openOverlay, hideVenue, toast } from '../shell.js';
import { html, raw, mount, qs, on, reducedMotion } from '../dom.js';
import { icon } from '../icons.js';
import { realPageMarkup, drawRealFit, drawRealOpen, realShareText } from './venue-real.js';
import { startNav, stopNav, pauseNav } from './venue-nav.js';
import { newPlacePageMarkup, newPlaceShareText } from './fresh.js';
import { t } from '../i18n.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 */

/**
 * A phone window under about 700 px tall, where a half-open sheet shows little more than the name and the meta line
 * above the dock: there the action row moves up, straight under that line (placeActions()). The conditions are the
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

/** True while the page on screen was drawn as a spotlight (wantsSpotlight()). @type {boolean} */
let spotlit = false;

/** @type {string | null} */
let drawnId = null;

/** @type {import('../store.js').Profile | null} */
let drawnProfile = null;

/** True while the evidence strip of a spotlight look is seen (watchProof()). @type {boolean} */
let proofInView = true;

/** @type {IntersectionObserver | null} */
let proofWatch = null;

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
  syncPill();
}

/**
 * Show or hide the pill of the sticky top row (the diet level). A spotlight look shows it only while the evidence
 * strip is scrolled out of view; the plain looks always show it.
 * @returns {void}
 */
function syncPill() {
  /** @type {HTMLElement | null} */
  const pill = root ? qs('[data-part="fit"]', root) : null;
  if (!pill || !venueOf(drawnId)) return;
  pill.hidden = spotlit && proofInView;
}

/**
 * Watch the evidence strip of a spotlight look, so the top row can show the match pill once the strip scrolls away
 * or lies mostly under the dock (on a short phone the action row comes first and pushes the strip down there). The
 * strip counts as seen while at least half of it shows between the sticky top row and the dock. Replaces the watcher
 * of the page drawn before.
 * @returns {void}
 */
function watchProof() {
  if (proofWatch) proofWatch.disconnect();
  proofWatch = null;
  proofInView = true;
  /** @type {HTMLElement | null} */
  const strip = root ? qs('.venue-proof', root) : null;
  /** @type {Element | null} */
  const body = root ? root.closest('#panel-body') : null;
  if (!strip || typeof IntersectionObserver !== 'function') return;
  proofWatch = new IntersectionObserver((entries) => {
    /** @type {IntersectionObserverEntry | undefined} */
    const last = entries[entries.length - 1];
    if (!last) return;
    proofInView = last.isIntersecting && last.intersectionRatio >= 0.5;
    syncPill();
  }, { root: body, rootMargin: `-44px 0px -${dockCover(body)}px 0px`, threshold: [0, 0.5] });
  proofWatch.observe(strip);
}

/**
 * Measure how far the floating dock of the phone layout covers the foot of the panel body.
 * @param {Element | null} body The panel body (#panel-body).
 * @returns {number} The covered height in whole pixels; 0 when the dock sits beside or below the body.
 */
function dockCover(body) {
  /** @type {HTMLElement | null} */
  const dock = document.getElementById('dock');
  if (!body || !dock || dock.hidden) return 0;
  /** @type {DOMRect} */
  const box = body.getBoundingClientRect();
  /** @type {DOMRect} */
  const bar = dock.getBoundingClientRect();
  if (bar.right <= box.left || bar.left >= box.right || bar.top >= box.bottom || bar.bottom <= box.top) return 0;
  return Math.max(0, Math.ceil(box.bottom - bar.top));
}

/**
 * Tell whether the active look draws the venue page as a spotlight (its --venue-spotlight token is 1, as in 果冻跳跳):
 * the evidence that decides (how many dishes fit, the rating, the walk) leads in large type under the name.
 * @returns {boolean} True for a spotlight look.
 */
function wantsSpotlight() {
  return getComputedStyle(document.documentElement).getPropertyValue('--venue-spotlight').trim() === '1';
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
 * Show whether the venue is saved, on its button.
 * @returns {void}
 */
function syncSaved() {
  /** @type {HTMLElement | null} */
  const button = root ? qs('[data-act="save"]', root) : null;
  /** @type {HTMLElement | null} */
  const label = button ? qs('[data-part="save-label"]', button) : null;
  if (!button || !drawnId) return;
  /** @type {boolean} */
  const saved = state.saved.includes(drawnId);
  button.setAttribute('aria-pressed', String(saved));
  if (label) label.textContent = saved ? t('venue.saved') : t('venue.save');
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
  if (!venue) {
    stopNav();
    if (proofWatch) proofWatch.disconnect();
    proofWatch = null;
    mount(root, missingMarkup());
    return;
  }
  spotlit = wantsSpotlight();
  mount(root, venue.source === 'overture' ? newPlacePageMarkup(venue) : realPageMarkup(venue, spotlit));
  placeActions();
  startNav(root, venue);
  watchProof();
  drawMine(venue);
  syncSaved();
}

/**
 * Put the action row where the window wants it: on a short phone straight after the name and meta line, inside the
 * head and before the evidence or the facts, so 给店员看 shows above the dock on a half-open sheet; elsewhere at its
 * place after the closure note (the hidden actions-at mark), as the page draws it. The row is moved, not drawn again,
 * so the DOM order (and the keyboard order) always matches what is seen; focus inside the row stays where it was.
 * @returns {void}
 */
function placeActions() {
  if (!root) return;
  /** @type {HTMLElement | null} */
  const row = qs('.venue-actions', root);
  /** @type {HTMLElement | null} */
  const anchor = SHORT_PHONE.matches ? qs('.venue-head__line', root) : qs('[data-part="actions-at"]', root);
  if (!row || !anchor || anchor.nextElementSibling === row) return;
  /** @type {Element | null} */
  const focused = document.activeElement;
  anchor.after(row);
  if (focused instanceof HTMLElement && row.contains(focused) && document.activeElement !== focused) focused.focus({ preventScroll: true });
}

/**
 * Follow the window into or out of the short-phone size: move the action row and watch the evidence strip again,
 * since the dock's cover of the panel changes with the window.
 * @returns {void}
 */
function onShortPhone() {
  placeActions();
  watchProof();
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
 * Scroll the panel so that a part of the page sits just under the row with the back button.
 * Only the panel moves: the scroll position is set on the panel itself, never through scrollIntoView.
 * @param {Element} node The part of the page to bring up.
 * @param {number} gap Space to leave between the top row and the part, in pixels.
 * @returns {void}
 */
function scrollPanelTo(node, gap) {
  /** @type {Element | null} */
  const body = root ? root.closest('#panel-body') : null;
  /** @type {HTMLElement | null} */
  const bar = root ? qs('.venue-top', root) : null;
  if (!body) return;
  /** @type {number} */
  const top = body.scrollTop + node.getBoundingClientRect().top - body.getBoundingClientRect().top - (bar ? bar.offsetHeight : 0) - gap;
  body.scrollTo({ top: Math.max(0, top), behavior: reducedMotion() ? 'auto' : 'smooth' });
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
  } else if (act === 'go') {
    /* the 步行 tile opens 怎么去 on its walking tab and brings its heading up */
    /** @type {HTMLElement | null} */
    const walkTab = root ? qs('[data-nav="tab"][data-tab="walk"]', root) : null;
    if (walkTab && walkTab.getAttribute('aria-pressed') !== 'true') walkTab.click();
    bringUp('#nav-title');
  } else if (act === 'menu') bringUp('#venue-mine-title');
  else if (act === 'reviews') bringUp('#venue-reviews-title');
  else if (act === 'share') share(venue);
  else if (act === 'save') {
    /** @type {boolean} */
    const saved = toggleIn('saved', venue.id);
    if (saved) pop(qs('.venue-act__icon', button));
    toast(saved ? t('venue.saved') : t('me.unsaved'));
  } else if (act === 'share-close') {
    /** @type {HTMLElement | null} */
    const panel = root ? qs('[data-part="share"]', root) : null;
    if (panel) panel.hidden = true;
    refocus('[data-act="share"]');
  }
}

/**
 * Bring a heading of the page up under the back row and give it the keyboard focus.
 * @param {string} selector Selector of the heading, inside the page.
 * @returns {void}
 */
function bringUp(selector) {
  /** @type {HTMLElement | null} */
  const heading = root ? qs(selector, root) : null;
  if (!heading) return;
  if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
  scrollPanelTo(heading, 8);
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
}

/**
 * Show the venue view: draw the selected venue when needed and move focus to its heading.
 * @returns {void}
 */
function show() {
  active = true;
  if (stale || drawnId !== state.selectedId || drawnProfile !== state.profile) render();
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
}

/**
 * React to state changes: the profile redraws the diet fit, the saved list the save button.
 * @param {Set<string>} keys Names of the changed state keys.
 * @returns {void}
 */
function onState(keys) {
  if (!active) {
    if (['profile', 'mine', 'saved', 'walkNet', 'here'].some((key) => keys.has(key))) stale = true;
    return;
  }
  /** @type {Venue | null} */
  const venue = venueOf(drawnId);
  if (!venue || drawnId !== state.selectedId) return;
  if (keys.has('profile') || keys.has('mine')) drawMine(venue);
  if (keys.has('saved')) syncSaved();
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
 * After a change of look, draw the page again when the new look draws the head differently (spotlight or plain):
 * at once when the page is on screen, else the next time it is shown.
 * @returns {void}
 */
function onTheme() {
  if (!root || !drawnId || wantsSpotlight() === spotlit) return;
  if (!active) {
    stale = true;
    return;
  }
  /** @type {boolean} */
  const hadFocus = root.contains(document.activeElement);
  render();
  /** @type {HTMLElement | null} */
  const title = qs('h1', root);
  if (hadFocus && title) title.focus({ preventScroll: true });
}

/**
 * Register the venue screen.
 * @returns {void}
 */
export function init() {
  subscribe(onState);
  document.addEventListener('vm:theme', onTheme);
  document.addEventListener('vm:minute', onMinute);
  registerScreen('venue', { mount: mountVenue, show, hide });
  SHORT_PHONE.addEventListener('change', onShortPhone);
}
