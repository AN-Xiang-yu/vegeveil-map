/**
 * The building of a venue as a small 3D model, from open data only: pure helpers, no DOM and no WebGL, so that
 * dev/test-storefront.mjs can check them under Node.
 *
 * The footprints and heights come from data/map/buildings.json (Volumes bâtis, Ville de Paris, ODbL; see
 * data/map/SOURCES.md): merged blocks of touching volumes of the same height class, each with one height h in metres
 * (3 m per storey, ground floor included, plus 3 m for the roof). The file covers a circle of 900 m around Oberkampf;
 * elsewhere (the rest of Paris, the inner ring 92, 93, 94) there is no footprint and no model.
 *
 * What the model shows, and nothing more: the block that holds the venue's point (or the nearest one within
 * FIND_METRES), its neighbours within CONTEXT_METRES, all cut to a round base like an architect's model; the top
 * 3 m of every block of the venue (the dataset's roof allowance) in a roof colour; its ground floor (the first 3 m)
 * in a soft green, and the ground floor of the one facade edge nearest to the venue's point in the accent green.
 * The real width of the shop front is not in the data; the facade edge is a segment of the simplified footprint.
 *
 * Around it, so the model reads as a place: the street centre lines of the walking network (js/walk-route.js
 * streetsNear, Ville de Paris and OpenStreetMap) drawn as flat ribbons on the base, a soft ground shadow under every
 * block, a door on the shop facade at the point nearest the venue, and the names of the nearest streets as labels.
 * Street widths are not in the data: a named street is drawn STREET_WIDTH wide, a path PATH_WIDTH.
 *
 * Later real assets (a photo or a splat of the storefront) are named per venue in data/storefront.json; see
 * storefrontAsset().
 */

/** Metres per degree of latitude (mean, good to a few parts in a thousand around Paris). @type {number} */
const METRES_PER_LAT = 111132;
/** Metres per degree of longitude at the equator; scaled by cos(latitude). @type {number} */
const METRES_PER_LON = 111320;
/** A venue's point may lie this far outside a footprint and still be taken as in it (a point on the pavement). @type {number} */
export const FIND_METRES = 25;
/** Neighbouring blocks within this distance of the venue's point are drawn as context; the base is cut here. @type {number} */
export const CONTEXT_METRES = 40;
/** Radius of the round base of the venue page's 3D card, in metres (the building tiles hold every block within 50 m of a venue). @type {number} */
export const CARD_RADIUS = 46;
/** The venue page's 3D card reads the footprints this far around a venue: its base and a margin (metres). @type {number} */
export const CARD_NEAR_METRES = 56;
/** Height of the ground floor in metres, as the dataset counts storeys (3 m each). @type {number} */
export const FLOOR_METRES = 3;
/** The dataset adds this much to every block for its roof. @type {number} */
export const ROOF_METRES = 3;
/** Size of a cell of the footprint grid, in degrees (about 75 m north-south). @type {number} */
const CELL = 0.0007;
/** Number of sides of the round base the model is cut to. @type {number} */
const BASE_SIDES = 48;
/** A corner of the venue's block gets an outline down to the ground when its walls turn by more than this, in radians. @type {number} */
const CORNER_TURN = 0.35;
/** A wall edge counts as part of the shop facade when both its ends lie this close to that facade edge, in metres. @type {number} */
const FACADE_SNAP = 0.35;
/** Width of a named street on the base, in metres (the real width is not in the data). @type {number} */
export const STREET_WIDTH = 7;
/** Width of an unnamed path on the base, in metres. @type {number} */
export const PATH_WIDTH = 3;
/** Sides of the round cap at each end of a street ribbon (so joined pieces meet without a notch). @type {number} */
const CAP_SIDES = 8;
/** Width and height of the door drawn on the shop facade, in metres. @type {[number, number]} */
const DOOR_SIZE = [1.6, 2.4];
/** The door stands this far out of the facade, so it is never lost in the wall, in metres. @type {number} */
const DOOR_OUT = 0.08;
/** At most this many street names are labelled. @type {number} */
export const LABEL_MAX = 3;
/** A street label sits this far along its street from the point nearest the venue, in metres (clear of the pin). @type {number} */
const LABEL_ALONG = 14;

/**
 * Material ids carried by every vertex of the mesh; the renderer gives each a colour.
 * GROUND: the round base. CONTEXT_WALL, CONTEXT_ROOF: neighbouring blocks. WALL, ROOF_BAND, ROOF: the venue's block.
 * FLOOR: the venue block's ground floor. SHOP: the ground floor of the facade edge nearest the venue's point.
 * STREET: a street or path on the base. SHADOW: the ground shadow of a block (its z is how high the point is lifted
 * before the renderer slides it along the light; the shadow itself lies on the base). DOOR: the door on the shop facade.
 * @type {{GROUND: number, CONTEXT_WALL: number, CONTEXT_ROOF: number, WALL: number, ROOF_BAND: number, ROOF: number, FLOOR: number, SHOP: number, STREET: number, SHADOW: number, DOOR: number}}
 */
export const KIND = { GROUND: 0, CONTEXT_WALL: 1, CONTEXT_ROOF: 2, WALL: 3, ROOF_BAND: 4, ROOF: 5, FLOOR: 6, SHOP: 7, STREET: 8, SHADOW: 9, DOOR: 10 };

/**
 * @typedef {[number, number]} Pt A point: longitude and latitude, or x east and y north in metres.
 * @typedef {Pt[]} Ring A closed ring; the first point may or may not be repeated at the end.
 * @typedef {Ring[]} Poly A polygon: its outer ring, then its holes.
 * @typedef {{west: number, south: number, east: number, north: number}} Box A box in degrees.
 * @typedef {{polys: Poly[], h: number, box: Box}} Footprint One block of the buildings file.
 * @typedef {{items: Footprint[], grid: Map<string, number[]>}} FootprintIndex The blocks, with a grid to find them fast.
 * @typedef {{item: Footprint, distance: number, inside: boolean}} Found The block of a venue and how far its point is from it.
 * @typedef {{ax: number, ay: number, bx: number, by: number, px: number, py: number, nx: number, ny: number, distance: number}} Facade
 *   The facade edge nearest a point, in local metres: its ends a and b, the nearest point p on it and the outward normal n.
 * @typedef {{a: Pt, b: Pt, name: string}} StreetPiece A straight piece of a street centre line, its ends in [lon, lat],
 *   and the street's name ('' for a path without one).
 * @typedef {{name: string, x: number, y: number}} StreetLabel Where a street's name is written, in local metres.
 * @typedef {{positions: Float32Array, normals: Float32Array, kinds: Float32Array, count: number, streetFirst: number,
 *   shadowFirst: number, blockFirst: number, contextFirst: number, lines: Float32Array, facade: Facade, door: {x: number, y: number},
 *   height: number, radius: number, labels: StreetLabel[], streets: number}} StorefrontMesh
 *   Triangles (x east, y north, z up, in metres from the venue's point; counter-clockwise seen from outside, the
 *   shadows aside), one material id per vertex, in this order: the base, the streets (from streetFirst), the shadows
 *   (from shadowFirst), the venue's block with its door (from blockFirst), the neighbours (from contextFirst); the
 *   outline of the venue's block (pairs of points: roof edge and corners), the facade the shop is on, the foot of the
 *   door, the venue block's height, the radius of the round base, the street labels and how many street pieces are drawn.
 * @typedef {{kind: 'photo' | 'splat', src: string, credit: string, licence: string}} StorefrontAsset A real asset of a storefront.
 */

/**
 * Give the size of one degree of longitude and latitude in metres near a latitude.
 * @param {number} lat Latitude in degrees.
 * @returns {{x: number, y: number}} Metres per degree east and north.
 */
export function metresPerDegree(lat) {
  return { x: METRES_PER_LON * Math.cos((lat * Math.PI) / 180), y: METRES_PER_LAT };
}

/**
 * Turn a longitude and latitude into local metres from an origin (a flat projection, fine over a few hundred metres).
 * @param {number} lon Longitude.
 * @param {number} lat Latitude.
 * @param {Pt} origin Longitude and latitude of the origin.
 * @returns {Pt} Metres east and north of the origin.
 */
export function toLocal(lon, lat, origin) {
  /** @type {{x: number, y: number}} */
  const scale = metresPerDegree(origin[1]);
  return [(lon - origin[0]) * scale.x, (lat - origin[1]) * scale.y];
}

/**
 * List the polygons of a GeoJSON Polygon or MultiPolygon geometry.
 * @param {any} geometry The geometry.
 * @returns {Poly[]} Its polygons; an empty list for anything else.
 */
export function polysOf(geometry) {
  if (!geometry || !Array.isArray(geometry.coordinates)) return [];
  if (geometry.type === 'Polygon') return [geometry.coordinates];
  if (geometry.type === 'MultiPolygon') return geometry.coordinates;
  return [];
}

/**
 * Give the box of a set of polygons in degrees.
 * @param {Poly[]} polys The polygons.
 * @returns {Box} Their box.
 */
function boxOf(polys) {
  /** @type {Box} */
  const box = { west: Infinity, south: Infinity, east: -Infinity, north: -Infinity };
  for (const poly of polys) {
    for (const [lon, lat] of poly[0] || []) {
      box.west = Math.min(box.west, lon);
      box.east = Math.max(box.east, lon);
      box.south = Math.min(box.south, lat);
      box.north = Math.max(box.north, lat);
    }
  }
  return box;
}

/**
 * Name the grid cell of a point.
 * @param {number} ix Column number.
 * @param {number} iy Row number.
 * @returns {string} The cell key.
 */
function cellKey(ix, iy) {
  return `${ix}:${iy}`;
}

/**
 * Index the blocks of the buildings file on a grid of CELL degrees, so the blocks near a point are found without
 * looking at all of them. Blocks without a usable shape or height are left out.
 * @param {any} content The parsed buildings file (a GeoJSON FeatureCollection whose features carry h).
 * @returns {FootprintIndex} The index.
 */
export function buildFootprintIndex(content) {
  /** @type {Footprint[]} */
  const items = [];
  /** @type {Map<string, number[]>} */
  const grid = new Map();
  /** @type {any[]} */
  const features = content && Array.isArray(content.features) ? content.features : [];
  for (const feature of features) {
    /** @type {Poly[]} */
    const polys = polysOf(feature && feature.geometry);
    /** @type {number} */
    const h = Number(feature && feature.properties ? feature.properties.h : NaN);
    if (!polys.length || !Number.isFinite(h) || h <= 0) continue;
    /** @type {Box} */
    const box = boxOf(polys);
    if (!Number.isFinite(box.west)) continue;
    /** @type {number} */
    const index = items.length;
    items.push({ polys, h, box });
    for (let ix = Math.floor(box.west / CELL); ix <= Math.floor(box.east / CELL); ix += 1) {
      for (let iy = Math.floor(box.south / CELL); iy <= Math.floor(box.north / CELL); iy += 1) {
        /** @type {string} */
        const key = cellKey(ix, iy);
        /** @type {number[] | undefined} */
        const list = grid.get(key);
        if (list) list.push(index);
        else grid.set(key, [index]);
      }
    }
  }
  return { items, grid };
}

/**
 * List the blocks whose box comes within some metres of a point.
 * @param {FootprintIndex} index The index.
 * @param {number} lon Longitude of the point.
 * @param {number} lat Latitude of the point.
 * @param {number} metres The distance.
 * @returns {Footprint[]} The blocks, each once.
 */
export function footprintsNear(index, lon, lat, metres) {
  /** @type {{x: number, y: number}} */
  const scale = metresPerDegree(lat);
  /** @type {number} */
  const dLon = metres / scale.x;
  /** @type {number} */
  const dLat = metres / scale.y;
  /** @type {Set<number>} */
  const seen = new Set();
  /** @type {Footprint[]} */
  const found = [];
  for (let ix = Math.floor((lon - dLon) / CELL); ix <= Math.floor((lon + dLon) / CELL); ix += 1) {
    for (let iy = Math.floor((lat - dLat) / CELL); iy <= Math.floor((lat + dLat) / CELL); iy += 1) {
      for (const at of index.grid.get(cellKey(ix, iy)) || []) {
        if (seen.has(at)) continue;
        seen.add(at);
        /** @type {Footprint} */
        const item = index.items[at];
        if (item.box.east < lon - dLon || item.box.west > lon + dLon || item.box.north < lat - dLat || item.box.south > lat + dLat) continue;
        found.push(item);
      }
    }
  }
  return found;
}

/**
 * Drop the repeated closing point of a ring, if it has one.
 * @param {Ring} ring The ring.
 * @returns {Ring} The ring without a repeated last point.
 */
function openRing(ring) {
  if (ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]) return ring.slice(0, -1);
  return ring;
}

/**
 * Turn a polygon in degrees into local metres, without repeated closing points.
 * @param {Poly} poly The polygon.
 * @param {Pt} origin Longitude and latitude of the origin.
 * @returns {Poly} The polygon in metres.
 */
export function localPoly(poly, origin) {
  return poly.map((ring) => openRing(ring).map(([lon, lat]) => toLocal(lon, lat, origin)));
}

/**
 * Give twice the signed area of a ring (positive when counter-clockwise).
 * @param {Ring} ring The ring, open or closed.
 * @returns {number} Twice its signed area.
 */
export function ringArea2(ring) {
  /** @type {number} */
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) sum += (ring[j][0] - ring[i][0]) * (ring[j][1] + ring[i][1]);
  return sum;
}

/**
 * Tell whether a point lies inside a polygon (inside its outer ring and outside its holes).
 * @param {Poly} poly The polygon.
 * @param {number} x The point's first coordinate.
 * @param {number} y The point's second coordinate.
 * @returns {boolean} True inside.
 */
export function insidePoly(poly, x, y) {
  /** @type {boolean} */
  let inside = false;
  for (const ring of poly) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
      /** @type {Pt} */
      const a = ring[i];
      /** @type {Pt} */
      const b = ring[j];
      if ((a[1] > y) !== (b[1] > y) && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
    }
  }
  return inside;
}

/**
 * Find the point of a segment nearest to a point.
 * @param {number} px The point's x.
 * @param {number} py The point's y.
 * @param {number} ax The segment's first end, x.
 * @param {number} ay The segment's first end, y.
 * @param {number} bx The segment's second end, x.
 * @param {number} by The segment's second end, y.
 * @returns {{x: number, y: number, distance: number}} The nearest point and its distance.
 */
export function nearestOnSegment(px, py, ax, ay, bx, by) {
  /** @type {number} */
  const dx = bx - ax;
  /** @type {number} */
  const dy = by - ay;
  /** @type {number} */
  const length2 = dx * dx + dy * dy;
  /** @type {number} */
  const t = length2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length2)) : 0;
  /** @type {number} */
  const x = ax + t * dx;
  /** @type {number} */
  const y = ay + t * dy;
  return { x, y, distance: Math.hypot(px - x, py - y) };
}

/**
 * Give the distance from a point to a polygon's edges (all rings).
 * @param {Poly} poly The polygon, in metres.
 * @param {number} x The point's x.
 * @param {number} y The point's y.
 * @returns {number} The distance in metres.
 */
function edgeDistance(poly, x, y) {
  /** @type {number} */
  let best = Infinity;
  for (const ring of poly) {
    for (let i = 0; i < ring.length; i += 1) {
      /** @type {Pt} */
      const a = ring[i];
      /** @type {Pt} */
      const b = ring[(i + 1) % ring.length];
      best = Math.min(best, nearestOnSegment(x, y, a[0], a[1], b[0], b[1]).distance);
    }
  }
  return best;
}

/**
 * Find the block a venue is in: the one whose footprint contains its point, or else the nearest within some metres.
 * @param {FootprintIndex} index The index.
 * @param {number} lon Longitude of the venue.
 * @param {number} lat Latitude of the venue.
 * @param {number} [maxMetres] How far outside a footprint the point may be (FIND_METRES).
 * @returns {Found | null} The block, or null when none is that close.
 */
export function findFootprint(index, lon, lat, maxMetres = FIND_METRES) {
  /** @type {Pt} */
  const origin = [lon, lat];
  /** @type {Found | null} */
  let best = null;
  for (const item of footprintsNear(index, lon, lat, maxMetres)) {
    for (const poly of item.polys) {
      /** @type {Poly} */
      const local = localPoly(poly, origin);
      /** @type {boolean} */
      const inside = insidePoly(local, 0, 0);
      /** @type {number} */
      const distance = inside ? 0 : edgeDistance(local, 0, 0);
      if (distance > maxMetres) continue;
      if (!best || (inside && !best.inside) || (inside === best.inside && distance < best.distance)) best = { item, distance, inside };
    }
  }
  return best;
}

/**
 * Find the outer edge of some polygons nearest to a point: the facade the venue is most likely on. Only outer rings
 * count, so a courtyard wall is never taken for the street front.
 * @param {Poly[]} polys The polygons, in metres.
 * @param {number} x The point's x.
 * @param {number} y The point's y.
 * @returns {Facade | null} The facade edge, or null when there is no edge.
 */
export function nearestFacade(polys, x, y) {
  /** @type {Facade | null} */
  let best = null;
  for (const poly of polys) {
    /** @type {Ring} */
    const ring = poly[0] || [];
    /** @type {number} */
    const turn = ringArea2(ring) >= 0 ? 1 : -1;
    for (let i = 0; i < ring.length; i += 1) {
      /** @type {Pt} */
      const a = ring[i];
      /** @type {Pt} */
      const b = ring[(i + 1) % ring.length];
      /** @type {number} */
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (length < 0.01) continue;
      /** @type {{x: number, y: number, distance: number}} */
      const near = nearestOnSegment(x, y, a[0], a[1], b[0], b[1]);
      if (best && near.distance >= best.distance) continue;
      best = { ax: a[0], ay: a[1], bx: b[0], by: b[1], px: near.x, py: near.y, nx: (turn * (b[1] - a[1])) / length, ny: (turn * -(b[0] - a[0])) / length, distance: near.distance };
    }
  }
  return best;
}

/**
 * Make the round base the model is cut to: a regular polygon around the origin, counter-clockwise.
 * @param {number} radius Its radius in metres.
 * @param {number} [sides] Its number of sides.
 * @returns {Ring} Its corners.
 */
export function baseRing(radius, sides = BASE_SIDES) {
  /** @type {Ring} */
  const ring = [];
  for (let i = 0; i < sides; i += 1) {
    /** @type {number} */
    const angle = (i / sides) * Math.PI * 2;
    ring.push([Math.cos(angle) * radius, Math.sin(angle) * radius]);
  }
  return ring;
}

/**
 * Cut a ring to a convex counter-clockwise ring (Sutherland-Hodgman). A concave ring that leaves and comes back in
 * may keep a zero-width seam along the cut; the triangulation copes with it.
 * @param {Ring} ring The ring to cut, open.
 * @param {Ring} clip The convex ring to cut it to, open and counter-clockwise.
 * @returns {Ring} What is left, open; fewer than 3 points when nothing is.
 */
export function clipRing(ring, clip) {
  /** @type {Ring} */
  let out = ring;
  for (let i = 0; i < clip.length && out.length; i += 1) {
    /** @type {Pt} */
    const a = clip[i];
    /** @type {Pt} */
    const b = clip[(i + 1) % clip.length];
    /** @type {Ring} */
    const input = out;
    out = [];
    /**
     * Tell how far a point is on the inner (left) side of the clip edge a-b.
     * @type {(p: Pt) => number}
     */
    const side = (p) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    for (let j = 0; j < input.length; j += 1) {
      /** @type {Pt} */
      const p = input[j];
      /** @type {Pt} */
      const q = input[(j + 1) % input.length];
      /** @type {number} */
      const sp = side(p);
      /** @type {number} */
      const sq = side(q);
      if (sp >= 0) out.push(p);
      if ((sp >= 0) !== (sq >= 0)) {
        /** @type {number} */
        const t = sp / (sp - sq);
        out.push([p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])]);
      }
    }
  }
  return out;
}

/**
 * Cut a polygon to the round base: its outer ring and its holes, each on its own; a hole that is cut away is dropped.
 * @param {Poly} poly The polygon, in metres.
 * @param {Ring} clip The base ring.
 * @returns {Poly | null} The cut polygon, or null when nothing of it is on the base.
 */
export function clipPoly(poly, clip) {
  /** @type {Ring} */
  const outer = clipRing(poly[0] || [], clip);
  if (outer.length < 3 || Math.abs(ringArea2(outer)) < 0.5) return null;
  /** @type {Poly} */
  const result = [outer];
  for (const hole of poly.slice(1)) {
    /** @type {Ring} */
    const cut = clipRing(hole, clip);
    if (cut.length >= 3 && Math.abs(ringArea2(cut)) >= 0.5) result.push(cut);
  }
  return result;
}

/**
 * Turn a ring to the wanted direction.
 * @param {Ring} ring The ring, open.
 * @param {boolean} ccw True for counter-clockwise.
 * @returns {Ring} The ring in that direction (a copy when it had to be turned).
 */
function orient(ring, ccw) {
  return (ringArea2(ring) >= 0) === ccw ? ring : ring.slice().reverse();
}

/**
 * Give twice the signed area of a triangle (positive when counter-clockwise).
 * @param {Pt} a First corner.
 * @param {Pt} b Second corner.
 * @param {Pt} c Third corner.
 * @returns {number} Twice its signed area.
 */
function cross(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

/**
 * Tell whether a point lies in a counter-clockwise triangle (its edges included).
 * @param {Pt} p The point.
 * @param {Pt} a First corner.
 * @param {Pt} b Second corner.
 * @param {Pt} c Third corner.
 * @returns {boolean} True inside or on an edge.
 */
function inTriangle(p, a, b, c) {
  return cross(a, b, p) >= -1e-9 && cross(b, c, p) >= -1e-9 && cross(c, a, p) >= -1e-9;
}

/**
 * Tell whether a seam from a corner of a ring towards a point starts into the inside of the ring (the point lies in
 * the corner's inner angle), as earcut's locallyInside.
 * @param {Ring} ring The ring, open and counter-clockwise.
 * @param {number} i The corner.
 * @param {Pt} p The point.
 * @returns {boolean} True when the seam starts inside.
 */
function locallyInside(ring, i, p) {
  /** @type {Pt} */
  const a = ring[i];
  /** @type {Pt} */
  const prev = ring[(i + ring.length - 1) % ring.length];
  /** @type {Pt} */
  const next = ring[(i + 1) % ring.length];
  return cross(prev, a, next) > 0 ? cross(a, p, next) <= 0 && cross(a, prev, p) <= 0 : cross(a, p, prev) > 0 || cross(a, next, p) > 0;
}

/**
 * Join the holes of a polygon to its outer ring by a two-way seam each, giving one ring that ear clipping can cut.
 * Each hole, from the one reaching farthest east, is joined from its easternmost point to the nearest point of the
 * ring seen straight east of it (as earcut does).
 * @param {Ring} outer The outer ring, open and counter-clockwise.
 * @param {Ring[]} holes The holes, open and clockwise.
 * @returns {Ring} One ring.
 */
export function bridgeHoles(outer, holes) {
  /** @type {Ring} */
  let ring = outer.slice();
  /** @type {Ring[]} */
  const sorted = holes.filter((hole) => hole.length >= 3).sort((p, q) => Math.max(...q.map((v) => v[0])) - Math.max(...p.map((v) => v[0])));
  for (const hole of sorted) {
    /** @type {number} */
    let start = 0;
    for (let i = 1; i < hole.length; i += 1) if (hole[i][0] > hole[start][0]) start = i;
    /** @type {Pt} */
    const m = hole[start];
    /** @type {number} */
    let bestX = Infinity;
    /** @type {number} */
    let bestAt = -1;
    for (let i = 0; i < ring.length; i += 1) {
      /** @type {Pt} */
      const a = ring[i];
      /** @type {Pt} */
      const b = ring[(i + 1) % ring.length];
      if (a[1] === b[1] || m[1] < Math.min(a[1], b[1]) || m[1] > Math.max(a[1], b[1])) continue;
      /** @type {number} */
      const x = a[0] + ((m[1] - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
      if (x >= m[0] && x < bestX) {
        bestX = x;
        bestAt = a[0] >= b[0] ? i : (i + 1) % ring.length;
        if (x === a[0] && m[1] === a[1]) bestAt = i;
        else if (x === b[0] && m[1] === b[1]) bestAt = (i + 1) % ring.length;
      }
    }
    if (bestAt >= 0 && !(ring[bestAt][0] === bestX && ring[bestAt][1] === m[1])) {
      /* a corner inside the triangle from the hole to the hit point and the chosen corner would block the seam:
         take, of those, the one at the smallest angle from the ray (as earcut does) */
      /** @type {Pt} */
      const hit = [bestX, m[1]];
      /** @type {Pt} */
      const chosen = ring[bestAt];
      /** @type {number} */
      let bestTan = Infinity;
      for (let i = 0; i < ring.length; i += 1) {
        /** @type {Pt} */
        const v = ring[i];
        if (v === chosen || v[0] < m[0] || !locallyInside(ring, i, m)) continue;
        /** @type {boolean} */
        const inside = m[1] < chosen[1] ? inTriangle(v, m, hit, chosen) : inTriangle(v, m, chosen, hit);
        if (!inside) continue;
        /** @type {number} */
        const tan = Math.abs(m[1] - v[1]) / Math.max(v[0] - m[0], 1e-12);
        if (tan < bestTan || (tan === bestTan && v[0] > ring[bestAt][0])) {
          bestTan = tan;
          bestAt = i;
        }
      }
    }
    if (bestAt < 0) {
      /* no edge east of the hole (a broken shape): join it to the nearest corner instead */
      /** @type {number} */
      let bestDistance = Infinity;
      for (let i = 0; i < ring.length; i += 1) {
        /** @type {number} */
        const d = Math.hypot(ring[i][0] - m[0], ring[i][1] - m[1]);
        if (d < bestDistance) {
          bestDistance = d;
          bestAt = i;
        }
      }
    }
    /* a corner that an earlier seam doubled has two copies: take the one whose inner angle the seam starts into */
    for (let i = 0; i < ring.length; i += 1) {
      if (i !== bestAt && ring[i][0] === ring[bestAt][0] && ring[i][1] === ring[bestAt][1] && !locallyInside(ring, bestAt, m) && locallyInside(ring, i, m)) bestAt = i;
    }
    /** @type {Ring} */
    const loop = [...hole.slice(start), ...hole.slice(0, start), m];
    ring = [...ring.slice(0, bestAt + 1), ...loop, ring[bestAt], ...ring.slice(bestAt + 1)];
  }
  return ring;
}

/**
 * Cut a polygon into triangles by ear clipping. Holes are joined to the outer ring first (bridgeHoles). Should no ear
 * be found (a self-touching shape), one corner is cut anyway, so the result always covers the shape's corners.
 * @param {Poly} poly The polygon, open rings in metres.
 * @returns {Pt[][]} The triangles, each counter-clockwise.
 */
export function triangulate(poly) {
  /** @type {Ring} */
  const outer = orient(poly[0] || [], true);
  /** @type {Ring[]} */
  const holes = poly.slice(1).map((hole) => orient(hole, false));
  /** @type {Ring} */
  const ring = holes.length ? bridgeHoles(outer, holes) : outer;
  /** @type {number[]} */
  const live = ring.map((_point, i) => i);
  /** @type {Pt[][]} */
  const triangles = [];
  /** @type {number} */
  let guard = 0;
  /** @type {number} */
  let i = 0;
  while (live.length > 3 && guard < live.length) {
    /** @type {number} */
    const n = live.length;
    /** @type {Pt} */
    const a = ring[live[(i + n - 1) % n]];
    /** @type {Pt} */
    const b = ring[live[i % n]];
    /** @type {Pt} */
    const c = ring[live[(i + 1) % n]];
    /** @type {number} */
    const area = cross(a, b, c);
    /** @type {boolean} */
    let ear = area > 1e-9;
    if (ear) {
      for (let k = 0; k < n; k += 1) {
        /** @type {Pt} */
        const p = ring[live[k]];
        if (p === a || p === b || p === c) continue;
        if ((p[0] === a[0] && p[1] === a[1]) || (p[0] === b[0] && p[1] === b[1]) || (p[0] === c[0] && p[1] === c[1])) continue;
        if (inTriangle(p, a, b, c)) {
          ear = false;
          break;
        }
      }
    }
    if (ear || Math.abs(area) <= 1e-9) {
      if (ear) triangles.push([a, b, c]);
      live.splice(i % n, 1);
      guard = 0;
      i = i % live.length;
    } else {
      i = (i + 1) % n;
      guard += 1;
    }
    if (guard >= live.length && live.length > 3) {
      /* no ear left (a self-touching ring): cut the next convex-looking corner anyway */
      /** @type {number} */
      const m = live.length;
      /** @type {Pt} */
      const pa = ring[live[(i + m - 1) % m]];
      /** @type {Pt} */
      const pb = ring[live[i % m]];
      /** @type {Pt} */
      const pc = ring[live[(i + 1) % m]];
      if (cross(pa, pb, pc) > 0) triangles.push([pa, pb, pc]);
      live.splice(i % m, 1);
      i = i % live.length;
      guard = 0;
    }
  }
  if (live.length === 3) {
    /** @type {Pt[]} */
    const last = live.map((k) => ring[k]);
    if (cross(last[0], last[1], last[2]) > 1e-9) triangles.push(last);
  }
  return triangles;
}

/**
 * Collects triangles into flat arrays for the GPU.
 */
class MeshWriter {
  /**
   * Start an empty mesh.
   * @returns {void}
   */
  constructor() {
    /** @type {number[]} */
    this.positions = [];
    /** @type {number[]} */
    this.normals = [];
    /** @type {number[]} */
    this.kinds = [];
    /** @type {number[]} */
    this.lines = [];
  }

  /**
   * Add the outline of a block: its roof edge and, at its corners, a line down to the ground.
   * @param {Poly} poly The polygon.
   * @param {number} h Its height.
   * @returns {void}
   */
  outline(poly, h) {
    for (const ring of poly) {
      for (let i = 0; i < ring.length; i += 1) {
        /** @type {Pt} */
        const prev = ring[(i + ring.length - 1) % ring.length];
        /** @type {Pt} */
        const a = ring[i];
        /** @type {Pt} */
        const b = ring[(i + 1) % ring.length];
        this.lines.push(a[0], a[1], h, b[0], b[1], h);
        /** @type {number} */
        const turn = Math.abs(Math.atan2(cross(prev, a, b), (a[0] - prev[0]) * (b[0] - a[0]) + (a[1] - prev[1]) * (b[1] - a[1])));
        if (turn > CORNER_TURN) this.lines.push(a[0], a[1], 0, a[0], a[1], h);
      }
    }
  }

  /**
   * Add one triangle with one normal and one material.
   * @param {number[]} a First corner, x y z.
   * @param {number[]} b Second corner.
   * @param {number[]} c Third corner.
   * @param {number[]} normal Its normal.
   * @param {number} kind Its material (KIND).
   * @returns {void}
   */
  triangle(a, b, c, normal, kind) {
    for (const p of [a, b, c]) {
      this.positions.push(p[0], p[1], p[2]);
      this.normals.push(normal[0], normal[1], normal[2]);
      this.kinds.push(kind);
    }
  }

  /**
   * Add a flat ribbon on the base along a segment, with a round cap at each end, facing up.
   * @param {Pt} a One end.
   * @param {Pt} b The other end.
   * @param {number} width Its width.
   * @param {number} kind Its material.
   * @returns {void}
   */
  ribbon(a, b, width, kind) {
    /** @type {number} */
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (length < 0.01) return;
    /** @type {number} */
    const half = width / 2;
    /** @type {number} */
    const lx = (-(b[1] - a[1]) / length) * half;
    /** @type {number} */
    const ly = ((b[0] - a[0]) / length) * half;
    /** @type {number[]} */
    const up = [0, 0, 1];
    this.triangle([a[0] - lx, a[1] - ly, 0], [b[0] - lx, b[1] - ly, 0], [b[0] + lx, b[1] + ly, 0], up, kind);
    this.triangle([a[0] - lx, a[1] - ly, 0], [b[0] + lx, b[1] + ly, 0], [a[0] + lx, a[1] + ly, 0], up, kind);
    for (const end of [a, b]) {
      for (let i = 0; i < CAP_SIDES; i += 1) {
        /** @type {number} */
        const t0 = (i / CAP_SIDES) * Math.PI * 2;
        /** @type {number} */
        const t1 = ((i + 1) / CAP_SIDES) * Math.PI * 2;
        this.triangle([end[0], end[1], 0], [end[0] + Math.cos(t0) * half, end[1] + Math.sin(t0) * half, 0], [end[0] + Math.cos(t1) * half, end[1] + Math.sin(t1) * half, 0], up, kind);
      }
    }
  }

  /**
   * Add the ground shadow of a block: its footprint at lift 0 and at its height, and every wall edge between the
   * two. The renderer slides each point along the light by its lift (the z written here) and lays it on the base, so
   * together they cover the block's shadow; a stencil keeps the overlaps from darkening twice.
   * @param {Poly} poly The block's polygon.
   * @param {number} h Its height.
   * @returns {void}
   */
  shadow(poly, h) {
    /** @type {number[]} */
    const up = [0, 0, 1];
    this.cap(poly, 0, KIND.SHADOW);
    this.cap(poly, h, KIND.SHADOW);
    for (const ring of poly) {
      for (let i = 0; i < ring.length; i += 1) {
        /** @type {Pt} */
        const a = ring[i];
        /** @type {Pt} */
        const b = ring[(i + 1) % ring.length];
        this.triangle([a[0], a[1], 0], [b[0], b[1], 0], [b[0], b[1], h], up, KIND.SHADOW);
        this.triangle([a[0], a[1], 0], [b[0], b[1], h], [a[0], a[1], h], up, KIND.SHADOW);
      }
    }
  }

  /**
   * Add the door on the shop facade: a small panel standing just out of the wall at the point nearest the venue,
   * kept inside the facade edge.
   * @param {Facade} facade The shop facade.
   * @param {number} floorTop Top of the ground floor.
   * @returns {{x: number, y: number}} The foot of the door's middle, in metres.
   */
  door(facade, floorTop) {
    /** @type {number} */
    const length = Math.hypot(facade.bx - facade.ax, facade.by - facade.ay);
    /** @type {number} */
    const half = Math.min(DOOR_SIZE[0] / 2, length / 2);
    /* along the wall, in the direction the walls are written (the outward normal on its right) */
    /** @type {number} */
    const ux = -facade.ny;
    /** @type {number} */
    const uy = facade.nx;
    /** @type {number} */
    const along = (facade.px - facade.ax) * ((facade.bx - facade.ax) / (length || 1)) + (facade.py - facade.ay) * ((facade.by - facade.ay) / (length || 1));
    /** @type {number} */
    const kept = Math.max(half, Math.min(length - half, along));
    /** @type {number} */
    const cx = facade.ax + ((facade.bx - facade.ax) / (length || 1)) * kept + facade.nx * DOOR_OUT;
    /** @type {number} */
    const cy = facade.ay + ((facade.by - facade.ay) / (length || 1)) * kept + facade.ny * DOOR_OUT;
    /** @type {number} */
    const top = Math.max(0.5, Math.min(DOOR_SIZE[1], floorTop - 0.3));
    /** @type {number[]} */
    const a = [cx - ux * half, cy - uy * half];
    /** @type {number[]} */
    const b = [cx + ux * half, cy + uy * half];
    /** @type {number[]} */
    const normal = [facade.nx, facade.ny, 0];
    this.triangle([a[0], a[1], 0], [b[0], b[1], 0], [b[0], b[1], top], normal, KIND.DOOR);
    this.triangle([a[0], a[1], 0], [b[0], b[1], top], [a[0], a[1], top], normal, KIND.DOOR);
    return { x: cx, y: cy };
  }

  /**
   * Add a flat polygon at some height, facing up.
   * @param {Poly} poly The polygon.
   * @param {number} z Its height.
   * @param {number} kind Its material.
   * @returns {void}
   */
  cap(poly, z, kind) {
    for (const [a, b, c] of triangulate(poly)) this.triangle([a[0], a[1], z], [b[0], b[1], z], [c[0], c[1], z], [0, 0, 1], kind);
  }

  /**
   * Add the walls of a polygon between two heights, facing out of the solid (into courtyards for holes).
   * @param {Poly} poly The polygon.
   * @param {number} low Bottom height.
   * @param {number} high Top height.
   * @param {(a: Pt, b: Pt) => number} kindOf Gives the material of the wall along the edge a-b.
   * @returns {void}
   */
  walls(poly, low, high, kindOf) {
    if (high - low < 0.01) return;
    poly.forEach((source, r) => {
      /** @type {Ring} */
      const ring = orient(source, r === 0);
      for (let i = 0; i < ring.length; i += 1) {
        /** @type {Pt} */
        const a = ring[i];
        /** @type {Pt} */
        const b = ring[(i + 1) % ring.length];
        /** @type {number} */
        const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (length < 0.01) continue;
        /** @type {number[]} */
        const normal = [(b[1] - a[1]) / length, -(b[0] - a[0]) / length, 0];
        /** @type {number} */
        const kind = kindOf(a, b);
        this.triangle([a[0], a[1], low], [b[0], b[1], low], [b[0], b[1], high], normal, kind);
        this.triangle([a[0], a[1], low], [b[0], b[1], high], [a[0], a[1], high], normal, kind);
      }
    });
  }
}

/**
 * Cut a segment to a circle around the origin.
 * @param {Pt} a One end, in metres.
 * @param {Pt} b The other end.
 * @param {number} radius The circle's radius.
 * @returns {[Pt, Pt] | null} The part inside the circle, or null when none is.
 */
export function clipSegment(a, b, radius) {
  /** @type {number} */
  const dx = b[0] - a[0];
  /** @type {number} */
  const dy = b[1] - a[1];
  /** @type {number} */
  const qa = dx * dx + dy * dy;
  /** @type {number} */
  const qb = 2 * (a[0] * dx + a[1] * dy);
  /** @type {number} */
  const qc = a[0] * a[0] + a[1] * a[1] - radius * radius;
  if (qa < 1e-9) return null;
  /** @type {number} */
  const disc = qb * qb - 4 * qa * qc;
  if (disc <= 0) return null;
  /** @type {number} */
  const root = Math.sqrt(disc);
  /** @type {number} */
  const t0 = Math.max(0, (-qb - root) / (2 * qa));
  /** @type {number} */
  const t1 = Math.min(1, (-qb + root) / (2 * qa));
  if (t1 - t0 < 1e-6) return null;
  return [[a[0] + dx * t0, a[1] + dy * t0], [a[0] + dx * t1, a[1] + dy * t1]];
}

/**
 * Choose where the names of the streets nearest the venue are written: for each named street, the point on it
 * nearest the venue, moved LABEL_ALONG metres along the street (towards its longer side), so the label stays clear of
 * the shop's pin. The nearest streets come first, at most LABEL_MAX, one label per name.
 * @param {Array<{a: Pt, b: Pt, name: string}>} pieces The street pieces on the base, in metres.
 * @returns {StreetLabel[]} The labels.
 */
export function streetLabels(pieces) {
  /** @type {Map<string, {distance: number, x: number, y: number}>} */
  const best = new Map();
  for (const piece of pieces) {
    if (!piece.name) continue;
    /** @type {{x: number, y: number, distance: number}} */
    const near = nearestOnSegment(0, 0, piece.a[0], piece.a[1], piece.b[0], piece.b[1]);
    /** @type {{distance: number, x: number, y: number} | undefined} */
    const known = best.get(piece.name);
    if (known && known.distance <= near.distance) continue;
    /** @type {number} */
    const length = Math.hypot(piece.b[0] - piece.a[0], piece.b[1] - piece.a[1]);
    /** @type {number} */
    const fromA = Math.hypot(near.x - piece.a[0], near.y - piece.a[1]);
    /* along the longer side of the nearest point, as far as the piece allows */
    /** @type {number} */
    const toward = length - fromA >= fromA ? 1 : -1;
    /** @type {number} */
    const room = toward > 0 ? length - fromA : fromA;
    /** @type {number} */
    const step = Math.min(LABEL_ALONG, room * 0.85) * toward;
    /** @type {number} */
    const ux = length > 0 ? (piece.b[0] - piece.a[0]) / length : 0;
    /** @type {number} */
    const uy = length > 0 ? (piece.b[1] - piece.a[1]) / length : 0;
    best.set(piece.name, { distance: near.distance, x: near.x + ux * step, y: near.y + uy * step });
  }
  return [...best.entries()]
    .sort((p, q) => p[1].distance - q[1].distance)
    .slice(0, LABEL_MAX)
    .map(([name, spot]) => ({ name, x: spot.x, y: spot.y }));
}

/**
 * Build the 3D model of a venue's block and its neighbours, cut to a round base around the venue's point, with the
 * streets around, the ground shadows and the door.
 * @param {Footprint} target The venue's block.
 * @param {Footprint[]} neighbours Blocks near it (the target may be among them; it is skipped).
 * @param {number} lon Longitude of the venue.
 * @param {number} lat Latitude of the venue.
 * @param {number} [radius] Radius of the base in metres (CONTEXT_METRES).
 * @param {StreetPiece[]} [streets] Street pieces near the venue (js/walk-route.js streetsNear); none by default.
 * @returns {StorefrontMesh | null} The model, or null when the block has no facade on the base.
 */
export function buildStorefrontMesh(target, neighbours, lon, lat, radius = CONTEXT_METRES, streets = []) {
  /** @type {Pt} */
  const origin = [lon, lat];
  /** @type {Poly[]} */
  const own = target.polys.map((poly) => localPoly(poly, origin));
  /** @type {Facade | null} */
  const facade = nearestFacade(own, 0, 0);
  if (!facade) return null;
  /** @type {Ring} */
  const clip = baseRing(radius);
  /** @type {MeshWriter} */
  const mesh = new MeshWriter();

  /* the round base: a fan around the middle */
  for (let i = 0; i < clip.length; i += 1) {
    /** @type {Pt} */
    const a = clip[i];
    /** @type {Pt} */
    const b = clip[(i + 1) % clip.length];
    mesh.triangle([0, 0, 0], [a[0], a[1], 0], [b[0], b[1], 0], [0, 0, 1], KIND.GROUND);
  }

  /* the streets: the paths first, so a named street is drawn over a path that crosses it */
  /** @type {number} */
  const streetFirst = mesh.kinds.length;
  /** @type {Array<{a: Pt, b: Pt, name: string}>} */
  const pieces = [];
  for (const piece of streets) {
    if (!piece || !Array.isArray(piece.a) || !Array.isArray(piece.b)) continue;
    /** @type {[Pt, Pt] | null} */
    const cut = clipSegment(toLocal(piece.a[0], piece.a[1], origin), toLocal(piece.b[0], piece.b[1], origin), radius - 0.5);
    if (cut && cut.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))) pieces.push({ a: cut[0], b: cut[1], name: typeof piece.name === 'string' ? piece.name : '' });
  }
  pieces.sort((p, q) => (p.name ? 1 : 0) - (q.name ? 1 : 0));
  for (const piece of pieces) mesh.ribbon(piece.a, piece.b, piece.name ? STREET_WIDTH : PATH_WIDTH, KIND.STREET);

  /** @type {Array<{poly: Poly, h: number}>} */
  const others = [];
  for (const item of neighbours) {
    if (item === target) continue;
    for (const poly of item.polys) {
      /** @type {Poly | null} */
      const cut = clipPoly(localPoly(poly, origin), clip);
      if (cut) others.push({ poly: cut, h: item.h });
    }
  }
  /** @type {Poly[]} */
  const ownCut = [];
  for (const poly of own) {
    /** @type {Poly | null} */
    const cut = clipPoly(poly, clip);
    if (cut) ownCut.push(cut);
  }

  /* the ground shadows of every block */
  /** @type {number} */
  const shadowFirst = mesh.kinds.length;
  for (const poly of ownCut) mesh.shadow(poly, target.h);
  for (const other of others) mesh.shadow(other.poly, other.h);

  /** @type {number} */
  const blockFirst = mesh.kinds.length;
  /** @type {number} */
  const h = target.h;
  /** @type {number} */
  const floorTop = Math.min(FLOOR_METRES, h);
  /** @type {number} */
  const bandLow = Math.max(floorTop, h - ROOF_METRES);
  /**
   * Tell whether a wall edge lies along the facade edge the shop is on.
   * @type {(a: Pt, b: Pt) => boolean}
   */
  const onFacade = (a, b) => nearestOnSegment(a[0], a[1], facade.ax, facade.ay, facade.bx, facade.by).distance <= FACADE_SNAP
    && nearestOnSegment(b[0], b[1], facade.ax, facade.ay, facade.bx, facade.by).distance <= FACADE_SNAP;
  for (const cut of ownCut) {
    mesh.walls(cut, 0, floorTop, (a, b) => (onFacade(a, b) ? KIND.SHOP : KIND.FLOOR));
    mesh.walls(cut, floorTop, bandLow, () => KIND.WALL);
    mesh.walls(cut, bandLow, h, () => KIND.ROOF_BAND);
    mesh.cap(cut, h, KIND.ROOF);
    mesh.outline(cut, h);
  }
  /** @type {{x: number, y: number}} */
  const door = mesh.door(facade, floorTop);

  /* the neighbours come last, so the renderer can draw the ones in front of the shop see-through */
  /** @type {number} */
  const contextFirst = mesh.kinds.length;
  for (const other of others) {
    mesh.walls(other.poly, 0, other.h, () => KIND.CONTEXT_WALL);
    mesh.cap(other.poly, other.h, KIND.CONTEXT_ROOF);
  }

  return {
    positions: new Float32Array(mesh.positions),
    normals: new Float32Array(mesh.normals),
    kinds: new Float32Array(mesh.kinds),
    count: mesh.kinds.length,
    streetFirst,
    shadowFirst,
    blockFirst,
    contextFirst,
    lines: new Float32Array(mesh.lines),
    facade,
    door,
    height: h,
    radius,
    labels: streetLabels(pieces),
    streets: pieces.length,
  };
}

/**
 * Build the model of a venue straight from the index: find its block, gather the neighbours, build the mesh.
 * @param {FootprintIndex} index The index.
 * @param {number} lon Longitude of the venue.
 * @param {number} lat Latitude of the venue.
 * @param {number} [radius] Radius of the base in metres (CONTEXT_METRES).
 * @param {StreetPiece[]} [streets] Street pieces near the venue; none by default.
 * @returns {StorefrontMesh | null} The model, or null when no block is within FIND_METRES of the venue.
 */
export function storefrontModel(index, lon, lat, radius = CONTEXT_METRES, streets = []) {
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  /** @type {Found | null} */
  const found = findFootprint(index, lon, lat);
  if (!found) return null;
  return buildStorefrontMesh(found.item, footprintsNear(index, lon, lat, radius), lon, lat, radius, streets);
}

/**
 * Read the real asset of a venue's storefront from data/storefront.json, the extension point for photos and splats
 * gathered later. An entry is used only when it names its kind, a file inside this site (img/ or data/), a credit and
 * a licence; anything else is ignored, so a half-filled entry never shows.
 * @param {any} manifest The parsed data/storefront.json ({venues: {[venueId]: {kind, src, credit, licence}}}).
 * @param {string} id The venue id.
 * @returns {StorefrontAsset | null} The asset, or null when there is none.
 */
export function storefrontAsset(manifest, id) {
  /** @type {any} */
  const venues = manifest && typeof manifest === 'object' ? manifest.venues : null;
  if (!venues || typeof venues !== 'object' || !Object.prototype.hasOwnProperty.call(venues, id)) return null;
  /** @type {any} */
  const entry = venues[id];
  if (!entry || (entry.kind !== 'photo' && entry.kind !== 'splat')) return null;
  /** @type {string} */
  const src = typeof entry.src === 'string' ? entry.src.trim() : '';
  if (!/^(img|data)\/[\w./-]+$/.test(src) || src.includes('..')) return null;
  /** @type {string} */
  const credit = typeof entry.credit === 'string' ? entry.credit.trim() : '';
  /** @type {string} */
  const licence = typeof entry.licence === 'string' ? entry.licence.trim() : '';
  if (!credit || !licence) return null;
  return { kind: entry.kind, src, credit, licence };
}
