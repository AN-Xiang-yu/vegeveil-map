/**
 * The moderator's view of the dish photos people upload, as a command-line script on the server (no web page, no
 * account). A photo is public only once approved here:
 *
 *   node scripts/moderate-photos.js list [pending|hidden|approved|rejected|all]   the queue (pending and hidden by default)
 *   node scripts/moderate-photos.js show <id>                                      one photo: its file, venue, dish, answer, reports
 *   node scripts/moderate-photos.js approve <id>                                   make it public (a hidden one: public again, reports cleared)
 *   node scripts/moderate-photos.js reject <id>                                    keep it out for good; its file is deleted at once
 *   node scripts/moderate-photos.js purge                                          delete the rows of photos rejected long ago
 *
 * Look at the file (show gives its path) before approving: a dish, a plate, a menu or the shop front is fine; a photo
 * with a person's face, a car plate, a screen or anything not about the food or the place is rejected. It reads DB_PATH
 * and PHOTOS_DIR like the server (same defaults). See README.md, 「菜品照片」.
 */

import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.js';
import { openStore } from '../src/db.js';

/**
 * @typedef {import('../src/photos-db.js').PhotoRow} PhotoRow
 * @typedef {import('../src/photos-db.js').PhotoStatus} PhotoStatus
 * @typedef {{store: import('../src/db.js').Store, now: () => Date, print: (line: string) => void}} Context What a
 *   command works with: the store, the clock and where lines go.
 */

/**
 * The statuses a list may ask for.
 * @type {PhotoStatus[]}
 */
const STATUSES = ['pending', 'hidden', 'approved', 'rejected'];

/**
 * Write one photo as a short line for the list.
 * @param {PhotoRow} row The photo.
 * @returns {string} One line.
 */
function shortLine(row) {
  return `${row.id}  ${row.status.padEnd(8)}  ${row.venue.padEnd(14)}  ${row.created.slice(0, 16).replace('T', ' ')}  ${row.width}x${row.height}  ${Math.round(row.bytes / 1024)} KB  veg=${row.veg}${row.dish ? `  dish=${JSON.stringify(row.dish)}` : ''}${row.reports ? `  reports=${row.reports}` : ''}`;
}

/**
 * Run one command of the script.
 * @param {string[]} args The command and its arguments.
 * @param {Context} context The store, the clock and the output.
 * @returns {number} The exit code: 0 when done, 1 for a refused or unknown command.
 */
export function run(args, context) {
  /** @type {string} */
  const command = args[0] || 'list';
  /** @type {import('../src/photos-db.js').PhotosStore} */
  const photos = context.store.photos;
  if (command === 'list') {
    /** @type {string} */
    const asked = args[1] || '';
    if (asked && asked !== 'all' && !STATUSES.includes(/** @type {PhotoStatus} */ (asked))) {
      context.print(`unknown status ${asked}`);
      return 1;
    }
    /** @type {PhotoStatus[]} */
    const statuses = asked === 'all' ? STATUSES : asked ? [/** @type {PhotoStatus} */ (asked)] : ['pending', 'hidden'];
    /** @type {PhotoRow[]} */
    const rows = photos.list(statuses);
    if (!rows.length) context.print(`no ${statuses.join(' or ')} photo`);
    for (const row of rows) context.print(shortLine(row));
    return 0;
  }
  if (command === 'show' || command === 'approve' || command === 'reject') {
    /** @type {PhotoRow | null} */
    const row = photos.get(args[1] || '');
    if (!row) {
      context.print(`no photo ${args[1] || ''}`);
      return 1;
    }
    if (command === 'show') {
      context.print(shortLine(row));
      context.print(`file: ${row.status === 'rejected' ? '(deleted)' : photos.filePath(row)}`);
      if (row.decided) context.print(`decided ${row.decided}`);
      return 0;
    }
    if (row.status === 'rejected') {
      context.print(`${row.id} is already rejected`);
      return 1;
    }
    if (command === 'approve' && row.status === 'approved') {
      context.print(`${row.id} is already approved`);
      return 1;
    }
    photos.decide(row.id, command === 'approve' ? 'approved' : 'rejected', context.now());
    context.print(command === 'approve' ? `approved ${row.id}: it shows on ${row.venue} as 网友拍摄 · ${row.created.slice(0, 10)} · CC BY-SA 4.0` : `rejected ${row.id}: it never shows; its file is deleted`);
    return 0;
  }
  if (command === 'purge') {
    context.print(`purged ${photos.purge(context.now())} rejected photo rows`);
    return 0;
  }
  context.print('usage: node scripts/moderate-photos.js list [pending|hidden|approved|rejected|all] | show <id> | approve <id> | reject <id> | purge');
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  /** @type {import('../src/config.js').Config} */
  const config = loadConfig(process.env);
  /** @type {import('../src/db.js').Store} */
  const store = openStore(config.dbPath, config);
  /** @type {number} */
  const code = run(process.argv.slice(2), { store, now: () => new Date(), print: (line) => console.log(line) });
  store.close();
  process.exitCode = code;
}
