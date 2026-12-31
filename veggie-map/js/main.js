/**
 * Entry point: load the data, start the shell, then start every feature module that exists.
 * The store and the shell are loaded here as well instead of being imported up front, so that even when one of them
 * is missing or broken the page finishes starting, says so in the list, and sets the ready flag.
 */

/**
 * Feature modules, started in this order. Each exports init(), which registers its screens and overlays.
 * They are fetched all at once; a module that is missing or fails is skipped so the rest of the app still runs.
 * @type {string[]}
 */
const MODULES = [
  './ui/places.js',
  './map.js',
  './ui/filters.js',
  './ui/list.js',
  './ui/venue.js',
  './ui/trust.js',
  './ui/reports.js',
  './ui/owner.js',
  './ui/profile.js',
  './ui/me.js',
  './map-plans.js',
  './ui/plan-entry.js',
  './ui/plan-sheet.js',
];

/**
 * @typedef {{state?: Record<string, unknown>, overlays?: Array<{name: string, params: Record<string, any>, fields: Array<string | boolean>}>}} HotData
 * @typedef {{snapshot: (take: () => HotData) => void, ready?: (start: (data: HotData) => void) => void, data?: HotData}} HotHook
 * @typedef {{path: string, module?: {init?: () => (void | Promise<void>)}, error?: unknown}} Loaded
 * @typedef {typeof import('./store.js')} StoreModule
 * @typedef {typeof import('./shell.js')} ShellModule
 */

/**
 * What this copy of the page has started so far: the store and shell modules once loaded, what the previous copy
 * handed over, and whether the state is ready (data loaded and the hand-over applied).
 * @type {{store: StoreModule | null, shell: ShellModule | null, carried: HotData, ready: boolean}}
 */
const app = { store: null, shell: null, carried: {}, ready: false };

/**
 * Run one start-up step; a failure is logged and the start-up goes on.
 * @param {string} what Short name of the step, for the log.
 * @param {() => (void | Promise<void>)} step The step.
 * @returns {Promise<void>} Resolves when the step finished or failed.
 */
async function attempt(what, step) {
  try {
    await step();
  } catch (error) {
    console.warn(`[veggie-map] ${what} failed:`, error);
  }
}

/**
 * Load one of the shared modules; a failure is logged and gives null.
 * @param {string} what Short name of the module, for the log.
 * @param {() => Promise<any>} load Imports the module.
 * @returns {Promise<any>} The module, or null when it could not be loaded.
 */
async function loadShared(what, load) {
  try {
    return await load();
  } catch (error) {
    console.warn(`[veggie-map] loading ${what} failed:`, error);
    return null;
  }
}

/**
 * Name the look the previous copy of the page wore, from what it handed over.
 * @param {HotData} carried The hand-over.
 * @returns {string} A look id, or an empty string.
 */
function carriedLook(carried) {
  /** @type {unknown} */
  const look = carried.state ? carried.state.look : '';
  return typeof look === 'string' ? look : '';
}

/**
 * Say in the list that the page could not start, when the shell (or the store it needs) did not load. The words come
 * from js/i18n.js, loaded here too so that a broken module elsewhere cannot keep the note from showing; if even that
 * fails, the note is in English.
 * @returns {Promise<void>} Resolves once the note is shown.
 */
async function noteNoShell() {
  /** @type {string} */
  const words = await import('./i18n.js').then((i18n) => i18n.t('boot.failed'), () => 'The page did not load. Reload it to try again.');
  /** @type {HTMLElement | null} */
  const list = document.getElementById('view-list');
  if (!list) return;
  /** @type {HTMLParagraphElement} */
  const note = document.createElement('p');
  note.className = 'boot-note';
  note.textContent = words;
  list.replaceChildren(note);
}

/**
 * Describe what the next copy of the page should start from when the host reloads it for a new version:
 * the state and the open dialogs, nothing after the device was cleared, and what this copy was given while it is
 * still starting (so a quick second reload loses nothing).
 * @returns {HotData} The hand-over.
 */
function handOver() {
  if (!app.ready || !app.store) return app.carried;
  if (!app.store.isSaving()) return {};
  return { state: app.store.snapshot(), overlays: app.shell ? app.shell.overlaySnapshot() : [] };
}

/**
 * Start the app.
 * @param {HotData} [carried] What the previous copy of the page handed over when the host reloaded it for a new version.
 * @returns {Promise<void>} Resolves when every module had its turn.
 */
async function boot(carried = {}) {
  app.carried = carried;
  try {
    /** @type {[StoreModule | null, ShellModule | null]} */
    const [store, shell] = await Promise.all([loadShared('the store', () => import('./store.js')), loadShared('the shell', () => import('./shell.js'))]);
    app.store = store;
    app.shell = shell;
    if (store && shell) await attempt('wearing the saved look', () => shell.applySavedLook(carriedLook(carried) || store.savedLook()));
    if (store) await attempt('loading the data', () => store.loadData());
    if (store) await attempt('restoring the hand-over', () => store.applySnapshot(carried.state));
    app.ready = true;
    if (!shell) {
      await noteNoShell();
      return;
    }
    await attempt('starting the shell', () => shell.initShell());
    /** @type {Array<Promise<Loaded>>} */
    const loading = MODULES.map((path) => import(path).then((module) => ({ path, module }), (error) => ({ path, error })));
    for (const pending of loading) {
      /** @type {Loaded} */
      const loaded = await pending;
      if (loaded.error) {
        console.warn(`[veggie-map] skipped ${loaded.path}:`, loaded.error);
        continue;
      }
      await attempt(`starting ${loaded.path}`, () => (loaded.module && loaded.module.init ? loaded.module.init() : undefined));
    }
    await attempt('reopening dialogs', () => shell.restoreOverlays(carried.overlays));
  } finally {
    app.ready = true;
    document.documentElement.dataset.ready = 'true';
    if (app.shell) await attempt('finishing the start', () => /** @type {ShellModule} */ (app.shell).finishBoot());
  }
}

/**
 * The page host's tools, read through a typed view of window because the host adds them; undefined elsewhere.
 * @type {{hot?: HotHook} | undefined}
 */
const host = /** @type {{claude?: {hot?: HotHook}}} */ (/** @type {unknown} */ (window)).claude;
/**
 * The host's reload hand-over, when the page runs inside it; undefined elsewhere.
 * @type {HotHook | undefined}
 */
const hot = host && host.hot;
if (hot && hot.snapshot) hot.snapshot(handOver);
if (hot && hot.ready) hot.ready((data) => boot(data || {}));
else boot((hot && hot.data) || {});
