/**
 * The owner's entry of a real venue's page, its dialog and its link: the form (js/ui/owner-view.js) sent to
 * POST /api/owner-updates for moderation. Nothing an owner sends shows before a moderator approved it.
 */
import { venueOf, apiBase } from '../store.js';
import { registerOverlay, openOverlay, toast } from '../shell.js';
import { mount, on, qs } from '../dom.js';
import { t } from '../i18n.js';
import { ownerFormMarkup, readOwnerForm, field } from './owner-view.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {import('./owner-view.js').FormRead} FormRead
 */

/**
 * Send the owner's form, or say what is missing.
 * @param {HTMLElement} card The dialog card.
 * @param {Venue} venue The venue.
 * @param {() => void} close Closes the dialog.
 * @returns {Promise<void>} Resolves once done.
 */
async function sendOwnerForm(card, venue, close) {
  /** @type {HTMLElement | null} */
  const form = qs('[data-owner-form]', card);
  /** @type {HTMLElement | null} */
  const error = qs('[data-part="owner-error"]', card);
  /** @type {HTMLButtonElement | null} */
  const button = /** @type {HTMLButtonElement | null} */ (qs('[data-owner="send"]', card));
  /** @type {string | null} */
  const base = apiBase();
  if (!form || !error || !button || base === null) return;
  /** @type {FormRead} */
  const read = readOwnerForm(form, venue);
  if (!read.ok) {
    error.textContent = read.error;
    error.hidden = false;
    field(form, read.field)?.focus();
    return;
  }
  button.disabled = true;
  try {
    /** @type {Response} */
    const response = await fetch(`${base}/api/owner-updates`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(read.body) });
    if (!response.ok) {
      /** @type {unknown} */
      const answer = await response.json().catch(() => null);
      /** @type {string} */
      const code = answer && typeof answer === 'object' && 'error' in answer ? String(/** @type {{error: unknown}} */ (answer).error) : String(response.status);
      error.textContent = t('owner.error.server', { code });
      error.hidden = false;
      return;
    }
    close();
    toast(t('owner.thanks'));
  } catch (failure) {
    error.textContent = t('owner.error.server', { code: 'offline' });
    error.hidden = false;
  } finally {
    button.disabled = false;
  }
}

/**
 * Register the owner's form and follow the link of the venue pages.
 * @returns {void}
 */
export function init() {
  registerOverlay('owner', (card, params, close) => {
    /** @type {Venue | null} */
    const venue = venueOf(String((params && params.venueId) || ''));
    if (!venue || venue.source !== 'osm') {
      close();
      return { label: t('owner.title'), variant: 'sheet' };
    }
    card.classList.add('trust-card');
    mount(card, ownerFormMarkup(venue));
    on(card, 'change', '[name^="off-"]', (_event, box) => {
      /** @type {HTMLInputElement | null} */
      const times = field(card, `day-${(/** @type {HTMLInputElement} */ (box)).name.slice(4)}`);
      if (times) times.disabled = (/** @type {HTMLInputElement} */ (box)).checked;
    });
    on(card, 'change', '[data-owner-form] input', () => {
      /** @type {HTMLElement | null} */
      const error = qs('[data-part="owner-error"]', card);
      if (error) error.hidden = true;
    });
    on(card, 'click', '[data-owner="send"]', () => {
      sendOwnerForm(card, venue, close);
    });
    return { label: t('owner.title'), variant: 'sheet' };
  });
  on(document.body, 'click', '[data-owner="open"]', (_event, control) => {
    /** @type {HTMLElement | null} */
    const page = /** @type {HTMLElement | null} */ (control.closest('.venue-page--real'));
    if (page && page.dataset.id) openOverlay('owner', { venueId: page.dataset.id });
  });
}
