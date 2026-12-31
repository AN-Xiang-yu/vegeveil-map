/**
 * The meal planner's layer in the sheet (view "plan"): a text field (with dictation where the browser has speech
 * recognition), the request as editable chips (a guessed slot is dashed and marked ≈), and up to three plans drawn
 * on the map at once (js/map-plans.js) with A | B | C tabs; a swipe on the card or a tap on a ghost route changes the
 * focus. The plan cards are written by js/ui/plan-card.js from the facts of js/planner/. Homes are set up here, as a
 * stop and the minutes on foot from it (js/planner/homes.js). Esc and the phone's Back close this layer only
 * (js/shell.js). Labelled everywhere as plans computed from rules and data: no model, no network service.
 */
import { data, state, set, subscribe, venueOf, nowParis, dietFit, eatCount, hereIsReal, setHere } from '../store.js';
import { t, formatMinutes, formatNumber } from '../i18n.js';
import { html, raw, mount, on, qs, qsa } from '../dom.js';
import { icon } from '../icons.js';
import { registerScreen, registerOverlay, openOverlay, openPlanner, closePlanner, showVenue, setSheet, isDesktop, toast } from '../shell.js';
import { askPlanner } from '../transit-client.js';
import { journeyLines, pathLines, metersText } from '../nav.js';
import { walkRoute } from '../walk-route.js';
import { siteNotice } from '../site-facts.js';
import { foldWord } from '../search-words.js';
import { askPosition } from './venue-nav.js';
import { saveVenue } from './places.js';
import { parseIntent, chipIntent } from '../planner/intent-rules.js';
import { makePlans } from '../planner/planner.js';
import { plannerData, plannerInput, parseContext } from '../planner/context.js';
import { readHomes, writeHomes, addHome, removeHome, clearHomes, HOMES_MAX, WALK_LIMIT } from '../planner/homes.js';
import { rankingLines, plannerLabel, cuisineText, clockText } from '../planner/plan-text.js';
import { planMarkup, resultHead } from './plan-card.js';

/**
 * @typedef {import('../planner/intent-rules.js').Intent} Intent
 * @typedef {import('../planner/planner.js').PlanResult} PlanResult
 * @typedef {import('../planner/planner.js').Plan} Plan
 * @typedef {import('../planner/leave-by.js').Home} Home
 * @typedef {{slot: string, text: string, guessed: boolean, act: string}} Chip One chip of the request.
 * @typedef {{name: string, lon: number, lat: number, meters?: number}} StopChoice A stop offered for a home.
 * @typedef {{open: boolean, query: string, found: StopChoice[], stop: StopChoice | null, walk: number, label: string,
 *   note: string}} HomeDraft The home being set up.
 */

/** How long the text waits after the last key before the chips follow it (ms). @type {number} */
const PARSE_DELAY = 250;
/** The most stations listed for a search. @type {number} */
const STATIONS_SHOWN = 6;
/** A swipe moves the focus after this many pixels across. @type {number} */
const SWIPE_PX = 48;

/** The view's root once mounted. @type {HTMLElement | null} */
let root = null;
/** What the layer holds. @type {{text: string, intent: Intent | null, result: PlanResult | null, focus: number, busy: boolean,
 *   failed: boolean, took: number, homes: Home[], draft: HomeDraft, listening: boolean, ask: number}} */
const view = {
  text: '',
  intent: null,
  result: null,
  focus: 0,
  busy: false,
  failed: false,
  took: 0,
  homes: [],
  draft: { open: false, query: '', found: [], stop: null, walk: 5, label: '', note: '' },
  listening: false,
  ask: 0,
};
/** The planner's files once read. @type {import('../planner/context.js').PlannerData | null} */
let files = null;
/** The timer of the chips following the text. @type {number} */
let parseTimer = 0;
/** The speech recognition running, if any. @type {any} */
let recognition = null;

/**
 * Read a file of the app.
 * @param {string} path The path.
 * @returns {Promise<unknown>} The parsed file, or null.
 */
function loadFile(path) {
  return fetch(path).then((response) => (response.ok ? response.json() : null)).catch(() => null);
}

/**
 * Read the planner's files (once).
 * @returns {Promise<import('../planner/context.js').PlannerData>} The files.
 */
async function ensureFiles() {
  if (!files) files = await plannerData(loadFile, (message) => askPlanner(message));
  return files;
}

/**
 * Give the speech recognition of the browser, when it has one (not in Android's WebView).
 * @returns {any} The constructor, or null.
 */
export function speechRecognition() {
  if (typeof window === 'undefined') return null;
  /** @type {any} */
  const host = /** @type {any} */ (window);
  return host.SpeechRecognition || host.webkitSpeechRecognition || null;
}

/**
 * Give the parser's context now.
 * @returns {import('../planner/intent-rules.js').ParseContext} The context (names known once the files are read).
 */
function context() {
  return files ? parseContext(files, nowParis()) : { clock: nowParis().minutes, year: nowParis().date.year };
}

/**
 * Turn an intent into the chips shown for it: what was understood, each editable, the guessed ones marked; then the
 * chips that add a slot.
 * @param {Intent} intent The intent.
 * @param {Home[]} homes The saved homes.
 * @returns {{chips: Chip[], adds: Chip[]}} The chips and the add chips.
 */
export function chipsOf(intent, homes) {
  /** @type {Chip[]} */
  const chips = [];
  /** @type {(slot: string) => boolean} */
  const guess = (slot) => intent.guessed.includes(slot);
  /** @type {string} */
  let time = '';
  if (intent.when.kind === 'now') time = t('planner.slot.now');
  else if (intent.when.kind === 'at' && Number.isFinite(intent.when.minutes)) time = t('planner.slot.at', { time: clockText(Number(intent.when.minutes)) });
  if (intent.when.dayOffset === 1) time = `${t('planner.slot.tomorrow')} ${time}`.trim();
  chips.push({ slot: 'meal', text: [t(`planner.slot.meal.${intent.meal}`), time].filter(Boolean).join(' · '), guessed: guess('meal') || guess('when'), act: 'meal' });
  /** @type {import('../planner/intent-rules.js').Area} */
  const area = intent.area;
  /** @type {string} */
  const where = area.kind === 'arr' ? t('planner.slot.area.arr', { arr: area.arr }) : area.kind !== 'near' ? t('planner.slot.area.named', { name: area.name }) : intent.walkMinutes ? t('planner.slot.area.walk', { minutes: formatMinutes(intent.walkMinutes) }) : t('planner.slot.area.here');
  chips.push({ slot: 'area', text: where, guessed: guess('area'), act: area.kind === 'near' && !intent.walkMinutes ? '' : 'area' });
  if (intent.cuisine) chips.push({ slot: 'cuisine', text: cuisineText(intent.cuisine), guessed: false, act: 'cuisine' });
  if (intent.diet.base === 'vegan') chips.push({ slot: 'vegan', text: t('planner.slot.diet.vegan'), guessed: false, act: 'vegan' });
  if (intent.diet.noAlliums) chips.push({ slot: 'noAlliums', text: t('planner.slot.diet.noAlliums'), guessed: false, act: 'noAlliums' });
  if (intent.diet.noAlcohol) chips.push({ slot: 'noAlcohol', text: t('planner.slot.diet.noAlcohol'), guessed: false, act: 'noAlcohol' });
  if (intent.party > 1) chips.push({ slot: 'party', text: t('planner.slot.party', { n: formatNumber(intent.party), count: intent.party }), guessed: guess('party'), act: 'party' });
  if (intent.home) {
    /** @type {Home[]} */
    const used = homes.slice(0, intent.twoHomes ? 2 : 1);
    /** @type {string} */
    const text = !used.length ? t('planner.slot.noHome') : used.length > 1 ? t('planner.slot.homes', { names: used.map(homeName).join(' + ') }) : t('planner.slot.home', { name: homeName(used[0]) });
    chips.push({ slot: 'home', text, guessed: false, act: 'home' });
    if (intent.homeBy !== null) chips.push({ slot: 'homeBy', text: t('planner.slot.homeBy', { time: clockText(intent.homeBy) }), guessed: false, act: 'homeBy' });
  }
  if (intent.park) chips.push({ slot: 'park', text: t('planner.slot.park'), guessed: false, act: 'park' });
  if (intent.budget !== null) chips.push({ slot: 'budget', text: t('planner.slot.budget', { budget: formatNumber(intent.budget) }), guessed: false, act: 'budget' });
  /** @type {Chip[]} */
  const adds = [];
  if (!intent.home) adds.push({ slot: 'addHome', text: t('planner.slot.addHome'), guessed: false, act: 'addHome' });
  if (!intent.park) adds.push({ slot: 'addPark', text: t('planner.slot.addPark'), guessed: false, act: 'addPark' });
  if (intent.party < 2) adds.push({ slot: 'addTwo', text: t('planner.slot.addTwo'), guessed: false, act: 'addTwo' });
  return { chips, adds };
}

/**
 * Name a home as the chips and cards do.
 * @param {Home} home The home.
 * @returns {string} Its name, or 家 / 另一个家.
 */
export function homeName(home) {
  return home.label || (home.id === 'P2' ? t('planner.home.otherName') : t('planner.home.defaultName'));
}

/**
 * Change the intent from a chip: the meal goes round dinner, lunch, brunch; a slot is taken away; an add chip adds it.
 * @param {Intent} intent The intent.
 * @param {string} act The chip's act.
 * @param {Home[]} homes The saved homes.
 * @returns {Intent} The new intent.
 */
export function editIntent(intent, act, homes) {
  /** @type {Intent} */
  const next = { ...intent, diet: { ...intent.diet }, guessed: [...intent.guessed] };
  /** @type {(slot: string) => void} */
  const known = (slot) => {
    next.guessed = next.guessed.filter((item) => item !== slot);
  };
  if (act === 'meal') {
    /** @type {Array<Intent['meal']>} */
    const order = ['dinner', 'lunch', 'brunch'];
    next.meal = order[(order.indexOf(intent.meal) + 1) % order.length];
    next.when = { kind: 'meal', guessed: false };
    known('meal');
    known('when');
  } else if (act === 'area') {
    next.area = { kind: 'near', label: '' };
    next.walkMinutes = null;
    known('area');
  } else if (act === 'cuisine') next.cuisine = '';
  else if (act === 'vegan') next.diet.base = '';
  else if (act === 'noAlliums') next.diet.noAlliums = false;
  else if (act === 'noAlcohol') next.diet.noAlcohol = false;
  else if (act === 'party') {
    next.party = 1;
    next.twoHomes = false;
    known('party');
  } else if (act === 'home') {
    next.home = false;
    next.homeBy = null;
    next.twoHomes = false;
  } else if (act === 'homeBy') next.homeBy = null;
  else if (act === 'park') next.park = false;
  else if (act === 'budget') next.budget = null;
  else if (act === 'addHome') next.home = true;
  else if (act === 'addPark') next.park = true;
  else if (act === 'addTwo') {
    next.party = 2;
    known('party');
  }
  next.twoHomes = next.home && next.party >= 2 && homes.length >= 2 ? true : next.twoHomes && next.home;
  return next;
}

/**
 * Build the layer.
 * @returns {string} The markup.
 */
function layerMarkup() {
  /** @type {boolean} */
  const mic = Boolean(speechRecognition());
  return html`<div class="plan">
    <header class="plan__head">
      <div class="plan__titles">
        <h1 class="title-m" id="plan-title" tabindex="-1">${t('planner.title')}</h1>
        <p class="plan__label">${plannerLabel()}</p>
      </div>
      <button class="icon-btn plan__close" type="button" data-plan="close" aria-label="${t('planner.close')}">${raw(icon('close', { size: 22 }))}</button>
    </header>
    <form class="plan__ask" data-plan="ask" autocomplete="off">
      <label class="sr-only" for="plan-text">${t('planner.inputLabel')}</label>
      <input class="field plan__text" id="plan-text" type="text" enterkeyhint="go" maxlength="300" placeholder="${t('planner.input')}" value="${view.text}">
      ${mic ? html`<button class="icon-btn plan__mic" type="button" data-plan="mic" aria-pressed="${String(view.listening)}" aria-label="${view.listening ? t('planner.micStop') : t('planner.mic')}">${raw(icon('chat', { size: 20 }))}</button>` : ''}
    </form>
    <div class="plan__intent" data-part="intent"></div>
    <div class="plan__home" data-part="home"></div>
    <div class="plan__results" data-part="results" aria-live="polite"></div>
  </div>`;
}

/**
 * Draw the chips of the request and the plan button.
 * @returns {void}
 */
function drawIntent() {
  /** @type {HTMLElement | null} */
  const box = root ? qs('[data-part="intent"]', root) : null;
  if (!box) return;
  if (!view.intent) {
    mount(box, '');
    return;
  }
  /** @type {{chips: Chip[], adds: Chip[]}} */
  const made = chipsOf(view.intent, view.homes);
  mount(box, html`<p class="plan__small">${t('planner.understood')} · ${t('planner.chipsHint')}</p>
    <ul class="plan-slots">${made.chips.map((chip) => html`<li><button class="plan-slot" type="button" data-slot="${chip.act}" data-guessed="${String(chip.guessed)}" ${chip.act ? '' : raw('disabled')} aria-label="${chip.guessed ? t('planner.slot.guessed', { what: chip.text }) : chip.act && chip.act !== 'meal' && chip.act !== 'home' ? t('planner.slot.remove', { what: chip.text }) : chip.text}">${chip.guessed ? html`<span class="plan-slot__guess" aria-hidden="true">≈</span>` : ''}<span>${chip.text}</span>${chip.act && chip.act !== 'meal' && !(chip.act === 'home' && !view.homes.length) ? raw(icon('close', { size: 14, cls: 'plan-slot__x' })) : ''}</button></li>`)}
    ${made.adds.map((chip) => html`<li><button class="plan-slot plan-slot--add" type="button" data-slot="${chip.act}">${chip.text}</button></li>`)}</ul>
    <div class="plan__go">
      <button class="btn btn--primary plan__make" type="button" data-plan="make" ${view.busy ? raw('disabled') : ''}>${view.busy ? t('planner.working') : t('planner.go')}</button>
      <button class="btn btn--line plan__homes-btn" type="button" data-plan="homes" aria-expanded="${String(view.draft.open)}">${raw(icon('pin', { size: 18 }))}<span>${t('planner.home.manage')}</span></button>
    </div>`);
}

/**
 * Draw the home setup: the saved homes, the station search, the nearest stop to the position, the walk minutes.
 * @returns {void}
 */
function drawHome() {
  /** @type {HTMLElement | null} */
  const box = root ? qs('[data-part="home"]', root) : null;
  if (!box) return;
  /** @type {HomeDraft} */
  const draft = view.draft;
  if (!draft.open) {
    mount(box, '');
    return;
  }
  /** @type {boolean} */
  const second = view.homes.length === 1;
  mount(box, html`<section class="plan-home" aria-labelledby="plan-home-title">
    <h2 class="section-title" id="plan-home-title">${t('planner.home.title')}</h2>
    <p class="plan__small">${t('planner.home.why')}</p>
    ${view.homes.length ? html`<ul class="plan-home__list" aria-label="${t('planner.home.list')}">${view.homes.map((home) => html`<li><span>${t('planner.home.entry', { name: homeName(home), stop: home.stop.name, minutes: formatMinutes(home.walk) })}</span>
      <button class="btn btn--line plan-home__del" type="button" data-home-del="${home.id}">${t('planner.home.deleteOne', { name: homeName(home) })}</button></li>`)}</ul>` : ''}
    ${view.homes.length < HOMES_MAX ? html`
      ${second ? html`<p class="plan-home__notice" role="note">${t('planner.home.secondNotice')}</p>` : ''}
      <label class="plan-home__field"><span>${t('planner.home.search')}</span><input class="field" type="search" data-home="query" value="${draft.query}" autocomplete="off"></label>
      <button class="btn btn--line" type="button" data-home="here">${raw(icon('locate', { size: 18 }))}<span>${t('planner.home.here')}</span></button>
      ${draft.note ? html`<p class="plan__small" role="status">${draft.note}</p>` : ''}
      ${draft.found.length ? html`<ul class="plan-home__found">${draft.found.map((stop, i) => html`<li><button class="plan-slot" type="button" data-home-pick="${i}" aria-pressed="${String(Boolean(draft.stop && draft.stop.name === stop.name))}">${stop.name}</button></li>`)}</ul>` : draft.query ? html`<p class="plan__small">${t('planner.home.none')}</p>` : ''}
      <label class="plan-home__field"><span>${t('planner.home.walk')}</span><input class="field" type="number" inputmode="numeric" min="0" max="${WALK_LIMIT}" data-home="walk" value="${draft.walk}"></label>
      <label class="plan-home__field"><span>${t('planner.home.name')}</span><input class="field" type="text" maxlength="24" data-home="label" value="${draft.label}" placeholder="${second ? t('planner.home.otherName') : t('planner.home.defaultName')}"></label>
      <div class="plan__go"><button class="btn btn--primary" type="button" data-home="save" ${draft.stop ? '' : raw('disabled')}>${t('planner.home.save')}</button>
      <button class="btn btn--line" type="button" data-home="cancel">${t('planner.home.cancel')}</button></div>` : ''}
    ${view.homes.length ? html`<button class="btn btn--line plan-home__clear" type="button" data-home="clear">${t('planner.home.delete')}</button>` : ''}
  </section>`);
}

/**
 * Draw the results: the notices, what was relaxed, the tabs and the card in focus; and tell the map.
 * @param {boolean} [fresh] True for new plans (the map draws them and fits them); false when only the focus moved.
 * @returns {void}
 */
function drawResults(fresh = true) {
  /** @type {HTMLElement | null} */
  const box = root ? qs('[data-part="results"]', root) : null;
  if (!box) return;
  /** @type {PlanResult | null} */
  const result = view.result;
  if (view.failed) {
    mount(box, html`<p class="plan__note" role="alert">${t('planner.failed')}</p>`);
    tellMap();
    return;
  }
  if (!result) {
    mount(box, '');
    /** @type {HTMLElement | null} */
    const layer = root ? qs('.plan', root) : null;
    if (layer) layer.dataset.results = 'false';
    tellMap();
    return;
  }
  box.dataset.took = String(view.took);
  /** @type {HTMLElement | null} */
  const layer = root ? qs('.plan', root) : null;
  if (layer) layer.dataset.results = String(result.plans.length > 0);
  /** @type {string[]} */
  const names = view.homes.map(homeName);
  /** @type {Plan | undefined} */
  const plan = result.plans[view.focus];
  mount(box, html`${raw(resultHead(result))}
    ${result.plans.length ? html`<div class="plan-tabs" role="tablist" aria-label="${t('planner.tabs')}">${result.plans.map((item, i) => html`<button class="plan-tab" type="button" role="tab" id="plan-tab-${item.key}" aria-controls="plan-card" aria-selected="${String(i === view.focus)}" tabindex="${i === view.focus ? '0' : '-1'}" data-plan-tab="${i}" style="--pin-color: var(--plan-${item.key.toLowerCase()})" aria-label="${t('planner.tabLabel', { key: item.key, label: item.label ? t(`planner.tab.${item.label}`) : '', name: item.venue.name })}"><span class="plan-tab__key">${item.key}</span><span class="plan-tab__label">${item.label ? t(`planner.tab.${item.label}`) : item.venue.name}</span></button>`)}</div>
    ${plan ? raw(planMarkup(plan, result, names)) : ''}
    <button class="plan__rank" type="button" data-plan="ranking">${raw(icon('info', { size: 16 }))}<span>${t('planner.ranking')}</span></button>` : ''}`);
  tellMap(fresh);
}

/**
 * Send the plans to the map (or only the new focus) and the focused venue to the dock.
 * @param {boolean} [fresh] True to send the plans; false to send only the focus.
 * @returns {void}
 */
function tellMap(fresh = true) {
  /** @type {PlanResult | null} */
  const result = view.result;
  /** @type {Plan[]} */
  const plans = result && !view.failed ? result.plans : [];
  /** @type {Plan | undefined} */
  const focused = plans[view.focus];
  document.body.dataset.planFocus = focused ? focused.key : '';
  if (fresh) document.dispatchEvent(new CustomEvent('vm:plans', { detail: { plans: plans.map(planLine), focus: focused ? focused.key : 'A' } }));
  else document.dispatchEvent(new CustomEvent('vm:plan-focus', { detail: { key: focused ? focused.key : 'A' } }));
  set({ planGo: focused ? focused.venue.id : null });
}

/**
 * Give the lines of a plan's way there: its journey, else the walk along the streets, else a straight line.
 * @param {Plan} plan The plan.
 * @returns {import('../map-plans.js').PlanLine} The plan as the map draws it.
 */
function planLine(plan) {
  /** @type {{lon: number, lat: number}} */
  const from = view.result ? view.result.origin : { lon: data.here.lon, lat: data.here.lat };
  /** @type {import('../map-plans.js').Lines} */
  let lines = { type: 'FeatureCollection', features: [] };
  if (plan.journey && !plan.walkOnly && plan.journey.legs.some((leg) => leg.kind === 'ride')) lines = /** @type {any} */ (journeyLines(/** @type {any} */ (plan.journey)));
  else {
    /** @type {{coords: Array<[number, number]>} | null} */
    const walk = walkRoute(from, plan.venue);
    lines = /** @type {any} */ (pathLines(walk ? walk.coords : [[from.lon, from.lat], [plan.venue.lon, plan.venue.lat]]));
    for (const feature of lines.features) feature.properties.kind = 'walk';
  }
  return { key: plan.key, name: plan.venue.name, lon: plan.venue.lon, lat: plan.venue.lat, lines };
}

/**
 * Follow the text: the chips follow a moment after the last key.
 * @returns {void}
 */
function onText() {
  /** @type {HTMLInputElement | null} */
  const field = root ? /** @type {HTMLInputElement | null} */ (qs('#plan-text', root)) : null;
  view.text = field ? field.value : '';
  window.clearTimeout(parseTimer);
  parseTimer = window.setTimeout(() => {
    view.intent = view.text.trim() ? withHomes(parseIntent(view.text, context())) : view.intent;
    drawIntent();
  }, PARSE_DELAY);
}

/**
 * Set twoHomes when two people go home and two homes are saved.
 * @param {Intent} intent The intent.
 * @returns {Intent} The intent.
 */
function withHomes(intent) {
  if (intent.home && intent.party >= 2 && view.homes.length >= 2) intent.twoHomes = true;
  return intent;
}

/**
 * Work the plans out for the intent shown and draw them.
 * @returns {Promise<void>} Resolves when drawn.
 */
async function makeNow() {
  if (!view.intent || view.busy) return;
  /** @type {number} */
  const ask = ++view.ask;
  /** @type {number} */
  const started = performance.now();
  view.busy = true;
  view.failed = false;
  drawIntent();
  try {
    /** @type {import('../planner/context.js').PlannerData} */
    const ready = await ensureFiles();
    if (view.intent.area.kind === 'near' && !hereIsReal()) {
      /** @type {{lon: number, lat: number} | null} */
      const position = await askPosition();
      if (position) setHere(position);
    }
    /** @type {PlanResult} */
    const result = await makePlans(view.intent, plannerInput({ data, state, nowParis, dietFit, eatCount }, ready, view.homes, (message, date) => askPlanner(message, date), (venue, date) => siteNotice(venue, date)));
    if (ask !== view.ask) return;
    view.result = result;
    view.focus = 0;
    view.took = Math.round(performance.now() - started);
    performance.mark('vm-plans-drawn');
  } catch (error) {
    console.warn('[veggie-map] planner failed:', error);
    if (ask !== view.ask) return;
    view.result = null;
    view.failed = true;
  } finally {
    if (ask === view.ask) {
      view.busy = false;
      drawIntent();
      drawResults();
      if (!isDesktop()) setSheet('half');
      /** @type {HTMLElement | null} */
      const first = root ? qs('.plan-tab[aria-selected="true"]', root) : null;
      if (first) first.focus({ preventScroll: true });
    }
  }
}

/**
 * Move the focus to another plan.
 * @param {number} index The plan's index.
 * @returns {void}
 */
function focusPlan(index) {
  if (!view.result || !view.result.plans.length) return;
  /** @type {number} */
  const count = view.result.plans.length;
  view.focus = ((index % count) + count) % count;
  drawResults(false);
  /** @type {HTMLElement | null} */
  const tab = root ? qs('.plan-tab[aria-selected="true"]', root) : null;
  if (tab) tab.focus({ preventScroll: true });
}

/**
 * Start the way to a plan's venue: its page opens and its route starts, as the dock's 出发 does there.
 * @param {string} id The venue's id.
 * @returns {void}
 */
function goTo(id) {
  if (!venueOf(id)) return;
  showVenue(id);
  window.setTimeout(() => document.dispatchEvent(new CustomEvent('vm:go', { detail: { id } })), 60);
}

/**
 * Find stations by a typed name.
 * @param {string} query The text.
 * @returns {StopChoice[]} Up to STATIONS_SHOWN stations whose folded name holds it.
 */
function findStations(query) {
  /** @type {string} */
  const needle = foldWord(query).trim();
  if (!needle || !files) return [];
  /** @type {StopChoice[]} */
  const starts = [];
  /** @type {StopChoice[]} */
  const holds = [];
  for (const station of files.stations) {
    /** @type {string} */
    const name = foldWord(station.name);
    if (name.startsWith(needle)) starts.push(station);
    else if (name.includes(needle)) holds.push(station);
    if (starts.length >= STATIONS_SHOWN) break;
  }
  return [...starts, ...holds].slice(0, STATIONS_SHOWN);
}

/**
 * Handle the taps and fields of the home setup.
 * @param {HTMLElement} target The element.
 * @returns {Promise<void>} Resolves when handled.
 */
async function onHome(target) {
  /** @type {HomeDraft} */
  const draft = view.draft;
  /** @type {string} */
  const act = String(target.dataset.home || '');
  if (target.dataset.homePick !== undefined) {
    draft.stop = draft.found[Number(target.dataset.homePick)] || null;
    drawHome();
    return;
  }
  if (target.dataset.homeDel) {
    view.homes = writeHomes(removeHome(view.homes, String(target.dataset.homeDel)));
    drawHome();
    drawIntent();
    return;
  }
  if (act === 'here') {
    draft.note = '';
    /** @type {{lon: number, lat: number} | null} */
    const position = await askPosition();
    if (!position) {
      draft.note = t('planner.home.noPosition');
      drawHome();
      return;
    }
    await ensureFiles();
    /** @type {StopChoice | null} */
    const stop = await askPlanner({ type: 'nearest', at: position });
    if (stop) {
      draft.found = [stop];
      draft.stop = stop;
      draft.walk = Math.min(WALK_LIMIT, Math.max(1, Math.round((Number(stop.meters || 0) * 1.3) / 80)));
      draft.note = t('planner.home.nearest', { distance: metersText(Number(stop.meters || 0)), name: stop.name });
    }
    /* the position itself is dropped here: only the stop and the minutes are kept */
    drawHome();
    return;
  }
  if (act === 'save' && draft.stop) {
    /** @type {HTMLInputElement | null} */
    const walk = root ? /** @type {HTMLInputElement | null} */ (qs('[data-home="walk"]', root)) : null;
    /** @type {HTMLInputElement | null} */
    const label = root ? /** @type {HTMLInputElement | null} */ (qs('[data-home="label"]', root)) : null;
    view.homes = writeHomes(addHome(view.homes, { label: label ? label.value : '', stop: { name: draft.stop.name, lon: draft.stop.lon, lat: draft.stop.lat }, walk: walk ? Number(walk.value) : draft.walk }));
    /** @type {Home | undefined} */
    const saved = view.homes[view.homes.length - 1];
    view.draft = { open: false, query: '', found: [], stop: null, walk: 5, label: '', note: '' };
    if (saved) toast(t('planner.home.saved', { name: saved.stop.name, minutes: formatMinutes(saved.walk) }));
    if (view.intent) view.intent = withHomes({ ...view.intent, home: true });
    drawHome();
    drawIntent();
    return;
  }
  if (act === 'cancel') {
    view.draft = { ...draft, open: false };
    drawHome();
    drawIntent();
    return;
  }
  if (act === 'clear') {
    clearHomes();
    view.homes = [];
    drawHome();
    drawIntent();
  }
}

/**
 * Start or stop dictation into the text field (Web Speech API, where the browser has it).
 * @returns {void}
 */
function toggleMic() {
  /** @type {any} */
  const Speech = speechRecognition();
  if (!Speech) return;
  if (recognition) {
    recognition.stop();
    return;
  }
  recognition = new Speech();
  recognition.lang = ({ zh: 'zh-CN', fr: 'fr-FR', en: 'en-GB' })[state.lang] || 'zh-CN';
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;
  /** @type {(event: any) => void} */
  recognition.onresult = (event) => {
    /** @type {string} */
    let said = '';
    for (let i = 0; i < event.results.length; i += 1) said += event.results[i][0].transcript;
    /** @type {HTMLInputElement | null} */
    const field = root ? /** @type {HTMLInputElement | null} */ (qs('#plan-text', root)) : null;
    if (field) field.value = said;
    onText();
  };
  recognition.onerror = () => toast(t('planner.micFailed'));
  recognition.onend = () => {
    recognition = null;
    view.listening = false;
    syncMic();
  };
  try {
    recognition.start();
    view.listening = true;
    toast(t('planner.micListening'));
  } catch (error) {
    recognition = null;
    toast(t('planner.micFailed'));
  }
  syncMic();
}

/**
 * Show the mic button's state.
 * @returns {void}
 */
function syncMic() {
  /** @type {HTMLElement | null} */
  const mic = root ? qs('[data-plan="mic"]', root) : null;
  if (!mic) return;
  mic.setAttribute('aria-pressed', String(view.listening));
  mic.setAttribute('aria-label', view.listening ? t('planner.micStop') : t('planner.mic'));
}

/**
 * Open the planner from the entry: with chips the request is filled and planned at once; else the text field waits.
 * @param {string[]} chips The quick chips tapped (none for the pill).
 * @returns {Promise<void>} Resolves when drawn.
 */
async function openWith(chips) {
  view.homes = readHomes();
  openPlanner();
  if (chips.length) {
    view.text = '';
    view.intent = withHomes(chipIntent(chips, context()));
    view.result = null;
    drawLayer();
    if (view.intent.home && !view.homes.length) {
      view.draft = { ...view.draft, open: true };
      drawHome();
    }
    await makeNow();
    return;
  }
  drawLayer();
  /** @type {HTMLElement | null} */
  const field = root ? qs('#plan-text', root) : null;
  if (field) field.focus();
  ensureFiles().catch(() => null);
}

/**
 * Draw the whole layer again.
 * @returns {void}
 */
function drawLayer() {
  if (!root) return;
  mount(root, layerMarkup());
  drawIntent();
  drawHome();
  drawResults();
}

/**
 * Mount the view and wire it.
 * @param {HTMLElement} host The view's section.
 * @returns {void}
 */
function mountPlan(host) {
  root = host;
  drawLayer();
  on(host, 'input', '#plan-text', onText);
  on(host, 'submit', '[data-plan="ask"]', (event) => {
    event.preventDefault();
    onText();
    window.clearTimeout(parseTimer);
    view.intent = view.text.trim() ? withHomes(parseIntent(view.text, context())) : view.intent || withHomes(parseIntent('', context()));
    drawIntent();
    makeNow();
  });
  on(host, 'click', '[data-plan]', (_event, target) => {
    /** @type {string} */
    const act = String(target.dataset.plan);
    if (act === 'close') closePlanner();
    else if (act === 'make') makeNow();
    else if (act === 'mic') toggleMic();
    else if (act === 'ranking') openOverlay('plan-ranking');
    else if (act === 'homes') {
      view.draft = { ...view.draft, open: !view.draft.open };
      ensureFiles().then(() => drawHome());
      drawIntent();
    }
  });
  on(host, 'click', '[data-slot]', (_event, target) => {
    if (!view.intent) return;
    /** @type {string} */
    const act = String(target.dataset.slot);
    if (act === 'home' && !view.homes.length) {
      view.draft = { ...view.draft, open: true };
      ensureFiles().then(() => drawHome());
      return;
    }
    view.intent = editIntent(view.intent, act, view.homes);
    if (act === 'addHome' && !view.homes.length) view.draft = { ...view.draft, open: true };
    drawIntent();
    drawHome();
  });
  on(host, 'click', '[data-plan-tab]', (_event, target) => focusPlan(Number(target.dataset.planTab)));
  on(host, 'keydown', '[data-plan-tab]', (event) => {
    /** @type {string} */
    const key = /** @type {KeyboardEvent} */ (event).key;
    if (key === 'ArrowRight' || key === 'ArrowLeft') {
      event.preventDefault();
      focusPlan(view.focus + (key === 'ArrowRight' ? 1 : -1));
    }
  });
  on(host, 'click', '[data-card]', (_event, target) => {
    /** @type {string} */
    const act = String(target.dataset.card);
    /** @type {string} */
    const id = String(target.dataset.id || '');
    if (act === 'go') goTo(id);
    else if (act === 'staff') openOverlay('card');
    else if (act === 'save') saveVenue(id);
    else if (act === 'open') showVenue(id);
  });
  on(host, 'click', '[data-home], [data-home-pick], [data-home-del]', (_event, target) => {
    if (target instanceof HTMLInputElement) return;
    onHome(target);
  });
  on(host, 'input', '[data-home="query"]', (_event, target) => {
    view.draft.query = /** @type {HTMLInputElement} */ (target).value;
    view.draft.found = findStations(view.draft.query);
    /** @type {number} */
    const at = /** @type {HTMLInputElement} */ (target).selectionStart || view.draft.query.length;
    drawHome();
    /** @type {HTMLInputElement | null} */
    const again = root ? /** @type {HTMLInputElement | null} */ (qs('[data-home="query"]', root)) : null;
    if (again) {
      again.focus();
      again.setSelectionRange(at, at);
    }
  });
  on(host, 'input', '[data-home="walk"]', (_event, target) => {
    view.draft.walk = Number(/** @type {HTMLInputElement} */ (target).value) || 0;
  });
  on(host, 'input', '[data-home="label"]', (_event, target) => {
    view.draft.label = /** @type {HTMLInputElement} */ (target).value;
  });
  /* a swipe across the card moves to the next or previous plan */
  /** @type {{x: number, y: number} | null} */
  let press = null;
  host.addEventListener('pointerdown', (event) => {
    press = event.target instanceof Element && event.target.closest('.plan-card') ? { x: event.clientX, y: event.clientY } : null;
  });
  host.addEventListener('pointerup', (event) => {
    if (!press) return;
    /** @type {number} */
    const dx = event.clientX - press.x;
    /** @type {number} */
    const dy = event.clientY - press.y;
    press = null;
    if (Math.abs(dx) >= SWIPE_PX && Math.abs(dx) > Math.abs(dy) * 1.5) focusPlan(view.focus + (dx < 0 ? 1 : -1));
  });
}

/**
 * Build the 排序依据 sheet.
 * @param {HTMLElement} card The overlay's card.
 * @param {Record<string, unknown>} _params Unused.
 * @param {() => void} close Closes it.
 * @returns {{label: string, variant: string}} The overlay's info.
 */
function rankingOverlay(card, _params, close) {
  mount(card, html`<div class="plan-rank">
    <h2 class="title-m">${t('planner.rank.title')}</h2>
    ${rankingLines().map((line) => html`<p>${line}</p>`)}
    <button class="btn btn--primary btn--block" type="button" data-overlay-close>${t('planner.rank.done')}</button>
  </div>`);
  card.classList.add('plan-rank-card');
  void close;
  return { label: t('planner.rank.title'), variant: 'sheet' };
}

/**
 * Register the view and the 排序依据 sheet, and follow the entry, the map and the dock.
 * @returns {void}
 */
export function init() {
  view.homes = readHomes();
  registerScreen('plan', {
    mount: mountPlan,
    show: () => {
      if (view.result) tellMap();
    },
    hide: () => {
      document.dispatchEvent(new CustomEvent('vm:plans', { detail: { plans: [], focus: 'A' } }));
    },
  });
  registerOverlay('plan-ranking', rankingOverlay);
  document.addEventListener('vm:plan-open', (event) => {
    /** @type {{chips?: string[]} | null} */
    const detail = /** @type {CustomEvent} */ (event).detail;
    openWith(detail && Array.isArray(detail.chips) ? detail.chips.filter((chip) => typeof chip === 'string') : []);
  });
  document.addEventListener('vm:plan-pick', (event) => {
    /** @type {{key?: string} | null} */
    const detail = /** @type {CustomEvent} */ (event).detail;
    if (!view.result || !detail) return;
    /** @type {number} */
    const index = view.result.plans.findIndex((plan) => plan.key === detail.key);
    if (index >= 0) focusPlan(index);
  });
  document.addEventListener('vm:plan-go', (event) => {
    /** @type {{id?: string} | null} */
    const detail = /** @type {CustomEvent} */ (event).detail;
    if (detail && detail.id) goTo(String(detail.id));
  });
  subscribe((keys) => {
    if (keys.has('planner') && !state.planner) {
      if (recognition) recognition.stop();
      document.dispatchEvent(new CustomEvent('vm:plans', { detail: { plans: [], focus: 'A' } }));
    }
  });
}
