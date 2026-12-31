/**
 * Facts from the venues' own websites (data/site-facts.json, or GET /api/site-facts of the server when one is
 * configured): opening hours when OpenStreetMap has none, a phone number when it has none, and dated closure or
 * holiday notices. Only what helps is used, and never two conflicting values: when the site and OpenStreetMap
 * disagree on the phone, the file names the newer source ("prefer") and only that one is kept; OpenStreetMap's hours
 * are never replaced.
 */

import { parseHours } from './osm-hours.js';
import { t } from './i18n.js';

/**
 * @typedef {import('./store.js').Venue} Venue
 * @typedef {{type: 'closed' | 'hours', from: string, to: string, hours: string, opens: string, closes: string,
 *   reopen: string, url: string}} SiteNotice One notice of the site: a closure or special hours from one day to
 *   another (from is '' when the site gives only the end: "fermé jusqu'au 5 janvier", "réouverture le 5 janvier").
 * @typedef {{hours: string, hoursUrl: string, phone: string, phoneUrl: string,
 *   preferPhone: boolean, notices: SiteNotice[], d: string}} SiteFact What the app may use of one venue's entry.
 * @typedef {{hours: boolean, hoursUrl: string, phone: boolean, phoneUrl: string, notices: SiteNotice[]}} SiteUse What
 *   a venue took from its website (venue.site): hours and phone true when they came from there.
 */

/**
 * The bundled file.
 * @type {string}
 */
export const SITE_FACTS_FILE = 'data/site-facts.json';
/**
 * The path of the server's facts, after the server address (veggie-server, GET /api/site-facts).
 * @type {string}
 */
export const SITE_FACTS_API = '/api/site-facts';
/**
 * How long the server may take before the bundled file is used, in milliseconds.
 * @type {number}
 */
export const SITE_FACTS_API_TIMEOUT_MS = 4000;
/**
 * How many days ahead a notice is shown.
 * @type {number}
 */
export const NOTICE_DAYS = 30;

/** @type {RegExp} */
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** @type {RegExp} */
const LINK = /^https?:\/\/[^\s<>"]+$/;
/** @type {RegExp} */
const CLOCK = /^\d{2}:\d{2}$/;

/**
 * Keep a text value that matches a pattern.
 * @param {unknown} value Any value.
 * @param {RegExp} pattern The shape it must have.
 * @returns {string} The text, or '' when it is not a text of that shape.
 */
function shaped(value, pattern) {
  return typeof value === 'string' && pattern.test(value) ? value : '';
}

/**
 * Read one notice of the file.
 * @param {unknown} value The notice as written.
 * @returns {SiteNotice | null} The notice, or null when it is not usable.
 */
function cleanNotice(value) {
  if (!value || typeof value !== 'object') return null;
  /** @type {Record<string, unknown>} */
  const item = /** @type {Record<string, unknown>} */ (value);
  /** @type {string} */
  const to = shaped(item.to, DAY);
  /** @type {string} */
  const from = shaped(item.from, DAY);
  /** @type {string} */
  const url = shaped(item.url, LINK);
  if (!to || !url || (item.type !== 'closed' && item.type !== 'hours') || (from && from > to)) return null;
  /** @type {string} */
  const hours = typeof item.hours === 'string' && /^\d{2}:\d{2}-\d{2}:\d{2}(,\d{2}:\d{2}-\d{2}:\d{2})*$/.test(item.hours) ? item.hours : '';
  return { type: item.type, from, to, hours, opens: shaped(item.opens, CLOCK), closes: shaped(item.closes, CLOCK), reopen: shaped(item.reopen, DAY), url };
}

/**
 * Read the facts file. Only entries of the venue's own site are used: not a parked domain, not a site whose name or
 * address is another place's.
 * @param {unknown} file The parsed file ({meta, venues: {<venue id>: entry}}), or anything else.
 * @returns {Map<string, SiteFact>} The usable facts by venue id; empty when the file is missing or broken.
 */
export function cleanSiteFacts(file) {
  /** @type {Map<string, SiteFact>} */
  const facts = new Map();
  /** @type {unknown} */
  const venues = file && typeof file === 'object' ? /** @type {Record<string, unknown>} */ (file).venues : null;
  if (!venues || typeof venues !== 'object') return facts;
  for (const [id, value] of Object.entries(/** @type {Record<string, unknown>} */ (venues))) {
    if (!value || typeof value !== 'object') continue;
    /** @type {Record<string, unknown>} */
    const entry = /** @type {Record<string, unknown>} */ (value);
    if (entry.kind !== 'site' || entry.parked || entry.nameAgree === false || entry.addressAgree === false || entry.ldMulti) continue;
    /** @type {Record<string, unknown>} */
    const prefer = entry.prefer && typeof entry.prefer === 'object' ? /** @type {Record<string, unknown>} */ (entry.prefer) : {};
    /** @type {SiteNotice[]} */
    const notices = entry.unreachable || !Array.isArray(entry.notices) ? [] : /** @type {SiteNotice[]} */ (entry.notices.map(cleanNotice).filter(Boolean));
    /** @type {SiteFact} */
    const fact = {
      hours: typeof entry.hours === 'string' && entry.hours.length <= 200 ? entry.hours : '',
      hoursUrl: shaped(entry.hoursUrl, LINK) || shaped(entry.final, LINK) || shaped(entry.url, LINK),
      phone: typeof entry.phone === 'string' && /^\+33 \d( \d\d){4}$/.test(entry.phone) ? entry.phone : '',
      phoneUrl: shaped(entry.phoneUrl, LINK) || shaped(entry.final, LINK) || shaped(entry.url, LINK),
      preferPhone: prefer.phone === 'site',
      notices,
      d: shaped(entry.d, DAY),
    };
    if (fact.hours || fact.phone || fact.notices.length) facts.set(id, fact);
  }
  return facts;
}

/**
 * Read the facts: the server's when a server is configured and answers in time, else the bundled file.
 * @param {string | null} base The server address ('' for the same origin), or null for no server.
 * @param {(path: string, fallback: unknown) => Promise<unknown>} getJson Reads a file of the app.
 * @returns {Promise<unknown>} The decoded file, or null.
 */
export async function readSiteFacts(base, getJson) {
  if (base !== null) {
    /** @type {AbortController} */
    const controller = new AbortController();
    /** @type {ReturnType<typeof setTimeout>} */
    const timer = setTimeout(() => controller.abort(), SITE_FACTS_API_TIMEOUT_MS);
    try {
      /** @type {Response} */
      const response = await fetch(`${base}${SITE_FACTS_API}`, { signal: controller.signal });
      /** @type {unknown} */
      const value = response.ok ? await response.json() : null;
      if (value && typeof value === 'object' && /** @type {Record<string, unknown>} */ (value).venues && typeof (/** @type {Record<string, unknown>} */ (value)).venues === 'object') return value;
    } catch (error) {
      /* no server, a slow one or a page instead of JSON: the bundled file below */
    } finally {
      clearTimeout(timer);
    }
  }
  return getJson(SITE_FACTS_FILE, null);
}

/**
 * Put the website facts into the venues: the site's hours only when OpenStreetMap has none (a site's structured
 * hours are sometimes a template's, so they never replace OpenStreetMap's); the site's phone when OpenStreetMap has
 * none or when the site is the newer of two that disagree (prefer.phone, worked out by the tool); the notices
 * always. A value an owner corrected (venue.owner, approved by a moderator) is never replaced. A replaced value is
 * not shown next to the other, so a page never shows two different values.
 * @param {Venue[]} venues The venues (changed in place).
 * @param {Map<string, SiteFact>} facts The facts by venue id.
 * @returns {number} How many venues took something.
 */
export function applySiteFacts(venues, facts) {
  /** @type {number} */
  let used = 0;
  for (const venue of venues) {
    /** @type {SiteFact | undefined} */
    const fact = facts.get(venue.id);
    if (!fact || venue.source !== 'osm' || !venue.osm) continue;
    /** @type {SiteUse} */
    const site = { hours: false, hoursUrl: '', phone: false, phoneUrl: '', notices: fact.notices };
    /* an owner's correction a moderator approved (js/overrides.js, applied before) always wins */
    /** @type {{hours?: string, phone?: string} | undefined} */
    const owner = venue.owner;
    if (fact.hours && !venue.osm.hoursRaw && !(owner && owner.hours)) {
      /** @type {import('./osm-hours.js').Hours} */
      const parsed = parseHours(fact.hours);
      if (parsed && parsed.ok) {
        venue.parsed = parsed;
        venue.osm.hoursRaw = fact.hours;
        site.hours = true;
        site.hoursUrl = fact.hoursUrl;
      }
    }
    if (fact.phone && (!venue.osm.phone || fact.preferPhone) && !(owner && owner.phone)) {
      venue.osm.phone = fact.phone;
      site.phone = true;
      site.phoneUrl = fact.phoneUrl;
    }
    if (site.hours || site.phone || site.notices.length) {
      venue.site = site;
      used += 1;
    }
  }
  return used;
}

/**
 * Give the day in Paris.
 * @param {Date} [at] The moment (now when left out).
 * @returns {string} YYYY-MM-DD.
 */
export function parisToday(at = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  } catch (error) {
    return new Date(at.getTime() + 3600000).toISOString().slice(0, 10);
  }
}

/**
 * Give the website facts a venue took (venue.site).
 * @param {Venue} venue The venue.
 * @returns {SiteUse | null} What it took, or null.
 */
export function siteUseOf(venue) {
  return venue && venue.site && typeof venue.site === 'object' ? venue.site : null;
}

/**
 * Pick the notice to show: the current one, else the next one starting within NOTICE_DAYS days.
 * @param {Venue} venue The venue.
 * @param {string} today The day in Paris, YYYY-MM-DD.
 * @returns {SiteNotice | null} The notice, or null.
 */
export function siteNotice(venue, today) {
  /** @type {SiteUse | null} */
  const site = siteUseOf(venue);
  if (!site) return null;
  /** @type {string} */
  const limit = new Date(Date.parse(`${today}T12:00:00Z`) + NOTICE_DAYS * 86400000).toISOString().slice(0, 10);
  /** @type {SiteNotice[]} */
  const ahead = site.notices.filter((notice) => notice.to >= today && (notice.from || today) <= limit);
  ahead.sort((a, b) => ((a.from || today) < (b.from || today) ? -1 : (a.from || today) > (b.from || today) ? 1 : 0));
  return ahead[0] || null;
}

/**
 * Write a day of a notice, short.
 * @param {string} day YYYY-MM-DD.
 * @returns {string} For example "12/24" in Chinese, "24/12" in French and English.
 */
function shortDay(day) {
  return t('site.date', { m: Number(day.slice(5, 7)), d: Number(day.slice(8, 10)) });
}

/**
 * Write a notice as one short line.
 * @param {SiteNotice} notice The notice.
 * @returns {string} For example "官网：12/24–1/2 休息", "官网：12/31 10:00–16:00", "官网：1/5 恢复营业".
 */
export function noticeText(notice) {
  /** @type {string} */
  const dates = !notice.from || notice.from === notice.to ? shortDay(notice.to) : t('site.range', { from: shortDay(notice.from), to: shortDay(notice.to) });
  if (notice.type === 'closed') {
    if (notice.reopen) return t('site.reopen', { date: shortDay(notice.reopen) });
    if (!notice.from) return t('site.closedUntil', { date: shortDay(notice.to) });
    return t('site.closed', { dates });
  }
  if (notice.hours) return t('site.hours', { dates, hours: notice.hours.split(',').map((span) => span.replace('-', '–')).join(t('site.and')) });
  if (notice.opens) return t('site.hours', { dates, hours: t('site.opens', { time: notice.opens }) });
  if (notice.closes) return t('site.hours', { dates, hours: t('site.closes', { time: notice.closes }) });
  return t('site.open', { dates });
}
