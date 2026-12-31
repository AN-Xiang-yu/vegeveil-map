/**
 * The parts of the owner's entry of a real venue's page, without the dialog machinery (js/ui/owner.js), so the page
 * markup can be built and tested anywhere: the small link 我是店主 at the bottom, the short form behind it (role,
 * hours day by day, holiday and annual closures, phone, website, the vegetarian offer with a few dishes, an optional
 * email for the check, the consent line) sent to POST /api/owner-updates for moderation, and the block 店家提供 ·
 * <date> that shows a correction once a moderator approved it (js/overrides.js applies it to the data). Nothing an
 * owner sends shows before that approval. Without a server the form says it cannot be sent from this copy.
 */
import { apiBase } from '../store.js';
import { html, raw, qs } from '../dom.js';
import { icon } from '../icons.js';
import { t, weekdayName, listSep } from '../i18n.js';
import { clockOf } from '../osm-hours.js';
import { closuresAhead } from '../overrides.js';
import { parisDayOf } from '../reports.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {'mo' | 'tu' | 'we' | 'th' | 'fr' | 'sa' | 'su'} DayKey
 * @typedef {{venueId: string, role: boolean, consent: boolean, hours?: Record<DayKey, string>,
 *   closures?: Array<{from: string, to: string}>, phone?: string, website?: string,
 *   offer?: {level: string, dishes: string[]}, email?: string, note?: string}} OwnerBody What the form sends.
 * @typedef {{ok: true, body: OwnerBody} | {ok: false, error: string, field: string}} FormRead
 */

/**
 * The days of the hours editor, Monday first, as the server names them.
 * @type {DayKey[]}
 */
export const DAY_KEYS = ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'];
/**
 * How many closure rows the form offers.
 * @type {number}
 */
const CLOSURE_ROWS = 2;
/**
 * The shape of one day's hours as typed: spans "HH:MM-HH:MM" joined by commas.
 * @type {RegExp}
 */
const DAY_TEXT = /^\s*\d{1,2}:\d\d\s*[-–]\s*\d{1,2}:\d\d(\s*,\s*\d{1,2}:\d\d\s*[-–]\s*\d{1,2}:\d\d){0,2}\s*$/;

/**
 * Write one day of a parsed schedule as the editor shows it.
 * @param {Venue} venue A real venue.
 * @param {number} day The weekday, 0 = Monday.
 * @returns {{text: string, off: boolean}} The spans ("12:00-14:30, 19:00-22:30") and whether the day is closed;
 *   empty and not closed when the hours could not be read.
 */
export function dayOf(venue, day) {
  /** @type {import('../osm-hours.js').Hours | undefined} */
  const hours = venue.parsed;
  if (!hours || !hours.ok) return { text: '', off: false };
  /** @type {Array<[number, number]>} */
  const spans = hours.week[day] || [];
  return { text: spans.map(([from, to]) => `${clockOf(from)}-${to >= 1440 ? '24:00' : clockOf(to)}`).join(', '), off: !spans.length };
}

/**
 * Build the small link at the bottom of a real venue's page.
 * @returns {string} The paragraph.
 */
export function ownerLinkMarkup() {
  return html`<p class="venue-owner-link"><button class="venue-link" type="button" data-owner="open" aria-haspopup="dialog">${t('owner.link')}</button></p>`;
}

/**
 * Build the block of an approved correction, under the hours: 店家提供 · <date>, what it changed, the offer, the
 * closures not over yet. Empty without an approved correction.
 * @param {Venue} venue A real venue.
 * @returns {string} The block, or an empty text.
 */
export function ownerFactsMarkup(venue) {
  /** @type {import('../overrides.js').OwnerFacts | undefined} */
  const facts = venue.owner;
  if (!facts) return '';
  /** @type {string[]} */
  const changed = [];
  if (facts.hours) changed.push(t('owner.field.hours'));
  if (facts.phone) changed.push(t('owner.field.phone'));
  if (facts.website) changed.push(t('owner.field.website'));
  /** @type {Array<{from: string, to: string}>} */
  const ahead = closuresAhead(venue, parisDayOf(new Date()));
  return html`
    <section class="venue-owner" aria-labelledby="venue-owner-title" data-part="owner-facts">
      <p class="venue-owner__badge" id="venue-owner-title">${raw(icon('shield', { size: 15 }))}<span>${t('owner.badge', { date: facts.at })}</span></p>
      ${changed.length ? html`<p>${t('owner.changed', { what: changed.join(listSep()) })}</p>` : ''}
      ${facts.offer ? html`<p>${t(`owner.offer.${facts.offer.level}`)}${facts.offer.dishes.length ? html` · ${facts.offer.dishes.join(listSep())}` : ''}</p>` : ''}
      ${ahead.map((range) => html`<p>${range.from === range.to ? t('owner.closureDay', { day: range.from }) : t('owner.closure', { from: range.from, to: range.to })}</p>`)}
      <p class="venue-fine">${t('owner.fine')}</p>
    </section>`;
}

/**
 * Build the owner's form for a venue.
 * @param {Venue} venue A real venue.
 * @returns {string} The markup of the dialog.
 */
export function ownerFormMarkup(venue) {
  /** @type {boolean} */
  const online = apiBase() !== null;
  /** @type {import('../store.js').OsmFacts} */
  const facts = /** @type {import('../store.js').OsmFacts} */ (venue.osm);
  return html`
    <div class="overlay__head">
      <div class="grow">
        <h2 class="title-l">${t('owner.title')}</h2>
        <p class="small muted truncate">${venue.name}</p>
      </div>
      <button class="icon-btn icon-btn--soft" type="button" aria-label="${t('a11y.close')}" data-overlay-close>${raw(icon('close'))}</button>
    </div>
    <form class="overlay__body trust-form owner-form" data-owner-form novalidate>
      <p class="trust-fine">${t('owner.lead')}</p>
      ${online ? '' : html`<p class="note note--sample">${t('owner.offline')}</p>`}
      <label class="trust-topic"><input type="checkbox" name="role"><span>${t('owner.role')}</span></label>
      <fieldset class="trust-form__group">
        <legend class="trust-form__label">${t('owner.hours')}<span class="trust-form__opt">${t('owner.hoursHint')}</span></legend>
        <div class="owner-week">${DAY_KEYS.map((key, day) => {
          /** @type {{text: string, off: boolean}} */
          const now = dayOf(venue, day);
          return html`<div class="owner-day"><label class="owner-day__name" for="owner-day-${key}">${weekdayName(day)}</label><input class="field owner-day__times" id="owner-day-${key}" name="day-${key}" type="text" inputmode="numeric" autocomplete="off" placeholder="12:00-14:30, 19:00-22:30" value="${now.off ? '' : now.text}" data-was="${now.off ? 'off' : now.text}"${now.off ? raw(' disabled') : ''}><label class="owner-day__off"><input type="checkbox" name="off-${key}"${now.off ? raw(' checked') : ''}>${t('owner.dayOff')}</label></div>`;
        })}</div>
      </fieldset>
      <fieldset class="trust-form__group">
        <legend class="trust-form__label">${t('owner.closures')}<span class="trust-form__opt">${t('feedback.optional')}</span></legend>
        ${Array.from({ length: CLOSURE_ROWS }, (_, index) => html`<div class="owner-closure"><label>${t('owner.from')}<input class="field" type="date" name="from-${index}"></label><label>${t('owner.to')}<input class="field" type="date" name="to-${index}"></label></div>`)}
      </fieldset>
      <div class="trust-form__group owner-pair">
        <label class="trust-form__label" for="owner-phone">${t('owner.field.phone')}</label>
        <input class="field" id="owner-phone" name="phone" type="tel" autocomplete="off" value="${facts.phone}" data-was="${facts.phone}">
        <label class="trust-form__label" for="owner-website">${t('owner.field.website')}</label>
        <input class="field" id="owner-website" name="website" type="url" autocomplete="off" placeholder="https://" value="${facts.website}" data-was="${facts.website}">
      </div>
      <fieldset class="trust-form__group">
        <legend class="trust-form__label">${t('owner.offer')}</legend>
        <div class="cluster">${['keep', 'vegan', 'vegetarian', 'options'].map((level) => html`<label class="trust-topic"><input type="radio" name="level" value="${level}"${level === 'keep' ? raw(' checked') : ''}><span>${t(`owner.offer.${level}`)}</span></label>`)}</div>
        <label class="trust-form__label" for="owner-dishes">${t('owner.dishes')}<span class="trust-form__opt">${t('feedback.optional')}</span></label>
        <input class="field" id="owner-dishes" name="dishes" type="text" autocomplete="off" maxlength="320" placeholder="${t('owner.dishesPlaceholder')}">
      </fieldset>
      <div class="trust-form__group">
        <label class="trust-form__label" for="owner-email">${t('owner.email')}<span class="trust-form__opt">${t('feedback.optional')}</span></label>
        <input class="field" id="owner-email" name="email" type="email" autocomplete="email" maxlength="120">
        <label class="trust-form__label" for="owner-note">${t('owner.note')}<span class="trust-form__opt">${t('feedback.optional')}</span></label>
        <textarea class="field trust-form__input" id="owner-note" name="note" rows="2" maxlength="300"></textarea>
      </div>
      <label class="trust-topic owner-consent"><input type="checkbox" name="consent"><span>${t('owner.consent')}</span></label>
    </form>
    <div class="overlay__foot">
      <p class="trust-form__error" role="alert" data-part="owner-error" hidden></p>
      <button class="btn btn--primary btn--block" type="button" data-owner="send"${online ? '' : raw(' disabled')}>${t('owner.send')}</button>
    </div>`;
}

/**
 * Read the value of one named field of the form.
 * @param {HTMLElement} form The form.
 * @param {string} name The field's name.
 * @returns {HTMLInputElement | null} The field, or null.
 */
export function field(form, name) {
  return /** @type {HTMLInputElement | null} */ (qs(`[name="${name}"]`, form));
}

/**
 * Read the owner's form into what POST /api/owner-updates takes: only the fields that differ from what the page
 * showed, the hours only when one day changed (then all seven must be filled or marked 休息).
 * @param {HTMLElement} form The form.
 * @param {Venue} venue The venue.
 * @returns {FormRead} The body, or the words of the first problem and the field to focus.
 */
export function readOwnerForm(form, venue) {
  /** @type {HTMLInputElement | null} */
  const role = field(form, 'role');
  if (!role || !role.checked) return { ok: false, error: t('owner.error.role'), field: 'role' };
  /** @type {OwnerBody} */
  const body = { venueId: venue.id, role: true, consent: false };
  /** @type {Record<string, string>} */
  const week = {};
  /** @type {boolean} */
  let changed = false;
  for (const key of DAY_KEYS) {
    /** @type {HTMLInputElement | null} */
    const times = field(form, `day-${key}`);
    /** @type {HTMLInputElement | null} */
    const off = field(form, `off-${key}`);
    /** @type {string} */
    const value = off && off.checked ? 'off' : (times ? times.value.trim() : '');
    if (value !== (times ? times.dataset.was || '' : '')) changed = true;
    week[key] = value;
  }
  if (changed) {
    /** @type {DayKey | undefined} */
    const bad = DAY_KEYS.find((key) => week[key] !== 'off' && !DAY_TEXT.test(week[key]));
    if (bad) return { ok: false, error: t('owner.error.hours'), field: `day-${bad}` };
    body.hours = /** @type {Record<DayKey, string>} */ (Object.fromEntries(DAY_KEYS.map((key) => [key, week[key] === 'off' ? 'off' : week[key].replace(/\s+/g, '').replace(/–/g, '-').replace(/\b(\d):/g, '0$1:')])));
  }
  /** @type {Array<{from: string, to: string}>} */
  const closures = [];
  for (let index = 0; index < CLOSURE_ROWS; index += 1) {
    /** @type {string} */
    const from = field(form, `from-${index}`)?.value || '';
    /** @type {string} */
    const to = field(form, `to-${index}`)?.value || from;
    if (!from && !to) continue;
    if (!from || to < from) return { ok: false, error: t('owner.error.closure'), field: `from-${index}` };
    closures.push({ from, to });
  }
  if (closures.length) body.closures = closures;
  for (const name of ['phone', 'website']) {
    /** @type {HTMLInputElement | null} */
    const input = field(form, name);
    if (input && input.value.trim() && input.value.trim() !== (input.dataset.was || '')) body[/** @type {'phone' | 'website'} */ (name)] = input.value.trim();
  }
  /** @type {HTMLInputElement | null} */
  const level = /** @type {HTMLInputElement | null} */ (qs('[name="level"]:checked', form));
  /** @type {string[]} */
  const dishes = (field(form, 'dishes')?.value || '').split(/[,\uff0c\u3001;]/).map((dish) => dish.trim()).filter(Boolean).slice(0, 5);
  /** @type {string} */
  const chosen = level && level.value !== 'keep' ? level.value : dishes.length ? (venue.kind === 'vegan' || venue.kind === 'vegetarian' ? venue.kind : 'options') : '';
  if (chosen) body.offer = { level: chosen, dishes };
  if (!body.hours && !body.closures && !body.phone && !body.website && !body.offer) return { ok: false, error: t('owner.error.nothing'), field: 'day-mo' };
  /** @type {string} */
  const email = field(form, 'email')?.value.trim() || '';
  if (email) body.email = email;
  /** @type {string} */
  const note = /** @type {HTMLTextAreaElement | null} */ (qs('[name="note"]', form))?.value.trim() || '';
  if (note) body.note = note;
  /** @type {HTMLInputElement | null} */
  const consent = field(form, 'consent');
  if (!consent || !consent.checked) return { ok: false, error: t('owner.error.consent'), field: 'consent' };
  body.consent = true;
  return { ok: true, body };
}

