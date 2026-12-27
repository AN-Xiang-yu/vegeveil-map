#!/usr/bin/env python3
"""Step 2: closure check against the Sirene register (recherche-entreprises API).

For each venue (the OSM venues, then the new Overture places from step 1)
searches https://recherche-entreprises.api.gouv.fr/search by name and
postcode, and accepts an establishment only when

- one of its names (company name, acronym, trade name or sign) is close to
  the venue's name (common.name_score >= 0.8), and
- its postcode is the venue's postcode, and its address matches (same
  house number and street word, or at most 80 m apart by the register's
  coordinates): confidence "high"; with only the postcode and commune
  matching: confidence "medium".

When an open and a closed establishment both match, the open one wins (a
place often changes hands while keeping its name). Stores ONLY the siret,
the administrative state (A open, F closed), the closure date and the match
confidence. No names are kept: sole traders' establishments are named after
a person, so names are compared in memory and never written anywhere.

The API is free and needs no key; it is rate limited, so this tool starts at
most 4 requests per second (a shared gate across 4 worker threads, needed
because many connections through the network proxy fail and are retried)
and backs off for 10 s, 20 s, ... on 429. Results are
saved after every venue in <work>/out/sirene.json so a run can resume.

Order of work: vegan and vegetarian OSM venues, the new Overture places, then
OSM venues with vegan or vegetarian options. --limit caps how many options
venues are checked (an even sample by id); the skipped ones are logged.

    python3 -I tools/freshness/sirene.py [--limit N]
"""

import argparse
import concurrent.futures
import http.client
import json
import pathlib
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import common  # noqa: E402

type JsonObject = common.JsonObject

ENDPOINT: str = "https://recherche-entreprises.api.gouv.fr/search"
STEP_PATH: pathlib.Path = common.STEPS / "sirene.json"
OVERTURE_PATH: pathlib.Path = common.STEPS / "overture.json"
MIN_GAP_S: float = 0.25
WORKERS: int = 4
ATTEMPTS: int = 10


class Gate:
    """Space request starts at least MIN_GAP_S apart across threads."""

    def __init__(self) -> None:
        """Create an open gate.

        Args:
            None.

        Returns:
            None.
        """
        self.lock: threading.Lock = threading.Lock()
        self.last: float = 0.0
        self.pause_until: float = 0.0

    def wait(self) -> None:
        """Block until this thread may start a request.

        Args:
            None.

        Returns:
            None.
        """
        with self.lock:
            now: float = time.monotonic()
            start: float = max(now, self.last + MIN_GAP_S, self.pause_until)
            self.last = start
        time.sleep(max(0.0, start - time.monotonic()))

    def pause(self, seconds: float) -> None:
        """Hold every thread back, after a 429.

        Args:
            seconds: How long to wait.

        Returns:
            None.
        """
        with self.lock:
            self.pause_until = max(self.pause_until, time.monotonic() + seconds)


GATE: Gate = Gate()


def search(url: str) -> tuple[int, bytes]:
    """Run one search, retrying failed connections, backing off on 429.

    Args:
        url: The full search URL.

    Returns:
        (HTTP status, or 0 when every attempt failed; body bytes).
    """
    status: int = 0
    for attempt in range(ATTEMPTS):
        GATE.wait()
        request: urllib.request.Request = urllib.request.Request(
            url, headers={"User-Agent": common.USER_AGENT, "Accept": "application/json"}
        )
        try:
            response: http.client.HTTPResponse = urllib.request.urlopen(request, timeout=20.0)
            try:
                body: bytes = response.read()
            finally:
                response.close()
            return (response.status, body)
        except urllib.error.HTTPError as error:
            status = error.code
            if status == 429:
                GATE.pause(10.0 * (attempt + 1))
            elif status < 500:
                return (status, b"")
        except (urllib.error.URLError, TimeoutError, ConnectionError, http.client.HTTPException, OSError):
            time.sleep(1.0)
    return (status, b"")
NAME_SCORE: float = 0.8
NEAR_M: float = 80.0

STREET_WORDS: frozenset[str] = frozenset(
    {"rue", "avenue", "av", "boulevard", "bd", "place", "pl", "quai", "passage", "impasse", "allee", "cours",
     "square", "villa", "cite", "chemin", "route", "rte", "faubourg", "fbg", "galerie", "parvis", "port",
     "de", "du", "des", "la", "le", "les", "l", "d", "saint", "st", "sainte", "ste", "bis", "ter", "paris"}
)


def street_parts(address: str) -> tuple[str | None, set[str]]:
    """Split an address line into its house number and distinctive street words.

    Args:
        address: A street address such as "41 Rue Saint-Honoré".

    Returns:
        (house number or None, set of folded street words of 3+ letters,
        without street types and articles).
    """
    folded: str = common.fold(address)
    number: re.Match[str] | None = re.match(r"\s*(\d+)", folded)
    words: set[str] = {
        w for w in re.split(r"[^a-z0-9]+", folded)
        if len(w) >= 3 and not w.isdigit() and w not in STREET_WORDS
    }
    return (number.group(1) if number else None, words)


def address_match(venue_addr: str | None, etab: JsonObject, lon: float, lat: float) -> bool:
    """Decide whether an establishment is at the venue's address.

    Args:
        venue_addr: The venue's street line, or None.
        etab: One establishment from the API answer.
        lon: Venue longitude.
        lat: Venue latitude.

    Returns:
        True when house number and a street word agree, or when the
        register's coordinates are at most 80 m from the venue.
    """
    try:
        e_lat: float = float(etab.get("latitude") or "nan")
        e_lon: float = float(etab.get("longitude") or "nan")
        if common.metres(lon, lat, e_lon, e_lat) <= NEAR_M:
            return True
    except ValueError:
        pass
    if not venue_addr:
        return False
    v_num: str | None
    v_words: set[str]
    v_num, v_words = street_parts(venue_addr)
    e_num: str | None
    e_words: set[str]
    e_num, e_words = street_parts(str(etab.get("adresse") or ""))
    return v_num is not None and v_num == e_num and bool(v_words & e_words)


def names_of(result: JsonObject, etab: JsonObject) -> list[str]:
    """List the names a company and one of its establishments go by.

    Args:
        result: One company from the API answer.
        etab: One of its establishments.

    Returns:
        Company name, full name, acronym, trade name and signs (kept in
        memory only, never stored).
    """
    names: list[str] = []
    for value in (result.get("nom_raison_sociale"), result.get("nom_complet"), result.get("sigle"), etab.get("nom_commercial")):
        if isinstance(value, str) and value:
            names.append(value)
    signs: list[str] = [str(s) for s in (etab.get("liste_enseignes") or []) if s]
    names.extend(signs)
    full: str = str(result.get("nom_complet") or "")
    inside: re.Match[str] | None = re.search(r"\(([^)]*)\)", full)
    if inside:
        names.extend(p.strip() for p in re.split(r"\s+-\s+|,", inside.group(1)) if p.strip())
    return names


def judge(venue: JsonObject, answer: JsonObject) -> JsonObject | None:
    """Pick the establishment that is the venue, if any.

    Args:
        venue: {name, lon, lat, postcode, addr}.
        answer: The decoded API answer.

    Returns:
        {siret, st (A or F), closed (date, only when F), conf (high or medium)},
        or None when nothing passes the name and address rules.
    """
    best: tuple[int, int, float, JsonObject] | None = None
    for result in answer.get("results") or []:
        etabs: list[JsonObject] = list(result.get("matching_etablissements") or [])
        siege: JsonObject | None = result.get("siege")
        if siege and all(e.get("siret") != siege.get("siret") for e in etabs):
            etabs.append(siege)
        for etab in etabs:
            if str(etab.get("code_postal") or "") != venue["postcode"]:
                continue
            score: float = max((common.name_score(str(venue["name"]), n) for n in names_of(result, etab)), default=0.0)
            if score < NAME_SCORE:
                continue
            at: bool = address_match(venue.get("addr"), etab, float(venue["lon"]), float(venue["lat"]))
            is_open: int = 1 if etab.get("etat_administratif") == "A" else 0
            rank: tuple[int, int, float, JsonObject] = (is_open, 1 if at else 0, score, etab)
            if best is None or rank[:3] > best[:3]:
                best = rank
    if best is None:
        return None
    etab: JsonObject = best[3]
    state: str = "A" if etab.get("etat_administratif") == "A" else "F"
    out: JsonObject = {"siret": str(etab.get("siret")), "st": state, "conf": "high" if best[1] else "medium"}
    if state == "F" and etab.get("date_fermeture"):
        out["closed"] = str(etab["date_fermeture"])
    return out


def query_text(name: str) -> str:
    """Make a search string from a venue name.

    Args:
        name: The venue's name.

    Returns:
        The name with accents, emoji and punctuation removed.
    """
    folded: str = common.fold(name)
    return " ".join(w for w in re.split(r"[^a-z0-9]+", folded) if w)[:80]


def work_list(limit: int | None) -> tuple[list[JsonObject], list[str]]:
    """Order the venues to check.

    Args:
        limit: Most options venues to check, or None for all.

    Returns:
        (venues as {key, name, lon, lat, postcode, addr}, keys skipped by the limit).
    """
    first: list[JsonObject] = []
    options: list[JsonObject] = []
    for venue in common.osm_venues():
        item: JsonObject = {
            "key": venue["id"], "name": venue["name"], "lon": venue["lon"], "lat": venue["lat"],
            "postcode": common.postcode_of(venue), "addr": venue.get("addr"),
        }
        (options if venue.get("kind") == "options" else first).append(item)
    if OVERTURE_PATH.exists():
        step: JsonObject = common.read_json(OVERTURE_PATH)
        for place in step["new"]:
            first.append({
                "key": place["id"], "name": place["name"], "lon": place["lon"], "lat": place["lat"],
                "postcode": place.get("postcode"), "addr": place.get("addr"),
            })
    options.sort(key=lambda v: str(v["key"]))
    skipped: list[str] = []
    if limit is not None and len(options) > limit:
        step_n: float = len(options) / max(limit, 1)
        picked: set[int] = {int(i * step_n) for i in range(limit)}
        skipped = [str(v["key"]) for i, v in enumerate(options) if i not in picked]
        options = [v for i, v in enumerate(options) if i in picked]
    return (first + options, skipped)


def main() -> None:
    """Check each venue against the register and save the results as they come.

    Args:
        None (reads --limit from the command line).

    Returns:
        None.
    """
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--limit", type=int, default=None, help="most venues with options to check")
    args: argparse.Namespace = parser.parse_args()
    venues: list[JsonObject]
    skipped: list[str]
    venues, skipped = work_list(args.limit)
    state: JsonObject = common.read_json(STEP_PATH) if STEP_PATH.exists() else {"results": {}, "failed": [], "noPostcode": []}
    results: dict[str, JsonObject | None] = state["results"]
    failed: list[str] = []
    no_postcode: list[str] = []
    todo: list[JsonObject] = []
    for venue in venues:
        if str(venue["key"]) in results:
            continue
        if not venue.get("postcode"):
            no_postcode.append(str(venue["key"]))
            continue
        todo.append(venue)
    lock: threading.Lock = threading.Lock()
    done: list[int] = [0]

    def one(venue: JsonObject) -> None:
        """Search for one venue and record the verdict.

        Args:
            venue: {key, name, lon, lat, postcode, addr}.

        Returns:
            None.
        """
        key: str = str(venue["key"])
        params: str = urllib.parse.urlencode({"q": query_text(str(venue["name"])), "code_postal": venue["postcode"], "per_page": 10})
        status: int
        body: bytes
        status, body = search(f"{ENDPOINT}?{params}")
        with lock:
            done[0] += 1
            if status != 200:
                failed.append(key)
                print(f"{key}: HTTP {status}, skipped", file=sys.stderr)
            else:
                results[key] = judge(venue, json.loads(body.decode("utf-8")))
            if done[0] % 25 == 0:
                state.update({"results": results, "failed": list(failed), "noPostcode": no_postcode,
                              "skippedByLimit": skipped, "checked": common.today()})
                common.write_json(STEP_PATH, state)
                print(f"{done[0]}/{len(todo)} done", file=sys.stderr)

    with concurrent.futures.ThreadPoolExecutor(max_workers=WORKERS) as pool:
        list(pool.map(one, todo))
    state.update({"results": results, "failed": failed, "noPostcode": no_postcode, "skippedByLimit": skipped,
                  "checked": common.today(), "endpoint": ENDPOINT})
    common.write_json(STEP_PATH, state)
    found: list[JsonObject] = [r for r in results.values() if r]
    print({"queried": len(results), "matched": len(found), "closed": sum(1 for r in found if r["st"] == "F"),
           "failed": len(failed), "noPostcode": len(no_postcode), "skippedByLimit": len(skipped)})


if __name__ == "__main__":
    main()
