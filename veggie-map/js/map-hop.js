/**
 * The hop arc of the 果冻跳跳 look: a dotted arc that leaps from the user's own place ("我") to the chosen venue,
 * with a few ground shadows under it that shrink along the way, so the walk to the venue reads as a short hop.
 *
 * Technique: a small SVG overlay inside the map's canvas container, redrawn from projected points on every camera
 * change. A MapLibre line layer would lie flat on the ground; the hop has to rise off the map towards the viewer,
 * which a screen-space curve between two projected ground points does at any pitch, bearing and zoom. The overlay
 * sits under the markers in the map's own stacking context (so it can never cover the bars, the sheet or the map
 * buttons), catches no pointer events, and one redraw is five projections and a handful of attribute writes.
 * When 我 lies outside the visible part of the map, no curve is drawn from off screen: the arc shrinks to a short stub
 * from the venue that starts at a small 我 badge whose arrow points the way to the user's place.
 * js/map.js owns it: it decides when the arc shows (the look's --map-hop token, a selection, the map tab) and calls
 * update() from its move handler. Colours and timing come from css/map.css (.map-hop*), which turns the drawing
 * animation off under reduced motion.
 */
import { reducedMotion } from './dom.js';
import { curvePoints, towardPlace } from './frame.js';
import { t } from './i18n.js';

/**
 * @typedef {{x: number, y: number}} Pixel
 * @typedef {(lng: number, lat: number) => Pixel} Projector
 * @typedef {{lng: number, lat: number}} Place
 * @typedef {{from: Place, to: Place, rise: number}} HopPlaces
 * @typedef {{left: number, top: number, right: number, bottom: number}} Box
 * @typedef {{
 *   show: (places: HopPlaces, fresh: boolean) => void,
 *   update: () => void,
 *   hide: () => void,
 *   visible: () => boolean,
 *   line: () => Pixel[],
 *   element: SVGSVGElement
 * }} Hop
 */

/** @type {string} */
const SVG_NS = 'http://www.w3.org/2000/svg';
/** Id of the mask that draws the arc in, from 我 to the venue. @type {string} */
const MASK_ID = 'vm-hop-reveal';
/**
 * The ground shadows under the arc: where they lie along the way (0 = 我, 1 = the venue) and how big they are
 * against the first one; they shrink along the way.
 * @type {Array<{at: number, size: number}>}
 */
const SHADOWS = [
  { at: 0.24, size: 1 },
  { at: 0.5, size: 0.78 },
  { at: 0.76, size: 0.58 },
];
/** Radius of the first ground shadow, in pixels, seen from straight above. @type {number} */
const SHADOW_RADIUS = 7;
/** How high the arc rises over its higher end, as a share of the distance between the ends on screen. @type {number} */
const RISE_SHARE = 0.32;
/** The arc never rises less than this (pixels), so a close venue still gets a visible hop. @type {number} */
const RISE_MIN = 34;
/** Nor more than this, so a far venue does not throw the arc over the whole screen. @type {number} */
const RISE_MAX = 150;
/** Pixels the arc starts above the ground point of 我, at the figure's feet. @type {number} */
const START_UP = 6;
/**
 * When 我 is outside the visible part of the map, the arc is only a stub from the venue towards 我, and starts at a
 * small 我 badge that points the way to the user's place. The badge sits at the edge of the visible part, where the
 * way leaves it, so it reads as "我 is off this way" and never as a place in the middle of the map; this is the
 * stub's length when the venue itself is off the visible part (pixels).
 * @type {number}
 */
const STUB_MAX = 120;
/** The shortest stub, so the badge stays clear of the selected pin. @type {number} */
const STUB_MIN = 64;
/** Room kept between the badge and the edge of the visible part (pixels). @type {number} */
const STUB_EDGE = 22;
/** Radius of the 我 badge (pixels). @type {number} */
const BADGE_R = 11;
/**
 * The way to 我 is read from a point this far (metres) from the venue towards 我, not from 我's own projection: a far
 * 我 can lie past the horizon of a leaning map, where the projection mirrors it and would point the wrong way.
 * @type {number}
 */
const POINTER_METRES = 300;
/** Segments the arc is cut into when js/map.js asks where it runs (to fade the friends' bubbles it crosses). @type {number} */
const LINE_STEPS = 24;

/**
 * Make an SVG element with attributes.
 * @param {string} name The tag name.
 * @param {Record<string, string>} attributes The attributes to set.
 * @returns {SVGElement} The element.
 */
function svg(name, attributes) {
  /** @type {SVGElement} */
  const node = /** @type {SVGElement} */ (document.createElementNS(SVG_NS, name));
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

/**
 * Give the point between two places at a share of the way, along the ground.
 * @param {Place} a The start.
 * @param {Place} b The end.
 * @param {number} t The share of the way, 0 to 1.
 * @returns {Place} The place in between.
 */
function between(a, b, t) {
  return { lng: a.lng + (b.lng - a.lng) * t, lat: a.lat + (b.lat - a.lat) * t };
}

/**
 * Say how high the arc rises over its higher end for a given distance between its ends on screen; js/map.js uses the
 * same rule to keep room for the arc when it frames 我 and the venue together.
 * @param {number} span The distance between the two ends, in pixels.
 * @returns {number} The rise in pixels, between RISE_MIN and RISE_MAX.
 */
export function riseFor(span) {
  return Math.min(RISE_MAX, Math.max(RISE_MIN, span * RISE_SHARE));
}

/**
 * Tell how far a ray from a point inside a box runs before it leaves the box, kept STUB_EDGE inside its edges.
 * @param {Pixel} from The start of the ray, inside the box.
 * @param {Pixel} dir The direction, of length 1.
 * @param {Box} box The box.
 * @returns {number} The distance in pixels (0 when the start already lies outside the shrunken box).
 */
function reachInside(from, dir, box) {
  /** @type {number} */
  let reach = Infinity;
  /** @type {number} */
  const left = box.left + STUB_EDGE;
  /** @type {number} */
  const right = box.right - STUB_EDGE;
  /** @type {number} */
  const top = box.top + STUB_EDGE;
  /** @type {number} */
  const bottom = box.bottom - STUB_EDGE;
  if (dir.x > 1e-6) reach = Math.min(reach, (right - from.x) / dir.x);
  if (dir.x < -1e-6) reach = Math.min(reach, (left - from.x) / dir.x);
  if (dir.y > 1e-6) reach = Math.min(reach, (bottom - from.y) / dir.y);
  if (dir.y < -1e-6) reach = Math.min(reach, (top - from.y) / dir.y);
  return Math.max(0, reach);
}

/**
 * Tell whether a point lies inside a box.
 * @param {Pixel} point The point.
 * @param {Box} box The box.
 * @returns {boolean} True when it lies inside or on the edge.
 */
function within(point, box) {
  return point.x >= box.left && point.x <= box.right && point.y >= box.top && point.y <= box.bottom;
}

/**
 * Round a pixel value for an SVG attribute.
 * @param {number} value A coordinate in pixels.
 * @returns {string} The value with one decimal.
 */
function px(value) {
  return value.toFixed(1);
}

/**
 * Build the hop overlay in a container (the map's canvas container, under the markers). It starts hidden.
 * @param {HTMLElement} container The element the overlay is put in.
 * @param {Projector} project Gives container pixels for a place on the ground, with the camera of the moment.
 * @param {() => number} squash Tells how round a circle on the ground looks right now: cos(pitch), 1 from above.
 * @param {() => Box} visibleBox Gives the part of the container the interface leaves visible, in container pixels.
 * @returns {Hop} The overlay's controls.
 */
export function createHop(container, project, squash, visibleBox) {
  /** @type {SVGSVGElement} */
  const root = /** @type {SVGSVGElement} */ (svg('svg', { class: 'map-hop', 'aria-hidden': 'true', focusable: 'false' }));
  /** @type {SVGElement} */
  const defs = svg('defs', {});
  /** @type {SVGElement} */
  const mask = svg('mask', { id: MASK_ID, maskUnits: 'userSpaceOnUse', x: '-4000', y: '-4000', width: '8000', height: '8000' });
  /** @type {SVGElement} */
  const reveal = svg('path', { class: 'map-hop__reveal', pathLength: '1' });
  mask.append(reveal);
  defs.append(mask);
  /** @type {SVGElement} */
  const shadows = svg('g', { class: 'map-hop__shadows' });
  /** @type {SVGElement[]} */
  const spots = SHADOWS.map(makeShadow);
  /** @type {SVGElement} */
  const arc = svg('g', { class: 'map-hop__arc' });
  /** @type {SVGElement} */
  const halo = svg('path', { class: 'map-hop__halo' });
  /** @type {SVGElement} */
  const dots = svg('path', { class: 'map-hop__dots' });
  arc.append(halo, dots);
  /* the 我 badge at the start of a stub, with a small arrow that points the way to the user's place */
  /** @type {SVGElement} */
  const badge = svg('g', { class: 'map-hop__badge' });
  /** @type {SVGElement} */
  const pointer = svg('path', { class: 'map-hop__pointer', d: `M${BADGE_R + 7} 0L${BADGE_R - 1} -6L${BADGE_R - 1} 6Z` });
  /** @type {SVGElement} */
  const disc = svg('circle', { class: 'map-hop__disc', r: String(BADGE_R) });
  /** @type {SVGElement} */
  const word = svg('text', { class: 'map-hop__word', 'text-anchor': 'middle', 'dominant-baseline': 'central' });
  word.textContent = t('map.hopBadge');
  /* "Moi" needs a smaller size than one Chinese character to stay inside the disc */
  if (word.textContent.length > 2) word.style.fontSize = '9.5px';
  badge.append(pointer, disc, word);
  badge.style.display = 'none';
  root.append(defs, shadows, arc, badge);
  root.style.display = 'none';
  container.prepend(root);

  /** @type {HopPlaces | null} */
  let places = null;
  /** @type {string} */
  let lastPath = '';
  /** The curve as last drawn: start, control point and end, in container pixels. @type {Pixel[]} */
  let curve = [];
  /** The curve sampled into a polyline, made when first asked for after a redraw. @type {Pixel[] | null} */
  let sampled = null;

  /**
   * Make one ground shadow of the arc and put it in the shadow group.
   * @param {{at: number, size: number}} _shadow Where it lies along the way and how big it is (read in update()).
   * @param {number} index Its place in SHADOWS, which staggers its fade-in.
   * @returns {SVGElement} The ellipse.
   */
  function makeShadow(_shadow, index) {
    /** @type {SVGElement} */
    const spot = svg('ellipse', { class: 'map-hop__shadow' });
    spot.style.setProperty('--map-hop-i', String(index));
    shadows.append(spot);
    return spot;
  }

  /**
   * Put one ground shadow on a pixel of the ground, with the size it has at its place along the way.
   * @param {SVGElement} spot The ellipse.
   * @param {Pixel} at Its centre, in container pixels.
   * @param {number} share Its size against the first shadow.
   * @param {number} flat How round a circle on the ground looks: cos(pitch).
   * @returns {void}
   */
  function placeShadow(spot, at, share, flat) {
    /** @type {number} */
    const r = SHADOW_RADIUS * share;
    spot.setAttribute('cx', px(at.x));
    spot.setAttribute('cy', px(at.y));
    spot.setAttribute('rx', px(r));
    spot.setAttribute('ry', px(Math.max(2, r * flat)));
  }

  /**
   * Find the way from the venue to 我 on screen, from a point a short way along the ground towards 我 (it projects in
   * front of the camera even when 我 lies past the horizon), and how far 我 is on screen along that way.
   * @param {HopPlaces} two The user's place and the venue.
   * @param {Pixel} home Where 我 is projected (mirrored when it lies past the horizon).
   * @param {Pixel} end Where the venue is projected.
   * @returns {{dir: Pixel, length: number, mirrored: boolean}} The direction (length 1), the distance to 我 in pixels
   *   (estimated from the near point when 我 is far), and whether 我's own projection points the other way.
   */
  function wayToHome(two, home, end) {
    /** @type {{place: Place, share: number}} */
    const near = towardPlace(two.to, two.from, POINTER_METRES);
    /** @type {Pixel} */
    const nearPx = near.share >= 1 ? home : project(near.place.lng, near.place.lat);
    /** @type {number} */
    const step = Math.hypot(nearPx.x - end.x, nearPx.y - end.y);
    /** @type {number} */
    const direct = Math.hypot(home.x - end.x, home.y - end.y) || 1;
    if (step < 1e-3) return { dir: { x: (home.x - end.x) / direct, y: (home.y - end.y) / direct }, length: direct, mirrored: false };
    /** @type {Pixel} */
    const dir = { x: (nearPx.x - end.x) / step, y: (nearPx.y - end.y) / step };
    /** @type {boolean} */
    const mirrored = (home.x - end.x) * dir.x + (home.y - end.y) * dir.y <= 0;
    return { dir, length: near.share >= 1 ? step : step / near.share, mirrored };
  }

  /**
   * Find where a stub starts when 我 lies outside the visible part of the map: on the way from the venue towards 我, at
   * the edge of the visible part (STUB_EDGE inside it), at least STUB_MIN pixels from the venue. The badge always goes
   * to the edge: 我 lies beyond it, and a badge in the middle of the map would read as 我 being right there (a venue
   * of the inner ring is 4 to 17 km away). The estimated distance to 我 (way.length) is not used for that.
   * @param {{dir: Pixel, length: number}} way The way to 我 on screen (from wayToHome()).
   * @param {Pixel} end Where the venue is projected.
   * @param {Box} box The visible part.
   * @returns {{at: Pixel, dir: Pixel}} The start of the stub and the direction towards 我 (length 1).
   */
  function stubStart(way, end, box) {
    /** @type {Pixel} */
    const dir = way.dir;
    /** @type {number} */
    const reach = within(end, box) ? reachInside(end, dir, box) : STUB_MAX;
    /** @type {number} */
    const run = Math.max(STUB_MIN, reach);
    return { at: { x: end.x + dir.x * run, y: end.y + dir.y * run }, dir };
  }

  /**
   * Redraw the arc and its shadows for the camera of this moment.
   * @returns {void}
   */
  function update() {
    if (!places) return;
    /** @type {Pixel} */
    const home = project(places.from.lng, places.from.lat);
    /** @type {Pixel} */
    const end = project(places.to.lng, places.to.lat);
    /** @type {Box} */
    const box = visibleBox();
    /** @type {{dir: Pixel, length: number, mirrored: boolean}} */
    const way = wayToHome(places, home, end);
    /* 我 off the visible part (or past the horizon, where its projection is mirrored): no curve that starts off
       screen, only a stub from a 我 badge that points the way */
    /** @type {{at: Pixel, dir: Pixel} | null} */
    const stub = within(home, box) && !way.mirrored ? null : stubStart(way, end, box);
    /** @type {Pixel} */
    const start = stub ? stub.at : home;
    if (stub) {
      badge.style.display = '';
      badge.setAttribute('transform', `translate(${px(start.x)} ${px(start.y)})`);
      pointer.setAttribute('transform', `rotate(${px((Math.atan2(stub.dir.y, stub.dir.x) * 180) / Math.PI)})`);
    } else {
      badge.style.display = 'none';
    }
    /** @type {number} */
    const sx = start.x;
    /** @type {number} */
    const sy = stub ? start.y : start.y - START_UP;
    /** @type {number} */
    const ex = end.x;
    /** @type {number} */
    const ey = end.y - places.rise;
    /** @type {number} */
    const span = Math.hypot(ex - sx, ey - sy);
    /* on a stub the badge sits at the edge of the visible part: the arc keeps its peak inside it, so no dotted line
       leaves the screen (a badge at the top edge gets an almost straight line) */
    /** @type {number} */
    const rise = stub ? Math.min(riseFor(span), Math.max(0, Math.min(sy, ey) - box.top - STUB_EDGE / 2)) : riseFor(span);
    /* a quadratic curve peaks halfway between its ends and its control point: put the peak `rise` above the higher end */
    /** @type {number} */
    const cx = (sx + ex) / 2;
    /* on a stub the ends are far apart in height (the badge at an edge): there the control point is solved so the
       curve's real peak is `rise` above the higher end (peak h, ends y0 and y2: c = h - sqrt((h - y0)(h - y2))) */
    /** @type {number} */
    const peak = Math.min(sy, ey) - rise;
    /** @type {number} */
    const cy = stub ? peak - Math.sqrt(Math.max(0, (peak - sy) * (peak - ey))) : 2 * peak - (sy + ey) / 2;
    /** @type {string} */
    const path = `M${px(sx)} ${px(sy)}Q${px(cx)} ${px(cy)} ${px(ex)} ${px(ey)}`;
    if (path !== lastPath) {
      lastPath = path;
      curve = [{ x: sx, y: sy }, { x: cx, y: cy }, { x: ex, y: ey }];
      sampled = null;
      halo.setAttribute('d', path);
      dots.setAttribute('d', path);
      reveal.setAttribute('d', path);
    }
    /** @type {number} */
    const flat = squash();
    for (/** @type {number} */ let index = 0; index < SHADOWS.length; index += 1) {
      /** @type {{at: number, size: number}} */
      const shadow = SHADOWS[index];
      /* on a stub the shadows lie along the stub on screen; on a whole arc, along the ground between the two places */
      /** @type {Pixel} */
      const at = stub
        ? { x: start.x + (end.x - start.x) * shadow.at, y: start.y + (end.y - start.y) * shadow.at }
        : groundPixel(places.from, places.to, shadow.at);
      placeShadow(spots[index], at, shadow.size, flat);
    }
  }

  /**
   * Project the point a share of the way along the ground between two places.
   * @param {Place} from The start.
   * @param {Place} to The end.
   * @param {number} share The share of the way, 0 to 1.
   * @returns {Pixel} Its container pixel.
   */
  function groundPixel(from, to, share) {
    /** @type {Place} */
    const place = between(from, to, share);
    return project(place.lng, place.lat);
  }

  /**
   * Run the drawing-in animation once (not under reduced motion): the arc is masked while it plays.
   * @returns {void}
   */
  function play() {
    root.classList.remove('is-new');
    dots.removeAttribute('mask');
    halo.removeAttribute('mask');
    if (reducedMotion()) return;
    dots.setAttribute('mask', `url(#${MASK_ID})`);
    halo.setAttribute('mask', `url(#${MASK_ID})`);
    if (root.getBoundingClientRect().width >= 0) root.classList.add('is-new');
  }

  /**
   * End the drawing-in: take the mask off once its animation has run.
   * @returns {void}
   */
  function settle() {
    dots.removeAttribute('mask');
    halo.removeAttribute('mask');
    root.classList.remove('is-new');
  }

  reveal.addEventListener('animationend', settle);

  /**
   * Show the arc between two places; a fresh selection draws it in.
   * @param {HopPlaces} next The user's place, the venue and how high above its spot the arc ends.
   * @param {boolean} fresh True for a newly selected venue: the arc draws itself in.
   * @returns {void}
   */
  function show(next, fresh) {
    places = next;
    root.style.display = '';
    update();
    if (fresh) play();
  }

  /**
   * Hide the arc.
   * @returns {void}
   */
  function hide() {
    places = null;
    lastPath = '';
    curve = [];
    sampled = null;
    root.style.display = 'none';
    root.classList.remove('is-new');
  }

  /**
   * Tell whether the arc is on screen.
   * @returns {boolean} True while it shows.
   */
  function visible() {
    return places !== null;
  }

  /**
   * Give where the arc runs now, as a polyline in container pixels (the badge of a stub not included).
   * @returns {Pixel[]} The points from the start to the venue, or none while the arc is hidden.
   */
  function line() {
    if (!places || curve.length !== 3) return [];
    if (!sampled) sampled = curvePoints(curve[0], curve[1], curve[2], LINE_STEPS);
    return sampled;
  }

  return { show, update, hide, visible, line, element: root };
}
