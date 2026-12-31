/**
 * Checks of the planner's privacy rules: a home is kept only as a stop of the timetable, the minutes on foot from it
 * and a short name of the user's choosing (never an address or the user's own position), at most two, on this device
 * only; 清除本机数据 removes them; the Android app keeps them out of cloud backups; the planner's code sends nothing
 * anywhere (no fetch other than the app's own data files, no beacon, no LLM or API key) and prints no home to the
 * console; and the plans hold the home's stop only where the user sees it. Run from the project folder:
 * node dev/test-privacy.mjs
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { HOMES_KEY, cleanHomes, readHomes, writeHomes, addHome, removeHome, clearHomes } from '../js/planner/homes.js';

/** @type {string} */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** @type {number} */
let passed = 0;
/** @type {number} */
let failed = 0;

/**
 * Compare a value with the expected one and count the result.
 * @param {string} name What is checked.
 * @param {unknown} got The value.
 * @param {unknown} want The expected value.
 * @returns {void}
 */
function check(name, got, want) {
  /** @type {boolean} */
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) passed += 1;
  else {
    failed += 1;
    console.log(`  FAILED ${name}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
  }
}

/**
 * Make a storage in memory.
 * @returns {{getItem: (key: string) => string | null, setItem: (key: string, value: string) => void, removeItem: (key: string) => void, data: Map<string, string>}} The storage.
 */
function memoryStore() {
  /** @type {Map<string, string>} */
  const data = new Map();
  return { data, getItem: (key) => (data.has(key) ? /** @type {string} */ (data.get(key)) : null), setItem: (key, value) => { data.set(key, String(value)); }, removeItem: (key) => { data.delete(key); } };
}

// ---- what a home is ----
/** @type {any[]} */
const messy = [{ id: 'x', label: 'Maison\u0007 de Léa, 12 rue des Lilas', address: '12 rue des Lilas', here: { lon: 2.4, lat: 48.8 }, stop: { name: 'Verdun - Hoche', lon: 2.402871234, lat: 48.762, id: 'IDFM:1234' }, walk: 11.4, phone: '0600000000' }];
/** @type {any[]} */
const clean = cleanHomes(messy);
check('a home keeps only its id, name, stop (name and place) and walk', clean.map((home) => Object.keys(home).sort()), [['id', 'label', 'stop', 'walk']]);
check('the stop keeps only its name and place, rounded to 1 m', clean[0].stop, { name: 'Verdun - Hoche', lon: 2.40287, lat: 48.762 });
check('the name is cut to 24 characters, without control characters', [clean[0].label.length <= 24, /[\u0000-\u001f]/.test(clean[0].label)], [true, false]);
check('the walk is whole minutes from 0 to 30', [clean[0].walk, cleanHomes([{ ...messy[0], walk: 95 }])[0].walk, cleanHomes([{ ...messy[0], walk: -3 }])[0].walk], [11, 30, 0]);
check('a stop outside Île-de-France or without a name is refused', [cleanHomes([{ stop: { name: 'Lyon Part-Dieu', lon: 4.86, lat: 45.76 }, walk: 5 }]).length, cleanHomes([{ stop: { name: '', lon: 2.4, lat: 48.8 }, walk: 5 }]).length], [0, 0]);
check('at most two homes', cleanHomes([messy[0], messy[0], messy[0]]).length, 2);
check('adding a third does nothing; removing one renumbers the other', [addHome(cleanHomes([messy[0], messy[0]]), messy[0]).length, removeHome(cleanHomes([messy[0], { ...messy[0], label: 'B' }]), 'P1').map((home) => [home.id, home.label])], [2, [['P1', 'B']]]);

// ---- what is saved ----
/** @type {ReturnType<typeof memoryStore>} */
const store = memoryStore();
writeHomes(clean, store);
/** @type {any} */
const saved = JSON.parse(/** @type {string} */ (store.getItem(HOMES_KEY)));
check('the device holds the version and the homes, each its name, stop and walk only', [Object.keys(saved).sort(), saved.homes.map((home) => Object.keys(home).sort())], [['homes', 'version'], [['label', 'stop', 'walk']]]);
check('nothing of the address, the position or the phone reaches the device', /rue|0600000000|IDFM|"here"/.test(JSON.stringify(saved).replace(/"label":"[^"]*"/, '')), false);
check('what is read back is what was saved', readHomes(store), clean);
check('a damaged entry reads as no home', [readHomes({ getItem: () => '{oops', setItem: () => {}, removeItem: () => {} }), readHomes(null)], [[], []]);
clearHomes(store);
check('清除本机数据 removes the homes', store.getItem(HOMES_KEY), null);
writeHomes(clean, store);
check('and nothing is saved again until the page loads again', store.getItem(HOMES_KEY), null);
check('the app files the planner loads are its own, under data/', (await import('../js/planner/context.js')).GREEN_FILES.concat([(await import('../js/planner/context.js')).FEED_FILE, (await import('../js/planner/context.js')).COMMUNES_FILE]).every((file) => file.startsWith('data/')), true);
check('the store clears the homes with the rest of the saved state', /clearHomes\(\)/.test(readFileSync(path.join(ROOT, 'js/store.js'), 'utf8')), true);

// ---- Android ----
/** @type {string} */
const manifest = readFileSync(path.join(ROOT, '..', 'apps/mobile/android/app/src/main/AndroidManifest.xml'), 'utf8');
check('the Android app keeps its storage out of cloud backups', /android:allowBackup="false"/.test(manifest), true);

// ---- the planner's code sends nothing ----
/** @type {string[]} */
const files = [
  ...readdirSync(path.join(ROOT, 'js/planner')).filter((name) => name.endsWith('.js')).map((name) => `js/planner/${name}`),
  'js/ui/plan-entry.js', 'js/ui/plan-sheet.js', 'js/ui/plan-card.js', 'js/map-plans.js',
];
for (const file of files) {
  /** @type {string} */
  const code = readFileSync(path.join(ROOT, file), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  /** @type {string[]} */
  const found = [];
  /* the one fetch allowed: the loader of the app's own files (data/...), sending nothing */
  /** @type {string} */
  const rest = code.replace('return fetch(path).then((response) => (response.ok ? response.json() : null))', '');
  if (/\bfetch\s*\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|navigator\.share/.test(rest)) found.push('network');
  if (/https?:\/\//.test(code)) found.push('url');
  if (/api[_-]?key|openai|anthropic|bearer|authorization|gemini|mistral/i.test(code)) found.push('llm');
  if (/console\.(log|info|debug|warn)\([^)]*home/i.test(code)) found.push('console');
  check(`${file}: no network, no LLM, no API key, no home printed`, found, []);
}

// ---- the plans ----
/** @type {typeof import('./planner-env.mjs')} */
const env = await import('./planner-env.mjs');
/** @type {any} */
const intent = (await import('../js/planner/intent-rules.js')).parseIntent('今晚吃饭，吃完回家', { clock: 20 * 60, year: 2026 });
/** @type {any} */
const home = env.homeAt('P1', 'Verdun - Hoche', 11);
/** @type {any} */
const result = await (await import('../js/planner/planner.js')).makePlans(intent, env.inputAt({ at: '2026-12-30T20:00:00+01:00', here: { lon: 2.3615, lat: 48.8625 }, homes: [{ ...home, label: 'Chez Léa' }], profile: { base: 'ovo-lacto', avoid: [] } }));
/** @type {string} */
const facts = JSON.stringify(result.plans.map((plan) => plan.facts));
check('the plans name a home by its id only, never its name', [result.plans.length > 0, facts.includes('Chez Léa'), facts.includes('"P1"') || !facts.includes('home.whose')], [true, false, true]);
check('the user’s own position is not copied into the plans’ facts', facts.includes('2.3615') || facts.includes('48.8625'), false);

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
