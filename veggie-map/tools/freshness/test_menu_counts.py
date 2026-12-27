#!/usr/bin/env python3
"""Tests of menu_counts.py on hand-written menus (no network).

    python3 -I tools/freshness/test_menu_counts.py
"""

import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import menu_counts  # noqa: E402

type JsonObject = menu_counts.JsonObject

FIXTURES: pathlib.Path = pathlib.Path(__file__).resolve().parent / "fixtures" / "menu_counts"


def count_fixture(name: str) -> JsonObject:
    """Read an HTML fixture and count its dishes.

    Args:
        name: File name in fixtures/menu_counts.

    Returns:
        What count_dishes() gives.
    """
    text: str = (FIXTURES / name).read_text("utf-8")
    return menu_counts.count_dishes(menu_counts.html_lines(text).lines)


def count_text(text: str) -> JsonObject:
    """Count the dishes of a plain-text menu (one line per line, as a PDF gives).

    Args:
        text: The menu.

    Returns:
        What count_dishes() gives.
    """
    lines: list[tuple[str, bool]] = [(line.strip(), False) for line in text.strip().splitlines() if line.strip()]
    return menu_counts.count_dishes(lines)


class MenuCountTest(unittest.TestCase):
    """Counting dishes and reading the menu's own diet labels."""

    def test_labelled_html(self) -> None:
        """Dishes with a price; drinks, supplements, formulas, notes and the navigation left out; labels as written.

        Args:
            None.

        Returns:
            None.
        """
        result: JsonObject = count_fixture("labelled.html")
        self.assertEqual(
            result["names"],
            ["veloute de potimarron vg", "œuf mollet poireaux v", "terrine de campagne", "curry de lentilles",
             "risotto aux cepes", "bavette frites", "tarte fine aux pommes", "mousse au chocolat vg"],
        )
        self.assertEqual((result["dishes"], result["vegan"], result["veg"]), (8, 3, 2))
        self.assertTrue(result["legend"])
        self.assertTrue(result["labelled"])
        self.assertEqual(result["drinks"], 2)

    def test_price_on_its_own_line(self) -> None:
        """A name in capitals, a description, then the price (or two sizes) on lines of their own; repeats once.

        Args:
            None.

        Returns:
            None.
        """
        result: JsonObject = count_fixture("plain.html")
        self.assertEqual(result["names"], ["margherita", "regina", "quatre fromages"])
        self.assertEqual((result["vegan"], result["veg"], result["labelled"]), (0, 0, False))

    def test_vegan_section(self) -> None:
        """Every dish under a vegan section title counts as vegan until the next title.

        Args:
            None.

        Returns:
            None.
        """
        result: JsonObject = count_text("""
            BURGERS
            Classic burger 13,50 €
            Bacon burger 14,50 €
            NOS BURGERS VEGAN
            Beyond burger 14 €
            Tofu burger 13 €
            DESSERTS
            Cheesecake 6 €
        """)
        self.assertEqual((result["dishes"], result["vegan"], result["veg"]), (5, 2, 0))

    def test_set_menus_and_drinks(self) -> None:
        """Lines under a set-menu title, "plat + dessert" bundles and a drinks block with a sub-title are not dishes.

        Args:
            None.

        Returns:
            None.
        """
        result: JsonObject = count_text("""
            MENU MIDI EN SEMAINE
            Entrée-Plat 21 €
            Curry du jour 21 €
            À LA CARTE
            Curry du dragon 16 €
            Dhal d'épinards 15 €
            Plat + dessert 19 €
            COCKTAILS
            SLUSHYS
            Margarita 11 €
            TEQUILA, CITRON VERT, TRIPLE SEC
            Mojito 10 €
            DESSERTS
            Banana bread 6 €
        """)
        self.assertEqual(result["names"], ["curry du dragon", "dhal d epinards", "banana bread"])
        self.assertEqual(result["drinks"], 2)

    def test_no_label_without_legend(self) -> None:
        """A bare V is not a label without a legend; an "option vegan" is not a vegan dish.

        Args:
            None.

        Returns:
            None.
        """
        result: JsonObject = count_text("""
            Soupe V 6 €
            Salade composée, option vegan possible 9 €
            Croque-monsieur 8 €
        """)
        self.assertEqual((result["dishes"], result["vegan"], result["veg"], result["labelled"]), (3, 0, 0, False))

    def test_entries(self) -> None:
        """A veg-only venue counts every dish (unless its menu is full of meat); a labelled menu its labels; a menu
        without a labelled dish no edible count.

        Args:
            None.

        Returns:
            None.
        """
        menu: JsonObject = {"dishes": 10, "vegan": 2, "veg": 3, "labelled": True, "url": "https://a.example/carte", "d": "2026-12-27"}
        self.assertEqual(
            menu_counts.entry_of({"diet": "vegan"}, menu),
            ("venues", {"dishes": 10, "veg": 0, "vegan": 10, "url": "https://a.example/carte", "d": "2026-12-27", "by": "veg-only venue"}),
        )
        self.assertEqual(
            menu_counts.entry_of({"diet": "vegetarian"}, menu)[1],
            {"dishes": 10, "veg": 8, "vegan": 2, "url": "https://a.example/carte", "d": "2026-12-27", "by": "veg-only venue"},
        )
        self.assertEqual(menu_counts.entry_of({"diet": ""}, menu)[1]["by"], "labels")
        meaty: JsonObject = dict(menu, meaty=5, claims=1)
        self.assertEqual(menu_counts.entry_of({"diet": "vegetarian"}, meaty)[1]["by"], "labels")
        self.assertEqual(menu_counts.entry_of({"diet": "vegetarian"}, dict(meaty, claims=4))[1]["by"], "veg-only venue")
        no_labels: JsonObject = dict(menu, vegan=0, veg=0)
        self.assertEqual(menu_counts.entry_of({"diet": ""}, no_labels)[0], "unlabelled")
        unlabelled: JsonObject = dict(menu, labelled=False, vegan=0, veg=0)
        self.assertEqual(
            menu_counts.entry_of({"diet": ""}, unlabelled),
            ("unlabelled", {"dishes": 10, "url": "https://a.example/carte", "d": "2026-12-27"}),
        )

    def test_pdf_links(self) -> None:
        """Food menu PDFs are followed; wine lists, allergens and aggregators are not.

        Args:
            None.

        Returns:
            None.
        """
        links: list[tuple[str, str]] = [
            ("/media/carte-hiver.pdf", "Notre carte"), ("/media/carte-des-vins.pdf", "Vins"), ("/allergenes.pdf", "Allergènes"),
            ("https://www.thefork.fr/menu.pdf", "Menu"), ("/media/carte-hiver.pdf", "again"),
        ]
        self.assertEqual(menu_counts.pdf_links("https://a.example/carte/", links), ["https://a.example/media/carte-hiver.pdf"])


if __name__ == "__main__":
    unittest.main(verbosity=1)
