/*
 * Check that a web folder holds only the release build: no source map file and no sourceMappingURL comment.
 * Usage: npm run check   checks www and the copies Capacitor made in android/ and ios/ (when they exist)
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** @type {string} */
const MOBILE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** @type {Set<string>} */
const TEXT_KINDS = new Set(['.js', '.mjs', '.css', '.html']);
/** @type {string[]} */
const FOLDERS = ['www', 'android/app/src/main/assets/public', 'ios/App/App/public'];

/**
 * List what a web folder holds that must not ship: .map files and sourceMappingURL comments.
 * @param {string} folder Absolute path of the folder to check.
 * @returns {string[]} One line per problem; empty when the folder is clean.
 */
export function checkWeb(folder) {
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const queue = [folder];
  while (queue.length) {
    /** @type {string} */
    const current = /** @type {string} */ (queue.pop());
    for (/** @type {string} */ const name of readdirSync(current)) {
      /** @type {string} */
      const path = join(current, name);
      if (statSync(path).isDirectory()) {
        queue.push(path);
        continue;
      }
      /** @type {string} */
      const kind = extname(name).toLowerCase();
      if (kind === '.map') problems.push(`source map: ${relative(MOBILE, path)}`);
      else if (TEXT_KINDS.has(kind) && readFileSync(path, 'utf8').includes('sourceMappingURL')) {
        problems.push(`sourceMappingURL: ${relative(MOBILE, path)}`);
      }
    }
  }
  return problems;
}

/**
 * Check www and the native copies of it, print the result and set the exit code.
 * @returns {void}
 */
function main() {
  /** @type {string[]} */
  const problems = [];
  for (/** @type {string} */ const folder of FOLDERS) {
    /** @type {string} */
    const path = join(MOBILE, folder);
    if (existsSync(path)) problems.push(...checkWeb(path));
  }
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log('web part clean: no source map, no sourceMappingURL');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
