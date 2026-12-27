#!/usr/bin/env python3
"""Step 4: look for vegan and vegetarian words on the venues' own websites.

Only the OSM website tag is used (no aggregator, review or booking site is
ever fetched: hosts of HappyCow, Google, Yelp, TripAdvisor, TheFork and
similar are skipped). For each site, politely:

- robots.txt is read first and the page is skipped when it disallows us;
- at most one page per host (the URL in OSM; venues sharing that URL share
  the result, other URLs on an already-visited host are skipped);
- 10 s timeout, at most 2 MB read, a generic User-Agent, one request per
  second overall, at most --max sites (default 300).

Stores only facts: the URL, the HTTP status, the date fetched, whether any
keyword was found and which ones, and "thin" when the page has under 200
characters of visible text (often a page drawn by JavaScript, where no
keyword can be seen). No page text is kept. Writes <work>/out/websites.json.

Vegan and vegetarian venues come first, then venues with options, each in
id order.

    python3 -I tools/freshness/websites.py [--max 300]
"""

import argparse
import html.parser
import http.client
import pathlib
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import urllib.robotparser

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import common  # noqa: E402

type JsonObject = common.JsonObject

STEP_PATH: pathlib.Path = common.STEPS / "websites.json"
AGENT_TOKEN: str = "veggie-map-prototype"
TIMEOUT_S: float = 10.0
MAX_BYTES: int = 2_000_000
GAP_S: float = 1.0

# Canonical keyword -> pattern on accent-folded, lower-cased visible text.
KEYWORDS: dict[str, str] = {
    "vegan": r"\bvegan",
    "végétalien": r"\bvegetalien",
    "végétarien": r"\bvegetarien",
    "vegetarian": r"\bvegetarian",
    "plant-based": r"\bplant[\s-]?based\b",
    "végé": r"\bveges?\b",
    "sans viande": r"\bsans viande\b",
}

AGGREGATORS: tuple[str, ...] = (
    "happycow.", "google.", "goo.gl", "yelp.", "tripadvisor.", "thefork.", "lafourchette.", "ubereats.",
    "deliveroo.", "just-eat.", "facebook.com", "instagram.com", "linktr.ee", "zenchef.", "sevenrooms.",
)


class TextOnly(html.parser.HTMLParser):
    """Collect the visible text of an HTML page (no scripts, styles or templates)."""

    def __init__(self) -> None:
        """Start an empty collector.

        Args:
            None.

        Returns:
            None.
        """
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.hidden: int = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        """Note entering a tag whose content is not shown.

        Args:
            tag: Tag name.
            attrs: Its attributes (unused).

        Returns:
            None.
        """
        if tag in ("script", "style", "noscript", "template", "svg"):
            self.hidden += 1

    def handle_endtag(self, tag: str) -> None:
        """Note leaving a hidden tag.

        Args:
            tag: Tag name.

        Returns:
            None.
        """
        if tag in ("script", "style", "noscript", "template", "svg") and self.hidden:
            self.hidden -= 1

    def handle_data(self, data: str) -> None:
        """Keep text that is not inside a hidden tag.

        Args:
            data: A run of text.

        Returns:
            None.
        """
        if not self.hidden:
            self.parts.append(data)


def fetch(url: str) -> tuple[int, str, bytes, str]:
    """Fetch one page once (twice on a network error).

    Args:
        url: The address.

    Returns:
        (HTTP status or 0, final URL, at most 2 MB of body, content type).
    """
    for _attempt in range(2):
        request: urllib.request.Request = urllib.request.Request(
            url, headers={"User-Agent": common.USER_AGENT, "Accept": "text/html,*/*;q=0.5", "Accept-Language": "fr,en;q=0.8"}
        )
        try:
            response: http.client.HTTPResponse = urllib.request.urlopen(request, timeout=TIMEOUT_S)
            try:
                body: bytes = response.read(MAX_BYTES)
                return (response.status, response.geturl(), body, response.headers.get("Content-Type", ""))
            finally:
                response.close()
        except urllib.error.HTTPError as error:
            return (error.code, url, b"", "")
        except (urllib.error.URLError, TimeoutError, ConnectionError, http.client.HTTPException, OSError, ValueError) as error:
            print(f"  {url}: {error}", file=sys.stderr)
            time.sleep(2)
    return (0, url, b"", "")


def robots_allow(url: str) -> tuple[bool, int]:
    """Read the host's robots.txt and ask whether our agent may fetch the URL.

    Args:
        url: The page we want.

    Returns:
        (allowed, robots.txt HTTP status). 401/403 mean "disallow all"; a
        missing or unreachable robots.txt means "allow", as in robotparser.
    """
    parts: urllib.parse.SplitResult = urllib.parse.urlsplit(url)
    robots_url: str = f"{parts.scheme}://{parts.netloc}/robots.txt"
    status: int
    body: bytes
    status, _, body, _ = fetch(robots_url)
    parser: urllib.robotparser.RobotFileParser = urllib.robotparser.RobotFileParser(robots_url)
    if status in (401, 403):
        return (False, status)
    if status != 200:
        return (True, status)
    parser.parse(body.decode("utf-8", "replace").splitlines())
    return (parser.can_fetch(AGENT_TOKEN, url), status)


def keywords_in(body: bytes, content_type: str) -> tuple[list[str], int]:
    """Find the vegan and vegetarian words in a page's visible text.

    Args:
        body: The page bytes.
        content_type: The Content-Type header, for the charset.

    Returns:
        (canonical keywords found, in KEYWORDS order; length of the visible text).
    """
    charset: re.Match[str] | None = re.search(r"charset=([\w-]+)", content_type, re.I)
    try:
        text: str = body.decode(charset.group(1) if charset else "utf-8", "replace")
    except LookupError:
        text = body.decode("utf-8", "replace")
    collector: TextOnly = TextOnly()
    try:
        collector.feed(text)
        collector.close()
    except AssertionError:
        pass
    visible: str = " ".join(" ".join(collector.parts).split())
    folded: str = common.fold(visible)
    found: list[str] = [word for word, pattern in KEYWORDS.items() if re.search(pattern, folded)]
    return (found, len(visible))


def main() -> None:
    """Check the websites and write the step file.

    Args:
        None (reads --max from the command line).

    Returns:
        None.
    """
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--max", type=int, default=300, help="most sites (hosts) to fetch")
    args: argparse.Namespace = parser.parse_args()
    venues: list[JsonObject] = [v for v in common.osm_venues() if v.get("website")]
    venues.sort(key=lambda v: (v.get("kind") == "options", str(v["id"])))
    by_url: dict[str, JsonObject] = {}
    hosts: set[str] = set()
    results: dict[str, JsonObject] = {}
    skipped: dict[str, int] = {"aggregator": 0, "sameHost": 0, "overMax": 0, "badUrl": 0}
    sites: int = 0
    last: float = 0.0
    for venue in venues:
        key: str = str(venue["id"])
        url: str = str(venue["website"])
        parts: urllib.parse.SplitResult = urllib.parse.urlsplit(url)
        host: str = parts.netloc.lower()
        if parts.scheme not in ("http", "https") or not host:
            skipped["badUrl"] += 1
            continue
        if any(a in host for a in AGGREGATORS):
            skipped["aggregator"] += 1
            continue
        if url in by_url:
            results[key] = by_url[url]
            continue
        if host in hosts:
            skipped["sameHost"] += 1
            continue
        if sites >= args.max:
            skipped["overMax"] += 1
            continue
        hosts.add(host)
        sites += 1
        time.sleep(max(0.0, GAP_S - (time.monotonic() - last)))
        allowed: bool
        robots_status: int
        allowed, robots_status = robots_allow(url)
        last = time.monotonic()
        entry: JsonObject = {"url": url, "d": common.today()}
        if not allowed:
            entry["robots"] = "disallow"
        else:
            time.sleep(GAP_S)
            status: int
            body: bytes
            ctype: str
            status, _, body, ctype = fetch(url)
            last = time.monotonic()
            entry["http"] = status
            if status == 200 and ("html" in ctype.lower() or not ctype):
                found: list[str]
                size: int
                found, size = keywords_in(body, ctype)
                entry["kw"] = bool(found)
                if found:
                    entry["words"] = found
                if size < 200:
                    entry["thin"] = True
        by_url[url] = entry
        results[key] = entry
        if sites % 20 == 0:
            print(f"{sites} sites fetched", file=sys.stderr)
    fetched: list[JsonObject] = list(by_url.values())
    counts: JsonObject = {
        "venuesWithWebsite": len(venues), "sitesFetched": sites, "venuesCovered": len(results),
        "robotsDisallowed": sum(1 for e in fetched if e.get("robots")),
        "ok": sum(1 for e in fetched if e.get("http") == 200),
        "unreachable": sum(1 for e in fetched if e.get("http") == 0),
        "httpError": sum(1 for e in fetched if isinstance(e.get("http"), int) and e["http"] >= 400),
        "keywordFound": sum(1 for e in fetched if e.get("kw")),
        "thin": sum(1 for e in fetched if e.get("thin")), "skipped": skipped,
    }
    common.write_json(STEP_PATH, {"checked": common.today(), "userAgent": common.USER_AGENT, "counts": counts, "results": results})
    print(counts)


if __name__ == "__main__":
    main()
