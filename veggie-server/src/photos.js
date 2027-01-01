/**
 * The rules of the dish photos people upload from a venue page, kept apart from the routes so they can be tested:
 * what an upload must carry (a real venue, the app's random device id, the consent to publish under CC BY-SA 4.0,
 * an optional dish name and an answer to "是素的吗"), and what the image bytes must be: JPEG, PNG or WebP by their
 * first bytes (never by what the client says), at most PHOTO_MAX_BYTES, at most PHOTO_MAX_SIDE pixels on a side, and
 * without any EXIF, XMP, IPTC or text block (the app re-encodes every photo through a canvas, which drops them; the
 * server checks again and refuses a file that still carries one, so no place, time or camera ever gets stored).
 */

/**
 * @typedef {'vegan' | 'veg' | 'unsure'} VegAnswer The answer to 是素的吗: 纯素, 素, 不确定.
 * @typedef {'image/jpeg' | 'image/png' | 'image/webp'} PhotoMime The image types taken.
 * @typedef {{venue: string, device: string, dish: string, veg: VegAnswer, bytes: Buffer}} PhotoInput A checked upload.
 * @typedef {{ok: true, value: PhotoInput} | {ok: false, error: string}} PhotoResult
 * @typedef {{ok: true, mime: PhotoMime, width: number, height: number} | {ok: false, error: string}} ImageResult
 * @typedef {{ok: true, device: string} | {ok: false, error: string}} DeviceResult
 */

import { isPlain, isVenueId, DEVICE_ID } from './rules.js';

/**
 * The largest image taken, in bytes (after base64 decoding). The app sends about 200 to 600 KB.
 * @type {number}
 */
export const PHOTO_MAX_BYTES = 2 * 1024 * 1024;
/**
 * The largest JSON body of an upload: the base64 image (4/3 of the bytes) and the few other fields.
 * @type {number}
 */
export const PHOTO_MAX_BODY = Math.ceil(PHOTO_MAX_BYTES * 4 / 3) + 4096;
/**
 * The longest side taken, in pixels (the app resizes to 1600).
 * @type {number}
 */
export const PHOTO_MAX_SIDE = 2048;
/**
 * The longest dish name, in characters.
 * @type {number}
 */
export const DISH_MAX = 60;
/**
 * The answers to 是素的吗, as the app sends them.
 * @type {VegAnswer[]}
 */
export const VEG_ANSWERS = ['vegan', 'veg', 'unsure'];
/**
 * The licence every shared photo is published under; the uploader agrees to it in the app before sending.
 * @type {string}
 */
export const PHOTO_LICENCE = 'CC-BY-SA-4.0';
/**
 * Distinct devices whose reports hide an approved photo until a moderator looks at it again.
 * @type {number}
 */
export const REPORTS_TO_HIDE = 2;

/**
 * Check one upload as sent by the app: {venueId, device, image (base64, with or without a data: prefix), dish?,
 * veg, consent: true}.
 * @param {unknown} body The decoded JSON body.
 * @returns {PhotoResult} The clean upload with the decoded bytes, or the code of the first problem.
 */
export function validatePhoto(body) {
  if (!isPlain(body)) return { ok: false, error: 'body_not_object' };
  /** @type {Record<string, unknown>} */
  const given = /** @type {Record<string, unknown>} */ (body);
  if (!isVenueId(given.venueId)) return { ok: false, error: 'bad_venue' };
  if (typeof given.device !== 'string' || !DEVICE_ID.test(given.device)) return { ok: false, error: 'bad_device' };
  if (given.consent !== true) return { ok: false, error: 'no_consent' };
  /** @type {unknown} */
  const veg = given.veg === undefined ? 'unsure' : given.veg;
  if (typeof veg !== 'string' || !VEG_ANSWERS.includes(/** @type {VegAnswer} */ (veg))) return { ok: false, error: 'bad_veg' };
  /** @type {unknown} */
  const dishGiven = given.dish === undefined || given.dish === null ? '' : given.dish;
  if (typeof dishGiven !== 'string') return { ok: false, error: 'bad_dish' };
  /** @type {string} */
  const dish = dishGiven.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim();
  if ([...dish].length > DISH_MAX) return { ok: false, error: 'dish_too_long' };
  if (typeof given.image !== 'string' || !given.image) return { ok: false, error: 'no_image' };
  /** @type {string} */
  const text = given.image.replace(/^data:image\/(jpeg|png|webp);base64,/, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return { ok: false, error: 'bad_base64' };
  if (text.length > Math.ceil(PHOTO_MAX_BYTES * 4 / 3) + 4) return { ok: false, error: 'too_large' };
  /** @type {Buffer} */
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length > PHOTO_MAX_BYTES) return { ok: false, error: 'too_large' };
  return { ok: true, value: { venue: /** @type {string} */ (given.venueId), device: given.device, dish, veg: /** @type {VegAnswer} */ (veg), bytes } };
}

/**
 * Check a body that only names a device ({device}), as for 举报 and for the list of one's own uploads.
 * @param {unknown} body The decoded JSON body.
 * @returns {DeviceResult} The device id, or the code of the problem.
 */
export function validateDevice(body) {
  if (!isPlain(body)) return { ok: false, error: 'body_not_object' };
  /** @type {unknown} */
  const device = /** @type {Record<string, unknown>} */ (body).device;
  if (typeof device !== 'string' || !DEVICE_ID.test(device)) return { ok: false, error: 'bad_device' };
  return { ok: true, device };
}

/**
 * Tell the type of an image from its first bytes.
 * @param {Buffer} bytes The file.
 * @returns {PhotoMime | null} The type, or null for anything else.
 */
export function sniffImage(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Read a JPEG's markers up to the image data: its size, and refuse any metadata segment (APP1 Exif or XMP, APP13
 * IPTC/Photoshop, comments).
 * @param {Buffer} bytes The JPEG file.
 * @returns {ImageResult} The size, or why it is refused.
 */
function checkJpeg(bytes) {
  /** @type {number} */
  let at = 2;
  /** @type {number} */
  let width = 0;
  /** @type {number} */
  let height = 0;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return { ok: false, error: 'bad_image' };
    /** @type {number} */
    const marker = bytes[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker === 0xd9 || marker === 0xda) break; /* end of image, or the image data starts: no more metadata */
    if (marker >= 0xd0 && marker <= 0xd7) { at += 2; continue; }
    /** @type {number} */
    const length = bytes.readUInt16BE(at + 2);
    if (length < 2 || at + 2 + length > bytes.length) return { ok: false, error: 'bad_image' };
    /** @type {Buffer} */
    const segment = bytes.subarray(at + 4, at + 2 + length);
    if (marker === 0xe1 || marker === 0xed || marker === 0xfe) return { ok: false, error: 'has_metadata' };
    if (marker >= 0xe2 && marker <= 0xef && /Exif|http:\/\/ns\.adobe\.com|Photoshop|IPTC/.test(segment.toString('latin1', 0, Math.min(40, segment.length)))) return { ok: false, error: 'has_metadata' };
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      if (segment.length >= 5) {
        height = segment.readUInt16BE(1);
        width = segment.readUInt16BE(3);
      }
    }
    at += 2 + length;
  }
  if (!width || !height) return { ok: false, error: 'bad_image' };
  return { ok: true, mime: 'image/jpeg', width, height };
}

/**
 * Read a PNG's chunks: its size, and refuse the metadata chunks (eXIf, tEXt, iTXt, zTXt, tIME).
 * @param {Buffer} bytes The PNG file.
 * @returns {ImageResult} The size, or why it is refused.
 */
function checkPng(bytes) {
  /** @type {number} */
  let at = 8;
  /** @type {number} */
  let width = 0;
  /** @type {number} */
  let height = 0;
  while (at + 8 <= bytes.length) {
    /** @type {number} */
    const length = bytes.readUInt32BE(at);
    /** @type {string} */
    const type = bytes.toString('latin1', at + 4, at + 8);
    if (at + 12 + length > bytes.length) return { ok: false, error: 'bad_image' };
    if (type === 'IHDR' && length >= 8) {
      width = bytes.readUInt32BE(at + 8);
      height = bytes.readUInt32BE(at + 12);
    }
    if (['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME'].includes(type)) return { ok: false, error: 'has_metadata' };
    if (type === 'IEND') break;
    at += 12 + length;
  }
  if (!width || !height) return { ok: false, error: 'bad_image' };
  return { ok: true, mime: 'image/png', width, height };
}

/**
 * Read a WebP's chunks: its size, and refuse the EXIF and XMP chunks.
 * @param {Buffer} bytes The WebP file.
 * @returns {ImageResult} The size, or why it is refused.
 */
function checkWebp(bytes) {
  /** @type {number} */
  let at = 12;
  /** @type {number} */
  let width = 0;
  /** @type {number} */
  let height = 0;
  while (at + 8 <= bytes.length) {
    /** @type {string} */
    const type = bytes.toString('latin1', at, at + 4);
    /** @type {number} */
    const length = bytes.readUInt32LE(at + 4);
    if (at + 8 + length > bytes.length) return { ok: false, error: 'bad_image' };
    /** @type {Buffer} */
    const chunk = bytes.subarray(at + 8, at + 8 + length);
    if (type === 'EXIF' || type === 'XMP ') return { ok: false, error: 'has_metadata' };
    if (type === 'VP8X' && chunk.length >= 10) {
      width = 1 + chunk.readUIntLE(4, 3);
      height = 1 + chunk.readUIntLE(7, 3);
    } else if (type === 'VP8 ' && chunk.length >= 10 && !width) {
      width = chunk.readUInt16LE(6) & 0x3fff;
      height = chunk.readUInt16LE(8) & 0x3fff;
    } else if (type === 'VP8L' && chunk.length >= 5 && !width) {
      /** @type {number} */
      const bits = chunk.readUInt32LE(1);
      width = (bits & 0x3fff) + 1;
      height = ((bits >> 14) & 0x3fff) + 1;
    }
    at += 8 + length + (length % 2);
  }
  if (!width || !height) return { ok: false, error: 'bad_image' };
  return { ok: true, mime: 'image/webp', width, height };
}

/**
 * Check the bytes of an uploaded image: a JPEG, PNG or WebP by its first bytes, not larger than PHOTO_MAX_SIDE on a
 * side, and without metadata.
 * @param {Buffer} bytes The file.
 * @returns {ImageResult} The type and size, or the code of the problem (not_image, bad_image, has_metadata, too_big).
 */
export function checkImage(bytes) {
  /** @type {PhotoMime | null} */
  const mime = sniffImage(bytes);
  if (!mime) return { ok: false, error: 'not_image' };
  /** @type {ImageResult} */
  const result = mime === 'image/jpeg' ? checkJpeg(bytes) : mime === 'image/png' ? checkPng(bytes) : checkWebp(bytes);
  if (!result.ok) return result;
  if (result.width > PHOTO_MAX_SIDE || result.height > PHOTO_MAX_SIDE) return { ok: false, error: 'too_big' };
  return result;
}

/**
 * Give the file name extension of an image type.
 * @param {string} mime The type.
 * @returns {string} jpg, png or webp.
 */
export function extensionOf(mime) {
  return mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
}
