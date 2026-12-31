#!/usr/bin/env python3
"""Read facts from the venues' own websites: hours, phone, address, menu link, closure notices.

For every venue that has a website (the OSM `website` tag in data/osm-venues.json and the
Overture `website` of the new places in data/freshness.json), politely:

- social networks and aggregators (Facebook, Instagram, Linktree, TripAdvisor, TheFork,
  Uber Eats, Deliveroo, Google, HappyCow, Yelp, ...) are recorded with `kind` "social" or
  "aggregator" and never fetched;
- robots.txt is read first for every host (urllib.robotparser, agent token
  "VeggieMapPrototype"; 401/403 on robots.txt mean "disallow all"; a Crawl-delay above 2 s
  is honoured, up to 30 s);
- one request at a time per host and at least 2 s between two requests to the same host,
  at most 6 hosts at a time overall, 15 s timeout, at most 2 MB read per page, at most
  5 redirects (each hop is checked against its host's robots.txt);
- only the home page (the URL we have) plus at most 2 same-site pages whose link looks like
  hours, contact, info or menu ("horaires", "contact", "infos", "carte", "menu"); no other
  crawling;
- raw responses are cached under the cache folder (untrusted data, only ever parsed as text,
  never executed) so a rerun does not fetch again.

Only facts are kept: schema.org JSON-LD and microdata of a Restaurant / LocalBusiness
(name, street, postcode, telephone, opening hours, cuisine, menu URL, price range), og:title,
which vegan and vegetarian keywords appear, which explicit closure phrase appears, a menu
link, the HTTP status, the final URL, signs of a parked or for-sale domain, the
Last-Modified header and the check date. No page text is stored, and no e-mail address or
personal name is ever written (e-mail-like strings are removed from stored values; only
business fields are read from structured data).

Each fact is then compared with ours (hours, phone, postcode and street): `agree` is true,
false or "unknown". Writes data/site-facts.json.

Vegan and vegetarian venues and the new places come first, then venues with options.

    python3 -I tools/freshness/site_facts.py [--minutes 85] [--retry-errors] [--offline]
"""

import argparse
import base64
import concurrent.futures
import datetime
import gzip
import hashlib
import html
import html.parser
import http.client
import json
import os
import pathlib
import re
import socket
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import urllib.robotparser
import zlib

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import common  # noqa: E402
import site_notices  # noqa: E402
import websites  # noqa: E402

type JsonValue = common.JsonValue
type JsonObject = common.JsonObject
type Week = list[list[tuple[int, int]]]

OUT_PATH: pathlib.Path = common.ROOT / "data" / "site-facts.json"
CACHE_DIR: pathlib.Path = pathlib.Path(
    os.environ.get("SITEFACTS_CACHE", "/tmp/claude-0/s/950301982500/scratchpad/sitefacts-cache")
)
REVIEW_PATH: pathlib.Path = pathlib.Path(
    os.environ.get("SITEFACTS_REVIEW", "/tmp/claude-0/s/950301982500/scratchpad/sitefacts/review-new.json")
)
# Venues set aside by hand after the review of 2026-12-27 (data/FRESHNESS.md): the domain now redirects to an
# online-gambling page or points to an unrelated site. Their site is not fetched; parked domains found by an earlier
# run (`parked` in data/site-facts.json) are skipped the same way.
SET_ASIDE: frozenset[str] = frozenset({
    "n10814083788", "n10971402245", "n11165833429", "n1440251000", "ovt:7262a01d-9579-4ed7-8852-00938629ef17",
    "ovt:de86e3a3-cab2-44dc-be67-2a44908f1ac5",
})

USER_AGENT: str = "VeggieMapPrototype/0.1 (+contact on request)"
ROBOTS_TOKEN: str = "VeggieMapPrototype"
TIMEOUT_S: float = 15.0
MAX_BYTES: int = 2_000_000
MAX_REDIRECTS: int = 5
GAP_S: float = 5.0
MAX_CRAWL_DELAY_S: float = 30.0
WORKERS: int = 16
MAX_EXTRA_PAGES: int = 3

DAY_CODES: list[str] = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"]
SCHEMA_DAYS: dict[str, int] = {
    "monday": 0, "tuesday": 1, "wednesday": 2, "thursday": 3, "friday": 4, "saturday": 5, "sunday": 6,
    "mo": 0, "tu": 1, "we": 2, "th": 3, "fr": 4, "sa": 5, "su": 6,
}

# A host matches an entry with a dot when it is that domain or under it; an entry without a dot
# matches any host that has it as one of its labels (google.fr, google.com, maps.google.com ...).
SOCIAL: tuple[str, ...] = (
    "facebook", "fb.com", "fb.me", "instagram", "linktr.ee", "linkin.bio", "twitter.com", "x.com", "tiktok",
    "youtube", "youtu.be", "linkedin", "pinterest", "snapchat", "wa.me", "whatsapp", "beacons.ai", "taplink.cc",
)
AGGREGATOR: tuple[str, ...] = (
    "tripadvisor", "thefork", "lafourchette", "ubereats", "deliveroo", "google", "goo.gl", "g.page",
    "business.site", "happycow", "yelp", "just-eat", "justeat", "zenchef", "sevenrooms", "foursquare",
    "pagesjaunes", "petitfute", "lefooding", "guide.michelin.com", "doordash", "wolt", "glovoapp", "1table.fr",
)

# Explicit closure notices, matched on accent-folded, lower-cased visible text.
CLOSURE: dict[str, str] = {
    "fermé définitivement": r"\bfermee?s? definitivement\b",
    "définitivement fermé": r"\bdefinitivement fermee?s?\b",
    "fermeture définitive": r"\bfermeture definitive\b",
    "nous avons fermé": r"\bnous avons (?:definitivement )?ferme\b",
    "a fermé ses portes": r"\ba (?:definitivement )?ferme ses portes\b",
    "permanently closed": r"\bpermanently closed\b",
    "closed permanently": r"\bclosed permanently\b",
    "we have closed": r"\bwe have (?:permanently )?closed\b",
    "closed our doors": r"\bclosed (?:its|our) doors\b",
}

# Signs that a domain is parked, for sale or only a registrar's placeholder.
PARKED_TEXT: dict[str, str] = {
    "for sale": r"\b(?:this|the) domain(?: name)? (?:is|may be) for sale\b|\bbuy this domain\b|\bdomain(?: name)? for sale\b",
    "à vendre": r"\b(?:ce )?(?:nom de )?domaine (?:est )?(?:a vendre|en vente)\b",
    "placeholder": (
        r"votre (?:nom de )?domaine a bien ete (?:cree|enregistre)|\bthis domain (?:has been|was|is) (?:registered|parked)"
        r"|\bdomain is parked\b|\bparked (?:free|domain)\b|\bce domaine (?:a ete|est) (?:reserve|enregistre)\b"
    ),
    "expired": r"\b(?:this )?domain (?:name )?(?:has )?expired\b|\bdomaine (?:a )?expire\b",
}
PARKED_MARKERS: tuple[str, ...] = (
    "sedoparking", "parkingcrew", "bodis.com", "parklogic", "domainmarket", "hugedomains", "afternic",
    "dan.com/buy", "undeveloped.com",
)
PARKED_HOSTS: tuple[str, ...] = (
    "sedo.com", "dan.com", "hugedomains.com", "afternic.com", "undeveloped.com", "domainmarket.com",
    "parkingcrew.net", "bodis.com", "sedoparking.com", "above.com",
)

# Link words that point to the few pages worth one more request.
INFO_WORDS: tuple[str, ...] = ("horaire", "hours", "contact", "infos", "info", "acces", "nous-trouver", "find-us", "opening")
MENU_WORDS: tuple[str, ...] = ("carte", "menu")
NEWS_WORDS: tuple[str, ...] = ("actualite", "actus", "news", "infos-pratiques", "fermeture", "vacances", "conges")
SKIP_EXT: tuple[str, ...] = (
    ".pdf", ".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg", ".zip", ".doc", ".docx", ".mp4", ".mp3", ".xml", ".css", ".js",
)

BUSINESS_TYPE: re.Pattern[str] = re.compile(
    r"(?:Restaurant|FoodEstablishment|LocalBusiness|CafeOrCoffeeShop|Bakery|BarOrPub|FastFoodRestaurant|"
    r"IceCreamShop|Winery|Brewery|Store|GroceryStore|Organization|Place|Caterer)$",
    re.I,
)
EMAIL: re.Pattern[str] = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
TIME_SPAN: re.Pattern[str] = re.compile(r"^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$")
DAY_PART: re.Pattern[str] = re.compile(r"^(Mo|Tu|We|Th|Fr|Sa|Su|PH)(\s*-\s*(Mo|Tu|We|Th|Fr|Sa|Su))?$")
RULE_SPLIT: re.Pattern[str] = re.compile(
    r"(?:(?<=\d)|(?<=\boff)|(?<=\bclosed))\s*,(?=\s*(?:Mo|Tu|We|Th|Fr|Sa|Su|PH)\b(?:\s*-\s*\w\w)?"
    r"(?:\s*,\s*(?:Mo|Tu|We|Th|Fr|Sa|Su|PH)(?:\s*-\s*\w\w)?)*\s*:?\s+(?:\d|off\b|closed\b))"
)
RULE_SHAPE: re.Pattern[str] = re.compile(
    r"^(?:([A-Za-z]{2}(?:\s*-\s*[A-Za-z]{2})?(?:\s*,\s*[A-Za-z]{2}(?:\s*-\s*[A-Za-z]{2})?)*)\s*:?\s+)?(.+)$"
)
UNKNOWN: str = "unknown"


# ---------------------------------------------------------------------------
# Classifying URLs


def host_in(host: str, entries: tuple[str, ...]) -> bool:
    """Tell whether a host belongs to one of the listed sites.

    Args:
        host: A lower-case host name.
        entries: Domains ("linktr.ee": that domain or under it) or bare labels ("google": any host
            with that label before its last one).

    Returns:
        True when the host matches an entry.
    """
    labels: list[str] = host.split(".")
    entry: str
    for entry in entries:
        if "." in entry:
            if host == entry or host.endswith("." + entry):
                return True
        elif entry in labels[:-1]:
            return True
    return False


def classify(url: str) -> str:
    """Say what kind of address a venue's website is.

    Args:
        url: The website value.

    Returns:
        "site" for a page we may fetch, "social", "aggregator", or "invalid" (no http(s) scheme or host).
    """
    parts: urllib.parse.SplitResult = urllib.parse.urlsplit(url.strip())
    host: str = (parts.hostname or "").lower()
    if parts.scheme not in ("http", "https") or not host or " " in url.strip():
        return "invalid"
    if host_in(host, SOCIAL):
        return "social"
    if host_in(host, AGGREGATOR):
        return "aggregator"
    return "site"


def host_key(url: str) -> str:
    """Give the politeness key of a URL's host ("www." and the bare domain count as one host).

    Args:
        url: Any http(s) URL.

    Returns:
        The lower-case host name without a leading "www.".
    """
    host: str = (urllib.parse.urlsplit(url).hostname or "").lower()
    return host.removeprefix("www.")


# ---------------------------------------------------------------------------
# Fetching, robots.txt and the cache


class Page:
    """One fetched address, after redirects, as kept in the cache."""

    def __init__(
        self, url: str, status: int, final: str, ctype: str, last_modified: str, body: bytes, error: str, date: str
    ) -> None:
        """Hold a response.

        Args:
            url: The address asked for.
            status: The final HTTP status, 0 when no answer came.
            final: The address after redirects.
            ctype: The Content-Type header.
            last_modified: The Last-Modified header, or "".
            body: At most MAX_BYTES of the body.
            error: "" or the kind of failure: timeout, dns, tls, reset, refused, proxy, redirects,
                robots-redirect, other.
            date: The UTC date of the fetch, YYYY-MM-DD.

        Returns:
            None.
        """
        self.url: str = url
        self.status: int = status
        self.final: str = final
        self.ctype: str = ctype
        self.last_modified: str = last_modified
        self.body: bytes = body
        self.error: str = error
        self.date: str = date

    def is_html(self) -> bool:
        """Tell whether the page is an HTML document we can read.

        Args:
            None.

        Returns:
            True for status 200 with an HTML (or missing) content type.
        """
        kind: str = self.ctype.lower()
        return self.status == 200 and ("html" in kind or not kind)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect handler that never follows: redirects are followed by hand, hop by hop."""

    def redirect_request(
        self, req: urllib.request.Request, fp: object, code: int, msg: str, headers: object, newurl: str
    ) -> None:
        """Refuse to build the next request, so urllib raises HTTPError with the 3xx status.

        Args:
            req: The request that was redirected.
            fp: The response body (unused).
            code: The 3xx status.
            msg: The reason phrase.
            headers: The response headers.
            newurl: Where the server points.

        Returns:
            None.
        """
        return None


def error_kind(error: BaseException) -> str:
    """Name the kind of a network failure.

    Args:
        error: The exception raised by urlopen or read.

    Returns:
        One of timeout, dns, tls, reset, refused, proxy, other.
    """
    reason: object = error.reason if isinstance(error, urllib.error.URLError) else error
    text: str = str(reason).lower()
    if isinstance(reason, (TimeoutError, socket.timeout)) or "timed out" in text:
        return "timeout"
    if isinstance(reason, socket.gaierror) or "name or service not known" in text or "nodename" in text:
        return "dns"
    if isinstance(reason, ssl.SSLError) or "certificate" in text or "ssl" in text:
        return "tls"
    if "tunnel connection failed" in text or "proxy" in text:
        return "proxy"
    if isinstance(reason, ConnectionResetError) or "reset" in text or "remote end closed" in text:
        return "reset"
    if isinstance(reason, ConnectionRefusedError) or "refused" in text:
        return "refused"
    return "other"


class Fetcher:
    """Polite, cached HTTP GETs: one request at a time per host, a gap between them, robots.txt first."""

    def __init__(self, cache_dir: pathlib.Path, offline: bool = False, retry_errors: bool = False, gap: float = GAP_S) -> None:
        """Set up the cache and the per-host clocks.

        Args:
            cache_dir: Where raw responses are kept (created if needed).
            offline: Never touch the network; a missing cache entry reads as an error "offline".
            retry_errors: Fetch again addresses whose cached answer was a network error or a 5xx.
            gap: The least time between two requests to the same host, seconds.

        Returns:
            None.
        """
        self.cache_dir: pathlib.Path = cache_dir
        self.offline: bool = offline
        self.retry_errors: bool = retry_errors
        self.gap: float = gap
        self.lock: threading.Lock = threading.Lock()
        self.host_locks: dict[str, threading.Lock] = {}
        self.host_last: dict[str, float] = {}
        self.host_delay: dict[str, float] = {}
        self.robots_cache: dict[str, tuple[str, urllib.robotparser.RobotFileParser | None]] = {}
        self.requests: int = 0
        self.opener: urllib.request.OpenerDirector = urllib.request.build_opener(NoRedirect())
        cache_dir.mkdir(parents=True, exist_ok=True)

    # -- cache --

    def _paths(self, url: str) -> tuple[pathlib.Path, pathlib.Path]:
        """Name the two cache files of an address.

        Args:
            url: The address.

        Returns:
            (metadata JSON path, body path).
        """
        digest: str = hashlib.sha256(url.encode("utf-8")).hexdigest()[:40]
        folder: pathlib.Path = self.cache_dir / digest[:2]
        return (folder / f"{digest}.json", folder / f"{digest}.body")

    def _load(self, url: str) -> Page | None:
        """Read an address from the cache.

        Args:
            url: The address.

        Returns:
            The cached page, or None when it is not cached (or is a cached error to retry).
        """
        meta_path: pathlib.Path
        body_path: pathlib.Path
        meta_path, body_path = self._paths(url)
        if not meta_path.exists():
            return None
        try:
            meta: JsonObject = json.loads(meta_path.read_text("utf-8"))
        except (OSError, ValueError):
            return None
        if meta.get("url") != url:
            return None
        status: int = int(meta.get("status") or 0)
        error: str = str(meta.get("error") or "")
        if self.retry_errors and not self.offline and (error or status >= 500):
            return None
        body: bytes = body_path.read_bytes() if body_path.exists() else b""
        return Page(
            url, status, str(meta.get("final") or url), str(meta.get("ctype") or ""), str(meta.get("lm") or ""),
            body, error, str(meta.get("date") or common.today()),
        )

    def _save(self, page: Page) -> None:
        """Write a page to the cache.

        Args:
            page: The page to keep.

        Returns:
            None.
        """
        meta_path: pathlib.Path
        body_path: pathlib.Path
        meta_path, body_path = self._paths(page.url)
        meta_path.parent.mkdir(parents=True, exist_ok=True)
        body_path.write_bytes(page.body)
        meta: JsonObject = {
            "url": page.url, "status": page.status, "final": page.final, "ctype": page.ctype, "lm": page.last_modified,
            "error": page.error, "date": page.date,
        }
        meta_path.write_text(json.dumps(meta, ensure_ascii=False), "utf-8")

    # -- network --

    def _network(self, url: str) -> tuple[int, dict[str, str], bytes, str]:
        """Make one GET request without following redirects.

        Args:
            url: The address.

        Returns:
            (status or 0, headers with lower-case names, at most MAX_BYTES + 1 of the body, error kind or "").
        """
        request: urllib.request.Request = urllib.request.Request(
            url, headers={"User-Agent": USER_AGENT, "Accept": "text/html,application/xhtml+xml,*/*;q=0.5", "Accept-Language": "fr,en;q=0.8"}
        )
        try:
            response: http.client.HTTPResponse = self.opener.open(request, timeout=TIMEOUT_S)
            try:
                body: bytes = response.read(MAX_BYTES + 1)
                headers: dict[str, str] = {k.lower(): v for k, v in response.headers.items()}
                return (response.status, headers, body, "")
            finally:
                response.close()
        except urllib.error.HTTPError as error:
            error_headers: dict[str, str] = {k.lower(): v for k, v in (error.headers or {}).items()}
            try:
                error_body: bytes = error.read(MAX_BYTES + 1) if 300 > error.code or error.code >= 400 else b""
            except (OSError, http.client.HTTPException):
                error_body = b""
            return (error.code, error_headers, error_body, "")
        except (urllib.error.URLError, OSError, http.client.HTTPException, ValueError) as error:
            return (0, {}, b"", error_kind(error))

    def _polite(self, url: str) -> tuple[int, dict[str, str], bytes, str]:
        """Make one request once the host's turn has come, and retry once on a reset or proxy error.

        Args:
            url: The address.

        Returns:
            What _network gives.
        """
        key: str = host_key(url)
        with self.lock:
            host_lock: threading.Lock = self.host_locks.setdefault(key, threading.Lock())
        result: tuple[int, dict[str, str], bytes, str] = (0, {}, b"", "other")
        attempt: int
        for attempt in range(2):
            with host_lock:
                wait: float = self.host_last.get(key, 0.0) + max(self.gap, self.host_delay.get(key, 0.0)) - time.monotonic()
                if wait > 0:
                    time.sleep(wait)
                result = self._network(url)
                self.host_last[key] = time.monotonic()
                with self.lock:
                    self.requests += 1
            if result[3] not in ("reset", "proxy") or attempt:
                break
            time.sleep(3.0)
        return result

    def get(self, url: str, check_robots: bool = True) -> Page:
        """Fetch an address (from the cache when we already have it), following at most MAX_REDIRECTS redirects.

        Args:
            url: The address.
            check_robots: Ask each hop's robots.txt first (False only for robots.txt itself).

        Returns:
            The page. A hop that robots.txt refuses ends with error "robots-redirect".
        """
        cached: Page | None = self._load(url)
        if cached is not None:
            return cached
        if self.offline:
            return Page(url, 0, url, "", "", b"", "offline", common.today())
        current: str = url
        status: int = 0
        headers: dict[str, str] = {}
        body: bytes = b""
        error: str = ""
        hops: int = 0
        while True:
            if check_robots and current != url and not self.allowed(current):
                error = "robots-redirect"
                status = 0
                body = b""
                break
            status, headers, body, error = self._polite(current)
            location: str = headers.get("location", "")
            if status in (301, 302, 303, 307, 308) and location:
                if hops >= MAX_REDIRECTS:
                    error = "redirects"
                    break
                hops += 1
                current = urllib.parse.urljoin(current, location.strip())
                if urllib.parse.urlsplit(current).scheme not in ("http", "https"):
                    error = "redirects"
                    break
                continue
            break
        encoding: str = headers.get("content-encoding", "").lower()
        try:
            if encoding == "gzip":
                body = gzip.decompress(body)
            elif encoding == "deflate":
                body = zlib.decompress(body)
        except (OSError, zlib.error, EOFError):
            pass
        page: Page = Page(
            url, status, current, headers.get("content-type", ""), headers.get("last-modified", ""), body[:MAX_BYTES], error,
            common.today(),
        )
        self._save(page)
        return page

    def robots(self, url: str) -> tuple[str, urllib.robotparser.RobotFileParser | None]:
        """Read the robots.txt of a URL's host once.

        Args:
            url: Any address on the host.

        Returns:
            (state, parser): state "allow" (a robots.txt was read), "missing" (no robots.txt: all
            allowed), "unreachable" (no answer: all allowed, as robotparser does), "disallow" (401 or 403:
            nothing allowed); parser only for "allow".
        """
        parts: urllib.parse.SplitResult = urllib.parse.urlsplit(url)
        origin: str = f"{parts.scheme}://{parts.netloc.lower()}"
        with self.lock:
            known: tuple[str, urllib.robotparser.RobotFileParser | None] | None = self.robots_cache.get(origin)
        if known is not None:
            return known
        page: Page = self.get(origin + "/robots.txt", check_robots=False)
        result: tuple[str, urllib.robotparser.RobotFileParser | None]
        if page.status in (401, 403):
            result = ("disallow", None)
        elif page.status == 200 and "html" not in page.ctype.lower():
            parser: urllib.robotparser.RobotFileParser = urllib.robotparser.RobotFileParser(origin + "/robots.txt")
            parser.parse(page.body.decode("utf-8", "replace").splitlines())
            delay: str | int | float | None = parser.crawl_delay(ROBOTS_TOKEN)
            if delay:
                with self.lock:
                    self.host_delay[host_key(url)] = min(float(delay), MAX_CRAWL_DELAY_S)
            result = ("allow", parser)
        elif page.status == 0:
            result = ("unreachable", None)
        else:
            result = ("missing", None)
        with self.lock:
            self.robots_cache[origin] = result
        return result

    def allowed(self, url: str) -> bool:
        """Ask the host's robots.txt whether our agent may fetch an address.

        Args:
            url: The address.

        Returns:
            True when we may fetch it.
        """
        state: str
        parser: urllib.robotparser.RobotFileParser | None
        state, parser = self.robots(url)
        if state == "disallow":
            return False
        if parser is None:
            return True
        return parser.can_fetch(ROBOTS_TOKEN, url)


# ---------------------------------------------------------------------------
# Reading a page


class FactParser(html.parser.HTMLParser):
    """Collect, from one HTML page, what the facts are read from: JSON-LD, microdata, meta tags, links, visible text."""

    HIDDEN: tuple[str, ...] = ("script", "style", "noscript", "template", "svg")
    BLOCK: tuple[str, ...] = (
        "p", "div", "br", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "td", "th", "table", "section",
        "article", "header", "footer", "aside", "nav", "dd", "dt", "dl", "blockquote", "address", "main", "form", "hr",
    )
    VOID: tuple[str, ...] = ("meta", "link", "br", "img", "input", "hr", "source", "area", "base", "col", "embed", "wbr")

    def __init__(self) -> None:
        """Start empty.

        Args:
            None.

        Returns:
            None.
        """
        super().__init__(convert_charrefs=True)
        self.text: list[str] = []
        self.title: list[str] = []
        self.meta: dict[str, str] = {}
        self.jsonld: list[str] = []
        self.links: list[tuple[str, str]] = []
        self.tels: list[str] = []
        self.micro: dict[str, str] = {}
        self.micro_types: list[str] = []
        self.base: str = ""
        self.hidden: int = 0
        self.in_title: bool = False
        self.in_jsonld: bool = False
        self.jsonld_parts: list[str] = []
        self.link_href: str | None = None
        self.link_text: list[str] = []
        self.capture: list[list[str | int | list[str]]] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        """Read what an opening tag carries.

        Args:
            tag: Tag name, lower case.
            attrs: Its attributes.

        Returns:
            None.
        """
        found: dict[str, str] = {name.lower(): (value or "") for name, value in attrs}
        if tag in self.BLOCK and not self.hidden:
            self.text.append("\n")
        if tag == "script" and "ld+json" in found.get("type", "").lower():
            self.in_jsonld = True
            self.jsonld_parts = []
        if tag in self.HIDDEN:
            self.hidden += 1
        if tag == "title":
            self.in_title = True
        if tag == "base" and found.get("href"):
            self.base = found["href"]
        if tag == "meta":
            key: str = (found.get("property") or found.get("name") or found.get("http-equiv") or "").lower()
            if key and "content" in found:
                self.meta.setdefault(key, found["content"])
            if "charset" in found:
                self.meta.setdefault("charset", found["charset"])
        if tag == "a" and found.get("href"):
            href: str = found["href"].strip()
            if href.lower().startswith("tel:"):
                self.tels.append(href[4:])
            self.link_href = href
            self.link_text = []
        if "itemtype" in found and "itemscope" in found:
            self.micro_types.append(found["itemtype"])
        prop: str = found.get("itemprop", "")
        if prop:
            value: str | None = found.get("content") or found.get("datetime")
            if value is None and tag in ("a", "link") and found.get("href"):
                value = found["href"]
            if value is not None:
                for name in prop.split():
                    self.micro.setdefault(name, value)
            elif tag not in self.VOID:
                self.capture.append([tag, 0, prop.split(), []])
        if tag not in self.VOID:
            for open_capture in self.capture:
                if open_capture[0] == tag:
                    open_capture[1] = int(open_capture[1]) + 1

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        """Treat a self-closing tag as an opening tag with nothing inside.

        Args:
            tag: Tag name.
            attrs: Its attributes.

        Returns:
            None.
        """
        if tag in self.VOID:
            self.handle_starttag(tag, attrs)
            return
        self.handle_starttag(tag, attrs)
        self.handle_endtag(tag)

    def handle_endtag(self, tag: str) -> None:
        """Close what an end tag closes.

        Args:
            tag: Tag name.

        Returns:
            None.
        """
        if tag in self.BLOCK and not self.hidden:
            self.text.append("\n")
        if tag == "script" and self.in_jsonld:
            self.in_jsonld = False
            self.jsonld.append("".join(self.jsonld_parts))
        if tag in self.HIDDEN and self.hidden:
            self.hidden -= 1
        if tag == "title":
            self.in_title = False
        if tag == "a" and self.link_href is not None:
            self.links.append((self.link_href, " ".join("".join(self.link_text).split())))
            self.link_href = None
        kept: list[list[str | int | list[str]]] = []
        for open_capture in self.capture:
            if open_capture[0] == tag:
                open_capture[1] = int(open_capture[1]) - 1
                if int(open_capture[1]) <= 0:
                    words: str = " ".join("".join(open_capture[3]).split())  # type: ignore[arg-type]
                    for name in open_capture[2]:  # type: ignore[union-attr]
                        self.micro.setdefault(str(name), words)
                    continue
            kept.append(open_capture)
        self.capture = kept

    def handle_data(self, data: str) -> None:
        """Keep the text where it belongs.

        Args:
            data: A run of text.

        Returns:
            None.
        """
        if self.in_jsonld:
            self.jsonld_parts.append(data)
            return
        if self.in_title:
            self.title.append(data)
        if self.hidden:
            return
        self.text.append(data)
        if self.link_href is not None:
            self.link_text.append(data)
        for open_capture in self.capture:
            open_capture[3].append(data)  # type: ignore[union-attr]


def decode(page: Page) -> str:
    """Turn a page's bytes into text, using the declared charset when there is one.

    Args:
        page: The page.

    Returns:
        The text (undecodable bytes replaced).
    """
    match: re.Match[str] | None = re.search(r"charset=[\"']?([\w-]+)", page.ctype, re.I)
    charset: str = match.group(1) if match else ""
    if not charset:
        head: re.Match[bytes] | None = re.search(rb"<meta[^>]+charset=[\"']?([\w-]+)", page.body[:4096], re.I)
        charset = head.group(1).decode("ascii", "replace") if head else "utf-8"
    try:
        return page.body.decode(charset, "replace")
    except LookupError:
        return page.body.decode("utf-8", "replace")


def parse_html(text: str) -> FactParser:
    """Run the fact collector over a page.

    Args:
        text: The page as text.

    Returns:
        The filled collector (whatever was read before a parse error).
    """
    collector: FactParser = FactParser()
    try:
        collector.feed(text)
        collector.close()
    except (AssertionError, ValueError, IndexError):
        pass
    return collector


def load_jsonld(raw: str) -> list[JsonValue]:
    """Decode one JSON-LD block, forgiving the usual small mistakes (comments, CDATA, trailing commas).

    Args:
        raw: The text inside the script tag.

    Returns:
        The decoded values (empty when the block cannot be read).
    """
    text: str = raw.strip()
    text = re.sub(r"^\s*(?://\s*)?<!\[CDATA\[|(?://\s*)?\]\]>\s*$", "", text)
    text = re.sub(r"^\s*<!--|-->\s*$", "", text).strip()
    attempt: str
    for attempt in (text, re.sub(r",\s*([}\]])", r"\1", text)):
        try:
            value: JsonValue = json.loads(attempt)
            return [value]
        except ValueError:
            continue
    return []


def business_objects(value: JsonValue) -> list[JsonObject]:
    """Find the Restaurant / LocalBusiness objects in decoded JSON-LD, inside lists and @graph.

    Args:
        value: A decoded JSON-LD value.

    Returns:
        The business objects, most specific types first (Restaurant before LocalBusiness before Organization).
    """
    found: list[tuple[int, JsonObject]] = []
    stack: list[JsonValue] = [value]
    while stack:
        item: JsonValue = stack.pop()
        if isinstance(item, list):
            stack.extend(reversed(item))
            continue
        if not isinstance(item, dict):
            continue
        types: JsonValue = item.get("@type")
        names: list[str] = [str(t) for t in (types if isinstance(types, list) else [types]) if t]
        rank: int = 9
        name: str
        for name in names:
            short: str = name.rsplit("/", 1)[-1]
            if BUSINESS_TYPE.search(short):
                level: int = 0 if re.search(r"Restaurant|Food|Cafe|Bakery|Bar|Ice|Caterer", short) else 1 if short != "Organization" and short != "Place" else 2
                rank = min(rank, level)
        if rank < 9:
            found.append((rank, item))
        graph: JsonValue = item.get("@graph")
        if graph is not None:
            stack.append(graph)
        for key in ("mainEntity", "about", "location", "department"):
            if isinstance(item.get(key), (dict, list)):
                stack.append(item[key])
    found.sort(key=lambda pair: pair[0])
    return [obj for _, obj in found]


def first_text(value: JsonValue) -> str:
    """Read a JSON-LD value as one short text.

    Args:
        value: A string, a number, a list (its first text is used) or an object with a name / url / @id.

    Returns:
        The text, trimmed, or "".
    """
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return str(value)
    if isinstance(value, list):
        item: JsonValue
        for item in value:
            text: str = first_text(item)
            if text:
                return text
        return ""
    if isinstance(value, dict):
        key: str
        for key in ("url", "@id", "name"):
            if isinstance(value.get(key), str):
                return str(value[key]).strip()
    return ""


def texts(value: JsonValue) -> list[str]:
    """Read a JSON-LD value as a list of texts.

    Args:
        value: A string, a list of strings, or anything else.

    Returns:
        The non-empty texts.
    """
    items: list[JsonValue] = value if isinstance(value, list) else [value]
    return [str(item).strip() for item in items if isinstance(item, (str, int, float)) and str(item).strip()]


def clean(text: str, limit: int) -> str:
    """Make a stored text safe and short: collapse spaces, remove e-mail addresses.

    Args:
        text: Any text taken from a page.
        limit: The most characters kept.

    Returns:
        The cleaned text.
    """
    without: str = EMAIL.sub("", html.unescape(text))
    return " ".join(without.split())[:limit].strip(" ,;")


# ---------------------------------------------------------------------------
# Opening hours


def empty_week() -> Week:
    """Make a week with no opening.

    Args:
        None.

    Returns:
        Seven empty lists, Monday first.
    """
    return [[], [], [], [], [], [], []]


def read_days(text: str) -> tuple[list[int], bool] | None:
    """Read an OSM weekday selector such as "Mo-Fr,Su" or "PH".

    Args:
        text: The selector.

    Returns:
        (days named, Monday = 0; whether PH was named), or None when the text is not a weekday selector.
    """
    days: set[int] = set()
    holiday: bool = False
    piece: str
    for piece in text.split(","):
        part: re.Match[str] | None = DAY_PART.match(piece.strip())
        if not part:
            return None
        if part.group(1) == "PH":
            if part.group(2):
                return None
            holiday = True
            continue
        start: int = DAY_CODES.index(part.group(1))
        end: int = DAY_CODES.index(part.group(3)) if part.group(3) else start
        step: int
        for step in range(7):
            day: int = (start + step) % 7
            days.add(day)
            if day == end:
                break
    return (sorted(days), holiday)


def read_times(text: str) -> list[tuple[int, int]] | None:
    """Read time spans such as "12:00-14:30,19:00-22:30".

    Args:
        text: The spans.

    Returns:
        The spans in minutes (an end not after its start runs past midnight), or None when one is unreadable.
    """
    spans: list[tuple[int, int]] = []
    piece: str
    for piece in text.split(","):
        part: re.Match[str] | None = TIME_SPAN.match(piece.strip())
        if not part:
            return None
        from_h: int = int(part.group(1))
        from_m: int = int(part.group(2))
        to_h: int = int(part.group(3))
        to_m: int = int(part.group(4))
        if from_h > 24 or to_h > 48 or from_m > 59 or to_m > 59:
            return None
        start: int = from_h * 60 + from_m
        end: int = to_h * 60 + to_m
        if end <= start:
            end += 1440
        if end - start > 1440:
            return None
        spans.append((start, end))
    return spans


def cut_spans(spans: list[tuple[int, int]], gaps: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """Take gaps out of a day's spans.

    Args:
        spans: The day's spans.
        gaps: The spans to remove.

    Returns:
        What is left, in order.
    """
    left: list[tuple[int, int]] = list(spans)
    gap_from: int
    gap_to: int
    for gap_from, gap_to in gaps:
        kept: list[tuple[int, int]] = []
        start: int
        end: int
        for start, end in left:
            if gap_to <= start or gap_from >= end:
                kept.append((start, end))
                continue
            if gap_from > start:
                kept.append((start, gap_from))
            if gap_to < end:
                kept.append((gap_to, end))
        left = kept
    return left


def parse_hours(value: str) -> Week | None:
    """Parse an OSM opening_hours value, with the same rules as js/osm-hours.js parseHours().

    Args:
        value: The opening_hours text.

    Returns:
        The week, or None when the text uses a form the app does not read.
    """
    raw: str = value.strip()
    if not raw or "||" in raw or '"' in raw:
        return None
    if raw == "24/7":
        return [[(0, 1440)] for _ in range(7)]
    week: Week = empty_week()
    any_rule: bool = False
    rules: list[tuple[str, bool]] = []
    chunk: str
    for chunk in raw.split(";"):
        parts: list[str] = RULE_SPLIT.split(chunk)
        rules.extend((part.strip(), index > 0) for index, part in enumerate(parts) if part.strip())
    rule: str
    add: bool
    for rule, add in rules:
        shape: re.Match[str] | None = RULE_SHAPE.match(rule)
        selector: str = shape.group(1) if shape and shape.group(1) else ""
        body: str = shape.group(2).strip() if shape else rule
        if not selector and read_days(body):
            return None
        days: tuple[list[int], bool] | None = read_days(selector) if selector else ([0, 1, 2, 3, 4, 5, 6], False)
        if days is None:
            return None
        if days[1] and not days[0]:
            if body not in ("off", "closed") and read_times(body) is None:
                return None
            continue
        if body == "24/7":
            body = "00:00-24:00"
        if body in ("off", "closed"):
            for day in days[0]:
                week[day] = []
            any_rule = True
            continue
        cut: re.Match[str] | None = re.match(r"^(.+?)\s+(?:off|closed)$", body)
        if cut:
            gaps: list[tuple[int, int]] | None = read_times(cut.group(1))
            if gaps is None:
                return None
            for day in days[0]:
                week[day] = cut_spans(week[day], gaps)
            any_rule = True
            continue
        spans: list[tuple[int, int]] | None = read_times(body)
        if spans is None:
            return None
        for day in days[0]:
            week[day] = sorted(week[day] + spans) if add else list(spans)
        any_rule = True
    return week if any_rule else None


def merge_spans(spans: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """Sort a day's spans and join those that touch or overlap.

    Args:
        spans: The spans.

    Returns:
        The merged spans.
    """
    merged: list[tuple[int, int]] = []
    start: int
    end: int
    for start, end in sorted(spans):
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    return merged


def clock(minutes: int) -> str:
    """Write minutes after midnight as HH:MM (24:00 for midnight at the end of a day, the hour past midnight after).

    Args:
        minutes: 0 to 2880.

    Returns:
        The time, e.g. "19:30", "24:00", "02:00".
    """
    if minutes > 1440:
        minutes -= 1440
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def format_week(week: Week) -> str:
    """Write a week as an OSM opening_hours value the app reads, grouping days with the same hours.

    Args:
        week: Seven lists of spans.

    Returns:
        E.g. "Mo-Fr 12:00-14:30,19:00-22:30; Sa 12:00-15:00"; "24/7" when always open; "" when never open.
    """
    days: list[list[tuple[int, int]]] = [merge_spans(spans) for spans in week]
    if all(spans == [(0, 1440)] for spans in days):
        return "24/7"
    groups: list[tuple[str, list[int]]] = []
    done: set[int] = set()
    day: int
    for day in range(7):
        if day in done or not days[day]:
            continue
        same: list[int] = [other for other in range(7) if days[other] == days[day]]
        done.update(same)
        spans_text: str = ",".join(f"{clock(start)}-{clock(end)}" for start, end in days[day])
        groups.append((spans_text, same))
    rules: list[str] = []
    spans_text_item: str
    members: list[int]
    for spans_text_item, members in groups:
        runs: list[list[int]] = []
        member: int
        for member in members:
            if runs and member == runs[-1][-1] + 1:
                runs[-1].append(member)
            else:
                runs.append([member])
        selector: str = ",".join(
            DAY_CODES[run[0]] if len(run) == 1 else f"{DAY_CODES[run[0]]}{'-' if len(run) > 2 else ','}{DAY_CODES[run[-1]]}"
            for run in runs
        )
        rules.append(f"{selector} {spans_text_item}")
    return "; ".join(rules)


def schema_time(value: JsonValue) -> int | None:
    """Read a schema.org time such as "11:00", "11:00:00" or "11:00:00+01:00".

    Args:
        value: The opens / closes value.

    Returns:
        Minutes after midnight, or None.
    """
    text: str = first_text(value)
    match: re.Match[str] | None = re.match(r"^(\d{1,2})[:hH](\d{2})", text)
    if not match:
        return None
    hours: int = int(match.group(1))
    minutes: int = int(match.group(2))
    if hours > 24 or minutes > 59:
        return None
    return hours * 60 + minutes


def week_from_spec(specs: JsonValue) -> Week | None:
    """Build a week from schema.org openingHoursSpecification entries.

    Args:
        specs: One entry or a list of entries ({dayOfWeek, opens, closes}); one-day special entries
            (validFrom equal to validThrough) and special periods (site_notices.is_special) are left out.

    Returns:
        The week, or None when no entry could be read.
    """
    week: Week = empty_week()
    items: list[JsonValue] = specs if isinstance(specs, list) else [specs]
    used: bool = False
    item: JsonValue
    for item in items:
        if not isinstance(item, dict):
            continue
        if item.get("validFrom") and item.get("validFrom") == item.get("validThrough") or site_notices.is_special(item):
            continue
        day_values: list[str] = texts(item.get("dayOfWeek"))
        days: list[int] = []
        text: str
        for text in day_values:
            name: str = text.rsplit("/", 1)[-1].lower()
            if name in SCHEMA_DAYS:
                days.append(SCHEMA_DAYS[name])
        opens: int | None = schema_time(item.get("opens"))
        closes: int | None = schema_time(item.get("closes"))
        if not days:
            continue
        used = True
        if opens is None or closes is None:
            continue
        if opens == closes:
            continue
        if closes == 23 * 60 + 59:
            closes = 1440
        if closes <= opens:
            closes += 1440
        for day in days:
            week[day].append((opens, closes))
    return week if used else None


def week_from_strings(values: list[str]) -> Week | None:
    """Build a week from schema.org openingHours strings ("Mo-Fr 11:00-14:30", "Mo,Tu 09:00-17:00 18:00-20:00").

    Args:
        values: The strings, each one rule or several separated by ";".

    Returns:
        The week, or None when a string cannot be read.
    """
    rules: list[str] = []
    value: str
    for value in values:
        text: str = re.sub(r"(\d{1,2})[hH](\d{2})", r"\1:\2", value.strip())
        text = re.sub(r"(\d{1,2}:\d{2}):\d{2}", r"\1", text)
        text = re.sub(r"(\d{2})\s*[–—]\s*(\d)", r"\1-\2", text)
        text = re.sub(r"(\d{2}:\d{2}-\d{1,2}:\d{2})\s+(?=\d{1,2}:\d{2}-)", r"\1,", text)
        rules.extend(part.strip() for part in text.split(";") if part.strip())
    if not rules:
        return None
    week: Week | None = parse_hours("; ".join(rules))
    if week is None:
        return None
    return week


def weeks_close(ours: Week, theirs: Week, slack: int = 30) -> bool:
    """Tell whether two weeks differ only by a few minutes: same open days, same number of spans, every
    opening and closing time within the slack.

    Args:
        ours: Our parsed week.
        theirs: The website's week.
        slack: The largest difference allowed, minutes.

    Returns:
        True when the weeks are close (or equal).
    """
    ours_c: Week = canonical_week(ours)
    theirs_c: Week = canonical_week(theirs)
    day: int
    for day in range(7):
        a: list[tuple[int, int]] = ours_c[day]
        b: list[tuple[int, int]] = theirs_c[day]
        if len(a) != len(b):
            return False
        if any(abs(x[0] - y[0]) > slack or abs(x[1] - y[1]) > slack for x, y in zip(a, b)):
            return False
    return True


def name_agree(ours: str, names: list[str], url: str) -> bool | str:
    """Tell whether the website looks like the venue's own: our name in its name, title or host.

    Args:
        ours: Our venue name.
        names: The site's structured name, og:title and <title>.
        url: The final URL.

    Returns:
        True when a meaningful word of our name (3+ letters) or the whole folded name appears in the
        site's names or host; False when the site has names and none matches; "unknown" otherwise.
    """
    wanted: list[str] = [w for w in common.name_tokens(ours) if len(w) >= 3]
    host: str = re.sub(r"[^a-z0-9]", "", host_key(url))
    whole: str = common.norm_name(ours)
    if whole and len(whole) >= 4 and whole in host:
        return True
    found: str = " ".join(common.name_tokens(" ".join(names))) if names else ""
    found_words: set[str] = set(found.split())
    if any(w in found_words or (len(w) >= 5 and w in host) for w in wanted):
        return True
    if whole and len(whole) >= 4 and whole in found.replace(" ", ""):
        return True
    return False if names and wanted else UNKNOWN


def canonical_week(week: Week) -> Week:
    """Rewrite a week so that equal schedules look equal: spans merged across midnight ("Mo 08:30-24:00" and
    "Tu 00:00-04:00" become "Mo 08:30-04:00"), each span kept on the day it starts.

    Args:
        week: Seven lists of spans (ends may pass midnight).

    Returns:
        The canonical week; a schedule open around the clock gives 00:00-24:00 every day.
    """
    total: int = 7 * 1440
    marks: list[tuple[int, int]] = []
    day: int
    for day in range(7):
        start: int
        end: int
        for start, end in week[day]:
            a: int = day * 1440 + start
            b: int = day * 1440 + end
            if b > total:
                marks.append((a, total))
                marks.append((0, b - total))
            else:
                marks.append((a, b))
    merged: list[tuple[int, int]] = merge_spans(marks)
    if merged and merged[0][0] == 0 and merged[-1][1] == total and len(merged) > 1:
        merged = [(merged[-1][0], total + merged[0][1])] + merged[1:-1]
    if sum(b - a for a, b in merged) >= total:
        return [[(0, 1440)] for _ in range(7)]
    result: Week = empty_week()
    a_mark: int
    b_mark: int
    for a_mark, b_mark in merged:
        cursor: int = a_mark
        while cursor < b_mark:
            first_day: int = cursor // 1440
            day_end: int = (first_day + 1) * 1440
            stop: int = min(b_mark, day_end)
            # A short tail after midnight (the night's last hours) stays with the day it started on.
            if b_mark > day_end and cursor % 1440 != 0 and b_mark - day_end < 12 * 60 and b_mark < day_end + 1440:
                stop = b_mark
            result[first_day % 7].append((cursor - first_day * 1440, stop - first_day * 1440))
            cursor = stop
    return [sorted(spans) for spans in result]


def compare_weeks(ours: Week, theirs: Week) -> list[str]:
    """List the weekdays whose hours differ.

    Args:
        ours: Our parsed week.
        theirs: The website's week.

    Returns:
        The day codes ("Mo" ...) that differ; empty when the weeks agree.
    """
    a: Week = canonical_week(ours)
    b: Week = canonical_week(theirs)
    return [DAY_CODES[day] for day in range(7) if a[day] != b[day]]


# ---------------------------------------------------------------------------
# Phones and addresses


def phone_digits(text: str) -> str:
    """Normalise a French phone number to its nine national digits; foreign and placeholder numbers give "".

    Args:
        text: A phone number in any common form ("+33 1 42 ...", "01 42 ...", "0033...", "+33 (0)1 ...").

    Returns:
        The nine digits after the leading 0 / +33, or "" when the number is not French or is a placeholder
        such as 01 23 45 67 89 or 01 01 01 01 01.
    """
    digits: str = re.sub(r"\D", "", text.replace("(0)", ""))
    if digits.startswith("0033"):
        digits = digits[4:]
    elif digits.startswith("33") and len(digits) in (11, 12):
        digits = digits[2:]
    if len(digits) == 10 and digits.startswith("0"):
        digits = digits[1:]
    if len(digits) == 10 and digits.startswith("0"):
        return ""
    if len(digits) != 9 or digits[0] not in "123456789":
        return ""
    if digits in ("123456789", "234567890") or len(set(digits[1:])) <= 2:
        return ""
    return digits


def phone_display(text: str) -> str:
    """Write a phone number as "+33 X XX XX XX XX" when it is French, otherwise trimmed.

    Args:
        text: The number found.

    Returns:
        The number for display.
    """
    digits: str = phone_digits(text)
    if digits:
        return f"+33 {digits[0]} {digits[1:3]} {digits[3:5]} {digits[5:7]} {digits[7:9]}"
    return clean(text, 30)


def street_parts(text: str) -> tuple[set[str], set[str], str]:
    """Split a street address into its house numbers and its meaningful words.

    Args:
        text: E.g. "41 Rue Saint-Honoré", "41 bis, rue St Honoré" or "61-63 quai de la Seine".

    Returns:
        (house numbers at the start, a range giving both ends; folded words without street types and small
        words; the street name's letters run together, articles kept, so "La Fayette" equals "Lafayette").
    """
    folded: str = common.fold(html.unescape(text))
    folded = re.sub(r"\bst\b", "saint", re.sub(r"\bste\b", "sainte", folded))
    number: re.Match[str] | None = re.match(r"\s*(\d+)(?:\s*[-/]\s*(\d+))?", folded)
    numbers: set[str] = {n for n in (number.groups() if number else ()) if n}
    words: list[str] = re.split(r"[^a-z0-9]+", folded)
    small: set[str] = {
        "rue", "avenue", "av", "ave", "bd", "boulevard", "place", "pl", "quai", "impasse", "passage", "allee", "cours",
        "chemin", "route", "square", "villa", "cite", "galerie", "de", "du", "des", "la", "le", "les", "l", "d", "et",
        "bis", "ter", "paris", "france", "cedex",
    }
    kept: set[str] = {w for w in words if w and not w.isdigit() and w not in small and len(w) > 1}
    types: set[str] = {"rue", "avenue", "av", "ave", "bd", "boulevard", "place", "pl", "quai", "impasse", "passage", "allee", "cours", "bis", "ter", "paris", "france"}
    compact: str = "".join(w for w in words if w and not w.isdigit() and w not in types)
    return (numbers, kept, compact)


def address_agree(ours_street: str, ours_postcode: str, site_street: str, site_postcode: str) -> bool | str:
    """Compare our address with the website's.

    Args:
        ours_street: Our "number street", or "".
        ours_postcode: Our postcode, or "".
        site_street: The website's street address, or "".
        site_postcode: The website's postcode, or "".

    Returns:
        True when every part both sides have agrees (at least one part compared), False when a part
        differs, "unknown" when nothing could be compared.
    """
    compared: bool = False
    generic: bool = site_postcode.endswith("000") or ours_postcode.endswith("000")
    if ours_postcode and site_postcode and not generic:
        compared = True
        if ours_postcode != site_postcode:
            return False
    if ours_street and site_street:
        ours_numbers: set[str]
        ours_words: set[str]
        ours_compact: str
        site_numbers: set[str]
        site_words: set[str]
        site_compact: str
        ours_numbers, ours_words, ours_compact = street_parts(ours_street)
        site_numbers, site_words, site_compact = street_parts(site_street)
        if ours_words and site_words:
            compared = True
            same_street: bool = bool(ours_words & site_words) or (
                len(min(ours_compact, site_compact, key=len)) >= 5 and (ours_compact in site_compact or site_compact in ours_compact)
            )
            if not same_street:
                return False
            if ours_numbers and site_numbers and not ours_numbers & site_numbers:
                return False
    return True if compared else UNKNOWN


# ---------------------------------------------------------------------------
# Facts of one page and of one site


def business_facts(obj: JsonObject, base: str) -> JsonObject:
    """Read the facts of one business object of JSON-LD.

    Args:
        obj: A Restaurant / LocalBusiness / Organization object.
        base: The page address, to make relative menu links absolute.

    Returns:
        Any of: name, street, postcode, city, phones (list), hoursWeek (the week as a JSON list), hoursRaw
        (hours text that could not be read), cuisine (list), menu, price. Never e-mail, founder or employees.
    """
    facts: JsonObject = {}
    name: str = first_text(obj.get("name"))
    if name:
        facts["name"] = clean(name, 120)
    address: JsonValue = obj.get("address")
    if isinstance(address, list) and address:
        address = address[0]
    if isinstance(address, dict):
        field: str
        key: str
        limit: int
        for field, key, limit in (("streetAddress", "street", 120), ("postalCode", "postcode", 10), ("addressLocality", "city", 60)):
            value: str = first_text(address.get(field))
            if value:
                facts[key] = clean(value, limit)
    elif isinstance(address, str) and address.strip():
        facts["street"] = clean(address, 120)
    phones: list[str] = texts(obj.get("telephone"))
    if phones:
        facts["phones"] = phones  # type: ignore[assignment]
    week: Week | None = None
    if obj.get("openingHoursSpecification"):
        week = week_from_spec(obj.get("openingHoursSpecification"))
    hours_strings: list[str] = texts(obj.get("openingHours"))
    if week is None and hours_strings:
        week = week_from_strings(hours_strings)
        if week is None:
            facts["hoursRaw"] = clean("; ".join(hours_strings), 160)
    if week is not None and any(week):
        facts["hoursWeek"] = [[list(span) for span in day] for day in week]  # type: ignore[misc]
    cuisine: list[str] = texts(obj.get("servesCuisine"))
    if cuisine:
        facts["cuisine"] = [clean(c, 40) for c in cuisine][:6]  # type: ignore[assignment]
    menu: str = first_text(obj.get("hasMenu")) or first_text(obj.get("menu"))
    if menu.startswith(("http://", "https://", "/")):
        facts["menu"] = urllib.parse.urljoin(base, menu)[:300]
    price: str = first_text(obj.get("priceRange"))
    if price:
        facts["price"] = clean(price, 20)
    return facts


def micro_facts(micro: dict[str, str]) -> JsonObject:
    """Read the facts of a page's schema.org microdata (first value of each property).

    Args:
        micro: itemprop name -> first value.

    Returns:
        Any of: street, postcode, city, phones, hoursWeek, hoursRaw, cuisine (as business_facts()).
    """
    facts: JsonObject = {}
    field: str
    key: str
    limit: int
    for field, key, limit in (("streetAddress", "street", 120), ("postalCode", "postcode", 10), ("addressLocality", "city", 60)):
        if micro.get(field):
            facts[key] = clean(micro[field], limit)
    if micro.get("telephone"):
        facts["phones"] = [micro["telephone"]]  # type: ignore[assignment]
    if micro.get("openingHours"):
        week: Week | None = week_from_strings([micro["openingHours"]])
        if week is None:
            facts["hoursRaw"] = clean(micro["openingHours"], 160)
        elif any(week):
            facts["hoursWeek"] = [[list(span) for span in day] for day in week]  # type: ignore[misc]
    if micro.get("servesCuisine"):
        facts["cuisine"] = [clean(micro["servesCuisine"], 40)]  # type: ignore[assignment]
    return facts


def choose_candidate(candidates: list[JsonObject], street: str, postcode: str) -> tuple[JsonObject, bool]:
    """Pick the business, among those a site describes, that is this venue.

    Args:
        candidates: The business facts read on the site (business_facts()), most specific first.
        street: Our street address.
        postcode: Our postcode.

    Returns:
        (the facts to use, ambiguous). With one placed business (one with an address), or several at the
        same address, that one; with several at different addresses, the one whose address agrees with ours,
        else nothing and ambiguous True (a chain's list of shops). Name, cuisine, menu and price missing from
        the chosen one are taken from the others; hours and phone never are.
    """
    if not candidates:
        return ({}, False)
    placed: list[JsonObject] = [c for c in candidates if c.get("street") or c.get("postcode")]
    places: set[tuple[str, str]] = {(common.fold(str(c.get("street") or "")), str(c.get("postcode") or "")) for c in placed}
    chosen: JsonObject
    if not placed:
        chosen = dict(candidates[0])
    elif len(places) == 1:
        chosen = dict(placed[0])
    else:
        matching: list[JsonObject] = [
            c for c in placed if address_agree(street, postcode, str(c.get("street") or ""), str(c.get("postcode") or "")) is True
        ]
        if not matching:
            return ({}, True)
        chosen = dict(matching[0])
    other: JsonObject
    for other in candidates:
        key: str
        for key in ("name", "cuisine", "menu", "price"):
            if key not in chosen and key in other:
                chosen[key] = other[key]
    return (chosen, False)


def page_facts(page: Page) -> JsonObject:
    """Read the facts of one fetched HTML page.

    Args:
        page: A page with status 200 and HTML.

    Returns:
        A dict with any of: structured (bool), candidates (one dict per business described in JSON-LD or
        microdata, see business_facts()), ogTitle, title, tels (numbers of tel: links), words (list), closed
        (phrase key), closedAt (a little context, for the scratch review file only), parked (signal),
        links (list of [absolute URL, anchor text]), thin (bool).
    """
    text: str = decode(page)
    parsed: FactParser = parse_html(text)
    facts: JsonObject = {}
    base: str = urllib.parse.urljoin(page.final, parsed.base) if parsed.base else page.final
    objects: list[JsonObject] = []
    raw: str
    for raw in parsed.jsonld:
        value: JsonValue
        for value in load_jsonld(raw):
            objects.extend(business_objects(value))
    ref: datetime.date = fetch_day(page.date)
    candidates: list[JsonObject] = []
    obj: JsonObject
    for obj in objects:
        business: JsonObject = business_facts(obj, base)
        specials: list[site_notices.Notice] = site_notices.special_from_spec(obj.get("openingHoursSpecification"), ref, page.final)
        if specials:
            business["specials"] = specials  # type: ignore[assignment]
        candidates.append(business)
    if any(BUSINESS_TYPE.search(t.rsplit("/", 1)[-1]) for t in parsed.micro_types):
        candidates.append(micro_facts(parsed.micro))
    candidates = [c for c in candidates if c]
    if candidates:
        facts["structured"] = True
        facts["candidates"] = candidates  # type: ignore[assignment]
    og_title: str = parsed.meta.get("og:title", "").strip()
    if og_title:
        facts["ogTitle"] = clean(og_title, 120)
    page_title: str = " ".join(" ".join(parsed.title).split())
    if page_title:
        facts["title"] = clean(page_title, 120)
    tel: str
    for tel in parsed.tels:
        decoded: str = urllib.parse.unquote(tel)
        if phone_digits(decoded):
            facts.setdefault("tels", [])
            facts["tels"].append(decoded)  # type: ignore[union-attr]
    links: list[list[str]] = []
    href: str
    anchor: str
    for href, anchor in parsed.links:
        absolute: str = urllib.parse.urljoin(base, href)
        if urllib.parse.urlsplit(absolute).scheme in ("http", "https"):
            links.append([absolute.split("#", 1)[0], anchor[:80]])
    facts["links"] = links  # type: ignore[assignment]
    visible: str = " ".join(" ".join(parsed.text).split())
    title: str = " ".join(" ".join(parsed.title).split())
    folded: str = common.fold(f"{title} {visible}")
    words: list[str] = [word for word, pattern in websites.KEYWORDS.items() if re.search(pattern, folded)]
    facts["words"] = words  # type: ignore[assignment]
    key: str
    pattern: str
    for key, pattern in CLOSURE.items():
        hit: re.Match[str] | None = re.search(pattern, folded)
        if hit:
            facts["closed"] = key
            facts["closedAt"] = folded[max(0, hit.start() - 80): hit.end() + 80]
            break
    for key, pattern in PARKED_TEXT.items():
        if re.search(pattern, folded):
            facts["parked"] = key
            break
    lower: str = text[:200_000].lower()
    if "parked" not in facts and any(marker in lower for marker in PARKED_MARKERS):
        facts["parked"] = "parking service"
    if len(visible) < 200:
        facts["thin"] = True
    lines: list[str] = [" ".join(line.split()) for line in " ".join(parsed.text).split("\n")]
    lines = [line for line in lines if line]
    notices: list[site_notices.Notice] = site_notices.find_notices(lines, ref, page.final)
    if notices:
        facts["notices"] = notices  # type: ignore[assignment]
    week: Week | None
    seen: bool
    week, seen = site_notices.text_hours(lines)
    if week is not None:
        facts["textWeek"] = [[list(span) for span in day] for day in week]  # type: ignore[misc]
    elif seen:
        facts["textHoursSeen"] = True
    text_tels: list[str] = [t for t in site_notices.text_phones(lines) if phone_digits(t)]
    if text_tels:
        facts["textTels"] = text_tels  # type: ignore[assignment]
    moved: str = site_notices.moved_phrase(folded)
    if moved:
        facts["moved"] = moved
    menu_found: str = page_menu_link(page.final, links)
    if menu_found:
        facts["menuLink"] = menu_found
    facts["url"] = page.final
    facts["d"] = page.date
    return facts


def fetch_day(date: str) -> datetime.date:
    """Read the fetch date of a page.

    Args:
        date: YYYY-MM-DD.

    Returns:
        The date; today when the text is not a date.
    """
    try:
        return datetime.date.fromisoformat(date[:10])
    except ValueError:
        return datetime.date.fromisoformat(common.today())


def page_menu_link(page_url: str, links: list[list[str]]) -> str:
    """Find the first link of a page that looks like a menu.

    Args:
        page_url: The page's final URL (a link back to it, or to the site's root, is not a menu).
        links: [absolute URL, anchor text] pairs of the page.

    Returns:
        The URL (at most 300 characters), or "".
    """
    parts: urllib.parse.SplitResult = urllib.parse.urlsplit(page_url)
    root: str = f"{parts.scheme}://{parts.netloc}"
    pair: list[str]
    for pair in links:
        path: str = common.fold(urllib.parse.unquote(urllib.parse.urlsplit(pair[0]).path))
        anchor: str = common.fold(pair[1])
        if re.search(r"\b(?:la )?carte\b|\bmenus?\b", f"{path.replace('/', ' ').replace('-', ' ')} {anchor}"):
            if pair[0].rstrip("/") not in (page_url.rstrip("/"), root) and classify(pair[0]) == "site":
                return pair[0][:300]
    return ""


def page_summary(page: Page, home: bool) -> JsonObject:
    """Read one page and keep only what the merge needs: facts, never links or page text.

    The server job (veggie-server/src/sitefacts-job.js) keeps these summaries between runs, so a page that has not
    changed is not read again; the merge (merge_pages) works on summaries only.

    Args:
        page: A page with status 200 and HTML.
        home: True for the home page: the pages worth one more request are added under "extra".

    Returns:
        The facts of page_facts() without "links" and "closedAt", plus "extra" (URLs) for the home page.
    """
    facts: JsonObject = page_facts(page)
    if home:
        facts["extra"] = pick_extra_pages(page.final, facts.get("links", []))  # type: ignore[assignment, arg-type]
    facts.pop("links", None)
    facts.pop("closedAt", None)
    return facts


def same_site(a: str, b: str) -> bool:
    """Tell whether two addresses are on the same site ("www." ignored).

    Args:
        a: First URL.
        b: Second URL.

    Returns:
        True when the hosts match.
    """
    return host_key(a) == host_key(b)


def pick_extra_pages(home: str, links: list[list[str]]) -> list[str]:
    """Choose at most MAX_EXTRA_PAGES same-site pages worth reading: one about hours / contact / info, one menu, one news.

    Args:
        home: The home page's final URL.
        links: [absolute URL, anchor text] pairs from the home page.

    Returns:
        The chosen URLs, info first.
    """
    home_clean: str = home.split("#", 1)[0].rstrip("/")
    info: list[str] = []
    menu: list[str] = []
    news: list[str] = []
    seen: set[str] = set()
    pair: list[str]
    for pair in links:
        url: str = pair[0]
        clean_url: str = url.rstrip("/")
        if clean_url == home_clean or clean_url in seen or not same_site(url, home):
            continue
        path: str = urllib.parse.urlsplit(url).path.lower()
        if path.endswith(SKIP_EXT):
            continue
        seen.add(clean_url)
        words: str = common.fold(f"{urllib.parse.unquote(path)} {urllib.parse.urlsplit(url).query} {pair[1]}")
        if any(word in words for word in INFO_WORDS):
            info.append(url)
        elif any(word in words for word in MENU_WORDS):
            menu.append(url)
        elif any(word in words for word in NEWS_WORDS):
            news.append(url)
    chosen: list[str] = info[:1] + menu[:1] + news[:1]
    rest: list[str] = info[1:] + menu[1:] + news[1:]
    return (chosen + rest)[:MAX_EXTRA_PAGES]


def menu_link(home: str, facts_list: list[JsonObject]) -> str:
    """Find the menu address: the structured menu URL, else the first link that looks like a menu.

    Args:
        home: The home page's final URL (a page's own link back to it is not a menu).
        facts_list: The facts of each page read, home first (page_facts() or page_summary()).

    Returns:
        The URL, or "".
    """
    facts: JsonObject
    for facts in facts_list:
        candidate: JsonObject
        for candidate in facts.get("candidates", []):  # type: ignore[union-attr]
            if candidate.get("menu"):
                return str(candidate["menu"])
    for facts in facts_list:
        found: str = str(facts.get("menuLink") or "")
        if found and found.rstrip("/") != home.rstrip("/"):
            return found
    return ""


def in_scope(url: str, home: str) -> bool:
    """Tell whether a linked page belongs to the venue's own part of the site, for its dated notices and written hours.

    A venue whose website is a page deep in a larger site (a shopping centre's shop page, a sports centre's
    restaurant page, a chain's branch page) gets notices and written hours only from pages under that page: the
    centre's own holiday notice or hours are not the shop's.

    Args:
        url: The linked page.
        home: The venue's website (the page we were given).

    Returns:
        True when home is at most one folder deep (a site's root, /fr/, /accueil, /index.html), or url lies under
        home.
    """
    home_path: str = urllib.parse.urlsplit(home).path
    parts: list[str] = [p for p in home_path.split("/") if p]
    if len(parts) <= 1:
        return True
    return urllib.parse.urlsplit(url).path.startswith(home_path.rstrip("/") + "/")


def merge_pages(facts_list: list[JsonObject], home: str) -> tuple[JsonObject, JsonObject]:
    """Merge the facts of the pages read on one site.

    Args:
        facts_list: page_facts() or page_summary() of each page, home first.
        home: The home page's final URL.

    Returns:
        (merged facts, scratch review details). The merged facts hold ogTitle, title, closed (+ closedUrl),
        moved (+ movedUrl), parked, structured, candidates (each with "src", the page it came from), tels and
        telUrls (numbers of tel: links, then numbers written next to a phone label), words, thin, menu,
        notices, textWeek (+ textUrl, or textAmbiguous when two pages disagree), textHoursSeen.
    """
    merged: JsonObject = {}
    review: JsonObject = {}
    candidates: list[JsonObject] = []
    tels: list[str] = []
    tel_urls: list[str] = []
    words: list[str] = []
    notices: list[site_notices.Notice] = []
    weeks: list[tuple[JsonValue, str]] = []
    facts: JsonObject
    for facts in facts_list:
        page_url: str = str(facts.get("url") or home)
        key: str
        for key in ("ogTitle", "title", "closed", "parked", "moved"):
            if key in facts and key not in merged:
                merged[key] = facts[key]
                if key in ("closed", "moved"):
                    merged[f"{key}Url"] = page_url
                if key == "closed" and facts.get("closedAt"):
                    review["closedAt"] = facts.get("closedAt")
        if facts.get("structured"):
            merged["structured"] = True
        candidate: JsonObject
        for candidate in facts.get("candidates", []):  # type: ignore[union-attr]
            if all({k: v for k, v in other.items() if k != "src"} != candidate for other in candidates):
                candidates.append({**candidate, "src": page_url})
        phone: str
        for phone in [*facts.get("tels", []), *facts.get("textTels", [])]:  # type: ignore[misc]
            if phone_digits(phone) not in {phone_digits(p) for p in tels}:
                tels.append(phone)
                tel_urls.append(page_url)
        word: str
        for word in facts.get("words", []):  # type: ignore[union-attr]
            if word not in words:
                words.append(word)
        if facts is facts_list[0] or in_scope(page_url, home):
            notices.extend(facts.get("notices", []))  # type: ignore[arg-type]
            if facts.get("textWeek"):
                weeks.append((facts["textWeek"], page_url))
            if facts.get("textHoursSeen"):
                merged["textHoursSeen"] = True
    if facts_list and facts_list[0].get("thin"):
        merged["thin"] = True
    merged["candidates"] = candidates  # type: ignore[assignment]
    merged["tels"] = tels  # type: ignore[assignment]
    merged["telUrls"] = tel_urls  # type: ignore[assignment]
    merged["words"] = [w for w in websites.KEYWORDS if w in words]  # type: ignore[assignment]
    if notices:
        merged["notices"] = site_notices.tidy_notices(notices)  # type: ignore[assignment]
    if weeks:
        if all(week == weeks[0][0] for week, _ in weeks):
            merged["textWeek"] = weeks[0][0]
            merged["textUrl"] = weeks[0][1]
        else:
            merged["textAmbiguous"] = True
    menu: str = menu_link(home, facts_list)
    if menu:
        merged["menu"] = menu
    return (merged, review)


def site_facts(fetcher: Fetcher, url: str) -> tuple[JsonObject, JsonObject]:
    """Fetch and read one website address: robots.txt, the home page, at most MAX_EXTRA_PAGES more pages.

    Args:
        fetcher: The polite fetcher.
        url: The website value we have.

    Returns:
        (raw facts of the site, scratch review details). The raw facts hold url, final, d, http, err,
        robots, lastModified, pages and the merged page facts; agreement with our data is added later.
    """
    robots_state: str
    robots_state, _ = fetcher.robots(url)
    result: JsonObject = {"url": url, "robots": robots_state}
    review: JsonObject = {}
    if not fetcher.allowed(url):
        result["robots"] = "disallow"
        result["d"] = common.today()
        return (result, review)
    home: Page = fetcher.get(url)
    result["d"] = home.date
    result["http"] = home.status
    if home.final != url:
        result["final"] = home.final
    if home.error:
        result["err"] = home.error
    if home.last_modified:
        result["lastModified"] = home.last_modified
    if host_in(host_key(home.final), PARKED_HOSTS):
        result["parked"] = "marketplace"
    if not home.is_html():
        return (result, review)
    facts_list: list[JsonObject] = [page_facts(home)]
    extra: str
    for extra in pick_extra_pages(home.final, facts_list[0].get("links", [])):  # type: ignore[arg-type]
        if not fetcher.allowed(extra):
            continue
        page: Page = fetcher.get(extra)
        if page.is_html() and same_site(page.final, home.final):
            facts_list.append(page_facts(page))
    result["pages"] = len(facts_list)
    merged: JsonObject
    merged, review = merge_pages(facts_list, home.final)
    if "parked" in merged and "parked" not in result:
        result["parked"] = merged["parked"]
    result["facts"] = merged
    return (result, review)


# ---------------------------------------------------------------------------
# Venues, comparison and output


def load_targets() -> list[JsonObject]:
    """List every venue that has a website, with what we know to compare.

    Args:
        None.

    Returns:
        Records {id, name, url, prio, street, postcode, phone, hours, source}; prio 0 for vegan and
        vegetarian OSM venues and the new places, 1 for venues with options.
    """
    targets: list[JsonObject] = []
    venue: JsonObject
    for venue in common.osm_venues():
        if venue.get("website"):
            targets.append(target_of(venue))
    fresh: JsonObject = common.read_json(common.OUT_PATH)  # type: ignore[assignment]
    place: JsonObject
    for place in fresh.get("newPlaces", []):  # type: ignore[union-attr]
        if not place.get("website"):
            continue
        targets.append({
            "id": str(place["id"]), "name": str(place.get("name") or ""), "url": str(place["website"]).strip(),
            "prio": 0, "street": str(place.get("addr") or ""), "postcode": str(place.get("postcode") or ""),
            "phone": "", "hours": "", "source": "overture", "osmDate": "",
        })
    targets.sort(key=lambda t: (int(t["prio"]), str(t["id"])))  # type: ignore[arg-type]
    return targets


def target_of(venue: JsonObject) -> JsonObject:
    """Make the comparison record of one OSM venue (as data/osm-venues.json and GET /api/venues write it).

    Args:
        venue: The venue record.

    Returns:
        {id, name, url, prio, street, postcode, phone, hours, source, commune, osmDate}; osmDate is the later of the
        check_date and the last edit, "" when neither is known.
    """
    dates: list[str] = [str(venue.get(key) or "")[:10] for key in ("checked", "edited")]
    return {
        "id": str(venue["id"]), "name": str(venue.get("name") or ""), "url": str(venue.get("website") or "").strip(),
        "prio": 1 if venue.get("kind") == "options" else 0, "street": str(venue.get("addr") or ""),
        "postcode": common.postcode_of(venue) or "", "phone": str(venue.get("phone") or ""),
        "hours": str(venue.get("hours") or ""), "source": "osm", "commune": str(venue.get("commune") or ""),
        "osmDate": max((d for d in dates if re.fullmatch(r"\d{4}-\d{2}-\d{2}", d)), default=""),
    }


def venue_entry(target: JsonObject, site: JsonObject | None, kind: str) -> JsonObject:
    """Build a venue's entry of data/site-facts.json, comparing the website's facts with ours.

    Args:
        target: The venue record from load_targets() / target_of().
        site: The site result from site_facts(), or None for a URL that was not fetched.
        kind: "site", "social", "aggregator" or "invalid".

    Returns:
        The entry, keys in a fixed order, absent keys meaning "not found".
    """
    entry: JsonObject = {"url": target["url"]}
    if site is None:
        entry["d"] = common.today()
        entry["kind"] = kind
        return entry
    key: str
    for key in ("final", "d", "http", "err", "robots"):
        if key in site:
            entry[key] = site[key]
    entry["kind"] = kind
    if site.get("http") in (404, 410):
        entry["review"] = "gone"
    facts: JsonObject = site.get("facts") or {}  # type: ignore[assignment]
    if not facts:
        for key in ("parked", "lastModified"):
            if key in site:
                entry[key] = site[key]
        return entry
    chosen: JsonObject
    ambiguous: bool
    chosen, ambiguous = choose_candidate(facts.get("candidates", []), str(target["street"]), str(target["postcode"]))  # type: ignore[arg-type]
    name: str = str(chosen.get("name") or facts.get("ogTitle") or "")
    if name:
        entry["name"] = name
    if facts.get("structured"):
        entry["ld"] = True
    if ambiguous:
        entry["ldMulti"] = True
    site_names: list[str] = [str(v) for v in (chosen.get("name"), facts.get("ogTitle"), facts.get("title")) if v]
    entry["nameAgree"] = name_agree(str(target["name"]), site_names, str(site.get("final") or target["url"]))
    street: str = str(chosen.get("street") or "")
    postcode: str = str(chosen.get("postcode") or "")
    address_ok: bool | str = address_agree(str(target["street"]), str(target["postcode"]), street, postcode) if street or postcode else UNKNOWN
    # Text facts (hours written in the page, dated notices) are only taken from a site that is this venue's: its name
    # is on the site, it is not a chain's list of shops, a page about another address or a parked domain.
    own_site: bool = not ambiguous and address_ok is not False and entry["nameAgree"] is True and not site.get("parked")
    site_week: Week | None = None
    if chosen.get("hoursWeek"):
        site_week = canonical_week([[(int(s[0]), int(s[1])) for s in day] for day in chosen["hoursWeek"]])  # type: ignore[union-attr, index]
        entry["hours"] = format_week(site_week)
        entry["hoursFrom"] = "ld"
        entry["hoursUrl"] = chosen.get("src") or site.get("final") or target["url"]
    elif facts.get("textWeek") and own_site and "hoursRaw" not in chosen:
        site_week = canonical_week([[(int(s[0]), int(s[1])) for s in day] for day in facts["textWeek"]])  # type: ignore[union-attr, index]
        entry["hours"] = format_week(site_week)
        entry["hoursFrom"] = "text"
        entry["hoursUrl"] = facts.get("textUrl") or site.get("final") or target["url"]
    elif "hoursRaw" in chosen:
        entry["hoursRaw"] = chosen["hoursRaw"]
    elif own_site and (facts.get("textHoursSeen") or facts.get("textAmbiguous")):
        entry["hoursText"] = "unreadable"
    if site_week is not None:
        ours: Week | None = parse_hours(str(target["hours"])) if target["hours"] else None
        if ours is None:
            entry["hoursAgree"] = UNKNOWN
        else:
            diff: list[str] = compare_weeks(ours, site_week)
            entry["hoursAgree"] = not diff
            if diff:
                entry["hoursDiff"] = diff  # type: ignore[assignment]
                if weeks_close(ours, site_week):
                    entry["hoursClose"] = True
    phones: list[str] = []
    phone_urls: list[str] = []
    tel_urls: list[str] = [str(u) for u in facts.get("telUrls", [])]  # type: ignore[union-attr]
    sources: list[tuple[str, str]] = [(str(p), str(chosen.get("src") or "")) for p in chosen.get("phones", [])]  # type: ignore[union-attr]
    index: int
    phone: str
    for index, phone in enumerate(facts.get("tels", [])):  # type: ignore[arg-type]
        sources.append((str(phone), tel_urls[index] if index < len(tel_urls) else ""))
    source: str
    for phone, source in sources:
        if phone_digits(phone) and phone_digits(phone) not in {phone_digits(p) for p in phones}:
            phones.append(phone)
            phone_urls.append(source or str(site.get("final") or target["url"]))
    if phones:
        entry["phone"] = phone_display(phones[0])
        entry["phoneUrl"] = phone_urls[0]
        ours_phones: set[str] = {phone_digits(p) for p in str(target["phone"]).split(";") if phone_digits(p)}
        site_phones: set[str] = {phone_digits(p) for p in phones}
        if not ours_phones:
            entry["phoneAgree"] = UNKNOWN
        else:
            agree: bool = bool(ours_phones & site_phones)
            entry["phoneAgree"] = agree if agree or len(site_phones) <= 3 else UNKNOWN
            if agree:
                position: int = next(i for i, p in enumerate(phones) if phone_digits(p) in ours_phones)
                entry["phone"] = phone_display(phones[position])
                entry["phoneUrl"] = phone_urls[position]
    if street or postcode:
        entry["address"] = clean(", ".join(part for part in (street, " ".join(p for p in (postcode, str(chosen.get("city") or "")) if p)) if part), 160)
        entry["addressAgree"] = address_ok
    if entry.get("addressAgree") is False:
        # The structured data describe another address (often a chain's head office or another branch):
        # its hours and phone are not compared with ours.
        if entry.get("hoursAgree") is False:
            entry["hoursAgree"] = UNKNOWN
            entry.pop("hoursDiff", None)
            entry.pop("hoursClose", None)
        if entry.get("phoneAgree") is False:
            entry["phoneAgree"] = UNKNOWN
    prefer: JsonObject = {}
    field: str
    for field in ("hours", "phone"):
        if entry.get(f"{field}Agree") is False:
            # Two different values: the newer source is preferred (the site's fetch day against the OSM check or
            # edit day); the app never shows both.
            prefer[field] = "site" if str(entry.get("d") or "") > str(target.get("osmDate") or "") else "osm"
    if prefer:
        entry["prefer"] = prefer
    if chosen.get("cuisine"):
        entry["cuisine"] = chosen["cuisine"]
    if chosen.get("price"):
        entry["price"] = chosen["price"]
    if facts.get("menu"):
        entry["menu"] = facts["menu"]
    entry["veg"] = {"words": facts.get("words", [])}
    notices: list[site_notices.Notice] = []
    if own_site:
        ours: str = common.fold(" ".join((str(target["name"]), str(target["street"]), str(target.get("commune") or ""))))
        raw_notices: list[site_notices.Notice] = [*chosen.get("specials", []), *facts.get("notices", [])]  # type: ignore[misc]
        # A notice about a named branch ("aligre : 31 décembre") is kept only when that name is ours.
        notice: site_notices.Notice
        for notice in raw_notices:
            place: str = str(notice.get("place") or "")
            if place and not all(re.search(rf"\b{re.escape(word)}\b", ours) for word in place.split()):
                continue
            notices.append({k: v for k, v in notice.items() if k != "place"})
        notices = site_notices.tidy_notices(notices)
    if notices:
        entry["notices"] = notices  # type: ignore[assignment]
    if facts.get("closed"):
        entry["closed"] = {"phrase": facts["closed"], "url": facts.get("closedUrl") or site.get("final") or target["url"]}
    if facts.get("moved"):
        entry["moved"] = {"phrase": facts["moved"], "url": facts.get("movedUrl") or site.get("final") or target["url"]}
    if site.get("parked"):
        entry["parked"] = site["parked"]
    if site.get("lastModified"):
        entry["lastModified"] = site["lastModified"]
    if facts.get("thin"):
        entry["thin"] = True
    if site.get("pages"):
        entry["pages"] = site["pages"]
    return entry


def zip_targets(entries: dict[str, JsonObject], targets: list[JsonObject]) -> list[tuple[JsonObject, JsonObject]]:
    """Pair each written entry with its venue record.

    Args:
        entries: The venue entries written, by id.
        targets: Every venue with a website.

    Returns:
        (entry, target) pairs for the targets that have an entry.
    """
    return [(entries[str(t["id"])], t) for t in targets if str(t["id"]) in entries]


def count(entries: dict[str, JsonObject], targets: list[JsonObject], remaining: int, minutes: float, requests: int) -> JsonObject:
    """Count what the run found, per venue.

    Args:
        entries: The venue entries written.
        targets: Every venue with a website.
        remaining: Venues not processed in this run (time budget).
        minutes: Wall time of the run.
        requests: Network requests made in this run (cache hits not counted).

    Returns:
        The counts block of the header.
    """
    values: list[JsonObject] = list(entries.values())
    errors: dict[str, int] = {}
    entry: JsonObject
    for entry in values:
        label: str = ""
        if entry.get("err"):
            label = str(entry["err"])
        elif isinstance(entry.get("http"), int) and int(entry["http"]) != 200:  # type: ignore[arg-type]
            label = f"http {entry['http']}"
        elif entry.get("http") == 200 and "veg" not in entry:
            label = "not html"
        if label:
            errors[label] = errors.get(label, 0) + 1
    fetched: list[JsonObject] = [e for e in values if "veg" in e]
    return {
        "venuesWithWebsite": len(targets),
        "osm": sum(1 for t in targets if t["source"] == "osm"),
        "newPlaces": sum(1 for t in targets if t["source"] == "overture"),
        "distinctUrls": len({str(t["url"]) for t in targets}),
        "processed": len(values),
        "remaining": remaining,
        "social": sum(1 for e in values if e.get("kind") == "social"),
        "aggregator": sum(1 for e in values if e.get("kind") == "aggregator"),
        "invalid": sum(1 for e in values if e.get("kind") == "invalid"),
        "robotsDisallow": sum(1 for e in values if e.get("robots") == "disallow"),
        "fetchedOk": len(fetched),
        "errors": dict(sorted(errors.items())),
        "structured": sum(1 for e in fetched if e.get("ld")),
        "hoursFound": sum(1 for e in fetched if "hours" in e),
        "hoursAgree": sum(1 for e in fetched if e.get("hoursAgree") is True),
        "hoursDisagree": sum(1 for e in fetched if e.get("hoursAgree") is False),
        "hoursClose": sum(1 for e in fetched if e.get("hoursClose")),
        "nameDisagree": sum(1 for e in fetched if e.get("nameAgree") is False),
        "hoursUnknown": sum(1 for e in fetched if e.get("hoursAgree") == UNKNOWN),
        "hoursUnreadable": sum(1 for e in fetched if "hoursRaw" in e),
        "phoneFound": sum(1 for e in fetched if "phone" in e),
        "phoneAgree": sum(1 for e in fetched if e.get("phoneAgree") is True),
        "phoneDisagree": sum(1 for e in fetched if e.get("phoneAgree") is False),
        "addressFound": sum(1 for e in fetched if "address" in e),
        "addressAgree": sum(1 for e in fetched if e.get("addressAgree") is True),
        "addressDisagree": sum(1 for e in fetched if e.get("addressAgree") is False),
        "menuLink": sum(1 for e in fetched if "menu" in e),
        "closedPhrase": sum(1 for e in fetched if "closed" in e),
        "parked": sum(1 for e in values if "parked" in e),
        "vegWords": sum(1 for e in fetched if e["veg"]["words"]),  # type: ignore[index]
        "thin": sum(1 for e in fetched if e.get("thin")),
        "hoursFromLd": sum(1 for e in fetched if e.get("hoursFrom") == "ld"),
        "hoursFromText": sum(1 for e in fetched if e.get("hoursFrom") == "text"),
        "hoursTextUnreadable": sum(1 for e in fetched if e.get("hoursText") == "unreadable"),
        "phoneDifferent": sum(1 for e in fetched if e.get("phoneAgree") is False),
        "phoneOnlySite": sum(1 for e, t in zip_targets(entries, targets) if "phone" in e and not t.get("phone")),
        "hoursOnlySite": sum(1 for e, t in zip_targets(entries, targets) if "hours" in e and not t.get("hours")),
        "noticeVenues": sum(1 for e in fetched if e.get("notices")),
        "notices": sum(len(e.get("notices", [])) for e in fetched),  # type: ignore[arg-type]
        "noticesCurrent": sum(1 for e in fetched for n in e.get("notices", []) if str(n.get("from") or "") <= common.today() <= str(n["to"])),  # type: ignore[union-attr, index]
        "noticesFuture": sum(1 for e in fetched for n in e.get("notices", []) if str(n.get("from") or "9") > common.today()),  # type: ignore[union-attr]
        "movedPhrase": sum(1 for e in fetched if "moved" in e),
        "gone": sum(1 for e in values if e.get("review") == "gone"),
        "setAside": sum(1 for e in values if e.get("kind") == "set-aside"),
        "requests": requests,
        "minutes": round(minutes, 1),
    }


def serve_extract() -> None:
    """Answer the server job's requests, one JSON object per line on stdin, one answer per line on stdout.

    Requests:
        {"op": "page", "url", "final", "status", "ctype", "date", "body": base64, "home": bool}
            -> {"summary": page_summary()} (facts only, never page text), or {"summary": null} when not HTML.
        {"op": "venue", "venue": <a venue of GET /api/venues>, "kind": "site", "site": {url, final?, d, http, err?,
            robots, lastModified?, parked?, pages: [summaries, home first]}} -> {"entry": venue_entry()}.
        {"op": "venue", "venue": ..., "kind": "social", "site": null} -> {"entry": the entry of a URL not fetched}.
        {"op": "classify", "url"} -> {"kind": "site" | "social" | "aggregator" | "invalid"}.
        Anything else -> {"error": "..."}.

    Args:
        None.

    Returns:
        None (stops at the end of stdin).
    """
    line: str
    for line in sys.stdin:
        answer: JsonObject
        try:
            request: JsonObject = json.loads(line)
            op: str = str(request.get("op") or "")
            if op == "page":
                page: Page = Page(
                    str(request["url"]), int(request.get("status") or 200), str(request.get("final") or request["url"]),  # type: ignore[arg-type]
                    str(request.get("ctype") or ""), "", base64.b64decode(str(request.get("body") or "")), "", str(request.get("date") or common.today()),
                )
                answer = {"summary": page_summary(page, bool(request.get("home"))) if page.is_html() else None}
            elif op == "classify":
                answer = {"kind": classify(str(request.get("url") or ""))}
            elif op == "venue" and request.get("site") is None:
                answer = {"entry": venue_entry(target_of(request["venue"]), None, str(request.get("kind") or "site"))}  # type: ignore[arg-type]
            elif op == "venue":
                site: JsonObject = dict(request["site"])  # type: ignore[arg-type]
                pages: list[JsonObject] = [p for p in site.pop("pages", []) if isinstance(p, dict)]  # type: ignore[union-attr]
                home_url: str = str(site.get("final") or site["url"])
                if pages:
                    merged: JsonObject
                    merged, _ = merge_pages(pages, home_url)
                    site["facts"] = merged
                    site["pages"] = len(pages)
                    if "parked" in merged and "parked" not in site:
                        site["parked"] = merged["parked"]
                if host_in(host_key(home_url), PARKED_HOSTS):
                    site["parked"] = "marketplace"
                target: JsonObject = target_of(request["venue"])  # type: ignore[arg-type]
                answer = {"entry": venue_entry(target, site, str(request.get("kind") or classify(str(target["url"]))))}
            else:
                answer = {"error": f"unknown op {op!r}"}
        except (KeyError, ValueError, TypeError) as error:
            answer = {"error": f"{type(error).__name__}: {error}"}
        sys.stdout.write(json.dumps(answer, ensure_ascii=False) + "\n")
        sys.stdout.flush()


def main() -> None:
    """Fetch every website within the time budget and write data/site-facts.json.

    Args:
        None (reads --minutes, --retry-errors, --offline, --limit, --extract from the command line).

    Returns:
        None.
    """
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--minutes", type=float, default=85.0, help="stop starting new hosts after this wall time")
    parser.add_argument("--retry-errors", action="store_true", help="fetch again cached network errors and 5xx")
    parser.add_argument("--offline", action="store_true", help="use the cache only")
    parser.add_argument("--limit", type=int, default=0, help="only the first N hosts (testing)")
    parser.add_argument("--extract", action="store_true", help="read pages and sites as JSON lines on stdin (server job)")
    args: argparse.Namespace = parser.parse_args()
    if args.extract:
        serve_extract()
        return
    started: float = time.monotonic()
    targets: list[JsonObject] = load_targets()
    fetcher: Fetcher = Fetcher(CACHE_DIR, offline=args.offline, retry_errors=args.retry_errors)
    hosts: dict[str, list[str]] = {}
    kinds: dict[str, str] = {}
    previous: JsonObject = common.read_json(OUT_PATH) if OUT_PATH.exists() else {}  # type: ignore[assignment]
    previous_venues: JsonObject = previous.get("venues") or {}  # type: ignore[assignment]
    set_aside: set[str] = set(SET_ASIDE) | {k for k, v in previous_venues.items() if isinstance(v, dict) and v.get("parked")}
    target: JsonObject
    for target in targets:
        url: str = str(target["url"])
        kinds[url] = classify(url)
        if str(target["id"]) in set_aside:
            kinds[url] = "set-aside"
            continue
        if kinds[url] == "site":
            urls: list[str] = hosts.setdefault(host_key(url), [])
            if url not in urls:
                urls.append(url)
    order: list[str] = list(hosts)
    if args.limit:
        order = order[: args.limit]
    sites: dict[str, JsonObject] = {}
    reviews: dict[str, JsonObject] = {}
    stop_at: float = started + args.minutes * 60
    done_hosts: list[int] = [0]

    def run_host(host: str) -> None:
        """Fetch every address of one host, in turn, unless the time budget is spent.

        Args:
            host: The host key.

        Returns:
            None.
        """
        if time.monotonic() > stop_at:
            return
        address: str
        for address in hosts[host]:
            try:
                result: tuple[JsonObject, JsonObject] = site_facts(fetcher, address)
            except Exception as error:  # noqa: BLE001 - one broken site must not stop the run
                print(f"  {address}: {type(error).__name__}: {error}", file=sys.stderr)
                result = ({"url": address, "d": common.today(), "http": 0, "err": "other", "robots": "unknown"}, {})
            with fetcher.lock:
                sites[address] = result[0]
                if result[1]:
                    reviews[address] = result[1]
        with fetcher.lock:
            done_hosts[0] += 1
            if done_hosts[0] % 25 == 0:
                print(f"{done_hosts[0]}/{len(order)} hosts, {fetcher.requests} requests, {(time.monotonic() - started) / 60:.1f} min", file=sys.stderr)

    with concurrent.futures.ThreadPoolExecutor(max_workers=WORKERS) as pool:
        list(pool.map(run_host, order))
    entries: dict[str, JsonObject] = {}
    remaining: int = 0
    review_out: dict[str, JsonObject] = {}
    for target in targets:
        url = str(target["url"])
        key: str = str(target["id"])
        if key in set_aside:
            entries[key] = {**venue_entry(target, None, "set-aside"), **{k: previous_venues[key][k] for k in ("parked",) if isinstance(previous_venues.get(key), dict) and k in previous_venues[key]}}  # type: ignore[index, operator]
        elif kinds[url] != "site":
            entries[key] = venue_entry(target, None, kinds[url])
        elif url in sites:
            entries[key] = venue_entry(target, sites[url], "site")
            if url in reviews or any(entries[key].get(f) is False for f in ("hoursAgree", "phoneAgree", "addressAgree", "nameAgree")) or entries[key].get("parked"):
                review_out[key] = {
                    "name": target["name"], "url": url, "ours": {"hours": target["hours"], "phone": target["phone"], "street": target["street"], "postcode": target["postcode"]},
                    "site": {k: entries[key].get(k) for k in ("final", "name", "hours", "phone", "address", "closed", "parked")},
                    **reviews.get(url, {}),
                }
        else:
            remaining += 1
    minutes: float = (time.monotonic() - started) / 60
    ordered: dict[str, JsonObject] = dict(sorted(entries.items()))
    output: JsonObject = {
        "meta": {
            "built": common.today(),
            "about": "Facts read from each venue's own website (no page text): see data/FRESHNESS.md, section site-facts.",
            "userAgent": USER_AGENT,
            "fetched": {
                "from": min((str(e["d"]) for e in ordered.values() if "http" in e), default=""),
                "to": max((str(e["d"]) for e in ordered.values() if "http" in e), default=""),
            },
            "counts": count(ordered, targets, remaining, minutes, fetcher.requests),
        },
        "venues": ordered,  # type: ignore[dict-item]
    }
    common.write_json(OUT_PATH, output)
    common.write_json(REVIEW_PATH, dict(sorted(review_out.items())))  # type: ignore[arg-type]
    print(json.dumps(output["meta"]["counts"], ensure_ascii=False))  # type: ignore[index]


if __name__ == "__main__":
    main()
