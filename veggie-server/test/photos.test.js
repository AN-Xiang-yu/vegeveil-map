/**
 * Dish photos: the upload rules and the image checks (type by magic bytes, size, no EXIF/XMP/text blocks), every
 * route, the moderation (pending photos never served, approve, reject deletes the file, two device reports hide a
 * photo), the rate limits per device and per IP, the constants shared with the app, and that nothing that leaves the
 * server tells an uploader apart.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { start, call } from './helpers.js';
import { validatePhoto, checkImage, sniffImage, PHOTO_MAX_BYTES, DISH_MAX, VEG_ANSWERS, REPORTS_TO_HIDE, PHOTO_LICENCE } from '../src/photos.js';
import { REJECTED_KEEP_DAYS } from '../src/photos-db.js';
import { run } from '../scripts/moderate-photos.js';

/**
 * Made-up device ids, as the app would generate them.
 * @type {string[]}
 */
const DEVICES = ['photo-device-aaaaaaaaaa', 'photo-device-bbbbbbbbbb', 'photo-device-cccccccccc'];

/**
 * Build a small JPEG: SOI, a JFIF APP0, optional extra segments, a baseline SOF0 with the size, SOS and EOI.
 * @param {{width?: number, height?: number, extra?: Buffer[]}} [options] The size and segments to add after APP0.
 * @returns {Buffer} The file.
 */
function jpeg(options = {}) {
  /** @type {number} */
  const width = options.width || 640;
  /** @type {number} */
  const height = options.height || 480;
  /** @type {Buffer} */
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  /** @type {Buffer} */
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
  /** @type {Buffer} */
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00, 0x12, 0x34, 0x56]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, ...(options.extra || []), sof, sos, Buffer.from([0xff, 0xd9])]);
}

/**
 * Build a JPEG marker segment.
 * @param {number} marker The marker byte (0xe1 for APP1).
 * @param {Buffer} payload The bytes after the length.
 * @returns {Buffer} The segment.
 */
function segment(marker, payload) {
  /** @type {Buffer} */
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

/**
 * Build a PNG chunk (the CRC is not checked by the server, so it is zero).
 * @param {string} type The four-letter type.
 * @param {Buffer} data The data.
 * @returns {Buffer} The chunk.
 */
function chunk(type, data) {
  /** @type {Buffer} */
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, data, Buffer.alloc(4)]);
}

/**
 * Build a small PNG with optional extra chunks.
 * @param {Buffer[]} [extra] Chunks to add after IHDR.
 * @returns {Buffer} The file.
 */
function png(extra = []) {
  /** @type {Buffer} */
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(300, 0);
  ihdr.writeUInt32BE(200, 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), ...extra, chunk('IDAT', Buffer.alloc(4)), chunk('IEND', Buffer.alloc(0))]);
}

/**
 * Build a small WebP (VP8X header) with optional extra chunks.
 * @param {Array<[string, Buffer]>} [extra] Chunks (type, data) to add.
 * @returns {Buffer} The file.
 */
function webp(extra = []) {
  /** @type {Buffer} */
  const vp8x = Buffer.alloc(10);
  vp8x.writeUIntLE(799, 4, 3);
  vp8x.writeUIntLE(599, 7, 3);
  /** @type {Buffer[]} */
  const parts = [['VP8X', vp8x], ...extra].map(([type, data]) => {
    /** @type {Buffer} */
    const head = Buffer.alloc(8);
    head.write(/** @type {string} */ (type), 0, 'latin1');
    head.writeUInt32LE(/** @type {Buffer} */ (data).length, 4);
    return Buffer.concat([head, /** @type {Buffer} */ (data), Buffer.alloc(/** @type {Buffer} */ (data).length % 2)]);
  });
  /** @type {Buffer} */
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...parts]);
  /** @type {Buffer} */
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

/**
 * An APP1 Exif segment with a GPS-looking payload, as a phone camera writes one.
 * @type {Buffer}
 */
const EXIF = segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), Buffer.from('MM\0*\0\0\0\x08GPSLatitude 48.85', 'latin1')]));

/**
 * Make a temporary photo folder.
 * @returns {{dir: string, done: () => void}} The folder and a function that removes it.
 */
function tempDir() {
  /** @type {string} */
  const dir = mkdtempSync(path.join(tmpdir(), 'veggie-photos-'));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Upload one photo.
 * @param {import('./helpers.js').Running} app The test server.
 * @param {Record<string, unknown>} [fields] Fields over the defaults (a good JPEG for n123 with consent).
 * @param {Record<string, string>} [headers] Extra headers.
 * @returns {Promise<import('./helpers.js').Answer>} The answer.
 */
function upload(app, fields = {}, headers = {}) {
  return call(`${app.base}/api/photos`, { body: { venueId: 'n123', device: DEVICES[0], image: jpeg().toString('base64'), dish: '麻婆豆腐', veg: 'vegan', consent: true, ...fields }, headers });
}

test('constants match veggie-map/js/photos.js', () => {
  /** @type {string} */
  const app = readFileSync(new URL('../../veggie-map/js/photos.js', import.meta.url), 'utf8');
  assert.match(app, new RegExp(`export const DISH_MAX = ${DISH_MAX};`));
  assert.match(app, new RegExp(`export const PHOTO_MAX_BYTES = ${PHOTO_MAX_BYTES};`));
  assert.match(app, new RegExp(`export const VEG_ANSWERS = \\['${VEG_ANSWERS.join("', '")}'\\];`));
  assert.equal(REPORTS_TO_HIDE, 2);
  assert.equal(PHOTO_LICENCE, 'CC-BY-SA-4.0');
});

test('validatePhoto: venue, device, consent, veg answer, dish name, base64 and size', () => {
  /** @type {string} */
  const image = jpeg().toString('base64');
  /** @type {import('../src/photos.js').PhotoResult} */
  const good = validatePhoto({ venueId: 'n1', device: DEVICES[0], image: `data:image/jpeg;base64,${image}`, dish: '  Tofu\n<b>  ', veg: 'veg', consent: true });
  assert.ok(good.ok);
  assert.equal(good.ok && good.value.dish, 'Tofu b');
  assert.equal(good.ok && good.value.veg, 'veg');
  /** @type {import('../src/photos.js').PhotoResult} */
  const plain = validatePhoto({ venueId: 'n1', device: DEVICES[0], image, consent: true });
  assert.equal(plain.ok && plain.value.veg, 'unsure');
  assert.equal(/** @type {any} */ (validatePhoto({ venueId: 'x1', device: DEVICES[0], image, consent: true })).error, 'bad_venue');
  assert.equal(/** @type {any} */ (validatePhoto({ venueId: 'n1', device: 'short', image, consent: true })).error, 'bad_device');
  assert.equal(/** @type {any} */ (validatePhoto({ venueId: 'n1', device: DEVICES[0], image })).error, 'no_consent');
  assert.equal(/** @type {any} */ (validatePhoto({ venueId: 'n1', device: DEVICES[0], image, consent: 'yes' })).error, 'no_consent');
  assert.equal(/** @type {any} */ (validatePhoto({ venueId: 'n1', device: DEVICES[0], image, consent: true, veg: 'meat' })).error, 'bad_veg');
  assert.equal(/** @type {any} */ (validatePhoto({ venueId: 'n1', device: DEVICES[0], image, consent: true, dish: 'x'.repeat(DISH_MAX + 1) })).error, 'dish_too_long');
  assert.equal(/** @type {any} */ (validatePhoto({ venueId: 'n1', device: DEVICES[0], image, consent: true, dish: 5 })).error, 'bad_dish');
  assert.equal(/** @type {any} */ (validatePhoto({ venueId: 'n1', device: DEVICES[0], image: 'not base64!', consent: true })).error, 'bad_base64');
  assert.equal(/** @type {any} */ (validatePhoto({ venueId: 'n1', device: DEVICES[0], consent: true })).error, 'no_image');
  assert.equal(/** @type {any} */ (validatePhoto({ venueId: 'n1', device: DEVICES[0], image: Buffer.alloc(PHOTO_MAX_BYTES + 3).toString('base64'), consent: true })).error, 'too_large');
  assert.equal(/** @type {any} */ (validatePhoto([])).error, 'body_not_object');
});

test('checkImage: JPEG, PNG and WebP by their bytes; metadata and huge sizes refused', () => {
  assert.deepEqual(checkImage(jpeg()), { ok: true, mime: 'image/jpeg', width: 640, height: 480 });
  assert.deepEqual(checkImage(png()), { ok: true, mime: 'image/png', width: 300, height: 200 });
  assert.deepEqual(checkImage(webp()), { ok: true, mime: 'image/webp', width: 800, height: 600 });
  assert.equal(/** @type {any} */ (checkImage(jpeg({ extra: [EXIF] }))).error, 'has_metadata');
  assert.equal(/** @type {any} */ (checkImage(jpeg({ extra: [segment(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>', 'latin1'))] }))).error, 'has_metadata');
  assert.equal(/** @type {any} */ (checkImage(jpeg({ extra: [segment(0xed, Buffer.from('Photoshop 3.0\0', 'latin1'))] }))).error, 'has_metadata');
  assert.equal(/** @type {any} */ (checkImage(jpeg({ extra: [segment(0xfe, Buffer.from('shot at home', 'latin1'))] }))).error, 'has_metadata');
  assert.ok(checkImage(jpeg({ extra: [segment(0xe2, Buffer.from('ICC_PROFILE\0\x01\x01', 'latin1'))] })).ok, 'a colour profile is not metadata about the person');
  assert.equal(/** @type {any} */ (checkImage(png([chunk('tEXt', Buffer.from('Author\0me', 'latin1'))]))).error, 'has_metadata');
  assert.equal(/** @type {any} */ (checkImage(png([chunk('eXIf', Buffer.from('MM\0*', 'latin1'))]))).error, 'has_metadata');
  assert.equal(/** @type {any} */ (checkImage(webp([['EXIF', Buffer.from('MM\0*', 'latin1')]]))).error, 'has_metadata');
  assert.equal(/** @type {any} */ (checkImage(webp([['XMP ', Buffer.from('<x/>', 'latin1')]]))).error, 'has_metadata');
  assert.equal(/** @type {any} */ (checkImage(jpeg({ width: 4000, height: 3000 }))).error, 'too_big');
  assert.equal(/** @type {any} */ (checkImage(Buffer.from('GIF89a......', 'latin1'))).error, 'not_image');
  assert.equal(/** @type {any} */ (checkImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).error, 'not_image');
  assert.equal(/** @type {any} */ (checkImage(Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x01]))).error, 'bad_image');
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
});

test('upload, pending never served, approve, list, image, own status; nothing names the uploader', async () => {
  /** @type {{dir: string, done: () => void}} */
  const temp = tempDir();
  /** @type {import('./helpers.js').Running} */
  const app = await start({ PHOTOS_DIR: temp.dir });
  try {
    /** @type {import('./helpers.js').Answer} */
    const sent = await upload(app);
    assert.equal(sent.status, 201);
    assert.equal(sent.body.status, 'pending');
    assert.equal(sent.body.licence, 'CC-BY-SA-4.0');
    assert.match(sent.body.id, /^[0-9a-f]{24}$/);
    /** @type {string} */
    const id = sent.body.id;
    assert.deepEqual(readdirSync(temp.dir), [`${id}.jpg`], 'the file is on disk under a random name');
    assert.deepEqual((await call(`${app.base}/api/photos?venue=n123`)).body, { venue: 'n123', photos: [] }, 'a pending photo is not listed');
    assert.equal((await fetch(`${app.base}/api/photos/${id}/image`)).status, 404, 'a pending photo is not served');
    assert.deepEqual((await call(`${app.base}/api/photos/mine`, { body: { device: DEVICES[0] } })).body, { photos: [{ id, status: 'pending' }] });
    assert.deepEqual((await call(`${app.base}/api/photos/mine`, { body: { device: DEVICES[1] } })).body, { photos: [] }, 'another device sees none of it');

    /** @type {string[]} */
    const lines = [];
    /** @type {import('../scripts/moderate-photos.js').Context} */
    const context = { store: app.store, now: () => app.clock.now, print: (line) => lines.push(line) };
    assert.equal(run(['list'], context), 0);
    assert.match(lines.join('\n'), new RegExp(`${id}  pending .*n123.*veg=vegan.*dish="麻婆豆腐"`));
    assert.equal(run(['show', id], context), 0);
    assert.ok(lines.some((line) => line === `file: ${path.join(temp.dir, `${id}.jpg`)}`));
    assert.equal(run(['approve', id], context), 0);
    assert.equal(run(['approve', id], context), 1, 'approving twice is refused');

    /** @type {import('./helpers.js').Answer} */
    const listed = await call(`${app.base}/api/photos?venue=n123`);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.photos, [{ id, date: '2027-01-19', dish: '麻婆豆腐', veg: 'vegan', width: 640, height: 480, licence: 'CC-BY-SA-4.0', image: `/api/photos/${id}/image` }]);
    assert.equal(listed.headers.get('cache-control'), 'public, max-age=120');
    /** @type {string} */
    const everything = JSON.stringify(listed.body) + JSON.stringify(sent.body);
    for (const device of DEVICES) assert.ok(!everything.includes(device), 'no device id comes back');
    assert.ok(!/hash|device|ip/i.test(Object.keys(listed.body.photos[0]).join(',')), 'no hash field');
    /** @type {Response} */
    const image = await fetch(`${app.base}/api/photos/${id}/image`);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/jpeg');
    assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), jpeg());
    assert.deepEqual((await call(`${app.base}/api/photos/mine`, { body: { device: DEVICES[0] } })).body, { photos: [{ id, status: 'approved' }] });
  } finally {
    await app.close();
    temp.done();
  }
});

test('the stored row keeps no IP and no raw device id; only the hash', async () => {
  /** @type {{dir: string, done: () => void}} */
  const temp = tempDir();
  /** @type {import('./helpers.js').Running} */
  const app = await start({ PHOTOS_DIR: temp.dir });
  try {
    assert.equal((await upload(app)).status, 201);
    /** @type {import('../src/photos-db.js').PhotoRow[]} */
    const rows = app.store.photos.list(['pending']);
    assert.equal(rows.length, 1);
    assert.ok(!JSON.stringify(rows).includes(DEVICES[0]));
    assert.ok(!JSON.stringify(rows).includes('127.0.0.1'));
    assert.ok(!Object.keys(rows[0]).some((key) => /ip|device/i.test(key)), 'no IP or device field in the row');
  } finally {
    await app.close();
    temp.done();
  }
});

test('refused uploads: no consent, EXIF left in, not an image, too large, bad venue; nothing is written', async () => {
  /** @type {{dir: string, done: () => void}} */
  const temp = tempDir();
  /** @type {import('./helpers.js').Running} */
  const app = await start({ PHOTOS_DIR: temp.dir });
  try {
    assert.deepEqual(await upload(app, { consent: false }).then((a) => [a.status, a.body.error]), [400, 'no_consent']);
    assert.deepEqual(await upload(app, { image: jpeg({ extra: [EXIF] }).toString('base64') }).then((a) => [a.status, a.body.error]), [400, 'has_metadata']);
    assert.deepEqual(await upload(app, { image: Buffer.from('GIF89a000000').toString('base64') }).then((a) => [a.status, a.body.error]), [415, 'not_image']);
    assert.deepEqual(await upload(app, { venueId: 'bad' }).then((a) => [a.status, a.body.error]), [400, 'bad_venue']);
    /** @type {import('./helpers.js').Answer} */
    const huge = await upload(app, { image: Buffer.alloc(PHOTO_MAX_BYTES + 1024).toString('base64') });
    assert.equal(huge.status, 413);
    assert.equal((await call(`${app.base}/api/photos`, { raw: 'x'.repeat(10), headers: { 'content-type': 'text/plain' } })).status, 415);
    assert.deepEqual(readdirSync(temp.dir), [], 'no file was written');
    assert.equal((await call(`${app.base}/api/photos?venue=nope`)).status, 400);
    assert.equal((await call(`${app.base}/api/photos/zzz/image`)).status, 404);
    assert.equal((await call(`${app.base}/api/photos`, { method: 'PUT' })).status, 405);
  } finally {
    await app.close();
    temp.done();
  }
});

test('rate limits: per device per day, and per IP per day across devices', async () => {
  /** @type {{dir: string, done: () => void}} */
  const temp = tempDir();
  /** @type {import('./helpers.js').Running} */
  const app = await start({ PHOTOS_DIR: temp.dir, PHOTOS_PER_DEVICE_DAY: '2', PHOTOS_PER_IP_DAY: '3' });
  try {
    assert.equal((await upload(app)).status, 201);
    assert.equal((await upload(app)).status, 201);
    /** @type {import('./helpers.js').Answer} */
    const third = await upload(app);
    assert.equal(third.status, 429, 'a third photo from the same device the same day');
    assert.ok(Number(third.headers.get('retry-after')) > 0);
    assert.equal((await upload(app, { device: DEVICES[1] })).status, 429, 'the IP has used its three requests');
    app.clock.now = new Date(app.clock.now.getTime() + 25 * 3600000);
    assert.equal((await upload(app, { device: DEVICES[1] })).status, 201, 'a new day');
  } finally {
    await app.close();
    temp.done();
  }
});

test('举报: one per device, two devices hide an approved photo until a moderator decides; reject deletes the file', async () => {
  /** @type {{dir: string, done: () => void}} */
  const temp = tempDir();
  /** @type {import('./helpers.js').Running} */
  const app = await start({ PHOTOS_DIR: temp.dir });
  try {
    /** @type {string} */
    const id = (await upload(app)).body.id;
    /** @type {import('../scripts/moderate-photos.js').Context} */
    const context = { store: app.store, now: () => app.clock.now, print: () => {} };
    run(['approve', id], context);
    /** @type {string} */
    const url = `${app.base}/api/photos/${id}/report`;
    assert.deepEqual(await call(url, { body: { device: DEVICES[1] } }).then((a) => [a.status, a.body.hidden]), [201, false]);
    assert.deepEqual(await call(url, { body: { device: DEVICES[1] } }).then((a) => [a.status, a.body.hidden]), [200, false], 'the same device again counts once');
    assert.equal((await call(`${app.base}/api/photos?venue=n123`)).body.photos.length, 1, 'one report does not hide it');
    assert.deepEqual(await call(url, { body: { device: DEVICES[2] } }).then((a) => [a.status, a.body.hidden]), [201, true]);
    assert.equal((await call(`${app.base}/api/photos?venue=n123`)).body.photos.length, 0, 'hidden after two devices');
    assert.equal((await fetch(`${app.base}/api/photos/${id}/image`)).status, 404);
    /** @type {string[]} */
    const lines = [];
    run(['list'], { ...context, print: (line) => lines.push(line) });
    assert.match(lines.join('\n'), new RegExp(`${id}  hidden .*reports=2`));
    run(['approve', id], context);
    assert.equal((await call(`${app.base}/api/photos?venue=n123`)).body.photos.length, 1, 'approved again');
    assert.equal(app.store.photos.get(id)?.reports, 0, 'its reports are cleared');
    assert.equal((await call(`${app.base}/api/photos/aaaaaaaaaaaaaaaaaaaaaaaa/report`, { body: { device: DEVICES[1] } })).status, 404);
    assert.equal((await call(url, { body: { device: 'x' } })).status, 400);

    assert.equal(run(['reject', id], context), 0);
    assert.deepEqual(readdirSync(temp.dir), [], 'the file of a rejected photo is deleted at once');
    assert.equal((await call(`${app.base}/api/photos?venue=n123`)).body.photos.length, 0);
    assert.equal(run(['reject', id], context), 1);
    assert.equal(run(['show', 'nope'], context), 1);
    assert.equal(run(['list', 'weird'], context), 1);
    app.clock.now = new Date(app.clock.now.getTime() + (REJECTED_KEEP_DAYS + 1) * 86400000);
    assert.equal(app.store.photos.purge(app.clock.now), 1);
    assert.equal(app.store.photos.get(id), null);
  } finally {
    await app.close();
    temp.done();
  }
});

test('a pending photo reported is kept for the moderator and stays unlisted', async () => {
  /** @type {{dir: string, done: () => void}} */
  const temp = tempDir();
  /** @type {import('./helpers.js').Running} */
  const app = await start({ PHOTOS_DIR: temp.dir });
  try {
    /** @type {string} */
    const id = (await upload(app)).body.id;
    await call(`${app.base}/api/photos/${id}/report`, { body: { device: DEVICES[1] } });
    await call(`${app.base}/api/photos/${id}/report`, { body: { device: DEVICES[2] } });
    assert.equal(app.store.photos.get(id)?.status, 'pending');
    assert.equal(app.store.photos.get(id)?.reports, 2);
  } finally {
    await app.close();
    temp.done();
  }
});
