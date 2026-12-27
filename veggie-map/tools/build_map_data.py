#!/usr/bin/env python3
"""Build the self-contained Paris basemap data used by the map prototype.

The script downloads open datasets published by the City of Paris on
opendata.paris.fr (Opendatasoft Explore API v2.1) and derives a handful of
small GeoJSON / JSON files that a static MapLibre GL JS page can load without
any network access at view time:

    arrondissements.json      20 polygons, shared borders kept identical
    paris-outline.json        union of the 20 arrondissements
    water.json                Seine, canals, basins (and Lac de Gravelle)
    green.json                parks, gardens, woods, cemeteries, verges
    roads.json                street centre lines with class and name
    labels.json               arrondissement / quartier / landmark points
    street-points.json        sample points lying on named streets
    SOURCES.md                datasets, licences, dates and attribution

Usage (isolated mode, because the raw downloads are untrusted input):

    python3 -I tools/build_map_data.py --raw-dir /a/folder/outside/the/repo
    python3 -I tools/build_map_data.py --raw-dir ... --refresh    # re-download

Requirements: Python >= 3.12, shapely >= 2.1 (GEOS >= 3.12), pyproj, numpy.
All geometry work happens in Lambert-93 metres (EPSG:2154); the output is
WGS84 longitude/latitude rounded to 5 decimals.
"""

import argparse
import collections
import dataclasses
import datetime
import gzip
import hashlib
import http.client
import json
import math
import pathlib
import random
import re
import sys
import tempfile
import time
import unicodedata
import urllib.error
import urllib.request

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
type BoolArray = npt.NDArray[np.bool_]
type Polygonal = shapely.Polygon | shapely.MultiPolygon
type Lineal = shapely.LineString | shapely.MultiLineString

# --------------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------------

PORTAL_URL: str = "https://opendata.paris.fr"
API_URL: str = PORTAL_URL + "/api/explore/v2.1/catalog/datasets"
LICENCE_PAGE_URL: str = PORTAL_URL + "/page/lalicence/"
USER_AGENT: str = "python-urllib map-data-builder"
HTTP_TIMEOUT_S: float = 240.0
HTTP_ATTEMPTS: int = 4

COORD_DECIMALS: int = 5
LONLAT_GRID_DEG: float = 1e-5

ARRONDISSEMENT_TOLERANCE_M: float = 5.0
WATER_TOLERANCE_M: float = 3.0
GREEN_TOLERANCE_M: float = 5.0
ROAD_TOLERANCE_M: float = 3.0

WATER_WELD_M: float = 2.0
WATER_MIN_PART_M2: float = 300.0
WATER_MIN_HOLE_M2: float = 150.0
COVERED_CANAL_AREA_RANGE_M2: tuple[float, float] = (15000.0, 50000.0)

GREEN_MIN_AREA_M2: float = 1500.0
GREEN_MIN_PART_M2: float = 300.0
GREEN_MIN_HOLE_M2: float = 400.0
GREEN_MIN_INSIDE_SHARE: float = 0.5
WEAK_GREEN_KINDS: frozenset[str] = frozenset({"verge"})

ROADS_BUDGET_BYTES: int = 1_600_000
LANE_DROP_STEPS_M: tuple[float, ...] = (0.0, 30.0, 45.0, 60.0, 80.0, 100.0)
VOIE_GAP_BUFFER_M: float = 2.0
VOIE_GAP_MIN_LENGTH_M: float = 20.0
COVERED_RUN_MAX_M: float = 120.0
MIN_PLAUSIBLE_WIDTH_M: float = 2.0
MAJOR_STREET_MIN_WIDTH_M: float = 18.0
MAJOR_STREET_MIN_LENGTH_M: float = 300.0
AVENUE_MIN_WIDTH_M: float = 12.0
AVENUE_LANE_WIDTH_M: float = 7.0
AVENUE_DEFAULT_WIDTH_M: float = 15.0
AVENUE_MIN_SCORE_M2: float = 6000.0
PARK_PATH_MIN_SHARE: float = 0.6
PARK_PATH_MIN_AREA_M2: float = 20000.0
PARK_PATH_KINDS: frozenset[str] = frozenset({"park", "garden", "cemetery"})
BRIDGE_MIN_WIDTH_M: float = 12.0
TINY_STREET_WIDTH_M: float = 5.0
THROUGH_LANE_MIN_WIDTH_M: float = 12.0
THROUGH_LANE_MIN_LENGTH_M: float = 500.0
FOREST_ROAD_MIN_WIDTH_M: float = 6.0
PLACE_TOUCH_M: float = 2.0

RING_ROAD_NAME: str = "Boulevard Périphérique"
PROVISIONAL_NAME_RE: re.Pattern[str] = re.compile(r" [A-Za-z]{1,3}/\d{1,2}$")
ARRONDISSEMENT_SUFFIX_RE: re.Pattern[str] = re.compile(r"\s+\d{1,2}\s*(?:er|e|ème)$", re.IGNORECASE)
ARTERIAL_TYPES: frozenset[str] = frozenset({"BD", "AV"})
QUAY_TYPES: frozenset[str] = frozenset({"QU", "CRS"})
MOTORWAY_TYPES: frozenset[str] = frozenset({"AUT"})
INTERCHANGE_TYPES: frozenset[str] = frozenset({"AUT", "ECH"})
BRIDGE_TYPES: frozenset[str] = frozenset({"PONT"})
PLACE_TYPES: frozenset[str] = frozenset({"PL", "RPT", "CAR"})
FOREST_ROAD_TYPES: frozenset[str] = frozenset({"RTE"})
DROPPED_TYPES: frozenset[str] = frozenset({"SOUT", "BASS"})
THROUGH_LANE_TYPES: frozenset[str] = frozenset({"ALL", "VOIE"})
LANE_TYPES: frozenset[str] = frozenset(
    {
        "PAS", "IMP", "VLA", "CITE", "ALL", "SQ", "COUR", "GAL", "RLE", "HAM", "SENT", "SEN",
        "PROM", "PASS", "PER", "PARV", "ESPL", "TERR", "PTTE", "BELV", "CHEM", "VOIE", "PRT",
        "PORT", "ARC", "JAR", "PAPL", "PARC", "GRIL", "RON", "GAV", "",
    }
)

STREET_POINT_TARGET: int = 800
STREET_POINT_MIN_PER_ARR: int = 20
STREET_POINT_MIN_SPACING_M: float = 75.0
STREET_POINT_RADII_M: tuple[float, ...] = (420.0, 320.0, 250.0, 200.0, 160.0, 130.0, 105.0, 90.0, 75.0)
STREET_POINT_STEP_M: float = 8.0
STREET_POINT_END_MARGIN_M: float = 14.0
STREET_POINT_OTHER_STREET_M: float = 14.0
STREET_POINT_WATER_M: float = 8.0
STREET_POINT_GREEN_M: float = 5.0
STREET_POINT_OUTLINE_M: float = 12.0
STREET_POINT_RING_ROAD_M: float = 35.0
STREET_POINT_RAMP_M: float = 40.0
PARK_ENVELOPE_KINDS: frozenset[str] = frozenset({"wood", "park", "garden", "cemetery", "promenade", "sport"})
PARK_ENVELOPE_MIN_AREA_M2: float = 10000.0
PARK_ENVELOPE_CLOSING_M: float = 20.0
STREET_POINT_OFF_GROUND_M: float = 5.0
STREET_POINT_TYPES: frozenset[str] = frozenset({"RUE", "BD", "AV", "QU", "CRS", "CHAU"})
RANDOM_SEED: int = 20261224

LABEL_RANK_ARRONDISSEMENT: int = 1
LABEL_RANK_QUARTIER: int = 3
INSCRIBED_CIRCLE_TOLERANCE_M: float = 5.0


@dataclasses.dataclass(frozen=True, slots=True)
class DatasetSpec:
    """One source dataset of the portal and what it is used for."""

    dataset_id: str
    used_for: str


DATASETS: tuple[DatasetSpec, ...] = (
    DatasetSpec(
        "arrondissements",
        "arrondissements.json, paris-outline.json, labels.json (arrondissement points), "
        "street-points.json (arr)",
    ),
    DatasetSpec("quartier_paris", "labels.json (the 80 quartier points)"),
    DatasetSpec("plan-de-voirie-voies-deau", "water.json"),
    DatasetSpec("espaces_verts", "green.json"),
    DatasetSpec(
        "plub_zonage",
        "green.json (State-run gardens that the city dataset lacks: Luxembourg, Tuileries, "
        "Carrousel, Jardin des Plantes, La Villette, Palais-Royal, Cité universitaire)",
    ),
    DatasetSpec("troncon_voie", "roads.json (centre lines, ground level), street-points.json"),
    DatasetSpec(
        "voie",
        "roads.json (street names and types, centre lines missing from troncon_voie), "
        "street-points.json (nm), green.json (accented spelling of names)",
    ),
    DatasetSpec(
        "denominations-emprises-voies-actuelles",
        "roads.json (street footprint area and width, used only to choose the class c)",
    ),
)


@dataclasses.dataclass(frozen=True, slots=True)
class Landmark:
    """A hand-entered landmark label with well-known coordinates."""

    name: str
    lon: float
    lat: float
    rank: int


LANDMARKS: tuple[Landmark, ...] = (
    Landmark("Tour Eiffel", 2.29448, 48.85837, 1),
    Landmark("Louvre", 2.33585, 48.86102, 1),
    Landmark("Notre-Dame", 2.34990, 48.85297, 1),
    Landmark("Sacré-Cœur", 2.34310, 48.88670, 1),
    Landmark("Arc de Triomphe", 2.29503, 48.87379, 1),
    Landmark("Panthéon", 2.34613, 48.84622, 2),
    Landmark("Opéra Garnier", 2.33160, 48.87197, 2),
    Landmark("Centre Pompidou", 2.35224, 48.86064, 2),
    Landmark("Place de la Bastille", 2.36914, 48.85318, 2),
    Landmark("Place de la République", 2.36380, 48.86749, 2),
    Landmark("Gare du Nord", 2.35530, 48.88095, 2),
    Landmark("Gare de Lyon", 2.37430, 48.84430, 2),
    Landmark("Père-Lachaise", 2.39330, 48.86140, 2),
    Landmark("Parc des Buttes-Chaumont", 2.38280, 48.88090, 2),
    Landmark("Jardin du Luxembourg", 2.33720, 48.84620, 2),
    Landmark("Bibliothèque François-Mitterrand", 2.37580, 48.83360, 2),
    Landmark("La Villette", 2.39050, 48.89300, 2),
)

QUARTIER_NAME_FIXES: dict[str, str] = {
    "Val-de-Grace": "Val-de-Grâce",
    "Ecole-Militaire": "École-Militaire",
    "Champs-Elysées": "Champs-Élysées",
    "Epinettes": "Épinettes",
    "Plaine de Monceaux": "Plaine-de-Monceaux",
}


@dataclasses.dataclass(frozen=True, slots=True)
class ZoneGarden:
    """A well-known garden taken from the zoning plan by a point inside it."""

    lon: float
    lat: float
    name: str
    kind: str


ZONE_GARDENS: tuple[ZoneGarden, ...] = (
    ZoneGarden(2.3372, 48.8462, "Jardin du Luxembourg", "garden"),
    ZoneGarden(2.3275, 48.8635, "Jardin des Tuileries", "garden"),
    ZoneGarden(2.3323, 48.8620, "Jardin du Carrousel", "garden"),
    ZoneGarden(2.3596, 48.8440, "Jardin des Plantes", "garden"),
    ZoneGarden(2.3907, 48.8938, "Parc de la Villette", "park"),
    ZoneGarden(2.3378, 48.8650, "Jardin du Palais-Royal", "garden"),
    ZoneGarden(2.3370, 48.8185, "Parc de la Cité internationale universitaire", "park"),
    ZoneGarden(2.3318, 48.8199, "Parc de la Cité internationale universitaire", "park"),
)
ZONE_GARDEN_CODES: frozenset[str] = frozenset({"UV", "SENAT"})

GREEN_NAME_OVERRIDES: dict[str, str] = {
    "cimetiere de l est parisien dit du pere lachaise": "Cimetière du Père-Lachaise",
    "cimetiere du sud dit du montparnasse": "Cimetière du Montparnasse",
    "cimetiere du nord dit de montmartre": "Cimetière de Montmartre",
    "jardin du champ de mars et pelouses de l ecole militaire": "Champ-de-Mars",
    "parc des buttes chaumont": "Parc des Buttes-Chaumont",
    "parc andre citroen": "Parc André-Citroën",
    "parc georges brassens": "Parc Georges-Brassens",
    "parc clichy batignolles martin luther king": "Parc Clichy-Batignolles - Martin-Luther-King",
    "parc marcel bleunstein blanchet dit parc de la turlure": "Parc de la Turlure",
    "jardin tino rossi musee de la sculpture en plein air": "Jardin Tino-Rossi",
    "ecole d horticulture du breuil arboretum": "Arboretum de l'École du Breuil",
    "square du vert galant": "Square du Vert-Galant",
    "square rene le gall": "Square René-Le Gall",
    "jardin de la place nationale": "Jardin de la place Nationale",
    "jardin juan miro": "Jardin Joan-Miró",
    "jardin louise weber dite la goulue": "Jardin Louise-Weber dite La Goulue",
    "jardin de la rue la quintinie": "Jardin de la rue La Quintinie",
}
GREEN_CODE_NAME_RE: re.Pattern[str] = re.compile(r"^\d{1,2}(?:-\d{1,2})+$")

LOWERCASE_WORDS: dict[str, str] = {
    "de": "de", "du": "du", "des": "des", "la": "la", "le": "le", "les": "les", "l": "l",
    "d": "d", "et": "et", "a": "à", "au": "au", "aux": "aux", "en": "en", "sur": "sur",
    "sous": "sous", "pour": "pour", "dit": "dit", "dite": "dite", "rue": "rue", "rues": "rues",
    "avenue": "avenue", "boulevard": "boulevard", "boulevards": "boulevards", "place": "place",
    "allee": "allée", "quai": "quai", "passage": "passage", "impasse": "impasse",
    "villa": "villa", "cours": "cours", "bd": "boulevard",
}
UPPERCASE_WORDS: frozenset[str] = frozenset({"pc", "tep", "sncf", "ratp", "zac"})
MANUAL_WORDS: dict[str, str] = {
    "cimetiere": "Cimetière", "coulee": "Coulée", "verte": "verte", "foret": "Forêt",
    "lineaire": "linéaire", "medieval": "médiéval", "musee": "musée", "carre": "Carré",
    "decoration": "Décoration", "partage": "partagé", "tranchee": "Tranchée", "eole": "Éole",
    "tetu": "Têtu", "trocadero": "Trocadéro", "elysee": "Élysée", "viieme": "VIIe",
    "meres": "Mères", "francaises": "françaises", "poetes": "Poètes", "naturel": "naturel",
    "immeubles": "immeubles", "sportif": "sportif", "omnisport": "omnisports",
    "urbaine": "urbaine", "espace": "Espace", "vert": "vert", "centre": "Centre",
    "complexe": "Complexe", "stade": "Stade", "talus": "Talus", "jardinet": "Jardinet",
    "jardinets": "Jardinets", "pelouse": "Pelouse", "pelouses": "Pelouses",
    "hippodrome": "Hippodrome", "promenade": "Promenade", "mail": "Mail",
    "esplanade": "Esplanade", "archipel": "Archipel", "berges": "berges", "ile": "Île",
    "ilot": "îlot", "hopital": "hôpital", "hospice": "hospice", "ecole": "École",
    "mairie": "mairie", "gare": "gare", "dalle": "dalle", "monument": "monument",
    "fondation": "fondation", "groupe": "groupe", "scolaire": "scolaire", "potager": "Potager",
    "abords": "abords", "souterrain": "souterrain", "stationnement": "stationnement",
    "autocars": "autocars", "boulodrome": "boulodrome", "nord": "Nord", "sud": "Sud",
    "tropicale": "tropicale", "agronomie": "Agronomie", "horticulture": "Horticulture",
    "serres": "Serres", "poterne": "Poterne", "ceinture": "Ceinture", "petite": "Petite",
    "ancien": "ancien", "nationale": "nationale", "arts": "Arts", "graphiques": "graphiques",
    "plastiques": "plastiques", "central": "central", "juifs": "juifs", "martyrs": "Martyrs",
    "grands": "Grands", "explorateurs": "Explorateurs", "moulins": "Moulins",
    "anais": "Anaïs", "brassai": "Brassaï", "laboure": "Labouré", "heritier": "Héritier",
    "herold": "Hérold", "hure": "Huré", "verone": "Vérone", "melinee": "Mélinée",
    "falade": "Faladé", "cherifa": "Chérifa", "imperatrice": "Impératrice", "perine": "Périne",
    "lutherienne": "luthérienne", "protestante": "protestante", "bibliotheque": "Bibliothèque",
    "montgolfiere": "Montgolfière", "galle": "Gallé", "cavaille": "Cavaillé", "bela": "Béla",
    "bartok": "Bartók", "melies": "Méliès", "heloise": "Héloïse", "abelard": "Abélard",
    "rejane": "Réjane", "severine": "Séverine", "trelat": "Trélat", "chauvire": "Chauviré",
    "etrangeres": "Étrangères", "gabriele": "Gabrièle", "afghanes": "afghanes",
    "luttant": "luttant", "leur": "leur", "liberte": "liberté", "morts": "morts",
}
ORDINAL_SUFFIXES: dict[str, str] = {"E": "e", "EME": "e", "ER": "er", "ERE": "re"}
WORD_RE: re.Pattern[str] = re.compile(
    r"[A-Za-z]{1,3}\d+|[A-Za-zÀ-ÖØ-öø-ÿŒœ]+|\d+|[^A-Za-zÀ-ÖØ-öø-ÿŒœ\d]+"
)
CODE_WORD_RE: re.Pattern[str] = re.compile(r"^[A-Za-z]{1,3}\d+$")
ROMAN_RE: re.Pattern[str] = re.compile(r"^[IVX]{2,}$")

TO_METRIC: pyproj.Transformer = pyproj.Transformer.from_crs(4326, 2154, always_xy=True)
TO_LONLAT: pyproj.Transformer = pyproj.Transformer.from_crs(2154, 4326, always_xy=True)


# --------------------------------------------------------------------------
# Records
# --------------------------------------------------------------------------


@dataclasses.dataclass(frozen=True, slots=True)
class DatasetRecord:
    """Metadata of one downloaded dataset, as stated by the portal."""

    dataset_id: str
    title: str
    licence: str
    licence_url: str
    publisher: str
    modified: str
    records_count: int
    page_url: str
    export_url: str
    downloaded_at: str
    size_bytes: int
    sha256: str
    used_for: str
    path: pathlib.Path


@dataclasses.dataclass(frozen=True, slots=True)
class RawFeature:
    """One feature of a raw download: its properties and lon/lat geometry."""

    properties: JsonObject
    geometry: BaseGeometry | None


@dataclasses.dataclass(frozen=True, slots=True)
class Arrondissement:
    """A simplified arrondissement polygon in both coordinate systems."""

    number: int
    name: str
    geom_lonlat: Polygonal
    geom_m: Polygonal


@dataclasses.dataclass(frozen=True, slots=True)
class AreaFeature:
    """A named polygon layer feature (water or green) ready for output."""

    name: str
    kind: str
    geom_lonlat: Polygonal
    geom_m: Polygonal


@dataclasses.dataclass(slots=True)
class Street:
    """A named street while the network is being assembled (metres)."""

    street_id: int
    name: str
    source_name: str
    type_code: str
    centreline_m: Lineal
    kept: list[shapely.LineString]
    covered: list[shapely.LineString]
    every_level: list[shapely.LineString]
    road_class: int


@dataclasses.dataclass(frozen=True, slots=True)
class StreetWidth:
    """Footprint figures of one street name from the denominations dataset."""

    area_m2: float
    attribute_width_m: float | None
    official_length_m: float


@dataclasses.dataclass(frozen=True, slots=True)
class Road:
    """One output road feature: a street with class, name and geometry."""

    street_id: int
    name: str
    type_code: str
    road_class: int
    length_m: float
    geom_lonlat: Lineal
    geom_m: Lineal


@dataclasses.dataclass(frozen=True, slots=True)
class RoadNetwork:
    """The output roads plus the context needed to place street points.

    off_ground_m holds every segment that is not at ground level; hidden_m the
    segments left out of the map (underpasses, underground streets) with the
    identifier of their street; ramps_m every segment of unnamed ramps, service
    lanes, interchanges and motorways.
    """

    roads: list[Road]
    off_ground_m: list[shapely.LineString]
    hidden_m: list[tuple[int, shapely.LineString]]
    ramps_m: list[shapely.LineString]
    lane_drop_threshold_m: float
    size_bytes: int


@dataclasses.dataclass(frozen=True, slots=True)
class Label:
    """One label point of labels.json."""

    kind: str
    name: str
    lon: float
    lat: float
    rank: int


@dataclasses.dataclass(frozen=True, slots=True)
class StreetPoint:
    """One sample point of street-points.json."""

    lon: float
    lat: float
    name: str
    arrondissement: int


@dataclasses.dataclass(frozen=True, slots=True)
class CandidateSet:
    """Candidate street points: shipped lon/lat, metres and owning road."""

    lonlat: CoordArray
    xy: CoordArray
    road_index: IndexArray


@dataclasses.dataclass(slots=True)
class SpacingGrid:
    """A hash grid of accepted points for fast minimum-distance checks."""

    cell_m: float
    cells: dict[tuple[int, int], list[tuple[float, float]]]

    def is_free(self, x: float, y: float, radius_m: float) -> bool:
        """Tell whether no accepted point lies closer than a radius.

        Args:
            x: Easting of the tested position in metres.
            y: Northing of the tested position in metres.
            radius_m: Minimum distance to every accepted point.

        Returns:
            True when the position respects the spacing.
        """
        reach: int = int(math.ceil(radius_m / self.cell_m))
        cx: int = int(math.floor(x / self.cell_m))
        cy: int = int(math.floor(y / self.cell_m))
        limit: float = radius_m * radius_m
        ix: int
        for ix in range(cx - reach, cx + reach + 1):
            iy: int
            for iy in range(cy - reach, cy + reach + 1):
                other: tuple[float, float]
                for other in self.cells.get((ix, iy), []):
                    if (other[0] - x) ** 2 + (other[1] - y) ** 2 < limit:
                        return False
        return True

    def add(self, x: float, y: float) -> None:
        """Record an accepted point.

        Args:
            x: Easting of the point in metres.
            y: Northing of the point in metres.

        Returns:
            None.
        """
        key: tuple[int, int] = (int(math.floor(x / self.cell_m)), int(math.floor(y / self.cell_m)))
        self.cells.setdefault(key, []).append((x, y))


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
        properties: Property mapping of a raw feature.
        key: Property name.

    Returns:
        The stripped text value, or an empty string.
    """
    value: JsonValue = properties.get(key)
    return value.strip() if isinstance(value, str) else ""


def get_float(properties: JsonObject, key: str) -> float | None:
    """Read a numeric property.

    Args:
        properties: Property mapping of a raw feature.
        key: Property name.

    Returns:
        The value as a float, or None when it is missing or not numeric.
    """
    value: JsonValue = properties.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def get_int(properties: JsonObject, key: str) -> int | None:
    """Read an integer property that the portal may store as text.

    Args:
        properties: Property mapping of a raw feature.
        key: Property name.

    Returns:
        The value as an int, or None when it cannot be read as one.
    """
    value: JsonValue = properties.get(key)
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return int(value)
    if isinstance(value, str) and re.fullmatch(r"-?\d+", value.strip()):
        return int(value.strip())
    return None


def normalise_key(text: str) -> str:
    """Reduce a name to lowercase ASCII words for matching.

    Args:
        text: Any name, with or without accents.

    Returns:
        The name without accents, lowercased, words separated by one space.
    """
    ascii_text: str = unicodedata.normalize("NFKD", text.replace("œ", "oe").replace("Œ", "OE"))
    ascii_text = ascii_text.encode("ascii", "ignore").decode("ascii").lower()
    return re.sub(r"[^a-z0-9]+", " ", ascii_text).strip()


# --------------------------------------------------------------------------
# Download
# --------------------------------------------------------------------------


def http_get(url: str) -> bytes:
    """Download a URL through the environment's HTTPS proxy, with retries.

    Args:
        url: Absolute HTTPS URL.

    Returns:
        The response body, already gunzipped when the server compressed it.
    """
    request: urllib.request.Request = urllib.request.Request(
        url, headers={"User-Agent": USER_AGENT, "Accept-Encoding": "gzip"}
    )
    last_error: Exception | None = None
    error: urllib.error.URLError | http.client.HTTPException | OSError
    attempt: int
    for attempt in range(1, HTTP_ATTEMPTS + 1):
        try:
            response: http.client.HTTPResponse = urllib.request.urlopen(request, timeout=HTTP_TIMEOUT_S)
            try:
                body: bytes = response.read()
                encoding: str = response.headers.get("Content-Encoding", "")
            finally:
                response.close()
            return gzip.decompress(body) if encoding.lower() == "gzip" else body
        except (urllib.error.URLError, http.client.HTTPException, OSError) as error:
            last_error = error
            log(f"  attempt {attempt}/{HTTP_ATTEMPTS} failed for {url}: {error}")
            time.sleep(3.0 * attempt)
    raise RuntimeError(f"could not download {url}: {last_error}")


def download_dataset(spec: DatasetSpec, raw_dir: pathlib.Path, refresh: bool) -> DatasetRecord:
    """Fetch one dataset export and its catalogue metadata, or reuse the cache.

    Args:
        spec: Dataset identifier and purpose.
        raw_dir: Folder that receives one sub-folder per dataset.
        refresh: When True, download again even if a cached copy exists.

    Returns:
        The dataset record read from the cached manifest.
    """
    folder: pathlib.Path = raw_dir / spec.dataset_id
    data_path: pathlib.Path = folder / f"{spec.dataset_id}.geojson"
    manifest_path: pathlib.Path = folder / f"{spec.dataset_id}.manifest.json"
    if refresh or not data_path.exists() or not manifest_path.exists():
        folder.mkdir(parents=True, exist_ok=True)
        export_url: str = f"{API_URL}/{spec.dataset_id}/exports/geojson"
        log(f"downloading {spec.dataset_id} ...")
        meta_raw: bytes = http_get(f"{API_URL}/{spec.dataset_id}")
        data_raw: bytes = http_get(export_url)
        downloaded_at: str = datetime.datetime.now(datetime.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        meta: JsonObject = json.loads(meta_raw.decode("utf-8"))
        metas: JsonValue = meta.get("metas")
        default: JsonObject = metas.get("default", {}) if isinstance(metas, dict) else {}
        manifest: JsonObject = {
            "dataset_id": spec.dataset_id,
            "title": get_str(default, "title"),
            "licence": get_str(default, "license"),
            "licence_url": get_str(default, "license_url"),
            "publisher": get_str(default, "publisher"),
            "modified": get_str(default, "modified"),
            "records_count": get_int(default, "records_count") or 0,
            "page_url": f"{PORTAL_URL}/explore/dataset/{spec.dataset_id}/",
            "export_url": export_url,
            "downloaded_at": downloaded_at,
            "size_bytes": len(data_raw),
            "sha256": hashlib.sha256(data_raw).hexdigest(),
        }
        data_path.write_bytes(data_raw)
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    stored: JsonObject = json.loads(manifest_path.read_text(encoding="utf-8"))
    return DatasetRecord(
        dataset_id=spec.dataset_id,
        title=get_str(stored, "title"),
        licence=get_str(stored, "licence"),
        licence_url=get_str(stored, "licence_url"),
        publisher=get_str(stored, "publisher"),
        modified=get_str(stored, "modified"),
        records_count=get_int(stored, "records_count") or 0,
        page_url=get_str(stored, "page_url"),
        export_url=get_str(stored, "export_url"),
        downloaded_at=get_str(stored, "downloaded_at"),
        size_bytes=get_int(stored, "size_bytes") or 0,
        sha256=get_str(stored, "sha256"),
        used_for=spec.used_for,
        path=data_path,
    )


def read_features(path: pathlib.Path) -> list[RawFeature]:
    """Load a GeoJSON FeatureCollection into typed records.

    Args:
        path: File written by download_dataset.

    Returns:
        One RawFeature per feature; the geometry is None when absent.
    """
    document: JsonObject = json.loads(path.read_text(encoding="utf-8"))
    raw_list: JsonValue = document.get("features")
    features: list[RawFeature] = []
    if not isinstance(raw_list, list):
        raise ValueError(f"{path} is not a FeatureCollection")
    item: JsonValue
    for item in raw_list:
        if not isinstance(item, dict):
            continue
        properties: JsonValue = item.get("properties")
        geometry: JsonValue = item.get("geometry")
        shape: BaseGeometry | None = None
        if isinstance(geometry, dict) and geometry.get("coordinates"):
            shape = shapely.geometry.shape(geometry)
            if shape.is_empty:
                shape = None
        features.append(RawFeature(properties if isinstance(properties, dict) else {}, shape))
    return features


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


def to_metric[G: BaseGeometry](geom: G) -> G:
    """Project a lon/lat geometry to Lambert-93 metres (EPSG:2154).

    Args:
        geom: Geometry in WGS84 longitude/latitude.

    Returns:
        The same kind of geometry in metres.
    """
    return shapely.transform(geom, project_coords)


def to_lonlat[G: BaseGeometry](geom: G) -> G:
    """Convert a Lambert-93 geometry back to lon/lat without rounding.

    Args:
        geom: Geometry in EPSG:2154 metres.

    Returns:
        The same kind of geometry in WGS84 longitude/latitude.
    """
    return shapely.transform(geom, unproject_coords)


def rounded_lonlat_coords(coords_m: CoordArray) -> CoordArray:
    """Convert metric coordinates to rounded lon/lat without repeated points.

    Args:
        coords_m: Array of shape (n, 2) in metres, in drawing order.

    Returns:
        Lon/lat pairs rounded to COORD_DECIMALS with consecutive duplicates removed.
    """
    rounded: CoordArray = np.round(unproject_coords(coords_m), COORD_DECIMALS)
    if len(rounded) < 2:
        return rounded
    keep: BoolArray = np.ones(len(rounded), dtype=np.bool_)
    keep[1:] = np.any(rounded[1:] != rounded[:-1], axis=1)
    return rounded[keep]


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


def explode_lines(geom: BaseGeometry) -> list[shapely.LineString]:
    """Collect every non-empty line string found in a geometry.

    Args:
        geom: LineString, MultiLineString or a collection that may contain them.

    Returns:
        The line strings, without polygons or points.
    """
    lines: list[shapely.LineString] = []
    if isinstance(geom, shapely.LineString):
        if not geom.is_empty and geom.length > 0.0:
            lines.append(geom)
        return lines
    if isinstance(geom, (shapely.MultiLineString, shapely.GeometryCollection)):
        part: BaseGeometry
        for part in geom.geoms:
            lines.extend(explode_lines(part))
    return lines


def as_polygonal(polygons: list[shapely.Polygon]) -> Polygonal:
    """Wrap polygons into the smallest fitting polygonal geometry.

    Args:
        polygons: At least one polygon.

    Returns:
        The polygon itself when there is only one, else a MultiPolygon.
    """
    return polygons[0] if len(polygons) == 1 else shapely.MultiPolygon(polygons)


def as_lineal(lines: list[shapely.LineString]) -> Lineal:
    """Wrap line strings into the smallest fitting lineal geometry.

    Args:
        lines: At least one line string.

    Returns:
        The line itself when there is only one, else a MultiLineString.
    """
    return lines[0] if len(lines) == 1 else shapely.MultiLineString(lines)


def valid_polygons(geom: BaseGeometry) -> list[shapely.Polygon]:
    """Repair a possibly invalid areal geometry and return its polygons.

    Args:
        geom: Any areal geometry, valid or not.

    Returns:
        Valid polygons covering the same area.
    """
    return explode_polygons(geom if geom.is_valid else shapely.make_valid(geom))


def without_small_holes(polygon: shapely.Polygon, min_hole_m2: float) -> shapely.Polygon:
    """Remove the holes of a polygon that are smaller than a threshold.

    Args:
        polygon: Polygon in metres.
        min_hole_m2: Holes below this area are filled.

    Returns:
        The polygon with only its large holes.
    """
    holes: list[shapely.LinearRing] = [
        ring for ring in polygon.interiors if shapely.Polygon(ring).area >= min_hole_m2
    ]
    if len(holes) == len(polygon.interiors):
        return polygon
    return shapely.Polygon(polygon.exterior, holes)


def simplify_area(
    geom_m: BaseGeometry, tolerance_m: float, min_part_m2: float, min_hole_m2: float
) -> list[shapely.Polygon]:
    """Simplify an areal geometry and drop its small parts and holes.

    Args:
        geom_m: Areal geometry in metres.
        tolerance_m: Douglas-Peucker tolerance (topology-preserving variant).
        min_part_m2: Polygons below this area are dropped.
        min_hole_m2: Holes below this area are filled.

    Returns:
        The simplified polygons, possibly none.
    """
    kept: list[shapely.Polygon] = []
    polygon: shapely.Polygon
    for polygon in valid_polygons(geom_m):
        if polygon.area < min_part_m2:
            continue
        simplified: BaseGeometry = shapely.simplify(
            without_small_holes(polygon, min_hole_m2), tolerance_m, preserve_topology=True
        )
        part: shapely.Polygon
        for part in valid_polygons(simplified):
            if part.area >= min_part_m2:
                kept.append(without_small_holes(part, min_hole_m2))
    return kept


def polygons_to_lonlat(
    polygons_m: list[shapely.Polygon], clip: Polygonal | None, min_part_m2: float
) -> Polygonal | None:
    """Convert metric polygons to valid, grid-snapped, oriented lon/lat.

    Args:
        polygons_m: Polygons in metres.
        clip: Lon/lat polygon on the output grid that the result must stay
            inside, or None for no clipping.
        min_part_m2: Parts smaller than this after snapping and clipping are dropped.

    Returns:
        A Polygon or MultiPolygon on the 1e-5 degree grid with counter-clockwise
        exterior rings (RFC 7946), or None when nothing survives. Polygons
        that overlap after simplification are dissolved into one.
    """
    snapped: list[shapely.Polygon] = []
    polygon: shapely.Polygon
    for polygon in polygons_m:
        part: shapely.Polygon
        for part in valid_polygons(to_lonlat(polygon)):
            snapped.extend(valid_polygons(shapely.set_precision(part, LONLAT_GRID_DEG)))
    if not snapped:
        return None
    merged: BaseGeometry = shapely.union_all(snapped, grid_size=LONLAT_GRID_DEG)
    if clip is not None:
        merged = shapely.intersection(merged, clip, grid_size=LONLAT_GRID_DEG)
    return finish_lonlat(merged, min_part_m2)


def finish_lonlat(geom: BaseGeometry, min_part_m2: float) -> Polygonal | None:
    """Snap an areal lon/lat geometry to the output grid, drop small parts, orient it.

    Args:
        geom: Areal geometry in lon/lat (a collection may hold stray lines or points).
        min_part_m2: Parts smaller than this are dropped.

    Returns:
        A valid Polygon or MultiPolygon on the 1e-5 degree grid with
        counter-clockwise exterior rings, or None when nothing is left.
    """
    kept: list[shapely.Polygon] = [
        part
        for part in valid_polygons(shapely.set_precision(geom, LONLAT_GRID_DEG))
        if to_metric(part).area >= max(min_part_m2, 1.0)
    ]
    if not kept:
        return None
    oriented: BaseGeometry = shapely.orient_polygons(as_polygonal(kept), exterior_cw=False)
    result: list[shapely.Polygon] = explode_polygons(oriented)
    return as_polygonal(result) if result else None


def geometry_to_geojson(geom: BaseGeometry) -> JsonObject:
    """Serialise a lon/lat geometry as a GeoJSON geometry with rounded numbers.

    Args:
        geom: Point, LineString, MultiLineString, Polygon or MultiPolygon.

    Returns:
        The GeoJSON geometry object.
    """
    if isinstance(geom, shapely.Point):
        return {"type": "Point", "coordinates": coords_to_list(shapely.get_coordinates(geom))[0]}
    if isinstance(geom, shapely.LineString):
        return {"type": "LineString", "coordinates": coords_to_list(shapely.get_coordinates(geom))}
    if isinstance(geom, shapely.MultiLineString):
        return {
            "type": "MultiLineString",
            "coordinates": [coords_to_list(shapely.get_coordinates(line)) for line in geom.geoms],
        }
    if isinstance(geom, shapely.Polygon):
        return {"type": "Polygon", "coordinates": polygon_rings(geom)}
    if isinstance(geom, shapely.MultiPolygon):
        return {"type": "MultiPolygon", "coordinates": [polygon_rings(part) for part in geom.geoms]}
    raise TypeError(f"unsupported geometry type {geom.geom_type}")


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


def feature_line(properties: JsonObject, geom: BaseGeometry) -> str:
    """Serialise one GeoJSON feature on a single compact line.

    Args:
        properties: Output properties of the feature.
        geom: Geometry in lon/lat.

    Returns:
        The JSON text of the feature.
    """
    feature: JsonObject = {"type": "Feature", "properties": properties, "geometry": geometry_to_geojson(geom)}
    return json.dumps(feature, ensure_ascii=False, separators=(",", ":"))


def feature_collection_text(lines: list[str]) -> str:
    """Assemble feature lines into a FeatureCollection document.

    Args:
        lines: One serialised feature per entry.

    Returns:
        The document text, one feature per line.
    """
    return '{"type":"FeatureCollection","features":[\n' + ",\n".join(lines) + "\n]}\n"


def json_array_text(rows: list[JsonObject]) -> str:
    """Serialise a list of flat objects as a JSON array, one object per line.

    Args:
        rows: Objects to write.

    Returns:
        The document text.
    """
    lines: list[str] = [json.dumps(row, ensure_ascii=False, separators=(",", ":")) for row in rows]
    return "[\n" + ",\n".join(lines) + "\n]\n"


# --------------------------------------------------------------------------
# Arrondissements and outline
# --------------------------------------------------------------------------


def arrondissement_name(number: int) -> str:
    """Give the short French label of an arrondissement.

    Args:
        number: Arrondissement number from 1 to 20.

    Returns:
        "1er" for the first, otherwise the number followed by "e".
    """
    return "1er" if number == 1 else f"{number}e"


def repair_coverage(polygons_m: list[Polygonal]) -> list[Polygonal]:
    """Close slivers so that neighbouring polygons share exactly one border.

    Args:
        polygons_m: Polygons that should tile an area, in metres.

    Returns:
        Polygons in the same order rebuilt from the faces of the common
        linework; faces owned by nobody join the neighbour with the longest
        shared border.
    """
    noded: BaseGeometry = shapely.union_all([shapely.boundary(polygon) for polygon in polygons_m])
    faces: list[shapely.Polygon] = explode_polygons(shapely.polygonize(explode_lines(noded)))
    owned: list[list[shapely.Polygon]] = [[] for _ in polygons_m]
    face: shapely.Polygon
    for face in faces:
        probe: shapely.Point = face.representative_point()
        owner: int = -1
        index: int
        polygon: Polygonal
        for index, polygon in enumerate(polygons_m):
            if polygon.contains(probe):
                owner = index
                break
        if owner < 0:
            best_length: float = 0.0
            for index, polygon in enumerate(polygons_m):
                shared: float = shapely.intersection(face.boundary, shapely.boundary(polygon)).length
                if shared > best_length:
                    best_length = shared
                    owner = index
            if owner < 0 or face.area > 1000.0:
                continue
        owned[owner].append(face)
    repaired: list[Polygonal] = []
    for index, polygon in enumerate(polygons_m):
        parts: list[shapely.Polygon] = explode_polygons(shapely.union_all(owned[index]))
        repaired.append(as_polygonal(parts) if parts else polygon)
    return repaired


def simplify_coverage(polygons_m: list[Polygonal], tolerance_m: float) -> list[Polygonal]:
    """Simplify a polygon coverage arc by arc so shared borders stay identical.

    Args:
        polygons_m: Polygons tiling an area, in metres.
        tolerance_m: Douglas-Peucker tolerance applied to every border arc.

    Returns:
        Lon/lat polygons in the same order, on the output coordinate grid.
    """
    cleaned: list[Polygonal] = repair_coverage(polygons_m)
    linework: BaseGeometry = shapely.line_merge(
        shapely.union_all([shapely.boundary(polygon) for polygon in cleaned])
    )
    arcs: list[shapely.LineString] = []
    arc: shapely.LineString
    for arc in explode_lines(linework):
        simplified: shapely.LineString = shapely.simplify(arc, tolerance_m, preserve_topology=True)
        coords: CoordArray = rounded_lonlat_coords(shapely.get_coordinates(simplified))
        if len(coords) >= 2:
            arcs.append(shapely.LineString(coords))
    faces: list[shapely.Polygon] = explode_polygons(shapely.polygonize(arcs))
    cleaned_lonlat: list[Polygonal] = [to_lonlat(polygon) for polygon in cleaned]
    owned: list[list[shapely.Polygon]] = [[] for _ in cleaned]
    face: shapely.Polygon
    for face in faces:
        probe: shapely.Point = face.representative_point()
        index: int
        polygon: Polygonal
        for index, polygon in enumerate(cleaned_lonlat):
            if polygon.contains(probe):
                owned[index].append(face)
                break
    result: list[Polygonal] = []
    parts: list[shapely.Polygon]
    for parts in owned:
        if not parts:
            raise ValueError("coverage simplification lost a polygon")
        oriented: BaseGeometry = shapely.orient_polygons(as_polygonal(parts), exterior_cw=False)
        result.append(as_polygonal(explode_polygons(oriented)))
    if not bool(shapely.coverage_is_valid(result)):
        raise ValueError("simplified coverage is not edge-matched")
    return result


def build_arrondissements(features: list[RawFeature]) -> list[Arrondissement]:
    """Build the 20 simplified arrondissement polygons.

    Args:
        features: Raw features of the "arrondissements" dataset.

    Returns:
        Arrondissements sorted by number, with identical shared borders.
    """
    numbered: list[tuple[int, Polygonal]] = []
    feature: RawFeature
    for feature in features:
        number: int | None = get_int(feature.properties, "c_ar")
        if number is None or feature.geometry is None:
            continue
        numbered.append((number, as_polygonal(valid_polygons(to_metric(feature.geometry)))))
    numbered.sort(key=first_of_pair)
    if [pair[0] for pair in numbered] != list(range(1, 21)):
        raise ValueError("expected arrondissements 1 to 20 exactly once")
    simplified: list[Polygonal] | None = None
    error: ValueError
    tolerance: float
    for tolerance in (ARRONDISSEMENT_TOLERANCE_M, ARRONDISSEMENT_TOLERANCE_M / 2.0, 1.0, 0.0):
        try:
            simplified = simplify_coverage([pair[1] for pair in numbered], tolerance)
            log(f"arrondissements: border tolerance {tolerance} m")
            break
        except ValueError as error:
            log(f"arrondissements: tolerance {tolerance} m rejected ({error})")
    if simplified is None:
        raise ValueError("could not simplify the arrondissement coverage")
    result: list[Arrondissement] = []
    index: int
    geom: Polygonal
    for index, geom in enumerate(simplified):
        result.append(Arrondissement(index + 1, arrondissement_name(index + 1), geom, to_metric(geom)))
    return result


def first_of_pair(pair: tuple[int, Polygonal]) -> int:
    """Return the number of a (number, polygon) pair, as a sort key.

    Args:
        pair: Arrondissement number and polygon.

    Returns:
        The arrondissement number.
    """
    return pair[0]


def build_outline(arrondissements: list[Arrondissement]) -> Polygonal:
    """Union the arrondissements into the outline of Paris.

    Args:
        arrondissements: The 20 simplified arrondissements.

    Returns:
        The lon/lat outline without interior holes; its vertices are exactly
        vertices of the arrondissement polygons.
    """
    merged: BaseGeometry = shapely.union_all([item.geom_lonlat for item in arrondissements])
    shells: list[shapely.Polygon] = [shapely.Polygon(part.exterior) for part in explode_polygons(merged)]
    oriented: BaseGeometry = shapely.orient_polygons(as_polygonal(shells), exterior_cw=False)
    return as_polygonal(explode_polygons(oriented))


# --------------------------------------------------------------------------
# Water
# --------------------------------------------------------------------------


def name_water_polygon(lon: float, lat: float) -> tuple[str, str] | None:
    """Name a water polygon of the street plan from a point inside it.

    Args:
        lon: Longitude of a point inside the polygon.
        lat: Latitude of that point.

    Returns:
        (name, kind) of the water body, or None for the covered vault of the
        Canal Saint-Martin between Bastille and the rue du Faubourg-du-Temple,
        which runs under boulevards and must not be drawn as open water.
    """
    if lon > 2.43 and lat < 48.83:
        return ("Lac de Gravelle", "lake")
    if 2.3660 < lon < 2.3740 and 48.8535 < lat < 48.8686:
        return None
    if lat > 48.8925 and lon < 2.3880:
        return ("Canal Saint-Denis", "canal")
    if lat > 48.8885 and lon > 2.3790:
        return ("Canal de l'Ourcq", "canal")
    if 48.8838 <= lat <= 48.8890 and 2.3690 < lon < 2.3800:
        return ("Bassin de la Villette", "basin")
    if 48.8686 <= lat < 48.8838 and 2.3600 < lon < 2.3720:
        return ("Canal Saint-Martin", "canal")
    if 48.8466 < lat < 48.8535 and 2.3655 < lon < 2.3710:
        return ("Bassin de l'Arsenal", "basin")
    return ("Seine", "river")


def build_water(features: list[RawFeature], outline: Polygonal) -> list[AreaFeature]:
    """Build the water polygons, one feature per named water body.

    Args:
        features: Raw features of "plan-de-voirie-voies-deau".
        outline: Outline of Paris in lon/lat, used to clip the result.

    Returns:
        Water features ordered from the largest to the smallest.
    """
    grouped: dict[tuple[str, str], list[shapely.Polygon]] = collections.defaultdict(list)
    covered_m2: float = 0.0
    feature: RawFeature
    for feature in features:
        if feature.geometry is None or not get_str(feature.properties, "lib_classe"):
            continue
        probe: shapely.Point = feature.geometry.representative_point()
        label: tuple[str, str] | None = name_water_polygon(probe.x, probe.y)
        polygons: list[shapely.Polygon] = valid_polygons(to_metric(feature.geometry))
        if label is None:
            covered_m2 += sum(polygon.area for polygon in polygons)
            continue
        grouped[label].extend(polygons)
    if not COVERED_CANAL_AREA_RANGE_M2[0] <= covered_m2 <= COVERED_CANAL_AREA_RANGE_M2[1]:
        log(f"WARNING water: covered canal section removed = {covered_m2:.0f} m2 (unexpected)")
    result: list[AreaFeature] = []
    key: tuple[str, str]
    members: list[shapely.Polygon]
    for key, members in grouped.items():
        welded: BaseGeometry = shapely.buffer(
            shapely.buffer(shapely.union_all(members), WATER_WELD_M, join_style="mitre"),
            -WATER_WELD_M,
            join_style="mitre",
        )
        simplified: list[shapely.Polygon] = simplify_area(
            welded, WATER_TOLERANCE_M, WATER_MIN_PART_M2, WATER_MIN_HOLE_M2
        )
        geom_lonlat: Polygonal | None = polygons_to_lonlat(simplified, outline, WATER_MIN_PART_M2)
        if geom_lonlat is None:
            continue
        result.append(AreaFeature(key[0], key[1], geom_lonlat, to_metric(geom_lonlat)))
    result.sort(key=negative_area)
    log(f"water: {len(result)} features, covered canal vault removed = {covered_m2:.0f} m2")
    return result


def negative_area(item: AreaFeature) -> float:
    """Return the negated area of a feature, to sort the largest first.

    Args:
        item: Area feature with metric geometry.

    Returns:
        Minus the area in square metres.
    """
    return -item.geom_m.area


# --------------------------------------------------------------------------
# Green spaces
# --------------------------------------------------------------------------


def build_vocabulary(names: list[str]) -> dict[str, str]:
    """Learn the accented spelling of words from properly written names.

    Args:
        names: Names in normal case with accents (the street names).

    Returns:
        A mapping from the accent-less lowercase word to its usual spelling.
    """
    counts: dict[str, collections.Counter[str]] = collections.defaultdict(collections.Counter)
    name: str
    for name in names:
        word: str
        for word in re.findall(r"[A-Za-zÀ-ÖØ-öø-ÿŒœ]+", name):
            if len(word) >= 3 and word[0].isupper():
                counts[normalise_key(word)][word] += 1
    return {key: counter.most_common(1)[0][0] for key, counter in counts.items()}


def display_word(token: str, is_first: bool, previous: str, has_next: bool, vocabulary: dict[str, str]) -> str:
    """Rewrite one upper-case word of a name in normal case.

    Args:
        token: The word as written in the source (letters only).
        is_first: True for the first word of the name.
        previous: The token just before, or an empty string.
        has_next: True when another word follows.
        vocabulary: Accented spellings learnt from street names.

    Returns:
        The word in normal case, with its accents when they are known.
    """
    upper: str = token.upper()
    key: str = normalise_key(token)
    if previous.isdigit() and upper in ORDINAL_SUFFIXES:
        return ORDINAL_SUFFIXES[upper]
    if key in UPPERCASE_WORDS or ROMAN_RE.fullmatch(upper):
        return upper
    if len(token) == 1 and not (key in LOWERCASE_WORDS and has_next and not is_first):
        return upper
    if not is_first and key in LOWERCASE_WORDS:
        return LOWERCASE_WORDS[key]
    if key in MANUAL_WORDS:
        return MANUAL_WORDS[key]
    if key in vocabulary:
        return vocabulary[key]
    return token.capitalize()


def display_name(raw: str, vocabulary: dict[str, str]) -> str:
    """Convert an upper-case, accent-less green-space name to normal case.

    Args:
        raw: Name as stored in the "espaces_verts" dataset.
        vocabulary: Accented spellings learnt from street names.

    Returns:
        A readable name; an empty string for internal code names.
    """
    override: str | None = GREEN_NAME_OVERRIDES.get(normalise_key(raw))
    if override is not None:
        return override
    text: str = raw.replace("’", "'")
    text = re.sub(r"\([^)]*\)?", " ", text)
    text = re.sub(r"\s*-\s*OUVERTURE\s+\d{4}\s*$", "", text, flags=re.IGNORECASE)
    text = re.sub(r"\s+", " ", text).strip(" -/,")
    if not text or GREEN_CODE_NAME_RE.fullmatch(text):
        return ""
    tokens: list[str] = WORD_RE.findall(text)
    pieces: list[str] = []
    seen_word: bool = False
    index: int
    token: str
    for index, token in enumerate(tokens):
        if CODE_WORD_RE.fullmatch(token):
            pieces.append(token.upper())
            seen_word = True
        elif token[0].isalpha():
            previous: str = tokens[index - 1] if index > 0 else ""
            has_next: bool = any(later[0].isalnum() for later in tokens[index + 1 :])
            pieces.append(display_word(token, not seen_word, previous, has_next, vocabulary))
            seen_word = True
        elif token.isdigit():
            pieces.append(token)
            seen_word = True
        elif "-" in token and token.strip() != token:
            pieces.append(" - ")
        else:
            pieces.append(token)
    result: str = "".join(pieces)
    result = re.sub(r"\b([ldLD]) (?=[AEIOUYHÉÈÊÎÔaeiouyhéèêîô])", r"\1'", result)
    result = re.sub(r"\s+", " ", result).strip()
    return result[:1].upper() + result[1:]


def green_kind(type_ev: str, categorie: str) -> str | None:
    """Map the typology of a city green space to an output kind.

    Args:
        type_ev: Value of the "type_ev" field.
        categorie: Value of the "categorie" field.

    Returns:
        One of "wood", "cemetery", "park", "garden", "promenade", "sport",
        "verge"; None for planters, green walls and other street decoration.
    """
    category: str = normalise_key(categorie)
    kind_of_type: str = normalise_key(type_ev)
    if kind_of_type == "bois":
        return "wood"
    if kind_of_type == "cimetieres":
        return "cemetery"
    if kind_of_type == "murs vegetalises" or category in {"jardiniere", "decoration", "plate bande", "terre plein", "murs vegetalises"}:
        return "verge" if kind_of_type == "peripherique" else None
    if kind_of_type == "etablissements sportifs":
        return "sport"
    if kind_of_type == "peripherique" or category == "talus":
        return "verge"
    if category in {"parc", "pelouse"}:
        return "park"
    if category in {"promenade", "mail", "esplanade"} or (kind_of_type == "jardins privatifs" and not category):
        return "promenade"
    return "garden"


def green_feature(
    name: str, kind: str, geom_m: BaseGeometry, outline_m: Polygonal, outline: Polygonal
) -> AreaFeature | None:
    """Clip, filter and simplify one green space.

    Args:
        name: Display name of the green space.
        kind: Output kind.
        geom_m: Raw geometry in metres.
        outline_m: Outline of Paris in metres.
        outline: Outline of Paris in lon/lat, used for the final exact clip.

    Returns:
        The output feature, or None when it lies mostly outside Paris or is
        smaller than the minimum area.
    """
    source: list[shapely.Polygon] = valid_polygons(geom_m)
    source_area: float = sum(polygon.area for polygon in source)
    if source_area <= 0.0:
        return None
    inside: list[shapely.Polygon] = valid_polygons(shapely.intersection(shapely.union_all(source), outline_m))
    if sum(polygon.area for polygon in inside) < GREEN_MIN_INSIDE_SHARE * source_area:
        return None
    parts: list[shapely.Polygon] = simplify_area(
        shapely.MultiPolygon(inside) if len(inside) > 1 else inside[0],
        GREEN_TOLERANCE_M,
        GREEN_MIN_PART_M2,
        GREEN_MIN_HOLE_M2,
    )
    geom_lonlat: Polygonal | None = polygons_to_lonlat(parts, outline, GREEN_MIN_PART_M2)
    if geom_lonlat is None:
        return None
    final_m: Polygonal = to_metric(geom_lonlat)
    if final_m.area < GREEN_MIN_AREA_M2:
        return None
    return AreaFeature(name, kind, geom_lonlat, final_m)


def build_green(
    green_features: list[RawFeature],
    zoning_features: list[RawFeature],
    vocabulary: dict[str, str],
    outline_m: Polygonal,
    outline: Polygonal,
) -> list[AreaFeature]:
    """Build the green layer from city green spaces and zoning-plan gardens.

    Args:
        green_features: Raw features of "espaces_verts".
        zoning_features: Raw features of "plub_zonage".
        vocabulary: Accented spellings learnt from street names.
        outline_m: Outline of Paris in metres.
        outline: Outline of Paris in lon/lat.

    Returns:
        Green features ordered from the largest to the smallest.
    """
    result: list[AreaFeature] = []
    feature: RawFeature
    for feature in green_features:
        if feature.geometry is None:
            continue
        kind: str | None = green_kind(
            get_str(feature.properties, "type_ev"), get_str(feature.properties, "categorie")
        )
        if kind is None:
            continue
        name: str = display_name(get_str(feature.properties, "nom_ev"), vocabulary)
        built: AreaFeature | None = green_feature(name, kind, to_metric(feature.geometry), outline_m, outline)
        if built is not None:
            result.append(built)
    city_count: int = len(result)
    garden: ZoneGarden
    for garden in ZONE_GARDENS:
        probe: shapely.Point = shapely.Point(garden.lon, garden.lat)
        match: RawFeature | None = None
        for feature in zoning_features:
            if (
                feature.geometry is not None
                and get_str(feature.properties, "zone_carto") in ZONE_GARDEN_CODES
                and feature.geometry.contains(probe)
            ):
                match = feature
                break
        if match is None or match.geometry is None:
            log(f"WARNING green: no zoning polygon found for {garden.name}")
            continue
        extra: AreaFeature | None = green_feature(
            garden.name, garden.kind, to_metric(match.geometry), outline_m, outline
        )
        if extra is not None:
            result.append(extra)
    log(f"green: {city_count} city green spaces + {len(result) - city_count} zoning-plan gardens")
    result = remove_overlaps(result)
    result.sort(key=negative_area)
    return result


def overlap_priority(item: AreaFeature, index: int) -> tuple[int, float, int]:
    """Rank a green feature for the overlap rule; the higher rank keeps a contested area.

    Args:
        item: Green feature.
        index: Position of the feature in its list, to break ties.

    Returns:
        A tuple that sorts verges below every other kind and, within each of
        these two groups, larger features below smaller ones.
    """
    return (0 if item.kind in WEAK_GREEN_KINDS else 1, -item.geom_m.area, -index)


def remove_overlaps(features: list[AreaFeature]) -> list[AreaFeature]:
    """Cut every green feature back where a feature of higher priority lies on top of it.

    Args:
        features: Green features, each valid and on the output grid.

    Returns:
        The features that remain, in the same order, without mutual overlap.
        Where two overlapped, the area now belongs to the smaller one only (a
        lawn inside a wood becomes a hole of the wood), except that a verge
        always gives way to any other kind, so hiding the verges never opens
        a hole in a park. Translucent fills are thus never painted twice.
    """
    geoms: list[Polygonal] = [item.geom_lonlat for item in features]
    tree: shapely.STRtree = shapely.STRtree([item.geom_m for item in features])
    result: list[AreaFeature] = []
    cut_m2: float = 0.0
    dropped: int = 0
    index: int
    item: AreaFeature
    for index, item in enumerate(features):
        stronger: list[Polygonal] = []
        other: np.int64
        for other in tree.query(item.geom_m, predicate="intersects"):
            rival: AreaFeature = features[int(other)]
            if int(other) == index or overlap_priority(rival, int(other)) < overlap_priority(item, index):
                continue
            if shapely.intersection(item.geom_m, rival.geom_m).area > 1.0:
                stronger.append(geoms[int(other)])
        if not stronger:
            result.append(item)
            continue
        trimmed: Polygonal | None = finish_lonlat(
            shapely.difference(
                item.geom_lonlat, shapely.union_all(stronger, grid_size=LONLAT_GRID_DEG), grid_size=LONLAT_GRID_DEG
            ),
            GREEN_MIN_PART_M2,
        )
        trimmed_m: Polygonal | None = to_metric(trimmed) if trimmed is not None else None
        kept_m2: float = trimmed_m.area if trimmed_m is not None else 0.0
        cut_m2 += item.geom_m.area - kept_m2
        if trimmed is not None and trimmed_m is not None and kept_m2 >= GREEN_MIN_AREA_M2:
            result.append(AreaFeature(item.name, item.kind, trimmed, trimmed_m))
        else:
            dropped += 1
    log(f"green: {cut_m2 / 1e4:.1f} ha of overlap removed, {dropped} features absorbed, {len(result)} kept")
    return result


# --------------------------------------------------------------------------
# Roads
# --------------------------------------------------------------------------


def read_street_widths(features: list[RawFeature]) -> dict[str, StreetWidth]:
    """Sum the street footprints of the denominations dataset by name.

    Args:
        features: Raw features of "denominations-emprises-voies-actuelles".

    Returns:
        Footprint area, attribute width and official length per normalised name.
    """
    areas: dict[str, float] = collections.defaultdict(float)
    widths: dict[str, float] = {}
    lengths: dict[str, float] = collections.defaultdict(float)
    feature: RawFeature
    for feature in features:
        key: str = normalise_key(get_str(feature.properties, "typo_min") or get_str(feature.properties, "typo"))
        if not key:
            continue
        if feature.geometry is not None:
            areas[key] += sum(polygon.area for polygon in valid_polygons(to_metric(feature.geometry)))
        width: float | None = get_float(feature.properties, "largeur")
        if width is not None and width > 0.0:
            widths[key] = max(width, widths.get(key, 0.0))
        length: float | None = get_float(feature.properties, "longueur")
        if length is not None and length > 0.0:
            lengths[key] += length
    return {
        key: StreetWidth(areas.get(key, 0.0), widths.get(key), lengths.get(key, 0.0))
        for key in set(areas) | set(widths) | set(lengths)
    }


def read_streets(voie_features: list[RawFeature]) -> dict[int, Street]:
    """Create the street records from the named centre-line dataset.

    Args:
        voie_features: Raw features of "voie".

    Returns:
        Streets by identifier (n_sq_vo), still without segments.
    """
    streets: dict[int, Street] = {}
    feature: RawFeature
    for feature in voie_features:
        street_id: int | None = get_int(feature.properties, "n_sq_vo")
        lines: list[shapely.LineString] = explode_lines(to_metric(feature.geometry)) if feature.geometry is not None else []
        if street_id is None or not lines:
            continue
        source_name: str = get_str(feature.properties, "l_longmin")
        streets[street_id] = Street(
            street_id=street_id,
            name=display_street_name(source_name),
            source_name=source_name,
            type_code=get_str(feature.properties, "c_desi").upper(),
            centreline_m=as_lineal(lines),
            kept=[],
            covered=[],
            every_level=[],
            road_class=2,
        )
    return streets


def display_street_name(source_name: str) -> str:
    """Clean a street name for display.

    Args:
        source_name: Name as stored in the "voie" dataset.

    Returns:
        An empty string for provisional names such as "Voie Bx/16" (ramps and
        unnamed service lanes); otherwise the name without the arrondissement
        suffix that the dataset adds to homonyms ("Avenue des Tilleuls 12 ème").
    """
    if PROVISIONAL_NAME_RE.search(source_name):
        return ""
    return re.sub(r"\s+", " ", ARRONDISSEMENT_SUFFIX_RE.sub("", source_name)).strip()


def keeps_underground(street: Street) -> bool:
    """Tell whether the tunnels of a street stay on the map.

    Args:
        street: Street record.

    Returns:
        True for the ring road and the motorway stubs, whose covered sections
        must stay so that the ring looks continuous.
    """
    return street.name == RING_ROAD_NAME or street.type_code in MOTORWAY_TYPES


def attach_segments(streets: dict[int, Street], troncon_features: list[RawFeature]) -> list[shapely.LineString]:
    """Attach the centre-line segments to their streets and filter levels.

    Args:
        streets: Streets by identifier; modified in place.
        troncon_features: Raw features of "troncon_voie".

    Returns:
        The segments that are not at ground level (tunnels, bridges, slabs),
        in metres, whatever their street.
    """
    off_ground: list[shapely.LineString] = []
    feature: RawFeature
    for feature in troncon_features:
        street_id: int | None = get_int(feature.properties, "n_sq_vo")
        if feature.geometry is None or street_id is None or street_id not in streets:
            continue
        level: int = get_int(feature.properties, "c_niveau") or 0
        street: Street = streets[street_id]
        line: shapely.LineString
        for line in explode_lines(to_metric(feature.geometry)):
            street.every_level.append(line)
            if level != 0:
                off_ground.append(line)
            if level >= 0 or keeps_underground(street):
                street.kept.append(line)
            else:
                street.covered.append(line)
    return off_ground


def restore_short_covered_runs(streets: dict[int, Street]) -> float:
    """Put back the short covered stretches of streets that are mostly open-air.

    Args:
        streets: Streets by identifier; modified in place.

    Returns:
        The total length restored, in metres. A stretch flagged below ground is
        restored when it is a porch or a short passage under a bridge (a
        connected run of at most COVERED_RUN_MAX_M) of a street that has more
        open-air length than covered length. Long underpasses and the
        underground streets of the Forum des Halles stay out.
    """
    restored_m: float = 0.0
    street: Street
    for street in streets.values():
        if not street.covered:
            continue
        open_m: float = sum(line.length for line in street.kept)
        if open_m < sum(line.length for line in street.covered):
            continue
        run: list[shapely.LineString]
        for run in connected_runs(street.covered):
            run_m: float = sum(line.length for line in run)
            if run_m <= COVERED_RUN_MAX_M:
                street.kept.extend(run)
                restored_m += run_m
    return restored_m


def connected_runs(lines: list[shapely.LineString]) -> list[list[shapely.LineString]]:
    """Group line strings that touch end to end.

    Args:
        lines: Line strings in metres.

    Returns:
        Groups of lines connected through shared end points.
    """
    parent: list[int] = list(range(len(lines)))
    seen: dict[tuple[int, int], int] = {}
    index: int
    line: shapely.LineString
    for index, line in enumerate(lines):
        coords: CoordArray = shapely.get_coordinates(line)
        end: CoordArray
        for end in (coords[0], coords[-1]):
            key: tuple[int, int] = (int(round(float(end[0]) * 10.0)), int(round(float(end[1]) * 10.0)))
            if key in seen:
                parent[find_root(parent, index)] = find_root(parent, seen[key])
            else:
                seen[key] = index
    groups: dict[int, list[shapely.LineString]] = collections.defaultdict(list)
    for index, line in enumerate(lines):
        groups[find_root(parent, index)].append(line)
    return list(groups.values())


def find_root(parent: list[int], index: int) -> int:
    """Find the representative of an item in a union-find forest.

    Args:
        parent: Parent index of every item; compressed in place.
        index: Item to look up.

    Returns:
        The index of the representative of the item's group.
    """
    while parent[index] != index:
        parent[index] = parent[parent[index]]
        index = parent[index]
    return index


def add_missing_stretches(streets: dict[int, Street]) -> float:
    """Add the parts of a street centre line that have no segment at all.

    Args:
        streets: Streets by identifier; modified in place.

    Returns:
        The total length added, in metres.
    """
    added_m: float = 0.0
    street: Street
    for street in streets.values():
        missing: BaseGeometry = street.centreline_m
        if street.every_level:
            covered: BaseGeometry = shapely.buffer(shapely.union_all(street.every_level), VOIE_GAP_BUFFER_M)
            missing = shapely.difference(street.centreline_m, covered)
        line: shapely.LineString
        for line in explode_lines(missing):
            if line.length >= VOIE_GAP_MIN_LENGTH_M:
                street.kept.append(line)
                street.every_level.append(line)
                added_m += line.length
    return added_m


def street_widths_m(street: Street, widths: dict[str, StreetWidth]) -> tuple[float | None, float | None]:
    """Estimate how wide a street is.

    Args:
        street: Street record with all its segments.
        widths: Footprint figures by normalised street name.

    Returns:
        (mean width from footprint area, widest plausible width). The first is
        the footprint area divided by the street length and is None when no
        footprint matches or the figure is implausibly small; the second also
        takes the width attribute into account.
    """
    info: StreetWidth | None = widths.get(normalise_key(street.source_name))
    if info is None:
        return (None, None)
    drawn_m: float = sum(line.length for line in street.every_level)
    length_m: float = min(drawn_m, info.official_length_m) if info.official_length_m >= 10.0 else drawn_m
    area_width: float | None = None
    if length_m >= 5.0 and info.area_m2 > 0.0 and info.area_m2 / length_m >= MIN_PLAUSIBLE_WIDTH_M:
        area_width = info.area_m2 / length_m
    known: list[float] = [value for value in (area_width, info.attribute_width_m) if value is not None]
    return (area_width, max(known) if known else None)


def classify_street(street: Street, widths: dict[str, StreetWidth]) -> int:
    """Choose the road class of a street from its type and width.

    Args:
        street: Street record with all its segments.
        widths: Footprint figures by normalised street name.

    Returns:
        1 for the ring road, motorways, quays of at least 12 m, boulevards and
        avenues of at least 12 m whose width times length reaches
        AVENUE_MIN_SCORE_M2, wide bridges and long streets of at least 18 m;
        3 for lanes, passages, dead ends, pedestrian ways and unnamed ramps;
        2 for everything else.
    """
    code: str = street.type_code
    estimate: tuple[float | None, float | None] = street_widths_m(street, widths)
    area_width: float | None = estimate[0]
    widest: float | None = estimate[1]
    length_m: float = sum(line.length for line in street.every_level)
    if street.name == RING_ROAD_NAME or code in MOTORWAY_TYPES:
        return 1
    if not street.name:
        return 3
    if code in ARTERIAL_TYPES or code in QUAY_TYPES:
        if widest is not None and widest < AVENUE_MIN_WIDTH_M:
            return 3 if widest < AVENUE_LANE_WIDTH_M else 2
        if code in QUAY_TYPES:
            return 1
        score_width: float = AVENUE_DEFAULT_WIDTH_M
        if area_width is not None:
            score_width = area_width
        elif widest is not None:
            score_width = widest
        return 1 if score_width * length_m >= AVENUE_MIN_SCORE_M2 else 2
    if code in BRIDGE_TYPES:
        return 1 if widest is None or widest >= BRIDGE_MIN_WIDTH_M else 2
    if code in FOREST_ROAD_TYPES:
        return 2 if area_width is None or area_width >= FOREST_ROAD_MIN_WIDTH_M else 3
    if code in LANE_TYPES:
        through: bool = (
            code in THROUGH_LANE_TYPES
            and area_width is not None
            and area_width >= THROUGH_LANE_MIN_WIDTH_M
            and length_m >= THROUGH_LANE_MIN_LENGTH_M
        )
        return 2 if through else 3
    if code in PLACE_TYPES:
        return 2
    if area_width is not None and area_width >= MAJOR_STREET_MIN_WIDTH_M and length_m >= MAJOR_STREET_MIN_LENGTH_M:
        return 1
    if widest is not None and widest < TINY_STREET_WIDTH_M:
        return 3
    return 2


def demote_park_paths(streets: list[Street], green: list[AreaFeature]) -> int:
    """Move the streets that run inside a large park to class 3.

    Args:
        streets: Classified streets that kept at least one segment; modified in place.
        green: Output green features.

    Returns:
        The number of streets demoted: those of class 1 or 2 with at least
        PARK_PATH_MIN_SHARE of their length inside one park, garden or cemetery
        of at least PARK_PATH_MIN_AREA_M2. The two Bois are not concerned,
        their roads are real roads.
    """
    parks: list[Polygonal] = [
        item.geom_m for item in green if item.kind in PARK_PATH_KINDS and item.geom_m.area >= PARK_PATH_MIN_AREA_M2
    ]
    if not parks:
        return 0
    tree: shapely.STRtree = shapely.STRtree(parks)
    demoted: int = 0
    street: Street
    for street in streets:
        if street.road_class >= 3:
            continue
        geom: shapely.MultiLineString = shapely.MultiLineString(street.kept)
        hit: np.int64
        for hit in tree.query(geom, predicate="intersects"):
            if shapely.intersection(geom, parks[int(hit)]).length >= PARK_PATH_MIN_SHARE * geom.length:
                street.road_class = 3
                demoted += 1
                break
    return demoted


def promote_places(streets: list[Street]) -> int:
    """Raise squares to class 1 when at least two major streets meet there.

    Args:
        streets: Classified streets that kept at least one segment; modified in place.

    Returns:
        The number of squares promoted.
    """
    majors: list[Street] = [
        street for street in streets if street.road_class == 1 and street.type_code not in PLACE_TYPES
    ]
    tree: shapely.STRtree = shapely.STRtree([shapely.MultiLineString(street.kept) for street in majors])
    promoted: int = 0
    street: Street
    for street in streets:
        if street.type_code not in PLACE_TYPES:
            continue
        hits: IndexArray = tree.query(shapely.MultiLineString(street.kept), predicate="dwithin", distance=PLACE_TOUCH_M)
        if len({majors[int(hit)].street_id for hit in hits}) >= 2:
            street.road_class = 1
            promoted += 1
    return promoted


def street_to_road(street: Street) -> Road | None:
    """Simplify, merge and round the segments of one street.

    Args:
        street: Classified street with its kept segments in metres.

    Returns:
        The output road, or None when nothing is left after rounding. Every
        segment is simplified on its own, so junction nodes are never moved.
    """
    simplified: list[shapely.LineString] = [
        shapely.simplify(line, ROAD_TOLERANCE_M, preserve_topology=True) for line in street.kept
    ]
    merged: BaseGeometry = shapely.line_merge(shapely.MultiLineString(simplified))
    rounded: list[shapely.LineString] = []
    line: shapely.LineString
    for line in explode_lines(merged):
        coords: CoordArray = rounded_lonlat_coords(shapely.get_coordinates(line))
        if len(coords) >= 2:
            rounded.append(shapely.LineString(coords))
    if not rounded:
        return None
    geom_lonlat: Lineal = as_lineal(rounded)
    geom_m: Lineal = to_metric(geom_lonlat)
    return Road(
        street_id=street.street_id,
        name=street.name,
        type_code=street.type_code,
        road_class=street.road_class,
        length_m=float(geom_m.length),
        geom_lonlat=geom_lonlat,
        geom_m=geom_m,
    )


def road_sort_key(road: Road) -> tuple[int, str, int]:
    """Give the output order of a road: lanes first, major roads last.

    Args:
        road: Output road.

    Returns:
        A key sorting by descending class, then name, then identifier, so that
        a renderer drawing in file order paints major roads on top.
    """
    return (-road.road_class, road.name, road.street_id)


def road_lines(roads: list[Road]) -> list[str]:
    """Serialise roads as GeoJSON feature lines.

    Args:
        roads: Output roads in file order.

    Returns:
        One JSON line per road with the properties c and nm.
    """
    return [feature_line({"c": road.road_class, "nm": road.name}, road.geom_lonlat) for road in roads]


def build_roads(
    voie_features: list[RawFeature],
    troncon_features: list[RawFeature],
    denomination_features: list[RawFeature],
    green: list[AreaFeature],
) -> RoadNetwork:
    """Build the classified street network within the size budget.

    Args:
        voie_features: Raw features of "voie" (names, types, centre lines).
        troncon_features: Raw features of "troncon_voie" (segments, levels).
        denomination_features: Raw features of the denominations dataset (widths).
        green: Output green features, used to spot the paths of large parks.

    Returns:
        The road network; short class-3 lanes are dropped step by step only if
        the serialised file would exceed ROADS_BUDGET_BYTES.
    """
    streets: dict[int, Street] = read_streets(voie_features)
    off_ground: list[shapely.LineString] = attach_segments(streets, troncon_features)
    restored_m: float = restore_short_covered_runs(streets)
    added_m: float = add_missing_stretches(streets)
    widths: dict[str, StreetWidth] = read_street_widths(denomination_features)
    matched: int = sum(1 for street in streets.values() if normalise_key(street.source_name) in widths)
    log(
        f"roads: {len(streets)} streets, {matched} matched to a footprint, {added_m / 1000.0:.1f} km added"
        f" from 'voie', {restored_m / 1000.0:.2f} km of short covered stretches kept"
    )
    usable: list[Street] = []
    street: Street
    for street in streets.values():
        if street.type_code in DROPPED_TYPES or not street.kept:
            continue
        street.road_class = classify_street(street, widths)
        usable.append(street)
    demoted: int = demote_park_paths(usable, green)
    promoted: int = promote_places(usable)
    log(f"roads: {demoted} park paths moved to class 3, {promoted} squares promoted to class 1")
    hidden: list[tuple[int, shapely.LineString]] = []
    ramps: list[shapely.LineString] = []
    for street in streets.values():
        if street.type_code in DROPPED_TYPES:
            continue
        shown: set[int] = {id(line) for line in street.kept}
        hidden.extend((street.street_id, line) for line in street.every_level if id(line) not in shown)
        if not street.name or street.type_code in INTERCHANGE_TYPES:
            ramps.extend(street.every_level)
    roads: list[Road] = []
    for street in usable:
        road: Road | None = street_to_road(street)
        if road is not None:
            roads.append(road)
    roads.sort(key=road_sort_key)
    threshold: float
    kept: list[Road] = roads
    size: int = 0
    for threshold in LANE_DROP_STEPS_M:
        kept = [road for road in roads if road.road_class < 3 or road.length_m >= threshold]
        size = len(feature_collection_text(road_lines(kept)).encode("utf-8"))
        log(f"roads: lanes shorter than {threshold:.0f} m dropped -> {len(kept)} features, {size} bytes")
        if size <= ROADS_BUDGET_BYTES:
            return RoadNetwork(kept, off_ground, hidden, ramps, threshold, size)
    log("WARNING roads: still above the size budget after dropping short lanes")
    return RoadNetwork(kept, off_ground, hidden, ramps, LANE_DROP_STEPS_M[-1], size)


# --------------------------------------------------------------------------
# Labels
# --------------------------------------------------------------------------


def label_position(geom_m: BaseGeometry, avoid_m: BaseGeometry) -> tuple[float, float]:
    """Find a label point well inside the land part of a polygon.

    Args:
        geom_m: Polygon to label, in metres.
        avoid_m: Areas the label must stay out of (water and woods), in metres.

    Returns:
        (lon, lat) of the pole of inaccessibility of the largest land part,
        rounded to COORD_DECIMALS.
    """
    land: list[shapely.Polygon] = valid_polygons(shapely.difference(geom_m, avoid_m))
    if not land:
        land = valid_polygons(geom_m)
    largest: shapely.Polygon = max(land, key=polygon_area)
    radius: shapely.LineString = shapely.maximum_inscribed_circle(largest, tolerance=INSCRIBED_CIRCLE_TOLERANCE_M)
    centre: CoordArray = np.round(unproject_coords(shapely.get_coordinates(radius)[:1]), COORD_DECIMALS)
    return (float(centre[0, 0]), float(centre[0, 1]))


def polygon_area(polygon: shapely.Polygon) -> float:
    """Return the area of a polygon, as a sort key.

    Args:
        polygon: Any polygon.

    Returns:
        Its area.
    """
    return float(polygon.area)


def build_labels(
    arrondissements: list[Arrondissement],
    quartier_features: list[RawFeature],
    water: list[AreaFeature],
    green: list[AreaFeature],
) -> list[Label]:
    """Build the arrondissement, quartier and landmark label points.

    Args:
        arrondissements: The 20 simplified arrondissements.
        quartier_features: Raw features of "quartier_paris".
        water: Output water features.
        green: Output green features (the woods are avoided).

    Returns:
        Labels: 20 arrondissements, 80 quartiers, then the landmarks.
    """
    avoid: BaseGeometry = shapely.union_all(
        [item.geom_m for item in water] + [item.geom_m for item in green if item.kind == "wood"]
    )
    labels: list[Label] = []
    arrondissement: Arrondissement
    for arrondissement in arrondissements:
        spot: tuple[float, float] = label_position(arrondissement.geom_m, avoid)
        labels.append(Label("arr", arrondissement.name, spot[0], spot[1], LABEL_RANK_ARRONDISSEMENT))
    quartiers: list[tuple[int, str, BaseGeometry]] = []
    feature: RawFeature
    for feature in quartier_features:
        code: int | None = get_int(feature.properties, "c_qu")
        name: str = get_str(feature.properties, "l_qu")
        if code is None or not name or feature.geometry is None:
            continue
        quartiers.append((code, QUARTIER_NAME_FIXES.get(name, name), to_metric(feature.geometry)))
    quartiers.sort(key=quartier_code)
    quartier: tuple[int, str, BaseGeometry]
    for quartier in quartiers:
        position: tuple[float, float] = label_position(quartier[2], avoid)
        labels.append(Label("quartier", quartier[1], position[0], position[1], LABEL_RANK_QUARTIER))
    landmark: Landmark
    for landmark in LANDMARKS:
        labels.append(Label("landmark", landmark.name, landmark.lon, landmark.lat, landmark.rank))
    return labels


def quartier_code(quartier: tuple[int, str, BaseGeometry]) -> int:
    """Return the administrative code of a quartier tuple, as a sort key.

    Args:
        quartier: (code, name, geometry) of a quartier.

    Returns:
        The quartier code from 1 to 80.
    """
    return quartier[0]


# --------------------------------------------------------------------------
# Street points
# --------------------------------------------------------------------------


def road_accepts_points(road: Road) -> bool:
    """Tell whether venues may be placed on a road.

    Args:
        road: Output road.

    Returns:
        True for named class 1 and class 2 streets of an ordinary street type
        (rue, boulevard, avenue, quai, cours, chaussée) other than the ring
        road. Squares, bridges, interchanges and forest roads are left out.
    """
    return (
        road.road_class in (1, 2)
        and road.name != ""
        and road.name != RING_ROAD_NAME
        and road.type_code in STREET_POINT_TYPES
    )


def sample_candidates(roads: list[Road]) -> CandidateSet:
    """Sample regularly spaced candidate points on the shipped road lines.

    Args:
        roads: Output roads; candidates are taken on those accepting points.

    Returns:
        Candidates with their rounded lon/lat, the metric position of that
        rounded coordinate, and the index of their road.
    """
    xy_parts: list[CoordArray] = []
    index_parts: list[IndexArray] = []
    index: int
    road: Road
    for index, road in enumerate(roads):
        if not road_accepts_points(road):
            continue
        line: shapely.LineString
        for line in explode_lines(road.geom_m):
            if line.length <= 2.0 * STREET_POINT_END_MARGIN_M:
                continue
            distances: CoordArray = np.arange(
                STREET_POINT_END_MARGIN_M, line.length - STREET_POINT_END_MARGIN_M, STREET_POINT_STEP_M
            )
            if len(distances) == 0:
                continue
            xy_parts.append(shapely.get_coordinates(shapely.line_interpolate_point(line, distances)))
            index_parts.append(np.full(len(distances), index, dtype=np.int64))
    lonlat: CoordArray = np.round(unproject_coords(np.concatenate(xy_parts)), COORD_DECIMALS)
    road_index: IndexArray = np.concatenate(index_parts)
    first_seen: IndexArray = np.sort(np.unique(lonlat, axis=0, return_index=True)[1])
    lonlat = lonlat[first_seen]
    return CandidateSet(lonlat, project_coords(lonlat), road_index[first_seen])


def near_any(points: npt.NDArray[np.object_], geoms: list[BaseGeometry], distance_m: float) -> BoolArray:
    """Flag the points lying within a distance of any geometry of a list.

    Args:
        points: Array of shapely points in metres.
        geoms: Geometries in metres.
        distance_m: Search distance.

    Returns:
        Boolean array, True where a geometry is that close.
    """
    flags: BoolArray = np.zeros(len(points), dtype=np.bool_)
    if geoms:
        hits: IndexArray = shapely.STRtree(geoms).query(points, predicate="dwithin", distance=distance_m)
        flags[np.unique(hits[0])] = True
    return flags


def filter_candidates(
    candidates: CandidateSet,
    network: RoadNetwork,
    outline_m: Polygonal,
    water: list[AreaFeature],
    green: list[AreaFeature],
) -> BoolArray:
    """Reject the candidates that break a placement rule.

    Args:
        candidates: Candidate points.
        network: Road network (other streets, ring road, off-ground segments).
        outline_m: Outline of Paris in metres.
        water: Output water features.
        green: Output green features.

    Returns:
        Boolean array, True for the candidates that may be used: inside the
        outline, away from water, green areas (the two Bois with their
        clearings), the ring road, ramps and interchanges, bridges and covered
        stretches, and from every other street, shown on the map or not.
    """
    points: npt.NDArray[np.object_] = shapely.points(candidates.xy)
    roads: list[Road] = network.roads
    ok: BoolArray = shapely.contains(shapely.buffer(outline_m, -STREET_POINT_OUTLINE_M), points)
    ok &= ~near_any(points, [item.geom_m for item in water], STREET_POINT_WATER_M)
    ok &= ~near_any(points, [item.geom_m for item in green], STREET_POINT_GREEN_M)
    ok &= ~near_any(
        points,
        [road.geom_m for road in roads if road.name == RING_ROAD_NAME or road.type_code in MOTORWAY_TYPES],
        STREET_POINT_RING_ROAD_M,
    )
    ok &= ~near_any(points, list(network.off_ground_m), STREET_POINT_OFF_GROUND_M)
    ok &= ~near_any(points, list(network.ramps_m), STREET_POINT_RAMP_M)
    envelopes: list[BaseGeometry] = [
        park_envelope(item.geom_m)
        for item in green
        if item.kind in PARK_ENVELOPE_KINDS and item.geom_m.area >= PARK_ENVELOPE_MIN_AREA_M2
    ]
    ok &= ~near_any(points, envelopes, STREET_POINT_GREEN_M)
    if network.hidden_m:
        hidden_ids: IndexArray = np.array([pair[0] for pair in network.hidden_m], dtype=np.int64)
        own_ids: IndexArray = np.array([road.street_id for road in roads], dtype=np.int64)[candidates.road_index]
        hits: IndexArray = shapely.STRtree([pair[1] for pair in network.hidden_m]).query(
            points, predicate="dwithin", distance=STREET_POINT_OTHER_STREET_M
        )
        strangers: BoolArray = hidden_ids[hits[1]] != own_ids[hits[0]]
        ok[np.unique(hits[0][strangers])] = False
    pairs: IndexArray = shapely.STRtree([road.geom_m for road in roads]).query(
        points, predicate="dwithin", distance=STREET_POINT_OTHER_STREET_M
    )
    foreign: BoolArray = pairs[1] != candidates.road_index[pairs[0]]
    ok[np.unique(pairs[0][foreign])] = False
    return ok


def park_envelope(geom_m: Polygonal) -> Polygonal:
    """Outline a large green space together with the roads and clearings inside it.

    Args:
        geom_m: Green feature in metres.

    Returns:
        The feature after a morphological closing of PARK_ENVELOPE_CLOSING_M
        (lawns separated by an avenue merge) and without interior holes, so
        that a road crossing the Champ-de-Mars or a clearing of the Bois
        counts as part of the park.
    """
    closed: BaseGeometry = shapely.buffer(
        shapely.buffer(geom_m, PARK_ENVELOPE_CLOSING_M), -PARK_ENVELOPE_CLOSING_M
    )
    shells: list[shapely.Polygon] = [shapely.Polygon(part.exterior) for part in valid_polygons(closed)]
    return as_polygonal(explode_polygons(shapely.union_all(shells)))


def allocate_quotas(weights: dict[int, float], total: int, minimum: int) -> dict[int, int]:
    """Share a total between groups in proportion to weights, with a floor.

    Args:
        weights: Weight of every group (street length per arrondissement).
        total: Number of items to distribute.
        minimum: Smallest quota a group may receive.

    Returns:
        Quota per group; the quotas sum to the total whenever the floor allows.
    """
    weight_sum: float = sum(weights.values())
    quotas: dict[int, int] = {
        key: max(minimum, int(round(total * weight / weight_sum))) for key, weight in weights.items()
    }
    ideal: dict[int, float] = {key: total * weight / weight_sum for key, weight in weights.items()}
    while sum(quotas.values()) != total:
        surplus: bool = sum(quotas.values()) > total
        best_key: int | None = None
        best_gap: float = -math.inf
        key: int
        for key in quotas:
            if surplus and quotas[key] <= minimum:
                continue
            gap: float = (quotas[key] - ideal[key]) if surplus else (ideal[key] - quotas[key])
            if gap > best_gap:
                best_gap = gap
                best_key = key
        if best_key is None:
            break
        quotas[best_key] += -1 if surplus else 1
    return quotas


def build_street_points(
    network: RoadNetwork,
    arrondissements: list[Arrondissement],
    outline_m: Polygonal,
    water: list[AreaFeature],
    green: list[AreaFeature],
) -> list[StreetPoint]:
    """Choose well-spread sample points on named streets.

    Args:
        network: Output road network.
        arrondissements: The 20 simplified arrondissements.
        outline_m: Outline of Paris in metres.
        water: Output water features.
        green: Output green features.

    Returns:
        About STREET_POINT_TARGET points sorted by arrondissement and street,
        shared between arrondissements in proportion to eligible street length.
    """
    candidates: CandidateSet = sample_candidates(network.roads)
    usable: BoolArray = filter_candidates(candidates, network, outline_m, water, green)
    lonlat_points: npt.NDArray[np.object_] = shapely.points(candidates.lonlat)
    arr_of: IndexArray = np.zeros(len(lonlat_points), dtype=np.int64)
    arrondissement: Arrondissement
    for arrondissement in arrondissements:
        arr_of[shapely.contains(arrondissement.geom_lonlat, lonlat_points)] = arrondissement.number
    usable &= arr_of > 0
    log(f"street points: {int(usable.sum())} usable candidates out of {len(usable)}")
    weights: dict[int, float] = {
        item.number: float(np.count_nonzero(usable & (arr_of == item.number))) * STREET_POINT_STEP_M
        for item in arrondissements
    }
    quotas: dict[int, int] = allocate_quotas(weights, STREET_POINT_TARGET, STREET_POINT_MIN_PER_ARR)
    rng: random.Random = random.Random(RANDOM_SEED)
    grid: SpacingGrid = SpacingGrid(STREET_POINT_RADII_M[0], {})
    chosen: list[int] = []
    for arrondissement in arrondissements:
        pool: list[int] = [int(value) for value in np.flatnonzero(usable & (arr_of == arrondissement.number))]
        rng.shuffle(pool)
        taken: list[int] = []
        per_street: collections.Counter[int] = collections.Counter()
        pass_index: int
        radius: float
        for pass_index, radius in enumerate(STREET_POINT_RADII_M):
            street_cap: int = 1 if pass_index < 4 else (2 if pass_index < 7 else 1000)
            candidate: int
            for candidate in pool:
                if len(taken) >= quotas[arrondissement.number]:
                    break
                road_id: int = int(candidates.road_index[candidate])
                if per_street[road_id] >= street_cap:
                    continue
                x: float = float(candidates.xy[candidate, 0])
                y: float = float(candidates.xy[candidate, 1])
                if not grid.is_free(x, y, radius):
                    continue
                grid.add(x, y)
                per_street[road_id] += 1
                taken.append(candidate)
        if len(taken) < quotas[arrondissement.number]:
            log(f"WARNING street points: {arrondissement.name} got {len(taken)} of {quotas[arrondissement.number]}")
        chosen.extend(taken)
    points: list[StreetPoint] = [
        StreetPoint(
            lon=float(candidates.lonlat[index, 0]),
            lat=float(candidates.lonlat[index, 1]),
            name=network.roads[int(candidates.road_index[index])].name,
            arrondissement=int(arr_of[index]),
        )
        for index in chosen
    ]
    points.sort(key=street_point_key)
    return points


def street_point_key(point: StreetPoint) -> tuple[int, str, float, float]:
    """Give the output order of a street point.

    Args:
        point: Street point.

    Returns:
        A key sorting by arrondissement, street name, then position.
    """
    return (point.arrondissement, point.name, point.lon, point.lat)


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


# Marker comments around the section of SOURCES.md that tools/build_buildings.py writes (the buildings layer and
# the full credit of its dataset). This script writes the rest of the file again and carries that section over.
BUILDINGS_BEGIN: str = "<!-- buildings.json section: written by tools/build_buildings.py --write-sources -->"
BUILDINGS_END: str = "<!-- end of the buildings.json section -->"
# The same for the section that tools/build_greater_map.py writes (the OpenStreetMap layers of the inner ring).
OSM_BEGIN: str = "<!-- OpenStreetMap section: written by tools/build_greater_map.py -->"
OSM_END: str = "<!-- end of the OpenStreetMap section -->"
# The same for the section that tools/build_greater_buildings.py writes (the BD TOPO building tiles).
BDTOPO_BEGIN: str = "<!-- BD TOPO section: written by tools/build_greater_buildings.py --write-sources -->"
BDTOPO_END: str = "<!-- end of the BD TOPO section -->"


def keep_buildings_section(old_path: pathlib.Path, text: str) -> str:
    """Carry the buildings, OpenStreetMap and BD TOPO sections of the SOURCES.md about to be replaced into the new text.

    Args:
        old_path: The SOURCES.md about to be replaced; it may not exist yet.
        text: The newly generated SOURCES.md text, which has no buildings section.

    Returns:
        The new text followed by the old buildings, OpenStreetMap and BD TOPO sections (markers included) that the old
        file has, or the new text alone when the old file is missing or has none of them.
    """
    try:
        old: str = old_path.read_text(encoding="utf-8")
    except OSError:
        return text
    for begin_marker, end_marker in ((BUILDINGS_BEGIN, BUILDINGS_END), (OSM_BEGIN, OSM_END), (BDTOPO_BEGIN, BDTOPO_END)):
        start: int = old.find(begin_marker)
        end: int = old.find(end_marker)
        if start >= 0 and end > start:
            text = text.rstrip("\n") + "\n\n" + old[start:end + len(end_marker)] + "\n"
    return text


def sources_markdown(records: list[DatasetRecord], network: RoadNetwork) -> str:
    """Write the SOURCES.md document from the download manifests.

    Args:
        records: Metadata of every dataset used.
        network: Road network, for the note about dropped lanes.

    Returns:
        The Markdown text.
    """
    lines: list[str] = [
        "# Map data sources",
        "",
        "Every file in this folder is derived from open datasets published by the City of Paris on",
        f"[opendata.paris.fr]({PORTAL_URL}/) (\"Paris Data\"), except the OpenStreetMap layers of the inner",
        "ring (departments.json, communes.json and the greater-*.json files; see the OpenStreetMap section",
        "at the end, written by `tools/build_greater_map.py`). The Paris files are produced by",
        "`tools/build_map_data.py`; this document is regenerated by that script from the metadata",
        "the portal returned at download time, so licences and dates below are quoted, not retyped.",
        "",
        "## Attribution to display on the map",
        "",
        "Short form, for the map's attribution control:",
        "",
        "    © Ville de Paris, Paris Data (opendata.paris.fr), licence ODbL",
        "",
        f"The portal's licence page ({LICENCE_PAGE_URL}) asks that each source be credited as",
        "\"[name of the database], [producer of the database], [date], sous licence ODbL\".",
        "Full form, for an \"about\" or credits screen (the date is the dataset's last modification",
        "date as stated by the portal):",
        "",
    ]
    record: DatasetRecord
    for record in records:
        lines.append(f"- {record.title}, {record.publisher}, {credit_date(record.modified)}, sous licence ODbL")
    lines += [
        "",
        "## Datasets",
        "",
    ]
    for record in records:
        lines += [
            f"### {record.title}",
            "",
            f"- Dataset id: `{record.dataset_id}`",
            f"- URL: {record.page_url}",
            f"- Download (GeoJSON export): {record.export_url}",
            f"- Publisher: {record.publisher}",
            f"- Licence (as stated in the dataset metadata): {record.licence} ({record.licence_url})",
            f"- Dataset last modified (metadata): {record.modified}",
            f"- Downloaded: {record.downloaded_at} ({record.records_count} records, {record.size_bytes} bytes,"
            f" sha256 `{record.sha256[:16]}…`)",
            f"- Used for: {record.used_for}",
            "",
        ]
    lines += [
        "## What was done to the data",
        "",
        "- Geometry is simplified in Lambert-93 (EPSG:2154) with the topology-preserving",
        f"  Douglas-Peucker variant: {ARRONDISSEMENT_TOLERANCE_M:g} m for arrondissement borders (arc by arc, so",
        f"  neighbours share identical borders), {WATER_TOLERANCE_M:g} m for water, {GREEN_TOLERANCE_M:g} m for green",
        f"  spaces, {ROAD_TOLERANCE_M:g} m for roads (segment by segment, junction nodes untouched). Output is",
        "  WGS84 longitude/latitude rounded to 5 decimals.",
        "- Water: polygons of the street plan grouped and named by location; the covered vault of the",
        "  Canal Saint-Martin (Bastille to rue du Faubourg-du-Temple) is removed.",
        f"- Green: city green spaces of at least {GREEN_MIN_AREA_M2:g} m² inside Paris, without planters, green walls",
        "  and street decoration; names rewritten from upper case to normal case with accents",
        "  restored from the street-name dataset (best effort). A few State-run gardens that the city",
        "  dataset lacks are taken from the zoning plan and named by hand. Where two green spaces",
        "  overlapped, the area is kept by the smaller one only (a lawn inside a wood is a hole of the",
        "  wood), and a verge always gives way to any other kind, so no place is covered twice.",
        "- Roads: stretches flagged below ground are removed (underpasses, the underground streets of",
        "  the Forum des Halles) except on the ring road and motorway stubs, and except covered runs of",
        f"  at most {COVERED_RUN_MAX_M:g} m (porches, passages under a bridge); streets of type \"souterrain\" are",
        "  removed. The class `c` comes from the street type and from the street width (footprint area",
        "  divided by length); streets running inside a large park are class 3. Provisional names such",
        "  as \"Voie Bx/16\" (ramps, service lanes) are replaced by an empty name.",
        f"  Class-3 lanes shorter than {network.lane_drop_threshold_m:g} m were dropped to meet the size budget."
        if network.lane_drop_threshold_m > 0.0
        else "  No lane had to be dropped to meet the size budget.",
        "- Labels: arrondissement and quartier points are poles of inaccessibility computed from the",
        "  polygons (water and the two Bois excluded). Landmark points are hand-entered, not from a",
        "  dataset.",
        "- Street points: sampled by the script on the shipped lines of named class 1 and class 2",
        "  streets (rue, boulevard, avenue, quai, cours, chaussée), away from junctions and other",
        "  streets, water, green spaces (the two Bois and the large parks with the roads that cross",
        "  them), the ring road and its ramps, bridges and covered stretches. The sampling is seeded,",
        "  so a rebuild from the same downloads gives the same points.",
        "- Not included: the lakes of the Bois de Boulogne and the Bois de Vincennes other than the Lac",
        "  de Gravelle, and the metro stations. The portal publishes no dataset with them (the street",
        "  plan only has unnamed footprints of metro entrances).",
        "",
        "## Licence note",
        "",
        "All source datasets are under the Open Database License (ODbL) 1.0. The portal's licence",
        "page states two duties for re-users: credit the source as shown above, and, when an adapted",
        "version of a database is used publicly, offer that adapted database under the ODbL as well",
        "(share-alike). The GeoJSON/JSON files in this folder are such adapted databases, so they are",
        "to be treated as ODbL data when the site is published. This is a summary for convenience, not",
        "legal advice; the full licence text prevails.",
        "",
    ]
    return "\n".join(lines)


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------


def parse_arguments() -> argparse.Namespace:
    """Read the command-line options.

    Args:
        None.

    Returns:
        The parsed options: raw_dir, out_dir and refresh.
    """
    default_out: pathlib.Path = pathlib.Path(__file__).resolve().parent.parent / "data" / "map"
    default_raw: pathlib.Path = pathlib.Path(tempfile.gettempdir()) / "paris-map-raw"
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--raw-dir", type=pathlib.Path, default=default_raw, help="cache folder for raw downloads (keep it outside the repository)")
    parser.add_argument("--out-dir", type=pathlib.Path, default=default_out, help="folder that receives the map data files")
    parser.add_argument("--refresh", action="store_true", help="download the datasets again even when cached")
    return parser.parse_args()


def main() -> int:
    """Run the whole build.

    Args:
        None.

    Returns:
        Process exit status, 0 on success.
    """
    options: argparse.Namespace = parse_arguments()
    raw_dir: pathlib.Path = options.raw_dir
    out_dir: pathlib.Path = options.out_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    records: dict[str, DatasetRecord] = {
        spec.dataset_id: download_dataset(spec, raw_dir, bool(options.refresh)) for spec in DATASETS
    }
    raw: dict[str, list[RawFeature]] = {key: read_features(record.path) for key, record in records.items()}
    log("datasets loaded: " + ", ".join(f"{key}={len(items)}" for key, items in raw.items()))

    arrondissements: list[Arrondissement] = build_arrondissements(raw["arrondissements"])
    outline: Polygonal = build_outline(arrondissements)
    outline_m: Polygonal = to_metric(outline)
    water: list[AreaFeature] = build_water(raw["plan-de-voirie-voies-deau"], outline)
    vocabulary: dict[str, str] = build_vocabulary([get_str(item.properties, "l_longmin") for item in raw["voie"]])
    green: list[AreaFeature] = build_green(
        raw["espaces_verts"], raw["plub_zonage"], vocabulary, outline_m, outline
    )
    network: RoadNetwork = build_roads(
        raw["voie"], raw["troncon_voie"], raw["denominations-emprises-voies-actuelles"], green
    )
    labels: list[Label] = build_labels(arrondissements, raw["quartier_paris"], water, green)
    points: list[StreetPoint] = build_street_points(network, arrondissements, outline_m, water, green)

    documents: dict[str, str] = {
        "arrondissements.json": feature_collection_text(
            [feature_line({"n": item.number, "name": item.name}, item.geom_lonlat) for item in arrondissements]
        ),
        "paris-outline.json": feature_collection_text([feature_line({"name": "Paris"}, outline)]),
        "water.json": feature_collection_text(
            [feature_line({"name": item.name, "kind": item.kind}, item.geom_lonlat) for item in water]
        ),
        "green.json": feature_collection_text(
            [feature_line({"name": item.name, "kind": item.kind}, item.geom_lonlat) for item in green]
        ),
        "roads.json": feature_collection_text(road_lines(network.roads)),
        "labels.json": json_array_text(
            [{"t": item.kind, "name": item.name, "lon": item.lon, "lat": item.lat, "rank": item.rank} for item in labels]
        ),
        "street-points.json": json_array_text(
            [{"lon": item.lon, "lat": item.lat, "nm": item.name, "arr": item.arrondissement} for item in points]
        ),
        "SOURCES.md": keep_buildings_section(out_dir / "SOURCES.md", sources_markdown(list(records.values()), network)),
    }
    total: int = 0
    name: str
    text: str
    for name, text in documents.items():
        data: bytes = text.encode("utf-8")
        (out_dir / name).write_bytes(data)
        total += len(data)
        log(f"wrote {name:26s} {len(data):9d} bytes  (gzip {len(gzip.compress(data, 9)):8d})")
    log(f"total {total} bytes in {out_dir}")
    class_counts: collections.Counter[int] = collections.Counter(road.road_class for road in network.roads)
    log(f"roads by class: {dict(sorted(class_counts.items()))}; street points: {len(points)}; labels: {len(labels)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
