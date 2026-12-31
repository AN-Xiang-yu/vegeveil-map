/**
 * The file of approved owner corrections (OVERRIDES_FILE, owner-overrides.json by default): written only by the
 * moderation script (scripts/moderate.js) when a moderator approves a correction, read by GET /api/overrides, which
 * the app applies on top of the venue data with the label 店家提供 · <date>. The server reads the file again when it
 * changed on disk, so an approval shows without a restart.
 *
 * The file: {"updatedAt": "<ISO time>", "venues": {"n123": {"at": "2027-01-19", "ref": 4, "hours": "Mo 12:00-14:30;
 * ...", "closures": [{"from": "2027-08-01", "to": "2027-08-20"}], "phone": "...", "website": "...",
 * "offer": {"level": "vegan", "dishes": ["..."]}}}}. It holds no email and nothing about the sender.
 */

/**
 * @typedef {import('./reports.js').Override} Override
 * @typedef {{updatedAt: string | null, venues: Record<string, Override>}} OverridesFile
 * @typedef {{body: string, etag: string, stamp: string}} ServedOverrides The text served, its strong ETag and the
 *   identity of the file it was read from: inode, size and modification time ('' when there is no file). The inode
 *   matters because writes replace the file by rename, and two writes in the same millisecond keep the same mtime.
 */

import { readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';

/**
 * Read the overrides file; a missing or broken file gives an empty one.
 * @param {string} path The file.
 * @returns {OverridesFile} The content.
 */
export function readOverrides(path) {
  try {
    /** @type {unknown} */
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      /** @type {Record<string, unknown>} */
      const file = /** @type {Record<string, unknown>} */ (value);
      if (file.venues && typeof file.venues === 'object' && !Array.isArray(file.venues)) {
        return { updatedAt: typeof file.updatedAt === 'string' ? file.updatedAt : null, venues: /** @type {Record<string, Override>} */ (file.venues) };
      }
    }
  } catch {
    /* no file yet, or one that cannot be read: nothing approved */
  }
  return { updatedAt: null, venues: {} };
}

/**
 * Write the overrides file in one step (a temporary file renamed over it), so the server never reads half a file.
 * @param {string} path The file.
 * @param {OverridesFile} file The content.
 * @returns {void}
 */
export function writeOverrides(path, file) {
  /** @type {string} */
  const temp = `${path}.tmp`;
  writeFileSync(temp, `${JSON.stringify(file, null, 1)}\n`);
  renameSync(temp, path);
}

/**
 * Put an approved correction in the file: its fields replace the same fields of an earlier approval for the venue,
 * the others stay.
 * @param {string} path The file.
 * @param {string} venue The venue id.
 * @param {Override} override The override of the correction.
 * @param {Date} at The time of the approval.
 * @returns {Override} The venue's override after the merge.
 */
export function mergeOverride(path, venue, override, at) {
  /** @type {OverridesFile} */
  const file = readOverrides(path);
  /** @type {Override} */
  const merged = { ...(file.venues[venue] || {}), ...override };
  file.venues[venue] = merged;
  file.updatedAt = at.toISOString();
  writeOverrides(path, file);
  return merged;
}

/**
 * Take a venue out of the file (a correction that turned out wrong, or a place that closed).
 * @param {string} path The file.
 * @param {string} venue The venue id.
 * @param {Date} at The time of the change.
 * @returns {boolean} True when the venue was in the file.
 */
export function dropOverride(path, venue, at) {
  /** @type {OverridesFile} */
  const file = readOverrides(path);
  if (!file.venues[venue]) return false;
  delete file.venues[venue];
  file.updatedAt = at.toISOString();
  writeOverrides(path, file);
  return true;
}

/**
 * Make the reader GET /api/overrides uses: it keeps the served text and reads the file again only when the file
 * was replaced or changed (inode, size or modification time).
 * @param {string} path The file.
 * @returns {() => ServedOverrides} Gives the text to serve now.
 */
export function createOverridesReader(path) {
  /** @type {ServedOverrides | null} */
  let served = null;
  return () => {
    /** @type {number} */
    let stamp = '';
    try {
      /** @type {import('node:fs').Stats} */
      const stats = statSync(path);
      stamp = `${stats.ino}:${stats.size}:${stats.mtimeMs}`;
    } catch {
      stamp = '';
    }
    if (served && served.stamp === stamp) return served;
    /** @type {string} */
    const body = JSON.stringify(readOverrides(path));
    served = { body, etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`, stamp };
    return served;
  };
}
