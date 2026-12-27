/**
 * The two one-way hashes the server stores instead of identifiers. An IP address is hashed with a salt that changes
 * every UTC day, so the same address gives unrelated hashes on two days and cannot be followed over time. A device id
 * (a random text the app made up, not tied to a person) is hashed with a fixed salt, because the 2-person rule must
 * recognise the same device for the whole recency window.
 */

import { createHmac } from 'node:crypto';

/**
 * Give the UTC day of a moment, as YYYY-MM-DD.
 * @param {Date} at The moment.
 * @returns {string} The day.
 */
export function utcDay(at) {
  return at.toISOString().slice(0, 10);
}

/**
 * Hash a text with HMAC-SHA-256 and keep the first 32 hex characters (128 bits).
 * @param {string} key The key.
 * @param {string} text The text.
 * @returns {string} The hex hash.
 */
function hmac(key, text) {
  return createHmac('sha256', key).update(text).digest('hex').slice(0, 32);
}

/**
 * Hash an IP address with the salt of its day.
 * @param {string} secret The server secret (HASH_SECRET).
 * @param {string} ip The address.
 * @param {Date} at The moment of the request; its UTC day picks the salt.
 * @returns {string} The hash; the address itself is never kept.
 */
export function ipHash(secret, ip, at) {
  /** @type {string} */
  const salt = hmac(secret, `ip-salt:${utcDay(at)}`);
  return hmac(salt, ip);
}

/**
 * Hash a client-made device id with the fixed device salt.
 * @param {string} secret The server secret (HASH_SECRET).
 * @param {string} device The device id sent by the app.
 * @returns {string} The hash; the id itself is never kept.
 */
export function deviceHash(secret, device) {
  return hmac(secret, `device:${device}`);
}
