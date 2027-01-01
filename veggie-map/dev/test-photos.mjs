/**
 * Checks of the venue photos in the app (js/photos.js, js/ui/photos.js) and of data/photos.json:
 * - the street photos file: every entry names a venue of data/osm-venues.json, comes from Panoramax over https, has an
 *   open licence as the API writes it, a date, producers and a distance within 25 m (the heading rule is the tool's,
 *   tools/photos/panoramax.py); only metadata, no image is kept in the project;
 * - the captions never call a street photo a photo of food, always credit date, producers, licence and Panoramax, and
 *   a shared dish photo carries 网友拍摄, its date and CC BY-SA 4.0; a photo kept on this device says so;
 * - the helpers: the credit without repeated producers, the licence names, the crop of a 360-degree picture, the
 *   check that a JPEG has no EXIF/XMP left, the resize, the reading of the server's list;
 * - without a server (the static build) no request is made and nothing pretends to be shared; with one, an upload
 *   carries the consent, the device's random id and nothing else about the person.
 * Run from the project folder: node dev/test-photos.mjs
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** @type {string} */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** @type {number} */
let passed = 0;
/** @type {number} */
let failed = 0;
/** @type {Map<string, string>} */
const storage = new Map();
/** @type {{api: string}} */
const page = { api: '' };
/** @type {Array<{url: string, init?: RequestInit}>} */
const asked = [];
/** @type {(url: string, init?: RequestInit) => Promise<Response>} */
let server = async () => answer(404, {});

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
 * Make a JSON response.
 * @param {number} status The status.
 * @param {unknown} body The body.
 * @returns {Response} The response.
 */
function answer(status, body) {
  return /** @type {Response} */ (/** @type {unknown} */ ({ ok: status >= 200 && status < 300, status, json: async () => body }));
}

/**
 * Answer a fetch like the site: the app's files from the disk, the server's addresses from `server`.
 * @param {string} url A path of the app, or an address of the server.
 * @param {RequestInit} [init] The request.
 * @returns {Promise<Response>} The response.
 */
async function fakeFetch(url, init) {
  asked.push({ url: String(url), init });
  if (String(url).startsWith('http')) return server(String(url), init);
  try {
    return answer(200, JSON.parse(readFileSync(path.join(ROOT, String(url)), 'utf8')));
  } catch (error) {
    return answer(404, null);
  }
}

globalThis.window = /** @type {any} */ ({ location: { search: '?lang=zh', href: 'http://localhost/?lang=zh' } });
globalThis.document = /** @type {any} */ ({
  /**
   * Find the meta tag of the server, as the page would give it.
   * @param {string} selector The selector.
   * @returns {{getAttribute: (name: string) => string} | null} The tag.
   */
  querySelector(selector) {
    return selector === 'meta[name="veggie-api"]' ? { getAttribute: () => page.api } : null;
  },
});
globalThis.localStorage = /** @type {any} */ ({
  /**
   * Read a value.
   * @param {string} key The key.
   * @returns {string | null} The value.
   */
  getItem: (key) => (storage.has(key) ? /** @type {string} */ (storage.get(key)) : null),
  /**
   * Keep a value.
   * @param {string} key The key.
   * @param {string} value The value.
   * @returns {void}
   */
  setItem: (key, value) => { storage.set(key, value); },
  /**
   * Remove a value.
   * @param {string} key The key.
   * @returns {void}
   */
  removeItem: (key) => { storage.delete(key); },
});
globalThis.fetch = /** @type {any} */ (fakeFetch);

/** @type {typeof import('../js/photos.js')} */
const photos = await import('../js/photos.js');
/** @type {typeof import('../js/i18n.js')} */
const i18n = await import('../js/i18n.js');

/* ---------- data/photos.json ---------- */
/** @type {{meta: Record<string, any>, venues: Record<string, any>}} */
const file = JSON.parse(readFileSync(path.join(ROOT, 'data/photos.json'), 'utf8'));
/** @type {Array<Record<string, any>>} */
const venues = JSON.parse(readFileSync(path.join(ROOT, 'data/osm-venues.json'), 'utf8')).venues;
/** @type {Map<string, Record<string, any>>} */
const byId = new Map(venues.map((venue) => [venue.id, venue]));
/** @type {Array<[string, Record<string, any>]>} */
const entries = Object.entries(file.venues);
check('photos.json has entries', entries.length > 100, true);
check('every entry names a venue of osm-venues.json', entries.filter(([id]) => !byId.has(id)).map(([id]) => id), []);
check('every entry passes the app\'s own check (Panoramax https hosts, open licence, date, item)', entries.filter(([, entry]) => !photos.cleanStreetPhoto(entry)).map(([id]) => id), []);
check('licences are only the open ones, as the API writes them', [...new Set(entries.map(([, entry]) => entry.licence))].filter((code) => !['CC-BY-SA-4.0', 'CC-BY-4.0', 'etalab-2.0', 'LO-2.0', 'CC0-1.0', 'CC0'].includes(code)), []);
check('every entry credits at least one producer', entries.filter(([, entry]) => !Array.isArray(entry.author) || !entry.author.length).map(([id]) => id), []);
check('every picture is within 25 m of its venue', entries.filter(([, entry]) => !(entry.distance >= 2 && entry.distance <= 25)).map(([id]) => id), []);

check('the file keeps metadata only: no image data, no base64', entries.filter(([, entry]) => /data:|base64/.test(JSON.stringify(entry))).length, 0);
check('a 360-degree entry has a yaw between -180 and 180', entries.filter(([, entry]) => entry.pano && !(entry.yaw >= -180 && entry.yaw <= 180)).map(([id]) => id), []);
check('no image file is kept in the project', readdirSync(path.join(ROOT, 'data')).filter((name) => /\.(jpe?g|png|webp)$/i.test(name)), []);
check('the file says where the pictures come from and that it is metadata only', [/Panoramax/.test(file.meta.source), /Metadata only/.test(file.meta.note)], [true, true]);

/* ---------- captions ---------- */
/** @type {Record<string, string>} */
const FOOD = { zh: '菜|食物|美食', fr: 'plat|nourriture|cuisine', en: 'food|dish|meal' };
for (const code of /** @type {Array<'zh' | 'fr' | 'en'>} */ (['zh', 'fr', 'en'])) {
  i18n.useLang(code);
  /** @type {string} */
  const caption = i18n.t('photo.street.caption', { date: 'D', author: 'A', licence: 'L' });
  check(`${code}: the street caption credits date, author, licence and Panoramax`, ['D', 'A', 'L', 'Panoramax'].every((part) => caption.includes(part)), true);
  check(`${code}: the street caption and tag never speak of food`, new RegExp(FOOD[code], 'i').test(caption + i18n.t('photo.street.tag') + i18n.t('photo.street.alt', { name: 'X' })), false);
  check(`${code}: the shared caption carries the date and CC BY-SA 4.0`, /D.*CC BY-SA 4\.0/.test(i18n.t('photo.shared.caption', { date: 'D' })), true);
  check(`${code}: the consent names CC BY-SA 4.0`, i18n.t('photo.add.consent').includes('CC BY-SA 4.0'), true);
}
i18n.useLang('zh');
check('zh: the exact words of the owner', [i18n.t('photo.add'), i18n.t('photo.add.veg'), i18n.t('photo.add.consent'), i18n.t('photo.local.only'), i18n.t('photo.report')], ['添加菜品照片', '是素的吗', '我拍的照片，同意以 CC BY-SA 4.0 公开', '只存在这台手机上，服务器上线后才能分享', '举报']);
check('zh: the street caption', i18n.t('photo.street.caption', { date: '2025年5月8日', author: 'Immergis', licence: 'Licence Ouverte 2.0' }), '街景照片 · 2025年5月8日 · Immergis · Licence Ouverte 2.0 · Panoramax');
check('zh: the shared caption', i18n.t('photo.shared.caption', { date: '2027年1月19日' }), '网友拍摄 · 2027年1月19日 · CC BY-SA 4.0');

/* ---------- helpers ---------- */
check('authorText drops a producer another one contains', photos.authorText(['immergis', 'Immergis pour la Ville de Paris']), 'Immergis pour la Ville de Paris');
check('authorText keeps distinct producers', photos.authorText(['benoitdd', 'retiolus', 'benoitdd']), 'benoitdd, retiolus');
check('licence names', ['CC-BY-SA-4.0', 'etalab-2.0', 'CC-BY-4.0', 'weird'].map((code) => photos.licenceOf(code).name), ['CC BY-SA 4.0', 'Licence Ouverte 2.0', 'CC BY 4.0', 'weird']);
check('cleanStreetPhoto refuses another host', photos.cleanStreetPhoto({ item: 'a', thumb: 'https://example.com/t.jpg', sd: 'https://example.com/s.jpg', licence: 'CC-BY-SA-4.0', date: '2025-01-01', author: ['x'] }), null);
check('cleanStreetPhoto refuses plain http', photos.cleanStreetPhoto({ item: 'a', thumb: 'http://panoramax.openstreetmap.fr/t.jpg', sd: 'http://panoramax.openstreetmap.fr/s.jpg', licence: 'CC-BY-SA-4.0', date: '2025-01-01', author: ['x'] }), null);
check('cleanStreetPhoto refuses an unknown licence', photos.cleanStreetPhoto({ item: 'a', thumb: 'https://panoramax.openstreetmap.fr/t.jpg', sd: 'https://panoramax.openstreetmap.fr/s.jpg', licence: 'All rights reserved', date: '2025-01-01', author: ['x'] }), null);
/** @type {import('../js/photos.js').Crop} */
const straight = photos.panoCrop(0, 200, 150, 80);
check('panoCrop: the venue straight ahead is in the middle of the box', [straight.size, straight.x], ['900px 450px', 200 / 2 - 450]);
/** @type {import('../js/photos.js').Crop} */
const left = photos.panoCrop(-90, 200, 150, 80);
check('panoCrop: a venue on the left moves the picture right by a quarter of its width', left.x - straight.x, 225);
check('panoCrop: the box never shows above the top of the picture', photos.panoCrop(0, 200, 150).y <= 0, true);

/**
 * Build a small JPEG with optional segments after SOI.
 * @param {number[][]} segments Raw segments.
 * @returns {Uint8Array} The bytes.
 */
function jpegBytes(segments) {
  return new Uint8Array([0xff, 0xd8, ...segments.flat(), 0xff, 0xda, 0x00, 0x02, 0x00, 0xff, 0xd9]);
}
check('jpegHasMetadata: a clean JFIF file', photos.jpegHasMetadata(jpegBytes([[0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46]])), false);
check('jpegHasMetadata: an Exif block', photos.jpegHasMetadata(jpegBytes([[0xff, 0xe1, 0x00, 0x08, 0x45, 0x78, 0x69, 0x66, 0, 0]])), true);
check('jpegHasMetadata: a comment', photos.jpegHasMetadata(jpegBytes([[0xff, 0xfe, 0x00, 0x04, 0x68, 0x69]])), true);
check('jpegHasMetadata: not a JPEG', photos.jpegHasMetadata(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), true);
check('fitSize: the longest side at most 1600', [photos.fitSize(4032, 3024), photos.fitSize(3000, 4000), photos.fitSize(800, 600)], [{ width: 1600, height: 1200 }, { width: 1200, height: 1600 }, { width: 800, height: 600 }]);
check('cleanShared keeps good photos, drops bad ones, builds the image address', photos.cleanShared({ photos: [
  { id: 'a'.repeat(24), date: '2027-01-19', dish: 'Tofu', veg: 'vegan', width: 800, height: 600 },
  { id: 'bad', date: '2027-01-19' },
  { id: 'b'.repeat(24), date: 'yesterday' },
  { id: 'c'.repeat(24), date: '2027-01-18', veg: 'meat' },
] }, 'https://api.example'), [
  { id: 'a'.repeat(24), date: '2027-01-19', dish: 'Tofu', veg: 'vegan', width: 800, height: 600, licence: 'CC-BY-SA-4.0', image: `https://api.example/api/photos/${'a'.repeat(24)}/image` },
  { id: 'c'.repeat(24), date: '2027-01-18', dish: '', veg: 'unsure', width: 0, height: 0, licence: 'CC-BY-SA-4.0', image: `https://api.example/api/photos/${'c'.repeat(24)}/image` },
]);

/* ---------- with and without a server ---------- */
page.api = '';
asked.length = 0;
check('no server: no shared photos and no request', [await photos.fetchShared('n1'), asked.length], [[], 0]);
check('no server: a report is not sent', [await photos.reportPhoto('a'.repeat(24)), asked.length], [false, 0]);
check('no server: syncing own photos asks nothing', [(await photos.syncMine([])).length, asked.length], [0, 0]);

page.api = 'https://api.example';
server = async (url) => (url.includes('/api/photos?venue=n1') ? answer(200, { venue: 'n1', photos: [{ id: 'd'.repeat(24), date: '2027-01-19', dish: '', veg: 'veg', width: 10, height: 10 }] }) : answer(404, {}));
check('server: the approved photos of a venue', (await photos.fetchShared('n1')).map((photo) => photo.image), [`https://api.example/api/photos/${'d'.repeat(24)}/image`]);
/** @type {RequestInit | undefined} */
let upload;
server = async (url, init) => {
  if (url === 'https://api.example/api/photos') {
    upload = init;
    return answer(201, { ok: true, id: 'e'.repeat(24), status: 'pending' });
  }
  return answer(404, {});
};
globalThis.indexedDB = /** @type {any} */ (undefined);
/** @type {Blob} */
const blob = new Blob([new Uint8Array(jpegBytes([[0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46]]))], { type: 'image/jpeg' });
/** @type {string} */
const kept = await photos.addDishPhoto('n1', { blob, width: 10, height: 10 }, ' Tofu ', 'vegan').then(() => 'kept', () => 'not kept (no IndexedDB here)');
check('server: an upload is sent even before the copy on the device', kept, 'not kept (no IndexedDB here)');
/** @type {Record<string, unknown>} */
const sent = JSON.parse(String(upload && upload.body));
check('server: the upload carries the consent, the dish, the answer, the device id and the image only', Object.keys(sent).sort(), ['consent', 'device', 'dish', 'image', 'veg', 'venueId']);
check('server: consent is true, the dish trimmed, the device a random id', [sent.consent, sent.dish, sent.veg, /^[0-9a-f]{32}$/.test(String(sent.device))], [true, 'Tofu', 'vegan', true]);
check('server: the device id is the one the reports use, kept on the device', JSON.parse(storage.get('veggie-map:reports') || '{}').device, sent.device);

/* ---------- the page ---------- */
/** @type {string} */
const ui = readFileSync(path.join(ROOT, 'js/ui/photos.js'), 'utf8');
/** @type {string} */
const real = readFileSync(path.join(ROOT, 'js/ui/venue-real.js'), 'utf8');
check('the strip slot sits right under the head, before the 3D card', /\$\{headMarkup\(venue\)\}\s*<div class="venue-photos" data-part="photos" hidden><\/div>\s*<div class="venue-storefront"/.test(real), true);
check('the camera input asks for the back camera, the gallery input does not', [/accept="image\/\*" capture="environment" data-photo-input/.test(ui), /accept="image\/\*" data-photo-input/.test(ui)], [true, true]);
check('the consent box only shows with a server; without one, the photo is said to stay on the phone', /online \? html`[\s\S]*name="consent"[\s\S]*photo\.local\.only/.test(ui), true);
check('street thumbnails load lazily', /image\.loading = 'lazy'/.test(ui), true);
check('a picture that fails to load takes its tile away (no empty box)', [/image\.addEventListener\('error', fail\)/.test(ui), /probe\.addEventListener\('error', fail\)/.test(ui), /entry\.items = entry\.items\.filter\(\(item\) => !broken\.has\(item\.thumb\)\)/.test(ui)], [true, true, true]);

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
