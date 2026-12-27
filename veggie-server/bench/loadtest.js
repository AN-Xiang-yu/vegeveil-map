/**
 * Load test of GET /api/departures in the global mode, with no npm package: it starts the fake PRIM
 * (test/fake-prim.js) with a whole-network answer of a given size, starts the real server (src/server.js) pointed at
 * it, waits for the first snapshot, then sends requests at fixed rates from client processes (node:http, keep-alive,
 * open loop) and records latency, throughput, the server's CPU and memory, and what /healthz says about the polls.
 *
 * Usage: node veggie-server/bench/loadtest.js <out.json> [megabytes] [rates] [seconds] [pollSeconds]
 *   e.g. node veggie-server/bench/loadtest.js /tmp/load.json 25 100,1000,5000 15 30
 * Role used internally: node loadtest.js client <port> <rate> <seconds> <revalidate 0|1>
 */

import { fork, spawn } from 'node:child_process';
import { request, Agent } from 'node:http';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * @typedef {{sent: number, ok: number, notModified: number, errors: number, latencies: number[], covered: number,
 *   pending: number}} ClientResult
 * @typedef {{rate: number, revalidate: boolean, achieved: number, ok: number, notModified: number, errors: number,
 *   p50: number, p95: number, p99: number, max: number, coveredShare: number, serverCpuPercent: number,
 *   serverRssMb: number}} LevelResult
 */

/**
 * The fake PRIM key (not a secret: the fake only accepts this one).
 * @type {string}
 */
const KEY = 'fake-key-for-tests';
/**
 * The number of client processes.
 * @type {number}
 */
const CLIENTS = 2;

/**
 * Wait some milliseconds.
 * @param {number} ms The wait.
 * @returns {Promise<void>} Resolves after the wait.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * GET a URL as JSON.
 * @param {string} url The URL.
 * @returns {Promise<any>} The decoded body, or null on error.
 */
function getJson(url) {
  return new Promise((resolve) => {
    /** @type {import('node:http').ClientRequest} */
    const req = request(url, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

/**
 * Read the CPU time (user + system, in clock ticks) and resident memory of a process from /proc.
 * @param {number} pid The process id.
 * @returns {{ticks: number, rssMb: number}} The figures.
 */
function procStats(pid) {
  /** @type {string[]} */
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
  /** @type {RegExpMatchArray | null} */
  const rss = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
  return { ticks: Number(stat[11]) + Number(stat[12]), rssMb: rss ? Math.round(Number(rss[1]) / 1024) : 0 };
}

/**
 * Give a percentile of sorted numbers.
 * @param {number[]} sorted Sorted values.
 * @param {number} share The percentile, 0 to 1.
 * @returns {number} The value, rounded to 0.1.
 */
function percentile(sorted, share) {
  if (!sorted.length) return 0;
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] * 10) / 10;
}

/**
 * The client role: send `rate` requests a second for `seconds` and report.
 * @param {number} port The server port.
 * @param {number} rate Requests per second.
 * @param {number} seconds How long.
 * @param {boolean} revalidate Send If-None-Match with the last ETag seen for the stop (a browser or CDN cache).
 * @returns {Promise<ClientResult>} The counts and latencies.
 */
async function client(port, rate, seconds, revalidate) {
  /** @type {Agent} */
  const agent = new Agent({ keepAlive: true, maxSockets: 512 });
  /** @type {ClientResult} */
  const result = { sent: 0, ok: 0, notModified: 0, errors: 0, latencies: [], covered: 0, pending: 0 };
  /** @type {Map<number, string>} */
  const etags = new Map();
  /** @type {number} */
  const tickMs = 10;
  /** @type {number} */
  const perTick = rate / (1000 / tickMs);
  /** @type {number} */
  let credit = 0;
  /** @type {number} */
  let open = 0;
  /** @type {number} */
  const end = Date.now() + seconds * 1000;

  /**
   * Send one request.
   * @returns {void}
   */
  function fire() {
    /** @type {number} */
    const quay = 400001 + Math.floor(Math.random() * 35000);
    /** @type {Record<string, string>} */
    const headers = { 'x-forwarded-for': `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}` };
    if (revalidate && etags.has(quay)) headers['if-none-match'] = /** @type {string} */ (etags.get(quay));
    /** @type {number} */
    const started = performance.now();
    result.sent += 1;
    open += 1;
    /** @type {import('node:http').ClientRequest} */
    const req = request({ host: '127.0.0.1', port, path: `/api/departures?stop=IDFM:${quay}`, agent, headers }, (res) => {
      /** @type {number} */
      let size = 0;
      /** @type {Buffer[]} */
      const chunks = [];
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size < 200) chunks.push(chunk);
      });
      res.on('end', () => {
        open -= 1;
        result.latencies.push(performance.now() - started);
        if (res.statusCode === 304) result.notModified += 1;
        else if (res.statusCode === 200) {
          result.ok += 1;
          /** @type {string} */
          const head = Buffer.concat(chunks).toString('utf8');
          if (head.includes('"pending":true')) result.pending += 1;
          else if (!head.includes('"covered":false')) result.covered += 1;
          if (res.headers.etag) etags.set(quay, String(res.headers.etag));
        } else result.errors += 1;
      });
    });
    req.on('error', () => {
      open -= 1;
      result.errors += 1;
    });
    req.end();
  }

  while (Date.now() < end) {
    credit += perTick;
    while (credit >= 1) {
      credit -= 1;
      if (open < 4000) fire();
      else result.errors += 1;
    }
    await sleep(tickMs);
  }
  while (open > 0) await sleep(20);
  agent.destroy();
  return result;
}

/**
 * Run one load level with the client processes.
 * @param {number} port The server port.
 * @param {number} pid The server process id.
 * @param {number} rate Total requests per second.
 * @param {number} seconds How long.
 * @param {boolean} revalidate Whether clients revalidate with If-None-Match.
 * @param {string} script This file.
 * @returns {Promise<LevelResult>} The figures.
 */
async function level(port, pid, rate, seconds, revalidate, script) {
  /** @type {{ticks: number, rssMb: number}} */
  const before = procStats(pid);
  /** @type {number} */
  const wallStart = Date.now();
  /** @type {ClientResult[]} */
  const parts = await Promise.all(Array.from({ length: CLIENTS }, () => new Promise((resolve) => {
    /** @type {import('node:child_process').ChildProcess} */
    const child = fork(script, ['client', String(port), String(rate / CLIENTS), String(seconds), revalidate ? '1' : '0']);
    child.once('message', (message) => {
      resolve(/** @type {ClientResult} */ (message));
      child.kill();
    });
  })));
  /** @type {{ticks: number, rssMb: number}} */
  const after = procStats(pid);
  /** @type {number} */
  const wall = (Date.now() - wallStart) / 1000;
  /** @type {number[]} */
  const latencies = parts.flatMap((part) => part.latencies).sort((a, b) => a - b);
  /** @type {number} */
  const ok = parts.reduce((sum, part) => sum + part.ok, 0);
  /** @type {number} */
  const notModified = parts.reduce((sum, part) => sum + part.notModified, 0);
  return {
    rate,
    revalidate,
    achieved: Math.round((ok + notModified) / seconds),
    ok,
    notModified,
    errors: parts.reduce((sum, part) => sum + part.errors, 0),
    p50: percentile(latencies, 0.5),
    p95: percentile(latencies, 0.95),
    p99: percentile(latencies, 0.99),
    max: percentile(latencies, 1),
    coveredShare: ok ? Math.round((parts.reduce((sum, part) => sum + part.covered, 0) / ok) * 1000) / 1000 : 0,
    serverCpuPercent: Math.round(((after.ticks - before.ticks) / 100 / wall) * 1000) / 10,
    serverRssMb: after.rssMb,
  };
}

/**
 * Orchestrate: fake PRIM, server, levels, report.
 * @returns {Promise<void>} Resolves when the report is written.
 */
async function main() {
  /** @type {string} */
  const script = new URL(import.meta.url).pathname;
  /** @type {string} */
  const out = process.argv[2] || 'loadtest.json';
  /** @type {number} */
  const megabytes = Number(process.argv[3] || 25);
  /** @type {number[]} */
  const rates = (process.argv[4] || '100,1000,5000').split(',').map(Number);
  /** @type {number} */
  const seconds = Number(process.argv[5] || 15);
  /** @type {number} */
  const pollSeconds = Number(process.argv[6] || 30);
  /** @type {string} */
  const work = mkdtempSync(join(tmpdir(), 'veggie-load-'));
  /** @type {number} */
  const primPort = 19797;
  /** @type {number} */
  const port = 18787;
  /** @type {import('node:child_process').ChildProcess} */
  const prim = spawn(process.execPath, [new URL('../test/fake-prim.js', import.meta.url).pathname, String(primPort), String(megabytes)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => prim.stdout?.once('data', resolve));
  /** @type {import('node:child_process').ChildProcess} */
  const server = spawn(process.execPath, [new URL('../src/server.js', import.meta.url).pathname], {
    stdio: ['ignore', 'inherit', 'ignore'],
    env: {
      ...process.env, PORT: String(port), HASH_SECRET: 'load-test-only', DB_PATH: join(work, 'load.sqlite'), TRUST_PROXY: '1',
      DEPARTURES_PER_MINUTE: '1000000', PRIM_MODE: 'global', PRIM_API_KEY: KEY,
      PRIM_GLOBAL_URL: `http://127.0.0.1:${primPort}/marketplace/estimated-timetable?LineRef=ALL`, POLL_GLOBAL_SECONDS: String(pollSeconds),
      NIGHT_START: '', PRIM_QUOTA_GLOBAL: '0',
    },
  });
  /** @type {any} */
  let health = null;
  for (/** @type {number} */ let attempt = 0; attempt < 600; attempt += 1) {
    await sleep(200);
    health = await getJson(`http://127.0.0.1:${port}/healthz`);
    if (health && health.realtime && health.realtime.lastGlobal && health.realtime.lastGlobal.ok) break;
  }
  /** @type {{ticks: number, rssMb: number}} */
  const idle = procStats(/** @type {number} */ (server.pid));
  /** @type {LevelResult[]} */
  const levels = [];
  for (const rate of rates) {
    levels.push(await level(port, /** @type {number} */ (server.pid), rate, seconds, false, script));
    console.log(JSON.stringify(levels[levels.length - 1]));
  }
  levels.push(await level(port, /** @type {number} */ (server.pid), rates[Math.min(1, rates.length - 1)], seconds, true, script));
  console.log(JSON.stringify(levels[levels.length - 1]));
  /** @type {any} */
  const after = await getJson(`http://127.0.0.1:${port}/healthz`);
  writeFileSync(out, JSON.stringify({ megabytes, pollSeconds, seconds, clients: CLIENTS, cpus: (await import('node:os')).cpus().length, idleRssMb: idle.rssMb, firstPoll: health && health.realtime.lastGlobal, lastPoll: after && after.realtime.lastGlobal, snapshot: after && after.realtime.snapshot, pollsDuringTest: after && after.realtime.callsToday, levels }, null, 1));
  server.kill('SIGTERM');
  prim.kill();
  await sleep(300);
  rmSync(work, { recursive: true, force: true });
}

if (process.argv[2] === 'client') {
  client(Number(process.argv[3]), Number(process.argv[4]), Number(process.argv[5]), process.argv[6] === '1').then((result) => {
    /** @type {NodeJS.Process & {send: (message: unknown) => void}} */
    const parent = /** @type {NodeJS.Process & {send: (message: unknown) => void}} */ (process);
    parent.send(result);
  });
} else {
  main();
}
