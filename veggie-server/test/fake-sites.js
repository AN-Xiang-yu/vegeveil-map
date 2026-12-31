/**
 * A local fake of a few venue websites for the website check tests. Each made-up host (for example "a.test") is a
 * path prefix on one local port; siteFetch() rewrites "http://a.test/x" to that prefix, so the job under test makes
 * real HTTP requests (headers, redirects, conditional requests) without any network. Every page is made up.
 */

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

/**
 * @typedef {{status?: number, body?: string, headers?: Record<string, string>, etag?: boolean,
 *   lastModified?: string}} Route One page: its answer; with etag, an ETag from the body's hash and 304 on a match.
 * @typedef {{host: string, path: string, at: number, headers: Record<string, string>}} Seen One request received.
 * @typedef {{route: (host: string, path: string, reply: Route | Route[]) => void, calls: Seen[],
 *   fetch: (clock: {ms: number}) => import('../src/sitefacts-job.js').SiteFetch, close: () => Promise<void>}} FakeSites
 */

/**
 * Start the fake sites.
 * @returns {Promise<FakeSites>} The running fake.
 */
export async function startFakeSites() {
  /** @type {Map<string, Route[]>} */
  const routes = new Map();
  /** @type {Seen[]} */
  const calls = [];
  /** @type {{ms: number}} */
  const clockBox = { ms: 0 };
  /** @type {import('node:http').Server} */
  const server = createServer((req, res) => {
    /** @type {RegExpExecArray | null} */
    const match = /^\/([^/]+)(\/.*)$/.exec(req.url || '');
    if (!match) {
      res.writeHead(404);
      res.end();
      return;
    }
    /** @type {Record<string, string>} */
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) headers[name] = String(value);
    calls.push({ host: match[1], path: match[2], at: clockBox.ms, headers });
    /** @type {Route[] | undefined} */
    const queue = routes.get(`${match[1]}${match[2]}`);
    /** @type {Route} */
    const route = queue && queue.length ? (queue.length > 1 ? /** @type {Route} */ (queue.shift()) : queue[0]) : { status: 404, body: 'not found' };
    /** @type {string} */
    const body = route.body || '';
    /** @type {Record<string, string>} */
    const out = { 'content-type': 'text/html; charset=utf-8', ...(route.headers || {}) };
    if (route.etag) out.etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`;
    if (route.lastModified) out['last-modified'] = route.lastModified;
    if ((route.etag && headers['if-none-match'] === out.etag) || (route.lastModified && headers['if-modified-since'] === route.lastModified)) {
      res.writeHead(304, out);
      res.end();
      return;
    }
    res.writeHead(route.status || 200, out);
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  /** @type {number} */
  const port = (/** @type {import('node:net').AddressInfo} */ (server.address())).port;
  return {
    route: (host, path, reply) => {
      routes.set(`${host}${path}`, Array.isArray(reply) ? [...reply] : [reply]);
    },
    calls,
    fetch: (clock) => async (url, init) => {
      clockBox.ms = clock.ms;
      /** @type {URL} */
      const parts = new URL(url);
      /** @type {Response} */
      const response = await fetch(`http://127.0.0.1:${port}/${parts.hostname}${parts.pathname}${parts.search}`, init);
      /** @type {string | null} */
      const location = response.headers.get('location');
      if (!location || !location.startsWith(`http://127.0.0.1:${port}/`)) return response;
      /** @type {RegExpExecArray | null} */
      const back = /^http:\/\/127\.0\.0\.1:\d+\/([^/]+)(\/.*)$/.exec(location);
      /** @type {Headers} */
      const rewritten = new Headers(response.headers);
      if (back) rewritten.set('location', `http://${back[1]}${back[2]}`);
      return new Response(null, { status: response.status, headers: rewritten });
    },
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}
