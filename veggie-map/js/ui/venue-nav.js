/**
 * The 怎么去 section of a real venue's page: two tabs, 步行 and 公共交通.
 *
 * 步行: minutes and metres from the user's position once the page has it (askPosition, after a tap), the turn-by-turn
 * steps of js/walk-steps.js (the first STEPS_SHOWN, then 全部 N 步), and 语音带路, which only after a tap follows the
 * device's position
 * (the browser's watchPosition) with the voice guide of js/voice-guide.js, works out a new route from the
 * current fix when the walker leaves the route, and stops on 停止 or when the page closes.
 * 公共交通: the timetable loads on the first open (js/transit-client.js: a worker when possible), then the recommended
 * journey from the user's position, leaving now, as a list of legs; the other good journeys (fewer changes, fastest) can be chosen. The
 * rail timetable comes first and the buses after it: until they are in, the journey is by rail alone with a line that
 * says so, and it is worked out again once they are (or the line says the buses could not be read). The
 * journey shown is drawn on the map (event vm:journey, read by js/map.js); back on 步行 or when the page closes, the
 * map shows the walking route again.
 *
 * Only what the data says: planned times of the Île-de-France Mobilités timetable (not real-time), the city's street
 * centre lines; the section says both, and which timetable the Paris date of the departure runs (工作日, 周六, 周日,
 * or 节假日（周日） on a public holiday; js/nav.js timetableLine()).
 *
 * Without the user's position the section never pretends: the walk tab gives the distance from the centre of Paris,
 * says it is not the user's position and offers 用我的位置; the transit tab plans nothing until the position is known.
 * This module holds the only calls of the browser's position in the app (askPosition for the map's locate button and
 * this section, watchPosition for the voice guide), each made after a tap, and positionIfGranted, which reads the
 * position at the start only when the user already allowed this site to use it.
 */
import { data, state, subscribe, distanceOf, wayWord, FAR_WALK, homeLabel, hereIsReal, setHere } from '../store.js';
import { t, tn, formatMinutes } from '../i18n.js';
import { html, raw, mount, qs } from '../dom.js';
import { icon } from '../icons.js';
import { walkNetReady, walkRouteDetail } from '../walk-route.js';
import { walkSteps } from '../walk-steps.js';
import { createVoiceGuide, createSpeaker } from '../voice-guide.js';
import { planJourney, whenBuses } from '../transit-client.js';
import { parisMoment } from '../transit.js';
import {
  clockText, metersText, journeyLine, journeyChoices, legRows, walkRowText, stepsShown, straightMeters, geoErrorText,
  journeyLines, pathLines, sameJourney, timetableLine, openOnArrival, GUIDE_MAX,
} from '../nav.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {import('../store.js').Distance} Distance
 * @typedef {import('../transit.js').TripPlan} TripPlan
 * @typedef {import('../transit.js').Journey} Journey
 * @typedef {import('../walk-steps.js').WalkStep} WalkStep
 * @typedef {import('../walk-route.js').WalkRouteDetail} WalkRouteDetail
 * @typedef {import('../nav.js').LegRow} LegRow
 * @typedef {import('../nav.js').Choice} Choice
 * @typedef {import('../nav.js').Lines} Lines
 * @typedef {{update: (fix: {lon: number, lat: number, accuracy?: number}) => unknown, stop: () => void}} Guide
 * @typedef {'off' | 'locating' | 'on'} GuideMode
 * @typedef {{date: string, minutes: number}} Moment The departure asked for: the Paris date (YYYY-MM-DD) and minutes
 *   after its midnight.
 * @typedef {'waiting' | 'in' | 'none'} BusState Whether the shown journey could use buses: still loading, in, or
 *   could not be loaded.
 * @typedef {{
 *   venue: Venue, el: HTMLElement | null, tab: 'walk' | 'transit', stepsOpen: boolean, when: Moment | null,
 *   plan: TripPlan | null, chosen: Journey | null, transit: 'idle' | 'loading' | 'ready' | 'failed', buses: BusState,
 *   guideMode: GuideMode, watchId: number | null, geo: Geolocation | null, guide: Guide | null, route: WalkRouteDetail | null,
 *   steps: WalkStep[], said: string, note: string, speakerOk: boolean,
 * }} NavState
 */

/** How long the browser may take to give the position for askPosition, in milliseconds. @type {number} */
const ASK_TIMEOUT = 15000;

/**
 * Ask the browser once for the device's position, after a tap (the browser asks the user first). The answer is used
 * on this page only; nothing is saved or sent.
 * @returns {Promise<{lon: number, lat: number} | null>} The position, or null when it was refused, could not be read or
 *   the browser has no position at all.
 */
export function askPosition() {
  /** @type {Geolocation | undefined} */
  const geo = typeof navigator !== 'undefined' ? navigator.geolocation : undefined;
  if (!geo || typeof geo.getCurrentPosition !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      geo.getCurrentPosition(
        (position) => resolve({ lon: position.coords.longitude, lat: position.coords.latitude }),
        () => resolve(null),
        { enableHighAccuracy: true, timeout: ASK_TIMEOUT, maximumAge: 60000 },
      );
    } catch (error) {
      resolve(null);
    }
  });
}

/**
 * Read the device's position at the start only when the user has already allowed this site to use it (the browser's
 * permission says "granted"); otherwise nothing is asked, and distances start from the centre of Paris until the
 * user taps the locate button. The position stays in memory on this page; nothing is saved or sent.
 * @returns {Promise<{lon: number, lat: number} | null>} The position, or null when the permission is not granted, the
 *   browser cannot say, or the position cannot be read.
 */
export async function positionIfGranted() {
  /** @type {Permissions | undefined} */
  const permissions = typeof navigator !== 'undefined' ? navigator.permissions : undefined;
  if (!permissions || typeof permissions.query !== 'function') return null;
  try {
    /** @type {PermissionStatus} */
    const status = await permissions.query({ name: 'geolocation' });
    return status.state === 'granted' ? askPosition() : null;
  } catch (error) {
    return null;
  }
}

/** What the section holds now; null when no real venue page is drawn. @type {NavState | null} */
let nav = null;
/** True once the section follows the state. @type {boolean} */
let watching = false;

/**
 * Build the empty section, filled by startNav().
 * @returns {string} The section.
 */
export function navSectionMarkup() {
  return html`
    <section class="venue-section nav" aria-labelledby="nav-title" data-part="nav">
      <div class="nav__head">
        <h2 class="section-title" id="nav-title">${t('vnav.title')}</h2>
        <div class="seg nav__seg" role="group" aria-label="${t('vnav.title')}">
          <button type="button" data-nav="tab" data-tab="walk" aria-pressed="true">${t('way.label.walk')}</button>
          <button type="button" data-nav="tab" data-tab="transit" aria-pressed="false">${t('vnav.transit')}</button>
        </div>
      </div>
      <div class="nav__body" data-part="nav-body"></div>
    </section>`;
}

/**
 * Fill the 怎么去 section of a real venue's page and follow its buttons. Called after every draw of the page; the
 * same venue keeps its tab, its journey and a running voice guide, another venue starts afresh.
 * @param {HTMLElement} root The venue view.
 * @param {Venue} venue The real venue on the page.
 * @returns {void}
 */
export function startNav(root, venue) {
  /** @type {HTMLElement | null} */
  const el = qs('[data-part="nav"]', root);
  if (nav && nav.venue.id !== venue.id) stopNav();
  if (!nav) {
    nav = {
      venue, el: null, tab: 'walk', stepsOpen: false, when: null, plan: null, chosen: null, transit: 'idle', buses: 'waiting',
      guideMode: 'off', watchId: null, geo: null, guide: null, route: null, steps: [], said: '', note: '', speakerOk: true,
    };
  }
  nav.el = el;
  if (!watching) {
    watching = true;
    subscribe(onState);
  }
  if (!el) return;
  el.addEventListener('click', onClick);
  draw();
}

/**
 * Stop everything the section started: the voice guide, the position watch and the journey on the map.
 * @returns {void}
 */
export function stopNav() {
  if (!nav) return;
  stopGuide();
  nav = null;
  showOnMap(null);
}

/**
 * Pause the section while the page is hidden: the voice guide stops, the walk tab shows again and the map draws its
 * own walking route; the journey found stays for the next open of 公共交通.
 * @returns {void}
 */
export function pauseNav() {
  if (!nav) return;
  stopGuide();
  nav.tab = 'walk';
  nav.note = '';
  draw();
  showOnMap(null);
}

/**
 * Follow the state: a new venue or none closes the section's work; the street network redraws the walk tab.
 * @param {Set<string>} keys The changed state keys.
 * @returns {void}
 */
function onState(keys) {
  if (!nav) return;
  if (keys.has('selectedId') && state.selectedId !== nav.venue.id) {
    stopNav();
    return;
  }
  if (keys.has('here')) {
    /* a new start: the journey found from the old one is dropped */
    nav.plan = null;
    nav.chosen = null;
    nav.transit = 'idle';
    nav.note = '';
    if (nav.tab === 'transit') loadPlan();
    draw();
    return;
  }
  if (keys.has('walkNet') && nav.tab === 'walk' && nav.guideMode === 'off') draw();
}

/**
 * Ask for the user's position from the section (用我的位置) and measure from it; say so when it cannot be read.
 * @returns {void}
 */
function locateHere() {
  if (!nav) return;
  /** @type {NavState} */
  const asked = nav;
  asked.note = t('vnav.locating');
  draw();
  askPosition().then((position) => {
    if (nav !== asked) return;
    if (position && setHere(position)) return;
    asked.note = position ? '' : t('map.locate.failed');
    draw();
  });
}

/**
 * Run the button that was tapped inside the section.
 * @param {Event} event The click.
 * @returns {void}
 */
function onClick(event) {
  /** @type {HTMLElement | null} */
  const button = event.target instanceof Element ? /** @type {HTMLElement | null} */ (event.target.closest('[data-nav]')) : null;
  if (!button || !nav) return;
  /** @type {string} */
  const act = button.dataset.nav || '';
  if (act === 'tab') setTab(button.dataset.tab === 'transit' ? 'transit' : 'walk');
  else if (act === 'steps') {
    nav.stepsOpen = !nav.stepsOpen;
    draw();
  } else if (act === 'guide') startGuide();
  else if (act === 'guide-stop') {
    stopGuide();
    draw();
  } else if (act === 'choice') {
    /** @type {Choice | undefined} */
    const pick = nav.plan ? journeyChoices(nav.plan)[Number(button.dataset.index)] : undefined;
    if (pick) {
      nav.chosen = pick.journey;
      draw();
    }
  } else if (act === 'locate') locateHere();
  else if (act === 'retry') {
    nav.transit = 'idle';
    setTab('transit');
  }
}

/**
 * Switch the tab: 公共交通 loads the journey on its first open.
 * @param {'walk' | 'transit'} tab The tab.
 * @returns {void}
 */
function setTab(tab) {
  if (!nav) return;
  nav.tab = tab;
  if (tab === 'transit' && nav.transit === 'idle') loadPlan();
  draw();
}

/**
 * Read the departure: now, on the device clock, in Paris.
 * @returns {Moment} The Paris date and minutes after its midnight.
 */
function departNow() {
  /** @type {{date: string, minutes: number, weekday: number}} */
  const now = parisMoment(new Date());
  return { date: now.date, minutes: now.minutes };
}

/**
 * Plan the journey from the user's position to the venue (nothing without it), leaving now (Paris time, on the timetable of today's Paris date), and draw it
 * when it comes. A journey by rail alone (the buses not in yet) is shown at once and worked out again when the buses
 * are in.
 * @returns {void}
 */
function loadPlan() {
  if (!nav || !hereIsReal()) return;
  /** @type {NavState} */
  const asked = nav;
  asked.transit = 'loading';
  /** @type {Moment} */
  const when = departNow();
  asked.when = when;
  /** @type {{lon: number, lat: number, name: string}} */
  const from = { lon: data.here.lon, lat: data.here.lat, name: t('me.self') };
  /** @type {{lon: number, lat: number, name: string}} */
  const to = { lon: asked.venue.lon, lat: asked.venue.lat, name: asked.venue.name };
  planJourney(from, to, when.minutes, when.date).then((plan) => {
    asked.plan = plan;
    asked.chosen = plan;
    asked.transit = 'ready';
    asked.buses = plan && plan.buses ? 'in' : 'waiting';
    if (asked.buses === 'waiting') replanWithBuses(asked, from, to, when.date);
  }, () => {
    asked.transit = 'failed';
  }).then(() => {
    if (nav === asked) draw();
  });
}

/**
 * Wait for the buses of the date, then work the journey out again with them, leaving now, and draw it, unless the page
 * has moved on.
 * @param {NavState} asked The section's state when the journey was asked for.
 * @param {{lon: number, lat: number, name: string}} from The start (我).
 * @param {{lon: number, lat: number, name: string}} to The venue.
 * @param {string} date The Paris date the journey was first asked for (YYYY-MM-DD).
 * @returns {void}
 */
function replanWithBuses(asked, from, to, date) {
  whenBuses(date).then((ok) => {
    if (!ok) return undefined;
    /** @type {Moment} */
    const when = departNow();
    asked.when = when;
    return planJourney(from, to, when.minutes, when.date);
  }).then((plan) => {
    if (asked.transit !== 'ready') return;
    if (plan === undefined || (plan && !plan.buses)) asked.buses = 'none';
    else {
      asked.plan = plan;
      asked.chosen = plan;
      asked.buses = 'in';
    }
  }, () => {
    asked.buses = 'none';
  }).then(() => {
    if (nav === asked && asked.tab === 'transit') draw();
  });
}

/**
 * Draw the tabs and the body of the section again, and the map.
 * @returns {void}
 */
function draw() {
  if (!nav || !nav.el) return;
  for (const button of nav.el.querySelectorAll('[data-nav="tab"]')) {
    button.setAttribute('aria-pressed', String(/** @type {HTMLElement} */ (button).dataset.tab === nav.tab));
  }
  /** @type {HTMLElement | null} */
  const body = qs('[data-part="nav-body"]', nav.el);
  if (body) mount(body, nav.tab === 'walk' ? walkMarkup(nav) : transitMarkup(nav));
  syncMap();
}

/**
 * Put on the map what the section shows: the journey of the transit tab, the live route of the voice guide, else
 * nothing (the map then draws its own walking route).
 * @returns {void}
 */
function syncMap() {
  if (!nav) return;
  if (nav.guideMode !== 'off' && nav.route) showOnMap(pathLines(nav.route.coords));
  else if (nav.tab === 'transit' && nav.chosen && nav.chosen.legs.some((leg) => leg.kind === 'ride')) showOnMap(journeyLines(nav.chosen));
  else showOnMap(null);
}

/**
 * Tell the map what to draw instead of the walking route.
 * @param {Lines | null} lines The lines, or null for the map's own walking route.
 * @returns {void}
 */
function showOnMap(lines) {
  document.dispatchEvent(new CustomEvent('vm:journey', { detail: { venueId: nav ? nav.venue.id : null, lines } }));
}

/**
 * Build the body of the 步行 tab.
 * @param {NavState} n The section's state.
 * @returns {string} The markup.
 */
function walkMarkup(n) {
  /** @type {boolean} */
  const real = hereIsReal();
  /** @type {WalkRouteDetail | null} */
  const route = n.guideMode !== 'off' && n.route ? n.route : real && walkNetReady() ? walkRouteDetail(data.here, n.venue) : null;
  /** @type {WalkStep[]} */
  const steps = n.guideMode !== 'off' && n.route ? n.steps : route ? walkSteps(route, { name: n.venue.name }) : [];
  /** @type {Distance} */
  const distance = distanceOf(n.venue);
  /** @type {string} */
  const from = n.guideMode !== 'off' && n.route ? t('vnav.fromHere') : t('vnav.fromHome', { place: homeLabel() });
  /** @type {string} */
  const sum = route
    ? html`<p class="nav__sum"><b>${route.minutes}</b> ${t('fmt.unit.min')} · ${metersText(route.meters)}<span class="nav__way">${t('way.byStreet')}</span></p>`
    : distance.minutes > FAR_WALK
      ? html`<p class="nav__sum"><b>${metersText(distance.meters)}</b>${t('vnav.far')}<span class="nav__way">${wayWord(distance)}</span></p>`
      : html`<p class="nav__sum"><b>${distance.minutes}</b> ${t('fmt.unit.min')} · ${metersText(distance.meters)}<span class="nav__way">${wayWord(distance)}</span></p>`;
  /** @type {string} */
  const none = !real
    ? html`<p class="nav__note">${t('vnav.needPosition')}</p><button class="btn btn--line nav__locate" type="button" data-nav="locate">${raw(icon('locate', { size: 18 }))}${t('map.home')}</button>${n.note && !walkNetReady() ? html`<p class="nav__note">${n.note}</p>` : ''}`
    : walkNetReady()
      ? html`<p class="venue-fine">${t('vnav.noStreets')}</p>`
      : html`<p class="venue-fine">${t('vnav.readingStreets')}</p>`;
  return html`
    <p class="nav__from">${from}</p>
    ${raw(sum)}
    ${steps.length ? raw(stepsMarkup(steps, n.stepsOpen)) : raw(none)}
    ${route || (!real && walkNetReady()) ? raw(guideMarkup(n)) : ''}`;
}

/**
 * Build the step list: the first steps, then a button for all of them.
 * @param {WalkStep[]} steps The steps.
 * @param {boolean} open True when the whole list shows.
 * @returns {string} The markup.
 */
function stepsMarkup(steps, open) {
  /** @type {{shown: WalkStep[], hidden: number}} */
  const pick = stepsShown(steps, open);
  return html`
    <ol class="nav-steps">${pick.shown.map((step) => html`<li class="nav-steps__item nav-steps__item--${step.kind}">${step.text}</li>`)}</ol>
    ${pick.hidden || open ? html`<button class="venue-link nav__more" type="button" data-nav="steps" aria-expanded="${String(open)}">${open ? t('venue.share.close') : tn('vnav.allSteps', steps.length)}</button>` : ''}`;
}

/**
 * Build the voice guide's row: its button and what it last said or why it cannot run.
 * @param {NavState} n The section's state.
 * @returns {string} The markup.
 */
function guideMarkup(n) {
  /** @type {string} */
  const button = n.guideMode === 'off'
    ? html`<button class="btn btn--line nav__guide" type="button" data-nav="guide">${raw(icon('route', { size: 18 }))}${t('vnav.guide')}</button>`
    : html`<button class="btn btn--ink nav__guide" type="button" data-nav="guide-stop">${raw(icon('close', { size: 18 }))}${t('vnav.guideStop')}</button>`;
  /** @type {string} */
  let live = '';
  if (n.guideMode === 'locating') live = t('vnav.locating');
  else if (n.guideMode === 'on') live = n.said || t('vnav.follow');
  return html`
    <div class="nav__guide-row">
      ${raw(button)}
      ${live ? html`<p class="nav__live" role="status">${live}</p>` : ''}
    </div>
    ${n.note ? html`<p class="nav__note" role="status">${n.note}</p>` : ''}
    ${n.guideMode === 'off' && !n.note ? html`<p class="venue-fine">${t('vnav.privacy')}</p>` : ''}`;
}

/**
 * Build the body of the 公共交通 tab.
 * @param {NavState} n The section's state.
 * @returns {string} The markup.
 */
function transitMarkup(n) {
  /** @type {string} */
  const date = n.plan && n.plan.date ? n.plan.date : n.when ? n.when.date : '';
  /** @type {string} */
  const credit = html`<p class="venue-fine nav__credit" data-part="nav-timetable">${timetableLine(date, n.plan ? n.chosen || n.plan : null)}</p>`;
  /** @type {string} */
  const from = html`<p class="nav__from">${t('vnav.fromHomeNow', { place: homeLabel() })}</p>`;
  if (!hereIsReal()) return html`<p class="nav__note">${t('vnav.needPositionTransit')}</p><button class="btn btn--line nav__locate" type="button" data-nav="locate">${raw(icon('locate', { size: 18 }))}${t('map.home')}</button>${n.note ? html`<p class="nav__note">${n.note}</p>` : ''}${raw(credit)}`;
  if (n.transit === 'loading' || n.transit === 'idle') return html`${raw(from)}<p class="nav__wait">${t('vnav.readingTimes')}</p>${raw(credit)}`;
  if (n.transit === 'failed') return html`${raw(from)}<p class="nav__note">${t('vnav.failed')}<button class="venue-link" type="button" data-nav="retry">${t('vnav.retry')}</button></p>${raw(credit)}`;
  /** @type {TripPlan | null} */
  const plan = n.plan;
  /** @type {string} */
  const busLine = n.buses === 'waiting'
    ? html`<p class="nav__wait" role="status">${t('vnav.busWait')}</p>`
    : n.buses === 'none' ? html`<p class="nav__note">${t('vnav.busNone')}</p>` : '';
  /** @type {string} */
  const noStop = html`<p class="nav__note">${n.buses === 'in' ? t('vnav.noStopAll') : t('vnav.noStopRail')}</p>`;
  if (!plan) return html`${raw(from)}${raw(noStop)}${raw(busLine)}${raw(credit)}`;
  /** @type {Choice[]} */
  const choices = journeyChoices(plan);
  /** @type {Journey | null} */
  const shown = choices.length ? n.chosen || choices[0].journey : null;
  /** @type {string} */
  const walk = plan.suggestWalk && plan.walk
    ? html`<p class="nav__hint"><span><b>${t('vnav.walkFaster')}</b>${t('vnav.walkFasterTail', { minutes: formatMinutes(plan.walk.minutes), distance: metersText(plan.walk.legs[0].meters) })}</span><button class="venue-link" type="button" data-nav="tab" data-tab="walk">${t('vnav.seeWalk')}</button></p>`
    : '';
  if (!shown) return html`${raw(from)}${raw(walk || noStop)}${raw(busLine)}${raw(credit)}`;
  return html`
    ${raw(from)}
    ${raw(walk)}
    ${raw(busLine)}
    ${choices.length > 1 ? html`<div class="nav-choices" role="group" aria-label="${t('vnav.pick')}">${choices.map((choice, index) => html`<button class="chip chip--flat nav-choices__btn" type="button" data-nav="choice" data-index="${index}" aria-pressed="${String(sameJourney(choice.journey, shown))}">${choice.label} · ${formatMinutes(choice.journey.minutes)}</button>`)}</div>` : ''}
    <p class="nav__sum"><b>${shown.minutes}</b> ${t('fmt.unit.min')}<span class="nav__times">${t('vnav.depart', { time: clockText(shown.depart) })} · ${t('vnav.arrive', { time: clockText(shown.arrive) })}</span><span class="nav__way">${journeyLine(shown).split(' · ')[1]}</span></p>
    ${raw(arrivalMarkup(n.venue, date, shown.arrive))}
    ${raw(legsMarkup(shown))}
    ${raw(credit)}`;
}

/**
 * Say whether the venue is open when the journey arrives, by its hours on the day of arrival.
 * @param {Venue} venue The venue.
 * @param {string} date The Paris date of the departure (YYYY-MM-DD).
 * @param {number} arrive The arrival, in minutes after that date's midnight.
 * @returns {string} "到店时营业中" or "到店时已打烊"; '' when the hours do not say.
 */
function arrivalMarkup(venue, date, arrive) {
  /** @type {RegExpMatchArray | null} */
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!parts) return '';
  /** @type {boolean | null} */
  const open = openOnArrival(venue.parsed, { year: Number(parts[1]), month: Number(parts[2]), day: Number(parts[3]) }, arrive);
  if (open === null) return '';
  return html`<p class="nav__arrival${open ? '' : ' nav__arrival--closed'}">${t(open ? 'vnav.arriveOpen' : 'vnav.arriveClosed')}</p>`;
}

/**
 * Build the vertical list of the legs of a journey.
 * @param {Journey} journey The journey.
 * @returns {string} The list.
 */
function legsMarkup(journey) {
  /** @type {LegRow[]} */
  const rows = legRows(journey);
  return html`<ol class="nav-legs">${rows.map((row, index) => {
    if (row.kind === 'walk') {
      return html`<li class="nav-leg nav-leg--walk"><span class="nav-leg__mark" aria-hidden="true">${raw(icon('walk', { size: 14 }))}</span><span class="nav-leg__text">${walkRowText(row, index === rows.length - 1)}</span></li>`;
    }
    return html`
      <li class="nav-leg nav-leg--ride" style="--nav-line:${row.badge.bg}">
        <span class="nav-badge${row.badge.bus ? ' nav-badge--bus' : ''}" style="background:${row.badge.bg};color:${row.badge.fg}">${row.badge.text.startsWith(row.badge.mode) ? '' : html`<span class="sr-only">${row.badge.mode} </span>`}${row.badge.text}</span>
        <span class="nav-leg__ride">
          <span class="nav-leg__stop"><b>${row.boardTime}</b> ${t('vnav.board', { stop: row.board })}</span>
          <span class="nav-leg__dir">${t('vnav.dir', { headsign: row.headsign, stops: row.stops, minutes: formatMinutes(row.minutes) })}</span>
          <span class="nav-leg__stop"><b>${row.alightTime}</b> ${t('vnav.alight', { stop: row.alight })}</span>
        </span>
      </li>`;
  })}</ol>`;
}

/**
 * Start the voice guide: ask for the position (the browser asks the user), then guide from the first fix.
 * @returns {void}
 */
function startGuide() {
  if (!nav || nav.guideMode !== 'off') return;
  /** @type {Geolocation | undefined} */
  const geo = typeof navigator !== 'undefined' ? navigator.geolocation : undefined;
  if (!geo || typeof geo.watchPosition !== 'function') {
    nav.note = t('vnav.noGeo');
    draw();
    return;
  }
  /** @type {ReturnType<typeof createSpeaker>} */
  const speaker = createSpeaker();
  nav.speakerOk = speaker.available;
  nav.note = speaker.available ? '' : t('vnav.noSpeech');
  nav.guideMode = 'locating';
  nav.said = '';
  nav.geo = geo;
  /** @type {NavState} */
  const asked = nav;
  try {
    nav.watchId = geo.watchPosition((position) => {
      if (nav === asked) onFix(position, speaker);
    }, (error) => {
      if (nav === asked) onFixError(error && error.code);
    }, { enableHighAccuracy: true, maximumAge: 2000 });
  } catch (error) {
    nav.guideMode = 'off';
    nav.note = geoErrorText(2);
  }
  draw();
}

/**
 * Handle an error of the position watch: a refusal stops the guide; a missing fix only waits for the next one (a
 * watch keeps trying), unless no fix has come yet at all, in which case the guide stops and says why.
 * @param {number | undefined} code The code of the GeolocationPositionError (1 denied, 2 unavailable, 3 timeout).
 * @returns {void}
 */
function onFixError(code) {
  if (!nav) return;
  if (code === 1 || !nav.guide) {
    stopGuide();
    nav.note = geoErrorText(Number(code));
    draw();
    return;
  }
  liveLine(t('vnav.weak'));
}

/**
 * Take one position: work out the route on the first one, then feed the guide.
 * @param {GeolocationPosition} position The position from the browser.
 * @param {ReturnType<typeof createSpeaker>} speaker The voice.
 * @returns {void}
 */
function onFix(position, speaker) {
  if (!nav) return;
  /** @type {{lon: number, lat: number, accuracy: number}} */
  const fix = { lon: position.coords.longitude, lat: position.coords.latitude, accuracy: position.coords.accuracy };
  if (!nav.guide) {
    /** @type {number} */
    const away = straightMeters(fix, nav.venue);
    if (away > GUIDE_MAX) {
      stopGuide();
      nav.note = t('vnav.tooFar', { distance: metersText(away) });
      draw();
      return;
    }
    if (!routeFrom(fix, speaker)) return;
  }
  if (nav.guide && nav.route) {
    /** @type {{along: number}} */
    const progress = nav.guide.update(fix);
    liveSum(nav.route, progress.along);
  }
  /* a good fix again: the line says the last instruction instead of a weak-signal note */
  if (nav && nav.guideMode === 'on') liveLine(nav.said || t('vnav.follow'));
}

/**
 * Work out the walking route from a position and start a new guide on it.
 * @param {{lon: number, lat: number}} fix The position.
 * @param {ReturnType<typeof createSpeaker>} speaker The voice.
 * @returns {boolean} True when a route was found; else the guide is stopped with a note.
 */
function routeFrom(fix, speaker) {
  if (!nav) return false;
  /** @type {WalkRouteDetail | null} */
  const route = walkRouteDetail(fix, nav.venue);
  if (!route) {
    stopGuide();
    nav.note = t('vnav.offNet');
    draw();
    return false;
  }
  /** @type {NavState} */
  const asked = nav;
  nav.route = route;
  nav.steps = walkSteps(route, { name: nav.venue.name });
  nav.stepsOpen = false;
  nav.guideMode = 'on';
  nav.guide = createVoiceGuide(route, nav.steps, {
    speaker,
    onSay: (text) => {
      if (nav !== asked) return;
      asked.said = text;
      liveLine(text);
    },
    onOffRoute: (info) => {
      if (nav !== asked) return;
      /* the old guide just gets no more positions: stopping it would cut off its "已偏离路线" */
      asked.guide = null;
      if (routeFrom(info, speaker) && asked.guide) /** @type {Guide} */ (asked.guide).update(info);
    },
    onArrive: () => {
      if (nav !== asked) return;
      /* the guide ends by itself on arrival: the watch stops, the button is 带路 again, the arrival is said once
         (the voice is not cut: guide.stop() is not called) */
      endWatch();
      asked.guide = null;
      asked.route = null;
      asked.steps = [];
      asked.said = '';
      asked.guideMode = 'off';
      asked.note = t('vnav.arrived');
      draw();
    },
  });
  draw();
  return true;
}

/**
 * Update the summary of the walk while the guide runs: minutes and metres left along the route, without drawing the
 * section again.
 * @param {WalkRouteDetail} route The route being walked.
 * @param {number} along The metres already walked along it.
 * @returns {void}
 */
function liveSum(route, along) {
  /** @type {HTMLElement | null} */
  const sum = nav && nav.el ? qs('.nav__sum', nav.el) : null;
  if (!sum || !(route.meters > 0)) return;
  /** @type {number} */
  const left = Math.max(0, route.meters - Math.max(0, along));
  /** @type {number} */
  const minutes = Math.max(left > 0 ? 1 : 0, Math.round((route.minutes * left) / route.meters));
  mount(sum, html`<b>${minutes}</b> ${t('fmt.unit.min')} · ${metersText(left)}<span class="nav__way">${t('way.byStreet')}</span>`);
}

/**
 * Show what the guide just said without drawing the section again, so a screen reader reads only the new line.
 * @param {string} text The sentence.
 * @returns {void}
 */
function liveLine(text) {
  /** @type {HTMLElement | null} */
  const line = nav && nav.el ? qs('.nav__live', nav.el) : null;
  if (line) line.textContent = text;
}

/**
 * Stop watching the position.
 * @returns {void}
 */
function endWatch() {
  if (!nav || nav.watchId === null) return;
  try {
    if (nav.geo) nav.geo.clearWatch(nav.watchId);
  } catch (error) {
    /* nothing to clear */
  }
  nav.watchId = null;
}

/**
 * Stop the voice guide and the position watch; the walk tab shows the route from 我 again.
 * @returns {void}
 */
function stopGuide() {
  if (!nav) return;
  endWatch();
  if (nav.guide) nav.guide.stop();
  else createSpeaker().cancel();
  nav.guide = null;
  nav.route = null;
  nav.steps = [];
  nav.said = '';
  nav.guideMode = 'off';
}
