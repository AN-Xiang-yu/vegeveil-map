/*
 * Draw the source images of the app icon and the splash screen into apps/mobile/assets/ from the app's own colours
 * (css/theme.css: --accent #37d67a, --accent-text #0d7f45): a white map pin holding a green leaf.
 * Then "npx capacitor-assets generate" turns them into every Android and iOS size (npm run assets does both).
 */
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

/** @type {string} */
const OUT = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'assets');
/** @type {string} */
const GREEN = '#37d67a';
/** @type {string} */
const DEEP = '#0d7f45';

/**
 * Give the SVG of the pin-and-leaf mark, drawn in a 1024 box, scaled and centred in a square canvas.
 * @param {number} canvas Side of the square canvas in pixels.
 * @param {number} scale Share of the canvas the 1024 box takes (0..1).
 * @param {string} pin Fill of the pin.
 * @param {string} leaf Fill of the leaf.
 * @returns {string} The SVG markup of the mark alone, as a <g> element.
 */
function mark(canvas, scale, pin, leaf) {
  /** @type {number} */
  const side = canvas * scale;
  /** @type {number} */
  const offset = (canvas - side) / 2;
  /** @type {number} */
  const k = side / 1024;
  return `<g transform="translate(${offset} ${offset}) scale(${k})">
    <path fill="${pin}" d="M512 112c-170 0-300 128-300 294 0 214 242 420 282 490a21 21 0 0 0 36 0c40-70 282-276 282-490 0-166-130-294-300-294z"/>
    <path fill="${leaf}" d="M640 276c-150-6-262 56-298 160-22 64-6 124 30 162 48-90 120-154 210-196-74 52-130 118-166 204 50 26 118 22 170-18 86-66 98-190 54-312z"/>
  </g>`;
}

/**
 * Render an SVG document to a PNG file in the assets folder.
 * @param {string} name File name, for example "icon-only.png".
 * @param {number} size Side of the square image in pixels.
 * @param {string} background Fill behind the mark, or "none" for a transparent image.
 * @param {string} body The SVG elements to draw on it.
 * @returns {Promise<void>} Resolves once the file is written.
 */
async function render(name, size, background, body) {
  /** @type {string} */
  const fill = background === 'none' ? '' : `<rect width="${size}" height="${size}" fill="${background}"/>`;
  /** @type {string} */
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${fill}${body}</svg>`;
  await sharp(Buffer.from(svg)).png().toFile(join(OUT, name));
}

/**
 * Write the icon (full, foreground, background) and splash source images. The app has only a light look, so there
 * is no dark splash.
 * @returns {Promise<void>} Resolves once every file is written.
 */
async function main() {
  mkdirSync(OUT, { recursive: true });
  await render('icon-only.png', 1024, GREEN, mark(1024, 0.74, '#ffffff', DEEP));
  await render('icon-foreground.png', 1024, 'none', mark(1024, 0.8, '#ffffff', DEEP));
  await render('icon-background.png', 1024, GREEN, '');
  await render('splash.png', 2732, '#ffffff', mark(2732, 0.22, GREEN, DEEP));
  console.log(`assets written to ${OUT}`);
}

main();
