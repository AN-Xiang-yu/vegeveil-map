#!/usr/bin/env python3
"""Render a PNG preview of the map data files with matplotlib.

The picture is only a quick visual check of the data produced by
build_map_data.py: water in blue, green areas in green, roads by class,
arrondissement borders, label points and street points. It is not the style
of the final map.

Usage:

    python3 -I tools/preview_map_data.py --out /some/folder/preview.png
    python3 -I tools/preview_map_data.py --out zoom.png --bbox 2.33 48.845 2.37 48.865 \
        --names arr,landmark,quartier --street-names

Requirements: matplotlib, numpy.
"""

import argparse
import json
import math
import pathlib
import sys

import matplotlib

matplotlib.use("Agg")

import matplotlib.axes
import matplotlib.collections
import matplotlib.figure
import matplotlib.patches
import matplotlib.path
import matplotlib.pyplot as plt
import numpy as np
import numpy.typing as npt

type JsonValue = None | bool | int | float | str | list[JsonValue] | dict[str, JsonValue]
type JsonObject = dict[str, JsonValue]
type CoordArray = npt.NDArray[np.float64]
type CodeArray = npt.NDArray[np.uint8]

LAND_COLOUR: str = "#f6f1e7"
OUTSIDE_COLOUR: str = "#e4e0d8"
WATER_COLOUR: str = "#8ecbf0"
GREEN_COLOURS: dict[str, str] = {
    "wood": "#9ad6a0",
    "park": "#aee3a6",
    "garden": "#b9e8b0",
    "cemetery": "#c5dcc0",
    "promenade": "#c9ecc0",
    "sport": "#cfe8a8",
    "verge": "#d6ecd0",
}
ROAD_STYLES: dict[int, tuple[str, float]] = {
    3: ("#c9c2b6", 0.35),
    2: ("#a39c90", 0.6),
    1: ("#e8964a", 1.3),
}
BORDER_COLOUR: str = "#7a4fd0"
LABEL_COLOURS: dict[str, str] = {"arr": "#5b2fc0", "quartier": "#b03a8c", "landmark": "#c0392b"}
STREET_POINT_COLOUR: str = "#111111"


def load_json(path: pathlib.Path) -> JsonValue:
    """Read a JSON document.

    Args:
        path: File to read.

    Returns:
        The parsed document.
    """
    return json.loads(path.read_text(encoding="utf-8"))


def features_of(path: pathlib.Path) -> list[JsonObject]:
    """Read the features of a GeoJSON FeatureCollection.

    Args:
        path: GeoJSON file.

    Returns:
        The feature objects.
    """
    document: JsonValue = load_json(path)
    features: list[JsonObject] = []
    if isinstance(document, dict):
        items: JsonValue = document.get("features")
        if isinstance(items, list):
            item: JsonValue
            for item in items:
                if isinstance(item, dict):
                    features.append(item)
    return features


def rows_of(path: pathlib.Path) -> list[JsonObject]:
    """Read a JSON array of objects.

    Args:
        path: JSON file holding an array.

    Returns:
        The objects of the array.
    """
    document: JsonValue = load_json(path)
    rows: list[JsonObject] = []
    if isinstance(document, list):
        item: JsonValue
        for item in document:
            if isinstance(item, dict):
                rows.append(item)
    return rows


def polygon_groups(geometry: JsonValue) -> list[list[CoordArray]]:
    """List the polygons of a GeoJSON geometry as groups of rings.

    Args:
        geometry: GeoJSON Polygon or MultiPolygon geometry object.

    Returns:
        One list of ring coordinate arrays per polygon.
    """
    groups: list[list[CoordArray]] = []
    if not isinstance(geometry, dict):
        return groups
    kind: JsonValue = geometry.get("type")
    coordinates: JsonValue = geometry.get("coordinates")
    if not isinstance(coordinates, list):
        return groups
    polygons: list[JsonValue] = [coordinates] if kind == "Polygon" else list(coordinates) if kind == "MultiPolygon" else []
    polygon: JsonValue
    for polygon in polygons:
        if isinstance(polygon, list):
            groups.append([np.asarray(ring, dtype=np.float64) for ring in polygon])
    return groups


def line_parts(geometry: JsonValue) -> list[CoordArray]:
    """List the line strings of a GeoJSON geometry as coordinate arrays.

    Args:
        geometry: GeoJSON LineString or MultiLineString geometry object.

    Returns:
        One coordinate array per line string.
    """
    parts: list[CoordArray] = []
    if not isinstance(geometry, dict):
        return parts
    kind: JsonValue = geometry.get("type")
    coordinates: JsonValue = geometry.get("coordinates")
    if not isinstance(coordinates, list):
        return parts
    if kind == "LineString":
        parts.append(np.asarray(coordinates, dtype=np.float64))
    elif kind == "MultiLineString":
        line: JsonValue
        for line in coordinates:
            parts.append(np.asarray(line, dtype=np.float64))
    return parts


def compound_path(rings: list[CoordArray]) -> matplotlib.path.Path:
    """Build one matplotlib path from the rings of a polygon (holes included).

    Args:
        rings: Exterior ring followed by the holes.

    Returns:
        A compound path that fills the polygon and leaves the holes empty.
    """
    vertices: list[CoordArray] = []
    codes: list[CodeArray] = []
    ring: CoordArray
    for ring in rings:
        ring_codes: CodeArray = np.full(len(ring), matplotlib.path.Path.LINETO, dtype=np.uint8)
        ring_codes[0] = matplotlib.path.Path.MOVETO
        ring_codes[-1] = matplotlib.path.Path.CLOSEPOLY
        vertices.append(ring)
        codes.append(ring_codes)
    return matplotlib.path.Path(np.concatenate(vertices), np.concatenate(codes))


def draw_polygons(
    axes: matplotlib.axes.Axes,
    features: list[JsonObject],
    face: str,
    edge: str,
    line_width: float,
    z_order: float,
) -> None:
    """Draw the polygons of some features with one style.

    Args:
        axes: Target axes.
        features: GeoJSON features with polygonal geometry.
        face: Fill colour, or "none".
        edge: Outline colour, or "none".
        line_width: Outline width in points.
        z_order: Drawing order.

    Returns:
        None.
    """
    patches: list[matplotlib.patches.PathPatch] = []
    feature: JsonObject
    for feature in features:
        rings: list[CoordArray]
        for rings in polygon_groups(feature.get("geometry")):
            patches.append(matplotlib.patches.PathPatch(compound_path(rings)))
    if patches:
        axes.add_collection(
            matplotlib.collections.PatchCollection(
                patches, facecolor=face, edgecolor=edge, linewidth=line_width, zorder=z_order
            )
        )


def text_property(feature: JsonObject, key: str) -> str:
    """Read a text property of a GeoJSON feature.

    Args:
        feature: GeoJSON feature.
        key: Property name.

    Returns:
        The text, or an empty string.
    """
    properties: JsonValue = feature.get("properties")
    value: JsonValue = properties.get(key) if isinstance(properties, dict) else None
    return value if isinstance(value, str) else ""


def number_property(row: JsonObject, key: str) -> float:
    """Read a numeric value of a JSON object.

    Args:
        row: JSON object.
        key: Key to read.

    Returns:
        The number, or NaN when it is missing.
    """
    value: JsonValue = row.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return math.nan
    return float(value)


def in_view(lon: float, lat: float, bbox: tuple[float, float, float, float]) -> bool:
    """Tell whether a position lies inside the drawn extent.

    Args:
        lon: Longitude.
        lat: Latitude.
        bbox: (lon_min, lat_min, lon_max, lat_max) of the view.

    Returns:
        True when the position is visible.
    """
    return bbox[0] <= lon <= bbox[2] and bbox[1] <= lat <= bbox[3]


def render(
    data_dir: pathlib.Path,
    out_path: pathlib.Path,
    bbox: tuple[float, float, float, float] | None,
    width_px: int,
    named_kinds: frozenset[str],
    street_names: bool,
    road_names: bool,
    scale: float,
) -> tuple[int, int]:
    """Draw all layers and save the PNG.

    Args:
        data_dir: Folder holding the map data files.
        out_path: PNG file to write.
        bbox: (lon_min, lat_min, lon_max, lat_max) to draw, or None for everything.
        width_px: Width of the image in pixels.
        named_kinds: Label types whose names are written next to their point.
        street_names: When True, write the street name next to every street point.
        road_names: When True, write road names at the middle of the roads in view.
        scale: Multiplier for line widths, marker sizes and font sizes.

    Returns:
        (width, height) of the image in pixels.
    """
    outline: list[JsonObject] = features_of(data_dir / "paris-outline.json")
    arrondissements: list[JsonObject] = features_of(data_dir / "arrondissements.json")
    water: list[JsonObject] = features_of(data_dir / "water.json")
    green: list[JsonObject] = features_of(data_dir / "green.json")
    roads: list[JsonObject] = features_of(data_dir / "roads.json")
    labels: list[JsonObject] = rows_of(data_dir / "labels.json")
    points: list[JsonObject] = rows_of(data_dir / "street-points.json")

    if bbox is None:
        rings: list[CoordArray] = [ring for feature in outline for group in polygon_groups(feature.get("geometry")) for ring in group]
        everything: CoordArray = np.concatenate(rings)
        pad: float = 0.004
        bbox = (
            float(everything[:, 0].min()) - pad,
            float(everything[:, 1].min()) - pad,
            float(everything[:, 0].max()) + pad,
            float(everything[:, 1].max()) + pad,
        )
    aspect: float = 1.0 / math.cos(math.radians((bbox[1] + bbox[3]) / 2.0))
    height_px: int = int(round(width_px * (bbox[3] - bbox[1]) * aspect / (bbox[2] - bbox[0])))
    dpi: int = 100
    figure: matplotlib.figure.Figure = plt.figure(figsize=(width_px / dpi, height_px / dpi), dpi=dpi)
    axes: matplotlib.axes.Axes = figure.add_axes((0.0, 0.0, 1.0, 1.0))
    axes.set_facecolor(OUTSIDE_COLOUR)

    draw_polygons(axes, outline, LAND_COLOUR, "none", 0.0, 1.0)
    kind: str
    colour: str
    for kind, colour in GREEN_COLOURS.items():
        draw_polygons(axes, [item for item in green if text_property(item, "kind") == kind], colour, "none", 0.0, 2.0)
    draw_polygons(axes, water, WATER_COLOUR, "none", 0.0, 3.0)

    road_class: int
    style: tuple[str, float]
    for road_class, style in ROAD_STYLES.items():
        segments: list[CoordArray] = []
        road: JsonObject
        for road in roads:
            properties: JsonValue = road.get("properties")
            if isinstance(properties, dict) and properties.get("c") == road_class:
                segments.extend(line_parts(road.get("geometry")))
        axes.add_collection(
            matplotlib.collections.LineCollection(
                segments, colors=style[0], linewidths=style[1] * scale, zorder=4.0 + (3 - road_class) * 0.1, capstyle="round"
            )
        )
    draw_polygons(axes, arrondissements, "none", BORDER_COLOUR, 0.9 * scale, 6.0)

    if road_names:
        for road in roads:
            name: str = text_property(road, "nm")
            parts: list[CoordArray] = line_parts(road.get("geometry"))
            if not name or not parts:
                continue
            longest: CoordArray = max(parts, key=len)
            middle: CoordArray = longest[len(longest) // 2] if len(longest) > 2 else (longest[0] + longest[-1]) / 2.0
            if in_view(float(middle[0]), float(middle[1]), bbox):
                axes.text(float(middle[0]), float(middle[1]), name, fontsize=4.2 * scale, color="#555555", ha="center", va="center", zorder=7.0)

    visible_points: list[JsonObject] = [
        row for row in points if in_view(number_property(row, "lon"), number_property(row, "lat"), bbox)
    ]
    if visible_points:
        axes.scatter(
            [number_property(row, "lon") for row in visible_points],
            [number_property(row, "lat") for row in visible_points],
            s=5.0 * scale * scale,
            c=STREET_POINT_COLOUR,
            linewidths=0.0,
            zorder=8.0,
        )
    row: JsonObject
    if street_names:
        for row in visible_points:
            label: JsonValue = row.get("nm")
            axes.text(
                number_property(row, "lon"), number_property(row, "lat"), f" {label}", fontsize=4.6 * scale, color="#000000", ha="left", va="bottom", zorder=9.0
            )

    for row in labels:
        label_kind: JsonValue = row.get("t")
        label_name: JsonValue = row.get("name")
        lon: float = number_property(row, "lon")
        lat: float = number_property(row, "lat")
        if not isinstance(label_kind, str) or not isinstance(label_name, str) or not in_view(lon, lat, bbox):
            continue
        marker: str = {"arr": "s", "quartier": "o", "landmark": "*"}.get(label_kind, "o")
        size: float = {"arr": 26.0, "quartier": 7.0, "landmark": 60.0}.get(label_kind, 8.0) * scale * scale
        axes.scatter([lon], [lat], s=size, c=LABEL_COLOURS.get(label_kind, "#000000"), marker=marker, linewidths=0.4, edgecolors="#ffffff", zorder=10.0)
        if label_kind in named_kinds:
            font_size: float = {"arr": 11.0, "quartier": 5.0, "landmark": 6.5}.get(label_kind, 6.0) * scale
            axes.text(
                lon, lat, f" {label_name}", fontsize=font_size, color=LABEL_COLOURS.get(label_kind, "#000000"),
                ha="left", va="center", zorder=11.0, fontweight="bold" if label_kind == "arr" else "normal",
            )

    axes.set_xlim(bbox[0], bbox[2])
    axes.set_ylim(bbox[1], bbox[3])
    axes.set_aspect(aspect)
    axes.set_axis_off()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    figure.savefig(out_path, dpi=dpi)
    plt.close(figure)
    return (width_px, height_px)


def parse_arguments() -> argparse.Namespace:
    """Read the command-line options.

    Args:
        None.

    Returns:
        The parsed options.
    """
    default_data: pathlib.Path = pathlib.Path(__file__).resolve().parent.parent / "data" / "map"
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description="Render a PNG preview of the map data.")
    parser.add_argument("--data-dir", type=pathlib.Path, default=default_data, help="folder holding the map data files")
    parser.add_argument("--out", type=pathlib.Path, required=True, help="PNG file to write (keep it outside the repository)")
    parser.add_argument("--bbox", type=float, nargs=4, metavar=("LON0", "LAT0", "LON1", "LAT1"), help="extent to draw; default is the whole city")
    parser.add_argument("--width", type=int, default=2400, help="image width in pixels")
    parser.add_argument("--names", default="arr,landmark", help="comma-separated label types whose names are written")
    parser.add_argument("--street-names", action="store_true", help="write the street name next to every street point")
    parser.add_argument("--road-names", action="store_true", help="write road names at the middle of the roads in view")
    parser.add_argument("--scale", type=float, default=1.0, help="multiplier for line widths, markers and fonts")
    return parser.parse_args()


def main() -> int:
    """Render the preview and report where it was written.

    Args:
        None.

    Returns:
        Process exit status, 0 on success.
    """
    options: argparse.Namespace = parse_arguments()
    bbox: tuple[float, float, float, float] | None = None
    if options.bbox is not None:
        bbox = (float(options.bbox[0]), float(options.bbox[1]), float(options.bbox[2]), float(options.bbox[3]))
    named: frozenset[str] = frozenset(part.strip() for part in str(options.names).split(",") if part.strip())
    size: tuple[int, int] = render(
        options.data_dir,
        options.out,
        bbox,
        int(options.width),
        named,
        bool(options.street_names),
        bool(options.road_names),
        float(options.scale),
    )
    print(f"wrote {options.out} ({size[0]} x {size[1]} px)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
