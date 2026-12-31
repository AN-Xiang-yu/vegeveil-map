/**
 * The rules of the one-tap user reports of a real venue (今天没开, 永久关门了, 营业时间不对, 电话不对, 能吃素,
 * 其实不能吃素), kept apart from the drawing so they can be tested: what the device keeps of its own reports, how a
 * summary from the server is read (again with the thresholds, so a broken or forged answer cannot show more), and
 * the lines the venue page shows.
 *
 * With a server (<meta name="veggie-api"> set), a report is sent anonymously to POST /api/reports with a random
 * device id made on this device; the server keeps only its hash. Without one (the static build), a report stays on
 * this device and the page says so; it never shows a number of other people.
 *
 * REPORT_KINDS, REPORT_NOTE_MAX and REPORT_RULES are copies of veggie-server/src/reports.js (its tests compare them).
 */

import { apiBase, REPORTS_KEY } from './store.js';
import { t, tn, listSep } from './i18n.js';

/**
 * @typedef {'closed_today' | 'closed_forever' | 'hours_wrong' | 'phone_wrong' | 'veg_yes' | 'veg_no'} ReportKind
 * @typedef {{at: string, sent: boolean}} MyReport One report of this device: when, and whether the server took it.
 * @typedef {Record<string, Partial<Record<ReportKind, MyReport>>>} MyReports This device's reports by venue id.
 * @typedef {{device: string, venues: MyReports}} SavedReports What the device keeps under REPORTS_KEY.
 * @typedef {{n: number, last: string}} TodayTally
 * @typedef {{yes: number, no: number}} VegTally
 * @typedef {{venue: string, day: string, today: TodayTally | null, gone: boolean, info: boolean,
 *   veg: VegTally | null}} PublicSummary What the server lets anyone see of a venue's reports.
 * @typedef {{tone: 'warn' | 'info' | 'mine', text: string}} ReportLine One line of the venue page.
 * @typedef {{ok: boolean, status: number, summary: PublicSummary | null}} SendResult Whether the server took the
 *   report (status 0 when it could not be reached) and the venue's summary it sent back.
 * @typedef {(url: string, init?: RequestInit) => Promise<Response>} Fetcher
 */

/**
 * The kinds of one-tap report, in the order the page offers them.
 * @type {ReportKind[]}
 */
export const REPORT_KINDS = ['closed_today', 'closed_forever', 'hours_wrong', 'phone_wrong', 'veg_yes', 'veg_no'];
/**
 * The most characters of the words of "hours wrong" (the actual hours).
 * @type {number}
 */
export const REPORT_NOTE_MAX = 80;
/**
 * The display thresholds, as on the server: stronger words for "closed today" from todayStrong devices; "closed for
 * good" from goneNeeded devices within goneDays days; "may be wrong" from infoNeeded devices; veg counts from
 * vegNeeded answers; windowDays is how long a report counts (and how long this device keeps its own).
 * @type {{todayStrong: number, goneNeeded: number, goneDays: number, infoNeeded: number, vegNeeded: number, windowDays: number}}
 */
export const REPORT_RULES = { todayStrong: 2, goneNeeded: 3, goneDays: 30, infoNeeded: 2, vegNeeded: 2, windowDays: 90 };
/**
 * How long the app waits for the server's summaries before it goes on without them, in milliseconds.
 * @type {number}
 */
export const SUMMARY_TIMEOUT_MS = 2500;
/**
 * How long the app waits for the server to take a report, in milliseconds.
 * @type {number}
 */
export const SEND_TIMEOUT_MS = 6000;
/**
 * The two veg answers: a device keeps only its latest.
 * @type {ReportKind[]}
 */
const VEG_KINDS = ['veg_yes', 'veg_no'];
/**
 * The summaries of the server's compact list, by venue id; empty without a server.
 * @type {Map<string, PublicSummary>}
 */
const summaries = new Map();
/**
 * The formatter of a Paris day, made once.
 * @type {Intl.DateTimeFormat}
 */
const PARIS_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' });
/**
 * The formatter of a Paris clock time, made once.
 * @type {Intl.DateTimeFormat}
 */
const PARIS_CLOCK = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * Give the Paris calendar day of a moment: "closed today" counts for that day only.
 * @param {Date} at The moment.
 * @returns {string} YYYY-MM-DD.
 */
export function parisDayOf(at) {
  return PARIS_DAY.format(at);
}

/**
 * Give the Paris clock time of a moment written as ISO text.
 * @param {string} iso The moment.
 * @returns {string} HH:MM, or '' when the text is not a time.
 */
export function parisClock(iso) {
  /** @type {number} */
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? PARIS_CLOCK.format(new Date(ms)).replace(/^24:/, '00:') : '';
}

/**
 * Tell whether a value is a plain object.
 * @param {unknown} value Any value.
 * @returns {boolean} True for an object that is not null or an array.
 */
function isPlain(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Keep the saved reports of this device that have the right shape and are inside the window: real venue ids,
 * known kinds, a time that reads as one.
 * @param {unknown} value The saved venues record.
 * @param {Date} now The current time.
 * @returns {MyReports} A new record.
 */
export function cleanMine(value, now) {
  /** @type {MyReports} */
  const mine = {};
  if (!isPlain(value)) return mine;
  /** @type {number} */
  const since = now.getTime() - REPORT_RULES.windowDays * 86400000;
  for (const [id, entry] of Object.entries(/** @type {Record<string, unknown>} */ (value))) {
    if (!/^([nwr]\d+|ovt:[\w-]+)$/.test(id) || !isPlain(entry)) continue;
    /** @type {Partial<Record<ReportKind, MyReport>>} */
    const kinds = {};
    for (const kind of REPORT_KINDS) {
      /** @type {unknown} */
      const given = /** @type {Record<string, unknown>} */ (entry)[kind];
      if (!isPlain(given)) continue;
      /** @type {string} */
      const at = String(/** @type {Record<string, unknown>} */ (given).at || '');
      if (!(Date.parse(at) >= since)) continue;
      kinds[kind] = { at, sent: /** @type {Record<string, unknown>} */ (given).sent === true };
    }
    if (Object.keys(kinds).length) mine[id] = kinds;
  }
  return mine;
}

/**
 * Add one report of this device: the same kind again only moves its time, a veg answer replaces the other one.
 * @param {MyReports} mine The device's reports.
 * @param {string} venueId The venue.
 * @param {ReportKind} kind The kind.
 * @param {string} at The time, as ISO text.
 * @param {boolean} sent Whether the server took it.
 * @returns {MyReports} A new record.
 */
export function recordMine(mine, venueId, kind, at, sent) {
  /** @type {Partial<Record<ReportKind, MyReport>>} */
  const kinds = { ...(mine[venueId] || {}) };
  if (VEG_KINDS.includes(kind)) for (const other of VEG_KINDS) delete kinds[other];
  kinds[kind] = { at, sent };
  return { ...mine, [venueId]: kinds };
}

/**
 * Give the reports of this device for one venue that still apply now: "closed today" only on its own Paris day.
 * @param {MyReports} mine The device's reports.
 * @param {string} venueId The venue.
 * @param {Date} now The current time.
 * @returns {Partial<Record<ReportKind, MyReport>>} The reports by kind.
 */
export function mineFor(mine, venueId, now) {
  /** @type {Partial<Record<ReportKind, MyReport>>} */
  const kinds = { ...(mine[venueId] || {}) };
  /** @type {MyReport | undefined} */
  const today = kinds.closed_today;
  if (today && parisDayOf(new Date(today.at)) !== parisDayOf(now)) delete kinds.closed_today;
  return kinds;
}

/**
 * Read a whole count that is at least a floor.
 * @param {unknown} value The value.
 * @param {number} floor The smallest count kept.
 * @returns {number} The count, or 0 when it is not a whole number at least the floor.
 */
function countOf(value, floor) {
  return Number.isInteger(value) && Number(value) >= floor ? Number(value) : 0;
}

/**
 * Read one summary from the server, applying the thresholds again: "closed today" only for today's Paris day, the
 * veg counts only from REPORT_RULES.vegNeeded answers. Anything of the wrong shape gives no line at all.
 * @param {unknown} value The summary, of any shape.
 * @param {string} venueId The venue it must be about.
 * @param {Date} now The current time.
 * @returns {PublicSummary | null} The summary, or null when it cannot be used.
 */
export function cleanSummary(value, venueId, now) {
  if (!isPlain(value)) return null;
  /** @type {Record<string, unknown>} */
  const given = /** @type {Record<string, unknown>} */ (value);
  if (given.venue !== venueId || typeof given.day !== 'string') return null;
  /** @type {string} */
  const day = parisDayOf(now);
  /** @type {TodayTally | null} */
  let today = null;
  if (given.day === day && isPlain(given.today)) {
    /** @type {Record<string, unknown>} */
    const raw = /** @type {Record<string, unknown>} */ (given.today);
    /** @type {number} */
    const n = countOf(raw.n, 1);
    /** @type {string} */
    const last = typeof raw.last === 'string' ? raw.last : '';
    if (n && last && parisDayOf(new Date(last)) === day) today = { n, last };
  }
  /** @type {VegTally | null} */
  let veg = null;
  if (isPlain(given.veg)) {
    /** @type {Record<string, unknown>} */
    const raw = /** @type {Record<string, unknown>} */ (given.veg);
    /** @type {number} */
    const yes = countOf(raw.yes, 0);
    /** @type {number} */
    const no = countOf(raw.no, 0);
    if (yes + no >= REPORT_RULES.vegNeeded) veg = { yes, no };
  }
  return { venue: venueId, day, today, gone: given.gone === true, info: given.info === true, veg };
}

/**
 * Read the server's compact list of all venues ({day, venues: {id: {today: [n, last], gone: 1, info: 1,
 * veg: [yes, no]}}}) into summaries, each read again by cleanSummary().
 * @param {unknown} file The list, of any shape.
 * @param {Date} now The current time.
 * @returns {Map<string, PublicSummary>} The usable summaries by venue id.
 */
export function cleanCompact(file, now) {
  /** @type {Map<string, PublicSummary>} */
  const found = new Map();
  if (!isPlain(file)) return found;
  /** @type {Record<string, unknown>} */
  const top = /** @type {Record<string, unknown>} */ (file);
  if (typeof top.day !== 'string' || !isPlain(top.venues)) return found;
  for (const [id, entry] of Object.entries(/** @type {Record<string, unknown>} */ (top.venues))) {
    if (!isPlain(entry)) continue;
    /** @type {Record<string, unknown>} */
    const raw = /** @type {Record<string, unknown>} */ (entry);
    /** @type {unknown[]} */
    const today = Array.isArray(raw.today) ? raw.today : [];
    /** @type {unknown[]} */
    const veg = Array.isArray(raw.veg) ? raw.veg : [];
    /** @type {PublicSummary | null} */
    const summary = cleanSummary({
      venue: id,
      day: top.day,
      today: today.length === 2 ? { n: today[0], last: today[1] } : null,
      gone: raw.gone === 1,
      info: raw.info === 1,
      veg: veg.length === 2 ? { yes: veg[0], no: veg[1] } : null,
    }, id, now);
    if (summary && (summary.today || summary.gone || summary.info || summary.veg)) found.set(id, summary);
  }
  return found;
}

/**
 * Write the short words of one of the device's own reports, for the line 你报告了：….
 * @param {ReportKind} kind The kind.
 * @param {MyReport} report The report.
 * @returns {string} For example "今天没开（14:20）".
 */
function mineWords(kind, report) {
  return kind === 'closed_today' ? t('report.mine.today', { time: parisClock(report.at) }) : t(`report.kind.${kind}`);
}

/**
 * Give the lines of the venue page: with a server, what passed its threshold (closed today with the time, stronger
 * from REPORT_RULES.todayStrong devices; closed for good 待核实; may be wrong; the veg counts); then, in one muted
 * line, the device's own reports that no public line already covers. Without a server, only the device's own
 * reports: never a number of other people.
 * @param {PublicSummary | null} summary The server's summary, or null (no server, or none yet).
 * @param {Partial<Record<ReportKind, MyReport>>} mine The device's reports for the venue that still apply.
 * @param {boolean} connected True when the app has a server.
 * @returns {ReportLine[]} The lines, possibly none.
 */
export function reportLines(summary, mine, connected) {
  /** @type {ReportLine[]} */
  const lines = [];
  /** @type {Set<ReportKind>} */
  const covered = new Set();
  if (connected && summary) {
    if (summary.today) {
      /** @type {string} */
      const time = parisClock(summary.today.last);
      lines.push({ tone: 'warn', text: summary.today.n >= REPORT_RULES.todayStrong ? t('report.line.todayMany', { n: summary.today.n, time }) : t('report.line.todayOne', { time }) });
      covered.add('closed_today');
    }
    if (summary.gone) {
      lines.push({ tone: 'warn', text: t('report.line.gone') });
      covered.add('closed_forever');
    }
    if (summary.info) {
      lines.push({ tone: 'info', text: t('report.line.info') });
      covered.add('hours_wrong');
      covered.add('phone_wrong');
    }
    if (summary.veg) {
      /** @type {string[]} */
      const parts = [];
      if (summary.veg.yes) parts.push(tn('report.line.vegYes', summary.veg.yes));
      if (summary.veg.no) parts.push(tn('report.line.vegNo', summary.veg.no));
      lines.push({ tone: 'info', text: parts.join(' · ') });
      covered.add('veg_yes');
      covered.add('veg_no');
    }
  }
  /** @type {string[]} */
  const own = REPORT_KINDS.filter((kind) => mine[kind] && !covered.has(kind)).map((kind) => mineWords(kind, /** @type {MyReport} */ (mine[kind])));
  if (own.length) lines.push({ tone: 'mine', text: t('report.mine', { what: own.join(listSep()) }) });
  return lines;
}

/* ---------- this device's reports and the server ---------- */

/**
 * Read what this device keeps of its reports.
 * @param {Date} now The current time.
 * @returns {SavedReports} The device id ('' until the first report sent to a server) and the reports.
 */
export function readSaved(now) {
  try {
    /** @type {unknown} */
    const value = JSON.parse(localStorage.getItem(REPORTS_KEY) || 'null');
    if (isPlain(value)) {
      /** @type {Record<string, unknown>} */
      const saved = /** @type {Record<string, unknown>} */ (value);
      return { device: typeof saved.device === 'string' && /^[\w-]{16,64}$/.test(saved.device) ? saved.device : '', venues: cleanMine(saved.venues, now) };
    }
  } catch (error) {
    /* storage can be unavailable or broken: no saved reports */
  }
  return { device: '', venues: {} };
}

/**
 * Keep what this device knows of its reports; failures are ignored (the report still went to the server, if any).
 * @param {SavedReports} saved The device id and the reports.
 * @returns {void}
 */
export function writeSaved(saved) {
  try {
    localStorage.setItem(REPORTS_KEY, JSON.stringify(saved));
  } catch (error) {
    /* storage can be unavailable */
  }
}

/**
 * Make a random device id: it names no person and is only ever sent to our server, which keeps its hash.
 * @returns {string} 32 hexadecimal characters.
 */
export function newDeviceId() {
  /** @type {Uint8Array} */
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Fetch with a time limit.
 * @param {Fetcher} fetcher The fetch to use.
 * @param {string} url The address.
 * @param {RequestInit} init The request.
 * @param {number} ms The limit in milliseconds.
 * @returns {Promise<Response>} The response; rejects on a timeout.
 */
async function timed(fetcher, url, init, ms) {
  /** @type {AbortController} */
  const controller = new AbortController();
  /** @type {ReturnType<typeof setTimeout>} */
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetcher(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Load the server's compact list of summaries, once the app runs with a server; without one, or when the server is
 * slow or answers something else, there are no summaries and nothing is shown of other people.
 * @param {Fetcher} [fetcher] The fetch to use; the browser's by default.
 * @param {Date} [now] The current time.
 * @returns {Promise<number>} How many venues have a summary now.
 */
export async function loadSummaries(fetcher, now = new Date()) {
  /** @type {string | null} */
  const base = apiBase();
  if (base === null) return 0;
  try {
    /** @type {Response} */
    const response = await timed(fetcher || ((url, init) => fetch(url, init)), `${base}/api/reports/summary`, {}, SUMMARY_TIMEOUT_MS);
    if (!response.ok) return summaries.size;
    /** @type {Map<string, PublicSummary>} */
    const found = cleanCompact(await response.json(), now);
    summaries.clear();
    for (const [id, summary] of found) summaries.set(id, summary);
  } catch (error) {
    /* no answer in time: keep what there is */
  }
  return summaries.size;
}

/**
 * Give the summary of a venue from the last list or answer of the server.
 * @param {string} venueId The venue.
 * @returns {PublicSummary | null} The summary, or null.
 */
export function summaryOf(venueId) {
  return summaries.get(venueId) || null;
}

/**
 * Keep the summary the server sent back for one venue.
 * @param {PublicSummary} summary The summary, already read by cleanSummary().
 * @returns {void}
 */
export function useSummary(summary) {
  summaries.set(summary.venue, summary);
}

/**
 * Ask the server for one venue's summary (when its page opens), with a short time limit; past the browser's cache,
 * so an answer older than the one a report just brought back cannot replace it.
 * @param {string} venueId The venue.
 * @param {Fetcher} [fetcher] The fetch to use.
 * @param {Date} [now] The current time.
 * @returns {Promise<PublicSummary | null>} The summary, or null without a server or an answer.
 */
export async function fetchSummary(venueId, fetcher, now = new Date()) {
  /** @type {string | null} */
  const base = apiBase();
  if (base === null) return null;
  try {
    /** @type {Response} */
    const response = await timed(fetcher || ((url, init) => fetch(url, init)), `${base}/api/reports/summary?venue=${encodeURIComponent(venueId)}`, { cache: 'no-cache' }, SUMMARY_TIMEOUT_MS);
    /** @type {PublicSummary | null} */
    const summary = response.ok ? cleanSummary(await response.json(), venueId, now) : null;
    if (summary) useSummary(summary);
    return summary;
  } catch (error) {
    return null;
  }
}

/**
 * Report one thing about a venue: to the server when there is one (anonymously, with this device's random id), and
 * on this device in any case, so the page can show the user's own report.
 * @param {string} venueId The venue.
 * @param {ReportKind} kind What is reported.
 * @param {string} note The words of "hours wrong" ('' for none); cut to REPORT_NOTE_MAX.
 * @param {Fetcher} [fetcher] The fetch to use.
 * @param {Date} [now] The current time.
 * @returns {Promise<SendResult>} What the server said (status -1 without a server, 0 when unreachable).
 */
export async function sendReport(venueId, kind, note, fetcher, now = new Date()) {
  /** @type {string | null} */
  const base = apiBase();
  /** @type {SavedReports} */
  const saved = readSaved(now);
  /** @type {SendResult} */
  let result = { ok: false, status: -1, summary: null };
  if (base !== null) {
    if (!saved.device) saved.device = newDeviceId();
    /** @type {string} */
    const words = kind === 'hours_wrong' ? note.trim().slice(0, REPORT_NOTE_MAX) : '';
    try {
      /** @type {Response} */
      const response = await timed(fetcher || ((url, init) => fetch(url, init)), `${base}/api/reports`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ venueId, kind, device: saved.device, ...(words ? { note: words } : {}) }),
      }, SEND_TIMEOUT_MS);
      /** @type {unknown} */
      const body = await response.json().catch(() => null);
      /** @type {PublicSummary | null} */
      const summary = response.ok && isPlain(body) ? cleanSummary(/** @type {Record<string, unknown>} */ (body).summary, venueId, now) : null;
      if (summary) useSummary(summary);
      result = { ok: response.ok, status: response.status, summary };
    } catch (error) {
      result = { ok: false, status: 0, summary: null };
    }
  }
  /* a refused report (400, 429) is not kept: the page must not show a report the server did not take */
  if (result.ok || result.status <= 0) writeSaved({ device: saved.device, venues: recordMine(saved.venues, venueId, kind, now.toISOString(), result.ok) });
  return result;
}
