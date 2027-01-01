/**
 * The store of the server: one SQLite file through node:sqlite (built into Node 22.5 and later, no package). It
 * holds three tables and nothing that names a person: feedback notes (venue id, issue codes, the typed words, the time,
 * the app version, a day-salted IP hash), community checks (venue id, question, hashed device id, answer, time), and the
 * count of PRIM calls per day (so the poller keeps pacing PRIM's quota across restarts).
 */

/**
 * @typedef {import('./rules.js').FeedbackInput} FeedbackInput
 * @typedef {{venue: string, total: number, issues: Record<string, number>, last: string | null}} FeedbackSummary
 *   Counts of the feedback notes kept for a venue ('' for notes about the app), per issue, and the newest time.
 * @typedef {{yes: number, no: number, confirmed: 'yes' | 'no' | null, last: string | null}} QuestionTally The
 *   devices whose latest answer in the window is yes or no, the confirmed answer (null when none) and the newest time.
 * @typedef {{venue: string, needed: number, windowDays: number, open: QuestionTally, veg: QuestionTally}} CheckSummary
 * @typedef {{feedback: number, checks: number}} Purged How many rows a purge removed.
 * @typedef {{addFeedback: (note: FeedbackInput, ipHash: string, at: Date) => number,
 *   feedbackSummary: (venue: string) => FeedbackSummary,
 *   setAnswer: (venue: string, question: string, device: string, answer: 'yes' | 'no' | null, at: Date) => void,
 *   checkSummary: (venue: string, now: Date) => CheckSummary, purge: (now: Date) => Purged, ping: () => boolean,
 *   primCalls: (day: string) => {global: number, stop: number}, addPrimCall: (day: string, kind: 'global' | 'stop')
 *   => void, close: () => void, reports: import('./reports-db.js').ReportsStore,
 *   photos: import('./photos-db.js').PhotosStore}} Store The store; reports holds the user reports and the owners'
 *   corrections (src/reports-db.js), purged by reports.purge(); photos the dish photos (src/photos-db.js).
 */

import { DatabaseSync } from 'node:sqlite';
import { FEEDBACK_ISSUES, CONFIRMS_NEEDED } from './rules.js';
import { openReports } from './reports-db.js';
import { openPhotos } from './photos-db.js';

/**
 * One day in milliseconds.
 * @type {number}
 */
const DAY_MS = 86400000;
/**
 * The tables and indexes, created when missing.
 * @type {string}
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  venue TEXT NOT NULL,
  issues TEXT NOT NULL,
  note TEXT NOT NULL,
  created TEXT NOT NULL,
  app_version TEXT NOT NULL,
  ip_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_venue ON feedback (venue);
CREATE INDEX IF NOT EXISTS feedback_created ON feedback (created);
CREATE TABLE IF NOT EXISTS checks (
  venue TEXT NOT NULL,
  question TEXT NOT NULL,
  device_hash TEXT NOT NULL,
  answer TEXT NOT NULL CHECK (answer IN ('yes', 'no')),
  at TEXT NOT NULL,
  PRIMARY KEY (venue, question, device_hash)
);
CREATE INDEX IF NOT EXISTS checks_at ON checks (at);
CREATE TABLE IF NOT EXISTS prim_calls (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (day, kind)
);
`;

/**
 * Decide the confirmed answer of one question from the device counts: an answer is confirmed when at least
 * CONFIRMS_NEEDED devices gave it and more devices gave it than gave the other answer.
 * @param {number} yes Devices that said yes.
 * @param {number} no Devices that said no.
 * @returns {'yes' | 'no' | null} The confirmed answer, or null.
 */
export function confirmedAnswer(yes, no) {
  if (yes >= CONFIRMS_NEEDED && yes > no) return 'yes';
  if (no >= CONFIRMS_NEEDED && no > yes) return 'no';
  return null;
}

/**
 * Open (or create) the store.
 * @param {string} path The SQLite file, or ':memory:' for tests.
 * @param {{checkWindowDays: number, feedbackRetentionDays: number, photosDir?: string}} options The recency window of checks and how long
 *   feedback is kept, in days, and the folder of the dish photos (PHOTOS_DIR).
 * @returns {Store} The store.
 */
export function openStore(path, options) {
  /** @type {DatabaseSync} */
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  /** @type {import('node:sqlite').StatementSync} */
  const insertFeedback = db.prepare('INSERT INTO feedback (venue, issues, note, created, app_version, ip_hash) VALUES (?, ?, ?, ?, ?, ?)');
  /** @type {import('node:sqlite').StatementSync} */
  const feedbackRows = db.prepare('SELECT issues, created FROM feedback WHERE venue = ?');
  /** @type {import('node:sqlite').StatementSync} */
  const upsertAnswer = db.prepare('INSERT INTO checks (venue, question, device_hash, answer, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (venue, question, device_hash) DO UPDATE SET answer = excluded.answer, at = excluded.at');
  /** @type {import('node:sqlite').StatementSync} */
  const deleteAnswer = db.prepare('DELETE FROM checks WHERE venue = ? AND question = ? AND device_hash = ?');
  /** @type {import('node:sqlite').StatementSync} */
  const tallyRows = db.prepare('SELECT question, answer, COUNT(*) AS n, MAX(at) AS last FROM checks WHERE venue = ? AND at >= ? GROUP BY question, answer');
  /** @type {import('node:sqlite').StatementSync} */
  const purgeFeedback = db.prepare('DELETE FROM feedback WHERE created < ?');
  /** @type {import('node:sqlite').StatementSync} */
  const purgeChecks = db.prepare('DELETE FROM checks WHERE at < ?');
  /** @type {import('node:sqlite').StatementSync} */
  const primCallRows = db.prepare('SELECT kind, n FROM prim_calls WHERE day = ?');
  /** @type {import('node:sqlite').StatementSync} */
  const addPrimCallRow = db.prepare('INSERT INTO prim_calls (day, kind, n) VALUES (?, ?, 1) ON CONFLICT (day, kind) DO UPDATE SET n = n + 1');
  /** @type {import('node:sqlite').StatementSync} */
  const purgePrimCalls = db.prepare('DELETE FROM prim_calls WHERE day < ?');
  /** @type {string} */
  let lastCallDay = '';

  /**
   * Keep one valid feedback note.
   * @param {FeedbackInput} note The validated note.
   * @param {string} hashedIp The day-salted IP hash.
   * @param {Date} at The time of the request.
   * @returns {number} The new row id.
   */
  function addFeedback(note, hashedIp, at) {
    /** @type {import('node:sqlite').StatementResultingChanges} */
    const result = insertFeedback.run(note.venue, note.issues.join(','), note.note, at.toISOString(), note.appVersion, hashedIp);
    return Number(result.lastInsertRowid);
  }

  /**
   * Count the feedback notes of a venue, per issue; no words and no hashes leave the store this way.
   * @param {string} venue The venue id, or '' for notes about the app.
   * @returns {FeedbackSummary} The counts.
   */
  function feedbackSummary(venue) {
    /** @type {Record<string, number>} */
    const issues = Object.fromEntries(FEEDBACK_ISSUES.map((code) => [code, 0]));
    /** @type {Array<Record<string, unknown>>} */
    const rows = /** @type {Array<Record<string, unknown>>} */ (feedbackRows.all(venue));
    /** @type {string | null} */
    let last = null;
    for (const row of rows) {
      for (const code of String(row.issues).split(',')) if (code in issues) issues[code] += 1;
      if (last === null || String(row.created) > last) last = String(row.created);
    }
    return { venue, total: rows.length, issues, last };
  }

  /**
   * Save, change or take back one device's answer to one question.
   * @param {string} venue The venue id.
   * @param {string} question 'open' or 'veg'.
   * @param {string} device The hashed device id.
   * @param {'yes' | 'no' | null} answer The answer, or null to take it back.
   * @param {Date} at The time of the answer.
   * @returns {void}
   */
  function setAnswer(venue, question, device, answer, at) {
    if (answer === null) deleteAnswer.run(venue, question, device);
    else upsertAnswer.run(venue, question, device, answer, at.toISOString());
  }

  /**
   * Pool the answers of all devices for a venue inside the recency window.
   * @param {string} venue The venue id.
   * @param {Date} now The current time.
   * @returns {CheckSummary} The tallies of both questions.
   */
  function checkSummary(venue, now) {
    /** @type {string} */
    const since = new Date(now.getTime() - options.checkWindowDays * DAY_MS).toISOString();
    /** @type {Record<string, {yes: number, no: number, last: string | null}>} */
    const counts = { open: { yes: 0, no: 0, last: null }, veg: { yes: 0, no: 0, last: null } };
    for (const row of /** @type {Array<Record<string, unknown>>} */ (tallyRows.all(venue, since))) {
      /** @type {{yes: number, no: number, last: string | null} | undefined} */
      const entry = counts[String(row.question)];
      if (!entry) continue;
      entry[/** @type {'yes' | 'no'} */ (String(row.answer))] = Number(row.n);
      if (entry.last === null || String(row.last) > entry.last) entry.last = String(row.last);
    }
    /**
     * Turn the counts of one question into its tally.
     * @param {{yes: number, no: number, last: string | null}} entry The counts.
     * @returns {QuestionTally} The tally.
     */
    function tally(entry) {
      return { yes: entry.yes, no: entry.no, confirmed: confirmedAnswer(entry.yes, entry.no), last: entry.last };
    }
    return { venue, needed: CONFIRMS_NEEDED, windowDays: options.checkWindowDays, open: tally(counts.open), veg: tally(counts.veg) };
  }

  /**
   * Delete feedback older than the retention time and answers older than the recency window.
   * @param {Date} now The current time.
   * @returns {Purged} How many rows went.
   */
  function purge(now) {
    /** @type {string} */
    const feedbackBefore = new Date(now.getTime() - options.feedbackRetentionDays * DAY_MS).toISOString();
    /** @type {string} */
    const checksBefore = new Date(now.getTime() - options.checkWindowDays * DAY_MS).toISOString();
    return {
      feedback: Number(purgeFeedback.run(feedbackBefore).changes),
      checks: Number(purgeChecks.run(checksBefore).changes),
    };
  }

  /**
   * Tell whether the database answers.
   * @returns {boolean} True when a trivial query works.
   */
  function ping() {
    try {
      return Boolean(db.prepare('SELECT 1 AS ok').get());
    } catch {
      return false;
    }
  }

  /**
   * Give the PRIM calls counted on a day, so the poller's count survives a restart.
   * @param {string} day The UTC day, YYYY-MM-DD.
   * @returns {{global: number, stop: number}} The counts.
   */
  function primCalls(day) {
    /** @type {{global: number, stop: number}} */
    const counts = { global: 0, stop: 0 };
    for (const row of primCallRows.all(day)) {
      if (row.kind === 'global' || row.kind === 'stop') counts[/** @type {'global' | 'stop'} */ (row.kind)] = Number(row.n);
    }
    return counts;
  }

  /**
   * Count one PRIM call, and forget the days older than a week.
   * @param {string} day The UTC day, YYYY-MM-DD.
   * @param {'global' | 'stop'} kind Which PRIM service.
   * @returns {void}
   */
  function addPrimCall(day, kind) {
    addPrimCallRow.run(day, kind);
    if (day !== lastCallDay) {
      lastCallDay = day;
      purgePrimCalls.run(new Date(Date.parse(`${day}T00:00:00Z`) - 7 * DAY_MS).toISOString().slice(0, 10));
    }
  }

  /**
   * Close the database.
   * @returns {void}
   */
  function close() {
    db.close();
  }

  /** @type {import('./reports-db.js').ReportsStore} */
  const reports = openReports(db);
  /** @type {import('./photos-db.js').PhotosStore} */
  const photos = openPhotos(db, options.photosDir || 'photos');

  return { addFeedback, feedbackSummary, setAnswer, checkSummary, purge, ping, primCalls, addPrimCall, close, reports, photos };
}
