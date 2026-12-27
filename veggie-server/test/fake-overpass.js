/**
 * A local fake of two public Overpass instances for the venue job tests: /a/api/interpreter and /b/api/interpreter
 * on one port. Each instance answers from its own queue of scripted replies (status, headers, body), then with its
 * default reply. Every element, name and time it serves is made up by the test; no real data, no network.
 */

import { createServer } from 'node:http';

/**
 * @typedef {{status: number, body: string, headers?: Record<string, string>}} Reply One scripted answer.
 * @typedef {{instance: string, userAgent: string, query: string}} Seen One request the fake received.
 * @typedef {{url: (instance: string) => string, queue: (instance: string, reply: Reply) => void,
 *   setDefault: (reply: Reply) => void, calls: Seen[], close: () => Promise<void>}} FakeOverpass
 */

/**
 * Make an Overpass-shaped JSON answer.
 * @param {unknown[]} elements The elements.
 * @param {string} [osmBase] The OSM base time.
 * @param {string} [remark] A remark (Overpass writes runtime errors there).
 * @returns {Reply} A 200 reply.
 */
export function answerWith(elements, osmBase = '2027-01-19T03:59:00Z', remark) {
  return { status: 200, body: JSON.stringify({ version: 0.6, generator: 'fake', osm3s: { timestamp_osm_base: osmBase }, ...(remark ? { remark } : {}), elements }) };
}

/**
 * Start the fake.
 * @returns {Promise<FakeOverpass>} The running fake.
 */
export async function startFakeOverpass() {
  /** @type {Map<string, Reply[]>} */
  const queues = new Map([['a', []], ['b', []]]);
  /** @type {{reply: Reply}} */
  const fallback = { reply: answerWith([]) };
  /** @type {Seen[]} */
  const calls = [];
  /** @type {import('node:http').Server} */
  const server = createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      /** @type {RegExpExecArray | null} */
      const match = /^\/([ab])\/api\/interpreter$/.exec(req.url || '');
      if (!match || req.method !== 'POST') {
        res.writeHead(404);
        res.end();
        return;
      }
      calls.push({ instance: match[1], userAgent: String(req.headers['user-agent'] || ''), query: String(new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('data') || '') });
      /** @type {Reply} */
      const reply = (/** @type {Reply[]} */ (queues.get(match[1]))).shift() || fallback.reply;
      res.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.headers || {}) });
      res.end(reply.body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  /** @type {number} */
  const port = (/** @type {import('node:net').AddressInfo} */ (server.address())).port;
  return {
    url: (instance) => `http://127.0.0.1:${port}/${instance}/api/interpreter`,
    queue: (instance, reply) => (/** @type {Reply[]} */ (queues.get(instance))).push(reply),
    setDefault: (reply) => {
      fallback.reply = reply;
    },
    calls,
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}
