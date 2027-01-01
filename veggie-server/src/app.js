/**
 * The HTTP routes of the server, as one request handler for node:http. Everything it needs comes in as arguments
 * (settings, store, departures proxy or poller, clock), so the tests can run it on a random port with an in-memory
 * database and a fake PRIM.
 *
 * Next departures: in the global, hot and hybrid modes the route only reads the poller's snapshot and never calls
 * PRIM; the answer carries an ETag (304 on If-None-Match) and Cache-Control public with a max-age of half the poll
 * interval, so a CDN in front answers most reads. Optional Server-Sent Events push a stop's departures when the
 * snapshot changes (off unless STREAMS_MAX > 0). In the ondemand mode (development) the old per-request proxy runs.
 *
 * Venues: GET /api/venues sends the last good daily list of src/venues-job.js (never calls Overpass), gzip when the
 * client accepts it, with a strong ETag (304 on If-None-Match) and a one-hour public cache; GET /api/venues/changes
 * sends the change log of the last 30 days.
 *
 * Website facts: GET /api/site-facts sends the facts of the nightly website check of src/sitefacts-job.js (never
 * fetches a website itself), gzip and ETag the same way.
 * Reports and owner corrections: src/reports-routes.js (POST /api/reports, GET /api/reports/summary,
 * POST /api/owner-updates, GET /api/overrides).
 */

/**
 * @typedef {import('node:http').IncomingMessage} Request
 * @typedef {import('node:http').ServerResponse} Response
 * @typedef {import('./config.js').Config} Config
 * @typedef {import('./db.js').Store} Store
 * @typedef {import('./departures.js').DeparturesService} DeparturesService
 * @typedef {import('./limiter.js').Limiter} Limiter
 * @typedef {import('./poller.js').Poller} Poller
 * @typedef {{config: Config, store: Store, departures: DeparturesService, poller?: Poller,
 *   snapshot?: import('./snapshot.js').Snapshot, venues?: import('./venues-job.js').VenuesJob,
 *   siteFacts?: import('./sitefacts-job.js').SiteFactsJob, now?: () => Date}} AppDeps
 * @typedef {{ok: true, value: unknown} | {ok: false, status: number, error: string}} BodyResult
 */

import { createLimiter } from './limiter.js';
import { ipHash, deviceHash } from './hash.js';
import { validateFeedback, validateCheck, isVenueId, CHECK_QUESTIONS } from './rules.js';
import { monitoringRef } from './siri.js';
import { createReportRoutes } from './reports-routes.js';
import { createPhotoRoutes } from './photos-routes.js';

/**
 * One hour in milliseconds.
 * @type {number}
 */
const HOUR_MS = 3600000;
/**
 * The credit the Licence Mobilités asks for, sent with every real-time answer.
 * @type {string}
 */
export const CREDIT = 'Île-de-France Mobilités (PRIM), Licence Mobilités';
/**
 * The Cache-Control of a fresh /api/departures answer: browsers and CDNs keep it 15 s, may serve it 30 s more while
 * they ask again, and 5 minutes more when we fail.
 * @type {string}
 */
export const CACHE_CONTROL = 'public, max-age=15, stale-while-revalidate=30, stale-if-error=300';
/**
 * The Cache-Control of /api/venues and /api/venues/changes: the list changes once a day.
 * @type {string}
 */
export const VENUES_CACHE_CONTROL = 'public, max-age=3600, stale-while-revalidate=86400';

/**
 * Make the request handler.
 * @param {AppDeps} deps The settings, store, proxy and clock.
 * @returns {(req: Request, res: Response) => void} The handler for http.createServer.
 */
export function createHandler(deps) {
  /** @type {Config} */
  const config = deps.config;
  /** @type {() => Date} */
  const now = deps.now || (() => new Date());
  /** @type {Limiter} */
  const feedbackLimit = createLimiter(config.feedbackPerHour, HOUR_MS);
  /** @type {Limiter} */
  const checksLimit = createLimiter(config.checksPerHour, HOUR_MS);
  /** @type {Limiter} */
  const departuresLimit = createLimiter(config.departuresPerMinute, 60000);
  /** @type {Map<string, number>} */
  const streamsByIp = new Map();
  /** @type {{open: number}} */
  const streams = { open: 0 };
  /** @type {import('./reports-routes.js').ReportRoutes} */
  const reportRoutes = createReportRoutes({ config, store: deps.store }, { send, sendText, readJson, clientIp });
  /** @type {import('./photos-routes.js').PhotoRoutes} */
  const photoRoutes = createPhotoRoutes({ config, store: deps.store }, { send, readJson, clientIp });

  /**
   * Send a JSON answer with the common headers.
   * @param {Response} res The response.
   * @param {number} status The HTTP status.
   * @param {unknown} body The value to send.
   * @param {Record<string, string>} [extra] More headers.
   * @returns {void}
   */
  function send(res, status, body, extra = {}) {
    /** @type {string} */
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(Buffer.byteLength(text)),
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
      ...extra,
    });
    res.end(text);
  }

  /**
   * Send a JSON text already serialised.
   * @param {Response} res The response.
   * @param {number} status The HTTP status.
   * @param {string} text The JSON text ('' for no body).
   * @param {Record<string, string>} extra More headers.
   * @returns {void}
   */
  function sendText(res, status, text, extra) {
    res.writeHead(status, {
      ...(text ? { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(text)) } : {}),
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...extra,
    });
    res.end(text);
  }

  /**
   * Build the answer of one stop from the snapshot.
   * @param {string} stop The stop id as the app sent it.
   * @param {import('./poller.js').Lookup} found What the poller holds.
   * @returns {string} The JSON text.
   */
  function stopBody(stop, found) {
    /** @type {string} */
    const reason = found.reason ? `,"reason":"${found.reason}"` : '';
    if (found.entry) {
      return `{"stop":${JSON.stringify(stop)},"at":"${found.entry.at}","fetchedAt":"${new Date(found.entry.fetchedAtMs).toISOString()}","stale":${found.stale}${reason},"source":"${found.entry.source}","credit":${JSON.stringify(CREDIT)},"departures":${found.entry.json}}`;
    }
    return JSON.stringify({ stop, at: null, fetchedAt: null, stale: false, pending: found.pending, covered: found.covered, ...(found.reason ? { reason: found.reason } : {}), hint: 'timetable', credit: CREDIT, departures: [] });
  }

  /**
   * Answer GET /api/departures from the snapshot: never calls PRIM.
   * @param {Request} req The request.
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @param {string | null} stop The stop id from the query.
   * @param {Date} at The time of the request.
   * @returns {void}
   */
  function snapshotDepartures(req, res, headers, stop, at) {
    /** @type {Poller} */
    const poller = /** @type {Poller} */ (deps.poller);
    if (!config.primApiKey) return send(res, 503, { error: 'no_key', message: 'PRIM_API_KEY is not set on the server' }, headers);
    /** @type {string | null} */
    const ref = monitoringRef(stop);
    if (!ref) return send(res, 400, { error: 'bad_stop' }, headers);
    /** @type {number} */
    const nowMs = at.getTime();
    poller.touch(ref, nowMs);
    /** @type {import('./poller.js').Lookup} */
    const found = poller.lookup(ref, nowMs);
    if (!found.entry) {
      /* pending: the poller will have it within seconds, so a short cache; not covered: ask again a bit later */
      return sendText(res, 200, stopBody(String(stop), found), { ...headers, 'cache-control': `public, max-age=${found.pending ? 5 : 15}` });
    }
    /** @type {string} */
    const etag = `W/"${found.entry.etag}${found.stale ? '-s' : ''}"`;
    /** @type {Record<string, string>} */
    const cache = {
      ...headers,
      etag,
      /* no s-maxage: on Cloudflare it turns off serving stale; the edge TTL is set with a Cache Rule (README) */
      'cache-control': found.stale ? 'public, max-age=5, stale-if-error=300' : CACHE_CONTROL,
    };
    /** @type {string} */
    const asked = String(req.headers['if-none-match'] || '');
    if (asked && asked.split(',').map((tag) => tag.trim()).includes(etag)) return sendText(res, 304, '', cache);
    return sendText(res, 200, stopBody(String(stop), found), cache);
  }

  /**
   * Handle GET /api/departures/stream?stops=a,b: Server-Sent Events with the departures of up to STREAM_MAX_STOPS
   * stops, sent at once for those known and again whenever the snapshot changes them; a comment line every
   * STREAM_HEARTBEAT_SECONDS keeps proxies from closing the connection and keeps the stops hot.
   * @param {Request} req The request.
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @param {URL} url The parsed URL.
   * @param {Date} at The time of the request.
   * @returns {void}
   */
  function streamDepartures(req, res, headers, url, at) {
    /** @type {Poller | undefined} */
    const poller = deps.poller;
    /** @type {import('./snapshot.js').Snapshot | undefined} */
    const snapshot = deps.snapshot;
    if (!poller || !snapshot || config.streamsMax === 0) return send(res, 404, { error: 'streams_off' }, headers);
    if (!config.primApiKey) return send(res, 503, { error: 'no_key' }, headers);
    /** @type {string[]} */
    const asked = String(url.searchParams.get('stops') || '').split(',').map((item) => item.trim()).filter(Boolean);
    if (!asked.length || asked.length > config.streamMaxStops) return send(res, 400, { error: 'bad_stops', max: config.streamMaxStops }, headers);
    /** @type {Map<string, string>} */
    const refs = new Map();
    for (const stop of asked) {
      /** @type {string | null} */
      const ref = monitoringRef(stop);
      if (!ref) return send(res, 400, { error: 'bad_stop', stop }, headers);
      refs.set(ref, stop);
    }
    /** @type {string} */
    const who = ipHash(config.hashSecret, clientIp(req), at);
    /** @type {number} */
    const mine = streamsByIp.get(who) || 0;
    if (mine >= config.streamsPerIp) return send(res, 429, { error: 'too_many_streams' }, { ...headers, 'retry-after': '60' });
    if (streams.open >= config.streamsMax) return send(res, 503, { error: 'streams_full' }, { ...headers, 'retry-after': '60' });
    streamsByIp.set(who, mine + 1);
    streams.open += 1;
    res.writeHead(200, { ...headers, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff' });
    /** @type {Map<string, string>} */
    const sent = new Map();

    /**
     * Send the departures of one stop when they differ from what this stream sent last.
     * @param {string} ref The stop ref.
     * @returns {void}
     */
    function push(ref) {
      /** @type {import('./poller.js').Lookup} */
      const found = (/** @type {Poller} */ (poller)).lookup(ref, now().getTime());
      if (!found.entry) return;
      /** @type {string} */
      const tag = found.entry.etag + (found.stale ? '-s' : '');
      if (sent.get(ref) === tag) return;
      sent.set(ref, tag);
      res.write(`event: departures\nid: ${tag}\ndata: ${stopBody(/** @type {string} */ (refs.get(ref)), found)}\n\n`);
    }

    /**
     * Mark the stops of this stream as wanted.
     * @returns {void}
     */
    function keepHot() {
      /** @type {number} */
      const nowMs = now().getTime();
      for (const ref of refs.keys()) (/** @type {Poller} */ (poller)).touch(ref, nowMs);
    }

    keepHot();
    res.write(`retry: 10000\n\n`);
    for (const ref of refs.keys()) push(ref);
    /** @type {() => void} */
    const unsubscribe = snapshot.onChange((changed) => {
      for (const ref of refs.keys()) if (changed.has(ref)) push(ref);
    });
    /** @type {NodeJS.Timeout} */
    const heartbeat = setInterval(() => {
      keepHot();
      res.write(': ping\n\n');
    }, config.streamHeartbeatSeconds * 1000);
    heartbeat.unref();
    /** @type {boolean} */
    let closed = false;
    req.on('close', () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      streams.open -= 1;
      /** @type {number} */
      const left = (streamsByIp.get(who) || 1) - 1;
      if (left > 0) streamsByIp.set(who, left);
      else streamsByIp.delete(who);
    });
  }

  /**
   * Answer GET /api/venues from the last good list: gzip when accepted, strong ETag per encoding, 304 when the client
   * already holds it.
   * @param {Request} req The request.
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @returns {void}
   */
  function sendVenues(req, res, headers) {
    sendServed(req, res, headers, deps.venues ? deps.venues.served() : null, 'no_venues');
  }

  /**
   * Answer a GET of a prepared file (the venue list, the website facts): gzip when accepted, strong ETag per
   * encoding, 304 when the client already holds it, 503 when there is none.
   * @param {Request} req The request.
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @param {{body: string, gzip: Buffer, etag: string, gzipEtag: string} | null} served The file ready to send.
   * @param {string} missing The error word when there is none.
   * @returns {void}
   */
  function sendServed(req, res, headers, served, missing) {
    if (!served) return send(res, 503, { error: missing }, headers);
    /** @type {boolean} */
    const gzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
    /** @type {string} */
    const etag = gzip ? served.gzipEtag : served.etag;
    /** @type {Record<string, string>} */
    const common = { ...headers, etag, 'cache-control': VENUES_CACHE_CONTROL, vary: headers.vary ? `${headers.vary}, Accept-Encoding` : 'Accept-Encoding', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
    /** @type {string[]} */
    const asked = String(req.headers['if-none-match'] || '').split(',').map((tag) => tag.trim());
    if (asked.includes(etag) || asked.includes('*')) {
      res.writeHead(304, common);
      res.end();
      return;
    }
    /** @type {Buffer} */
    const payload = gzip ? served.gzip : Buffer.from(served.body);
    res.writeHead(200, { ...common, 'content-type': 'application/json; charset=utf-8', 'content-length': String(payload.length), ...(gzip ? { 'content-encoding': 'gzip' } : {}) });
    res.end(payload);
  }

  /**
   * Give the CORS headers for a request: the origin echoed back only when it is in ALLOWED_ORIGINS.
   * @param {Request} req The request.
   * @returns {{allowed: boolean, headers: Record<string, string>}} Whether the origin may call the API (true when
   *   there is no Origin header, as for curl), and the headers to add.
   */
  function cors(req) {
    /** @type {string} */
    const origin = String(req.headers.origin || '');
    if (!origin) return { allowed: true, headers: {} };
    if (!config.allowedOrigins.includes(origin)) return { allowed: false, headers: { vary: 'Origin' } };
    return { allowed: true, headers: { 'access-control-allow-origin': origin, 'access-control-expose-headers': 'etag', vary: 'Origin' } };
  }

  /**
   * Find the address of the caller: the socket's, or the first X-Forwarded-For entry behind a trusted proxy.
   * @param {Request} req The request.
   * @returns {string} The address (never stored as is).
   */
  function clientIp(req) {
    if (config.trustProxy) {
      /** @type {string} */
      const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (forwarded) return forwarded;
    }
    return req.socket.remoteAddress || 'unknown';
  }

  /**
   * Read a JSON body of at most MAX_BODY_BYTES (or of another limit, for the photo uploads).
   * @param {Request} req The request.
   * @param {number} [limit] The largest body taken, in bytes; MAX_BODY_BYTES by default.
   * @returns {Promise<BodyResult>} The decoded value, or the status and code of the problem.
   */
  function readJson(req, limit = config.maxBodyBytes) {
    return new Promise((resolve) => {
      /** @type {string} */
      const type = String(req.headers['content-type'] || '');
      if (!/^application\/json\b/i.test(type)) {
        req.resume();
        resolve({ ok: false, status: 415, error: 'json_only' });
        return;
      }
      /** @type {number} */
      const declared = Number(req.headers['content-length'] || 0);
      if (declared > limit) {
        req.resume();
        resolve({ ok: false, status: 413, error: 'too_large' });
        return;
      }
      /** @type {Buffer[]} */
      const chunks = [];
      /** @type {number} */
      let size = 0;
      /** @type {boolean} */
      let over = false;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) over = true;
        else chunks.push(chunk);
      });
      req.on('end', () => {
        if (over) {
          resolve({ ok: false, status: 413, error: 'too_large' });
          return;
        }
        try {
          resolve({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch {
          resolve({ ok: false, status: 400, error: 'bad_json' });
        }
      });
      req.on('error', () => resolve({ ok: false, status: 400, error: 'bad_body' }));
    });
  }

  /**
   * Handle POST /api/feedback.
   * @param {Request} req The request.
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @param {Date} at The time of the request.
   * @returns {Promise<void>} Resolves once answered.
   */
  async function postFeedback(req, res, headers, at) {
    /** @type {string} */
    const hashed = ipHash(config.hashSecret, clientIp(req), at);
    /** @type {import('./limiter.js').Verdict} */
    const verdict = feedbackLimit.take(hashed, at.getTime());
    if (!verdict.allowed) {
      req.resume();
      send(res, 429, { error: 'rate_limited' }, { ...headers, 'retry-after': String(verdict.retryAfter) });
      return;
    }
    /** @type {BodyResult} */
    const body = await readJson(req);
    if (!body.ok) {
      send(res, body.status, { error: body.error }, headers);
      return;
    }
    /** @type {import('./rules.js').FeedbackResult} */
    const checked = validateFeedback(body.value);
    if (!checked.ok) {
      send(res, 400, { error: checked.error }, headers);
      return;
    }
    /** @type {number} */
    const id = deps.store.addFeedback(checked.value, hashed, at);
    send(res, 201, { ok: true, id }, headers);
  }

  /**
   * Handle POST /api/checks: save the device's answers and give back the pooled tally.
   * @param {Request} req The request.
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @param {Date} at The time of the request.
   * @returns {Promise<void>} Resolves once answered.
   */
  async function postCheck(req, res, headers, at) {
    /** @type {import('./limiter.js').Verdict} */
    const verdict = checksLimit.take(ipHash(config.hashSecret, clientIp(req), at), at.getTime());
    if (!verdict.allowed) {
      req.resume();
      send(res, 429, { error: 'rate_limited' }, { ...headers, 'retry-after': String(verdict.retryAfter) });
      return;
    }
    /** @type {BodyResult} */
    const body = await readJson(req);
    if (!body.ok) {
      send(res, body.status, { error: body.error }, headers);
      return;
    }
    /** @type {import('./rules.js').CheckResult} */
    const checked = validateCheck(body.value);
    if (!checked.ok) {
      send(res, 400, { error: checked.error }, headers);
      return;
    }
    /** @type {string} */
    const device = deviceHash(config.hashSecret, checked.value.device);
    for (const question of CHECK_QUESTIONS) {
      /** @type {import('./rules.js').CheckAnswer | undefined} */
      const answer = checked.value[/** @type {'open' | 'veg'} */ (question)];
      if (answer !== undefined) deps.store.setAnswer(checked.value.venue, question, device, answer, at);
    }
    send(res, 200, deps.store.checkSummary(checked.value.venue, at), headers);
  }

  /**
   * Route one request.
   * @param {Request} req The request.
   * @param {Response} res The response.
   * @returns {Promise<void>} Resolves once answered.
   */
  async function route(req, res) {
    /** @type {Date} */
    const at = now();
    /** @type {URL} */
    const url = new URL(req.url || '/', 'http://localhost');
    /** @type {string} */
    const method = req.method || 'GET';
    /** @type {{allowed: boolean, headers: Record<string, string>}} */
    const access = cors(req);
    if (method === 'OPTIONS') {
      req.resume();
      if (!access.allowed) {
        send(res, 403, { error: 'origin_not_allowed' }, access.headers);
        return;
      }
      res.writeHead(204, { ...access.headers, 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, if-none-match', 'access-control-max-age': '600' });
      res.end();
      return;
    }
    if (!access.allowed) {
      req.resume();
      send(res, 403, { error: 'origin_not_allowed' }, access.headers);
      return;
    }
    /** @type {Record<string, string>} */
    const headers = access.headers;
    /** @type {string} */
    const path = url.pathname;
    if (path === '/healthz' || path === '/api/health') {
      if (method !== 'GET') return send(res, 405, { error: 'method' }, headers);
      /** @type {boolean} */
      const db = deps.store.ping();
      /** @type {Record<string, unknown> | null} */
      const realtime = deps.poller ? deps.poller.stats(at.getTime()) : null;
      /** @type {unknown} */
      const quota = realtime ? { used: /** @type {{global: number, stop: number}} */ (realtime.callsToday).global + /** @type {{global: number, stop: number}} */ (realtime.callsToday).stop, limit: 0, day: /** @type {{day: string}} */ (realtime.callsToday).day } : deps.departures.quota(at);
      return send(res, db ? 200 : 503, { ok: db, version: config.appVersion, db, prim: Boolean(config.primApiKey), mode: config.primMode, quota, realtime, streams: streams.open, venues: deps.venues ? deps.venues.stats() : null, siteFacts: deps.siteFacts ? deps.siteFacts.stats() : null }, headers);
    }
    if (path === '/api/venues') {
      if (method !== 'GET') return send(res, 405, { error: 'method' }, headers);
      return sendVenues(req, res, headers);
    }
    if (path === '/api/site-facts') {
      if (method !== 'GET') return send(res, 405, { error: 'method' }, headers);
      return sendServed(req, res, headers, deps.siteFacts ? deps.siteFacts.served() : null, 'no_site_facts');
    }
    if (path === '/api/venues/changes') {
      if (method !== 'GET') return send(res, 405, { error: 'method' }, headers);
      if (!deps.venues) return send(res, 503, { error: 'no_venues' }, headers);
      return send(res, 200, { days: deps.venues.changes() }, { ...headers, 'cache-control': VENUES_CACHE_CONTROL });
    }
    if (path === '/api/feedback') {
      if (method !== 'POST') return send(res, 405, { error: 'method' }, headers);
      return postFeedback(req, res, headers, at);
    }
    if (path === '/api/feedback/summary') {
      if (method !== 'GET') return send(res, 405, { error: 'method' }, headers);
      /** @type {string | null} */
      const venue = url.searchParams.get('venue');
      if (venue === null || (venue !== '' && !isVenueId(venue))) return send(res, 400, { error: 'bad_venue' }, headers);
      return send(res, 200, deps.store.feedbackSummary(venue), headers);
    }
    if (path === '/api/checks') {
      if (method === 'POST') return postCheck(req, res, headers, at);
      if (method !== 'GET') return send(res, 405, { error: 'method' }, headers);
      /** @type {string | null} */
      const venue = url.searchParams.get('venue');
      if (!isVenueId(venue)) return send(res, 400, { error: 'bad_venue' }, headers);
      return send(res, 200, deps.store.checkSummary(/** @type {string} */ (venue), at), headers);
    }
    if (path === '/api/departures/stream') {
      if (method !== 'GET') return send(res, 405, { error: 'method' }, headers);
      return streamDepartures(req, res, headers, url, at);
    }
    if (path === '/api/departures') {
      if (method !== 'GET') return send(res, 405, { error: 'method' }, headers);
      /** @type {import('./limiter.js').Verdict} */
      const verdict = departuresLimit.take(ipHash(config.hashSecret, clientIp(req), at), at.getTime());
      if (!verdict.allowed) return send(res, 429, { error: 'rate_limited' }, { ...headers, 'retry-after': String(verdict.retryAfter) });
      if (deps.poller) return snapshotDepartures(req, res, headers, url.searchParams.get('stop'), at);
      /** @type {import('./departures.js').Reply} */
      const reply = await deps.departures.get(url.searchParams.get('stop'), at);
      /** @type {Record<string, string>} */
      const cache = reply.status === 200 ? { 'cache-control': `public, max-age=${Math.min(30, config.primCacheSeconds)}` } : {};
      return send(res, reply.status, reply.body, { ...headers, ...cache });
    }
    if (await reportRoutes(req, res, path, method, headers, url, at)) return;
    if (await photoRoutes(req, res, path, method, headers, url, at)) return;
    req.resume();
    send(res, 404, { error: 'not_found' }, headers);
  }

  return (req, res) => {
    route(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { error: 'internal' });
      else res.end();
    });
  };
}
