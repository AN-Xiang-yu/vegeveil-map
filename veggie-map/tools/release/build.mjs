/**
 * Release build for the veggie-map web app.
 *
 * The app ships as plain ES modules with no bundler; this script makes a hardened copy for release:
 * it stages a copy of js/ and vendor/, obfuscates the core algorithm modules at source, then bundles
 * everything with esbuild (code splitting, so the transit worker stays its own chunk and still loads), minifies with property-safe mangling, strips the source-map comments from
 * the shipped files, and copies the data, styles, fonts and licence files the page needs.
 *
 * Output: veggie-map/dist/ (hostable; gitignored). Private source maps: veggie-map/dist-private/ (gitignored).
 *
 * Usage: node build.mjs [--no-obf]   (--no-obf skips obfuscation, for the before/after size and speed numbers)
 */
import { build } from 'esbuild';
import JavaScriptObfuscator from 'javascript-obfuscator';
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** This file's folder: veggie-map/tools/release. @type {string} */
const HERE = path.dirname(fileURLToPath(import.meta.url));
/** The app's root folder: veggie-map. @type {string} */
const APP = path.resolve(HERE, '..', '..');
/** The staging folder where the obfuscated source tree is assembled before bundling. @type {string} */
const STAGE = path.join(APP, 'dist-private', 'stage');
/** The shipped output folder, served as the hosted site and packed into the APK. @type {string} */
const DIST = path.join(APP, 'dist');
/** The private folder for source maps, kept out of the shipped output and out of git. @type {string} */
const PRIVATE = path.join(APP, 'dist-private');

/**
 * The core algorithm modules (paths under js/) to obfuscate at source, so a copier cannot read the matching,
 * ranking, routing, trust and animation logic from the shipped bundle. Vendor code is never obfuscated.
 * @type {string[]}
 */
const CORE = ['transit.js', 'walk-route.js', 'walk-steps.js', 'voice-guide.js', 'store.js', 'trust.js', 'frame.js', 'map-hop.js'];

/**
 * The worker entry points, which the app starts with `new Worker(new URL('./x.js', import.meta.url))`. esbuild does
 * not follow that string, so each worker is named as its own entry point and keeps its file name next to its caller.
 * @type {string[]}
 */
const WORKERS = ['transit-worker.js'];

/**
 * Obfuscator options at a moderate preset: string array on, control-flow flattening on at half the functions,
 * self-defending off (it fights the bundler's minifier), global names left alone so esbuild can still bind the
 * module's exports. Measured cost is reported at the end of the build.
 * @type {Record<string, unknown>}
 */
const OBFUSCATE = {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.5,
  stringArray: true,
  stringArrayThreshold: 0.75,
  stringArrayEncoding: ['base64'],
  stringArrayRotate: true,
  stringArrayShuffle: true,
  deadCodeInjection: false,
  selfDefending: false,
  disableConsoleOutput: false,
  identifierNamesGenerator: 'mangled',
  renameGlobals: false,
  numbersToExpressions: false,
  simplify: true,
  sourceMap: false,
  target: 'browser',
};

/**
 * Remove a folder and all it holds, if it is there.
 * @param {string} dir The folder to remove.
 * @returns {Promise<void>} Resolves once the folder is gone.
 */
async function wipe(dir) {
  await rm(dir, { recursive: true, force: true });
}

/**
 * Obfuscate one staged core module in place.
 * @param {string} file The module's absolute path in the staging tree.
 * @returns {Promise<void>} Resolves once the file has been rewritten.
 */
async function obfuscateFile(file) {
  /** @type {string} */
  const source = await readFile(file, 'utf8');
  /** @type {import('javascript-obfuscator').ObfuscationResult} */
  const result = JavaScriptObfuscator.obfuscate(source, OBFUSCATE);
  await writeFile(file, result.getObfuscatedCode(), 'utf8');
}

/**
 * Stage a fresh copy of js/ and vendor/, then obfuscate the core modules in the staged copy.
 * @param {boolean} obfuscate False to skip obfuscation (for the before/after comparison build).
 * @returns {Promise<void>} Resolves once the staging tree is ready.
 */
async function stageSource(obfuscate) {
  await wipe(STAGE);
  await mkdir(STAGE, { recursive: true });
  await cp(path.join(APP, 'js'), path.join(STAGE, 'js'), { recursive: true });
  await cp(path.join(APP, 'vendor'), path.join(STAGE, 'vendor'), { recursive: true });
  if (!obfuscate) return;
  for (const name of CORE) {
    await obfuscateFile(path.join(STAGE, 'js', name));
  }
}

/**
 * Read the feature-module list from js/main.js. main.js starts each feature with `import(path)` where path is a
 * runtime variable, so esbuild cannot follow it; each such module is added as its own entry point and keeps its
 * original path, so the runtime `import('./ui/list.js')` resolves to the built file. Parsing the list here keeps
 * the build in step when the app's module list changes.
 * @returns {Promise<string[]>} Module paths under js/, for example "ui/list.js".
 */
async function featureModules() {
  /** @type {string} */
  const source = await readFile(path.join(APP, 'js', 'main.js'), 'utf8');
  /** @type {RegExpMatchArray | null} */
  const block = source.match(/const MODULES\s*=\s*\[([\s\S]*?)\]/);
  if (!block) return [];
  /** @type {RegExpMatchArray[]} */
  const items = [...block[1].matchAll(/['"]\.\/([^'"]+)['"]/g)];
  return items.map((m) => m[1]);
}

/**
 * Bundle the staged app with esbuild: the page entry, each feature module (loaded by runtime path), and each
 * worker entry; code splitting on, minified, source maps written out but their comment left off the shipped files.
 * @param {string} outdir The folder to write the bundle into.
 * @returns {Promise<void>} Resolves once esbuild has written the output.
 */
async function bundle(outdir) {
  /** @type {string[]} */
  const features = await featureModules();
  /** @type {string[]} */
  const names = ['main.js', ...features, ...WORKERS];
  /** @type {string[]} */
  const entryPoints = names.map((name) => path.join(STAGE, 'js', name));
  await build({
    entryPoints,
    outdir,
    outbase: STAGE,
    bundle: true,
    splitting: true,
    format: 'esm',
    minify: true,
    sourcemap: 'external',
    legalComments: 'none',
    target: ['es2022'],
    entryNames: '[dir]/[name]',
    chunkNames: 'chunks/[name]-[hash]',
    assetNames: 'assets/[name]-[hash]',
    logLevel: 'warning',
  });
}

/**
 * Move every .map file under a folder into the private folder, mirroring the subpath, so no source map ships.
 * @param {string} outdir The folder that esbuild wrote the bundle (and its maps) into.
 * @returns {Promise<void>} Resolves once the maps have been moved.
 */
async function hideSourceMaps(outdir) {
  /** @type {string[]} */
  const maps = await listFiles(outdir, (name) => name.endsWith('.map'));
  for (const map of maps) {
    /** @type {string} */
    const rel = path.relative(outdir, map);
    /** @type {string} */
    const dest = path.join(PRIVATE, 'maps', rel);
    await mkdir(path.dirname(dest), { recursive: true });
    await cp(map, dest);
    await rm(map);
  }
}

/**
 * Point each bundled `new URL("./<worker>", import.meta.url)` at the worker's real file: esbuild keeps the string as
 * written, but the caller lands in chunks/ while the worker entry stays at js/<worker>.
 * @param {string} outdir The bundle folder.
 * @returns {Promise<void>} Resolves once the files are rewritten.
 */
async function fixWorkerUrls(outdir) {
  /** @type {string[]} */
  const files = await listFiles(outdir, (name) => name.endsWith('.js'));
  for (const file of files) {
    /** @type {string} */
    let text = await readFile(file, 'utf8');
    /** @type {string} */
    const before = text;
    for (const name of WORKERS) {
      /** @type {string} */
      let rel = path.relative(path.dirname(file), path.join(outdir, 'js', name)).split(path.sep).join('/');
      if (!rel.startsWith('.')) rel = `./${rel}`;
      text = text.replaceAll(`new URL("./${name}",import.meta.url)`, `new URL("${rel}",import.meta.url)`);
    }
    if (text !== before) await writeFile(file, text, 'utf8');
  }
}

/**
 * List every file under a folder, deep, that passes a test.
 * @param {string} dir The folder to walk.
 * @param {(name: string) => boolean} keep Returns true for a file to include, by its base name.
 * @returns {Promise<string[]>} Absolute paths of the matching files.
 */
async function listFiles(dir, keep) {
  /** @type {string[]} */
  const out = [];
  /** @type {import('node:fs').Dirent[]} */
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    /** @type {string} */
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(full, keep)));
    else if (keep(entry.name)) out.push(full);
  }
  return out;
}

/**
 * Copy one path (file or folder) from the app into the shipped output, keeping its relative place.
 * @param {string} rel The path relative to the app root, for example "css" or "index.html".
 * @returns {Promise<void>} Resolves once the copy is done, or at once when the source is missing.
 */
async function copyAsset(rel) {
  /** @type {string} */
  const src = path.join(APP, rel);
  try {
    await stat(src);
  } catch {
    return;
  }
  await cp(src, path.join(DIST, rel), { recursive: true });
}

/**
 * Copy the non-bundled assets the page needs: the HTML, styles, data, fonts and licence files. The
 * vendor MapLibre script and stylesheet are copied as-is (loaded by a plain script tag, never bundled) with
 * their BSD-3 licence; the data stays as the source serves it.
 * @returns {Promise<void>} Resolves once every asset has been copied.
 */
async function copyAssets() {
  /** @type {string[]} */
  const assets = ['index.html', 'css', 'data', 'vendor/maplibre-gl.js', 'vendor/maplibre-gl.css', 'vendor/maplibre-LICENSE.txt', 'vendor/phosphor-LICENSE.txt', 'vendor/glyphs/OFL.txt'];
  for (const rel of assets) {
    await copyAsset(rel);
  }
}

/**
 * Add up the size of the shipped JavaScript, raw and gzipped.
 * @param {string} outdir The folder the bundle lives in.
 * @returns {Promise<{raw: number, gzip: number, files: number}>} Total raw bytes, total gzip bytes, and the file count.
 */
async function measureJs(outdir) {
  /** @type {string[]} */
  const all = await listFiles(outdir, (name) => name.endsWith('.js'));
  /** @type {string[]} */
  const files = all.filter((file) => !path.relative(outdir, file).startsWith('vendor' + path.sep));
  /** @type {number} */
  let raw = 0;
  /** @type {number} */
  let gzip = 0;
  for (const file of files) {
    /** @type {Buffer} */
    const bytes = await readFile(file);
    raw += bytes.length;
    gzip += gzipSync(bytes).length;
  }
  return { raw, gzip, files: files.length };
}

/**
 * Turn a byte count into a short human string in kibibytes.
 * @param {number} bytes The byte count.
 * @returns {string} For example "412.3 KiB".
 */
function kib(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

/**
 * Run the release build and print the sizes.
 * @returns {Promise<void>} Resolves when the build is finished.
 */
async function main() {
  /** @type {boolean} */
  const obfuscate = !process.argv.includes('--no-obf');
  await wipe(DIST);
  await wipe(path.join(PRIVATE, 'maps'));
  await mkdir(DIST, { recursive: true });
  await stageSource(obfuscate);
  await bundle(DIST);
  await fixWorkerUrls(DIST);
  await hideSourceMaps(DIST);
  await copyAssets();
  await wipe(STAGE);
  /** @type {{raw: number, gzip: number, files: number}} */
  const size = await measureJs(DIST);
  process.stdout.write(`build: ${obfuscate ? 'obfuscated' : 'plain'}\n`);
  process.stdout.write(`js files: ${size.files}\n`);
  process.stdout.write(`js raw:  ${kib(size.raw)} (${size.raw} bytes)\n`);
  process.stdout.write(`js gzip: ${kib(size.gzip)} (${size.gzip} bytes)\n`);
}

main().catch((error) => {
  process.stderr.write(`${String(error && error.stack ? error.stack : error)}\n`);
  process.exitCode = 1;
});
