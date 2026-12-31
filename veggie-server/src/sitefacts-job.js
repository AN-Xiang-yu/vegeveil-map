/**
 * The website check: a fixed, polite crawler that keeps the facts of each venue's own website fresh (opening hours,
 * phone, dated closure and holiday notices, closed-for-good or moved notices, menu link, vegan words), the same facts
 * veggie-map/tools/freshness/site_facts.py writes to data/site-facts.json. GET /api/site-facts serves them
 * (src/app.js); the app falls back to its bundled file.
 *
 * Schedule (Europe/Paris, one nightly window, see README.md): each venue has a stable weekday and hour from a hash of
 * its id, so the weekly full pass is spread evenly over the week; venues with a notice in the next 30 days, new venues
 * (from the daily venue list) and venues whose website changed are checked every night; a site that failed
 * SITEFACTS_FAIL_LIMIT passes in a row is marked unreachable and checked monthly.
 *
 * Politeness: robots.txt first (kept 24 hours, Crawl-delay honoured), one request at a time per host and at least
 * SITEFACTS_HOST_GAP_MS between two, at most SITEFACTS_CONCURRENCY hosts at a time, a timeout and a size limit per
 * page, the home page plus at most SITEFACTS_MAX_PAGES - 1 linked pages of the same site, conditional requests
 * (If-None-Match, If-Modified-Since) and a content hash so an unchanged page is never read again, retries only for
 * timeouts, 5xx and 429 (exponential backoff, Retry-After honoured, at most 3 tries a run), a request budget per
 * night, a kill switch, a generic User-Agent with a contact URL.
 *
 * Nothing of a page's text is stored: the state file keeps, per page, the validators, the hash and the facts read
 * (veggie-map/tools/freshness/site_facts.py --extract does the reading, in a child process).
 */

/**
 * @typedef {import('./poller.js').Timers} Timers
 * @typedef {import('./venues.js').Venue} Venue
 * @typedef {Record<string, unknown>} Entry One venue's facts, as in data/site-facts.json.
 * @typedef {{meta: Record<string, unknown>, venues: Record<string, Entry>}} FactsFile The body of GET /api/site-facts.
 * @typedef {{list: FactsFile, body: string, gzip: Buffer, etag: string, gzipEtag: string}} Served The file ready to send.
 * @typedef {{allow: boolean, path: string}} RobotsRule One Allow or Disallow line of the group that applies to us.
 * @typedef {{at: number, state: 'allow' | 'missing' | 'disallow', rules: RobotsRule[], delayMs: number}} RobotsState
 * @typedef {{etag: string, lastModified: string, hash: string, at: number, summary: Record<string, unknown> | null,
 *   status: number, ctype: string}} PageState What is kept of one page: validators, hash and facts, never its text.
 * @typedef {{url: string, last: number, lastDay: string, lastOk: number, fails: number, unreachable: boolean,
 *   targetHash: string, pages: string[]}} VenueState
 * @typedef {{day: string, requests: number, runs: number}} DayState
 * @typedef {{version: number, day: DayState, robots: Record<string, RobotsState>, venues: Record<string, VenueState>,
 *   pages: Record<string, PageState>}} CrawlState
 * @typedef {{status: number, headers: Record<string, string>, body: Buffer, error: string}} RawAnswer
 * @typedef {{status: number, final: string, ctype: string, error: string, lastModified: string,
 *   summary: Record<string, unknown> | null, changed: boolean, notModified: boolean, budget: boolean}} PageResult
 * @typedef {(url: string, init: {method: string, headers: Record<string, string>, redirect: 'manual',
 *   signal: AbortSignal}) => Promise<Response>} SiteFetch
 * @typedef {{page: (request: Record<string, unknown>) => Promise<Record<string, unknown> | null>,
 *   venue: (request: Record<string, unknown>) => Promise<Entry>, classify: (url: string) => Promise<string>,
 *   close: () => void}} Extractor Reads pages and builds entries (the Python tool in a child process, or a fake).
 * @typedef {{enabled: boolean, killFile: string, hour: number, windowHours: number, timeZone: string, file: string,
 *   stateFile: string, seedFile: string, python: string, script: string, hostGapMs: number, concurrency: number,
 *   maxRequests: number, timeoutMs: number, maxBytes: number, maxPages: number, maxCrawlDelayMs: number,
 *   maxRetryAfterMs: number, tries: number, failLimit: number, userAgent: string}} SiteFactsSettings
 * @typedef {{settings: SiteFactsSettings, venues: () => Venue[], fetch?: SiteFetch, timers?: Timers,
 *   sleep?: (ms: number) => Promise<void>, log?: (line: string) => void, extractor?: () => Extractor}} SiteFactsOptions
 * @typedef {{visited: number, notModified: number, sameHash: number, changed: number, failed: number,
 *   factsChanged: number, requests: number, venues: number, budgetStop: boolean}} RunSummary
 * @typedef {{start: () => void, stop: () => void, tick: () => Promise<RunSummary | string>, served: () => Served | null,
 *   due: (nowMs: number) => string[], stats: () => Record<string, unknown>, state: () => CrawlState}} SiteFactsJob
 */

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { localMinutes, realTimers } from './poller.js';
import { localDay, prepare, retryAfterSeconds } from './venues-job.js';

/**
 * The robots.txt token of the crawler (the same as the Python tool's).
 * @type {string}
 */
export const ROBOTS_TOKEN = 'VeggieMapPrototype';
/**
 * How long a robots.txt is kept, in milliseconds.
 * @type {number}
 */
export const ROBOTS_KEEP_MS = 24 * 3600000;
/**
 * The pause before the second and the third try after a transient error, in milliseconds (doubled each time).
 * @type {number}
 */
export const BACKOFF_BASE_MS = 2000;
/**
 * How long before a venue is due again: weekly, monthly once unreachable, and the catch-up limits (a missed slot).
 * @type {{week: number, catchUp: number, month: number, monthCatchUp: number, soon: number}}
 */
export const PERIOD_MS = { week: 6 * 86400000, catchUp: 8 * 86400000, month: 28 * 86400000, monthCatchUp: 35 * 86400000, soon: 30 * 86400000 };
/**
 * How often the job looks at the clock, in milliseconds.
 * @type {number}
 */
const CHECK_EVERY_MS = 5 * 60000;
/**
 * The longest redirect chain followed.
 * @type {number}
 */
const MAX_REDIRECTS = 5;

/**
 * Give the stable slot of a venue: the weekday (Monday 0) and the hour of the nightly window it is checked in.
 * @param {string} id The venue id.
 * @param {number} hour The window's first hour.
 * @param {number} windowHours How many hours the window lasts.
 * @returns {{weekday: number, hour: number}} The slot.
 */
export function slotOf(id, hour, windowHours) {
  /** @type {Buffer} */
  const digest = createHash('sha256').update(String(id)).digest();
  return { weekday: digest[0] % 7, hour: (hour + (digest[1] % Math.max(1, windowHours))) % 24 };
}

/**
 * Give the weekday (Monday 0) of a time in a time zone.
 * @param {number} ms The time.
 * @param {string} timeZone An IANA zone.
 * @returns {number} 0 to 6.
 */
export function localWeekday(ms, timeZone) {
  /** @type {string} */
  const name = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short' }).format(new Date(ms));
  return ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(name);
}

/**
 * Tell whether a venue's facts have a notice that is current or starts within 30 days.
 * @param {Entry | undefined} entry The venue's facts.
 * @param {string} today The day, YYYY-MM-DD.
 * @returns {boolean} True when the venue should be checked every night.
 */
export function noticeSoon(entry, today) {
  if (!entry || !Array.isArray(entry.notices)) return false;
  /** @type {string} */
  const limit = new Date(Date.parse(`${today}T00:00:00Z`) + PERIOD_MS.soon).toISOString().slice(0, 10);
  return entry.notices.some((notice) => {
    /** @type {Record<string, unknown>} */
    const item = notice && typeof notice === 'object' ? /** @type {Record<string, unknown>} */ (notice) : {};
    return typeof item.to === 'string' && item.to >= today && String(item.from || today) <= limit;
  });
}

/**
 * Read a robots.txt: the rules of the group for our token, else of the group for "*", and its Crawl-delay.
 * @param {string} text The file.
 * @param {string} token Our product token.
 * @returns {{rules: RobotsRule[], delayMs: number}} The rules that apply to us (none: everything allowed).
 */
export function parseRobots(text, token) {
  /** @type {Array<{agents: string[], rules: RobotsRule[], delayMs: number}>} */
  const groups = [];
  /** @type {{agents: string[], rules: RobotsRule[], delayMs: number} | null} */
  let current = null;
  /** @type {boolean} */
  let inAgents = false;
  for (const rawLine of String(text).split(/\r?\n/)) {
    /** @type {string} */
    const line = rawLine.replace(/#.*$/, '').trim();
    /** @type {RegExpMatchArray | null} */
    const match = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!match) continue;
    /** @type {string} */
    const field = match[1].toLowerCase();
    /** @type {string} */
    const value = match[2].trim();
    if (field === 'user-agent') {
      if (!current || !inAgents) {
        current = { agents: [], rules: [], delayMs: 0 };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      inAgents = true;
      continue;
    }
    if (!current) continue;
    inAgents = false;
    if (field === 'allow' || field === 'disallow') {
      if (value) current.rules.push({ allow: field === 'allow', path: value });
    } else if (field === 'crawl-delay') {
      /** @type {number} */
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds > 0) current.delayMs = Math.round(seconds * 1000);
    }
  }
  /** @type {string} */
  const ours = token.toLowerCase();
  /** @type {{agents: string[], rules: RobotsRule[], delayMs: number} | undefined} */
  const group = groups.find((item) => item.agents.some((agent) => agent !== '*' && ours.includes(agent))) || groups.find((item) => item.agents.includes('*'));
  return group ? { rules: group.rules, delayMs: group.delayMs } : { rules: [], delayMs: 0 };
}

/**
 * Tell whether a path is allowed by robots rules: the longest matching rule wins, Allow on a tie; "*" matches any
 * run of characters and a final "$" anchors the end.
 * @param {RobotsRule[]} rules The rules of our group.
 * @param {string} pathAndQuery The path and query of the URL, for example "/menu?lang=fr".
 * @returns {boolean} True when we may fetch it.
 */
export function robotsAllows(rules, pathAndQuery) {
  /** @type {{length: number, allow: boolean}} */
  let best = { length: -1, allow: true };
  for (const rule of rules) {
    /** @type {string} */
    const source = rule.path.replace(/[.+?^{}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$|\$$/, '$');
    /** @type {RegExp} */
    const pattern = new RegExp(`^${source}`);
    if (!pattern.test(pathAndQuery)) continue;
    if (rule.path.length > best.length || (rule.path.length === best.length && rule.allow)) best = { length: rule.path.length, allow: rule.allow };
  }
  return best.allow;
}

/**
 * Give the politeness key of a URL's host ("www." and the bare domain count as one host).
 * @param {string} url Any http(s) URL.
 * @returns {string} The lower-case host without a leading "www.".
 */
export function hostKey(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/**
 * Tell whether an answer is worth another try in the same run: no answer (timeout, reset), 5xx or 429.
 * @param {RawAnswer} answer The answer.
 * @returns {boolean} True for a transient failure.
 */
export function transient(answer) {
  if (answer.status === 0) return answer.error !== 'dns' && answer.error !== 'invalid';
  return answer.status === 429 || answer.status >= 500;
}

/**
 * Make a short hash of a value (for the venue fields the comparison uses, and for page bodies).
 * @param {string | Buffer} value The value.
 * @returns {string} 22 characters of base64url SHA-256.
 */
function digest(value) {
  return createHash('sha256').update(value).digest('base64url').slice(0, 22);
}

/**
 * Read a JSON file, or nothing.
 * @param {string} file The path ('' for none).
 * @returns {unknown} The value, or null when missing or broken.
 */
function readJson(file) {
  if (!file || !existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Write a file in one step (a temporary file renamed over it).
 * @param {string} file The path.
 * @param {string} text The content.
 * @returns {void}
 */
function writeAtomic(file, text) {
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  /** @type {string} */
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, file);
}

/**
 * Read a facts file: the job's own file or the bundled data/site-facts.json ({meta, venues: {id: entry}}).
 * @param {unknown} value The decoded file.
 * @returns {FactsFile | null} The file, or null when it has no venues object.
 */
export function factsOf(value) {
  if (!value || typeof value !== 'object') return null;
  /** @type {Record<string, unknown>} */
  const file = /** @type {Record<string, unknown>} */ (value);
  if (!file.venues || typeof file.venues !== 'object' || Array.isArray(file.venues)) return null;
  return { meta: file.meta && typeof file.meta === 'object' ? /** @type {Record<string, unknown>} */ (file.meta) : {}, venues: /** @type {Record<string, Entry>} */ (file.venues) };
}

/**
 * Start the Python reader (site_facts.py --extract) in a child process; requests and answers are JSON lines.
 * @param {string} python The Python command.
 * @param {string} script The path of site_facts.py.
 * @returns {Extractor} The reader.
 */
export function pythonExtractor(python, script) {
  /** @type {import('node:child_process').ChildProcessWithoutNullStreams} */
  const child = spawn(python, ['-I', script, '--extract'], { stdio: ['pipe', 'pipe', 'pipe'] });
  /** @type {Array<{resolve: (value: Record<string, unknown>) => void, reject: (error: Error) => void}>} */
  const waiting = [];
  /** @type {string} */
  let failure = '';
  createInterface({ input: child.stdout }).on('line', (line) => {
    /** @type {{resolve: (value: Record<string, unknown>) => void, reject: (error: Error) => void} | undefined} */
    const next = waiting.shift();
    if (!next) return;
    try {
      next.resolve(JSON.parse(line));
    } catch {
      next.reject(new Error('extractor: not JSON'));
    }
  });
  child.stderr.on('data', () => undefined);
  child.on('error', (error) => {
    failure = error.message;
    while (waiting.length) /** @type {{reject: (error: Error) => void}} */ (waiting.shift()).reject(error);
  });
  child.on('exit', () => {
    failure = failure || 'extractor exited';
    while (waiting.length) /** @type {{reject: (error: Error) => void}} */ (waiting.shift()).reject(new Error(failure));
  });

  /**
   * Send one request and wait for its answer.
   * @param {Record<string, unknown>} request The request.
   * @returns {Promise<Record<string, unknown>>} The answer.
   */
  function ask(request) {
    if (failure) return Promise.reject(new Error(failure));
    return new Promise((resolve, reject) => {
      waiting.push({ resolve, reject });
      child.stdin.write(`${JSON.stringify(request)}\n`);
    });
  }

  return {
    page: async (request) => {
      /** @type {Record<string, unknown>} */
      const answer = await ask({ op: 'page', ...request });
      if (answer.error) throw new Error(String(answer.error));
      return /** @type {Record<string, unknown> | null} */ (answer.summary || null);
    },
    venue: async (request) => {
      /** @type {Record<string, unknown>} */
      const answer = await ask({ op: 'venue', ...request });
      if (answer.error || !answer.entry) throw new Error(String(answer.error || 'no entry'));
      return /** @type {Entry} */ (answer.entry);
    },
    classify: async (url) => String((await ask({ op: 'classify', url })).kind || 'invalid'),
    close: () => {
      child.stdin.end();
    },
  };
}

/**
 * Make the website check job. It loads the last facts (or the bundled file) at once, so GET /api/site-facts can
 * answer even when the job is off.
 * @param {SiteFactsOptions} options Settings, the venue list and, for tests, a fetch, timers, a sleep, a log and a reader.
 * @returns {SiteFactsJob} The job.
 */
export function createSiteFactsJob(options) {
  /** @type {SiteFactsSettings} */
  const settings = options.settings;
  /** @type {Timers} */
  const timers = options.timers || realTimers();
  /** @type {(ms: number) => Promise<void>} */
  const sleep = options.sleep || ((ms) => new Promise((resolve) => timers.setTimeout(() => resolve(undefined), ms)));
  /** @type {SiteFetch} */
  const doFetch = options.fetch || /** @type {SiteFetch} */ (/** @type {unknown} */ (globalThis.fetch));
  /** @type {(line: string) => void} */
  const log = options.log || ((line) => console.log(line));
  /** @type {() => Extractor} */
  const makeExtractor = options.extractor || (() => pythonExtractor(settings.python, settings.script));
  /** @type {(ms: number) => number} */
  const minutesAt = localMinutes(settings.timeZone);
  /** @type {FactsFile} */
  const facts = factsOf(readJson(settings.file)) || factsOf(readJson(settings.seedFile)) || { meta: {}, venues: {} };
  /** @type {Served} */
  let current = prepare(/** @type {any} */ (facts));
  /** @type {CrawlState} */
  const saved = /** @type {CrawlState} */ (readJson(settings.stateFile) || {});
  /** @type {CrawlState} */
  const crawl = { version: 1, day: { day: '', requests: 0, runs: 0 }, robots: {}, venues: {}, pages: {}, ...saved };
  /** @type {Map<string, number>} */
  const hostNext = new Map();
  /** @type {Map<string, number>} */
  const hostLast = new Map();
  /** @type {Map<string, number>} */
  const hostDelay = new Map();
  /** @type {unknown} */
  let timer = null;
  /** @type {boolean} */
  let running = false;
  /** @type {boolean} */
  let stopped = true;
  /** @type {RunSummary | null} */
  let lastRun = null;

  /**
   * Tell whether the kill switch is on (SITEFACTS_ENABLED=0, or the kill file exists).
   * @returns {boolean} True when no request may be made.
   */
  function killed() {
    return !settings.enabled || Boolean(settings.killFile && existsSync(settings.killFile));
  }

  /**
   * Save the crawl state.
   * @returns {void}
   */
  function saveState() {
    if (settings.stateFile) writeAtomic(settings.stateFile, JSON.stringify(crawl));
  }

  /**
   * Give the hash of the venue fields the facts are compared with (a change means the entry is built again).
   * @param {Venue} venue The venue.
   * @returns {string} The hash.
   */
  function targetHash(venue) {
    /** @type {Record<string, unknown>} */
    const fields = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (venue));
    return digest(JSON.stringify(['name', 'website', 'addr', 'postcode', 'phone', 'hours', 'checked', 'edited', 'kind', 'arr', 'commune'].map((key) => fields[key] ?? null)));
  }

  /**
   * List the venues that are due now, in a stable order (daily ones first).
   * @param {number} nowMs The time.
   * @returns {string[]} The venue ids.
   */
  function due(nowMs) {
    /** @type {number} */
    const minutes = minutesAt(nowMs);
    /** @type {number} */
    const start = settings.hour * 60;
    /** @type {number} */
    const end = start + settings.windowHours * 60;
    /** @type {boolean} */
    const inWindow = end <= 1440 ? minutes >= start && minutes < end : minutes >= start || minutes < end - 1440;
    if (!inWindow) return [];
    /** @type {string} */
    const today = localDay(nowMs, settings.timeZone);
    /** @type {number} */
    const weekday = localWeekday(nowMs, settings.timeZone);
    /** @type {number} */
    const sinceStart = (minutes - start + 1440) % 1440;
    /** @type {string[]} */
    const daily = [];
    /** @type {string[]} */
    const weekly = [];
    for (const venue of options.venues()) {
      /** @type {string} */
      const id = String(venue.id);
      /** @type {string} */
      const website = String(/** @type {Record<string, unknown>} */ (/** @type {unknown} */ (venue)).website || '').trim();
      if (!website) continue;
      /** @type {Entry | undefined} */
      const entry = facts.venues[id];
      if (entry && (entry.kind === 'set-aside' || entry.parked)) continue;
      /** @type {VenueState | undefined} */
      const known = crawl.venues[id];
      if (!known || known.url !== website) {
        daily.push(id);
        continue;
      }
      if (known.lastDay === today) continue;
      /** @type {number} */
      const age = nowMs - known.last;
      /** @type {{weekday: number, hour: number}} */
      const slot = slotOf(id, settings.hour, settings.windowHours);
      /** @type {boolean} */
      const slotReached = slot.weekday === weekday && sinceStart >= ((slot.hour - settings.hour + 24) % 24) * 60;
      if (known.unreachable) {
        if ((slotReached && age >= PERIOD_MS.month) || age >= PERIOD_MS.monthCatchUp) weekly.push(id);
        continue;
      }
      if (noticeSoon(entry, today)) daily.push(id);
      else if ((slotReached && age >= PERIOD_MS.week) || age >= PERIOD_MS.catchUp) weekly.push(id);
    }
    return [...daily, ...weekly];
  }

  /**
   * Count one request against tonight's budget.
   * @returns {boolean} False when the budget is spent (then no request is made).
   */
  function spend() {
    /** @type {string} */
    const today = localDay(timers.now(), settings.timeZone);
    if (crawl.day.day !== today) crawl.day = { day: today, requests: 0, runs: 0 };
    if (crawl.day.requests >= settings.maxRequests) return false;
    crawl.day.requests += 1;
    return true;
  }

  /**
   * Make one GET without following redirects, reading at most maxBytes of the body.
   * @param {string} url The address.
   * @param {Record<string, string>} extra More headers (validators).
   * @returns {Promise<RawAnswer>} The answer; never throws.
   */
  async function getOnce(url, extra) {
    try {
      /** @type {Response} */
      const response = await doFetch(url, {
        method: 'GET',
        headers: { 'user-agent': settings.userAgent, accept: 'text/html,application/xhtml+xml,*/*;q=0.5', 'accept-language': 'fr,en;q=0.8', ...extra },
        redirect: 'manual',
        signal: AbortSignal.timeout(settings.timeoutMs),
      });
      /** @type {Record<string, string>} */
      const headers = {};
      response.headers.forEach((value, name) => {
        headers[name.toLowerCase()] = value;
      });
      /** @type {Buffer[]} */
      const chunks = [];
      /** @type {number} */
      let size = 0;
      if (response.body) {
        /** @type {ReadableStreamDefaultReader<Uint8Array>} */
        const reader = response.body.getReader();
        while (size < settings.maxBytes) {
          /** @type {ReadableStreamReadResult<Uint8Array>} */
          const part = await reader.read();
          if (part.done) break;
          chunks.push(Buffer.from(part.value));
          size += part.value.length;
        }
        await reader.cancel().catch(() => undefined);
      }
      return { status: response.status, headers, body: Buffer.concat(chunks).subarray(0, settings.maxBytes), error: '' };
    } catch (error) {
      /** @type {string} */
      const text = String(error && /** @type {{cause?: {code?: string}}} */ (error).cause ? /** @type {{cause: {code?: string}}} */ (error).cause.code : '') + String(error && /** @type {Error} */ (error).name);
      return { status: 0, headers: {}, body: Buffer.alloc(0), error: /ENOTFOUND|EAI_AGAIN/.test(text) ? 'dns' : /Timeout|Abort/.test(text) ? 'timeout' : /ECONNRESET/.test(text) ? 'reset' : /ECONNREFUSED/.test(text) ? 'refused' : 'other' };
    }
  }

  /**
   * Make one request when the host's turn has come, retrying transient failures (backoff, Retry-After), at most
   * settings.tries times in this run.
   * @param {string} url The address.
   * @param {Record<string, string>} extra More headers.
   * @returns {Promise<RawAnswer & {budget: boolean}>} The last answer; budget true when the budget stopped it.
   */
  async function polite(url, extra) {
    /** @type {string} */
    const host = hostKey(url);
    /** @type {RawAnswer} */
    let answer = { status: 0, headers: {}, body: Buffer.alloc(0), error: 'other' };
    for (let attempt = 1; attempt <= settings.tries; attempt += 1) {
      /** @type {number} */
      const ready = Math.max(hostNext.get(host) || 0, hostLast.has(host) ? Number(hostLast.get(host)) + Math.max(settings.hostGapMs, hostDelay.get(host) || 0) : 0);
      if (ready > timers.now()) await sleep(ready - timers.now());
      if (killed()) return { ...answer, error: 'off', budget: true };
      if (!spend()) return { ...answer, error: 'budget', budget: true };
      answer = await getOnce(url, extra);
      hostLast.set(host, timers.now());
      if (!transient(answer) || attempt === settings.tries) break;
      /** @type {number} */
      const asked = retryAfterSeconds(answer.headers['retry-after'] || null, timers.now()) * 1000;
      if (asked > settings.maxRetryAfterMs) break;
      /** @type {number} */
      const backoff = Math.max(BACKOFF_BASE_MS * 2 ** (attempt - 1), asked);
      hostNext.set(host, Math.max(hostNext.get(host) || 0, timers.now() + backoff));
    }
    return { ...answer, budget: false };
  }

  /**
   * Read the robots.txt of a URL's origin (kept 24 hours).
   * @param {string} url Any address on the origin.
   * @returns {Promise<RobotsState | null>} The rules, or null when robots.txt could not be read this run (5xx,
   *   429, no answer, budget): then the site is not fetched.
   */
  async function robotsFor(url) {
    /** @type {URL} */
    const parts = new URL(url);
    /** @type {string} */
    const origin = `${parts.protocol}//${parts.host.toLowerCase()}`;
    /** @type {RobotsState | undefined} */
    const known = crawl.robots[origin];
    if (known && timers.now() - known.at < ROBOTS_KEEP_MS) {
      hostDelay.set(hostKey(url), Math.min(known.delayMs, settings.maxCrawlDelayMs));
      return known;
    }
    /** @type {RawAnswer & {budget: boolean}} */
    const answer = await polite(`${origin}/robots.txt`, {});
    if (answer.budget) return null;
    /** @type {RobotsState} */
    let state;
    if (answer.status === 401 || answer.status === 403) state = { at: timers.now(), state: 'disallow', rules: [], delayMs: 0 };
    else if (answer.status === 200 && !/html/i.test(answer.headers['content-type'] || '')) state = { at: timers.now(), state: 'allow', ...parseRobots(answer.body.toString('utf8'), ROBOTS_TOKEN) };
    else if (answer.status >= 300 && answer.status < 500 && answer.status !== 429) state = { at: timers.now(), state: 'missing', rules: [], delayMs: 0 };
    else if (answer.status === 200) state = { at: timers.now(), state: 'missing', rules: [], delayMs: 0 };
    else return null;
    crawl.robots[origin] = state;
    hostDelay.set(hostKey(url), Math.min(state.delayMs, settings.maxCrawlDelayMs));
    return state;
  }

  /**
   * Tell whether robots.txt lets us fetch an address.
   * @param {string} url The address.
   * @returns {Promise<boolean | null>} True or false; null when robots.txt could not be read.
   */
  async function allowed(url) {
    /** @type {RobotsState | null} */
    const robots = await robotsFor(url);
    if (!robots) return null;
    if (robots.state === 'disallow') return false;
    /** @type {URL} */
    const parts = new URL(url);
    return robotsAllows(robots.rules, `${parts.pathname}${parts.search}`);
  }

  /**
   * Fetch one page conditionally, following redirects hop by hop (each hop checked against its robots.txt), and read
   * it only when it changed.
   * @param {Extractor} extractor The reader.
   * @param {string} url The address.
   * @param {boolean} home True for the home page.
   * @param {RunSummary} summary The run's counters.
   * @returns {Promise<PageResult>} What came of it.
   */
  async function getPage(extractor, url, home, summary) {
    /** @type {string} */
    let currentUrl = url;
    /** @type {RawAnswer & {budget: boolean}} */
    let answer = { status: 0, headers: {}, body: Buffer.alloc(0), error: 'other', budget: false };
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (hop > 0) {
        /** @type {boolean | null} */
        const ok = await allowed(currentUrl);
        if (ok === null) return { status: 0, final: currentUrl, ctype: '', error: 'robots-unreachable', lastModified: '', summary: null, changed: false, notModified: false, budget: false };
        if (!ok) return { status: 0, final: currentUrl, ctype: '', error: 'robots-redirect', lastModified: '', summary: null, changed: false, notModified: false, budget: false };
      }
      /** @type {PageState | undefined} */
      const known = crawl.pages[currentUrl];
      /** @type {Record<string, string>} */
      const validators = {};
      if (known && known.summary) {
        if (known.etag) validators['if-none-match'] = known.etag;
        if (known.lastModified) validators['if-modified-since'] = known.lastModified;
      }
      answer = await polite(currentUrl, validators);
      if (answer.budget) return { status: 0, final: currentUrl, ctype: '', error: answer.error, lastModified: '', summary: null, changed: false, notModified: false, budget: true };
      summary.visited += 1;
      if ([301, 302, 303, 307, 308].includes(answer.status) && answer.headers.location) {
        if (hop === MAX_REDIRECTS) return { status: answer.status, final: currentUrl, ctype: '', error: 'redirects', lastModified: '', summary: null, changed: false, notModified: false, budget: false };
        /** @type {string} */
        const next = new URL(answer.headers.location, currentUrl).toString();
        if (!/^https?:$/.test(new URL(next).protocol)) return { status: answer.status, final: currentUrl, ctype: '', error: 'redirects', lastModified: '', summary: null, changed: false, notModified: false, budget: false };
        currentUrl = next;
        continue;
      }
      break;
    }
    /** @type {PageState | undefined} */
    const before = crawl.pages[currentUrl];
    /** @type {string} */
    const day = localDay(timers.now(), settings.timeZone);
    if (answer.status === 304 && before && before.summary) {
      summary.notModified += 1;
      before.at = timers.now();
      return { status: 200, final: currentUrl, ctype: before.ctype, error: '', lastModified: before.lastModified, summary: before.summary, changed: false, notModified: true, budget: false };
    }
    /** @type {string} */
    const ctype = answer.headers['content-type'] || '';
    /** @type {string} */
    const lastModified = answer.headers['last-modified'] || '';
    if (answer.status !== 200) return { status: answer.status, final: currentUrl, ctype, error: answer.error, lastModified, summary: null, changed: true, notModified: false, budget: false };
    /** @type {string} */
    const hash = digest(answer.body);
    if (before && before.hash === hash && before.summary) {
      summary.sameHash += 1;
      crawl.pages[currentUrl] = { ...before, etag: answer.headers.etag || '', lastModified, at: timers.now() };
      return { status: 200, final: currentUrl, ctype, error: '', lastModified, summary: before.summary, changed: false, notModified: false, budget: false };
    }
    /** @type {Record<string, unknown> | null} */
    const read = await extractor.page({ url: currentUrl, final: currentUrl, status: 200, ctype, date: day, home, body: answer.body.toString('base64') });
    summary.changed += 1;
    crawl.pages[currentUrl] = { etag: answer.headers.etag || '', lastModified, hash, at: timers.now(), summary: read, status: 200, ctype };
    return { status: 200, final: currentUrl, ctype, error: '', lastModified, summary: read, changed: true, notModified: false, budget: false };
  }

  /**
   * Check one venue's website and rebuild its entry when something changed.
   * @param {Extractor} extractor The reader.
   * @param {Venue} venue The venue.
   * @param {RunSummary} summary The run's counters.
   * @returns {Promise<'ok' | 'failed' | 'budget'>} The outcome.
   */
  async function checkVenue(extractor, venue, summary) {
    /** @type {string} */
    const id = String(venue.id);
    /** @type {string} */
    const url = String(/** @type {Record<string, unknown>} */ (/** @type {unknown} */ (venue)).website || '').trim();
    /** @type {string} */
    const day = localDay(timers.now(), settings.timeZone);
    /** @type {VenueState} */
    const known = crawl.venues[id] && crawl.venues[id].url === url ? crawl.venues[id] : { url, last: 0, lastDay: '', lastOk: 0, fails: 0, unreachable: false, targetHash: '', pages: [] };
    /** @type {Entry | undefined} */
    const before = facts.venues[id];
    /** @type {string} */
    const kind = await extractor.classify(url);
    /** @type {Entry} */
    let entry;
    /** @type {'ok' | 'failed' | 'budget'} */
    let outcome = 'ok';
    if (kind !== 'site') {
      entry = await extractor.venue({ venue, kind, site: null });
    } else {
      /** @type {boolean | null} */
      const ok = await allowed(url);
      if (ok === null) {
        if (crawl.day.requests >= settings.maxRequests || killed()) return 'budget';
        outcome = 'failed';
        entry = before ? { ...before } : await extractor.venue({ venue, kind, site: { url, d: day, http: 0, err: 'robots', robots: 'unreachable' } });
      } else if (!ok) {
        entry = await extractor.venue({ venue, kind, site: { url, d: day, robots: 'disallow' } });
      } else {
        /** @type {PageResult} */
        const home = await getPage(extractor, url, true, summary);
        if (home.budget) return 'budget';
        /** @type {Array<Record<string, unknown>>} */
        const pages = [];
        /** @type {string[]} */
        const used = [];
        /** @type {boolean} */
        let changed = home.changed || known.targetHash !== targetHash(venue) || !before;
        if (home.summary) {
          pages.push(home.summary);
          used.push(home.final);
          /** @type {string[]} */
          const extra = Array.isArray(home.summary.extra) ? home.summary.extra.map(String).slice(0, Math.max(0, settings.maxPages - 1)) : [];
          for (const link of extra) {
            if (hostKey(link) !== hostKey(home.final)) continue;
            /** @type {boolean | null} */
            const may = await allowed(link);
            if (!may) continue;
            /** @type {PageResult} */
            const page = await getPage(extractor, link, false, summary);
            if (page.budget) return 'budget';
            if (page.summary && hostKey(page.final) === hostKey(home.final)) {
              pages.push(page.summary);
              used.push(page.final);
              if (page.changed) changed = true;
            }
          }
          if (used.join('\n') !== known.pages.join('\n')) changed = true;
        }
        /** @type {boolean} */
        const answered = home.status === 200 || (home.status > 0 && !transient({ status: home.status, headers: {}, body: Buffer.alloc(0), error: home.error }));
        if (!answered || home.status === 403 || home.status === 404 || home.status === 410) outcome = 'failed';
        if (!answered && before) {
          entry = { ...before };
        } else if (!changed && before) {
          entry = { ...before, d: day };
        } else {
          /** @type {Record<string, unknown>} */
          const site = { url, d: day, http: home.status, robots: crawl.robots[new URL(url).origin] ? crawl.robots[new URL(url).origin].state : 'missing', pages };
          if (home.final !== url) site.final = home.final;
          if (home.error) site.err = home.error;
          if (home.lastModified) site.lastModified = home.lastModified;
          entry = await extractor.venue({ venue, kind, site });
        }
        known.pages = used;
      }
    }
    known.last = timers.now();
    known.lastDay = day;
    known.targetHash = targetHash(venue);
    if (outcome === 'ok') {
      known.fails = 0;
      known.unreachable = false;
      known.lastOk = timers.now();
      delete entry.unreachable;
    } else {
      known.fails += 1;
      summary.failed += 1;
      if (known.fails >= settings.failLimit) known.unreachable = true;
      if (known.unreachable) entry.unreachable = true;
    }
    crawl.venues[id] = known;
    /** @type {(value: Entry | undefined) => string} */
    const shape = (value) => JSON.stringify(value ? { ...value, d: '' } : null);
    if (shape(before) !== shape(entry)) summary.factsChanged += 1;
    facts.venues[id] = entry;
    return outcome;
  }

  /**
   * Run once when venues are due: group them by host, at most settings.concurrency hosts at a time, one venue at a
   * time per host; stop starting requests when the night's budget is spent.
   * @returns {Promise<RunSummary | string>} The run's counters, or why nothing ran ('off', 'busy', 'idle').
   */
  async function tick() {
    if (killed()) return 'off';
    if (running) return 'busy';
    /** @type {string[]} */
    const ids = due(timers.now());
    if (!ids.length) return 'idle';
    /** @type {string} */
    const today = localDay(timers.now(), settings.timeZone);
    if (crawl.day.day !== today) crawl.day = { day: today, requests: 0, runs: 0 };
    if (crawl.day.requests >= settings.maxRequests) return 'budget';
    running = true;
    /** @type {RunSummary} */
    const summary = { visited: 0, notModified: 0, sameHash: 0, changed: 0, failed: 0, factsChanged: 0, requests: 0, venues: 0, budgetStop: false };
    /** @type {number} */
    const requestsBefore = crawl.day.requests;
    /** @type {Extractor | null} */
    let extractor = null;
    try {
      extractor = makeExtractor();
      /** @type {Map<string, Venue>} */
      const byId = new Map(options.venues().map((venue) => [String(venue.id), venue]));
      /** @type {Map<string, Venue[]>} */
      const hosts = new Map();
      for (const id of ids) {
        /** @type {Venue | undefined} */
        const venue = byId.get(id);
        if (!venue) continue;
        /** @type {string} */
        const host = hostKey(String(/** @type {Record<string, unknown>} */ (/** @type {unknown} */ (venue)).website || '')) || id;
        if (!hosts.has(host)) hosts.set(host, []);
        /** @type {Venue[]} */ (hosts.get(host)).push(venue);
      }
      /** @type {string[]} */
      const queue = [...hosts.keys()];
      /** @type {Extractor} */
      const reader = extractor;

      /**
       * Take hosts from the queue until it is empty or the budget is spent.
       * @returns {Promise<void>} Resolves when this worker stops.
       */
      async function worker() {
        while (queue.length && !summary.budgetStop) {
          /** @type {string} */
          const host = /** @type {string} */ (queue.shift());
          for (const venue of /** @type {Venue[]} */ (hosts.get(host))) {
            /** @type {'ok' | 'failed' | 'budget'} */
            let outcome;
            try {
              outcome = await checkVenue(reader, venue, summary);
            } catch (error) {
              log(`sitefacts: ${venue.id}: ${error instanceof Error ? error.message : String(error)}`);
              outcome = 'failed';
            }
            if (outcome === 'budget') {
              summary.budgetStop = true;
              return;
            }
            summary.venues += 1;
          }
        }
      }

      await Promise.all(Array.from({ length: Math.max(1, Math.min(settings.concurrency, queue.length)) }, () => worker()));
      crawl.day.runs += 1;
      summary.requests = crawl.day.requests - requestsBefore;
      /** @type {Set<string>} */
      const live = new Set(Object.values(crawl.venues).flatMap((item) => item.pages));
      for (const key of Object.keys(crawl.pages)) if (!live.has(key)) delete crawl.pages[key];
      saveState();
      facts.meta = { ...facts.meta, built: today, updatedAt: new Date(timers.now()).toISOString(), source: 'veggie-server', userAgent: settings.userAgent, about: "Facts read from each venue's own website (no page text): see veggie-map/data/FRESHNESS.md." };
      writeAtomic(settings.file, JSON.stringify(facts));
      current = prepare(/** @type {any} */ (facts));
      lastRun = summary;
      log(`sitefacts: run done: ${summary.venues} venues, visited ${summary.visited}, 304 ${summary.notModified}, same hash ${summary.sameHash}, changed ${summary.changed}, failed ${summary.failed}, facts changed ${summary.factsChanged}, requests ${summary.requests} (tonight ${crawl.day.requests}/${settings.maxRequests})${summary.budgetStop ? ', stopped by the budget' : ''}`);
      return summary;
    } finally {
      if (extractor) extractor.close();
      running = false;
    }
  }

  /**
   * Look at the clock now and then.
   * @returns {void}
   */
  function loop() {
    if (stopped) return;
    tick().catch((error) => log(`sitefacts: ${error instanceof Error ? error.message : String(error)}`)).finally(() => {
      if (!stopped) timer = timers.setTimeout(loop, CHECK_EVERY_MS);
    });
  }

  return {
    /**
     * Start looking at the clock (nothing happens with the kill switch on, or without the reader script).
     * @returns {void}
     */
    start() {
      if (!settings.enabled) {
        log('sitefacts: SITEFACTS_ENABLED=0, no website is fetched; serving the last facts');
        return;
      }
      if (!options.extractor && !existsSync(settings.script)) {
        log(`sitefacts: ${settings.script} not found, no website is fetched; serving the last facts`);
        return;
      }
      stopped = false;
      loop();
    },
    /**
     * Stop the clock loop; a run already on its way finishes.
     * @returns {void}
     */
    stop() {
      stopped = true;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
    },
    tick,
    served: () => current,
    due,
    state: () => crawl,
    stats: () => ({ enabled: settings.enabled && !killed(), hour: settings.hour, windowHours: settings.windowHours, venues: Object.keys(facts.venues).length, tracked: Object.keys(crawl.venues).length, unreachable: Object.values(crawl.venues).filter((item) => item.unreachable).length, tonight: { ...crawl.day }, lastRun }),
  };
}
