#!/usr/bin/env python3
"""Build the OpenStreetMap layers that extend the Paris basemap to the inner ring.

Paris itself (departement 75) is drawn from the City of Paris open data
(tools/build_map_data.py). This script adds the three departements of the
inner ring around it, Hauts-de-Seine (92), Seine-Saint-Denis (93) and
Val-de-Marne (94), from OpenStreetMap through the Overpass API, and writes:

    departments.json       the 4 departement outlines (75, 92, 93, 94)
    communes.json          the communes of 92, 93 and 94 (admin_level 8)
    greater-outline.json   the union of the 4 departements (land fill, pan limit)
    greater-roads.json     main roads outside Paris, same schema as roads.json
    greater-water.json     rivers, canals and lakes outside Paris, as water.json
    greater-green.json     parks, woods, cemeteries outside Paris, as green.json
    greater-labels.json    one label point per commune, as labels.json
    greater-streets.json   with --minor-roads: the index of the residential street tiles
    greater-streets-C-R.json  with --minor-roads: residential streets of one tile (c 3), as roads.json
    SOURCES.md             its own marked section (the rest is left untouched)

Borders are simplified way by way (Douglas-Peucker), so a border shared by two
departements or communes stays identical in every file, and the union outline
is the set of departement border ways that belong to one departement only.

The output files are derived databases of OpenStreetMap data and are licensed
under the Open Database License (ODbL) 1.0: "© OpenStreetMap contributors".

Usage (isolated mode, because the Overpass answers are untrusted input):

    python3 -I tools/build_greater_map.py --raw-dir /a/folder/outside/the/repo
    python3 -I tools/build_greater_map.py --raw-dir ... --refresh   # ask Overpass again

The raw answers are kept in --raw-dir and reused on the next run unless
--refresh is given. Standard library only; sends a generic User-Agent and
nothing else about the person running it.
"""

import argparse
import collections
import datetime
import gzip
import http.client
import json
import math
import pathlib
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

type JsonValue = None | bool | int | float | str | list[JsonValue] | dict[str, JsonValue]
type JsonObject = dict[str, JsonValue]
type Point = tuple[float, float]
type Ring = list[Point]
type Polygon = list[Ring]

ROOT: pathlib.Path = pathlib.Path(__file__).resolve().parent.parent
MAP_DIR: pathlib.Path = ROOT / "data" / "map"
PARIS_OUTLINE_PATH: pathlib.Path = MAP_DIR / "paris-outline.json"
SOURCES_PATH: pathlib.Path = MAP_DIR / "SOURCES.md"

ENDPOINT: str = "https://overpass.kumi.systems/api/interpreter"
# Another public instance, run by OpenStreetMap France, for when the first one is busy or blocks the address.
ENDPOINT_FR: str = "https://overpass.openstreetmap.fr/api/interpreter"
USER_AGENT: str = "veggie-map-prototype/0.1 (static map prototype; OSM data reader)"
HTTP_TIMEOUT_S: float = 300.0
RETRY_WAITS_S: tuple[int, ...] = (90, 150, 240, 300, 420, 600)
PAUSE_BETWEEN_QUERIES_S: int = 60
BLOCK_RE: re.Pattern[str] = re.compile(r"blocked for ([\d.]+) (second|minute|hour)")
BLOCK_UNITS_S: dict[str, int] = {"second": 1, "minute": 60, "hour": 3600}
BLOCK_MAX_WAIT_S: int = 3600

DEPARTMENTS: tuple[str, ...] = ("75", "92", "93", "94")
RING_DEPARTMENTS: tuple[str, ...] = ("92", "93", "94")
SEARCH_BBOX: str = "48.60,2.05,49.05,2.70"
# Water and green are asked by box (lighter for the server than an area query): the box of the union outline
# (48.688..49.012 N, 2.146..2.616 E) with a small margin, cut in two along a meridian.
AREA_TILES: tuple[str, ...] = ("48.680,2.140,49.020,2.380", "48.680,2.380,49.020,2.625")
# Green is denser (every park and garden of Paris lies in the box too), so it is asked in four smaller tiles,
# with a small declared timeout and memory, which a busy server accepts more readily.
GREEN_TILES: tuple[str, ...] = (
    "48.680,2.140,48.850,2.380", "48.850,2.140,49.020,2.380", "48.680,2.380,48.850,2.625", "48.850,2.380,49.020,2.625",
)

COORD_DECIMALS: int = 5
EARTH_M_PER_DEG_LAT: float = 111_132.0
EARTH_M_PER_DEG_LON: float = 111_320.0 * math.cos(math.radians(48.85))

BORDER_TOLERANCE_M: float = 5.0
ROAD_TOLERANCE_M: float = 3.0
WATER_TOLERANCE_M: float = 3.0
GREEN_TOLERANCE_M: float = 5.0
WATER_MIN_AREA_M2: float = 2_000.0
GREEN_MIN_AREA_M2: float = 10_000.0
CLIP_MARGIN_DEG: float = 0.01
BAND_DEG: float = 0.002

ROAD_CLASSES: dict[str, int] = {
    "motorway": 1, "trunk": 1, "primary": 1,
    "motorway_link": 2, "trunk_link": 2, "primary_link": 2,
    "secondary": 2, "secondary_link": 2, "tertiary": 2, "tertiary_link": 2,
    "residential": 3, "unclassified": 3, "living_street": 3,
}
MAIN_ROADS_RE: str = "^(motorway|trunk|primary|secondary|tertiary)(_link)?$"
MINOR_ROADS_RE: str = "^(residential|unclassified|living_street)$"
REF_NAMED_HIGHWAYS: frozenset[str] = frozenset({"motorway", "trunk"})
# The residential streets (c 3) are cut into tiles of this size (lon, lat degrees), one file each, so the map can load
# only the tiles in view from street zoom on; a line goes to the tile of the middle of its box, and the index gives
# each tile's real box (the union of its lines' boxes), so a loader that tests that box never misses a line.
STREET_TILE_DEG: tuple[float, float] = (0.08, 0.054)
STREET_TILE_ORIGIN: tuple[float, float] = (2.14, 48.68)
STREETS_INDEX: str = "greater-streets.json"

SOURCES_BEGIN: str = "<!-- OpenStreetMap section: written by tools/build_greater_map.py -->"
SOURCES_END: str = "<!-- end of the OpenStreetMap section -->"


class BandIndex:
    """The edges of a set of rings, bucketed by latitude bands, for fast point and segment tests."""

    def __init__(self, rings: list[Ring]) -> None:
        """Index the edges of the rings.

        Args:
            rings: Closed rings in lon/lat; holes are handled by the even-odd rule.

        Returns:
            None.
        """
        self.bands: dict[int, list[tuple[float, float, float, float]]] = collections.defaultdict(list)
        self.west: float = min(p[0] for ring in rings for p in ring)
        self.east: float = max(p[0] for ring in rings for p in ring)
        self.south: float = min(p[1] for ring in rings for p in ring)
        self.north: float = max(p[1] for ring in rings for p in ring)
        for ring in rings:
            for i in range(len(ring) - 1):
                x1: float = ring[i][0]
                y1: float = ring[i][1]
                x2: float = ring[i + 1][0]
                y2: float = ring[i + 1][1]
                if y1 == y2 and x1 == x2:
                    continue
                for band in range(math.floor(min(y1, y2) / BAND_DEG), math.floor(max(y1, y2) / BAND_DEG) + 1):
                    self.bands[band].append((x1, y1, x2, y2))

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
        for x1, y1, x2, y2 in self.bands.get(math.floor(lat / BAND_DEG), []):
            if (y1 > lat) != (y2 > lat) and lon < (x2 - x1) * (lat - y1) / (y2 - y1) + x1:
                inside = not inside
        return inside

    def crossings(self, p: Point, q: Point) -> list[float]:
        """Find where a segment crosses the ring edges.

        Args:
            p: Start of the segment.
            q: End of the segment.

        Returns:
            The sorted positions along the segment (0..1, exclusive) of every crossing.
        """
        if max(p[0], q[0]) < self.west or min(p[0], q[0]) > self.east:
            return []
        if max(p[1], q[1]) < self.south or min(p[1], q[1]) > self.north:
            return []
        seen: set[tuple[float, float, float, float]] = set()
        found: list[float] = []
        dx: float = q[0] - p[0]
        dy: float = q[1] - p[1]
        lo_x: float = min(p[0], q[0])
        hi_x: float = max(p[0], q[0])
        for band in range(math.floor(min(p[1], q[1]) / BAND_DEG), math.floor(max(p[1], q[1]) / BAND_DEG) + 1):
            for edge in self.bands.get(band, []):
                if edge in seen:
                    continue
                seen.add(edge)
                x1: float = edge[0]
                y1: float = edge[1]
                x2: float = edge[2]
                y2: float = edge[3]
                if max(x1, x2) < lo_x or min(x1, x2) > hi_x:
                    continue
                ex: float = x2 - x1
                ey: float = y2 - y1
                denominator: float = dx * ey - dy * ex
                if denominator == 0.0:
                    continue
                t: float = ((x1 - p[0]) * ey - (y1 - p[1]) * ex) / denominator
                u: float = ((x1 - p[0]) * dy - (y1 - p[1]) * dx) / denominator
                if 0.0 < t < 1.0 and 0.0 <= u < 1.0:
                    found.append(t)
        found.sort()
        return found


def log(message: str) -> None:
    """Print a progress line on standard error.

    Args:
        message: The text.

    Returns:
        None.
    """
    print(message, file=sys.stderr, flush=True)


# --------------------------------------------------------------------------
# Overpass
# --------------------------------------------------------------------------


def overpass(query: str, endpoint: str) -> JsonObject:
    """Run one Overpass query, waiting and retrying when the server is busy.

    Args:
        query: Overpass QL text.
        endpoint: The Overpass interpreter URL.

    Returns:
        The decoded JSON answer.
    """
    data: bytes = urllib.parse.urlencode({"data": query}).encode()
    last: str = ""
    for attempt, wait in enumerate(RETRY_WAITS_S):
        request: urllib.request.Request = urllib.request.Request(endpoint, data=data, headers={"User-Agent": USER_AGENT})
        try:
            response: http.client.HTTPResponse = urllib.request.urlopen(request, timeout=HTTP_TIMEOUT_S)
            try:
                body: bytes = response.read()
            finally:
                response.close()
            if body.lstrip().startswith(b"<"):
                text: str = " ".join(re.sub(r"<[^>]+>", " ", body.decode("utf-8", "replace")).split())
                wait_for_block(text)
                raise RuntimeError("non-JSON answer: " + text[:300])
            answer: JsonObject = json.loads(body.decode("utf-8"))
            remark: JsonValue = answer.get("remark")
            if isinstance(remark, str) and ("error" in remark.lower() or "timed out" in remark.lower()):
                raise RuntimeError(remark)
            return answer
        except urllib.error.HTTPError as error:
            detail: str = " ".join(re.sub(r"<[^>]+>", " ", error.read().decode("utf-8", "replace")).split())
            if wait_for_block(detail):
                continue
            last = f"{error} {detail[:300]}"
            log(f"  attempt {attempt + 1} failed ({last}); waiting {wait} s")
            time.sleep(wait)
        except (urllib.error.URLError, TimeoutError, RuntimeError, http.client.HTTPException) as error:
            last = str(error)
            log(f"  attempt {attempt + 1} failed ({last[:200]}); waiting {wait} s")
            time.sleep(wait)
    raise SystemExit(f"Overpass did not answer: {last}")


def wait_for_block(text: str) -> bool:
    """Wait out a fair-use block that the server announces, so that no request extends it.

    Args:
        text: The text of the server's answer.

    Returns:
        True after waiting out a block; False when the text announces none. Exits when the block is too long.
    """
    match: re.Match[str] | None = BLOCK_RE.search(text)
    if match is None:
        return False
    seconds: int = math.ceil(float(match.group(1)) * BLOCK_UNITS_S[match.group(2)])
    if seconds > BLOCK_MAX_WAIT_S:
        raise SystemExit("Overpass blocks this address for too long; try again later: " + text[:300])
    log(f"  Overpass asks to wait {seconds} s (fair-use block); waiting {seconds + 60} s")
    time.sleep(seconds + 60)
    return True


def cached_query(name: str, query: str, raw_dir: pathlib.Path, refresh: bool, endpoint: str) -> JsonObject:
    """Answer a query from the raw folder, or ask Overpass and keep the answer there.

    Args:
        name: File stem of the cached answer.
        query: Overpass QL text.
        raw_dir: Folder for raw answers.
        refresh: Ask Overpass even when a cached answer exists.
        endpoint: The Overpass interpreter URL used when the answer is not cached.

    Returns:
        The answer, with "query", "endpoint" and "fetched" added when it was fetched now.
    """
    path: pathlib.Path = raw_dir / f"{name}.json"
    if path.exists() and not refresh:
        cached: JsonObject = json.loads(path.read_text("utf-8"))
        if cached.get("query") == query:
            log(f"{name}: cached answer ({path.stat().st_size} bytes)")
            return cached
    log(f"{name}: asking Overpass ...")
    answer: JsonObject = overpass(query, endpoint)
    answer["query"] = query
    answer["endpoint"] = endpoint
    answer["fetched"] = datetime.datetime.now(datetime.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    path.write_text(json.dumps(answer, ensure_ascii=False), "utf-8")
    log(f"  {len(answer.get('elements', []))} elements, {path.stat().st_size} bytes")
    time.sleep(PAUSE_BETWEEN_QUERIES_S)
    return answer


def area_set(departments: tuple[str, ...]) -> str:
    """Build the Overpass statement that puts the areas of some departements into the set .a.

    Args:
        departments: Departement numbers.

    Returns:
        The Overpass QL statement.
    """
    parts: str = "".join(
        f'area["boundary"="administrative"]["admin_level"="6"]["ref:INSEE"="{dep}"];' for dep in departments
    )
    return f"({parts})->.a;"


def build_queries(with_minor_roads: bool) -> dict[str, str]:
    """Build every Overpass query this script sends.

    Args:
        with_minor_roads: Also ask for residential streets.

    Returns:
        Query text by cache name.
    """
    head: str = "[out:json][timeout:240];"
    boxed: str = f"[out:json][timeout:240][bbox:{SEARCH_BBOX}];"
    ring: str = area_set(RING_DEPARTMENTS)
    queries: dict[str, str] = {
        "departments": boxed
        + f'rel["boundary"="administrative"]["admin_level"="6"]["ref:INSEE"~"^({"|".join(DEPARTMENTS)})$"];out geom;',
        "communes": boxed
        + f'rel["boundary"="administrative"]["admin_level"="8"]["ref:INSEE"~"^({"|".join(RING_DEPARTMENTS)})[0-9AB]{{3}}$"];out geom;',
        "roads": head + ring + f'way["highway"~"{MAIN_ROADS_RE}"](area.a);out geom;',
    }
    for number, tile in enumerate(AREA_TILES, 1):
        tiled: str = f"[out:json][timeout:240][bbox:{tile}];"
        queries[f"water-{number}"] = tiled + (
            '(way["natural"="water"];rel["natural"="water"];way["waterway"="riverbank"];rel["waterway"="riverbank"];'
            'way["landuse"~"^(basin|reservoir)$"];);out geom;'
        )
    for number, tile in enumerate(GREEN_TILES, 1):
        small: str = f"[out:json][timeout:90][maxsize:100000000][bbox:{tile}];"
        queries[f"green-{number}"] = small + (
            '(way["leisure"~"^(park|garden|nature_reserve|golf_course)$"];'
            'rel["leisure"~"^(park|garden|nature_reserve|golf_course)$"];'
            'way["landuse"~"^(forest|cemetery|recreation_ground)$"];rel["landuse"~"^(forest|cemetery|recreation_ground)$"];'
            'way["natural"="wood"];rel["natural"="wood"];way["amenity"="grave_yard"];);out geom;'
        )
    if with_minor_roads:
        queries["minor-roads"] = head + ring + f'way["highway"~"{MINOR_ROADS_RE}"](area.a);out geom;'
    return queries


# --------------------------------------------------------------------------
# Geometry helpers
# --------------------------------------------------------------------------


def to_metres(point: Point) -> tuple[float, float]:
    """Project a lon/lat point to local metres (equirectangular around Paris).

    Args:
        point: (lon, lat).

    Returns:
        (x, y) in metres.
    """
    return (point[0] * EARTH_M_PER_DEG_LON, point[1] * EARTH_M_PER_DEG_LAT)


def douglas_peucker(points: list[Point], tolerance_m: float) -> list[Point]:
    """Simplify a polyline, keeping its two ends.

    Args:
        points: The polyline in lon/lat.
        tolerance_m: Largest distance in metres a removed vertex may lie from the result.

    Returns:
        The kept vertices, in order.
    """
    if len(points) < 3:
        return list(points)
    xy: list[tuple[float, float]] = [to_metres(p) for p in points]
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
        bx: float = xy[last][0]
        by: float = xy[last][1]
        dx: float = bx - ax
        dy: float = by - ay
        length2: float = dx * dx + dy * dy
        worst: float = -1.0
        worst_at: int = -1
        for i in range(first + 1, last):
            px: float = xy[i][0] - ax
            py: float = xy[i][1] - ay
            distance: float
            if length2 == 0.0:
                distance = math.hypot(px, py)
            else:
                t: float = max(0.0, min(1.0, (px * dx + py * dy) / length2))
                distance = math.hypot(px - t * dx, py - t * dy)
            if distance > worst:
                worst = distance
                worst_at = i
        if worst > tolerance_m:
            keep[worst_at] = True
            stack.append((first, worst_at))
            stack.append((worst_at, last))
    return [p for p, kept in zip(points, keep) if kept]


def simplify_protected(points: list[Point], protected: set[Point], tolerance_m: float) -> list[Point]:
    """Simplify a polyline but keep every vertex that is a junction with another line.

    Args:
        points: The polyline in lon/lat.
        protected: Vertices that must stay.
        tolerance_m: Douglas-Peucker tolerance in metres.

    Returns:
        The simplified polyline, same ends.
    """
    if len(points) < 3:
        return list(points)
    cuts: list[int] = [0] + [i for i in range(1, len(points) - 1) if points[i] in protected] + [len(points) - 1]
    if points[0] == points[-1] and len(cuts) == 2:
        cuts = [0, len(points) // 2, len(points) - 1]
    result: list[Point] = [points[0]]
    for start, end in zip(cuts, cuts[1:]):
        result.extend(douglas_peucker(points[start:end + 1], tolerance_m)[1:])
    return result


def round_point(point: Point) -> Point:
    """Round a lon/lat point to the output precision.

    Args:
        point: (lon, lat).

    Returns:
        The rounded point.
    """
    return (round(point[0], COORD_DECIMALS), round(point[1], COORD_DECIMALS))


def rounded_line(points: list[Point]) -> list[Point]:
    """Round a polyline and drop the repeated vertices this creates.

    Args:
        points: The polyline.

    Returns:
        The rounded polyline.
    """
    result: list[Point] = []
    for point in points:
        rounded: Point = round_point(point)
        if not result or result[-1] != rounded:
            result.append(rounded)
    return result


def signed_area_m2(ring: Ring) -> float:
    """Compute the signed area of a ring in square metres (positive when counter-clockwise).

    Args:
        ring: A closed ring in lon/lat.

    Returns:
        The signed area.
    """
    total: float = 0.0
    for i in range(len(ring) - 1):
        ax: float
        ay: float
        bx: float
        by: float
        ax, ay = to_metres(ring[i])
        bx, by = to_metres(ring[i + 1])
        total += ax * by - bx * ay
    return total / 2.0


def oriented(ring: Ring, counter_clockwise: bool) -> Ring:
    """Return the ring turning the asked way.

    Args:
        ring: A closed ring.
        counter_clockwise: True for exterior rings, False for holes.

    Returns:
        The ring, reversed when needed.
    """
    return ring if (signed_area_m2(ring) > 0) == counter_clockwise else list(reversed(ring))


def in_ring(point: Point, ring: Ring) -> bool:
    """Test whether a point lies inside a ring (even-odd rule).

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
        x1: float = ring[i][0]
        y1: float = ring[i][1]
        x2: float = ring[i + 1][0]
        y2: float = ring[i + 1][1]
        if (y1 > lat) != (y2 > lat) and lon < (x2 - x1) * (lat - y1) / (y2 - y1) + x1:
            inside = not inside
    return inside


def in_polygon(point: Point, polygon: Polygon) -> bool:
    """Test whether a point lies inside a polygon with holes.

    Args:
        point: (lon, lat).
        polygon: Exterior ring then holes.

    Returns:
        True when inside the exterior and outside every hole.
    """
    return in_ring(point, polygon[0]) and not any(in_ring(point, hole) for hole in polygon[1:])


def join_lines(lines: list[list[Point]]) -> tuple[list[Ring], int]:
    """Join way geometries end to end into closed rings.

    Args:
        lines: Polylines whose ends meet exactly.

    Returns:
        (closed rings, number of pieces that could not be closed).
    """
    pending: list[list[Point]] = [list(line) for line in lines if len(line) >= 2]
    rings: list[Ring] = []
    open_pieces: int = 0
    while pending:
        current: list[Point] = pending.pop()
        while current[0] != current[-1]:
            joined: bool = False
            for i, other in enumerate(pending):
                if other[0] == current[-1]:
                    current = current + other[1:]
                elif other[-1] == current[-1]:
                    current = current + list(reversed(other))[1:]
                elif other[-1] == current[0]:
                    current = other + current[1:]
                elif other[0] == current[0]:
                    current = list(reversed(other)) + current[1:]
                else:
                    continue
                pending.pop(i)
                joined = True
                break
            if not joined:
                break
        if current[0] == current[-1] and len(current) >= 4:
            rings.append(current)
        else:
            open_pieces += 1
    return (rings, open_pieces)


def polygons_from_rings(outers: list[Ring], inners: list[Ring]) -> list[Polygon]:
    """Give each hole to the exterior ring that holds it.

    Args:
        outers: Exterior rings.
        inners: Hole rings.

    Returns:
        Polygons (exterior counter-clockwise, holes clockwise), largest first.
    """
    polygons: list[Polygon] = [[oriented(ring, True)] for ring in outers]
    polygons.sort(key=lambda polygon: -abs(signed_area_m2(polygon[0])))
    for hole in inners:
        for polygon in reversed(polygons):
            if in_ring(hole[0], polygon[0]) or in_ring(hole[len(hole) // 2], polygon[0]):
                polygon.append(oriented(hole, False))
                break
    return polygons


def polygon_area_m2(polygon: Polygon) -> float:
    """Compute the area of a polygon with holes.

    Args:
        polygon: Exterior ring then holes.

    Returns:
        The area in square metres.
    """
    return abs(signed_area_m2(polygon[0])) - sum(abs(signed_area_m2(hole)) for hole in polygon[1:])


def clip_ring_to_box(ring: Ring, box: tuple[float, float, float, float]) -> Ring:
    """Clip a ring to a rectangle (Sutherland-Hodgman).

    Args:
        ring: A closed ring.
        box: (west, south, east, north).

    Returns:
        The clipped closed ring, or an empty list when nothing is left.
    """
    points: list[Point] = ring[:-1]
    west: float
    south: float
    east: float
    north: float
    west, south, east, north = box
    edges: list[tuple[int, float, bool]] = [(0, west, True), (0, east, False), (1, south, True), (1, north, False)]
    for axis, limit, keep_above in edges:
        if not points:
            return []
        result: list[Point] = []
        for i, current in enumerate(points):
            previous: Point = points[i - 1]
            current_in: bool = (current[axis] >= limit) if keep_above else (current[axis] <= limit)
            previous_in: bool = (previous[axis] >= limit) if keep_above else (previous[axis] <= limit)
            if current_in != previous_in:
                t: float = (limit - previous[axis]) / (current[axis] - previous[axis])
                result.append((previous[0] + t * (current[0] - previous[0]), previous[1] + t * (current[1] - previous[1])))
            if current_in:
                result.append(current)
        points = result
    if len(points) < 3:
        return []
    return points + [points[0]]


def representative_point(polygon: Polygon) -> Point:
    """Find a point well inside a polygon, for a label or an inside test.

    Args:
        polygon: Exterior ring then holes.

    Returns:
        The middle of the widest inside stretch of a few horizontal lines across the polygon.
    """
    exterior: Ring = polygon[0]
    south: float = min(p[1] for p in exterior)
    north: float = max(p[1] for p in exterior)
    best: tuple[float, Point] = (-1.0, exterior[0])
    for step in range(1, 10):
        lat: float = south + (north - south) * step / 10.0
        xs: list[float] = []
        for ring in polygon:
            for i in range(len(ring) - 1):
                y1: float = ring[i][1]
                y2: float = ring[i + 1][1]
                if (y1 > lat) != (y2 > lat):
                    xs.append(ring[i][0] + (lat - y1) / (y2 - y1) * (ring[i + 1][0] - ring[i][0]))
        xs.sort()
        for j in range(0, len(xs) - 1, 2):
            width: float = xs[j + 1] - xs[j]
            closeness: float = 1.0 - abs(step - 5) / 10.0
            score: float = width * closeness
            if score > best[0]:
                best = (score, ((xs[j] + xs[j + 1]) / 2.0, lat))
    return best[1]


def clip_line(points: list[Point], index: BandIndex, keep_inside: bool) -> list[list[Point]]:
    """Cut a polyline where it crosses some rings and keep the pieces on one side.

    Args:
        points: The polyline.
        index: The rings to cut against.
        keep_inside: Keep the pieces inside (True) or outside (False) the rings.

    Returns:
        The kept pieces, each with at least two vertices.
    """
    pieces: list[list[Point]] = []
    keeping: bool = index.contains(points[0]) == keep_inside
    current: list[Point] = [points[0]] if keeping else []
    for p, q in zip(points, points[1:]):
        for t in index.crossings(p, q):
            cut: Point = (p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1]))
            if keeping:
                current.append(cut)
                if len(current) >= 2:
                    pieces.append(current)
                current = []
            else:
                current = [cut]
            keeping = not keeping
        if keeping:
            current.append(q)
    if keeping and len(current) >= 2:
        pieces.append(current)
    return pieces


# --------------------------------------------------------------------------
# GeoJSON output
# --------------------------------------------------------------------------


def line_coords(points: list[Point]) -> list[list[float]]:
    """Turn a polyline into GeoJSON coordinates.

    Args:
        points: The polyline.

    Returns:
        [[lon, lat], ...].
    """
    return [[p[0], p[1]] for p in points]


def polygon_geometry(polygons: list[Polygon]) -> JsonObject:
    """Build a Polygon or MultiPolygon geometry.

    Args:
        polygons: One or more polygons (rings already rounded and oriented).

    Returns:
        The GeoJSON geometry.
    """
    if len(polygons) == 1:
        return {"type": "Polygon", "coordinates": [line_coords(ring) for ring in polygons[0]]}
    return {"type": "MultiPolygon", "coordinates": [[line_coords(ring) for ring in polygon] for polygon in polygons]}


def feature_line(properties: JsonObject, geometry: JsonObject) -> str:
    """Serialise one feature on one compact line.

    Args:
        properties: The feature's properties.
        geometry: The GeoJSON geometry.

    Returns:
        The JSON text.
    """
    return json.dumps({"type": "Feature", "properties": properties, "geometry": geometry}, ensure_ascii=False, separators=(",", ":"))


def write_collection(path: pathlib.Path, lines: list[str]) -> int:
    """Write a FeatureCollection with one feature per line.

    Args:
        path: Output file.
        lines: Serialised features.

    Returns:
        The file size in bytes.
    """
    path.write_text('{"type":"FeatureCollection","features":[\n' + ",\n".join(lines) + "\n]}\n", "utf-8")
    return path.stat().st_size


def write_street_tiles(lines: list[str]) -> tuple[list[JsonObject], int, int]:
    """Write the residential street lines in tiles, one file per tile, and the index of the tiles.

    Args:
        lines: Serialised LineString features (c 3).

    Returns:
        (index rows {f, box, n}, total bytes, total gzipped bytes) of the tile files.
    """
    for old in MAP_DIR.glob("greater-streets-*.json"):
        old.unlink()
    tiles: dict[tuple[int, int], list[str]] = collections.defaultdict(list)
    boxes: dict[tuple[int, int], list[float]] = {}
    for line in lines:
        coords: list[list[float]] = json.loads(line)["geometry"]["coordinates"]
        lons: list[float] = [c[0] for c in coords]
        lats: list[float] = [c[1] for c in coords]
        box: list[float] = [min(lons), min(lats), max(lons), max(lats)]
        cell: tuple[int, int] = (
            int(((box[0] + box[2]) / 2 - STREET_TILE_ORIGIN[0]) // STREET_TILE_DEG[0]),
            int(((box[1] + box[3]) / 2 - STREET_TILE_ORIGIN[1]) // STREET_TILE_DEG[1]),
        )
        tiles[cell].append(line)
        known: list[float] | None = boxes.get(cell)
        boxes[cell] = box if known is None else [min(known[0], box[0]), min(known[1], box[1]), max(known[2], box[2]), max(known[3], box[3])]
    rows: list[JsonObject] = []
    total: int = 0
    total_gzip: int = 0
    for cell in sorted(tiles):
        name: str = f"greater-streets-{cell[0]}-{cell[1]}.json"
        path: pathlib.Path = MAP_DIR / name
        total += write_collection(path, tiles[cell])
        total_gzip += gzip_size(path)
        rows.append({"f": name, "box": [round(v, COORD_DECIMALS) for v in boxes[cell]], "n": len(tiles[cell])})
    (MAP_DIR / STREETS_INDEX).write_text(
        json.dumps({"tiles": rows}, ensure_ascii=False, separators=(",", ":")).replace('},{"f"', '},\n{"f"') + "\n", "utf-8"
    )
    return (rows, total, total_gzip)


def gzip_size(path: pathlib.Path) -> int:
    """Measure a file's gzip size.

    Args:
        path: The file.

    Returns:
        Compressed size in bytes (level 9).
    """
    return len(gzip.compress(path.read_bytes(), 9))


def finish_polygons(polygons: list[Polygon], min_area_m2: float) -> list[Polygon]:
    """Round polygons, drop the degenerate rings and the parts below a size.

    Args:
        polygons: Simplified polygons.
        min_area_m2: Smallest part kept.

    Returns:
        Rounded, oriented polygons.
    """
    result: list[Polygon] = []
    for polygon in polygons:
        rings: list[Ring] = []
        for k, ring in enumerate(polygon):
            rounded: Ring = rounded_line(ring)
            if len(rounded) < 4 or rounded[0] != rounded[-1]:
                if k == 0:
                    break
                continue
            if k > 0 and abs(signed_area_m2(rounded)) < min_area_m2 / 4:
                continue
            rings.append(oriented(rounded, k == 0))
        if rings and polygon_area_m2(rings) >= min_area_m2:
            result.append(rings)
    return result


# --------------------------------------------------------------------------
# Boundaries
# --------------------------------------------------------------------------


def relation_members(element: JsonObject) -> tuple[list[tuple[int, str, list[Point]]], dict[str, Point]]:
    """Read the way and node members of a relation answered with out geom.

    Args:
        element: The relation element.

    Returns:
        ([(way id, role, points)], {role: point} for node members).
    """
    ways: list[tuple[int, str, list[Point]]] = []
    nodes: dict[str, Point] = {}
    for member in element.get("members", []):
        if member.get("type") == "way" and member.get("geometry"):
            points: list[Point] = [(float(g["lon"]), float(g["lat"])) for g in member["geometry"] if g]
            ways.append((int(member["ref"]), str(member.get("role") or "outer"), points))
        elif member.get("type") == "node" and "lat" in member:
            nodes.setdefault(str(member.get("role") or ""), (float(member["lon"]), float(member["lat"])))
    return (ways, nodes)


def build_boundaries(departments_answer: JsonObject, communes_answer: JsonObject) -> JsonObject:
    """Build the departement, commune and union outline polygons with shared borders kept identical.

    Args:
        departments_answer: Overpass answer with the 4 departement relations.
        communes_answer: Overpass answer with the commune relations of 92, 93 and 94.

    Returns:
        {"departments": [(dep, name, polygons)], "communes": [(insee, dep, name, polygons, label point, population,
        postcodes)], "outline": polygons, "stats": {...}}; postcodes are the commune's own (OSM postal_code, ";" split).
    """
    relations: list[tuple[str, JsonObject]] = [("dep", e) for e in departments_answer["elements"] if e["type"] == "relation"]
    relations += [("commune", e) for e in communes_answer["elements"] if e["type"] == "relation"]
    raw_ways: dict[int, list[Point]] = {}
    member_lists: list[tuple[str, JsonObject, list[tuple[int, str, list[Point]]], dict[str, Point]]] = []
    for level, element in relations:
        ways: list[tuple[int, str, list[Point]]]
        nodes: dict[str, Point]
        ways, nodes = relation_members(element)
        for way_id, role, points in ways:
            raw_ways[way_id] = points
        member_lists.append((level, element, ways, nodes))
    protected: set[Point] = set()
    for points in raw_ways.values():
        protected.add(points[0])
        protected.add(points[-1])
    simple_ways: dict[int, list[Point]] = {
        way_id: simplify_protected(points, protected, BORDER_TOLERANCE_M) for way_id, points in raw_ways.items()
    }
    raw_vertices: int = sum(len(p) for p in raw_ways.values())
    kept_vertices: int = sum(len(p) for p in simple_ways.values())
    departments: list[tuple[str, str, list[Polygon]]] = []
    communes: list[tuple[str, str, str, list[Polygon], Point, int, list[str]]] = []
    dep_way_count: collections.Counter[int] = collections.Counter()
    problems: list[str] = []
    for level, element, ways, nodes in member_lists:
        tags: dict[str, str] = element.get("tags") or {}
        code: str = tags.get("ref:INSEE", "")
        name: str = tags.get("name", code)
        outers: list[Ring]
        inners: list[Ring]
        open_outer: int
        open_inner: int
        outers, open_outer = join_lines([simple_ways[w] for w, role, _ in ways if role != "inner"])
        inners, open_inner = join_lines([simple_ways[w] for w, role, _ in ways if role == "inner"])
        if open_outer or open_inner:
            problems.append(f"{name}: {open_outer + open_inner} ring pieces did not close")
        polygons: list[Polygon] = finish_polygons(polygons_from_rings(outers, inners), 1.0)
        if not polygons:
            problems.append(f"{name}: no polygon")
            continue
        if level == "dep":
            departments.append((code, name, polygons))
            for way_id, role, _ in ways:
                if role != "inner":
                    dep_way_count[way_id] += 1
        else:
            label: Point | None = nodes.get("label") or nodes.get("admin_centre")
            if label is None or not any(in_polygon(label, p) for p in polygons):
                label = representative_point(polygons[0])
            population: int = int(tags["population"]) if tags.get("population", "").isdigit() else 0
            postcodes: list[str] = sorted({c.strip() for c in tags.get("postal_code", "").split(";") if c.strip()})
            communes.append((code, code[:2], name, polygons, round_point(label), population, postcodes))
    outline_rings: list[Ring]
    open_outline: int
    outline_rings, open_outline = join_lines([simple_ways[w] for w, count in dep_way_count.items() if count == 1])
    if open_outline:
        problems.append(f"union outline: {open_outline} pieces did not close")
    outline: list[Polygon] = finish_polygons(polygons_from_rings(outline_rings, []), 1.0)
    departments.sort()
    communes.sort()
    return {
        "departments": departments, "communes": communes, "outline": outline,
        "stats": {"rawVertices": raw_vertices, "keptVertices": kept_vertices, "ways": len(raw_ways), "problems": problems},
    }


# --------------------------------------------------------------------------
# Base layers
# --------------------------------------------------------------------------


def element_polygons(element: JsonObject) -> list[Polygon]:
    """Turn a closed way or a multipolygon relation into polygons.

    Args:
        element: A way or relation answered with out geom.

    Returns:
        Its polygons in lon/lat (unsimplified); empty when the shape does not close.
    """
    if element["type"] == "way":
        points: list[Point] = [(float(g["lon"]), float(g["lat"])) for g in element.get("geometry", []) if g]
        if len(points) >= 4 and points[0] == points[-1]:
            return [[oriented(points, True)]]
        return []
    ways: list[tuple[int, str, list[Point]]] = relation_members(element)[0]
    outers: list[Ring] = join_lines([p for _, role, p in ways if role != "inner"])[0]
    inners: list[Ring] = join_lines([p for _, role, p in ways if role == "inner"])[0]
    return polygons_from_rings(outers, inners)


def water_kind(tags: dict[str, str]) -> str:
    """Name the kind of a water area with the words of water.json.

    Args:
        tags: OSM tags.

    Returns:
        river, canal, basin or lake.
    """
    water: str = tags.get("water", "")
    if water in ("river", "stream", "oxbow") or tags.get("waterway") == "riverbank":
        return "river"
    if water == "canal":
        return "canal"
    if water in ("basin", "reservoir") or tags.get("landuse") in ("basin", "reservoir"):
        return "basin"
    return "lake"


def green_kind(tags: dict[str, str]) -> str | None:
    """Name the kind of a green area with the words of green.json.

    Args:
        tags: OSM tags.

    Returns:
        park, garden, wood, cemetery or sport; None for a place left out (a private garden).
    """
    leisure: str = tags.get("leisure", "")
    landuse: str = tags.get("landuse", "")
    if landuse in ("forest",) or tags.get("natural") == "wood":
        return "wood"
    if landuse == "cemetery" or tags.get("amenity") == "grave_yard":
        return "cemetery"
    if leisure == "golf_course":
        return "sport"
    if leisure == "garden":
        if tags.get("access") in ("private", "no") or tags.get("garden:type") == "residential":
            return None
        return "garden"
    if leisure in ("park", "nature_reserve") or landuse == "recreation_ground":
        return "park"
    return None


def build_areas(
    answers: list[JsonObject], kind_of: str, tolerance_m: float, min_area_m2: float,
    paris: BandIndex, greater: BandIndex, box: tuple[float, float, float, float], drop_mostly_in_paris: bool,
) -> tuple[list[str], collections.Counter[str]]:
    """Build the water or green features outside Paris and inside the union outline.

    Args:
        answers: Overpass answers (one per tile; a shape in two tiles is used once).
        kind_of: "water" or "green".
        tolerance_m: Douglas-Peucker tolerance.
        min_area_m2: Smallest polygon kept.
        paris: Index of the Paris outline (Paris has its own layer).
        greater: Index of the union outline; a shape with no vertex inside it (water) or whose inside point is
            outside it (green) is left out.
        box: Clip rectangle (west, south, east, north).
        drop_mostly_in_paris: Drop a feature whose representative point is in Paris (green); otherwise only
            a feature with every vertex in Paris is dropped (water, whose rivers cross the city edge).

    Returns:
        (serialised features, counts by kind and by reason left out).
    """
    lines: list[str] = []
    counts: collections.Counter[str] = collections.Counter()
    seen: set[str] = set()
    elements: list[JsonObject] = [element for answer in answers for element in answer["elements"]]
    for element in elements:
        key: str = f"{element['type']}{element['id']}"
        if key in seen or element["type"] not in ("way", "relation"):
            continue
        seen.add(key)
        tags: dict[str, str] = element.get("tags") or {}
        kind: str | None = water_kind(tags) if kind_of == "water" else green_kind(tags)
        if kind is None:
            counts["left out: private garden"] += 1
            continue
        if kind_of == "water" and tags.get("water") in ("fountain", "pool", "wastewater", "moat"):
            counts["left out: fountain/pool"] += 1
            continue
        polygons: list[Polygon] = element_polygons(element)
        if not polygons:
            counts["left out: does not close"] += 1
            continue
        clipped: list[Polygon] = []
        for polygon in polygons:
            exterior: Ring = clip_ring_to_box(polygon[0], box)
            if not exterior:
                continue
            holes: list[Ring] = [h for h in (clip_ring_to_box(hole, box) for hole in polygon[1:]) if h]
            simple: Polygon = [simplify_protected(ring, set(), tolerance_m) for ring in [exterior] + holes]
            clipped.append(simple)
        kept: list[Polygon] = finish_polygons(clipped, min_area_m2)
        if not kept:
            counts["left out: too small"] += 1
            continue
        if drop_mostly_in_paris:
            inside: Point = representative_point(kept[0])
            if paris.contains(inside):
                counts["left out: in Paris"] += 1
                continue
            if not greater.contains(inside):
                counts["left out: outside the 4 departements"] += 1
                continue
        else:
            if all(paris.contains(p) for polygon in kept for p in polygon[0]):
                counts["left out: in Paris"] += 1
                continue
            if not any(greater.contains(p) for polygon in kept for p in polygon[0]):
                counts["left out: outside the 4 departements"] += 1
                continue
        properties: JsonObject = {"name": tags.get("name", ""), "kind": kind, "osm": key}
        lines.append(feature_line(properties, polygon_geometry(kept)))
        counts[kind] += 1
    return (lines, counts)


def road_name(tags: dict[str, str]) -> str:
    """Pick the name shown along a road.

    Args:
        tags: OSM tags of the way.

    Returns:
        The name, the ref of a motorway or trunk without a name, or "".
    """
    name: str = tags.get("name", "").strip()
    if name:
        return name
    if tags.get("highway", "").removesuffix("_link") in REF_NAMED_HIGHWAYS:
        return tags.get("ref", "").replace(";", " / ").strip()
    return ""


def chain_lines(lines: list[list[Point]]) -> list[list[Point]]:
    """Join lines of the same road that meet end to end, where exactly two of them meet.

    Args:
        lines: Polylines of one road (same class and name).

    Returns:
        Fewer, longer polylines.
    """
    ends: collections.Counter[Point] = collections.Counter()
    for line in lines:
        ends[line[0]] += 1
        ends[line[-1]] += 1
    pending: list[list[Point]] = list(lines)
    result: list[list[Point]] = []
    while pending:
        current: list[Point] = pending.pop()
        grown: bool = True
        while grown:
            grown = False
            for i, other in enumerate(pending):
                if current[-1] == other[0] and ends[other[0]] == 2:
                    current = current + other[1:]
                elif current[-1] == other[-1] and ends[other[-1]] == 2:
                    current = current + list(reversed(other))[1:]
                elif current[0] == other[-1] and ends[other[-1]] == 2:
                    current = other + current[1:]
                elif current[0] == other[0] and ends[other[0]] == 2:
                    current = list(reversed(other)) + current[1:]
                else:
                    continue
                if current[0] == current[-1]:
                    pending.pop(i)
                    break
                pending.pop(i)
                grown = True
                break
        result.append(current)
    return result


def build_roads(
    answers: list[JsonObject], paris: BandIndex, greater: BandIndex,
) -> tuple[list[str], collections.Counter[str]]:
    """Build the road lines outside Paris and inside the union outline.

    Args:
        answers: Overpass answers with highway ways.
        paris: Index of the Paris outline (Paris has its own roads).
        greater: Index of the union outline.

    Returns:
        (serialised features, counts).
    """
    groups: dict[tuple[int, str], list[list[Point]]] = collections.defaultdict(list)
    counts: collections.Counter[str] = collections.Counter()
    seen: set[int] = set()
    for answer in answers:
        for element in answer["elements"]:
            if element["type"] != "way" or element["id"] in seen:
                continue
            seen.add(element["id"])
            tags: dict[str, str] = element.get("tags") or {}
            road_class: int | None = ROAD_CLASSES.get(tags.get("highway", ""))
            if road_class is None:
                continue
            if tags.get("tunnel", "no") not in ("no", "") or tags.get("area") == "yes":
                counts["left out: tunnel or area"] += 1
                continue
            points: list[Point] = [(float(g["lon"]), float(g["lat"])) for g in element.get("geometry", []) if g]
            if len(points) < 2:
                continue
            for piece in clip_line(points, paris, False):
                for inside in clip_line(piece, greater, True):
                    groups[(road_class, road_name(tags))].append(inside)
            counts[f"ways c{road_class}"] += 1
    lines: list[str] = []
    for (road_class, name), pieces in sorted(groups.items()):
        for chain in chain_lines(pieces):
            simple: list[Point] = rounded_line(douglas_peucker(chain, ROAD_TOLERANCE_M))
            if len(simple) < 2:
                continue
            lines.append(feature_line({"c": road_class, "nm": name}, {"type": "LineString", "coordinates": line_coords(simple)}))
            counts[f"features c{road_class}"] += 1
    return (lines, counts)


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


def sources_section(meta: JsonObject) -> str:
    """Write the SOURCES.md section about the OpenStreetMap files.

    Args:
        meta: Dates, queries, counts and sizes gathered during the build.

    Returns:
        The Markdown text, markers included.
    """
    files: dict[str, JsonValue] = meta["files"]
    rows: list[str] = [
        f"| {name} | {info['what']} | {info['features']} | {info['bytes']} | {info['gzip']} |" for name, info in files.items()
    ]
    queries: list[str] = [
        f"- `{name}` ({meta['endpoints'][name]}, data as of {meta['bases'][name]}):\n\n      {query}\n"
        for name, query in meta["queries"].items()
    ]
    counts: dict[str, JsonValue] = meta["counts"]
    count_lines: list[str] = [f"- {name}: " + ", ".join(f"{k} {v}" for k, v in sorted(c.items())) for name, c in counts.items()]
    problems: list[str] = meta["problems"] or ["none"]
    return "\n".join([
        SOURCES_BEGIN,
        "",
        "## OpenStreetMap layers for the inner ring (92, 93, 94)",
        "",
        "Not every file in this folder comes from the City of Paris: the files below are derived from",
        "[OpenStreetMap](https://www.openstreetmap.org/) data, read through public Overpass API",
        "instances (listed with each query below), and written by `tools/build_greater_map.py`.",
        "",
        "Attribution to display on the map: **© OpenStreetMap contributors**. Licence: Open Database",
        "License (ODbL) 1.0, https://opendatacommons.org/licenses/odbl/1-0/ ; these files are derived",
        "databases and are themselves available under the ODbL. See https://www.openstreetmap.org/copyright",
        "",
        f"- OSM data as of (Overpass `timestamp_osm_base`, latest of the answers): {meta['osmBase']}",
        f"- Fetched: {meta['fetched']}",
        "",
        "| File | What | Features | Bytes | Gzipped |",
        "|---|---|---|---|---|",
        *rows,
        "",
        "### What was done to the data",
        "",
        "- Departements: the admin_level 6 relations with `ref:INSEE` 75, 92, 93, 94. Communes: the",
        "  admin_level 8 relations whose `ref:INSEE` starts with 92, 93 or 94. Paris keeps its 20",
        "  arrondissements from the City of Paris (arrondissements.json); OSM's Paris is used only in",
        "  departments.json and for the union outline.",
        f"- Borders: Douglas-Peucker at {BORDER_TOLERANCE_M:g} m, way by way, keeping every vertex where two",
        "  border ways meet, so a border shared by two departements or communes is the same line in",
        "  every file. The union outline (greater-outline.json) is made of the departement border ways",
        "  that belong to one departement only.",
        f"- Border vertices: {meta['border']['rawVertices']} in OSM, {meta['border']['keptVertices']} kept"
        f" ({meta['border']['ways']} ways).",
        "- Roads: highway motorway, trunk, primary (class c 1), their links, secondary and tertiary",
        f"  (c 2){meta['minorNote']}. Tunnels and highway areas are left out (the Paris file keeps",
        "  ground-level lines only). Lines are cut at the Paris outline (paris-outline.json, the City",
        "  of Paris layer draws the city) and at the union outline, ways of the same class and name",
        f"  are joined end to end where exactly two meet, then simplified at {ROAD_TOLERANCE_M:g} m. `nm` is the",
        "  OSM name, or the ref of a motorway or trunk without a name (for example A86), else \"\".",
        "- Water: natural=water, waterway=riverbank, landuse basin|reservoir (fountains, pools and moats",
        f"  left out), simplified at {WATER_TOLERANCE_M:g} m, parts under {WATER_MIN_AREA_M2:g} m² dropped. A shape with every",
        "  vertex inside Paris is left out (water.json draws it); the Seine and the canals that cross",
        "  the city edge are kept whole and overlap the Paris layer by a little, in the same colour.",
        "- Green: leisure park|garden|nature_reserve|golf_course, landuse forest|cemetery|recreation_ground,",
        "  natural=wood, amenity=grave_yard; private gardens (access private/no, garden:type residential)",
        f"  left out; simplified at {GREEN_TOLERANCE_M:g} m, parts under {GREEN_MIN_AREA_M2:g} m² dropped; a shape whose",
        "  inside point is in Paris is left out (green.json draws it). Kinds: wood (forest, wood),",
        "  cemetery, sport (golf), garden, park (park, nature reserve, recreation ground).",
        "- Water and green are asked by box (two and four tiles over the union outline). A water shape with no",
        "  vertex inside the union outline, or a green shape whose inside point is outside it, is left",
        "  out. Shapes are clipped to the box of the union outline plus about 1 km, not to the outline",
        "  itself, so a wood or a river that crosses into 77, 78, 91 or 95 shows a little past it.",
        "- Commune labels: the relation's `label` member node, else its `admin_centre` node, when it",
        "  lies inside the commune; otherwise a point inside the polygon. rank 1 for a population",
        "  (OSM `population` tag) of at least 50000, else 2.",
        "- Output: WGS84 lon/lat rounded to 5 decimals, exterior rings counter-clockwise, one feature",
        "  per line.",
        "",
        "### Counts",
        "",
        *count_lines,
        "",
        "Problems found while assembling the borders: " + "; ".join(problems) + ".",
        "",
        "### Queries",
        "",
        *queries,
        SOURCES_END,
    ])


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------


def load_paris_outline() -> list[Ring]:
    """Read the City of Paris outline.

    Args:
        None.

    Returns:
        Its rings as lists of points.
    """
    collection: JsonObject = json.loads(PARIS_OUTLINE_PATH.read_text("utf-8"))
    rings: list[Ring] = []
    for feature in collection["features"]:
        geometry: JsonObject = feature["geometry"]
        polygons: list[JsonValue] = [geometry["coordinates"]] if geometry["type"] == "Polygon" else geometry["coordinates"]
        for polygon in polygons:
            for ring in polygon:
                rings.append([(float(x), float(y)) for x, y in ring])
    return rings


def main() -> None:
    """Fetch, build and write the OpenStreetMap layers of the inner ring.

    Args:
        None (reads command-line options).

    Returns:
        None.
    """
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--raw-dir", type=pathlib.Path, required=True, help="folder for the raw Overpass answers")
    parser.add_argument("--refresh", action="store_true", help="ask Overpass again even when answers are cached")
    parser.add_argument(
        "--endpoint", default=ENDPOINT, help=f"Overpass interpreter URL for new answers (default {ENDPOINT}; also {ENDPOINT_FR})"
    )
    parser.add_argument("--minor-roads", action="store_true", help="also fetch and draw residential streets (class 3)")
    args: argparse.Namespace = parser.parse_args()
    args.raw_dir.mkdir(parents=True, exist_ok=True)
    queries: dict[str, str] = build_queries(args.minor_roads)
    answers: dict[str, JsonObject] = {name: cached_query(name, q, args.raw_dir, args.refresh, args.endpoint) for name, q in queries.items()}
    bases: list[str] = sorted(str(a.get("osm3s", {}).get("timestamp_osm_base", "")) for a in answers.values())
    fetched: list[str] = sorted(str(a.get("fetched", "")) for a in answers.values())
    endpoints: dict[str, str] = {name: str(a.get("endpoint", ENDPOINT)) for name, a in answers.items()}

    boundaries: JsonObject = build_boundaries(answers["departments"], answers["communes"])
    found: list[str] = [dep for dep, _, _ in boundaries["departments"]]
    if found != list(DEPARTMENTS):
        raise SystemExit(f"expected departements {DEPARTMENTS}, got {found}")
    if len(boundaries["outline"]) != 1:
        log(f"warning: the union outline has {len(boundaries['outline'])} parts")
    sizes: dict[str, JsonValue] = {}
    dep_lines: list[str] = [
        feature_line({"dep": dep, "name": name}, polygon_geometry(polygons)) for dep, name, polygons in boundaries["departments"]
    ]
    commune_lines: list[str] = [
        feature_line({"name": name, "dep": dep, "insee": insee, "postcodes": postcodes}, polygon_geometry(polygons))
        for insee, dep, name, polygons, _, _, postcodes in boundaries["communes"]
    ]
    outline_lines: list[str] = [
        feature_line({"name": "Paris et petite couronne", "deps": "75,92,93,94"}, polygon_geometry(boundaries["outline"]))
    ]
    label_rows: list[JsonObject] = [
        {"t": "commune", "name": name, "lon": label[0], "lat": label[1], "rank": 1 if population >= 50_000 else 2, "dep": dep}
        for _, dep, name, _, label, population, _ in boundaries["communes"]
    ]

    paris: BandIndex = BandIndex(load_paris_outline())
    greater_rings: list[Ring] = [ring for polygon in boundaries["outline"] for ring in polygon]
    greater: BandIndex = BandIndex(greater_rings)
    box: tuple[float, float, float, float] = (
        greater.west - CLIP_MARGIN_DEG, greater.south - CLIP_MARGIN_DEG, greater.east + CLIP_MARGIN_DEG, greater.north + CLIP_MARGIN_DEG,
    )
    road_lines: list[str]
    road_counts: collections.Counter[str]
    road_lines, road_counts = build_roads([answers["roads"]], paris, greater)
    street_rows: list[JsonObject] = []
    street_bytes: int = 0
    street_gzip: int = 0
    if args.minor_roads:
        street_lines: list[str]
        street_counts: collections.Counter[str]
        street_lines, street_counts = build_roads([answers["minor-roads"]], paris, greater)
        road_counts.update(street_counts)
        street_rows, street_bytes, street_gzip = write_street_tiles(street_lines)
        log(f"wrote {len(street_rows)} street tiles: {len(street_lines)} lines, {street_bytes} bytes, {street_gzip} gzipped")
    water_lines: list[str]
    water_counts: collections.Counter[str]
    water_answers: list[JsonObject] = [answers[f"water-{n}"] for n in range(1, len(AREA_TILES) + 1)]
    green_answers: list[JsonObject] = [answers[f"green-{n}"] for n in range(1, len(GREEN_TILES) + 1)]
    water_lines, water_counts = build_areas(water_answers, "water", WATER_TOLERANCE_M, WATER_MIN_AREA_M2, paris, greater, box, False)
    green_lines: list[str]
    green_counts: collections.Counter[str]
    green_lines, green_counts = build_areas(green_answers, "green", GREEN_TOLERANCE_M, GREEN_MIN_AREA_M2, paris, greater, box, True)

    outputs: list[tuple[str, str, int, str | None, list[str] | None]] = [
        ("departments.json", "departement outlines 75, 92, 93, 94 (dep, name)", len(dep_lines), None, dep_lines),
        ("communes.json", "communes of 92, 93, 94 (name, dep, insee, postcodes)", len(commune_lines), None, commune_lines),
        ("greater-outline.json", "union of the 4 departements (name, deps)", 1, None, outline_lines),
        ("greater-roads.json", "roads outside Paris (c, nm), as roads.json", len(road_lines), None, road_lines),
        ("greater-water.json", "water outside Paris (name, kind, osm), as water.json", len(water_lines), None, water_lines),
        ("greater-green.json", "green areas outside Paris (name, kind, osm), as green.json", len(green_lines), None, green_lines),
        ("greater-labels.json", "commune label points (t commune, name, lon, lat, rank, dep), as labels.json", len(label_rows), "rows", None),
    ]
    for name, what, count, mode, lines in outputs:
        path: pathlib.Path = MAP_DIR / name
        if mode == "rows":
            rows: list[str] = [json.dumps(row, ensure_ascii=False, separators=(",", ":")) for row in label_rows]
            path.write_text("[\n" + ",\n".join(rows) + "\n]\n", "utf-8")
        else:
            write_collection(path, lines or [])
        sizes[name] = {"what": what, "features": count, "bytes": path.stat().st_size, "gzip": gzip_size(path)}
        log(f"wrote {name}: {count} features, {path.stat().st_size} bytes, {gzip_size(path)} gzipped")
    if street_rows:
        index_path: pathlib.Path = MAP_DIR / STREETS_INDEX
        sizes[STREETS_INDEX] = {
            "what": "index of the residential street tiles (f, box, n)", "features": len(street_rows),
            "bytes": index_path.stat().st_size, "gzip": gzip_size(index_path),
        }
        sizes["greater-streets-C-R.json"] = {
            "what": f"residential streets (c 3), {len(street_rows)} tiles, as roads.json; loaded only in view from zoom 13",
            "features": sum(int(row["n"]) for row in street_rows), "bytes": street_bytes, "gzip": street_gzip,
        }

    communes_by_dep: collections.Counter[str] = collections.Counter(dep for _, dep, _, _, _, _, _ in boundaries["communes"])
    meta: JsonObject = {
        "osmBase": bases[-1] if bases else "", "fetched": fetched[-1] if fetched else "",
        "queries": queries, "endpoints": endpoints, "files": sizes, "bases": {
            name: str(a.get("osm3s", {}).get("timestamp_osm_base", "")) for name, a in answers.items()
        }, "border": boundaries["stats"], "problems": boundaries["stats"]["problems"],
        "minorNote": "; residential, unclassified and living_street (c 3) are not in greater-roads.json:\n"
        f"  they are cut into tiles of {STREET_TILE_DEG[0]:g} x {STREET_TILE_DEG[1]:g} degrees (greater-streets-C-R.json, a line in the"
        " tile\n  of the middle of its box; greater-streets.json lists each tile's real box), which the map loads\n"
        "  only when they are in view from zoom 13" if args.minor_roads
        else "; residential, unclassified and living_street are left out for size\n  (with them, --minor-roads,"
        " they are written as street tiles, greater-streets-C-R.json)",
        "counts": {
            "communes by departement": dict(communes_by_dep), "roads": dict(road_counts),
            "water": dict(water_counts), "green": dict(green_counts),
        },
    }
    write_sources_section(sources_section(meta))
    log(json.dumps({"counts": meta["counts"], "problems": meta["problems"], "border": boundaries["stats"]}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
