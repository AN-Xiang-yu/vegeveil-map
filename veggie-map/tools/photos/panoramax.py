#!/usr/bin/env python3
"""Find one open street-level picture facing each venue, from Panoramax.

Panoramax (https://panoramax.fr) is an open, collaborative network of
street-level pictures. Its pictures are published under open licences
(Licence Ouverte / etalab-2.0 or CC BY-SA 4.0) and must be credited.

This tool writes data/photos.json: for each venue of data/osm-venues.json,
the metadata of the best picture that looks at it (the picture item id, its
collection id, the thumbnail and standard-definition URLs exactly as the API
gives them, the licence, the producers, the capture date, the camera heading
and the distance). It never downloads, copies or re-hosts a picture: the app
loads the pictures from Panoramax's own storage, with the credit shown.

It is polite by construction, following https://api.panoramax.xyz/llms.txt
("do not crawl this API, use the weekly GeoParquet dump instead"):

  1. extract: one bounding-box query per tile on the weekly GeoParquet dump
     (DuckDB reads only the row groups of Greater Paris, over HTTP ranges,
     with one thread), saved under tools/photos/cache/tiles/. Resumable: a
     tile already saved for the same dump (same ETag) is not read again.
  2. match: for each venue, the pictures within MAX_DISTANCE_M, locally.
     A flat picture must point at the venue (heading difference at most
     MAX_HEADING_DIFF_DEG); a 360-degree picture sees every side and is kept
     only when no flat picture faces the venue, with the yaw that turns its
     view to the venue. Newest day first, then the nearest.
  3. verify: for each venue with a match, one GET of the chosen item on the
     STAC API (at most MAX_REQUESTS_PER_SECOND, retries with back-off,
     Retry-After respected), cached under tools/photos/cache/items/. The
     licence, producers and URLs written are the API's. A picture the API
     no longer serves, or whose licence is not an open one we know, is
     skipped and the next candidate is tried.

Kill switch: create tools/photos/STOP (or set PANORAMAX_OFF=1) and the tool
stops before its next request, keeping what it has done; run it again to
resume.

Usage:

    python3 -I tools/photos/panoramax.py                 # all venues
    python3 -I tools/photos/panoramax.py --dep 75        # Paris only (keeps other venues already in the file)
    python3 -I tools/photos/panoramax.py --no-verify     # dump only, no API request

The extract step needs the duckdb Python package (pip install duckdb);
the rest is standard library. Sends a generic User-Agent and nothing else
about the person running it.
"""

import argparse
import datetime
import json
import math
import os
import pathlib
import sys
import time
import urllib.error
import urllib.request

type JsonValue = None | bool | int | float | str | list[JsonValue] | dict[str, JsonValue]
type JsonObject = dict[str, JsonValue]
type Picture = dict[str, JsonValue]

TOOL_DIR: pathlib.Path = pathlib.Path(__file__).resolve().parent
ROOT: pathlib.Path = TOOL_DIR.parent.parent
VENUES_PATH: pathlib.Path = ROOT / "data" / "osm-venues.json"
OUT_PATH: pathlib.Path = ROOT / "data" / "photos.json"
CACHE_DIR: pathlib.Path = TOOL_DIR / "cache"
TILES_DIR: pathlib.Path = CACHE_DIR / "tiles"
ITEMS_DIR: pathlib.Path = CACHE_DIR / "items"
STATE_PATH: pathlib.Path = CACHE_DIR / "state.json"
STOP_PATH: pathlib.Path = TOOL_DIR / "STOP"

API_ROOT: str = "https://api.panoramax.xyz/api"
DUMP_URL: str = "https://api.panoramax.xyz/data/geoparquet/panoramax.parquet"
USER_AGENT: str = "veggie-map-photos/0.1 (open street-level pictures for a vegetarian map; metadata only)"
MAX_REQUESTS_PER_SECOND: float = 1.0
MAX_ATTEMPTS: int = 5
TIMEOUT_S: float = 30.0

MAX_DISTANCE_M: float = 25.0
MIN_DISTANCE_M: float = 2.0
MAX_HEADING_DIFF_DEG: float = 35.0
PANORAMA_MIN_FOV: int = 180
CANDIDATES_KEPT: int = 4
# The licences the API writes for open pictures, exactly as it writes them; any other value is skipped.
OPEN_LICENCES: frozenset[str] = frozenset({"CC-BY-SA-4.0", "CC-BY-4.0", "etalab-2.0", "LO-2.0", "CC0-1.0", "CC0"})
EARTH_RADIUS_M: float = 6371008.8


def stop_requested() -> bool:
    """Tell whether the kill switch is on.

    Args:
        None.

    Returns:
        True when tools/photos/STOP exists or PANORAMAX_OFF is 1.
    """
    return STOP_PATH.exists() or os.environ.get("PANORAMAX_OFF", "") == "1"


def load_json(path: pathlib.Path, fallback: JsonValue) -> JsonValue:
    """Read a JSON file, or give a fallback when it is missing or broken.

    Args:
        path: The file.
        fallback: The value given when the file cannot be read.

    Returns:
        The decoded value, or the fallback.
    """
    try:
        value: JsonValue = json.loads(path.read_text("utf-8"))
        return value
    except (OSError, ValueError):
        return fallback


def write_json(path: pathlib.Path, value: JsonValue, compact: bool = False) -> None:
    """Write a JSON file atomically (through a temporary file in the same folder).

    Args:
        path: The file.
        value: The value to write.
        compact: True for no spaces (the app's data file), False for an indented file.

    Returns:
        None.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary: pathlib.Path = path.with_suffix(path.suffix + ".tmp")
    text: str = json.dumps(value, ensure_ascii=False, separators=(",", ":")) if compact else json.dumps(value, ensure_ascii=False, indent=1)
    temporary.write_text(text + "\n", "utf-8")
    temporary.replace(path)


class Pacer:
    """Keep requests at most MAX_REQUESTS_PER_SECOND apart."""

    def __init__(self, per_second: float) -> None:
        """Make a pacer.

        Args:
            per_second: The highest request rate.

        Returns:
            None.
        """
        self.gap: float = 1.0 / per_second
        self.last: float = 0.0

    def wait(self) -> None:
        """Sleep until the next request may leave.

        Args:
            None.

        Returns:
            None.
        """
        now: float = time.monotonic()
        delay: float = self.last + self.gap - now
        if delay > 0:
            time.sleep(delay)
        self.last = time.monotonic()


def http_json(url: str, pacer: Pacer) -> tuple[int, JsonValue]:
    """GET a JSON document politely: paced, with retries and back-off, Retry-After respected.

    Args:
        url: The URL.
        pacer: The shared pacer.

    Returns:
        (HTTP status, decoded body or None). 404 and 410 come back at once; other failures are retried
        MAX_ATTEMPTS times and then come back as (0, None).
    """
    attempt: int = 0
    while attempt < MAX_ATTEMPTS:
        attempt += 1
        if stop_requested():
            raise KeyboardInterrupt("kill switch")
        pacer.wait()
        request: urllib.request.Request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/geo+json, application/json"})
        try:
            with urllib.request.urlopen(request, timeout=TIMEOUT_S) as answer:
                body: JsonValue = json.loads(answer.read().decode("utf-8"))
                return (int(answer.status), body)
        except urllib.error.HTTPError as error:
            if error.code in (404, 410):
                return (error.code, None)
            wait_s: float = min(300.0, 2.0 ** attempt)
            retry_after: str = str(error.headers.get("Retry-After", "") if error.headers else "")
            if retry_after.isdigit():
                wait_s = max(wait_s, float(retry_after))
            print(f"  HTTP {error.code} for {url}, waiting {wait_s:.0f} s", file=sys.stderr)
            time.sleep(wait_s)
        except (urllib.error.URLError, TimeoutError, ValueError, OSError) as error:
            wait_s_net: float = min(300.0, 2.0 ** attempt)
            print(f"  {type(error).__name__} for {url}, waiting {wait_s_net:.0f} s", file=sys.stderr)
            time.sleep(wait_s_net)
    return (0, None)


def dump_etag() -> str:
    """Ask the dump's ETag with one HEAD request, to know whether saved tiles are still current.

    Args:
        None.

    Returns:
        The ETag (or Last-Modified) text, or "" when the server did not answer.
    """
    request: urllib.request.Request = urllib.request.Request(DUMP_URL, method="HEAD", headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_S) as answer:
            return str(answer.headers.get("ETag") or answer.headers.get("Last-Modified") or "")
    except (urllib.error.URLError, TimeoutError, OSError):
        return ""


def tiles_of(meta: JsonObject) -> list[tuple[float, float, float, float]]:
    """Read the query tiles of data/osm-venues.json, padded by about 40 m.

    Args:
        meta: The meta block of data/osm-venues.json (tiles as "south,west,north,east").

    Returns:
        The tiles as (west, south, east, north).
    """
    pad: float = 0.0005
    tiles: list[tuple[float, float, float, float]] = []
    south: float
    west: float
    north: float
    east: float
    text: JsonValue
    for text in meta.get("tiles", []):  # type: ignore[union-attr]
        south, west, north, east = (float(part) for part in str(text).split(","))
        tiles.append((west - pad, south - pad, east + pad, north + pad))
    return tiles


def extract(meta: JsonObject) -> str:
    """Save the pictures of every tile from the GeoParquet dump, skipping tiles saved for the same dump.

    Args:
        meta: The meta block of data/osm-venues.json.

    Returns:
        The dump's ETag the tiles were read from.
    """
    import duckdb  # only this step needs it

    state: JsonObject = load_json(STATE_PATH, {})  # type: ignore[assignment]
    etag: str = dump_etag() or str(state.get("etag", ""))
    if state.get("etag") != etag:
        state = {"etag": etag, "tiles": {}}
    done: dict[str, JsonValue] = state.setdefault("tiles", {})  # type: ignore[assignment]
    TILES_DIR.mkdir(parents=True, exist_ok=True)
    connection: duckdb.DuckDBPyConnection = duckdb.connect(config={"custom_user_agent": USER_AGENT})
    connection.execute("INSTALL httpfs; LOAD httpfs; SET threads=1; SET enable_progress_bar=false;")
    connection.execute("SET http_retries=4; SET http_retry_wait_ms=2000;")
    tiles: list[tuple[float, float, float, float]] = tiles_of(meta)
    number: int
    west: float
    south: float
    east: float
    north: float
    for number, (west, south, east, north) in enumerate(tiles):
        name: str = f"tile-{number}.parquet"
        target: pathlib.Path = TILES_DIR / name
        if done.get(name) and target.exists():
            continue
        if stop_requested():
            raise KeyboardInterrupt("kill switch")
        print(f"extract tile {number + 1}/{len(tiles)} ...", file=sys.stderr)
        sql: str = f"""
            COPY (
              SELECT id, collection, bbox.xmin AS lon, bbox.ymin AS lat, datetime, license,
                "view:azimuth" AS azimuth, "pers:interior_orientation".field_of_view AS fov,
                list_transform(list_filter(providers, lambda p: list_contains(p.roles, 'producer')), lambda p: p.name) AS producers,
                list_filter(assets, lambda a: list_contains(a.roles, 'thumbnail'))[1].href AS thumb,
                list_filter(assets, lambda a: list_contains(a.roles, 'visual'))[1].href AS sd,
                instance.name AS instance
              FROM read_parquet('{DUMP_URL}')
              WHERE bbox.xmin BETWEEN {west} AND {east} AND bbox.ymin BETWEEN {south} AND {north}
            ) TO '{target}.part' (FORMAT parquet)
        """
        connection.execute(sql)
        pathlib.Path(f"{target}.part").replace(target)
        done[name] = datetime.datetime.now(datetime.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        write_json(STATE_PATH, state)
    return etag


def distance_bearing(lat1: float, lon1: float, lat2: float, lon2: float) -> tuple[float, float]:
    """Give the distance and the initial bearing from point 1 to point 2.

    Args:
        lat1: Latitude of point 1 in degrees.
        lon1: Longitude of point 1 in degrees.
        lat2: Latitude of point 2 in degrees.
        lon2: Longitude of point 2 in degrees.

    Returns:
        (distance in metres, bearing in degrees clockwise from north, 0 to 360).
    """
    phi1: float = math.radians(lat1)
    phi2: float = math.radians(lat2)
    dphi: float = phi2 - phi1
    dlambda: float = math.radians(lon2 - lon1)
    a: float = math.sin(dphi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2) ** 2
    distance: float = 2 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(a)))
    y: float = math.sin(dlambda) * math.cos(phi2)
    x: float = math.cos(phi1) * math.sin(phi2) - math.sin(phi1) * math.cos(phi2) * math.cos(dlambda)
    bearing: float = (math.degrees(math.atan2(y, x)) + 360.0) % 360.0
    return (distance, bearing)


def angle_diff(a: float, b: float) -> float:
    """Give the smallest difference between two headings.

    Args:
        a: A heading in degrees.
        b: Another heading in degrees.

    Returns:
        The difference, 0 to 180 degrees.
    """
    d: float = abs((a - b) % 360.0)
    return 360.0 - d if d > 180.0 else d


def rank_candidates(venue: JsonObject, rows: list[tuple[JsonValue, ...]]) -> list[Picture]:
    """Keep the pictures that look at a venue and sort them best first.

    Flat pictures whose camera points at the venue come first (newest capture day first, then the nearest);
    360-degree pictures only when no flat picture faces the venue, with the yaw that turns their view to it.

    Args:
        venue: One venue of data/osm-venues.json (lat, lon).
        rows: The dump rows near the venue: (id, collection, lon, lat, datetime, license, azimuth, fov, producers,
            thumb, sd, instance).

    Returns:
        At most CANDIDATES_KEPT pictures, best first (possibly none).
    """
    flat: list[Picture] = []
    panoramas: list[Picture] = []
    vlat: float = float(venue["lat"])  # type: ignore[arg-type]
    vlon: float = float(venue["lon"])  # type: ignore[arg-type]
    pid: JsonValue
    collection: JsonValue
    lon: JsonValue
    lat: JsonValue
    taken: JsonValue
    licence: JsonValue
    azimuth: JsonValue
    fov: JsonValue
    producers: JsonValue
    thumb: JsonValue
    sd: JsonValue
    instance: JsonValue
    distance: float
    bearing: float
    row: tuple[JsonValue, ...]
    for row in rows:
        pid, collection, lon, lat, taken, licence, azimuth, fov, producers, thumb, sd, instance = row
        if licence not in OPEN_LICENCES or azimuth is None or not thumb or not sd:
            continue
        distance, bearing = distance_bearing(float(lat), float(lon), vlat, vlon)  # type: ignore[arg-type]
        if distance < MIN_DISTANCE_M or distance > MAX_DISTANCE_M:
            continue
        diff: float = angle_diff(float(azimuth), bearing)  # type: ignore[arg-type]
        day: str = str(taken)[:10]
        picture: Picture = {"id": str(pid), "collection": str(collection), "distance": round(distance, 1), "heading": int(azimuth),  # type: ignore[arg-type]
                            "bearing": round(bearing), "day": day, "fov": int(fov) if fov is not None else None}  # type: ignore[arg-type]
        if fov is not None and int(fov) >= PANORAMA_MIN_FOV:  # type: ignore[arg-type]
            picture["pano"] = True
            picture["yaw"] = round(((bearing - float(azimuth)) + 540.0) % 360.0 - 180.0)  # type: ignore[arg-type]
            panoramas.append(picture)
        elif diff <= MAX_HEADING_DIFF_DEG:
            picture["diff"] = round(diff)
            flat.append(picture)
    chosen: list[Picture] = flat if flat else panoramas
    chosen.sort(key=lambda item: (-int(str(item["day"]).replace("-", "") or 0), float(item["distance"])))  # type: ignore[arg-type]
    # one picture per capture sequence, so that the next candidates are real alternatives
    seen: set[str] = set()
    kept: list[Picture] = []
    item: Picture
    for item in chosen:
        if str(item["collection"]) in seen:
            continue
        seen.add(str(item["collection"]))
        kept.append(item)
        if len(kept) >= CANDIDATES_KEPT:
            break
    return kept


def match_all(venues: list[JsonObject]) -> dict[str, list[Picture]]:
    """Find the candidate pictures of every venue in the saved tiles.

    Args:
        venues: The venues to match.

    Returns:
        Venue id to its candidates, best first (venues without a candidate are left out).
    """
    import duckdb

    connection: duckdb.DuckDBPyConnection = duckdb.connect()
    connection.execute("SET enable_progress_bar=false;")
    connection.execute(f"CREATE TABLE pics AS SELECT DISTINCT ON (id) * FROM read_parquet('{TILES_DIR}/tile-*.parquet')")
    connection.execute("CREATE INDEX pics_lat ON pics (lat)")
    found: dict[str, list[Picture]] = {}
    dlat: float = MAX_DISTANCE_M / 111000.0 * 1.2
    venue: JsonObject
    for venue in venues:
        vlat: float = float(venue["lat"])  # type: ignore[arg-type]
        vlon: float = float(venue["lon"])  # type: ignore[arg-type]
        dlon: float = dlat / max(0.2, math.cos(math.radians(vlat)))
        rows: list[tuple[JsonValue, ...]] = connection.execute(
            "SELECT id, collection, lon, lat, datetime, license, azimuth, fov, producers, thumb, sd, instance FROM pics "
            "WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?", [vlat - dlat, vlat + dlat, vlon - dlon, vlon + dlon]).fetchall()
        candidates: list[Picture] = rank_candidates(venue, rows)
        if candidates:
            found[str(venue["id"])] = candidates
    return found


def asset_href(item: JsonObject, key: str) -> str:
    """Read the URL of one asset of a STAC item, exactly as the API gives it.

    Args:
        item: The STAC item.
        key: The asset key (thumb, sd).

    Returns:
        The URL, or "".
    """
    assets: JsonObject = item.get("assets") or {}  # type: ignore[assignment]
    asset: JsonObject = assets.get(key) or {}  # type: ignore[assignment]
    return str(asset.get("href") or "")


def producers_of(item: JsonObject) -> list[str]:
    """Read the names of the producers of a STAC item, as given, without repeats.

    Args:
        item: The STAC item.

    Returns:
        The names in the API's order.
    """
    names: list[str] = []
    provider: JsonValue
    for provider in item.get("providers") or []:  # type: ignore[union-attr]
        roles: list[JsonValue] = provider.get("roles") or []  # type: ignore[union-attr, assignment]
        name: str = str(provider.get("name") or "").strip()  # type: ignore[union-attr]
        if "producer" in roles and name and name not in names:
            names.append(name)
    return names


def record_of(candidate: Picture, item: JsonObject) -> JsonObject | None:
    """Build the entry of data/photos.json from a candidate and the API's item, when the API still serves it openly.

    Args:
        candidate: The candidate found in the dump.
        item: The STAC item from the API.

    Returns:
        The entry, or None when the picture is not ready, not public, or not under an open licence we know.
    """
    properties: JsonObject = item.get("properties") or {}  # type: ignore[assignment]
    licence: str = str(properties.get("license") or "")
    if licence not in OPEN_LICENCES:
        return None
    if str(properties.get("geovisio:status") or "ready") != "ready" or str(properties.get("geovisio:visibility") or "anyone") != "anyone":
        return None
    thumb: str = asset_href(item, "thumb")
    sd: str = asset_href(item, "sd")
    if not thumb or not sd:
        return None
    record: JsonObject = {
        "item": str(item.get("id") or candidate["id"]),
        "collection": str(item.get("collection") or candidate["collection"]),
        "thumb": thumb,
        "sd": sd,
        "licence": licence,
        "author": producers_of(item),  # type: ignore[dict-item]
        "date": str(properties.get("datetimetz") or properties.get("datetime") or candidate["day"])[:10],
        "heading": properties.get("view:azimuth", candidate["heading"]),
        "distance": candidate["distance"],
    }
    if candidate.get("pano"):
        record["pano"] = True
        record["yaw"] = candidate["yaw"]
    return record


def record_from_dump(candidate: Picture, row: tuple[JsonValue, ...]) -> JsonObject:
    """Build an entry from the dump alone (for --no-verify runs).

    Args:
        candidate: The candidate.
        row: Its dump row (thumb, sd, license, producers).

    Returns:
        The entry.
    """
    thumb: JsonValue
    sd: JsonValue
    licence: JsonValue
    producers: JsonValue
    thumb, sd, licence, producers = row
    record: JsonObject = {"item": candidate["id"], "collection": candidate["collection"], "thumb": str(thumb), "sd": str(sd),
                          "licence": str(licence), "author": [str(name) for name in (producers or [])],  # type: ignore[union-attr]
                          "date": candidate["day"], "heading": candidate["heading"], "distance": candidate["distance"]}
    if candidate.get("pano"):
        record["pano"] = True
        record["yaw"] = candidate["yaw"]
    return record


def fetch_item(candidate: Picture, pacer: Pacer) -> JsonObject | None:
    """Get one STAC item from the API, or from the cache of an earlier run.

    Args:
        candidate: The candidate (id, collection).
        pacer: The shared pacer.

    Returns:
        The item, or None when the API does not serve it (404, 410, or no answer after the retries).
    """
    cached: pathlib.Path = ITEMS_DIR / f"{candidate['id']}.json"
    saved: JsonValue = load_json(cached, None)
    if isinstance(saved, dict):
        return None if saved.get("gone") else saved
    url: str = f"{API_ROOT}/collections/{candidate['collection']}/items/{candidate['id']}"
    status: int
    body: JsonValue
    status, body = http_json(url, pacer)
    if status in (404, 410):
        write_json(cached, {"gone": status})
        return None
    if not isinstance(body, dict):
        return None
    properties: JsonObject = body.get("properties") or {}  # type: ignore[assignment]
    properties.pop("exif", None)
    properties.pop("annotations", None)
    properties.pop("tiles:tile_matrix_sets", None)
    write_json(cached, body)
    return body


def main() -> None:
    """Extract, match, verify and write data/photos.json.

    Args:
        None (reads command-line options).

    Returns:
        None.
    """
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--dep", action="append", help="only these departements (75, 92, 93, 94); may repeat")
    parser.add_argument("--no-verify", action="store_true", help="use the dump only, with no API request")
    parser.add_argument("--rate", type=float, default=MAX_REQUESTS_PER_SECOND, help="API requests per second (at most 2)")
    options: argparse.Namespace = parser.parse_args()
    rate: float = max(0.1, min(2.0, float(options.rate)))
    data: JsonObject = load_json(VENUES_PATH, {})  # type: ignore[assignment]
    venues: list[JsonObject] = data.get("venues") or []  # type: ignore[assignment]
    meta: JsonObject = data.get("meta") or {}  # type: ignore[assignment]
    wanted: set[str] | None = set(options.dep) if options.dep else None
    todo: list[JsonObject] = [venue for venue in venues if wanted is None or str(venue.get("dep")) in wanted]
    previous: JsonObject = load_json(OUT_PATH, {})  # type: ignore[assignment]
    entries: dict[str, JsonValue] = dict(previous.get("venues") or {})  # type: ignore[arg-type]
    live_ids: set[str] = {str(venue["id"]) for venue in venues}
    key: str
    for key in list(entries):
        if key not in live_ids:
            del entries[key]

    etag: str = extract(meta)
    print("matching ...", file=sys.stderr)
    found: dict[str, list[Picture]] = match_all(todo)
    print(f"  {len(found)} of {len(todo)} venues have a candidate", file=sys.stderr)
    pacer: Pacer = Pacer(rate)
    dump_rows: dict[str, tuple[JsonValue, ...]] = {}
    if options.no_verify:
        import duckdb

        ids: list[str] = [str(candidate["id"]) for candidates in found.values() for candidate in candidates[:1]]
        connection: duckdb.DuckDBPyConnection = duckdb.connect()
        row: tuple[JsonValue, ...]
        for row in connection.execute(f"SELECT id, thumb, sd, license, producers FROM read_parquet('{TILES_DIR}/tile-*.parquet') WHERE list_contains(?, id)", [ids]).fetchall():
            dump_rows[str(row[0])] = tuple(row[1:])
    done: int = 0
    interrupted: bool = False
    venue: JsonObject
    candidate: Picture
    try:
        for venue in todo:
            key = str(venue["id"])
            candidates: list[Picture] = found.get(key, [])
            record: JsonObject | None = None
            for candidate in candidates:
                if options.no_verify:
                    row: tuple[JsonValue, ...] | None = dump_rows.get(str(candidate["id"]))
                    record = record_from_dump(candidate, row) if row else None
                    break
                item: JsonObject | None = fetch_item(candidate, pacer)
                record = record_of(candidate, item) if item else None
                if record:
                    break
            if record:
                entries[key] = record
            else:
                entries.pop(key, None)
            done += 1
            if done % 50 == 0:
                print(f"  {done}/{len(todo)} venues, {sum(1 for k in entries if k in live_ids)} with a picture", file=sys.stderr)
                write_out(entries, etag, venues)
    except KeyboardInterrupt:
        interrupted = True
        print("stopped (kill switch or Ctrl-C); run again to resume", file=sys.stderr)
    write_out(entries, etag, venues)
    report(entries, venues)
    if interrupted:
        sys.exit(1)


def write_out(entries: dict[str, JsonValue], etag: str, venues: list[JsonObject]) -> None:
    """Write data/photos.json in the venue order of data/osm-venues.json.

    Args:
        entries: Venue id to its picture entry.
        etag: The ETag of the dump the pictures were found in.
        venues: All venues (for the order).

    Returns:
        None.
    """
    ordered: dict[str, JsonValue] = {str(venue["id"]): entries[str(venue["id"])] for venue in venues if str(venue["id"]) in entries}
    out: JsonObject = {
        "meta": {
            "source": "Panoramax (https://panoramax.fr), federated catalog https://api.panoramax.xyz/api: weekly GeoParquet dump, each chosen item checked on the STAC API",
            "dump": DUMP_URL,
            "dumpEtag": etag,
            "generated": datetime.datetime.now(datetime.UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "rules": {"maxDistanceM": MAX_DISTANCE_M, "minDistanceM": MIN_DISTANCE_M, "maxHeadingDiffDeg": MAX_HEADING_DIFF_DEG,
                      "order": "flat pictures facing the venue, newest day first then nearest; 360-degree pictures only when no flat picture faces it",
                      "licences": sorted(OPEN_LICENCES)},
            "note": "Metadata only. The pictures stay on Panoramax's storage and keep their own licence (field licence, as the API writes it) and producers (field author); credit them wherever one is shown. heading = camera azimuth; pano + yaw = a 360-degree picture and the yaw, relative to its heading, that looks at the venue.",
        },
        "venues": ordered,
    }
    write_json(OUT_PATH, out, compact=True)


def report(entries: dict[str, JsonValue], venues: list[JsonObject]) -> None:
    """Print the coverage by departement and the licences seen.

    Args:
        entries: Venue id to its picture entry.
        venues: All venues.

    Returns:
        None.
    """
    by_dep: dict[str, list[int]] = {}
    licences: dict[str, int] = {}
    panoramas: int = 0
    venue: JsonObject
    for venue in venues:
        dep: str = str(venue.get("dep"))
        counts: list[int] = by_dep.setdefault(dep, [0, 0])
        counts[1] += 1
        entry: JsonValue = entries.get(str(venue["id"]))
        if isinstance(entry, dict):
            counts[0] += 1
            licences[str(entry.get("licence"))] = licences.get(str(entry.get("licence")), 0) + 1
            panoramas += 1 if entry.get("pano") else 0
    for dep in sorted(by_dep):
        print(f"dep {dep}: {by_dep[dep][0]}/{by_dep[dep][1]}", file=sys.stderr)
    print(f"licences: {licences}; 360-degree: {panoramas}", file=sys.stderr)


if __name__ == "__main__":
    main()
