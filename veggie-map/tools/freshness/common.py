"""Shared helpers for the data-freshness tools.

Paths, JSON reading and writing, name normalisation, fuzzy name comparison
and distances. Standard library only. Nothing here talks to the network.
"""

import datetime
import difflib
import gzip
import http.client
import json
import math
import os
import pathlib
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.request

type JsonValue = None | bool | int | float | str | list[JsonValue] | dict[str, JsonValue]
type JsonObject = dict[str, JsonValue]

ROOT: pathlib.Path = pathlib.Path(__file__).resolve().parent.parent.parent
OSM_PATH: pathlib.Path = ROOT / "data" / "osm-venues.json"
OUT_PATH: pathlib.Path = ROOT / "data" / "freshness.json"

# Intermediate results and downloads live outside the repository.
WORK: pathlib.Path = pathlib.Path(
    os.environ.get("FRESHNESS_WORK", "/tmp/claude-0/s/950301982500/scratchpad/freshness")
)
DOWNLOADS: pathlib.Path = WORK / "dl"
STEPS: pathlib.Path = WORK / "out"

USER_AGENT: str = "veggie-map-prototype/0.1 (research)"

# Words that say what a place is rather than which place it is.
STOPWORDS: frozenset[str] = frozenset(
    {
        "le", "la", "les", "l", "un", "une", "de", "du", "des", "d", "au", "aux", "a", "et", "and", "the",
        "chez", "restaurant", "resto", "cafe", "bar", "paris", "sas", "sarl", "eurl", "sasu", "sa", "snc",
    }
)

# Shop and trade words: "Montorgueil" inside "Poissonnerie Montorgueil" is another business.
TRADE_WORDS: frozenset[str] = frozenset(
    {
        "poissonnerie", "boucherie", "charcuterie", "boulangerie", "patisserie", "epicerie", "traiteur",
        "pharmacie", "hotel", "tabac", "primeur", "fromagerie", "cave", "brasserie", "pizzeria", "kebab",
        "sushi", "creperie", "supermarche", "franprix", "monoprix", "carrefour", "superette", "pub", "club",
    }
)


def today() -> str:
    """Give today's UTC date.

    Args:
        None.

    Returns:
        The date as YYYY-MM-DD.
    """
    now: datetime.datetime = datetime.datetime.now(datetime.UTC)
    return now.strftime("%Y-%m-%d")


def read_json(path: pathlib.Path) -> JsonValue:
    """Read a UTF-8 JSON file.

    Args:
        path: The file to read.

    Returns:
        The decoded value.
    """
    text: str = path.read_text("utf-8")
    return json.loads(text)


def write_json(path: pathlib.Path, value: JsonValue) -> None:
    """Write a value as compact UTF-8 JSON, creating the folder if needed.

    Args:
        path: The file to write.
        value: Anything json.dumps accepts.

    Returns:
        None.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    text: str = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    path.write_text(text + "\n", "utf-8")


def osm_venues() -> list[JsonObject]:
    """Load the OpenStreetMap venues the map shows.

    Args:
        None.

    Returns:
        The list under "venues" in data/osm-venues.json.
    """
    data: JsonObject = read_json(OSM_PATH)
    venues: list[JsonObject] = data["venues"]
    return venues


def fold(text: str) -> str:
    """Lower-case a string and strip its accents.

    Args:
        text: Any text.

    Returns:
        The text in lower case, with combining marks removed.
    """
    decomposed: str = unicodedata.normalize("NFKD", text)
    stripped: str = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return stripped.lower()


def name_tokens(name: str) -> list[str]:
    """Split a place name into meaningful, normalised words.

    Args:
        name: A place or company name.

    Returns:
        The folded words, without punctuation and without generic words such
        as "restaurant" or "le"; the full folded word list if nothing is left.
    """
    folded: str = fold(name).replace("&", " et ").replace("'", " ").replace("’", " ")
    words: list[str] = [w for w in re.split(r"[^a-z0-9]+", folded) if w]
    kept: list[str] = [w for w in words if w not in STOPWORDS]
    return kept or words


def norm_name(name: str) -> str:
    """Normalise a place name for exact comparison.

    Args:
        name: A place or company name.

    Returns:
        The meaningful words joined without spaces.
    """
    return "".join(name_tokens(name))


def name_score(a: str, b: str) -> float:
    """Score how alike two place names are.

    Args:
        a: First name.
        b: Second name.

    Returns:
        1.0 for the same normalised name; 0.9 when every meaningful word of
        the shorter name (at least four letters in all) is in the longer one;
        0.85 when one normalised name contains the other (5+ letters); neither
        of these when the longer name adds a trade word (TRADE_WORDS);
        otherwise the difflib similarity ratio of the normalised names.
    """
    na: str = norm_name(a)
    nb: str = norm_name(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    ta: set[str] = set(name_tokens(a))
    tb: set[str] = set(name_tokens(b))
    small: set[str] = ta if len("".join(ta)) <= len("".join(tb)) else tb
    large: set[str] = tb if small is ta else ta
    extra_trade: bool = bool((large - small) & TRADE_WORDS)
    if len("".join(small)) >= 4 and small <= large and not extra_trade:
        return 0.9
    if len(min(na, nb, key=len)) >= 5 and (na in nb or nb in na) and not extra_trade:
        return 0.85
    ratio: float = difflib.SequenceMatcher(None, na, nb).ratio()
    return ratio


def metres(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    """Great-circle distance between two points.

    Args:
        lon1: Longitude of the first point, degrees.
        lat1: Latitude of the first point, degrees.
        lon2: Longitude of the second point, degrees.
        lat2: Latitude of the second point, degrees.

    Returns:
        The distance in metres (haversine, Earth radius 6 371 km).
    """
    p1: float = math.radians(lat1)
    p2: float = math.radians(lat2)
    dp: float = p2 - p1
    dl: float = math.radians(lon2 - lon1)
    h: float = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * 6371000.0 * math.asin(math.sqrt(h))


def postcode_of(venue: JsonObject) -> str | None:
    """Find a venue's postcode, from its tag or its arrondissement.

    Args:
        venue: An OSM venue record from data/osm-venues.json.

    Returns:
        The postcode (750xx for Paris arrondissements), or None.
    """
    code: JsonValue = venue.get("postcode")
    if isinstance(code, str) and re.fullmatch(r"\d{5}", code.strip()):
        return code.strip()
    arr: JsonValue = venue.get("arr")
    if isinstance(arr, int) and 1 <= arr <= 20:
        return f"750{arr:02d}"
    return None


def http_get(url: str, timeout: float = 30.0, attempts: int = 6, accept: str = "application/json") -> tuple[int, bytes]:
    """Fetch a URL with a generic User-Agent, retrying on network trouble and 429/5xx.

    Args:
        url: The address to fetch.
        timeout: Seconds to wait for each attempt.
        attempts: How many tries before giving up.
        accept: The Accept header to send.

    Returns:
        (HTTP status, body bytes, gunzipped when needed); status 0 when the
        host could not be reached at all.
    """
    waits: list[float] = [2.0, 4.0, 8.0, 15.0, 30.0, 60.0]
    status: int = 0
    for attempt in range(attempts):
        request: urllib.request.Request = urllib.request.Request(
            url, headers={"User-Agent": USER_AGENT, "Accept": accept, "Accept-Encoding": "gzip"}
        )
        try:
            response: http.client.HTTPResponse = urllib.request.urlopen(request, timeout=timeout)
            try:
                body: bytes = response.read()
                status = response.status
                if response.headers.get("Content-Encoding") == "gzip":
                    body = gzip.decompress(body)
            finally:
                response.close()
            return (status, body)
        except urllib.error.HTTPError as error:
            status = error.code
            if status != 429 and status < 500:
                return (status, b"")
        except (urllib.error.URLError, TimeoutError, ConnectionError, http.client.HTTPException, OSError) as error:
            print(f"  network error on attempt {attempt + 1}: {error}", file=sys.stderr)
        wait: float = waits[min(attempt, len(waits) - 1)] * (3 if status == 429 else 1)
        time.sleep(wait)
    return (status, b"")
