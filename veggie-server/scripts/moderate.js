/**
 * The moderator's view of the owners' corrections and of the reports that only feed the moderation queue, as a
 * command-line script on the server (no web page, no account):
 *
 *   node scripts/moderate.js list [pending|approved|rejected|all]   the corrections (pending by default)
 *   node scripts/moderate.js show <id>                               one correction in full, with the contact email
 *   node scripts/moderate.js approve <id>                            publish it in OVERRIDES_FILE, delete the email
 *   node scripts/moderate.js reject <id> [reason]                    keep it unpublished, delete the email
 *   node scripts/moderate.js revoke <venueId>                        take a venue's published correction back
 *   node scripts/moderate.js reports                                 hours/phone wrong and closed-for-good reports
 *   node scripts/moderate.js purge                                   delete what is past its time now
 *
 * It reads DB_PATH and OVERRIDES_FILE like the server (same defaults). See README.md, 「店家更正和用户报告」.
 */

import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.js';
import { openStore } from '../src/db.js';
import { overrideOf, REPORT_RULES } from '../src/reports.js';
import { mergeOverride, dropOverride } from '../src/overrides.js';

/**
 * @typedef {{store: import('../src/db.js').Store, overridesFile: string, now: () => Date,
 *   print: (line: string) => void}} Context What a command works with: the store, the overrides file, the clock and
 *   where lines go.
 */

/**
 * Write one correction as short lines for the list.
 * @param {import('../src/reports-db.js').OwnerRow} row The correction.
 * @returns {string} One line.
 */
function shortLine(row) {
  /** @type {string[]} */
  const fields = ['hours', 'closures', 'phone', 'website', 'offer'].filter((key) => key in row.update);
  return `#${row.id}  ${row.status.padEnd(8)}  ${row.venue.padEnd(14)}  ${row.created.slice(0, 16).replace('T', ' ')}  ${fields.join(', ')}${row.email ? '  (email given)' : ''}`;
}

/**
 * Run one command of the script.
 * @param {string[]} args The command and its arguments.
 * @param {Context} context The store, the overrides file, the clock and the output.
 * @returns {number} The exit code: 0 when done, 1 for a refused or unknown command.
 */
export function run(args, context) {
  /** @type {string} */
  const command = args[0] || 'list';
  /** @type {import('../src/reports-db.js').ReportsStore} */
  const reports = context.store.reports;
  if (command === 'list') {
    /** @type {string} */
    const status = args[1] || 'pending';
    if (!['pending', 'approved', 'rejected', 'all'].includes(status)) {
      context.print(`unknown status ${status}`);
      return 1;
    }
    /** @type {import('../src/reports-db.js').OwnerRow[]} */
    const rows = reports.ownerUpdates(status === 'all' ? undefined : /** @type {import('../src/reports-db.js').OwnerStatus} */ (status));
    if (!rows.length) context.print(`no ${status === 'all' ? '' : `${status} `}correction`);
    for (const row of rows) context.print(shortLine(row));
    return 0;
  }
  if (command === 'show' || command === 'approve' || command === 'reject') {
    /** @type {number} */
    const id = Number.parseInt(args[1] || '', 10);
    /** @type {import('../src/reports-db.js').OwnerRow | null} */
    const row = Number.isFinite(id) ? reports.ownerUpdate(id) : null;
    if (!row) {
      context.print(`no correction #${args[1] || ''}`);
      return 1;
    }
    if (command === 'show') {
      context.print(shortLine(row));
      context.print(`contact email (verification only): ${row.email || '(none or deleted)'}`);
      if (row.decided) context.print(`decided ${row.decided}${row.reason ? `: ${row.reason}` : ''}`);
      context.print(JSON.stringify(row.update, null, 2));
      return 0;
    }
    if (row.status !== 'pending') {
      context.print(`#${id} is already ${row.status}`);
      return 1;
    }
    /** @type {Date} */
    const at = context.now();
    if (command === 'approve') {
      /** @type {import('../src/reports.js').Override} */
      const merged = mergeOverride(context.overridesFile, row.venue, overrideOf(row.update, row.id, at), at);
      reports.decide(id, 'approved', at);
      context.print(`approved #${id}: ${row.venue} now shows 店家提供 · ${merged.at}; the contact email is deleted`);
      return 0;
    }
    reports.decide(id, 'rejected', at, args.slice(2).join(' '));
    context.print(`rejected #${id}: nothing is published; the contact email is deleted`);
    return 0;
  }
  if (command === 'revoke') {
    /** @type {string} */
    const venue = args[1] || '';
    /** @type {boolean} */
    const gone = dropOverride(context.overridesFile, venue, context.now());
    context.print(gone ? `${venue}: the published correction is taken back` : `${venue} has no published correction`);
    return gone ? 0 : 1;
  }
  if (command === 'reports') {
    /** @type {Date} */
    const now = context.now();
    /** @type {import('../src/reports-db.js').QueueRow[]} */
    const queue = reports.queue(now);
    context.print(`hours or phone wrong, last ${REPORT_RULES.windowDays} days (devices): ${queue.length ? '' : 'none'}`);
    for (const row of queue) context.print(`  ${row.venue.padEnd(14)}  hours ${row.hours}  phone ${row.phone}  last ${row.last.slice(0, 16).replace('T', ' ')}${row.notes.length ? `  said: ${row.notes.map((note) => JSON.stringify(note)).join(' | ')}` : ''}`);
    /** @type {import('../src/reports.js').PublicSummary[]} */
    const gone = reports.allSummaries(now).filter((summary) => summary.gone);
    context.print(`closed for good, ${REPORT_RULES.goneNeeded}+ devices in ${REPORT_RULES.goneDays} days (shown as 待核实, never removed automatically): ${gone.length ? gone.map((summary) => summary.venue).join(', ') : 'none'}`);
    return 0;
  }
  if (command === 'purge') {
    /** @type {import('../src/reports-db.js').ReportsPurged} */
    const purged = reports.purge(context.now());
    context.print(`purged ${purged.reports} reports, ${purged.emails} emails, ${purged.owner} rejected corrections`);
    return 0;
  }
  context.print('usage: node scripts/moderate.js list [pending|approved|rejected|all] | show <id> | approve <id> | reject <id> [reason] | revoke <venueId> | reports | purge');
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  /** @type {import('../src/config.js').Config} */
  const config = loadConfig(process.env);
  /** @type {import('../src/db.js').Store} */
  const store = openStore(config.dbPath, config);
  /** @type {number} */
  const code = run(process.argv.slice(2), { store, overridesFile: config.overridesFile, now: () => new Date(), print: (line) => console.log(line) });
  store.close();
  process.exitCode = code;
}
