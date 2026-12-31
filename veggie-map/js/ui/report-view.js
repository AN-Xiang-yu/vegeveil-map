/**
 * The markup of the one-tap reports of a real venue's page (the handlers are in js/ui/reports.js), inside the community check 还开着吗？还是素的吗？: the lines of what
 * people reported (with a server, only what passed its threshold; without one, only this device's own reports), one
 * row of chips (今天没开, 能吃素, 其实不能吃素, 更多) and a small sheet behind 更多 (永久关门了, 营业时间不对 with the
 * actual hours, 电话不对, 给我们提意见). The rules are in js/reports.js.
 */
import { apiBase } from '../store.js';
import { html, raw } from '../dom.js';
import { icon } from '../icons.js';
import { t } from '../i18n.js';
import { reportLines, readSaved, mineFor, summaryOf, parisDayOf, REPORT_NOTE_MAX } from '../reports.js';
import { closureOn } from '../overrides.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {import('../reports.js').ReportKind} ReportKind
 * @typedef {import('../reports.js').ReportLine} ReportLine
 * @typedef {import('../reports.js').MyReport} MyReport
 */

/**
 * The chips of the row on the page; the other kinds are in the sheet behind 更多.
 * @type {ReportKind[]}
 */
export const ROW_KINDS = ['closed_today', 'veg_yes', 'veg_no'];
/**
 * The one-tap buttons of the sheet; 营业时间不对 has its own small form there.
 * @type {ReportKind[]}
 */
export const SHEET_KINDS = ['closed_forever', 'phone_wrong'];
/**
 * Tell whether the app has a server to send reports to.
 * @returns {boolean} True when <meta name="veggie-api"> is set.
 */
export function connected() {
  return apiBase() !== null;
}

/**
 * Give this device's reports for a venue that still apply now.
 * @param {string} venueId The venue.
 * @returns {Partial<Record<ReportKind, MyReport>>} The reports by kind.
 */
export function mineOf(venueId) {
  /** @type {Date} */
  const now = new Date();
  return mineFor(readSaved(now).venues, venueId, now);
}

/**
 * Give the lines of a venue's report block, with the owner's closure of today first when there is one.
 * @param {Venue} venue A real venue.
 * @returns {ReportLine[]} The lines.
 */
export function linesOf(venue) {
  /** @type {ReportLine[]} */
  const lines = reportLines(summaryOf(venue.id), mineOf(venue.id), connected());
  /** @type {import('../overrides.js').Closure | null} */
  const closed = closureOn(venue, parisDayOf(new Date()));
  if (closed) lines.unshift({ tone: 'warn', text: t('owner.closedToday', { to: closed.to.slice(5) }) });
  return lines;
}

/**
 * Build one chip of a report.
 * @param {ReportKind} kind The kind.
 * @param {boolean} pressed True when this device reported it.
 * @param {string} cls The class of the button.
 * @returns {string} The button.
 */
function chipMarkup(kind, pressed, cls) {
  return html`<button class="${cls}" type="button" aria-pressed="${String(pressed)}" data-report="${kind}">${t(`report.kind.${kind}`)}</button>`;
}

/**
 * Build the report block of a real venue's page: the lines, the row of chips and one short line on where a report
 * goes.
 * @param {Venue} venue A real venue.
 * @returns {string} The markup.
 */
export function reportsMarkup(venue) {
  /** @type {ReportLine[]} */
  const lines = linesOf(venue);
  /** @type {Partial<Record<ReportKind, MyReport>>} */
  const mine = mineOf(venue.id);
  return html`
    ${lines.length ? html`<ul class="report-lines" data-part="report-lines">${lines.map((line) => html`<li class="report-line report-line--${line.tone}">${line.tone === 'warn' ? raw(icon('warning', { size: 15 })) : ''}<span>${line.text}</span></li>`)}</ul>` : ''}
    <div class="report-row" role="group" aria-labelledby="venue-check-title">
      ${ROW_KINDS.map((kind) => raw(chipMarkup(kind, Boolean(mine[kind]), 'chip chip--flat report-chip')))}
      <button class="chip chip--flat report-chip report-chip--more" type="button" aria-haspopup="dialog" data-report="more">${t('report.more')}</button>
    </div>
    <p class="venue-fine report-fine">${connected() ? t('report.fine.server') : t('report.fine.local')}</p>`;
}

/**
 * Build the sheet behind 更多: the venue's name, the other one-tap reports, the small form of 营业时间不对 and
 * 给我们提意见.
 * @param {Venue} venue The venue.
 * @returns {string} The markup of the dialog.
 */
export function moreMarkup(venue) {
  /** @type {Partial<Record<ReportKind, MyReport>>} */
  const mine = mineOf(venue.id);
  return html`
    <div class="overlay__head">
      <div class="grow">
        <h2 class="title-l">${t('report.moreTitle')}</h2>
        <p class="small muted truncate">${venue.name}</p>
      </div>
      <button class="icon-btn icon-btn--soft" type="button" aria-label="${t('a11y.close')}" data-overlay-close>${raw(icon('close'))}</button>
    </div>
    <div class="overlay__body report-sheet">
      <div class="report-sheet__row">${SHEET_KINDS.map((kind) => raw(chipMarkup(kind, Boolean(mine[kind]), 'chip chip--flat report-chip')))}</div>
      <form class="report-sheet__hours" data-report-form="hours">
        <label class="trust-form__label" for="report-hours-note">${t('report.kind.hours_wrong')}<span class="trust-form__opt">${t('report.hoursOptional')}</span></label>
        <div class="report-sheet__send">
          <input class="field" id="report-hours-note" type="text" maxlength="${REPORT_NOTE_MAX}" autocomplete="off" placeholder="${t('report.hoursPlaceholder')}">
          <button class="btn" type="submit"${mine.hours_wrong ? raw(' aria-describedby="report-hours-done"') : ''}>${t('report.send')}</button>
        </div>
        ${mine.hours_wrong ? html`<p class="trust-fine" id="report-hours-done">${t('report.hoursDone')}</p>` : ''}
      </form>
      <p class="venue-fine">${connected() ? t('report.fine.server') : t('report.fine.local')}</p>
      <button class="btn btn--line venue-feedback" type="button" data-report="feedback">${raw(icon('chat', { size: 18 }))}${t('feedback.open')}</button>
    </div>`;
}

