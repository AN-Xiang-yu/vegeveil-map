/*
 * Copy the release build of veggie-map (veggie-map/dist, made by veggie-map/tools/release) into apps/mobile/www,
 * the webDir Capacitor puts into the Android and iOS apps.
 * Only the minified, obfuscated build goes in: source maps are left out and sourceMappingURL comments are cut,
 * then scripts/check-web.mjs checks the result.
 * Usage: npm run web            copy the build that is already in veggie-map/dist
 *        npm run web -- --build run the release build first, then copy
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkWeb } from './check-web.mjs';

/** @type {string} */
const HERE = dirname(fileURLToPath(import.meta.url));
/** @type {string} */
const MOBILE = resolve(HERE, '..');
/** @type {string} */
const RELEASE = resolve(MOBILE, '../../veggie-map/tools/release');
/** @type {string} */
const DIST = resolve(MOBILE, '../../veggie-map/dist');
/** @type {string} */
const WWW = join(MOBILE, 'www');
/** @type {Set<string>} */
const TEXT_KINDS = new Set(['.js', '.mjs', '.css']);
/** @type {RegExp} */
const MAP_COMMENT = /\n?(?:\/\/[#@] sourceMappingURL=[^\n]*|\/\*[#@] sourceMappingURL=[^*]*\*\/)/g;

/**
 * Run the release build of veggie-map (npm install when needed, then npm run build).
 * @returns {void}
 */
function runRelease() {
  /** @type {string} */
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  /** @type {import('node:child_process').ExecFileSyncOptions} */
  const options = { cwd: RELEASE, stdio: 'inherit', shell: process.platform === 'win32' };
  if (!existsSync(join(RELEASE, 'node_modules'))) execFileSync(npm, ['install', '--no-audit', '--no-fund'], options);
  execFileSync(npm, ['run', 'build'], options);
}

/**
 * Tell whether a file of the build may go into the app: source maps never do.
 * @param {string} source Absolute path of the file or folder in veggie-map/dist.
 * @returns {boolean} True to copy it.
 */
function keep(source) {
  return extname(source).toLowerCase() !== '.map';
}

/**
 * Cut every sourceMappingURL comment out of the scripts and style sheets under a folder.
 * @param {string} folder Absolute path of the folder to walk.
 * @returns {number} How many files were changed.
 */
function cutMapComments(folder) {
  /** @type {number} */
  let changed = 0;
  for (/** @type {string} */ const name of readdirSync(folder)) {
    /** @type {string} */
    const path = join(folder, name);
    if (statSync(path).isDirectory()) {
      changed += cutMapComments(path);
      continue;
    }
    if (!TEXT_KINDS.has(extname(name).toLowerCase())) continue;
    /** @type {string} */
    const text = readFileSync(path, 'utf8');
    /** @type {string} */
    const cut = text.replace(MAP_COMMENT, '');
    if (cut !== text) {
      writeFileSync(path, cut);
      changed += 1;
    }
  }
  return changed;
}

/**
 * Build (when asked), copy and check the web part of the app.
 * @returns {void}
 */
function main() {
  if (process.argv.includes('--build')) runRelease();
  if (!existsSync(join(DIST, 'index.html'))) {
    console.error('veggie-map/dist is missing: run "npm run web -- --build", or build it in veggie-map/tools/release.');
    process.exit(1);
  }
  rmSync(WWW, { recursive: true, force: true });
  cpSync(DIST, WWW, { recursive: true, filter: keep });
  /** @type {number} */
  const changed = cutMapComments(WWW);
  /** @type {string[]} */
  const problems = checkWeb(WWW);
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log(`www ready (${changed} sourceMappingURL comment(s) cut). Next: npx cap sync`);
}

main();
