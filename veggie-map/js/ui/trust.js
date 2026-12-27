/**
 * The trust prototype around a real venue's page: the community check buttons (还开着吗？还是素的吗？), the warning
 * that a place may have closed once data/freshness.json has loaded, and the 给我们提意见 dialog of the venue pages
 * and of 我的. The page markup comes from js/ui/venue-real.js and js/ui/fresh.js; this module handles its buttons
 * (data-trust) and draws the parts again when the answers change. Nothing is sent anywhere: the answers and the
 * feedback notes stay on this device (state.myChecks, state.myFeedback), and every part says so.
 */
import { state, set, subscribe, venueOf, isPending, addFeedback, FEEDBACK_ISSUES, FEEDBACK_LIMITS } from '../store.js';
import { registerOverlay, openOverlay, toast } from '../shell.js';
import { html, raw, mount, on, qs, qsa } from '../dom.js';
import { icon } from '../icons.js';
import { checkMarkup, closureMarkup } from './venue-real.js';
import { loadFreshness, freshnessInUse, answerCheck } from '../trust.js';
import { freshMarkup } from './fresh.js';
import { t, tn } from '../i18n.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {import('../store.js').VenueCheck} VenueCheck
 * @typedef {import('../store.js').FeedbackNote} FeedbackNote
 * @typedef {import('../trust.js').QuestionId} QuestionId
 */

/**
 * The words of each choice of the 给我们提意见 dialog, in the order of FEEDBACK_ISSUES.
 * @type {Record<string, string>}
 */
const ISSUE_WORDS = { place: t('feedback.issue.place'), hours: t('feedback.issue.hours'), closed: t('feedback.issue.closed'), veg: t('feedback.issue.veg'), other: t('feedback.issue.other') };

/**
 * Find the venue view element.
 * @returns {HTMLElement | null} #view-venue, or null before the shell drew it.
 */
function venueRoot() {
  return qs('#view-venue');
}

/**
 * Find the real venue whose page holds a control.
 * @param {HTMLElement} control A control on the page.
 * @returns {Venue | null} The venue, or null when the control is not on a real venue's page.
 */
function venueOfControl(control) {
  /** @type {HTMLElement | null} */
  const page = /** @type {HTMLElement | null} */ (control.closest('.venue-page--real'));
  return page ? venueOf(page.dataset.id || '') : null;
}

/**
 * Draw the community check of the venue page again, keeping focus on the answer button that had it.
 * @returns {void}
 */
function redrawCheck() {
  /** @type {HTMLElement | null} */
  const root = venueRoot();
  /** @type {HTMLElement | null} */
  const box = root ? qs('[data-part="trust-check"]', root) : null;
  /** @type {Venue | null} */
  const venue = box ? venueOfControl(box) : null;
  if (!box || !venue) return;
  /** @type {Element | null} */
  const active = document.activeElement;
  /** @type {string} */
  const key = active instanceof HTMLElement && box.contains(active) && active.dataset.q ? `[data-q="${active.dataset.q}"][data-a="${active.dataset.a}"]` : '';
  mount(box, checkMarkup(venue));
  /** @type {HTMLElement | null} */
  const again = key ? qs(key, box) : null;
  if (again) again.focus({ preventScroll: true });
}

/**
 * Draw the closure warning and the freshness lines (卫生检查, 店家官网提到) of the venue page again, for the signals
 * that arrived with data/freshness.json.
 * @returns {void}
 */
function redrawClosure() {
  /** @type {HTMLElement | null} */
  const root = venueRoot();
  /** @type {HTMLElement | null} */
  const slot = root ? qs('[data-part="closure"]', root) : null;
  /** @type {Venue | null} */
  const venue = slot ? venueOfControl(slot) : null;
  /* a new place of Overture draws its own note (js/ui/fresh.js), without the community check it does not have */
  if (!venue || venue.source === 'overture') return;
  if (slot) mount(slot, closureMarkup(venue));
  /** @type {HTMLElement | null} */
  const fresh = root ? qs('[data-part="fresh"]', root) : null;
  if (fresh) fresh.outerHTML = String(freshMarkup(venue));
}

/**
 * Save one tap on an answer of the community check: the answer, or none when the same answer is tapped again.
 * @param {Venue} venue The real venue on the page.
 * @param {QuestionId} id The question.
 * @param {'yes' | 'no'} given The answer tapped.
 * @returns {void}
 */
function saveAnswer(venue, id, given) {
  /** @type {Record<string, VenueCheck>} */
  const checks = { ...(state.myChecks || {}) };
  /** @type {VenueCheck | null} */
  const next = answerCheck(checks[venue.id], id, given, new Date().toISOString());
  /** @type {boolean} */
  const taken = Boolean(next && next[id]);
  if (next) checks[venue.id] = next;
  else delete checks[venue.id];
  set({ myChecks: checks });
  toast(taken ? t('trust.answered') : t('trust.withdrawn'));
}

/**
 * Handle a click on a control of the trust prototype on the venue page (data-trust).
 * @param {Event} _event The click (not used).
 * @param {HTMLElement} control The control, which names its action in data-trust.
 * @returns {void}
 */
function onTrust(_event, control) {
  /** @type {Venue | null} */
  const venue = venueOfControl(control);
  if (!venue) return;
  /** @type {string} */
  const act = control.dataset.trust || '';
  if (act === 'answer') {
    /** @type {string} */
    const id = control.dataset.q || '';
    /** @type {string} */
    const given = control.dataset.a || '';
    if ((id === 'open' || id === 'veg') && (given === 'yes' || given === 'no')) saveAnswer(venue, id, given);
  } else if (act === 'feedback') {
    openOverlay('feedback', { venueId: venue.id });
  } else if (act === 'to-check') {
    /** @type {HTMLElement | null} */
    const title = qs('#venue-check-title', venueRoot() || document.body);
    if (title) {
      title.scrollIntoView({ block: 'start', behavior: 'auto' });
      title.focus({ preventScroll: true });
    }
  }
}

/**
 * Count the feedback notes saved on this device for one place, or for the app when no place is given.
 * @param {string} venueId The place's id, or an empty text for the app.
 * @returns {number} How many notes there are.
 */
function feedbackCount(venueId) {
  return (state.myFeedback || []).filter((entry) => entry.venueId === venueId).length;
}

/**
 * Build the body of the 给我们提意见 dialog: the place's name, the honest prototype line, what is wrong (any of
 * FEEDBACK_ISSUES), optional words, and how many notes this device already keeps for the place.
 * @param {Venue | null} venue The place the note is about, or null for a note about the app.
 * @returns {string} The markup of the dialog.
 */
function feedbackMarkup(venue) {
  /** @type {number} */
  const before = feedbackCount(venue ? venue.id : '');
  return html`
    <div class="overlay__head">
      <div class="grow">
        <h2 class="title-l">${t('feedback.open')}</h2>
        <p class="small muted truncate">${venue ? venue.name : t('me.about')}</p>
      </div>
      <button class="icon-btn icon-btn--soft" type="button" aria-label="${t('a11y.close')}" data-overlay-close>${raw(icon('close'))}</button>
    </div>
    <div class="overlay__body trust-form">
      <p class="note note--sample">${t('feedback.sample')}</p>
      ${venue ? html`<fieldset class="trust-form__group trust-form__topics">
        <legend class="trust-form__label">${t('feedback.what')}<span class="trust-form__opt">${t('feedback.several')}</span></legend>
        ${FEEDBACK_ISSUES.map((code) => html`<label class="trust-topic"><input type="checkbox" value="${code}" data-feedback="issue"><span>${ISSUE_WORDS[code]}</span></label>`)}
      </fieldset>` : ''}
      <div class="trust-form__group">
        <label class="trust-form__label" for="trust-feedback-note">${venue ? html`${t('feedback.more')}<span class="trust-form__opt">${t('feedback.optional')}</span>` : t('feedback.words')}</label>
        <textarea class="field trust-form__input" id="trust-feedback-note" rows="3" maxlength="${FEEDBACK_LIMITS.note}" placeholder="${venue ? t('feedback.placeholder.venue') : t('feedback.placeholder.app')}" data-feedback="note"></textarea>
      </div>
      ${before ? html`<p class="trust-fine">${tn(venue ? 'feedback.before.venue' : 'feedback.before.app', before)}</p>` : ''}
    </div>
    <div class="overlay__foot">
      <p class="trust-form__error" role="alert" data-part="feedback-error" hidden></p>
      <button class="btn btn--primary btn--block" type="button" data-feedback="save">${t('feedback.save')}</button>
    </div>`;
}

/**
 * Keep the 给我们提意见 form of a dialog on this device and close it with a toast, or say what is missing.
 * @param {HTMLElement} card The dialog card.
 * @param {Venue | null} venue The place the note is about, or null for a note about the app.
 * @param {() => void} close Closes this dialog.
 * @returns {void}
 */
function saveFeedback(card, venue, close) {
  /** @type {HTMLTextAreaElement | null} */
  const note = /** @type {HTMLTextAreaElement | null} */ (qs('[data-feedback="note"]', card));
  /** @type {string[]} */
  const issues = qsa('[data-feedback="issue"]', card).filter((box) => /** @type {HTMLInputElement} */ (box).checked).map((box) => /** @type {HTMLInputElement} */ (box).value);
  /** @type {HTMLElement | null} */
  const error = qs('[data-part="feedback-error"]', card);
  /** @type {FeedbackNote[] | null} */
  const next = addFeedback(state.myFeedback, { venueId: venue ? venue.id : '', name: venue ? venue.name : '', issues, note: note ? note.value : '', at: new Date().toISOString() });
  if (!next) {
    if (error) {
      error.textContent = venue ? t('feedback.error.venue') : t('feedback.error.app');
      error.hidden = false;
    }
    /** @type {HTMLElement | null} */
    const first = qs('[data-feedback="issue"]', card) || note;
    if (first) first.focus();
    return;
  }
  set({ myFeedback: next });
  close();
  toast(t('feedback.thanks'));
}

/**
 * Register the feedback dialog, follow the clicks of the venue page and the answers in the state, and load the optional
 * freshness file.
 * @returns {void}
 */
export function init() {
  registerOverlay('feedback', (card, params, close) => {
    /** @type {Venue | null} */
    const found = venueOf(String((params && params.venueId) || ''));
    /** @type {Venue | null} */
    const venue = found && (found.source === 'osm' || isPending(found)) ? found : null;
    card.classList.add('trust-card');
    mount(card, feedbackMarkup(venue));
    on(card, 'click', '[data-feedback="save"]', () => saveFeedback(card, venue, close));
    return { label: t('feedback.open'), variant: 'sheet' };
  });
  on(document.body, 'click', '[data-trust]', onTrust);
  subscribe((keys) => {
    if (keys.has('myChecks')) redrawCheck();
  });
  /* the store reads the file before the first screen (for the new places); load it here only when that failed */
  if (!freshnessInUse()) loadFreshness().then((found) => found && redrawClosure());
}
