#!/usr/bin/env python3
"""Fetch vegan and vegetarian places in Paris and its inner ring from OpenStreetMap.

Queries the Overpass API for food places (amenity restaurant, cafe,
fast_food, ice_cream and shop bakery) that carry diet:vegan or
diet:vegetarian set to yes, only or limited, in a few bounding boxes that
together cover Paris (75), Hauts-de-Seine (92), Seine-Saint-Denis (93) and
Val-de-Marne (94). It keeps only the places inside those four departements,
tested against local polygons: the twenty arrondissements of Paris
(data/map/arrondissements.json, City of Paris), then the OSM departement and
commune outlines (data/map/departments.json and data/map/communes.json,
written by tools/build_greater_map.py, which must run first). It drops
places marked as closed or without a name, and writes a compact normalised
file, data/osm-venues.json.

Only what OpenStreetMap says is kept: no field is guessed or filled in.
The output is a derived database of OpenStreetMap data and is licensed under
the Open Database License (ODbL) 1.0: "© OpenStreetMap contributors".

Usage:

    python3 -I tools/fetch_osm.py
    python3 -I tools/fetch_osm.py --raw /folder/raw.json     # also keep the raw answer
    python3 -I tools/fetch_osm.py --from-raw /folder/raw.json  # rebuild without the network

Standard library only. Sends a generic User-Agent and nothing else about
the person running it.
"""

import argparse
import collections
import datetime
import http.client
import json
import math
import pathlib
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

type JsonValue = None | bool | int | float | str | list[JsonValue] | dict[str, JsonValue]
type JsonObject = dict[str, JsonValue]
type Ring = list[tuple[float, float]]

ROOT: pathlib.Path = pathlib.Path(__file__).resolve().parent.parent
OUT_PATH: pathlib.Path = ROOT / "data" / "osm-venues.json"
ARR_PATH: pathlib.Path = ROOT / "data" / "map" / "arrondissements.json"
DEPARTMENTS_PATH: pathlib.Path = ROOT / "data" / "map" / "departments.json"
COMMUNES_PATH: pathlib.Path = ROOT / "data" / "map" / "communes.json"
OUTLINE_PATH: pathlib.Path = ROOT / "data" / "map" / "greater-outline.json"

ENDPOINT: str = "https://overpass.kumi.systems/api/interpreter"
# Another public instance, run by OpenStreetMap France, for when the first one is busy or blocks the address.
ENDPOINT_FR: str = "https://overpass.openstreetmap.fr/api/interpreter"
USER_AGENT: str = "veggie-map-prototype/0.1 (static map prototype; OSM data reader)"
# The query boxes: the box of the union outline, padded and rounded, cut into TILE_ROWS x TILE_COLUMNS tiles.
BBOX_PAD_DEG: float = 0.005
TILE_ROWS: int = 2
TILE_COLUMNS: int = 3
DEPARTMENT_NAMES: dict[str, str] = {"75": "Paris", "92": "Hauts-de-Seine", "93": "Seine-Saint-Denis", "94": "Val-de-Marne"}
# A place may take the commune its addr:city names (instead of the polygon's) when it lies this close to that commune.
CITY_TOLERANCE_DEG: float = 0.0015
DIET_VALUES: str = "^(yes|only|limited)$"

# One Overpass query per selector keeps each answer small enough for a busy server.
SELECTORS: list[tuple[str, str]] = [
    ("restaurant", '["amenity"="restaurant"]'),
    ("cafe", '["amenity"="cafe"]'),
    ("fast_food", '["amenity"="fast_food"]'),
    ("ice_cream", '["amenity"="ice_cream"]'),
    ("bakery", '["shop"="bakery"]'),
]

# Short Chinese labels for the commonest OSM cuisine words; other words stay as written.
CUISINE_ZH: dict[str, str] = {
    "vegan": "纯素", "vegetarian": "素食", "french": "法餐", "italian": "意大利菜",
    "pizza": "披萨", "japanese": "日料", "sushi": "寿司", "ramen": "拉面",
    "chinese": "中餐", "vietnamese": "越南菜", "thai": "泰餐", "korean": "韩餐",
    "indian": "印度菜", "lebanese": "黎巴嫩菜", "middle_eastern": "中东菜",
    "mediterranean": "地中海菜", "greek": "希腊菜", "turkish": "土耳其菜",
    "kebab": "烤肉卷", "falafel": "法拉费", "mexican": "墨西哥菜", "burger": "汉堡",
    "sandwich": "三明治", "crepe": "可丽饼", "pancake": "煎饼", "coffee_shop": "咖啡",
    "tea": "茶饮", "bubble_tea": "珍珠奶茶", "juice": "果汁", "ice_cream": "冰淇淋",
    "dessert": "甜品", "cake": "蛋糕", "pastry": "甜点", "bakery": "面包",
    "brunch": "早午餐", "breakfast": "早餐", "salad": "沙拉", "healthy": "轻食",
    "organic": "有机", "regional": "地方菜", "international": "国际菜", "asian": "亚洲菜",
    "african": "非洲菜", "ethiopian": "埃塞俄比亚菜", "moroccan": "摩洛哥菜",
    "american": "美式", "spanish": "西班牙菜", "tapas": "小吃", "portuguese": "葡萄牙菜",
    "peruvian": "秘鲁菜", "brazilian": "巴西菜", "israeli": "以色列菜", "syrian": "叙利亚菜",
    "persian": "波斯菜", "nepalese": "尼泊尔菜", "tibetan": "藏餐", "taiwanese": "台湾菜",
    "cantonese": "粤菜", "sichuan": "川菜", "noodle": "面食", "bagel": "贝果",
    "hot_dog": "热狗", "chicken": "鸡肉", "steak_house": "牛排", "seafood": "海鲜",
    "fish": "鱼", "bistro": "小酒馆", "wine": "葡萄酒", "bar": "酒吧", "raw_food": "生食",
    "poke": "波奇饭", "bowl": "碗餐", "soup": "汤", "waffle": "华夫饼", "donut": "甜甜圈",
    "cookies": "曲奇", "chocolate": "巧克力", "georgian": "格鲁吉亚菜", "afghan": "阿富汗菜",
    "pakistani": "巴基斯坦菜", "sri_lankan": "斯里兰卡菜", "caribbean": "加勒比菜",
    "creole": "克里奥尔菜", "senegalese": "塞内加尔菜", "cambodian": "柬埔寨菜",
    "laotian": "老挝菜", "filipino": "菲律宾菜", "indonesian": "印尼菜", "malaysian": "马来菜",
    "argentinian": "阿根廷菜", "colombian": "哥伦比亚菜", "russian": "俄餐", "polish": "波兰菜",
    "german": "德餐", "british": "英式", "fusion": "融合菜", "savoyard": "萨瓦菜",
    "breton": "布列塔尼菜", "dim_sum": "点心", "dumpling": "饺子", "tacos": "塔可",
    "french_tacos": "法式塔可", "pasta": "意面", "couscous": "古斯米", "smoothie": "果昔", "bagels": "贝果", "frozen_yogurt": "冻酸奶",
}

ARR_POSTCODES: dict[str, int] = {f"750{n:02d}": n for n in range(1, 21)} | {"75116": 16}

# Lifecycle prefixes (https://wiki.openstreetmap.org/wiki/Lifecycle_prefix). was: only records history (a former
# name, a former amenity), so it says the place is closed only when the live amenity or shop key is gone; the others
# say it about the key they prefix even next to a live key (disused:amenity=restaurant beside amenity=restaurant).
CLOSED_PREFIXES: tuple[str, ...] = ("disused:", "was:", "abandoned:", "closed:", "demolished:", "removed:")
HISTORY_PREFIX: str = "was:"

KEEP_FLAGS: tuple[str, ...] = ("reservation", "wheelchair", "takeaway", "outdoor_seating", "delivery")
# diet:* keys that say a place serves meat, fish or seafood; on a place tagged vegan or vegetarian only they contradict
# that tag, so the record keeps them raw and the venue page shows the conflict instead of hiding it.
ANIMAL_DIETS: tuple[str, ...] = (
    "diet:pescetarian", "diet:meat", "diet:non-vegetarian", "diet:fish", "diet:chicken", "diet:seafood",
    "diet:omnivore", "diet:carne",
)


def build_query(bbox: str) -> str:
    """Build the Overpass QL for every place selector inside one box.

    Args:
        bbox: The box as "south,west,north,east".

    Returns:
        The query text, asking for nodes, ways and relations with edit metadata
        (ways and relations reduced to their centre).
    """
    parts: list[str] = []
    for _, selector in SELECTORS:
        for element_type in ("node", "way", "relation"):
            parts.append(f'{element_type}{selector}["diet:vegan"~"{DIET_VALUES}"];')
            parts.append(f'{element_type}{selector}["diet:vegetarian"~"{DIET_VALUES}"];')
    body: str = "\n  ".join(parts)
    return f"[out:json][timeout:180][bbox:{bbox}];\n(\n  {body}\n);\nout center meta;"


def query_boxes() -> tuple[str, list[str]]:
    """Cut the box of the union outline into the tiles sent to Overpass.

    Args:
        None (reads data/map/greater-outline.json).

    Returns:
        (the whole box, the tiles), each as "south,west,north,east" with 3 decimals.
    """
    collection: JsonObject = json.loads(OUTLINE_PATH.read_text("utf-8"))
    points: list[tuple[float, float]] = []
    for feature in collection["features"]:
        geometry: JsonObject = feature["geometry"]
        polygons: list[list[list[list[float]]]] = (
            [geometry["coordinates"]] if geometry["type"] == "Polygon" else geometry["coordinates"]
        )
        points.extend((float(x), float(y)) for polygon in polygons for x, y in polygon[0])
    south: float = round(min(p[1] for p in points) - BBOX_PAD_DEG, 3)
    west: float = round(min(p[0] for p in points) - BBOX_PAD_DEG, 3)
    north: float = round(max(p[1] for p in points) + BBOX_PAD_DEG, 3)
    east: float = round(max(p[0] for p in points) + BBOX_PAD_DEG, 3)
    tiles: list[str] = []
    for row in range(TILE_ROWS):
        for column in range(TILE_COLUMNS):
            s: float = round(south + (north - south) * row / TILE_ROWS, 3)
            n: float = round(south + (north - south) * (row + 1) / TILE_ROWS, 3)
            w: float = round(west + (east - west) * column / TILE_COLUMNS, 3)
            e: float = round(west + (east - west) * (column + 1) / TILE_COLUMNS, 3)
            tiles.append(f"{s},{w},{n},{e}")
    return (f"{south},{west},{north},{east}", tiles)


def overpass(query: str, endpoint: str, attempts: int = 6) -> JsonObject:
    """Run one Overpass query, retrying when the server is busy.

    Args:
        query: Overpass QL text.
        endpoint: The Overpass interpreter URL.
        attempts: How many times to try before giving up.

    Returns:
        The decoded JSON answer.
    """
    data: bytes = urllib.parse.urlencode({"data": query}).encode()
    waits: list[int] = [60, 90, 120, 180, 240, 300]
    last: str = ""
    for attempt in range(attempts):
        request: urllib.request.Request = urllib.request.Request(
            endpoint, data=data, headers={"User-Agent": USER_AGENT}
        )
        try:
            response: http.client.HTTPResponse = urllib.request.urlopen(request, timeout=180)
            try:
                answer: JsonObject = json.loads(response.read().decode("utf-8"))
            finally:
                response.close()
            remark: JsonValue = answer.get("remark")
            if isinstance(remark, str) and "error" in remark.lower():
                raise RuntimeError(remark)
            return answer
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, RuntimeError) as error:
            last = str(error)
            if isinstance(error, urllib.error.HTTPError):
                detail: str = " ".join(re.sub(r"<[^>]+>", " ", error.read().decode("utf-8", "replace")).split())
                if "blocked" in detail:
                    raise SystemExit("Overpass blocks this address for now (more requests would extend it): " + detail[:300])
                last = f"{error} {detail[:200]}"
            wait: int = waits[min(attempt, len(waits) - 1)]
            print(f"  attempt {attempt + 1} failed ({last}); waiting {wait} s", file=sys.stderr)
            time.sleep(wait)
    raise SystemExit(f"Overpass did not answer: {last}")


def load_shapes[K](path: pathlib.Path, key: str, cast: type[K]) -> list[tuple[K, list[Ring]]]:
    """Read local polygons keyed by one property.

    Args:
        path: A GeoJSON FeatureCollection of Polygon or MultiPolygon features.
        key: The property that names each feature (n for arrondissements, dep, insee).
        cast: The type the property is read as (int or str).

    Returns:
        A list of (key, rings) pairs, one per polygon; the first ring is the outline.
    """
    collection: JsonObject = json.loads(path.read_text("utf-8"))
    shapes: list[tuple[K, list[Ring]]] = []
    for feature in collection["features"]:
        value: K = cast(feature["properties"][key])
        geometry: JsonObject = feature["geometry"]
        polygons: list[list[list[list[float]]]] = (
            [geometry["coordinates"]] if geometry["type"] == "Polygon" else geometry["coordinates"]
        )
        for polygon in polygons:
            rings: list[Ring] = [[(float(x), float(y)) for x, y in ring] for ring in polygon]
            shapes.append((value, rings))
    return shapes


def load_arrondissements() -> list[tuple[int, list[Ring]]]:
    """Read the local arrondissement polygons.

    Args:
        None.

    Returns:
        A list of (arrondissement number, rings) pairs; the first ring is the outline.
    """
    return load_shapes(ARR_PATH, "n", int)


def load_commune_postcodes() -> dict[str, frozenset[str]]:
    """Read the postcodes of each commune of the inner ring (OSM postal_code of the boundary relation).

    Args:
        None.

    Returns:
        INSEE code -> the commune's postcodes (empty when the file has none).
    """
    collection: JsonObject = json.loads(COMMUNES_PATH.read_text("utf-8"))
    return {
        str(f["properties"]["insee"]): frozenset(str(code) for code in f["properties"].get("postcodes") or [])
        for f in collection["features"]
    }


def load_commune_names() -> dict[str, tuple[str, str]]:
    """Read the commune names of the inner ring.

    Args:
        None.

    Returns:
        INSEE code -> (commune name, departement).
    """
    collection: JsonObject = json.loads(COMMUNES_PATH.read_text("utf-8"))
    return {
        str(f["properties"]["insee"]): (str(f["properties"]["name"]), str(f["properties"]["dep"]))
        for f in collection["features"]
    }


def name_key(text: str) -> str:
    """Reduce a place name to a comparable key (case, accents, hyphens, Saint/St).

    Args:
        text: A commune name as written in addr:city or in the boundary.

    Returns:
        Lower-case ASCII letters and digits only, with "st"/"ste" spelt out.
    """
    plain: str = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()
    words: list[str] = re.findall(r"[a-z0-9]+", plain)
    spelt: list[str] = ["saint" if w == "st" else "sainte" if w == "ste" else w for w in words]
    return "".join(spelt)


def distance_to_rings(lon: float, lat: float, rings: list[Ring]) -> float:
    """Measure how far a point lies from the edge of some rings, in degrees (rough, for small distances).

    Args:
        lon: Longitude.
        lat: Latitude.
        rings: The rings.

    Returns:
        The smallest distance from the point to any ring edge.
    """
    best: float = math.inf
    scale: float = math.cos(math.radians(lat))
    for ring in rings:
        for i in range(len(ring) - 1):
            ax: float = (ring[i][0] - lon) * scale
            ay: float = ring[i][1] - lat
            bx: float = (ring[i + 1][0] - lon) * scale
            by: float = ring[i + 1][1] - lat
            dx: float = bx - ax
            dy: float = by - ay
            length2: float = dx * dx + dy * dy
            t: float = 0.0 if length2 == 0.0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / length2))
            best = min(best, math.hypot(ax + t * dx, ay + t * dy))
    return best


def in_ring(lon: float, lat: float, ring: Ring) -> bool:
    """Test whether a point lies inside a ring (even-odd rule).

    Args:
        lon: Longitude of the point.
        lat: Latitude of the point.
        ring: Closed list of (lon, lat) vertices.

    Returns:
        True when the point is inside.
    """
    inside: bool = False
    count: int = len(ring)
    j: int = count - 1
    for i in range(count):
        xi: float = ring[i][0]
        yi: float = ring[i][1]
        xj: float = ring[j][0]
        yj: float = ring[j][1]
        if (yi > lat) != (yj > lat) and lon < (xj - xi) * (lat - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def shape_at[K](lon: float, lat: float, shapes: list[tuple[K, list[Ring]]]) -> K | None:
    """Find the shape that contains a point.

    Args:
        lon: Longitude.
        lat: Latitude.
        shapes: Output of load_shapes.

    Returns:
        The key of the first shape holding the point, or None.
    """
    for key, rings in shapes:
        if in_ring(lon, lat, rings[0]) and not any(in_ring(lon, lat, hole) for hole in rings[1:]):
            return key
    return None


def nearest_arrondissement(lon: float, lat: float, shapes: list[tuple[int, list[Ring]]]) -> int:
    """Find the arrondissement nearest to a point just outside the City of Paris outline.

    Args:
        lon: Longitude.
        lat: Latitude.
        shapes: Output of load_arrondissements.

    Returns:
        The number of the arrondissement whose edge is closest.
    """
    return min(shapes, key=lambda shape: distance_to_rings(lon, lat, shape[1]))[0]


class Places:
    """The local polygons a venue is placed in: arrondissements, departements and communes."""

    def __init__(self) -> None:
        """Read the polygons from data/map.

        Args:
            None.

        Returns:
            None.
        """
        self.arrondissements: list[tuple[int, list[Ring]]] = load_arrondissements()
        self.departments: list[tuple[str, list[Ring]]] = load_shapes(DEPARTMENTS_PATH, "dep", str)
        self.communes: list[tuple[str, list[Ring]]] = load_shapes(COMMUNES_PATH, "insee", str)
        self.commune_names: dict[str, tuple[str, str]] = load_commune_names()
        self.commune_postcodes: dict[str, frozenset[str]] = load_commune_postcodes()
        self.by_key: dict[str, str] = {name_key(name): insee for insee, (name, _) in self.commune_names.items()}

    def locate(self, lon: float, lat: float, postcode: str | None, city: str | None) -> tuple[str, str, int | None] | None:
        """Place a point in a departement and a commune.

        Args:
            lon: Longitude.
            lat: Latitude.
            postcode: addr:postcode, used for the arrondissement in Paris.
            city: addr:city, used for the commune when it names a commune the point lies right next to and the
                postcode does not contradict it (no postcode, or one of that commune's and not of the polygon's).

        Returns:
            (departement, commune name, arrondissement or None outside Paris), or None outside the 4 departements.
        """
        arr_poly: int | None = shape_at(lon, lat, self.arrondissements)
        dep: str | None = "75" if arr_poly is not None else shape_at(lon, lat, self.departments)
        if dep is None:
            return None
        if dep == "75":
            arr: int = ARR_POSTCODES.get(postcode or "", arr_poly or nearest_arrondissement(lon, lat, self.arrondissements))
            return ("75", "Paris", arr)
        insee: str | None = shape_at(lon, lat, self.communes)
        named: str | None = self.by_key.get(name_key(city)) if city else None
        if named is not None and named != insee and self.commune_names[named][1] == dep and self.postcode_allows(postcode, named, insee):
            rings: list[Ring] = [r for key, rs in self.communes if key == named for r in rs]
            if distance_to_rings(lon, lat, rings) <= CITY_TOLERANCE_DEG:
                insee = named
        if insee is None:
            return None
        return (dep, self.commune_names[insee][0], None)


    def postcode_allows(self, postcode: str | None, named: str, polygon: str | None) -> bool:
        """Tell whether addr:postcode lets a place take the commune addr:city names instead of its polygon's.

        Args:
            postcode: addr:postcode, or None.
            named: INSEE code of the commune addr:city names.
            polygon: INSEE code of the commune polygon the point lies in, or None.

        Returns:
            True without a postcode, or when the postcode is one of the named commune's and not one of the polygon
            commune's (a postcode both share, or one of neither, says nothing: the polygon wins).
        """
        if not postcode:
            return True
        code: str = postcode.strip()
        own: frozenset[str] = self.commune_postcodes.get(polygon or "", frozenset())
        return code in self.commune_postcodes.get(named, frozenset()) and code not in own


def is_closed(tags: dict[str, str]) -> bool:
    """Tell whether the tags mark the place as closed or gone.

    Args:
        tags: The element's OSM tags.

    Returns:
        True for disused=yes, for any lifecycle prefix when no live amenity or shop key is left, for a lifecycle
        prefix other than was: on the amenity or shop key, and for opening_hours closed/off. A was: key next to a
        live amenity or shop (a renamed place, a restaurant that became a cafe) is history, not a closure.
    """
    has_main: bool = "amenity" in tags or "shop" in tags
    prefixed: bool = any(key.startswith(CLOSED_PREFIXES) for key in tags)
    if tags.get("disused") == "yes":
        return True
    if prefixed and not has_main:
        return True
    if any(
        key.startswith(CLOSED_PREFIXES) and not key.startswith(HISTORY_PREFIX) and key.split(":", 1)[1] in ("amenity", "shop")
        for key in tags
    ):
        return True
    if tags.get("opening_hours", "").strip().lower() in ("closed", "off"):
        return True
    return False


def diet_kind(tags: dict[str, str]) -> tuple[str, str | None, str | None] | None:
    """Classify a place by its diet tags.

    Args:
        tags: The element's OSM tags.

    Returns:
        (kind, vegan level, vegetarian level), kind being vegan, vegetarian or
        options; None when neither tag says yes, only or limited.
    """
    vegan: str | None = tags.get("diet:vegan")
    veggie: str | None = tags.get("diet:vegetarian")
    good: set[str] = {"yes", "only", "limited"}
    vegan_level: str | None = vegan if vegan in good else None
    veggie_level: str | None = veggie if veggie in good else None
    if vegan_level is None and veggie_level is None:
        return None
    if vegan_level == "only":
        return ("vegan", vegan_level, veggie_level)
    if veggie_level == "only":
        return ("vegetarian", vegan_level, veggie_level)
    return ("options", vegan_level, veggie_level)


def option_level(vegan_level: str | None, veggie_level: str | None) -> str:
    """Pick the level shown for an options place.

    Args:
        vegan_level: diet:vegan value kept (yes, limited or None).
        veggie_level: diet:vegetarian value kept (yes, limited or None).

    Returns:
        "yes" when either tag says yes, else "limited".
    """
    return "yes" if "yes" in (vegan_level, veggie_level) else "limited"


def cuisine_of(raw: str | None) -> tuple[str | None, list[str]]:
    """Split the cuisine tag and label each word.

    Args:
        raw: The raw OSM cuisine value, words separated by ';'.

    Returns:
        (raw value, list of short labels: Chinese when known, else the raw word).
    """
    if not raw:
        return (None, [])
    words: list[str] = [w.strip().lower() for w in re.split(r"[;,]", raw) if w.strip()]
    labels: list[str] = []
    for word in words:
        label: str = CUISINE_ZH.get(word, word.replace("_", " "))
        if label not in labels:
            labels.append(label)
    return (raw, labels)


def clean_url(value: str | None) -> str | None:
    """Keep a website only if it looks like a web address.

    Args:
        value: The raw website or contact:website tag.

    Returns:
        A URL starting with http(s)://, or None.
    """
    if not value:
        return None
    first: str = value.split(";")[0].strip()
    if not first:
        return None
    if not re.match(r"^https?://", first, re.I):
        first = "https://" + first
    return first


def conflicting_diets(tags: dict[str, str]) -> list[str]:
    """List the diet tags that say a place serves meat, fish or seafood.

    Args:
        tags: The OSM tags of the place.

    Returns:
        Raw "key=value" texts in tag order, for example ["diet:pescetarian=only"];
        values "no" are left out.
    """
    clash: list[str] = []
    for key, value in tags.items():
        if key.lower() in ANIMAL_DIETS and value.strip().lower() != "no":
            clash.append(f"{key}={value}")
    return clash


def normalise(element: JsonObject, places: Places) -> JsonObject | None:
    """Turn one Overpass element into a compact venue record.

    Args:
        element: The raw element (node, or way/relation with a centre).
        places: The local polygons (arrondissements, departements, communes).

    Returns:
        The record, or None when the place is closed, unnamed, outside the four
        departements, or carries no usable diet tag.
    """
    tags: dict[str, str] = element.get("tags") or {}
    if is_closed(tags):
        return None
    kind_info: tuple[str, str | None, str | None] | None = diet_kind(tags)
    if kind_info is None:
        return None
    kind: str = kind_info[0]
    vegan_level: str | None = kind_info[1]
    veggie_level: str | None = kind_info[2]
    if element["type"] == "node":
        lat: float = float(element["lat"])
        lon: float = float(element["lon"])
    else:
        centre: JsonObject = element.get("center") or {}
        if "lat" not in centre:
            return None
        lat = float(centre["lat"])
        lon = float(centre["lon"])
    postcode: str | None = tags.get("addr:postcode") or tags.get("contact:postcode")
    located: tuple[str, str, int | None] | None = places.locate(lon, lat, postcode, tags.get("addr:city"))
    if located is None:
        return None
    dep: str = located[0]
    commune: str = located[1]
    arr: int | None = located[2]
    cat: str = tags.get("amenity") or ("bakery" if tags.get("shop") == "bakery" else "other")
    cuisine_raw: str | None
    cuisine_labels: list[str]
    cuisine_raw, cuisine_labels = cuisine_of(tags.get("cuisine"))
    street: str | None = tags.get("addr:street") or tags.get("addr:place")
    house: str | None = tags.get("addr:housenumber")
    edited: str = str(element.get("timestamp", ""))[:10]
    check: str | None = tags.get("check_date") or tags.get("check_date:opening_hours")
    record: JsonObject = {
        "id": f"{element['type'][0]}{element['id']}",
        "name": tags.get("name") or tags.get("brand"),
        "lat": round(lat, 6),
        "lon": round(lon, 6),
        "kind": kind,
        "level": None if kind != "options" else option_level(vegan_level, veggie_level),
        "vegan": tags.get("diet:vegan"),
        "veg": tags.get("diet:vegetarian"),
        "glutenFree": tags.get("diet:gluten_free"),
        "lactoseFree": tags.get("diet:lactose_free"),
        "jain": tags.get("diet:jain"),
        "cat": cat,
        "cuisine": cuisine_raw,
        "cuisineZh": cuisine_labels or None,
        "addr": " ".join(p for p in (house, street) if p) or None,
        "postcode": postcode,
        "dep": dep,
        "commune": commune,
        "arr": arr,
        "hours": tags.get("opening_hours"),
        "website": clean_url(tags.get("website") or tags.get("contact:website")),
        "phone": (tags.get("phone") or tags.get("contact:phone") or "").split(";")[0].strip() or None,
        "checked": check[:10] if check else None,
        "edited": edited or None,
        "osm": f"https://www.openstreetmap.org/{element['type']}/{element['id']}",
    }
    for key in KEEP_FLAGS:
        value: str | None = tags.get(key)
        if value:
            record[key] = value
    if kind != "options":
        clash: list[str] = conflicting_diets(tags)
        if clash:
            record["dietOther"] = clash
    if record["name"] is None:
        return None
    return {key: value for key, value in record.items() if value is not None}


def fetch_all(raw_out: pathlib.Path | None, tiles: list[str], endpoint: str) -> tuple[list[JsonObject], str, list[str]]:
    """Run the query of every tile and merge the elements.

    Args:
        raw_out: Where to save the merged raw answer, or None.
        tiles: The boxes, as "south,west,north,east".
        endpoint: The Overpass interpreter URL.

    Returns:
        (elements, OSM base timestamp reported by the server, queries sent).
    """
    elements: dict[str, JsonObject] = {}
    base: str = ""
    queries: list[str] = []
    for number, tile in enumerate(tiles, 1):
        query: str = build_query(tile)
        queries.append(query)
        print(f"querying tile {number}/{len(tiles)} ({tile}) ...", file=sys.stderr)
        answer: JsonObject = overpass(query, endpoint)
        base = str(answer.get("osm3s", {}).get("timestamp_osm_base", base))
        found: list[JsonObject] = answer.get("elements", [])
        print(f"  {len(found)} elements", file=sys.stderr)
        for element in found:
            elements[f"{element['type']}{element['id']}"] = element
        time.sleep(15)
    merged: list[JsonObject] = list(elements.values())
    if raw_out is not None:
        fetched: str = datetime.datetime.now(datetime.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        raw_out.write_text(
            json.dumps({"osm_base": base, "fetched": fetched, "endpoint": endpoint, "queries": queries, "elements": merged}), "utf-8"
        )
    return (merged, base, queries)


def main() -> None:
    """Fetch, normalise and write data/osm-venues.json.

    Args:
        None (reads command-line options).

    Returns:
        None.
    """
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--raw", type=pathlib.Path, help="also save the raw merged Overpass answer here")
    parser.add_argument("--from-raw", type=pathlib.Path, help="rebuild from a saved raw answer")
    parser.add_argument("--endpoint", default=ENDPOINT, help=f"Overpass interpreter URL (default {ENDPOINT}; also {ENDPOINT_FR})")
    args: argparse.Namespace = parser.parse_args()
    fetched: str = datetime.datetime.now(datetime.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    boxes: tuple[str, list[str]] = query_boxes()
    bbox: str = boxes[0]
    tiles: list[str] = boxes[1]
    if args.from_raw:
        saved: JsonObject = json.loads(args.from_raw.read_text("utf-8"))
        elements: list[JsonObject] = saved["elements"]
        base: str = saved["osm_base"]
        fetched = str(saved.get("fetched", base))
        queries: list[str] = saved["queries"]
        endpoint: str = str(saved.get("endpoint", ENDPOINT))
    else:
        fetched_all: tuple[list[JsonObject], str, list[str]] = fetch_all(args.raw, tiles, args.endpoint)
        elements = fetched_all[0]
        base = fetched_all[1]
        queries = fetched_all[2]
        endpoint = args.endpoint
    places: Places = Places()
    venues: list[JsonObject] = []
    dropped: collections.Counter[str] = collections.Counter()
    for element in elements:
        tags: dict[str, str] = element.get("tags") or {}
        record: JsonObject | None = normalise(element, places)
        if record is None:
            reason: str = (
                "closed" if is_closed(tags) else "no diet yes/only/limited" if diet_kind(tags) is None
                else "unnamed" if not (tags.get("name") or tags.get("brand")) else "outside the 4 departements"
            )
            dropped[reason] += 1
            continue
        venues.append(record)
    venues.sort(key=lambda v: (v["dep"], v.get("arr", 0), v["commune"], v["name"].lower()))
    by_kind: collections.Counter[str] = collections.Counter(
        v["kind"] if v["kind"] != "options" else f"options:{v['level']}" for v in venues
    )
    by_arr: collections.Counter[int] = collections.Counter(v["arr"] for v in venues if "arr" in v)
    by_dep: collections.Counter[str] = collections.Counter(v["dep"] for v in venues)
    by_dep_kind: dict[str, dict[str, int]] = {
        dep: dict(sorted(collections.Counter(
            v["kind"] if v["kind"] != "options" else f"options:{v['level']}" for v in venues if v["dep"] == dep
        ).items()))
        for dep in sorted(by_dep)
    }
    by_commune: collections.Counter[str] = collections.Counter(v["commune"] for v in venues if v["dep"] != "75")
    by_cat: collections.Counter[str] = collections.Counter(v["cat"] for v in venues)
    header: JsonObject = {
        "source": "OpenStreetMap, via the Overpass API (" + endpoint + ")",
        "attribution": "© OpenStreetMap contributors",
        "licence": "Open Database License (ODbL) 1.0, https://opendatacommons.org/licenses/odbl/1-0/ ; "
        "this file is a derived database and is itself available under the ODbL. "
        "See https://www.openstreetmap.org/copyright",
        "osmBase": base,
        "fetched": fetched,
        "bbox": bbox,
        "tiles": tiles,
        "area": "Paris (75) and the inner ring: Hauts-de-Seine (92), Seine-Saint-Denis (93), Val-de-Marne (94)",
        "departments": DEPARTMENT_NAMES,
        "filter": "amenity restaurant|cafe|fast_food|ice_cream or shop bakery, with diet:vegan or "
        "diet:vegetarian = yes|only|limited; kept if inside the 20 arrondissements of Paris "
        "(data/map/arrondissements.json, City of Paris) or inside the OSM outlines of departements 92, 93, 94 "
        "(data/map/departments.json and communes.json, OSM); closed places dropped (disused=yes, a lifecycle "
        "prefix disused:/abandoned:/closed:/demolished:/removed: on amenity or shop, or any lifecycle prefix "
        "without a live amenity or shop; was:* beside a live amenity or shop is history and kept), and places "
        "without a name dropped",
        "queries": queries,
        "fields": {
            "id": "n/w/r + OSM id", "kind": "vegan = diet:vegan only; vegetarian = diet:vegetarian only; options otherwise",
            "level": "options only: yes or limited (the higher of the two diet tags)",
            "vegan": "raw diet:vegan (may be no)", "veg": "raw diet:vegetarian (may be no)",
            "glutenFree": "raw diet:gluten_free", "lactoseFree": "raw diet:lactose_free", "jain": "raw diet:jain",
            "cuisineZh": "short labels (Chinese where known, else the OSM word)",
            "dep": "departement: 75, 92, 93 or 94 (from the polygons)",
            "commune": "Paris in 75; else the commune polygon (data/map/communes.json), or the commune addr:city "
            "names when the place lies within about 150 m of it in the same departement and addr:postcode is absent "
            "or one of that commune's postcodes and not the polygon commune's (OSM postal_code); official spelling",
            "arr": "Paris only: from addr:postcode when 750xx, else the arrondissement polygon; absent outside Paris",
            "hours": "raw opening_hours", "checked": "check_date", "edited": "last OSM edit date",
            "dietOther": "vegan and vegetarian places only: raw diet:* tags that say the place serves meat, fish or "
            "seafood (for example diet:pescetarian=only), which contradict the vegan or vegetarian tag",
        },
        "counts": {
            "total": len(venues), "byKind": dict(sorted(by_kind.items())),
            "byCat": dict(sorted(by_cat.items())),
            "byDep": {k: by_dep[k] for k in sorted(by_dep)}, "byDepKind": by_dep_kind,
            "byArr": {str(k): by_arr[k] for k in sorted(by_arr)},
            "byCommune": dict(sorted(by_commune.items(), key=lambda item: (-item[1], item[0]))),
            "dropped": dict(dropped),
        },
    }
    text: str = json.dumps({"meta": header, "venues": venues}, ensure_ascii=False, separators=(",", ":"))
    text = text.replace(',{"id":', ',\n{"id":')
    OUT_PATH.write_text(text + "\n", "utf-8")
    print(json.dumps(header["counts"], ensure_ascii=False, indent=1))
    print(f"wrote {OUT_PATH} ({OUT_PATH.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
