#!/usr/bin/env python3
"""Step 1: cross-check the OSM venues against Overture Maps places.

Reads Overture's public places release anonymously from S3 with DuckDB,
keeps places in a Greater Paris box (Paris and the 92, 93 and 94
departements) whose Overture taxonomy says vegan or vegetarian, drops
permanently closed ones and those under 0.6 confidence, then matches each
to the OSM venues by normalised name and distance:

- strong: same normalised name and at most 60 m apart;
- fuzzy: a close name (score >= 0.8, see common.name_score) and at most 120 m,
  or at most 25 m when one name merely contains the other.

New places whose postcode is outside Paris, 92, 93 and 94 (the box is a
rectangle) are dropped.

Writes <work>/out/overture.json with "matched" (OSM id -> Overture facts)
and "new" (Overture places not found in the OSM file). The raw extract is
cached in <work>/dl/overture-raw.json; pass --refresh to query S3 again.

Needs duckdb (pip install duckdb, in a virtual environment). Run with the
AWS variables unset so the request stays anonymous:

    env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY <venv>/bin/python -I tools/freshness/overture.py
"""

import argparse
import collections
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import common  # noqa: E402

type JsonObject = common.JsonObject

RELEASE: str = "2026-11-18.0"
SOURCE: str = f"s3://overturemaps-us-west-2/release/{RELEASE}/theme=places/type=place/*"
BOX: tuple[float, float, float, float] = (2.14, 48.70, 2.62, 49.01)
MIN_CONFIDENCE: float = 0.6
RAW_PATH: pathlib.Path = common.DOWNLOADS / "overture-raw.json"
STEP_PATH: pathlib.Path = common.STEPS / "overture.json"
STRONG_M: float = 60.0
FUZZY_M: float = 120.0
FUZZY_SCORE: float = 0.8
# A name that only contains the other ("Montorgueil" in "Breathe Montorgueil") can be a street
# or district word shared by neighbours, so such matches must be much closer.
CONTAIN_M: float = 25.0
AREAS: tuple[str, ...] = ("75", "92", "93", "94")


def extract() -> list[JsonObject]:
    """Query the Overture release for vegan and vegetarian places in the box.

    Args:
        None.

    Returns:
        One dict per Overture place, with JSON-safe values.
    """
    import duckdb

    con: duckdb.DuckDBPyConnection = duckdb.connect()
    con.execute(
        "INSTALL httpfs; LOAD httpfs; INSTALL spatial; LOAD spatial; "
        "CREATE SECRET ovt (TYPE s3, PROVIDER config, KEY_ID '', SECRET '', REGION 'us-west-2');"
    )
    veg: str = (
        "(p.taxonomy.primary ILIKE '%vegan%' OR p.taxonomy.primary ILIKE '%vegetarian%' OR "
        "len(list_filter(coalesce(p.taxonomy.alternates, []), lambda x: x ILIKE '%vegan%' OR x ILIKE '%vegetarian%')) > 0)"
    )
    query: str = f"""
    SELECT p.id, p.names.primary AS name, ST_X(p.geometry) AS lon, ST_Y(p.geometry) AS lat, p.confidence,
           p.websites, p.addresses, p.operating_status, p.taxonomy.primary AS tax, p.taxonomy.alternates AS alt,
           list_transform(p.sources, lambda s: struct_pack(dataset := s.dataset, license := s.license,
                                                           update_time := s.update_time)) AS sources
    FROM read_parquet('{SOURCE}', hive_partitioning=1) AS p
    WHERE p.bbox.xmin BETWEEN {BOX[0]} AND {BOX[2]} AND p.bbox.ymin BETWEEN {BOX[1]} AND {BOX[3]} AND {veg}
    """
    cursor: duckdb.DuckDBPyConnection = con.execute(query)
    columns: list[str] = [d[0] for d in cursor.description]
    rows: list[JsonObject] = []
    for values in cursor.fetchall():
        row: JsonObject = {}
        for column, value in zip(columns, values):
            row[column] = jsonable(value)
        rows.append(row)
    return rows


def jsonable(value: object) -> common.JsonValue:
    """Turn a DuckDB value into something json.dumps accepts.

    Args:
        value: A value from a DuckDB row (scalars, lists, dicts, datetimes).

    Returns:
        The same value with datetimes and other objects turned into strings.
    """
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, list):
        return [jsonable(v) for v in value]
    if isinstance(value, dict):
        return {str(k): jsonable(v) for k, v in value.items()}
    return str(value)


def keep(row: JsonObject) -> bool:
    """Decide whether an Overture row is usable.

    Args:
        row: One extracted Overture place.

    Returns:
        True when it is named, not permanently closed and at least 0.6 confident.
    """
    if row.get("operating_status") == "permanently_closed":
        return False
    confidence: common.JsonValue = row.get("confidence")
    if not isinstance(confidence, (int, float)) or confidence < MIN_CONFIDENCE:
        return False
    return bool(row.get("name"))


def facts(row: JsonObject) -> JsonObject:
    """Pick the compact Overture facts stored per place.

    Args:
        row: One extracted Overture place.

    Returns:
        {id, conf, st, src, lic, upd}: Overture id, confidence (2 decimals),
        operating status, source dataset names, their licences, and the most
        recent source update date.
    """
    sources: list[JsonObject] = row.get("sources") or []
    datasets: list[str] = sorted({str(s.get("dataset")) for s in sources if s.get("dataset")})
    licences: list[str] = sorted({str(s.get("license")) for s in sources if s.get("license")})
    updates: list[str] = sorted(str(s.get("update_time"))[:10] for s in sources if s.get("update_time"))
    out: JsonObject = {
        "id": row["id"],
        "conf": round(float(row["confidence"]), 2),
        "st": row.get("operating_status") or "unknown",
        "src": datasets,
        "lic": licences,
    }
    if updates:
        out["upd"] = updates[-1]
    return out


def address_of(row: JsonObject) -> tuple[str | None, str | None, str | None]:
    """Read the first Overture address.

    Args:
        row: One extracted Overture place.

    Returns:
        (street line, postcode, locality), each possibly None.
    """
    addresses: list[JsonObject] = row.get("addresses") or []
    if not addresses:
        return (None, None, None)
    first: JsonObject = addresses[0]
    return (first.get("freeform"), first.get("postcode"), first.get("locality"))


def kind_hint(row: JsonObject) -> str:
    """Say whether Overture files a place as vegan or vegetarian.

    Args:
        row: One extracted Overture place.

    Returns:
        "vegan" when the taxonomy (primary or alternates) names vegan, else "vegetarian".
    """
    labels: list[str] = [str(row.get("tax") or "")] + [str(a) for a in (row.get("alt") or [])]
    return "vegan" if any("vegan" in label for label in labels) else "vegetarian"


def best_match(row: JsonObject, venues: list[JsonObject]) -> tuple[str, str, float, float] | None:
    """Find the OSM venue an Overture place most likely is.

    Args:
        row: One extracted Overture place.
        venues: The OSM venues.

    Returns:
        (OSM id, "strong" or "fuzzy", distance in metres, name score), or None.
    """
    best: tuple[int, float, float, str] | None = None
    lon: float = float(row["lon"])
    lat: float = float(row["lat"])
    for venue in venues:
        d: float = common.metres(lon, lat, float(venue["lon"]), float(venue["lat"]))
        if d > FUZZY_M:
            continue
        score: float = common.name_score(str(row["name"]), str(venue["name"]))
        rank: int = 2 if (score == 1.0 and d <= STRONG_M) else 1 if score >= FUZZY_SCORE else 0
        if score in (0.9, 0.85) and d > CONTAIN_M:
            rank = 0
        if rank == 0:
            continue
        candidate: tuple[int, float, float, str] = (rank, score, -d, str(venue["id"]))
        if best is None or candidate > best:
            best = candidate
    if best is None:
        return None
    return (best[3], "strong" if best[0] == 2 else "fuzzy", -best[2], best[1])


def main() -> None:
    """Extract (or reuse) the Overture rows, match them and write the step file.

    Args:
        None (reads --refresh from the command line).

    Returns:
        None.
    """
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--refresh", action="store_true", help="query S3 again instead of the cached extract")
    args: argparse.Namespace = parser.parse_args()
    if args.refresh or not RAW_PATH.exists():
        print(f"querying {SOURCE} ...", file=sys.stderr)
        rows: list[JsonObject] = extract()
        common.write_json(RAW_PATH, {"release": RELEASE, "source": SOURCE, "fetched": common.today(), "rows": rows})
        fetched: str = common.today()
    else:
        cached: JsonObject = common.read_json(RAW_PATH)
        rows = cached["rows"]
        fetched = str(cached.get("fetched", ""))
    venues: list[JsonObject] = common.osm_venues()
    dropped: collections.Counter[str] = collections.Counter()
    kept: list[JsonObject] = []
    for row in rows:
        if row.get("operating_status") == "permanently_closed":
            dropped["permanently_closed"] += 1
        elif not keep(row):
            dropped["low confidence or unnamed"] += 1
        else:
            kept.append(row)
    # Greedy one-to-one assignment: best candidates first.
    proposals: list[tuple[tuple[int, float, float], JsonObject, tuple[str, str, float, float]]] = []
    unmatched: list[JsonObject] = []
    for row in kept:
        found: tuple[str, str, float, float] | None = best_match(row, venues)
        if found is None:
            unmatched.append(row)
        else:
            proposals.append(((2 if found[1] == "strong" else 1, found[3], -found[2]), row, found))
    proposals.sort(key=lambda p: p[0], reverse=True)
    matched: dict[str, JsonObject] = {}
    duplicates: int = 0
    for _, row, found in proposals:
        if found[0] in matched:
            duplicates += 1
            continue
        entry: JsonObject = facts(row)
        entry["m"] = found[1]
        entry["d"] = round(found[2])
        matched[found[0]] = entry
    new: list[JsonObject] = []
    for row in sorted(unmatched, key=lambda r: str(r["name"]).lower()):
        street: str | None
        postcode: str | None
        locality: str | None
        street, postcode, locality = address_of(row)
        if postcode and not postcode.startswith(AREAS):
            dropped["outside Paris/92/93/94"] += 1
            continue
        place: JsonObject = {
            "id": f"ovt:{row['id']}",
            "name": row["name"],
            "lon": round(float(row["lon"]), 6),
            "lat": round(float(row["lat"]), 6),
            "kindHint": kind_hint(row),
            "overture": facts(row),
        }
        if street:
            place["addr"] = street
        if postcode:
            place["postcode"] = postcode
        if locality:
            place["city"] = locality
        sites: list[str] = [str(w) for w in (row.get("websites") or [])]
        if sites:
            place["website"] = sites[0]
        new.append(place)
    datasets: collections.Counter[str] = collections.Counter()
    for row in kept:
        for source in row.get("sources") or []:
            datasets[f"{source.get('dataset')} ({source.get('license')})"] += 1
    counts: JsonObject = {
        "extracted": len(rows), "kept": len(kept), "dropped": dict(dropped),
        "matched": len(matched), "matchedStrong": sum(1 for m in matched.values() if m["m"] == "strong"),
        "duplicateMatches": duplicates, "new": len(new), "sourceRows": dict(datasets),
    }
    common.write_json(STEP_PATH, {
        "release": RELEASE, "source": SOURCE, "fetched": fetched, "box": list(BOX),
        "counts": counts, "matched": matched, "new": new,
    })
    print(counts)
    print(f"wrote {STEP_PATH}")


if __name__ == "__main__":
    main()
