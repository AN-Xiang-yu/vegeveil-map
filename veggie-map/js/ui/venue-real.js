/**
 * The venue page of a real place (OpenStreetMap). One screen, one primary action: the name, one diet sentence, one
 * line with the open state and the walk, the photo strip (js/ui/photos.js fills the photos slot under the head: the
 * street photo facing the venue from Panoramax, dish photos people shared after moderation, this device's own), the 3D
 * view of its building when open data has one (js/ui/storefront.js fills the storefront slot after it), then
 * 电话 · 给店员看 (收藏 and 分享 as small icons; the way there starts from the dock's 出发). Everything else
 * is behind one 更多信息 disclosure. There is no rating, sample review or booking flow.
 * js/ui/venue.js draws the page and handles its buttons; this module builds the markup.
 */
import { data, state, openState, distanceOf, FAR_WALK, minutesLeft, dietFit, nowParis, unknownOfBase, hereIsReal } from '../store.js';
import { html, raw, mount, qs } from '../dom.js';
import { icon } from '../icons.js';
import { KIND, CAT, profileLine, realKindLabel, webLink, placeLabel, cuisineWords, wayWords, itemWord } from '../labels.js';
import { t, tn, listSep } from '../i18n.js';
import { weekRows } from '../osm-hours.js';
import { eatCount, eatWords, menuCountOf } from '../store.js';
import { factAge, factAgeText, closureSignal, STALE_MONTHS } from '../trust.js';
import { navSectionMarkup } from './venue-nav.js';
import { siteNotice, siteUseOf, noticeText, parisToday } from '../site-facts.js';
import { freshMarkup, feedbackMarkup } from './fresh.js';
import { reportsMarkup } from './report-view.js';
import { ownerFactsMarkup, ownerLinkMarkup } from './owner-view.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {import('../store.js').Distance} Distance
 * @typedef {import('../store.js').DietFit} DietFit
 * @typedef {import('../store.js').OpenState} OpenState
 * @typedef {import('../store.js').ParisNow} ParisNow
 * @typedef {import('../store.js').OsmFacts} OsmFacts
 * @typedef {{label: string, body: string}} InfoRow
 * @typedef {{href: string, label: string, web: boolean}} ContactLink
 * @typedef {import('../trust.js').FactAge} FactAge
 * @typedef {import('../trust.js').ClosureSignal} ClosureSignal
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
 * Give the contact actions of a real venue: its own website when the listing has one, a call when it has a phone
 * number, otherwise nothing. They are named plainly (官网, 电话): this app never books or confirms a table itself.
 * @param {Venue} venue A real venue.
 * @returns {ContactLink[]} The website first, then the call; empty when the listing has neither.
 */
export function contactLinks(venue) {
  /** @type {OsmFacts} */
  const facts = factsOf(venue);
  /** @type {ContactLink[]} */
  const links = [];
  /** @type {string} */
  const site = webLink(facts.website);
  if (site) links.push({ href: site, label: t('real.contact.web'), web: true });
  /** @type {string} */
  const tel = telLink(facts.phone);
  if (tel) links.push({ href: tel, label: t('real.contact.tel'), web: false });
  return links;
}

/**
 * Tell whether OpenStreetMap has any hours for a real venue, readable or only as text: without any, the page leaves
 * the hours out (no open state, no weekly hours) instead of saying "不详".
 * @param {Venue} venue A real venue.
 * @returns {boolean} True when the venue has opening hours in some form.
 */
function hasHours(venue) {
  return Boolean(venue.parsed || factsOf(venue).hoursRaw);
}

/**
 * Write the one diet sentence of the head: how the place meets the profile, with what is left to ask. The menu count
 * has its own chip under it (menuChipMarkup()). The details (what the tags mean, notes on each 忌口) are under 更多信息.
 * @param {Venue} venue A real venue.
 * @param {DietFit} fit Its fit for the profile.
 * @returns {string} For example "✓ 合你的吃法 · 五辛要问店员", "有素食选项 · 哪几道要问店员", "以肉为主".
 */
export function dietSentence(venue, fit) {
  /** @type {string[]} */
  const parts = [];
  if (factsOf(venue).dietOther && venue.kind !== 'options') parts.push(t('real.sum.conflict'));
  else if (fit.level === 'fits') parts.push(t('real.sum.fits'));
  else if (fit.level === 'no') parts.push(fit.short);
  else if (fit.level === 'check') parts.push(t('real.sum.check', { unknown: unknownOfBase(state.profile.base) }));
  else parts.push(fit.veganListed && state.profile.base === 'vegan' ? t('real.sum.vegan') : t('real.sum.ask'));
  if (fit.level !== 'no') {
    if (state.profile.avoid.includes('allium')) parts.push(t('real.sum.allium'));
    else if (state.profile.avoid.length) parts.push(t('real.sum.avoid'));
  }
  return parts.join(' · ');
}

/**
 * Build the menu chip of the head, right under the diet sentence: how many dishes the venue's own menu labels for the
 * profile ("菜单标素 8 道 · 纯素 3 道", "菜单标素 19 道 · 全是纯素"; a 纯素 profile leads with the vegan count, "菜单标纯素 3 道 · 另有蛋奶素 5 道"),
 * as a link to that menu (data/menu-counts.json). When the profile avoids 五辛, or eggs with a 奶素 base, a fine line
 * says the labels do not cover them. Without a count, one small grey line says there is no menu data.
 * @param {Venue} venue A real venue.
 * @returns {string} The markup.
 */
export function menuChipMarkup(venue) {
  /** @type {import('../store.js').EatCount | null} */
  const count = eatCount(venue);
  /** @type {import('../store.js').MenuCount | null} */
  const menu = menuCountOf(venue);
  if (!count || !menu) return html`<p class="venue-menu venue-menu--none" data-part="menu-chip">${t('real.chip.none')}</p>`;
  /** @type {string[]} */
  const words = [eatWords(count, venue)];
  if (count.n > 0 && count.vegan && menu.veg > 0) words.push(t('real.chip.alsoVeg', { n: menu.veg, word: itemWord(venue, menu.veg) }));
  else if (count.n > 0 && !count.vegan && menu.vegan > 0) words.push(menu.veg > 0 ? t('real.chip.ofVegan', { n: menu.vegan, word: itemWord(venue, menu.vegan) }) : t('real.chip.allVegan'));
  /** @type {boolean} */
  const allium = state.profile.avoid.includes('allium');
  /** @type {boolean} */
  const egg = state.profile.base === 'lacto' && !count.vegan;
  /** @type {string} */
  const ask = count.n > 0 && (allium || egg) ? t(allium && egg ? 'real.chip.askBoth' : allium ? 'real.chip.askAllium' : 'real.chip.askEgg') : '';
  /** @type {string} */
  const link = webLink(menu.url);
  /** @type {string} */
  const inside = html`${raw(icon('fork', { size: 16 }))}<b>${words.join(' · ')}</b>${link ? html`<span class="venue-menu__see">${t('real.menu.see')}</span>${raw(icon('next', { size: 14 }))}` : ''}`;
  return html`<div class="venue-menu" data-part="menu-chip">${link
    ? html`<a class="venue-menu__chip${count.n > 0 ? '' : ' is-zero'}" href="${link}" target="_blank" rel="noopener" data-contact="menu">${raw(inside)}${outWords(t('real.menu.see'))}</a>`
    : html`<span class="venue-menu__chip${count.n > 0 ? '' : ' is-zero'}">${raw(inside)}</span>`}${ask ? html`<p class="venue-menu__ask">${ask}</p>` : ''}</div>`;
}

/**
 * Build the one line of the head that says when and how far: the open state now ("营业中至 14:30", "明天 12:00
 * 开门", a holiday's name first) and the walk from where distances start, the same origin as the route.
 * @param {Venue} venue A real venue.
 * @returns {string} The inside of the line.
 */
function openLineMarkup(venue) {
  /** @type {OpenState} */
  const open = openState(venue);
  /** @type {number} */
  const left = minutesLeft(venue);
  /** @type {string} */
  const way = wayWords(distanceOf(venue), hereIsReal(), FAR_WALK);
  /** @type {string} */
  let status = '';
  if (hasHours(venue)) {
    if (open.unknown) {
      /* unknown hours are a gap in the data, not an alarm: grey, never the red of a closed place */
      status = html`<span class="venue-head__unknown">${open.label}</span>`;
    } else {
      /** @type {string} */
      const words = left ? tn('list.closesIn', left) : open.label;
      status = html`<b class="${open.open && !left ? 'venue-head__open' : 'venue-head__closed'}">${open.note ? `${open.note} · ` : ''}${words}</b>`;
    }
  }
  return html`${raw(status)}${status && way ? ' · ' : ''}${way}`;
}

/**
 * Build the head of a real venue's page: the name with 收藏 and 分享 as small icons; one line with the kind, the cuisine and the place; the one diet
 * sentence; the one line with the open state and the walk, and under it the one-line notice the venue's own site
 * gives for a closure or special hours.
 * @param {Venue} venue A real venue.
 * @returns {string} A header element.
 */
function headMarkup(venue) {
  /** @type {string[]} */
  const line = [];
  if (cuisineWords(venue, 2).length) line.push(cuisineWords(venue, 2).join(listSep()));
  else if (CAT[venue.cat]) line.push(CAT[venue.cat].label);
  if (placeLabel(venue)) line.push(placeLabel(venue));
  /** @type {string} */
  const mark = KIND[venue.kind] ? KIND[venue.kind].mark : 'options';
  return html`
    <header class="venue-head">
      <div class="venue-head__top">
        <h1 class="venue-head__name title-xl" tabindex="-1">${venue.name}</h1>
        <span class="venue-head__icons">
          <button class="icon-btn icon-btn--soft venue-act" type="button" aria-pressed="false" data-act="save" aria-label="${t('venue.save')}"><span class="venue-act__icon">${raw(icon('heart', { size: 20, cls: 'venue-act__off' }))}${raw(icon('heart', { size: 20, fill: true, cls: 'venue-act__on' }))}</span><span class="sr-only" data-part="save-label">${t('venue.save')}</span></button>
          <button class="icon-btn icon-btn--soft venue-act" type="button" data-act="share" aria-label="${t('venue.share')}"><span class="venue-act__icon">${raw(icon('share', { size: 20 }))}</span></button>
        </span>
      </div>
      <p class="venue-head__line"><span class="tag tag--${mark}">${realKindLabel(venue)}</span><span>${line.join(' · ')}</span></p>
      <p class="venue-head__fit" data-part="head-fit"></p>
      <div data-part="menu-at"></div>
      <p class="venue-head__fact" data-part="open-line">${raw(openLineMarkup(venue))}</p>
      ${raw(siteNoticeMarkup(venue))}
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
 * Build the inside of the community check: the one-tap reports of js/ui/report-view.js (今天没开, 能吃素,
 * 其实不能吃素 and 更多), with what people reported above them. js/ui/trust.js and js/ui/reports.js draw it again.
 * @param {Venue} venue A real venue.
 * @returns {string} The markup.
 */
export function checkMarkup(venue) {
  return reportsMarkup(venue);
}

/**
 * Tell whether 给店员看 is the main button of a real venue's page: when the diet tags do not settle it for the
 * profile (check or ask), or the profile avoids anything at all; never when the listing says the place has nothing
 * for the profile (no). That is the usual case: the listing has no menu, so the card for the waiter is how a meal
 * gets ordered. Otherwise neither button of the row leads (the dock's 出发 does).
 * @param {Venue} venue A real venue.
 * @returns {boolean} True when the card button carries the primary weight.
 */
export function cardLeads(venue) {
  /** @type {DietFit} */
  const fit = dietFit(venue);
  if (fit.level === 'no') return false;
  return fit.level !== 'fits' || state.profile.avoid.length > 0;
}

/**
 * Build the action row of a real venue: 电话 when the listing has a number and 给店员看 (收藏 and 分享 are small
 * icons next to the name). The way there starts from the dock's centre key 出发, the one big button while a venue
 * is open, so the row has no 路线 of its own: two equal routes would only compete. The website is under 更多信息.
 * @param {Venue} venue A real venue.
 * @returns {string} The row with the hidden panel for a failed copy.
 */
function actionsMarkup(venue) {
  /** @type {ContactLink | undefined} */
  const call = contactLinks(venue).find((link) => !link.web);
  /** @type {boolean} */
  const card = cardLeads(venue);
  return html`
    <div class="venue-actions">
      <div class="venue-actions__main">
        ${call ? html`<a class="btn" href="${call.href}" data-contact="tel">${raw(icon('phone', { size: 18 }))}${call.label}</a>` : ''}
        <button class="btn${card ? ' btn--primary' : ''}" type="button" data-act="card">${raw(icon('dietcard', { size: 18 }))}${t('venue.showStaff')}</button>
      </div>
      <div class="venue-share" data-part="share" hidden>
        <p>${t('venue.share.failed')}</p>
        <textarea class="field venue-share__text" rows="3" readonly aria-label="${t('venue.share.text')}"></textarea>
        <button class="venue-link" type="button" data-act="share-close">${t('venue.share.close')}</button>
      </div>
    </div>`;
}

/**
 * Build what the diet sentence of the head stands on, for 更多信息: what the tags mean for the profile, the notes on
 * each 忌口 and how the menu count was made.
 * @param {Venue} venue A real venue.
 * @returns {string} The markup.
 */
function fitMarkup(venue) {
  /** @type {DietFit} */
  const fit = dietFit(venue);
  return html`
    <p class="venue-real__means">${fitMeans(venue, fit)}</p>
    ${fit.notes.length ? html`<ul class="venue-real__notes">${fit.notes.map((note) => html`<li>${note}</li>`)}</ul>` : ''}
    ${raw(menuCountBlock(venue))}`;
}

/**
 * Build the menu line of 更多信息 from data/menu-counts.json: what the menu holds and how it was counted, with the
 * menu page and its day. Without a count, one fine line: no menu here, judged by the diet labels only.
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
  const link = webLink(menu.url);
  return html`<p class="venue-fine">${t('real.menu.parts', { dishes: menu.dishes, vegan: menu.vegan, veg: menu.veg })}${t('fmt.sep')}${t('real.menu.fine')}${link ? html` · <a href="${link}" target="_blank" rel="noopener">${t('real.menu.see')}${outWords(t('real.menu.see'))}</a>` : ''}${menu.d ? ` · ${t('real.menu.counted', { date: menu.d })}` : ''}</p>`;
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
  /** @type {ParisNow} */
  const now = nowParis();
  /** @type {Array<{days: string, times: string, from: number, to: number, note: string}>} */
  const rows = venue.parsed ? weekRows(venue.parsed, now.date) : [];
  /** @type {number} */
  const today = now.day;
  /** @type {string[]} */
  const dated = venue.parsed && venue.parsed.ok ? venue.parsed.dated : [];
  /** @type {import('../site-facts.js').SiteUse | null} */
  const site = siteUseOf(venue);
  if (!hasHours(venue)) return '';
  /** @type {string} */
  let body = '';
  if (rows.length) {
    body = html`<table class="venue-week"><caption class="sr-only">${t('real.hours.caption')}</caption><tbody>${rows.map((row) => {
      /** @type {boolean} */
      const now = row.from <= today && today <= row.to;
      return html`<tr${now ? raw(' class="is-today"') : ''}><th scope="row">${row.days}${now ? html`<span class="sr-only"> · </span><span class="venue-week__today">${t('day.today')}</span>` : ''}</th><td>${row.note ? html`<span class="venue-week__note">${row.note}</span>` : ''}${row.times}</td></tr>`;
    })}</tbody></table>${dated.length ? html`<p class="venue-fine">${t('real.hours.dated')}<span lang="en">${dated.join('; ')}</span></p>` : ''}`;
  } else if (facts.hoursRaw) {
    body = html`<p>${t('real.hours.raw')}</p><p class="venue-real__raw" lang="en">${facts.hoursRaw}</p>`;
  }
  return html`
    <div class="venue-more__part">
      <h3 class="venue-more__title" id="venue-hours-title">${t('real.hours.title')}</h3>
      ${body}
      ${site && site.hours ? html`<p class="venue-fine">${raw(fromSiteMarkup(site.hoursUrl))}</p>` : ''}
    </div>`;
}

/**
 * Build the part 地址和链接 of 更多信息: the address with a copy button, the website and the phone.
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
  if (address) rows.push({ label: t('venue.address'), body: html`<span class="venue-info__line">${address}</span> <button class="venue-link" type="button" data-act="copy-address">${t('venue.copy')}</button>` });
  if (site) rows.push({ label: t('venue.website'), body: html`<a class="venue-out" href="${site}" target="_blank" rel="noopener">${hostOf(site)}${outWords(t('fresh.site'))}</a>` });
  /** @type {import('../site-facts.js').SiteUse | null} */
  const fromSite = siteUseOf(venue);
  if (tel) rows.push({ label: t('real.info.phone'), body: html`<a class="venue-out" href="${tel}">${facts.phone}<span class="sr-only">${t('real.info.call')}</span></a>${fromSite && fromSite.phone ? html` ${raw(fromSiteMarkup(fromSite.phoneUrl))}` : ''}` });
  return rows.length ? html`<dl class="venue-info">${rows.map((row, index) => html`<div class="venue-info__row"${index === 0 ? raw(' data-part="address"') : ''}><dt>${row.label}</dt><dd>${row.body}</dd></div>`)}</dl>` : '';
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
 * Build the whole page of a real venue: the head (name, one diet sentence, one hours-and-walk line), the actions,
 * the way there (opened by the dock's 出发), and everything else behind one 更多信息 disclosure: what the diet sentence stands
 * on, the week's hours, address and links, the notes from the venue's site and the hygiene inspection, the dates,
 * the community check, 信息不对？, 我是店主 and the data credit.
 * @param {Venue} venue A real venue.
 * @returns {string} The markup of the page.
 */
export function realPageMarkup(venue) {
  return html`
    <article class="venue-page venue-page--real" data-id="${venue.id}">
      <div class="venue-top">
        <button class="venue-top__back" type="button" data-act="back">${raw(icon('back', { size: 18 }))}${t('venue.back')}</button>
        <button class="list-diet venue-top__diet" type="button" data-act="profile"><span class="list-diet__text" data-part="diet-text"></span>${raw(icon('next', { size: 14 }))}</button>
      </div>
      ${headMarkup(venue)}
      <div class="venue-photos" data-part="photos" hidden></div>
      <div class="venue-storefront" data-part="storefront" hidden></div>
      <div data-part="closure">${raw(closureMarkup(venue))}</div>
      ${actionsMarkup(venue)}
      <div class="venue-nav-box" id="venue-nav-box" data-part="nav-box" hidden>${raw(navSectionMarkup())}</div>
      <details class="venue-more" data-part="more">
        <summary class="venue-more__summary"><span>${t('real.more')}</span>${raw(icon('next', { size: 16 }))}</summary>
        <div class="venue-more__body">
          <div class="venue-more__part" data-part="real-fit"></div>
          ${hoursMarkup(venue)}
          ${raw(ownerFactsMarkup(venue))}
          <div class="venue-more__part">
            <h3 class="venue-more__title" id="venue-info-title" tabindex="-1">${t('real.info.title')}</h3>
            ${linksMarkup(venue)}
            ${raw(freshMarkup(venue))}
          </div>
          <div class="venue-more__part venue-check">
            <h3 class="venue-more__title" id="venue-check-title" tabindex="-1">${t('real.check.title')}</h3>
            <div data-part="trust-check">${raw(checkMarkup(venue))}</div>
            ${raw(feedbackMarkup(t('real.wrong')))}
            ${raw(ownerLinkMarkup())}
          </div>
          ${datesMarkup(venue)}
          ${footMarkup(venue)}
        </div>
      </details>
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
  const diet = qs('[data-part="diet-text"]', root);
  /** @type {HTMLElement | null} */
  const box = qs('[data-part="real-fit"]', root);
  /** @type {HTMLElement | null} */
  const card = qs('.venue-actions__main [data-act="card"]', root);
  /** @type {HTMLElement | null} */
  const head = qs('[data-part="head-fit"]', root);
  if (head) {
    head.textContent = dietSentence(venue, fit);
    head.dataset.level = fit.level;
  }
  /** @type {HTMLElement | null} */
  const menuAt = qs('[data-part="menu-at"]', root);
  if (menuAt) mount(menuAt, menuChipMarkup(venue));
  if (diet) {
    diet.textContent = profileLine(state.profile);
    diet.parentElement?.setAttribute('aria-label', t('list.dietLabel', { line: t('list.diet', { line: profileLine(state.profile) }) }));
  }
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
  if (line) mount(line, openLineMarkup(venue));
}
