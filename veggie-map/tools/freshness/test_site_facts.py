#!/usr/bin/env python3
"""Tests of site_facts.py on hand-written HTML fixtures (no network).

    python3 -I tools/freshness/test_site_facts.py
"""

import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import site_facts  # noqa: E402

type JsonObject = site_facts.JsonObject

FIXTURES: pathlib.Path = pathlib.Path(__file__).resolve().parent / "fixtures" / "site_facts"


def fixture(name: str) -> bytes:
    """Read a fixture file.

    Args:
        name: File name in fixtures/site_facts.

    Returns:
        Its bytes.
    """
    return (FIXTURES / name).read_bytes()


def html_page(name: str, url: str = "https://potager.example/") -> site_facts.Page:
    """Wrap a fixture as a fetched 200 HTML page.

    Args:
        name: Fixture file name.
        url: The address it pretends to come from.

    Returns:
        The page.
    """
    return site_facts.Page(url, 200, url, "text/html; charset=utf-8", "", fixture(name), "", "2026-12-27")


def business(name: str, street: str = "", postcode: str = "") -> JsonObject:
    """Read a fixture page and pick the business that is the venue, as venue_entry() does.

    Args:
        name: Fixture file name.
        street: Our street address.
        postcode: Our postcode.

    Returns:
        The chosen business facts, plus "tels" from the page's tel: links.
    """
    facts: JsonObject = site_facts.page_facts(html_page(name))
    chosen: JsonObject
    chosen, _ = site_facts.choose_candidate(facts.get("candidates", []), street, postcode)  # type: ignore[arg-type]
    chosen["tels"] = facts.get("tels", [])
    return chosen


class FakeFetcher(site_facts.Fetcher):
    """A Fetcher whose network is a dict of canned answers; it records what was asked."""

    def __init__(self, cache_dir: pathlib.Path, answers: dict[str, tuple[int, dict[str, str], bytes]]) -> None:
        """Set up the canned answers.

        Args:
            cache_dir: A temporary cache folder.
            answers: URL -> (status, headers, body); any other URL answers 404.

        Returns:
            None.
        """
        super().__init__(cache_dir, gap=0.0)
        self.answers: dict[str, tuple[int, dict[str, str], bytes]] = answers
        self.asked: list[str] = []

    def _network(self, url: str) -> tuple[int, dict[str, str], bytes, str]:
        """Answer from the dict instead of the network.

        Args:
            url: The address.

        Returns:
            (status, headers, body, "").
        """
        self.asked.append(url)
        answer: tuple[int, dict[str, str], bytes] = self.answers.get(url, (404, {}, b""))
        return (answer[0], answer[1], answer[2], "")


HTML: dict[str, str] = {"content-type": "text/html; charset=utf-8"}
TEXT: dict[str, str] = {"content-type": "text/plain"}


class JsonLdTest(unittest.TestCase):
    """Structured data is read from JSON-LD and microdata."""

    def test_restaurant_graph(self) -> None:
        """A Restaurant inside @graph, with a trailing comma, gives name, address, phone, cuisine, menu and hours.

        Args:
            None.

        Returns:
            None.
        """
        page: JsonObject = site_facts.page_facts(html_page("restaurant_jsonld.html"))
        self.assertTrue(page["structured"])
        self.assertEqual(page["words"], ["vegan", "végétarien"])
        facts: JsonObject = business("restaurant_jsonld.html")
        self.assertEqual(facts["name"], "Le Potager Imaginaire")
        self.assertEqual(facts["street"], "12 rue des Fixtures")
        self.assertEqual(facts["postcode"], "75011")
        self.assertEqual(facts["cuisine"], ["Végétarien", "Vegan"])
        self.assertEqual(facts["menu"], "https://potager.example/la-carte")
        self.assertEqual(facts["price"], "€€")
        self.assertIn("01 43 55 26 18", facts["phones"])
        week: site_facts.Week = [[(int(a), int(b)) for a, b in day] for day in facts["hoursWeek"]]  # type: ignore[union-attr, misc]
        self.assertEqual(site_facts.format_week(week), "Mo-Fr 12:00-14:30,19:00-22:30; Sa 12:00-15:00")
        self.assertIn("+33143552618", facts["tels"])

    def test_no_personal_data(self) -> None:
        """E-mail addresses and the founder's name are never among the facts.

        Args:
            None.

        Returns:
            None.
        """
        facts: JsonObject = site_facts.page_facts(html_page("restaurant_jsonld.html"))
        stored: str = repr({k: v for k, v in facts.items() if k not in ("links", "closedAt")})
        self.assertNotIn("@", stored)
        self.assertNotIn("Camille", stored)
        self.assertEqual(site_facts.clean("Écrire à camille@potager.example ou appeler", 80), "Écrire à ou appeler")

    def test_microdata(self) -> None:
        """Microdata of a CafeOrCoffeeShop gives street, postcode, phone and hours.

        Args:
            None.

        Returns:
            None.
        """
        page: JsonObject = site_facts.page_facts(html_page("microdata.html"))
        self.assertTrue(page["structured"])
        self.assertEqual(page["words"], ["végé"])
        facts: JsonObject = business("microdata.html")
        self.assertEqual(facts["street"], "3 bis avenue des Tests")
        self.assertEqual(facts["postcode"], "75020")
        self.assertIn("+33 9 87 65 43 21", facts["phones"])
        week: site_facts.Week = [[(int(a), int(b)) for a, b in day] for day in facts["hoursWeek"]]  # type: ignore[union-attr, misc]
        self.assertEqual(site_facts.format_week(week), "Tu-Sa 08:00-18:00")

    def test_chain(self) -> None:
        """A chain page listing several shops: the one at our address is used, hours across midnight are joined,
        00:00-00:00 means closed; at an address the page does not list, nothing is used.

        Args:
            None.

        Returns:
            None.
        """
        facts: JsonObject = business("chain.html", "1 Rue de la Roquette", "75011")
        self.assertEqual(facts["name"], "Fixture Burgers Bastille")
        self.assertEqual(facts["phones"], ["01 43 11 27 35"])
        week: site_facts.Week = [[(int(a), int(b)) for a, b in day] for day in facts["hoursWeek"]]  # type: ignore[union-attr, misc]
        self.assertEqual(site_facts.format_week(site_facts.canonical_week(week)), "Mo-Fr 08:30-04:00")
        ours: site_facts.Week | None = site_facts.parse_hours("Mo-Fr 08:30-04:00")
        self.assertEqual(site_facts.compare_weeks(ours or [], week), [])
        page: JsonObject = site_facts.page_facts(html_page("chain.html"))
        chosen: JsonObject
        ambiguous: bool
        chosen, ambiguous = site_facts.choose_candidate(page["candidates"], "9 rue Ailleurs", "75015")  # type: ignore[arg-type]
        self.assertEqual(chosen, {})
        self.assertTrue(ambiguous)

    def test_broken_jsonld(self) -> None:
        """A JSON-LD block that cannot be read gives nothing, without failing.

        Args:
            None.

        Returns:
            None.
        """
        self.assertEqual(site_facts.load_jsonld("{not json"), [])
        self.assertEqual(site_facts.load_jsonld('<!--{"a": 1,}-->'), [{"a": 1}])


class HoursTest(unittest.TestCase):
    """Opening hours are normalised to the app's opening_hours form and compared."""

    def test_strings(self) -> None:
        """schema.org openingHours strings in their common shapes.

        Args:
            None.

        Returns:
            None.
        """
        cases: dict[str, str] = {
            "Mo-Fr 11:00-14:30": "Mo-Fr 11:00-14:30",
            "Mo,Tu,We 09:00-17:00 18:00-20:00": "Mo-We 09:00-17:00,18:00-20:00",
            "Tu-Sa 12h00-14h30, 19h00-23h00": "Tu-Sa 12:00-14:30,19:00-23:00",
            "Mo-Su 11:00:00-23:00:00": "Mo-Su 11:00-23:00",
            "Fr-Sa 19:00-02:00": "Fr,Sa 19:00-02:00",
            "Mo-Su 00:00-24:00": "24/7",
        }
        raw: str
        want: str
        for raw, want in cases.items():
            week: site_facts.Week | None = site_facts.week_from_strings([raw])
            self.assertIsNotNone(week, raw)
            self.assertEqual(site_facts.format_week(week or []), want, raw)
        self.assertIsNone(site_facts.week_from_strings(["Monday-Friday 9am-5pm"]))

    def test_round_trip(self) -> None:
        """What format_week writes reads back to the same week.

        Args:
            None.

        Returns:
            None.
        """
        text: str = "Mo-Fr 11:30-15:30,19:00-22:30, Sa 12:00-16:00,19:00-22:30"
        week: site_facts.Week | None = site_facts.parse_hours(text)
        self.assertIsNotNone(week)
        again: site_facts.Week | None = site_facts.parse_hours(site_facts.format_week(week or []))
        self.assertEqual(site_facts.compare_weeks(week or [], again or []), [])
        self.assertEqual(site_facts.format_week(week or []), "Mo-Fr 11:30-15:30,19:00-22:30; Sa 12:00-16:00,19:00-22:30")

    def test_compare(self) -> None:
        """Days that differ are listed; a 15-minute difference counts as close.

        Args:
            None.

        Returns:
            None.
        """
        ours: site_facts.Week | None = site_facts.parse_hours("Tu 19:00-21:30; We-Sa 12:00-13:30, 19:00-21:30")
        theirs: site_facts.Week | None = site_facts.parse_hours("Tu 19:00-21:30; We-Sa 12:00-13:45,19:00-21:30")
        other: site_facts.Week | None = site_facts.parse_hours("Mo-Fr 12:00-14:00")
        self.assertEqual(site_facts.compare_weeks(ours or [], theirs or []), ["We", "Th", "Fr", "Sa"])
        self.assertTrue(site_facts.weeks_close(ours or [], theirs or []))
        self.assertFalse(site_facts.weeks_close(ours or [], other or []))
        self.assertIsNone(site_facts.parse_hours("Mo-Fr 12:00-14:00 || PH off"))


class ClosureAndParkedTest(unittest.TestCase):
    """Closure phrases and parked domains are found in visible text only."""

    def test_closed(self) -> None:
        """An explicit closure notice in the page text is reported with its phrase key.

        Args:
            None.

        Returns:
            None.
        """
        facts: JsonObject = site_facts.page_facts(html_page("closed.html"))
        self.assertEqual(facts["closed"], "définitivement fermé")

    def test_not_closed(self) -> None:
        """Ordinary closing days and words inside scripts are not closure notices.

        Args:
            None.

        Returns:
            None.
        """
        facts: JsonObject = site_facts.page_facts(html_page("open.html"))
        self.assertNotIn("closed", facts)

    def test_parked(self) -> None:
        """A for-sale page is flagged as parked.

        Args:
            None.

        Returns:
            None.
        """
        facts: JsonObject = site_facts.page_facts(html_page("parked.html"))
        self.assertEqual(facts["parked"], "for sale")
        self.assertTrue(facts["thin"])


class ClassifyTest(unittest.TestCase):
    """Social networks and aggregators are recognised and never fetched."""

    def test_kinds(self) -> None:
        """Hosts are sorted into site, social, aggregator, invalid.

        Args:
            None.

        Returns:
            None.
        """
        cases: dict[str, str] = {
            "https://www.facebook.com/potager": "social",
            "https://instagram.com/potager": "social",
            "https://linktr.ee/potager": "social",
            "https://www.tripadvisor.fr/Restaurant_Review-x": "aggregator",
            "https://www.thefork.fr/restaurant/x": "aggregator",
            "https://www.lafourchette.com/x": "aggregator",
            "https://www.ubereats.com/fr/store/x": "aggregator",
            "https://deliveroo.fr/fr/menu/paris/x": "aggregator",
            "https://maps.google.com/?cid=1": "aggregator",
            "https://www.happycow.net/reviews/x": "aggregator",
            "https://www.yelp.fr/biz/x": "aggregator",
            "https://potager.example/": "site",
            "https://googlefan-restaurant.example/": "site",
            "www.potager.example": "invalid",
        }
        url: str
        want: str
        for url, want in cases.items():
            self.assertEqual(site_facts.classify(url), want, url)

    def test_social_entry_not_fetched(self) -> None:
        """A social URL becomes an entry with its kind and no fetch.

        Args:
            None.

        Returns:
            None.
        """
        target: JsonObject = {"id": "n1", "name": "X", "url": "https://www.instagram.com/x", "street": "", "postcode": "", "phone": "", "hours": ""}
        entry: JsonObject = site_facts.venue_entry(target, None, "social")
        self.assertEqual(entry["kind"], "social")
        self.assertNotIn("http", entry)


class RobotsTest(unittest.TestCase):
    """robots.txt is obeyed before any page is fetched."""

    def setUp(self) -> None:
        """Make a temporary cache folder.

        Args:
            None.

        Returns:
            None.
        """
        self.folder: tempfile.TemporaryDirectory[str] = tempfile.TemporaryDirectory()
        self.cache: pathlib.Path = pathlib.Path(self.folder.name)

    def tearDown(self) -> None:
        """Remove the temporary cache folder.

        Args:
            None.

        Returns:
            None.
        """
        self.folder.cleanup()

    def test_disallow_all(self) -> None:
        """"Disallow: /" for every agent: only robots.txt is asked, the result says disallow.

        Args:
            None.

        Returns:
            None.
        """
        fetcher: FakeFetcher = FakeFetcher(self.cache, {"https://shy.example/robots.txt": (200, TEXT, b"User-agent: *\nDisallow: /\n")})
        result: JsonObject
        result, _ = site_facts.site_facts(fetcher, "https://shy.example/")
        self.assertEqual(result["robots"], "disallow")
        self.assertNotIn("http", result)
        self.assertEqual(fetcher.asked, ["https://shy.example/robots.txt"])

    def test_forbidden_robots(self) -> None:
        """A 403 on robots.txt means nothing may be fetched.

        Args:
            None.

        Returns:
            None.
        """
        fetcher: FakeFetcher = FakeFetcher(self.cache, {"https://locked.example/robots.txt": (403, {}, b"")})
        result: JsonObject
        result, _ = site_facts.site_facts(fetcher, "https://locked.example/")
        self.assertEqual(result["robots"], "disallow")
        self.assertEqual(fetcher.asked, ["https://locked.example/robots.txt"])

    def test_our_agent_only(self) -> None:
        """A group for our agent token disallows us even when "*" is allowed; extra pages obey robots too.

        Args:
            None.

        Returns:
            None.
        """
        robots: bytes = b"User-agent: VeggieMapPrototype\nDisallow: /la-carte\n\nUser-agent: *\nAllow: /\n"
        answers: dict[str, tuple[int, dict[str, str], bytes]] = {
            "https://potager.example/robots.txt": (200, TEXT, robots),
            "https://potager.example/": (200, HTML, fixture("restaurant_jsonld.html")),
            "https://potager.example/infos-pratiques": (200, HTML, fixture("microdata.html")),
        }
        fetcher: FakeFetcher = FakeFetcher(self.cache, answers)
        result: JsonObject
        result, _ = site_facts.site_facts(fetcher, "https://potager.example/")
        self.assertEqual(result["robots"], "allow")
        self.assertEqual(result["http"], 200)
        self.assertNotIn("https://potager.example/la-carte", fetcher.asked)
        self.assertIn("https://potager.example/infos-pratiques", fetcher.asked)
        self.assertNotIn("https://elsewhere.example/contact", fetcher.asked)
        self.assertEqual(result["pages"], 2)

    def test_cache_reused(self) -> None:
        """A second run reads the cache and makes no request.

        Args:
            None.

        Returns:
            None.
        """
        answers: dict[str, tuple[int, dict[str, str], bytes]] = {"https://potager.example/": (200, HTML, fixture("closed.html"))}
        FakeFetcher(self.cache, answers).get("https://potager.example/")
        again: FakeFetcher = FakeFetcher(self.cache, {})
        page: site_facts.Page = again.get("https://potager.example/")
        self.assertEqual(page.status, 200)
        self.assertEqual(again.asked, [])

    def test_redirect_limit(self) -> None:
        """More than five redirects stop with error "redirects".

        Args:
            None.

        Returns:
            None.
        """
        answers: dict[str, tuple[int, dict[str, str], bytes]] = {
            f"https://loop.example/{n}": (302, {"location": f"/{n + 1}"}, b"") for n in range(10)
        }
        fetcher: FakeFetcher = FakeFetcher(self.cache, answers)
        page: site_facts.Page = fetcher.get("https://loop.example/0")
        self.assertEqual(page.error, "redirects")
        self.assertEqual(len([u for u in fetcher.asked if "/robots.txt" not in u]), 6)


class CompareTest(unittest.TestCase):
    """The website's facts are compared with ours."""

    def test_entry(self) -> None:
        """Phone, address, hours and name agreement in one venue entry.

        Args:
            None.

        Returns:
            None.
        """
        page: JsonObject = site_facts.page_facts(html_page("restaurant_jsonld.html"))
        facts: JsonObject = {"structured": True, "candidates": page["candidates"], "tels": page["tels"], "words": page["words"], "title": page["title"]}
        site: JsonObject = {"url": "https://potager.example/", "d": "2026-12-27", "http": 200, "robots": "allow", "facts": facts}
        target: JsonObject = {
            "id": "n1", "name": "Potager Imaginaire", "url": "https://potager.example/", "street": "12 Rue des Fixtures",
            "postcode": "75011", "phone": "+33 1 43 55 26 18", "hours": "Mo-Fr 12:00-14:30,19:00-22:30; Sa 12:00-15:00",
        }
        entry: JsonObject = site_facts.venue_entry(target, site, "site")
        self.assertIs(entry["hoursAgree"], True)
        self.assertIs(entry["phoneAgree"], True)
        self.assertEqual(entry["phone"], "+33 1 43 55 26 18")
        self.assertIs(entry["addressAgree"], True)
        self.assertIs(entry["nameAgree"], True)
        target["phone"] = "+33 1 48 06 72 15"
        target["hours"] = "Mo-Sa 12:00-22:00"
        entry = site_facts.venue_entry(target, site, "site")
        self.assertIs(entry["phoneAgree"], False)
        self.assertIs(entry["hoursAgree"], False)
        self.assertEqual(entry["hoursDiff"], ["Mo", "Tu", "We", "Th", "Fr", "Sa"])
        target["postcode"] = "75012"
        entry = site_facts.venue_entry(target, site, "site")
        self.assertIs(entry["addressAgree"], False)
        self.assertEqual(entry["phoneAgree"], "unknown")
        self.assertEqual(entry["hoursAgree"], "unknown")
        target["hours"] = ""
        target["phone"] = ""
        entry = site_facts.venue_entry(target, site, "site")
        self.assertEqual(entry["hoursAgree"], "unknown")
        self.assertEqual(entry["phoneAgree"], "unknown")

    def test_address_and_name(self) -> None:
        """Street spelling differences agree; another street or another name does not.

        Args:
            None.

        Returns:
            None.
        """
        self.assertIs(site_facts.address_agree("41 Rue Saint-Honoré", "75001", "41 rue St Honore", "75001"), True)
        self.assertIs(site_facts.address_agree("41 Rue Saint-Honoré", "", "8 rue Saint-Honoré", ""), False)
        self.assertEqual(site_facts.address_agree("", "", "8 rue X", ""), "unknown")
        self.assertIs(site_facts.name_agree("Sweet Rawmance", ["Togel Singapore - Data HK"], "https://togel.example/"), False)
        self.assertIs(site_facts.name_agree("Sweet Rawmance", [], "https://www.sweetrawmance.example/"), True)
        self.assertEqual(site_facts.phone_display("0033 1 43 55 26 18"), "+33 1 43 55 26 18")
        self.assertEqual(site_facts.phone_display("+33 (0)1 43 55 26 18"), "+33 1 43 55 26 18")
        self.assertEqual(site_facts.phone_digits("01 23 45 67 89"), "")
        self.assertEqual(site_facts.phone_digits("+33 1 01 01 01 01"), "")
        self.assertEqual(site_facts.phone_digits("+44 20 7725 4349"), "")
        self.assertIs(site_facts.address_agree("52 Rue La Fayette", "75009", "52 rue Lafayette", "75009"), True)
        self.assertIs(site_facts.address_agree("63 Quai de la Seine", "75019", "61-63 Quai de la Seine", "75019"), True)
        self.assertIs(site_facts.address_agree("78 Rue de l'Amiral Mouchez", "75013", "78 RUE L&#039;AMIRAL MOUCHEZ", ""), True)
        self.assertEqual(site_facts.address_agree("", "75008", "", "75000"), "unknown")

    def test_extra_pages(self) -> None:
        """At most two same-site pages: one about hours or contact, one menu; no PDF, no other host.

        Args:
            None.

        Returns:
            None.
        """
        facts: JsonObject = site_facts.page_facts(html_page("restaurant_jsonld.html"))
        chosen: list[str] = site_facts.pick_extra_pages("https://potager.example/", facts["links"])  # type: ignore[arg-type]
        self.assertEqual(chosen, ["https://potager.example/infos-pratiques", "https://potager.example/la-carte"])


if __name__ == "__main__":
    unittest.main(verbosity=1)
