#!/usr/bin/env python3
"""Build the building blocks layer (buildings.json) used by the map prototype.

The script downloads the built volumes ("Volumes bâtis", dataset
volumesbatisparis) that the City of Paris publishes on opendata.paris.fr
(Opendatasoft Explore API v2.1) around one point, and derives one small GeoJSON
file that a static MapLibre GL JS page can extrude as simple white blocks:

    buildings.json    building footprints (Polygon or MultiPolygon), each with
                      exactly one property "h": the height in whole metres

The dataset gives storey counts, not metres. h is 3 m for every storey, the
ground floor included, plus 3 m for the roof (12 m when the storey count is
missing). data/map/SOURCES.md describes every step; --write-sources (re)writes
the section of that file about this layer, between two marker comments.
tools/build_map_data.py writes the rest of SOURCES.md again and carries that
section over unchanged, so rerun this script with --write-sources only when the
buildings themselves change.

Usage (isolated mode, because the raw downloads are untrusted input):

    python3 -I tools/build_buildings.py --raw-dir /a/folder/outside/the/repo
    python3 -I tools/build_buildings.py --raw-dir ... --refresh           # re-download
    python3 -I tools/build_buildings.py --raw-dir ... --radius 900 --center 2.3725,48.8655
    python3 -I tools/build_buildings.py --raw-dir ... --write-sources     # also SOURCES.md

Requirements: Python >= 3.12, shapely >= 2.1 (for shapely.orient_polygons), pyproj,
numpy. All geometry work happens in Lambert-93 metres (EPSG:2154); the output is
WGS84 longitude/latitude. The same cached download gives the same output bytes with
the same shapely/GEOS and pyproj/PROJ versions (the delivered file was built with
shapely 2.2.0, GEOS 3.14.1 and PROJ 9.8.1; other versions can round differently).
"""

import argparse
import dataclasses
import datetime
import gzip
import hashlib
import http.client
import io
import json
import math
import os
import pathlib
import re
import statistics
import sys
import tempfile
import textwrap
import time
import urllib.error
import urllib.parse
import urllib.request

import numpy as np
import numpy.typing as npt
import pyproj
import shapely
import shapely.errors
import shapely.geometry
from shapely.geometry.base import BaseGeometry

type JsonValue = None | bool | int | float | str | list[JsonValue] | dict[str, JsonValue]
type JsonObject = dict[str, JsonValue]
type CoordArray = npt.NDArray[np.float64]
type Polygonal = shapely.Polygon | shapely.MultiPolygon

# --------------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------------

PORTAL_URL: str = "https://opendata.paris.fr"
API_URL: str = PORTAL_URL + "/api/explore/v2.1/catalog/datasets"
LICENCE_PAGE_URL: str = PORTAL_URL + "/page/lalicence/"
DATASET_ID: str = "volumesbatisparis"
EXPORT_FIELDS: tuple[str, ...] = (
    "n_sq_vb", "c_nat_b", "l_b_u", "b_rdc", "nb_pl", "h_et_max", "c_src", "d_maj", "geom",
)
USER_AGENT: str = "map-data-builder/1.0"
HTTP_TIMEOUT_S: float = 300.0
HTTP_ATTEMPTS: int = 5
HTTP_BACKOFF_S: float = 2.0
HTTP_RETRY_STATUSES: frozenset[int] = frozenset({408, 429, 500, 502, 503, 504})
MIN_REQUEST_INTERVAL_S: float = 0.5

DEFAULT_CENTER: tuple[float, float] = (2.3725, 48.8655)
DEFAULT_RADIUS_M: float = 900.0
DOWNLOAD_MARGIN_M: float = 50.0

STOREY_M: int = 3
ROOF_M: int = 3
HEIGHT_CLASS_M: int = 3
MAX_HEIGHT_M: int = 45
FALLBACK_HEIGHT_M: int = 12
MIN_VOLUME_M2: float = 12.0
MERGE_GRID_M: float = 0.01
SIMPLIFY_TOLERANCE_M: float = 0.7
MIN_HOLE_M2: float = 20.0
MIN_PART_M2: float = 30.0
MIN_SHARED_BORDER_M: float = 0.5
COORD_DECIMALS: int = 5
MIN_OUTPUT_PART_M2: float = 5.0

# Gaps that the left-out small volumes leave in the blocks, measured for SOURCES.md only: a gap of
# at least MIN_GAP_M2 counts as a pit when blocks cover GAP_ENCLOSED_SHARE of a GAP_RING_M band around it.
MIN_GAP_M2: float = 5.0
GAP_RING_M: float = 0.8
GAP_ENCLOSED_SHARE: float = 0.85

TARGET_BYTES: int = 1_500_000
LIMIT_BYTES: int = 2_500_000
PLANNED_RADIUS_M: float = 1300.0
RADIUS_STEP_M: float = 50.0

SOURCES_BEGIN: str = "<!-- buildings.json section: written by tools/build_buildings.py --write-sources -->"
SOURCES_END: str = "<!-- end of the buildings.json section -->"
SOURCES_WIDTH: int = 95
NUMBER_UNIT: re.Pattern[str] = re.compile(r"(\d) (m²|m|cm|km|MB|%)(?![\w²])")
NO_BREAK_SPACE: str = "\u00a0"

TO_METRIC: pyproj.Transformer = pyproj.Transformer.from_crs(4326, 2154, always_xy=True)
TO_LONLAT: pyproj.Transformer = pyproj.Transformer.from_crs(2154, 4326, always_xy=True)

# A known place where the volumes are out of date: the Jardin de l'impasse Truillot, which the
# city's green-space dataset (espaces_verts) lists as opened in 2018. These are the N_SQ_VB of the
# volumes lying (more than half of their area; in fact 95 to 100 %) inside that garden's polygon, as
# checked on 2026-12-25. The build leaves them out while their D_MAJ is before the opening year (or
# missing) and says so in SOURCES.md, so an update of these volumes by the city takes over by itself.
STALE_SITE_NAME: str = "Jardin de l'impasse Truillot (66 boulevard Richard-Lenoir)"
STALE_SITE_VOLUME_IDS: frozenset[int] = frozenset(
    {750118677, 750119087, 750119089, 750119090, 750119091, 750121563}
)
STALE_SITE_OPENED: int = 2018


# --------------------------------------------------------------------------
# Records
# --------------------------------------------------------------------------


@dataclasses.dataclass(frozen=True, slots=True)
class DownloadRecord:
    """Metadata of the cached export, as stored in its manifest."""

    dataset_id: str
    title: str
    licence: str
    licence_url: str
    publisher: str
    modified: str
    records_count: int
    page_url: str
    export_url: str
    notice_title: str
    notice_url: str
    downloaded_at: str
    size_bytes: int
    sha256: str
    features_count: int
    path: pathlib.Path


@dataclasses.dataclass(frozen=True, slots=True)
class RawVolume:
    """One built volume read from the export, geometry in metres."""

    volume_id: int
    nature: str
    overhang: str
    ground_floor: int | None
    floors: int | None
    storeys_above_ground: int | None
    source: str
    updated_year: int | None
    geom: Polygonal


@dataclasses.dataclass(frozen=True, slots=True)
class Volume:
    """One built volume kept for the layer, with its height class."""

    volume_id: int
    height_m: int
    geom: Polygonal


@dataclasses.dataclass(frozen=True, slots=True)
class Part:
    """One single polygon of the layer with its height, in metres."""

    height_m: int
    geom: shapely.Polygon


@dataclasses.dataclass(frozen=True, slots=True)
class OutputFeature:
    """One serialised output feature and the key that orders the file."""

    sort_key: tuple[float, float, int, str]
    height_m: int
    vertices: int
    is_multi: bool
    text: str


@dataclasses.dataclass(slots=True)
class BuildStats:
    """Counters printed in the log and quoted in SOURCES.md."""

    downloaded: int = 0
    unreadable: int = 0
    in_radius: int = 0
    no_floor: int = 0
    no_floor_awnings: int = 0
    no_storeys: int = 0
    too_small: int = 0
    too_small_m2: float = 0.0
    kept: int = 0
    kept_simple: int = 0
    kept_overhang: int = 0
    kept_unknown_nature: int = 0
    kept_without_ground_floor: int = 0
    kept_sources: dict[str, int] = dataclasses.field(default_factory=dict)
    kept_update_years: dict[int, int] = dataclasses.field(default_factory=dict)
    stale_site_volumes: int = 0
    stale_site_m2: float = 0.0
    stale_site_years: set[int] = dataclasses.field(default_factory=set)
    capped: int = 0
    max_raw_height_m: int = 0
    merged_parts: int = 0
    small_parts: int = 0
    absorbed_parts: int = 0
    dropped_parts: int = 0
    holes_filled: int = 0
    tiny_pieces: int = 0
    gap_m2: float = 0.0
    pits: int = 0
    pits_m2: float = 0.0
    largest_pit_m2: float = 0.0
    largest_gap_m2: float = 0.0
    largest_gap_at: tuple[float, float] = (0.0, 0.0)
    features: int = 0
    multipolygons: int = 0
    vertices: int = 0
    capped_features: int = 0
    size_bytes: int = 0
    gzip_bytes: int = 0
    h_min: int = 0
    h_median: float = 0.0
    h_max: int = 0


# --------------------------------------------------------------------------
# Small helpers
# --------------------------------------------------------------------------


def log(message: str) -> None:
    """Print a progress line immediately.

    Args:
        message: Text to print.

    Returns:
        None.
    """
    print(message, flush=True)


def get_str(properties: JsonObject, key: str) -> str:
    """Read a text property, treating missing or null values as empty.

    Args:
        properties: Property mapping of a raw feature or of the metadata.
        key: Property name.

    Returns:
        The stripped text value, or an empty string.
    """
    value: JsonValue = properties.get(key)
    return value.strip() if isinstance(value, str) else ""


def get_int(properties: JsonObject, key: str) -> int | None:
    """Read a whole-number property that the portal may store as a float.

    Args:
        properties: Property mapping of a raw feature or of the metadata.
        key: Property name.

    Returns:
        The value as an int, or None when it is missing, not numeric or not whole.
    """
    value: JsonValue = properties.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and (not math.isfinite(value) or value != round(value)):
        return None
    return int(value)


def get_object(properties: JsonObject, key: str) -> JsonObject:
    """Read a nested object, treating anything else as empty.

    Args:
        properties: Parsed JSON object.
        key: Member name.

    Returns:
        The member when it is an object, else an empty dict.
    """
    value: JsonValue = properties.get(key)
    return value if isinstance(value, dict) else {}


def get_year(properties: JsonObject, key: str) -> int | None:
    """Read the year of an ISO 8601 date property.

    Args:
        properties: Property mapping of a raw feature.
        key: Property name.

    Returns:
        The four-digit year, or None when the value is not a date.
    """
    text: str = get_str(properties, key)
    return int(text[:4]) if len(text) >= 10 and text[:4].isdigit() and text[4] == "-" else None


def parse_center(text: str) -> tuple[float, float]:
    """Read a "longitude,latitude" pair given on the command line.

    Args:
        text: Two decimal numbers separated by a comma.

    Returns:
        The longitude and latitude in degrees.
    """
    pieces: list[str] = [piece.strip() for piece in text.split(",")]
    if len(pieces) != 2:
        raise argparse.ArgumentTypeError("expected LON,LAT, for example 2.3725,48.8655")
    error: ValueError
    try:
        lon: float = float(pieces[0])
        lat: float = float(pieces[1])
    except ValueError as error:
        raise argparse.ArgumentTypeError(f"not a number in {text!r}") from error
    if not (-180.0 <= lon <= 180.0 and -90.0 <= lat <= 90.0):
        raise argparse.ArgumentTypeError(f"not a longitude,latitude pair: {text!r}")
    return lon, lat


def is_inside(path: pathlib.Path, folder: pathlib.Path) -> bool:
    """Tell whether a path lies inside a folder (or is the folder).

    Args:
        path: Path to test.
        folder: Folder that might contain it.

    Returns:
        True when the resolved path is the folder or below it.
    """
    resolved: pathlib.Path = path.resolve()
    base: pathlib.Path = folder.resolve()
    return resolved == base or base in resolved.parents


# --------------------------------------------------------------------------
# Download
# --------------------------------------------------------------------------


@dataclasses.dataclass(slots=True)
class PoliteClient:
    """HTTP GET with a minimum pause between requests and retries with backoff."""

    min_interval_s: float
    last_request_at: float = -math.inf

    def get(self, url: str) -> bytes:
        """Download a URL through the environment's HTTPS proxy.

        Args:
            url: Absolute HTTPS URL.

        Returns:
            The response body, gunzipped when the server compressed it.
        """
        request: urllib.request.Request = urllib.request.Request(
            url, headers={"User-Agent": USER_AGENT, "Accept-Encoding": "gzip"}
        )
        last_error: Exception | None = None
        error: urllib.error.URLError | http.client.HTTPException | OSError
        attempt: int
        for attempt in range(1, HTTP_ATTEMPTS + 1):
            self.pause()
            delay_s: float = HTTP_BACKOFF_S * 2.0 ** (attempt - 1)
            try:
                response: http.client.HTTPResponse = urllib.request.urlopen(request, timeout=HTTP_TIMEOUT_S)
                try:
                    body: bytes = response.read()
                    encoding: str = response.headers.get("Content-Encoding", "")
                finally:
                    response.close()
                return gzip.decompress(body) if encoding.lower() == "gzip" else body
            except urllib.error.HTTPError as error:
                last_error = error
                if error.code not in HTTP_RETRY_STATUSES:
                    raise RuntimeError(f"HTTP {error.code} for {url}") from error
                retry_after: str = error.headers.get("Retry-After", "") if error.headers else ""
                if retry_after.isdigit():
                    delay_s = max(delay_s, min(float(retry_after), 120.0))
            except (urllib.error.URLError, http.client.HTTPException, OSError) as error:
                last_error = error
            if attempt < HTTP_ATTEMPTS:
                log(f"  attempt {attempt}/{HTTP_ATTEMPTS} failed ({last_error}); retrying in {delay_s:g} s")
                time.sleep(delay_s)
        raise RuntimeError(f"could not download {url}: {last_error}")

    def pause(self) -> None:
        """Wait until the minimum interval since the previous request has passed.

        Args:
            None.

        Returns:
            None.
        """
        wait_s: float = self.last_request_at + self.min_interval_s - time.monotonic()
        if wait_s > 0.0:
            time.sleep(wait_s)
        self.last_request_at = time.monotonic()


def export_url(center: tuple[float, float], radius_m: float) -> str:
    """Build the export URL of the volumes whose centre lies within a distance of a point.

    Args:
        center: Longitude and latitude of the point.
        radius_m: Distance in metres, applied by the portal to the volume centres.

    Returns:
        The GeoJSON export URL with the field list, the filter and a stable order.
    """
    query: str = urllib.parse.urlencode(
        {
            "select": ",".join(EXPORT_FIELDS),
            "where": f"within_distance(geom_x_y, geom'POINT({center[0]:.6f} {center[1]:.6f})', {radius_m:.0f}m)",
            "order_by": "n_sq_vb",
        }
    )
    return f"{API_URL}/{DATASET_ID}/exports/geojson?{query}"


def download_volumes(
    client: PoliteClient, raw_dir: pathlib.Path, center: tuple[float, float], radius_m: float, refresh: bool
) -> DownloadRecord:
    """Fetch the filtered export and the dataset metadata, or reuse the cache.

    Args:
        client: HTTP client that spaces and retries the requests.
        raw_dir: Cache folder outside the repository.
        center: Longitude and latitude of the centre of the layer.
        radius_m: Download radius in metres (the layer radius plus a margin).
        refresh: When True, download again even if a cached copy exists.

    Returns:
        The record read from the cached manifest.
    """
    folder: pathlib.Path = raw_dir / DATASET_ID
    url: str = export_url(center, radius_m)
    query_key: str = hashlib.sha256(url.encode("utf-8")).hexdigest()[:10]
    stem: str = f"{DATASET_ID}_{center[0]:.5f}_{center[1]:.5f}_{radius_m:.0f}m_{query_key}"
    data_path: pathlib.Path = folder / f"{stem}.geojson"
    manifest_path: pathlib.Path = folder / f"{stem}.manifest.json"
    meta_path: pathlib.Path = folder / f"{stem}.metadata.json"
    if refresh or not data_path.exists() or not manifest_path.exists():
        folder.mkdir(parents=True, exist_ok=True)
        log(f"downloading the metadata of {DATASET_ID} ...")
        meta_raw: bytes = client.get(f"{API_URL}/{DATASET_ID}")
        log(f"downloading the volumes within {radius_m:.0f} m of {center[0]}, {center[1]} ...")
        data_raw: bytes = client.get(url)
        downloaded_at: str = datetime.datetime.now(datetime.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        meta: JsonObject = json.loads(meta_raw.decode("utf-8"))
        default: JsonObject = get_object(get_object(meta, "metas"), "default")
        notice_title: str = ""
        notice_url: str = ""
        attachments: JsonValue = meta.get("attachments")
        if isinstance(attachments, list) and attachments and isinstance(attachments[0], dict):
            notice_title = get_str(attachments[0], "title")
            notice_url = get_str(attachments[0], "url")
        document: JsonValue = json.loads(data_raw.decode("utf-8"))
        features: JsonValue = document.get("features") if isinstance(document, dict) else None
        if not isinstance(features, list):
            raise ValueError("the export is not a GeoJSON FeatureCollection")
        manifest: JsonObject = {
            "dataset_id": DATASET_ID,
            "title": get_str(default, "title"),
            "licence": get_str(default, "license"),
            "licence_url": get_str(default, "license_url"),
            "publisher": get_str(default, "publisher"),
            "modified": get_str(default, "modified"),
            "records_count": get_int(default, "records_count") or 0,
            "page_url": f"{PORTAL_URL}/explore/dataset/{DATASET_ID}/",
            "export_url": url,
            "notice_title": notice_title,
            "notice_url": notice_url,
            "downloaded_at": downloaded_at,
            "size_bytes": len(data_raw),
            "sha256": hashlib.sha256(data_raw).hexdigest(),
            "features_count": len(features),
        }
        data_path.write_bytes(data_raw)
        meta_path.write_bytes(meta_raw)
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    stored: JsonObject = json.loads(manifest_path.read_text(encoding="utf-8"))
    if get_str(stored, "export_url") != url:
        raise ValueError(f"{manifest_path} was made by another query; run again with --refresh")
    if hashlib.sha256(data_path.read_bytes()).hexdigest() != get_str(stored, "sha256"):
        raise ValueError(f"{data_path} does not match its manifest; run again with --refresh")
    return DownloadRecord(
        dataset_id=get_str(stored, "dataset_id"),
        title=get_str(stored, "title"),
        licence=get_str(stored, "licence"),
        licence_url=get_str(stored, "licence_url"),
        publisher=get_str(stored, "publisher"),
        modified=get_str(stored, "modified"),
        records_count=get_int(stored, "records_count") or 0,
        page_url=get_str(stored, "page_url"),
        export_url=get_str(stored, "export_url"),
        notice_title=get_str(stored, "notice_title"),
        notice_url=get_str(stored, "notice_url"),
        downloaded_at=get_str(stored, "downloaded_at"),
        size_bytes=get_int(stored, "size_bytes") or 0,
        sha256=get_str(stored, "sha256"),
        features_count=get_int(stored, "features_count") or 0,
        path=data_path,
    )


# --------------------------------------------------------------------------
# Geometry helpers
# --------------------------------------------------------------------------


def project_coords(coords: CoordArray) -> CoordArray:
    """Convert an array of lon/lat pairs to Lambert-93 metres.

    Args:
        coords: Array of shape (n, 2) holding longitude and latitude.

    Returns:
        Array of shape (n, 2) holding easting and northing in metres.
    """
    projected: tuple[CoordArray, CoordArray] = TO_METRIC.transform(coords[:, 0], coords[:, 1])
    return np.column_stack(projected)


def unproject_coords(coords: CoordArray) -> CoordArray:
    """Convert an array of Lambert-93 pairs to lon/lat.

    Args:
        coords: Array of shape (n, 2) holding easting and northing in metres.

    Returns:
        Array of shape (n, 2) holding longitude and latitude, not rounded.
    """
    unprojected: tuple[CoordArray, CoordArray] = TO_LONLAT.transform(coords[:, 0], coords[:, 1])
    return np.column_stack(unprojected)


def explode_polygons(geom: BaseGeometry) -> list[shapely.Polygon]:
    """Collect every non-empty polygon found in a geometry.

    Args:
        geom: Polygon, MultiPolygon or a collection that may contain them.

    Returns:
        The polygons, without lines or points.
    """
    polygons: list[shapely.Polygon] = []
    if isinstance(geom, shapely.Polygon):
        if not geom.is_empty:
            polygons.append(geom)
        return polygons
    if isinstance(geom, (shapely.MultiPolygon, shapely.GeometryCollection)):
        part: BaseGeometry
        for part in geom.geoms:
            polygons.extend(explode_polygons(part))
    return polygons


def valid_polygons(geom: BaseGeometry) -> list[shapely.Polygon]:
    """Repair a possibly invalid areal geometry and return its polygons.

    Args:
        geom: Any areal geometry, valid or not.

    Returns:
        Valid polygons covering the same area.
    """
    return explode_polygons(geom if geom.is_valid else shapely.make_valid(geom))


def as_polygonal(polygons: list[shapely.Polygon]) -> Polygonal:
    """Wrap polygons into the smallest fitting polygonal geometry.

    Args:
        polygons: At least one polygon.

    Returns:
        The polygon itself when there is only one, else a MultiPolygon.
    """
    return polygons[0] if len(polygons) == 1 else shapely.MultiPolygon(polygons)


def without_small_holes(polygon: shapely.Polygon, min_hole_m2: float) -> tuple[shapely.Polygon, int]:
    """Fill the holes of a polygon that are smaller than a threshold.

    Args:
        polygon: Polygon in metres.
        min_hole_m2: Holes below this area are filled.

    Returns:
        The polygon with only its large holes, and the number of holes filled.
    """
    holes: list[shapely.LinearRing] = [
        ring for ring in polygon.interiors if shapely.Polygon(ring).area >= min_hole_m2
    ]
    filled: int = len(polygon.interiors) - len(holes)
    if filled == 0:
        return polygon, 0
    return shapely.Polygon(polygon.exterior, holes), filled


# --------------------------------------------------------------------------
# Volumes
# --------------------------------------------------------------------------


def read_volumes(path: pathlib.Path, stats: BuildStats) -> list[RawVolume]:
    """Load the cached export into typed volumes in metres, ordered by identifier.

    Args:
        path: GeoJSON file written by download_volumes.
        stats: Counters to update (downloaded, unreadable).

    Returns:
        The readable volumes, sorted by their sequential identifier.
    """
    document: JsonValue = json.loads(path.read_text(encoding="utf-8"))
    items: JsonValue = document.get("features") if isinstance(document, dict) else None
    if not isinstance(items, list):
        raise ValueError(f"{path} is not a FeatureCollection")
    volumes: list[RawVolume] = []
    seen: set[int] = set()
    item: JsonValue
    for item in items:
        stats.downloaded += 1
        if not isinstance(item, dict):
            stats.unreadable += 1
            continue
        properties: JsonObject = get_object(item, "properties")
        geometry: JsonObject = get_object(item, "geometry")
        volume_id: int | None = get_int(properties, "n_sq_vb")
        if volume_id is None or volume_id in seen or geometry.get("type") not in ("Polygon", "MultiPolygon"):
            stats.unreadable += 1
            continue
        try:
            shape: BaseGeometry = shapely.geometry.shape(geometry)
        except (ValueError, TypeError, KeyError, IndexError, AttributeError, shapely.errors.ShapelyError):
            stats.unreadable += 1
            continue
        polygons: list[shapely.Polygon] = valid_polygons(shapely.transform(shape, project_coords))
        if not polygons:
            stats.unreadable += 1
            continue
        seen.add(volume_id)
        volumes.append(
            RawVolume(
                volume_id=volume_id,
                nature=get_str(properties, "c_nat_b"),
                overhang=get_str(properties, "l_b_u"),
                ground_floor=get_int(properties, "b_rdc"),
                floors=get_int(properties, "nb_pl"),
                storeys_above_ground=get_int(properties, "h_et_max"),
                source=get_str(properties, "c_src"),
                updated_year=get_year(properties, "d_maj"),
                geom=as_polygonal(polygons),
            )
        )
    volumes.sort(key=raw_volume_id)
    return volumes


def raw_volume_id(volume: RawVolume) -> int:
    """Give the sort key of a raw volume.

    Args:
        volume: Raw volume.

    Returns:
        Its sequential identifier (N_SQ_VB).
    """
    return volume.volume_id


def height_from_storeys(storeys_above_ground: int) -> int:
    """Estimate the height of a volume from its storey count.

    Args:
        storeys_above_ground: H_ET_MAX, the number of storeys above the ground
            floor (R+6 gives 6, a ground-floor-only volume gives 0).

    Returns:
        3 m per storey, ground floor included, plus 3 m for the roof.
    """
    return STOREY_M * (storeys_above_ground + 1) + ROOF_M


def height_class(height_m: int) -> int:
    """Put a height into its 3-metre class.

    Args:
        height_m: Estimated height in metres.

    Returns:
        The nearest multiple of HEIGHT_CLASS_M (with the storey rule every
        height already is one).
    """
    return HEIGHT_CLASS_M * math.floor(height_m / HEIGHT_CLASS_M + 0.5)


def is_stale_site_volume(volume: RawVolume) -> bool:
    """Tell whether a volume is one of the known out-of-date volumes of STALE_SITE_NAME.

    Args:
        volume: Raw volume.

    Returns:
        True when its identifier is listed in STALE_SITE_VOLUME_IDS and its last modification
        (D_MAJ) is missing or older than the year the site became a garden.
    """
    if volume.volume_id not in STALE_SITE_VOLUME_IDS:
        return False
    return volume.updated_year is None or volume.updated_year < STALE_SITE_OPENED


def select_volumes(
    raw: list[RawVolume], center_m: tuple[float, float], radius_m: float, stats: BuildStats
) -> tuple[list[Volume], list[Polygonal]]:
    """Keep the real buildings whose centroid lies within the radius and give them a height.

    Args:
        raw: Volumes read from the export, in metres.
        center_m: Centre of the layer in Lambert-93 metres.
        radius_m: Maximum distance from the centre to a volume centroid.
        stats: Counters to update.

    Returns:
        The kept volumes with their height class, capped at MAX_HEIGHT_M, and the footprints of
        the real buildings left out for being smaller than MIN_VOLUME_M2.
    """
    kept: list[Volume] = []
    small: list[Polygonal] = []
    volume: RawVolume
    for volume in raw:
        centroid: shapely.Point = volume.geom.centroid
        if math.hypot(centroid.x - center_m[0], centroid.y - center_m[1]) > radius_m:
            continue
        stats.in_radius += 1
        if is_stale_site_volume(volume):
            stats.stale_site_volumes += 1
            stats.stale_site_m2 += volume.geom.area
            if volume.updated_year is not None:
                stats.stale_site_years.add(volume.updated_year)
            continue
        if volume.floors is None or volume.floors < 1:
            stats.no_floor += 1
            if "auvent" in volume.overhang.lower():
                stats.no_floor_awnings += 1
            continue
        if volume.geom.area < MIN_VOLUME_M2:
            stats.too_small += 1
            stats.too_small_m2 += volume.geom.area
            small.append(volume.geom)
            continue
        height_m: int
        if volume.storeys_above_ground is None or volume.storeys_above_ground < 0:
            stats.no_storeys += 1
            height_m = FALLBACK_HEIGHT_M
        else:
            height_m = height_class(height_from_storeys(volume.storeys_above_ground))
            stats.max_raw_height_m = max(stats.max_raw_height_m, height_m)
            if height_m > MAX_HEIGHT_M:
                stats.capped += 1
                height_m = MAX_HEIGHT_M
        stats.kept += 1
        if volume.nature == "V":
            stats.kept_simple += 1
        elif volume.nature == "U":
            stats.kept_overhang += 1
        else:
            stats.kept_unknown_nature += 1
        if volume.ground_floor == 0:
            stats.kept_without_ground_floor += 1
        stats.kept_sources[volume.source or "?"] = stats.kept_sources.get(volume.source or "?", 0) + 1
        if volume.updated_year is not None:
            stats.kept_update_years[volume.updated_year] = stats.kept_update_years.get(volume.updated_year, 0) + 1
        kept.append(Volume(volume.volume_id, height_m, volume.geom))
    return kept, small


# --------------------------------------------------------------------------
# Blocks
# --------------------------------------------------------------------------


def merge_by_class(volumes: list[Volume], stats: BuildStats) -> list[Part]:
    """Dissolve touching volumes of the same height class and split the result.

    Args:
        volumes: Kept volumes in metres.
        stats: Counters to update (merged_parts).

    Returns:
        Single polygons with their height, ordered by height then GEOS output order.
    """
    groups: dict[int, list[Polygonal]] = {}
    volume: Volume
    for volume in volumes:
        groups.setdefault(volume.height_m, []).append(volume.geom)
    parts: list[Part] = []
    height_m: int
    for height_m in sorted(groups):
        merged: BaseGeometry = shapely.union_all(groups[height_m], grid_size=MERGE_GRID_M)
        polygon: shapely.Polygon
        for polygon in valid_polygons(merged):
            parts.append(Part(height_m, polygon))
    stats.merged_parts = len(parts)
    return parts


def absorb_small_parts(parts: list[Part], stats: BuildStats) -> list[Part]:
    """Join each part below MIN_PART_M2 to the touching large part whose height is closest.

    Args:
        parts: Merged single polygons in metres.
        stats: Counters to update (small_parts, absorbed_parts, dropped_parts).

    Returns:
        The large parts, grown by the small parts they absorbed.
    """
    # A small part takes the height of a touching large part (the closest height, then the longest
    # shared wall), so the part itself leaves no pit and heights change as little as possible; a
    # small part that touches no large part is dropped. Volumes under MIN_VOLUME_M2 never get here
    # (select_volumes leaves them out), so they can still leave pits; measure_gaps counts them.
    geoms: npt.NDArray[np.object_] = np.array([part.geom for part in parts], dtype=object)
    areas: npt.NDArray[np.float64] = shapely.area(geoms)
    is_large: npt.NDArray[np.bool_] = areas >= MIN_PART_M2
    tree: shapely.STRtree = shapely.STRtree(geoms)
    absorbed: dict[int, list[shapely.Polygon]] = {}
    index: int
    for index in range(len(parts)):
        if is_large[index]:
            continue
        stats.small_parts += 1
        boundary: BaseGeometry = parts[index].geom.boundary
        best_index: int = -1
        best_key: tuple[int, float] = (sys.maxsize, 0.0)
        candidate: int
        for candidate in sorted(int(value) for value in tree.query(parts[index].geom, predicate="intersects")):
            if candidate == index or not is_large[candidate]:
                continue
            shared: float = shapely.intersection(boundary, parts[candidate].geom.boundary).length
            if shared < MIN_SHARED_BORDER_M:
                continue
            key: tuple[int, float] = (abs(parts[candidate].height_m - parts[index].height_m), -shared)
            if key < best_key:
                best_key = key
                best_index = candidate
        if best_index < 0:
            stats.dropped_parts += 1
            continue
        stats.absorbed_parts += 1
        absorbed.setdefault(best_index, []).append(parts[index].geom)
    result: list[Part] = []
    for index in range(len(parts)):
        if not is_large[index]:
            continue
        if index not in absorbed:
            result.append(parts[index])
            continue
        grown: BaseGeometry = shapely.union_all([parts[index].geom, *absorbed[index]], grid_size=MERGE_GRID_M)
        polygon: shapely.Polygon
        for polygon in valid_polygons(grown):
            result.append(Part(parts[index].height_m, polygon))
    return result


def simplify_parts(parts: list[Part], stats: BuildStats) -> list[Part]:
    """Simplify every part gently and fill its small holes.

    Args:
        parts: Single polygons in metres.
        stats: Counters to update (holes_filled, tiny_pieces).

    Returns:
        Valid simplified polygons with their height; a part may split in two, and pieces
        smaller than MIN_OUTPUT_PART_M2 are dropped.
    """
    simplified_parts: list[Part] = []
    part: Part
    for part in parts:
        filled: shapely.Polygon
        count: int
        filled, count = without_small_holes(part.geom, MIN_HOLE_M2)
        stats.holes_filled += count
        simplified: BaseGeometry = shapely.simplify(filled, SIMPLIFY_TOLERANCE_M, preserve_topology=True)
        polygon: shapely.Polygon
        for polygon in valid_polygons(simplified):
            cleaned: shapely.Polygon
            cleaned, count = without_small_holes(polygon, MIN_HOLE_M2)
            stats.holes_filled += count
            if cleaned.area >= MIN_OUTPUT_PART_M2:
                simplified_parts.append(Part(part.height_m, cleaned))
            else:
                stats.tiny_pieces += 1
    return simplified_parts


def measure_gaps(small: list[Polygonal], parts: list[Part], stats: BuildStats) -> None:
    """Measure the gaps that the left-out small volumes leave in the blocks, for SOURCES.md.

    Args:
        small: Footprints of the real buildings left out for being smaller than MIN_VOLUME_M2.
        parts: Final simplified parts in metres.
        stats: Counters to update (gap_m2, pits, pits_m2, largest_pit_m2, largest_gap_m2,
            largest_gap_at).

    Returns:
        None.
    """
    if not small or not parts:
        return
    # The union of the blocks is split into its connected pieces, which do not overlap, so the area
    # of a band covered by blocks is the plain sum of its intersections with the pieces it touches.
    blocks: BaseGeometry = shapely.union_all([part.geom for part in parts])
    lost: BaseGeometry = shapely.difference(shapely.union_all(small), blocks)
    gaps: npt.NDArray[np.object_] = np.array(valid_polygons(lost), dtype=object)
    if len(gaps) == 0:
        return
    gap_areas: npt.NDArray[np.float64] = shapely.area(gaps)
    stats.gap_m2 = float(gap_areas.sum())
    largest: int = int(np.argmax(gap_areas))
    stats.largest_gap_m2 = float(gap_areas[largest])
    point: shapely.Point = gaps[largest].point_on_surface()
    lon: float
    lat: float
    lon, lat = TO_LONLAT.transform(point.x, point.y)
    stats.largest_gap_at = (round(lon, 4), round(lat, 4))
    large_gaps: npt.NDArray[np.object_] = gaps[gap_areas >= MIN_GAP_M2]
    if len(large_gaps) == 0:
        return
    bands: npt.NDArray[np.object_] = shapely.difference(shapely.buffer(large_gaps, GAP_RING_M), large_gaps)
    pieces: npt.NDArray[np.object_] = shapely.get_parts(blocks)
    pairs: npt.NDArray[np.intp] = shapely.STRtree(pieces).query(bands, predicate="intersects")
    overlaps: npt.NDArray[np.float64] = shapely.area(shapely.intersection(bands[pairs[0]], pieces[pairs[1]]))
    covered: npt.NDArray[np.float64] = np.bincount(pairs[0], weights=overlaps, minlength=len(bands))
    is_pit: npt.NDArray[np.bool_] = covered >= GAP_ENCLOSED_SHARE * shapely.area(bands)
    pit_areas: npt.NDArray[np.float64] = shapely.area(large_gaps[is_pit])
    stats.pits = int(is_pit.sum())
    stats.pits_m2 = float(pit_areas.sum())
    stats.largest_pit_m2 = float(pit_areas.max()) if len(pit_areas) > 0 else 0.0


# --------------------------------------------------------------------------
# Output
# --------------------------------------------------------------------------


def coords_to_list(coords: CoordArray) -> list[JsonValue]:
    """Turn a coordinate array into nested lists of rounded floats.

    Args:
        coords: Array of shape (n, 2) holding longitude and latitude.

    Returns:
        A list of [lon, lat] pairs rounded to COORD_DECIMALS.
    """
    return [[round(float(pair[0]), COORD_DECIMALS), round(float(pair[1]), COORD_DECIMALS)] for pair in coords]


def polygon_rings(polygon: shapely.Polygon) -> list[JsonValue]:
    """List the rings of a polygon in GeoJSON order.

    Args:
        polygon: Polygon in lon/lat.

    Returns:
        The exterior ring followed by the holes, each a list of [lon, lat].
    """
    rings: list[JsonValue] = [coords_to_list(shapely.get_coordinates(polygon.exterior))]
    ring: shapely.LinearRing
    for ring in polygon.interiors:
        rings.append(coords_to_list(shapely.get_coordinates(ring)))
    return rings


def output_feature(part: Part, stats: BuildStats) -> OutputFeature | None:
    """Convert a metric part to a rounded, valid, oriented lon/lat feature.

    Args:
        part: Simplified polygon in metres with its height.
        stats: Counters to update (tiny_pieces: pieces under MIN_OUTPUT_PART_M2 after rounding).

    Returns:
        The serialised feature, or None when nothing is left after rounding.
    """
    grid: float = 10.0 ** -COORD_DECIMALS
    lonlat: BaseGeometry = shapely.transform(part.geom, unproject_coords)
    snapped: list[shapely.Polygon] = []
    polygon: shapely.Polygon
    for polygon in valid_polygons(shapely.set_precision(lonlat, grid)):
        if shapely.transform(polygon, project_coords).area >= MIN_OUTPUT_PART_M2:
            snapped.append(polygon)
        else:
            stats.tiny_pieces += 1
    if not snapped:
        return None
    oriented: list[shapely.Polygon] = explode_polygons(
        shapely.orient_polygons(as_polygonal(snapped), exterior_cw=False)
    )
    geometry: JsonObject
    if len(oriented) == 1:
        geometry = {"type": "Polygon", "coordinates": polygon_rings(oriented[0])}
    else:
        geometry = {"type": "MultiPolygon", "coordinates": [polygon_rings(polygon) for polygon in oriented]}
    feature: JsonObject = {"type": "Feature", "properties": {"h": part.height_m}, "geometry": geometry}
    text: str = json.dumps(feature, ensure_ascii=False, separators=(",", ":"))
    centroid: shapely.Point = part.geom.centroid
    vertices: int = sum(int(shapely.get_num_coordinates(polygon)) for polygon in oriented)
    return OutputFeature(
        sort_key=(round(centroid.y, 2), round(centroid.x, 2), part.height_m, text),
        height_m=part.height_m,
        vertices=vertices,
        is_multi=len(oriented) > 1,
        text=text,
    )


def output_sort_key(feature: OutputFeature) -> tuple[float, float, int, str]:
    """Give the key that orders the features of the file.

    Args:
        feature: Serialised feature.

    Returns:
        Centroid northing and easting (metres, 2 decimals), height, then the text.
    """
    return feature.sort_key


def feature_collection_text(lines: list[str]) -> str:
    """Assemble feature lines into a FeatureCollection document.

    Args:
        lines: One serialised feature per entry.

    Returns:
        The document text, one feature per line, without spaces.
    """
    return '{"type":"FeatureCollection","features":[\n' + ",\n".join(lines) + "\n]}\n"


def build_document(parts: list[Part], stats: BuildStats) -> bytes:
    """Serialise the parts as the buildings.json document.

    Args:
        parts: Simplified polygons in metres with their height.
        stats: Counters to update (features, vertices, heights, sizes, tiny_pieces).

    Returns:
        The UTF-8 bytes of the document.
    """
    features: list[OutputFeature] = []
    part: Part
    for part in parts:
        feature: OutputFeature | None = output_feature(part, stats)
        if feature is not None:
            features.append(feature)
    features.sort(key=output_sort_key)
    data: bytes = feature_collection_text([feature.text for feature in features]).encode("utf-8")
    heights: list[int] = [feature.height_m for feature in features]
    stats.features = len(features)
    stats.multipolygons = sum(1 for feature in features if feature.is_multi)
    stats.vertices = sum(feature.vertices for feature in features)
    stats.capped_features = sum(1 for height in heights if height >= MAX_HEIGHT_M)
    stats.size_bytes = len(data)
    stats.gzip_bytes = len(gzip.compress(data, 9, mtime=0))
    if heights:
        stats.h_min = min(heights)
        stats.h_max = max(heights)
        stats.h_median = float(statistics.median(heights))
    return data


def write_atomically(path: pathlib.Path, data: bytes) -> None:
    """Replace a file in one step so that readers never see a half-written file.

    Args:
        path: Destination file.
        data: New content.

    Returns:
        None.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    handle: int
    temp_name: str
    handle, temp_name = tempfile.mkstemp(prefix="." + path.name + ".", dir=path.parent)
    stream: io.BufferedWriter
    try:
        with os.fdopen(handle, "wb") as stream:
            stream.write(data)
        os.chmod(temp_name, 0o644)
        os.replace(temp_name, path)
    except BaseException:
        pathlib.Path(temp_name).unlink(missing_ok=True)
        raise


# --------------------------------------------------------------------------
# SOURCES.md
# --------------------------------------------------------------------------


def credit_date(modified: str) -> str:
    """Format the portal's "modified" timestamp as a French calendar date.

    Args:
        modified: ISO 8601 timestamp from the dataset metadata.

    Returns:
        The date as DD/MM/YYYY, or the raw text when it cannot be parsed.
    """
    try:
        return datetime.datetime.fromisoformat(modified).strftime("%d/%m/%Y")
    except ValueError:
        return modified


def count_list[K: (int, str)](counts: dict[K, int]) -> str:
    """List counts in key order as "key: count" pairs.

    Args:
        counts: Count per key.

    Returns:
        The pairs separated by commas, or "none" when there are none.
    """
    keys: list[K] = sorted(counts)
    return ", ".join(f"{key}: {counts[key]}" for key in keys) if keys else "none"


def wrapped(text: str, bullet: bool) -> list[str]:
    """Wrap one paragraph of SOURCES.md prose to SOURCES_WIDTH columns.

    Args:
        text: The paragraph on one line.
        bullet: True for a list item (a dash first, two spaces before the following lines).

    Returns:
        The wrapped lines; a number and its unit stay on the same line.
    """
    glued: str = NUMBER_UNIT.sub("\\1" + NO_BREAK_SPACE + "\\2", text)
    lines: list[str] = textwrap.wrap(
        glued,
        width=SOURCES_WIDTH,
        initial_indent="- " if bullet else "",
        subsequent_indent="  " if bullet else "",
        break_long_words=False,
        break_on_hyphens=False,
    )
    return [line.replace(NO_BREAK_SPACE, " ") for line in lines]


def sources_section(
    record: DownloadRecord, stats: BuildStats, center: tuple[float, float], radius_m: float
) -> str:
    """Write the SOURCES.md section about buildings.json.

    Args:
        record: Metadata of the cached export.
        stats: Counters of the build.
        center: Longitude and latitude of the centre of the layer.
        radius_m: Radius of the layer in metres.

    Returns:
        The Markdown text of the section, between its two marker comments.
    """
    area: str = (
        f"Area: the volumes whose centroid, computed in Lambert-93, lies within {radius_m:g} m of"
        f" longitude {center[0]}, latitude {center[1]}: {stats.in_radius} volumes."
    )
    if radius_m < PLANNED_RADIUS_M:
        area_ratio: float = (PLANNED_RADIUS_M / radius_m) ** 2
        estimate_bytes: float = stats.size_bytes * area_ratio
        budget: str = (
            f"over the {LIMIT_BYTES / 1e6:g} MB limit" if estimate_bytes > LIMIT_BYTES
            else f"over the {TARGET_BYTES / 1e6:g} MB aim" if estimate_bytes > TARGET_BYTES
            else "within the budget"
        )
        area += (
            f" The radius is {radius_m:g} m rather than the {PLANNED_RADIUS_M:g} m first planned:"
            f" {PLANNED_RADIUS_M:g} m covers {area_ratio:.1f} times the area, so with the same steps the file"
            f" would be about {estimate_bytes / 1e6:.1f} MB, {budget}."
        )
    if stats.size_bytes > 0:
        fit_radius_m: float = RADIUS_STEP_M * math.floor(
            radius_m * math.sqrt(LIMIT_BYTES / stats.size_bytes) / RADIUS_STEP_M
        )
        area += (
            f" By the same area scaling, about {fit_radius_m:g} m is the largest radius that fits the"
            f" {LIMIT_BYTES / 1e6:g} MB limit."
        )
    removed: list[str] = []
    stale_note: str = ""
    if stats.stale_site_volumes > 0:
        years: str = ", ".join(str(year) for year in sorted(stats.stale_site_years)) or "an unknown year"
        removed = [
            f"Removed as out of date: {stats.stale_site_volumes} volumes ({stats.stale_site_m2:.0f} m² in all, last"
            f" modified in {years}) that still stand on the {STALE_SITE_NAME}, which the city's green-space"
            f" dataset (espaces_verts) lists as opened in {STALE_SITE_OPENED}. The script names them by `N_SQ_VB`"
            f" and leaves them out only while their `D_MAJ` is missing or before {STALE_SITE_OPENED}, so once the"
            " city updates them, its data is used again."
        ]
        stale_note = " One known case is corrected (see \"Removed as out of date\" above); others may remain."
    gaps: str = (
        f"Volumes under {MIN_VOLUME_M2:g} m² are left out before the merging: {stats.too_small} volumes,"
        f" {stats.too_small_m2:.0f} m² in all, of which {stats.gap_m2:.0f} m² is not covered by any block (the"
        " gap figures here are measured on the merged parts before the final rounding to 5 decimals). Where"
        " such a volume sat inside a block, nothing takes its place, so it leaves a pit or a notch:"
        f" {stats.pits} gaps of at least {MIN_GAP_M2:g} m² are pits enclosed by blocks (blocks cover at least"
        f" {GAP_ENCLOSED_SHARE * 100:g} % of a {GAP_RING_M:g} m band around them; {stats.pits_m2:.0f} m² in all,"
        f" the largest {stats.largest_pit_m2:.0f} m²); the rest is in smaller gaps, at the edges of blocks or"
        " apart from them."
    )
    if stats.largest_gap_m2 >= MIN_GAP_M2:
        gaps += (
            f" The largest gap of all, {stats.largest_gap_m2:.0f} m², is a ragged hole near"
            f" {stats.largest_gap_at[0]}, {stats.largest_gap_at[1]}."
        )
    done: list[str] = [
        area,
        *removed,
        "Kept: every volume with at least one floor (`NB_PL` >= 1), whatever its nature: simple volumes"
        f" (`C_NAT_B` V, {stats.kept_simple} kept), volumes with an overhang (U, {stats.kept_overhang} kept:"
        " building parts above a porch passage or an arcade, upper floors over an open ground floor, and"
        " single tall rooms such as the Cirque d'Hiver, coded \"encorbt_au_N\") and volumes without a nature"
        f" code ({stats.kept_unknown_nature} kept). {stats.kept_without_ground_floor} of the kept volumes have no"
        " ground floor (`B_RDC` = 0).",
        f"Left out: {stats.no_floor} volumes with no floor (`NB_PL` 0 or missing; {stats.no_floor_awnings} of"
        " them are awnings and canopies, `L_B_U` \"Auvent_n…\") and"
        f" {stats.too_small} volumes smaller than {MIN_VOLUME_M2:g} m² (see Known limits). The dataset"
        " describes built volumes by their storeys above the ground; it has no field for underground levels"
        " or glass roofs, and the unbuilt spaces inside the parcels (courtyards, private gardens) are a"
        " separate dataset, \"Espaces non bâtis\".",
        "Height: the dataset gives storeys, not metres. `H_ET_MAX` is the number of storeys above the ground"
        " floor (R+6 gives 6, a ground-floor-only volume 0), so a volume has `H_ET_MAX` + 1 storeys and"
        f" h = {STOREY_M} × (`H_ET_MAX` + 1) + {ROOF_M}: {STOREY_M} m per storey, ground floor included, plus"
        f" {ROOF_M} m for the roof. A ground-floor-only volume is {height_from_storeys(0)} m, R+6 is"
        f" {height_from_storeys(6)} m; every height is already a multiple of the {HEIGHT_CLASS_M} m class step."
        f" Heights above {MAX_HEIGHT_M} m are capped at {MAX_HEIGHT_M} m for the look: {stats.capped} volumes,"
        f" whose estimates went up to {stats.max_raw_height_m} m. A kept volume without a storey count"
        f" (`H_ET_MAX` missing) gets {FALLBACK_HEIGHT_M} m: {stats.no_storeys} volumes in this download.",
        "Merging: touching volumes of the same height class are dissolved (union on a"
        f" {MERGE_GRID_M * 100:g} cm grid) and split into single polygons: {stats.kept} volumes became"
        f" {stats.merged_parts} parts. To meet the size budget, each part smaller than {MIN_PART_M2:g} m² is"
        " joined to a touching larger part, the one with the closest height (then the longest shared wall),"
        f" and takes its height ({stats.absorbed_parts} parts), so these parts leave no pit; small parts that"
        f" touch no larger part are dropped ({stats.dropped_parts}). The volumes under {MIN_VOLUME_M2:g} m² were"
        " left out before this step, so they can still leave pits and notches inside blocks (see Known"
        " limits).",
        f"Simplification: Douglas-Peucker, topology-preserving variant, {SIMPLIFY_TOLERANCE_M:g} m, polygon by"
        f" polygon; holes smaller than {MIN_HOLE_M2:g} m² are filled ({stats.holes_filled}); invalid shapes are"
        f" repaired; pieces smaller than {MIN_OUTPUT_PART_M2:g} m² that the simplification or the rounding"
        f" splits off are dropped ({stats.tiny_pieces}).",
        f"Output: WGS84 longitude/latitude rounded to {COORD_DECIMALS} decimals (about 0.7 m east-west and"
        " 1.1 m north-south), exterior rings counter-clockwise, features sorted by centroid, compact JSON with"
        f" one feature per line: {stats.features} features ({stats.multipolygons} MultiPolygon, where rounding"
        f" split a part), h from {stats.h_min} to {stats.h_max} m (median {stats.h_median:g} m),"
        f" {stats.size_bytes} bytes ({stats.gzip_bytes} gzipped).",
    ]
    limits: list[str] = [
        "Heights are estimates from storey counts, not measurements: real storeys are not all 3 m (tall"
        " ground floors, low attic floors), and roof shapes, domes, spires, towers and chimneys are not"
        " modelled.",
        "The data is not current everywhere. The notice dates it 2017 and says updates are not exhaustive"
        " (only about a quarter of new buildings are surveyed). Last modification year (`D_MAJ`) of the kept"
        f" volumes: {count_list(stats.kept_update_years)}. Source code (`C_SRC`, T = parcel file checked on site"
        f" and certified): {count_list(stats.kept_sources)}.{stale_note}",
        "Every block stands on the ground: the file has no base height, so a porch passage, an arcade, a"
        " covered passage or a building on stilts is drawn closed, and an upper-floor overhang over a street"
        f" or a yard is drawn down to the ground. Projections over the public road of at least {MIN_VOLUME_M2:g}"
        " m² stay in and can stand slightly out from a facade.",
        gaps,
        "Detail is reduced on purpose: small parts took the height of a neighbour, holes under"
        f" {MIN_HOLE_M2:g} m² are filled, outlines can be off by up to about 1 m ({SIMPLIFY_TOLERANCE_M:g} m"
        " simplification plus the rounding), and neighbouring blocks of different heights are simplified"
        " separately, so their shared walls can show hairline gaps or overlaps.",
        f"Only a circle of {radius_m:g} m is covered; beyond it there are no buildings, and its edge is in"
        " view at ordinary cameras, not only at a steep pitch. At zoom 15.6 and pitch 50, centred on the"
        " circle (the test page's camera), the top of a 1440×900 view shows ground up to about 1.2 km from"
        " the centre (1.7 km in its corners) and a 390×844 phone view up to about 1.1 km. At the app's home"
        " zoom, 14.6 (`js/map.js` in December 2026), the view reaches twice as far, so the whole layer shows"
        " as a round island.",
        "Ground-floor-only volumes in courtyards (shops, workshops, some covered yards) appear as"
        f" {height_from_storeys(0)} m blocks.",
    ]
    lines: list[str] = [
        SOURCES_BEGIN,
        "",
        "## Buildings layer (buildings.json)",
        "",
        *wrapped(
            "`buildings.json` holds simple building blocks for an optional 3D layer: footprints (Polygon or"
            " MultiPolygon) that the map extrudes, each with exactly one property, `h`, a height in whole"
            " metres. It is made by `tools/build_buildings.py`, not by `tools/build_map_data.py`. That script"
            " writes the rest of this file again and carries this section over unchanged; to refresh it, run"
            " `python3 -I tools/build_buildings.py --raw-dir ... --write-sources`.",
            False,
        ),
        "",
        "Attribution: the short form above covers this layer too. Full form:",
        "",
        f"- {record.title}, {record.publisher}, {credit_date(record.modified)}, sous licence ODbL",
        "",
        f"### {record.title}",
        "",
        f"- Dataset id: `{record.dataset_id}`",
        f"- URL: {record.page_url}",
        f"- Download (GeoJSON export of the volumes whose centre lies within {radius_m + DOWNLOAD_MARGIN_M:g} m of"
        f" {center[0]}, {center[1]}, filtered by the portal): {record.export_url}",
        f"- Publisher: {record.publisher}",
        f"- Licence (as stated in the dataset metadata): {record.licence} ({record.licence_url})",
        f"- Dataset last modified (metadata): {record.modified}",
        f"- Downloaded: {record.downloaded_at} ({record.features_count} of the dataset's {record.records_count}"
        f" records, {record.size_bytes} bytes, sha256 `{record.sha256[:16]}…`)",
        f"- Field meanings: the notice attached to the dataset, \"{record.notice_title}\" ({record.notice_url})",
        "- Used for: buildings.json",
        "",
        "### What was done to the data",
        "",
        *[line for paragraph in done for line in wrapped(paragraph, True)],
        "",
        "### Known limits",
        "",
        *[line for paragraph in limits for line in wrapped(paragraph, True)],
        "",
        SOURCES_END,
    ]
    return "\n".join(lines) + "\n"


def update_sources(path: pathlib.Path, section: str) -> bool:
    """Replace this layer's section of SOURCES.md, or append it, leaving the rest untouched.

    Args:
        path: The SOURCES.md file.
        section: Section text, markers included.

    Returns:
        True when the file changed.
    """
    text: str = path.read_text(encoding="utf-8")
    start: int = text.find(SOURCES_BEGIN)
    end: int = text.find(SOURCES_END)
    updated: str
    if start >= 0 and end > start:
        tail: str = text[end + len(SOURCES_END):]
        updated = text[:start] + section.rstrip("\n") + (tail if tail else "\n")
    else:
        updated = text.rstrip("\n") + "\n\n" + section
    if updated == text:
        return False
    write_atomically(path, updated.encode("utf-8"))
    return True


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------


def parse_arguments() -> argparse.Namespace:
    """Read the command-line options.

    Args:
        None.

    Returns:
        The parsed options: raw_dir, refresh, radius, center, out, sources and write_sources.
    """
    map_dir: pathlib.Path = pathlib.Path(__file__).resolve().parent.parent / "data" / "map"
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument(
        "--raw-dir", type=pathlib.Path, required=True, help="cache folder for the raw download (outside the repository)"
    )
    parser.add_argument("--refresh", action="store_true", help="download again even when a cached copy exists")
    parser.add_argument(
        "--radius", type=float, default=DEFAULT_RADIUS_M, help=f"radius in metres (default {DEFAULT_RADIUS_M:g})"
    )
    parser.add_argument(
        "--center", type=parse_center, default=DEFAULT_CENTER, help="centre as LON,LAT (default 2.3725,48.8655)"
    )
    parser.add_argument(
        "--out", type=pathlib.Path, default=map_dir / "buildings.json", help="output file (default data/map/buildings.json)"
    )
    parser.add_argument(
        "--sources", type=pathlib.Path, default=map_dir / "SOURCES.md", help="SOURCES.md to update with --write-sources"
    )
    parser.add_argument("--write-sources", action="store_true", help="(re)write this layer's section of SOURCES.md")
    return parser.parse_args()


def main() -> int:
    """Run the whole build.

    Args:
        None.

    Returns:
        Process exit status, 0 on success.
    """
    options: argparse.Namespace = parse_arguments()
    repo_dir: pathlib.Path = pathlib.Path(__file__).resolve().parent.parent
    raw_dir: pathlib.Path = options.raw_dir
    if is_inside(raw_dir, repo_dir):
        log(f"error: --raw-dir must be outside the repository ({repo_dir})")
        return 2
    radius_m: float = float(options.radius)
    if not 50.0 <= radius_m <= 5000.0:
        log("error: --radius must be between 50 and 5000 metres")
        return 2
    center: tuple[float, float] = options.center
    center_x: float
    center_y: float
    center_x, center_y = TO_METRIC.transform(center[0], center[1])
    client: PoliteClient = PoliteClient(MIN_REQUEST_INTERVAL_S)
    record: DownloadRecord = download_volumes(
        client, raw_dir, center, radius_m + DOWNLOAD_MARGIN_M, bool(options.refresh)
    )
    stats: BuildStats = BuildStats()
    raw: list[RawVolume] = read_volumes(record.path, stats)
    log(f"read {len(raw)} volumes ({stats.unreadable} unreadable) from {record.path.name}")
    volumes: list[Volume]
    small: list[Polygonal]
    volumes, small = select_volumes(raw, (center_x, center_y), radius_m, stats)
    log(
        f"within {radius_m:g} m: {stats.in_radius} volumes; kept {stats.kept}; left out {stats.stale_site_volumes}"
        f" out of date, {stats.no_floor} without floor ({stats.no_floor_awnings} awnings), {stats.too_small} under"
        f" {MIN_VOLUME_M2:g} m²; {stats.no_storeys} without storey count set to {FALLBACK_HEIGHT_M} m;"
        f" capped {stats.capped} (max estimate {stats.max_raw_height_m} m)"
    )
    parts: list[Part] = merge_by_class(volumes, stats)
    parts = absorb_small_parts(parts, stats)
    parts = simplify_parts(parts, stats)
    log(
        f"merged into {stats.merged_parts} parts; {stats.small_parts} under {MIN_PART_M2:g} m²"
        f" ({stats.absorbed_parts} absorbed, {stats.dropped_parts} dropped); {stats.holes_filled} holes filled"
    )
    measure_gaps(small, parts, stats)
    log(
        f"gaps left by the volumes under {MIN_VOLUME_M2:g} m²: {stats.gap_m2:.0f} m² uncovered, {stats.pits} enclosed pits"
        f" of at least {MIN_GAP_M2:g} m² ({stats.pits_m2:.0f} m², largest {stats.largest_pit_m2:.0f} m²), largest gap"
        f" {stats.largest_gap_m2:.0f} m² near {stats.largest_gap_at[0]}, {stats.largest_gap_at[1]}"
    )
    data: bytes = build_document(parts, stats)
    if stats.size_bytes > LIMIT_BYTES:
        log(f"error: {stats.size_bytes} bytes is over the {LIMIT_BYTES} byte limit; use a smaller --radius")
        return 1
    out_path: pathlib.Path = options.out
    write_atomically(out_path, data)
    log(
        f"wrote {out_path.name}: {stats.features} features ({stats.multipolygons} MultiPolygon),"
        f" {stats.vertices} vertices, {stats.size_bytes} bytes (gzip {stats.gzip_bytes});"
        f" h {stats.h_min}..{stats.h_max} m, median {stats.h_median:g}; {stats.capped_features} features at the cap;"
        f" {stats.tiny_pieces} pieces under {MIN_OUTPUT_PART_M2:g} m² dropped"
    )
    if stats.size_bytes > TARGET_BYTES:
        log(f"note: over the {TARGET_BYTES} byte target")
    if options.write_sources:
        sources_path: pathlib.Path = options.sources
        changed: bool = update_sources(sources_path, sources_section(record, stats, center, radius_m))
        log(f"{'updated' if changed else 'kept'} the buildings section of {sources_path.name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
