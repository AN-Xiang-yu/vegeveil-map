/**
 * The planner's card for the plan in focus, and the head of the results: notices, what was widened, why nothing was
 * found. Leave-by first when the request goes home, then the venue's name as the data has it (never translated), its
 * place and the dish count chip, the merged caveat line, the timeline, the four buttons (出发, 电话, 给店员看, 保存),
 * and 为什么 with the sources and their dates. Every word comes from js/planner/plan-text.js.
 */
import { t } from '../i18n.js';
import { html, raw } from '../dom.js';
import { icon } from '../icons.js';
import { placeLabel } from '../labels.js';
import { leaveText, dishText, caveatText, timelineRows, whyLines, noticeLines, emptyLines, relaxText, labelText } from '../planner/plan-text.js';

/**
 * @typedef {import('../planner/planner.js').Plan} Plan
 * @typedef {import('../planner/planner.js').PlanResult} PlanResult
 */

/** The timeline's icon for each row kind. @type {Record<string, string>} */
const ROW_ICONS = { leave: 'clock', walk: 'walk', ride: 'route', arrive: 'pin', eat: 'fork', park: 'leaf', home: 'clock' };

/**
 * Build the head of the results: the notices, the widenings, and the reasons when there is no plan.
 * @param {PlanResult} result The result.
 * @returns {string} The markup.
 */
export function resultHead(result) {
  /** @type {string[]} */
  const notices = noticeLines(result);
  /** @type {string[]} */
  const relaxed = result.plans.length ? result.steps.map((step) => relaxText(step, result)) : [];
  return html`${!result.plans.length ? html`<div class="plan__empty" role="status">${emptyLines(result).map((line) => html`<p>${line}</p>`)}</div>` : ''}
    ${relaxed.length ? html`<div class="plan__relaxed" role="note"><p class="plan__relaxed-title">${t('planner.relaxTitle')}</p>${relaxed.map((line) => html`<p>${line}</p>`)}</div>` : ''}
    ${notices.length ? html`<ul class="plan__notices">${notices.map((line) => html`<li>${line}</li>`)}</ul>` : ''}
    ${result.plans.length ? html`<p class="sr-only" role="status">${t('planner.announce', { n: result.plans.length, count: result.plans.length })}</p>` : ''}`;
}

/**
 * Build the card of one plan.
 * @param {Plan} plan The plan.
 * @param {PlanResult} result The result it belongs to.
 * @param {string[]} homeNames The names of the saved homes, in order.
 * @returns {string} The markup.
 */
export function planMarkup(plan, result, homeNames) {
  /** @type {{lead: string, last: string}} */
  const leave = result.intent.home ? leaveText(plan, homeNames) : { lead: '', last: '' };
  /** @type {string} */
  const caveats = caveatText(plan);
  /** @type {string} */
  const phone = String((plan.venue.osm && plan.venue.osm.phone) || '').split(';')[0].trim();
  /** @type {string} */
  const label = labelText(plan.label);
  return html`<article class="plan-card" id="plan-card" role="tabpanel" aria-labelledby="plan-tab-${plan.key}" style="--pin-color: var(--plan-${plan.key.toLowerCase()})">
    ${leave.lead ? html`<div class="plan-card__leave" data-status="${plan.leaveBy.status}"><p class="plan-card__lead">${leave.lead}</p>${leave.last ? html`<p class="plan-card__last">${leave.last}</p>` : ''}</div>` : ''}
    <div class="plan-card__venue">
      <span class="plan-card__key" aria-hidden="true">${plan.key}</span>
      <div class="plan-card__names">
        ${label ? html`<p class="plan-card__label">${label}</p>` : ''}
        <h2 class="plan-card__name"><button class="plan-card__open" type="button" data-card="open" data-id="${plan.venue.id}">${plan.venue.name}</button></h2>
        <p class="plan-card__place">${placeLabel(plan.venue)}</p>
      </div>
      <span class="plan-card__dishes" data-known="${String(Boolean(plan.candidate.count))}">${dishText(plan)}</span>
    </div>
    ${caveats ? html`<p class="plan-card__caveats">${raw(icon('warning', { size: 14 }))}<span>${caveats}</span></p>` : ''}
    <ol class="plan-line" aria-label="${t('planner.timeline')}">
      ${timelineRows(plan).map((row) => html`<li class="plan-line__row" data-kind="${row.kind}">
        <span class="plan-line__icon" aria-hidden="true">${raw(icon(ROW_ICONS[row.kind] || 'clock', { size: 16 }))}</span>
        ${row.badge ? html`<span class="plan-line__badge" style="background: ${row.badge.bg}; color: ${row.badge.fg}">${row.badge.text}</span>` : ''}
        <span class="plan-line__text">${row.text}</span>
        ${row.time && row.kind === 'ride' ? html`<span class="plan-line__time">${row.time}</span>` : ''}
      </li>`)}
    </ol>
    <div class="plan-card__acts">
      <button class="btn btn--primary" type="button" data-card="go" data-id="${plan.venue.id}">${raw(icon('walk', { size: 18 }))}<span>${t('planner.goButton')}</span></button>
      ${phone ? html`<a class="btn btn--line" href="tel:${phone.replace(/[^0-9+]/g, '')}" aria-label="${t('planner.callLabel', { name: plan.venue.name })}">${raw(icon('phone', { size: 18 }))}<span>${t('planner.call')}</span></a>` : ''}
      <button class="btn btn--line" type="button" data-card="staff">${raw(icon('dietcard', { size: 18 }))}<span>${t('planner.staff')}</span></button>
      <button class="btn btn--line" type="button" data-card="save" data-id="${plan.venue.id}">${raw(icon('bookmark', { size: 18 }))}<span>${t('planner.save')}</span></button>
    </div>
    <details class="plan-card__why">
      <summary>${t('planner.why')}</summary>
      <ul>${whyLines(plan, result).map((line) => html`<li>${line}</li>`)}</ul>
    </details>
  </article>`;
}
