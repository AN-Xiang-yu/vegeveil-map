/**
 * Web Worker that plans public-transport journeys off the main thread, with the same code as js/transit.js.
 *
 * Start it as a module worker: `new Worker(new URL('./transit-worker.js', import.meta.url), {type: 'module'})`.
 * Messages in: `{id, type: 'load', date}` loads the rail timetable of the date and the street network (each once),
 * then starts loading the buses; `{id, type: 'buses', date}` waits for the buses; `{id, type: 'plan', from, to, depart,
 * date}` plans a journey (depart in minutes after midnight of date, the Paris date YYYY-MM-DD; the page sends it,
 * since its clock is the one that counts) with what has loaded so far (plan.buses says whether the buses were in;
 * plan.serviceDay which timetable). A date of another kind (a Saturday after a weekday) loads that day's files.
 * Messages out: `{id, ok}` for 'load' and 'buses', `{id, plan}` for 'plan' (plan as planTrip() returns it), `{id, error}`
 * on failure.
 */
import { loadBuses, loadTransit, parisMoment, planTrip } from './transit.js';
import { loadWalkNet } from './walk-route.js';

/**
 * Read a JSON file of the app, relative to the app's folder (one level above js/).
 * @param {string} path For example "data/transit/network.json".
 * @returns {Promise<unknown>} The parsed file.
 */
function load(path) {
  return fetch(new URL(`../${path}`, import.meta.url)).then((response) => {
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return response.json();
  });
}

/**
 * Answer one message from the page.
 * @param {MessageEvent} event The message: {id, type, from?, to?, depart?, date?}.
 * @returns {Promise<void>} Resolves once the answer is posted.
 */
async function answer(event) {
  /** @type {{id?: number, type?: string, from?: {lon: number, lat: number, name?: string}, to?: {lon: number, lat: number, name?: string}, depart?: number, date?: string}} */
  const message = event.data || {};
  /** @type {string} */
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(message.date || '')) ? String(message.date) : parisMoment(new Date()).date;
  try {
    if (message.type === 'load') {
      /** @type {[boolean, boolean]} */
      const [transit] = await Promise.all([loadTransit(load, date), loadWalkNet(load)]);
      self.postMessage({ id: message.id, ok: transit });
      if (transit) loadBuses(load, date);
      return;
    }
    if (message.type === 'buses') {
      self.postMessage({ id: message.id, ok: await loadBuses(load, date) });
      return;
    }
    if (message.type === 'plan' && message.from && message.to) {
      /** @type {boolean} */
      const ready = await loadTransit(load, date);
      if (ready) loadBuses(load, date);
      self.postMessage({ id: message.id, plan: ready ? planTrip(message.from, message.to, Number(message.depart) || 0) : null });
      return;
    }
    self.postMessage({ id: message.id, error: 'unknown message' });
  } catch (error) {
    self.postMessage({ id: message.id, error: String(error) });
  }
}

self.addEventListener('message', (event) => {
  answer(event);
});
