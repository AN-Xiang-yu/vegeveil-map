/**
 * The table of the dish photos, in the same SQLite file as the rest (src/db.js opens it and hands the connection
 * here), and the image files in PHOTOS_DIR. A row keeps the venue, the status, the upload time, the dish name and
 * the 是素的吗 answer the uploader chose to give, the image's type, size and pixel size, and the hash of the app's
 * random device id; nothing else about the uploader (no IP, no name, no place, no camera: the image carries no
 * metadata, src/photos.js). Reports keep the photo and the reporting device's hash, one per device.
 *
 * Status: pending (new, shown only on the uploader's own device, from its own copy), approved (public), hidden
 * (approved, then reported by REPORTS_TO_HIDE devices: out of the public list until a moderator decides again),
 * rejected (its file is deleted at once; the row is kept REJECTED_KEEP_DAYS, then deleted).
 */

/**
 * @typedef {import('./photos.js').PhotoInput} PhotoInput
 * @typedef {'pending' | 'approved' | 'hidden' | 'rejected'} PhotoStatus
 * @typedef {{id: string, venue: string, status: PhotoStatus, created: string, dish: string, veg: string, mime: string,
 *   bytes: number, width: number, height: number, reports: number, decided: string}} PhotoRow One stored photo.
 * @typedef {{id: string, date: string, dish: string, veg: string, width: number, height: number, licence: string}}
 *   PublicPhoto What the public list shows of an approved photo (never the device hash).
 * @typedef {{id: string, status: PhotoStatus}} MinePhoto One of a device's own uploads and where it stands.
 * @typedef {'added' | 'again' | 'hidden' | 'missing'} ReportOutcome What a report did.
 * @typedef {{add: (input: PhotoInput, mime: string, width: number, height: number, deviceHash: string, at: Date) => string,
 *   approved: (venue: string) => PublicPhoto[], mine: (deviceHash: string) => MinePhoto[], get: (id: string) => PhotoRow | null,
 *   list: (statuses: PhotoStatus[]) => PhotoRow[], report: (id: string, deviceHash: string, at: Date) => ReportOutcome,
 *   decide: (id: string, status: 'approved' | 'rejected', at: Date) => boolean, filePath: (row: PhotoRow) => string,
 *   purge: (now: Date) => number}} PhotosStore
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { extensionOf, PHOTO_LICENCE, REPORTS_TO_HIDE } from './photos.js';

/**
 * One day in milliseconds.
 * @type {number}
 */
const DAY_MS = 86400000;
/**
 * How long the row of a rejected photo is kept after the decision, in days (its file is deleted at once).
 * @type {number}
 */
export const REJECTED_KEEP_DAYS = 30;
/**
 * The tables and indexes, created when missing.
 * @type {string}
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS photos (
  id TEXT PRIMARY KEY,
  venue TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'hidden', 'rejected')),
  created TEXT NOT NULL,
  decided TEXT NOT NULL DEFAULT '',
  dish TEXT NOT NULL DEFAULT '',
  veg TEXT NOT NULL DEFAULT 'unsure',
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  device_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS photos_venue ON photos (venue, status, created);
CREATE INDEX IF NOT EXISTS photos_status ON photos (status, created);
CREATE INDEX IF NOT EXISTS photos_device ON photos (device_hash, created);
CREATE TABLE IF NOT EXISTS photo_reports (
  photo TEXT NOT NULL,
  device_hash TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (photo, device_hash)
);
`;

/**
 * Open the photo table on a connection, with the folder of the image files.
 * @param {import('node:sqlite').DatabaseSync} db The open database.
 * @param {string} dir The folder of the image files (made at the first upload).
 * @returns {PhotosStore} The store.
 */
export function openPhotos(db, dir) {
  db.exec(SCHEMA);
  /** @type {import('node:sqlite').StatementSync} */
  const insert = db.prepare('INSERT INTO photos (id, venue, status, created, dish, veg, mime, bytes, width, height, device_hash) VALUES (?, ?, \'pending\', ?, ?, ?, ?, ?, ?, ?, ?)');
  /** @type {import('node:sqlite').StatementSync} */
  const approvedRows = db.prepare('SELECT id, created, dish, veg, width, height FROM photos WHERE venue = ? AND status = \'approved\' ORDER BY created DESC LIMIT 60');
  /** @type {import('node:sqlite').StatementSync} */
  const mineRows = db.prepare('SELECT id, status FROM photos WHERE device_hash = ? ORDER BY created DESC LIMIT 200');
  /** @type {import('node:sqlite').StatementSync} */
  const oneRow = db.prepare('SELECT p.*, (SELECT COUNT(*) FROM photo_reports r WHERE r.photo = p.id) AS reports FROM photos p WHERE id = ?');
  /** @type {import('node:sqlite').StatementSync} */
  const insertReport = db.prepare('INSERT OR IGNORE INTO photo_reports (photo, device_hash, at) VALUES (?, ?, ?)');
  /** @type {import('node:sqlite').StatementSync} */
  const countReports = db.prepare('SELECT COUNT(*) AS n FROM photo_reports WHERE photo = ?');
  /** @type {import('node:sqlite').StatementSync} */
  const setStatus = db.prepare('UPDATE photos SET status = ?, decided = ? WHERE id = ?');
  /** @type {import('node:sqlite').StatementSync} */
  const clearReports = db.prepare('DELETE FROM photo_reports WHERE photo = ?');
  /** @type {import('node:sqlite').StatementSync} */
  const oldRejected = db.prepare('SELECT id FROM photos WHERE status = \'rejected\' AND decided < ?');
  /** @type {import('node:sqlite').StatementSync} */
  const deleteRow = db.prepare('DELETE FROM photos WHERE id = ?');

  /**
   * Turn a database row into a PhotoRow.
   * @param {Record<string, any>} row The row.
   * @returns {PhotoRow} The photo.
   */
  function rowOf(row) {
    return { id: String(row.id), venue: String(row.venue), status: /** @type {PhotoStatus} */ (row.status), created: String(row.created), dish: String(row.dish), veg: String(row.veg), mime: String(row.mime), bytes: Number(row.bytes), width: Number(row.width), height: Number(row.height), reports: Number(row.reports || 0), decided: String(row.decided || '') };
  }

  /**
   * Give the path of a photo's file.
   * @param {PhotoRow} row The photo.
   * @returns {string} The path inside the folder.
   */
  function filePath(row) {
    return path.join(dir, `${row.id}.${extensionOf(row.mime)}`);
  }

  /**
   * Keep a new photo as pending: write its file (through a temporary name), then its row.
   * @param {PhotoInput} input The checked upload.
   * @param {string} mime Its type, from its bytes.
   * @param {number} width Its width in pixels.
   * @param {number} height Its height in pixels.
   * @param {string} deviceHash The hash of the uploader's device id.
   * @param {Date} at The time of the upload.
   * @returns {string} The new photo's id (random, not guessable).
   */
  function add(input, mime, width, height, deviceHash, at) {
    /** @type {string} */
    const id = randomBytes(12).toString('hex');
    /** @type {string} */
    const target = path.join(dir, `${id}.${extensionOf(mime)}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${target}.part`, input.bytes);
    renameSync(`${target}.part`, target);
    try {
      insert.run(id, input.venue, at.toISOString(), input.dish, input.veg, mime, input.bytes.length, width, height, deviceHash);
    } catch (error) {
      rmSync(target, { force: true });
      throw error;
    }
    return id;
  }

  /**
   * Give the approved photos of a venue, newest first, as the public list shows them.
   * @param {string} venue The venue.
   * @returns {PublicPhoto[]} The photos.
   */
  function approved(venue) {
    return approvedRows.all(venue).map((row) => ({ id: String(row.id), date: String(row.created).slice(0, 10), dish: String(row.dish), veg: String(row.veg), width: Number(row.width), height: Number(row.height), licence: PHOTO_LICENCE }));
  }

  /**
   * Give a device's own uploads and their status (the app shows its pending ones from its own copy).
   * @param {string} deviceHash The device's hash.
   * @returns {MinePhoto[]} Its photos, newest first.
   */
  function mine(deviceHash) {
    return mineRows.all(deviceHash).map((row) => ({ id: String(row.id), status: /** @type {PhotoStatus} */ (row.status) }));
  }

  /**
   * Give one photo.
   * @param {string} id The photo's id.
   * @returns {PhotoRow | null} The photo, or null.
   */
  function get(id) {
    /** @type {Record<string, any> | undefined} */
    const row = /** @type {Record<string, any> | undefined} */ (oneRow.get(id));
    return row ? rowOf(row) : null;
  }

  /**
   * Give the photos in some statuses, oldest first (the moderation queue).
   * @param {PhotoStatus[]} statuses The statuses.
   * @returns {PhotoRow[]} The photos.
   */
  function list(statuses) {
    /** @type {string} */
    const marks = statuses.map(() => '?').join(', ');
    return db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM photo_reports r WHERE r.photo = p.id) AS reports FROM photos p WHERE status IN (${marks}) ORDER BY created`).all(...statuses).map(rowOf);
  }

  /**
   * Keep one device's report of a photo; REPORTS_TO_HIDE distinct devices hide an approved photo until a moderator
   * decides again.
   * @param {string} id The photo's id.
   * @param {string} deviceHash The reporting device's hash.
   * @param {Date} at The time of the report.
   * @returns {ReportOutcome} added, again (this device had reported it already), hidden (this report hid it), missing.
   */
  function report(id, deviceHash, at) {
    /** @type {PhotoRow | null} */
    const row = get(id);
    if (!row || row.status === 'rejected') return 'missing';
    /** @type {number | bigint} */
    const changes = insertReport.run(id, deviceHash, at.toISOString()).changes;
    if (!Number(changes)) return 'again';
    /** @type {number} */
    const n = Number(/** @type {{n: number}} */ (countReports.get(id)).n);
    if (row.status === 'approved' && n >= REPORTS_TO_HIDE) {
      setStatus.run('hidden', at.toISOString(), id);
      return 'hidden';
    }
    return 'added';
  }

  /**
   * Approve or reject a photo (pending, or hidden after reports). Rejecting deletes its file at once; approving a
   * hidden photo clears its reports.
   * @param {string} id The photo's id.
   * @param {'approved' | 'rejected'} status The decision.
   * @param {Date} at The time of the decision.
   * @returns {boolean} True when the photo was there to decide.
   */
  function decide(id, status, at) {
    /** @type {PhotoRow | null} */
    const row = get(id);
    if (!row || row.status === 'rejected') return false;
    setStatus.run(status, at.toISOString(), id);
    if (status === 'rejected') rmSync(filePath(row), { force: true });
    else clearReports.run(id);
    return true;
  }

  /**
   * Delete the rows of photos rejected more than REJECTED_KEEP_DAYS ago (their files are already gone).
   * @param {Date} now The current time.
   * @returns {number} Rows deleted.
   */
  function purge(now) {
    /** @type {string} */
    const before = new Date(now.getTime() - REJECTED_KEEP_DAYS * DAY_MS).toISOString();
    /** @type {number} */
    let n = 0;
    for (const row of oldRejected.all(before)) {
      deleteRow.run(String(row.id));
      clearReports.run(String(row.id));
      n += 1;
    }
    return n;
  }

  return { add, approved, mine, get, list, report, decide, filePath, purge };
}
