#!/usr/bin/env python3
"""Build the walking network of Paris and the inner ring (92, 93, 94) that js/walk-route.js routes on.

Inputs:

* data/map/roads.json: the street centre lines of Paris (Ville de Paris open data, ODbL), whose junction points are
  shared by the streets that meet there;
* data/map/paris-outline.json: the outline of the City of Paris, where the two sources meet;
* the raw OpenStreetMap answers that tools/build_greater_map.py caches in its --raw-dir (roads.json for the main
  roads, minor-roads.json for the residential streets, both "out geom" with node ids; ODbL). The published
  greater-roads.json and greater-streets-*.json cannot be used: they are simplified per line, which dropped most
  junction vertices (about two thirds of their line ends touch no other line), so their streets do not meet.

Output: data/map/walk-net.json, one compact graph:

    {"v": 1, "scale": 100000, "origin": [lon, lat], "names": [...], "nodes": [...], "edges": [...]}

* coordinates are integers of 1e-5 degree (about 1.1 m north-south, 0.7 m east-west);
* nodes are the junctions and dead ends, sorted along a Morton curve, as flat (lon, lat) pairs, each pair the
  difference from the previous node (the first from origin);
* edges are flat groups (da, db, name, k, dx1, dy1, ..., dxk, dyk): the start node as the difference from the
  previous edge's start (edges are sorted by start), the end node as the difference from the start node, the index
  of the street name in names, and the k shape points between the two nodes, each the difference from the point
  before it (the first from the start node).

What is kept: in Paris every line of roads.json but the Boulevard Périphérique; outside Paris every OSM way of
the two answers that a pedestrian may use (no motorway or motorway link, no foot=no, access=no or motorroad=yes,
no tunnel but building passages, no area), cut at the Paris outline. Shape points between junctions are simplified
(Douglas-Peucker, SIMPLIFY_M). The two sources are stitched at the border: every point where an OSM way leaves
Paris is joined to the nearest street of the other source within STITCH_BORDER_M, and every dead end of either
source within BORDER_ZONE_M of the outline to the nearest one within STITCH_M (that street is split there).
Only the largest connected piece is kept (the other pieces are gated estates, islands of streets joined to the rest
by footways the network lacks, and the like), so a place is never snapped onto a piece it cannot leave.

Usage (isolated mode, because the OSM answers are downloaded data):

    python3 -I tools/build_walk_net.py --raw-dir /path/to/raw
"""

import argparse
import collections
import gzip
import json
import math
import pathlib
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import build_greater_map  # noqa: E402  (the Overpass cache and the area query of the map build)

ROOT: pathlib.Path = pathlib.Path(__file__).resolve().parent.parent
MAP_DIR: pathlib.Path = ROOT / "data" / "map"
PARIS_ROADS: pathlib.Path = MAP_DIR / "roads.json"
PARIS_OUTLINE: pathlib.Path = MAP_DIR / "paris-outline.json"
OUTPUT: pathlib.Path = MAP_DIR / "walk-net.json"
OSM_ANSWERS: tuple[str, ...] = ("roads.json", "minor-roads.json")
# Walkways asked by this script (cached in the raw folder as walk-paths.json): pedestrian streets, and footways,
# paths and steps that carry a name (promenades, park alleys, the walkways of La Défense). Unnamed footways are left
# out: most are pavements or crossings drawn beside a street already in the network (52 000 ways).
PATHS_QUERY_NAME: str = "walk-paths"
PATHS_SELECTOR: str = 'way["highway"="pedestrian"](area.a);way["highway"~"^(footway|path|steps)$"]["name"](area.a);'

SCALE: int = 100_000
M_PER_DEG_LAT: float = 111_132.0
M_PER_DEG_LON: float = 111_320.0 * math.cos(math.radians(48.85))
SIMPLIFY_M: float = 2.0
STITCH_M: float = 15.0
STITCH_BORDER_M: float = 30.0
BORDER_ZONE_M: float = 30.0
CELL_DEG: float = 0.002
VERTEX_SNAP_M: float = 1.0

SKIPPED_PARIS_NAMES: frozenset[str] = frozenset({"Boulevard Périphérique"})
NOT_WALKABLE_HIGHWAYS: frozenset[str] = frozenset({"motorway", "motorway_link", "construction", "proposed"})
NAME_FROM_REF: frozenset[str] = frozenset({"trunk", "trunk_link"})


def log(message: str) -> None:
    """Print a progress line on standard error.

    Args:
        message: The line.

    Returns:
        None.
    """
    print(message, file=sys.stderr, flush=True)


def quantize(lon: float, lat: float) -> tuple[int, int]:
    """Round a point to integers of 1/SCALE degree.

    Args:
        lon: Longitude in degrees.
        lat: Latitude in degrees.

    Returns:
        (lon, lat) as integers.
    """
    return (round(lon * SCALE), round(lat * SCALE))


def metres(a: tuple[int, int], b: tuple[int, int]) -> float:
    """Measure the distance between two quantized points.

    Args:
        a: First point (quantized lon, lat).
        b: Second point.

    Returns:
        The distance in metres (equirectangular, good to a few millimetres at this scale).
    """
    return math.hypot((a[0] - b[0]) * M_PER_DEG_LON / SCALE, (a[1] - b[1]) * M_PER_DEG_LAT / SCALE)


def segment_gap(p: tuple[int, int], a: tuple[int, int], b: tuple[int, int]) -> tuple[float, float]:
    """Find the point of a segment nearest to a point.

    Args:
        p: The point (quantized).
        a: Start of the segment.
        b: End of the segment.

    Returns:
        (distance in metres, share t of the way from a to b of the nearest point).
    """
    ax: float = (a[0] - p[0]) * M_PER_DEG_LON / SCALE
    ay: float = (a[1] - p[1]) * M_PER_DEG_LAT / SCALE
    dx: float = (b[0] - a[0]) * M_PER_DEG_LON / SCALE
    dy: float = (b[1] - a[1]) * M_PER_DEG_LAT / SCALE
    span: float = dx * dx + dy * dy
    t: float = 0.0 if span == 0.0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / span))
    return (math.hypot(ax + t * dx, ay + t * dy), t)


def douglas_peucker(points: list[tuple[int, int]], tolerance_m: float) -> list[tuple[int, int]]:
    """Simplify a polyline, keeping its two ends.

    Args:
        points: The polyline (quantized).
        tolerance_m: Largest distance in metres a removed vertex may lie from the result.

    Returns:
        The kept vertices, in order.
    """
    if len(points) < 3:
        return list(points)
    keep: list[bool] = [False] * len(points)
    keep[0] = True
    keep[-1] = True
    stack: list[tuple[int, int]] = [(0, len(points) - 1)]
    while stack:
        first: int
        last: int
        first, last = stack.pop()
        worst: float = -1.0
        worst_at: int = -1
        for i in range(first + 1, last):
            gap: float = segment_gap(points[i], points[first], points[last])[0]
            if gap > worst:
                worst = gap
                worst_at = i
        if worst > tolerance_m:
            keep[worst_at] = True
            stack.append((first, worst_at))
            stack.append((worst_at, last))
    return [p for p, kept in zip(points, keep) if kept]


class Outline:
    """The rings of the Paris outline, for inside tests, crossings and distances."""

    def __init__(self, rings: list[list[tuple[float, float]]]) -> None:
        """Keep the ring edges.

        Args:
            rings: Closed rings in lon/lat degrees (even-odd rule).

        Returns:
            None.
        """
        self.edges: list[tuple[float, float, float, float]] = [
            (ring[i][0], ring[i][1], ring[i + 1][0], ring[i + 1][1]) for ring in rings for i in range(len(ring) - 1)
        ]
        self.west: float = min(e[0] for e in self.edges)
        self.east: float = max(e[0] for e in self.edges)
        self.south: float = min(e[1] for e in self.edges)
        self.north: float = max(e[1] for e in self.edges)

    def contains(self, lon: float, lat: float) -> bool:
        """Tell whether a point lies inside the outline.

        Args:
            lon: Longitude in degrees.
            lat: Latitude in degrees.

        Returns:
            True when inside.
        """
        if lon < self.west or lon > self.east or lat < self.south or lat > self.north:
            return False
        inside: bool = False
        for x1, y1, x2, y2 in self.edges:
            if (y1 > lat) != (y2 > lat) and lon < (x2 - x1) * (lat - y1) / (y2 - y1) + x1:
                inside = not inside
        return inside

    def crossings(self, p: tuple[float, float], q: tuple[float, float]) -> list[float]:
        """Find where a segment crosses the outline.

        Args:
            p: Start of the segment (lon, lat).
            q: End of the segment.

        Returns:
            The sorted shares (0..1, exclusive) of the segment where it crosses an edge of the outline.
        """
        if max(p[0], q[0]) < self.west or min(p[0], q[0]) > self.east:
            return []
        if max(p[1], q[1]) < self.south or min(p[1], q[1]) > self.north:
            return []
        dx: float = q[0] - p[0]
        dy: float = q[1] - p[1]
        found: list[float] = []
        for x1, y1, x2, y2 in self.edges:
            if max(x1, x2) < min(p[0], q[0]) or min(x1, x2) > max(p[0], q[0]):
                continue
            if max(y1, y2) < min(p[1], q[1]) or min(y1, y2) > max(p[1], q[1]):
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
        return sorted(found)

    def near_box(self, point: tuple[int, int]) -> bool:
        """Tell whether a point lies within BORDER_ZONE_M of the outline's bounding box.

        Args:
            point: The point (quantized).

        Returns:
            True when it may lie near the outline.
        """
        margin_lon: float = BORDER_ZONE_M / M_PER_DEG_LON
        margin_lat: float = BORDER_ZONE_M / M_PER_DEG_LAT
        lon: float = point[0] / SCALE
        lat: float = point[1] / SCALE
        return self.west - margin_lon <= lon <= self.east + margin_lon and self.south - margin_lat <= lat <= self.north + margin_lat

    def distance(self, point: tuple[int, int]) -> float:
        """Measure the distance from a point to the outline.

        Args:
            point: The point (quantized).

        Returns:
            The distance in metres to the nearest edge.
        """
        return min(
            segment_gap(point, quantize(x1, y1), quantize(x2, y2))[0] for x1, y1, x2, y2 in self.edges
        )


def load_outline() -> Outline:
    """Read the City of Paris outline.

    Args:
        None.

    Returns:
        The outline.
    """
    collection: dict[str, list[dict[str, dict[str, list[list[list[float]]]]]]] = json.loads(PARIS_OUTLINE.read_text("utf-8"))
    rings: list[list[tuple[float, float]]] = []
    for feature in collection["features"]:
        geometry: dict[str, list[list[list[float]]]] = feature["geometry"]
        polygons: list[list[list[list[float]]]] = (
            [geometry["coordinates"]] if geometry["type"] == "Polygon" else geometry["coordinates"]
        )
        for polygon in polygons:
            for ring in polygon:
                rings.append([(float(x), float(y)) for x, y in ring])
    return Outline(rings)


class Network:
    """Lines of streets keyed by node, then cut at junctions into edges."""

    def __init__(self) -> None:
        """Start an empty network.

        Args:
            None.

        Returns:
            None.
        """
        self.points: dict[str, tuple[int, int]] = {}
        self.source: dict[str, str] = {}
        self.lines: list[tuple[list[str], int]] = []
        self.names: list[str] = [""]
        self.name_index: dict[str, int] = {"": 0}
        self.border: list[str] = []

    def name_id(self, name: str) -> int:
        """Find or add a street name.

        Args:
            name: The name ("" for none).

        Returns:
            Its index in names.
        """
        known: int | None = self.name_index.get(name)
        if known is not None:
            return known
        self.name_index[name] = len(self.names)
        self.names.append(name)
        return len(self.names) - 1

    def add_line(self, keys: list[str], name: str) -> None:
        """Add a street line given by its node keys (their points must be known).

        Args:
            keys: The node keys in order; repeated neighbours are dropped.
            name: The street name.

        Returns:
            None.
        """
        cleaned: list[str] = []
        for key in keys:
            if not cleaned or cleaned[-1] != key:
                cleaned.append(key)
        if len(cleaned) >= 2:
            self.lines.append((cleaned, self.name_id(name)))


def add_paris(network: Network) -> int:
    """Add the Paris street centre lines, junctions matched by their rounded coordinates.

    Args:
        network: The network to fill.

    Returns:
        The number of lines added.
    """
    collection: dict[str, list[dict[str, dict[str, object]]]] = json.loads(PARIS_ROADS.read_text("utf-8"))
    count: int = 0
    for feature in collection["features"]:
        properties: dict[str, object] = feature.get("properties") or {}
        name: str = str(properties.get("nm") or "").strip()
        if name in SKIPPED_PARIS_NAMES:
            continue
        geometry: dict[str, object] = feature["geometry"]
        coordinates: list[list[list[float]]] = (
            [geometry["coordinates"]] if geometry["type"] == "LineString" else geometry["coordinates"]
        )
        for line in coordinates:
            keys: list[str] = []
            for lon, lat in line:
                point: tuple[int, int] = quantize(lon, lat)
                key: str = f"p{point[0]},{point[1]}"
                network.points[key] = point
                network.source[key] = "paris"
                keys.append(key)
            network.add_line(keys, name)
            count += 1
    return count


def walkable(tags: dict[str, str]) -> bool:
    """Tell whether a pedestrian may walk along an OSM way.

    Args:
        tags: The way's tags.

    Returns:
        True for a way kept in the walking network.
    """
    if tags.get("highway", "") in NOT_WALKABLE_HIGHWAYS or tags.get("area") == "yes":
        return False
    if tags.get("foot") == "no" or tags.get("motorroad") == "yes":
        return False
    if tags.get("access") in ("no", "private") and tags.get("foot") not in ("yes", "designated", "permissive"):
        return False
    return tags.get("tunnel", "no") in ("no", "", "building_passage")


def osm_name(tags: dict[str, str]) -> str:
    """Pick the street name of an OSM way, as tools/build_greater_map.py does.

    Args:
        tags: The way's tags.

    Returns:
        The name, the ref of a trunk road without one, or "".
    """
    name: str = tags.get("name", "").strip()
    if name:
        return name
    if tags.get("highway", "") in NAME_FROM_REF:
        return tags.get("ref", "").replace(";", " / ").strip()
    return ""


def add_osm(network: Network, answers: list[dict[str, list[dict[str, object]]]], outline: Outline) -> collections.Counter[str]:
    """Add the OSM ways outside Paris, cut at the outline; junctions are the shared OSM nodes.

    Args:
        network: The network to fill.
        answers: Overpass answers ("out geom" ways with node ids).
        outline: The Paris outline.

    Returns:
        Counts of what was kept and left out.
    """
    counts: collections.Counter[str] = collections.Counter()
    seen: set[int] = set()
    border_count: int = 0
    for answer in answers:
        for element in answer["elements"]:
            if element.get("type") != "way" or element["id"] in seen:
                continue
            seen.add(int(element["id"]))
            tags: dict[str, str] = element.get("tags") or {}
            if not str(tags.get("highway", "")):
                continue
            if not walkable(tags):
                counts["ways left out: not walkable"] += 1
                continue
            ids: list[int] = element.get("nodes") or []
            geometry: list[dict[str, float] | None] = element.get("geometry") or []
            if len(ids) != len(geometry) or len(ids) < 2 or any(g is None for g in geometry):
                counts["ways left out: incomplete geometry"] += 1
                continue
            raw: list[tuple[float, float]] = [(float(g["lon"]), float(g["lat"])) for g in geometry if g]
            outside: bool = not outline.contains(*raw[0])
            name: str = osm_name(tags)
            current: list[str] = []
            for i, node_id in enumerate(ids):
                if i > 0:
                    for t in outline.crossings(raw[i - 1], raw[i]):
                        cut: tuple[int, int] = quantize(
                            raw[i - 1][0] + t * (raw[i][0] - raw[i - 1][0]), raw[i - 1][1] + t * (raw[i][1] - raw[i - 1][1])
                        )
                        border_count += 1
                        key: str = f"b{border_count}"
                        network.points[key] = cut
                        network.source[key] = "osm"
                        network.border.append(key)
                        if outside:
                            current.append(key)
                            network.add_line(current, name)
                            current = []
                        else:
                            current = [key]
                        outside = not outside
                if not outside:
                    continue
                node_key: str = f"o{node_id}"
                network.points[node_key] = quantize(*raw[i])
                network.source[node_key] = "osm"
                current.append(node_key)
            if len(current) >= 2:
                network.add_line(current, name)
            counts["ways kept"] += 1
    counts["border points"] = border_count
    return counts


class Graph:
    """Junction nodes and the edges between them, each with its shape and street name."""

    def __init__(self, network: Network) -> None:
        """Cut the network's lines at every junction (a node on two lines, or twice on one, or a line end).

        Args:
            network: The lines.

        Returns:
            None.
        """
        uses: collections.Counter[str] = collections.Counter()
        for keys, _ in network.lines:
            uses.update(keys)
            uses[keys[0]] += 1
            uses[keys[-1]] += 1
        self.points: dict[str, tuple[int, int]] = network.points
        self.source: dict[str, str] = network.source
        self.names: list[str] = network.names
        self.border: list[str] = network.border
        self.edges: list[tuple[str, str, int, list[tuple[int, int]]]] = []
        for keys, name in network.lines:
            start: int = 0
            for i in range(1, len(keys)):
                if i == len(keys) - 1 or uses[keys[i]] >= 2:
                    shape: list[tuple[int, int]] = douglas_peucker([network.points[k] for k in keys[start:i + 1]], SIMPLIFY_M)
                    self.edges.append((keys[start], keys[i], name, shape[1:-1]))
                    start = i

    def polyline(self, edge: int) -> list[tuple[int, int]]:
        """Give the whole line of an edge, ends included.

        Args:
            edge: Index of the edge.

        Returns:
            Its points from start to end.
        """
        a: str = self.edges[edge][0]
        b: str = self.edges[edge][1]
        shape: list[tuple[int, int]] = self.edges[edge][3]
        return [self.points[a]] + shape + [self.points[b]]

    def length(self, edge: int) -> float:
        """Measure an edge.

        Args:
            edge: Index of the edge.

        Returns:
            Its length in metres.
        """
        line: list[tuple[int, int]] = self.polyline(edge)
        return sum(metres(p, q) for p, q in zip(line, line[1:]))


def stitch(graph: Graph, outline: Outline) -> collections.Counter[str]:
    """Join the Paris streets and the OSM streets where they meet at the Paris outline.

    Every OSM border point is joined to the nearest point of a street of the other source within STITCH_BORDER_M (the
    way does go on into Paris), and every dead end within BORDER_ZONE_M of the outline within STITCH_M: that street
    is split there and a short nameless edge (or none, when the points coincide) joins the two.

    Args:
        graph: The graph, changed in place.
        outline: The Paris outline.

    Returns:
        Counts of the joins made and missed.
    """
    counts: collections.Counter[str] = collections.Counter()
    degree: collections.Counter[str] = collections.Counter()
    for a, b, _, _ in graph.edges:
        degree[a] += 1
        degree[b] += 1
    grid: dict[tuple[int, int], list[int]] = collections.defaultdict(list)
    cell: int = round(CELL_DEG * SCALE)
    for edge in range(len(graph.edges)):
        line: list[tuple[int, int]] = graph.polyline(edge)
        cells: set[tuple[int, int]] = set()
        for p, q in zip(line, line[1:]):
            for c in range(min(p[0], q[0]) // cell, max(p[0], q[0]) // cell + 1):
                for r in range(min(p[1], q[1]) // cell, max(p[1], q[1]) // cell + 1):
                    cells.add((c, r))
        for key in sorted(cells):
            grid[key].append(edge)
    candidates: list[str] = list(graph.border)
    for key, count in degree.items():
        if count == 1 and not key.startswith("b") and outline.near_box(graph.points[key]) and outline.distance(graph.points[key]) <= BORDER_ZONE_M:
            candidates.append(key)
    splits: dict[int, list[tuple[int, float, tuple[int, int], str]]] = collections.defaultdict(list)
    links: list[tuple[str, str]] = []
    for key in candidates:
        point: tuple[int, int] = graph.points[key]
        side: str = graph.source[key]
        best: tuple[float, int, int, float] | None = None
        col: int = point[0] // cell
        row: int = point[1] // cell
        for c in (col - 1, col, col + 1):
            for r in (row - 1, row, row + 1):
                for edge in grid.get((c, r), []):
                    if graph.source[graph.edges[edge][0]] == side:
                        continue
                    line = graph.polyline(edge)
                    for s in range(len(line) - 1):
                        gap: float
                        t: float
                        gap, t = segment_gap(point, line[s], line[s + 1])
                        if best is None or gap < best[0]:
                            best = (gap, edge, s, t)
        if best is None or best[0] > (STITCH_BORDER_M if key.startswith("b") else STITCH_M):
            counts["border points left unjoined" if key.startswith("b") else "dead ends left unjoined"] += 1
            continue
        hit: int = best[1]
        at: int = best[2]
        share: float = best[3]
        line = graph.polyline(hit)
        target: tuple[int, int] = (
            round(line[at][0] + share * (line[at + 1][0] - line[at][0])),
            round(line[at][1] + share * (line[at + 1][1] - line[at][1])),
        )
        if at == 0 and metres(target, line[0]) <= VERTEX_SNAP_M:
            links.append((key, graph.edges[hit][0]))
        elif at == len(line) - 2 and metres(target, line[-1]) <= VERTEX_SNAP_M:
            links.append((key, graph.edges[hit][1]))
        else:
            joint: str = f"j{len(links)}"
            graph.points[joint] = target
            graph.source[joint] = graph.source[graph.edges[hit][0]]
            splits[hit].append((at, share, target, joint))
            links.append((key, joint))
        counts["border points joined" if key.startswith("b") else "dead ends joined"] += 1
    replaced: list[tuple[str, str, int, list[tuple[int, int]]]] = []
    for edge, cuts in splits.items():
        start_key: str = graph.edges[edge][0]
        end_key: str = graph.edges[edge][1]
        name: int = graph.edges[edge][2]
        line = graph.polyline(edge)
        cuts.sort()
        pieces_start: str = start_key
        shape: list[tuple[int, int]] = []
        done: int = 0
        for s, _, target, joint in cuts:
            while done < s:
                done += 1
                shape.append(line[done])
            replaced.append((pieces_start, joint, name, shape))
            pieces_start = joint
            shape = []
        shape = line[done + 1:-1]
        replaced.append((pieces_start, end_key, name, shape))
    kept: list[tuple[str, str, int, list[tuple[int, int]]]] = [e for i, e in enumerate(graph.edges) if i not in splits]
    graph.edges = kept + replaced
    for key, other in links:
        if key != other:
            graph.edges.append((key, other, 0, []))
    return counts


def drop_islands(graph: Graph) -> collections.Counter[str]:
    """Keep only the largest connected piece of the network.

    Args:
        graph: The graph, changed in place.

    Returns:
        Counts of pieces kept and dropped, and the size of the largest piece.
    """
    parent: dict[str, str] = {}

    def find(key: str) -> str:
        """Find the representative of a node's piece.

        Args:
            key: The node.

        Returns:
            The representative node.
        """
        root: str = key
        while parent.get(root, root) != root:
            root = parent[root]
        while parent.get(key, key) != root:
            following: str = parent[key]
            parent[key] = root
            key = following
        return root

    for a, b, _, _ in graph.edges:
        ra: str = find(a)
        rb: str = find(b)
        if ra != rb:
            parent[ra] = rb
    total: collections.Counter[str] = collections.Counter()
    for edge, (a, _, _, _) in enumerate(graph.edges):
        total[find(a)] += graph.length(edge)
    counts: collections.Counter[str] = collections.Counter()
    largest: str = max(total, key=lambda root: total[root])
    counts["pieces dropped"] = len(total) - 1
    counts["km dropped"] = round((sum(total.values()) - total[largest]) / 1000)
    counts["km kept"] = round(total[largest] / 1000)
    graph.edges = [e for e in graph.edges if find(e[0]) == largest]
    return counts


def morton(point: tuple[int, int]) -> int:
    """Give a point's place on a Morton (Z-order) curve, so nodes close on the map get close numbers.

    Args:
        point: The point (quantized).

    Returns:
        The interleaved bits of its coordinates.
    """
    x: int = point[0] - 200_000
    y: int = point[1] - 4_850_000
    code: int = 0
    for bit in range(17):
        code |= ((x >> bit) & 1) << (2 * bit) | ((y >> bit) & 1) << (2 * bit + 1)
    return code


def encode(graph: Graph) -> dict[str, object]:
    """Write the graph in the compact form described at the top of this file.

    Args:
        graph: The graph.

    Returns:
        The JSON object.
    """
    used: list[str] = sorted({k for a, b, _, _ in graph.edges for k in (a, b)}, key=lambda k: (morton(graph.points[k]), k))
    number: dict[str, int] = {key: i for i, key in enumerate(used)}
    name_used: list[int] = sorted({e[2] for e in graph.edges} | {0})
    name_number: dict[int, int] = {old: new for new, old in enumerate(name_used)}
    origin: tuple[int, int] = graph.points[used[0]]
    nodes: list[int] = []
    last: tuple[int, int] = origin
    for key in used:
        point: tuple[int, int] = graph.points[key]
        nodes.extend((point[0] - last[0], point[1] - last[1]))
        last = point
    rows: list[tuple[int, int, int, list[tuple[int, int]]]] = []
    for a, b, name, shape in graph.edges:
        if number[a] <= number[b]:
            rows.append((number[a], number[b], name_number[name], shape))
        else:
            rows.append((number[b], number[a], name_number[name], list(reversed(shape))))
    rows.sort(key=lambda row: (row[0], row[1]))
    edges: list[int] = []
    previous: int = 0
    for a_number, b_number, name_index, shape in rows:
        edges.extend((a_number - previous, b_number - a_number, name_index, len(shape)))
        here: tuple[int, int] = graph.points[used[a_number]]
        for point in shape:
            edges.extend((point[0] - here[0], point[1] - here[1]))
            here = point
        previous = a_number
    return {
        "v": 1,
        "scale": SCALE,
        "origin": [origin[0], origin[1]],
        "names": [graph.names[old] for old in name_used],
        "nodes": nodes,
        "edges": edges,
    }


def main() -> None:
    """Build data/map/walk-net.json and print its counts and sizes.

    Args:
        None (reads command-line options).

    Returns:
        None.
    """
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--raw-dir", type=pathlib.Path, required=True, help="folder of tools/build_greater_map.py's raw Overpass answers")
    parser.add_argument("--refresh", action="store_true", help="ask Overpass again for the walkways even when cached")
    parser.add_argument("--endpoint", default=build_greater_map.ENDPOINT_FR, help="Overpass interpreter URL for the walkways")
    parser.add_argument("--output", type=pathlib.Path, default=OUTPUT, help=f"file to write (default {OUTPUT})")
    args: argparse.Namespace = parser.parse_args()
    started: float = time.time()
    outline: Outline = load_outline()
    network: Network = Network()
    paris_lines: int = add_paris(network)
    log(f"Paris: {paris_lines} lines")
    answers: list[dict[str, list[dict[str, object]]]] = []
    for name in OSM_ANSWERS:
        path: pathlib.Path = args.raw_dir / name
        if not path.exists():
            raise SystemExit(f"missing {path}: run tools/build_greater_map.py --raw-dir {args.raw_dir} --minor-roads first")
        answers.append(json.loads(path.read_text("utf-8")))
    query: str = "[out:json][timeout:240];" + build_greater_map.area_set(build_greater_map.RING_DEPARTMENTS) + PATHS_SELECTOR + "out geom;"
    answers.append(build_greater_map.cached_query(PATHS_QUERY_NAME, query, args.raw_dir, args.refresh, args.endpoint))
    bases: list[str] = sorted(str(a.get("osm3s", {}).get("timestamp_osm_base", "")) for a in answers)
    osm_counts: collections.Counter[str] = add_osm(network, answers, outline)
    log(f"OSM (data as of {', '.join(bases)}): {dict(osm_counts)}")
    graph: Graph = Graph(network)
    log(f"edges before stitching: {len(graph.edges)}")
    log(f"stitching: {dict(stitch(graph, outline))}")
    log(f"islands: {dict(drop_islands(graph))}")
    result: dict[str, object] = encode(graph)
    text: str = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
    args.output.write_text(text + "\n", "utf-8")
    raw_size: int = len(text.encode("utf-8")) + 1
    gzip_size: int = len(gzip.compress(text.encode("utf-8"), 9))
    node_count: int = len(result["nodes"]) // 2
    shape_count: int = sum(len(e[3]) for e in graph.edges)
    log(
        f"wrote {args.output}: {node_count} nodes, {len(graph.edges)} edges, {shape_count} shape points, "
        f"{len(result['names'])} names; {raw_size} bytes, {gzip_size} gzipped; {time.time() - started:.0f} s"
    )


if __name__ == "__main__":
    main()
