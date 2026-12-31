/**
 * The top bar of the map tab: the search field, two quick chips (营业中, 纯素/素食) and the full filter dialog, which
 * holds everything else (kinds, categories, the other switches with their explanation behind an ⓘ, 只看适合我的 and
 * the sort).
 */
import { data, state, set, subscribe, passesFilters, mineKeeps, results, nowParis, cleanFilters, sortKeys, sortInUse } from '../store.js';
import { registerOverlay, openOverlay, hideVenue, setSheet, isDesktop } from '../shell.js';
import { html, raw, mount, on, qs, qsa, reducedMotion } from '../dom.js';
import { icon } from '../icons.js';
import { KIND, CAT, REAL_CATS, clockWords } from '../labels.js';
import { t, tn, quote } from '../i18n.js';

/**
 * @typedef {import('../store.js').Filters} Filters
 * @typedef {'distance' | 'fit' | 'name'} SortKey
 * @typedef {'openNow' | 'takeaway' | 'accessible' | 'reserves' | 'paris' | 'pending'} FlagKey
 * @typedef {{filters: Filters, sort: SortKey, mine: boolean}} Draft The dialog's unapplied choices; mine is 只看我能吃.
 * @typedef {{label: string, flag?: FlagKey, kinds?: string[], mark?: string}} QuickChip A chip of the top bar: a switch
 *   (flag) or a set of kinds that it selects together (纯素/素食 selects vegan and vegetarian); mark names its kind mark
 * @typedef {{pass: number, shown: number}} DraftCount
 */

/** @type {number} */
const DEBOUNCE_MS = 150;

/** @type {string[]} */
const KINDS = ['vegan', 'vegetarian', 'options'];

/** @type {string[]} */
const CATS = REAL_CATS;

/** @type {Record<string, string>} */
const SORT_LABELS = { distance: t('sort.distance'), fit: t('sort.fit'), name: t('sort.name') };

/** @type {Array<{key: SortKey, label: string}>} */
const SORTS = sortKeys().map((key) => ({ key, label: SORT_LABELS[key] }));

/** @type {Array<{flag: FlagKey, label: string, hint: string}>} */
const FLAGS = [
  { flag: 'openNow', label: t('filter.openNow'), hint: '' },
  { flag: 'takeaway', label: t('filter.takeaway'), hint: t('filter.takeaway.hint') },
  { flag: 'accessible', label: t('filter.accessible'), hint: t('filter.accessible.hint') },
  { flag: 'reserves', label: t('filter.reserves'), hint: t('filter.reserves.hint') },
  { flag: 'paris', label: t('filter.paris'), hint: t('filter.paris.hint') },
];

/** @type {QuickChip[]} */
const QUICK = [
  { label: t('filter.openNow'), flag: 'openNow' },
  { label: t('filter.vegVegan'), kinds: ['vegan', 'vegetarian'], mark: KIND.vegan.mark },
];

/** @type {string} */
const VEG_KINDS = 'vegan vegetarian';

/** @type {HTMLElement | null} */
let bar = null;

/** @type {number} */
let timer = 0;

/** @type {boolean} */
let composing = false;

/**
 * Count the filters that are switched on.
 * @param {Filters} filters The filter set to count.
 * @returns {number} Kinds plus categories plus the switches.
 */
function activeCount(filters) {
  /** @type {number} */
  const shared = filters.kinds.length + filters.cats.filter((cat) => CATS.includes(cat)).length + Number(filters.openNow);
  return shared + Number(filters.takeaway) + Number(filters.accessible) + Number(filters.reserves) + Number(filters.paris) + Number(filters.pending);
}

/**
 * Count the venues a filter set would list with the current search and a 只看我能吃 setting.
 * @param {Filters} filters The filter set to try.
 * @param {boolean} mine True to count only venues with a fitting dish (只看我能吃), false for all (看全部).
 * @returns {DraftCount} pass: venues that pass search and filters; shown: venues the list would show.
 */
function countFor(filters, mine) {
  /** @type {number} */
  let pass = 0;
  /** @type {number} */
  let fit = 0;
  for (const venue of data.venues.concat(data.newPlaces)) {
    if (!passesFilters(venue, state.query, filters)) continue;
    pass += 1;
    if (mineKeeps(venue)) fit += 1;
  }
  return { pass, shown: mine ? fit : pass };
}

/**
 * Add a value to a list, or remove it when it is already there.
 * @param {string[]} list The list to change; it is not mutated.
 * @param {string} value The value to toggle.
 * @returns {string[]} A new list.
 */
function toggled(list, value) {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

/**
 * Return from an open venue to the result list, so a new search or filter shows its results.
 * The control in use (the search field while typing, a chip) sits in the top bar, outside the panel, and keeps the focus.
 * @returns {void}
 */
function leaveVenue() {
  if (state.selectedId) hideVenue();
}

/**
 * Play the one-shot pop of an element that was just chosen or whose number just changed.
 * @param {HTMLElement} node The element to pop.
 * @returns {void}
 */
function pop(node) {
  if (reducedMotion()) return;
  node.removeAttribute('data-pop');
  node.getBoundingClientRect();
  node.setAttribute('data-pop', '');
}

/**
 * Build the check mark a chip shows while it is on, so the chosen state does not rest on colour alone.
 * @returns {string} The mark, hidden from screen readers (the chip's pressed state says it).
 */
function checkMarkup() {
  return html`<span class="filters-check" aria-hidden="true">${raw(icon('check', { size: 16 }))}</span>`;
}

/**
 * Build the markup of one quick filter chip.
 * @param {QuickChip} chip The chip to draw.
 * @returns {string} A toggle button.
 */
function chipMarkup(chip) {
  return html`<button class="chip" type="button" aria-pressed="false" data-flag="${chip.flag || ''}" data-kinds="${(chip.kinds || []).join(' ')}">${checkMarkup()}${chip.mark ? html`<span class="kind-mark kind-mark--${chip.mark}" aria-hidden="true"></span>` : ''}${chip.label}</button>`;
}

/**
 * Build the markup of the top bar.
 * @returns {string} The search field, the chip row and a status line for screen readers.
 */
function barMarkup() {
  return html`
    <form class="filters-search" role="search" aria-label="${t('filters.searchLabel')}" novalidate>
      <label class="filters-search__icon" for="filters-q">${raw(icon('search', { size: 20 }))}<span class="sr-only">${t('filters.searchReal')}</span></label>
      <input class="filters-search__input" id="filters-q" type="search" name="q" value="${state.query}" placeholder="${t('filters.placeholderReal')}"
        autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="search">
      <button class="icon-btn filters-search__clear" type="button" aria-label="${t('filters.clearSearch')}" data-act="clear" hidden>${raw(icon('close', { size: 16 }))}</button>
      <span class="filters-search__rule" aria-hidden="true"></span>
      <button class="icon-btn filters-search__more" type="button" aria-label="${t('filters.title')}" aria-haspopup="dialog" data-act="open">${raw(icon('filter', { size: 20 }))}<span class="filters-search__count" aria-hidden="true" hidden></span></button>
    </form>
    <div class="filters-chips" role="group" aria-label="${t('filters.quick')}">${QUICK.map(chipMarkup)}</div>
    <p class="sr-only" role="status" aria-live="polite" data-part="status"></p>`;
}

/**
 * Show the clear button only while the search field holds text.
 * @returns {void}
 */
function syncClear() {
  if (!bar) return;
  /** @type {HTMLInputElement | null} */
  const input = /** @type {HTMLInputElement | null} */ (qs('.filters-search__input', bar));
  /** @type {HTMLElement | null} */
  const clear = qs('[data-act="clear"]', bar);
  if (input && clear) clear.hidden = input.value.length === 0;
}

/**
 * Reflect the current search and filters on the bar: field text, pressed chips and the filter count.
 * @returns {void}
 */
function syncBar() {
  if (!bar) return;
  /** @type {Filters} */
  const filters = cleanFilters(state.filters);
  /** @type {HTMLInputElement | null} */
  const input = /** @type {HTMLInputElement | null} */ (qs('.filters-search__input', bar));
  if (input && !composing && !timer && input.value !== state.query) input.value = state.query;
  syncClear();
  for (const chip of qsa('.chip', bar)) {
    /** @type {string} */
    const flag = chip.dataset.flag || '';
    /** @type {boolean} */
    const pressed = flag ? Boolean(filters[/** @type {FlagKey} */ (flag)]) : [...filters.kinds].sort().join(' ') === chip.dataset.kinds;
    chip.setAttribute('aria-pressed', String(pressed));
  }
  /** @type {number} */
  const count = activeCount(filters);
  /** @type {HTMLElement | null} */
  const more = qs('[data-act="open"]', bar);
  /** @type {HTMLElement | null} */
  const badge = qs('.filters-search__count', bar);
  if (more) more.setAttribute('aria-label', count ? tn('filters.titleCount', count) : t('filters.title'));
  if (badge) {
    badge.textContent = String(count);
    badge.hidden = count === 0;
  }
}

/**
 * Tell screen reader users how many venues the list now shows.
 * @returns {void}
 */
function announce() {
  /** @type {HTMLElement | null} */
  const status = bar ? qs('[data-part="status"]', bar) : null;
  if (!status) return;
  /** @type {number} */
  const count = results().listed.length;
  status.textContent = count ? tn('filters.count', count) : t('filters.none');
}

/**
 * Write the search text into the state at once and return to the list when a venue is open.
 * @param {string} text The text of the search field.
 * @returns {void}
 */
function commitQuery(text) {
  window.clearTimeout(timer);
  timer = 0;
  if (text === state.query) return;
  set({ query: text });
  leaveVenue();
}

/**
 * Wait a moment after a keystroke, then commit the search text; text still being composed is left alone.
 * @param {HTMLInputElement} input The search field.
 * @returns {void}
 */
function scheduleQuery(input) {
  syncClear();
  if (composing) return;
  window.clearTimeout(timer);
  timer = window.setTimeout(() => commitQuery(input.value), DEBOUNCE_MS);
}

/**
 * Finish a search on Enter: commit the text, bring the list into view and move focus to its heading.
 * @param {HTMLInputElement} input The search field.
 * @returns {void}
 */
function submitQuery(input) {
  commitQuery(input.value);
  if (!isDesktop() && state.sheet === 'peek') setSheet('half');
  document.dispatchEvent(new CustomEvent('vm:fit'));
  /** @type {HTMLElement | null} */
  const title = qs('#view-list h1');
  if (title) title.focus({ preventScroll: true });
}

/**
 * Switch one quick filter on or off and apply it at once.
 * @param {HTMLElement} chip The chip that was pressed.
 * @returns {void}
 */
function toggleQuick(chip) {
  /** @type {Filters} */
  const filters = cleanFilters(state.filters);
  /** @type {string} */
  const flag = chip.dataset.flag || '';
  if (flag) filters[/** @type {FlagKey} */ (flag)] = !filters[/** @type {FlagKey} */ (flag)];
  else filters.kinds = chip.getAttribute('aria-pressed') === 'true' ? [] : VEG_KINDS.split(' ');
  set({ filters });
  leaveVenue();
  if (chip.getAttribute('aria-pressed') === 'true') pop(chip);
}

/**
 * Attach the listeners of the top bar.
 * @returns {void}
 */
function wireBar() {
  if (!bar) return;
  /** @type {HTMLInputElement | null} */
  const input = /** @type {HTMLInputElement | null} */ (qs('.filters-search__input', bar));
  /** @type {HTMLFormElement | null} */
  const form = /** @type {HTMLFormElement | null} */ (qs('.filters-search', bar));
  if (!input || !form) return;
  input.addEventListener('compositionstart', () => {
    composing = true;
  });
  input.addEventListener('compositionend', () => {
    composing = false;
    scheduleQuery(input);
  });
  input.addEventListener('input', () => scheduleQuery(input));
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !input.value) return;
    event.preventDefault();
    input.value = '';
    syncClear();
    commitQuery('');
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!composing) submitQuery(input);
  });
  on(bar, 'click', '[data-act="clear"]', () => {
    input.value = '';
    syncClear();
    commitQuery('');
    input.focus();
  });
  on(bar, 'click', '[data-act="open"]', () => openOverlay('filters'));
  on(bar, 'click', '.filters-chips .chip', (_event, chip) => toggleQuick(chip));
}

/**
 * React to state changes made anywhere in the app.
 * @param {Set<string>} keys Names of the changed state keys.
 * @returns {void}
 */
function onState(keys) {
  if (keys.has('query') || keys.has('filters')) syncBar();
  if (keys.has('query') || keys.has('filters') || keys.has('mine') || keys.has('profile')) announce();
}

/**
 * Build the markup of one switch row of the filter dialog.
 * @param {{flag: FlagKey, label: string, hint: string}} entry The switch to draw.
 * @returns {string} A row with a label, a hint and a switch.
 */
function switchMarkup(entry) {
  /** @type {string} */
  const hint = entry.flag === 'openNow' ? t('filter.openNow.hintReal', { clock: clockWords(nowParis()) }) : entry.hint;
  return rowMarkup(entry.flag, entry.label, hint, html`data-flag="${entry.flag}"`);
}

/**
 * Build one switch row: the label, an ⓘ button that shows the explanation under it, and the switch.
 * @param {string} row The row's name (a flag, or "mine").
 * @param {string} label The label.
 * @param {string} hint The explanation, shown after a tap on ⓘ.
 * @param {string} attr The attribute that marks the switch (data-flag or data-mine), as markup.
 * @returns {string} The row.
 */
function rowMarkup(row, label, hint, attr) {
  return html`
    <div class="filters-switch" data-row="${row}">
      <div class="grow">
        <p class="filters-switch__label"><span id="filters-l-${row}">${label}</span>${hint ? html`<button class="filters-info" type="button" aria-expanded="false" aria-controls="filters-h-${row}" aria-label="${t('filters.why', { label })}" data-info>${raw(icon('info', { size: 16 }))}</button>` : ''}</p>
        ${hint ? html`<p class="small muted filters-switch__hint" id="filters-h-${row}" hidden>${hint}</p>` : ''}
      </div>
      <button class="switch" type="button" role="switch" aria-checked="false" aria-labelledby="filters-l-${row}" ${raw(attr)}></button>
    </div>`;
}

/**
 * Build the markup of the filter dialog.
 * @returns {string} Head, the four groups of controls and the foot with the two buttons.
 */
function sheetMarkup() {
  return html`
    <div class="overlay__head">
      <h2 class="title-l">${t('filters.title')}</h2>
      <button class="icon-btn icon-btn--soft" type="button" aria-label="${t('a11y.close')}" data-overlay-close>${raw(icon('close'))}</button>
    </div>
    <div class="overlay__body filters-sheet">
      <input type="hidden" data-draft value="">
      <section class="filters-group" aria-labelledby="filters-t-kind">
        <h3 class="filters-group__title" id="filters-t-kind">${t('filters.kind')}</h3>
        <div class="cluster">${KINDS.map((kind) => html`<button class="chip chip--flat" type="button" aria-pressed="false" data-kind="${kind}">${checkMarkup()}<span class="kind-mark kind-mark--${KIND[kind].mark}" aria-hidden="true"></span>${KIND[kind].long}</button>`)}</div>
      </section>
      <section class="filters-group" aria-labelledby="filters-t-cat">
        <h3 class="filters-group__title" id="filters-t-cat">${t('filters.cat')}</h3>
        <div class="cluster">${CATS.map((cat) => html`<button class="chip chip--flat" type="button" aria-pressed="false" data-cat="${cat}">${checkMarkup()}${CAT[cat].label}</button>`)}</div>
      </section>
      <section class="filters-group" aria-labelledby="filters-t-more">
        <h3 class="filters-group__title" id="filters-t-more">${t('filters.more')}</h3>
        ${raw(FLAGS.map(switchMarkup).join(''))}
        ${raw(rowMarkup('mine', t('scope.onlyMaybe'), t('filters.mineHintReal'), 'data-mine'))}
      </section>
      <section class="filters-group" aria-labelledby="filters-t-sort">
        <h3 class="filters-group__title" id="filters-t-sort">${t('list.sort')}</h3>
        <div class="cluster" role="radiogroup" aria-labelledby="filters-t-sort">${SORTS.map((sort) => html`<label class="chip chip--flat filters-radio"><input class="sr-only" type="radio" name="filters-sort" value="${sort.key}">${checkMarkup()}${sort.label}</label>`)}</div>
      </section>
    </div>
    <div class="overlay__foot filters-foot">
      <p class="filters-foot__hint small" data-part="hint" hidden></p>
      <div class="filters-foot__row">
        <button class="btn" type="button" data-act="reset">${t('filters.reset')}</button>
        <button class="btn btn--primary grow" type="button" data-act="apply"><span>${t('filters.see')} <span class="filters-foot__num" data-part="num"></span> <span data-part="unit">${t('list.unit')}</span></span></button>
      </div>
      <p class="sr-only" role="status" aria-live="polite" data-part="live"></p>
    </div>`;
}

/**
 * Explain an empty draft result in one sentence.
 * @param {DraftCount} count The counts of the draft.
 * @param {boolean} mine The draft's 只看我能吃 setting.
 * @returns {string} The sentence, or an empty string when the draft lists at least one venue.
 */
function zeroHint(count, mine) {
  if (count.shown > 0) return '';
  if (mine && count.pass > 0) {
    return tn('filters.zero.real', count.pass, { off: quote(t('scope.onlyMaybe')) });
  }
  /** @type {string} */
  const query = state.query.trim();
  if (query) return t('filters.zero.query', { query: quote(query) });
  return t('filters.zero.none');
}

/**
 * Show a draft in the filter dialog: pressed controls, the live result count and the saved copy of the draft.
 * @param {HTMLElement} card The dialog card.
 * @param {Draft} draft The draft to show.
 * @returns {void}
 */
function refreshSheet(card, draft) {
  for (const button of qsa('[data-kind]', card)) button.setAttribute('aria-pressed', String(draft.filters.kinds.includes(button.dataset.kind || '')));
  for (const button of qsa('[data-cat]', card)) button.setAttribute('aria-pressed', String(draft.filters.cats.includes(button.dataset.cat || '')));
  for (const button of qsa('[data-flag]', card)) button.setAttribute('aria-checked', String(Boolean(draft.filters[/** @type {FlagKey} */ (button.dataset.flag)])));
  for (const button of qsa('[data-mine]', card)) button.setAttribute('aria-checked', String(draft.mine));
  for (const radio of /** @type {HTMLInputElement[]} */ (qsa('input[name="filters-sort"]', card))) {
    radio.checked = radio.value === draft.sort;
    if (radio.parentElement) radio.parentElement.classList.toggle('is-on', radio.checked);
  }
  /** @type {DraftCount} */
  const count = countFor(draft.filters, draft.mine);
  /** @type {HTMLElement | null} */
  const apply = qs('[data-act="apply"]', card);
  /** @type {HTMLElement | null} */
  const num = qs('[data-part="num"]', card);
  /** @type {HTMLButtonElement | null} */
  const reset = /** @type {HTMLButtonElement | null} */ (qs('[data-act="reset"]', card));
  /** @type {HTMLElement | null} */
  const hint = qs('[data-part="hint"]', card);
  /** @type {HTMLElement | null} */
  const live = qs('[data-part="live"]', card);
  /** @type {HTMLInputElement | null} */
  const mirror = /** @type {HTMLInputElement | null} */ (qs('[data-draft]', card));
  /** @type {string} */
  const why = zeroHint(count, draft.mine);
  if (num && num.textContent !== String(count.shown)) {
    /** @type {boolean} */
    const first = num.textContent === '';
    num.textContent = String(count.shown);
    if (!first) pop(num);
  }
  /** @type {HTMLElement | null} */
  const unit = qs('[data-part="unit"]', card);
  if (unit) unit.textContent = t('list.unit', { count: count.shown });
  if (reset) {
    /** @type {boolean} */
    const nothing = activeCount(draft.filters) === 0;
    if (nothing && document.activeElement === reset && apply) apply.focus();
    reset.disabled = nothing;
  }
  if (hint) {
    hint.textContent = why;
    hint.hidden = !why;
  }
  if (live) live.textContent = why || tn('filters.live', count.shown);
  if (mirror) mirror.value = JSON.stringify(draft);
}

/**
 * Read a draft back from its saved copy (used when the page is reloaded with the dialog open).
 * @param {string} text The JSON text kept in the hidden field.
 * @param {Draft} draft The draft to overwrite when the text is valid.
 * @returns {void}
 */
function restoreDraft(text, draft) {
  try {
    /** @type {{filters?: Partial<Filters>, sort?: string, mine?: unknown}} */
    const saved = JSON.parse(text);
    draft.filters = cleanFilters(saved.filters);
    if (typeof saved.mine === 'boolean') draft.mine = saved.mine;
    if (SORTS.some((sort) => sort.key === saved.sort)) draft.sort = /** @type {SortKey} */ (saved.sort);
  } catch (error) {
    /* a broken copy is ignored; the draft stays as it is */
  }
}

/**
 * Apply a draft to the list and the map, then close the dialog.
 * @param {Draft} draft The draft to apply.
 * @param {() => void} close Closes the dialog.
 * @returns {void}
 */
function applyDraft(draft, close) {
  /** @type {Filters} */
  const next = cleanFilters(draft.filters);
  /** @type {boolean} */
  const changed = JSON.stringify(next) !== JSON.stringify(cleanFilters(state.filters)) || draft.sort !== state.sort || draft.mine !== state.mine;
  if (changed) {
    set({ filters: next, sort: draft.sort, mine: draft.mine });
    leaveVenue();
  }
  close();
}

/**
 * Fill the filter dialog. Edits change a draft; nothing is applied until the primary button is pressed.
 * @param {HTMLElement} card The dialog card to fill.
 * @param {Record<string, any>} _params Not used.
 * @param {() => void} close Closes the dialog.
 * @returns {{label: string, variant: 'sheet'}} The dialog's name and shape.
 */
function filtersOverlay(card, _params, close) {
  /** @type {Draft} */
  const draft = { filters: cleanFilters(state.filters), sort: sortInUse(), mine: Boolean(state.mine) };
  card.classList.add('filters-card');
  mount(card, sheetMarkup());
  on(card, 'click', '[data-kind]', (_event, button) => {
    draft.filters.kinds = toggled(draft.filters.kinds, button.dataset.kind || '');
    refreshSheet(card, draft);
  });
  on(card, 'click', '[data-cat]', (_event, button) => {
    draft.filters.cats = toggled(draft.filters.cats, button.dataset.cat || '');
    refreshSheet(card, draft);
  });
  on(card, 'click', '[data-info]', (event, button) => {
    event.stopPropagation();
    /** @type {HTMLElement | null} */
    const hint = qs(`#${button.getAttribute('aria-controls')}`, card);
    if (!hint) return;
    hint.hidden = !hint.hidden;
    button.setAttribute('aria-expanded', String(!hint.hidden));
  });
  on(card, 'click', '.filters-switch', (event, row) => {
    if (/** @type {HTMLElement} */ (event.target).closest('[data-info]')) return;
    if (row.dataset.row === 'mine') {
      draft.mine = !draft.mine;
      refreshSheet(card, draft);
      return;
    }
    /** @type {FlagKey} */
    const flag = /** @type {FlagKey} */ (row.dataset.row);
    draft.filters[flag] = !draft.filters[flag];
    refreshSheet(card, draft);
  });
  on(card, 'change', 'input[name="filters-sort"]', (_event, radio) => {
    draft.sort = /** @type {SortKey} */ (/** @type {HTMLInputElement} */ (radio).value);
    refreshSheet(card, draft);
  });
  on(card, 'input', '[data-draft]', (_event, mirror) => {
    restoreDraft(/** @type {HTMLInputElement} */ (mirror).value, draft);
    refreshSheet(card, draft);
  });
  on(card, 'click', '[data-act="reset"]', () => {
    draft.filters = cleanFilters(null);
    refreshSheet(card, draft);
  });
  on(card, 'click', '[data-act="apply"]', () => applyDraft(draft, close));
  refreshSheet(card, draft);
  return { label: t('filters.title'), variant: 'sheet' };
}

/**
 * Start the top bar and register the filter dialog.
 * @returns {void}
 */
export function init() {
  registerOverlay('filters', filtersOverlay);
  /** @type {Filters} */
  const clean = cleanFilters(state.filters);
  /* the Overture places to confirm are no longer offered: a saved choice to show them is dropped */
  clean.pending = false;
  if (JSON.stringify(clean) !== JSON.stringify(state.filters)) set({ filters: clean });
  bar = qs('#topbar');
  if (!bar) return;
  bar.classList.add('filters-bar');
  mount(bar, barMarkup());
  wireBar();
  syncBar();
  subscribe(onState);
  setSheet(state.sheet);
}
