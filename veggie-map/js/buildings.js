/**
 * Building footprints with heights, for the 3D buildings of the map and the 3D storefront card.
 *
 * Two kinds of files hold them, both GeoJSON FeatureCollections of Polygon or MultiPolygon footprints with one
 * property h, the height in metres:
 * - data/map/greater-buildings-C-R.json: Paris and the inner ring (75, 92, 93, 94; IGN BD TOPO, Licence Ouverte
 *   2.0, "© IGN – BD TOPO"), the blocks within 50 m of every venue, in tiles listed with their boxes in
 *   data/map/greater-buildings.json, h in steps of 0.5 m (tools/build_greater_buildings.py);
 * - data/map/buildings.json: the older Paris file (City of Paris, "Volumes bâtis", ODbL), one round area around
 *   Oberkampf, h in whole metres; used here only where no tile is near the point.
 *
 * Nothing here touches the page: the files are read through a load function the caller gives (makeLoader wraps
 * fetch and keeps each file once), so the same code runs in the browser and under Node.
 */

/** The older Paris buildings file (City of Paris), the fallback where no tile is near. @type {string} */
export const PARIS_FILE = 'data/map/buildings.json';
/** The index of the BD TOPO tiles (Paris and the inner ring). @type {string} */
export const INDEX_FILE = 'data/map/greater-buildings.json';
/** The folder of both. @type {string} */
const MAP_DIR = 'data/map/';
/** A tile file name as tools/build_greater_buildings.py writes it (anything else in the index is ignored). @type {RegExp} */
const TILE_NAME = /^greater-buildings-\d+-\d+\.json$/;
/** Metres in a degree of latitude. @type {number} */
const METRES_PER_DEGREE = 111132;
/** Metres in a degree of longitude at the equator. @type {number} */
const METRES_PER_DEGREE_LON = 111320;
/** How far from a place a footprint may be and still count as its building, by default (metres). @type {number} */
export const DEFAULT_NEAR_METRES = 15;

/**
 * @typedef {{f: string, box: number[], n?: number}} TileRow
 * @typedef {{type: string, properties: {h: number}, geometry: {type: string, coordinates: any}}} Footprint
 * @typedef {(path: string) => Promise<any | null>} Loader
 * @typedef {{feature: Footprint, h: number, metres: number, inside: boolean}} Hit
 */

/**
 * Wrap fetch into a loader that parses JSON, answers null for a missing or broken file and asks for each path once.
 * @param {(path: string) => Promise<{ok: boolean, json: () => Promise<any>}>} fetcher fetch, or a stand-in.
 * @returns {Loader} The loader.
 */
export function makeLoader(fetcher) {
  /** @type {Map<string, Promise<any | null>>} */
  const kept = new Map();
  return (path) => {
    /** @type {Promise<any | null> | undefined} */
    const known = kept.get(path);
    if (known) return known;
    /** @type {Promise<any | null>} */
    const loading = Promise.resolve()
      .then(() => fetcher(path))
      .then((response) => (response && response.ok ? response.json() : null))
      .catch(() => null);
    kept.set(path, loading);
    return loading;
  };
}

/**
 * Read the tile rows of a parsed index file, keeping only well-formed ones.
 * @param {any} index The parsed data/map/greater-buildings.json.
 * @returns {TileRow[]} The rows with a valid file name and box.
 */
export function tileRows(index) {
  if (!index || !Array.isArray(index.tiles)) return [];
  return index.tiles.filter((row) => row && typeof row.f === 'string' && TILE_NAME.test(row.f)
    && Array.isArray(row.box) && row.box.length === 4 && row.box.every((value) => Number.isFinite(value)));
}

/**
 * List the tiles whose box meets a box (for the map: the view).
 * @param {TileRow[]} rows The tile rows.
 * @param {number} west West edge, degrees.
 * @param {number} south South edge, degrees.
 * @param {number} east East edge, degrees.
 * @param {number} north North edge, degrees.
 * @returns {TileRow[]} The tiles in that box, in index order.
 */
export function tilesInBox(rows, west, south, east, north) {
  return rows.filter((row) => row.box[0] <= east && row.box[2] >= west && row.box[1] <= north && row.box[3] >= south);
}

/**
 * List the tiles whose box lies within a distance of a point.
 * @param {TileRow[]} rows The tile rows.
 * @param {number} lon Longitude of the point.
 * @param {number} lat Latitude of the point.
 * @param {number} maxMetres The distance.
 * @returns {TileRow[]} The tiles near the point.
 */
export function tilesNear(rows, lon, lat, maxMetres) {
  /** @type {number} */
  const dLat = maxMetres / METRES_PER_DEGREE;
  /** @type {number} */
  const dLon = maxMetres / (METRES_PER_DEGREE_LON * Math.cos((lat * Math.PI) / 180));
  return tilesInBox(rows, lon - dLon, lat - dLat, lon + dLon, lat + dLat);
}

/**
 * Give the footprints of a parsed file, or none when it is not a FeatureCollection.
 * @param {any} content The parsed file.
 * @returns {Footprint[]} Its features with a polygonal geometry and a positive height.
 */
function footprintsOf(content) {
  if (!content || content.type !== 'FeatureCollection' || !Array.isArray(content.features)) return [];
  return content.features.filter((feature) => feature && feature.geometry
    && (feature.geometry.type === 'Polygon' || feature.geometry.type === 'MultiPolygon')
    && feature.properties && Number(feature.properties.h) > 0);
}

/**
 * Load the footprints around a point: the BD TOPO tiles whose box is near it, or the older Paris file when no tile
 * is near (the two are never joined, as they overlap in the 11th arrondissement). To draw a storefront with its
 * neighbours, pass the radius the neighbours need (the tiles hold every block within 50 m of a venue).
 * @param {number} lon Longitude of the place.
 * @param {number} lat Latitude of the place.
 * @param {Loader} load Reads a file of the app by its path (see makeLoader).
 * @param {number} [maxMetres] How far around the point to look (DEFAULT_NEAR_METRES).
 * @returns {Promise<{features: Footprint[], files: string[]}>} The footprints and the files they came from.
 */
export async function loadBuildingsNear(lon, lat, load, maxMetres = DEFAULT_NEAR_METRES) {
  /** @type {TileRow[]} */
  const near = tilesNear(tileRows(await load(INDEX_FILE)), lon, lat, maxMetres);
  /** @type {string[]} */
  const files = near.length ? near.map((row) => MAP_DIR + row.f) : [PARIS_FILE];
  /** @type {any[]} */
  const contents = await Promise.all(files.map((file) => load(file)));
  return { features: contents.flatMap(footprintsOf), files: files.filter((file, index) => contents[index] !== null) };
}

/**
 * Give the outer and hole rings of a footprint's polygons.
 * @param {Footprint} feature A footprint.
 * @returns {Array<Array<Array<number[]>>>} Its polygons, each a list of rings of [lon, lat].
 */
function polygonsOf(feature) {
  /** @type {any} */
  const geometry = feature.geometry;
  /** @type {any[]} */
  const polygons = geometry.type === 'MultiPolygon' ? geometry.coordinates : [geometry.coordinates];
  return Array.isArray(polygons) ? polygons.filter((polygon) => Array.isArray(polygon) && polygon.length) : [];
}

/**
 * Tell whether a point lies inside a polygon with holes (even-odd rule over its rings).
 * @param {number} x Longitude.
 * @param {number} y Latitude.
 * @param {Array<number[][]>} polygon Rings of [lon, lat].
 * @returns {boolean} True when inside.
 */
function inside(x, y, polygon) {
  /** @type {boolean} */
  let odd = false;
  for (const ring of polygon) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
      /** @type {number[]} */
      const a = ring[i];
      /** @type {number[]} */
      const b = ring[j];
      if ((a[1] > y) !== (b[1] > y) && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) odd = !odd;
    }
  }
  return odd;
}

/**
 * Give the distance in metres from a point to the nearest edge of some rings.
 * @param {number} lon Longitude of the point.
 * @param {number} lat Latitude of the point.
 * @param {Array<number[][]>} rings Rings of [lon, lat].
 * @returns {number} The distance (Infinity without edges).
 */
function edgeMetres(lon, lat, rings) {
  /** @type {number} */
  const kx = METRES_PER_DEGREE_LON * Math.cos((lat * Math.PI) / 180);
  /** @type {number} */
  let best = Infinity;
  for (const ring of rings) {
    for (let i = 1; i < ring.length; i += 1) {
      /** @type {number} */
      const ax = (ring[i - 1][0] - lon) * kx;
      /** @type {number} */
      const ay = (ring[i - 1][1] - lat) * METRES_PER_DEGREE;
      /** @type {number} */
      const dx = (ring[i][0] - lon) * kx - ax;
      /** @type {number} */
      const dy = (ring[i][1] - lat) * METRES_PER_DEGREE - ay;
      /** @type {number} */
      const length2 = dx * dx + dy * dy;
      /** @type {number} */
      const t = length2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / length2)) : 0;
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
  }
  return best;
}

/**
 * Give the area of a footprint in square metres (outer rings minus holes).
 * @param {Footprint} feature A footprint.
 * @returns {number} The area.
 */
export function footprintArea(feature) {
  /** @type {number} */
  let total = 0;
  for (const polygon of polygonsOf(feature)) {
    polygon.forEach((ring, index) => {
      /** @type {number} */
      const kx = METRES_PER_DEGREE_LON * Math.cos((ring[0][1] * Math.PI) / 180);
      /** @type {number} */
      let twice = 0;
      for (let i = 1; i < ring.length; i += 1) {
        twice += (ring[i - 1][0] - ring[0][0]) * kx * (ring[i][1] - ring[0][1]) * METRES_PER_DEGREE
          - (ring[i][0] - ring[0][0]) * kx * (ring[i - 1][1] - ring[0][1]) * METRES_PER_DEGREE;
      }
      total += (index === 0 ? 1 : -1) * Math.abs(twice / 2);
    });
  }
  return total;
}

/**
 * Find the building of a place: the footprint that holds the point (the smallest one when several do), else the
 * nearest footprint whose edge is at most maxMetres away.
 * @param {Footprint[]} features Footprints (from loadBuildingsNear).
 * @param {number} lon Longitude of the place.
 * @param {number} lat Latitude of the place.
 * @param {number} [maxMetres] Farthest edge allowed when no footprint holds the point (DEFAULT_NEAR_METRES).
 * @returns {Hit | null} The footprint, its height, the distance to its edge (0 when inside) and whether the point is
 *   inside it; null when none is near enough.
 */
export function buildingAt(features, lon, lat, maxMetres = DEFAULT_NEAR_METRES) {
  /** @type {Hit | null} */
  let holder = null;
  /** @type {number} */
  let holderArea = Infinity;
  /** @type {Hit | null} */
  let nearest = null;
  /** @type {number} */
  const dLat = maxMetres / METRES_PER_DEGREE;
  /** @type {number} */
  const dLon = maxMetres / (METRES_PER_DEGREE_LON * Math.cos((lat * Math.PI) / 180));
  for (const feature of features) {
    /** @type {Array<Array<number[][]>>} */
    const polygons = polygonsOf(feature);
    /** @type {boolean} */
    let reach = false;
    for (const polygon of polygons) {
      /** @type {number[][]} */
      const outer = polygon[0];
      /** @type {number[]} */
      const xs = outer.map((point) => point[0]);
      /** @type {number[]} */
      const ys = outer.map((point) => point[1]);
      if (lon >= Math.min(...xs) - dLon && lon <= Math.max(...xs) + dLon && lat >= Math.min(...ys) - dLat && lat <= Math.max(...ys) + dLat) reach = true;
    }
    if (!reach) continue;
    /** @type {number} */
    const h = Number(feature.properties.h);
    if (polygons.some((polygon) => inside(lon, lat, polygon))) {
      /** @type {number} */
      const area = footprintArea(feature);
      if (area < holderArea) {
        holderArea = area;
        holder = { feature, h, metres: 0, inside: true };
      }
      continue;
    }
    /** @type {number} */
    const metres = edgeMetres(lon, lat, polygons.flat());
    if (metres <= maxMetres && (!nearest || metres < nearest.metres)) nearest = { feature, h, metres, inside: false };
  }
  return holder || nearest;
}

/**
 * Turn a footprint into local metres around its own middle, for drawing it alone (the storefront card).
 * @param {Footprint} feature A footprint.
 * @returns {{h: number, centre: number[], polygons: Array<Array<number[][]>>}} The height, the [lon, lat] of the
 *   middle of its box, and its polygons with every corner as [east, north] metres from that middle.
 */
export function footprintMetres(feature) {
  /** @type {Array<Array<number[][]>>} */
  const polygons = polygonsOf(feature);
  /** @type {number[]} */
  const lons = polygons.flatMap((polygon) => polygon[0].map((point) => point[0]));
  /** @type {number[]} */
  const lats = polygons.flatMap((polygon) => polygon[0].map((point) => point[1]));
  /** @type {number[]} */
  const centre = [(Math.min(...lons) + Math.max(...lons)) / 2, (Math.min(...lats) + Math.max(...lats)) / 2];
  /** @type {number} */
  const kx = METRES_PER_DEGREE_LON * Math.cos((centre[1] * Math.PI) / 180);
  return {
    h: Number(feature.properties.h),
    centre,
    polygons: polygons.map((polygon) => polygon.map((ring) => ring.map((point) => [
      Math.round((point[0] - centre[0]) * kx * 100) / 100,
      Math.round((point[1] - centre[1]) * METRES_PER_DEGREE * 100) / 100,
    ]))),
  };
}
