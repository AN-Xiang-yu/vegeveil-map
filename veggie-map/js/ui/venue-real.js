/**
 * The venue page of a real place (OpenStreetMap). It shows only what OpenStreetMap says: name, kind and diet tags,
 * cuisine, address, opening hours, website, phone and a few tags (takeaway, wheelchair, outdoor seating, reservation),
 * with the date of the last edit. There is no rating, sample review, photo or booking flow: where a feature would need
 * data that does not exist, the page says so and offers the real next step (the diet card for the waiter, the
 * place's own website, a call, a note to us). The reviews section says plainly that there are none yet.
 * js/ui/venue.js draws the page and handles its buttons; this module builds the markup.
 */
import { data, state, openState, distanceOf, formatMeters, FAR_WALK, walkFact, walkNote, wayWord, minutesLeft, dietFit, RESERVES, nowParis, unknownOfBase } from '../store.js';
import { html, raw, mount, qs } from '../dom.js';
import { icon } from '../icons.js';
import { KIND, CAT, BASE, profileLine, realKindLabel, osmWord, webLink, placeLabel, cuisineWords } from '../labels.js';
import { t, tn, currentLang, listSep, quote, formatMinutes } from '../i18n.js';
import { weekRows } from '../osm-hours.js';
import { eatCount, eatWords, menuCountOf } from '../store.js';
import { factAge, factAgeText, closureSignal, questionsFor, confirmLine, CONFIRMS_NEEDED, STALE_MONTHS } from '../trust.js';
import { navSectionMarkup } from './venue-nav.js';
import { siteNotice, siteUseOf, noticeText, parisToday } from '../site-facts.js';
import { freshMarkup, feedbackMarkup } from './fresh.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {import('../store.js').Distance} Distance
 * @typedef {import('../store.js').DietFit} DietFit
 * @typedef {import('../store.js').OpenState} OpenState
 * @typedef {import('../store.js').OsmFacts} OsmFacts
 * @typedef {{label: string, body: string}} InfoRow
 * @typedef {{href: string, label: string, web: boolean}} ContactLink
 * @typedef {import('../store.js').VenueCheck} VenueCheck
 * @typedef {import('../trust.js').FactAge} FactAge
 * @typedef {import('../trust.js').ClosureSignal} ClosureSignal
 * @typedef {import('../trust.js').Question} Question
 */

/** @type {string} */
const OSM_COPYRIGHT = 'https://www.openstreetmap.org/copyright';

/**
 * Say in one sentence what a fit means in practice, under the pill of 按你的忌口. The sentence depends on the kind of
 * place as well as on the level, so a vegetarian place is never called "不是素食店".
 * @param {Venue} venue A real venue.
 * @param {DietFit} fit Its fit for the profile.
 * @returns {string} The sentence.
 */
export function fitMeans(venue, fit) {
  if (factsOf(venue).dietOther && venue.kind !== 'options') return t('real.means.conflict', { kind: realKindLabel(venue) });
  if (venue.kind === 'vegan') return t('real.means.vegan');
  if (venue.kind === 'vegetarian') {
    if (fit.level === 'fits') return t('real.means.vegFits');
    if (fit.level === 'ask') return t('real.means.vegAsk', { few: factsOf(venue).vegan === 'limited' ? t('real.few') : '' });
    if (fit.level === 'no') return t('real.means.vegNo');
    return t('real.means.vegCheck', { unknown: unknownOfBase(state.profile.base) });
  }
  if (fit.level === 'no') return t('real.means.optNo');
  if (fit.level === 'ask' && fit.veganListed && state.profile.base === 'vegan') return t('real.means.optVegan', { few: factsOf(venue).vegan === 'limited' ? t('real.few') : '' });
  return t('real.means.opt');
}

/**
 * Say in a short line, under the kind tag of the head, how the place meets the profile's base diet, so the most
 * useful fact shows before any scrolling.
 * @param {Venue} venue A real venue.
 * @param {DietFit} fit Its fit for the profile.
 * @returns {string} For example "你吃纯素：标注说这家没有纯素的菜".
 */
export function headFitText(venue, fit) {
  /** @type {string} */
  const base = (BASE[state.profile.base] || BASE['ovo-lacto']).label;
  /** @type {string} */
  let words = t('real.head.default');
  if (factsOf(venue).dietOther && venue.kind !== 'options') words = t('real.head.conflict');
  else if (fit.level === 'fits') words = state.profile.avoid.length ? t('real.head.fitsAvoid') : t('real.head.fits');
  else if (fit.level === 'no') words = t('real.head.no');
  else if (fit.level === 'check') words = t('real.head.check', { unknown: unknownOfBase(state.profile.base) });
  else if (fit.veganListed && state.profile.base === 'vegan') words = t('real.head.vegan', { few: factsOf(venue).vegan === 'limited' ? t('real.few') : '' });
  return t('real.head.line', { base, words });
}

/**
 * Give the OpenStreetMap facts of a real venue, with every field present.
 * @param {Venue} venue A real venue.
 * @returns {OsmFacts} The facts; empty texts when the venue has none.
 */
function factsOf(venue) {
  /** @type {OsmFacts} */
  const none = { url: '', vegan: '', veg: '', glutenFree: '', lactoseFree: '', jain: '', reservation: '', wheelchair: '', takeaway: '', outdoor: '', delivery: '', cuisine: '', website: '', phone: '', checked: '', edited: '', hoursRaw: '', dietOther: '', lifecycle: '' };
  return { ...none, ...(venue.osm || {}) };
}

/**
 * Write the address of a real venue as OpenStreetMap has it.
 * @param {Venue} venue A real venue.
 * @returns {string} For example "24-26 Place du Marché Saint-Honoré，75001，巴黎 1 区", or outside Paris
 *   "6 Rue Claude Bernard，93100，Montreuil（93）" (placeLabel); only the parts that are known.
 */
export function realAddress(venue) {
  return [venue.street, venue.postcode || '', placeLabel(venue)].filter(Boolean).join(t('fmt.sep'));
}

/**
 * Write the text that 分享 copies for a real venue: name, address and the place's own website when it has one.
 * @param {Venue} venue A real venue.
 * @returns {string} For example "Daimant Saint-Honoré · 24-26 Place du Marché Saint-Honoré，75001，巴黎 1 区 · https://www.daimant.co/daimant-saint-honore.html".
 */
export function realShareText(venue) {
  return [venue.name, realAddress(venue), webLink(factsOf(venue).website)].filter(Boolean).join(' · ');
}

/**
 * Give the tel: address of a phone number as OpenStreetMap writes it.
 * @param {string} phone The number, for example "+33 1 86 90 50 92".
 * @returns {string} For example "tel:+33186905092"; empty when no digits are left.
 */
function telLink(phone) {
  /** @type {string} */
  const digits = String(phone || '').replace(/[^\d+]/g, '');
  return /\d{6,}/.test(digits) ? `tel:${digits}` : '';
}

/**
 * Give the host name of a website, for the text of its link.
 * @param {string} url The address.
 * @returns {string} For example "daimant.co"; the address itself when it cannot be read.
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
 * Give the contact actions of a real venue, the only actions the app offers instead of a booking: its own website
 * when the listing has one, a call when it has a phone number, otherwise nothing. When the listing says the place
 * takes bookings (reservation yes, recommended or required) the words say so ("接受订位 · 看官网"), never that the
 * app or the website books anything. This app never books or confirms a table itself.
 * @param {Venue} venue A real venue.
 * @returns {ContactLink[]} The website first, then the call; empty when the listing has neither.
 */
export function contactLinks(venue) {
  /** @type {OsmFacts} */
  const facts = factsOf(venue);
  /** @type {boolean} */
  const books = RESERVES.includes(facts.reservation);
  /** @type {ContactLink[]} */
  const links = [];
  /** @type {string} */
  const site = webLink(facts.website);
  if (site) links.push({ href: site, label: t(books ? 'real.book.web' : 'real.contact.web'), web: true });
  /** @type {string} */
  const tel = telLink(facts.phone);
  if (tel) links.push({ href: tel, label: t(books ? 'real.book.tel' : 'real.contact.tel'), web: false });
  return links;
}

/**
 * Tell whether the listing says the place takes bookings and gives a way to reach it.
 * @param {Venue} venue A real venue.
 * @returns {boolean} True when a contact action stands for the booking (it then carries the primary weight).
 */
function bookable(venue) {
  return RESERVES.includes(factsOf(venue).reservation) && contactLinks(venue).length > 0;
}

/**
 * Give the big value of the 素食程度 cell: the kind as OpenStreetMap tags it, the same for every profile.
 * @param {Venue} venue A real venue.
 * @returns {string} 纯素, 素食, 有素食选项 or 素食选项有限: the same words as the list and the chips.
 */
function dietValue(venue) {
  if (venue.kind === 'vegan' || venue.kind === 'vegetarian') return KIND[venue.kind].label;
  return venue.level === 'limited' ? t('kind.limitedShort') : t('kind.options');
}

/**
 * Give the value and the small line of the 营业 cell.
 * @param {Venue} venue A real venue.
 * @returns {{value: string, sub: string, open: boolean}} For example {value: '营业中', sub: '至 22:30'},
 *   {value: '已打烊', sub: '明天 12:00 开门'} or {value: '不详', sub: '只有文字说明'}.
 */
function openCell(venue) {
  /** @type {OpenState} */
  const open = openState(venue);
  if (open.unknown) return { value: t('real.cell.unknown'), sub: factsOf(venue).hoursRaw ? t('real.cell.textOnly') : t('real.cell.noRecord'), open: false };
  if (open.open) return { value: t('real.cell.open'), sub: shortUntil(open.label), open: true };
  return { value: t('real.cell.closed'), sub: open.label, open: false };
}

/**
 * Shorten an open label for the small line of the 营业 cell, whose value already says the place is open: "营业至 22:30"
 * becomes "至 22:30" ("jusqu’à 22:30" in French); any other label stays as it is.
 * @param {string} label The label of openState().
 * @returns {string} The small line.
 */
function shortUntil(label) {
  /** @type {string} */
  const lead = t('open.until', { time: '' });
  return label.startsWith(lead) ? t('open.untilShort', { time: label.slice(lead.length) }) : label;
}

/**
 * Build the inside of the walk cell of the evidence strip.
 * @param {Distance} distance The distance from where distances start (the user's position, else the centre of Paris).
 * @returns {string} Label, value and the small line.
 */
function walkCell(distance) {
  /** @type {{label: string, value: string, unit: string}} */
  const walk = walkFact(distance);
  return html`<span class="venue-proof__label"><span class="venue-proof__hop" aria-hidden="true">${raw(icon('walk', { size: 14 }))}</span>${walk.label}</span>${walk.value
    ? html`<span class="venue-proof__value">${walk.value}<small> ${walk.unit}</small></span><span class="venue-proof__sub">${walkNote(distance).map((text, index) => html`${index ? ' ' : ''}<span class="venue-proof__bit">${text}</span>`)}</span>`
    : html`<span class="venue-proof__value venue-proof__value--none">${t('real.cell.unknown')}</span>`}`;
}

/**
 * Tell whether OpenStreetMap has any hours for a real venue, readable or only as text: without any, the page leaves
 * the hours out (no 营业 tile, no open line, no 营业时间 section) instead of saying "不详".
 * @param {Venue} venue A real venue.
 * @returns {boolean} True when the venue has opening hours in some form.
 */
function hasHours(venue) {
  return Boolean(venue.parsed || factsOf(venue).hoursRaw);
}

/**
 * Build the evidence strip of a spotlight look for a real venue: 素食程度 (a button to 按你的忌口), 营业 and 步行
 * (a filled button to 怎么去, the walking steps and public transport). There is no dish count and no rating: OpenStreetMap has neither.
 * @param {Venue} venue A real venue.
 * @param {Distance} distance Its distance from where distances start (the user's position, else the centre of Paris).
 * @returns {string} The strip.
 */
function proofMarkup(venue, distance) {
  return html`
    <div class="venue-proof${hasHours(venue) ? '' : ' venue-proof--two'}">
      <button class="venue-proof__cell venue-proof__fit" type="button" data-act="menu" data-part="proof-fit"><span class="venue-proof__label">${t('real.proof.diet')}</span><span class="venue-proof__value${dietValue(venue).length >= (currentLang() === 'zh' ? 4 : 11) ? ' venue-proof__value--long' : ''}">${dietValue(venue)}</span><span class="venue-proof__sub">${t('real.proof.bySelf')}</span><span class="sr-only">${t('real.toMine')}</span></button>
      ${hasHours(venue) ? html`<p class="venue-proof__cell" data-part="proof-open">${raw(openCellMarkup(venue))}</p>` : ''}
      <button class="venue-proof__cell venue-proof__go venue-proof__route" type="button" data-act="go">${walkCell(distance)}<span class="venue-proof__cta" aria-hidden="true">${t('real.route')}${raw(icon('next', { size: 12 }))}</span><span class="sr-only">${t('real.routeSr')}</span></button>
    </div>`;
}

/**
 * Build the inside of the 营业 cell.
 * @param {Venue} venue A real venue.
 * @returns {string} Label, value and the small line.
 */
function openCellMarkup(venue) {
  /** @type {{value: string, sub: string, open: boolean}} */
  const cell = openCell(venue);
  return html`<span class="venue-proof__label"><span class="venue-proof__hop" aria-hidden="true">${raw(icon('clock', { size: 14 }))}</span>${t('real.cell.hours')}</span><span class="venue-proof__value${cell.open ? '' : ' venue-proof__value--none'}">${cell.value}</span><span class="venue-proof__sub">${cell.sub}</span>`;
}

/**
 * Write today's hours of a real venue, for the fact line of the head.
 * @param {Venue} venue A real venue.
 * @returns {string} For example "12:00–14:30、19:00–22:30" or "休息"; empty when the hours could not be read.
 */
function todayHours(venue) {
  /** @type {number} */
  const today = nowParis().day;
  /** @type {{days: string, times: string, from: number, to: number} | undefined} */
  const row = venue.parsed ? weekRows(venue.parsed).find((entry) => entry.from <= today && today <= entry.to) : undefined;
  return row ? row.times : '';
}

/**
 * Build the open line of the head: the state now, then today's hours.
 * @param {Venue} venue A real venue.
 * @returns {string} The inside of the line.
 */
function openLineMarkup(venue) {
  /** @type {OpenState} */
  const open = openState(venue);
  /** @type {number} */
  const left = minutesLeft(venue);
  /** @type {string} */
  const status = left ? tn('list.closesIn', left) : open.label;
  if (open.unknown) {
    /** @type {OsmFacts} */
    const facts = factsOf(venue);
    /** @type {boolean} */
    const ask = Boolean(webLink(facts.website) || telLink(facts.phone));
    /* unknown hours are a gap in the data, not an alarm: grey, never the red of a closed place */
    return html`<span class="venue-head__unknown">${open.label}${ask ? t('real.askHours') : ''}</span>`;
  }
  /** @type {string} */
  const today = todayHours(venue);
  return html`<b class="${open.open && !left ? '' : 'venue-head__closed'}">${status}</b>${today ? html` · ${t('day.today')} <span class="venue-nowrap">${today}</span>` : ''}`;
}

/**
 * Build the head of a real venue's page: name; kind, cuisine and arrondissement; the evidence strip in a spotlight
 * look; the open state with today's hours; the distance in a plain look.
 * @param {Venue} venue A real venue.
 * @param {boolean} spotlit True for a spotlight look.
 * @returns {string} A header element.
 */
function headMarkup(venue, spotlit) {
  /** @type {Distance} */
  const distance = distanceOf(venue);
  /** @type {OsmFacts} */
  const facts = factsOf(venue);
  /** @type {string[]} */
  const line = [];
  if (cuisineWords(venue, 3).length) line.push(cuisineWords(venue, 3).join(listSep()));
  else if (CAT[venue.cat]) line.push(CAT[venue.cat].label);
  if (placeLabel(venue)) line.push(placeLabel(venue));
  /** @type {string} */
  const mark = KIND[venue.kind] ? KIND[venue.kind].mark : 'options';
  /** @type {string} */
  const booking = facts.reservation === 'required' ? t('real.booking.required') : facts.reservation === 'recommended' ? t('real.booking.recommended') : '';
  return html`
    <header class="venue-head">
      <h1 class="venue-head__name title-xl" tabindex="-1">${venue.name}</h1>
      <p class="venue-head__line"><span class="tag tag--${mark}">${realKindLabel(venue)}</span><span>${line.join(' · ')}</span>${booking ? html`<span class="tag">${booking}</span>` : ''}</p>
      <p class="venue-head__fit" data-part="head-fit"></p>
      ${spotlit ? proofMarkup(venue, distance) : ''}
      ${(spotlit && openState(venue).unknown) || !hasHours(venue) ? '' : html`<p class="venue-head__fact" data-part="open-line">${raw(openLineMarkup(venue))}</p>`}
      ${raw(siteNoticeMarkup(venue))}
      ${datesMarkup(venue)}
      ${!spotlit && Number.isFinite(distance.meters) ? html`<p class="venue-head__fact">${t('fresh.way', { direction: distance.direction, distance: formatMeters(distance.meters), walk: distance.minutes > FAR_WALK ? t('fresh.far') : t('fresh.walk', { minutes: formatMinutes(distance.minutes) }), how: wayWord(distance) })}</p>` : ''}
    </header>`;
}

/**
 * Build the one line about a closure or special hours the venue's own website announces for now or the next 30 days,
 * linked to the page that says so.
 * @param {Venue} venue A real venue.
 * @returns {string} The line, or '' when the site announces nothing.
 */
export function siteNoticeMarkup(venue) {
  /** @type {import('../site-facts.js').SiteNotice | null} */
  const notice = siteNotice(venue, parisToday());
  if (!notice) return '';
  return html`<p class="venue-head__fact venue-head__notice" data-part="site-notice"><a class="venue-out" href="${notice.url}" target="_blank" rel="noopener">${noticeText(notice)}${outWords(t('fresh.site'))}</a></p>`;
}

/**
 * Say, in small print linked to the page, that a value came from the venue's own website.
 * @param {string} url The page it was read on.
 * @returns {string} The note.
 */
function fromSiteMarkup(url) {
  return html`<a class="venue-fine venue-out" href="${url}" target="_blank" rel="noopener">${t('site.from')}${outWords(t('fresh.site'))}</a>`;
}

/**
 * Build the line of the head that says how fresh the facts are: when OpenStreetMap last had them checked and last
 * edited, as year and month, with 可能过时 in front when the newer date is more than STALE_MONTHS months old.
 * @param {Venue} venue A real venue.
 * @returns {string} The line.
 */
export function datesMarkup(venue) {
  /** @type {FactAge} */
  const age = factAge(venue);
  /** @type {string} */
  const words = factAgeText(age);
  return html`<p class="venue-head__dates" data-part="trust-dates">${age.stale ? html`<span class="venue-stale">${t('real.stale')}</span>` : ''}<span>${words || t('real.noDates')}</span>${age.stale ? html`<span class="sr-only">${t('real.staleSr', { n: STALE_MONTHS })}</span>` : ''}</p>`;
}

/**
 * Build the calm warning a real venue gets when something says it may have closed: the reason, the source with its
 * raw tag, and the way to check (call or website first, then the community check below).
 * @param {Venue} venue A real venue.
 * @returns {string} The warning, or an empty text when nothing says the place closed.
 */
export function closureMarkup(venue) {
  /** @type {ClosureSignal | null} */
  const signal = closureSignal(venue);
  if (!signal) return '';
  return html`
    <div class="venue-closed" role="note" aria-labelledby="venue-closed-title">
      <p class="venue-closed__title" id="venue-closed-title"><span class="venue-closed__mark" aria-hidden="true">${raw(icon('warning', { size: 18 }))}</span>${t('fresh.maybeClosed')}</p>
      <p class="venue-closed__why">${signal.reason}</p>
      <p class="venue-fine">${t('fresh.source')}${signal.href ? html`<a href="${signal.href}" target="_blank" rel="noopener">${signal.source}${outWords(t('fresh.sourceWord'))}</a>` : signal.source}<span class="venue-real__tag">${signal.tag}</span></p>
      <p class="venue-closed__next">${t('real.closed.next')}<button class="venue-link" type="button" data-trust="to-check">${t('real.closed.toCheck')}</button></p>
    </div>`;
}

/**
 * Build the inside of the community check: one row per question with two answer buttons and where the fact stands,
 * the two-person rule, the hint to tell us when the user's answer differs from the page, the 给我们提意见 button and
 * the owner's form.
 * @param {Venue} venue A real venue.
 * @returns {string} The markup.
 */
export function checkMarkup(venue) {
  /** @type {VenueCheck | undefined} */
  const mine = (state.myChecks || {})[venue.id];
  /** @type {Question[]} */
  const questions = questionsFor(venue);
  /** @type {boolean} */
  const differs = Boolean(mine && (mine.open === 'no' || mine.veg === 'no'));
  return html`
    <ul class="venue-check__list">${questions.map((question) => {
      /** @type {'yes' | 'no' | undefined} */
      const answer = mine ? mine[question.id] : undefined;
      return html`
      <li class="venue-check__row">
        <span class="venue-check__ask" id="venue-check-${question.id}">${question.ask}</span>
        <span class="venue-check__btns" role="group" aria-labelledby="venue-check-${question.id}">
          <button class="chip chip--flat venue-check__btn" type="button" aria-pressed="${String(answer === 'yes')}" data-trust="answer" data-q="${question.id}" data-a="yes">${question.yes}</button>
          <button class="chip chip--flat venue-check__btn" type="button" aria-pressed="${String(answer === 'no')}" data-trust="answer" data-q="${question.id}" data-a="no">${question.no}</button>
        </span>
        <span class="venue-check__state${answer ? ' is-mine' : ''}">${confirmLine(answer)}</span>
      </li>`;
    })}</ul>
    <p class="venue-fine">${t('real.check.fine', { n: CONFIRMS_NEEDED, more: CONFIRMS_NEEDED - 1 })}</p>
    ${differs ? html`<p class="venue-check__next">${t('real.check.differs', { button: quote(t('feedback.open')) })}</p>` : ''}
    <p class="venue-check__links">${raw(feedbackMarkup())}</p>`;
}

/**
 * Build the section of the community check, 还开着吗？还是素的吗？, labelled as a prototype that keeps its answers on
 * this device.
 * @param {Venue} venue A real venue.
 * @returns {string} The section.
 */
function checkSectionMarkup(venue) {
  return html`
    <section class="venue-section venue-check" aria-labelledby="venue-check-title">
      <h2 class="section-title" id="venue-check-title" tabindex="-1">${t('real.check.title')}</h2>
      <p class="venue-check__proto">${t('real.check.proto')}</p>
      <div data-part="trust-check">${raw(checkMarkup(venue))}</div>
    </section>`;
}

/**
 * Tell whether 给店员看 is the main button of a real venue's page: when the place does not take bookings through a
 * contact action and the diet tags do not settle it for the profile (check or ask), or the profile avoids anything at
 * all; never when the listing says the place has nothing for the profile (no). That is the usual case: the listing
 * has no menu, so the card for the waiter is how a meal gets ordered.
 * @param {Venue} venue A real venue.
 * @returns {boolean} True when the card button carries the primary weight.
 */
export function cardLeads(venue) {
  /** @type {DietFit} */
  const fit = dietFit(venue);
  /* where OpenStreetMap says the place cannot fit, the card is no longer the way to a meal there */
  if (fit.level === 'no') return false;
  return !bookable(venue) && (fit.level !== 'fits' || state.profile.avoid.length > 0);
}

/**
 * Build the action row of a real venue: its website and a call when the listing has them (contactLinks; the first
 * carries the primary weight when the place takes bookings), 给店员看 always, then 收藏 and 分享.
 * @param {Venue} venue A real venue.
 * @returns {string} The row with the hidden panel for a failed copy.
 */
function actionsMarkup(venue) {
  /** @type {ContactLink[]} */
  const links = contactLinks(venue);
  /** @type {boolean} */
  const books = bookable(venue);
  return html`
    <div class="venue-actions">
      <div class="venue-actions__main">
        ${links.map((link, index) => html`<a class="btn${books && index === 0 ? ' btn--primary' : ''}" href="${link.href}" data-contact="${link.web ? 'web' : 'tel'}"${link.web ? raw(' target="_blank" rel="noopener"') : ''}>${raw(icon(link.web ? 'globe' : 'phone', { size: 18 }))}${link.label}${link.web ? outWords(t('fresh.site')) : ''}</a>`)}
        <button class="btn${cardLeads(venue) ? ' btn--primary' : ''}" type="button" data-act="card">${raw(icon('dietcard', { size: 18 }))}${t('venue.showStaff')}</button>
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
 * Build the inside of 按你的忌口: the profile line with 改忌口, how the diet tags meet the profile and what that
 * means, and the notes on what else the profile avoids. The card for the waiter is the button above, not repeated.
 * @param {Venue} venue A real venue.
 * @returns {string} The markup.
 */
function fitMarkup(venue) {
  /** @type {DietFit} */
  const fit = dietFit(venue);
  return html`
    <p class="venue-mine__profile"><span>${profileLine(state.profile)}</span> · <button class="venue-link" type="button" data-act="profile">${t('list.editDiet')}</button></p>
    <p class="venue-real__fit"><span class="tag tag--l${fit.level === 'fits' ? ' tag--accent' : ''}">${fit.short}</span>${fit.label.replace(/\s*[，：:,]\s*/g, ' · ') !== fit.short ? html`<span class="venue-real__label">${fit.label}</span>` : ''}</p>
    <p class="venue-real__means">${fitMeans(venue, fit)}</p>
    ${fit.notes.length ? html`<ul class="venue-real__notes">${fit.notes.map((note) => html`<li>${note}</li>`)}</ul>` : ''}
    ${raw(menuCountBlock(venue))}`;
}

/**
 * Build the menu count of 按你的忌口 from data/menu-counts.json: "能吃 12 道（按菜单标注）", what the menu holds, and a
 * fine line on how it was counted with the menu page and its day. Without a count, the fine line of before: no menu
 * here, judged by the diet labels only.
 * @param {Venue} venue A real venue.
 * @returns {string} The markup.
 */
function menuCountBlock(venue) {
  /** @type {import('../store.js').EatCount | null} */
  const count = eatCount(venue);
  /** @type {import('../store.js').MenuCount | null} */
  const menu = menuCountOf(venue);
  if (!count || !menu) return html`<p class="venue-fine">${t('real.menu.none')}</p>`;
  /** @type {string} */
  const parts = t('real.menu.parts', { dishes: menu.dishes, vegan: menu.vegan, veg: menu.veg });
  /** @type {string} */
  const link = webLink(menu.url);
  return html`
    <p class="venue-real__fit venue-real__count"><span class="tag tag--l${count.n > 0 ? ' tag--accent' : ''}">${eatWords(count)}</span><span class="venue-real__label">${parts}</span></p>
    <p class="venue-fine">${t('real.menu.fine')}${link ? html` · <a href="${link}" target="_blank" rel="noopener">${t('real.menu.see')}</a>` : ''}${menu.d ? ` · ${t('real.menu.counted', { date: menu.d })}` : ''}</p>`;
}

/**
 * Build one row of 店铺标注 (the OpenStreetMap tags), with the raw tag in small type.
 * @param {string} label The row's name.
 * @param {string} words The value in words.
 * @param {string} tag The tag as written in OpenStreetMap, for example "takeaway=yes".
 * @returns {InfoRow} The row.
 */
function tagRow(label, words, tag) {
  return { label, body: html`${words}<span class="venue-real__tag">${tag}</span>` };
}

/**
 * Build the section 店铺标注 (the OpenStreetMap tags): one row per tag the place has, nothing for the tags it lacks.
 * @param {Venue} venue A real venue.
 * @returns {string} The section.
 */
function tagsMarkup(venue) {
  /** @type {OsmFacts} */
  const facts = factsOf(venue);
  /** @type {InfoRow[]} */
  const rows = [];
  /** @type {string[]} */
  const diet = [facts.vegan ? `diet:vegan=${facts.vegan}` : '', facts.veg ? `diet:vegetarian=${facts.veg}` : ''].filter(Boolean);
  rows.push(tagRow(t('real.proof.diet'), realKindLabel(venue), diet.join(' · ')));
  if (facts.dietOther) rows.push(tagRow(t('real.tag.conflict'), t('real.tag.conflictText'), facts.dietOther));
  if (CAT[venue.cat]) rows.push({ label: t('real.tag.cat'), body: html`${CAT[venue.cat].label}` });
  if (facts.cuisine) rows.push(tagRow(t('real.tag.cuisine'), cuisineWords(venue).join(listSep()) || facts.cuisine, `cuisine=${facts.cuisine}`));
  if (facts.takeaway) rows.push(tagRow(t('real.tag.takeaway'), osmWord('takeaway', facts.takeaway), `takeaway=${facts.takeaway}`));
  if (facts.delivery) rows.push(tagRow(t('real.tag.delivery'), osmWord('delivery', facts.delivery), `delivery=${facts.delivery}`));
  if (facts.outdoor) rows.push(tagRow(t('real.tag.outdoor'), osmWord('outdoor', facts.outdoor), `outdoor_seating=${facts.outdoor}`));
  if (facts.wheelchair) rows.push(tagRow(t('real.tag.wheelchair'), osmWord('wheelchair', facts.wheelchair), `wheelchair=${facts.wheelchair}`));
  if (facts.reservation) rows.push(tagRow(t('real.tag.reservation'), osmWord('reservation', facts.reservation), `reservation=${facts.reservation}`));
  if (facts.glutenFree) rows.push(tagRow(t('real.tag.glutenFree'), osmWord('glutenFree', facts.glutenFree), `diet:gluten_free=${facts.glutenFree}`));
  if (facts.lactoseFree) rows.push(tagRow(t('real.tag.lactoseFree'), osmWord('lactoseFree', facts.lactoseFree), `diet:lactose_free=${facts.lactoseFree}`));
  return html`
    <section class="venue-section" aria-labelledby="venue-osm-title">
      <h2 class="section-title" id="venue-osm-title">${t('real.tags.title')}</h2>
      <dl class="venue-info">${rows.map((row) => html`<div class="venue-info__row"><dt>${row.label}</dt><dd>${row.body}</dd></div>`)}</dl>
    </section>`;
}

/**
 * Build the section 营业时间: the week as OpenStreetMap gives it, today's row marked; the raw text when it could not
 * be read; a plain sentence when there is none.
 * @param {Venue} venue A real venue.
 * @returns {string} The section.
 */
function hoursMarkup(venue) {
  /** @type {OsmFacts} */
  const facts = factsOf(venue);
  /** @type {Array<{days: string, times: string, from: number, to: number}>} */
  const rows = venue.parsed ? weekRows(venue.parsed) : [];
  /** @type {number} */
  const today = nowParis().day;
  /** @type {import('../site-facts.js').SiteUse | null} */
  const site = siteUseOf(venue);
  if (!hasHours(venue)) return '';
  /** @type {string} */
  let body = '';
  if (rows.length) {
    body = html`<table class="venue-week"><caption class="sr-only">${t('real.hours.caption')}</caption><tbody>${rows.map((row) => {
      /** @type {boolean} */
      const now = row.from <= today && today <= row.to;
      return html`<tr${now ? raw(' class="is-today"') : ''}><th scope="row">${row.days}${now ? html`<span class="venue-week__today">${t('day.today')}</span>` : ''}</th><td>${row.times}</td></tr>`;
    })}</tbody></table>${/\bPH\b/.test(facts.hoursRaw) ? html`<p class="venue-fine">${t('real.hours.holidays')}</p>` : ''}`;
  } else if (facts.hoursRaw) {
    body = html`<p>${t('real.hours.raw')}</p><p class="venue-real__raw" lang="en">${facts.hoursRaw}</p>`;
  }
  return html`
    <section class="venue-section" aria-labelledby="venue-hours-title">
      <h2 class="section-title" id="venue-hours-title">${t('real.hours.title')}</h2>
      ${body}
      ${rows.length ? html`<p class="venue-fine">${t('real.hours.fine')}${site && site.hours ? html` ${raw(fromSiteMarkup(site.hoursUrl))}` : ''}</p>` : ''}
    </section>`;
}

/**
 * Build the section 地址和链接: the address, the website and the phone. The 步行 cell and the walk line lead here.
 * @param {Venue} venue A real venue.
 * @returns {string} The section.
 */
function linksMarkup(venue) {
  /** @type {OsmFacts} */
  const facts = factsOf(venue);
  /** @type {string} */
  const address = realAddress(venue);
  /** @type {string} */
  const site = webLink(facts.website);
  /** @type {string} */
  const tel = telLink(facts.phone);
  /** @type {InfoRow[]} */
  const rows = [];
  if (address) rows.push({ label: t('venue.address'), body: html`<span class="venue-info__line">${address}</span>` });
  if (site) rows.push({ label: t('venue.website'), body: html`<a class="venue-out" href="${site}" target="_blank" rel="noopener">${hostOf(site)}${outWords(t('fresh.site'))}</a>` });
  /** @type {import('../site-facts.js').SiteUse | null} */
  const fromSite = siteUseOf(venue);
  if (tel) rows.push({ label: t('real.info.phone'), body: html`<a class="venue-out" href="${tel}">${facts.phone}<span class="sr-only">${t('real.info.call')}</span></a>${fromSite && fromSite.phone ? html` ${raw(fromSiteMarkup(fromSite.phoneUrl))}` : ''}` });
  return html`
    <section class="venue-section venue-info-section" aria-labelledby="venue-info-title">
      <h2 class="section-title" id="venue-info-title" tabindex="-1">${t('real.info.title')}</h2>
      ${rows.length ? html`<dl class="venue-info">${rows.map((row, index) => html`<div class="venue-info__row"${index === 0 ? raw(' data-part="address"') : ''}><dt>${row.label}</dt><dd>${row.body}</dd></div>`)}</dl>` : ''}
      ${!site && !tel ? html`<p>${t('real.info.none')}</p>` : ''}
    </section>`;
}

/**
 * Build the section 评价: there are no reviews in the app yet, so it says so plainly (no stars, no sample reviewer)
 * and offers the one real way to tell us something about the place, 给我们提意见, which keeps the note on this device.
 * @returns {string} The section.
 */
export function reviewsMarkup() {
  return html`
    <section class="venue-section venue-reviews" aria-labelledby="venue-reviews-title">
      <h2 class="section-title" id="venue-reviews-title" tabindex="-1">${t('venue.reviewsTitle')}</h2>
      <div class="empty venue-reviews__empty">
        <p class="venue-reviews__none">${t('reviews.none')}</p>
        <p class="venue-fine">${t('reviews.noneHint')}</p>
        ${raw(feedbackMarkup(t('reviews.tell')))}
      </div>
    </section>`;
}

/**
 * Build the foot of a real venue's page: when the information was checked or last edited, and the credit.
 * @param {Venue} venue A real venue.
 * @returns {string} The foot.
 */
function footMarkup(venue) {
  /** @type {OsmFacts} */
  const facts = factsOf(venue);
  /** @type {string[]} */
  const dates = [];
  if (facts.checked) dates.push(t('real.foot.checked', { date: facts.checked }));
  if (facts.edited) dates.push(t('real.foot.edited', { date: facts.edited }));
  /** @type {string} */
  const base = data.meta.osm && data.meta.osm.base ? data.meta.osm.base.slice(0, 10) : '';
  return html`<p class="venue-fine venue-foot">${dates.join(' · ')}${dates.length ? html`<br>` : ''}${t('real.foot.data')} <a href="${OSM_COPYRIGHT}" target="_blank" rel="noopener">© OpenStreetMap contributors${outWords(t('real.foot.copyright'))}</a>${t('map.scope.odbl')}${base ? t('real.foot.snapshot', { date: base }) : ''}</p>`;
}

/**
 * Build the whole page of a real venue.
 * @param {Venue} venue A real venue.
 * @param {boolean} spotlit True when the look draws the page as a spotlight (evidence strip under the name).
 * @returns {string} The markup of the page.
 */
export function realPageMarkup(venue, spotlit) {
  return html`
    <article class="venue-page venue-page--real" data-id="${venue.id}">
      <div class="venue-top">
        <button class="venue-top__back" type="button" data-act="back">${raw(icon('back', { size: 18 }))}${t('venue.back')}</button>
        <button class="tag tag--l venue-top__fit" type="button" data-act="menu" data-part="fit" hidden><span data-part="fit-text"></span><span class="sr-only">${t('real.toMine')}</span></button>
      </div>
      ${headMarkup(venue, spotlit)}
      <div data-part="closure">${raw(closureMarkup(venue))}</div>
      ${raw(freshMarkup(venue))}
      <span data-part="actions-at" hidden></span>
      ${actionsMarkup(venue)}
      <section class="venue-section venue-mine" aria-labelledby="venue-mine-title">
        <h2 class="section-title venue-mine__title" id="venue-mine-title" tabindex="-1">${t('real.mine.title')}</h2>
        <div data-part="real-fit"></div>
      </section>
      ${raw(navSectionMarkup())}
      ${checkSectionMarkup(venue)}
      ${tagsMarkup(venue)}
      ${hoursMarkup(venue)}
      ${linksMarkup(venue)}
      ${reviewsMarkup()}
      ${footMarkup(venue)}
    </article>`;
}

/**
 * Draw the parts of a real venue's page that follow the profile: the fit line of the head, the pill of the top row,
 * 按你的忌口 and the weight of 给店员看.
 * @param {HTMLElement} root The venue view.
 * @param {Venue} venue The real venue on the page.
 * @returns {void}
 */
export function drawRealFit(root, venue) {
  /** @type {DietFit} */
  const fit = dietFit(venue);
  /** @type {HTMLElement | null} */
  const pill = qs('[data-part="fit"]', root);
  /** @type {HTMLElement | null} */
  const label = qs('[data-part="fit-text"]', root);
  /** @type {HTMLElement | null} */
  const box = qs('[data-part="real-fit"]', root);
  /** @type {HTMLElement | null} */
  const card = qs('.venue-actions__main [data-act="card"]', root);
  /** @type {HTMLElement | null} */
  const head = qs('[data-part="head-fit"]', root);
  if (head) {
    head.textContent = headFitText(venue, fit);
    head.dataset.level = fit.level;
  }
  if (label) label.textContent = fit.short;
  if (pill) pill.classList.toggle('tag--accent', fit.level === 'fits');
  if (box) mount(box, fitMarkup(venue));
  if (card) card.classList.toggle('btn--primary', cardLeads(venue));
}

/**
 * Draw the open state of a real venue's page again, for the new minute of the Paris clock.
 * @param {HTMLElement} root The venue view.
 * @param {Venue} venue The real venue on the page.
 * @returns {void}
 */
export function drawRealOpen(root, venue) {
  /** @type {HTMLElement | null} */
  const line = qs('[data-part="open-line"]', root);
  /** @type {HTMLElement | null} */
  const cell = qs('[data-part="proof-open"]', root);
  if (line) mount(line, openLineMarkup(venue));
  if (cell) mount(cell, openCellMarkup(venue));
}
