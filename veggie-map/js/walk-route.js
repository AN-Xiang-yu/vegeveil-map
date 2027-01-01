/**
 * Walking routes along real streets, worked out in the browser: no routing server.
 *
 * The street network is data/map/walk-net.json, built by tools/build_walk_net.py from the street centre lines of
 * Paris (data/map/roads.json, Ville de Paris open data, ODbL) and the OpenStreetMap streets of Hauts-de-Seine,
 * Seine-Saint-Denis and Val-de-Marne (ODbL), stitched together at the Paris outline; see data/map/SOURCES.md. It is one
 * compact file (about 2.5 MB, 0.8 MB gzipped) for the whole area, so the module builds one graph, then runs one
 * Dijkstra search from the user's place: every venue, in Paris or in the suburbs, gets its walking distance along the
 * streets at the same time, and the route to the selected venue is read back from the search tree.
 * walkRouteDetail() gives the same route with the street name of every leg, for the turn-by-turn steps of
 * js/walk-steps.js. When walk-net.json cannot be read, loadWalkNet() falls back to roads.json (Paris only).
 * buildWalkNet() takes either form: the compact graph or a GeoJSON collection of street lines.
 *
 * Limits, said on screen as "沿街道估算": centre lines only (no pavements, crossings, stairs, footpaths, park paths or
 * one-way rules for walkers; outside Paris only roads and residential streets, no service roads or footways), a place
 * more than SNAP_MAX metres from any street, or whose street walk is far longer than the straight line (DETOUR_FACTOR:
 * the network lacks the pedestrian deck of La Défense, for one), falls back to the straight-line estimate, and a fixed walking speed
 * (WALK_SPEED).
 */

/** Metres per degree of latitude (mean Earth radius 6371008.8 m). @type {number} */
const METRES_PER_DEGREE = (6371008.8 * Math.PI) / 180;
/** Walking speed in metres per minute (4.8 km/h). @type {number} */
export const WALK_SPEED = 80;
/** A place farther than this from every street is off the network: no street route for it (metres). @type {number} */
const SNAP_MAX = 250;
/** Size of a cell of the grid that finds the nearest street (degrees). @type {number} */
const CELL = 0.002;
/** Grid cells per row of the numeric cell key (more than the cells across the whole world). @type {number} */
const CELL_ROW = 1 << 20;
/** Decimals a junction point of a GeoJSON collection is rounded to before points are matched (about 1 m). @type {number} */
const ROUND = 1e5;
/** How many search trees are kept, so the user's tree survives a search from a stop or a venue. @type {number} */
const TREES_KEPT = 2;
/**
 * A street walk longer than DETOUR_FACTOR times the straight line plus DETOUR_SLACK metres is taken as a gap of the
 * network (a pedestrian deck such as La Défense's, a footbridge or a passage it lacks) rather than a real detour:
 * the place then gets the straight-line estimate. Bridges every few hundred metres along the Seine, canals and rail
 * yards stay well inside it. @type {number}
 */
const DETOUR_FACTOR = 4;
/** See DETOUR_FACTOR (metres). @type {number} */
const DETOUR_SLACK = 1000;
/** The compact walking network, then the Paris street lines if it cannot be read. @type {string[]} */
const NET_FILES = ['data/map/walk-net.json', 'data/map/roads.json'];

/**
 * @typedef {{lon: number, lat: number}} Place
 * @typedef {{a: number, b: number, t: number, x: number, y: number, gap: number}} Snap A point on the street a-b at
 *   share t from a, its local metres (x, y), and the straight gap from the place to it in metres.
 * @typedef {{coords: Array<[number, number]>, meters: number, minutes: number}} WalkRoute
 * @typedef {{name: string, access: boolean}} WalkLeg One piece of a route between two consecutive points: the street
 *   name ("" when the street has none), and whether it is the straight access walk between a place and the street
 *   under it rather than a street.
 * @typedef {WalkRoute & {legs: WalkLeg[]}} WalkRouteDetail A route whose legs[i] describes coords[i] to coords[i + 1].
 * @typedef {{features?: Array<{properties?: {nm?: unknown} | null, geometry?: {type?: string, coordinates?: unknown}}>}} RoadCollection
 * @typedef {{v: number, scale: number, origin: [number, number], names: string[], nodes: number[], edges: number[]}} CompactNet
 *   The graph of tools/build_walk_net.py: integer coordinates of 1/scale degree; nodes as (lon, lat) differences from
 *   the previous node (the first from origin); edges as groups (start difference from the previous edge's start, end
 *   difference from the start, name index, k, then k shape points as differences from the point before).
 * @typedef {{lon: Float64Array, lat: Float64Array, x: Float64Array, y: Float64Array, first: Int32Array, to: Int32Array,
 *   cost: Float64Array, street: Int32Array, edgeA: Int32Array, edgeB: Int32Array, names: string[],
 *   grid: Map<number, number[]>, lat0: number, lon0: number, kx: number}} Net The graph: junction and shape points,
 *   their neighbours in compressed rows (the neighbours of node n are to[first[n]] .. to[first[n + 1] - 1], with the
 *   cost and the street name index of each), the segments (edgeA, edgeB) and the grid of segments by cell.
 * @typedef {{key: string, dist: Float64Array, prev: Int32Array, snap: Snap, from: Place}} Tree
 */

/** @type {Net | null} */
let net = null;
/** Search trees, most recent first. @type {Tree[]} */
let trees = [];
/** @type {Promise<boolean> | null} */
let loading = null;
/** Street distances already worked out, by the key of the tree they come from, then the place's id. @type {Map<string, Map<string, number>>} */
const metresCache = new Map();

/**
 * Turn a longitude and latitude into local metres around the middle of the network.
 * @param {number} lon Longitude in degrees.
 * @param {number} lat Latitude in degrees.
 * @returns {{x: number, y: number}} East and north metres from the network's origin.
 */
function local(lon, lat) {
  if (!net) return { x: 0, y: 0 };
  return { x: (lon - net.lon0) * net.kx, y: (lat - net.lat0) * METRES_PER_DEGREE };
}

/**
 * Give the numeric key of a grid cell.
 * @param {number} col Column (floor of longitude / CELL).
 * @param {number} row Row (floor of latitude / CELL).
 * @returns {number} The key.
 */
function cellKey(col, row) {
  return col * CELL_ROW + row;
}

/**
 * Tell whether a value is the compact graph of tools/build_walk_net.py.
 * @param {unknown} value The value read from a file.
 * @returns {boolean} True for a compact graph.
 */
function isCompact(value) {
  /** @type {Partial<CompactNet> | null} */
  const v = value && typeof value === 'object' ? /** @type {Partial<CompactNet>} */ (value) : null;
  return Boolean(v && v.v === 1 && Array.isArray(v.nodes) && Array.isArray(v.edges) && Array.isArray(v.names)
    && Array.isArray(v.origin) && Number.isFinite(v.scale));
}

/**
 * Read the points and segments of a compact graph.
 * @param {CompactNet} data The graph.
 * @returns {{lons: number[], lats: number[], pairs: number[], names: string[]}} Points in degrees, and the segments
 *   as flat (a, b, name index) triples.
 */
function readCompact(data) {
  /** @type {number[]} */
  const lons = [];
  /** @type {number[]} */
  const lats = [];
  /** @type {number[]} */
  const pairs = [];
  /** @type {number} */
  const scale = data.scale;
  /** @type {number[]} */
  const qx = [];
  /** @type {number[]} */
  const qy = [];
  /** @type {number} */
  let x = data.origin[0];
  /** @type {number} */
  let y = data.origin[1];
  for (/** @type {number} */ let i = 0; i + 1 < data.nodes.length; i += 2) {
    x += data.nodes[i];
    y += data.nodes[i + 1];
    qx.push(x);
    qy.push(y);
    lons.push(x / scale);
    lats.push(y / scale);
  }
  /** @type {number} */
  const count = qx.length;
  /** @type {number[]} */
  const edges = data.edges;
  /** @type {number} */
  let a = 0;
  /** @type {number} */
  let i = 0;
  while (i + 3 < edges.length) {
    a += edges[i];
    /** @type {number} */
    const b = a + edges[i + 1];
    /** @type {number} */
    const name = edges[i + 2] >= 0 && edges[i + 2] < data.names.length ? edges[i + 2] : 0;
    /** @type {number} */
    const k = edges[i + 3];
    i += 4;
    if (a < 0 || a >= count || b < 0 || b >= count || k < 0 || i + 2 * k > edges.length) break;
    /** @type {number} */
    let last = a;
    /** @type {number} */
    let px = qx[a];
    /** @type {number} */
    let py = qy[a];
    for (/** @type {number} */ let s = 0; s < k; s += 1) {
      px += edges[i];
      py += edges[i + 1];
      i += 2;
      lons.push(px / scale);
      lats.push(py / scale);
      pairs.push(last, lons.length - 1, name);
      last = lons.length - 1;
    }
    if (last !== b) pairs.push(last, b, name);
  }
  return { lons, lats, pairs, names: data.names.map((n) => (typeof n === 'string' ? n : '')) };
}

/**
 * Read the points and segments of a GeoJSON collection of street lines, junctions matched by rounded coordinates.
 * @param {RoadCollection} roads The collection; a feature's properties.nm, when a string, names its street.
 * @returns {{lons: number[], lats: number[], pairs: number[], names: string[]}} As readCompact() gives them.
 */
function readLines(roads) {
  /** @type {Map<string, number>} */
  const index = new Map();
  /** @type {number[]} */
  const lons = [];
  /** @type {number[]} */
  const lats = [];
  /** @type {number[]} */
  const pairs = [];
  /** @type {string[]} */
  const names = [''];
  /** @type {Map<string, number>} */
  const nameIndex = new Map([['', 0]]);
  /**
   * Find or add the junction for a point.
   * @param {unknown} point A [lon, lat] pair.
   * @returns {number} Its index, or -1 for a malformed point.
   */
  /** @type {(point: unknown) => number} */
  const nodeOf = (point) => {
    if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) return -1;
    /** @type {number} */
    const lon = Math.round(point[0] * ROUND) / ROUND;
    /** @type {number} */
    const lat = Math.round(point[1] * ROUND) / ROUND;
    /** @type {string} */
    const key = `${lon},${lat}`;
    /** @type {number | undefined} */
    const known = index.get(key);
    if (known !== undefined) return known;
    index.set(key, lons.length);
    lons.push(lon);
    lats.push(lat);
    return lons.length - 1;
  };
  for (const feature of (roads && roads.features) || []) {
    /** @type {{type?: string, coordinates?: unknown} | undefined} */
    const shape = feature && feature.geometry;
    if (!shape || !Array.isArray(shape.coordinates)) continue;
    /** @type {unknown} */
    const rawName = feature.properties && feature.properties.nm;
    /** @type {string} */
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    /** @type {number | undefined} */
    let nameId = nameIndex.get(name);
    if (nameId === undefined) {
      nameId = names.length;
      nameIndex.set(name, nameId);
      names.push(name);
    }
    /** @type {unknown[][]} */
    const lines = shape.type === 'LineString' ? [shape.coordinates] : shape.type === 'MultiLineString' ? /** @type {unknown[][]} */ (shape.coordinates) : [];
    for (const line of lines) {
      if (!Array.isArray(line)) continue;
      /** @type {number} */
      let last = -1;
      for (const point of line) {
        /** @type {number} */
        const here = nodeOf(point);
        if (here >= 0 && last >= 0 && here !== last) pairs.push(last, here, nameId);
        if (here >= 0) last = here;
      }
    }
  }
  return { lons, lats, pairs, names };
}

/**
 * Build the street graph, from the compact walking network or from a GeoJSON collection of street centre lines.
 * @param {RoadCollection | CompactNet | null | undefined} roads The compact graph of tools/build_walk_net.py
 *   (data/map/walk-net.json), or a collection whose feature properties.nm, when a string, names its street.
 * @returns {boolean} True when the graph has at least one street.
 */
export function buildWalkNet(roads) {
  /** @type {{lons: number[], lats: number[], pairs: number[], names: string[]}} */
  const read = isCompact(roads) ? readCompact(/** @type {CompactNet} */ (roads)) : readLines(/** @type {RoadCollection} */ (roads || {}));
  /** @type {number[]} */
  const lons = read.lons;
  /** @type {number[]} */
  const lats = read.lats;
  /** @type {number[]} */
  const pairs = read.pairs;
  trees = [];
  metresCache.clear();
  if (!pairs.length) {
    net = null;
    return false;
  }
  /** @type {number} */
  const count = lons.length;
  /** @type {number} */
  const segments = pairs.length / 3;
  /** @type {number} */
  let latSum = 0;
  /** @type {number} */
  let lonSum = 0;
  for (/** @type {number} */ let i = 0; i < count; i += 1) {
    latSum += lats[i];
    lonSum += lons[i];
  }
  /** @type {number} */
  const lat0 = latSum / count;
  /** @type {number} */
  const lon0 = lonSum / count;
  /** @type {number} */
  const kx = METRES_PER_DEGREE * Math.cos((lat0 * Math.PI) / 180);
  /** @type {Float64Array} */
  const x = new Float64Array(count);
  /** @type {Float64Array} */
  const y = new Float64Array(count);
  for (/** @type {number} */ let i = 0; i < count; i += 1) {
    x[i] = (lons[i] - lon0) * kx;
    y[i] = (lats[i] - lat0) * METRES_PER_DEGREE;
  }
  /** @type {Int32Array} */
  const first = new Int32Array(count + 1);
  for (/** @type {number} */ let s = 0; s < segments; s += 1) {
    first[pairs[3 * s] + 1] += 1;
    first[pairs[3 * s + 1] + 1] += 1;
  }
  for (/** @type {number} */ let n = 0; n < count; n += 1) first[n + 1] += first[n];
  /** @type {Int32Array} */
  const fill = first.slice(0, count);
  /** @type {Int32Array} */
  const to = new Int32Array(2 * segments);
  /** @type {Float64Array} */
  const cost = new Float64Array(2 * segments);
  /** @type {Int32Array} */
  const street = new Int32Array(2 * segments);
  /** @type {Int32Array} */
  const edgeA = new Int32Array(segments);
  /** @type {Int32Array} */
  const edgeB = new Int32Array(segments);
  /** @type {Map<number, number[]>} */
  const grid = new Map();
  for (/** @type {number} */ let s = 0; s < segments; s += 1) {
    /** @type {number} */
    const a = pairs[3 * s];
    /** @type {number} */
    const b = pairs[3 * s + 1];
    /** @type {number} */
    const nameId = pairs[3 * s + 2];
    /** @type {number} */
    const length = Math.hypot(x[a] - x[b], y[a] - y[b]);
    edgeA[s] = a;
    edgeB[s] = b;
    to[fill[a]] = b;
    cost[fill[a]] = length;
    street[fill[a]] = nameId;
    fill[a] += 1;
    to[fill[b]] = a;
    cost[fill[b]] = length;
    street[fill[b]] = nameId;
    fill[b] += 1;
    /* the segment goes into every cell its bounding box touches */
    /** @type {number} */
    const c0 = Math.floor(Math.min(lons[a], lons[b]) / CELL);
    /** @type {number} */
    const c1 = Math.floor(Math.max(lons[a], lons[b]) / CELL);
    /** @type {number} */
    const r0 = Math.floor(Math.min(lats[a], lats[b]) / CELL);
    /** @type {number} */
    const r1 = Math.floor(Math.max(lats[a], lats[b]) / CELL);
    for (/** @type {number} */ let c = c0; c <= c1; c += 1) {
      for (/** @type {number} */ let r = r0; r <= r1; r += 1) {
        /** @type {number} */
        const key = cellKey(c, r);
        /** @type {number[] | undefined} */
        const list = grid.get(key);
        if (list) list.push(s);
        else grid.set(key, [s]);
      }
    }
  }
  net = { lon: Float64Array.from(lons), lat: Float64Array.from(lats), x, y, first, to, cost, street, edgeA, edgeB, names: read.names, grid, lat0, lon0, kx };
  return true;
}

/**
 * Find the nearest point on a street to a place.
 * @param {number} lon Longitude of the place.
 * @param {number} lat Latitude of the place.
 * @returns {Snap | null} The nearest point, or null when no street lies within SNAP_MAX metres.
 */
function snapTo(lon, lat) {
  if (!net) return null;
  /** @type {{x: number, y: number}} */
  const p = local(lon, lat);
  /** @type {number} */
  const col = Math.floor(lon / CELL);
  /** @type {number} */
  const row = Math.floor(lat / CELL);
  /** @type {Snap | null} */
  let best = null;
  for (/** @type {number} */ let dc = -1; dc <= 1; dc += 1) {
    for (/** @type {number} */ let dr = -1; dr <= 1; dr += 1) {
      for (const s of net.grid.get(cellKey(col + dc, row + dr)) || []) {
        /** @type {number} */
        const a = net.edgeA[s];
        /** @type {number} */
        const b = net.edgeB[s];
        /** @type {number} */
        const dx = net.x[b] - net.x[a];
        /** @type {number} */
        const dy = net.y[b] - net.y[a];
        /** @type {number} */
        const span = dx * dx + dy * dy;
        /** @type {number} */
        const t = span > 0 ? Math.max(0, Math.min(1, ((p.x - net.x[a]) * dx + (p.y - net.y[a]) * dy) / span)) : 0;
        /** @type {number} */
        const sx = net.x[a] + dx * t;
        /** @type {number} */
        const sy = net.y[a] + dy * t;
        /** @type {number} */
        const gap = Math.hypot(p.x - sx, p.y - sy);
        if (!best || gap < best.gap) best = { a, b, t, x: sx, y: sy, gap };
      }
    }
  }
  return best && best.gap <= SNAP_MAX ? best : null;
}

/**
 * Turn local metres back into a longitude and latitude.
 * @param {number} x East metres from the network's origin.
 * @param {number} y North metres from the network's origin.
 * @returns {[number, number]} [lon, lat].
 */
function lonLat(x, y) {
  if (!net) return [0, 0];
  return [net.lon0 + x / net.kx, net.lat0 + y / METRES_PER_DEGREE];
}

/**
 * Run the search from the user's place, once per place: shortest street distance to every junction. The last
 * TREES_KEPT searches are kept, so going back to an earlier place does not search again.
 * @param {Place} from The user's place.
 * @returns {Tree | null} The search tree, or null when the place is off the network.
 */
function grow(from) {
  if (!net) return null;
  /** @type {string} */
  const key = `${from.lon},${from.lat}`;
  /** @type {number} */
  const at = trees.findIndex((t) => t.key === key);
  if (at >= 0) {
    /** @type {Tree} */
    const known = trees[at];
    if (at > 0) trees = [known, ...trees.filter((t) => t !== known)];
    return known;
  }
  /** @type {Snap | null} */
  const snap = snapTo(from.lon, from.lat);
  if (!snap) return null;
  /** @type {number} */
  const count = net.lon.length;
  /** @type {Float64Array} */
  const dist = new Float64Array(count).fill(Infinity);
  /** @type {Int32Array} */
  const prev = new Int32Array(count).fill(-1);
  /* a binary heap of (distance, node) in two typed arrays; a node can be in it more than once (stale entries are
     skipped), at most once per arc plus the two starts */
  /** @type {Float64Array} */
  const heapValue = new Float64Array(net.to.length + 2);
  /** @type {Int32Array} */
  const heapNode = new Int32Array(net.to.length + 2);
  /** @type {number} */
  let size = 0;
  /**
   * Put a junction in the queue.
   * @param {number} node The junction.
   * @param {number} value Its distance.
   * @returns {void}
   */
  /** @type {(node: number, value: number) => void} */
  const push = (node, value) => {
    /** @type {number} */
    let i = size;
    size += 1;
    while (i > 0) {
      /** @type {number} */
      const up = (i - 1) >> 1;
      if (heapValue[up] <= value) break;
      heapValue[i] = heapValue[up];
      heapNode[i] = heapNode[up];
      i = up;
    }
    heapValue[i] = value;
    heapNode[i] = node;
  };
  /**
   * Take the nearest junction out of the queue (its distance is then heapValue[size], its node heapNode[size]).
   * @returns {void}
   */
  /** @type {() => void} */
  const pop = () => {
    /** @type {number} */
    const topValue = heapValue[0];
    /** @type {number} */
    const topNode = heapNode[0];
    size -= 1;
    /** @type {number} */
    const value = heapValue[size];
    /** @type {number} */
    const node = heapNode[size];
    /** @type {number} */
    let i = 0;
    for (;;) {
      /** @type {number} */
      const l = 2 * i + 1;
      if (l >= size) break;
      /** @type {number} */
      const m = l + 1 < size && heapValue[l + 1] < heapValue[l] ? l + 1 : l;
      if (heapValue[m] >= value) break;
      heapValue[i] = heapValue[m];
      heapNode[i] = heapNode[m];
      i = m;
    }
    heapValue[i] = value;
    heapNode[i] = node;
    heapValue[size] = topValue;
    heapNode[size] = topNode;
  };
  for (const end of [snap.a, snap.b]) {
    /** @type {number} */
    const value = snap.gap + Math.hypot(net.x[end] - snap.x, net.y[end] - snap.y);
    if (value < dist[end]) {
      dist[end] = value;
      push(end, value);
    }
  }
  /** @type {Int32Array} */
  const first = net.first;
  /** @type {Int32Array} */
  const to = net.to;
  /** @type {Float64Array} */
  const cost = net.cost;
  while (size > 0) {
    pop();
    /** @type {number} */
    const value = heapValue[size];
    /** @type {number} */
    const node = heapNode[size];
    if (value > dist[node]) continue;
    for (/** @type {number} */ let i = first[node]; i < first[node + 1]; i += 1) {
      /** @type {number} */
      const reach = value + cost[i];
      /** @type {number} */
      const other = to[i];
      if (reach < dist[other]) {
        dist[other] = reach;
        prev[other] = node;
        push(other, reach);
      }
    }
  }
  /** @type {Tree} */
  const tree = { key, dist, prev, snap, from: { lon: from.lon, lat: from.lat } };
  trees = [tree, ...trees].slice(0, TREES_KEPT);
  for (const old of [...metresCache.keys()]) if (!trees.some((t) => t.key === old)) metresCache.delete(old);
  return tree;
}

/**
 * Work out which end of the street under a place the route arrives from.
 * @param {Tree} tree The search tree from the user's place.
 * @param {Snap} snap The point on the street under the place.
 * @returns {{end: number, meters: number}} The junction and the whole walk in metres (Infinity when unreachable).
 */
function arrival(tree, snap) {
  if (!net) return { end: -1, meters: Infinity };
  /** @type {number} */
  const viaA = tree.dist[snap.a] + Math.hypot(net.x[snap.a] - snap.x, net.y[snap.a] - snap.y);
  /** @type {number} */
  const viaB = tree.dist[snap.b] + Math.hypot(net.x[snap.b] - snap.x, net.y[snap.b] - snap.y);
  return viaA <= viaB ? { end: snap.a, meters: viaA + snap.gap } : { end: snap.b, meters: viaB + snap.gap };
}

/**
 * Tell whether a street walk is believable for two places, or a sign of a path the network lacks (see DETOUR_FACTOR).
 * @param {Place} from One place.
 * @param {Place} to The other place.
 * @param {number} meters The street walk between them in metres.
 * @returns {boolean} True when the walk is finite and at most DETOUR_FACTOR times the straight line plus DETOUR_SLACK.
 */
function believable(from, to, meters) {
  if (!net || !Number.isFinite(meters)) return false;
  /** @type {number} */
  const flat = Math.hypot((to.lon - from.lon) * net.kx, (to.lat - from.lat) * METRES_PER_DEGREE);
  return meters <= DETOUR_FACTOR * flat + DETOUR_SLACK;
}

/**
 * Give the walking distance along the streets from the user's place to a place, once the network has loaded.
 * @param {Place} from The user's place.
 * @param {Place & {id?: string}} to The place to walk to; its id, when given, caches the answer.
 * @returns {number} Metres, or NaN before the network has loaded, when either place is off the network, or when the
 *   walk is not believable (see DETOUR_FACTOR).
 */
export function streetMetres(from, to) {
  /** @type {Tree | null} */
  const tree = net ? grow(from) : null;
  if (!tree) return NaN;
  /** @type {Map<string, number>} */
  const cache = metresCache.get(tree.key) || new Map();
  metresCache.set(tree.key, cache);
  /** @type {string} */
  const key = to.id || `${to.lon},${to.lat}`;
  /** @type {number | undefined} */
  const known = cache.get(key);
  if (known !== undefined) return known;
  /** @type {Snap | null} */
  const snap = snapTo(to.lon, to.lat);
  /** @type {number} */
  const meters = snap ? arrival(tree, snap).meters : NaN;
  /** @type {number} */
  const answer = believable(from, to, meters) ? meters : NaN;
  cache.set(key, answer);
  return answer;
}

/**
 * Give the name of the street between two neighbouring junctions.
 * @param {number} a One junction.
 * @param {number} b The other junction.
 * @returns {string} The name of the shortest street joining them, or "" when it has none.
 */
function streetBetween(a, b) {
  if (!net) return '';
  /** @type {number} */
  let best = -1;
  for (/** @type {number} */ let i = net.first[a]; i < net.first[a + 1]; i += 1) {
    if (net.to[i] === b && (best < 0 || net.cost[i] < net.cost[best])) best = i;
  }
  return best < 0 ? '' : net.names[net.street[best]] || '';
}

/**
 * Give the walking route along the streets from the user's place to a place, with the street of every leg.
 * @param {Place} from The user's place.
 * @param {Place} to The place to walk to.
 * @returns {WalkRouteDetail | null} The route as walkRoute() gives it, plus one leg per pair of consecutive points:
 *   the first and last legs are the access walks between the places and the streets under them; null before the
 *   network has loaded, when either place is off the network, or when the walk is not believable (DETOUR_FACTOR).
 */
export function walkRouteDetail(from, to) {
  /** @type {Tree | null} */
  const tree = net ? grow(from) : null;
  if (!net || !tree) return null;
  /** @type {Snap | null} */
  const snap = snapTo(to.lon, to.lat);
  if (!snap) return null;
  /** @type {{end: number, meters: number}} */
  const way = arrival(tree, snap);
  if (way.end < 0 || !believable(from, to, way.meters)) return null;
  /** @type {Array<[number, number]>} */
  const back = [[to.lon, to.lat], lonLat(snap.x, snap.y)];
  /** @type {WalkLeg[]} */
  const legs = [{ name: '', access: true }, { name: streetBetween(snap.a, snap.b), access: false }];
  /** @type {number} */
  let node = way.end;
  /** @type {number} */
  let guard = 0;
  while (node >= 0 && guard < net.lon.length) {
    back.push([net.lon[node], net.lat[node]]);
    /** @type {number} */
    const up = tree.prev[node];
    legs.push({ name: up >= 0 ? streetBetween(node, up) : streetBetween(tree.snap.a, tree.snap.b), access: false });
    node = up;
    guard += 1;
  }
  back.push(lonLat(tree.snap.x, tree.snap.y), [tree.from.lon, tree.from.lat]);
  legs.push({ name: '', access: true });
  return {
    coords: back.reverse(),
    legs: legs.reverse(),
    meters: way.meters,
    minutes: Math.max(1, Math.round(way.meters / WALK_SPEED)),
  };
}

/**
 * Give the walking route along the streets from the user's place to a place.
 * @param {Place} from The user's place.
 * @param {Place} to The place to walk to.
 * @returns {WalkRoute | null} The line from the user's place to the place, its length and the walking minutes; null
 *   before the network has loaded or when either place is off the network.
 */
export function walkRoute(from, to) {
  /** @type {WalkRouteDetail | null} */
  const detail = walkRouteDetail(from, to);
  return detail ? { coords: detail.coords, meters: detail.meters, minutes: detail.minutes } : null;
}

/**
 * List the straight street pieces of the walking network that come within some metres of a place (for the 3D view of
 * a venue's building, js/ui/storefront.js): each piece's two ends and its street name ('' for a path without one).
 * @param {number} lon Longitude of the place.
 * @param {number} lat Latitude of the place.
 * @param {number} metres How far around the place.
 * @returns {Array<{a: [number, number], b: [number, number], name: string}>} The pieces, each once; none before the
 *   network has loaded.
 */
export function streetsNear(lon, lat, metres) {
  if (!net || !Number.isFinite(lon) || !Number.isFinite(lat)) return [];
  /** @type {Net} */
  const graph = net;
  /** @type {{x: number, y: number}} */
  const p = local(lon, lat);
  /** @type {number} */
  const dLon = metres / graph.kx;
  /** @type {number} */
  const dLat = metres / METRES_PER_DEGREE;
  /** @type {Set<number>} */
  const seen = new Set();
  /** @type {Array<{a: [number, number], b: [number, number], name: string}>} */
  const found = [];
  for (/** @type {number} */ let col = Math.floor((lon - dLon) / CELL); col <= Math.floor((lon + dLon) / CELL); col += 1) {
    for (/** @type {number} */ let row = Math.floor((lat - dLat) / CELL); row <= Math.floor((lat + dLat) / CELL); row += 1) {
      for (const s of graph.grid.get(cellKey(col, row)) || []) {
        if (seen.has(s)) continue;
        seen.add(s);
        /** @type {number} */
        const a = graph.edgeA[s];
        /** @type {number} */
        const b = graph.edgeB[s];
        /** @type {number} */
        const dx = graph.x[b] - graph.x[a];
        /** @type {number} */
        const dy = graph.y[b] - graph.y[a];
        /** @type {number} */
        const span = dx * dx + dy * dy;
        /** @type {number} */
        const t = span > 0 ? Math.max(0, Math.min(1, ((p.x - graph.x[a]) * dx + (p.y - graph.y[a]) * dy) / span)) : 0;
        if (Math.hypot(p.x - graph.x[a] - dx * t, p.y - graph.y[a] - dy * t) > metres) continue;
        /** @type {number} */
        let nameId = -1;
        for (/** @type {number} */ let k = graph.first[a]; k < graph.first[a + 1]; k += 1) {
          if (graph.to[k] === b) {
            nameId = graph.street[k];
            break;
          }
        }
        found.push({ a: [graph.lon[a], graph.lat[a]], b: [graph.lon[b], graph.lat[b]], name: (nameId >= 0 && graph.names[nameId]) || '' });
      }
    }
  }
  return found;
}

/**
 * Tell whether the street network has loaded.
 * @returns {boolean} True once buildWalkNet() has built a graph.
 */
export function walkNetReady() {
  return Boolean(net);
}

/**
 * Load the street network once, with the app's own JSON loader: data/map/walk-net.json (Paris and the inner ring),
 * else data/map/roads.json (Paris only) when the first cannot be read or built.
 * @param {(path: string) => Promise<unknown>} load Reads a JSON file of the app, for example "data/map/walk-net.json";
 *   it may reject or give null for a file it cannot read.
 * @returns {Promise<boolean>} True when the network was built.
 */
export function loadWalkNet(load) {
  if (!loading) {
    loading = (async () => {
      for (const path of NET_FILES) {
        try {
          if (buildWalkNet(/** @type {RoadCollection | CompactNet | null} */ (await load(path)))) return true;
        } catch {
          /* try the next file */
        }
      }
      return false;
    })();
  }
  return loading;
}
