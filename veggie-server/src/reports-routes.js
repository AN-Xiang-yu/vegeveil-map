/**
 * The routes of the user reports and of the owners' corrections, plugged into src/app.js:
 *   POST /api/reports              one one-tap report {venueId, kind, device, note?}
 *   GET  /api/reports/summary      ?venue=n123 for one venue, or no venue for the compact list of all (ETag)
 *   POST /api/owner-updates        one owner correction, kept for moderation and never published from here
 *   GET  /api/overrides            the approved corrections (ETag), written by scripts/moderate.js
 * Every answer about reports is an aggregate that passed its threshold (src/reports.js); no device hash, no words of
 * a report and nothing of an owner's correction leaves the server through these routes.
 */

/**
 * @typedef {import('node:http').IncomingMessage} Request
 * @typedef {import('node:http').ServerResponse} Response
 * @typedef {import('./config.js').Config} Config
 * @typedef {import('./db.js').Store} Store
 * @typedef {import('./reports.js').PublicSummary} PublicSummary
 * @typedef {{send: (res: Response, status: number, body: unknown, extra?: Record<string, string>) => void,
 *   sendText: (res: Response, status: number, text: string, extra: Record<string, string>) => void,
 *   readJson: (req: Request, limit?: number) => Promise<import('./app.js').BodyResult>, clientIp: (req: Request) => string}} Tools
 *   The helpers of src/app.js the routes share.
 * @typedef {(req: Request, res: Response, path: string, method: string, headers: Record<string, string>, url: URL,
 *   at: Date) => Promise<boolean>} ReportRoutes Answers the request and gives true when the path is one of these
 *   routes, else gives false and leaves it alone.
 */

import { createHash } from 'node:crypto';
import { createLimiter } from './limiter.js';
import { ipHash, deviceHash } from './hash.js';
import { isVenueId } from './rules.js';
import { validateReport, validateOwnerUpdate, parisDay, REPORT_RULES } from './reports.js';
import { createOverridesReader } from './overrides.js';

/**
 * One hour in milliseconds.
 * @type {number}
 */
const HOUR_MS = 3600000;
/**
 * The Cache-Control of the report summaries: short, as "closed today" changes during the day.
 * @type {string}
 */
export const SUMMARY_CACHE_CONTROL = 'public, max-age=60';
/**
 * The Cache-Control of the approved corrections: they change when a moderator approves one.
 * @type {string}
 */
export const OVERRIDES_CACHE_CONTROL = 'public, max-age=300, stale-while-revalidate=3600';

/**
 * Write one summary in the compact form of the list of all venues: only the fields that show.
 * @param {PublicSummary} summary The summary.
 * @returns {Record<string, unknown>} For example {"today": [2, "2027-01-19T13:20:00.000Z"], "veg": [3, 0]}.
 */
export function compactOf(summary) {
  /** @type {Record<string, unknown>} */
  const entry = {};
  if (summary.today) entry.today = [summary.today.n, summary.today.last];
  if (summary.gone) entry.gone = 1;
  if (summary.info) entry.info = 1;
  if (summary.veg) entry.veg = [summary.veg.yes, summary.veg.no];
  return entry;
}

/**
 * Tell whether a request names an ETag the answer has.
 * @param {Request} req The request.
 * @param {string} etag The ETag of the answer.
 * @returns {boolean} True when If-None-Match lists it (or *).
 */
function matches(req, etag) {
  /** @type {string[]} */
  const asked = String(req.headers['if-none-match'] || '').split(',').map((tag) => tag.trim().replace(/^W\//, ''));
  return asked.includes(etag) || asked.includes('*');
}

/**
 * Make the report routes.
 * @param {{config: Config, store: Store}} deps The settings and the store.
 * @param {Tools} tools The helpers of src/app.js.
 * @returns {ReportRoutes} The routes.
 */
export function createReportRoutes(deps, tools) {
  /** @type {Config} */
  const config = deps.config;
  /** @type {import('./limiter.js').Limiter} */
  const reportsByIp = createLimiter(config.reportsPerHour, HOUR_MS);
  /** @type {import('./limiter.js').Limiter} */
  const reportsByDevice = createLimiter(config.reportsPerDeviceHour, HOUR_MS);
  /** @type {import('./limiter.js').Limiter} */
  const ownerByIp = createLimiter(config.ownerUpdatesPerDay, 24 * HOUR_MS);
  /** @type {() => import('./overrides.js').ServedOverrides} */
  const overrides = createOverridesReader(config.overridesFile);

  /**
   * Refuse a request over a limit.
   * @param {Request} req The request (its body is dropped).
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @param {number} retryAfter Seconds until the window ends.
   * @returns {void}
   */
  function limited(req, res, headers, retryAfter) {
    req.resume();
    tools.send(res, 429, { error: 'rate_limited' }, { ...headers, 'retry-after': String(retryAfter) });
  }

  /**
   * Handle POST /api/reports: limit per IP, check, limit per device, keep, answer with the venue's summary.
   * @param {Request} req The request.
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @param {Date} at The time of the request.
   * @returns {Promise<void>} Resolves once answered.
   */
  async function postReport(req, res, headers, at) {
    /** @type {import('./limiter.js').Verdict} */
    const byIp = reportsByIp.take(ipHash(config.hashSecret, tools.clientIp(req), at), at.getTime());
    if (!byIp.allowed) return limited(req, res, headers, byIp.retryAfter);
    /** @type {import('./app.js').BodyResult} */
    const body = await tools.readJson(req);
    if (!body.ok) return tools.send(res, body.status, { error: body.error }, headers);
    /** @type {import('./reports.js').ReportResult} */
    const checked = validateReport(body.value);
    if (!checked.ok) return tools.send(res, 400, { error: checked.error }, headers);
    /** @type {string} */
    const device = deviceHash(config.hashSecret, checked.value.device);
    /** @type {import('./limiter.js').Verdict} */
    const byDevice = reportsByDevice.take(device, at.getTime());
    if (!byDevice.allowed) return tools.send(res, 429, { error: 'rate_limited' }, { ...headers, 'retry-after': String(byDevice.retryAfter) });
    deps.store.reports.addReport(checked.value, device, at);
    tools.send(res, 201, { ok: true, summary: deps.store.reports.summary(checked.value.venue, at) }, headers);
  }

  /**
   * Handle GET /api/reports/summary: one venue's summary, or the compact list of all venues with something to show.
   * @param {Request} req The request.
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @param {URL} url The parsed URL.
   * @param {Date} at The time of the request.
   * @returns {void}
   */
  function getSummary(req, res, headers, url, at) {
    /** @type {string | null} */
    const venue = url.searchParams.get('venue');
    if (venue !== null) {
      if (!isVenueId(venue)) return tools.send(res, 400, { error: 'bad_venue' }, headers);
      return tools.send(res, 200, deps.store.reports.summary(/** @type {string} */ (venue), at), { ...headers, 'cache-control': SUMMARY_CACHE_CONTROL });
    }
    /** @type {Record<string, Record<string, unknown>>} */
    const venues = {};
    for (const summary of deps.store.reports.allSummaries(at)) venues[summary.venue] = compactOf(summary);
    /** @type {string} */
    const text = JSON.stringify({ day: parisDay(at), rules: REPORT_RULES, venues });
    /** @type {string} */
    const etag = `"${createHash('sha256').update(text).digest('hex').slice(0, 32)}"`;
    /** @type {Record<string, string>} */
    const cache = { ...headers, etag, 'cache-control': SUMMARY_CACHE_CONTROL };
    if (matches(req, etag)) return tools.sendText(res, 304, '', cache);
    return tools.sendText(res, 200, text, cache);
  }

  /**
   * Handle POST /api/owner-updates: keep the correction as pending; nothing is shown until a moderator approves it.
   * @param {Request} req The request.
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @param {Date} at The time of the request.
   * @returns {Promise<void>} Resolves once answered.
   */
  async function postOwnerUpdate(req, res, headers, at) {
    /** @type {string} */
    const hashed = ipHash(config.hashSecret, tools.clientIp(req), at);
    /** @type {import('./limiter.js').Verdict} */
    const verdict = ownerByIp.take(hashed, at.getTime());
    if (!verdict.allowed) return limited(req, res, headers, verdict.retryAfter);
    /** @type {import('./app.js').BodyResult} */
    const body = await tools.readJson(req);
    if (!body.ok) return tools.send(res, body.status, { error: body.error }, headers);
    /** @type {import('./reports.js').OwnerResult} */
    const checked = validateOwnerUpdate(body.value);
    if (!checked.ok) return tools.send(res, 400, { error: checked.error }, headers);
    /** @type {number} */
    const id = deps.store.reports.addOwnerUpdate(checked.value, hashed, at);
    tools.send(res, 201, { ok: true, id, status: 'pending' }, headers);
  }

  /**
   * Handle GET /api/overrides: the approved corrections, with a strong ETag.
   * @param {Request} req The request.
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @returns {void}
   */
  function getOverrides(req, res, headers) {
    /** @type {import('./overrides.js').ServedOverrides} */
    const served = overrides();
    /** @type {Record<string, string>} */
    const cache = { ...headers, etag: served.etag, 'cache-control': OVERRIDES_CACHE_CONTROL };
    if (matches(req, served.etag)) return tools.sendText(res, 304, '', cache);
    return tools.sendText(res, 200, served.body, cache);
  }

  return async (req, res, path, method, headers, url, at) => {
    if (path === '/api/reports') {
      if (method !== 'POST') tools.send(res, 405, { error: 'method' }, headers);
      else await postReport(req, res, headers, at);
      return true;
    }
    if (path === '/api/reports/summary') {
      if (method !== 'GET') tools.send(res, 405, { error: 'method' }, headers);
      else getSummary(req, res, headers, url, at);
      return true;
    }
    if (path === '/api/owner-updates') {
      if (method !== 'POST') tools.send(res, 405, { error: 'method' }, headers);
      else await postOwnerUpdate(req, res, headers, at);
      return true;
    }
    if (path === '/api/overrides') {
      if (method !== 'GET') tools.send(res, 405, { error: 'method' }, headers);
      else getOverrides(req, res, headers);
      return true;
    }
    return false;
  };
}
