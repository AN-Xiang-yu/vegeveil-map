/**
 * The page's way to plan public-transport journeys: in the worker of js/transit-worker.js when the browser can start a
 * module worker, else on the page itself with js/transit.js. The rail timetable of the departure's date (a weekday:
 * data/transit/network.json, about 0.6 MB, 80 kB gzipped; a Saturday network-sat.json, a Sunday or public holiday
 * network-sun.json, with small late or early files of the neighbouring days when they are of another kind) loads on
 * the first call only, so the venue page costs nothing until its 公共交通 tab is opened; the buses of that day
 * (data/transit/bus.json, about 4.4 MB, 0.4 MB gzipped, or bus-sat.json, bus-sun.json) load right after it, and
 * whenBuses() says when they are in. The date is the Paris date of the page's clock, sent to the worker with every call.
 */
import { loadBuses, loadTransit, parisMoment, planTrip } from './transit.js';
import { loadWalkNet } from './walk-route.js';
import { plannerAnswer } from './planner/routing.js';

/**
 * @typedef {import('./transit.js').TripPlan} TripPlan
 * @typedef {{lon: number, lat: number, name?: string}} Place
 * @typedef {{id?: number, ok?: boolean, plan?: TripPlan | null, result?: unknown, error?: string}} Answer
 */

/** Give up on the worker after this long without an answer and plan on the page instead (milliseconds). @type {number} */
const WORKER_WAIT = 20000;
/** Wait this long for the buses before planning by rail alone for good (milliseconds). @type {number} */
const BUS_WAIT = 90000;

/** The worker, once started; null when it could not start or failed. @type {Worker | null} */
let worker = null;
/** True once the worker failed: every later call plans on the page. @type {boolean} */
let workerFailed = false;
/** The last message id. @type {number} */
let lastId = 0;
/** The calls waiting for the worker, by message id. @type {Map<number, {resolve: (answer: Answer) => void, reject: (error: Error) => void, timer: number}>} */
const waiting = new Map();
/** The worker's load of the timetable, by date, once asked. @type {Map<string, Promise<boolean>>} */
const workerLoads = new Map();
/** The waits for the buses, by date, once asked. @type {Map<string, Promise<boolean>>} */
const busWaits = new Map();

/**
 * Read a JSON file of the app on the page.
 * @param {string} path Relative to the page, for example "data/transit/network.json".
 * @returns {Promise<unknown>} The parsed file.
 */
function loadJson(path) {
  return fetch(path).then((response) => {
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return response.json();
  });
}

/**
 * Drop the worker and fail every call still waiting for it, so they plan on the page.
 * @param {string} why What went wrong.
 * @returns {void}
 */
function dropWorker(why) {
  workerFailed = true;
  if (worker) worker.terminate();
  worker = null;
  workerLoads.clear();
  for (const call of waiting.values()) {
    window.clearTimeout(call.timer);
    call.reject(new Error(why));
  }
  waiting.clear();
}

/**
 * Start the worker once.
 * @returns {Worker | null} The worker, or null when this browser cannot run it.
 */
function startWorker() {
  if (worker || workerFailed) return worker;
  if (typeof Worker !== 'function') {
    workerFailed = true;
    return null;
  }
  try {
    worker = new Worker(new URL('./transit-worker.js', import.meta.url), { type: 'module' });
  } catch (error) {
    workerFailed = true;
    return null;
  }
  worker.addEventListener('message', (event) => {
    /** @type {Answer} */
    const answer = event.data || {};
    /** @type {{resolve: (answer: Answer) => void, reject: (error: Error) => void, timer: number} | undefined} */
    const call = waiting.get(Number(answer.id));
    if (!call) return;
    waiting.delete(Number(answer.id));
    window.clearTimeout(call.timer);
    if (answer.error) call.reject(new Error(answer.error));
    else call.resolve(answer);
  });
  worker.addEventListener('error', () => dropWorker('worker error'));
  return worker;
}

/**
 * Send one message to the worker and wait for its answer.
 * @param {Record<string, unknown>} message The message without its id.
 * @param {number} [wait] How long to wait (milliseconds, default WORKER_WAIT).
 * @param {boolean} [dropOnTimeout] False to only fail this call when it takes too long, keeping the worker (default true).
 * @returns {Promise<Answer>} The answer; rejected when the worker fails or takes longer than the wait.
 */
function ask(message, wait = WORKER_WAIT, dropOnTimeout = true) {
  /** @type {Worker | null} */
  const live = startWorker();
  if (!live) return Promise.reject(new Error('no worker'));
  lastId += 1;
  /** @type {number} */
  const id = lastId;
  return new Promise((resolve, reject) => {
    /** @type {number} */
    const timer = window.setTimeout(() => {
      if (dropOnTimeout) {
        dropWorker('worker timeout');
        return;
      }
      waiting.delete(id);
      reject(new Error('timeout'));
    }, wait);
    waiting.set(id, { resolve, reject, timer });
    live.postMessage({ ...message, id });
  });
}

/**
 * Give today's date in Paris, for calls that do not say.
 * @returns {string} YYYY-MM-DD.
 */
function today() {
  return parisMoment(new Date()).date;
}

/**
 * Plan on the page itself, loading the timetable of the date first.
 * @param {Place} from The start.
 * @param {Place} to The end.
 * @param {number} depart Departure, minutes after midnight.
 * @param {string} date The Paris date of the departure, YYYY-MM-DD.
 * @returns {Promise<TripPlan | null>} The plan, or null when there is none.
 * @throws {Error} When the timetable cannot be loaded.
 */
async function planHere(from, to, depart, date) {
  /** @type {boolean} */
  const ready = await loadTransit(loadJson, date);
  if (!ready) throw new Error('timetable not loaded');
  /* the buses follow on the page too; this plan is by rail alone until they are in */
  loadBuses(loadJson, date);
  return planTrip(from, to, depart);
}

/**
 * Wait until the buses of a date are part of the timetable (asking for them once): in the worker when it runs, else on
 * the page.
 * @param {string} [date] The Paris date of the departure, YYYY-MM-DD (default: today in Paris).
 * @returns {Promise<boolean>} True once journeys can use buses; false when the bus timetable could not be loaded, or
 *   took longer than BUS_WAIT, or the rail timetable is not there (journeys stay by rail alone).
 */
export function whenBuses(date = today()) {
  if (!busWaits.has(date)) {
    busWaits.set(date, (async () => {
      /** @type {Promise<boolean> | undefined} */
      const load = workerLoads.get(date);
      if (!workerFailed && load) {
        try {
          await load;
          /** @type {Answer} */
          const answer = await ask({ type: 'buses', date }, BUS_WAIT, false);
          if (!workerFailed) return Boolean(answer.ok);
        } catch (error) {
          if (!workerFailed) return false;
        }
      }
      return loadBuses(loadJson, date);
    })());
  }
  return /** @type {Promise<boolean>} */ (busWaits.get(date));
}

/**
 * Plan a journey by metro, RER, tram, train or bus: in the worker when possible, else on the page. The timetable is
 * that of the date (weekday, Saturday, or Sunday and public holidays), with the late trips of the day before.
 * @param {Place} from The start.
 * @param {Place} to The end.
 * @param {number} depart Departure, minutes after midnight (Paris time).
 * @param {string} [date] The Paris date of the departure, YYYY-MM-DD (default: today in Paris).
 * @returns {Promise<TripPlan | null>} The plan as planTrip() gives it (plan.buses false while the buses are not in;
 *   plan.serviceDay the timetable used); null when there is no journey.
 * @throws {Error} When the timetable cannot be loaded at all.
 */
export async function planJourney(from, to, depart, date = today()) {
  if (!workerFailed) {
    try {
      if (!workerLoads.has(date)) {
        workerLoads.set(date, ask({ type: 'load', date }).then((answer) => {
          if (!answer.ok) throw new Error('timetable not loaded');
          return true;
        }));
      }
      await workerLoads.get(date);
      /** @type {Answer} */
      const answer = await ask({ type: 'plan', from, to, depart, date });
      return answer.plan || null;
    } catch (error) {
      dropWorker(String(error));
    }
  }
  return planHere(from, to, depart, date);
}

/** The planner waits this long for one answer of the worker (milliseconds); the first one loads the buses too. @type {number} */
const PLANNER_WAIT = 60000;

/**
 * Ask the routing work of the planner (js/planner/routing.js): in the worker when possible, else on the page.
 * Messages: 'batch' and 'detail' (see js/transit-worker.js), 'stations' (the rail stations for choosing a home stop),
 * 'nearest' (the stop nearest to a place).
 * @param {Record<string, unknown>} message The message without its id; type is one of the four above.
 * @param {string} [date] The Paris date the journeys are for, YYYY-MM-DD (default: today in Paris).
 * @returns {Promise<any>} The result.
 * @throws {Error} When the timetable cannot be loaded at all.
 */
export async function askPlanner(message, date = today()) {
  if (!workerFailed) {
    try {
      if (!workerLoads.has(date)) {
        workerLoads.set(date, ask({ type: 'load', date }).then((answer) => {
          if (!answer.ok) throw new Error('timetable not loaded');
          return true;
        }));
      }
      await workerLoads.get(date);
      /** @type {Answer} */
      const answer = await ask({ ...message, date }, PLANNER_WAIT);
      return answer.result;
    } catch (error) {
      dropWorker(String(error));
    }
  }
  /** @type {boolean} */
  const ready = await loadTransit(loadJson, date);
  if (!ready) throw new Error('timetable not loaded');
  await loadWalkNet(loadJson);
  /** @type {boolean} */
  const buses = message.type === 'stations' ? false : await loadBuses(loadJson, date);
  return plannerAnswer(message, date, buses);
}
