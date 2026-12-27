/**
 * Copy the release build of the web app (veggie-map/dist) into the HarmonyOS app's rawfile resources
 * (entry/src/main/resources/rawfile/www), where entry/src/main/ets/web/LocalSite.ets serves it to the Web component.
 *
 * On the way: .map files are left out, sourceMappingURL comments are removed from the copied scripts and styles (the
 * vendor MapLibre file keeps one from upstream), and every file's extension must have a MIME type in the table of
 * LocalSite.ets (a file without one would be answered with 404 in the app).
 *
 * Usage: node scripts/copy-web.mjs [--build]   (--build runs the release build of veggie-map first)
 */
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** This script's folder: apps/harmony/scripts. @type {string} */
const HERE = path.dirname(fileURLToPath(import.meta.url));
/** The HarmonyOS project folder: apps/harmony. @type {string} */
const PROJECT = path.resolve(HERE, '..');
/** The repository root. @type {string} */
const ROOT = path.resolve(PROJECT, '..', '..');
/** The web app's release tooling folder. @type {string} */
const RELEASE_TOOLS = path.join(ROOT, 'veggie-map', 'tools', 'release');
/** The web app's release build. @type {string} */
const DIST = path.join(ROOT, 'veggie-map', 'dist');
/** The rawfile folder the app serves. @type {string} */
const WWW = path.join(PROJECT, 'entry', 'src', 'main', 'resources', 'rawfile', 'www');
/** The ArkTS file that holds the MIME table. @type {string} */
const LOCAL_SITE = path.join(PROJECT, 'entry', 'src', 'main', 'ets', 'web', 'LocalSite.ets');

/**
 * Read the MIME table from LocalSite.ets, between the MIME-TABLE-START and MIME-TABLE-END markers.
 * @param {string} file The path of LocalSite.ets.
 * @returns {Promise<Map<string, string>>} Extension (lower case, no dot) to MIME type.
 */
export async function readMimeTable(file) {
  /** @type {string} */
  const source = await readFile(file, 'utf8');
  /** @type {RegExpMatchArray | null} */
  const block = source.match(/MIME-TABLE-START([\s\S]*?)MIME-TABLE-END/);
  if (!block) throw new Error(`no MIME table in ${file}`);
  /** @type {Map<string, string>} */
  const table = new Map();
  for (const m of block[1].matchAll(/\[\s*'([a-z0-9]+)'\s*,\s*'([^']+)'\s*\]/g)) table.set(m[1], m[2]);
  if (table.size === 0) throw new Error(`empty MIME table in ${file}`);
  return table;
}

/**
 * List every file under a folder.
 * @param {string} dir The folder.
 * @returns {Promise<string[]>} Absolute paths of the files.
 */
async function listFiles(dir) {
  /** @type {string[]} */
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    /** @type {string} */
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(full)));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/**
 * Give a file's extension in lower case, without the dot.
 * @param {string} file A file path.
 * @returns {string} For example "json"; '' when there is none.
 */
function extensionOf(file) {
  /** @type {string} */
  const ext = path.extname(file);
  return ext ? ext.slice(1).toLowerCase() : '';
}

/** A sourceMappingURL comment, in its line form (JS) or block form (CSS). @type {RegExp} */
const SOURCE_MAP_COMMENT = /^[ \t]*\/\/[#@][ \t]*sourceMappingURL=[^\n]*\n?|\/\*[#@][ \t]*sourceMappingURL=[\s\S]*?\*\//gm;

/**
 * Remove the sourceMappingURL comments from the copied scripts and styles.
 * @param {string[]} files Absolute paths in the copy.
 * @returns {Promise<string[]>} Paths (relative to the copy) of the files that were changed.
 */
async function stripSourceMapComments(files) {
  /** @type {string[]} */
  const changed = [];
  for (const file of files) {
    if (!['js', 'mjs', 'css'].includes(extensionOf(file))) continue;
    /** @type {string} */
    const text = await readFile(file, 'utf8');
    /** @type {string} */
    const clean = text.replace(SOURCE_MAP_COMMENT, '');
    if (clean !== text) {
      await writeFile(file, clean, 'utf8');
      changed.push(path.relative(WWW, file).split(path.sep).join('/'));
    }
  }
  return changed;
}

/**
 * Run the copy: optional build, checks, then a fresh copy of dist into rawfile/www.
 * @returns {Promise<void>} Resolves when done; exits with an error message when a check fails.
 */
async function main() {
  if (process.argv.includes('--build')) {
    execFileSync('npm', ['install'], { cwd: RELEASE_TOOLS, stdio: 'inherit' });
    execFileSync('npm', ['run', 'build'], { cwd: RELEASE_TOOLS, stdio: 'inherit' });
  }
  /** @type {boolean} */
  const hasDist = await stat(path.join(DIST, 'index.html')).then(() => true, () => false);
  if (!hasDist) throw new Error(`no release build at ${DIST}: run "npm install && npm run build" in veggie-map/tools/release, or pass --build`);

  /** @type {Map<string, string>} */
  const mime = await readMimeTable(LOCAL_SITE);
  /** @type {string[]} */
  const files = (await listFiles(DIST)).filter((file) => extensionOf(file) !== 'map');
  /** @type {string[]} */
  const problems = [];
  /** @type {number} */
  let bytes = 0;
  for (const file of files) {
    /** @type {string} */
    const rel = path.relative(DIST, file).split(path.sep).join('/');
    /** @type {string} */
    const ext = extensionOf(file);
    bytes += (await stat(file)).size;
    if (!mime.has(ext)) problems.push(`${rel}: no MIME type for ".${ext}" in LocalSite.ets`);
  }
  if (problems.length) throw new Error(`not copied:\n  ${problems.join('\n  ')}`);

  await rm(WWW, { recursive: true, force: true });
  await mkdir(WWW, { recursive: true });
  await cp(DIST, WWW, { recursive: true, filter: (src) => extensionOf(src) !== 'map' });
  /** @type {string[]} */
  const stripped = await stripSourceMapComments(await listFiles(WWW));
  if (stripped.length) console.log(`removed sourceMappingURL comments from: ${stripped.join(', ')}`);
  console.log(`copied ${files.length} files (${(bytes / 1048576).toFixed(1)} MiB) to ${path.relative(ROOT, WWW)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(String(error && error.message ? error.message : error));
    process.exit(1);
  });
}
