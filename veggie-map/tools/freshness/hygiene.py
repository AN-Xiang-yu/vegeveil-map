#!/usr/bin/env python3
"""Step 3: last official hygiene inspection, from Alim'confiance (DGAL).

Downloads the Alim'confiance export (inspections published by the French
food-safety administration, kept online for one year) for departements 75,
92, 93 and 94, then gives each venue its most recent inspection:

- by siret first, using the sirets found in step 2 (sirene.py);
- otherwise by name and distance: a close name (common.name_score >= 0.8)
  within 60 m of the inspection's geocoded point (25 m when one name only
  contains the other), or the same normalised name within 120 m; the
  nearest of the best-named candidates wins.

Stores only the inspection date, the published synthesis level
(e.g. "Très satisfaisant") and how the match was made. Company names in the
export are never copied. Writes <work>/out/hygiene.json.

    python3 -I tools/freshness/hygiene.py [--refresh]
"""

import argparse
import collections
import json
import pathlib
import sys
import urllib.parse

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import common  # noqa: E402

type JsonObject = common.JsonObject

DATASET: str = "https://dgal.opendatasoft.com/explore/dataset/export_alimconfiance/"
EXPORT: str = "https://dgal.opendatasoft.com/api/explore/v2.1/catalog/datasets/export_alimconfiance/exports/json"
RAW_PATH: pathlib.Path = common.DOWNLOADS / "alimconfiance-idf.json"
STEP_PATH: pathlib.Path = common.STEPS / "hygiene.json"
SIRENE_PATH: pathlib.Path = common.STEPS / "sirene.json"
OVERTURE_PATH: pathlib.Path = common.STEPS / "overture.json"
NEAR_M: float = 60.0
SAME_NAME_M: float = 120.0
CONTAIN_M: float = 25.0
CELL: float = 0.002


def download() -> list[JsonObject]:
    """Fetch the export rows for Paris and the inner-ring departements.

    Args:
        None.

    Returns:
        The rows as decoded JSON objects.
    """
    where: str = 'dep_code in ("75","92","93","94")'
    url: str = f"{EXPORT}?{urllib.parse.urlencode({'where': where})}"
    status: int
    body: bytes
    status, body = common.http_get(url, timeout=180.0)
    if status != 200:
        raise SystemExit(f"Alim'confiance export answered HTTP {status}")
    rows: list[JsonObject] = json.loads(body.decode("utf-8"))
    return rows


def compact(row: JsonObject) -> JsonObject | None:
    """Keep only the fields this tool needs from an export row.

    Args:
        row: One inspection from the export.

    Returns:
        {siret, names, lon, lat, d, lvl}, or None without a date. The names
        are the establishment's labels, used in memory for matching.
    """
    date: str = str(row.get("date_inspection") or "")[:10]
    if not date:
        return None
    geo: JsonObject = row.get("geores") or {}
    names: list[str] = sorted({str(row[k]) for k in ("app_libelle_etablissement", "libelle_etablissement", "enseigne") if row.get(k)})
    out: JsonObject = {"siret": str(row.get("siret") or ""), "names": names, "d": date,
                       "lvl": str(row.get("synthese_eval_sanit") or "")}
    if isinstance(geo.get("lon"), (int, float)) and isinstance(geo.get("lat"), (int, float)):
        out["lon"] = float(geo["lon"])
        out["lat"] = float(geo["lat"])
    return out


def main() -> None:
    """Match each venue to its latest inspection and write the step file.

    Args:
        None (reads --refresh from the command line).

    Returns:
        None.
    """
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--refresh", action="store_true", help="download the export again")
    args: argparse.Namespace = parser.parse_args()
    if args.refresh or not RAW_PATH.exists():
        print("downloading Alim'confiance export ...", file=sys.stderr)
        raw: list[JsonObject] = download()
        kept: list[JsonObject] = [c for c in (compact(r) for r in raw) if c]
        extraction: str = max((str(r.get("date_extraction") or "")[:10] for r in raw), default="")
        common.write_json(RAW_PATH, {"fetched": common.today(), "extraction": extraction, "rows": kept})
    cached: JsonObject = common.read_json(RAW_PATH)
    rows: list[JsonObject] = cached["rows"]
    by_siret: dict[str, JsonObject] = {}
    grid: dict[tuple[int, int], list[JsonObject]] = collections.defaultdict(list)
    for row in rows:
        siret: str = str(row["siret"])
        if siret and (siret not in by_siret or row["d"] > by_siret[siret]["d"]):
            by_siret[siret] = row
        if "lon" in row:
            grid[(int(row["lon"] / CELL), int(row["lat"] / CELL))].append(row)
    sirets: dict[str, str] = {}
    if SIRENE_PATH.exists():
        sirene: JsonObject = common.read_json(SIRENE_PATH)
        for key, found in sirene["results"].items():
            if found:
                sirets[key] = str(found["siret"])
    venues: list[JsonObject] = [{"key": v["id"], "name": v["name"], "lon": v["lon"], "lat": v["lat"]} for v in common.osm_venues()]
    if OVERTURE_PATH.exists():
        for place in common.read_json(OVERTURE_PATH)["new"]:
            venues.append({"key": place["id"], "name": place["name"], "lon": place["lon"], "lat": place["lat"]})
    results: dict[str, JsonObject] = {}
    how: collections.Counter[str] = collections.Counter()
    for venue in venues:
        key: str = str(venue["key"])
        hit: JsonObject | None = by_siret.get(sirets.get(key, "-"))
        method: str = "siret"
        if hit is None:
            method = "name"
            lon: float = float(venue["lon"])
            lat: float = float(venue["lat"])
            cx: int = int(lon / CELL)
            cy: int = int(lat / CELL)
            best: tuple[float, float, JsonObject] | None = None
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    for row in grid.get((cx + dx, cy + dy), []):
                        d: float = common.metres(lon, lat, float(row["lon"]), float(row["lat"]))
                        score: float = max((common.name_score(str(venue["name"]), n) for n in row["names"]), default=0.0)
                        ok: bool = (score >= 0.8 and d <= NEAR_M) or (score == 1.0 and d <= SAME_NAME_M)
                        if score in (0.9, 0.85) and d > CONTAIN_M:
                            ok = False
                        if not ok:
                            continue
                        # Nearest of the best-named rows (chains have many), then the latest inspection.
                        if best is None or (score, -round(d), row["d"]) > (best[0], -round(best[1]), best[2]["d"]):
                            best = (score, d, row)
            hit = best[2] if best else None
        if hit is None:
            continue
        results[key] = {"d": hit["d"], "lvl": hit["lvl"], "by": method}
        how[method] += 1
    common.write_json(STEP_PATH, {
        "dataset": DATASET, "export": EXPORT, "fetched": cached["fetched"], "extraction": cached.get("extraction"),
        "rows": len(rows), "counts": {"venues": len(venues), "found": len(results), "by": dict(how)}, "results": results,
    })
    print({"rows": len(rows), "venues": len(venues), "found": len(results), "by": dict(how)})


if __name__ == "__main__":
    main()
