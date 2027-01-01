/**
 * Read the server's settings from environment variables, with the defaults written in README.md. Nothing here is a
 * secret by default: PRIM_API_KEY and HASH_SECRET only come from the environment and are never logged.
 */

/**
 * @typedef {{port: number, host: string, dbPath: string, allowedOrigins: string[], trustProxy: boolean,
 *   maxBodyBytes: number, hashSecret: string, hashSecretGiven: boolean, primApiKey: string, primBaseUrl: string,
 *   primCacheSeconds: number, primDailyLimit: number, primTimeoutMs: number, feedbackPerHour: number,
 *   checksPerHour: number, departuresPerMinute: number, checkWindowDays: number, feedbackRetentionDays: number,
 *   appVersion: string, primMode: Mode, primGlobalUrl: string, pollGlobalSeconds: number, pollStopSeconds: number,
 *   hotWindowMinutes: number, hotMaxStops: number, primMaxPerSecond: number, primQuotaGlobal: number, primQuotaStop: number,
 *   night: Night | null, timeZone: string, globalWorker: boolean, globalTimeoutMs: number, stopAreasFile: string,
 *   streamsMax: number, streamsPerIp: number, streamMaxStops: number, streamHeartbeatSeconds: number,
 *   primEnabled: boolean, primKillFile: string, primMaxConcurrent: number, onScreenSeconds: number,
 *   staleKeepMinutes: number, venues: import('./venues-job.js').JobSettings, reportsPerHour: number,
 *   reportsPerDeviceHour: number, ownerUpdatesPerDay: number, overridesFile: string, photosDir: string,
 *   photosPerDeviceDay: number, photosPerIpDay: number, photoReportsPerDeviceHour: number,
 *   siteFacts: import('./sitefacts-job.js').SiteFactsSettings}} Config
 * @typedef {'global' | 'hot' | 'hybrid' | 'ondemand'} Mode How the server gets real-time data from PRIM: global (one
 *   whole-network call per interval), hot (per-stop calls for the stops users asked for lately), hybrid (global, plus
 *   hot calls for stops the global answer lacks), ondemand (the old per-request proxy, for development only).
 * @typedef {{start: number, end: number, seconds: number}} Night The quiet hours, in minutes after local midnight
 *   (start may be after end when the window spans midnight), and the poll interval used then.
 */

import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

/**
 * The public Overpass instances asked for the daily venue list: the main one first, the second only after a failure.
 * @type {string[]}
 */
export const OVERPASS_URLS = ['https://overpass-api.de/api/interpreter', 'https://overpass.openstreetmap.fr/api/interpreter'];
/**
 * The bundled venue list of the app, served until the first daily update succeeds.
 * @type {string}
 */
export const BUNDLED_VENUES = fileURLToPath(new URL('../../veggie-map/data/osm-venues.json', import.meta.url));
/**
 * The bundled website facts of the app (veggie-map/data/site-facts.json), served until the first website check.
 * @type {string}
 */
export const BUNDLED_SITE_FACTS = fileURLToPath(new URL('../../veggie-map/data/site-facts.json', import.meta.url));
/**
 * The reader of the website check (veggie-map/tools/freshness/site_facts.py, run with --extract).
 * @type {string}
 */
export const SITE_FACTS_SCRIPT = fileURLToPath(new URL('../../veggie-map/tools/freshness/site_facts.py', import.meta.url));
/**
 * The contact address written in the User-Agent of the website check until SITEFACTS_CONTACT_URL is set: a
 * placeholder, never a person's e-mail.
 * @type {string}
 */
export const SITE_FACTS_CONTACT = 'https://example.invalid/veggie-map/crawler';
/**
 * The polygons of the app that venues are placed in (arrondissements, departements, communes, outline).
 * @type {string}
 */
export const MAP_DIR = fileURLToPath(new URL('../../veggie-map/data/map', import.meta.url));

/**
 * The PRIM stop-monitoring endpoint (SIRI Lite, JSON), as given on the PRIM marketplace page.
 * @type {string}
 */
export const PRIM_STOP_MONITORING = 'https://prim.iledefrance-mobilites.fr/marketplace/stop-monitoring';

/**
 * The PRIM whole-network endpoint ("Prochains passages - requête globale", SIRI Lite EstimatedTimetable, JSON). Not
 * verified: on a real key (2026-12-27) the path without parameter answered 200 with an empty journey list, and the
 * LineRef=ALL parameter is an assumption; the global and hybrid modes need IDFM's answer on how to call it.
 * @type {string}
 */
export const PRIM_GLOBAL = 'https://prim.iledefrance-mobilites.fr/marketplace/estimated-timetable?LineRef=ALL';

/**
 * The accepted values of PRIM_MODE.
 * @type {Mode[]}
 */
export const MODES = ['global', 'hot', 'hybrid', 'ondemand'];

/**
 * Read a local clock time HH:MM as minutes after midnight.
 * @param {string | undefined} text The raw value.
 * @returns {number} The minutes, or -1 when the text is missing or malformed.
 */
export function minutesOf(text) {
  /** @type {RegExpExecArray | null} */
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim());
  if (!match) return -1;
  /** @type {number} */
  const hours = Number(match[1]);
  /** @type {number} */
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return -1;
  return hours * 60 + minutes;
}

/**
 * Read the quiet-hours settings: NIGHT_START, NIGHT_END (local HH:MM) and NIGHT_POLL_SECONDS. An empty NIGHT_START
 * turns the reduction off.
 * @param {Record<string, string | undefined>} env The variables.
 * @returns {Night | null} The quiet hours, or null when off or malformed.
 */
export function nightOf(env) {
  /** @type {number} */
  const start = minutesOf(env.NIGHT_START === undefined ? '01:30' : env.NIGHT_START);
  /** @type {number} */
  const end = minutesOf(env.NIGHT_END === undefined ? '05:00' : env.NIGHT_END);
  if (start < 0 || end < 0 || start === end) return null;
  return { start, end, seconds: intBetween(env.NIGHT_POLL_SECONDS, 300, 30, 3600) };
}

/**
 * Read a whole number from a text, keeping it between two bounds.
 * @param {string | undefined} text The raw value, maybe missing.
 * @param {number} fallback The value when the text is missing or not a number.
 * @param {number} low The smallest allowed value.
 * @param {number} high The largest allowed value.
 * @returns {number} The number, clamped.
 */
export function intBetween(text, fallback, low, high) {
  /** @type {number} */
  const value = text === undefined || text === '' ? NaN : Number.parseInt(text, 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(high, Math.max(low, value));
}

/**
 * Build the settings from an environment.
 * @param {Record<string, string | undefined>} env The variables, usually process.env.
 * @returns {Config} The settings.
 */
export function loadConfig(env) {
  /** @type {string} */
  const secret = env.HASH_SECRET || '';
  return {
    port: intBetween(env.PORT, 8787, 1, 65535),
    host: env.HOST || '127.0.0.1',
    dbPath: env.DB_PATH || 'veggie-server.sqlite',
    allowedOrigins: (env.ALLOWED_ORIGINS || 'http://localhost:8000,http://127.0.0.1:8000').split(',').map((item) => item.trim()).filter(Boolean),
    trustProxy: env.TRUST_PROXY === '1',
    maxBodyBytes: intBetween(env.MAX_BODY_BYTES, 4096, 256, 65536),
    hashSecret: secret || randomBytes(32).toString('hex'),
    hashSecretGiven: Boolean(secret),
    primApiKey: env.PRIM_API_KEY || '',
    primBaseUrl: env.PRIM_BASE_URL || PRIM_STOP_MONITORING,
    primCacheSeconds: intBetween(env.PRIM_CACHE_SECONDS, 45, 30, 60),
    primDailyLimit: intBetween(env.PRIM_DAILY_LIMIT, 0, 0, 1000000), /* 0 = no cap of our own; PRIM's own quota still applies */
    primTimeoutMs: intBetween(env.PRIM_TIMEOUT_MS, 5000, 500, 30000),
    feedbackPerHour: intBetween(env.FEEDBACK_PER_HOUR, 6, 1, 1000),
    checksPerHour: intBetween(env.CHECKS_PER_HOUR, 60, 1, 10000),
    departuresPerMinute: intBetween(env.DEPARTURES_PER_MINUTE, 30, 1, 1000000),
    checkWindowDays: intBetween(env.CHECK_WINDOW_DAYS, 90, 1, 3650),
    feedbackRetentionDays: intBetween(env.FEEDBACK_RETENTION_DAYS, 180, 1, 3650),
    appVersion: env.APP_VERSION || '0.1.0',
    primMode: MODES.includes(/** @type {Mode} */ (env.PRIM_MODE)) ? /** @type {Mode} */ (env.PRIM_MODE) : 'hot',
    primGlobalUrl: env.PRIM_GLOBAL_URL || PRIM_GLOBAL,
    pollGlobalSeconds: intBetween(env.POLL_GLOBAL_SECONDS, 90, 10, 3600),
    pollStopSeconds: intBetween(env.POLL_STOP_SECONDS, 60, 10, 3600),
    hotWindowMinutes: intBetween(env.HOT_WINDOW_MINUTES, 15, 1, 1440),
    hotMaxStops: intBetween(env.HOT_MAX_STOPS, 300, 1, 100000),
    primMaxPerSecond: intBetween(env.PRIM_MAX_PER_SECOND, 4, 1, 100), /* under PRIM's 5 a second: 250 ms apart */
    primMaxConcurrent: intBetween(env.PRIM_MAX_CONCURRENT, 2, 1, 16),
    primEnabled: env.PRIM_ENABLED !== '0', /* kill switch: 0 stops every PRIM call */
    primKillFile: env.PRIM_KILL_FILE || '', /* kill switch without a restart: calls stop while this file exists */
    onScreenSeconds: intBetween(env.ON_SCREEN_SECONDS, 90, 10, 3600),
    staleKeepMinutes: intBetween(env.STALE_KEEP_MINUTES, 30, 1, 1440),
    primQuotaGlobal: intBetween(env.PRIM_QUOTA_GLOBAL, 1500, 0, 100000000), /* PRIM's own quota (0 = do not pace) */
    primQuotaStop: intBetween(env.PRIM_QUOTA_STOP, 1000000, 0, 100000000),
    night: nightOf(env),
    timeZone: env.NIGHT_TIME_ZONE || 'Europe/Paris',
    globalWorker: env.GLOBAL_PARSE_WORKER !== '0',
    globalTimeoutMs: intBetween(env.PRIM_GLOBAL_TIMEOUT_MS, 60000, 1000, 300000),
    stopAreasFile: env.STOP_AREAS_FILE || '',
    streamsMax: intBetween(env.STREAMS_MAX, 0, 0, 100000),
    streamsPerIp: intBetween(env.STREAMS_PER_IP, 4, 1, 1000),
    streamMaxStops: intBetween(env.STREAM_MAX_STOPS, 10, 1, 50),
    streamHeartbeatSeconds: intBetween(env.STREAM_HEARTBEAT_SECONDS, 25, 1, 300),
    reportsPerHour: intBetween(env.REPORTS_PER_HOUR, 30, 1, 10000),
    reportsPerDeviceHour: intBetween(env.REPORTS_PER_DEVICE_HOUR, 10, 1, 1000),
    ownerUpdatesPerDay: intBetween(env.OWNER_UPDATES_PER_DAY, 3, 1, 1000),
    overridesFile: env.OVERRIDES_FILE || 'owner-overrides.json',
    photosDir: env.PHOTOS_DIR || 'photos', /* the dish photos people upload, as files; rows in DB_PATH */
    photosPerDeviceDay: intBetween(env.PHOTOS_PER_DEVICE_DAY, 10, 1, 1000),
    photosPerIpDay: intBetween(env.PHOTOS_PER_IP_DAY, 30, 1, 10000),
    photoReportsPerDeviceHour: intBetween(env.PHOTO_REPORTS_PER_DEVICE_HOUR, 20, 1, 1000),
    venues: {
      enabled: env.VENUES_ENABLED !== '0',
      hour: intBetween(env.VENUES_HOUR, 5, 0, 23), /* Paris time */
      timeZone: 'Europe/Paris',
      file: env.VENUES_FILE || 'venues-latest.json',
      changesFile: env.VENUES_CHANGES_FILE || 'venues-changes.json',
      stateFile: env.VENUES_STATE_FILE || 'venues-state.json',
      seedFile: env.VENUES_SEED_FILE === undefined ? BUNDLED_VENUES : env.VENUES_SEED_FILE,
      mapDir: env.VENUES_MAP_DIR || MAP_DIR,
      urls: (env.VENUES_OVERPASS_URLS || OVERPASS_URLS.join(',')).split(',').map((item) => item.trim()).filter(Boolean).slice(0, 2),
      timeoutMs: intBetween(env.VENUES_TIMEOUT_MS, 200000, 1000, 600000),
      maxShrinkPercent: intBetween(env.VENUES_MAX_SHRINK_PERCENT, 10, 0, 100),
    },
    siteFacts: {
      enabled: env.SITEFACTS_ENABLED !== '0', /* kill switch: 0 stops every website request */
      killFile: env.SITEFACTS_KILL_FILE || '', /* kill switch without a restart: no request while this file exists */
      hour: intBetween(env.SITEFACTS_HOUR, 2, 0, 23), /* Paris time: the nightly window starts here */
      windowHours: intBetween(env.SITEFACTS_WINDOW_HOURS, 4, 1, 12),
      timeZone: 'Europe/Paris',
      file: env.SITEFACTS_FILE || 'site-facts-latest.json',
      stateFile: env.SITEFACTS_STATE_FILE || 'site-facts-state.json',
      seedFile: env.SITEFACTS_SEED_FILE === undefined ? BUNDLED_SITE_FACTS : env.SITEFACTS_SEED_FILE,
      python: env.SITEFACTS_PYTHON || 'python3',
      script: env.SITEFACTS_SCRIPT || SITE_FACTS_SCRIPT,
      hostGapMs: intBetween(env.SITEFACTS_HOST_GAP_MS, 5000, 1000, 600000),
      concurrency: intBetween(env.SITEFACTS_CONCURRENCY, 4, 1, 32),
      maxRequests: intBetween(env.SITEFACTS_MAX_REQUESTS, 3000, 0, 1000000), /* per night */
      timeoutMs: intBetween(env.SITEFACTS_TIMEOUT_MS, 15000, 1000, 120000),
      maxBytes: intBetween(env.SITEFACTS_MAX_BYTES, 2000000, 10000, 20000000),
      maxPages: intBetween(env.SITEFACTS_MAX_PAGES, 4, 1, 10), /* the home page and at most 3 linked pages */
      maxCrawlDelayMs: intBetween(env.SITEFACTS_MAX_CRAWL_DELAY_MS, 60000, 0, 3600000),
      maxRetryAfterMs: intBetween(env.SITEFACTS_MAX_RETRY_AFTER_MS, 120000, 0, 3600000),
      tries: intBetween(env.SITEFACTS_TRIES, 3, 1, 3),
      failLimit: intBetween(env.SITEFACTS_FAIL_LIMIT, 4, 1, 100),
      userAgent: `VeggieMapPrototype/0.1 (+${env.SITEFACTS_CONTACT_URL || SITE_FACTS_CONTACT})`,
    },
  };
}
