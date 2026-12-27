/**
 * Check the copied web app (entry/src/main/resources/rawfile/www) the way the HarmonyOS app serves it: every request
 * to the app's origin is answered from the folder with the MIME table and Content-Security-Policy read from
 * entry/src/main/ets/web/LocalSite.ets, every other request is refused (the app ships no network content).
 *
 * Default: open the page in a phone-sized headless Chromium (Playwright, Pixel 7) at the app's own origin, with a
 * request interceptor that mirrors LocalSite.serveRequest, and fail on console errors, page errors, failed requests
 * or 4xx/5xx answers. With --serve [port]: run a plain local server with the same answers for a manual look in a browser
 * (at http://127.0.0.1:port, so the origin differs from the app's).
 *
 * Usage: node scripts/check-web.mjs [--shot file.png] [--verbose] | node scripts/check-web.mjs --serve [8080]
 */
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMimeTable } from './copy-web.mjs';

/** This script's folder: apps/harmony/scripts. @type {string} */
const HERE = path.dirname(fileURLToPath(import.meta.url));
/** The HarmonyOS project folder. @type {string} */
const PROJECT = path.resolve(HERE, '..');
/** The copied web app. @type {string} */
const WWW = path.join(PROJECT, 'entry', 'src', 'main', 'resources', 'rawfile', 'www');
/** The ArkTS file that holds the origin, the MIME table and the CSP. @type {string} */
const LOCAL_SITE = path.join(PROJECT, 'entry', 'src', 'main', 'ets', 'web', 'LocalSite.ets');
/** Extensions sent with a utf-8 charset, as in LocalSite.ets. @type {Set<string>} */
const TEXT_EXTENSIONS = new Set(['html', 'js', 'mjs', 'css', 'json', 'svg', 'txt', 'md', 'webmanifest']);

/**
 * @typedef {object} Site What LocalSite.ets declares.
 * @property {string} origin The app's origin.
 * @property {Map<string, string>} mime Extension to MIME type.
 * @property {string} csp The page's Content-Security-Policy.
 */

/**
 * @typedef {object} Answer One response.
 * @property {number} status HTTP status.
 * @property {Record<string, string>} headers Response headers.
 * @property {Buffer} body Response body.
 */

/**
 * Read the origin, the MIME table and the CSP from LocalSite.ets, so the check cannot drift from the app.
 * @returns {Promise<Site>} The declared values.
 */
async function readSite() {
  /** @type {string} */
  const source = await readFile(LOCAL_SITE, 'utf8');
  /** @type {RegExpMatchArray | null} */
  const origin = source.match(/APP_ORIGIN: string = '([^']+)'/);
  /** @type {RegExpMatchArray | null} */
  const csp = source.match(/CSP-START([\s\S]*?)CSP-END/);
  if (!origin || !csp) throw new Error('APP_ORIGIN or the CSP block not found in LocalSite.ets');
  /** @type {string} */
  const policy = [...csp[1].matchAll(/"([^"]*)"/g)].map((m) => m[1]).join('');
  return { origin: origin[1], mime: await readMimeTable(LOCAL_SITE), csp: policy };
}

/**
 * Map a path of the app to a file under www, as LocalSite.rawfilePathOf does.
 * @param {string} pathname The URL path (still percent-encoded), without query or fragment.
 * @returns {string | null} The file's path relative to www, or null when refused.
 */
function fileOf(pathname) {
  /** @type {string} */
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded === '' || decoded === '/') decoded = '/index.html';
  if (decoded.includes('\\') || decoded.includes('\u0000')) return null;
  /** @type {string[]} */
  const parts = decoded.split('/').filter((part) => part.length > 0);
  if (parts.some((part) => part === '.' || part === '..') || parts.length === 0) return null;
  return parts.join('/');
}

/**
 * Answer one request as LocalSite.serveRequest does.
 * @param {Site} site The declared values.
 * @param {string} pathname The URL path.
 * @param {string} method The HTTP method.
 * @returns {Promise<Answer>} The response.
 */
async function answer(site, pathname, method) {
  /** @type {Record<string, string>} */
  const base = { 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' };
  /** @type {(status: number) => Answer} */
  const fail = (status) => ({ status, headers: { ...base, 'Content-Type': 'text/plain; charset=utf-8' }, body: Buffer.alloc(0) });
  if (method !== 'GET' && method !== 'HEAD') return fail(405);
  /** @type {string | null} */
  const rel = fileOf(pathname);
  /** @type {string} */
  const ext = rel ? path.extname(rel).slice(1).toLowerCase() : '';
  /** @type {string | undefined} */
  const type = site.mime.get(ext);
  if (!rel || !type) return fail(404);
  /** @type {Buffer | null} */
  const body = await readFile(path.join(WWW, rel)).catch(() => null);
  if (!body) return fail(404);
  /** @type {Record<string, string>} */
  const headers = { ...base, 'Content-Type': TEXT_EXTENSIONS.has(ext) ? `${type}; charset=utf-8` : type };
  if (ext === 'html') headers['Content-Security-Policy'] = site.csp;
  return { status: 200, headers, body: method === 'HEAD' ? Buffer.alloc(0) : body };
}

/**
 * Run a plain local server with the app's answers, for a manual look.
 * @param {Site} site The declared values.
 * @param {number} port The port to listen on.
 * @returns {void}
 */
function serve(site, port) {
  createServer((request, response) => {
    /** @type {URL} */
    const url = new URL(request.url || '/', 'http://127.0.0.1');
    answer(site, url.pathname, request.method || 'GET').then((result) => {
      response.writeHead(result.status, result.headers);
      response.end(result.body);
    });
  }).listen(port, '127.0.0.1', () => console.log(`serving ${WWW} at http://127.0.0.1:${port}/`));
}

/**
 * Open the app in a phone-sized Chromium at its own origin and report every error.
 * @param {Site} site The declared values.
 * @param {string | null} shot Path of a screenshot to save, or null.
 * @param {boolean} verbose True to list every path served.
 * @returns {Promise<number>} The number of problems found.
 */
async function check(site, shot, verbose) {
  /** @type {any} */
  const playwright = createRequire(import.meta.url)('playwright');
  /** @type {any} */
  const browser = await playwright.chromium.launch();
  /** @type {string[]} */
  const problems = [];
  /** @type {Map<string, number>} */
  const served = new Map();
  /** @type {string[]} */
  const workers = [];
  /** True while the CSP probe runs; its refusal message is expected. @type {boolean} */
  let probing = false;
  try {
    /** @type {any} */
    const context = await browser.newContext({
      ...playwright.devices['Pixel 7'],
      geolocation: { latitude: 48.8566, longitude: 2.3522 },
      permissions: ['geolocation'],
      locale: 'zh-CN',
      serviceWorkers: 'block',
    });
    /* everything outside the app's origin is refused, as the app ships no network content */
    await context.route('**/*', (route) => {
      problems.push(`outside request: ${route.request().url()}`);
      return route.abort('blockedbyclient');
    });
    await context.route(`${site.origin}/**`, async (route) => {
      /** @type {URL} */
      const url = new URL(route.request().url());
      /** @type {Answer} */
      const result = await answer(site, url.pathname, route.request().method());
      served.set(url.pathname, result.status);
      if (result.status >= 400) problems.push(`${result.status} ${url.pathname}`);
      return route.fulfill({ status: result.status, headers: result.headers, body: result.body });
    });
    /** @type {any} */
    const page = await context.newPage();
    page.on('console', (message) => {
      if (probing) return;
      /* headless Chromium's software GL prints driver performance notes; they are not the app's */
      if (message.text().includes('GL Driver Message')) return;
      if (message.type() === 'error' || message.type() === 'warning') problems.push(`console ${message.type()}: ${message.text()}`);
    });
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    page.on('requestfailed', (request) => {
      if (!request.url().startsWith(site.origin)) return;
      problems.push(`failed: ${request.url()} ${request.failure() ? request.failure().errorText : ''}`);
    });
    page.on('worker', (worker) => workers.push(worker.url()));
    await page.goto(`${site.origin}/index.html`, { waitUntil: 'load' });
    await page.waitForSelector('.maplibregl-canvas', { timeout: 30000 });
    await page.waitForTimeout(4000);
    /* open the first venue and its public-transport tab: starts the transit module worker and its JSON fetches */
    await page.locator('.list-row__open').first().click();
    await page.locator('[data-nav="tab"][data-tab="transit"]').first().click({ timeout: 15000 });
    /* "use my position" (the context grants geolocation at central Paris): the worker then plans a journey */
    await page.locator('[data-nav="locate"]').first().click({ timeout: 15000 });
    await page.waitForTimeout(12000);
    if (shot) await page.screenshot({ path: shot });
    /** @type {Record<string, unknown>} */
    const facts = await page.evaluate(() => ({
      secure: window.isSecureContext,
      origin: location.origin,
      storage: (() => { try { localStorage.setItem('__t', '1'); localStorage.removeItem('__t'); return true; } catch { return false; } })(),
    }));
    /* probe: an image from another origin is refused by img-src 'self'; a timer runs it outside Playwright's evaluate
       call, which is exempt from the page's CSP. The refusal event shows the policy is in force. */
    probing = true;
    facts.cspInForce = await page.evaluate(() => new Promise((resolve) => {
      document.addEventListener('securitypolicyviolation', (event) => resolve(event.violatedDirective === 'img-src'), { once: true });
      setTimeout(() => { new Image().src = 'https://probe.invalid/x.png'; }, 0);
      setTimeout(() => resolve(false), 3000);
    }));
    if (facts.cspInForce !== true) problems.push('the Content-Security-Policy is not in force');
    console.log(`page: ${JSON.stringify(facts)}`);
    if (verbose) for (const [where, status] of served) console.log(`  ${status} ${where}`);
    console.log(`served ${served.size} paths; workers: ${workers.map((w) => w.replace(site.origin, '')).join(', ') || 'none'}`);
    await context.close();
  } finally {
    await browser.close();
  }
  for (const problem of problems) console.log(`PROBLEM ${problem}`);
  return problems.length;
}

/**
 * Parse the arguments and run the server or the check.
 * @returns {Promise<void>} Resolves when the check is done; the server keeps running.
 */
async function main() {
  /** @type {Site} */
  const site = await readSite();
  /** @type {string[]} */
  const args = process.argv.slice(2);
  if (args[0] === '--serve') {
    serve(site, Number(args[1]) || 8080);
    return;
  }
  /** @type {number} */
  const shotAt = args.indexOf('--shot');
  /** @type {number} */
  const count = await check(site, shotAt >= 0 ? args[shotAt + 1] : null, args.includes('--verbose'));
  console.log(count ? `${count} problem(s)` : 'no problems');
  process.exitCode = count ? 1 : 0;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
