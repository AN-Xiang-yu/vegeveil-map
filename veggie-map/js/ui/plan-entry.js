/**
 * The way into the meal planner on the map: a compact pill 说说你想吃什么 and, under it, four quick chips
 * (今晚吃饭·能回家, 附近午饭, 两个人, +公园). The pill opens the planner with its text field focused; a chip opens it and
 * plans at once from that chip (js/ui/plan-sheet.js). Hidden while the sheet is full, a venue is open or the
 * planner itself is open (css/planner.css).
 */
import { t } from '../i18n.js';
import { html, raw, mount, on, qs } from '../dom.js';
import { icon } from '../icons.js';

/** The quick chips, in order. @type {Array<{id: string, key: string}>} */
export const ENTRY_CHIPS = [
  { id: 'dinnerHome', key: 'planner.chip.dinnerHome' },
  { id: 'lunchNear', key: 'planner.chip.lunchNear' },
  { id: 'two', key: 'planner.chip.two' },
  { id: 'park', key: 'planner.chip.park' },
];

/**
 * Build the pill and the chips.
 * @returns {string} The markup.
 */
export function entryMarkup() {
  return html`<button class="plan-pill" type="button" data-plan-open aria-label="${t('planner.pillLabel')}">${raw(icon('chat', { size: 18 }))}<span>${t('planner.pill')}</span></button>
    <div class="plan-chips" role="group" aria-label="${t('planner.chipsLabel')}">
      ${ENTRY_CHIPS.map((chip) => html`<button class="plan-chip" type="button" data-plan-chip="${chip.id}">${t(chip.key)}</button>`)}
    </div>`;
}

/**
 * Draw the entry and pass its taps to the planner (event vm:plan-open with the chip, if any).
 * @returns {void}
 */
export function init() {
  /** @type {HTMLElement | null} */
  const host = qs('#plan-entry');
  if (!host) return;
  mount(host, entryMarkup());
  on(host, 'click', '[data-plan-open]', () => {
    document.dispatchEvent(new CustomEvent('vm:plan-open', { detail: { chips: [] } }));
  });
  on(host, 'click', '[data-plan-chip]', (_event, target) => {
    document.dispatchEvent(new CustomEvent('vm:plan-open', { detail: { chips: [String(target.dataset.planChip)] } }));
  });
}
