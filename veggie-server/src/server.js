/**
 * Start the server: read the settings, open the SQLite file, purge old rows now and every six hours, listen.
 * Run with: node src/server.js (see README.md for the variables).
 */

import { createServer } from 'node:http';
import { loadConfig } from './config.js';
import { openStore } from './db.js';
import { createDepartures } from './departures.js';
import { createHandler } from './app.js';
import { createSnapshot } from './snapshot.js';
import { pollerFromConfig, plannedGlobalPerDay, plannedHotMaxPerDay } from './poller.js';
import { createVenuesJob } from './venues-job.js';
import { createSiteFactsJob } from './sitefacts-job.js';

/**
 * How often old rows are deleted, in milliseconds.
 * @type {number}
 */
const PURGE_EVERY_MS = 6 * 3600000;

/**
 * Start everything and keep running until the process is stopped.
 * @returns {void}
 */
function main() {
  /** @type {import('./config.js').Config} */
  const config = loadConfig(process.env);
  if (!config.hashSecretGiven) console.warn('HASH_SECRET is not set: a random one is used, so device hashes change on every restart.');
  if (!config.primApiKey) console.warn('PRIM_API_KEY is not set: /api/departures answers 503.');
  /** @type {import('./db.js').Store} */
  const store = openStore(config.dbPath, config);
  /** @type {import('./db.js').Purged} */
  const purged = store.purge(new Date());
  console.log(`purged ${purged.feedback} feedback notes and ${purged.checks} answers past retention`);
  /** @type {import('./reports-db.js').ReportsPurged} */
  const purgedReports = store.reports.purge(new Date());
  console.log(`purged ${purgedReports.reports} reports, ${purgedReports.emails} owner emails and ${purgedReports.owner} rejected corrections past retention`);
  console.log(`purged ${store.photos.purge(new Date())} rejected photo rows past retention`);
  setInterval(() => {
    store.purge(new Date());
    store.reports.purge(new Date());
    store.photos.purge(new Date());
  }, PURGE_EVERY_MS).unref();
  /** @type {import('./departures.js').DeparturesService} */
  const departures = createDepartures({ apiKey: config.primApiKey, baseUrl: config.primBaseUrl, cacheSeconds: config.primCacheSeconds, dailyLimit: config.primDailyLimit, timeoutMs: config.primTimeoutMs });
  /** @type {import('./snapshot.js').Snapshot} */
  const snapshot = createSnapshot();
  /** @type {import('./poller.js').Poller | undefined} */
  const poller = config.primMode === 'ondemand' ? undefined : pollerFromConfig(config, snapshot, { load: store.primCalls, add: store.addPrimCall });
  if (poller) {
    if (!config.primEnabled) console.warn('PRIM_ENABLED=0: no PRIM call will be made; users get the timetable');
    poller.start();
    /** @type {number} */
    const planned = config.primMode === 'hot' ? plannedHotMaxPerDay(config.hotMaxStops, config.pollStopSeconds, config.primMaxPerSecond, config.night) : plannedGlobalPerDay(config.pollGlobalSeconds, config.night);
    console.log(`real-time mode ${config.primMode}: at most ${planned} PRIM calls a day planned, whatever the number of users`);
    if (config.primMode !== 'hot' && config.primQuotaGlobal && planned > config.primQuotaGlobal) console.warn(`POLL_GLOBAL_SECONDS=${config.pollGlobalSeconds} plans ${planned} calls a day, over PRIM_QUOTA_GLOBAL=${config.primQuotaGlobal}: the poller will stretch the interval to fit`);
  }
  /** @type {import('./venues-job.js').VenuesJob} */
  const venues = createVenuesJob({ settings: config.venues });
  venues.start();
  if (config.venues.enabled) console.log(`venues: one Overpass query a day after ${config.venues.hour}:00 Paris time, at most 3 attempts`);
  /** @type {import('./sitefacts-job.js').SiteFactsJob} */
  const siteFacts = createSiteFactsJob({ settings: config.siteFacts, venues: () => {
    /** @type {import('./venues-job.js').Served | null} */
    const list = venues.served();
    return list ? list.list.venues : [];
  } });
  siteFacts.start();
  if (config.siteFacts.enabled) console.log(`sitefacts: website check every night from ${config.siteFacts.hour}:00 Paris time for ${config.siteFacts.windowHours} h, at most ${config.siteFacts.maxRequests} requests a night, ${config.siteFacts.hostGapMs} ms between two requests to a host`);
  if (config.siteFacts.enabled && !process.env.SITEFACTS_CONTACT_URL) console.warn('SITEFACTS_CONTACT_URL is not set: the User-Agent of the website check carries a placeholder contact address');
  /** @type {import('node:http').Server} */
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, createHandler({ config, store, departures, poller, snapshot, venues, siteFacts }));
  server.listen(config.port, config.host, () => console.log(`veggie-server on http://${config.host}:${config.port}`));
  /**
   * Close the server and the database on a stop signal.
   * @returns {void}
   */
  function stop() {
    if (poller) poller.stop();
    venues.stop();
    siteFacts.stop();
    server.close(() => {
      store.close();
      process.exit(0);
    });
  }
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main();
