/**
 * Pure geometry for framing a selected venue on the map, kept apart from js/map.js so it can be tested without a
 * browser (dev/test-store.mjs).
 *
 * frameShift() is the post-move check: given the boxes that must be seen (the raised pin, its name tag, the top of the
 * hop arc, the user's figure), the clear part of the map measured from the real interface (below the chip row, above
 * the scope line and the sheet) and the boxes the pin and its tag must stay out of (the map buttons), it says how far
 * to slide the picture, or how much smaller it has to become, for everything to fit.
 * hopInset() shares out the height of a short map band between the room of the pin, its tag and the arc's rise.
 */

/**
 * @typedef {{left: number, top: number, right: number, bottom: number}} Rect
 * @typedef {{dx: number, dy: number, shrink: number, ok: boolean}} Shift
 */

/** Pixels a box may stick out before it counts as hidden (rounding of measured boxes). @type {number} */
const SLACK = 0.5;
/** How much smaller the picture is made when the pin and its tag cannot slide clear of a button. @type {number} */
const DODGE_SHRINK = 1.15;

/**
 * Join boxes into the smallest box that holds them all.
 * @param {Rect[]} boxes At least one box.
 * @returns {Rect} The box around them.
 */
export function unionOf(boxes) {
  /** @type {Rect} */
  const all = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  for (const box of boxes) {
    all.left = Math.min(all.left, box.left);
    all.top = Math.min(all.top, box.top);
    all.right = Math.max(all.right, box.right);
    all.bottom = Math.max(all.bottom, box.bottom);
  }
  return all;
}

/**
 * Move a box by a number of pixels.
 * @param {Rect} box The box.
 * @param {number} dx Pixels to the right.
 * @param {number} dy Pixels down.
 * @returns {Rect} The moved box.
 */
function moved(box, dx, dy) {
  return { left: box.left + dx, top: box.top + dy, right: box.right + dx, bottom: box.bottom + dy };
}

/**
 * Tell whether two boxes overlap by more than the slack.
 * @param {Rect} a One box.
 * @param {Rect} b The other.
 * @returns {boolean} True when they overlap.
 */
export function overlaps(a, b) {
  return a.left < b.right - SLACK && a.right > b.left + SLACK && a.top < b.bottom - SLACK && a.bottom > b.top + SLACK;
}

/**
 * Tell whether a box lies inside another, give or take the slack.
 * @param {Rect} inner The box that should be inside.
 * @param {Rect} outer The box around it.
 * @returns {boolean} True when it lies inside.
 */
export function inside(inner, outer) {
  return inner.left >= outer.left - SLACK && inner.right <= outer.right + SLACK && inner.top >= outer.top - SLACK && inner.bottom <= outer.bottom + SLACK;
}

/**
 * Give the shift along one axis that brings a span inside a range (0 when it already lies inside).
 * @param {number} low Start of the span.
 * @param {number} high End of the span.
 * @param {number} min Start of the range.
 * @param {number} max End of the range.
 * @returns {number} The shift in pixels; positive moves the span towards the end of the range.
 */
function intoRange(low, high, min, max) {
  if (low < min - SLACK) return min - low;
  if (high > max + SLACK) return max - high;
  return 0;
}

/**
 * Work out how to make a set of boxes seen: slide them into the clear part of the map and the pin and its tag off the
 * boxes they must not touch, or, when they do not fit, make the picture smaller around them.
 * @param {Rect[]} parts Every box that must lie inside the clear part (the pin, its tag, the arc top, the user).
 * @param {Rect[]} solid The boxes that must also stay off the keep-out boxes (the pin, its tag and the user while the
 *   whole hop arc shows).
 * @param {Rect[]} keepOut Boxes nothing solid may cover (the map buttons).
 * @param {Rect} clear The clear part of the map, in the same pixels.
 * @returns {Shift} How far to slide the picture (dx right, dy down), the factor it must shrink by (1 = none) and ok when
 *   nothing has to change.
 */
export function frameShift(parts, solid, keepOut, clear) {
  /** @type {Rect} */
  const all = unionOf(parts);
  /** @type {number} */
  const wide = all.right - all.left;
  /** @type {number} */
  const tall = all.bottom - all.top;
  /** @type {number} */
  const room = clear.right - clear.left;
  /** @type {number} */
  const high = clear.bottom - clear.top;
  if (wide > room + SLACK || tall > high + SLACK) {
    return {
      dx: (clear.left + clear.right) / 2 - (all.left + all.right) / 2,
      dy: (clear.top + clear.bottom) / 2 - (all.top + all.bottom) / 2,
      shrink: Math.max(wide / Math.max(1, room), tall / Math.max(1, high), 1.05),
      ok: false,
    };
  }
  /** @type {number} */
  let dx = intoRange(all.left, all.right, clear.left, clear.right);
  /** @type {number} */
  let dy = intoRange(all.top, all.bottom, clear.top, clear.bottom);
  /** @type {number} */
  let shrink = 1;
  for (const block of keepOut) {
    /** @type {Rect[]} */
    const hit = solid.map((box) => moved(box, dx, dy)).filter((box) => overlaps(box, block));
    if (!hit.length) continue;
    /** @type {Rect} */
    const body = unionOf(hit);
    /** @type {Array<{x: number, y: number}>} */
    const ways = [
      { x: block.left - body.right, y: 0 },
      { x: block.right - body.left, y: 0 },
      { x: 0, y: block.top - body.bottom },
      { x: 0, y: block.bottom - body.top },
    ];
    /** @type {Array<{x: number, y: number}>} */
    const fitting = ways
      .filter((way) => inside(moved(all, dx + way.x, dy + way.y), clear))
      .filter((way) => !solid.some((box) => keepOut.some((other) => overlaps(moved(box, dx + way.x, dy + way.y), other))))
      .sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y));
    if (fitting.length) {
      dx += fitting[0].x;
      dy += fitting[0].y;
    } else {
      shrink = DODGE_SHRINK;
    }
  }
  return { dx, dy, shrink, ok: Math.abs(dx) <= SLACK && Math.abs(dy) <= SLACK && shrink === 1 };
}

/**
 * Share out the height of the free part of the map between the room the selected pin needs above its spot, the room
 * its tag needs below it and the room above for the hop arc's rise, keeping a band at least `band` pixels tall for the
 * spots. When the free part is too short, the arc's room gives way first (the post-move check then makes the picture
 * smaller, which lowers the arc), and the pin's room only after it.
 * @param {number} height Height of the free part, in pixels.
 * @param {number} top Room the raised pin needs above its spot.
 * @param {number} rise Room the arc needs above that.
 * @param {number} bottom Room the tag and the scope line need below the spot.
 * @param {number} band The shortest band kept for the spots.
 * @returns {{top: number, bottom: number}} Pixels to take off the top and the bottom of the free part.
 */
export function hopInset(height, top, rise, bottom, band) {
  /** @type {number} */
  const spare = height - band - bottom;
  if (spare >= 0) return { top: Math.min(top + rise, spare), bottom };
  /** @type {number} */
  const keep = Math.max(0, height - band);
  /** @type {number} */
  const share = keep / Math.max(1, top + bottom);
  return { top: top * share, bottom: bottom * share };
}

/**
 * Place the half state of the phone sheet: half the window, but lower on a short or narrow phone so the map keeps a
 * strip at least `strip` pixels tall under the top bar (room for the raised pin, its name tag, the hop arc and the
 * scope line), never lower than peek and never above full.
 * @param {number} height Height of the window, in pixels.
 * @param {number} bar Bottom of the top bar (search field and chips), in pixels from the top of the window.
 * @param {number} peek The peek position, in pixels from the top.
 * @param {number} full The full position, in pixels from the top.
 * @param {number} strip The shortest map strip kept under the top bar.
 * @returns {number} The half position, in pixels from the top of the window.
 */
export function halfStop(height, bar, peek, full, strip) {
  return Math.min(peek, Math.max(full, Math.round(height * 0.5), Math.round(bar + strip)));
}

/**
 * Lift the half state of the phone sheet when an open venue page needs it: its head (name, diet line, menu chip,
 * open-and-walk line) must show whole above the dock. It never goes above full, and it never goes lower than the
 * plain half state.
 * @param {number} half The plain half position (halfStop()), in pixels from the top of the window.
 * @param {number} full The full position, in pixels from the top.
 * @param {number} dockTop The top edge of the dock, in pixels from the top.
 * @param {number} need How many pixels of the sheet, from its top edge, must show above the dock (0 for no need).
 * @returns {number} The half position to use, in pixels from the top of the window.
 */
export function venueHalfStop(half, full, dockTop, need) {
  if (!(need > 0)) return half;
  return Math.max(full, Math.min(half, Math.round(dockTop - need)));
}

/**
 * @typedef {{peek: number, half: number, full: number}} SheetStops The three resting positions of the phone sheet,
 *   in pixels from the top of the window (full is the smallest, peek the largest).
 */

/** Pixels of drag that move the sheet to the next resting state in that direction. @type {number} */
export const SNAP_DISTANCE = 24;
/** Speed at release, in pixels per millisecond, that counts as a flick towards the next resting state. @type {number} */
export const SNAP_FLICK = 0.4;

/**
 * Choose where the phone sheet comes to rest when a drag ends, the way Google Maps does: a flick (speed of at least
 * SNAP_FLICK) moves to the next resting state in the direction of the flick, counted from where the sheet is now; a
 * drag of at least SNAP_DISTANCE pixels moves to the next state in that direction, counted from where the drag
 * started (a long drag that passes a state may go on to the one after it, whichever is nearer); anything shorter
 * goes back to the nearest state. The sheet never stays between two states.
 * @param {SheetStops} stops The resting positions.
 * @param {number} startTop Where the sheet was when the drag started, in pixels from the top.
 * @param {number} y Where the sheet is now.
 * @param {number} velocity Speed at release in pixels per millisecond; negative is upwards (towards full).
 * @returns {'peek' | 'half' | 'full'} The state to rest in.
 */
export function snapTarget(stops, startTop, y, velocity) {
  /** @type {Array<'peek' | 'half' | 'full'>} */
  const names = ['full', 'half', 'peek'];
  /**
   * Give the state nearest to a position among some states.
   * @param {Array<'peek' | 'half' | 'full'>} among The states to choose from (at least one).
   * @param {number} at The position.
   * @returns {'peek' | 'half' | 'full'} The nearest of them.
   */
  const nearest = (among, at) => among.reduce((best, name) => (Math.abs(stops[name] - at) < Math.abs(stops[best] - at) ? name : best), among[0]);
  if (Math.abs(velocity) >= SNAP_FLICK) {
    /** @type {number} */
    const dir = Math.sign(velocity);
    /** @type {Array<'peek' | 'half' | 'full'>} */
    const ahead = names.filter((name) => (dir < 0 ? stops[name] < y - 1 : stops[name] > y + 1));
    if (!ahead.length) return nearest(names, y);
    /* the first state ahead in the direction of the flick */
    return ahead.reduce((best, name) => (Math.abs(stops[name] - y) < Math.abs(stops[best] - y) ? name : best), ahead[0]);
  }
  /** @type {number} */
  const moved = y - startTop;
  if (Math.abs(moved) >= SNAP_DISTANCE) {
    /** @type {Array<'peek' | 'half' | 'full'>} */
    const ahead = names.filter((name) => (moved < 0 ? stops[name] < startTop - 1 : stops[name] > startTop + 1));
    if (ahead.length) {
      /** @type {'peek' | 'half' | 'full'} */
      const first = ahead.reduce((best, name) => (Math.abs(stops[name] - startTop) < Math.abs(stops[best] - startTop) ? name : best), ahead[0]);
      /** @type {'peek' | 'half' | 'full'} */
      const near = nearest(ahead, y);
      /* past the first state ahead, the one nearer to where the sheet is wins */
      return (moved < 0 ? y < stops[first] : y > stops[first]) ? near : first;
    }
  }
  return nearest(names, y);
}

/**
 * Sample a quadratic curve (the hop arc) into a polyline.
 * @param {{x: number, y: number}} start The start point.
 * @param {{x: number, y: number}} control The control point.
 * @param {{x: number, y: number}} end The end point.
 * @param {number} steps How many segments to cut it into (at least 1).
 * @returns {Array<{x: number, y: number}>} steps + 1 points from start to end.
 */
export function curvePoints(start, control, end, steps) {
  /** @type {number} */
  const count = Math.max(1, Math.round(steps));
  /** @type {Array<{x: number, y: number}>} */
  const points = [];
  for (/** @type {number} */ let index = 0; index <= count; index += 1) {
    /** @type {number} */
    const t = index / count;
    /** @type {number} */
    const u = 1 - t;
    points.push({
      x: u * u * start.x + 2 * u * t * control.x + t * t * end.x,
      y: u * u * start.y + 2 * u * t * control.y + t * t * end.y,
    });
  }
  return points;
}

/** Milliseconds added after a settle move ends before pin taps count again (the last frames and the pins' pass). @type {number} */
export const TAP_SETTLE_MARGIN = 120;

/**
 * Say until when taps on pins are ignored after the map starts a move of its own after a filter change (showing the
 * nearest results, or a fit), so a quick tap aimed at a pin that is still sliding cannot land on another pin or on
 * empty map. Under reduced motion the map jumps and nothing is ignored.
 * @param {number} now The time the move starts (performance.now()).
 * @param {number} duration How long the move lasts, in milliseconds.
 * @param {boolean} reduced True under reduced motion (the camera jumps).
 * @returns {number} The time until which pin taps are ignored.
 */
export function tapsQuietUntil(now, duration, reduced) {
  return reduced ? now : now + Math.max(0, duration) + TAP_SETTLE_MARGIN;
}

/** Metres in one degree of latitude (and of longitude at the equator), for short distances on the ground. @type {number} */
const METRES_PER_DEGREE = 111320;

/**
 * Give a place a short way along the ground from one place towards another, for pointing the way on screen: a point
 * near a visible venue projects in front of the camera, while a far place can lie past the horizon, where a map's
 * projection mirrors it and would point the wrong way. Uses a flat-ground approximation, right to well under a
 * degree for the few hundred metres asked for.
 * @param {{lng: number, lat: number}} from The start (the venue).
 * @param {{lng: number, lat: number}} to The place to point at (the user's place).
 * @param {number} metres How far to go, in metres.
 * @returns {{place: {lng: number, lat: number}, share: number}} The place reached and the share of the whole way it
 *   lies at (1 when `to` is closer than `metres`: then `place` is `to` itself).
 */
export function towardPlace(from, to, metres) {
  /** @type {number} */
  const squeeze = Math.cos((((from.lat + to.lat) / 2) * Math.PI) / 180);
  /** @type {number} */
  const east = (to.lng - from.lng) * squeeze * METRES_PER_DEGREE;
  /** @type {number} */
  const north = (to.lat - from.lat) * METRES_PER_DEGREE;
  /** @type {number} */
  const whole = Math.hypot(east, north);
  if (whole <= metres || whole < 1e-6) return { place: { lng: to.lng, lat: to.lat }, share: 1 };
  /** @type {number} */
  const share = metres / whole;
  return { place: { lng: from.lng + (to.lng - from.lng) * share, lat: from.lat + (to.lat - from.lat) * share }, share };
}
