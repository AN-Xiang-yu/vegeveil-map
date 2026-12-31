#!/usr/bin/env python3
"""Tests of site_notices.py (dated notices, weekly hours in text, phones, moving notices) and of how site_facts.py
uses them, on hand-written phrases and fixtures (no network).

    python3 -I tools/freshness/test_site_notices.py
"""

import datetime
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import site_facts  # noqa: E402
import site_notices  # noqa: E402

type Notice = site_notices.Notice
type JsonObject = site_facts.JsonObject

FIXTURES: pathlib.Path = pathlib.Path(__file__).resolve().parent / "fixtures" / "site_facts"
WINTER: datetime.date = datetime.date(2026, 12, 20)
FIXED: datetime.date = datetime.date(2026, 12, 31)
SUMMER: datetime.date = datetime.date(2026, 7, 20)


def notices(text: str | list[str], ref: datetime.date = WINTER) -> list[dict[str, str | bool]]:
    """Find the notices of a text, without the page address and fetch day.

    Args:
        text: One line, or several lines (blocks) of a page.
        ref: The fetch day.

    Returns:
        The notices with "url" and "d" removed.
    """
    lines: list[str] = [text] if isinstance(text, str) else text
    found: list[Notice] = site_notices.find_notices(lines, ref, "https://site.example/")
    return [{k: v for k, v in n.items() if k not in ("url", "d")} for n in found]


def hours(lines: list[str]) -> str | None:
    """Read the weekly hours of some lines.

    Args:
        lines: The page's lines.

    Returns:
        The OSM opening_hours text, or None.
    """
    week: site_notices.Week | None
    week, _ = site_notices.text_hours(lines)
    return site_notices.week_text(week) if week else None


class FrenchDatesTest(unittest.TestCase):
    """French notices in their many written forms."""

    def test_numeric_range_across_new_year(self) -> None:
        """"du 24/12 au 02/01": the end falls in the next year.

        Args:
            None.

        Returns:
            None.
        """
        self.assertEqual(notices("Fermeture exceptionnelle du 24/12 au 02/01"), [{"type": "closed", "from": "2026-12-24", "to": "2027-01-02", "inferred": True}])

    def test_written_years(self) -> None:
        """Written years are kept and the year is not marked as inferred.

        Args:
            None.

        Returns:
            None.
        """
        self.assertEqual(
            notices("Fermeture exceptionnelle du 21/12/2026 au 03/01/2027 inclus."), [{"type": "closed", "from": "2026-12-21", "to": "2027-01-03"}]
        )
        self.assertEqual(notices("Fermé du 24 décembre 2026 au 4 janvier 2027"), [{"type": "closed", "from": "2026-12-24", "to": "2027-01-04"}])

    def test_single_days(self) -> None:
        """"le 1er janvier", "fermé le 25 décembre", a list of days, consecutive days joined.

        Args:
            None.

        Returns:
            None.
        """
        self.assertEqual(notices("Fermé le 25 décembre"), [{"type": "closed", "from": "2026-12-25", "to": "2026-12-25", "inferred": True}])
        self.assertEqual(notices("Ouvert le 1er janvier"), [{"type": "hours", "from": "2027-01-01", "to": "2027-01-01", "inferred": True}])
        self.assertEqual(
            notices("Fermeture exceptionnelle les 24, 25 et 31 décembre"),
            [{"type": "closed", "from": "2026-12-24", "to": "2026-12-25", "inferred": True}, {"type": "closed", "from": "2026-12-31", "to": "2026-12-31", "inferred": True}],
        )

    def test_shared_month_and_weekdays(self) -> None:
        """"congés annuels du 3 au 24 août" and "du lundi 3 au samedi 22 août": read in summer; the weekdays pick the
        year, so the same notice read a year later (when 3 August is not a Monday) gives nothing.

        Args:
            None.

        Returns:
            None.
        """
        self.assertEqual(notices("Congés annuels du 3 au 24 août", SUMMER), [{"type": "closed", "from": "2026-08-03", "to": "2026-08-24", "inferred": True}])
        self.assertEqual(
            notices("Nous serons fermés du lundi 3 au samedi 22 août", SUMMER), [{"type": "closed", "from": "2026-08-03", "to": "2026-08-22", "inferred": True}]
        )
        self.assertEqual(notices("Nous serons fermés du lundi 3 au samedi 22 août", datetime.date(2027, 7, 20)), [])
        self.assertEqual(notices("Le restaurant sera fermé du 28 au 3 janvier"), [{"type": "closed", "from": "2026-12-28", "to": "2027-01-03", "inferred": True}])

    def test_reopening_and_until(self) -> None:
        """"réouverture le 5 janvier" and "fermé jusqu'au 5 janvier" give a closure with no start.

        Args:
            None.

        Returns:
            None.
        """
        self.assertEqual(notices("Réouverture le 5 janvier"), [{"type": "closed", "to": "2027-01-04", "reopen": "2027-01-05", "inferred": True}])
        self.assertEqual(notices("Le restaurant est fermé jusqu’au 5 janvier"), [{"type": "closed", "to": "2027-01-05", "inferred": True}])
        self.assertEqual(
            notices("Fermeture annuelle du 20 décembre au 4 janvier. Réouverture le 5 janvier"),
            [{"type": "closed", "from": "2026-12-20", "to": "2027-01-04", "inferred": True}],
        )

    def test_special_hours(self) -> None:
        """Holiday hours: a span, an early closing, a heading above dated lines.

        Args:
            None.

        Returns:
            None.
        """
        self.assertEqual(
            notices("Ouvert le 1er janvier de 12h à 15h"), [{"type": "hours", "from": "2027-01-01", "to": "2027-01-01", "hours": "12:00-15:00", "inferred": True}]
        )
        self.assertEqual(
            notices("Fermeture exceptionnelle les 24 et 25 décembre. Le 31 décembre, fermeture anticipée à 17 h !"),
            [
                {"type": "closed", "from": "2026-12-24", "to": "2026-12-25", "inferred": True},
                {"type": "hours", "from": "2026-12-31", "to": "2026-12-31", "closes": "17:00", "inferred": True},
            ],
        )
        self.assertEqual(
            notices(["Horaires des fêtes", "24 décembre : 10h - 16h", "25 décembre : fermé"]),
            [
                {"type": "hours", "from": "2026-12-24", "to": "2026-12-24", "hours": "10:00-16:00", "inferred": True},
                {"type": "closed", "from": "2026-12-25", "to": "2026-12-25", "inferred": True},
            ],
        )

    def test_left_out(self) -> None:
        """Orders, menus, events, farms, past dates, far year-less dates and dates with no notice word give nothing.

        Args:
            None.

        Returns:
            None.
        """
        self.assertEqual(notices("Commandez votre bûche avant le 22 décembre"), [])
        self.assertEqual(notices("Les commandes sont fermées le 20 décembre"), [])
        self.assertEqual(notices("Menu du réveillon le 31 décembre, ouvert sur réservation"), [])
        self.assertEqual(notices("Tatin de foie gras de la Ferme du Luguen, 24 décembre"), [])
        self.assertEqual(notices("Le 24 décembre"), [])
        self.assertEqual(notices("Fermeture exceptionnelle : 25/12/2026", datetime.date(2026, 12, 31)), [])
        self.assertEqual(notices("Le 52 sera fermé du 2 au 22 août inclus"), [])
        self.assertEqual(notices("Pas de fermeture le 25 décembre"), [{"type": "hours", "from": "2026-12-25", "to": "2026-12-25", "inferred": True}])
        self.assertEqual(notices("Happy holidays to all our customers, see you on January 4"), [])
        self.assertEqual(notices("Bonnes vacances à tous, à bientôt le 4 janvier"), [])
        self.assertEqual(notices("Normal service will resume on Monday, 4 January 2027."), [{"type": "closed", "to": "2027-01-03", "reopen": "2027-01-04"}])


class OtherLanguagesTest(unittest.TestCase):
    """English and Chinese notices."""

    def test_english(self) -> None:
        """Month-first dates, shared months, ordinals.

        Args:
            None.

        Returns:
            None.
        """
        self.assertEqual(notices("Closed from December 24 to January 2"), [{"type": "closed", "from": "2026-12-24", "to": "2027-01-02", "inferred": True}])
        self.assertEqual(notices("We are closed on December 25th"), [{"type": "closed", "from": "2026-12-25", "to": "2026-12-25", "inferred": True}])
        self.assertEqual(notices("Closed December 24-26"), [{"type": "closed", "from": "2026-12-24", "to": "2026-12-26", "inferred": True}])
        self.assertEqual(
            notices("Open on 31 December from 6pm"), [{"type": "hours", "from": "2026-12-31", "to": "2026-12-31", "opens": "18:00", "inferred": True}]
        )

    def test_chinese(self) -> None:
        """"12月24日至1月2日休息" and "1月1日休息".

        Args:
            None.

        Returns:
            None.
        """
        self.assertEqual(notices("12月24日至1月2日休息"), [{"type": "closed", "from": "2026-12-24", "to": "2027-01-02", "inferred": True}])
        self.assertEqual(notices("1月1日休息"), [{"type": "closed", "from": "2027-01-01", "to": "2027-01-01", "inferred": True}])
        self.assertEqual(notices("2027年1月1日至3日停业"), [{"type": "closed", "from": "2027-01-01", "to": "2027-01-03"}])


class BranchesTest(unittest.TestCase):
    """Sites of several places, and pages outside the venue's part of a larger site."""

    def test_branch_names(self) -> None:
        """A notice that names a branch keeps the name (venue_entry keeps it only for that branch); an opening without
        hours under a closure heading is left out; "December 31st & January 1st" is two days, not 31 January.

        Args:
            None.

        Returns:
            None.
        """
        self.assertEqual(
            notices(["Fermetures exceptionnelles", "Aligre : 31 décembre et 1er janvier", "Beaubourg : 31 décembre soir (ouvert le 31 midi) et 1er janvier"], FIXED),
            [{"type": "closed", "from": "2026-12-31", "to": "2027-01-01", "inferred": True, "place": "aligre"}],
        )
        self.assertEqual(
            [(n["type"], n.get("from"), n["to"], n.get("place")) for n in notices("Marais open December 31st & January 1st", FIXED)],
            [("hours", "2026-12-31", "2026-12-31", "marais"), ("hours", "2027-01-01", "2027-01-01", "marais")],
        )
        self.assertEqual(notices("Ouverture de notre salad'bar le 28 avril !", FIXED), [])
        self.assertEqual(notices(["Speed tarot", "16 janvier 2027, 16:30 – 18:30"], FIXED), [])
        self.assertEqual(notices(["Vacances scolaires - Hiver (21 décembre - 3 janvier)"], WINTER), [])
        self.assertEqual(
            notices(["31 décembre : 9h30-16h", "1er janvier : fermé"], FIXED),
            [{"type": "hours", "from": "2026-12-31", "to": "2026-12-31", "hours": "09:30-16:00", "inferred": True},
             {"type": "closed", "from": "2027-01-01", "to": "2027-01-01", "inferred": True}],
        )
        self.assertEqual(
            notices("Le Schmilblick fermera ses portes le 31 décembre à 17h", FIXED),
            [{"type": "hours", "from": "2026-12-31", "to": "2026-12-31", "closes": "17:00", "inferred": True}],
        )

    def test_scope(self) -> None:
        """A shop page of a shopping centre's site takes no notice from the centre's own pages.

        Args:
            None.

        Returns:
            None.
        """
        self.assertFalse(site_facts.in_scope("https://centre.example/informations", "https://centre.example/restaurants/picoree"))
        self.assertTrue(site_facts.in_scope("https://chain.example/fr/paris/horaires", "https://chain.example/fr/paris/"))
        self.assertTrue(site_facts.in_scope("https://a.example/infos", "https://a.example/fr/"))
        self.assertTrue(site_facts.in_scope("https://a.example/infos", "https://a.example/index.html"))


class TextHoursTest(unittest.TestCase):
    """Weekly hours written in the page's text."""

    def test_readable(self) -> None:
        """Common French and English forms, closed days, "sauf", "7j/7", one day per line.

        Args:
            None.

        Returns:
            None.
        """
        self.assertEqual(
            hours(["Horaires", "Du mardi au samedi de 12h à 14h30 et de 19h à 22h30", "Dimanche et lundi : fermé"]), "Tu-Sa 12:00-14:30,19:00-22:30"
        )
        self.assertEqual(hours(["Ouvert tous les jours sauf le lundi de 12h à 22h"]), "Tu-Su 12:00-22:00")
        self.assertEqual(hours(["Ouvert 7j/7 de 8h à minuit"]), "Mo-Su 08:00-24:00")
        self.assertEqual(hours(["Horaires d'ouverture", "Lun - Ven : 9:00 - 18:00", "Sam : 10:00 - 17:00"]), "Mo-Fr 09:00-18:00; Sa 10:00-17:00")
        self.assertEqual(
            hours(["Opening hours", "Monday to Friday: 12pm - 3pm, 7pm - 11pm", "Saturday & Sunday: 12pm - 11pm"]),
            "Mo-Fr 12:00-15:00,19:00-23:00; Sa,Su 12:00-23:00",
        )
        self.assertEqual(hours(["Horaires", "Mardi - Samedi", "12h00 - 14h30 | 19h00 - 22h30"]), "Tu-Sa 12:00-14:30,19:00-22:30")

    def test_unreadable_or_other(self) -> None:
        """A days column apart from the times, delivery hours, a brunch, a block cut by the line limit: no hours.

        Args:
            None.

        Returns:
            None.
        """
        self.assertEqual(
            site_notices.text_hours(["Ouvert 7j/7", "(fermé dimanche midi)", "11:00 - 14:30", "18:00 - 22:30"])[0], None
        )
        self.assertIsNone(hours(["Horaires", "Lundi", "Mardi", "12h-14h", "12h-14h"]))
        week: site_notices.Week | None
        seen: bool
        week, seen = site_notices.text_hours(["Horaires", "Lundi", "Mardi", "12h-14h", "12h-14h"])
        self.assertTrue(seen)
        self.assertIsNone(hours(["Horaires livraison", "Du lundi au vendredi de 9h à 18h"]))
        self.assertIsNone(hours(["Horaires : du lundi au vendredi 12h-15h, brunch le dimanche 11h-16h"]))
        long_block: list[str] = ["Horaires d'ouverture"] + ["dimanche", "11:30 - 14:30", "lundi", "11:30 - 14:30", "mardi", "11:30 - 14:30"] * 5 + ["Contact"]
        self.assertIsNone(hours(long_block))


class PhonesAndMovesTest(unittest.TestCase):
    """Numbers next to a phone label; strong moving phrases."""

    def test_phones(self) -> None:
        """Labelled numbers are kept; a SIRET or an unlabelled number is not.

        Args:
            None.

        Returns:
            None.
        """
        found: list[str] = site_notices.text_phones(["Tél. : 01 43 55 26 18", "Siret 123 456 789 00012", "Réservations au +33 (0)1 42 00 00 99", "01 40 00 00 01"])
        self.assertEqual(found, ["01 43 55 26 18", "+33 (0)1 42 00 00 99"])

    def test_moved(self) -> None:
        """"Nous avons déménagé" is a moving notice; "notre nouvelle adresse" alone is not.

        Args:
            None.

        Returns:
            None.
        """
        self.assertEqual(site_notices.moved_phrase(site_notices.fold("Nous avons déménagé au 12 rue X")), "nous avons déménagé")
        self.assertEqual(site_notices.moved_phrase(site_notices.fold("Découvrez notre nouvelle adresse")), "")


class SiteFactsTest(unittest.TestCase):
    """site_facts.py: notices and text hours on a fixture page, kept only for the venue's own site."""

    def page(self) -> site_facts.Page:
        """Load the holiday fixture as a page fetched on 2026-12-20.

        Args:
            None.

        Returns:
            The page.
        """
        body: bytes = (FIXTURES / "holidays.html").read_bytes()
        return site_facts.Page("https://potager.example/", 200, "https://potager.example/", "text/html; charset=utf-8", "", body, "", "2026-12-20")

    def test_entry(self) -> None:
        """The entry has text hours from the page, the labelled phone, the notices with their source, and the
        structured special date; the page's farm and order lines give nothing.

        Args:
            None.

        Returns:
            None.
        """
        summary: JsonObject = site_facts.page_summary(self.page(), True)
        self.assertNotIn("links", summary)
        self.assertNotIn("closedAt", summary)
        merged: JsonObject
        merged, _ = site_facts.merge_pages([summary], "https://potager.example/")
        site: JsonObject = {"url": "https://potager.example/", "d": "2026-12-20", "http": 200, "robots": "allow", "facts": merged, "pages": 1}
        target: JsonObject = site_facts.target_of(
            {"id": "n1", "name": "Le Potager des Fêtes", "website": "https://potager.example/", "addr": "12 rue des Fixtures", "postcode": "75011", "edited": "2025-03-01"}
        )
        entry: JsonObject = site_facts.venue_entry(target, site, "site")
        self.assertEqual(entry["hours"], "Tu-Sa 12:00-14:30,19:00-22:30")
        self.assertEqual(entry["hoursFrom"], "text")
        self.assertEqual(entry["hoursAgree"], "unknown")
        self.assertEqual(entry["phone"], "+33 1 43 55 26 18")
        self.assertEqual(entry["phoneUrl"], "https://potager.example/")
        found: list[JsonObject] = entry["notices"]  # type: ignore[assignment]
        self.assertEqual([(n["type"], n.get("from"), n["to"]) for n in found], [("closed", "2026-12-24", "2027-01-02"), ("hours", "2027-01-03", "2027-01-03")])
        self.assertEqual(found[0]["url"], "https://potager.example/")
        self.assertEqual(found[1]["hours"], "11:00-16:00")
        stored: str = repr(entry)
        self.assertNotIn("Luguen", stored)
        self.assertNotIn("@", stored)

    def test_other_site(self) -> None:
        """A site whose name is not the venue's gives no notices and no text hours.

        Args:
            None.

        Returns:
            None.
        """
        merged: JsonObject
        merged, _ = site_facts.merge_pages([site_facts.page_summary(self.page(), True)], "https://potager.example/")
        site: JsonObject = {"url": "https://potager.example/", "d": "2026-12-20", "http": 200, "robots": "allow", "facts": merged, "pages": 1}
        target: JsonObject = site_facts.target_of({"id": "n2", "name": "Bistrot Zzyzx", "website": "https://potager.example/"})
        entry: JsonObject = site_facts.venue_entry(target, site, "site")
        self.assertNotIn("notices", entry)
        self.assertNotIn("hours", entry)

    def test_conflict_prefers_newer(self) -> None:
        """When the site's phone differs from ours, the newer source is named in the data.

        Args:
            None.

        Returns:
            None.
        """
        merged: JsonObject
        merged, _ = site_facts.merge_pages([site_facts.page_summary(self.page(), True)], "https://potager.example/")
        site: JsonObject = {"url": "https://potager.example/", "d": "2026-12-20", "http": 200, "robots": "allow", "facts": merged, "pages": 1}
        old: JsonObject = site_facts.venue_entry(
            site_facts.target_of({"id": "n3", "name": "Le Potager des Fêtes", "website": "https://potager.example/", "phone": "+33 1 40 11 22 33", "edited": "2024-01-01"}),
            site,
            "site",
        )
        self.assertIs(old["phoneAgree"], False)
        self.assertEqual(old["prefer"], {"phone": "site"})
        new: JsonObject = site_facts.venue_entry(
            site_facts.target_of({"id": "n3", "name": "Le Potager des Fêtes", "website": "https://potager.example/", "phone": "+33 1 40 11 22 33", "checked": "2026-12-28"}),
            site,
            "site",
        )
        self.assertEqual(new["prefer"], {"phone": "osm"})


if __name__ == "__main__":
    unittest.main()
