/**
 * Veggie-character avatars of the veggie map prototype (original artwork).
 *
 * Twelve sticker characters on a 96 x 96 box with a circular background.
 * All of them share one face helper so that the set reads as one family.
 *
 * Soft-solid look: every avatar also carries a shading layer, `<g class="av__solid">`, that the active look
 * switches on through the `--avatar-solid` token (inline in the fresh look, none in the flat looks; hidden
 * when the token is missing). The layer is a `<use>` of one shared definitions block that avatar() puts into
 * the document once: the figure's body painted again part by part, each solid part with a radial light. There
 * is one light for every part, from the upper left as on the pins (light centre at 32% 26% of an upright square
 * part), and its centre is placed for each part so that it falls from that same direction on screen: a turned
 * leaf, lemon or pod is lit like an upright one, a tall part takes it a little more from the side, the parts of
 * a cluster share one light (the broccoli crown, the radish with its white tip), and a part half hidden under a
 * later one takes it over the part that shows. The face is drawn after the layer, so the eyes, the mouth and the
 * blush stay crisp.
 *
 * Without a document (for example under Node) avatar() returns the same markup and has nothing to inject; the
 * markup then stays flat until avatarDefs(), which returns the block as text, is put once into the page that
 * shows it.
 *
 * Bare variant for the map: avatar(kind, bg, size, { bare: true }) leaves out the disc and frames the figure
 * tightly so that it stands on a common ground line near the bottom edge; avatarFoot(kind) tells where that is
 * and how wide a contact shadow under it should be. The map draws the shadow, this module only the figure.
 */

import { t } from './i18n.js';

/**
 * Options of the shared face.
 * @typedef {Object} FaceOpts
 * @property {number} [gap] Half distance between the eye centres, default 10.
 * @property {number} [scale] Size factor of the eyes and the mouth, default 1.
 * @property {boolean} [open] Draws an open smile instead of the line smile.
 * @property {boolean} [wink] Draws the right eye as a closed, smiling arc.
 * @property {boolean} [brow] Adds a raised brow above the right eye.
 * @property {string} [blush] Colour of the blush circles; none when omitted.
 * @property {number} [cheek] Distance of the blush circles from the face centre, default gap + 7.5.
 */

/**
 * One drawn part of a figure's body (everything except the face).
 * @typedef {Object} Part
 * @property {string} svg Markup of the part as the flat look draws it.
 * @property {number} mode What the solid look does with it: 0 paints it again unchanged, 1 paints it as a soft solid, 2 paints it as a soft contact shadow (solid look only), 3 paints it again as a brighter glint, 4 paints a line again as a translucent deeper crease that follows the shading under it.
 * @property {number} [light] For a soft solid: strength of its light and shade; for a glint: how much brighter it gets; 1 by default.
 * @property {string} [rim] For a soft solid: colour of a thin inner rim along its edge, so a pale part keeps its outline on a pale ground.
 * @property {string} [edge] For a rim: path data of the outer edge to draw it along, when the part also has an edge against another part; the whole outline by default.
 * @property {string} [onto] For a contact shadow: markup of the shape it falls on, which also bounds it.
 * @property {boolean} [together] For a soft solid or a glint: shares one light with the figure's other parts marked together, spread over their joint box, so that a cluster reads as one solid. Such parts carry no transform of their own.
 * @property {number} [top] For a soft solid whose upper side is hidden under a part drawn later: the height where its visible part starts, in its own viewBox units; its light spans only that part.
 */

/**
 * Options of avatar().
 * @typedef {Object} AvatarOpts
 * @property {boolean} [bare] Leaves out the background disc: the figure alone, framed to stand on the bottom edge of the box (see avatarFoot()).
 */

/**
 * Where a bare figure touches the ground, in fractions of the avatar size.
 * @typedef {Object} AvatarFoot
 * @property {number} x Horizontal centre of the contact shadow, from the left edge: the figure's mass centre, 0.5 for
 *   every figure. The lying figures touch the ground a little left of it (lemon and pea at about 0.42, eggplant 0.47);
 *   a shadow centred here still reads as under them.
 * @property {number} y Height of the lowest point of the figure, from the top edge.
 * @property {number} w Width of the part of the figure that is near the ground, a good width for its contact shadow.
 */

/** @type {string[]} */
export const AVATAR_KINDS = [
  'tomato', 'avocado', 'carrot', 'eggplant', 'broccoli', 'mushroom',
  'pepper', 'lemon', 'radish', 'pea', 'corn', 'peach',
];

/** @type {string[]} */
export const AVATAR_BGS = ['#FFE08A', '#BFE8C8', '#BFE1F7', '#FFC9B8', '#F3E6CF', '#D9EFA6'];

/** The name of each figure, in the language of the interface, for the spoken label. @type {Record<string, string>} */
const NAMES = Object.fromEntries(['tomato', 'avocado', 'carrot', 'eggplant', 'broccoli', 'mushroom', 'pepper', 'lemon', 'radish', 'pea', 'corn', 'peach'].map((id) => [id, t(`avatar.${id}`)]));

/** @type {string} */
const INK = '#141414';

/** @type {string} */
const LEAF = '#46A34B';

/** @type {string} */
const LEAF_LIGHT = '#62BD5C';

/** @type {string} */
const LEAF_DARK = '#2F7F3C';

/** @type {string} */
const LEMON_PATH = 'M13.5 50C13.5 48 14.5 46.5 16.5 46.2C18.5 46 20 45 21.7 42.3C26.5 33 36 27.5 48 27.5C60 27.5 69.5 33 74.3 42.3C76 45 77.5 46 79.5 46.2C81.5 46.5 82.5 48 82.5 50C82.5 52 81.5 53.5 79.5 53.8C77.5 54 76 55 74.3 57.7C69.5 67 60 72.5 48 72.5C36 72.5 26.5 67 21.7 57.7C20 55 18.5 54 16.5 53.8C14.5 53.5 13.5 52 13.5 50Z';

/** @type {string} */
const PEACH_PATH = 'M48 28C52 24 58.5 23 64 25.5C73.5 29.5 78.5 39.5 77.5 51C76.5 65.5 64.5 77.5 50 81C48.7 81.4 47.3 81.4 46 81C31.5 77.5 19.5 65.5 18.5 51C17.5 39.5 22.5 29.5 32 25.5C37.5 23 44 24 48 28Z';

/** @type {string} */
const RADISH_LEAF_PATH = 'M48 36C42 31 41.5 21.5 48 14C54.5 21.5 54 31 48 36Z';

/** @type {string} */
const STEM_PATH = 'M34 48H62C63.5 56 68 62 68 70C68 78 60.5 82 48 82C35.5 82 28 78 28 70C28 62 32.5 56 34 48Z';

/** @type {string} */
const CALYX_PATH = 'M48 42Q49 35 53 31.5Q60 33.5 67 31Q60 27 55 25.5Q58 22.5 58.5 18.5Q53 20 48 22.5Q43 20 37.5 18.5Q38 22.5 41 25.5Q36 27 29 31Q36 33.5 43 31.5Q47 35 48 42Z';

/** @type {string} */
const EGGPLANT_CAP_PATH = 'M37 28C37 20 41.5 16 48 16C54.5 16 59 20 59 28L55.5 34L51.5 29L48 35.5L44.5 29L40.5 34Z';

/** @type {string} */
const TOMATO_PATH = 'M48 26C66 26 79 37 79 53C79 69 66 81 48 81C30 81 17 69 17 53C17 37 30 26 48 26Z';

/** @type {string} */
const AVOCADO_FLESH_PATH = 'M48 19C55 19 59.5 25 60.5 33C61.5 43 69.5 47.5 69.5 58C69.5 69.5 60 77.5 48 77.5C36 77.5 26.5 69.5 26.5 58C26.5 47.5 34.5 43 35.5 33C36.5 25 41 19 48 19Z';

/** @type {string} */
const EGGPLANT_PATH = 'M48 21C54 21 57 25 57.5 32C58.5 44 68.5 50 68.5 61.5C68.5 73 59.5 81 48 81C36.5 81 27.5 73 27.5 61.5C27.5 50 37.5 44 38.5 32C39 25 42 21 48 21Z';

/** @type {string} */
const POD_PATH = 'M12.5 50C22.5 37 33.5 31 46 31C58.5 31 69 37 79.5 50C69 63 58.5 69 46 69C33.5 69 22.5 63 12.5 50Z';

/** @type {string} */
const COB_PATH = 'M48 15C57.5 15 63.5 22.5 63.5 33V62C63.5 71 57 77 48 77C39 77 32.5 71 32.5 62V33C32.5 22.5 38.5 15 48 15Z';

/** @type {string} */
const HUSK_LEFT_PATH = 'M48 83C37 83 26.5 76.5 23.5 63C21.5 54 22 45.5 24.5 38C29.5 47 37 60.5 48 71Z';

/** @type {string} */
const HUSK_RIGHT_PATH = 'M48 83C59 83 69.5 76.5 72.5 63C74.5 54 74 45.5 71.5 38C66.5 47 59 60.5 48 71Z';

/**
 * Id of the shared definitions block in the document.
 * @type {string}
 */
const DEFS_ID = 'av-solid-defs';

/**
 * Version of the shared definitions block: bump it when the shading changes, so a page that keeps running across an update of this module swaps the old block for the new one.
 * @type {string}
 */
const DEFS_VERSION = '2';

/**
 * Direction of the light on screen, from the middle of a part towards its light centre: up and to the left, as on the pins, whose light centre sits at 32% 26% of their square box.
 * @type {number[]}
 */
const LIGHT_DIR = [-0.6, -0.8];

/**
 * Distance from the middle of a part to its light centre, as a share of the part's box.
 * @type {number}
 */
const LIGHT_REACH = 0.3;

/**
 * Number of values that each path command takes, for measuring the box of a path.
 * @type {Record<string, number>}
 */
const PATH_ARGS = { M: 2, L: 2, H: 1, V: 1, C: 6, Q: 4 };

/**
 * Side of the square that frames a bare figure, in viewBox units (the disc version frames 96): bare figures are framed tightly, so at the same size they look about 1.26 times bigger than inside the disc.
 * @type {number}
 */
const BARE_SIDE = 76;

/**
 * Height of the lowest point of every bare figure in its frame, in viewBox units: the common ground line.
 * @type {number}
 */
const BARE_GROUND = 73.5;

/**
 * Top left corner of the frame of each bare figure, in the figure's own viewBox units. Measured from the drawn artwork: the lowest point sits on BARE_GROUND and the centre of mass (alpha weighted) on the vertical middle.
 * @type {Record<string, number[]>}
 */
const BARE_ORIGIN = {
  tomato: [10, 7.5],
  avocado: [10, 8.5],
  carrot: [10, 8.5],
  eggplant: [12.5, 7.8],
  broccoli: [10.1, 8.5],
  mushroom: [10, 8.5],
  pepper: [9.9, 9.5],
  lemon: [9.5, 3.5],
  radish: [10, 9.5],
  pea: [8.5, -3.4],
  corn: [10, 9.5],
  peach: [10.2, 7.8],
};

/**
 * Width of a good contact shadow for each bare figure, in viewBox units: 0.7 times the width of the lowest quarter of the figure.
 * @type {Record<string, number>}
 */
const BARE_FOOT = {
  tomato: 40,
  avocado: 35,
  carrot: 16,
  eggplant: 28.5,
  broccoli: 25,
  mushroom: 28,
  pepper: 38,
  lemon: 39,
  radish: 24,
  pea: 35,
  corn: 33,
  peach: 35,
};

/**
 * Rounds a coordinate to two decimals to keep the markup short.
 * @param {number} value Coordinate in viewBox units.
 * @returns {number} The rounded coordinate.
 */
function r2(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Draws the face shared by every character: two oval eyes, a smile, optional blush.
 * @param {number} cx Horizontal centre of the face.
 * @param {number} cy Height of the eye line.
 * @param {FaceOpts} [opts] Variations of the face.
 * @returns {string} SVG markup of the face.
 */
function face(cx, cy, opts) {
  /** @type {FaceOpts} */
  const o = opts || {};
  /** @type {number} */
  const s = o.scale || 1;
  /** @type {number} */
  const gap = o.gap || 10;
  /** @type {number} */
  const lx = r2(cx - gap);
  /** @type {number} */
  const rx = r2(cx + gap);
  /** @type {string} */
  const eye = `rx="${r2(3.3 * s)}" ry="${r2(4.3 * s)}" fill="${INK}"`;
  /** @type {string} */
  const line = `fill="none" stroke="${INK}" stroke-width="3" stroke-linecap="round"`;
  /** @type {string[]} */
  const parts = [];
  if (o.blush) {
    /** @type {number} */
    const cheek = o.cheek || gap + 7.5 * s;
    /** @type {string} */
    const dot = `cy="${r2(cy + 6.5 * s)}" r="${r2(4.2 * s)}" fill="${o.blush}"`;
    parts.push(`<circle cx="${r2(cx - cheek)}" ${dot}/>`, `<circle cx="${r2(cx + cheek)}" ${dot}/>`);
  }
  parts.push(`<ellipse cx="${lx}" cy="${cy}" ${eye}/>`);
  if (o.wink) {
    parts.push(`<path d="M${r2(rx - 4 * s)} ${r2(cy + 1.5 * s)}Q${rx} ${r2(cy - 4.5 * s)} ${r2(rx + 4 * s)} ${r2(cy + 1.5 * s)}" ${line}/>`);
  } else {
    parts.push(`<ellipse cx="${rx}" cy="${cy}" ${eye}/>`);
  }
  if (o.brow) {
    parts.push(`<path d="M${r2(rx - 4 * s)} ${r2(cy - 8 * s)}L${r2(rx + 3.5 * s)} ${r2(cy - 10 * s)}" ${line}/>`);
  }
  if (o.open) {
    /** @type {number} */
    const my = r2(cy + 5 * s);
    /** @type {number} */
    const mr = r2(5 * s);
    parts.push(
      `<path d="M${r2(cx - mr)} ${my}H${r2(cx + mr)}A${mr} ${mr} 0 0 1 ${r2(cx - mr)} ${my}Z" fill="${INK}" stroke="${INK}" stroke-width="3" stroke-linejoin="round"/>`,
      `<ellipse cx="${cx}" cy="${r2(my + 3.6 * s)}" rx="${r2(2.6 * s)}" ry="${r2(1.7 * s)}" fill="#FF7B7B"/>`,
    );
  } else {
    parts.push(`<path d="M${r2(cx - 4.5 * s)} ${r2(cy + 5 * s)}Q${cx} ${r2(cy + 10.5 * s)} ${r2(cx + 4.5 * s)} ${r2(cy + 5 * s)}" ${line}/>`);
  }
  return parts.join('');
}

/**
 * A part that the solid look paints again unchanged (outlines, stripes, spots, group tags).
 * @param {string} svg Markup of the part.
 * @returns {Part} The part.
 */
function detail(svg) {
  return { svg, mode: 0 };
}

/**
 * A part that the solid look paints as a soft solid: a radial light over the part's own box.
 * @param {string} svg Markup of the part with one fill="#rrggbb".
 * @param {number} [light] Strength of the light and the shade, 1 by default; lower for a dark part that carries the face.
 * @returns {Part} The part.
 */
function solid(svg, light) {
  return light ? { svg, mode: 1, light } : { svg, mode: 1 };
}

/**
 * A soft solid with a gentler light, for small bumps on a bigger solid and for cut faces.
 * @param {string} svg Markup of the part with one fill="#rrggbb".
 * @returns {Part} The part.
 */
function soft(svg) {
  return { svg, mode: 1, light: 0.55 };
}

/**
 * A pale soft solid that also gets a thin inner rim, so it keeps its outline on a pale ground without the disc.
 * @param {string} svg Markup of the part with one fill="#rrggbb".
 * @param {string} rim Colour of the rim.
 * @param {string} [edge] Path data of the outer edge to draw the rim along; the whole outline when omitted.
 * @param {number} [light] Strength of its light and shade, 1 by default; a little more where a near-white part must still show its shaded side.
 * @returns {Part} The part.
 */
function pale(svg, rim, edge, light) {
  /** @type {Part} */
  const part = edge ? { svg, mode: 1, rim, edge } : { svg, mode: 1, rim };
  return light ? { ...part, light } : part;
}

/**
 * Makes a soft solid or a glint share one light with the figure's other parts marked together, so that a cluster reads as one solid instead of a pile of balls.
 * @param {Part} part A part without a transform of its own.
 * @returns {Part} The same part, marked together.
 */
function together(part) {
  return { ...part, together: true };
}

/**
 * Lets a soft solid whose upper side is hidden under a part drawn later take its light over its visible part only, so that the part that shows has a lit side too.
 * @param {Part} part The soft solid.
 * @param {number} top Height where its visible part starts, in its own viewBox units.
 * @returns {Part} The same part with its light moved down.
 */
function under(part, top) {
  return { ...part, top };
}

/**
 * A soft contact shadow that a part casts on the part below it, painted in the solid look only, just before the part that casts it.
 * @param {string} svg Markup of the casting shape, without a fill.
 * @param {string} onto Markup of the shape the shadow falls on, without a fill.
 * @returns {Part} The part.
 */
function cast(svg, onto) {
  return { svg, mode: 2, onto };
}

/**
 * A line on a solid (stripe, lobe, crease) that the solid look paints as a translucent deeper stroke, so it reads on the lit and on the shaded side alike.
 * @param {string} svg Markup of the line with one stroke="#rrggbb".
 * @returns {Part} The part.
 */
function crease(svg) {
  return { svg, mode: 4 };
}

/**
 * A highlight shape that the solid look paints brighter, so it still reads on the lit side.
 * @param {string} svg Markup of the highlight with one fill="#rrggbb".
 * @param {number} [light] How much brighter, 1 by default; lower where the part under it already has its own light.
 * @returns {Part} The part.
 */
function glint(svg, light) {
  return light ? { svg, mode: 3, light } : { svg, mode: 3 };
}

/**
 * Body of every character, bottom to top, without the face. The flat look draws exactly these shapes.
 * @type {Record<string, Part[]>}
 */
const BODY = {
  tomato: [
    solid(`<path d="${TOMATO_PATH}" fill="#E94B3C"/>`),
    glint('<ellipse cx="31" cy="42" rx="4" ry="7.5" transform="rotate(35 31 42)" fill="#FF8A7A"/>'),
    solid(`<rect x="45.5" y="14" width="5" height="13" rx="2.5" fill="${LEAF_DARK}"/>`),
    cast(`<path d="${CALYX_PATH}"/>`, `<path d="${TOMATO_PATH}"/>`),
    solid(`<path d="${CALYX_PATH}" fill="${LEAF}"/>`),
  ],

  avocado: [
    solid('<path d="M48 14C58 14 64 22 65 32C66 41 74 46 74 58C74 72 62.5 82 48 82C33.5 82 22 72 22 58C22 46 30 41 31 32C32 22 38 14 48 14Z" fill="#4C8C34"/>'),
    soft(`<path d="${AVOCADO_FLESH_PATH}" fill="#DCE98C"/>`),
    cast('<circle cx="48" cy="64.5" r="10.5"/>', `<path d="${AVOCADO_FLESH_PATH}"/>`),
    solid('<circle cx="48" cy="64.5" r="10.5" fill="#9B5E35"/>'),
    glint('<circle cx="44.3" cy="60.8" r="3" fill="#B97F4F"/>'),
  ],

  carrot: [
    solid(`<ellipse cx="39" cy="25" rx="4.8" ry="9" transform="rotate(-38 39 25)" fill="${LEAF}"/>`),
    solid(`<ellipse cx="57" cy="25" rx="4.8" ry="9" transform="rotate(38 57 25)" fill="${LEAF}"/>`),
    solid(`<ellipse cx="48" cy="23" rx="5.5" ry="10" fill="${LEAF_LIGHT}"/>`),
    solid('<path d="M48 82C45 82 42.5 79.5 40.5 74L30 49C26 39 34 31 48 31C62 31 70 39 66 49L55.5 74C53.5 79.5 51 82 48 82Z" fill="#FF8A2B"/>'),
    crease('<path d="M36.5 60H42M52 66H57M42.5 72.5H46.5" fill="none" stroke="#E86F14" stroke-width="2.6" stroke-linecap="round"/>'),
  ],

  eggplant: [
    detail('<g transform="translate(3 0.5) rotate(15 48 50)">'),
    solid(`<rect x="45.3" y="11.5" width="5.4" height="8" rx="2.7" fill="${LEAF_DARK}"/>`),
    solid(`<path d="${EGGPLANT_PATH}" fill="#7248B0"/>`, 0.65),
    glint('<ellipse cx="34.5" cy="58" rx="3" ry="7" transform="rotate(12 34.5 58)" fill="#9068CC"/>', 0.7),
    cast(`<path d="${EGGPLANT_CAP_PATH}"/>`, `<path d="${EGGPLANT_PATH}"/>`),
    solid(`<path d="${EGGPLANT_CAP_PATH}" fill="${LEAF}"/>`),
    detail('</g>'),
  ],

  broccoli: [
    under(solid('<path d="M30 46H66V68C66 76.5 59 82 51 82H45C37 82 30 76.5 30 68Z" fill="#AED474"/>'), 53),
    detail('<path d="M30 50H66V56C57 59.5 39 59.5 30 56Z" fill="#93C05C"/>'),
    together(solid('<circle cx="27" cy="40" r="12" fill="#3E9A4B"/>', 0.7)),
    together(solid('<circle cx="39" cy="28" r="13" fill="#3E9A4B"/>', 0.7)),
    together(solid('<circle cx="56" cy="27" r="13.5" fill="#3E9A4B"/>', 0.7)),
    together(solid('<circle cx="69" cy="40" r="12" fill="#3E9A4B"/>', 0.7)),
    together(solid('<circle cx="48" cy="41" r="14" fill="#3E9A4B"/>', 0.7)),
    together(solid('<circle cx="37" cy="45" r="10" fill="#3E9A4B"/>', 0.7)),
    together(solid('<circle cx="59" cy="45" r="10" fill="#3E9A4B"/>', 0.7)),
    together(glint('<circle cx="35" cy="23" r="5" fill="#63BB5E"/>', 0.5)),
    together(glint('<circle cx="53" cy="21" r="5.5" fill="#63BB5E"/>', 0.5)),
    together(glint('<circle cx="23" cy="37" r="4" fill="#63BB5E"/>', 0.5)),
    together(glint('<circle cx="67" cy="35" r="4" fill="#63BB5E"/>', 0.5)),
  ],

  mushroom: [
    detail(`<path d="${STEM_PATH}" fill="#E6CB9C"/>`),
    under(pale(`<path d="${STEM_PATH}" transform="translate(0 -3)" fill="#FFF7E6"/>`, '#D9BC8C'), 57),
    detail('<path d="M34 54H62L63 58C57 60.5 39 60.5 33 58Z" fill="#E6CB9C"/>'),
    solid('<path d="M14 46C14 28 29 15 48 15C67 15 82 28 82 46C82 51 78.5 54 73.5 54H22.5C17.5 54 14 51 14 46Z" fill="#B8503A"/>'),
    soft('<circle cx="33" cy="32" r="6.5" fill="#FFF7E6"/>'),
    soft('<circle cx="55" cy="25" r="4.5" fill="#FFF7E6"/>'),
    soft('<circle cx="68" cy="41" r="5" fill="#FFF7E6"/>'),
    soft('<circle cx="22" cy="44" r="3" fill="#FFF7E6"/>'),
  ],

  pepper: [
    solid(`<path d="M44 30.5C44 25 43 21 40 18L46.5 14C50.5 18 52 24 52 30.5Z" fill="${LEAF_DARK}"/>`),
    solid('<path d="M48 30C51 26 57 24.5 63 25.5C72 27 78 34.5 78 44C78 56 75.5 68 71 75.5C68.5 79.5 64.5 81.5 61 80.5C58.5 79.8 56.5 78.5 55.5 76.5C54.5 80 51.5 83 48 83C44.5 83 41.5 80 40.5 76.5C39.5 78.5 37.5 79.8 35 80.5C31.5 81.5 27.5 79.5 25 75.5C20.5 68 18 56 18 44C18 34.5 24 27 33 25.5C39 24.5 45 26 48 30Z" fill="#55B548"/>'),
    glint('<ellipse cx="28.5" cy="41" rx="3.2" ry="8" transform="rotate(12 28.5 41)" fill="#86D06E"/>'),
    crease('<path d="M40.2 75C39.1 73.3 38.6 71.5 38.6 69.5M55.8 75C56.9 73.3 57.4 71.5 57.4 69.5" fill="none" stroke="#3E9A3B" stroke-width="2.4" stroke-linecap="round"/>'),
  ],

  lemon: [
    solid(`<path d="M73.5 40C70 33 72.5 24 80 19C84 27 81.5 36 73.5 40Z" fill="${LEAF}"/>`),
    detail(`<path d="${LEMON_PATH}" transform="translate(-2 3.5) rotate(-22 48 50)" fill="#F0A800"/>`),
    solid(`<path d="${LEMON_PATH}" transform="translate(-2 0.5) rotate(-22 48 50)" fill="#FFCE1C"/>`),
    glint('<ellipse cx="31" cy="42" rx="3" ry="6" transform="rotate(40 31 42)" fill="#FFE873"/>'),
  ],

  radish: [
    solid(`<path d="${RADISH_LEAF_PATH}" transform="rotate(-44 48 36)" fill="${LEAF}"/>`),
    solid(`<path d="${RADISH_LEAF_PATH}" transform="rotate(44 48 36)" fill="${LEAF}"/>`),
    solid(`<path d="${RADISH_LEAF_PATH}" fill="${LEAF_LIGHT}"/>`),
    together(solid('<path d="M48 34C61.5 34 70.5 42 70.5 53C70.5 57.5 69 61.5 66.5 64.5C63.5 68 60 70.5 56 72.5C52 74.3 50 78 48 83C46 78 44 74.3 40 72.5C36 70.5 32.5 68 29.5 64.5C27 61.5 25.5 57.5 25.5 53C25.5 42 34.5 34 48 34Z" fill="#EE4F8B"/>')),
    together(pale('<path d="M66.5 64.5C63.5 68 60 70.5 56 72.5C52 74.3 50 78 48 83C46 78 44 74.3 40 72.5C36 70.5 32.5 68 29.5 64.5C35.5 62 41.5 66.5 48 64C54.5 61.5 60.5 67 66.5 64.5Z" fill="#FFF5F0"/>', '#E8B9C6', 'M66.5 64.5C63.5 68 60 70.5 56 72.5C52 74.3 50 78 48 83C46 78 44 74.3 40 72.5C36 70.5 32.5 68 29.5 64.5', 1.3)),
    glint('<ellipse cx="34" cy="42.5" rx="2.4" ry="4.4" transform="rotate(42 34 42.5)" fill="#FF8DB4"/>'),
  ],

  pea: [
    detail('<g transform="rotate(-20 46 50)">'),
    detail(`<path d="M78.5 50C81 50 83 48.8 84 46.5" fill="none" stroke="${LEAF_DARK}" stroke-width="3.5" stroke-linecap="round"/>`),
    solid(`<path d="${POD_PATH}" fill="#5CA83B"/>`),
    solid('<circle cx="26" cy="50" r="9.3" fill="#A8DC5A"/>'),
    solid('<circle cx="66" cy="50" r="9.3" fill="#A8DC5A"/>'),
    detail('</g>'),
    cast('<circle cx="46" cy="50" r="15"/>', `<path d="${POD_PATH}" transform="rotate(-20 46 50)"/>`),
    solid('<circle cx="46" cy="50" r="15" fill="#A8DC5A"/>'),
    glint('<circle cx="24.4" cy="53.5" r="2.5" fill="#D6F29A"/>'),
    glint('<circle cx="62" cy="39.8" r="2.5" fill="#D6F29A"/>'),
    glint('<circle cx="40" cy="41.5" r="3.3" fill="#D6F29A"/>'),
  ],

  corn: [
    solid(`<path d="${COB_PATH}" fill="#FFC42E"/>`),
    glint('<rect x="45" y="20.5" width="6" height="5" rx="2.2" fill="#FFE07A"/>'),
    glint('<rect x="41.25" y="27" width="6" height="5" rx="2.2" fill="#FFE07A"/>'),
    glint('<rect x="48.75" y="27" width="6" height="5" rx="2.2" fill="#FFE07A"/>'),
    glint('<rect x="37.5" y="33.5" width="6" height="5" rx="2.2" fill="#FFE07A"/>'),
    glint('<rect x="45" y="33.5" width="6" height="5" rx="2.2" fill="#FFE07A"/>'),
    glint('<rect x="52.5" y="33.5" width="6" height="5" rx="2.2" fill="#FFE07A"/>'),
    cast(`<path d="${HUSK_LEFT_PATH}"/><path d="${HUSK_RIGHT_PATH}"/>`, `<path d="${COB_PATH}"/>`),
    solid(`<path d="${HUSK_LEFT_PATH}" fill="#5FAE3D"/>`),
    solid(`<path d="${HUSK_RIGHT_PATH}" fill="#4C9A34"/>`),
  ],

  peach: [
    solid(`<path d="M48 27C48.5 19 55 14 64 14.5C64 22.5 57.5 28 48 27Z" fill="${LEAF}"/>`),
    detail(`<path d="${PEACH_PATH}" fill="#F27558"/>`),
    solid(`<path d="${PEACH_PATH}" transform="translate(0 -3)" fill="#FF9670"/>`),
    crease('<path d="M47.6 26.8C45.2 31 44.6 36.5 46 41.5" fill="none" stroke="#F27558" stroke-width="3" stroke-linecap="round"/>'),
    glint('<ellipse cx="30" cy="39" rx="3.5" ry="7" transform="rotate(30 30 39)" fill="#FFBFA2"/>', 0.5),
  ],
};

/**
 * Face of every character, drawn last.
 * @type {Record<string, string>}
 */
const FACE = {
  tomato: face(48, 58, { gap: 11, blush: '#FF8A7A' }),
  avocado: face(48, 39.5, { gap: 8 }),
  carrot: face(48, 45, { gap: 8.5, open: true }),
  eggplant: face(48, 60.5, { gap: 9.5, brow: true }),
  broccoli: face(48, 65, { gap: 9.5 }),
  mushroom: face(48, 66, { gap: 9, blush: '#F8B9A7', cheek: 14.5 }),
  pepper: face(48, 54, { gap: 11, open: true }),
  lemon: face(46, 52, { gap: 10, wink: true }),
  radish: face(48, 51.5, { gap: 10, blush: '#FF8DB4', cheek: 16 }),
  pea: face(46, 51, { gap: 6.5, scale: 0.8 }),
  corn: face(48, 49, { gap: 8, open: true }),
  peach: face(48, 55, { gap: 11, wink: true, blush: '#FF7468' }),
};

/**
 * Flat artwork of every character: the body as the flat look draws it.
 * @type {Record<string, string>}
 */
const FLAT = Object.fromEntries(AVATAR_KINDS.map((kind) => [kind, BODY[kind].filter((part) => part.mode !== 2).map((part) => part.svg).join('')]));

/**
 * The shared definitions block, built on first use.
 * @type {string}
 */
let defsMarkup = '';
/**
 * True while a check of the shared definitions block is queued for the end of the current task (see avatar()).
 * @type {boolean}
 */
let defsCheckQueued = false;

/**
 * Reads a #rrggbb colour.
 * @param {string} color Colour as #rrggbb.
 * @returns {number[]} Red, green and blue, 0 to 255.
 */
function channels(color) {
  /** @type {number} */
  const n = parseInt(color.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * Writes red, green and blue as a #rrggbb colour.
 * @param {number[]} rgb Red, green and blue, 0 to 255; rounded and clamped here.
 * @returns {string} The colour as #rrggbb.
 */
function toHex(rgb) {
  return `#${rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Lit version of a colour: mixed towards white.
 * @param {string} color Colour as #rrggbb.
 * @param {number} amount Share of white, 0 to 1.
 * @returns {string} The lighter colour as #rrggbb.
 */
function lit(color, amount) {
  return toHex(channels(color).map((v) => v + (255 - v) * amount));
}

/**
 * Shaded version of a colour: darker and a little richer, the way the pins' shade relates to their face (dark channels drop more than bright ones).
 * @param {string} color Colour as #rrggbb.
 * @param {number} amount How far towards the full shade, 0 to 1.
 * @returns {string} The deeper colour as #rrggbb.
 */
function deep(color, amount) {
  return toHex(channels(color).map((v) => v + (v * 0.88 * Math.pow(v / 255, 0.3) - v) * amount));
}

/**
 * Writes a number for an SVG attribute as short as possible (".32" instead of "0.32").
 * @param {number} value The number, already rounded.
 * @returns {string} Its shortest text.
 */
function short(value) {
  return String(value).replace(/^(-?)0\./, '$1.');
}

/**
 * Places the light of a soft solid so that it falls from the same upper left on screen whatever the part's turn and proportions.
 * @param {number} width Width of the box that the light spans.
 * @param {number} height Height of that box.
 * @param {number} turn Rotation of the part on screen, in degrees clockwise.
 * @returns {number[]} The light centre in fractions of the box, from its left and from its top.
 */
function lightCentre(width, height, turn) {
  // The light direction is turned back by the part's own turn, so that a turned leaf, lemon or pod is lit from the
  // same side as an upright part. A tall box would still put the light high and the shade at the bottom (the part
  // would read as lit from above), so a tall part gets its light centre exactly in the screen direction from its
  // middle, which moves it towards the side. A wide part keeps the pins' place in its box, which reads as upper left.
  /** @type {number} */
  const angle = (-turn * Math.PI) / 180;
  /** @type {number} */
  const x = LIGHT_DIR[0] * Math.cos(angle) - LIGHT_DIR[1] * Math.sin(angle);
  /** @type {number} */
  const y = LIGHT_DIR[0] * Math.sin(angle) + LIGHT_DIR[1] * Math.cos(angle);
  /** @type {number} */
  const side = width < height ? Math.sqrt(width / height) : 1;
  return [r2(0.5 + (LIGHT_REACH * x) / side), r2(0.5 + LIGHT_REACH * y * side)];
}

/**
 * Builds the radial light of one colour: lit tint at the light centre, the colour itself, a deeper shade at the far rim.
 * @param {string} id Id of the gradient.
 * @param {string} color Base colour as #rrggbb.
 * @param {number} strength Strength of the light and the shade, about 0 to 1.3.
 * @returns {string} Markup of the `<radialGradient>`, its light placed for an upright square part (placedLight() moves it for the others).
 */
function lightFor(id, color, strength) {
  /** @type {number[]} */
  const centre = lightCentre(1, 1, 0);
  return `<radialGradient id="${id}" cx="${short(centre[0])}" cy="${short(centre[1])}" r=".8"><stop offset="0" stop-color="${lit(color, 0.34 * strength)}"/><stop offset=".45" stop-color="${color}"/><stop offset="1" stop-color="${deep(color, strength)}"/></radialGradient>`;
}

/**
 * Builds the gradient of a rim: fainter on the lit side, full on the shaded side.
 * @param {string} id Id of the gradient.
 * @param {string} color Colour of the rim as #rrggbb.
 * @returns {string} Markup of the `<radialGradient>`, placed like lightFor().
 */
function rimFor(id, color) {
  /** @type {number[]} */
  const centre = lightCentre(1, 1, 0);
  return `<radialGradient id="${id}" cx="${short(centre[0])}" cy="${short(centre[1])}" r=".8"><stop offset=".25" stop-color="${color}" stop-opacity=".5"/><stop offset="1" stop-color="${color}"/></radialGradient>`;
}

/**
 * Returns the id of a gradient that every character shares, adding the gradient on first use.
 * @param {Map<string, string>} shared Gradient id per key, for the whole definitions block.
 * @param {string[]} defs Collects the definitions; a new gradient is added here.
 * @param {string} key What names the gradient, for example its colour and strength.
 * @param {(id: string) => string} build Builds the gradient markup for a new id.
 * @returns {string} The gradient id.
 */
function sharedGradient(shared, defs, key, build) {
  if (!shared.has(key)) {
    /** @type {string} */
    const id = `av-g${shared.size}`;
    shared.set(key, id);
    defs.push(build(id));
  }
  return /** @type {string} */ (shared.get(key));
}

/**
 * Returns the id of a gradient that has the colours of a base gradient and its light placed for one part, adding it on first use.
 * @param {Map<string, string>} shared Gradient id per key, for the whole definitions block.
 * @param {string[]} defs Collects the definitions; a new gradient is added here.
 * @param {string} base Id of the gradient that holds the colours, placed for an upright square part.
 * @param {number[]} box Left, top, width and height of the box that the light spans.
 * @param {number} turn Rotation of the part on screen, in degrees clockwise.
 * @param {boolean} fixed Whether the box is given in the part's own viewBox units (a joint box or a visible part) instead of being the part's own box.
 * @returns {string} The gradient id: the base itself when the part needs no other placement.
 */
function placedLight(shared, defs, base, box, turn, fixed) {
  // The new gradient refers to the base with href and overrides only the light centre and, for a box in viewBox
  // units, the units and a transform that maps the unit square onto that box: a few dozen bytes instead of a copy.
  /** @type {number[]} */
  const centre = lightCentre(box[2], box[3], turn);
  /** @type {number[]} */
  const upright = lightCentre(1, 1, 0);
  /** @type {string} */
  const space = fixed ? ` gradientUnits="userSpaceOnUse" gradientTransform="matrix(${r2(box[2])} 0 0 ${r2(box[3])} ${r2(box[0])} ${r2(box[1])})"` : '';
  if (!space && centre[0] === upright[0] && centre[1] === upright[1]) return base;
  return sharedGradient(shared, defs, `${base} ${centre.join(' ')}${space}`, (id) => `<radialGradient id="${id}" href="#${base}" cx="${short(centre[0])}" cy="${short(centre[1])}"${space}/>`);
}

/**
 * Reads one number attribute of an element's markup.
 * @param {string} svg Markup of one element.
 * @param {string} name Name of the attribute.
 * @returns {number} Its value, 0 when it is missing.
 */
function numAttr(svg, name) {
  /** @type {RegExpMatchArray | null} */
  const found = svg.match(new RegExp(`\\s${name}="([^"]*)"`));
  return found ? Number(found[1]) : 0;
}

/**
 * Finds a point on a straight line or a Bezier curve by de Casteljau's construction.
 * @param {number[][]} ctrl Control points as [x, y], from the start point to the end point.
 * @param {number} t Position along the curve, 0 at the start and 1 at the end.
 * @returns {number[]} The point as [x, y].
 */
function curveAt(ctrl, t) {
  /** @type {number[][]} */
  let points = ctrl;
  while (points.length > 1) {
    /** @type {number[][]} */
    const prev = points;
    points = prev.slice(1).map((p, k) => [prev[k][0] + (p[0] - prev[k][0]) * t, prev[k][1] + (p[1] - prev[k][1]) * t]);
  }
  return points[0];
}

/**
 * Joins boxes into the smallest box that holds them all.
 * @param {number[][]} boxes Boxes as left, top, width and height; at least one.
 * @returns {number[]} The joint box as left, top, width and height.
 */
function joinBoxes(boxes) {
  /** @type {number} */
  const left = Math.min(...boxes.map((b) => b[0]));
  /** @type {number} */
  const top = Math.min(...boxes.map((b) => b[1]));
  /** @type {number} */
  const right = Math.max(...boxes.map((b) => b[0] + b[2]));
  /** @type {number} */
  const bottom = Math.max(...boxes.map((b) => b[1] + b[3]));
  return [left, top, right - left, bottom - top];
}

/**
 * Measures the box of a part's own shape before its transform, which is the box its gradient spans.
 * @param {string} svg Markup of one path, circle, ellipse or rect; path data with absolute M, L, H, V, C, Q and Z commands only.
 * @returns {number[]} Left, top, width and height in viewBox units.
 * @throws {Error} When the path data uses another command (a relative one or an arc), whose box this cannot measure.
 */
function shapeBox(svg) {
  if (svg.startsWith('<circle')) return [numAttr(svg, 'cx') - numAttr(svg, 'r'), numAttr(svg, 'cy') - numAttr(svg, 'r'), 2 * numAttr(svg, 'r'), 2 * numAttr(svg, 'r')];
  if (svg.startsWith('<ellipse')) return [numAttr(svg, 'cx') - numAttr(svg, 'rx'), numAttr(svg, 'cy') - numAttr(svg, 'ry'), 2 * numAttr(svg, 'rx'), 2 * numAttr(svg, 'ry')];
  if (svg.startsWith('<rect')) return [numAttr(svg, 'x'), numAttr(svg, 'y'), numAttr(svg, 'width'), numAttr(svg, 'height')];
  /** @type {RegExpMatchArray | null} */
  const data = svg.match(/\sd="([^"]*)"/);
  /** @type {string[]} */
  const tokens = (data && data[1].match(/[A-Za-z]|-?(?:\d+\.?\d*|\.\d+)/g)) || [];
  /** @type {number[][]} */
  const points = [];
  /** @type {number[]} */
  let at = [0, 0];
  /** @type {string} */
  let command = 'M';
  /** @type {number} */
  let i = 0;
  while (i < tokens.length) {
    if (/[A-Za-z]/.test(tokens[i])) {
      command = tokens[i];
      if (command !== 'Z' && command !== 'z' && !Object.prototype.hasOwnProperty.call(PATH_ARGS, command)) {
        throw new Error(`avatars.js: path command "${command}" is not supported in shaded parts; use absolute M, L, H, V, C, Q or Z`);
      }
      i += 1;
      continue;
    }
    /** @type {number} */
    const count = PATH_ARGS[command] || 0;
    /** @type {number[]} */
    const values = tokens.slice(i, i + Math.max(count, 1)).map(Number);
    i += Math.max(count, 1);
    if (!count) continue;
    /** @type {number[][]} */
    const ctrl = [at];
    for (/** @type {number} */ let k = 0; k + 1 < count; k += 2) ctrl.push([values[k], values[k + 1]]);
    if (command === 'H') ctrl.push([values[0], at[1]]);
    if (command === 'V') ctrl.push([at[0], values[0]]);
    /** @type {number} */
    const steps = ctrl.length > 2 ? 16 : 1;
    for (/** @type {number} */ let step = 1; step <= steps; step += 1) points.push(curveAt(ctrl, step / steps));
    at = ctrl[ctrl.length - 1];
  }
  return points.length ? joinBoxes(points.map((p) => [p[0], p[1], 0, 0])) : [0, 0, 1, 1];
}

/**
 * Adds up the rotations in the transform attribute of an element: its turn on screen.
 * @param {string} svg Markup of the element; only its own start tag is read.
 * @returns {number} The sum of its rotate() angles in degrees clockwise, 0 without any.
 */
function turnOf(svg) {
  /** @type {RegExpMatchArray | null} */
  const found = svg.match(/^<[a-z]+[^>]*\stransform="([^"]*)"/);
  /** @type {string[]} */
  const turns = (found && found[1].match(/rotate\(-?[\d.]+/g)) || [];
  return turns.reduce((sum, item) => sum + Number(item.slice(7)), 0);
}

/**
 * Builds the shading group of one character: its body painted again bottom to top, solid parts with their light.
 * @param {string} kind Character id, one of AVATAR_KINDS.
 * @param {Map<string, string>} shared Gradient id per key, shared by every character; new ones are added here.
 * @param {string[]} defs Collects the gradients and clips the group needs.
 * @returns {string} Markup of `<g id="av-s-KIND">`.
 */
function solidGroup(kind, shared, defs) {
  /** @type {string[]} */
  const out = [];
  /** @type {number[]} */
  const turns = [0];
  /** @type {Part[]} */
  const joint = BODY[kind].filter((part) => part.together && part.mode === 1);
  /** @type {number[] | null} */
  const jointBox = joint.length ? joinBoxes(joint.map((part) => shapeBox(part.svg))) : null;
  /** @type {number} */
  const jointLight = joint.length ? joint[0].light || 1 : 1;
  BODY[kind].forEach((part, index) => {
    if (part.mode === 0 && part.svg.startsWith('<g')) turns.push(turns[turns.length - 1] + turnOf(part.svg));
    if (part.mode === 0 && part.svg.startsWith('</g')) turns.pop();
    if (part.mode === 2) {
      /** @type {string} */
      const clip = `av-k-${kind}${index}`;
      defs.push(`<clipPath id="${clip}">${part.onto}</clipPath>`);
      out.push(`<g clip-path="url(#${clip})" fill="#062b17" fill-opacity=".09"><g transform="translate(.7 1.2)">${part.svg}</g><g transform="translate(1.4 2.4)">${part.svg}</g></g>`);
      return;
    }
    if (part.mode === 4) {
      /** @type {RegExpMatchArray | null} */
      const stroke = part.svg.match(/stroke="(#[0-9A-Fa-f]{6})"/);
      out.push(stroke ? part.svg.replace(stroke[0], `stroke="${deep(deep(stroke[1], 1), 1)}" stroke-opacity=".55"`) : part.svg);
      return;
    }
    /** @type {RegExpMatchArray | null} */
    const found = part.mode === 0 ? null : part.svg.match(/fill="(#[0-9A-Fa-f]{6})"/);
    if (!found) {
      out.push(part.svg);
      return;
    }
    /** @type {string} */
    const color = found[1].toUpperCase();
    /** @type {number} */
    const turn = turns[turns.length - 1] + turnOf(part.svg);
    if (part.mode === 3) {
      /** @type {string} */
      const bright = lit(color, 0.42 * (part.light || 1));
      if (!part.together || !jointBox) {
        out.push(part.svg.replace(found[0], `fill="${bright}"`));
        return;
      }
      /** @type {string} */
      const glintBase = sharedGradient(shared, defs, `${bright} ${jointLight}`, (id) => lightFor(id, bright, jointLight));
      out.push(part.svg.replace(found[0], `fill="url(#${placedLight(shared, defs, glintBase, jointBox, turn, true)})"`));
      return;
    }
    /** @type {number} */
    const strength = part.light || 1;
    /** @type {string} */
    const base = sharedGradient(shared, defs, `${color} ${strength}`, (id) => lightFor(id, color, strength));
    /** @type {number[]} */
    const own = shapeBox(part.svg);
    /** @type {number[]} */
    const box = part.together && jointBox ? jointBox : part.top ? [own[0], part.top, own[2], own[1] + own[3] - part.top] : own;
    out.push(part.svg.replace(found[0], `fill="url(#${placedLight(shared, defs, base, box, turn, box !== own)})"`));
    if (part.rim) {
      /** @type {string} */
      const rim = part.rim;
      /** @type {string} */
      const clip = `av-k-${kind}${index}`;
      /** @type {string} */
      const shape = part.svg.replace(found[0], '');
      /** @type {string} */
      const line = part.edge ? shape.replace(/ d="[^"]*"/, ` d="${part.edge}"`) : shape;
      /** @type {string} */
      const rimBase = sharedGradient(shared, defs, `rim ${rim}`, (id) => rimFor(id, rim));
      defs.push(`<clipPath id="${clip}">${shape}</clipPath>`);
      out.push(`<g clip-path="url(#${clip})">${line.replace('/>', ` fill="none" stroke="url(#${placedLight(shared, defs, rimBase, shapeBox(line), turn, false)})" stroke-width="2.6"/>`)}</g>`);
    }
  });
  return `<g id="av-s-${kind}">${out.join('')}</g>`;
}

/**
 * Returns the shared definitions block that the shading layer of every avatar uses: one group per character plus its gradients and clips.
 * @returns {string} Markup of a zero-size `<svg>` holding the definitions.
 */
export function avatarDefs() {
  if (!defsMarkup) {
    /** @type {Map<string, string>} */
    const shared = new Map();
    /** @type {string[]} */
    const defs = [];
    /** @type {string[]} */
    const groups = AVATAR_KINDS.map((kind) => solidGroup(kind, shared, defs));
    defsMarkup = `<svg id="${DEFS_ID}" data-v="${DEFS_VERSION}" aria-hidden="true" focusable="false" width="0" height="0" style="position:absolute;width:0;height:0;overflow:hidden;pointer-events:none"><defs>${defs.join('')}${groups.join('')}</defs></svg>`;
  }
  return defsMarkup;
}

/**
 * Puts the shared definitions block into the document once (again after it was removed or came from an older version of this module); does nothing without a document.
 * @returns {void}
 */
function ensureDefs() {
  if (typeof document === 'undefined' || !document.documentElement) return;
  /** @type {Element | null} */
  const found = document.getElementById(DEFS_ID);
  if (found && found.getAttribute('data-v') === DEFS_VERSION) return;
  if (found) found.remove();
  (document.body || document.documentElement).insertAdjacentHTML('beforeend', avatarDefs());
}

/**
 * Tells where a bare figure (avatar(kind, bg, size, { bare: true })) touches the ground, so a contact shadow can sit right under it.
 * @param {string} kind Character id, one of AVATAR_KINDS; an unknown id gives the tomato.
 * @returns {AvatarFoot} Contact point and width, in fractions of the avatar size.
 */
export function avatarFoot(kind) {
  /** @type {string} */
  const id = Object.prototype.hasOwnProperty.call(BODY, kind) ? kind : 'tomato';
  return { x: 0.5, y: Math.round((BARE_GROUND / BARE_SIDE) * 1000) / 1000, w: Math.round((BARE_FOOT[id] / BARE_SIDE) * 1000) / 1000 };
}

/**
 * Builds the inline SVG markup of one avatar.
 * @param {string} kind Character id, one of AVATAR_KINDS; an unknown id gives the tomato.
 * @param {number} [bg] Index into AVATAR_BGS, wrapping around; default 0. Ignored by the bare variant.
 * @param {number} [size] Width and height in pixels; default 40.
 * @param {AvatarOpts} [opts] Variants: { bare: true } leaves out the disc and frames the figure to stand on the bottom edge (for the map, which draws the contact shadow; see avatarFoot()).
 * @returns {string} The `<svg class="av">` markup.
 */
export function avatar(kind, bg, size, opts) {
  /** @type {string} */
  const id = Object.prototype.hasOwnProperty.call(BODY, kind) ? kind : 'tomato';
  /** @type {number} */
  const count = AVATAR_BGS.length;
  /** @type {number} */
  const raw = Number(bg);
  /** @type {number} */
  const index = Number.isFinite(raw) ? ((Math.trunc(raw) % count) + count) % count : 0;
  /** @type {number} */
  const px = typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : 40;
  /** @type {string} */
  const figure = `${FLAT[id]}<g class="av__solid" style="display:var(--avatar-solid,none)"><use href="#av-s-${id}"/></g>${FACE[id]}`;
  ensureDefs();
  /* the caller may put the markup in place by replacing an ancestor of the block, which removes it: look again once
     the current script is done */
  if (!defsCheckQueued && typeof queueMicrotask === 'function') {
    defsCheckQueued = true;
    queueMicrotask(() => {
      defsCheckQueued = false;
      ensureDefs();
    });
  }
  if (opts && opts.bare) {
    /** @type {number[]} */
    const origin = BARE_ORIGIN[id];
    return `<svg class="av av--bare" viewBox="${origin[0]} ${origin[1]} ${BARE_SIDE} ${BARE_SIDE}" width="${px}" height="${px}" role="img" aria-label="${t('avatar.label', { name: NAMES[id] })}">${figure}</svg>`;
  }
  return `<svg class="av" viewBox="0 0 96 96" width="${px}" height="${px}" role="img" aria-label="${t('avatar.label', { name: NAMES[id] })}"><circle cx="48" cy="48" r="48" fill="${AVATAR_BGS[index]}"/>${figure}</svg>`;
}
