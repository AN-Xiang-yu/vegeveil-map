#!/usr/bin/env python3
"""Count the dishes on each venue's own menu, and those the menu itself labels vegan or vegetarian.

Input: the menu links that tools/freshness/site_facts.py found on the venues' own websites
(data/site-facts.json, key `menu`). Output: data/menu-counts.json, the file js/store.js reads
(cleanMenuCounts, eatCount).

- Only the venue's own site and the menu pages or PDFs it links to. Aggregators and social networks
  (site_facts.SOCIAL, site_facts.AGGREGATOR: TheFork, Deliveroo, Uber Eats, Google, Yelp, TripAdvisor,
  HappyCow, ...) are never fetched; nothing behind a login is read.
- The polite fetcher of site_facts.py: robots.txt first (agent token "VeggieMapPrototype"), a generic
  User-Agent, one request at a time per host and at least GAP_S seconds between two, a timeout, raw
  responses cached outside the repository (MENUS_CACHE, default the scratchpad's menus/ folder).
- HTML pages and text PDFs (pdftotext) are read; a menu that is only images is skipped and counted.
- A dish is a line with a name and a price (or a name followed by a price on its own line); each priced
  item counts once (a size or a variant with its own price is its own item; the same name at the same price
  once). Drinks, supplements, set menus and formulas ("formule", "menu midi", "entrée + plat", "pour 2
  personnes", "plat du jour") are not dishes: the dishes a set menu lists are counted when they are priced
  on their own, the set menu itself never. Section titles are never dishes. Event menus (fêtes, Noël ...)
  and another country's menu of a chain are skipped.
- Edible dishes: only what the menu says (a V / VG / vegan / végétarien / végétalien mark on the dish,
  "(V, GF)"-style codes, an icon whose alt / title / class says so, or a vegan or vegetarian section), or
  every dish when OpenStreetMap tags the whole venue vegan-only or vegetarian-only. Nothing is guessed from
  dish names or ingredients. "Option vegan", "version végé sur demande" or "vinaigrette vegan" is not a
  label; a bare V / VG needs a legend on the page; a label on a dish named with meat or fish is dropped
  (it belongs to the neighbouring dish). A veg-only venue whose menu names 2+ meat or fish dishes and says
  vegan / vegetarian fewer than twice is not trusted as veg-only.
- A menu without one labelled dish at a venue that is not veg-only gets no edible count: it is written
  under `unlabelled` (total dishes only), which the app does not read, so its pin stays unknown, not 0.
- Fewer than MIN_DISHES dishes, or more than MAX_DISHES, is not taken as a menu.

Stored per venue: dishes, veg (labelled vegetarian, not vegan), vegan, url, d (YYYY-MM-DD), by
("labels" or "veg-only venue"). Never page text, prices or e-mail addresses.

    python3 -I tools/freshness/menu_counts.py [--offline] [--minutes 40] [--sample 20] [--only n123,n456] [--dry-run]
"""

import argparse
import concurrent.futures
import html.parser
import json
import os
import pathlib
import random
import re
import subprocess
import sys
import tempfile
import time
import urllib.parse

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import common  # noqa: E402
import site_facts  # noqa: E402

type JsonValue = common.JsonValue
type JsonObject = common.JsonObject

OUT_PATH: pathlib.Path = common.ROOT / "data" / "menu-counts.json"
FACTS_PATH: pathlib.Path = common.ROOT / "data" / "site-facts.json"
CACHE_DIR: pathlib.Path = pathlib.Path(os.environ.get("MENUS_CACHE", "/tmp/claude-0/s/950301982500/scratchpad/menus/cache"))
GAP_S: float = 1.0
WORKERS: int = 6
MAX_PDFS: int = 3
MAX_BYTES: int = 8_000_000
MIN_DISHES: int = 5
FOREIGN: re.Pattern[str] = re.compile(r"^/(?:us|uk|gb|be|ch|ca|nl|de|es|it|en-us|en-gb|en-ca|fr-be|fr-ch|fr-ca)(?:/|$)")
EVENT_MENU: re.Pattern[str] = re.compile(r"fetes|noel|reveillon|valentin|nouvel[-_ ]an|christmas|new[-_ ]year|paques|easter")
MAX_DISHES: int = 300

# Venues set aside by hand after the site-facts run (parked domains, gambling redirects, a closure).
SKIP_IDS: frozenset[str] = frozenset({
    "n2137887738", "n257540843", "n8929354420", "n10814083788", "n10971402245", "n11165833429", "n1440251000",
    "ovt:7262a01d-9579-4ed7-8852-00938629ef17", "n3435006721",
})

# A price: "12 €", "12,50€", "€12", "12€50", "12.50 EUR". Group "euro" means a euro sign or word was seen.
EURO_PRICE: re.Pattern[str] = re.compile(
    r"(?<![\d.,])(?:\d{1,3}(?:[.,]\d{1,2})?\s*(?:€|eur\b|euros?\b)(?:\s?\d{2}\b)?|€\s*\d{1,3}(?:[.,]\d{1,2})?)", re.I
)
DECIMAL_PRICE: re.Pattern[str] = re.compile(r"(?<![\d.,/:])\d{1,3}[.,]\d{1,2}(?![\d.,%/:])")
TRAILING_NUMBER: re.Pattern[str] = re.compile(r"(?:\.{2,}|…|\s\|\s?|\s{2,}|\s[-–]\s|\s/\s)(\d{1,3})\s*$")
ONLY_NUMBER: re.Pattern[str] = re.compile(r"^\s*(?:\d{1,3}(?:[.,]\d{1,2})?)\s*$")

DRINK_HEADING: re.Pattern[str] = re.compile(
    r"^(?:nos |les |la |le |our |carte des |la carte des )?(?:boissons?|drinks?|beverages?|vins?|wines?|bieres?|beers?"
    r"|cocktails?|mocktails?|softs?|soft drinks|sodas?|jus|juices?|smoothies?|cafes?|coffees?|thes?|teas?|infusions?"
    r"|hot drinks|cold drinks|aperitifs?|digestifs?|champagnes?|spiritueux|alcools?|whiskys?|whiskies|rhums?|eaux?"
    r"|waters?|sirops?|bar|la cave|bulles|kombuchas?|limonades?|milkshakes?|lattes?|chocolats? chauds?|rouges?|blancs?"
    r"|roses?|cidres?|sakes?|liqueurs?|boissons chaudes|boissons fraiches|a boire|to drink|happy hour|moelleux|liquoreux"
    r"|petillants?|effervescents?|bordeaux|bourgognes?|loire|rhone|alsace|languedoc|magnums?|vins? au verre)\b"
)
DRINK_NAME: re.Pattern[str] = re.compile(
    r"^(?:coca|cola|pepsi|orangina|perrier|evian|badoit|vittel|san pellegrino|schweppes|ice tea|fanta|sprite|limonade"
    r"|espresso|expresso|ristretto|cappuccino|latte|cafe(?! gourmand)|the |the$|tisane|infusion|chocolat chaud|jus "
    r"|smoothie|milk ?shake|biere|vin |wine|beer|cocktail|mojito|spritz|kombucha|soda|eau |eau$|champagne|whisky|rhum"
    r"|vodka|gin |ricard|pastis|cidre|kir |prosecco|sirop|diabolo|chai |matcha latte|flat white|americano|mocha"
    r"|macchiato|frappe|frappuccino|lassi|ginger beer|tonic|virgin |lait chaud|thes?\b|cotes? d|chateau|domaine|aop|igp"
    r"|cremant|chablis|sancerre|bourgogne|bordeaux|pinot|chardonnay|sauvignon|merlot|syrah|grenache|riesling)"
)
DRINK_WORD: re.Pattern[str] = re.compile(
    r"\b(?:boissons?|drinks?|beverages?|vins?|wines?|bieres?|beers?|cocktails?|mocktails?|softs?|sodas?|jus|juices?"
    r"|cafes?|coffees?|thes?|teas?|aperitifs?|apero|digestifs?|champagnes?|spiritueux|alcools?|boire|pressions?"
    r"|kombuchas?|limonades?|smoothies?|milkshakes?|slush(?:ie|y)s?)\b"
)
VOLUME: re.Pattern[str] = re.compile(r"\b\d+(?:[.,]\d+)?\s?(?:cl|ml|l)\b|\d(?:[.,]\d)?\s?°|\b(?:ipa|pale ale|lager|stout|blonde|ambree|brune|blanche)\b|\b(?:bouteille|verre|pichet|carafe|pinte|bottle|glass|magnum)\b")
NOT_A_DISH: re.Pattern[str] = re.compile(
    r"^(?:\+|supplements?\b|suppl?\b|extras?\b|options?\b|sauces?\b|formules?\b|menus? (?:midi|du jour|du midi|enfants?|kids?"
    r"|degustation|decouverte|dejeuner|diner|du soir|express|etudiants?|signature|complet|unique|a \d)|menu$|plat du jour"
    r"|dessert du jour|entree du jour|suggestion|ardoise|offre|forfait|tarif|prix|total)"
    r"|livraison|delivery|minimum|commande|carte cadeau|gift|prix nets|service compris|\btaxes?\b|\btva\b|happy hour"
    r"|offert|reduction|remise|frais de|ticket|par personne|per person|\bpers\.?\b|\bpp\b|privatis|evenement|traiteur"
    r"|reservation|=|\bsupplements?\b|\bsupp\b|\bau choix\b|\ben supplement\b|\bmenu \d|livre|\bbon d|abonnement|\bcarte\b.*\bpaiement|\bcb\b|cheque"
)

SHARED: re.Pattern[str] = re.compile(r"\b(?:entree|plat|dessert|boisson|starter|main)s? ?(?:\+|&|/|-|et|ou|and|or) ?(?:entree|plat|dessert|boisson|cafe)|\bmenu\b|course menu|jours feries|full table|reveillon|new year|saint[- ]valentin|\bnoel\b|\bpour \d+ ?(?:a \d+ )?(?:personnes?|pers\b)|\bfor \d+ (?:people|persons?)\b")
GENERIC: re.Pattern[str] = re.compile(
    r"^(?:(?:le|la|les|un|une|nos|notre) )?(?:plats?|entrees?|desserts?|boissons?|menus?|cartes?|petit|grand|moyen|small"
    r"|medium|large|indisponible|unavailable|des|midi|soir|midi et soir|lundi|mardi|mercredi|jeudi|vendredi|samedi"
    r"|dimanche)$|^\d+ ?(?:ou \d+ ?)?(?:pcs?|pieces?|pers)$"
)
FORMULA_HEADING: re.Pattern[str] = re.compile(
    r"^(?:nos |les |le |la |notre )?(?:formules?\b|menus? (?:midi|du midi|du jour|enfants?|kids?|degustation|decouverte"
    r"|dejeuner|diner|du soir|express|etudiants?|en semaine|de la semaine|midi en semaine|signature))"
)
UI_WORDS: re.Pattern[str] = re.compile(
    r"^(?:select|selectionner|choisir|choose|ajouter(?: au panier)?|add(?: to cart)?|commander|order(?: now)?|voir(?: plus)?"
    r"|details?|en savoir plus|read more|more|plus|personnaliser|customi[sz]e|nouveau|new|best ?seller|populaire|epuise"
    r"|sold out|indisponible|[-+x×]|\d+)$"
)

TAG_ONLY: re.Pattern[str] = re.compile(
    r"^\W*(?:\(?(?:v|vg|ve)\)?\W*)?(?:vegetarien(?:ne)?s?|vegan[e]?s?|vegetalien(?:ne)?s?|vegetarian|veggie)\W*$"
)

# Meat and fish words: a "veg-only" venue whose menu names such dishes is not trusted as veg-only (OSM may be wrong,
# or the page may be another branch's). Only used to refuse the veg-only shortcut, never to label a dish.
MEAT: re.Pattern[str] = re.compile(
    r"\b(?:poulet|boeuf|bœuf|agneau|porc|jambon|saumon|thon|crevettes?|gambas|canard|veau|bacon|chorizo|lardons?|poissons?"
    r"|viandes?|saucisses?|merguez|kebab|chicken|beef|pork|lamb|ham|salmon|tuna|shrimps?|prawns?|fish|anchois|cabillaud"
    r"|daurade|calamars?|poulpe|moules|huitres|foie gras|magret|dinde|soujouk|pastrami|pasterma|bresaola|prosciutto"
    r"|speck|coppa|mortadelle|pepperoni|sardines?|maquereau|anguille|surimi|steak|entrecote|bavette|tartare de|escargots)\b"
)
VEG_ANALOGUE: re.Pattern[str] = re.compile(r"vegan|vegetal|veggie|vege|facon|style|like|sans viande|meatless|beyond|soja|tofu|seitan|jackfruit")

# Labels written by the menu. Bare V / VG markers count only when the page explains them (LEGEND).
VEGAN_WORD: re.Pattern[str] = re.compile(r"\b(?:vegan[eao]?s?|vegetalien(?:ne)?s?|100 ?% vegetal[e]?|plant[- ]based)\b")
VEG_WORD: re.Pattern[str] = re.compile(r"\b(?:vegetarien(?:ne)?s?|vegetarian[ao]?s?|vegetarian|veggie|vege)\b")
VEGAN_MARK: re.Pattern[str] = re.compile(r"[(\[]\s*(?:vg|ve|vgn|v\+|vegan)\s*[)\]]|\[\[vegan\]\]")
VEG_MARK: re.Pattern[str] = re.compile(r"[(\[]\s*(?:v|veg)\s*[)\]]|\[\[veg\]\]")
CODES: re.Pattern[str] = re.compile(r"[(\[]\s*((?:[a-z+]{1,4}\s*[,/;+]\s*)+[a-z+]{1,4})\s*[)\]]")
BARE_VEGAN: re.Pattern[str] = re.compile(r"(?:^|\s)(?:vg|vgn|ve)(?:\s*$|\s+(?=\d|€))")
BARE_VEG: re.Pattern[str] = re.compile(r"(?:^|\s)v(?:\s*$|\s+(?=\d|€))")
LEGEND: re.Pattern[str] = re.compile(
    r"(?:^|[\s(\[])(?:v|vg|ve|vgn)\s*[)\]]?\s*[:=\-–]\s*(?:plats? )?(?:vegetarien|vegan|vegetalien|vegetarian)"
    r"|(?:vegetarien|vegan|vegetalien|vegetarian)[^a-z]{0,6}[:=\-–(]\s*(?:v|vg|ve)\b"
)
PART_LABEL: re.Pattern[str] = re.compile(
    r"\b(?:vinaigrette|sauce|mayo|mayonnaise|creme|fromage|cheese|lait|beurre|bun|pain|dressing|glace|chantilly|aioli"
    r"|pesto|bouillon|jus)s? (?:100 ?% )?(?:vegan[eao]?s?|vegetal[e]?s?|vegetalien(?:ne)?s?|vegetarien(?:ne)?s?|veggie|vege)\b"
)
NOT_A_LABEL: re.Pattern[str] = re.compile(
    r"(?:option|version|possible|sur demande|on request|available|disponible|alternative|declinable|adaptable|au choix"
    r"|\+ ?\d|supplement|sans supplement|or vegan|ou vegan|ou vege)"
)


# ---------------------------------------------------------------------------
# Reading a page into lines


class MenuParser(html.parser.HTMLParser):
    """Turn an HTML page into visible text lines, with diet icons as [[vegan]] / [[veg]] marks, and collect links."""

    HIDDEN: tuple[str, ...] = ("script", "style", "noscript", "template", "select", "head", "iframe")
    BLOCK: tuple[str, ...] = (
        "p", "div", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "table", "section", "article", "br", "dt",
        "dd", "header", "footer", "main", "aside", "figure", "figcaption", "blockquote", "form", "nav", "hr", "tbody",
    )
    ICON_TAGS: tuple[str, ...] = ("img", "i", "span", "svg", "abbr", "small", "sup", "em", "use", "title")
    VOID: tuple[str, ...] = ("img", "br", "hr", "meta", "link", "input", "source", "use", "wbr", "area", "base", "col", "embed")

    def __init__(self) -> None:
        """Start empty.

        Args:
            None.

        Returns:
            None.
        """
        super().__init__(convert_charrefs=True)
        self.lines: list[tuple[str, bool]] = []
        self.links: list[tuple[str, str]] = []
        self.images: int = 0
        self.parts: list[str] = []
        self.hidden: int = 0
        self.heading: int = 0
        self.nav: int = 0
        self.href: str | None = None
        self.anchor: list[str] = []

    def flush(self) -> None:
        """End the current line.

        Args:
            None.

        Returns:
            None.
        """
        text: str = re.sub(r"\s+", " ", "".join(self.parts)).strip()
        self.parts = []
        if text and not self.nav:
            self.lines.append((text, self.heading > 0))

    def icon(self, tag: str, found: dict[str, str]) -> None:
        """Write a diet mark when an icon's alt, title, aria-label or class says vegan or vegetarian.

        Args:
            tag: The tag name.
            found: Its attributes.

        Returns:
            None.
        """
        words: str = common.fold(" ".join(found.get(key, "") for key in ("alt", "title", "aria-label", "class", "data-original-title", "href")))
        words = words.replace("-", " ").replace("_", " ")
        if not words.strip() or len(words) > 160:
            return
        if re.search(r"\b(?:vegan|vegetalien|plant based)\b", words):
            self.parts.append(" [[vegan]] ")
        elif re.search(r"\b(?:vegetarien|vegetarian|veggie)\b", words):
            self.parts.append(" [[veg]] ")

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        """Read an opening tag.

        Args:
            tag: Tag name, lower case.
            attrs: Its attributes.

        Returns:
            None.
        """
        found: dict[str, str] = {name.lower(): (value or "") for name, value in attrs}
        if tag in self.HIDDEN:
            self.hidden += 1
            return
        if self.hidden:
            return
        if tag in self.BLOCK:
            self.flush()
        if tag in ("h1", "h2", "h3", "h4", "h5", "h6"):
            self.heading += 1
        if tag == "nav":
            self.nav += 1
        if tag == "img":
            self.images += 1
        if tag in self.ICON_TAGS:
            self.icon(tag, found)
        if tag == "a" and found.get("href"):
            self.href = found["href"]
            self.anchor = []

    def handle_endtag(self, tag: str) -> None:
        """Read a closing tag.

        Args:
            tag: Tag name, lower case.

        Returns:
            None.
        """
        if tag in self.HIDDEN:
            self.hidden = max(0, self.hidden - 1)
            return
        if self.hidden:
            return
        if tag in ("td", "th"):
            self.parts.append(" | ")
        if tag in self.BLOCK:
            self.flush()
        if tag in ("h1", "h2", "h3", "h4", "h5", "h6"):
            self.heading = max(0, self.heading - 1)
        if tag == "nav":
            self.nav = max(0, self.nav - 1)
        if tag == "a" and self.href is not None:
            self.links.append((self.href, " ".join(self.anchor)))
            self.href = None

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        """Read a self-closing tag.

        Args:
            tag: Tag name, lower case.
            attrs: Its attributes.

        Returns:
            None.
        """
        self.handle_starttag(tag, attrs)
        if tag not in self.VOID:
            self.handle_endtag(tag)

    def handle_data(self, data: str) -> None:
        """Keep visible text.

        Args:
            data: Text between tags.

        Returns:
            None.
        """
        if self.hidden:
            return
        self.parts.append(data)
        if self.href is not None:
            self.anchor.append(data)


def html_lines(text: str) -> MenuParser:
    """Read an HTML page into lines.

    Args:
        text: The page as text.

    Returns:
        The filled parser (lines, links, number of images).
    """
    parser: MenuParser = MenuParser()
    try:
        parser.feed(text)
        parser.close()
    except (AssertionError, ValueError, IndexError):
        pass
    parser.flush()
    return parser


def pdf_lines(body: bytes) -> list[tuple[str, bool]] | None:
    """Read a text PDF into lines with pdftotext -layout; columns far apart become separate lines.

    Args:
        body: The PDF bytes (untrusted; written to a temporary file and only read by pdftotext).

    Returns:
        The lines (none are headings by markup), or None when pdftotext is missing or fails.
    """
    with tempfile.TemporaryDirectory(prefix="menu-pdf-") as folder:
        path: pathlib.Path = pathlib.Path(folder) / "menu.pdf"
        path.write_bytes(body)
        try:
            done: subprocess.CompletedProcess[bytes] = subprocess.run(
                ["pdftotext", "-layout", "-enc", "UTF-8", "-l", "20", str(path), "-"], capture_output=True, timeout=60, check=False
            )
        except (OSError, subprocess.TimeoutExpired):
            return None
    if done.returncode != 0:
        return None
    lines: list[tuple[str, bool]] = []
    raw: str
    for raw in done.stdout.decode("utf-8", "replace").replace("\f", "\n").splitlines():
        segment: str
        row: list[str] = []
        segment: str
        for segment in re.split(r"\s{4,}", raw.strip()):
            segment = re.sub(r"\s+", " ", segment).strip()
            if not segment:
                continue
            if row and price_kind(common.fold(segment), True)[0] == "only" and price_kind(common.fold(row[-1]), True)[0] == "":
                row[-1] = f"{row[-1]} {segment}"
            else:
                row.append(segment)
        lines.extend((part, False) for part in row)
    return lines


# ---------------------------------------------------------------------------
# Counting dishes


def price_kind(text: str, euro_page: bool, integers_ok: bool = True) -> tuple[str, str]:
    """Find the price of a line and the name before it.

    Args:
        text: One line, accent-folded and lower case.
        euro_page: The page writes its prices with a euro sign (then a bare integer after a name is not a price).
        integers_ok: A line that is only a whole number (1 to 150) can be a price.

    Returns:
        ("only", "") for a line that is only a price, ("dish", name) for a name followed by a price, ("", "")
        for a line without a price.
    """
    plain: str = re.sub(r"\[\[(?:vegan|veg)\]\]", " ", text).strip(" |-–—.:")
    if ONLY_NUMBER.match(plain) or re.fullmatch(EURO_PRICE.pattern + r"(?:\s*[/|-]\s*" + EURO_PRICE.pattern + r")*", plain, re.I):
        if not EURO_PRICE.search(plain) and not DECIMAL_PRICE.search(plain):
            value: int = int(re.sub(r"\D", "", plain) or 0)
            return ("only", "") if integers_ok and 1 <= value <= 150 else ("", "")
        return ("only", "")
    plain = re.sub(r"\+\s?(?:\d{1,3}(?:[.,]\d{1,2})?\s?(?:€|eur\b|euros?\b)?|€\s?\d{1,3}(?:[.,]\d{1,2})?)", " ", plain)
    match: re.Match[str] | None = EURO_PRICE.search(plain) or DECIMAL_PRICE.search(plain)
    if match is None and not euro_page:
        match = TRAILING_NUMBER.search(plain)
        if match is not None and not 1 <= int(match.group(1)) <= 150:
            match = None
    if match is None:
        return ("", "")
    name: str = plain[: match.start()].strip(" |-–—.:…·")
    if not name:
        rest: str = EURO_PRICE.sub(" ", DECIMAL_PRICE.sub(" ", plain[match.end():])).strip(" |-–—.:…·")
        name = rest
    return ("dish", name)


def good_name(name: str) -> bool:
    """Tell whether text before a price can be a dish name.

    Args:
        name: Accent-folded text.

    Returns:
        True for 3+ letters with a word of 3+ letters, at most 18 words, few digits (not a phone number or an
        address).
    """
    letters: int = len(re.findall(r"[a-z]", name))
    words: int = len(name.split())
    digits: int = len(re.findall(r"\d", name))
    return letters >= 3 and words <= 18 and digits <= 4 and bool(re.search(r"[^\W\d_]{3}", name))


def is_capitals(raw: str) -> bool:
    """Tell whether a line is written in capitals.

    Args:
        raw: The line as written.

    Returns:
        True when it has 3+ letters, all upper case.
    """
    letters: str = re.sub(r"[^A-Za-zÀ-ÿ]", "", raw)
    return len(letters) >= 3 and letters.upper() == letters


def styled_names(lines: list[tuple[str, bool]], kinds: list[tuple[str, str]]) -> bool:
    """Tell whether a page writes its dish names as headings or in capitals, each with its price on a later line.

    Args:
        lines: The menu lines (text, inside a heading tag).
        kinds: price_kind() of every line.

    Returns:
        True when at least 3 lines are only a price and 60 % of them have a heading or capitals line among the three
        lines before (then such a line can be a dish name; otherwise it is always a section title).
    """
    alone: list[int] = [i for i, kind in enumerate(kinds) if kind[0] == "only"]
    styled: int = sum(1 for i in alone if any(j >= 0 and (lines[j][1] or is_capitals(lines[j][0])) for j in (i - 1, i - 2, i - 3)))
    return len(alone) >= 3 and styled >= 0.6 * len(alone)


def names_dish(lines: list[tuple[str, bool]], kinds: list[tuple[str, str]], index: int) -> bool:
    """Tell whether a line without a price is a dish name whose price comes on a later line of its own.

    Args:
        lines: The menu lines (text, inside a heading tag).
        kinds: price_kind() of every line.
        index: The line to look at.

    Returns:
        True when the next line is not itself a heading or in capitals and, within the next 4 lines and before
        another heading tag, the first priced line is only a price.
    """
    j: int
    for j in range(index + 1, min(index + 5, len(lines))):
        if kinds[j][0]:
            return kinds[j][0] == "only"
        if lines[j][1] or (j == index + 1 and is_capitals(lines[j][0])):
            return False
    return False


def heading_of(text: str, marked: bool, next_only_price: bool, raw: str) -> str:
    """Say whether a line without a price is a section title, and of which kind.

    Args:
        text: The accent-folded line.
        marked: The line is inside an HTML heading tag.
        next_only_price: names_dish() says the line is a dish name (then it is not a title, unless it names drinks).
        raw: The line as written (for capitals).

    Returns:
        "drink", "formula" (a set menu: its lines are not dishes), "vegan", "veg", "food", or "" when the line is not a
        section title.
    """
    words: list[str] = text.split()
    if not words or len(words) > 6 or len(text) > 50 or "," in text:
        return ""
    capitals: bool = is_capitals(raw)
    if not (marked or capitals or DRINK_HEADING.match(text)):
        return ""
    bare: str = text.strip(" -–—:*")
    named: bool = words[0] in ("cafe", "bar", "the", "le", "la") and len(words) > 1 and len(DRINK_WORD.findall(text)) < 2
    if not named and (DRINK_HEADING.match(bare) or (len(words) <= 4 and DRINK_WORD.search(text))):
        return "drink"
    if next_only_price:
        return ""
    if FORMULA_HEADING.match(bare):
        return "formula"
    if NOT_A_LABEL.search(text):
        return "food"
    if VEGAN_WORD.search(text):
        return "vegan"
    if VEG_WORD.search(text):
        return "veg"
    return "food"


def label_of(text: str, legend: bool) -> str:
    """Read the diet label the menu writes in a dish's lines.

    Args:
        text: The dish's name line and its description, accent-folded, lower case.
        legend: The page explains bare V / VG markers.

    Returns:
        "vegan", "veg" or "".
    """
    codes: set[str] = {code.strip() for group in CODES.findall(text) for code in re.split(r"[,/;+]", group)}
    if VEGAN_MARK.search(text) or codes & {"vg", "ve", "vgn", "v+", "vegan"} or (legend and BARE_VEGAN.search(text)):
        return "vegan"
    if VEG_MARK.search(text) or codes & {"v", "veg"} or (legend and BARE_VEG.search(text)):
        return "veg"
    cleaned: str = PART_LABEL.sub(" ", text)
    hit: re.Match[str] | None
    for hit in list(VEGAN_WORD.finditer(cleaned)) + list(VEG_WORD.finditer(cleaned)):
        window: str = cleaned[max(0, hit.start() - 25): hit.end() + 25]
        if NOT_A_LABEL.search(window):
            cleaned = cleaned.replace(hit.group(0), " ")
    if VEGAN_WORD.search(cleaned):
        return "vegan"
    if VEG_WORD.search(cleaned):
        return "veg"
    return ""


def count_dishes(lines: list[tuple[str, bool]]) -> JsonObject:
    """Count the dishes of a menu and those it labels vegan or vegetarian.

    Args:
        lines: (text, inside a heading tag) per visible line, in reading order.

    Returns:
        {dishes, veg, vegan, meaty (dishes named with meat or fish), claims (vegan or vegetarian words anywhere on
        the menu), labelled (any label or diet section seen), legend,
        drinks (lines skipped as drinks),
        names and tags (each dish's folded name and label, for checks only, never stored)}.
    """
    folded: list[str] = [common.fold(text) for text, _ in lines]
    joined: str = "\n".join(folded)
    euro_page: bool = len(EURO_PRICE.findall(joined)) >= 3
    legend: bool = any(
        not NOT_A_LABEL.search(joined[max(0, hit.start() - 30): hit.end() + 30]) for hit in LEGEND.finditer(joined)
    )
    whole: list[int] = [int(text.strip(" |-–—.:")) for text in folded if re.fullmatch(r"\d{1,3}", text.strip(" |-–—.:"))]
    integers_ok: bool = len(whole) >= 5 and len(set(whole)) >= 3 and sorted(whole)[len(whole) // 2] >= 4
    kinds: list[tuple[str, str]] = [price_kind(text, euro_page, integers_ok) for text in folded]
    caps_names: bool = styled_names(lines, kinds)
    section: str = "food"
    found: dict[str, str] = {}
    labelled: bool = False
    drinks: int = 0
    pending: list[int] = []
    fresh: bool = False
    index: int
    for index in range(len(lines)):
        text: str = folded[index]
        kind: str = kinds[index][0]
        if kind == "" and UI_WORDS.match(text.strip(" |-–—.:")):
            continue
        if kind == "":
            title: str = heading_of(text, lines[index][1], caps_names and names_dish(lines, kinds, index), lines[index][0])
            if title:
                if not (title == "food" and section == "drink" and fresh):
                    section = title
                fresh = True
                labelled = labelled or title in ("vegan", "veg")
                pending = []
                continue
            pending.append(index)
            continue
        fresh = False
        name: str
        block: list[int]
        if kind == "dish":
            name = kinds[index][1]
            block = [index]
            if index + 1 < len(lines) and kinds[index + 1][0] == "" and not TAG_ONLY.match(folded[index + 1]) and not heading_of(
                folded[index + 1], lines[index + 1][1], caps_names and names_dish(lines, kinds, index + 1), lines[index + 1][0]
            ):
                block.append(index + 1)
            pending = []
        else:
            if not pending:
                continue
            first: int = next((i for i in reversed(pending) if lines[i][1] or is_capitals(lines[i][0])), pending[0])
            name = folded[first]
            block = [i for i in pending if i >= first] + [index]
            pending = []
        name = re.sub(r"\[\[(?:vegan|veg)\]\]", " ", name).strip()
        if not good_name(name) or NOT_A_DISH.search(name) or SHARED.search(name) or SHARED.search(text) or GENERIC.match(name):
            continue
        if section == "formula":
            continue
        if section == "drink" or VOLUME.search(name) or DRINK_NAME.match(name):
            drinks += 1
            continue
        label: str = label_of(" ".join(folded[i] for i in block), legend)
        if not label and section in ("vegan", "veg"):
            label = section
        if label and MEAT.search(name) and not VEG_ANALOGUE.search(name):
            label = ""
        labelled = labelled or bool(label)
        price: str = re.sub(r"\D", "", text[len(name):] if kind == "dish" else text)[:8]
        key: str = re.sub(r"\W+", " ", name).strip() + "|" + price
        if not found.get(key):
            found[key] = label
    labels: list[str] = list(found.values())
    meaty: int = sum(1 for key in found if MEAT.search(key) and not VEG_ANALOGUE.search(key))
    claims: int = len(VEGAN_WORD.findall(joined)) + len(VEG_WORD.findall(joined))
    return {
        "meaty": meaty, "claims": claims,
        "dishes": len(found), "vegan": labels.count("vegan"), "veg": labels.count("veg"), "labelled": labelled or legend,
        "legend": legend, "drinks": drinks, "names": [key.split("|")[0] for key in found],  # type: ignore[dict-item]
        "tags": labels,  # type: ignore[dict-item]
    }


# ---------------------------------------------------------------------------
# Fetching one menu


def is_pdf(page: site_facts.Page) -> bool:
    """Tell whether a fetched page is a PDF.

    Args:
        page: The page.

    Returns:
        True for a PDF content type or body.
    """
    return page.status == 200 and ("pdf" in page.ctype.lower() or page.body[:5] == b"%PDF-")


def pdf_links(base: str, links: list[tuple[str, str]]) -> list[str]:
    """Pick the food menu PDFs a menu page links to (not drinks, allergens or aggregators).

    Args:
        base: The page's final URL.
        links: (href, anchor text) pairs.

    Returns:
        At most MAX_PDFS absolute URLs.
    """
    chosen: list[str] = []
    href: str
    anchor: str
    for href, anchor in links:
        url: str = urllib.parse.urljoin(base, href.strip()).split("#", 1)[0]
        path: str = common.fold(urllib.parse.unquote(urllib.parse.urlsplit(url).path))
        if not path.endswith(".pdf") or url in chosen or site_facts.classify(url) != "site":
            continue
        words: str = f"{path} {common.fold(anchor)}"
        if re.search(r"vin|wine|boisson|drink|cocktail|bar|allerg|cgv|mention|recrut|job|privat|traiteur|groupe|event", words):
            continue
        chosen.append(url)
    return chosen[:MAX_PDFS]


def read_menu(fetcher: site_facts.Fetcher, url: str) -> JsonObject:
    """Fetch a menu address and count its dishes: an HTML page, a PDF, or the PDFs an HTML page links to.

    Args:
        fetcher: The polite fetcher.
        url: The menu address.

    Returns:
        {status: "ok" | a reason to skip, url (where the dishes were read), d, kind ("html" | "pdf"), and the
        count_dishes() fields when status is "ok"}.
    """
    if site_facts.classify(url) != "site":
        return {"status": "aggregator or social"}
    if EVENT_MENU.search(common.fold(urllib.parse.unquote(url))):
        return {"status": "event menu (fetes, Noel, ...)"}
    if FOREIGN.match(urllib.parse.urlsplit(url).path.lower()):
        return {"status": "another country's menu"}
    if not fetcher.allowed(url):
        return {"status": "robots"}
    page: site_facts.Page = fetcher.get(url)
    if page.error or page.status != 200:
        return {"status": f"fetch {page.error or page.status}"}
    if is_pdf(page):
        lines: list[tuple[str, bool]] | None = pdf_lines(page.body)
        if lines is None:
            return {"status": "pdf unreadable"}
        if sum(len(text) for text, _ in lines) < 80:
            return {"status": "image-only pdf"}
        result: JsonObject = count_dishes(lines)
        result.update({"url": page.final, "d": page.date, "kind": "pdf"})
        result["status"] = "ok" if int(result["dishes"]) >= MIN_DISHES else "no dish list"  # type: ignore[arg-type]
        return result
    if not page.is_html():
        return {"status": f"content {page.ctype.split(';')[0] or 'unknown'}"}
    parsed: MenuParser = html_lines(site_facts.decode(page))
    found: JsonObject = count_dishes(parsed.lines)
    found.update({"url": page.final, "d": page.date, "kind": "html"})
    if int(found["dishes"]) >= MIN_DISHES:  # type: ignore[arg-type]
        found["status"] = "ok"
        return found
    best: JsonObject | None = None
    merged: list[tuple[str, bool]] = []
    pdf_url: str
    pdfs: list[str] = pdf_links(page.final, parsed.links)
    for pdf_url in pdfs:
        if not fetcher.allowed(pdf_url):
            continue
        pdf_page: site_facts.Page = fetcher.get(pdf_url)
        if not is_pdf(pdf_page):
            continue
        pdf_text: list[tuple[str, bool]] | None = pdf_lines(pdf_page.body)
        if pdf_text and sum(len(text) for text, _ in pdf_text) >= 80:
            merged.extend(pdf_text + [("", True)])
            if best is None:
                best = {"url": pdf_page.final, "d": pdf_page.date}
    if best is not None:
        result = count_dishes(merged)
        result.update({"url": best["url"] if len(pdfs) == 1 else page.final, "d": best["d"], "kind": "pdf"})
        result["status"] = "ok" if int(result["dishes"]) >= MIN_DISHES else "no dish list"  # type: ignore[arg-type]
        return result
    text_size: int = sum(len(text) for text, _ in parsed.lines)
    if pdfs:
        found["status"] = "image-only pdf"
    elif parsed.images >= 2 and text_size < 3000:
        found["status"] = "image-only or script menu"
    else:
        found["status"] = "no dish list"
    return found


# ---------------------------------------------------------------------------
# The run


def load_targets() -> list[JsonObject]:
    """List the venues whose own site has a menu link, minus those set aside by hand or by site-facts flags.

    Args:
        None.

    Returns:
        Records {id, menu, diet ("vegan" | "vegetarian" | "") , skip (reason or "")}.
    """
    facts: JsonObject = common.read_json(FACTS_PATH)  # type: ignore[assignment]
    osm: dict[str, JsonObject] = {str(v["id"]): v for v in common.osm_venues()}
    targets: list[JsonObject] = []
    venue_id: str
    entry: JsonObject
    for venue_id, entry in facts["venues"].items():  # type: ignore[union-attr]
        if not entry.get("menu"):
            continue
        skip: str = ""
        if venue_id in SKIP_IDS:
            skip = "set aside by hand (parked, gambling redirect or closed)"
        elif entry.get("parked") or entry.get("closed"):
            skip = "site parked or closure notice"
        elif entry.get("nameAgree") is False:
            skip = "site name does not match the venue"
        venue: JsonObject = osm.get(venue_id, {})
        kind: str = str(venue.get("kind") or "")
        diet: str = kind if kind in ("vegan", "vegetarian") else ""
        targets.append({"id": venue_id, "menu": str(entry["menu"]), "diet": diet, "skip": skip})
    targets.sort(key=lambda t: str(t["id"]))
    return targets


def entry_of(target: JsonObject, menu: JsonObject) -> tuple[str, JsonObject]:
    """Turn a counted menu into the stored entry: labelled counts, a veg-only venue, or unlabelled.

    A venue tagged veg-only whose menu names 2 or more meat or fish dishes and says vegan or vegetarian fewer than
    twice is not counted as veg-only (the tag or the page is wrong, often another branch's menu): its labels decide.

    Args:
        target: The venue record of load_targets().
        menu: What read_menu() gave, status "ok".

    Returns:
        ("venues", entry) or ("unlabelled", entry); entry keys dishes, veg, vegan, url, d, by (no text, no prices).
    """
    dishes: int = int(menu["dishes"])  # type: ignore[arg-type]
    vegan: int = int(menu["vegan"])  # type: ignore[arg-type]
    veg: int = int(menu["veg"])  # type: ignore[arg-type]
    url: str = str(menu["url"])[:300]
    day: str = str(menu["d"])
    if int(menu.get("meaty", 0)) >= 2 and int(menu.get("claims", 0)) < 2:  # type: ignore[arg-type]
        target = dict(target, diet="")
    if target["diet"] == "vegan":
        return ("venues", {"dishes": dishes, "veg": 0, "vegan": dishes, "url": url, "d": day, "by": "veg-only venue"})
    if target["diet"] == "vegetarian":
        return ("venues", {"dishes": dishes, "veg": dishes - vegan, "vegan": vegan, "url": url, "d": day, "by": "veg-only venue"})
    if menu["labelled"] and vegan + veg > 0:
        return ("venues", {"dishes": dishes, "veg": veg, "vegan": vegan, "url": url, "d": day, "by": "labels"})
    return ("unlabelled", {"dishes": dishes, "url": url, "d": day})


def main() -> None:
    """Fetch and count every menu, print a sample, and write data/menu-counts.json.

    Args:
        None (reads --offline, --minutes, --sample, --only, --dry-run from the command line).

    Returns:
        None.
    """
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--offline", action="store_true", help="use the cache only")
    parser.add_argument("--minutes", type=float, default=40.0, help="stop starting new venues after this wall time")
    parser.add_argument("--sample", type=int, default=20, help="print this many counted venues")
    parser.add_argument("--only", default="", help="comma-separated venue ids; print their dish names; do not write")
    parser.add_argument("--dry-run", action="store_true", help="do not write the file")
    args: argparse.Namespace = parser.parse_args()
    site_facts.MAX_BYTES = MAX_BYTES
    started: float = time.monotonic()
    targets: list[JsonObject] = load_targets()
    only: set[str] = {part.strip() for part in args.only.split(",") if part.strip()}
    if only:
        targets = [t for t in targets if t["id"] in only]
    fetcher: site_facts.Fetcher = site_facts.Fetcher(CACHE_DIR, offline=args.offline, gap=GAP_S)
    results: dict[str, JsonObject] = {}

    def run(target: JsonObject) -> None:
        """Read one venue's menu unless it is set aside or the time budget is spent.

        Args:
            target: The venue record.

        Returns:
            None.
        """
        if target["skip"]:
            results[str(target["id"])] = {"status": str(target["skip"])}
            return
        if time.monotonic() - started > args.minutes * 60:
            results[str(target["id"])] = {"status": "time budget"}
            return
        try:
            results[str(target["id"])] = read_menu(fetcher, str(target["menu"]))
        except Exception as error:  # noqa: BLE001 - one broken menu must not stop the run
            results[str(target["id"])] = {"status": f"error {type(error).__name__}"}

    ordered: list[JsonObject] = sorted(targets, key=lambda t: site_facts.host_key(str(t["menu"])))
    with concurrent.futures.ThreadPoolExecutor(max_workers=WORKERS) as pool:
        list(pool.map(run, ordered))
    out: dict[str, dict[str, JsonObject]] = {"venues": {}, "unlabelled": {}}
    skipped: dict[str, int] = {}
    target: JsonObject
    for target in targets:
        menu: JsonObject = results[str(target["id"])]
        status: str = str(menu.get("status"))
        if status == "ok" and int(menu["dishes"]) > MAX_DISHES:  # type: ignore[arg-type]
            status = "too many lines to be one menu"
        if status != "ok":
            skipped[status] = skipped.get(status, 0) + 1
            continue
        key: str
        entry: JsonObject
        key, entry = entry_of(target, menu)
        out[key][str(target["id"])] = entry
        if only:
            print(target["id"], json.dumps(entry, ensure_ascii=False), "legend" if menu["legend"] else "")
            name: str
            for name in menu["names"]:  # type: ignore[union-attr]
                print("   ", name[:80])
    by: dict[str, int] = {}
    entry_value: JsonObject
    for entry_value in out["venues"].values():
        by[str(entry_value["by"])] = by.get(str(entry_value["by"]), 0) + 1
    print(f"menu links {len(targets)}; counted with labels or veg-only {len(out['venues'])} {by}; unlabelled {len(out['unlabelled'])}")
    print("skipped:", json.dumps(dict(sorted(skipped.items(), key=lambda kv: -kv[1])), ensure_ascii=False))
    print(f"requests {fetcher.requests}, {(time.monotonic() - started) / 60:.1f} min")
    rng: random.Random = random.Random(7)
    sample_ids: list[str] = sorted(rng.sample(sorted(out["venues"]), min(args.sample, len(out["venues"]))))
    sample_id: str
    for sample_id in sample_ids:
        print(" ", sample_id, json.dumps(out["venues"][sample_id], ensure_ascii=False))
    if only or args.dry_run:
        return
    days: list[str] = sorted({str(e["d"]) for part in out.values() for e in part.values()})
    common.write_json(OUT_PATH, {
        "header": {
            "date": days[-1] if days else common.today(),
            "method": (
                "每家店只按它自己官网上的菜单数（tools/freshness/menu_counts.py）：dishes 是菜单上有名字、有价格的菜品"
                "（不含饮料、加料、套餐和今日菜），veg 是菜单标注素食（不含纯素）的，vegan 是菜单标注纯素的；by 是 labels"
                "（只按菜单上的 V / VG / vegan / végétarien 等标注或素食栏目）或 veg-only venue（OpenStreetMap 标为全素或全蛋奶素"
                "的店，全部菜品都算）；url 是那一页菜单，d 是数的日期（YYYY-MM-DD）。菜单上没有任何标注、店也不是全素的，"
                "只记菜品总数在 unlabelled 里，不给能吃几道。不逐道核对忌口。见 data/FRESHNESS.md。"
            ),
            "source": "各店官网的菜单页或菜单 PDF（每条记录的 url）",
        },
        "venues": dict(sorted(out["venues"].items())),
        "unlabelled": dict(sorted(out["unlabelled"].items())),
    })
    print(f"wrote {OUT_PATH}")


if __name__ == "__main__":
    main()
