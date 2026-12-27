# Freshness checks (`data/freshness.json`)

`data/freshness.json` adds dated, sourced checks to the OpenStreetMap venues in
`data/osm-venues.json`, and lists vegan and vegetarian places that Overture Maps knows
but the OSM file does not. It never changes `osm-venues.json`; the map decides what to
show. Every value is copied from a named public source or computed from one (a
distance, a yes/no keyword test); nothing is guessed.

Built on 2026-12-26 by the tools in `tools/freshness/` (see "How to rebuild").

## Sources and licences

| Id | Source | Licence | Date used |
| --- | --- | --- | --- |
| `overture` | Overture Maps Foundation, places theme, release `2026-11-18.0`, read anonymously from `s3://overturemaps-us-west-2/release/2026-11-18.0/theme=places/type=place/*` ([docs](https://docs.overturemaps.org/)) | The release is CDLA-Permissive-2.0 ([text](https://cdla.dev/permissive-2-0/)); rows whose sources include Foursquare are Apache-2.0. Each row records its own source datasets (`src`) and their licences (`lic`) so credits can be shown per place. No CC0 row is in this extract. | release 2026-11-18, queried 2026-12-26 |
| `sirene` | Base Sirene (INSEE), via the API Recherche d'entreprises, `https://recherche-entreprises.api.gouv.fr/search` (DINUM; free, no key) | Licence Ouverte / Open Licence 2.0 (Etalab) | queried 2026-12-26 |
| `alimconfiance` | Alim'confiance, results of official food-hygiene inspections (DGAL, ministère de l'Agriculture), [dataset](https://dgal.opendatasoft.com/explore/dataset/export_alimconfiance/), JSON export filtered to departements 75, 92, 93, 94 | Licence Ouverte (Etalab), as stated on the dataset page | export extracted 2026-12-26 |
| `websites` | The venues' own websites, only the URL in the OSM `website` tag | Nothing is copied: only facts (HTTP status, date, whether keywords appear) | fetched 2026-12-26 |
| `site-facts` | The venues' own websites (OSM `website` and Overture `website`), home page plus at most 2 pages; written to `data/site-facts.json` | Only facts (structured hours, phone, address, menu URL, keywords, closure and parked signals) | fetched 2026-12-27 |

Overture rows in this extract came from these source datasets (a row can have several):
BrightQuery (CDLA-Permissive-2.0), meta (CDLA-Permissive-2.0), Foursquare (Apache-2.0),
Uberall (CDLA-Permissive-2.0), plus Overture's own conflation record.

Suggested credit lines: "© Overture Maps Foundation (overturemaps.org), CDLA-Permissive-2.0;
includes Foursquare data (Apache-2.0)", "INSEE, base Sirene, via recherche-entreprises.api.gouv.fr,
Licence Ouverte 2.0", "Alim'confiance, ministère de l'Agriculture (DGAL), Licence Ouverte".

Not used, on purpose: HappyCow, Google, Yelp, TripAdvisor, TheFork or any other aggregator
(their hosts are skipped even when they appear in an OSM `website` tag).

## File layout and keys

```
{
  "meta": {"built", "about", "sources": [{id, name, url, date, licence, credit, ...}], "counts": {...}},
  "venues": {"<OSM id as in osm-venues.json, e.g. n123>": {ov?, se?, hy?, web?, checked}},
  "newPlaces": [{id, name, lon, lat, kindHint, overture, addr?, postcode?, city?, website?, se?, hy?, checked}]
}
```

A venue appears under `venues` only when at least one check found something. Absent keys
mean "not found or not checked", never "false". `checked` is the build date.

`ov` (and `overture` in `newPlaces`), from Overture:

| Key | Meaning |
| --- | --- |
| `id` | Overture place id (GERS id) |
| `conf` | Overture confidence, 0 to 1, two decimals (only rows >= 0.6 are kept) |
| `st` | Overture `operating_status`: `open`, `temporarily_closed`, or `unknown` when Overture gives none (permanently closed rows are dropped) |
| `src` | Source dataset names, for credits |
| `lic` | Licences of those sources |
| `upd` | Latest source update date in the row (a dataset refresh date, not proof the place was seen open) |
| `m` | `venues` only: `strong` (same normalised name, <= 60 m) or `fuzzy` (close name, <= 120 m; <= 25 m when one name only contains the other) |
| `d` | `venues` only: distance in metres between the OSM and Overture points |

`newPlaces`: `id` is `ovt:` + the Overture id; `kindHint` is `vegan` or `vegetarian` from Overture's
taxonomy (`vegan_restaurant` / `vegetarian_restaurant`), a hint only; `addr`, `postcode`, `city`,
`website` are Overture's first address and website.

`se`, from Sirene:

| Key | Meaning |
| --- | --- |
| `siret` | The matched establishment's SIRET |
| `st` | `A` the establishment is open in the register, `F` it is closed (fermé) |
| `closed` | Closure date, only with `F` |
| `conf` | `high`: close name + same postcode + same address (house number and street word, or <= 80 m by the register's coordinates); `medium`: close name + same postcode only |
| `edAfter` | `true` when `st` is `F` but the OSM record was edited after the closure date: the place may have been taken over by a company with another name |

No name is stored from Sirene. Sole traders' establishments are named after a person, so
company names are compared in memory and never written, not even to the scratch files.

`hy`, from Alim'confiance (latest published inspection):

| Key | Meaning |
| --- | --- |
| `d` | Inspection date |
| `lvl` | Published synthesis level: `Très satisfaisant`, `Satisfaisant`, `A améliorer`, `A corriger de manière urgente` |
| `by` | `siret` (via the Sirene match) or `name` (close name within 60 m, 25 m for containment, or same name within 120 m; nearest wins) |

`web`, from the venue's own website:

| Key | Meaning |
| --- | --- |
| `url` | The URL from OSM |
| `d` | Date fetched |
| `http` | HTTP status; `0` means the host could not be reached |
| `robots` | `disallow` when robots.txt forbids the page (then nothing else was fetched) |
| `kw` | Whether any keyword appears in the visible text (only with `http` 200 and HTML) |
| `words` | Which keywords: `vegan`, `végétalien`, `végétarien`, `vegetarian`, `plant-based`, `végé`, `sans viande` (matched without accents; `vegan` also matches `vegane`, `veganes`) |
| `thin` | Under 200 characters of visible text (often a page drawn by JavaScript): `kw: false` means little there |

## Method

1. **Overture** (`tools/freshness/overture.py`, DuckDB). Box lon 2.14 to 2.62, lat 48.70 to 49.01;
   taxonomy primary or alternates containing `vegan` or `vegetarian`; dropped: `permanently_closed`,
   confidence < 0.6, unnamed, and new places whose postcode is outside 75/92/93/94. Each kept row is
   matched to the OSM venues by normalised name (accents, punctuation and generic words such as
   "restaurant", "le", "café" removed) and distance; the best pairs are assigned one-to-one, a second
   Overture row for an already-matched OSM venue is counted as a duplicate.
2. **Sirene** (`tools/freshness/sirene.py`). One search per venue, `q` = folded name, `code_postal` =
   OSM postcode (or the arrondissement's) / Overture postcode. Accepted only with a close name AND the
   same postcode; address agreement raises the confidence. When an open and a closed establishment
   both match, the open one wins. At most 4 requests started per second, back-off on 429.
3. **Alim'confiance** (`tools/freshness/hygiene.py`). One export download; SIRET first, then name and
   distance against the geocoded point.
4. **Websites** (`tools/freshness/websites.py`). robots.txt first (`urllib.robotparser`, agent token
   `veggie-map-prototype`; 401/403 = disallow), then the one page, 10 s timeout, at most 2 MB, one
   request per second, User-Agent `veggie-map-prototype/0.1 (research)`. One page per host: venues
   sharing the same URL share the result; other URLs on an already-visited host are skipped. Vegan and
   vegetarian venues first, then those with options, by id; capped at 300 sites.

## Counts (build of 2026-12-26)

- Overture: 241 rows extracted, 195 kept (9 permanently closed, 37 under 0.6 confidence or unnamed,
  5 outside Paris/92/93/94 dropped). **70 matched** to OSM venues (59 strong, 11 fuzzy), 1 duplicate,
  **119 new places** (80 `open`, 39 status unknown).
- Sirene: 629 venues queried (all 117 vegan/vegetarian OSM venues, the 119 new places, and an even
  sample of 400 of the 1 602 "options" venues; 1 202 options venues skipped; 7 had no postcode).
  425 matched (350 high, the rest medium). **62 matched establishments are closed** in the register:
  28 OSM venues (23 of them edited in OSM after the closure date, so probably taken over) and
  34 new Overture places.
- Alim'confiance: 9 720 inspections in 75/92/93/94; **255 hygiene dates found** (253 OSM venues,
  2 new places; 47 by SIRET, 208 by name). Oldest 2025-12-30: the dataset only keeps about a year.
- Websites: 857 OSM venues have a website; **300 sites fetched** covering 309 venues; 248 answered
  200, 14 HTTP errors, 30 unreachable, 7 disallowed by robots.txt; keywords found on 98 sites;
  21 pages thin. Skipped: 429 over the 300 cap, 95 on an already-visited host, 24 aggregator or
  social-network URLs.

## Limits

- A Sirene `F` means the *registration* that matches is closed, not that the place is: restaurants
  often change company and keep their sign, and the new company may be registered under another
  name that the search does not find. Treat `F` as "worth re-checking", especially with `edAfter`
  or `conf: medium` (medium matches include very old closures, back to the 1980s). Sirene was run
  with an earlier version of the name comparison (before trade words such as "poissonnerie" stopped
  counting as containment); its rules also require the postcode, so the effect is small.
- Sirene covers only a sample of the "options" venues (see counts); `tools/freshness/sirene.py`
  resumes, so running it again without `--limit` checks the rest.
- Many connections to the Sirene API through this environment's network proxy were reset; every
  request was retried until it answered (no venue was finally left unqueried).
- Alim'confiance publishes inspections for one year only, and many restaurants have none in that
  window; no `hy` does not mean "never inspected".
- Name + distance matching can still pair two neighbours with similar names. Distances and match
  type are stored so the map can be stricter.
- A keyword test is not a menu check. `kw: true` says a word appears somewhere on the page (it can be
  "no vegan options"); `kw: false` on a single home page proves little. 30 hosts could not be reached
  (dead domains, or 502 / resets from this environment's network proxy); they are recorded with `http: 0`.
- Overture `kindHint` comes from Overture's taxonomy, which is itself derived from its sources; new
  places are candidates to verify, not facts to publish as vegan.

## Facts from the venues' own websites (`data/site-facts.json`)

Built on 2026-12-27 by `tools/freshness/site_facts.py` (standard library only). A separate file, so the
map can read it without touching `freshness.json`; the earlier `web` block of `freshness.json`
(keywords only, 300 sites) is left as it was.

### Method

- Every venue with a website: the OSM `website` tag (1 088 venues) and the Overture `website` of the
  new places (105), 1 193 venues, 1 168 distinct URLs, 961 hosts (after removing social and aggregator URLs).
- Social networks and aggregators are never fetched: Facebook, Instagram, Linktree, X/Twitter, TikTok,
  YouTube, LinkedIn, WhatsApp (`kind: "social"`), TripAdvisor, TheFork / LaFourchette, Uber Eats, Deliveroo,
  Google (Maps, `business.site`, `goo.gl`), HappyCow, Yelp, Just Eat, Zenchef, SevenRooms, PagesJaunes and
  similar (`kind: "aggregator"`). Their entry has only `url`, `d`, `kind`.
- For the others: the URL we have (the home page) plus at most 2 pages of the same site whose link looks
  like hours / contact / info (`horaires`, `contact`, `infos`, `accès`, ...) or menu (`carte`, `menu`).
  Nothing else is followed. PDFs and images are never fetched (a menu PDF is recorded as a link only).
- Politeness: robots.txt first for every host (and for every host a redirect leads to); one request at a
  time per host and at least 2 s between two requests to the same host (more when robots.txt asks for a
  Crawl-delay, up to 30 s); at most 6 hosts at a time; 15 s timeout; at most 2 MB read; at most 5 redirects;
  a retry only after a connection reset or proxy error. User-Agent `VeggieMapPrototype/0.1 (+contact on
  request)`, nothing about the person running it.
- Raw responses are cached outside the repository (`$SITEFACTS_CACHE`, default
  `/tmp/claude-0/s/950301982500/scratchpad/sitefacts/cache/`); the cache is untrusted data, only ever
  parsed as text. A rerun reads the cache and makes no request (`--retry-errors` fetches again only the
  network errors and 5xx, `--offline` never touches the network, `--minutes` stops starting new hosts after a
  time budget; vegan / vegetarian venues and new places go first).

### robots.txt policy

`urllib.robotparser` with the agent token `VeggieMapPrototype` (a group for that token wins over `*`). 401 or
403 on robots.txt means "disallow everything"; 404 or no answer means "allowed" (as robotparser does); a
robots.txt answered with an HTML page is treated as missing. A disallowed page is not fetched, and a
redirect into a disallowed page stops there (`err: "robots-redirect"`). `robots` in each entry is `allow`,
`missing`, `unreachable` or `disallow`.

### What is stored, per venue (keys in this order; absent means "not found")

| Key | Meaning |
| --- | --- |
| `url` | Our website value |
| `final` | The URL after redirects, when different |
| `d` | Date of the fetch (from the cache, so a rebuild keeps the real date) |
| `http` | HTTP status of the home page; `0` no answer |
| `err` | Kind of failure: `dns`, `tls`, `timeout`, `reset`, `refused`, `proxy` (the environment's proxy answered 502, usually a dead domain), `redirects` (more than 5, or a loop), `robots-redirect`, `other` |
| `robots` | See above |
| `kind` | `site`, `social`, `aggregator`, `invalid` |
| `name` | The business name from JSON-LD, else og:title |
| `nameAgree` | Whether our name (a word of 3+ letters, or the whole name) appears in the site's name, og:title, `<title>` or host. `false` is a strong sign the domain now belongs to someone else |
| `ld` | The site has schema.org JSON-LD or microdata for a Restaurant / LocalBusiness / Organization |
| `ldMulti` | The structured data list several places at different addresses (a chain's page) and none is ours: nothing structured was used |
| `hours` | Opening hours from `openingHoursSpecification` or `openingHours`, written in the OSM `opening_hours` form `js/osm-hours.js` reads (days with the same hours grouped, spans past midnight joined, `00:00`-`00:00` read as closed, one-day special dates left out) |
| `hoursAgree` | `true` / `false` / `"unknown"` (we have no readable hours, or the site's address is not ours). Compared week against week after both are parsed with the same rules as the app (the Python parser gives the same result as `parseHours()` on all 1 650 OSM values) |
| `hoursDiff` | With `false`: the days that differ (`Mo` ... `Su`) |
| `hoursClose` | With `false`: same days and number of spans, every time within 30 minutes |
| `hoursRaw` | Structured hours text that could not be read (then no `hours`) |
| `phone` | A French number from the structured data or a `tel:` link, as `+33 X XX XX XX XX` (ours when it is among them). Foreign numbers and placeholders such as `01 23 45 67 89` are ignored |
| `phoneAgree` | `true` when one of the site's numbers is ours; `false` when the site has 1 to 3 numbers and none is ours; `"unknown"` otherwise (no number of ours, a directory page, or the site's address is not ours) |
| `address` | Street, postcode and city from the structured data |
| `addressAgree` | Postcode and street (house number range and street words, spelling variants such as "La Fayette" / "Lafayette" or "St" / "Saint" accepted) against ours; `"unknown"` when nothing can be compared (`75000` is not a postcode) |
| `cuisine`, `price` | `servesCuisine` (at most 6) and `priceRange` |
| `menu` | The structured menu URL, else the first link that looks like a menu (URL only; links to aggregators left out) |
| `veg.words` | Vegan / vegetarian keywords found on the pages read, same list as the `web` block |
| `closed.phrase` | An explicit closure notice in the visible text: `fermé définitivement`, `définitivement fermé`, `fermeture définitive`, `nous avons fermé`, `a fermé ses portes`, `permanently closed`, `closed permanently`, `we have closed`, `closed our doors` |
| `parked` | `for sale`, `à vendre`, `placeholder`, `expired` (text of a parked or for-sale page), `parking service` (scripts of a parking provider), `marketplace` (redirected to Sedo, Dan, Afternic ...) |
| `lastModified` | The Last-Modified header (often the time of serving, not of an edit) |
| `thin` | Under 200 characters of visible text on the home page (often drawn by JavaScript) |
| `pages` | Pages read on that site (1 to 3) |

Not stored: any page text, e-mail addresses (removed from every stored value), people's names (only the
business name, address, phone, hours, cuisine, price and menu fields of the structured data are read;
`founder`, `employee`, `author`, `email` are never read), images.

The header `meta` has the build date, the User-Agent, the range of fetch dates and `counts`
(`requests` and `minutes` are those of the latest invocation; 0 when it was rebuilt from the cache).

### Counts (run of 2026-12-27)

- 1 193 venues with a website (1 088 OSM: 62 vegan, 33 vegetarian, 993 with options; 105 new places).
  30 social and 12 aggregator URLs, not fetched; 50 disallowed by robots.txt; **902 home pages read**.
- Failures (per venue): proxy 502 57, DNS 33, TLS 29, reset 12, timeout 7, redirects 4, robots-redirect 2,
  other 2; HTTP 404 36, 503 5, 403 4, 500 2, 429 2, and one each of 202, 410, 520, 525.
- Structured data on 431 venues. Hours found for 214: 74 agree with ours, 110 differ (25 of them only by up
  to 30 minutes), 30 cannot be compared, 5 unreadable. Phone found for 469: 346 agree, 29 differ. Address
  found for 306: 255 agree, 31 differ (mostly a chain's head office or another branch).
- Menu link for 664 venues; vegan / vegetarian words on 397; thin pages 62.
- **2 closure phrases** (to verify by hand): n3435006721 Zia ("zia is permanently closed", ziaparis.com);
  n9748958012 Café de la Maison du Zéro Déchet ("l'ancien local ... est fermé définitivement": the *old*
  address closed, the place moved: a false alarm for the venue, but our address may be the old one).
- **3 parked domains**: n2137887738 Mando's (mandos.fr, for sale), n257540843 Doppio (doppio.paris, Sedo),
  n8929354420 Pizza Delambre (pizzadelambre.com, Sedo).
- **20 sites whose name does not match**. 5 now redirect to online-gambling pages (the domain changed
  hands): n10814083788 Les Œillets, n10971402245 Maker Jeûneurs, n11165833429 Sweet Rawmance,
  n1440251000 Jovia, ovt:7262a01d-9579-4ed7-8852-00938629ef17 Michele; ovt:de86e3a3-cab2-44dc-be67-2a44908f1ac5
  Café Pinson points to an unrelated magazine. The others are mostly a group's or a neighbour's site.
- Run time: 28.4 minutes for the full pass (3 935 requests), then 5.5 minutes for one `--retry-errors`
  pass (536 requests). Nothing is left to fetch.

### Limits

- Structured data say what the site's owner (or the site builder's template) wrote, which can be as stale as
  OSM: a disagreement says "one of the two is wrong", not which one. Most hour differences are real
  differences of a few days or a lunch service, a few are template data (a site claiming 24/7).
- Hours are read only from structured data, never from free text, so most small sites give none.
- Chains: the home page often describes the brand or another branch. Several places at different addresses
  are matched by address; a single place at another address gives `addressAgree: false`, and its hours and
  phone are then not compared.
- Closure phrases are found anywhere in the visible text and can be about another address, a past
  closure or a holiday; they must be checked by hand before being shown.
- Pages drawn by JavaScript show little (`thin`); nothing is executed. Sites that refuse robots, answer
  403 / 429 or cannot be reached through this environment's proxy (57 answered 502) have no facts.
- No crawling: hours or phone on a page that is not the home page, a link named like hours / contact /
  info, or a menu link are not seen.

## Menu counts from the venues' own menus (`data/menu-counts.json`)

Built on 2026-12-27 by `tools/freshness/menu_counts.py` (standard library plus the `pdftotext` program of
poppler-utils), from the 664 menu links of `data/site-facts.json`. This is the file `js/store.js` reads for
the number inside a real venue's pin (`cleanMenuCounts`, `eatCount`).

### Source

Only each venue's own menu page, or a menu PDF that page links to (up to 3 food PDFs; wine lists,
allergen sheets and aggregator links are not followed). Never TheFork, Deliveroo, Uber Eats, Google,
Yelp, TripAdvisor, HappyCow or another aggregator; nothing behind a login. Same polite fetcher as
`site_facts.py`: robots.txt first, the generic User-Agent `VeggieMapPrototype/0.1 (+contact on request)`,
one request at a time per host and at least 1 s between two, 15 s timeout, at most 8 MB per file. Raw
downloads are cached outside the repository (`$MENUS_CACHE`, default
`/tmp/claude-0/s/950301982500/scratchpad/menus/cache/`), untrusted, only parsed as text. Venues set aside
after the site-facts review are skipped: the parked domains, the five gambling redirects, Zia (closure
notice), and sites whose name does not match the venue.

### Method

- **Dishes** (`dishes`): lines of the menu with a name and a price, or a name whose price stands on its
  own line. Each priced item counts once (a variant with its own price is its own item; the same name at
  the same price is counted once). Not counted: drinks (drink sections, volumes such as `33 cl`, drink
  names), supplements and extras, set menus and formulas (`formule`, `menu midi`, `entrée + plat`, `pour 2
  personnes`, `plat du jour`, a set-menu section), section titles, notes (`prix nets`, delivery, gift
  cards), ordering-widget words. Drinks are left out at cafés too: the app's unit is a dish.
- **Edible** (`vegan`, `veg` = vegetarian but not vegan): only what the menu says. A `V` / `VG` mark in
  brackets or in a code list such as `(V, GL)`, a bare `V` / `VG` only when the page has a legend for it,
  the words vegan / végétalien / végétarien / veggie / végé on the dish, an icon whose alt, title or class
  says so, or a vegan or vegetarian section. Never guessed from ingredients. Not labels: `option vegan`,
  `version végé sur demande`, `vinaigrette vegan`; a label on a dish named with meat or fish is dropped
  (layout put it next to the wrong dish). `by: "labels"`.
- **Veg-only venues**: when OpenStreetMap tags the venue `diet:vegan=only`, every dish counts as vegan;
  `diet:vegetarian=only`, every dish counts as vegetarian (the labelled vegan ones as vegan).
  `by: "veg-only venue"`. A veg-only venue whose menu names two or more meat or fish dishes and says
  vegan / vegetarian fewer than twice is not trusted as veg-only (one menu turned out to be another
  branch's); its labels decide.
- **Unknown stays unknown**: a menu with no labelled dish at a venue that is not veg-only is written
  under `unlabelled` with its dish total only. The app does not read that key, so the pin shows no number
  (not 0). Fewer than 5 or more than 300 dishes is not taken as a menu.
- Stored per venue: `dishes`, `veg`, `vegan`, `url` (the page or PDF counted), `d` (fetch day), `by`.
  Never page text, dish names, prices or e-mail addresses.

### Counts (run of 2026-12-27)

- 664 menu links: **152 venues counted** (130 by labels, 22 veg-only venues), **123 unlabelled** (dish
  total only, no edible count).
- Skipped 389: no dish list on the page 150 (mostly a page that is not the menu, or a menu written as
  free text), image-only or script-drawn menu 148, image-only PDF 32, unreadable PDF 7, HTTP 404 18,
  robots.txt 8, site name does not match 8, network errors 9 (reset 4, 429 3, 402 1, other 1), an image
  instead of a page 3, event menu 3, another country's menu 2, set aside by hand 1.
- Hand check: 11 menus compared line by line with the counted dishes. Two exact (Le Potager de
  Charlotte 14, Slow Family 11), the others within about 10 % (Sabay-oi 53, Délices de Beyrouth 40,
  Riz-Riz 19, Kapunka 24, Noowok 91, Sonny's 37, Big Mamma East 44, Nido 37 for about 34 because three
  sauces count, Tomiki 134 for about 148 because numbered combos without a name are dropped). Labels
  matched the marks on the five labelled menus checked (Slow Family 10 vegan, Sabay-oi 8 végé, Big Mamma
  East 25 V, Kapunka 11 (v), Tomiki 4 végétarien). A pass over all 130 labelled venues found about 10 with
  one label on the wrong dish before the meat-or-fish rule was added; expect a few left, mostly one dish
  off on a menu. One vegetarian-only venue (Qasti, n11554707414) links a menu full of lamb and chicken: it
  is now counted by its labels, and its OSM tag should be checked.

### Limits

- A count says what the menu page held on its day; menus change with the seasons. Chains often link one
  shared menu (Daïmant, Le Pain Quotidien): each branch gets that menu.
- Several sites link only part of the menu (for example the galettes page of a crêperie).
- Menus drawn by JavaScript, images and scanned PDFs are not read (no OCR, nothing executed).

### Refresh

Re-run monthly, after `site_facts.py`, then the tests:

```
python3 -I tools/freshness/menu_counts.py --minutes 40    # fetches what is not cached, writes the file
python3 -I tools/freshness/menu_counts.py --only n123 --offline    # print one venue's counted dish names
python3 -I tools/freshness/test_menu_counts.py
node dev/test-menu-count.mjs
```

To fetch everything again, empty or move `$MENUS_CACHE` first.

## How to rebuild

Scratch files go to `$FRESHNESS_WORK` (default `/tmp/claude-0/s/950301982500/scratchpad/freshness`,
outside the repository): `dl/` for downloads, `out/` for each step's result.

```
python3 -m venv /path/venv && /path/venv/bin/pip install duckdb
env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY /path/venv/bin/python -I tools/freshness/overture.py [--refresh]
python3 -I tools/freshness/sirene.py [--limit 400]    # resumable
python3 -I tools/freshness/hygiene.py [--refresh]     # after sirene, for SIRET matching
python3 -I tools/freshness/websites.py [--max 300]
python3 -I tools/freshness/build.py                   # writes data/freshness.json
python3 -I tools/freshness/site_facts.py [--minutes 85] [--retry-errors] [--offline]   # data/site-facts.json, resumable
python3 -I tools/freshness/test_site_facts.py         # tests on hand-written fixtures, no network
python3 -I tools/freshness/menu_counts.py [--minutes 40] [--offline]   # data/menu-counts.json, after site_facts
python3 -I tools/freshness/test_menu_counts.py        # tests on hand-written menus, no network
```

Only the Python standard library is needed apart from DuckDB for step 1. Requests carry a generic
User-Agent and nothing about the person running them.
