/**
 * The one-tap reports of a real venue's page: the taps on the row of chips and in the sheet behind 更多, sent with
 * js/reports.js, and the summaries of the server loaded at the start and again when a venue's page opens. The
 * markup is in js/ui/report-view.js.
 */
import { state, subscribe, venueOf } from '../store.js';
import { registerOverlay, openOverlay, toast } from '../shell.js';
import { mount, on, qs } from '../dom.js';
import { t } from '../i18n.js';
import { sendReport, fetchSummary, loadSummaries } from '../reports.js';
import { reportsMarkup, moreMarkup, mineOf, connected } from './report-view.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {import('../reports.js').ReportKind} ReportKind
 */

/**
 * The venues with a report being sent, so a second tap waits.
 * @type {Set<string>}
 */
const sending = new Set();

/**
 * Draw the report block of the venue page again, when the page shows this venue.
 * @param {string} venueId The venue.
 * @returns {void}
 */
function redraw(venueId) {
  /** @type {HTMLElement | null} */
  const page = qs('#view-venue .venue-page--real');
  if (!page || page.dataset.id !== venueId) return;
  /** @type {HTMLElement | null} */
  const box = qs('[data-part="trust-check"]', page);
  /** @type {Venue | null} */
  const venue = venueOf(venueId);
  if (box && venue) mount(box, reportsMarkup(venue));
}

/**
 * Send one report, then say what happened and draw the page again.
 * @param {Venue} venue The venue.
 * @param {ReportKind} kind The kind.
 * @param {string} note The words of "hours wrong".
 * @returns {Promise<void>} Resolves once done.
 */
async function report(venue, kind, note) {
  if (sending.has(venue.id)) return;
  if (mineOf(venue.id)[kind] && kind !== 'hours_wrong') {
    toast(t('report.toast.again'));
    return;
  }
  sending.add(venue.id);
  try {
    /** @type {import('../reports.js').SendResult} */
    const result = await sendReport(venue.id, kind, note);
    if (result.ok) toast(t('report.toast.sent'));
    else if (result.status === -1) toast(t('report.toast.local'));
    else if (result.status === 0) toast(t('report.toast.offline'));
    else if (result.status === 429) toast(t('report.toast.limited'));
    else toast(t('report.toast.refused'));
  } finally {
    sending.delete(venue.id);
  }
  redraw(venue.id);
}

/**
 * Find the venue a report control belongs to: the page it is on, or the sheet it is in.
 * @param {HTMLElement} control The control.
 * @returns {Venue | null} The real venue, or null.
 */
function venueOfControl(control) {
  /** @type {HTMLElement | null} */
  const holder = /** @type {HTMLElement | null} */ (control.closest('.venue-page--real, [data-report-venue]'));
  /** @type {string} */
  const id = holder ? holder.dataset.id || holder.dataset.reportVenue || '' : '';
  /** @type {Venue | null} */
  const venue = venueOf(id);
  return venue && venue.source === 'osm' ? venue : null;
}

/**
 * Handle a tap on a report control (data-report) on the page or in the sheet.
 * @param {Event} _event The click (not used).
 * @param {HTMLElement} control The control.
 * @returns {void}
 */
function onReport(_event, control) {
  /** @type {Venue | null} */
  const venue = venueOfControl(control);
  if (!venue) return;
  /** @type {string} */
  const act = control.dataset.report || '';
  if (act === 'more') {
    openOverlay('report-more', { venueId: venue.id });
    return;
  }
  if (act === 'feedback') {
    /** @type {HTMLElement | null} */
    const close = /** @type {HTMLElement | null} */ (control.closest('[data-report-venue]'));
    if (close) qs('[data-overlay-close]', close)?.click();
    openOverlay('feedback', { venueId: venue.id });
    return;
  }
  if (['closed_today', 'closed_forever', 'phone_wrong', 'veg_yes', 'veg_no'].includes(act)) {
    report(venue, /** @type {ReportKind} */ (act), '').then(() => {
      /** @type {HTMLElement | null} */
      const sheet = /** @type {HTMLElement | null} */ (control.closest('[data-report-venue]'));
      if (sheet) qs('[data-overlay-close]', sheet)?.click();
    });
  }
}

/**
 * Register the sheet, follow the taps, load the server's summaries and ask again for a venue's when its page opens.
 * @returns {void}
 */
export function init() {
  registerOverlay('report-more', (card, params, close) => {
    /** @type {Venue | null} */
    const venue = venueOf(String((params && params.venueId) || ''));
    if (!venue) {
      close();
      return { label: t('report.moreTitle'), variant: 'sheet' };
    }
    card.classList.add('trust-card');
    card.dataset.reportVenue = venue.id;
    mount(card, moreMarkup(venue));
    on(card, 'submit', '[data-report-form="hours"]', (event) => {
      event.preventDefault();
      /** @type {HTMLInputElement | null} */
      const input = /** @type {HTMLInputElement | null} */ (qs('#report-hours-note', card));
      report(venue, 'hours_wrong', input ? input.value : '').then(close);
    });
    return { label: t('report.moreTitle'), variant: 'sheet' };
  });
  on(document.body, 'click', '[data-report]', onReport);
  if (!connected()) return;
  loadSummaries().then((count) => {
    if (count && state.selectedId) redraw(state.selectedId);
  });
  subscribe((keys) => {
    if (!keys.has('selectedId') || !state.selectedId) return;
    /** @type {string} */
    const id = state.selectedId;
    fetchSummary(id).then((summary) => {
      if (summary) redraw(id);
    });
  });
}
