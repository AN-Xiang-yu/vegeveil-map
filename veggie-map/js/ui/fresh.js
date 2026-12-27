/**
 * The freshness signals of data/freshness.json on the venue pages (data/FRESHNESS.md):
 * - on a real venue's page, two small lines under the head: the latest official hygiene inspection (卫生检查,
 *   Alim'confiance) and the keywords the venue's own website names (店家官网提到), each with its source;
 * - the whole page of a new place of Overture (待确认的新店): only what the file has (name, place, address, website,
 *   Overture's category as a hint and its status), the honest next step, and the credit with the row's licences.
 * Nothing here is a fact of OpenStreetMap, and no text of any website is copied: the website line lists only the
 * keywords the check found. js/ui/venue-real.js puts freshMarkup() on the real page; js/ui/venue.js draws
 * newPlacePageMarkup() for a new place.
 */
import { distanceOf, FAR_WALK, wayWord, pendingCategory } from '../store.js';
import { t, currentLang, formatDistance, formatMinutes, listSep } from '../i18n.js';
import { html, raw } from '../dom.js';
import { icon } from '../icons.js';
import { KIND, placeLabel, webLink } from '../labels.js';
import { navSectionMarkup } from './venue-nav.js';
import { hygieneOf, hygieneText, webSignalOf, webSignalText, closureSignal } from '../trust.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {import('../store.js').Distance} Distance
 * @typedef {import('../store.js').NewPlaceFacts} NewPlaceFacts
 * @typedef {import('../trust.js').HygieneRecord} HygieneRecord
 * @typedef {import('../trust.js').WebSignal} WebSignal
 * @typedef {import('../trust.js').ClosureSignal} ClosureSignal
 * @typedef {{label: string, body: string}} InfoRow
 */

/**
 * The page of the Alim'confiance dataset, the source of the hygiene line (data/freshness.json, meta.sources).
 * @type {string}
 */
const HYGIENE_SOURCE = 'https://dgal.opendatasoft.com/explore/dataset/export_alimconfiance/';
/**
 * The licence of the Alim'confiance dataset, as recorded in data/freshness.json.
 * @type {string}
 */
const HYGIENE_LICENCE = t('fresh.hygieneLicence');
/**
 * The documentation of Overture Maps, linked from the credit of a new place.
 * @type {string}
 */
const OVERTURE_SOURCE = 'https://docs.overturemaps.org/';
/**
 * The Overture release the new places come from (data/FRESHNESS.md).
 * @type {string}
 */
const OVERTURE_RELEASE = '2026-11-18.0';
/**
 * Overture's operating status of a new place in words; never a claim that someone saw the place open.
 * @type {Record<string, string>}
 */
const STATUS_WORDS = { open: t('fresh.status.open'), temporarily_closed: t('fresh.status.paused'), unknown: t('fresh.status.unknown') };

/**
 * Give the host name of a website, for the text of its link.
 * @param {string} url The address.
 * @returns {string} For example "chezfunda.fr"; the address itself when it cannot be read.
 */
function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch (error) {
    return url;
  }
}

/**
 * Build the words a screen reader adds to a link that leaves the app.
 * @param {string} what What the link opens.
 * @returns {string} A hidden span.
 */
function outWords(what) {
  return html`<span class="sr-only">${t('a11y.outWords', { what })}</span>`;
}

/**
 * Build the 给我们提意见 button of a venue page or a new place's page; it opens the feedback dialog of
 * js/ui/trust.js (data-trust="feedback"), which keeps the note on this device.
 * @param {string} [words] The button's words.
 * @returns {string} The button.
 */
export function feedbackMarkup(words = t('feedback.open')) {
  return html`<button class="btn btn--line venue-feedback" type="button" data-trust="feedback" aria-haspopup="dialog">${raw(icon('chat', { size: 18 }))}${words}</button>`;
}

/**
 * Build the hygiene line of a place and its source, when the file has an inspection for it.
 * @param {Venue} venue A real venue or a new place.
 * @returns {string} Two lines, or an empty text.
 */
export function hygieneMarkup(venue) {
  /** @type {HygieneRecord | null} */
  const record = hygieneOf(venue);
  if (!record) return '';
  return html`
    <p class="venue-fresh__line"><span class="venue-fresh__mark" aria-hidden="true">${raw(icon('shield', { size: 15 }))}</span><span>${hygieneText(record)}</span>${currentLang() === 'fr' ? '' : html`<span class="venue-real__tag" lang="fr">${record.level}</span>`}</p>
    <p class="venue-fine venue-fresh__src">${t('fresh.source')}<a href="${HYGIENE_SOURCE}" target="_blank" rel="noopener">Alim'confiance${t('fresh.ministry')}${outWords(t('fresh.hygieneWhat'))}</a>${t('fmt.sep')}${HYGIENE_LICENCE} · ${record.by === 'siret' ? t('fresh.bySiret') : t('fresh.byName')} · ${t('fresh.lastYear')}</p>`;
}

/**
 * Build the website line of a real venue and its source, when the check of its own website found a keyword.
 * @param {Venue} venue A real venue.
 * @returns {string} Two lines, or an empty text (no check, no keyword, an error, or a site whose robots.txt said no).
 */
export function webSignalMarkup(venue) {
  /** @type {WebSignal | null} */
  const signal = webSignalOf(venue);
  /** @type {string} */
  const site = signal ? webLink(signal.url) : '';
  if (!signal || !site) return '';
  return html`
    <p class="venue-fresh__line"><span class="venue-fresh__mark" aria-hidden="true">${raw(icon('globe', { size: 15 }))}</span><span>${webSignalText(signal)}</span></p>
    <p class="venue-fine venue-fresh__src"><a href="${site}" target="_blank" rel="noopener">${hostOf(site)}${outWords(t('fresh.site'))}</a>${signal.date ? ` · ${t('fresh.checked', { date: signal.date })}` : ''} · ${t('fresh.wordsOnly')}</p>`;
}

/**
 * Build the block of freshness lines of a real venue's page: hygiene, then the website keywords.
 * @param {Venue} venue A real venue.
 * @returns {string} The block, or an empty text when the file has neither for the venue.
 */
export function freshMarkup(venue) {
  /** @type {string} */
  const lines = `${hygieneMarkup(venue)}${webSignalMarkup(venue)}`;
  return lines ? html`<div class="venue-fresh" data-part="fresh">${raw(lines)}</div>` : html`<div data-part="fresh" hidden></div>`;
}

/**
 * Give where a new place is, as the boundary files place its point.
 * @param {Venue} venue A new place.
 * @returns {string} For example "巴黎 9 区" or "Montreuil（93）"; 大巴黎 when the point lies in no known boundary.
 */
export function newPlaceArea(venue) {
  return venue.dep ? placeLabel(venue) : t('fresh.greater');
}

/**
 * Write the credit of a new place: Overture Maps Foundation and the licences of the row's sources, as recorded.
 * @param {Venue} venue A new place.
 * @returns {string} For example "来源：Overture Maps Foundation（CDLA-Permissive-2.0）".
 */
export function newPlaceCredit(venue) {
  /** @type {string[]} */
  const licences = venue.overture && venue.overture.lic.length ? venue.overture.lic : ['CDLA-Permissive-2.0'];
  return t('fresh.overtureCredit', { licences: licences.join(listSep()) });
}

/**
 * Build the calm closure note of a new place, as on a real venue's page but without the community check below it
 * (a new place has none): the SIRENE register says its matched establishment is closed.
 * @param {Venue} venue A new place.
 * @returns {string} The note, or an empty text.
 */
function newClosureMarkup(venue) {
  /** @type {ClosureSignal | null} */
  const signal = closureSignal(venue);
  if (!signal) return '';
  return html`
    <div class="venue-closed" role="note" aria-labelledby="venue-closed-title">
      <p class="venue-closed__title" id="venue-closed-title"><span class="venue-closed__mark" aria-hidden="true">${raw(icon('warning', { size: 18 }))}</span>${t('fresh.maybeClosed')}</p>
      <p class="venue-closed__why">${signal.reason}</p>
      <p class="venue-fine">${t('fresh.source')}${signal.href ? html`<a href="${signal.href}" target="_blank" rel="noopener">${signal.source}${outWords(t('fresh.sourceWord'))}</a>` : signal.source}<span class="venue-real__tag">${signal.tag}</span></p>
    </div>`;
}

/**
 * Build the head of a new place's page: name, the 待确认的新店 tag with the place, Overture's category as a hint to
 * check, and the walk.
 * @param {Venue} venue A new place.
 * @returns {string} A header element.
 */
function newHeadMarkup(venue) {
  /** @type {Distance} */
  const distance = distanceOf(venue);
  return html`
    <header class="venue-head">
      <h1 class="venue-head__name title-xl" tabindex="-1">${venue.name}</h1>
      <p class="venue-head__line"><span class="tag tag--pending">${KIND.pending.long}</span><span>${newPlaceArea(venue)}</span></p>
      <p class="venue-new__hint">${t('fresh.category', { category: pendingCategory(venue) })}</p>
      <p class="venue-head__dates">${t('fresh.notAdded')}</p>
      ${Number.isFinite(distance.meters) ? html`<p class="venue-head__fact">${t('fresh.way', { direction: distance.direction, distance: formatDistance(distance.meters), walk: distance.minutes > FAR_WALK ? t('fresh.far') : t('fresh.walk', { minutes: formatMinutes(distance.minutes) }), how: wayWord(distance) })}</p>` : ''}
    </header>`;
}

/**
 * Build the action row of a new place: 给店员看, 收藏 and 分享, with the same controls as a real venue's page (the
 * buttons are handled by js/ui/venue.js). No booking and no community check.
 * @returns {string} The row with the hidden panel for a failed copy.
 */
function newActionsMarkup() {
  return html`
    <div class="venue-actions">
      <div class="venue-actions__main">
        <button class="btn btn--primary" type="button" data-act="card">${raw(icon('dietcard', { size: 18 }))}${t('venue.showStaff')}</button>
      </div>
      <div class="venue-actions__more">
        <button class="venue-act" type="button" aria-pressed="false" data-act="save"><span class="venue-act__icon">${raw(icon('heart', { size: 20, cls: 'venue-act__off' }))}${raw(icon('heart', { size: 20, fill: true, cls: 'venue-act__on' }))}</span><span data-part="save-label">${t('venue.save')}</span></button>
        <button class="venue-act" type="button" data-act="share"><span class="venue-act__icon">${raw(icon('share', { size: 20 }))}</span>${t('venue.share')}</button>
      </div>
      <div class="venue-share" data-part="share" hidden>
        <p>${t('venue.share.failed')}</p>
        <textarea class="field venue-share__text" rows="3" readonly aria-label="${t('venue.share.text')}"></textarea>
        <button class="venue-link" type="button" data-act="share-close">${t('venue.share.close')}</button>
      </div>
    </div>`;
}

/**
 * Build the section of what is known about a new place: the address and website as Overture has them, Overture's
 * category and status with the date of its sources, and the hygiene line when there is one.
 * @param {Venue} venue A new place.
 * @returns {string} The section.
 */
function newFactsMarkup(venue) {
  /** @type {NewPlaceFacts | undefined} */
  const facts = venue.overture;
  /** @type {string} */
  const site = facts ? webLink(facts.website) : '';
  /** @type {string} */
  const address = [venue.street, venue.postcode || '', facts && facts.city ? facts.city : ''].filter(Boolean).join(t('fmt.sep'));
  /** @type {InfoRow[]} */
  const rows = [];
  if (address) rows.push({ label: t('venue.address'), body: html`<span class="venue-info__line">${address}</span>` });
  if (site) rows.push({ label: t('venue.website'), body: html`<a class="venue-out" href="${site}" target="_blank" rel="noopener">${hostOf(site)}${outWords(t('fresh.site'))}</a>` });
  rows.push({ label: t('fresh.categoryLabel'), body: html`${pendingCategory(venue)}<span class="venue-real__tag">${venue.hint === 'vegan' ? 'vegan_restaurant' : 'vegetarian_restaurant'}</span>` });
  if (facts) rows.push({ label: t('fresh.statusLabel'), body: html`${STATUS_WORDS[facts.st] || STATUS_WORDS.unknown}<span class="venue-real__tag">operating_status=${facts.st}${facts.upd ? ` · ${t('fresh.sourceData', { date: facts.upd })}` : ''}</span>` });
  return html`
    <section class="venue-section venue-info-section" aria-labelledby="venue-info-title">
      <h2 class="section-title" id="venue-info-title" tabindex="-1">${t('fresh.infoTitle')}</h2>
      <dl class="venue-info">${rows.map((row, index) => html`<div class="venue-info__row"${index === 0 ? raw(' data-part="address"') : ''}><dt>${row.label}</dt><dd>${row.body}</dd></div>`)}</dl>
      <p class="venue-fine">${t('fresh.infoNote')}${facts && facts.conf >= 0 ? t('fresh.confidence', { conf: facts.conf.toFixed(2) }) : ''}</p>
      ${hygieneMarkup(venue) ? html`<div class="venue-fresh">${raw(hygieneMarkup(venue))}</div>` : ''}
    </section>`;
}

/**
 * Build the section of the next step for a new place: ask before going, and tell us what was found once seen.
 * @param {Venue} venue A new place.
 * @returns {string} The section.
 */
function newNextMarkup(venue) {
  return html`
    <section class="venue-section" aria-labelledby="venue-new-next-title">
      <h2 class="section-title" id="venue-new-next-title">${t('fresh.before')}</h2>
      <p>${t('fresh.beforeText', { category: pendingCategory(venue) })}</p>
      <p class="venue-check__links">${raw(feedbackMarkup(t('fresh.been')))}</p>
      <p class="venue-fine">${t('fresh.checkLater')}</p>
    </section>`;
}

/**
 * Build the whole page of a new place of Overture: only what the file has, labelled as still to be confirmed.
 * @param {Venue} venue A new place.
 * @returns {string} The markup of the page.
 */
export function newPlacePageMarkup(venue) {
  return html`
    <article class="venue-page venue-page--real venue-page--new" data-id="${venue.id}">
      <div class="venue-top">
        <button class="venue-top__back" type="button" data-act="back">${raw(icon('back', { size: 18 }))}${t('venue.back')}</button>
      </div>
      ${newHeadMarkup(venue)}
      <div data-part="closure">${raw(newClosureMarkup(venue))}</div>
      <span data-part="actions-at" hidden></span>
      ${newActionsMarkup()}
      ${raw(navSectionMarkup())}
      ${newFactsMarkup(venue)}
      ${newNextMarkup(venue)}
      <p class="venue-fine venue-foot">${newPlaceCredit(venue)}${venue.overture && venue.overture.src.length ? t('fresh.foot.datasets', { list: venue.overture.src.join(listSep()) }) : ''}${t('fresh.foot.stop')}<a href="${OVERTURE_SOURCE}" target="_blank" rel="noopener">overturemaps.org${outWords(t('fresh.foot.docs'))}</a>${t('fresh.foot.release', { release: OVERTURE_RELEASE })}${venue.overture && venue.overture.checked ? t('fresh.foot.taken', { date: venue.overture.checked }) : ''}${t('fresh.foot.only')}</p>
    </article>`;
}

/**
 * Write the text that 分享 copies for a new place: name, address, and that it is still to be confirmed.
 * @param {Venue} venue A new place.
 * @returns {string} For example "3 Bio · 44 rue de Provence，75009，Paris · 待确认的新店（Overture）".
 */
export function newPlaceShareText(venue) {
  /** @type {string} */
  const address = [venue.street, venue.postcode || '', venue.overture && venue.overture.city ? venue.overture.city : ''].filter(Boolean).join(t('fmt.sep'));
  return [venue.name, address, t('fresh.shareKind', { kind: KIND.pending.long })].filter(Boolean).join(' · ');
}
