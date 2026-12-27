/**
 * The trust rules of a real venue's page, kept apart from the drawing so they can be tested: how old its facts are
 * (信息核对于, OpenStreetMap 最后编辑于, 可能过时 after 18 months), whether something says it may have closed (lifecycle
 * tags in OpenStreetMap, or the optional file data/freshness.json with the SIRENE register state), and the community
 * check (还开着吗？还是素的吗？), which counts a fact as confirmed only after two people said so.
 * The same file also gives the latest official hygiene inspection (Alim'confiance), the keyword check of the venue's
 * own website, and the places Overture Maps knows but OpenStreetMap does not (newPlaces, candidates to confirm).
 * Prototype: the user's own answers stay on this device (state.myChecks); there are no other people, so no count of
 * other people is ever shown next to a real place.
 */

import { t, tn, listSep } from './i18n.js';

/**
 * @typedef {import('./store.js').Venue} Venue
 * @typedef {import('./store.js').VenueCheck} VenueCheck
 * @typedef {{label: string, date: string}} DatePart One date of the facts line, for example 信息核对于 2025-03.
 * @typedef {{parts: DatePart[], stale: boolean, months: number}} FactAge The dates of a venue's facts, and whether the
 *   newest of them is older than STALE_MONTHS (months is its age in whole months, -1 when there is no date).
 * @typedef {{etat: string, siret: string, date: string, sure: boolean, editedAfter: boolean}} SireneRecord What
 *   data/freshness.json says about one venue in the SIRENE register: its state (A open, F closed), its SIRET number,
 *   the date of the closure when given, whether the match is sure (close name, same postcode and same address) and
 *   whether the place was edited on OpenStreetMap after that closure (then a new operator is likely).
 * @typedef {{reason: string, source: string, href: string, tag: string}} ClosureSignal Why a venue may have closed,
 *   where that comes from, a link to the source (or '') and the raw tag or code.
 * @typedef {'open' | 'veg'} QuestionId
 * @typedef {{id: QuestionId, ask: string, yes: string, no: string}} Question One question of the community check.
 * @typedef {{answers: number, venues: number, ids: string[]}} CheckTally The user's own answers on this device: how
 *   many, for how many places, and the ids of those places, newest first.
 * @typedef {{date: string, level: string, levelZh: string, by: 'siret' | 'name'}} HygieneRecord The latest published
 *   Alim'confiance inspection of a place: its date, the official level as published, the level in Chinese, and how the
 *   inspection was tied to the place (by its SIRET, or by a close name nearby).
 * @typedef {{url: string, date: string, words: string[]}} WebSignal The keyword check of a venue's own website: the
 *   page checked, the day of the check and the keywords found there (at most WEB_WORDS_MAX, none of the page's text).
 * @typedef {{id: string, conf: number, st: 'open' | 'temporarily_closed' | 'unknown', src: string[], lic: string[],
 *   upd: string}} OvertureFacts What Overture Maps says about a new place: its GERS id, its confidence (0 to 1), its
 *   operating status, the source datasets and their licences, and the latest update date of those sources.
 * @typedef {{id: string, name: string, lon: number, lat: number, hint: 'vegan' | 'vegetarian', addr: string,
 *   postcode: string, city: string, website: string, dep: string, commune: string, checked: string,
 *   overture: OvertureFacts}} NewPlaceRecord One usable entry of newPlaces in data/freshness.json, every field present
 *   ('' when unknown); dep and commune only when the file gives them (it does not today).
 */

/**
 * After this many months without a check or an edit, the facts of a place are flagged as 可能过时.
 * @type {number}
 */
export const STALE_MONTHS = 18;
/**
 * How many different people must give the same answer before a fact counts as confirmed by the community.
 * @type {number}
 */
export const CONFIRMS_NEEDED = 2;
/**
 * The optional file with outside signals of freshness, written later by a data tool; a missing file means no signal.
 * @type {string}
 */
export const FRESHNESS_FILE = 'data/freshness.json';

/**
 * The official levels of an Alim'confiance inspection, as published, and their literal words in the language of the
 * interface (in French, the official level with its accent).
 * @type {Record<string, string>}
 */
export const HYGIENE_LEVELS = { 'Très satisfaisant': t('hygiene.level.tresSatisfaisant'), Satisfaisant: t('hygiene.level.satisfaisant'), 'A améliorer': t('hygiene.level.aAmeliorer'), 'A corriger de manière urgente': t('hygiene.level.aCorriger') };
/**
 * The keywords the website check looks for (data/FRESHNESS.md); any other word in the file is dropped.
 * @type {string[]}
 */
export const WEB_WORDS = ['vegan', 'végétalien', 'végétarien', 'vegetarian', 'plant-based', 'végé', 'sans viande'];
/**
 * The most keywords the page of a venue names from its website check.
 * @type {number}
 */
export const WEB_WORDS_MAX = 3;
/**
 * The shape of the id of a new place: "ovt:" and the Overture GERS id.
 * @type {RegExp}
 */
export const NEW_PLACE_ID = /^ovt:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * The box of the Overture extract (lon 2.14 to 2.62, lat 48.70 to 49.01); a new place outside it is dropped.
 * @type {{west: number, east: number, south: number, north: number}}
 */
const NEW_PLACE_BOX = { west: 2.14, east: 2.62, south: 48.7, north: 49.01 };
/**
 * The hygiene records read from data/freshness.json, by venue or new place id.
 * @type {Map<string, HygieneRecord>}
 */
const hygiene = new Map();
/**
 * The website keyword signals read from data/freshness.json, by venue id; only checks that found a keyword.
 * @type {Map<string, WebSignal>}
 */
const webSignals = new Map();

/**
 * The SIRENE records read from data/freshness.json, by venue id; empty until (and unless) the file loads.
 * @type {Map<string, SireneRecord>}
 */
const sirene = new Map();
/**
 * The one load of data/freshness.json, shared by every caller; null until the first call.
 * @type {Promise<boolean> | null}
 */
let loading = null;

/**
 * Count the whole months from one date to another.
 * @param {string} iso A date, for example "2025-03-14" (only the year, month and day are read).
 * @param {Date} now The later moment.
 * @returns {number} Whole months, at least 0; -1 when the date cannot be read.
 */
export function monthsSince(iso, now) {
  /** @type {RegExpMatchArray | null} */
  const parts = /^(\d{4})-(\d\d)(?:-(\d\d))?/.exec(String(iso || ''));
  if (!parts) return -1;
  /** @type {number} */
  let months = (now.getUTCFullYear() - Number(parts[1])) * 12 + (now.getUTCMonth() + 1 - Number(parts[2]));
  if (parts[3] && now.getUTCDate() < Number(parts[3])) months -= 1;
  return Math.max(0, months);
}

/**
 * Give the dates of a real venue's facts for the line under its head: when they were last checked (OpenStreetMap
 * check_date) and last edited, each as year and month, and whether the newest is older than STALE_MONTHS.
 * @param {Venue} venue A real venue.
 * @param {Date} [now] The moment to measure from; the device time by default.
 * @returns {FactAge} The dates in reading order, the stale flag and the age of the newest date.
 */
export function factAge(venue, now = new Date()) {
  /** @type {{checked?: string, edited?: string}} */
  const facts = venue.osm || {};
  /** @type {DatePart[]} */
  const parts = [];
  /** @type {number[]} */
  const ages = [];
  if (facts.checked && monthsSince(facts.checked, now) >= 0) {
    parts.push({ label: t('age.checked'), date: facts.checked.slice(0, 7) });
    ages.push(monthsSince(facts.checked, now));
  }
  if (facts.edited && monthsSince(facts.edited, now) >= 0) {
    parts.push({ label: t('age.edited'), date: facts.edited.slice(0, 7) });
    ages.push(monthsSince(facts.edited, now));
  }
  /** @type {number} */
  const months = ages.length ? Math.min(...ages) : -1;
  return { parts, stale: months > STALE_MONTHS, months };
}

/**
 * Write the facts line of a real venue in words.
 * @param {FactAge} age The dates, from factAge().
 * @returns {string} For example "信息核对于 2025-03 · 最后编辑于 2026-10"; empty when there is no date.
 */
export function factAgeText(age) {
  return age.parts.map((part) => `${part.label} ${part.date}`).join(' · ');
}

/**
 * Make the SIRENE records of a freshness file usable: only entries keyed by a real venue id (or a new place's id, from
 * newPlaces) whose register block has a state of one letter; the SIRET only when it has 14 digits, the date only when it reads as a date. The block is `se`
 * with `st`, `closed`, `conf` and `edAfter` (tools/freshness, see data/FRESHNESS.md); an older `sirene` block with
 * `etat` and `date` is read too.
 * @param {unknown} file The parsed file, of any shape.
 * @returns {Map<string, SireneRecord>} The records, possibly none.
 */
export function cleanFreshness(file) {
  /** @type {Map<string, SireneRecord>} */
  const found = new Map();
  for (const [id, entry] of freshnessEntries(file)) {
    /** @type {unknown} */
    const block = /** @type {Record<string, unknown>} */ (entry).se || /** @type {Record<string, unknown>} */ (entry).sirene;
    if (!block || typeof block !== 'object') continue;
    /** @type {Record<string, unknown>} */
    const record = /** @type {Record<string, unknown>} */ (block);
    /** @type {unknown} */
    const state = record.st !== undefined ? record.st : record.etat;
    /** @type {string} */
    const etat = typeof state === 'string' ? state.trim().toUpperCase() : '';
    if (!/^[A-Z]$/.test(etat)) continue;
    /** @type {string} */
    const siret = typeof record.siret === 'string' && /^\d{14}$/.test(record.siret.replace(/\s/g, '')) ? record.siret.replace(/\s/g, '') : '';
    /** @type {unknown} */
    const when = record.closed !== undefined ? record.closed : record.date !== undefined ? record.date : record.since;
    found.set(id, {
      etat,
      siret,
      date: typeof when === 'string' && /^\d{4}-\d\d(-\d\d)?$/.test(when) ? when : '',
      sure: record.conf === undefined || record.conf === 'high',
      editedAfter: record.edAfter === true,
    });
  }
  return found;
}

/**
 * Put the records of a freshness file in use (replacing any earlier ones): SIRENE, hygiene and website; for
 * loadFreshness(), for the store (which reads the file before the first screen) and for tests.
 * @param {unknown} file The parsed file, of any shape; anything unusable gives no records.
 * @returns {number} How many records are in use now, of the three kinds together.
 */
export function useFreshness(file) {
  sirene.clear();
  for (const [id, record] of cleanFreshness(file)) sirene.set(id, record);
  useOtherChecks(file);
  return sirene.size + hygiene.size + webSignals.size;
}

/**
 * Load data/freshness.json once. The file may not exist yet: a missing, unreadable or broken file means no signal,
 * never an error on screen.
 * @param {(path: string) => Promise<Response>} [fetcher] The fetch to use; the browser's by default.
 * @returns {Promise<boolean>} True when the file was read and holds at least one record.
 */
export function loadFreshness(fetcher) {
  if (loading) return loading;
  loading = (async () => {
    try {
      /** @type {(path: string) => Promise<Response>} */
      const get = fetcher || ((path) => fetch(path));
      /** @type {Response} */
      const response = await get(FRESHNESS_FILE);
      if (!response.ok) return false;
      return useFreshness(await response.json()) > 0;
    } catch (error) {
      return false;
    }
  })();
  return loading;
}

/**
 * Tell why a real venue may have closed, from the strongest signal there is: a lifecycle tag in OpenStreetMap
 * (disused:, was: and the like), else the SIRENE register state F (fermé) from data/freshness.json.
 * @param {Venue} venue A real venue.
 * @returns {ClosureSignal | null} The signal, or null when nothing says the place closed.
 */
export function closureSignal(venue) {
  /** @type {string} */
  const lifecycle = venue.osm && venue.osm.lifecycle ? venue.osm.lifecycle : '';
  if (lifecycle) {
    return { reason: t('closure.lifecycle'), source: t('closure.lifecycleSource'), href: '', tag: lifecycle };
  }
  /** @type {SireneRecord | undefined} */
  const record = sirene.get(venue.id);
  /* a closed registration is only a signal when the match is sure and nobody has edited the place on OpenStreetMap
     since: otherwise a new operator under another name is the likelier story */
  if (record && record.etat === 'F' && record.sure && !record.editedAfter) {
    return {
      reason: t('closure.sirene', { since: record.date ? t('closure.since', { date: record.date.slice(0, 7) }) : '' }),
      source: 'INSEE SIRENE',
      href: record.siret ? `https://annuaire-entreprises.data.gouv.fr/etablissement/${record.siret}` : '',
      tag: `etat=F${record.siret ? ` · SIRET ${record.siret}` : ''}`,
    };
  }
  return null;
}

/**
 * Give the two questions of the community check, worded for the kind of place.
 * @param {Venue} venue A real venue.
 * @returns {Question[]} 还开着吗？ and the diet question.
 */
export function questionsFor(venue) {
  /** @type {string} */
  const diet = venue.kind === 'vegan' ? t('q.vegan') : venue.kind === 'vegetarian' ? t('q.vegetarian') : t('q.options');
  return [
    { id: 'open', ask: t('q.open'), yes: t('q.openYes'), no: t('q.openNo') },
    { id: 'veg', ask: diet, yes: t('q.vegYes'), no: t('q.vegNo') },
  ];
}

/**
 * Say where one fact stands in the community check, from the user's own answer alone (the prototype knows nobody
 * else): not yet asked, or the user's answer and how many more people it needs.
 * @param {'yes' | 'no' | undefined} answer The user's answer, if any.
 * @returns {string} For example "你说是 · 还要 1 人确认，才算社区确认".
 */
export function confirmLine(answer) {
  if (!answer) return t('confirm.none');
  /** @type {number} */
  const more = CONFIRMS_NEEDED - 1;
  return tn('confirm.yours', more, { answer: t(answer === 'yes' ? 'trust.yes' : 'trust.no') });
}

/**
 * Give the answers after one tap on a check button: the tapped answer, or no answer when it was already given (a
 * second tap takes it back). The other question keeps its answer.
 * @param {VenueCheck | undefined} check The user's answers for the place so far.
 * @param {QuestionId} id The question tapped.
 * @param {'yes' | 'no'} answer The answer tapped.
 * @param {string} at The time of the tap, as an ISO text.
 * @returns {VenueCheck | null} The new answers, or null when none is left.
 */
export function answerCheck(check, id, answer, at) {
  /** @type {VenueCheck} */
  const next = { ...(check || { at }), at };
  if (next[id] === answer) delete next[id];
  else next[id] = answer;
  return next.open || next.veg ? next : null;
}

/**
 * Count the user's own answers on this device, for the 素食大使 page.
 * @param {Record<string, VenueCheck>} checks state.myChecks.
 * @returns {CheckTally} How many answers, for how many places, and the places newest first.
 */
export function checkTally(checks) {
  /** @type {Array<[string, VenueCheck]>} */
  const entries = Object.entries(checks || {}).filter(([, check]) => check && (check.open || check.veg));
  entries.sort((a, b) => String(b[1].at).localeCompare(String(a[1].at)));
  return {
    answers: entries.reduce((sum, [, check]) => sum + (check.open ? 1 : 0) + (check.veg ? 1 : 0), 0),
    venues: entries.length,
    ids: entries.map(([id]) => id),
  };
}

/* ---------- hygiene, website keywords and the new places of Overture ---------- */

/**
 * Give every entry of a freshness file that can carry checks, keyed by its id: the venues (OpenStreetMap ids) and the
 * new places (ovt: ids). Entries of another shape are left out.
 * @param {unknown} file The parsed file, of any shape.
 * @returns {Array<[string, Record<string, unknown>]>} The entries, venues first.
 */
function freshnessEntries(file) {
  /** @type {Array<[string, Record<string, unknown>]>} */
  const entries = [];
  if (!file || typeof file !== 'object') return entries;
  /** @type {Record<string, unknown>} */
  const top = /** @type {Record<string, unknown>} */ (file);
  if (top.venues && typeof top.venues === 'object' && !Array.isArray(top.venues)) {
    for (const [id, entry] of Object.entries(/** @type {Record<string, unknown>} */ (top.venues))) {
      if (/^[nwr]\d+$/.test(id) && entry && typeof entry === 'object' && !Array.isArray(entry)) entries.push([id, /** @type {Record<string, unknown>} */ (entry)]);
    }
  }
  if (Array.isArray(top.newPlaces)) {
    for (const entry of top.newPlaces) {
      if (entry && typeof entry === 'object' && typeof entry.id === 'string' && NEW_PLACE_ID.test(entry.id)) entries.push([entry.id, /** @type {Record<string, unknown>} */ (entry)]);
    }
  }
  return entries;
}

/**
 * Read one date of the freshness file.
 * @param {unknown} value The value.
 * @returns {string} The date as "YYYY-MM-DD" (or "YYYY-MM"), or '' when it is not one.
 */
function dateOf(value) {
  return typeof value === 'string' && /^\d{4}-\d\d(-\d\d)?$/.test(value) ? value : '';
}

/**
 * Make one hygiene block (hy) usable: a date and one of the four official levels, else nothing.
 * @param {unknown} block The block, of any shape.
 * @returns {HygieneRecord | null} The record, or null when the block cannot be used.
 */
export function cleanHygiene(block) {
  if (!block || typeof block !== 'object') return null;
  /** @type {Record<string, unknown>} */
  const record = /** @type {Record<string, unknown>} */ (block);
  /** @type {string} */
  const date = dateOf(record.d);
  /** @type {string} */
  const level = typeof record.lvl === 'string' ? record.lvl.trim() : '';
  if (!date || !Object.prototype.hasOwnProperty.call(HYGIENE_LEVELS, level)) return null;
  return { date, level, levelZh: HYGIENE_LEVELS[level], by: record.by === 'siret' ? 'siret' : 'name' };
}

/**
 * Make one website block (web) usable as a signal: only a page that answered 200, was not refused by robots.txt and
 * holds at least one of the known keywords; the words are kept once each, in the file's order, at most WEB_WORDS_MAX.
 * @param {unknown} block The block, of any shape.
 * @returns {WebSignal | null} The signal, or null when the check found nothing to say.
 */
export function cleanWebSignal(block) {
  if (!block || typeof block !== 'object') return null;
  /** @type {Record<string, unknown>} */
  const record = /** @type {Record<string, unknown>} */ (block);
  /** @type {string} */
  const url = typeof record.url === 'string' && /^https?:\/\/[^\s"'<>]+$/i.test(record.url) ? record.url : '';
  if (!url || record.robots === 'disallow' || record.http !== 200 || record.kw !== true || !Array.isArray(record.words)) return null;
  /** @type {string[]} */
  const words = [...new Set(record.words.filter((word) => typeof word === 'string' && WEB_WORDS.includes(word)))].slice(0, WEB_WORDS_MAX);
  return words.length ? { url, date: dateOf(record.d), words } : null;
}

/**
 * Put the hygiene and website records of a freshness file in use, replacing any earlier ones.
 * @param {unknown} file The parsed file, of any shape.
 * @returns {void}
 */
function useOtherChecks(file) {
  hygiene.clear();
  webSignals.clear();
  for (const [id, entry] of freshnessEntries(file)) {
    /** @type {HygieneRecord | null} */
    const inspection = cleanHygiene(entry.hy);
    if (inspection) hygiene.set(id, inspection);
    /** @type {WebSignal | null} */
    const signal = NEW_PLACE_ID.test(id) ? null : cleanWebSignal(entry.web);
    if (signal) webSignals.set(id, signal);
  }
}

/**
 * Tell whether a freshness file is in use (any record of the three kinds), so the screens need not load it again.
 * @returns {boolean} True once a file with at least one record was put in use.
 */
export function freshnessInUse() {
  return sirene.size + hygiene.size + webSignals.size > 0;
}

/**
 * Give the latest published hygiene inspection of a place.
 * @param {{id: string}} venue A real venue or a new place.
 * @returns {HygieneRecord | null} The record, or null when the file has none for it.
 */
export function hygieneOf(venue) {
  return hygiene.get(venue.id) || null;
}

/**
 * Write the hygiene line of a place in words.
 * @param {HygieneRecord} record The record, from hygieneOf().
 * @returns {string} For example "卫生检查：2026-05 · 满意".
 */
export function hygieneText(record) {
  return t('hygiene.text', { date: record.date.slice(0, 7), level: record.levelZh });
}

/**
 * Give what the venue's own website says in keywords, when the check found any.
 * @param {{id: string}} venue A real venue.
 * @returns {WebSignal | null} The signal, or null when the site was not checked, could not be read, refused the check
 *   or names none of the keywords.
 */
export function webSignalOf(venue) {
  return webSignals.get(venue.id) || null;
}

/**
 * Write the website line of a venue in words.
 * @param {WebSignal} signal The signal, from webSignalOf().
 * @returns {string} For example "店家官网提到：vegan、végétarien".
 */
export function webSignalText(signal) {
  return t('web.text', { words: signal.words.join(listSep()) });
}

/**
 * Read a list of short names from the file (Overture's sources and licences).
 * @param {unknown} value The value.
 * @returns {string[]} The texts, each once, at most 8, each at most 60 characters long.
 */
function shortNames(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim().slice(0, 60)))].slice(0, 8);
}

/**
 * Read one short text of a new place.
 * @param {Record<string, unknown>} record The entry.
 * @param {string} key The field.
 * @param {number} max The most characters kept.
 * @returns {string} The trimmed text, or '' when the field is missing or not text.
 */
function textOf(record, key, max) {
  /** @type {unknown} */
  const value = record[key];
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/**
 * Make the new places of a freshness file usable: an ovt: id, a name, a point inside the extract's box, a kind hint
 * (vegan or vegetarian) and the Overture block with at least its id; every other field only when it has the right
 * shape. Each id is kept once. The records are plain facts of Overture; the store builds the venues from them.
 * @param {unknown} file The parsed file, of any shape.
 * @returns {NewPlaceRecord[]} The records, possibly none.
 */
export function cleanNewPlaces(file) {
  /** @type {NewPlaceRecord[]} */
  const found = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const [id, entry] of freshnessEntries(file)) {
    if (!NEW_PLACE_ID.test(id) || seen.has(id)) continue;
    /** @type {string} */
    const name = textOf(entry, 'name', 120);
    /** @type {number} */
    const lon = Number(entry.lon);
    /** @type {number} */
    const lat = Number(entry.lat);
    /** @type {unknown} */
    const block = entry.overture;
    if (!name || typeof entry.lon !== 'number' || typeof entry.lat !== 'number' || lon < NEW_PLACE_BOX.west || lon > NEW_PLACE_BOX.east || lat < NEW_PLACE_BOX.south || lat > NEW_PLACE_BOX.north) continue;
    if ((entry.kindHint !== 'vegan' && entry.kindHint !== 'vegetarian') || !block || typeof block !== 'object') continue;
    /** @type {Record<string, unknown>} */
    const ov = /** @type {Record<string, unknown>} */ (block);
    if (typeof ov.id !== 'string' || `ovt:${ov.id}` !== id) continue;
    /** @type {string} */
    const website = textOf(entry, 'website', 300);
    /** @type {string} */
    const postcode = textOf(entry, 'postcode', 10);
    /** @type {string} */
    const dep = textOf(entry, 'dep', 3);
    seen.add(id);
    found.push({
      id,
      name,
      lon,
      lat,
      hint: entry.kindHint,
      addr: textOf(entry, 'addr', 160),
      postcode: /^\d{5}$/.test(postcode) ? postcode : '',
      city: textOf(entry, 'city', 60),
      website: /^https?:\/\/[^\s"'<>]+$/i.test(website) ? website : '',
      dep: ['75', '92', '93', '94'].includes(dep) ? dep : '',
      commune: textOf(entry, 'commune', 60),
      checked: dateOf(entry.checked),
      overture: {
        id: ov.id,
        conf: typeof ov.conf === 'number' && ov.conf >= 0 && ov.conf <= 1 ? ov.conf : -1,
        st: ov.st === 'open' || ov.st === 'temporarily_closed' ? ov.st : 'unknown',
        src: shortNames(ov.src),
        lic: shortNames(ov.lic),
        upd: dateOf(ov.upd),
      },
    });
  }
  return found;
}
