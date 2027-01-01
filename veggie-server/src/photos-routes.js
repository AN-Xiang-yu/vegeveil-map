/**
 * The routes of the dish photos, plugged into src/app.js:
 *   POST /api/photos                  one upload {venueId, device, image (base64), dish?, veg, consent: true};
 *                                     kept as pending, answered with its id
 *   GET  /api/photos?venue=n123       the approved photos of a venue (never a pending, hidden or rejected one)
 *   GET  /api/photos/<id>/image       the image of an approved photo
 *   POST /api/photos/mine             {device}: the status of this device's own uploads (so the app can drop its own
 *                                     copy once a photo is approved or rejected)
 *   POST /api/photos/<id>/report      {device}: 举报; REPORTS_TO_HIDE devices hide an approved photo until a moderator
 *                                     decides again (scripts/moderate-photos.js)
 * A pending photo is never served: the uploader's own device shows it from its own copy. Nothing that leaves the server
 * names or tells apart an uploader (no device hash, no IP); the app shows "网友" and the upload date.
 */

/**
 * @typedef {import('node:http').IncomingMessage} Request
 * @typedef {import('node:http').ServerResponse} Response
 * @typedef {import('./config.js').Config} Config
 * @typedef {import('./db.js').Store} Store
 * @typedef {{send: (res: Response, status: number, body: unknown, extra?: Record<string, string>) => void,
 *   readJson: (req: Request, limit?: number) => Promise<import('./app.js').BodyResult>, clientIp: (req: Request) => string}} Tools
 *   The helpers of src/app.js the routes share.
 * @typedef {(req: Request, res: Response, path: string, method: string, headers: Record<string, string>, url: URL,
 *   at: Date) => Promise<boolean>} PhotoRoutes Answers the request and gives true when the path is one of these
 *   routes, else gives false and leaves it alone.
 */

import { readFile } from 'node:fs/promises';
import { createLimiter } from './limiter.js';
import { ipHash, deviceHash } from './hash.js';
import { isVenueId } from './rules.js';
import { validatePhoto, validateDevice, checkImage, PHOTO_MAX_BODY, PHOTO_LICENCE, REPORTS_TO_HIDE } from './photos.js';

/**
 * One hour in milliseconds.
 * @type {number}
 */
const HOUR_MS = 3600000;
/**
 * The shape of a photo id (24 hexadecimal characters, random).
 * @type {RegExp}
 */
export const PHOTO_ID = /^[0-9a-f]{24}$/;
/**
 * The Cache-Control of a venue's list of approved photos.
 * @type {string}
 */
export const PHOTOS_CACHE_CONTROL = 'public, max-age=120';
/**
 * The Cache-Control of an approved photo's image: a day (a photo hidden later falls out of caches within it).
 * @type {string}
 */
export const IMAGE_CACHE_CONTROL = 'public, max-age=86400';

/**
 * Make the photo routes.
 * @param {{config: Config, store: Store}} deps The settings and the store.
 * @param {Tools} tools The helpers of src/app.js.
 * @returns {PhotoRoutes} The routes.
 */
export function createPhotoRoutes(deps, tools) {
  /** @type {Config} */
  const config = deps.config;
  /** @type {import('./limiter.js').Limiter} */
  const uploadsByIp = createLimiter(config.photosPerIpDay, 24 * HOUR_MS);
  /** @type {import('./limiter.js').Limiter} */
  const uploadsByDevice = createLimiter(config.photosPerDeviceDay, 24 * HOUR_MS);
  /** @type {import('./limiter.js').Limiter} */
  const reportsByDevice = createLimiter(config.photoReportsPerDeviceHour, HOUR_MS);
  /** @type {import('./limiter.js').Limiter} */
  const otherByIp = createLimiter(Math.max(60, config.reportsPerHour * 4), HOUR_MS);

  /**
   * Refuse a request over a limit.
   * @param {Request} req The request (its body is dropped).
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @param {number} retryAfter Seconds until the window ends.
   * @returns {void}
   */
  function limited(req, res, headers, retryAfter) {
    req.resume();
    tools.send(res, 429, { error: 'rate_limited' }, { ...headers, 'retry-after': String(retryAfter) });
  }

  /**
   * Handle POST /api/photos: limit per IP, read at most PHOTO_MAX_BODY, check the fields and the image, limit per
   * device, keep it as pending.
   * @param {Request} req The request.
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @param {Date} at The time of the request.
   * @returns {Promise<void>} Resolves once answered.
   */
  async function postPhoto(req, res, headers, at) {
    /** @type {import('./limiter.js').Verdict} */
    const byIp = uploadsByIp.take(ipHash(config.hashSecret, tools.clientIp(req), at), at.getTime());
    if (!byIp.allowed) return limited(req, res, headers, byIp.retryAfter);
    /** @type {import('./app.js').BodyResult} */
    const body = await tools.readJson(req, PHOTO_MAX_BODY);
    if (!body.ok) return tools.send(res, body.status, { error: body.error }, headers);
    /** @type {import('./photos.js').PhotoResult} */
    const checked = validatePhoto(body.value);
    if (!checked.ok) return tools.send(res, checked.error === 'too_large' ? 413 : 400, { error: checked.error }, headers);
    /** @type {import('./photos.js').ImageResult} */
    const image = checkImage(checked.value.bytes);
    if (!image.ok) return tools.send(res, image.error === 'not_image' ? 415 : 400, { error: image.error }, headers);
    /** @type {string} */
    const device = deviceHash(config.hashSecret, checked.value.device);
    /** @type {import('./limiter.js').Verdict} */
    const byDevice = uploadsByDevice.take(device, at.getTime());
    if (!byDevice.allowed) return tools.send(res, 429, { error: 'rate_limited' }, { ...headers, 'retry-after': String(byDevice.retryAfter) });
    /** @type {string} */
    const id = deps.store.photos.add(checked.value, image.mime, image.width, image.height, device, at);
    tools.send(res, 201, { ok: true, id, status: 'pending', licence: PHOTO_LICENCE }, headers);
  }

  /**
   * Handle GET /api/photos?venue=: the approved photos of one venue, with the address of each image.
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @param {URL} url The parsed URL.
   * @returns {void}
   */
  function getPhotos(res, headers, url) {
    /** @type {string | null} */
    const venue = url.searchParams.get('venue');
    if (!isVenueId(venue)) return tools.send(res, 400, { error: 'bad_venue' }, headers);
    /** @type {Array<Record<string, unknown>>} */
    const photos = deps.store.photos.approved(/** @type {string} */ (venue)).map((photo) => ({ ...photo, image: `/api/photos/${photo.id}/image` }));
    tools.send(res, 200, { venue, photos }, { ...headers, 'cache-control': PHOTOS_CACHE_CONTROL });
  }

  /**
   * Handle GET /api/photos/<id>/image: the file of an approved photo, else 404.
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @param {string} id The photo's id.
   * @returns {Promise<void>} Resolves once answered.
   */
  async function getImage(res, headers, id) {
    /** @type {import('./photos-db.js').PhotoRow | null} */
    const row = deps.store.photos.get(id);
    if (!row || row.status !== 'approved') return tools.send(res, 404, { error: 'not_found' }, headers);
    /** @type {Buffer} */
    let bytes;
    try {
      bytes = await readFile(deps.store.photos.filePath(row));
    } catch {
      return tools.send(res, 404, { error: 'not_found' }, headers);
    }
    res.writeHead(200, {
      ...headers,
      'content-type': row.mime,
      'content-length': String(bytes.length),
      'cache-control': IMAGE_CACHE_CONTROL,
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
      'cross-origin-resource-policy': 'cross-origin',
      'referrer-policy': 'no-referrer',
    });
    res.end(bytes);
  }

  /**
   * Handle POST /api/photos/mine: the status of a device's own uploads.
   * @param {Request} req The request.
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @param {Date} at The time of the request.
   * @returns {Promise<void>} Resolves once answered.
   */
  async function postMine(req, res, headers, at) {
    /** @type {import('./limiter.js').Verdict} */
    const byIp = otherByIp.take(ipHash(config.hashSecret, tools.clientIp(req), at), at.getTime());
    if (!byIp.allowed) return limited(req, res, headers, byIp.retryAfter);
    /** @type {import('./app.js').BodyResult} */
    const body = await tools.readJson(req);
    if (!body.ok) return tools.send(res, body.status, { error: body.error }, headers);
    /** @type {import('./photos.js').DeviceResult} */
    const checked = validateDevice(body.value);
    if (!checked.ok) return tools.send(res, 400, { error: checked.error }, headers);
    tools.send(res, 200, { photos: deps.store.photos.mine(deviceHash(config.hashSecret, checked.device)) }, headers);
  }

  /**
   * Handle POST /api/photos/<id>/report: one report per device; REPORTS_TO_HIDE devices hide the photo.
   * @param {Request} req The request.
   * @param {Response} res The response.
   * @param {Record<string, string>} headers The CORS headers.
   * @param {string} id The photo's id.
   * @param {Date} at The time of the request.
   * @returns {Promise<void>} Resolves once answered.
   */
  async function postReport(req, res, headers, id, at) {
    /** @type {import('./limiter.js').Verdict} */
    const byIp = otherByIp.take(ipHash(config.hashSecret, tools.clientIp(req), at), at.getTime());
    if (!byIp.allowed) return limited(req, res, headers, byIp.retryAfter);
    /** @type {import('./app.js').BodyResult} */
    const body = await tools.readJson(req);
    if (!body.ok) return tools.send(res, body.status, { error: body.error }, headers);
    /** @type {import('./photos.js').DeviceResult} */
    const checked = validateDevice(body.value);
    if (!checked.ok) return tools.send(res, 400, { error: checked.error }, headers);
    /** @type {string} */
    const device = deviceHash(config.hashSecret, checked.device);
    /** @type {import('./limiter.js').Verdict} */
    const byDevice = reportsByDevice.take(device, at.getTime());
    if (!byDevice.allowed) return tools.send(res, 429, { error: 'rate_limited' }, { ...headers, 'retry-after': String(byDevice.retryAfter) });
    /** @type {import('./photos-db.js').ReportOutcome} */
    const outcome = deps.store.photos.report(id, device, at);
    if (outcome === 'missing') return tools.send(res, 404, { error: 'not_found' }, headers);
    tools.send(res, outcome === 'again' ? 200 : 201, { ok: true, hidden: outcome === 'hidden', needed: REPORTS_TO_HIDE }, headers);
  }

  return async (req, res, path, method, headers, url, at) => {
    if (path === '/api/photos') {
      if (method === 'POST') await postPhoto(req, res, headers, at);
      else if (method === 'GET') getPhotos(res, headers, url);
      else tools.send(res, 405, { error: 'method' }, headers);
      return true;
    }
    if (path === '/api/photos/mine') {
      if (method !== 'POST') tools.send(res, 405, { error: 'method' }, headers);
      else await postMine(req, res, headers, at);
      return true;
    }
    /** @type {RegExpExecArray | null} */
    const one = /^\/api\/photos\/([^/]+)\/(image|report)$/.exec(path);
    if (!one) return false;
    if (!PHOTO_ID.test(one[1])) {
      req.resume();
      tools.send(res, 404, { error: 'not_found' }, headers);
      return true;
    }
    if (one[2] === 'image') {
      if (method !== 'GET') tools.send(res, 405, { error: 'method' }, headers);
      else await getImage(res, headers, one[1]);
      return true;
    }
    if (method !== 'POST') tools.send(res, 405, { error: 'method' }, headers);
    else await postReport(req, res, headers, one[1], at);
    return true;
  };
}
