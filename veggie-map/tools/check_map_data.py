#!/usr/bin/env python3
"""Validate the map data files written by build_map_data.py.

The script re-reads every output file and checks structure (parsing, schema,
coordinate precision, empty geometry, bounding boxes, size budgets) and
content (arrondissement coverage, water bodies and islands, green spaces,
road classes, label positions, street-point placement rules). With
--raw-dir it also compares every street point with the untouched "voie"
download, which is an independent copy of the street names and lines.

Usage:

    python3 -I tools/check_map_data.py
    python3 -I tools/check_map_data.py --raw-dir /folder/with/raw/downloads

Exit status is 0 when every check passes, 1 otherwise.
Requirements: shapely >= 2.1, pyproj, numpy.
"""

import argparse
import collections
import dataclasses
import gzip
import json
import math
import pathlib
import re
import sys

import numpy as np
import numpy.typing as npt
import pyproj
import shapely
import shapely.geometry
from shapely.geometry.base import BaseGeometry

type JsonValue = None | bool | int | float | str | list[JsonValue] | dict[str, JsonValue]
type JsonObject = dict[str, JsonValue]
type CoordArray = npt.NDArray[np.float64]
type IndexArray = npt.NDArray[np.int64]

TO_METRIC: pyproj.Transformer = pyproj.Transformer.from_crs(4326, 2154, always_xy=True)

EXPECTED_BBOX: tuple[float, float, float, float] = (2.22, 48.81, 2.47, 48.91)
SIZE_BUDGETS: dict[str, int] = {
    "roads.json": 1_600_000,
    "green.json": 300_000,
    "water.json": 150_000,
    "buildings.json": 1_600_000,
}
# Files the map loads only on demand or after the first view is drawn (js/map.js): buildings.json the first time a look
# leans the map; the inner ring's own layers (communes and greater-*) once the map is ready (loadGreater); the
# residential street tiles (greater-streets-C-R.json, with their index) only in view from street zoom (loadStreets).
# They are held to their own budget above and left out of TOTAL_BUDGET, which is for the files every first view waits for.
LAZY_FILES: frozenset[str] = frozenset({
    "buildings.json", "communes.json", "greater-water.json", "greater-green.json", "greater-roads.json",
    "greater-labels.json", "greater-streets.json",
})
LAZY_PREFIX: str = "greater-streets-"
TOTAL_BUDGET: int = 2_500_000
GEOJSON_FILES: tuple[str, ...] = (
    "arrondissements.json",
    "paris-outline.json",
    "water.json",
    "green.json",
    "roads.json",
)
PROPERTY_KEYS: dict[str, frozenset[str]] = {
    "arrondissements.json": frozenset({"n", "name"}),
    "paris-outline.json": frozenset({"name"}),
    "water.json": frozenset({"name", "kind"}),
    "green.json": frozenset({"name", "kind"}),
    "roads.json": frozenset({"c", "nm"}),
}
GEOMETRY_TYPES: dict[str, frozenset[str]] = {
    "arrondissements.json": frozenset({"Polygon", "MultiPolygon"}),
    "paris-outline.json": frozenset({"Polygon", "MultiPolygon"}),
    "water.json": frozenset({"Polygon", "MultiPolygon"}),
    "green.json": frozenset({"Polygon", "MultiPolygon"}),
    "roads.json": frozenset({"LineString", "MultiLineString"}),
}
WATER_KINDS: frozenset[str] = frozenset({"river", "canal", "basin", "lake"})
WATER_NAMES: frozenset[str] = frozenset(
    {"Seine", "Canal Saint-Martin", "Bassin de la Villette", "Canal de l'Ourcq", "Canal Saint-Denis"}
)
GREEN_KINDS: frozenset[str] = frozenset({"wood", "park", "garden", "cemetery", "promenade", "sport", "verge"})
GREEN_NAMES: frozenset[str] = frozenset(
    {
        "Bois de Boulogne", "Bois de Vincennes", "Parc des Buttes-Chaumont", "Jardin du Luxembourg",
        "Jardin des Tuileries", "Parc de la Villette", "Cimetière du Père-Lachaise", "Parc Monceau",
        "Parc Montsouris", "Jardin des Plantes", "Champ-de-Mars", "Parc de Bercy", "Parc André-Citroën",
        "Parc Georges-Brassens", "Cimetière du Montparnasse", "Cimetière de Montmartre",
    }
)
GREEN_MIN_AREA_M2: float = 1450.0
OUTLINE_SLACK_M: float = 1.5
RING_ROAD_NAME: str = "Boulevard Périphérique"
ROAD_CLASS_SAMPLES: dict[str, int] = {
    "Boulevard Périphérique": 1,
    "Avenue des Champs Élysées": 1,
    "Boulevard Saint-Germain": 1,
    "Boulevard Haussmann": 1,
    "Rue de Rivoli": 1,
    "Rue la Fayette": 1,
    "Quai de la Mégisserie": 1,
    "Avenue de l'Opéra": 1,
    "Rue Mouffetard": 2,
    "Rue des Rosiers": 2,
    "Rue Oberkampf": 2,
    "Rue Montorgueil": 2,
    "Passage des Panoramas": 3,
    "Cité Bergère": 3,
    "Villa Santos-Dumont": 3,
    "Impasse Berthaud": 3,
}
LANDMARK_ARRONDISSEMENTS: dict[str, frozenset[int]] = {
    "Tour Eiffel": frozenset({7}),
    "Louvre": frozenset({1}),
    "Notre-Dame": frozenset({4}),
    "Sacré-Cœur": frozenset({18}),
    "Arc de Triomphe": frozenset({8, 16, 17}),
    "Panthéon": frozenset({5}),
    "Opéra Garnier": frozenset({9}),
    "Centre Pompidou": frozenset({4}),
    "Place de la Bastille": frozenset({4, 11, 12}),
    "Place de la République": frozenset({3, 10, 11}),
    "Gare du Nord": frozenset({10}),
    "Gare de Lyon": frozenset({12}),
    "Père-Lachaise": frozenset({20}),
    "Parc des Buttes-Chaumont": frozenset({19}),
    "Jardin du Luxembourg": frozenset({6}),
    "Bibliothèque François-Mitterrand": frozenset({13}),
    "La Villette": frozenset({19}),
}
LANDMARK_GREEN: dict[str, str] = {
    "Père-Lachaise": "Cimetière du Père-Lachaise",
    "Parc des Buttes-Chaumont": "Parc des Buttes-Chaumont",
    "Jardin du Luxembourg": "Jardin du Luxembourg",
    "La Villette": "Parc de la Villette",
}
LAND_PROBES: dict[str, tuple[float, float]] = {
    "Île de la Cité": (2.3470, 48.8550),
    "Île Saint-Louis": (2.3565, 48.8517),
    "Boulevard Richard-Lenoir (covered canal)": (2.3720, 48.8600),
    "Place de la Bastille": (2.3691, 48.8532),
}
WATER_PROBES: dict[str, tuple[float, float, str]] = {
    "Seine at Pont de la Concorde": (2.3195, 48.8634, "Seine"),
    "Seine at Pont de Bercy": (2.3747, 48.8381, "Seine"),
    "Bassin de la Villette, middle": (2.3747, 48.8860, "Bassin de la Villette"),
}
STREET_POINT_RANGE: tuple[int, int] = (760, 840)
STREET_POINT_MIN_PER_ARR: int = 20
STREET_POINT_MIN_SPACING_M: float = 60.0
STREET_POINT_ON_ROAD_M: float = 1.5
STREET_POINT_RING_ROAD_M: float = 30.0
STREET_POINT_RAMP_M: float = 25.0
BOIS_CLOSING_M: float = 40.0
LARGE_PARK_M2: float = 10000.0
PARK_CLOSING_M: float = 20.0
RAW_SAME_STREET_M: float = 4.5
RAW_OTHER_STREET_M: float = 8.0
PROVISIONAL_NAME_RE: re.Pattern[str] = re.compile(r" [A-Za-z]{1,3}/\d{1,2}$")
ARRONDISSEMENT_SUFFIX_RE: re.Pattern[str] = re.compile(r"\s+\d{1,2}\s*(?:er|e|ème)$", re.IGNORECASE)


@dataclasses.dataclass(slots=True)
class Report:
    """Collects check results and prints them as they come."""

    passed: int
    failed: int

    def check(self, condition: bool, label: str, detail: str = "") -> bool:
        """Record one check.

        Args:
            condition: True when the check passes.
            label: Short description of what is checked.
            detail: Extra figures to print after the label.

        Returns:
            The condition, unchanged.
        """
        status: str = "PASS" if condition else "FAIL"
        if condition:
            self.passed += 1
        else:
            self.failed += 1
        print(f"  [{status}] {label}" + (f" -- {detail}" if detail else ""), flush=True)
        return condition

    def note(self, text: str) -> None:
        """Print an informational line that is not a check.

        Args:
            text: Line to print.

        Returns:
            None.
        """
        print(f"         {text}", flush=True)

    def section(self, title: str) -> None:
        """Print a section heading.

        Args:
            title: Heading text.

        Returns:
            None.
        """
        print(f"\n== {title} ==", flush=True)


@dataclasses.dataclass(frozen=True, slots=True)
class Layer:
    """One GeoJSON file: properties and geometry in lon/lat and in metres."""

    properties: list[JsonObject]
    lonlat: list[BaseGeometry]
    metric: list[BaseGeometry]


def project_coords(coords: CoordArray) -> CoordArray:
    """Convert lon/lat pairs to Lambert-93 metres.

    Args:
        coords: Array of shape (n, 2) holding longitude and latitude.

    Returns:
        Array of shape (n, 2) holding easting and northing in metres.
    """
    projected: tuple[CoordArray, CoordArray] = TO_METRIC.transform(coords[:, 0], coords[:, 1])
    return np.column_stack(projected)


def to_metric[G: BaseGeometry](geom: G) -> G:
    """Project a lon/lat geometry to Lambert-93 metres.

    Args:
        geom: Geometry in WGS84 longitude/latitude.

    Returns:
        The same kind of geometry in metres.
    """
    return shapely.transform(geom, project_coords)


def point_m(lon: float, lat: float) -> shapely.Point:
    """Build a metric point from a longitude and a latitude.

    Args:
        lon: Longitude in degrees.
        lat: Latitude in degrees.

    Returns:
        The point in Lambert-93 metres.
    """
    return to_metric(shapely.Point(lon, lat))


def text_of(properties: JsonObject, key: str) -> str:
    """Read a text property.

    Args:
        properties: Property mapping.
        key: Property name.

    Returns:
        The text, or an empty string when missing or not text.
    """
    value: JsonValue = properties.get(key)
    return value if isinstance(value, str) else ""


def number_of(properties: JsonObject, key: str) -> float:
    """Read a numeric property.

    Args:
        properties: Property mapping.
        key: Property name.

    Returns:
        The number, or NaN when missing or not numeric.
    """
    value: JsonValue = properties.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return math.nan
    return float(value)


def has_five_decimals(coords: CoordArray) -> bool:
    """Tell whether every coordinate has at most five decimals.

    Args:
        coords: Array of coordinates in degrees.

    Returns:
        True when no value carries more than five decimals.
    """
    scaled: CoordArray = coords * 1e5
    return bool(np.all(np.abs(scaled - np.round(scaled)) < 1e-6))


def check_sizes(report: Report, data_dir: pathlib.Path) -> None:
    """Check file sizes against the budgets (lazy files only against their own) and print raw and gzip sizes.

    Args:
        report: Result collector.
        data_dir: Folder holding the map data files.

    Returns:
        None.
    """
    report.section("Files and sizes")
    total: int = 0
    total_gzip: int = 0
    path: pathlib.Path
    for path in sorted(data_dir.iterdir()):
        if not path.is_file():
            continue
        data: bytes = path.read_bytes()
        packed: int = len(gzip.compress(data, 9))
        if path.name not in LAZY_FILES and not path.name.startswith(LAZY_PREFIX):
            total += len(data)
            total_gzip += packed
        budget: int | None = SIZE_BUDGETS.get(path.name)
        if budget is None:
            report.note(f"{path.name:26s} {len(data):9d} bytes, gzip {packed:8d}")
        else:
            report.check(len(data) <= budget, f"{path.name} within budget", f"{len(data)} bytes <= {budget}, gzip {packed}")
    report.check(
        total <= TOTAL_BUDGET,
        "all files loaded at start together within budget",
        f"{total} bytes <= {TOTAL_BUDGET}, gzip {total_gzip} (not counted, loaded later or on demand: "
        f"{', '.join(sorted(LAZY_FILES))}, {LAZY_PREFIX}*)",
    )


def load_layer(report: Report, data_dir: pathlib.Path, name: str) -> Layer:
    """Parse one GeoJSON file and run the structural checks.

    Args:
        report: Result collector.
        data_dir: Folder holding the map data files.
        name: File name.

    Returns:
        The parsed layer.
    """
    report.section(name)
    document: JsonValue = json.loads((data_dir / name).read_text(encoding="utf-8"))
    is_collection: bool = isinstance(document, dict) and document.get("type") == "FeatureCollection"
    report.check(is_collection, "parses as a FeatureCollection")
    features: JsonValue = document.get("features") if isinstance(document, dict) else None
    properties: list[JsonObject] = []
    shapes: list[BaseGeometry] = []
    bad_keys: int = 0
    bad_types: int = 0
    empty: int = 0
    invalid: int = 0
    imprecise: int = 0
    short_lines: int = 0
    vertices: int = 0
    feature: JsonValue
    for feature in features if isinstance(features, list) else []:
        if not isinstance(feature, dict):
            empty += 1
            continue
        props: JsonValue = feature.get("properties")
        geometry: JsonValue = feature.get("geometry")
        if not isinstance(props, dict) or frozenset(props) != PROPERTY_KEYS[name]:
            bad_keys += 1
        if not isinstance(geometry, dict) or not geometry.get("coordinates"):
            empty += 1
            continue
        if geometry.get("type") not in GEOMETRY_TYPES[name]:
            bad_types += 1
        shape: BaseGeometry = shapely.geometry.shape(geometry)
        if shape.is_empty:
            empty += 1
            continue
        coords: CoordArray = shapely.get_coordinates(shape)
        vertices += len(coords)
        if not has_five_decimals(coords):
            imprecise += 1
        if not shape.is_valid:
            invalid += 1
        part: BaseGeometry
        for part in shapely.get_parts(shape):
            if isinstance(part, shapely.LineString) and (len(part.coords) < 2 or part.length <= 0.0):
                short_lines += 1
        properties.append(props if isinstance(props, dict) else {})
        shapes.append(shape)
    report.note(f"features: {len(shapes)}, vertices: {vertices}")
    report.check(empty == 0, "no empty or missing geometry", f"{empty} empty")
    report.check(bad_keys == 0, f"properties are exactly {sorted(PROPERTY_KEYS[name])}", f"{bad_keys} features differ")
    report.check(bad_types == 0, f"geometry types within {sorted(GEOMETRY_TYPES[name])}", f"{bad_types} features differ")
    report.check(imprecise == 0, "coordinates have at most 5 decimals", f"{imprecise} features differ")
    report.check(short_lines == 0, "no degenerate line", f"{short_lines} found")
    if name != "roads.json":
        report.check(invalid == 0, "polygons are valid", f"{invalid} invalid")
    bounds: CoordArray = shapely.total_bounds(np.array(shapes, dtype=object))
    inside: bool = bool(
        bounds[0] >= EXPECTED_BBOX[0] and bounds[1] >= EXPECTED_BBOX[1] and bounds[2] <= EXPECTED_BBOX[2] and bounds[3] <= EXPECTED_BBOX[3]
    )
    report.check(
        inside,
        f"bbox within lon {EXPECTED_BBOX[0]}-{EXPECTED_BBOX[2]}, lat {EXPECTED_BBOX[1]}-{EXPECTED_BBOX[3]}",
        f"bbox = [{bounds[0]:.5f}, {bounds[1]:.5f}, {bounds[2]:.5f}, {bounds[3]:.5f}]",
    )
    return Layer(properties, shapes, [metric_of(shape) for shape in shapes])


def metric_of(shape: BaseGeometry) -> BaseGeometry:
    """Project a geometry to metres, repairing it when it is an invalid polygon.

    Args:
        shape: Geometry in lon/lat as read from a file.

    Returns:
        The geometry in Lambert-93 metres, valid whenever it is polygonal, so
        that later area computations cannot fail on a broken feature.
    """
    projected: BaseGeometry = to_metric(shape)
    if isinstance(projected, (shapely.Polygon, shapely.MultiPolygon)) and not projected.is_valid:
        return shapely.make_valid(projected)
    return projected


def check_arrondissements(report: Report, layer: Layer, outline: Layer) -> None:
    """Check the arrondissement polygons and the outline built from them.

    Args:
        report: Result collector.
        layer: The arrondissements layer.
        outline: The outline layer.

    Returns:
        None.
    """
    report.section("arrondissements + outline: content")
    numbers: list[int] = [int(number_of(props, "n")) for props in layer.properties]
    report.check(sorted(numbers) == list(range(1, 21)), "n runs from 1 to 20 exactly once", f"{len(numbers)} features")
    names_ok: bool = all(
        text_of(props, "name") == ("1er" if int(number_of(props, "n")) == 1 else f"{int(number_of(props, 'n'))}e")
        for props in layer.properties
    )
    report.check(names_ok, 'names follow "1er", "2e" ... "20e"')
    report.check(bool(shapely.coverage_is_valid(layer.lonlat)), "neighbouring polygons share identical borders (valid coverage)")
    areas: list[float] = [geom.area / 1e6 for geom in layer.metric]
    total_km2: float = sum(areas)
    report.check(104.0 <= total_km2 <= 106.5, "total area close to the official 105.4 km2", f"{total_km2:.2f} km2")
    report.note("areas km2: " + ", ".join(f"{numbers[index]}:{areas[index]:.2f}" for index in np.argsort(numbers)))
    report.check(len(outline.lonlat) == 1, "outline has one feature", f"{len(outline.lonlat)}")
    union: BaseGeometry = shapely.union_all(layer.metric)
    difference_m2: float = shapely.symmetric_difference(union, outline.metric[0]).area
    report.check(difference_m2 < 1.0, "outline equals the union of the arrondissements", f"difference {difference_m2:.3f} m2")
    holes: int = sum(len(part.interiors) for part in shapely.get_parts(outline.lonlat[0]) if isinstance(part, shapely.Polygon))
    report.check(holes == 0, "outline has no interior hole", f"{holes} holes, {len(shapely.get_parts(outline.lonlat[0]))} part(s)")


def check_water(report: Report, layer: Layer, outline: Layer) -> None:
    """Check water bodies, the islands and the covered canal section.

    Args:
        report: Result collector.
        layer: The water layer.
        outline: The outline layer.

    Returns:
        None.
    """
    report.section("water: content")
    names: list[str] = [text_of(props, "name") for props in layer.properties]
    kinds: list[str] = [text_of(props, "kind") for props in layer.properties]
    report.check(WATER_NAMES <= set(names), "Seine, the three canals and the Bassin de la Villette are present", ", ".join(names))
    report.check(set(kinds) <= WATER_KINDS, f"kinds within {sorted(WATER_KINDS)}", str(dict(collections.Counter(kinds))))
    outside_m2: float = sum(shapely.difference(geom, outline.metric[0]).area for geom in layer.metric)
    beyond_m2: float = sum(shapely.difference(geom, outline.metric[0].buffer(OUTLINE_SLACK_M)).area for geom in layer.metric)
    report.check(
        beyond_m2 < 1.0,
        f"water lies inside the outline (within {OUTLINE_SLACK_M} m, the coordinate grid)",
        f"{outside_m2:.1f} m2 of grid-rounding slivers, {beyond_m2:.1f} m2 beyond the slack",
    )
    index: int
    for index in range(len(names)):
        report.note(f"{names[index]:24s} {kinds[index]:6s} {layer.metric[index].area / 1e4:8.2f} ha, {len(shapely.get_parts(layer.lonlat[index]))} part(s)")
    seine: BaseGeometry = layer.lonlat[names.index("Seine")]
    seine_m: BaseGeometry = layer.metric[names.index("Seine")]
    report.check(1.3e6 <= seine_m.area <= 2.6e6, "Seine area plausible", f"{seine_m.area / 1e6:.2f} km2")
    main_part: BaseGeometry = max(shapely.get_parts(seine), key=shapely.area)
    main_bounds: tuple[float, float, float, float] = main_part.bounds
    report.check(
        main_bounds[0] < 2.27 and main_bounds[2] > 2.385,
        "one Seine polygon runs through the whole city (no break at bridges)",
        f"lon {main_bounds[0]:.4f} to {main_bounds[2]:.4f}",
    )
    holes_m2: list[float] = sorted(
        (to_metric(shapely.Polygon(ring)).area for part in shapely.get_parts(seine) if isinstance(part, shapely.Polygon) for ring in part.interiors),
        reverse=True,
    )
    report.check(len(holes_m2) >= 2, "the Seine has island holes (Cité, Saint-Louis)", "holes ha: " + ", ".join(f"{area / 1e4:.2f}" for area in holes_m2))
    everything: BaseGeometry = shapely.union_all(layer.lonlat)
    label: str
    spot: tuple[float, float]
    for label, spot in LAND_PROBES.items():
        report.check(not everything.contains(shapely.Point(spot[0], spot[1])), f"land, not water: {label}")
    probe: tuple[float, float, str]
    for label, probe in WATER_PROBES.items():
        owner: list[str] = [names[index] for index in range(len(names)) if layer.lonlat[index].contains(shapely.Point(probe[0], probe[1]))]
        report.check(owner == [probe[2]], f"water: {label}", f"found in {owner}")


def check_green(report: Report, layer: Layer, outline: Layer) -> None:
    """Check green spaces: kinds, areas, names and the position of the two Bois.

    Args:
        report: Result collector.
        layer: The green layer.
        outline: The outline layer.

    Returns:
        None.
    """
    report.section("green: content")
    names: list[str] = [text_of(props, "name") for props in layer.properties]
    kinds: list[str] = [text_of(props, "kind") for props in layer.properties]
    report.check(set(kinds) <= GREEN_KINDS, f"kinds within {sorted(GREEN_KINDS)}", str(dict(collections.Counter(kinds).most_common())))
    areas: list[float] = [geom.area for geom in layer.metric]
    report.check(min(areas) >= GREEN_MIN_AREA_M2, "every green space is about 1,500 m2 or more", f"smallest {min(areas):.0f} m2, total {sum(areas) / 1e6:.2f} km2")
    missing: list[str] = sorted(GREEN_NAMES - set(names))
    report.check(not missing, "well-known parks, woods and cemeteries are present", f"missing: {missing}" if missing else f"{len(GREEN_NAMES)} names found")
    shouting: list[str] = [name for name in names if len(name) > 4 and name.upper() == name and re.search(r"[A-Z]{4}", name)]
    report.check(not shouting, "names are in normal case", f"{shouting[:5]}")
    report.note(f"{sum(1 for name in names if not name)} features have an empty name (ring-road verges)")
    outside_m2: float = sum(shapely.difference(geom, outline.metric[0]).area for geom in layer.metric)
    beyond_m2: float = sum(shapely.difference(geom, outline.metric[0].buffer(OUTLINE_SLACK_M)).area for geom in layer.metric)
    report.check(
        beyond_m2 < 1.0,
        f"green spaces lie inside the outline (within {OUTLINE_SLACK_M} m, the coordinate grid)",
        f"{outside_m2:.1f} m2 of grid-rounding slivers, {beyond_m2:.1f} m2 beyond the slack",
    )
    pairs: IndexArray = shapely.STRtree(layer.metric).query(np.array(layer.metric, dtype=object), predicate="intersects")
    overlaps: list[tuple[float, str, str]] = []
    position: int
    for position in range(pairs.shape[1]):
        first: int = int(pairs[0, position])
        second: int = int(pairs[1, position])
        if first < second:
            shared_m2: float = shapely.intersection(layer.metric[first], layer.metric[second]).area
            if shared_m2 > 1.0:
                overlaps.append((shared_m2, names[first] or "(verge)", names[second] or "(verge)"))
    overlaps.sort(reverse=True)
    report.check(
        sum(item[0] for item in overlaps) < 2000.0,
        "green features do not overlap each other",
        f"{sum(item[0] for item in overlaps):.0f} m2 in {len(overlaps)} pairs; largest: {[(round(item[0]), item[1], item[2]) for item in overlaps[:4]]}",
    )
    centre: shapely.Point = outline.lonlat[0].centroid
    boulogne: BaseGeometry = layer.lonlat[names.index("Bois de Boulogne")]
    vincennes: BaseGeometry = layer.lonlat[names.index("Bois de Vincennes")]
    report.check(
        boulogne.centroid.x < centre.x - 0.06 and abs(boulogne.centroid.y - centre.y) < 0.02,
        "Bois de Boulogne sits on the west side",
        f"centroid {boulogne.centroid.x:.4f}, {boulogne.centroid.y:.4f}; {layer.metric[names.index('Bois de Boulogne')].area / 1e6:.2f} km2",
    )
    report.check(
        vincennes.centroid.x > centre.x + 0.06 and vincennes.centroid.y < centre.y - 0.015,
        "Bois de Vincennes sits on the south-east side",
        f"centroid {vincennes.centroid.x:.4f}, {vincennes.centroid.y:.4f}; {layer.metric[names.index('Bois de Vincennes')].area / 1e6:.2f} km2",
    )


def check_roads(report: Report, layer: Layer) -> None:
    """Check road classes, names and lengths.

    Args:
        report: Result collector.
        layer: The roads layer.

    Returns:
        None.
    """
    report.section("roads: content")
    classes: list[int] = [int(number_of(props, "c")) for props in layer.properties]
    names: list[str] = [text_of(props, "nm") for props in layer.properties]
    report.check(set(classes) <= {1, 2, 3}, "c is 1, 2 or 3")
    lengths: list[float] = [geom.length for geom in layer.metric]
    total_km: float = sum(lengths) / 1000.0
    road_class: int
    for road_class in (1, 2, 3):
        members: list[int] = [index for index in range(len(classes)) if classes[index] == road_class]
        km: float = sum(lengths[index] for index in members) / 1000.0
        named: int = sum(1 for index in members if names[index])
        report.note(f"class {road_class}: {len(members):5d} features, {km:7.1f} km ({100.0 * km / total_km:4.1f} %), {named} named")
    report.check(1800.0 <= total_km <= 2050.0, "total length plausible for Paris", f"{total_km:.1f} km")
    report.check(all(isinstance(props.get("nm"), str) for props in layer.properties), "nm is always a string")
    upper: list[str] = [name for name in names if len(name) > 6 and name.upper() == name]
    report.check(not upper, "street names are in normal case", f"{upper[:5]}")
    by_name: dict[str, set[int]] = collections.defaultdict(set)
    index: int
    for index in range(len(names)):
        by_name[names[index]].add(classes[index])
    name: str
    expected: int
    for name, expected in ROAD_CLASS_SAMPLES.items():
        report.check(by_name.get(name) == {expected}, f"{name} is class {expected}", f"found {sorted(by_name.get(name, set()))}")
    ring_km: float = sum(lengths[index] for index in range(len(names)) if names[index] == RING_ROAD_NAME) / 1000.0
    report.check(60.0 <= ring_km <= 75.0, "the boulevard périphérique is complete (two carriageways)", f"{ring_km:.1f} km")
    part_counts: list[int] = [len(shapely.get_parts(geom)) for geom in layer.lonlat]
    report.note(f"features made of one line: {sum(1 for count in part_counts if count == 1)}, of several lines: {sum(1 for count in part_counts if count > 1)}")


def read_rows(report: Report, path: pathlib.Path, keys: frozenset[str]) -> list[JsonObject]:
    """Parse a JSON array of flat objects and check its keys.

    Args:
        report: Result collector.
        path: File to read.
        keys: Keys that every object must have, and no other.

    Returns:
        The objects of the array.
    """
    document: JsonValue = json.loads(path.read_text(encoding="utf-8"))
    rows: list[JsonObject] = [row for row in document if isinstance(row, dict)] if isinstance(document, list) else []
    report.check(isinstance(document, list) and len(rows) == len(document), "parses as a JSON array of objects", f"{len(rows)} entries")
    report.check(all(frozenset(row) == keys for row in rows), f"every entry has exactly the keys {sorted(keys)}")
    coords: CoordArray = np.array([[number_of(row, "lon"), number_of(row, "lat")] for row in rows], dtype=np.float64)
    report.check(bool(np.all(np.isfinite(coords))) and has_five_decimals(coords), "lon/lat are numbers with at most 5 decimals")
    inside: bool = bool(
        coords[:, 0].min() >= EXPECTED_BBOX[0] and coords[:, 1].min() >= EXPECTED_BBOX[1]
        and coords[:, 0].max() <= EXPECTED_BBOX[2] and coords[:, 1].max() <= EXPECTED_BBOX[3]
    )
    report.check(
        inside,
        "bbox within the expected extent",
        f"bbox = [{coords[:, 0].min():.5f}, {coords[:, 1].min():.5f}, {coords[:, 0].max():.5f}, {coords[:, 1].max():.5f}]",
    )
    return rows


def arrondissement_of(lon: float, lat: float, arrondissements: Layer) -> int:
    """Find the arrondissement that contains a position.

    Args:
        lon: Longitude.
        lat: Latitude.
        arrondissements: The arrondissements layer.

    Returns:
        The arrondissement number, or 0 when the position is outside Paris.
    """
    point: shapely.Point = shapely.Point(lon, lat)
    index: int
    for index in range(len(arrondissements.lonlat)):
        if arrondissements.lonlat[index].contains(point):
            return int(number_of(arrondissements.properties[index], "n"))
    return 0


def check_labels(
    report: Report, data_dir: pathlib.Path, arrondissements: Layer, water: Layer, green: Layer, roads: Layer
) -> None:
    """Check the label points of labels.json.

    Args:
        report: Result collector.
        data_dir: Folder holding the map data files.
        arrondissements: The arrondissements layer.
        water: The water layer.
        green: The green layer.
        roads: The roads layer, used to name the street next to each landmark.

    Returns:
        None.
    """
    report.section("labels.json")
    rows: list[JsonObject] = read_rows(report, data_dir / "labels.json", frozenset({"t", "name", "lon", "lat", "rank"}))
    counts: collections.Counter[str] = collections.Counter(text_of(row, "t") for row in rows)
    report.check(dict(counts) == {"arr": 20, "quartier": 80, "landmark": 17}, "20 arrondissements, 80 quartiers, 17 landmarks", str(dict(counts)))
    report.check(all(isinstance(row.get("rank"), int) and int(number_of(row, "rank")) >= 1 for row in rows), "rank is a positive integer")
    report.note("ranks: " + str({kind: sorted({int(number_of(row, "rank")) for row in rows if text_of(row, "t") == kind}) for kind in counts}))
    water_m: BaseGeometry = shapely.union_all(water.metric)
    green_names: list[str] = [text_of(props, "name") for props in green.properties]
    woods_m: BaseGeometry = shapely.union_all(
        [green.metric[index] for index in range(len(green.metric)) if text_of(green.properties[index], "kind") == "wood"]
    )
    arr_by_number: dict[int, BaseGeometry] = {
        int(number_of(arrondissements.properties[index], "n")): arrondissements.metric[index] for index in range(len(arrondissements.metric))
    }
    arr_rows: list[JsonObject] = [row for row in rows if text_of(row, "t") == "arr"]
    clearances: list[float] = []
    arr_ok: bool = True
    row: JsonObject
    for row in arr_rows:
        name: str = text_of(row, "name")
        number: int = int(name.rstrip("er")) if name.rstrip("er").isdigit() else 0
        spot: shapely.Point = point_m(number_of(row, "lon"), number_of(row, "lat"))
        polygon: BaseGeometry | None = arr_by_number.get(number)
        if polygon is None or not polygon.contains(spot) or water_m.contains(spot) or woods_m.contains(spot):
            arr_ok = False
            continue
        clearances.append(min(polygon.boundary.distance(spot), woods_m.distance(spot) if not woods_m.is_empty else math.inf))
    report.check(
        arr_ok and len(clearances) == 20,
        "each arrondissement label is inside its own polygon, on land, outside the two Bois",
        f"smallest distance to a border or a Bois: {min(clearances):.0f} m" if clearances else "",
    )
    quartier_rows: list[JsonObject] = [row for row in rows if text_of(row, "t") == "quartier"]
    quartier_names: list[str] = [text_of(row, "name") for row in quartier_rows]
    report.check(len(set(quartier_names)) == 80, "the 80 quartier names are distinct")
    per_arr: collections.Counter[int] = collections.Counter(
        arrondissement_of(number_of(row, "lon"), number_of(row, "lat"), arrondissements) for row in quartier_rows
    )
    report.check(
        sorted(per_arr) == list(range(1, 21)) and set(per_arr.values()) == {4},
        "every arrondissement holds exactly 4 quartier labels",
        str(dict(sorted(per_arr.items()))) if set(per_arr.values()) != {4} else "",
    )
    wet: list[str] = [
        text_of(row, "name") for row in quartier_rows
        if water_m.contains(point_m(number_of(row, "lon"), number_of(row, "lat"))) or woods_m.contains(point_m(number_of(row, "lon"), number_of(row, "lat")))
    ]
    report.check(not wet, "no quartier label sits in water or in a Bois", str(wet))
    plain: list[str] = [name for name in quartier_names if name in {"Val-de-Grace", "Ecole-Militaire", "Champs-Elysées", "Epinettes"}]
    report.check(not plain, "quartier names carry their accents", str(plain))
    landmark_rows: list[JsonObject] = [row for row in rows if text_of(row, "t") == "landmark"]
    report.check({text_of(row, "name") for row in landmark_rows} == set(LANDMARK_ARRONDISSEMENTS), "the 17 landmark names are the expected ones")
    road_tree: shapely.STRtree = shapely.STRtree(roads.metric)
    for row in landmark_rows:
        name = text_of(row, "name")
        lon: float = number_of(row, "lon")
        lat: float = number_of(row, "lat")
        found: int = arrondissement_of(lon, lat, arrondissements)
        nearest: int = int(road_tree.nearest(point_m(lon, lat)))
        street: str = text_of(roads.properties[nearest], "nm") or "(unnamed lane)"
        distance: float = roads.metric[nearest].distance(point_m(lon, lat))
        detail: str = f"{found}e; nearest street: {street} at {distance:.0f} m"
        park: str | None = LANDMARK_GREEN.get(name)
        in_park: bool = True
        if park is not None:
            in_park = park in green_names and green.lonlat[green_names.index(park)].contains(shapely.Point(lon, lat))
            detail += f"; inside {park}: {in_park}"
        report.check(found in LANDMARK_ARRONDISSEMENTS.get(name, frozenset()) and in_park, f"landmark {name} is where it should be", detail)


def check_street_points(
    report: Report,
    data_dir: pathlib.Path,
    arrondissements: Layer,
    outline: Layer,
    water: Layer,
    green: Layer,
    roads: Layer,
) -> list[JsonObject]:
    """Check the placement rules of street-points.json.

    Args:
        report: Result collector.
        data_dir: Folder holding the map data files.
        arrondissements: The arrondissements layer.
        outline: The outline layer.
        water: The water layer.
        green: The green layer.
        roads: The roads layer.

    Returns:
        The street-point rows, for the optional comparison with raw data.
    """
    report.section("street-points.json")
    rows: list[JsonObject] = read_rows(report, data_dir / "street-points.json", frozenset({"lon", "lat", "nm", "arr"}))
    report.check(STREET_POINT_RANGE[0] <= len(rows) <= STREET_POINT_RANGE[1], "about 800 points", f"{len(rows)}")
    points_m: list[shapely.Point] = [point_m(number_of(row, "lon"), number_of(row, "lat")) for row in rows]
    xy: CoordArray = np.array([[point.x, point.y] for point in points_m], dtype=np.float64)
    report.check(all(text_of(row, "nm") for row in rows), "every point has a street name")
    report.check(all(outline.metric[0].contains(point) for point in points_m), "every point is inside the Paris outline")
    wrong_arr: int = sum(
        1 for row in rows if arrondissement_of(number_of(row, "lon"), number_of(row, "lat"), arrondissements) != int(number_of(row, "arr"))
    )
    report.check(wrong_arr == 0, "arr is the arrondissement that contains the point", f"{wrong_arr} mismatches")
    index: int
    per_arr: collections.Counter[int] = collections.Counter(int(number_of(row, "arr")) for row in rows)
    report.check(
        sorted(per_arr) == list(range(1, 21)) and min(per_arr.values()) >= STREET_POINT_MIN_PER_ARR,
        "at least 20 points in each of the 20 arrondissements",
        f"minimum {min(per_arr.values())}",
    )
    water_distance: float = min(shapely.union_all(water.metric).distance(point) for point in points_m)
    report.check(water_distance > 3.0, "no point in water", f"closest point is {water_distance:.1f} m from water")
    green_tree: shapely.STRtree = shapely.STRtree(green.metric)
    in_green: IndexArray = green_tree.query(np.array(points_m, dtype=object), predicate="within")
    report.check(in_green.shape[1] == 0, "no point inside a green area (Bois, parks, gardens, cemeteries)", f"{in_green.shape[1]} inside")
    woods: list[BaseGeometry] = [
        green.metric[index] for index in range(len(green.metric)) if text_of(green.properties[index], "kind") == "wood"
    ]
    closed: BaseGeometry = shapely.buffer(shapely.buffer(shapely.union_all(woods), BOIS_CLOSING_M), -BOIS_CLOSING_M)
    hull: BaseGeometry = shapely.union_all([shapely.Polygon(part.exterior) for part in shapely.get_parts(closed)])
    in_bois: int = sum(1 for point in points_m if hull.contains(point))
    report.check(in_bois == 0, "no point inside the two Bois, clearings and road corridors included", f"{in_bois} inside")
    in_parks: list[str] = []
    for index in range(len(green.metric)):
        if text_of(green.properties[index], "kind") == "verge" or green.metric[index].area < LARGE_PARK_M2:
            continue
        merged: BaseGeometry = shapely.buffer(shapely.buffer(green.metric[index], PARK_CLOSING_M), -PARK_CLOSING_M)
        envelope: BaseGeometry = shapely.union_all([shapely.Polygon(part.exterior) for part in shapely.get_parts(merged)])
        in_parks.extend(
            f"{text_of(rows[position], 'nm')} in {text_of(green.properties[index], 'name')}"
            for position in range(len(points_m))
            if envelope.contains(points_m[position])
        )
    report.check(not in_parks, "no point on a road that crosses a large park (1 ha or more)", str(in_parks[:6]))
    names: list[str] = [text_of(props, "nm") for props in roads.properties]
    classes: list[int] = [int(number_of(props, "c")) for props in roads.properties]
    ramps: BaseGeometry = shapely.union_all([roads.metric[index] for index in range(len(names)) if not names[index]])
    ramp_distance: float = min(ramps.distance(point) for point in points_m)
    report.check(ramp_distance >= STREET_POINT_RAMP_M, "no point beside an unnamed ramp or service lane", f"closest point is {ramp_distance:.0f} m away")
    ring: BaseGeometry = shapely.union_all([roads.metric[index] for index in range(len(names)) if names[index] == RING_ROAD_NAME])
    ring_distance: float = min(ring.distance(point) for point in points_m)
    report.check(
        ring_distance >= STREET_POINT_RING_ROAD_M and all(text_of(row, "nm") != RING_ROAD_NAME for row in rows),
        "no point on or beside the boulevard périphérique",
        f"closest point is {ring_distance:.0f} m away",
    )
    by_name: dict[str, list[int]] = collections.defaultdict(list)
    for index in range(len(names)):
        by_name[names[index]].append(index)
    off_road: int = 0
    wrong_class: int = 0
    worst: float = 0.0
    used_classes: collections.Counter[int] = collections.Counter()
    for index in range(len(rows)):
        candidates: list[int] = by_name.get(text_of(rows[index], "nm"), [])
        if not candidates:
            off_road += 1
            continue
        best: int = candidates[0]
        distance: float = math.inf
        candidate: int
        for candidate in candidates:
            gap: float = roads.metric[candidate].distance(points_m[index])
            if gap < distance:
                distance = gap
                best = candidate
        worst = max(worst, distance)
        if distance > STREET_POINT_ON_ROAD_M:
            off_road += 1
        if classes[best] not in (1, 2):
            wrong_class += 1
        used_classes[classes[best]] += 1
    report.check(off_road == 0, "every point lies on a road feature carrying its street name", f"largest offset {worst:.2f} m, {off_road} off")
    report.check(wrong_class == 0, "every point is on a class 1 or class 2 street", str(dict(sorted(used_classes.items()))))
    road_tree: shapely.STRtree = shapely.STRtree(roads.metric)
    nearest_other: float = math.inf
    for index in range(len(rows)):
        hit: np.int64
        for hit in road_tree.query(points_m[index], predicate="dwithin", distance=40.0):
            if names[int(hit)] != text_of(rows[index], "nm"):
                nearest_other = min(nearest_other, roads.metric[int(hit)].distance(points_m[index]))
    report.check(nearest_other >= 10.0, "no point sits at a junction with another street", f"closest other street is {nearest_other:.1f} m away")
    deltas: CoordArray = xy[:, None, :] - xy[None, :, :]
    distances: CoordArray = np.sqrt((deltas**2).sum(axis=2))
    np.fill_diagonal(distances, np.inf)
    report.check(float(distances.min()) >= STREET_POINT_MIN_SPACING_M, "points are at least 60 m apart", f"closest pair {float(distances.min()):.1f} m")
    eligible_km: dict[int, float] = {}
    eligible: BaseGeometry = shapely.union_all(
        [roads.metric[index] for index in range(len(names)) if classes[index] in (1, 2) and names[index] and names[index] != RING_ROAD_NAME]
    )
    woods: BaseGeometry = shapely.union_all(
        [green.metric[index] for index in range(len(green.metric)) if text_of(green.properties[index], "kind") == "wood"]
    )
    eligible = shapely.difference(eligible, woods)
    for index in range(len(arrondissements.metric)):
        eligible_km[int(number_of(arrondissements.properties[index], "n"))] = shapely.intersection(eligible, arrondissements.metric[index]).length / 1000.0
    total_km: float = sum(eligible_km.values())
    shares: list[tuple[float, float]] = [(eligible_km[number] / total_km, per_arr[number] / len(rows)) for number in range(1, 21)]
    correlation: float = float(np.corrcoef([pair[0] for pair in shares], [pair[1] for pair in shares])[0, 1])
    report.check(correlation >= 0.9, "points per arrondissement follow street length", f"correlation {correlation:.3f}")
    report.note("arr: points (class 1-2 named street km outside the Bois)")
    report.note(", ".join(f"{number}: {per_arr[number]} ({eligible_km[number]:.0f})" for number in range(1, 21)))
    return rows


def check_against_raw(report: Report, rows: list[JsonObject], raw_dir: pathlib.Path) -> None:
    """Compare every street point with the untouched "voie" download.

    Args:
        report: Result collector.
        rows: The street-point rows.
        raw_dir: Folder holding the raw downloads (one sub-folder per dataset).

    Returns:
        None.
    """
    report.section("street-points.json against the raw 'voie' dataset")
    document: JsonValue = json.loads((raw_dir / "voie" / "voie.geojson").read_text(encoding="utf-8"))
    features: JsonValue = document.get("features") if isinstance(document, dict) else None
    names: list[str] = []
    types: list[str] = []
    lines: list[BaseGeometry] = []
    feature: JsonValue
    for feature in features if isinstance(features, list) else []:
        if not isinstance(feature, dict) or not isinstance(feature.get("geometry"), dict):
            continue
        props: JsonValue = feature.get("properties")
        raw_name: str = text_of(props, "l_longmin") if isinstance(props, dict) else ""
        names.append("" if PROVISIONAL_NAME_RE.search(raw_name) else ARRONDISSEMENT_SUFFIX_RE.sub("", raw_name).strip())
        types.append(text_of(props, "c_desi") if isinstance(props, dict) else "")
        lines.append(to_metric(shapely.geometry.shape(feature["geometry"])))
    tree: shapely.STRtree = shapely.STRtree(lines)
    wrong_nearest: list[str] = []
    far: list[str] = []
    crowded: list[str] = []
    worst_same: float = 0.0
    closest_other: float = math.inf
    row: JsonObject
    for row in rows:
        spot: shapely.Point = point_m(number_of(row, "lon"), number_of(row, "lat"))
        name: str = text_of(row, "nm")
        same: float = math.inf
        other: float = math.inf
        other_name: str = ""
        hit: np.int64
        for hit in tree.query(spot, predicate="dwithin", distance=60.0):
            distance: float = lines[int(hit)].distance(spot)
            if names[int(hit)] == name:
                same = min(same, distance)
            elif types[int(hit)] != "SOUT" and distance < other:
                other = distance
                other_name = names[int(hit)] or "(unnamed)"
        worst_same = max(worst_same, same if math.isfinite(same) else 999.0)
        closest_other = min(closest_other, other)
        if same > RAW_SAME_STREET_M:
            far.append(f"{name} ({same:.1f} m)")
        if other <= same:
            wrong_nearest.append(f"{name} vs {other_name} ({other:.1f} m <= {same:.1f} m)")
        if other < RAW_OTHER_STREET_M:
            crowded.append(f"{name} vs {other_name} ({other:.1f} m)")
    report.note(f"{len(lines)} raw street lines loaded")
    report.check(not far, "each point is on the raw centre line of the street it names", f"largest offset {worst_same:.2f} m; {far[:5]}")
    report.check(not wrong_nearest, "the named street is the nearest raw street for every point", str(wrong_nearest[:5]))
    report.check(not crowded, "no other raw street (tunnels aside) within 8 m of a point", f"closest other street {closest_other:.1f} m; {crowded[:5]}")


def parse_arguments() -> argparse.Namespace:
    """Read the command-line options.

    Args:
        None.

    Returns:
        The parsed options: data_dir and raw_dir.
    """
    default_data: pathlib.Path = pathlib.Path(__file__).resolve().parent.parent / "data" / "map"
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description="Validate the map data files.")
    parser.add_argument("--data-dir", type=pathlib.Path, default=default_data, help="folder holding the map data files")
    parser.add_argument("--raw-dir", type=pathlib.Path, default=None, help="raw download folder, for the independent street-name check")
    return parser.parse_args()


def main() -> int:
    """Run every check and print a summary.

    Args:
        None.

    Returns:
        Process exit status: 0 when all checks pass, 1 otherwise.
    """
    options: argparse.Namespace = parse_arguments()
    data_dir: pathlib.Path = options.data_dir
    report: Report = Report(0, 0)
    check_sizes(report, data_dir)
    layers: dict[str, Layer] = {name: load_layer(report, data_dir, name) for name in GEOJSON_FILES}
    check_arrondissements(report, layers["arrondissements.json"], layers["paris-outline.json"])
    check_water(report, layers["water.json"], layers["paris-outline.json"])
    check_green(report, layers["green.json"], layers["paris-outline.json"])
    check_roads(report, layers["roads.json"])
    check_labels(
        report, data_dir, layers["arrondissements.json"], layers["water.json"], layers["green.json"], layers["roads.json"]
    )
    rows: list[JsonObject] = check_street_points(
        report,
        data_dir,
        layers["arrondissements.json"],
        layers["paris-outline.json"],
        layers["water.json"],
        layers["green.json"],
        layers["roads.json"],
    )
    if options.raw_dir is not None:
        check_against_raw(report, rows, options.raw_dir)
    sources: pathlib.Path = data_dir / "SOURCES.md"
    report.section("SOURCES.md")
    report.check(sources.exists() and "ODbL" in sources.read_text(encoding="utf-8"), "SOURCES.md exists and states the licence")
    print(f"\n{report.passed} checks passed, {report.failed} failed")
    return 0 if report.failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
