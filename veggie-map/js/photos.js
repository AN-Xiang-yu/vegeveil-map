/**
 * The photos of a venue page, kept apart from the drawing so they can be tested:
 *
 * - the street-level photo (街景照片) facing the venue, from Panoramax: only its metadata ships in data/photos.json
 *   (tools/photos/panoramax.py); the image itself is loaded from Panoramax's own storage, with its date, its producers
 *   and its licence shown as the API gives them. A 360-degree picture is shown cropped to the side that faces the venue
 *   (panoCrop). It is a photo of the street and the shop front, never of the food.
 * - the dish photos people take (网友拍摄): shared only through our server once a moderator approved them (GET
 *   /api/photos), under CC BY-SA 4.0, credited "网友" with the upload date; 举报 sends one report per device.
 * - this device's own dish photos: always kept on this device (IndexedDB), resized on the device to at most MAX_SIDE
 *   pixels and re-encoded through a canvas, which drops every EXIF/XMP block (place, time, camera). With a server, a
 *   copy is sent and shows here as 审核中 until approved; without one (the static build, apiBase() null) it stays on
 *   this device only and the page says so. A photo is never shown as shared when it is not.
 */
import { apiBase } from './store.js';
import { readSaved, writeSaved, newDeviceId } from './reports.js';

/**
 * @typedef {{item: string, collection: string, thumb: string, sd: string, licence: string, author: string[], date: string,
 *   heading: number, distance: number, pano?: boolean, yaw?: number}} StreetPhoto The street-level photo of a venue,
 *   as data/photos.json keeps it.
 * @typedef {'vegan' | 'veg' | 'unsure'} VegAnswer The answer to 是素的吗.
 * @typedef {{id: string, date: string, dish: string, veg: VegAnswer, width: number, height: number, licence: string,
 *   image: string}} SharedPhoto An approved dish photo from the server (image is an absolute address).
 * @typedef {'local' | 'pending' | 'approved' | 'rejected'} LocalStatus Where one of this device's photos stands: only
 *   on this device, sent and waiting for a moderator, approved (then the shared copy shows instead), rejected.
 * @typedef {{key: string, venue: string, blob: Blob, width: number, height: number, dish: string, veg: VegAnswer,
 *   at: string, serverId: string, status: LocalStatus}} LocalPhoto One of this device's own dish photos.
 * @typedef {{blob: Blob, width: number, height: number}} Prepared A photo resized and re-encoded on the device.
 * @typedef {(url: string, init?: RequestInit) => Promise<Response>} Fetcher
 * @typedef {{size: string, x: number, y: number}} Crop Where to draw a 360-degree picture in a box: the CSS
 *   background-size and the background position in pixels (the picture repeats sideways).
 */

/** The longest dish name, as on the server. @type {number} */
export const DISH_MAX = 60;
/** The largest photo the server takes, in bytes. @type {number} */
export const PHOTO_MAX_BYTES = 2097152;
/** The answers to 是素的吗: 纯素, 素, 不确定. @type {VegAnswer[]} */
export const VEG_ANSWERS = ['vegan', 'veg', 'unsure'];
/** The longest side of a photo after resizing on the device, in pixels. @type {number} */
export const MAX_SIDE = 1600;
/** The JPEG quality of the re-encoded photo. @type {number} */
export const JPEG_QUALITY = 0.8;
/** The licence of every shared dish photo; the uploader agrees to it before sending. @type {string} */
export const DISH_LICENCE = 'CC-BY-SA-4.0';
/** The file of the street-level photos' metadata. @type {string} */
export const PHOTOS_FILE = 'data/photos.json';
/** The open licences of street-level photos, as the Panoramax API writes them, with their names and texts. @type {Record<string, {name: string, url: string}>} */
export const LICENCES = {
  'CC-BY-SA-4.0': { name: 'CC BY-SA 4.0', url: 'https://creativecommons.org/licenses/by-sa/4.0/' },
  'CC-BY-4.0': { name: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' },
  'etalab-2.0': { name: 'Licence Ouverte 2.0', url: 'https://www.etalab.gouv.fr/licence-ouverte-open-licence/' },
  'LO-2.0': { name: 'Licence Ouverte 2.0', url: 'https://www.etalab.gouv.fr/licence-ouverte-open-licence/' },
  'CC0-1.0': { name: 'CC0', url: 'https://creativecommons.org/publicdomain/zero/1.0/' },
  CC0: { name: 'CC0', url: 'https://creativecommons.org/publicdomain/zero/1.0/' },
};
/**
 * The hosts a street-level photo may be loaded from: the Panoramax instances of the federation and their storage,
 * whose names all carry "panoramax" (panoramax.openstreetmap.fr, panoramax.mapcomplete.org,
 * panoramax-storage-public-fast.s3...); https only.
 * @type {RegExp}
 */
const PANORAMAX_HOST = /^https:\/\/[a-z0-9.-]*panoramax[a-z0-9.-]*(:\d+)?\//;
/** How long a request to our server may take, in ms. @type {number} */
const TIMEOUT_MS = 8000;
/** How long an upload may take, in ms. @type {number} */
const UPLOAD_TIMEOUT_MS = 45000;
/** The IndexedDB database of this device's dish photos. @type {string} */
export const DB_NAME = 'veggie-photos';
/** Its object store. @type {string} */
const DB_STORE = 'photos';
/** The horizontal field of view of the crop of a 360-degree picture, in degrees. @type {number} */
export const PANO_FOV = 80;

/** The street-level photos by venue id, once data/photos.json was read. @type {Map<string, StreetPhoto> | null} */
let streetPhotos = null;
/** The read of data/photos.json in flight. @type {Promise<Map<string, StreetPhoto>> | null} */
let streetLoad = null;

/**
 * Tell whether a value is a plain object.
 * @param {unknown} value Anything.
 * @returns {boolean} True for an object that is not an array or null.
 */
function isPlain(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Check one entry of data/photos.json: Panoramax addresses over https only, a known open licence, a date.
 * @param {unknown} value The entry.
 * @returns {StreetPhoto | null} The entry, or null when anything is off (then no photo is shown).
 */
export function cleanStreetPhoto(value) {
  if (!isPlain(value)) return null;
  /** @type {Record<string, any>} */
  const entry = /** @type {Record<string, any>} */ (value);
  if (typeof entry.thumb !== 'string' || typeof entry.sd !== 'string' || !PANORAMAX_HOST.test(entry.thumb) || !PANORAMAX_HOST.test(entry.sd)) return null;
  if (typeof entry.licence !== 'string' || !LICENCES[entry.licence]) return null;
  if (typeof entry.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(entry.date)) return null;
  if (typeof entry.item !== 'string' || !entry.item) return null;
  /** @type {string[]} */
  const author = Array.isArray(entry.author) ? entry.author.filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim()) : [];
  /** @type {StreetPhoto} */
  const photo = { item: entry.item, collection: String(entry.collection || ''), thumb: entry.thumb, sd: entry.sd, licence: entry.licence, author, date: entry.date, heading: Number(entry.heading) || 0, distance: Number(entry.distance) || 0 };
  if (entry.pano === true && Number.isFinite(Number(entry.yaw))) {
    photo.pano = true;
    photo.yaw = Number(entry.yaw);
  }
  return photo;
}

/**
 * Read data/photos.json once (the first time a venue page opens); a missing or broken file means no street photos.
 * @param {Fetcher} [fetcher] The fetch to use.
 * @returns {Promise<Map<string, StreetPhoto>>} The photos by venue id.
 */
export function loadStreetPhotos(fetcher) {
  if (streetPhotos) return Promise.resolve(streetPhotos);
  if (!streetLoad) {
    streetLoad = (async () => {
      /** @type {Map<string, StreetPhoto>} */
      const found = new Map();
      try {
        /** @type {Response} */
        const response = await (fetcher || ((url) => fetch(url)))(PHOTOS_FILE);
        /** @type {unknown} */
        const file = response.ok ? await response.json() : null;
        /** @type {unknown} */
        const venues = isPlain(file) ? /** @type {Record<string, unknown>} */ (file).venues : null;
        if (isPlain(venues)) {
          for (const [id, value] of Object.entries(/** @type {Record<string, unknown>} */ (venues))) {
            /** @type {StreetPhoto | null} */
            const photo = cleanStreetPhoto(value);
            if (photo) found.set(id, photo);
          }
        }
      } catch (error) {
        /* no file: no street photos */
      }
      streetPhotos = found;
      return found;
    })();
  }
  return streetLoad;
}

/**
 * Give the street-level photo of a venue, once the file was read.
 * @param {string} venueId The venue.
 * @returns {StreetPhoto | null} The photo, or null.
 */
export function streetPhotoOf(venueId) {
  return streetPhotos ? streetPhotos.get(venueId) || null : null;
}

/**
 * Write the producers of a street photo for its caption: the names as given, without one that another already
 * contains ("immergis" beside "Immergis pour la Ville de Paris").
 * @param {string[]} names The producers.
 * @returns {string} The names joined with ", " ('' for none).
 */
export function authorText(names) {
  /** @type {string[]} */
  const unique = [...new Set(names)];
  return unique.filter((name) => !unique.some((other) => other !== name && other.toLowerCase().includes(name.toLowerCase()))).join(', ');
}

/**
 * Give the name and the text address of a licence.
 * @param {string} code The licence as the API or the server writes it.
 * @returns {{name: string, url: string}} Its name and address (the code itself and no address when unknown).
 */
export function licenceOf(code) {
  return LICENCES[code] || { name: code, url: '' };
}

/**
 * Work out where to draw a 360-degree (equirectangular, 2:1) picture in a box so that the box shows PANO_FOV degrees
 * around the direction of the venue, the horizon a little under the middle.
 * @param {number} yaw The direction of the venue relative to the picture's centre, in degrees (-180 to 180).
 * @param {number} width The box's width in pixels.
 * @param {number} height The box's height in pixels.
 * @param {number} [fov] The horizontal field of view to show, in degrees.
 * @returns {Crop} The background size and position.
 */
export function panoCrop(yaw, width, height, fov = PANO_FOV) {
  /** @type {number} */
  const imageWidth = width * 360 / fov;
  /** @type {number} */
  const imageHeight = imageWidth / 2;
  /** @type {number} */
  const centre = (0.5 + yaw / 360) * imageWidth;
  /** @type {number} */
  const horizon = imageHeight * 0.47;
  /** @type {number} */
  const x = Math.round(width / 2 - centre);
  /** @type {number} */
  const y = Math.round(Math.min(0, Math.max(height - imageHeight, height * 0.5 - horizon)));
  return { size: `${Math.round(imageWidth)}px ${Math.round(imageHeight)}px`, x, y };
}

/**
 * Tell whether a JPEG still carries a metadata block (APP1 Exif or XMP, APP13, a comment) before its image data.
 * @param {Uint8Array} bytes The file.
 * @returns {boolean} True when it does (or when it is not a JPEG at all, to be safe).
 */
export function jpegHasMetadata(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return true;
  /** @type {number} */
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return true;
    /** @type {number} */
    const marker = bytes[at + 1];
    if (marker === 0xda || marker === 0xd9) return false;
    if (marker === 0xe1 || marker === 0xed || marker === 0xfe) return true;
    at += 2 + ((bytes[at + 2] << 8) | bytes[at + 3]);
  }
  return false;
}

/**
 * Give the size a photo is drawn at: the longest side at most MAX_SIDE, the shape kept.
 * @param {number} width The photo's width.
 * @param {number} height The photo's height.
 * @returns {{width: number, height: number}} The new size.
 */
export function fitSize(width, height) {
  /** @type {number} */
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * Resize a photo on the device and re-encode it as a JPEG through a canvas: the new file has no EXIF, XMP or any
 * other block of the camera's (no place, no time, no camera), and the photo's own rotation is applied first.
 * @param {Blob} file The photo the person chose or took.
 * @returns {Promise<Prepared>} The new photo; rejects when the browser cannot read it.
 */
export async function preparePhoto(file) {
  /** @type {ImageBitmap | HTMLImageElement} */
  let picture;
  /** @type {string} */
  let address = '';
  try {
    picture = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch (error) {
    address = URL.createObjectURL(file);
    /** @type {HTMLImageElement} */
    const image = new Image();
    image.decoding = 'async';
    image.src = address;
    await image.decode();
    picture = image;
  }
  /** @type {{width: number, height: number}} */
  const size = fitSize(picture.width, picture.height);
  /** @type {HTMLCanvasElement} */
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  /** @type {CanvasRenderingContext2D | null} */
  const pad = canvas.getContext('2d');
  if (!pad) throw new Error('no canvas');
  pad.drawImage(picture, 0, 0, size.width, size.height);
  if ('close' in picture) picture.close();
  if (address) URL.revokeObjectURL(address);
  /** @type {Blob | null} */
  let blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
  if (blob && blob.size > PHOTO_MAX_BYTES) blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.6));
  if (!blob) throw new Error('no jpeg');
  if (jpegHasMetadata(new Uint8Array(await blob.arrayBuffer()))) throw new Error('metadata left');
  return { blob, width: size.width, height: size.height };
}

/* ---------- this device's own photos (IndexedDB) ---------- */

/**
 * Open the database of this device's photos.
 * @returns {Promise<IDBDatabase>} The database; rejects when IndexedDB is not available.
 */
function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('no indexedDB'));
      return;
    }
    /** @type {IDBOpenDBRequest} */
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      /** @type {IDBDatabase} */
      const db = request.result;
      if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE, { keyPath: 'key' }).createIndex('venue', 'venue');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Run one request on the store and close the database after it.
 * @template T
 * @param {IDBTransactionMode} mode readonly or readwrite.
 * @param {(store: IDBObjectStore) => IDBRequest<T>} act Makes the request.
 * @returns {Promise<T>} Its result.
 */
async function withStore(mode, act) {
  /** @type {IDBDatabase} */
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      /** @type {IDBTransaction} */
      const tx = db.transaction(DB_STORE, mode);
      /** @type {IDBRequest<T>} */
      const request = act(tx.objectStore(DB_STORE));
      /** @type {{value: T | undefined}} */
      const result = { value: undefined };
      request.onsuccess = () => { result.value = request.result; };
      tx.oncomplete = () => resolve(/** @type {T} */ (result.value));
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/**
 * Give this device's photos of a venue, oldest first.
 * @param {string} venueId The venue.
 * @returns {Promise<LocalPhoto[]>} The photos (none when IndexedDB is not available).
 */
export async function localPhotos(venueId) {
  try {
    /** @type {LocalPhoto[]} */
    const rows = await withStore('readonly', (store) => store.index('venue').getAll(venueId));
    return rows.sort((a, b) => a.at.localeCompare(b.at));
  } catch (error) {
    return [];
  }
}

/**
 * Keep (or update) one of this device's photos.
 * @param {LocalPhoto} photo The photo.
 * @returns {Promise<void>} Resolves once kept.
 */
export async function keepLocal(photo) {
  await withStore('readwrite', (store) => store.put(photo));
}

/**
 * Delete one of this device's photos.
 * @param {string} key The photo's key.
 * @returns {Promise<void>} Resolves once deleted.
 */
export async function deleteLocal(key) {
  try {
    await withStore('readwrite', (store) => store.delete(key));
  } catch (error) {
    /* nothing to delete */
  }
}

/**
 * Delete every photo this device keeps (设置与关于 › 清除本机数据).
 * @returns {Promise<void>} Resolves once done, or after a second at most.
 */
export function clearLocalPhotos() {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve();
      return;
    }
    /** @type {ReturnType<typeof setTimeout>} */
    const timer = setTimeout(resolve, 1000);
    /** @type {IDBOpenDBRequest} */
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = request.onerror = request.onblocked = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

/* ---------- our server ---------- */

/**
 * Fetch with a time limit.
 * @param {Fetcher} fetcher The fetch to use.
 * @param {string} url The address.
 * @param {RequestInit} init The request.
 * @param {number} ms The limit in milliseconds.
 * @returns {Promise<Response>} The response; rejects on a timeout.
 */
async function timed(fetcher, url, init, ms) {
  /** @type {AbortController} */
  const controller = new AbortController();
  /** @type {ReturnType<typeof setTimeout>} */
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetcher(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Give this device's random id (the one the reports use), making it the first time; the server keeps only its hash.
 * @returns {string} The id.
 */
function deviceId() {
  /** @type {import('./reports.js').SavedReports} */
  const saved = readSaved(new Date());
  if (saved.device) return saved.device;
  saved.device = newDeviceId();
  writeSaved(saved);
  return saved.device;
}

/**
 * Check the server's list of a venue's approved photos.
 * @param {unknown} value The decoded answer.
 * @param {string} base The server's address.
 * @returns {SharedPhoto[]} The photos with the right shape.
 */
export function cleanShared(value, base) {
  /** @type {unknown} */
  const list = isPlain(value) ? /** @type {Record<string, unknown>} */ (value).photos : null;
  if (!Array.isArray(list)) return [];
  /** @type {SharedPhoto[]} */
  const photos = [];
  for (const item of list) {
    if (!isPlain(item)) continue;
    /** @type {Record<string, any>} */
    const photo = item;
    if (typeof photo.id !== 'string' || !/^[0-9a-f]{24}$/.test(photo.id) || typeof photo.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(photo.date)) continue;
    photos.push({
      id: photo.id,
      date: photo.date,
      dish: typeof photo.dish === 'string' ? photo.dish.slice(0, DISH_MAX) : '',
      veg: VEG_ANSWERS.includes(photo.veg) ? photo.veg : 'unsure',
      width: Number(photo.width) || 0,
      height: Number(photo.height) || 0,
      licence: DISH_LICENCE,
      image: `${base}/api/photos/${photo.id}/image`,
    });
  }
  return photos;
}

/**
 * Ask the server for a venue's approved dish photos.
 * @param {string} venueId The venue.
 * @param {Fetcher} [fetcher] The fetch to use.
 * @returns {Promise<SharedPhoto[]>} The photos (none without a server or an answer).
 */
export async function fetchShared(venueId, fetcher) {
  /** @type {string | null} */
  const base = apiBase();
  if (base === null) return [];
  try {
    /** @type {Response} */
    const response = await timed(fetcher || ((url, init) => fetch(url, init)), `${base}/api/photos?venue=${encodeURIComponent(venueId)}`, {}, TIMEOUT_MS);
    return response.ok ? cleanShared(await response.json(), base) : [];
  } catch (error) {
    return [];
  }
}

/**
 * Turn a Blob into base64 text.
 * @param {Blob} blob The file.
 * @returns {Promise<string>} Its bytes as base64.
 */
async function base64Of(blob) {
  /** @type {Uint8Array} */
  const bytes = new Uint8Array(await blob.arrayBuffer());
  /** @type {string} */
  let text = '';
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

/**
 * Keep a new dish photo on this device and, with a server, send a copy for moderation. It is kept on this device in
 * every case; the status says whether the server took it.
 * @param {string} venueId The venue.
 * @param {Prepared} prepared The resized, re-encoded photo.
 * @param {string} dish The dish name ('' for none).
 * @param {VegAnswer} veg The answer to 是素的吗.
 * @param {Fetcher} [fetcher] The fetch to use.
 * @param {Date} [now] The current time.
 * @returns {Promise<{photo: LocalPhoto, sent: 'none' | 'sent' | 'failed', status: number}>} The photo kept; none without a
 *   server, sent when the server took it (pending), failed when it did not (kept here only).
 */
export async function addDishPhoto(venueId, prepared, dish, veg, fetcher, now = new Date()) {
  /** @type {LocalPhoto} */
  const photo = { key: `${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, venue: venueId, blob: prepared.blob, width: prepared.width, height: prepared.height, dish: dish.trim().slice(0, DISH_MAX), veg: VEG_ANSWERS.includes(veg) ? veg : 'unsure', at: now.toISOString(), serverId: '', status: 'local' };
  /** @type {string | null} */
  const base = apiBase();
  /** @type {'none' | 'sent' | 'failed'} */
  let sent = 'none';
  /** @type {number} */
  let status = -1;
  if (base !== null) {
    try {
      /** @type {Response} */
      const response = await timed(fetcher || ((url, init) => fetch(url, init)), `${base}/api/photos`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ venueId, device: deviceId(), image: await base64Of(prepared.blob), dish: photo.dish, veg: photo.veg, consent: true }),
      }, UPLOAD_TIMEOUT_MS);
      status = response.status;
      /** @type {unknown} */
      const body = await response.json().catch(() => null);
      /** @type {unknown} */
      const id = isPlain(body) ? /** @type {Record<string, unknown>} */ (body).id : null;
      if (response.ok && typeof id === 'string' && /^[0-9a-f]{24}$/.test(id)) {
        photo.serverId = id;
        photo.status = 'pending';
        sent = 'sent';
      } else sent = 'failed';
    } catch (error) {
      sent = 'failed';
      status = 0;
    }
  }
  await keepLocal(photo);
  return { photo, sent, status };
}

/**
 * Ask the server where this device's sent photos stand and note it on the copies kept here (approved ones then show
 * from the server's list instead, so the copy is no longer drawn).
 * @param {LocalPhoto[]} photos This device's photos of a venue.
 * @param {Fetcher} [fetcher] The fetch to use.
 * @returns {Promise<LocalPhoto[]>} The photos with their status brought up to date.
 */
export async function syncMine(photos, fetcher) {
  /** @type {string | null} */
  const base = apiBase();
  if (base === null || !photos.some((photo) => photo.serverId && photo.status === 'pending')) return photos;
  try {
    /** @type {Response} */
    const response = await timed(fetcher || ((url, init) => fetch(url, init)), `${base}/api/photos/mine`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device: deviceId() }) }, TIMEOUT_MS);
    /** @type {unknown} */
    const body = response.ok ? await response.json() : null;
    /** @type {unknown} */
    const list = isPlain(body) ? /** @type {Record<string, unknown>} */ (body).photos : null;
    if (!Array.isArray(list)) return photos;
    /** @type {Map<string, string>} */
    const statuses = new Map(list.filter(isPlain).map((item) => [String(item.id), String(item.status)]));
    for (const photo of photos) {
      /** @type {string | undefined} */
      const now = statuses.get(photo.serverId);
      if (photo.status !== 'pending' || !now || now === 'pending') continue;
      photo.status = now === 'approved' || now === 'hidden' ? 'approved' : 'rejected';
      await keepLocal(photo).catch(() => {});
    }
  } catch (error) {
    /* no answer: keep what is known */
  }
  return photos;
}

/**
 * Report a shared photo (举报), anonymously with this device's random id.
 * @param {string} photoId The photo.
 * @param {Fetcher} [fetcher] The fetch to use.
 * @returns {Promise<boolean>} True when the server took the report.
 */
export async function reportPhoto(photoId, fetcher) {
  /** @type {string | null} */
  const base = apiBase();
  if (base === null || !/^[0-9a-f]{24}$/.test(photoId)) return false;
  try {
    /** @type {Response} */
    const response = await timed(fetcher || ((url, init) => fetch(url, init)), `${base}/api/photos/${photoId}/report`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device: deviceId() }) }, TIMEOUT_MS);
    return response.ok;
  } catch (error) {
    return false;
  }
}
