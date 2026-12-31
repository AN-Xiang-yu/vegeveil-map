/**
 * The tables of the user reports and of the owners' corrections, in the same SQLite file as the rest (src/db.js
 * opens it and hands the connection here). Nothing in them names a person: a report keeps the venue, the kind, the
 * time, its Paris day, the short words of "hours wrong" and the hash of the app's random device id; an owner's
 * correction keeps the fields to change, a day-salted IP hash and, only until it is decided or 90 days old, the
 * contact email the owner chose to give for the check.
 */

/**
 * @typedef {import('./reports.js').ReportInput} ReportInput
 * @typedef {import('./reports.js').PublicSummary} PublicSummary
 * @typedef {import('./reports.js').OwnerInput} OwnerInput
 * @typedef {'pending' | 'approved' | 'rejected'} OwnerStatus
 * @typedef {{id: number, venue: string, update: OwnerInput, email: string, status: OwnerStatus, created: string,
 *   decided: string, reason: string}} OwnerRow One stored correction; email is '' once deleted or when not given.
 * @typedef {{venue: string, hours: number, phone: number, notes: string[], last: string}} QueueRow One venue of the
 *   moderation queue of reports: devices that said hours wrong, phone wrong, the words given, the newest time.
 * @typedef {{reports: number, emails: number, owner: number}} ReportsPurged Rows removed (reports, decided
 *   corrections) and emails deleted.
 * @typedef {{addReport: (report: ReportInput, deviceHash: string, at: Date) => void,
 *   summary: (venue: string, now: Date) => PublicSummary, allSummaries: (now: Date) => PublicSummary[],
 *   queue: (now: Date) => QueueRow[], addOwnerUpdate: (update: OwnerInput, ipHash: string, at: Date) => number,
 *   ownerUpdates: (status?: OwnerStatus) => OwnerRow[], ownerUpdate: (id: number) => OwnerRow | null,
 *   decide: (id: number, status: 'approved' | 'rejected', at: Date, reason?: string) => boolean,
 *   purge: (now: Date) => ReportsPurged}} ReportsStore
 */

import { parisDay, publicSummary, hasAnything, REPORT_RULES } from './reports.js';

/**
 * One day in milliseconds.
 * @type {number}
 */
const DAY_MS = 86400000;
/**
 * How long a contact email of an owner is kept at most, in days (it is deleted earlier, on approval or rejection).
 * @type {number}
 */
export const EMAIL_KEEP_DAYS = 90;
/**
 * How long a rejected correction is kept after the decision, in days (for a second look), before it is deleted.
 * @type {number}
 */
export const REJECTED_KEEP_DAYS = 30;
/**
 * How long a "closed today" report is kept, in days: it only ever shows on its own day.
 * @type {number}
 */
export const TODAY_KEEP_DAYS = 2;
/**
 * The tables and indexes, created when missing.
 * @type {string}
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS reports (
  venue TEXT NOT NULL,
  kind TEXT NOT NULL,
  device_hash TEXT NOT NULL,
  note TEXT NOT NULL,
  at TEXT NOT NULL,
  day TEXT NOT NULL,
  PRIMARY KEY (venue, kind, device_hash)
);
CREATE INDEX IF NOT EXISTS reports_at ON reports (at);
CREATE INDEX IF NOT EXISTS reports_day ON reports (kind, day);
CREATE TABLE IF NOT EXISTS owner_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  venue TEXT NOT NULL,
  payload TEXT NOT NULL,
  email TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  created TEXT NOT NULL,
  decided TEXT,
  reason TEXT NOT NULL DEFAULT '',
  ip_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS owner_updates_status ON owner_updates (status, created);
`;

/**
 * Give the time a number of days before a moment, as ISO text.
 * @param {Date} now The moment.
 * @param {number} days The days.
 * @returns {string} The earlier time.
 */
function daysBefore(now, days) {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

/**
 * Add the report tables to an open database and give their functions.
 * @param {import('node:sqlite').DatabaseSync} db The open database.
 * @returns {ReportsStore} The functions.
 */
export function openReports(db) {
  db.exec(SCHEMA);
  /** @type {import('node:sqlite').StatementSync} */
  const upsert = db.prepare('INSERT INTO reports (venue, kind, device_hash, note, at, day) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (venue, kind, device_hash) DO UPDATE SET note = excluded.note, at = excluded.at, day = excluded.day');
  /** @type {import('node:sqlite').StatementSync} */
  const dropOther = db.prepare('DELETE FROM reports WHERE venue = ? AND kind = ? AND device_hash = ?');
  /** @type {string} */
  const countsSql = `SELECT venue, kind, COUNT(*) AS n, MAX(at) AS last FROM reports
    WHERE ((kind = 'closed_today' AND day = ?) OR (kind = 'closed_forever' AND at >= ?) OR (kind IN ('veg_yes', 'veg_no') AND at >= ?))`;
  /** @type {import('node:sqlite').StatementSync} */
  const venueCounts = db.prepare(`${countsSql} AND venue = ? GROUP BY venue, kind`);
  /** @type {import('node:sqlite').StatementSync} */
  const allCounts = db.prepare(`SELECT * FROM (${countsSql} GROUP BY venue, kind)`);
  /** @type {string} */
  const infoSql = "SELECT venue, COUNT(DISTINCT device_hash) AS n FROM reports WHERE kind IN ('hours_wrong', 'phone_wrong') AND at >= ?";
  /** @type {import('node:sqlite').StatementSync} */
  const venueInfo = db.prepare(`${infoSql} AND venue = ? GROUP BY venue`);
  /** @type {import('node:sqlite').StatementSync} */
  const allInfo = db.prepare(`${infoSql} GROUP BY venue`);
  /** @type {import('node:sqlite').StatementSync} */
  const queueRows = db.prepare("SELECT venue, kind, note, at FROM reports WHERE kind IN ('hours_wrong', 'phone_wrong') AND at >= ? ORDER BY at DESC");
  /** @type {import('node:sqlite').StatementSync} */
  const insertOwner = db.prepare("INSERT INTO owner_updates (venue, payload, email, status, created, ip_hash) VALUES (?, ?, ?, 'pending', ?, ?)");
  /** @type {import('node:sqlite').StatementSync} */
  const ownerById = db.prepare('SELECT * FROM owner_updates WHERE id = ?');
  /** @type {import('node:sqlite').StatementSync} */
  const ownerAll = db.prepare('SELECT * FROM owner_updates ORDER BY id');
  /** @type {import('node:sqlite').StatementSync} */
  const ownerByStatus = db.prepare('SELECT * FROM owner_updates WHERE status = ? ORDER BY id');
  /** @type {import('node:sqlite').StatementSync} */
  const decideOwner = db.prepare("UPDATE owner_updates SET status = ?, decided = ?, reason = ?, email = NULL WHERE id = ? AND status = 'pending'");
  /** @type {import('node:sqlite').StatementSync} */
  const purgeToday = db.prepare("DELETE FROM reports WHERE kind = 'closed_today' AND at < ?");
  /** @type {import('node:sqlite').StatementSync} */
  const purgeReports = db.prepare("DELETE FROM reports WHERE kind <> 'closed_today' AND at < ?");
  /** @type {import('node:sqlite').StatementSync} */
  const purgeEmails = db.prepare('UPDATE owner_updates SET email = NULL WHERE email IS NOT NULL AND created < ?');
  /** @type {import('node:sqlite').StatementSync} */
  const purgeRejected = db.prepare("DELETE FROM owner_updates WHERE status = 'rejected' AND decided < ?");

  /**
   * Keep one device's report; the same device reporting the same thing again only moves its time, and a veg answer
   * replaces the device's opposite answer.
   * @param {ReportInput} report The valid report.
   * @param {string} hashed The hashed device id.
   * @param {Date} at The time of the report.
   * @returns {void}
   */
  function addReport(report, hashed, at) {
    if (report.kind === 'veg_yes') dropOther.run(report.venue, 'veg_no', hashed);
    if (report.kind === 'veg_no') dropOther.run(report.venue, 'veg_yes', hashed);
    upsert.run(report.venue, report.kind, hashed, report.note, at.toISOString(), parisDay(at));
  }

  /**
   * Turn count rows and info rows into public summaries, one per venue.
   * @param {Array<Record<string, unknown>>} rows The rows of the kind counts.
   * @param {Array<Record<string, unknown>>} info The rows of the hours-or-phone counts.
   * @param {string} day Today's Paris day.
   * @returns {Map<string, PublicSummary>} The summaries by venue.
   */
  function summarise(rows, info, day) {
    /** @type {Map<string, {today: {n: number, last: string}, gone: number, info: number, veg: {yes: number, no: number}}>} */
    const counts = new Map();
    /**
     * Give the counts of one venue, made when first needed.
     * @param {string} venue The venue id.
     * @returns {{today: {n: number, last: string}, gone: number, info: number, veg: {yes: number, no: number}}} Its counts.
     */
    function entry(venue) {
      /** @type {{today: {n: number, last: string}, gone: number, info: number, veg: {yes: number, no: number}} | undefined} */
      let found = counts.get(venue);
      if (!found) {
        found = { today: { n: 0, last: '' }, gone: 0, info: 0, veg: { yes: 0, no: 0 } };
        counts.set(venue, found);
      }
      return found;
    }
    for (const row of rows) {
      /** @type {{today: {n: number, last: string}, gone: number, info: number, veg: {yes: number, no: number}}} */
      const venue = entry(String(row.venue));
      /** @type {number} */
      const n = Number(row.n);
      if (row.kind === 'closed_today') venue.today = { n, last: String(row.last) };
      else if (row.kind === 'closed_forever') venue.gone = n;
      else if (row.kind === 'veg_yes') venue.veg.yes = n;
      else if (row.kind === 'veg_no') venue.veg.no = n;
    }
    for (const row of info) entry(String(row.venue)).info = Number(row.n);
    /** @type {Map<string, PublicSummary>} */
    const out = new Map();
    for (const [venue, tally] of counts) out.set(venue, publicSummary(venue, tally, day));
    return out;
  }

  /**
   * Give what the public may see of one venue's reports.
   * @param {string} venue The venue id.
   * @param {Date} now The current time.
   * @returns {PublicSummary} The summary (empty fields when nothing passed its threshold).
   */
  function summary(venue, now) {
    /** @type {string} */
    const day = parisDay(now);
    /** @type {string} */
    const window = daysBefore(now, REPORT_RULES.windowDays);
    /** @type {Map<string, PublicSummary>} */
    const found = summarise(
      /** @type {Array<Record<string, unknown>>} */ (venueCounts.all(day, daysBefore(now, REPORT_RULES.goneDays), window, venue)),
      /** @type {Array<Record<string, unknown>>} */ (venueInfo.all(window, venue)),
      day,
    );
    return found.get(venue) || publicSummary(venue, { today: { n: 0, last: '' }, gone: 0, info: 0, veg: { yes: 0, no: 0 } }, day);
  }

  /**
   * Give the summaries of every venue that has something to show, sorted by venue id.
   * @param {Date} now The current time.
   * @returns {PublicSummary[]} The summaries.
   */
  function allSummaries(now) {
    /** @type {string} */
    const day = parisDay(now);
    /** @type {string} */
    const window = daysBefore(now, REPORT_RULES.windowDays);
    /** @type {Map<string, PublicSummary>} */
    const found = summarise(
      /** @type {Array<Record<string, unknown>>} */ (allCounts.all(day, daysBefore(now, REPORT_RULES.goneDays), window)),
      /** @type {Array<Record<string, unknown>>} */ (allInfo.all(window)),
      day,
    );
    return [...found.values()].filter(hasAnything).sort((a, b) => a.venue.localeCompare(b.venue));
  }

  /**
   * Give the moderation queue of the reports: venues where devices said the hours or the phone are wrong, with the
   * words given, newest first.
   * @param {Date} now The current time.
   * @returns {QueueRow[]} The venues.
   */
  function queue(now) {
    /** @type {Map<string, QueueRow>} */
    const venues = new Map();
    for (const row of /** @type {Array<Record<string, unknown>>} */ (queueRows.all(daysBefore(now, REPORT_RULES.windowDays)))) {
      /** @type {string} */
      const id = String(row.venue);
      /** @type {QueueRow | undefined} */
      let entry = venues.get(id);
      if (!entry) {
        entry = { venue: id, hours: 0, phone: 0, notes: [], last: String(row.at) };
        venues.set(id, entry);
      }
      if (row.kind === 'hours_wrong') entry.hours += 1;
      else entry.phone += 1;
      if (row.note) entry.notes.push(String(row.note));
    }
    return [...venues.values()];
  }

  /**
   * Keep one owner correction in the moderation queue; it is never published from here.
   * @param {OwnerInput} update The valid correction.
   * @param {string} hashedIp The day-salted IP hash.
   * @param {Date} at The time of the request.
   * @returns {number} The id of the submission.
   */
  function addOwnerUpdate(update, hashedIp, at) {
    /** @type {Record<string, unknown>} */
    const payload = { ...update };
    delete payload.email;
    /** @type {import('node:sqlite').StatementResultingChanges} */
    const result = insertOwner.run(update.venue, JSON.stringify(payload), update.email || null, at.toISOString(), hashedIp);
    return Number(result.lastInsertRowid);
  }

  /**
   * Turn a stored row into an OwnerRow.
   * @param {Record<string, unknown>} row The row.
   * @returns {OwnerRow} The correction.
   */
  function ownerRow(row) {
    return {
      id: Number(row.id),
      venue: String(row.venue),
      update: /** @type {OwnerInput} */ ({ ...JSON.parse(String(row.payload)), email: '' }),
      email: row.email ? String(row.email) : '',
      status: /** @type {OwnerStatus} */ (String(row.status)),
      created: String(row.created),
      decided: row.decided ? String(row.decided) : '',
      reason: String(row.reason || ''),
    };
  }

  /**
   * List the stored corrections, oldest first.
   * @param {OwnerStatus} [status] Only those of this status; all when left out.
   * @returns {OwnerRow[]} The corrections.
   */
  function ownerUpdates(status) {
    return /** @type {Array<Record<string, unknown>>} */ (status ? ownerByStatus.all(status) : ownerAll.all()).map(ownerRow);
  }

  /**
   * Give one stored correction.
   * @param {number} id Its id.
   * @returns {OwnerRow | null} The correction, or null when there is none of that id.
   */
  function ownerUpdate(id) {
    /** @type {Record<string, unknown> | undefined} */
    const row = /** @type {Record<string, unknown> | undefined} */ (ownerById.get(id));
    return row ? ownerRow(row) : null;
  }

  /**
   * Approve or reject a pending correction; the contact email is deleted either way.
   * @param {number} id The id.
   * @param {'approved' | 'rejected'} status The decision.
   * @param {Date} at The time of the decision.
   * @param {string} [reason] A short reason, for the moderators only.
   * @returns {boolean} True when a pending correction was decided.
   */
  function decide(id, status, at, reason = '') {
    return Number(decideOwner.run(status, at.toISOString(), reason.slice(0, 200), id).changes) > 0;
  }

  /**
   * Delete what is past its time: "closed today" reports after two days, other reports after the window, contact
   * emails after EMAIL_KEEP_DAYS, rejected corrections REJECTED_KEEP_DAYS after the decision.
   * @param {Date} now The current time.
   * @returns {ReportsPurged} What went.
   */
  function purge(now) {
    return {
      reports: Number(purgeToday.run(daysBefore(now, TODAY_KEEP_DAYS)).changes) + Number(purgeReports.run(daysBefore(now, REPORT_RULES.windowDays)).changes),
      emails: Number(purgeEmails.run(daysBefore(now, EMAIL_KEEP_DAYS)).changes),
      owner: Number(purgeRejected.run(daysBefore(now, REJECTED_KEEP_DAYS)).changes),
    };
  }

  return { addReport, summary, allSummaries, queue, addOwnerUpdate, ownerUpdates, ownerUpdate, decide, purge };
}
