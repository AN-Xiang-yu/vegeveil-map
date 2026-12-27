/**
 * Turn-by-turn steps for a walking route, in short Chinese sentences: pure functions, no map and no DOM.
 *
 * Input is a route as walkRouteDetail() of js/walk-route.js gives it: the points of the line and, for each leg between
 * two points, the street name from data/map/roads.json (Ville de Paris open data, ODbL). Legs of the same street are
 * merged; a step starts where the street changes or where the walk bends sharply on the same street. The turn at each
 * step is measured over about TURN_LOOK metres before and after the junction, so the kinks of simplified centre lines
 * do not count as turns; stretches shorter than ZIGZAG metres (an offset crossing, a square's corner) are folded into
 * the next stretch; near-straight changes onto an unnamed piece, or onto the same street, are not steps.
 *
 * Limits: the street names are the city's own (French, as written on the street signs); centre lines only, so the
 * steps know nothing of crossings, pavements or traffic lights; a turn is a geometric angle, not a junction layout.
 */

import { t, formatNumber } from './i18n.js';

/** Metres per degree of latitude (mean Earth radius 6371008.8 m). @type {number} */
const METRES_PER_DEGREE = (6371008.8 * Math.PI) / 180;
/** How far before and after a junction the turn angle is measured (metres). @type {number} */
export const TURN_LOOK = 20;
/** A stretch shorter than this between two others is a zig-zag, folded into the next stretch (metres). @type {number} */
export const ZIGZAG = 15;
/** On the same street, a bend of at least this many degrees starts a new step. @type {number} */
const SAME_STREET_BEND = 50;
/** Below this many degrees a turn is "straight on". @type {number} */
const STRAIGHT = 20;
/** An access walk between a place and its street up to this length is folded into the street (metres). @type {number} */
const ACCESS_FOLD = 50;
/** Points closer than this are the same point (metres). @type {number} */
const SAME_POINT = 0.3;

/**
 * @typedef {'depart' | 'straight' | 'slight-left' | 'slight-right' | 'left' | 'right' | 'sharp-left' | 'sharp-right' | 'u-turn' | 'arrive'} StepKind
 * @typedef {{name: string, access: boolean}} Leg Same as WalkLeg in js/walk-route.js.
 * @typedef {{coords: Array<[number, number]>, legs?: Leg[], meters?: number}} RouteInput A route; without legs, every
 *   leg is an unnamed street.
 * @typedef {{
 *   kind: StepKind,
 *   angle: number,
 *   street: string,
 *   meters: number,
 *   along: number,
 *   at: [number, number],
 *   text: string,
 *   cue: string,
 * }} WalkStep One instruction. angle: signed turn in degrees at the step's start, left positive, 0 for depart and
 *   arrive. street: the street walked after the turn ("" when unnamed). meters: length walked in this step (0 for
 *   arrive). along: metres from the route's start to the step's start. at: [lon, lat] of the step's start. text: the
 *   whole sentence, for a list ("向左转，进入 Rue Oberkampf，走 120 米"). cue: the manoeuvre alone, for speech just
 *   before it ("向左转，进入 Rue Oberkampf").
 * @typedef {{points: Array<{x: number, y: number}>, cum: number[], names: string[], access: boolean[], lon0: number, lat0: number, kx: number}} Line
 *   A route in local metres: cum[i] is the distance from the start to points[i]; names[i] and access[i] describe
 *   the leg from points[i] to points[i + 1].
 */

/**
 * Turn a route into local metres, dropping repeated points.
 * @param {RouteInput} route The route.
 * @returns {Line} The same line in metres east and north of its first point.
 */
export function toLine(route) {
  /** @type {Array<[number, number]>} */
  const coords = Array.isArray(route && route.coords) ? route.coords : [];
  /** @type {number} */
  const lon0 = coords.length ? coords[0][0] : 0;
  /** @type {number} */
  const lat0 = coords.length ? coords[0][1] : 0;
  /** @type {number} */
  const kx = METRES_PER_DEGREE * Math.cos((lat0 * Math.PI) / 180);
  /** @type {Array<{x: number, y: number}>} */
  const points = [];
  /** @type {number[]} */
  const cum = [];
  /** @type {string[]} */
  const names = [];
  /** @type {boolean[]} */
  const access = [];
  for (/** @type {number} */ let i = 0; i < coords.length; i += 1) {
    /** @type {{x: number, y: number}} */
    const p = { x: (coords[i][0] - lon0) * kx, y: (coords[i][1] - lat0) * METRES_PER_DEGREE };
    /** @type {Leg} */
    const leg = (route.legs && route.legs[i]) || { name: '', access: false };
    if (points.length) {
      /** @type {{x: number, y: number}} */
      const last = points[points.length - 1];
      /** @type {number} */
      const step = Math.hypot(p.x - last.x, p.y - last.y);
      if (step < SAME_POINT) {
        /* a repeated point: the leg that leaves it is the one that counts */
        if (i < coords.length - 1) {
          names[names.length - 1] = leg.name;
          access[access.length - 1] = leg.access;
        }
        continue;
      }
      cum.push(cum[cum.length - 1] + step);
    } else cum.push(0);
    points.push(p);
    if (i < coords.length - 1) {
      names.push(leg.name || '');
      access.push(Boolean(leg.access));
    }
  }
  names.length = Math.max(0, points.length - 1);
  access.length = Math.max(0, points.length - 1);
  return { points, cum, names, access, lon0, lat0, kx };
}

/**
 * Find the point at a given distance along a line.
 * @param {Line} line The line.
 * @param {number} along Metres from the start, clamped to the line.
 * @returns {{x: number, y: number}} The point.
 */
export function pointAlong(line, along) {
  /** @type {number} */
  const last = line.points.length - 1;
  if (last <= 0) return line.points[0] || { x: 0, y: 0 };
  /** @type {number} */
  const d = Math.max(0, Math.min(line.cum[last], along));
  /** @type {number} */
  let lo = 0;
  /** @type {number} */
  let hi = last;
  while (hi - lo > 1) {
    /** @type {number} */
    const mid = (lo + hi) >> 1;
    if (line.cum[mid] <= d) lo = mid;
    else hi = mid;
  }
  /** @type {number} */
  const span = line.cum[hi] - line.cum[lo];
  /** @type {number} */
  const t = span > 0 ? (d - line.cum[lo]) / span : 0;
  return {
    x: line.points[lo].x + (line.points[hi].x - line.points[lo].x) * t,
    y: line.points[lo].y + (line.points[hi].y - line.points[lo].y) * t,
  };
}

/**
 * Measure the turn at a point of a line, over TURN_LOOK metres before and after it.
 * @param {Line} line The line.
 * @param {number} along Metres from the start to the point.
 * @param {number} [look] Metres to look before and after (TURN_LOOK by default).
 * @param {number} [outFrom] Where the way out is measured from, when a short piece after the point is to be looked
 *   past (a zig-zag): metres from the start, at least along; along by default.
 * @returns {number} Signed angle in degrees, -180 to 180, left positive; 0 at either end of the line.
 */
export function turnAt(line, along, look = TURN_LOOK, outFrom = along) {
  /** @type {number} */
  const total = line.cum[line.cum.length - 1] || 0;
  /** @type {number} */
  const pivot = Math.max(along, Math.min(total, outFrom));
  /** @type {number} */
  const before = Math.min(look, along);
  /** @type {number} */
  const after = Math.min(look, total - pivot);
  if (before < SAME_POINT || after < SAME_POINT) return 0;
  /** @type {{x: number, y: number}} */
  const a = pointAlong(line, along - before);
  /** @type {{x: number, y: number}} */
  const b = pointAlong(line, along);
  /** @type {{x: number, y: number}} */
  const o = pointAlong(line, pivot);
  /** @type {{x: number, y: number}} */
  const c = pointAlong(line, pivot + after);
  /** @type {number} */
  const inAngle = Math.atan2(b.y - a.y, b.x - a.x);
  /** @type {number} */
  const outAngle = Math.atan2(c.y - o.y, c.x - o.x);
  /** @type {number} */
  let turn = ((outAngle - inAngle) * 180) / Math.PI;
  while (turn > 180) turn -= 360;
  while (turn <= -180) turn += 360;
  return turn;
}

/**
 * Name a turn by its angle.
 * @param {number} angle Signed angle in degrees, left positive.
 * @returns {StepKind} The kind of turn.
 */
export function classifyTurn(angle) {
  /** @type {number} */
  const size = Math.abs(angle);
  /** @type {boolean} */
  const left = angle > 0;
  if (size < STRAIGHT) return 'straight';
  if (size < 45) return left ? 'slight-left' : 'slight-right';
  if (size < 135) return left ? 'left' : 'right';
  if (size < 160) return left ? 'sharp-left' : 'sharp-right';
  return 'u-turn';
}

/** The words for each kind of turn, in the language of the interface. @type {Record<StepKind, string>} */
export const TURN_WORDS = {
  depart: t('turn.depart'),
  straight: t('turn.straight'),
  'slight-left': t('turn.slight-left'),
  'slight-right': t('turn.slight-right'),
  left: t('turn.left'),
  right: t('turn.right'),
  'sharp-left': t('turn.sharp-left'),
  'sharp-right': t('turn.sharp-right'),
  'u-turn': t('turn.u-turn'),
  arrive: t('turn.arrive'),
};

/**
 * Say a walking distance the way a guide would: tens of metres, then tenths of a kilometre.
 * @param {number} meters The distance.
 * @returns {string} For example "120 米" or "1.4 公里" ("1,4 km" in French).
 */
export function sayMeters(meters) {
  if (!Number.isFinite(meters) || meters < 0) return '';
  if (meters >= 995) return t('fmt.km', { n: formatNumber(Math.round(meters / 100) / 10, 1) });
  return t('fmt.meters', { n: formatNumber(Math.max(10, Math.round(meters / 10) * 10)) });
}

/**
 * Tell which of the eight compass points a heading is closest to, numbered as the dir.* words of js/i18n (0 north,
 * 1 north-east ... 7 north-west).
 * @param {number} dx East metres.
 * @param {number} dy North metres.
 * @returns {number} 0 to 7.
 */
function compassPoint(dx, dy) {
  /** @type {number[]} */
  const points = [2, 1, 0, 7, 6, 5, 4, 3];
  /** @type {number} */
  const angle = Math.atan2(dy, dx);
  /** @type {number} */
  const sector = ((Math.round(angle / (Math.PI / 4)) % 8) + 8) % 8;
  return points[sector];
}

/**
 * Name a compass heading in the language of the interface.
 * @param {number} dx East metres.
 * @param {number} dy North metres.
 * @returns {string} One of 东, 东北, 北, 西北, 西, 西南, 南, 东南 in Chinese; "est", "nord-est"... in French.
 */
export function heading(dx, dy) {
  return t(`dir.${compassPoint(dx, dy)}`);
}

/**
 * @typedef {{start: number, end: number, pivot: number, name: string}} Stretch A piece of the route as distances
 *   along it; pivot is where its own way out starts (beyond start when a zig-zag was folded into it).
 */

/**
 * Cut a line into stretches: a new stretch where the street changes or where it bends sharply on the same street.
 * @param {Line} line The line.
 * @returns {Stretch[]} Stretches in order.
 */
function stretches(line) {
  /** @type {Stretch[]} */
  const runs = [];
  /** @type {number} */
  const legs = line.points.length - 1;
  if (legs <= 0) return runs;
  /** @type {number} */
  let start = 0;
  /** @type {number} */
  let lastCut = 0;
  for (/** @type {number} */ let i = 1; i < legs; i += 1) {
    /** @type {number} */
    const here = line.cum[i];
    /** @type {boolean} */
    let cut = line.names[i] !== line.names[i - 1] || line.access[i] !== line.access[i - 1];
    if (!cut && here - lastCut >= ZIGZAG) {
      /** @type {number} */
      const bend = Math.abs(turnAt(line, here));
      /* only at the sharpest point of a bend, so one bend over two vertices is one step */
      cut = bend >= SAME_STREET_BEND
        && bend >= Math.abs(turnAt(line, line.cum[i - 1]))
        && bend >= Math.abs(turnAt(line, line.cum[i + 1]));
    }
    if (cut) {
      runs.push({ start, end: here, pivot: start, name: line.access[i - 1] ? '' : line.names[i - 1] });
      start = here;
      lastCut = here;
    }
  }
  runs.push({ start, end: line.cum[legs], pivot: start, name: line.access[legs - 1] ? '' : line.names[legs - 1] });
  return runs;
}

/**
 * Turn a route into steps: a start, one step per turn, and the arrival.
 * @param {RouteInput} route The route, best with legs from walkRouteDetail().
 * @param {{name?: string}} [destination] The place walked to; its name goes into the last step.
 * @returns {WalkStep[]} The steps, in order; empty when the route has fewer than two distinct points.
 */
export function walkSteps(route, destination = {}) {
  /** @type {Line} */
  const line = toLine(route);
  /** @type {number} */
  const total = line.cum.length ? line.cum[line.cum.length - 1] : 0;
  if (line.points.length < 2 || total < SAME_POINT) return [];
  /** @type {Stretch[]} */
  let runs = stretches(line);
  /* the access walks at either end: short ones belong to the street they reach */
  if (runs.length > 1 && line.access[0] && runs[0].end - runs[0].start <= ACCESS_FOLD) {
    runs[1].start = runs[0].start;
    runs = runs.slice(1);
  }
  if (runs.length > 1 && line.access[line.access.length - 1] && runs[runs.length - 1].end - runs[runs.length - 1].start <= ACCESS_FOLD) {
    runs[runs.length - 2].end = runs[runs.length - 1].end;
    runs = runs.slice(0, -1);
  }
  /* zig-zags: a short stretch is folded into the next one (the last one into the one before) */
  for (/** @type {boolean} */ let changed = true; changed && runs.length > 1;) {
    changed = false;
    for (/** @type {number} */ let i = 0; i < runs.length && runs.length > 1; i += 1) {
      if (runs[i].end - runs[i].start >= ZIGZAG) continue;
      if (i < runs.length - 1) runs[i + 1].start = runs[i].start;
      else runs[i - 1].end = runs[i].end;
      runs.splice(i, 1);
      changed = true;
      break;
    }
  }
  /* joins that are no turn: straight on into an unnamed piece or the same street, or a mild bend on the same street */
  /** @type {Array<Stretch & {angle: number}>} */
  const kept = [];
  for (const run of runs) {
    /** @type {(Stretch & {angle: number}) | undefined} */
    const prev = kept[kept.length - 1];
    if (!prev) {
      kept.push({ ...run, angle: 0 });
      continue;
    }
    /** @type {number} */
    const angle = turnAt(line, run.start, TURN_LOOK, run.pivot);
    /** @type {boolean} */
    const straight = Math.abs(angle) < STRAIGHT;
    /** @type {boolean} */
    const sameStreet = run.name === prev.name;
    if ((straight && (sameStreet || !run.name || !prev.name)) || (sameStreet && Math.abs(angle) < SAME_STREET_BEND)) {
      prev.end = run.end;
      if (!prev.name) prev.name = run.name;
      continue;
    }
    kept.push({ ...run, angle });
  }
  /** @type {WalkStep[]} */
  const steps = [];
  for (/** @type {number} */ let i = 0; i < kept.length; i += 1) {
    /** @type {Stretch & {angle: number}} */
    const run = kept[i];
    /** @type {number} */
    const meters = run.end - run.start;
    /** @type {{x: number, y: number}} */
    const at = pointAlong(line, run.start);
    /** @type {string} */
    const walk = t('step.walk', { distance: sayMeters(meters) });
    if (i === 0) {
      /** @type {{x: number, y: number}} */
      const from = pointAlong(line, run.pivot);
      /** @type {{x: number, y: number}} */
      const ahead = pointAlong(line, Math.min(run.end, run.pivot + 3 * TURN_LOOK));
      /** @type {string} */
      const toward = t(`dir.to.${compassPoint(ahead.x - from.x, ahead.y - from.y)}`);
      /** @type {string} */
      const cue = run.name ? t('step.departStreet', { street: run.name, toward }) : t('step.depart', { toward });
      steps.push({ kind: 'depart', angle: 0, street: run.name, meters, along: run.start, at: toLonLat(line, at), text: t('step.departText', { cue, walk }), cue });
      continue;
    }
    /** @type {StepKind} */
    const kind = classifyTurn(run.angle);
    /** @type {string} */
    const cue = !run.name ? TURN_WORDS[kind] : t(run.name === kept[i - 1].name ? 'step.keep' : 'step.into', { turn: TURN_WORDS[kind], street: run.name });
    steps.push({ kind, angle: Math.round(run.angle), street: run.name, meters, along: run.start, at: toLonLat(line, at), text: t('step.text', { cue, walk }), cue });
  }
  /** @type {string} */
  const place = destination && destination.name ? destination.name : t('step.destination');
  /** @type {string} */
  const side = arrivalSide(line);
  /** @type {string} */
  const cue = side ? t('step.arriveSide', { place, side }) : t('step.arrive', { place });
  steps.push({ kind: 'arrive', angle: 0, street: '', meters: 0, along: total, at: toLonLat(line, line.points[line.points.length - 1]), text: cue, cue });
  return steps;
}

/**
 * Tell on which side of the street the destination lies, from the access walk at the end of the route.
 * @param {Line} line The line.
 * @returns {string} "左侧" or "右侧", or "" when the route does not end with a short access walk off a street.
 */
function arrivalSide(line) {
  /** @type {number} */
  const legs = line.points.length - 1;
  if (legs < 2 || !line.access[legs - 1] || line.access[legs - 2]) return '';
  /** @type {number} */
  const gap = line.cum[legs] - line.cum[legs - 1];
  if (gap < 2 || gap > ACCESS_FOLD) return '';
  /** @type {{x: number, y: number}} */
  const kerb = line.points[legs - 1];
  /** @type {{x: number, y: number}} */
  const back = pointAlong(line, line.cum[legs - 1] - TURN_LOOK);
  /** @type {{x: number, y: number}} */
  const door = line.points[legs];
  /** @type {number} */
  const cross = (kerb.x - back.x) * (door.y - kerb.y) - (kerb.y - back.y) * (door.x - kerb.x);
  return cross > 0 ? t('step.side.left') : cross < 0 ? t('step.side.right') : '';
}

/**
 * Turn local metres of a line back into a longitude and latitude.
 * @param {Line} line The line whose origin the metres are from.
 * @param {{x: number, y: number}} p The point.
 * @returns {[number, number]} [lon, lat], rounded to 6 decimals.
 */
function toLonLat(line, p) {
  return [
    Math.round((line.lon0 + p.x / line.kx) * 1e6) / 1e6,
    Math.round((line.lat0 + p.y / METRES_PER_DEGREE) * 1e6) / 1e6,
  ];
}
