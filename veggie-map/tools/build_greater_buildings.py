#!/usr/bin/env python3
"""Build building footprints with heights for Paris and the inner ring (75, 92, 93, 94), in tiles.

Paris also has the older building blocks of data/map/buildings.json (City of Paris, one round area around
Oberkampf, tools/build_buildings.py), which this script leaves alone. This one covers the four departements
from the IGN BD TOPO (layer BDTOPO_V3:batiment, read through the Géoplateforme WFS at data.geopf.fr,
Licence Ouverte Etalab 2.0) and writes, in data/map:

    greater-buildings.json        the index of the tiles: {"tiles": [{f, box, n, bytes}], "zoom", ...}
    greater-buildings-C-R.json    the footprints of one tile, same feature schema as buildings.json:
                                  Polygon or MultiPolygon, one property "h", the height in metres
                                  (BD TOPO HAUTEUR, rounded to 0.5 m)
    SOURCES.md                    its own marked section (the rest is left untouched)

Only the buildings within --radius metres of a venue (data/osm-venues.json, departements 75, 92, 93 and
94) are kept: the whole area would be several hundred MB of GeoJSON, far beyond what the static site may
hold (256 files, 64 MiB in all). The footprints are clipped exactly to the union outline of the four
departements (greater-outline.json); they are simplified (Douglas-Peucker, 0.7 m, the points where a
footprint meets the outline kept), footprints smaller than 20 m² are dropped, and the output is WGS84
lon/lat rounded to 5 decimals, exterior rings counter-clockwise, one feature per line, sorted, so the same
downloads give the same bytes.

Tiles form a k-d tree: a region whose file would pass --tile-bytes is cut in two along its longer side,
where the part below holds half of the tiles it needs, so the tiles are few and nearly full. Cuts lie on a grid of TILE_UNIT_DEG and
a tile is named by the column and row of its region's south-west corner on that grid, so names are unique.

Usage (isolated mode, because the WFS answers are untrusted input):

    python3 -I tools/build_greater_buildings.py --raw-dir /a/folder/outside/the/repo
    python3 -I tools/build_greater_buildings.py --raw-dir ... --refresh        # ask the WFS again
    python3 -I tools/build_greater_buildings.py --raw-dir ... --write-sources  # also SOURCES.md

The WFS pages are kept in --raw-dir and reused on the next run unless --refresh is given. Standard library
only; requests are paged (5000 features a page), one at a time with a pause between them, and send a
generic User-Agent and nothing else about the person running it.
"""

import argparse
import collections
import datetime
import gzip
import hashlib
import http.client
import json
import math
import pathlib
import re
import statistics
import sys
import textwrap
import time
import urllib.error
import urllib.parse
import urllib.request

type JsonValue = None | bool | int | float | str | list[JsonValue] | dict[str, JsonValue]
type JsonObject = dict[str, JsonValue]
type Point = tuple[float, float]
type Ring = list[Point]
type Polygon = list[Ring]
type Box = tuple[float, float, float, float]

ROOT: pathlib.Path = pathlib.Path(__file__).resolve().parent.parent
MAP_DIR: pathlib.Path = ROOT / "data" / "map"
VENUES_PATH: pathlib.Path = ROOT / "data" / "osm-venues.json"
GREATER_OUTLINE_PATH: pathlib.Path = MAP_DIR / "greater-outline.json"
SOURCES_PATH: pathlib.Path = MAP_DIR / "SOURCES.md"
INDEX_NAME: str = "greater-buildings.json"
TILE_PREFIX: str = "greater-buildings-"

WFS_URL: str = "https://data.geopf.fr/wfs/ows"
LAYER: str = "BDTOPO_V3:batiment"
FIELDS: tuple[str, ...] = ("cleabs", "hauteur", "nombre_d_etages", "etat_de_l_objet", "construction_legere", "geometrie")
PAGE_SIZE: int = 5000
USER_AGENT: str = "map-data-builder/1.0"
HTTP_TIMEOUT_S: float = 300.0
RETRY_WAITS_S: tuple[int, ...] = (10, 30, 60, 120, 300)
PAUSE_BETWEEN_REQUESTS_S: float = 2.0
# The download is asked cell by cell (lon, lat degrees, about 2.9 x 3.0 km), only for cells that reach the inner
# four departements and lie near a venue; a footprint that crosses a cell border comes in both answers and is kept once.
REQUEST_CELL_DEG: tuple[float, float] = (0.04, 0.027)
REQUEST_ORIGIN: tuple[float, float] = (2.14, 48.68)
CELL_SAMPLES: int = 9

COORD_DECIMALS: int = 5
EARTH_M_PER_DEG_LAT: float = 111_132.0
EARTH_M_PER_DEG_LON_EQUATOR: float = 111_320.0
BAND_DEG: float = 0.002

DEFAULT_RADIUS_M: float = 50.0
SIMPLIFY_TOLERANCE_M: float = 0.7
MIN_AREA_M2: float = 20.0
MIN_HOLE_M2: float = 20.0
HEIGHT_STEP_M: float = 0.5
STOREY_M: float = 3.0
ROOF_M: float = 3.0
FALLBACK_HEIGHT_M: float = 6.0
MIN_HEIGHT_M: float = 2.0
LIVE_STATES: frozenset[str] = frozenset({"En service"})

# Tiles: a k-d tree whose cuts lie on a grid of TILE_UNIT_DEG (about 37 x 56 m) from TILE_ORIGIN; a tile is named by
# the column and row of its region's south-west corner on that grid, so names are unique.
TILE_ORIGIN: tuple[float, float] = (2.14, 48.68)
TILE_UNIT_DEG: tuple[float, float] = (0.0005, 0.0005)
DEFAULT_TILE_BYTES: int = 400_000
# The cuts aim at tiles this full (a cut lies on the grid, so a tile can come out a little larger than aimed at).
FILL_SHARE: float = 0.95
LOAD_ZOOM: float = 14.5
# The lookup helper (js/buildings.js) reads the index and needs its shape: keep this version in step with it.
INDEX_VERSION: int = 1

SOURCES_BEGIN: str = "<!-- BD TOPO section: written by tools/build_greater_buildings.py --write-sources -->"
SOURCES_END: str = "<!-- end of the BD TOPO section -->"
LICENCE_URL: str = "https://www.etalab.gouv.fr/licence-ouverte-open-licence/"
PRODUCT_URL: str = "https://geoservices.ign.fr/bdtopo"
SOURCES_WIDTH: int = 115


class BandIndex:
    """The edges of a set of rings, bucketed by latitude bands, for fast point and segment tests."""

    def __init__(self, rings: list[Ring]) -> None:
        """Index the edges of the rings.

        Args:
            rings: Closed rings in lon/lat (first point repeated at the end); holes by the even-odd rule.

        Returns:
            None.
        """
        self.rings: list[Ring] = rings
        self.bands: dict[int, list[tuple[int, int]]] = collections.defaultdict(list)
        self.west: float = min(p[0] for ring in rings for p in ring)
        self.east: float = max(p[0] for ring in rings for p in ring)
        self.south: float = min(p[1] for ring in rings for p in ring)
        self.north: float = max(p[1] for ring in rings for p in ring)
        for r, ring in enumerate(rings):
            for i in range(len(ring) - 1):
                y1: float = ring[i][1]
                y2: float = ring[i + 1][1]
                for band in range(math.floor(min(y1, y2) / BAND_DEG), math.floor(max(y1, y2) / BAND_DEG) + 1):
                    self.bands[band].append((r, i))

    def edge(self, ring: int, i: int) -> tuple[Point, Point]:
        """Give one edge of the indexed rings.

        Args:
            ring: Index of the ring.
            i: Index of the edge's first point in the ring.

        Returns:
            The two ends of the edge.
        """
        return (self.rings[ring][i], self.rings[ring][i + 1])

    def contains(self, point: Point) -> bool:
        """Tell whether a point lies inside the rings (even-odd rule).

        Args:
            point: (lon, lat).

        Returns:
            True when inside.
        """
        lon: float = point[0]
        lat: float = point[1]
        if lon < self.west or lon > self.east or lat < self.south or lat > self.north:
            return False
        inside: bool = False
        for r, i in self.bands.get(math.floor(lat / BAND_DEG), []):
            a: Point
            b: Point
            a, b = self.edge(r, i)
            if (a[1] > lat) != (b[1] > lat) and lon < (b[0] - a[0]) * (lat - a[1]) / (b[1] - a[1]) + a[0]:
                inside = not inside
        return inside

    def edges_in_box(self, box: Box) -> list[tuple[int, int]]:
        """List the edges whose box meets a box.

        Args:
            box: (west, south, east, north).

        Returns:
            (ring, edge) pairs, sorted, without repeats.
        """
        found: set[tuple[int, int]] = set()
        for band in range(math.floor(box[1] / BAND_DEG), math.floor(box[3] / BAND_DEG) + 1):
            for r, i in self.bands.get(band, []):
                a: Point
                b: Point
                a, b = self.edge(r, i)
                if max(a[0], b[0]) < box[0] or min(a[0], b[0]) > box[2]:
                    continue
                if max(a[1], b[1]) < box[1] or min(a[1], b[1]) > box[3]:
                    continue
                found.add((r, i))
        return sorted(found)


def log(message: str) -> None:
    """Print a progress line on standard error.

    Args:
        message: The text.

    Returns:
        None.
    """
    print(message, file=sys.stderr, flush=True)


# --------------------------------------------------------------------------
# Download
# --------------------------------------------------------------------------


def page_url(box: Box, start: int) -> str:
    """Build the WFS GetFeature URL of one page of the buildings in a box.

    Args:
        box: (west, south, east, north) in degrees.
        start: Index of the first feature of the page (the features are sorted by cleabs).

    Returns:
        The URL.
    """
    query: dict[str, str] = {
        "SERVICE": "WFS",
        "VERSION": "2.0.0",
        "REQUEST": "GetFeature",
        "TYPENAMES": LAYER,
        "OUTPUTFORMAT": "application/json",
        "SRSNAME": "EPSG:4326",
        "PROPERTYNAME": ",".join(FIELDS),
        "SORTBY": "cleabs",
        "COUNT": str(PAGE_SIZE),
        "STARTINDEX": str(start),
        # WFS 2.0 with this CRS name takes latitude first.
        "BBOX": f"{box[1]:.4f},{box[0]:.4f},{box[3]:.4f},{box[2]:.4f},urn:ogc:def:crs:EPSG::4326",
    }
    return WFS_URL + "?" + urllib.parse.urlencode(query)


def fetch(url: str) -> bytes:
    """Fetch one URL, waiting and retrying when the server is busy.

    Args:
        url: The URL.

    Returns:
        The body of the answer. Exits when every attempt failed.
    """
    last: str = ""
    for attempt, wait in enumerate(RETRY_WAITS_S):
        request: urllib.request.Request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        try:
            response: http.client.HTTPResponse = urllib.request.urlopen(request, timeout=HTTP_TIMEOUT_S)
            try:
                body: bytes = response.read()
            finally:
                response.close()
            if not body.lstrip().startswith(b"{"):
                raise RuntimeError("non-JSON answer: " + body[:300].decode("utf-8", "replace"))
            return body
        except urllib.error.HTTPError as error:
            last = f"{error} {error.read()[:300].decode('utf-8', 'replace')}"
        except (urllib.error.URLError, TimeoutError, RuntimeError, http.client.HTTPException, OSError) as error:
            last = str(error)
        log(f"  attempt {attempt + 1} failed ({last[:200]}); waiting {wait} s")
        time.sleep(wait)
    raise SystemExit(f"the WFS did not answer: {last}")


def cached_pages(name: str, box: Box, raw_dir: pathlib.Path, refresh: bool) -> list[JsonObject]:
    """Give every page of the buildings in a box, from the raw folder or from the WFS.

    Args:
        name: File stem of the cached pages (the page number is added).
        box: (west, south, east, north) in degrees.
        raw_dir: Folder for raw answers.
        refresh: Ask the WFS even when a cached page exists.

    Returns:
        The decoded pages, in order; each holds "url" and "fetched" besides the WFS answer.
    """
    pages: list[JsonObject] = []
    start: int = 0
    while True:
        url: str = page_url(box, start)
        path: pathlib.Path = raw_dir / f"{name}-p{start // PAGE_SIZE}.json"
        page: JsonObject | None = None
        if path.exists() and not refresh:
            cached: JsonValue = json.loads(path.read_text("utf-8"))
            if isinstance(cached, dict) and cached.get("url") == url:
                page = cached
        if page is None:
            body: bytes = fetch(url)
            answer: JsonValue = json.loads(body.decode("utf-8"))
            if not isinstance(answer, dict) or not isinstance(answer.get("features"), list):
                raise SystemExit(f"{name}: the WFS answer is not a FeatureCollection")
            answer["url"] = url
            answer["fetched"] = datetime.datetime.now(datetime.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
            path.write_text(json.dumps(answer, ensure_ascii=False, separators=(",", ":")), "utf-8")
            log(f"{path.name}: {len(answer['features'])} features, {path.stat().st_size} bytes")
            time.sleep(PAUSE_BETWEEN_REQUESTS_S)
            page = answer
        pages.append(page)
        features: JsonValue = page.get("features")
        if not isinstance(features, list) or len(features) < PAGE_SIZE:
            return pages
        start += PAGE_SIZE


# --------------------------------------------------------------------------
# Geometry
# --------------------------------------------------------------------------


def metres_per_degree(lat: float) -> tuple[float, float]:
    """Give the length of a degree of longitude and of latitude at a latitude.

    Args:
        lat: The latitude in degrees.

    Returns:
        (metres per degree of longitude, metres per degree of latitude).
    """
    return (EARTH_M_PER_DEG_LON_EQUATOR * math.cos(math.radians(lat)), EARTH_M_PER_DEG_LAT)


def ring_area_m2(ring: Ring) -> float:
    """Compute the signed area of a closed ring in square metres (positive when counter-clockwise).

    Args:
        ring: A closed ring in lon/lat.

    Returns:
        The signed area, with the scale of the ring's own latitude.
    """
    if len(ring) < 4:
        return 0.0
    kx: float
    ky: float
    kx, ky = metres_per_degree(ring[0][1])
    x0: float = ring[0][0]
    y0: float = ring[0][1]
    total: float = 0.0
    for i in range(len(ring) - 1):
        ax: float = (ring[i][0] - x0) * kx
        ay: float = (ring[i][1] - y0) * ky
        bx: float = (ring[i + 1][0] - x0) * kx
        by: float = (ring[i + 1][1] - y0) * ky
        total += ax * by - bx * ay
    return total / 2.0


def polygon_area_m2(polygon: Polygon) -> float:
    """Compute the area of a polygon with holes.

    Args:
        polygon: Exterior ring then holes.

    Returns:
        The area in square metres.
    """
    return abs(ring_area_m2(polygon[0])) - sum(abs(ring_area_m2(hole)) for hole in polygon[1:])


def oriented(ring: Ring, counter_clockwise: bool) -> Ring:
    """Return the ring turning the asked way.

    Args:
        ring: A closed ring.
        counter_clockwise: True for exterior rings, False for holes.

    Returns:
        The ring, reversed when needed.
    """
    return ring if (ring_area_m2(ring) > 0) == counter_clockwise else list(reversed(ring))


def in_ring(point: Point, ring: Ring) -> bool:
    """Test whether a point lies inside a closed ring (even-odd rule).

    Args:
        point: (lon, lat).
        ring: A closed ring.

    Returns:
        True when inside.
    """
    lon: float = point[0]
    lat: float = point[1]
    inside: bool = False
    for i in range(len(ring) - 1):
        a: Point = ring[i]
        b: Point = ring[i + 1]
        if (a[1] > lat) != (b[1] > lat) and lon < (b[0] - a[0]) * (lat - a[1]) / (b[1] - a[1]) + a[0]:
            inside = not inside
    return inside


def in_rings(point: Point, rings: list[Ring]) -> bool:
    """Test whether a point lies inside a set of rings (even-odd rule over all of them).

    Args:
        point: (lon, lat).
        rings: Closed rings (an exterior and its holes, or several).

    Returns:
        True when inside.
    """
    inside: bool = False
    for ring in rings:
        if in_ring(point, ring):
            inside = not inside
    return inside


def rings_box(rings: list[Ring]) -> Box:
    """Give the box of some rings.

    Args:
        rings: Rings in lon/lat.

    Returns:
        (west, south, east, north).
    """
    return (
        min(p[0] for ring in rings for p in ring),
        min(p[1] for ring in rings for p in ring),
        max(p[0] for ring in rings for p in ring),
        max(p[1] for ring in rings for p in ring),
    )


def segment_crossing(p: Point, q: Point, a: Point, b: Point) -> tuple[float, float] | None:
    """Find where two segments cross.

    Args:
        p: Start of the first segment.
        q: End of the first segment.
        a: Start of the second segment.
        b: End of the second segment.

    Returns:
        (t, u), the positions of the crossing along each segment (0 at the start, 1 at the end), or None when
        they do not cross or are parallel.
    """
    dx: float = q[0] - p[0]
    dy: float = q[1] - p[1]
    ex: float = b[0] - a[0]
    ey: float = b[1] - a[1]
    denominator: float = dx * ey - dy * ex
    if denominator == 0.0:
        return None
    t: float = ((a[0] - p[0]) * ey - (a[1] - p[1]) * ex) / denominator
    u: float = ((a[0] - p[0]) * dy - (a[1] - p[1]) * dx) / denominator
    if 0.0 <= t <= 1.0 and 0.0 <= u <= 1.0:
        return (t, u)
    return None


class ClipFailed(Exception):
    """A footprint touches an outline in a way the clipping does not handle (a vertex on the line, an overlap)."""


def clip_rings(rings: list[Ring], outline: BandIndex, keep_inside: bool) -> tuple[list[Ring], list[Point]]:
    """Cut a polygon by an outline and keep its part inside or outside it.

    The boundary of the result is made of the pieces of the polygon's boundary on the kept side and the pieces of
    the outline inside the polygon (reversed when the outside is kept), joined end to end at the crossing points.

    Args:
        rings: The polygon: exterior counter-clockwise, then holes clockwise, closed.
        outline: The outline's rings (counter-clockwise exteriors).
        keep_inside: True to keep the part inside the outline, False the part outside.

    Returns:
        (rings of the result, closed, exteriors counter-clockwise and holes clockwise; the crossing points). Raises
        ClipFailed when a crossing is degenerate.
    """
    box: Box = rings_box(rings)
    candidates: list[tuple[int, int]] = outline.edges_in_box(box)
    # every crossing: (polygon ring, polygon edge, t, outline ring, outline edge, u, point)
    crossings: list[tuple[int, int, float, int, int, float, Point]] = []
    for pr, ring in enumerate(rings):
        for pi in range(len(ring) - 1):
            p: Point = ring[pi]
            q: Point = ring[pi + 1]
            if max(p[0], q[0]) < box[0] or min(p[0], q[0]) > box[2]:
                continue
            for orr, oi in candidates:
                a: Point
                b: Point
                a, b = outline.edge(orr, oi)
                found: tuple[float, float] | None = segment_crossing(p, q, a, b)
                if found is None:
                    continue
                t: float
                u: float
                t, u = found
                if t in (0.0, 1.0) or u in (0.0, 1.0):
                    raise ClipFailed("a vertex lies on the other line")
                crossings.append((pr, pi, t, orr, oi, u, (p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1]))))
    if not crossings:
        probe: Point = rings[0][0]
        return ((rings if outline.contains(probe) == keep_inside else []), [])
    chains: list[list[Point]] = []
    # pieces of the polygon's boundary
    by_ring: dict[int, list[tuple[int, float, Point]]] = collections.defaultdict(list)
    for pr, pi, t, _orr, _oi, _u, point in crossings:
        by_ring[pr].append((pi, t, point))
    for pr, ring in enumerate(rings):
        cuts: list[tuple[int, float, Point]] = sorted(by_ring.get(pr, []), key=lambda cut: (cut[0], cut[1]))
        if not cuts:
            if outline.contains(ring[0]) == keep_inside:
                chains.append(list(ring))
            continue
        for k, cut in enumerate(cuts):
            following: tuple[int, float, Point] = cuts[(k + 1) % len(cuts)]
            chain: list[Point] = [cut[2]]
            i: int = cut[0]
            if not (following[0] == i and following[1] > cut[1] and k + 1 < len(cuts)):
                i = (i + 1) % (len(ring) - 1)
                chain.append(ring[i])
                while i != following[0]:
                    i = (i + 1) % (len(ring) - 1)
                    chain.append(ring[i])
            chain.append(following[2])
            middle: Point = ((chain[0][0] + chain[1][0]) / 2.0, (chain[0][1] + chain[1][1]) / 2.0)
            if outline.contains(middle) == keep_inside:
                chains.append(chain)
    # pieces of the outline inside the polygon
    by_outline: dict[int, list[tuple[int, float, Point]]] = collections.defaultdict(list)
    for _pr, _pi, _t, orr, oi, u, point in crossings:
        by_outline[orr].append((oi, u, point))
    for orr, cuts_list in by_outline.items():
        ring = outline.rings[orr]
        cuts = sorted(cuts_list, key=lambda cut: (cut[0], cut[1]))
        for k, cut in enumerate(cuts):
            following = cuts[(k + 1) % len(cuts)]
            first: Point = following[2] if following[0] == cut[0] and following[1] > cut[1] and k + 1 < len(cuts) else ring[cut[0] + 1]
            middle = ((cut[2][0] + first[0]) / 2.0, (cut[2][1] + first[1]) / 2.0)
            if not in_rings(middle, rings):
                continue
            chain = [cut[2]]
            i = cut[0]
            if not (following[0] == i and following[1] > cut[1] and k + 1 < len(cuts)):
                i = (i + 1) % (len(ring) - 1)
                chain.append(ring[i])
                while i != following[0]:
                    i = (i + 1) % (len(ring) - 1)
                    chain.append(ring[i])
                    if len(chain) > 10_000:
                        raise ClipFailed("an outline piece does not end")
            chain.append(following[2])
            chains.append(chain if keep_inside else list(reversed(chain)))
    return (link_chains(chains), [crossing[6] for crossing in crossings])


def link_chains(chains: list[list[Point]]) -> list[Ring]:
    """Join open chains end to end into closed rings; chains that are closed already are rings.

    Args:
        chains: Polylines; each open one must start where exactly one other ends.

    Returns:
        The closed rings with an area. Raises ClipFailed when the chains do not close.
    """
    rings: list[Ring] = []
    starts: dict[Point, list[Point]] = {}
    for chain in chains:
        if chain[0] == chain[-1] and len(chain) > 3:
            rings.append(chain)
            continue
        if chain[0] in starts:
            raise ClipFailed("two pieces start at one point")
        starts[chain[0]] = chain
    while starts:
        first_key: Point = min(starts)
        ring: list[Point] = list(starts.pop(first_key))
        while ring[-1] != first_key:
            following: list[Point] | None = starts.pop(ring[-1], None)
            if following is None:
                raise ClipFailed("a piece leads nowhere")
            ring.extend(following[1:])
        cleaned: list[Point] = [ring[0]]
        for point in ring[1:]:
            if point != cleaned[-1]:
                cleaned.append(point)
        if len(cleaned) >= 4 and abs(ring_area_m2(cleaned)) > 0.01:
            rings.append(cleaned)
    return rings


def polygons_from_rings(rings: list[Ring]) -> list[Polygon]:
    """Group rings into polygons: counter-clockwise rings are exteriors, clockwise ones holes of the exterior holding them.

    Args:
        rings: Closed rings, oriented as above.

    Returns:
        Polygons, largest first; a hole held by no exterior is dropped.
    """
    outers: list[Ring] = [ring for ring in rings if ring_area_m2(ring) > 0]
    holes: list[Ring] = [ring for ring in rings if ring_area_m2(ring) < 0]
    polygons: list[Polygon] = [[ring] for ring in sorted(outers, key=lambda ring: -ring_area_m2(ring))]
    for hole in holes:
        for polygon in reversed(polygons):
            if in_ring(hole[0], polygon[0]) or in_ring(((hole[0][0] + hole[1][0]) / 2.0, (hole[0][1] + hole[1][1]) / 2.0), polygon[0]):
                polygon.append(hole)
                break
    return polygons


def douglas_peucker(points: list[Point], tolerance_m: float, kx: float, ky: float) -> list[Point]:
    """Simplify a polyline, keeping its two ends.

    Args:
        points: The polyline in lon/lat.
        tolerance_m: Largest distance in metres a removed vertex may lie from the result.
        kx: Metres per degree of longitude.
        ky: Metres per degree of latitude.

    Returns:
        The kept vertices, in order.
    """
    if len(points) < 3:
        return list(points)
    xy: list[tuple[float, float]] = [(p[0] * kx, p[1] * ky) for p in points]
    keep: list[bool] = [False] * len(points)
    keep[0] = True
    keep[-1] = True
    stack: list[tuple[int, int]] = [(0, len(points) - 1)]
    while stack:
        first: int
        last: int
        first, last = stack.pop()
        ax: float = xy[first][0]
        ay: float = xy[first][1]
        dx: float = xy[last][0] - ax
        dy: float = xy[last][1] - ay
        length2: float = dx * dx + dy * dy
        worst: float = -1.0
        worst_at: int = -1
        for i in range(first + 1, last):
            px: float = xy[i][0] - ax
            py: float = xy[i][1] - ay
            t: float = 0.0 if length2 == 0.0 else max(0.0, min(1.0, (px * dx + py * dy) / length2))
            distance: float = math.hypot(px - t * dx, py - t * dy)
            if distance > worst:
                worst = distance
                worst_at = i
        if worst > tolerance_m:
            keep[worst_at] = True
            stack.append((first, worst_at))
            stack.append((worst_at, last))
    return [p for p, kept in zip(points, keep) if kept]


def simplify_ring(ring: Ring, protected: set[Point], tolerance_m: float) -> Ring:
    """Simplify a closed ring, keeping the protected vertices (where it meets an outline).

    Args:
        ring: A closed ring in lon/lat.
        protected: Vertices that must stay.
        tolerance_m: Douglas-Peucker tolerance in metres.

    Returns:
        The simplified closed ring (it can have fewer than 4 points when it collapses).
    """
    if len(ring) < 5:
        return list(ring)
    kx: float
    ky: float
    kx, ky = metres_per_degree(ring[0][1])
    body: list[Point] = ring[:-1]
    # cut the ring at its first vertex and at the vertex farthest from it, plus every protected vertex
    far: int = max(range(len(body)), key=lambda i: (body[i][0] - body[0][0]) ** 2 * kx * kx + (body[i][1] - body[0][1]) ** 2 * ky * ky)
    cuts: list[int] = sorted({0, far} | {i for i, p in enumerate(body) if p in protected})
    closed: list[Point] = body + [body[0]]
    result: list[Point] = [closed[0]]
    for start, end in zip(cuts, cuts[1:] + [len(body)]):
        result.extend(douglas_peucker(closed[start:end + 1], tolerance_m, kx, ky)[1:])
    return result


def rounded_ring(ring: Ring) -> Ring:
    """Round a closed ring to the output precision and drop the repeated vertices this creates.

    Args:
        ring: A closed ring.

    Returns:
        The rounded closed ring (fewer than 4 points when it collapses).
    """
    result: list[Point] = []
    for point in ring:
        rounded: Point = (round(point[0], COORD_DECIMALS), round(point[1], COORD_DECIMALS))
        if not result or result[-1] != rounded:
            result.append(rounded)
    # drop spikes: a vertex whose neighbours are the same point
    changed: bool = True
    while changed and len(result) >= 4:
        changed = False
        for i in range(1, len(result) - 1):
            if result[i - 1] == result[i + 1]:
                del result[i:i + 2]
                changed = True
                break
    return result


def height_of(properties: JsonObject) -> tuple[float, str]:
    """Give a building's height in metres, rounded to HEIGHT_STEP_M.

    Args:
        properties: The WFS feature's properties.

    Returns:
        (height, where it came from: "hauteur", "etages" or "fallback").
    """
    value: JsonValue = properties.get("hauteur")
    if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
        return (max(MIN_HEIGHT_M, round(float(value) / HEIGHT_STEP_M) * HEIGHT_STEP_M), "hauteur")
    storeys: JsonValue = properties.get("nombre_d_etages")
    if isinstance(storeys, int) and not isinstance(storeys, bool) and storeys > 0:
        return (storeys * STOREY_M + ROOF_M, "etages")
    return (FALLBACK_HEIGHT_M, "fallback")


def wfs_polygons(geometry: JsonValue) -> list[Polygon]:
    """Read the polygons of a WFS geometry, dropping the z values.

    Args:
        geometry: A GeoJSON Polygon or MultiPolygon (untrusted).

    Returns:
        Polygons of closed rings; empty when the geometry is not usable.
    """
    if not isinstance(geometry, dict):
        return []
    kind: JsonValue = geometry.get("type")
    coordinates: JsonValue = geometry.get("coordinates")
    if not isinstance(coordinates, list):
        return []
    parts: list[JsonValue] = coordinates if kind == "MultiPolygon" else [coordinates] if kind == "Polygon" else []
    polygons: list[Polygon] = []
    for part in parts:
        if not isinstance(part, list):
            continue
        polygon: Polygon = []
        for ring_value in part:
            if not isinstance(ring_value, list):
                continue
            ring: Ring = []
            for corner in ring_value:
                if isinstance(corner, list) and len(corner) >= 2 and all(isinstance(c, (int, float)) and not isinstance(c, bool) for c in corner[:2]):
                    point: Point = (float(corner[0]), float(corner[1]))
                    if math.isfinite(point[0]) and math.isfinite(point[1]) and (not ring or ring[-1] != point):
                        ring.append(point)
            if len(ring) >= 3 and ring[0] != ring[-1]:
                ring.append(ring[0])
            if len(ring) >= 4:
                polygon.append(ring)
        if polygon:
            polygons.append(polygon)
    return polygons


# --------------------------------------------------------------------------
# Inputs of the repository
# --------------------------------------------------------------------------


def load_outline(path: pathlib.Path) -> BandIndex:
    """Read an outline file of data/map and index its rings, exteriors counter-clockwise.

    Args:
        path: A FeatureCollection of Polygon or MultiPolygon features.

    Returns:
        The index of its rings.
    """
    collection: JsonValue = json.loads(path.read_text("utf-8"))
    rings: list[Ring] = []
    features: JsonValue = collection.get("features") if isinstance(collection, dict) else None
    for feature in features if isinstance(features, list) else []:
        for polygon in wfs_polygons(feature.get("geometry") if isinstance(feature, dict) else None):
            rings.append(oriented(polygon[0], True))
            rings.extend(oriented(hole, False) for hole in polygon[1:])
    if not rings:
        raise SystemExit(f"{path}: no outline")
    return BandIndex(rings)


def load_venues() -> list[tuple[Point, str]]:
    """Read the places (Paris and the inner ring) from the venue file.

    Args:
        None.

    Returns:
        Their (lon, lat) and departement, in file order.
    """
    data: JsonValue = json.loads(VENUES_PATH.read_text("utf-8"))
    venues: JsonValue = data.get("venues") if isinstance(data, dict) else None
    points: list[tuple[Point, str]] = []
    for venue in venues if isinstance(venues, list) else []:
        if not isinstance(venue, dict) or str(venue.get("dep")) not in ("75", "92", "93", "94"):
            continue
        lon: JsonValue = venue.get("lon")
        lat: JsonValue = venue.get("lat")
        if isinstance(lon, (int, float)) and isinstance(lat, (int, float)):
            points.append(((float(lon), float(lat)), str(venue.get("dep"))))
    return points


class PointGrid:
    """Points bucketed in cells of about 1 km, to find the points near a box quickly."""

    CELL_DEG: float = 0.01

    def __init__(self, points: list[Point]) -> None:
        """Bucket the points.

        Args:
            points: (lon, lat) points.

        Returns:
            None.
        """
        self.cells: dict[tuple[int, int], list[Point]] = collections.defaultdict(list)
        for point in points:
            self.cells[(math.floor(point[0] / self.CELL_DEG), math.floor(point[1] / self.CELL_DEG))].append(point)

    def near_box(self, box: Box, radius_m: float) -> bool:
        """Tell whether a point lies within a distance of a box.

        Args:
            box: (west, south, east, north).
            radius_m: The distance in metres.

        Returns:
            True when some point is at most radius_m from the box (0 inside it).
        """
        kx: float
        ky: float
        kx, ky = metres_per_degree((box[1] + box[3]) / 2.0)
        dlon: float = radius_m / kx
        dlat: float = radius_m / ky
        for cx in range(math.floor((box[0] - dlon) / self.CELL_DEG), math.floor((box[2] + dlon) / self.CELL_DEG) + 1):
            for cy in range(math.floor((box[1] - dlat) / self.CELL_DEG), math.floor((box[3] + dlat) / self.CELL_DEG) + 1):
                for point in self.cells.get((cx, cy), []):
                    gx: float = max(box[0] - point[0], 0.0, point[0] - box[2]) * kx
                    gy: float = max(box[1] - point[1], 0.0, point[1] - box[3]) * ky
                    if gx * gx + gy * gy <= radius_m * radius_m:
                        return True
        return False


def request_cells(greater: BandIndex, venues: PointGrid, radius_m: float) -> list[tuple[str, Box]]:
    """List the download cells that reach the four departements and lie near a venue.

    Args:
        greater: The union outline of the four departements.
        venues: The venues.
        radius_m: The coverage radius around a venue.

    Returns:
        (name, box) of every cell to ask for, in column then row order.
    """
    cells: list[tuple[str, Box]] = []
    columns: int = math.ceil((greater.east - REQUEST_ORIGIN[0]) / REQUEST_CELL_DEG[0])
    rows: int = math.ceil((greater.north - REQUEST_ORIGIN[1]) / REQUEST_CELL_DEG[1])
    for c in range(columns):
        for r in range(rows):
            box: Box = (
                round(REQUEST_ORIGIN[0] + c * REQUEST_CELL_DEG[0], 6),
                round(REQUEST_ORIGIN[1] + r * REQUEST_CELL_DEG[1], 6),
                round(REQUEST_ORIGIN[0] + (c + 1) * REQUEST_CELL_DEG[0], 6),
                round(REQUEST_ORIGIN[1] + (r + 1) * REQUEST_CELL_DEG[1], 6),
            )
            if not venues.near_box(box, radius_m):
                continue
            reaches: bool = bool(greater.edges_in_box(box))
            if not reaches:
                for i in range(CELL_SAMPLES):
                    for j in range(CELL_SAMPLES):
                        sample: Point = (
                            box[0] + (box[2] - box[0]) * (i + 0.5) / CELL_SAMPLES,
                            box[1] + (box[3] - box[1]) * (j + 0.5) / CELL_SAMPLES,
                        )
                        if greater.contains(sample):
                            reaches = True
            if reaches:
                cells.append((f"cell-{c}-{r}", box))
    return cells


# --------------------------------------------------------------------------
# Building the footprints
# --------------------------------------------------------------------------


class Stats:
    """Counts gathered along the build, for the log and SOURCES.md."""

    def __init__(self) -> None:
        """Start every count at zero.

        Args:
            None.

        Returns:
            None.
        """
        self.counts: collections.Counter[str] = collections.Counter()
        self.states: collections.Counter[str] = collections.Counter()
        self.height_sources: collections.Counter[str] = collections.Counter()
        self.heights: list[float] = []
        self.fetched: list[str] = []
        self.timestamps: list[str] = []
        self.pages: int = 0
        self.raw_bytes: int = 0
        self.page_digests: list[str] = []


def footprint_polygons(
    polygons: list[Polygon], greater: BandIndex, stats: Stats
) -> list[Polygon]:
    """Clip a building's polygons to the union outline of the four departements, simplify and round them.

    Args:
        polygons: The building's polygons from the WFS, closed rings.
        greater: The union outline of the four departements.
        stats: Counts to update.

    Returns:
        The finished polygons (exterior counter-clockwise, holes clockwise, rounded), possibly none.
    """
    finished: list[Polygon] = []
    for polygon in polygons:
        rings: list[Ring] = [oriented(polygon[0], True)]
        for hole in polygon[1:]:
            if abs(ring_area_m2(hole)) >= MIN_HOLE_M2:
                rings.append(oriented(hole, False))
            else:
                stats.counts["holes filled"] += 1
        protected: set[Point] = set()
        try:
            for outline, keep_inside, label in ((greater, True, "outer edge"),):
                if not rings:
                    break
                box: Box = rings_box(rings)
                if outline.edges_in_box(box):
                    crossing_points: list[Point]
                    rings, crossing_points = clip_rings(rings, outline, keep_inside)
                    if crossing_points:
                        stats.counts[f"clipped at the {label} outline"] += 1
                        protected.update(crossing_points)
                elif outline.contains(rings[0][0]) != keep_inside:
                    rings = []
        except ClipFailed:
            stats.counts["dropped: clipping failed"] += 1
            continue
        for part in polygons_from_rings(rings):
            simple: list[Ring] = []
            for k, ring in enumerate(part):
                done: Ring = rounded_ring(simplify_ring(ring, protected, SIMPLIFY_TOLERANCE_M))
                if len(done) < 4 or abs(ring_area_m2(done)) < (MIN_HOLE_M2 if k else 1.0):
                    if k == 0:
                        break
                    continue
                simple.append(oriented(done, k == 0))
            if simple and polygon_area_m2(simple) >= 5.0:
                finished.append(simple)
            elif simple:
                stats.counts["pieces under 5 m2 dropped"] += 1
    return finished


def number(value: float) -> int | float:
    """Write a whole number without its decimal point.

    Args:
        value: The number.

    Returns:
        An int when the value is whole, else the float.
    """
    return int(value) if float(value).is_integer() else value


def feature_text(polygons: list[Polygon], height: float) -> str:
    """Serialise one footprint as a compact GeoJSON Feature, the schema of buildings.json.

    Args:
        polygons: The finished polygons.
        height: The height in metres.

    Returns:
        The JSON text of the feature.
    """
    coordinates: list[JsonValue] = [[[[number(x), number(y)] for x, y in ring] for ring in polygon] for polygon in polygons]
    geometry: JsonObject = (
        {"type": "Polygon", "coordinates": coordinates[0]} if len(coordinates) == 1 else {"type": "MultiPolygon", "coordinates": coordinates}
    )
    return json.dumps({"type": "Feature", "properties": {"h": number(height)}, "geometry": geometry}, separators=(",", ":"))


def build_footprints(
    cells: list[tuple[str, Box]], raw_dir: pathlib.Path, refresh: bool, greater: BandIndex,
    venues: PointGrid, radius_m: float, stats: Stats,
) -> list[tuple[Box, str]]:
    """Download (or read) every cell and turn its buildings into output features.

    Args:
        cells: The download cells.
        raw_dir: Folder for raw answers.
        refresh: Ask the WFS again.
        greater: The union outline of the four departements.
        venues: The venues.
        radius_m: The coverage radius around a venue.
        stats: Counts to update.

    Returns:
        (box of the footprint, feature text) of every kept building, in no particular order.
    """
    seen: set[str] = set()
    output: list[tuple[Box, str]] = []
    for name, box in cells:
        for page in cached_pages(name, box, raw_dir, refresh):
            stats.pages += 1
            text: bytes = json.dumps(page, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
            stats.raw_bytes += len(text)
            stats.page_digests.append(hashlib.sha256(text).hexdigest())
            if isinstance(page.get("fetched"), str):
                stats.fetched.append(str(page["fetched"]))
            if isinstance(page.get("timeStamp"), str):
                stats.timestamps.append(str(page["timeStamp"]))
            features: JsonValue = page.get("features")
            for feature in features if isinstance(features, list) else []:
                if not isinstance(feature, dict) or not isinstance(feature.get("properties"), dict):
                    stats.counts["dropped: not a feature"] += 1
                    continue
                properties: JsonObject = feature["properties"]
                key: str = str(properties.get("cleabs") or feature.get("id") or "")
                if not key or key in seen:
                    continue
                seen.add(key)
                stats.counts["buildings read"] += 1
                state: str = str(properties.get("etat_de_l_objet") or "")
                stats.states[state or "(none)"] += 1
                if state not in LIVE_STATES:
                    stats.counts["dropped: not in service"] += 1
                    continue
                polygons: list[Polygon] = wfs_polygons(feature.get("geometry"))
                if not polygons:
                    stats.counts["dropped: no geometry"] += 1
                    continue
                footprint_box: Box = rings_box([polygon[0] for polygon in polygons])
                if not venues.near_box(footprint_box, radius_m):
                    stats.counts["left out: farther than the radius from a venue"] += 1
                    continue
                if sum(polygon_area_m2(polygon) for polygon in polygons) < MIN_AREA_M2:
                    stats.counts["dropped: smaller than 20 m2"] += 1
                    continue
                finished: list[Polygon] = footprint_polygons(polygons, greater, stats)
                if not finished:
                    stats.counts["dropped: nothing left inside the outline"] += 1
                    continue
                height: float
                source: str
                height, source = height_of(properties)
                stats.height_sources[source] += 1
                if properties.get("construction_legere") is True:
                    stats.counts["kept light constructions"] += 1
                stats.heights.append(height)
                output.append((rings_box([polygon[0] for polygon in finished]), feature_text(finished, height)))
    stats.counts["buildings kept"] = len(output)
    return output


# --------------------------------------------------------------------------
# Tiles
# --------------------------------------------------------------------------


def collection_text(lines: list[str]) -> str:
    """Write a FeatureCollection with one feature per line.

    Args:
        lines: Serialised features.

    Returns:
        The file text.
    """
    return '{"type":"FeatureCollection","features":[\n' + ",\n".join(lines) + "\n]}\n"


def centre_units(box: Box) -> tuple[float, float]:
    """Give the middle of a box in steps of TILE_UNIT_DEG from TILE_ORIGIN.

    Args:
        box: (west, south, east, north).

    Returns:
        (column, row) as fractions.
    """
    return (
        ((box[0] + box[2]) / 2.0 - TILE_ORIGIN[0]) / TILE_UNIT_DEG[0],
        ((box[1] + box[3]) / 2.0 - TILE_ORIGIN[1]) / TILE_UNIT_DEG[1],
    )


def make_tiles(features: list[tuple[Box, str]], limit_bytes: int) -> list[tuple[tuple[int, int], list[tuple[Box, str]]]]:
    """Group the features into tiles: cut a region in two, along its longer side at the line that halves its bytes,
    while its file would pass the limit (a k-d tree on a grid of TILE_UNIT_DEG, so every cut lies on the grid).

    Args:
        features: (box, text) of the features.
        limit_bytes: Largest file size wanted for a tile.

    Returns:
        ((column, row) of the region's south-west corner on the grid, features sorted south to north then west to
        east) of every tile, sorted by corner.
    """
    if not features:
        return []
    header: int = len(collection_text([]).encode("utf-8"))
    columns: list[float] = [centre_units(item[0])[0] for item in features]
    rows: list[float] = [centre_units(item[0])[1] for item in features]
    start: tuple[int, int, int, int] = (math.floor(min(columns)), math.floor(min(rows)), math.floor(max(columns)) + 1, math.floor(max(rows)) + 1)
    done: list[tuple[tuple[int, int], list[tuple[Box, str]]]] = []
    pending: list[tuple[tuple[int, int, int, int], list[tuple[Box, str]]]] = [(start, features)]
    while pending:
        region: tuple[int, int, int, int]
        group: list[tuple[Box, str]]
        region, group = pending.pop()
        size: int = header + sum(len(text.encode("utf-8")) + 2 for _box, text in group)
        width_m: float = (region[2] - region[0]) * TILE_UNIT_DEG[0] * metres_per_degree(TILE_ORIGIN[1])[0]
        height_m: float = (region[3] - region[1]) * TILE_UNIT_DEG[1] * EARTH_M_PER_DEG_LAT
        axis: int = 0 if width_m >= height_m else 1
        low: int = region[axis]
        high: int = region[axis + 2]
        cut: int = -1
        if size > limit_bytes and high - low >= 2:
            # cut so that the first part holds whole tiles' worth: of k tiles needed, k // 2 go below the cut
            parts: int = math.ceil(size / (limit_bytes * FILL_SHARE))
            wanted: float = size * (parts // 2) / parts if parts >= 2 else size / 2.0
            ordered: list[tuple[Box, str]] = sorted(group, key=lambda item: (centre_units(item[0])[axis], item[1]))
            running: int = header
            for item in ordered:
                running += len(item[1].encode("utf-8")) + 2
                if running >= wanted:
                    cut = min(max(math.floor(centre_units(item[0])[axis]) + 1, low + 1), high - 1)
                    break
        if cut < 0:
            group.sort(key=lambda item: (round((item[0][1] + item[0][3]) / 2.0, 6), round((item[0][0] + item[0][2]) / 2.0, 6), item[1]))
            done.append(((region[0], region[1]), group))
            continue
        below: list[tuple[Box, str]] = [item for item in group if centre_units(item[0])[axis] < cut]
        above: list[tuple[Box, str]] = [item for item in group if centre_units(item[0])[axis] >= cut]
        first: tuple[int, int, int, int] = (region[0], region[1], cut, region[3]) if axis == 0 else (region[0], region[1], region[2], cut)
        second: tuple[int, int, int, int] = (cut, region[1], region[2], region[3]) if axis == 0 else (region[0], cut, region[2], region[3])
        for part_region, part in ((first, below), (second, above)):
            if part:
                pending.append((part_region, part))
    done.sort()
    return done


def write_tiles(tiles: list[tuple[tuple[int, int], list[tuple[Box, str]]]], radius_m: float) -> list[JsonObject]:
    """Write the tile files and their index, removing the tiles of an earlier build.

    Args:
        tiles: The tiles from make_tiles.
        radius_m: The coverage radius, recorded in the index.

    Returns:
        The index rows {f, box, n, bytes, gz}.
    """
    for old in MAP_DIR.glob(TILE_PREFIX + "*.json"):
        old.unlink()
    rows: list[JsonObject] = []
    for (column, row), members in tiles:
        name: str = f"{TILE_PREFIX}{column}-{row}.json"
        data: bytes = collection_text([text for _box, text in members]).encode("utf-8")
        (MAP_DIR / name).write_bytes(data)
        box: list[float] = [
            min(item[0][0] for item in members), min(item[0][1] for item in members),
            max(item[0][2] for item in members), max(item[0][3] for item in members),
        ]
        rows.append({
            "f": name, "box": [round(v, COORD_DECIMALS) for v in box], "n": len(members),
            "bytes": len(data), "gz": len(gzip.compress(data, 9, mtime=0)),
        })
    index: JsonObject = {
        "v": INDEX_VERSION,
        "source": "IGN BD TOPO (BDTOPO_V3:batiment), Licence Ouverte Etalab 2.0",
        "attribution": "© IGN – BD TOPO",
        "zoom": LOAD_ZOOM,
        "radius": number(radius_m),
        "tiles": [{key: value for key, value in row.items() if key != "gz"} for row in rows],
    }
    text: str = json.dumps(index, ensure_ascii=False, separators=(",", ":")).replace('},{"f"', '},\n{"f"').replace('"tiles":[{', '"tiles":[\n{')
    (MAP_DIR / INDEX_NAME).write_text(text + "\n", "utf-8")
    return rows


# --------------------------------------------------------------------------
# Venue coverage
# --------------------------------------------------------------------------


def point_ring_distance_m(point: Point, ring: Ring) -> float:
    """Give the distance from a point to a ring's edges, in metres.

    Args:
        point: (lon, lat).
        ring: A closed ring.

    Returns:
        The distance to the nearest edge.
    """
    kx: float
    ky: float
    kx, ky = metres_per_degree(point[1])
    best: float = math.inf
    for i in range(len(ring) - 1):
        ax: float = (ring[i][0] - point[0]) * kx
        ay: float = (ring[i][1] - point[1]) * ky
        bx: float = (ring[i + 1][0] - point[0]) * kx
        by: float = (ring[i + 1][1] - point[1]) * ky
        dx: float = bx - ax
        dy: float = by - ay
        length2: float = dx * dx + dy * dy
        t: float = 0.0 if length2 == 0.0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / length2))
        best = min(best, math.hypot(ax + t * dx, ay + t * dy))
    return best


def venue_coverage(venues: list[Point], features: list[tuple[Box, str]], within_m: float) -> tuple[int, int]:
    """Count the venues that have a footprint at or within a distance of their point.

    Args:
        venues: (lon, lat) of the venues.
        features: (box, text) of the output features.
        within_m: The distance in metres.

    Returns:
        (venues inside a footprint, venues inside or within the distance of one).
    """
    grid: dict[tuple[int, int], list[tuple[Box, list[Polygon]]]] = collections.defaultdict(list)
    cell: float = 0.002
    for box, text in features:
        geometry: JsonValue = json.loads(text)["geometry"]
        polygons: list[Polygon] = wfs_polygons(geometry)
        for cx in range(math.floor(box[0] / cell), math.floor(box[2] / cell) + 1):
            for cy in range(math.floor(box[1] / cell), math.floor(box[3] / cell) + 1):
                grid[(cx, cy)].append((box, polygons))
    inside: int = 0
    near: int = 0
    for venue in venues:
        best: float = math.inf
        hit: bool = False
        for cx in range(math.floor(venue[0] / cell) - 1, math.floor(venue[0] / cell) + 2):
            for cy in range(math.floor(venue[1] / cell) - 1, math.floor(venue[1] / cell) + 2):
                for _box, polygons in grid.get((cx, cy), []):
                    for polygon in polygons:
                        if in_rings(venue, polygon):
                            hit = True
                        best = min(best, min(point_ring_distance_m(venue, ring) for ring in polygon))
        inside += 1 if hit else 0
        near += 1 if hit or best <= within_m else 0
    return (inside, near)


# --------------------------------------------------------------------------
# SOURCES.md
# --------------------------------------------------------------------------


def write_sources_section(text: str) -> None:
    """Replace this script's section of SOURCES.md, or append it, leaving the rest as it is.

    Args:
        text: The section, markers included.

    Returns:
        None.
    """
    old: str = SOURCES_PATH.read_text("utf-8") if SOURCES_PATH.exists() else ""
    start: int = old.find(SOURCES_BEGIN)
    end: int = old.find(SOURCES_END)
    if start >= 0 and end > start:
        new: str = old[:start] + text + old[end + len(SOURCES_END):]
    else:
        new = old.rstrip("\n") + "\n\n" + text + "\n"
    SOURCES_PATH.write_text(new, "utf-8")


def rewrapped(lines: list[str]) -> list[str]:
    """Join the lines of each paragraph or list item of a Markdown text and wrap them again at SOURCES_WIDTH.

    Headings, table rows, indented code, marker comments and blank lines are left as they are.

    Args:
        lines: The Markdown lines.

    Returns:
        The wrapped lines.
    """
    result: list[str] = []
    group: list[str] = []

    def flush() -> None:
        """Wrap the pending paragraph into the result.

        Args:
            None.

        Returns:
            None.
        """
        if not group:
            return
        text: str = " ".join(part.strip() for part in group)
        bullet: bool = group[0].startswith("- ")
        result.extend(textwrap.wrap(
            text, SOURCES_WIDTH, subsequent_indent="  " if bullet else "", break_long_words=False, break_on_hyphens=False,
        ))
        group.clear()

    for line in lines:
        plain: bool = bool(line.strip()) and not line.startswith(("#", "|", "    ", "<!--"))
        if plain and not (line.startswith("- ") and group):
            group.append(line)
            continue
        flush()
        if plain:
            group.append(line)
        else:
            result.append(line)
    flush()
    return result


def sources_section(
    stats: Stats, rows: list[JsonObject], cells: list[tuple[str, Box]], radius_m: float, limit_bytes: int,
    coverage: dict[str, tuple[int, int, int]],
) -> str:
    """Write the SOURCES.md section about the BD TOPO building tiles.

    Args:
        stats: The counts of the build.
        rows: The index rows of the tiles (with "gz").
        cells: The download cells.
        radius_m: The coverage radius around a venue.
        limit_bytes: The tile size limit.
        coverage: By group of venues (Paris, inner ring, all): (venues, inside a footprint, within 15 m of one).

    Returns:
        The section, markers included.
    """
    total: int = sum(int(row["bytes"]) for row in rows)
    total_gz: int = sum(int(row["gz"]) for row in rows)
    sizes: list[int] = [int(row["bytes"]) for row in rows]
    counts: collections.Counter[str] = stats.counts
    heights: list[float] = sorted(stats.heights)
    first_cell: Box = cells[0][1] if cells else (0.0, 0.0, 0.0, 0.0)
    example: str = page_url(first_cell, 0)
    fetched: str = max(stats.fetched) if stats.fetched else "unknown"
    stamps: str = max(stats.timestamps) if stats.timestamps else "unknown"
    digest: str = hashlib.sha256("".join(stats.page_digests).encode("ascii")).hexdigest()[:16]
    states: str = ", ".join(f"{name} {count}" for name, count in sorted(stats.states.items()))
    sources: str = ", ".join(f"{name} {count}" for name, count in sorted(stats.height_sources.items()))
    lines: list[str] = [
        SOURCES_BEGIN,
        "",
        "## Buildings of Paris and the inner ring (greater-buildings*.json)",
        "",
        "These building footprints with heights, for Paris and the inner ring alike, come from the **BD TOPO** of",
        "the IGN (Institut national de l'information géographique et forestière), layer `BDTOPO_V3:batiment`, read through the Géoplateforme WFS",
        f"({WFS_URL}), and are written by `tools/build_greater_buildings.py` (standard library only).",
        "",
        "Attribution to display on the map: **© IGN – BD TOPO**. Licence: Licence Ouverte / Open Licence 2.0 (Etalab),",
        f"{LICENCE_URL} ; it asks to credit the source (\"IGN – BD TOPO\") and the date of the data, and has no",
        "share-alike duty, so these files can sit beside the ODbL files of this folder. They do not replace",
        "buildings.json (City of Paris, above), which stays as it is. Product page:",
        f"{PRODUCT_URL}",
        "",
        f"- Fetched: {fetched} (WFS answer time stamps up to {stamps}); {stats.pages} pages of at most {PAGE_SIZE}",
        f"  features, {stats.raw_bytes} bytes of JSON in all (sha256 of the page digests `{digest}…`).",
        f"- Query: WFS 2.0 GetFeature, one box at a time ({len(cells)} cells of {REQUEST_CELL_DEG[0]} x {REQUEST_CELL_DEG[1]}",
        "  degrees that reach the four departements and lie near a venue), sorted by `cleabs` and paged with",
        f"  STARTINDEX, {PAUSE_BETWEEN_REQUESTS_S:g} s apart, fields {', '.join(f'`{field}`' for field in FIELDS)}. The first page of the first cell:",
        "",
        f"      {example}",
        "",
        "### What was done to the data",
        "",
        f"- Area: only the buildings whose box lies within {number(radius_m)} m of a venue (data/osm-venues.json,",
        f"  departements 75, 92, 93 and 94: {coverage['all'][0]} places). The whole area is far too large for the static site",
        "  (several hundred MB of GeoJSON against 256 files and 64 MiB for the whole site), so the files hold the",
        "  blocks around the places only.",
        f"- Read: {counts['buildings read']} buildings (a building that crosses a cell border is kept once, by `cleabs`).",
        f"  State (`etat_de_l_objet`): {states}; only \"En service\" is kept.",
        f"- Left out: {counts['left out: farther than the radius from a venue']} farther than the radius,",
        f"  {counts['dropped: smaller than 20 m2']} smaller than 20 m² (sheds, kiosks, garages),",
        f"  {counts['dropped: nothing left inside the outline']} with nothing left inside the union outline,",
        f"  {counts['dropped: clipping failed']} where the clipping met a degenerate case (a corner exactly",
        f"  on an outline), {counts['dropped: no geometry']} without a geometry. Light constructions",
        f"  (`construction_legere`) of 20 m² or more are kept ({counts['kept light constructions']}).",
        "- Clipping: every footprint is cut exactly to the union outline of the four departements",
        f"  (greater-outline.json), so no block stands past the outer edge ({counts['clipped at the outer edge outline']} footprints",
        "  cut). The points where a footprint meets the outline are kept by the simplification; the rounding to 5",
        "  decimals can still move them by up to about 0.5 m. Paris is not cut out: these tiles hold Paris too.",
        f"- Height: `h` is the BD TOPO `hauteur` (metres, measured by the IGN between the ground and the gutter)",
        f"  rounded to {HEIGHT_STEP_M:g} m, at least {MIN_HEIGHT_M:g} m; without it, {STOREY_M:g} m a storey",
        f"  (`nombre_d_etages`) plus {ROOF_M:g} m, else {FALLBACK_HEIGHT_M:g} m. Sources: {sources}. No cap: the towers of",
        f"  La Défense keep their height. h from {number(heights[0]) if heights else 0} to {number(heights[-1]) if heights else 0} m",
        f"  (median {number(statistics.median(heights)) if heights else 0} m).",
        f"- Simplification: Douglas-Peucker at {SIMPLIFY_TOLERANCE_M:g} m, ring by ring; holes smaller than",
        f"  {MIN_HOLE_M2:g} m² filled ({counts['holes filled']}); pieces under 5 m² left by the clipping dropped",
        f"  ({counts['pieces under 5 m2 dropped']}). Footprints are not merged: neighbours keep their own walls.",
        "- Output: WGS84 lon/lat rounded to 5 decimals, exterior rings counter-clockwise, holes clockwise, one feature",
        "  per line, the same feature schema as buildings.json (Polygon or MultiPolygon, one property `h`, here in",
        "  steps of 0.5 m instead of whole metres).",
        f"- Tiles: a k-d tree, so the tiles are few and nearly full: a region whose file would pass {limit_bytes} bytes is",
        f"  cut in two along its longer side, where the part below holds half of the tiles it needs, aimed {FILL_SHARE:g} full; cuts lie on a grid of {TILE_UNIT_DEG[0]:g} x",
        f"  {TILE_UNIT_DEG[1]:g} degrees from {TILE_ORIGIN[0]:g}, {TILE_ORIGIN[1]:g}. A footprint goes to the region of the middle of its",
        "  box; `greater-buildings.json` lists each tile's real box (the union of its footprints' boxes), so a loader",
        "  testing that box never misses a footprint. A tile is named by the column and row of its region's south-west",
        "  corner on that grid. A tile can hold places far apart, so its box can be wide. The map",
        f"  loads only the tiles in view from zoom {LOAD_ZOOM:g}; `js/buildings.js` finds the building at a place.",
        "",
        "### Counts",
        "",
        f"- {counts['buildings kept']} footprints in {len(rows)} tiles: {total} bytes, {total_gz} gzipped (Python gzip level 9);",
        f"  largest tile {max(sizes) if sizes else 0} bytes, median {int(statistics.median(sizes)) if sizes else 0}.",
        *[
            f"- Venues, {group}: {value[1]} of {value[0]} with a footprint under their point, {value[2]} at most 15 m from one."
            for group, value in coverage.items()
        ],
        "",
        "| File | Footprints | Bytes | Gzipped |",
        "|---|---|---|---|",
    ]
    for row in rows:
        lines.append(f"| {row['f']} | {row['n']} | {row['bytes']} | {row['gz']} |")
    lines += [
        "",
        "### Known limits",
        "",
        "- Coverage: only the neighbourhood of each venue; past the radius there are no blocks, and a venue added",
        "  later has none until the script is run again with the new venue file.",
        "- `hauteur` is a single height per footprint: roofs, domes and setbacks are not modelled, and a building",
        "  made of parts of different heights in reality has one height here when the IGN drew it as one footprint.",
        "- BD TOPO footprints are drawn from aerial images and the land register; a recent building or demolition",
        "  can be missing or still there.",
        "- Every block stands on the ground (no base height): passages and arcades are drawn closed.",
        "",
        SOURCES_END,
    ]
    return "\n".join(rewrapped(lines))


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------


def parse_arguments() -> argparse.Namespace:
    """Read the command line.

    Args:
        None.

    Returns:
        The parsed arguments.
    """
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--raw-dir", required=True, type=pathlib.Path, help="folder for the raw WFS pages (outside the repository)")
    parser.add_argument("--refresh", action="store_true", help="ask the WFS again even for cached pages")
    parser.add_argument("--radius", type=float, default=DEFAULT_RADIUS_M, help="coverage radius around a venue, metres")
    parser.add_argument("--tile-bytes", type=int, default=DEFAULT_TILE_BYTES, help="largest tile file wanted, bytes")
    parser.add_argument("--write-sources", action="store_true", help="also (re)write the BD TOPO section of SOURCES.md")
    parser.add_argument("--dry-run", action="store_true", help="build and report, but write nothing to data/map")
    return parser.parse_args()


def main() -> int:
    """Download, build and write the building tiles of Paris and the inner ring.

    Args:
        None.

    Returns:
        The process exit code.
    """
    arguments: argparse.Namespace = parse_arguments()
    raw_dir: pathlib.Path = arguments.raw_dir.resolve()
    if raw_dir == ROOT or ROOT in raw_dir.parents:
        raise SystemExit("--raw-dir must lie outside the repository")
    raw_dir.mkdir(parents=True, exist_ok=True)
    radius_m: float = float(arguments.radius)
    greater: BandIndex = load_outline(GREATER_OUTLINE_PATH)
    venue_rows: list[tuple[Point, str]] = load_venues()
    venue_points: list[Point] = [point for point, _dep in venue_rows]
    venues: PointGrid = PointGrid(venue_points)
    cells: list[tuple[str, Box]] = request_cells(greater, venues, radius_m)
    log(f"{len(venue_points)} venues; {len(cells)} download cells")
    stats: Stats = Stats()
    features: list[tuple[Box, str]] = build_footprints(cells, raw_dir, arguments.refresh, greater, venues, radius_m, stats)
    tiles: list[tuple[tuple[int, int], list[tuple[Box, str]]]] = make_tiles(features, int(arguments.tile_bytes))
    coverage: dict[str, tuple[int, int, int]] = {}
    for group, deps in (("Paris (75)", ("75",)), ("inner ring (92, 93, 94)", ("92", "93", "94")), ("all", ("75", "92", "93", "94"))):
        points: list[Point] = [point for point, dep in venue_rows if dep in deps]
        inside: int
        near: int
        inside, near = venue_coverage(points, features, 15.0)
        coverage[group] = (len(points), inside, near)
    for key, value in sorted(stats.counts.items()):
        log(f"  {key}: {value}")
    log(f"  heights: {dict(sorted(stats.height_sources.items()))}")
    for group, value in coverage.items():
        log(f"  venues, {group}: {value[1]} inside a footprint, {value[2]} within 15 m, of {value[0]}")
    if arguments.dry_run:
        sizes: list[int] = sorted(len(collection_text([text for _box, text in members]).encode("utf-8")) for _key, members in tiles)
        log(f"  dry run: {len(tiles)} tiles, {sum(sizes)} bytes, largest {sizes[-1] if sizes else 0}")
        return 0
    rows: list[JsonObject] = write_tiles(tiles, radius_m)
    total: int = sum(int(row["bytes"]) for row in rows)
    log(f"  wrote {len(rows)} tiles, {total} bytes, {sum(int(row['gz']) for row in rows)} gzipped, largest {max(int(row['bytes']) for row in rows)}")
    if arguments.write_sources:
        write_sources_section(sources_section(stats, rows, cells, radius_m, int(arguments.tile_bytes), coverage))
        log("  SOURCES.md section written")
    return 0


if __name__ == "__main__":
    sys.exit(main())
