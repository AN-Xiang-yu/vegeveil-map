/**
 * The result list of the map tab: a heading that states the result in words, the sort control
 * and one plain row per venue, with the dietary match as the one loud fact of every row.
 */
import { data, state, set, subscribe, results, passesFilters, cleanFilters, minutesLeft, FAR_WALK, mineKeeps, sortKeys, sortInUse, openState, RESERVES, isPending, nowParis, hereIsReal } from '../store.js';
import { registerScreen, openOverlay, showVenue, setSheet, onLayout, isDesktop } from '../shell.js';
import { html, raw, mount, on, qs, qsa, reducedMotion } from '../dom.js';
import { icon } from '../icons.js';
import { avatar } from '../avatars.js';
import { eatCount, eatWords, menuCountSize } from '../store.js';
import { KIND, CAT, profileLine, scopeWords, dietLineLabel, inParis, placeLabel, cuisineWords, clockWords, wayWords } from '../labels.js';
import { t, tn, currentLang, listSep, quote } from '../i18n.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {import('../store.js').VenueRow} VenueRow
 * @typedef {import('../store.js').Filters} Filters
 * @typedef {{rows: VenueRow[], listed: VenueRow[], noMatch: number}} Results
 * @typedef {{act: string, label: string}} WayOut
 * @typedef {{face: string, text: string, main: WayOut | null, tries?: string[]}} EmptyCase
 * @typedef {{label: string, icon: string}} RowTag
 */

/** @type {number} */
const PAGE = 30;

/** @type {number} */
const FACE_SIZE = 76;

/** Quiet tags per row besides the 你能吃 pill (SPEC: at most two tags per row in all). @type {number} */
const MAX_TAGS = 1;

/** @type {number} */
const MAX_TRIES = 3;

/**
 * The words of every sort the list offers (sortKeys()). There is no rating sort: the app has no ratings.
 * @type {Record<string, string>}
 */
const SORT_LABELS = { distance: t('sort.distance'), fit: t('sort.fit'), name: t('sort.name') };

/**
 * The line under the list heading that the real venues bring, once per visit until it is put away.
 * @type {string}
 */
const REAL_HINT = t('list.realHint');
/**
 * The same line once some real venues have a menu count (data/menu-counts.json).
 * @type {string}
 */
const REAL_HINT_COUNTS = t('list.realHintCounts');

/** @type {Filters} */
const NO_FILTERS = cleanFilters(null);

/** @type {boolean} */
let hintShut = false;

/** @type {HTMLElement | null} */
let root = null;

/** @type {boolean} */
let active = false;

/** @type {boolean} */
let started = false;

/** @type {boolean} */
let dirty = true;

/** @type {number} */
let shown = PAGE;

/** @type {Results} */
let current = { rows: [], listed: [], noMatch: 0 };

/** @type {string | null} */
let openerId = null;

/** @type {string | null} */
let hoverId = null;

/** @type {number} */
let riseTimer = 0;

/**
 * Name the filters that are switched on, in the words used on the chips.
 * @param {Filters} filters The filter set to describe.
 * @returns {string[]} One label per active filter.
 */
function filterNames(filters) {
  /** @type {string[]} */
  const names = [];
  if (filters.openNow) names.push(t('filter.openNow'));
  for (const kind of filters.kinds) names.push(KIND[kind] ? KIND[kind].long : kind);
  for (const cat of filters.cats) names.push(CAT[cat] ? CAT[cat].label : cat);
  if (filters.takeaway) names.push(t('filter.takeaway'));
  if (filters.accessible) names.push(t('filter.accessible'));
  if (filters.reserves) names.push(t('filter.reserves'));
  if (filters.paris) names.push(t('filter.paris'));
  if (filters.pending) names.push(t('filter.pendingShort'));
  return names;
}

/**
 * Count the venues the list would show under other settings, to tell which way out of an empty result helps.
 * @param {string} query Search text to try.
 * @param {Filters} filters Filters to try.
 * @returns {number} The number of venues that would be listed with the current 只看我能吃 / 看全部 setting.
 */
function countWith(query, filters) {
  return data.venues.concat(data.newPlaces).filter((venue) => passesFilters(venue, query, filters) && (!state.mine || mineKeeps(venue))).length;
}

/**
 * Pick the cuisines to suggest when a search finds nothing: the most common ones that would list venues right now.
 * @returns {string[]} Up to three cuisine names from the data.
 */
function cuisineTries() {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const venue of data.venues) {
    /** @type {string} */
    const cuisine = cuisineWords(venue, 1)[0] || '';
    if (cuisine) counts.set(cuisine, (counts.get(cuisine) || 0) + 1);
  }
  /** @type {Filters} */
  const filters = cleanFilters(state.filters);
  /** @type {string[]} */
  const tries = [];
  for (const [cuisine] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
    if (countWith(cuisine, filters) > 0) tries.push(cuisine);
    if (tries.length >= MAX_TRIES) break;
  }
  return tries;
}

/**
 * Play the one-shot pop of an element whose number just changed.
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
 * Tell the map which venue is under the pointer or the keyboard focus.
 * @param {string | null} id The venue id, or null when none.
 * @returns {void}
 */
function announceHover(id) {
  if (id === hoverId) return;
  hoverId = id;
  document.dispatchEvent(new CustomEvent('vm:hover', { detail: { id } }));
}

/**
 * Build the markup of the list header, which stays in place while the rows below it change.
 * @returns {string} Heading, view switch, profile line (the diet words open the diet card for the waiter) with the
 *   看全部 / 只看我能吃 switch, and sort control.
 */
function headMarkup() {
  return html`
    <header class="list-head">
      <h1 class="list-head__title title-xl" tabindex="-1" data-part="title"><span data-part="lead"></span> <span class="list-head__count"><span class="list-head__num" data-part="num"></span> <span data-part="unit"></span></span><span class="list-head__split" data-part="split" hidden></span></h1>
      <div class="seg list-head__switch" role="group" aria-label="${t('list.switch')}" data-part="switch">
        <button type="button" aria-pressed="false" data-sheet="peek">${t('tab.map')}</button>
        <button type="button" aria-pressed="false" data-sheet="full">${t('list.list')}</button>
      </div>
      <p class="list-head__profile"><button class="list-link list-head__diet" type="button" data-act="card" data-part="diet">${raw(icon('dietcard', { size: 14 }))}<span class="list-head__diet-text" data-part="profile"></span></button><span class="list-head__acts"><span class="list-head__sep" aria-hidden="true">· </span><button class="list-link" type="button" data-act="profile">${t('list.editDiet')}</button> · <button class="list-link" type="button" data-act="scope" data-part="scope">${t('scope.all')}</button></span></p>
      <label class="list-sort">
        <span class="sr-only">${t('list.sort')}</span>
        <select class="list-sort__select" data-part="sort">${sortKeys().map((key) => html`<option value="${key}">${SORT_LABELS[key]}</option>`)}</select>
        ${raw(icon('down', { size: 14 }))}
      </label>
      ${!hintShut ? html`<p class="list-hint" data-part="hint"><button class="list-link list-hint__card" type="button" data-act="card">${raw(icon('dietcard', { size: 16 }))}<span>${menuCountSize() ? REAL_HINT_COUNTS : REAL_HINT}</span></button><button class="icon-btn list-hint__close" type="button" aria-label="${t('list.hintClose')}" data-act="hint-close">${raw(icon('close', { size: 16 }))}</button></p>` : ''}
    </header>
    <div class="list-body" data-part="body"></div>`;
}

/**
 * Build the first grey line of a row: kind, cuisine, price level, the commune of a real venue outside Paris and walking time.
 * @param {VenueRow} row The row to describe.
 * @returns {string} Markup of the facts, separated by middle dots.
 */
function factsMarkup(row) {
  /** @type {Venue} */
  const venue = row.venue;
  /** @type {number} */
  const price = Math.max(0, Math.min(3, Math.round(Number(venue.price) || 0)));
  /** @type {string[]} */
  const parts = [];
  if (KIND[venue.kind]) parts.push(html`${venue.kind === 'options' ? (venue.level === 'limited' ? t('kind.limitedShort') : t('kind.options')) : KIND[venue.kind].label}`);
  if (cuisineWords(venue, 2).length) parts.push(html`${cuisineWords(venue, 2).join(listSep())}`);
  if (price) parts.push(html`<span aria-hidden="true">${'€'.repeat(price)}</span><span class="sr-only">${t('list.price', { price })}</span>`);
  /* outside Paris the row names the commune, so a place in the inner ring is never taken for one in the city */
  if (!inParis(venue)) parts.push(html`${placeLabel(venue)}`);
  /** @type {string} */
  const way = wayWords(row.distance, hereIsReal(), FAR_WALK);
  if (way) parts.push(html`${way}`);
  /* after a full-width bracket ("Montreuil（93）") the dot needs no space before it: the bracket already leaves one */
  return html`${parts.map((part, index) => html`${index ? (/\uff09$/.test(parts[index - 1]) ? '· ' : ' · ') : ''}${part}`)}`;
}

/**
 * Build the second grey line of a row: the open state by the venue's listed hours at the Paris time now. There is no
 * rating: the app shows none.
 * @param {VenueRow} row The row to describe.
 * @returns {string} Markup of the line, for example "营业至 22:30", "明天 12:00 开门", "元旦 · 营业至 23:00" (hours set
 *   by a holiday or date rule) or "营业时间不详".
 */
function openMarkup(row) {
  /** @type {number} */
  const left = minutesLeft(row.venue);
  if (left) return html`<span class="list-row__closed">${tn('list.closesIn', left)}</span>`;
  /* no hours at all in the data: say nothing, rather than "营业时间没有记录" on every such row */
  if (row.open.unknown && !(row.venue.osm && row.venue.osm.hoursRaw)) return '';
  if (row.open.unknown) return html`<span class="list-row__unknown">${row.open.label}</span>`;
  return html`<span class="${row.open.open ? '' : 'list-row__closed'}">${row.open.note ? `${row.open.note} · ` : ''}${row.open.label}</span>`;
}

/**
 * Choose the quiet tags of a row from the venue's own listing: takeaway, step-free access and reservations, in that
 * order, at most MAX_TAGS + 1.
 * @param {Venue} venue The venue.
 * @returns {RowTag[]} The tags to show.
 */
function rowTags(venue) {
  /** @type {RowTag[]} */
  const tags = [];
  /** @type {Record<string, string>} */
  const facts = /** @type {Record<string, string>} */ (/** @type {unknown} */ (venue.osm || {}));
  if (facts.takeaway === 'yes' || facts.takeaway === 'only') tags.push({ label: facts.takeaway === 'only' ? t('osm.takeaway.only') : t('filter.takeaway'), icon: 'takeaway' });
  if (facts.wheelchair === 'yes') tags.push({ label: t('filter.accessible'), icon: 'accessible' });
  if (RESERVES.includes(facts.reservation)) tags.push({ label: t('filter.reserves'), icon: 'calendar' });
  return tags.slice(0, MAX_TAGS + 1);
}

/**
 * Build the pill of a real venue's menu count, "能吃 12 道（按菜单标注）", when data/menu-counts.json has the venue;
 * nothing otherwise (the row stays as it was: no number is made up).
 * @param {VenueRow} row A real venue's row.
 * @returns {string} The pill's markup, or an empty string.
 */
function menuCountMarkup(row) {
  /** @type {import('../store.js').EatCount | null} */
  const count = eatCount(row.venue);
  if (!count) return '';
  return html`<span class="tag tag--l${count.n > 0 ? ' tag--accent' : ''} list-row__fit list-row__count">${eatWords(count, row.venue)}</span>`;
}

/**
 * Build the match line of a row: the menu count when one is known, the diet fit pill, then the tags.
 * @param {VenueRow} row The row to describe.
 * @returns {string} Markup of the line.
 */
function matchMarkup(row) {
  /** @type {string} */
  const menu = menuCountMarkup(row);
  /** @type {string} */
  const tags = html`${rowTags(row.venue).map((tag) => html`<span class="tag list-row__tag">${tag.icon ? raw(icon(tag.icon, { size: 13 })) : ''}${tag.label}</span>`)}`;
  /* the pill is left out when it would only repeat the kind word of the line above (纯素, 素食, 有素食选项, 素食选项有限) */
  /** @type {boolean} */
  const repeats = row.venue.kind === 'options' ? row.fit.short === t('kind.options') || row.fit.short === t('kind.limitedShort') : Boolean(KIND[row.venue.kind]) && row.fit.short === KIND[row.venue.kind].label;
  if (repeats) return html`${raw(menu)}${raw(tags)}`;
  return html`${raw(menu)}<span class="tag tag--l${row.fit.level === 'fits' ? ' tag--accent' : ''}${row.fit.level === 'no' ? ' list-row__fit--no' : ''} list-row__fit">${row.fit.short}</span>${raw(tags)}`;
}

/**
 * Build the markup of one venue row. The name is a button whose hit area covers the whole row.
 * @param {VenueRow} row The row to draw.
 * @returns {string} A list item.
 */
function rowMarkup(row) {
  /** @type {Venue} */
  const venue = row.venue;
  return html`
    <li class="list-row" data-id="${venue.id}">
      <div class="list-row__main">
        <h2 class="list-row__name">${KIND[venue.kind] ? html`<span class="kind-mark kind-mark--${KIND[venue.kind].mark} list-row__mark" aria-hidden="true"></span>` : ''}<button class="list-row__open" type="button" data-venue="${venue.id}">${venue.name}</button></h2>
        <p class="list-row__facts">${factsMarkup(row)}</p>
        <p class="list-row__facts">${openMarkup(row)}</p>
        <p class="list-row__match">${matchMarkup(row)}</p>
      </div>
    </li>`;
}

/**
 * Build the "show more" block under the rows.
 * @returns {string} The button and a count of what is shown, or nothing when every row is on screen.
 */
function moreMarkup() {
  /** @type {number} */
  const total = current.listed.length;
  if (total <= shown) return '';
  return html`
    <div class="list-more" data-part="more">
      <button class="btn btn--block" type="button" data-act="more">${tn('list.more', Math.min(PAGE, total - shown))}</button>
      <p class="list-fine">${t('list.shown', { shown, total })}</p>
    </div>`;
}

/**
 * Build the closing note about the places the listing marks as unfit (diet:vegan=no for a
 * vegan profile): with 只看我能吃 on how many were left out, with 看全部 how many of the rows are grey on the map.
 * @returns {string} The note with its button, or nothing when no place is marked so.
 */
function leftOutMarkup() {
  /** @type {number} */
  const none = current.rows.filter((row) => row.fit.level === 'no').length;
  if (!none) return '';
  if (state.mine) {
    return html`
    <div class="list-left">
      <p>${tn('list.left.realMine', none)}</p>
      <button class="btn" type="button" data-act="show-all">${t('scope.all')}</button>
    </div>`;
  }
  return html`
    <div class="list-left">
      <p>${tn('list.left.realAll', none)}</p>
      <button class="btn" type="button" data-act="only-mine">${t('scope.onlyMaybe')}</button>
    </div>`;
}

/**
 * Work out why the list is empty and which way out to offer.
 * The other ways out stay where they always are: the search field, the filter button and "改忌口" above the list.
 * @returns {EmptyCase} A veggie face, one sentence that names the cause, and the one action that helps most.
 */
function emptyCase() {
  /** @type {string} */
  const query = state.query.trim();
  /** @type {Filters} */
  const filters = cleanFilters(state.filters);
  /** @type {string[]} */
  const names = filterNames(filters);
  if (!data.venues.length) return { face: 'radish', text: t('list.empty.noData'), main: null };
  if (current.rows.length > 0) {
    /** @type {string} */
    const text = tn('list.empty.realNone', current.rows.length);
    return { face: 'avocado', text, main: { act: 'show-all', label: tn('list.empty.showAll', current.rows.length) } };
  }
  if (query && names.length) {
    /** @type {number} */
    const byFilters = countWith(query, NO_FILTERS);
    /** @type {number} */
    const bySearch = countWith('', filters);
    /** @type {string} */
    const text = tn('list.empty.both', names.length, { query: quote(query) });
    if (!byFilters && !bySearch) return { face: 'corn', text, main: { act: 'clear-both', label: t('list.empty.clearBoth') } };
    if (byFilters >= bySearch) return { face: 'corn', text, main: { act: 'clear-filters', label: tn('list.empty.clearFiltersSee', byFilters) } };
    return { face: 'corn', text, main: { act: 'clear-search', label: tn('list.empty.clearSearchSee', bySearch) } };
  }
  if (query) return { face: 'mushroom', text: t('list.empty.query', { query: quote(query) }), main: { act: 'clear-search', label: t('filters.clearSearch') }, tries: cuisineTries() };
  if (names.length) {
    return {
      face: 'pea',
      text: names.length <= 3 ? t('list.empty.picked', { names: quote(names.join(listSep())) }) : tn('list.empty.pickedMany', names.length),
      main: { act: 'clear-filters', label: t('filters.reset') },
    };
  }
  return { face: 'radish', text: t('list.empty.real'), main: null };
}

/**
 * Build the empty state of the list.
 * @returns {string} A veggie face, one sentence and one action.
 */
function emptyMarkup() {
  /** @type {EmptyCase} */
  const found = emptyCase();
  /** @type {string[]} */
  const tries = found.tries || [];
  return html`
    <div class="empty list-empty">
      <span class="avatar list-empty__face" aria-hidden="true">${raw(avatar(found.face, 1, FACE_SIZE))}</span>
      <h2 class="list-empty__text">${found.text}</h2>
      ${found.main ? html`<button class="btn btn--primary" type="button" data-act="${found.main.act}">${found.main.label}</button>` : ''}
      ${tries.length ? html`<div class="list-tries" role="group" aria-labelledby="list-tries-title">
        <p class="list-fine" id="list-tries-title">${t('list.tries.real')}</p>
        <div class="list-tries__chips">${tries.map((cuisine) => html`<button class="chip chip--flat" type="button" data-act="try" data-query="${cuisine}">${cuisine}</button>`)}</div>
      </div>` : ''}
    </div>`;
}

/**
 * Build everything under the header: rows, the "show more" block, the closing note and the footnote.
 * @returns {string} The markup of the list body.
 */
function bodyMarkup() {
  if (!current.listed.length) return emptyMarkup();
  return html`
    <ul class="list-rows" data-part="rows">${current.listed.slice(0, shown).map(rowMarkup)}</ul>
    ${moreMarkup()}
    ${leftOutMarkup()}
    <p class="list-fine list-foot">${raw(footMarkup())}</p>`;
}

/**
 * Build the footnote of the list: where the venues come from, which clock the open states use, how walks are judged.
 * @returns {string} Markup of the line.
 */
function footMarkup() {
  /** @type {string} */
  const day = data.meta.osm && data.meta.osm.base ? data.meta.osm.base.slice(0, 10) : '';
  /** @type {Filters} */
  const filters = cleanFilters(state.filters);
  /** @type {number} */
  const unknown = filters.openNow
    ? data.venues.filter((venue) => openState(venue).unknown && passesFilters(venue, state.query, { ...filters, openNow: false }) && (!state.mine || mineKeeps(venue))).length
    : current.rows.filter((row) => row.open.unknown).length;
  /** @type {string} */
  const unknownNote = unknown ? (filters.openNow ? tn('list.foot.unknownOut', unknown) : tn('list.foot.unknownIn', unknown)) : '';
  return html`${pendingFootMarkup(filters)}${t('list.foot.data')} <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors<span class="sr-only">${t('a11y.copyright')}</span></a> (ODbL)${day ? t('list.foot.day', { day }) : ''}${t('list.foot.clock', { clock: clockWords(nowParis()), unknown: unknownNote })}${t(state.walkNet ? 'list.foot.walkStreets' : 'list.foot.walkStraightReal')}`;
}

/**
 * Mark the view switch for the current sheet position and hide it on desktop, where map and list sit side by side.
 * "列表" is marked while the sheet is fully open, "地图" at the other two heights, where the map is in view (pressing
 * it at half height still lowers the sheet to show more map).
 * @returns {void}
 */
function syncSwitch() {
  /** @type {HTMLElement | null} */
  const box = root ? qs('[data-part="switch"]', root) : null;
  if (!box) return;
  box.hidden = isDesktop();
  /** @type {string} */
  const shown = state.sheet === 'full' ? 'full' : 'peek';
  for (const button of qsa('button', box)) button.setAttribute('aria-pressed', String(button.dataset.sheet === shown));
}

/**
 * Write the result into the heading ("我能吃的 86 家" with 只看我能吃 on, "附近 120 家" with 看全部 on), name the switch
 * of the profile line after what it does next, and pop the number when it changed.
 * @returns {void}
 */
function drawTitle() {
  /** @type {HTMLElement | null} */
  const title = root ? qs('[data-part="title"]', root) : null;
  /** @type {HTMLElement | null} */
  const lead = title ? qs('[data-part="lead"]', title) : null;
  /** @type {HTMLElement | null} */
  const num = title ? qs('[data-part="num"]', title) : null;
  if (!title || !lead || !num) return;
  /** @type {string} */
  const next = String(current.listed.length);
  /** @type {boolean} */
  const changed = num.textContent !== '' && num.textContent !== next;
  /** @type {{lead: string, toggle: string}} */
  const words = scopeWords(Boolean(state.mine));
  lead.textContent = words.lead;
  num.textContent = next;
  /** @type {HTMLElement | null} */
  const unit = qs('[data-part="unit"]', title);
  if (unit) unit.textContent = t('list.unit', { count: current.listed.length });
  /** @type {HTMLElement | null} */
  const scope = root ? qs('[data-part="scope"]', root) : null;
  if (scope) scope.textContent = words.toggle;
  title.classList.toggle('is-mine', Boolean(state.mine));
  /** @type {HTMLElement | null} */
  const split = qs('[data-part="split"]', title);
  if (split) {
    /* most of the list is places with options, where the dishes are to be asked: say how many
       are settled by their tags, so "可能适合" does not read as a promise */
    /** @type {number} */
    const sure = current.listed.filter((row) => row.fit.level === 'fits').length;
    /** @type {number} */
    const pending = current.listed.filter((row) => isPending(row.venue)).length;
    /** @type {boolean} */
    const show = current.listed.length > 0;
    split.hidden = !show;
    mount(split, show ? html`<span class="list-head__part">${tn('list.split.sure', sure)}</span> · <span class="list-head__part">${tn('list.split.ask', current.listed.length - sure - pending)}</span>${pending ? html` · <span class="list-head__part">${tn('list.split.pending', pending)}</span>` : ''}` : '');
  }
  if (changed) pop(num);
}

/**
 * Draw the list for the current search, filters, sort and profile, starting again from the first page.
 * @param {boolean} [keepPage] True to keep the rows shown so far (a redraw for the new minute of the Paris clock).
 * @returns {void}
 */
function render(keepPage = false) {
  if (!root) return;
  current = results();
  if (!keepPage) shown = PAGE;
  dirty = false;
  announceHover(null);
  /** @type {HTMLElement | null} */
  const profile = qs('[data-part="profile"]', root);
  /** @type {HTMLElement | null} */
  const diet = qs('[data-part="diet"]', root);
  /** @type {HTMLSelectElement | null} */
  const sort = /** @type {HTMLSelectElement | null} */ (qs('[data-part="sort"]', root));
  /** @type {HTMLElement | null} */
  const body = qs('[data-part="body"]', root);
  drawTitle();
  /** @type {string} */
  const line = profileLine(state.profile);
  if (profile) profile.textContent = line;
  if (diet) {
    diet.title = line;
    diet.setAttribute('aria-label', dietLineLabel(line));
  }
  if (sort) sort.value = sortInUse();
  if (body) mount(body, bodyMarkup());
}

/**
 * Scroll the panel back to the top of the list.
 * @returns {void}
 */
function resetScroll() {
  /** @type {HTMLElement | null} */
  const body = qs('#panel-body');
  if (body && active) body.scrollTop = 0;
}

/**
 * Move keyboard focus to an element of the list without scrolling the panel (the list keeps its own scroll position).
 * @param {HTMLElement} node The element to focus.
 * @returns {void}
 */
function holdFocus(node) {
  node.focus({ preventScroll: true });
}

/**
 * Move keyboard focus to the list heading.
 * @returns {void}
 */
function focusTitle() {
  /** @type {HTMLElement | null} */
  const title = root ? qs('[data-part="title"]', root) : null;
  if (title) holdFocus(title);
}

/**
 * Add the next page of rows under the ones on screen and move focus to the first new row.
 * @returns {void}
 */
function showMore() {
  /** @type {HTMLElement | null} */
  const list = root ? qs('[data-part="rows"]', root) : null;
  /** @type {HTMLElement | null} */
  const more = root ? qs('[data-part="more"]', root) : null;
  if (!list) return;
  /** @type {VenueRow[]} */
  const next = current.listed.slice(shown, shown + PAGE);
  shown += next.length;
  list.insertAdjacentHTML('beforeend', String(html`${next.map(rowMarkup)}`));
  if (more) more.outerHTML = String(moreMarkup());
  /** @type {HTMLElement | null} */
  const first = next.length ? qs(`.list-row__open[data-venue="${CSS.escape(next[0].venue.id)}"]`, list) : null;
  if (first) first.focus({ preventScroll: true });
}

/**
 * Run the action of a button in the list.
 * @param {string} act The action name from the button's data-act attribute.
 * @param {HTMLElement} button The button that was pressed; a suggested search carries its text.
 * @returns {void}
 */
function runAction(act, button) {
  if (act === 'profile') {
    openOverlay('profile');
    return;
  }
  if (act === 'card') {
    button.focus({ preventScroll: true }); /* a browser that does not focus a clicked button still gets the focus back here */
    openOverlay('card');
    return;
  }
  if (act === 'more') {
    showMore();
    return;
  }
  if (act === 'hint-close') {
    hintShut = true;
    /** @type {HTMLElement | null} */
    const hint = root ? qs('[data-part="hint"]', root) : null;
    if (hint) hint.remove();
    focusTitle();
    return;
  }
  if (act === 'scope') {
    set({ mine: !state.mine });
    return;
  }
  if (act === 'show-all') set({ mine: false });
  if (act === 'only-mine') set({ mine: true });
  if (act === 'clear-search') set({ query: '' });
  if (act === 'clear-filters') set({ filters: cleanFilters(null) });
  if (act === 'clear-both') set({ query: '', filters: cleanFilters(null) });
  if (act === 'try') set({ query: button.dataset.query || '' });
  focusTitle();
}

/**
 * Find the venue row an event happened in.
 * @param {EventTarget | null} target The target of the event.
 * @returns {string | null} The id of the venue of that row, or null when the event was outside the rows.
 */
function rowIdOf(target) {
  /** @type {HTMLElement | null} */
  const row = target instanceof Element ? /** @type {HTMLElement | null} */ (target.closest('.list-row')) : null;
  return row ? row.dataset.id || null : null;
}

/**
 * Read how long the sheet takes to move between its heights, from the look's motion token.
 * @returns {number} Milliseconds; 0 when motion is reduced.
 */
function sheetMoveTime() {
  if (reducedMotion()) return 0;
  /** @type {string} */
  const value = getComputedStyle(document.documentElement).getPropertyValue('--t-sheet').trim();
  /** @type {number} */
  const amount = parseFloat(value);
  if (!Number.isFinite(amount)) return 320;
  return value.endsWith('ms') ? amount : amount * 1000;
}

/**
 * Scroll the panel just enough that a focused row shows whole between the top of the panel and the dock
 * (on desktop, the bottom edge of the panel). Only the panel moves, never the app around it.
 * @param {HTMLElement} part The focused part of the row (its name button).
 * @returns {void}
 */
function showRow(part) {
  /** @type {HTMLElement | null} */
  const row = /** @type {HTMLElement | null} */ (part.closest('.list-row'));
  /** @type {Element | null} */
  const body = root ? root.closest('#panel-body') : null;
  if (!row || !(body instanceof HTMLElement)) return;
  /** @type {DOMRect} */
  const box = row.getBoundingClientRect();
  /** @type {DOMRect} */
  const frame = body.getBoundingClientRect();
  /** @type {HTMLElement | null} */
  const dock = qs('#dock');
  /** @type {number} */
  const bottom = Math.min(frame.bottom, dock ? dock.getBoundingClientRect().top : Infinity, window.innerHeight) - 16;
  /** @type {number} */
  const top = frame.top + 8;
  /** @type {number} */
  let delta = box.bottom > bottom ? box.bottom - bottom : 0;
  if (box.top - delta < top) delta = box.top - top;
  if (Math.abs(delta) >= 1) body.scrollBy({ top: delta, behavior: reducedMotion() ? 'auto' : 'smooth' });
}

/**
 * Bring the peeking sheet up to half height for a keyboard user who reached the rows, then show the focused row whole.
 * While the sheet moves, its body already has the new height but still reaches below the screen, and scroll room
 * asked for around a row would make the browser scroll the whole app; so rows ask for none until the sheet has
 * settled (the end of its move, or a little after the move's time when no end is reported).
 * @returns {void}
 */
function riseForKeyboard() {
  if (!root) return;
  /** @type {HTMLElement} */
  const node = root;
  /** @type {HTMLElement | null} */
  const panel = qs('#panel');
  /**
   * Settle once the move of the sheet itself has ended (not a transition of something inside it).
   * @type {(event: TransitionEvent) => void}
   */
  const onEnd = (event) => {
    if (event.target === panel && event.propertyName === 'transform') settle();
  };
  /**
   * Finish the rise of the list once the sheet has arrived (or the wait is over).
   * @type {() => void}
   */
  const settle = () => {
    window.clearTimeout(riseTimer);
    if (panel) panel.removeEventListener('transitionend', onEnd);
    node.classList.remove('list-view--rising');
    /** @type {Element | null} */
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.classList.contains('list-row__open') && node.contains(focused)) showRow(focused);
  };
  node.classList.add('list-view--rising');
  if (panel) panel.addEventListener('transitionend', onEnd);
  setSheet('half');
  window.clearTimeout(riseTimer);
  riseTimer = window.setTimeout(settle, reducedMotion() ? 0 : sheetMoveTime() + 400);
}

/**
 * Attach the listeners of the list.
 * @param {HTMLElement} node The root element of the list view.
 * @returns {void}
 */
function wire(node) {
  on(node, 'click', '[data-venue]', (_event, button) => {
    openerId = button.dataset.venue || null;
    if (openerId) showVenue(openerId);
  });
  on(node, 'click', '[data-act]', (_event, button) => runAction(button.dataset.act || '', button));
  on(node, 'click', '[data-sheet]', (_event, button) => setSheet(/** @type {'peek' | 'full'} */ (button.dataset.sheet)));
  on(node, 'change', '[data-part="sort"]', (_event, select) => set({ sort: /** @type {'distance' | 'fit' | 'name'} */ (/** @type {HTMLSelectElement} */ (select).value) }));
  node.addEventListener('pointerover', (event) => {
    if (event.pointerType !== 'touch') announceHover(rowIdOf(event.target));
  });
  node.addEventListener('pointerleave', () => announceHover(null));
  node.addEventListener('focusin', (event) => {
    /** @type {string | null} */
    const id = rowIdOf(event.target);
    announceHover(id);
    /** @type {EventTarget | null} */
    const target = event.target;
    if (!id || !(target instanceof HTMLElement) || !target.matches(':focus-visible')) return;
    /* a row reached with the keyboard while the sheet only peeks would sit under the dock: bring the list up */
    if (!isDesktop() && state.sheet === 'peek') riseForKeyboard();
    /* the scroll margin in list.css fits a usual row; a taller one (search line plus a line of tags) is shown whole
       once the browser has brought it into view */
    else if (!node.classList.contains('list-view--rising')) {
      window.requestAnimationFrame(() => {
        if (document.activeElement === target) showRow(target);
      });
    }
  });
  node.addEventListener('focusout', (event) => {
    if (!rowIdOf(event.relatedTarget)) announceHover(null);
  });
}

/**
 * Build the list view once.
 * @param {HTMLElement} node The root element of the list view.
 * @returns {void}
 */
function mountList(node) {
  root = node;
  node.classList.add('list-view');
  mount(node, headMarkup());
  wire(node);
}

/**
 * Show the list: redraw it when the results changed while it was hidden, and put focus back where the user left it.
 * @returns {void}
 */
function show() {
  /** @type {boolean} */
  const returning = started && !active;
  /** @type {boolean} */
  const stale = dirty;
  active = true;
  if (stale) {
    render();
    queueMicrotask(resetScroll);
  }
  syncSwitch();
  if (!returning) return;
  /** @type {Element | null} */
  const focused = document.activeElement;
  /** @type {HTMLElement | null} */
  const topbar = qs('#topbar');
  /** @type {HTMLElement | null} */
  const opener = !stale && openerId && root ? qs(`.list-row__open[data-venue="${CSS.escape(openerId)}"]`, root) : null;
  openerId = null;
  if (topbar && focused && topbar.contains(focused)) return;
  if (opener) holdFocus(opener);
  else focusTitle();
}

/**
 * Note that the list is hidden and clear the hover mark on the map.
 * @returns {void}
 */
function hide() {
  active = false;
  announceHover(null);
}

/**
 * React to state changes: redraw when the results change, keep the view switch in step with the sheet.
 * @param {Set<string>} keys Names of the changed state keys.
 * @returns {void}
 */
function onState(keys) {
  if (keys.has('sheet')) syncSwitch();
  if (!['query', 'filters', 'mine', 'sort', 'profile', 'walkNet', 'here'].some((key) => keys.has(key))) return;
  if (!active) {
    dirty = true;
    return;
  }
  render();
  /* the street network only changes the walking times: the reader keeps their place */
  if (!(keys.size === 1 && keys.has('walkNet'))) resetScroll();
}

/**
 * Follow the Paris clock of the real venues: open states change with the minute. A list on screen is drawn again in
 * place (same rows shown, same scroll, the focused row keeps the focus when it is still there); a hidden one later.
 * @returns {void}
 */
function onMinute() {
  if (!active || !root) {
    dirty = true;
    return;
  }
  /** @type {HTMLElement | null} */
  const body = qs('#panel-body');
  /** @type {number} */
  const top = body ? body.scrollTop : 0;
  /** @type {Element | null} */
  const focused = document.activeElement;
  /** @type {string} */
  const focusId = focused instanceof HTMLElement && root.contains(focused) ? focused.dataset.venue || '' : '';
  render(true);
  if (body) body.scrollTop = top;
  /** @type {HTMLElement | null} */
  const again = focusId ? qs(`.list-row__open[data-venue="${CSS.escape(focusId)}"]`, root) : null;
  if (again) holdFocus(again);
}

/**
 * Register the list screen.
 * @returns {void}
 */
export function init() {
  subscribe(onState);
  document.addEventListener('vm:minute', onMinute);
  onLayout(syncSwitch);
  registerScreen('list', { mount: mountList, show, hide });
  started = true;
}

/**
 * Build the part of the footnote on the new places of Overture, while 也显示待确认的新店 is on: where they come from,
 * under which licences, and that nobody has confirmed them.
 * @param {Filters} filters The filters in use.
 * @returns {string} The sentences, or nothing while the switch is off.
 */
function pendingFootMarkup(filters) {
  if (!filters.pending || !data.newPlaces.length) return '';
  return html`${t('list.pending.lead')}<a href="https://docs.overturemaps.org/" target="_blank" rel="noopener">Overture Maps Foundation<span class="sr-only">${t('a11y.external')}</span></a>${t('list.pending.tail')}`;
}
