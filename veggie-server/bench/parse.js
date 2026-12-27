/**
 * Measure one whole-network poll: download (gzip), parse and index time, the worker's peak memory, the time the main
 * thread spends taking the result, the main thread's event-loop delay during the poll, and the snapshot's size, for
 * the worker thread and, for comparison, for parsing in the main thread. The fake PRIM runs in its own process.
 *
 * Usage: node veggie-server/bench/parse.js <out.json> [megabytes,megabytes,...]
 */

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { createPoller } from '../src/poller.js';
import { createSnapshot } from '../src/snapshot.js';

/**
 * @typedef {{megabytes: number, worker: boolean, status: number, bytes: number, stops: number, visits: number,
 *   totalMs: number, fetchMs: number, parseMs: number, indexMs: number, mainThreadMs: number, workerPeakRssMb: number,
 *   loopDelayMaxMs: number, loopDelayP99Ms: number, mainHeapGrowthMb: number, mainRssMb: number,
 *   snapshotTextMb: number}} Measure
 */

/**
 * Poll once against a fake PRIM and measure.
 * @param {number} megabytes The size of the answer.
 * @param {boolean} worker Whether to parse in a worker thread.
 * @param {number} port The fake PRIM's port.
 * @returns {Promise<Measure>} The figures.
 */
async function measure(megabytes, worker, port) {
  /** @type {import('../src/snapshot.js').Snapshot} */
  const snapshot = createSnapshot();
  /** @type {import('../src/poller.js').Poller} */
  const poller = createPoller({
    mode: 'global', apiKey: 'fake-key-for-tests', globalUrl: `http://127.0.0.1:${port}/marketplace/estimated-timetable?LineRef=ALL`, stopUrl: '',
    timeoutMs: 5000, globalTimeoutMs: 120000, globalSeconds: 90, stopSeconds: 60, hotWindowMinutes: 15, hotMaxStops: 300, maxPerSecond: 5,
    night: null, timeZone: 'Europe/Paris', worker, areasFile: '', quotaGlobal: 0, quotaStop: 0, snapshot,
  });
  global.gc?.();
  /** @type {number} */
  const heapBefore = process.memoryUsage().heapUsed;
  /** @type {import('node:perf_hooks').IntervalHistogram} */
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  /** @type {number} */
  const started = performance.now();
  /** @type {import('../src/poller.js').GlobalOutcome} */
  const outcome = await poller.pollGlobal();
  /** @type {number} */
  const totalMs = performance.now() - started;
  /* the delay of a blocked loop is recorded by the first timer after it: let one run before reading */
  await new Promise((resolve) => setTimeout(resolve, 50));
  delay.disable();
  global.gc?.();
  /** @type {Record<string, any>} */
  const last = /** @type {Record<string, any>} */ (poller.stats(Date.now()).lastGlobal);
  return {
    megabytes, worker, status: outcome.status, bytes: outcome.bytes, stops: snapshot.size().global, visits: outcome.visits,
    totalMs: Math.round(totalMs), fetchMs: last.fetchMs, parseMs: last.parseMs, indexMs: last.indexMs, mainThreadMs: last.mainThreadMs,
    workerPeakRssMb: Math.round(outcome.peakRss / 1e6), loopDelayMaxMs: Math.round(delay.max / 1e6), loopDelayP99Ms: Math.round(delay.percentile(99) / 1e6),
    mainHeapGrowthMb: Math.round((process.memoryUsage().heapUsed - heapBefore) / 1e6), mainRssMb: Math.round(process.memoryUsage().rss / 1e6),
    snapshotTextMb: Math.round(snapshot.bytes() / 1e5) / 10,
  };
}

/**
 * Start the fake PRIM in its own process.
 * @param {number} port The port.
 * @param {number} megabytes The size of its whole-network answer.
 * @returns {Promise<import('node:child_process').ChildProcess>} The process once it listens.
 */
async function fakePrim(port, megabytes) {
  /** @type {import('node:child_process').ChildProcess} */
  const child = spawn(process.execPath, [new URL('../test/fake-prim.js', import.meta.url).pathname, String(port), String(megabytes)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => child.stdout?.once('data', resolve));
  return child;
}

/**
 * Run the measures and write them.
 * @returns {Promise<void>} Resolves when written.
 */
async function main() {
  /** @type {number[]} */
  const sizes = (process.argv[3] || '25,190').split(',').map(Number);
  /** @type {Measure[]} */
  const results = [];
  for (const megabytes of sizes) {
    /** @type {number} */
    const port = 19900 + results.length;
    /** @type {import('node:child_process').ChildProcess} */
    const prim = await fakePrim(port, megabytes);
    for (const worker of [true, true, false]) {
      /** @type {Measure} */
      const result = await measure(megabytes, worker, port);
      results.push(result);
      console.log(JSON.stringify(result));
    }
    prim.kill();
  }
  writeFileSync(process.argv[2] || 'parse.json', JSON.stringify(results, null, 1));
}

main();
