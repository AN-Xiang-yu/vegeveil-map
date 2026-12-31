/**
 * The images of the compact venue pins on the map: a small round jelly badge (28 CSS pixels) with a one-colour icon
 * inside, a ring in the colour of the diet level, a soft light at its upper left and a faint shadow under it; at street
 * zoom, a small pill under the badge with the dish count and its unit ("8道"), white with a green edge, so it never
 * looks like the round number bubble of a cluster. js/map.js asks for them by id (badgeId()) when MapLibre misses an
 * image (styleimagemissing) and draws them here on a canvas, at twice the CSS size.
 */
import { ICONS } from './icons.js';

/**
 * @typedef {{ring: string, ink: string, tint: string, pillInk: string, pillEdge: string}} BadgeColors The colours of
 *   one badge: its ring, its icon, the tint of its body, and the text and edge of the count pill.
 * @typedef {{width: number, height: number, data: Uint8ClampedArray}} BadgeImage The pixels of a badge, for
 *   map.addImage() with pixelRatio BADGE_RATIO.
 * @typedef {{icon: string, tone: string, pill: string}} BadgeSpec What an image id names.
 */

/** The prefix of the ids of badge images. @type {string} */
export const BADGE_PREFIX = 'vmb|';
/** Device pixels per CSS pixel of the badge images. @type {number} */
export const BADGE_RATIO = 2;
/** Diameter of the badge, in CSS pixels. @type {number} */
export const BADGE_SIZE = 28;
/** Room above the badge, in CSS pixels (its centre sits BADGE_TOP + BADGE_SIZE / 2 below the image's top). @type {number} */
export const BADGE_TOP = 2;
/** Height of the count pill, in CSS pixels. @type {number} */
const PILL_HEIGHT = 14;
/** How far the pill tucks under the badge's lower edge, in CSS pixels. @type {number} */
const PILL_TUCK = 3;
/** Room under everything for the shadow, in CSS pixels. @type {number} */
const SHADOW_ROOM = 5;
/** The font of the count pill; the system font gives the CJK unit 道. @type {string} */
const PILL_FONT = '700 10px system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", "Noto Sans CJK SC", "PingFang SC", sans-serif';

/**
 * Path data of the icons that are drawn here in the 256-unit box of the Phosphor icons, for an icon the set has no
 * equivalent of: a pita pocket with three falafel balls (drawn for this app).
 * @type {Record<string, string[]>}
 */
const OWN_PATHS = {
  pita: [
    'M24,118 L232,118 A104,104 0 0 1 24,118 Z',
    'M56,96 a26,26 0 1,0 52,0 a26,26 0 1,0 -52,0 Z',
    'M102,82 a28,28 0 1,0 56,0 a28,28 0 1,0 -56,0 Z',
    'M150,96 a26,26 0 1,0 52,0 a26,26 0 1,0 -52,0 Z',
  ],
};

/**
 * Name the image of a badge.
 * @param {string} icon The icon inside (an alias of js/icons.js, or "pita").
 * @param {string} tone The diet level that colours the ring: "vegan", "vegetarian", "options" or "nomatch".
 * @param {string} pill The text of the count pill, or '' for none.
 * @returns {string} The image id, for example "vmb|leaf|vegan|8道".
 */
export function badgeId(icon, tone, pill) {
  return `${BADGE_PREFIX}${icon}|${tone}|${pill}`;
}

/**
 * Read an image id back.
 * @param {string} id An image id.
 * @returns {BadgeSpec | null} What it names, or null when it is not a badge's id.
 */
export function readBadgeId(id) {
  if (!String(id).startsWith(BADGE_PREFIX)) return null;
  /** @type {string[]} */
  const parts = String(id).slice(BADGE_PREFIX.length).split('|');
  if (parts.length < 3) return null;
  return { icon: parts[0], tone: parts[1], pill: parts.slice(2).join('|') };
}

/**
 * Give the path data of an icon, from js/icons.js (its bold weight) or this module's own drawings.
 * @param {string} icon The icon's alias.
 * @returns {string[]} The d attributes of its paths; the fork's when the icon is not known.
 */
function pathsOf(icon) {
  if (OWN_PATHS[icon]) return OWN_PATHS[icon];
  /** @type {{b: string, f?: string}} */
  const entry = ICONS[icon] || ICONS.fork;
  /** @type {string[]} */
  const paths = [];
  for (const match of entry.b.matchAll(/ d="([^"]+)"/g)) paths.push(match[1]);
  return paths;
}

/**
 * Trace a rounded rectangle on a canvas.
 * @param {CanvasRenderingContext2D} ctx The canvas.
 * @param {number} x Left edge.
 * @param {number} y Top edge.
 * @param {number} w Width.
 * @param {number} h Height.
 * @param {number} r Corner radius.
 * @returns {void}
 */
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/**
 * Draw a badge image: the jelly badge with its icon and, when given, the count pill under it.
 * @param {BadgeSpec} spec The icon, the tone and the pill text.
 * @param {BadgeColors} colors The colours to use.
 * @returns {BadgeImage | null} The pixels, or null when the browser cannot draw on a canvas.
 */
export function drawBadge(spec, colors) {
  /** @type {HTMLCanvasElement} */
  const probe = document.createElement('canvas');
  /** @type {CanvasRenderingContext2D | null} */
  const measure = probe.getContext('2d');
  if (!measure) return null;
  measure.font = PILL_FONT;
  /** @type {number} */
  const pillWidth = spec.pill ? Math.ceil(measure.measureText(spec.pill).width) + 10 : 0;
  /** @type {number} */
  const width = Math.max(BADGE_SIZE + 8, pillWidth + 4);
  /** @type {number} */
  const height = BADGE_TOP + BADGE_SIZE + (spec.pill ? PILL_HEIGHT - PILL_TUCK : 0) + SHADOW_ROOM;
  /** @type {HTMLCanvasElement} */
  const canvas = document.createElement('canvas');
  canvas.width = width * BADGE_RATIO;
  canvas.height = height * BADGE_RATIO;
  /** @type {CanvasRenderingContext2D | null} */
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.scale(BADGE_RATIO, BADGE_RATIO);
  /** @type {number} */
  const cx = width / 2;
  /** @type {number} */
  const cy = BADGE_TOP + BADGE_SIZE / 2;
  /** @type {number} */
  const r = BADGE_SIZE / 2 - 1.5;
  /* the faint shadow on the ground */
  ctx.save();
  ctx.fillStyle = 'rgba(11, 61, 34, 0.16)';
  ctx.filter = 'blur(1.5px)';
  ctx.beginPath();
  ctx.ellipse(cx, cy + r + 1.5, r * 0.8, 2.6, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  /* the body: white at the upper left, the tint at the edge */
  /** @type {CanvasGradient} */
  const body = ctx.createRadialGradient(cx - r * 0.35, cy - r * 0.4, r * 0.1, cx, cy, r);
  body.addColorStop(0, '#ffffff');
  body.addColorStop(1, colors.tint);
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = body;
  ctx.fill();
  ctx.lineWidth = 2.4;
  ctx.strokeStyle = colors.ring;
  ctx.stroke();
  /* the icon, 15px in the middle */
  /** @type {number} */
  const iconSize = 15;
  ctx.save();
  ctx.translate(cx - iconSize / 2, cy - iconSize / 2);
  ctx.scale(iconSize / 256, iconSize / 256);
  ctx.fillStyle = colors.ink;
  for (const d of pathsOf(spec.icon)) ctx.fill(new Path2D(d));
  ctx.restore();
  /* the jelly light at the upper left */
  ctx.save();
  ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
  ctx.beginPath();
  ctx.ellipse(cx - r * 0.42, cy - r * 0.5, r * 0.26, r * 0.14, -Math.PI / 5, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  /* the count pill under the badge */
  if (spec.pill) {
    /** @type {number} */
    const top = BADGE_TOP + BADGE_SIZE - PILL_TUCK;
    /** @type {number} */
    const left = cx - pillWidth / 2;
    roundRect(ctx, left, top, pillWidth, PILL_HEIGHT, PILL_HEIGHT / 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = colors.pillEdge;
    ctx.stroke();
    ctx.font = PILL_FONT;
    ctx.fillStyle = colors.pillInk;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(spec.pill, cx, top + PILL_HEIGHT / 2 + 0.5);
  }
  /** @type {ImageData} */
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return { width: canvas.width, height: canvas.height, data: new Uint8ClampedArray(pixels.data.buffer) };
}
