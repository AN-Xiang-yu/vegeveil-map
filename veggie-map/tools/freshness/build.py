#!/usr/bin/env python3
"""Merge the four step files into data/freshness.json.

Reads <work>/out/{overture,sirene,hygiene,websites}.json (each written by the
tool of the same name; a missing step is left out) and writes one compact
file keyed by OSM venue id, plus the new places Overture knows and OSM does
not. Short keys are documented in data/FRESHNESS.md.

    python3 -I tools/freshness/build.py
"""

import collections
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import common  # noqa: E402

type JsonObject = common.JsonObject


def step(name: str) -> JsonObject | None:
    """Load one step file if it exists.

    Args:
        name: overture, sirene, hygiene or websites.

    Returns:
        The decoded file, or None.
    """
    path: pathlib.Path = common.STEPS / f"{name}.json"
    if not path.exists():
        return None
    data: JsonObject = common.read_json(path)
    return data


def main() -> None:
    """Build data/freshness.json and print the counts.

    Args:
        None.

    Returns:
        None.
    """
    built: str = common.today()
    overture: JsonObject | None = step("overture")
    sirene: JsonObject | None = step("sirene")
    hygiene: JsonObject | None = step("hygiene")
    websites: JsonObject | None = step("websites")
    osm_by_id: dict[str, JsonObject] = {str(v["id"]): v for v in common.osm_venues()}
    osm_ids: set[str] = set(osm_by_id)
    venues: dict[str, JsonObject] = collections.defaultdict(dict)
    sources: list[JsonObject] = []
    counts: dict[str, JsonObject] = {}
    if overture:
        for key, entry in overture["matched"].items():
            venues[key]["ov"] = entry
        sources.append({
            "id": "overture", "name": f"Overture Maps Foundation, places theme, release {overture['release']}",
            "url": "https://docs.overturemaps.org/", "data": overture["source"], "date": overture["fetched"],
            "licence": "CDLA-Permissive-2.0 (https://cdla.dev/permissive-2-0/) for the release; rows whose sources "
            "include Foursquare are Apache-2.0; per-row source datasets are kept in ov.src and their licences in ov.lic",
            "credit": "© Overture Maps Foundation, overturemaps.org; includes data from the sources listed per place",
        })
        counts["overture"] = overture["counts"]
    new_places: list[JsonObject] = list(overture["new"]) if overture else []
    new_by_id: dict[str, JsonObject] = {str(p["id"]): p for p in new_places}
    closed: int = 0
    closed_later: int = 0
    if sirene:
        for key, found in sirene["results"].items():
            if not found:
                continue
            entry: JsonObject = dict(found)
            if entry["st"] == "F":
                closed += 1
                # The register closed this establishment, but OSM was edited later: the place may
                # have been taken over by a company with another name. Flag it, decide nothing.
                edited: str = str(osm_by_id.get(key, {}).get("edited") or "")
                if edited and edited > str(entry.get("closed", "9999")):
                    entry["edAfter"] = True
                    closed_later += 1
            target: JsonObject = venues[key] if key in osm_ids else new_by_id.get(key, {})
            target["se"] = entry
        sources.append({
            "id": "sirene", "name": "Base Sirene des entreprises et de leurs établissements (INSEE), via l'API Recherche d'entreprises",
            "url": "https://recherche-entreprises.api.gouv.fr/", "date": sirene.get("checked"),
            "licence": "Licence Ouverte / Open Licence 2.0 (Etalab), https://www.etalab.gouv.fr/licence-ouverte-open-licence/",
            "credit": "INSEE, base Sirene, via recherche-entreprises.api.gouv.fr (DINUM)",
        })
        found_all: list[JsonObject] = [r for r in sirene["results"].values() if r]
        counts["sirene"] = {
            "queried": len(sirene["results"]), "matched": len(found_all), "closed": closed, "closedButOsmEditedLater": closed_later,
            "high": sum(1 for r in found_all if r["conf"] == "high"),
            "failed": len(sirene.get("failed", [])), "noPostcode": len(sirene.get("noPostcode", [])),
            "skippedByLimit": len(sirene.get("skippedByLimit", [])),
        }
    if hygiene:
        for key, found in hygiene["results"].items():
            target = venues[key] if key in osm_ids else new_by_id.get(key, {})
            target["hy"] = found
        sources.append({
            "id": "alimconfiance", "name": "Alim'confiance, résultats des contrôles officiels sanitaires (DGAL, ministère de l'Agriculture)",
            "url": hygiene["dataset"], "date": hygiene["fetched"], "extraction": hygiene.get("extraction"),
            "licence": "Licence Ouverte / Open Licence (Etalab), as stated on the dataset page",
            "credit": "Ministère de l'Agriculture (DGAL), Alim'confiance",
        })
        counts["hygiene"] = hygiene["counts"]
    if websites:
        for key, entry in websites["results"].items():
            venues[key]["web"] = entry
        sources.append({
            "id": "websites", "name": "The venues' own websites (OSM website tag), keyword check only",
            "url": "", "date": websites["checked"], "userAgent": websites["userAgent"],
            "licence": "No content is copied; only facts (status, date, whether keywords appear) are stored",
        })
        counts["websites"] = websites["counts"]
    for key in venues:
        venues[key]["checked"] = built
    for place in new_places:
        place["checked"] = built
    meta: JsonObject = {
        "built": built,
        "about": "Freshness checks for data/osm-venues.json; see data/FRESHNESS.md for keys, method and limits",
        "sources": sources, "counts": counts,
    }
    ordered: dict[str, JsonObject] = {k: venues[k] for k in sorted(venues)}
    text: str = json.dumps({"meta": meta, "venues": ordered, "newPlaces": new_places}, ensure_ascii=False, separators=(",", ":"))
    text = text.replace('},"n', '},\n"n').replace('},"w', '},\n"w').replace('},"r', '},\n"r').replace(',{"id":"ovt:', ',\n{"id":"ovt:')
    common.OUT_PATH.write_text(text + "\n", "utf-8")
    print(json.dumps(counts, ensure_ascii=False, indent=1))
    print(f"wrote {common.OUT_PATH} ({common.OUT_PATH.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
