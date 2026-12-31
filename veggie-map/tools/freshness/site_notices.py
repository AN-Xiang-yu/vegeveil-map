#!/usr/bin/env python3
"""Read dated notices, weekly hours, phone numbers and moving notices from the visible text of a venue's own page.

Only facts come out of this module, never page text:

- notices of temporary or holiday closures and special hours, as date ranges (YYYY-MM-DD) with a type
  ("closed" or "hours") and, when the page gives them, the hours of that day: "fermeture exceptionnelle du
  24/12 au 02/01", "fermé le 25 décembre", "congés annuels du 3 au 24 août", "horaires des fêtes : 31 décembre
  10h-16h", "ouvert le 1er janvier", "réouverture le 5 janvier", in French, English and Chinese;
- the weekly opening hours written in the text ("du mardi au samedi de 12h à 14h30 et de 19h à 22h30"), in the
  OSM opening_hours form, only when every line of the hours block can be read; else "unreadable";
- business phone numbers written next to a phone label ("Tél. : 01 43 55 26 18");
- a strong notice that the place has moved ("nous avons déménagé"), for review only.

Precision comes before recall: a date with no closing or opening word near it, a date in an order, delivery,
booking or event context, a date whose weekday does not match, a year-less date more than 120 days ahead (most
often last year's notice left on the page), or a range longer than 92 days gives nothing. Past notices are
dropped (the reference day is the day the page was fetched).
"""

import datetime
import re
import unicodedata

type Notice = dict[str, str | bool]
type Week = list[list[tuple[int, int]]]

MAX_AHEAD_INFERRED: int = 120
MAX_AHEAD_EXPLICIT: int = 366
MAX_RANGE_DAYS: int = 92
MAX_REOPEN_AHEAD: int = 60
MAX_NOTICES: int = 6
MAX_BLOCK_LINES: int = 24
HEADING_REACH: int = 4
HALF_DAY: re.Pattern[str] = re.compile(
    r"\b(?:lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?"
    r"\s+(?:midi|soir|matin|apres-midi|lunch|evening|morning|night)\b"
)
ABBREVIATION_END: re.Pattern[str] = re.compile(r"\b(?:janv|fevr?|avr|juil|sept?|oct|nov|dec|jan|feb|apr|jun|jul|aug|mar|lun|mer|jeu|ven|sam|dim|mon|tue|wed|thu|fri|sat|sun)$")

MONTHS: dict[str, int] = {
    "janvier": 1, "janv": 1, "jan": 1, "january": 1,
    "fevrier": 2, "fevr": 2, "fev": 2, "february": 2, "feb": 2,
    "mars": 3, "march": 3,
    "avril": 4, "avr": 4, "april": 4, "apr": 4,
    "mai": 5, "may": 5,
    "juin": 6, "june": 6, "jun": 6,
    "juillet": 7, "juil": 7, "july": 7, "jul": 7,
    "aout": 8, "august": 8, "aug": 8,
    "septembre": 9, "sept": 9, "sep": 9, "september": 9,
    "octobre": 10, "oct": 10, "october": 10,
    "novembre": 11, "nov": 11, "november": 11,
    "decembre": 12, "dec": 12, "december": 12,
}
WEEKDAYS: dict[str, int] = {
    "lundi": 0, "mardi": 1, "mercredi": 2, "jeudi": 3, "vendredi": 4, "samedi": 5, "dimanche": 6,
    "monday": 0, "tuesday": 1, "wednesday": 2, "thursday": 3, "friday": 4, "saturday": 5, "sunday": 6,
}
DAY_SHORT: dict[str, int] = {
    "lun": 0, "mar": 1, "mer": 2, "jeu": 3, "ven": 4, "sam": 5, "dim": 6,
    "mon": 0, "tue": 1, "tues": 1, "wed": 2, "thu": 3, "thur": 3, "thurs": 3, "fri": 4, "sat": 5, "sun": 6,
}
DAY_CODES: list[str] = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"]

MONTH_ALT: str = "|".join(sorted(MONTHS, key=len, reverse=True))
MONTH_RE: str = rf"(?:{MONTH_ALT})\b\.?"
WEEKDAY_RE: str = r"(?:" + "|".join(sorted(WEEKDAYS, key=len, reverse=True)) + r")\b"
DAYNUM_RE: str = r"(?:[12]\d|3[01]|0?[1-9])(?:er|eme|e|st|nd|rd|th)?\b"
YEAR_RE: str = r"20\d\d\b"
FULL_FR: str = rf"(?:{WEEKDAY_RE},?\s+)?{DAYNUM_RE}\s+{MONTH_RE}(?:\s+{YEAR_RE})?"
FULL_EN: str = rf"(?:{WEEKDAY_RE},?\s+)?{MONTH_RE}\s+{DAYNUM_RE}(?:,?\s+{YEAR_RE})?"
NUMERIC: str = r"\b(?:[12]\d|3[01]|0?[1-9])\s*/\s*(?:1[0-2]|0?[1-9])(?:\s*/\s*(?:20)?\d\d)?\b|\b(?:[12]\d|3[01]|0?[1-9])\.(?:1[0-2]|0?[1-9])\.20\d\d\b"
FULL: str = rf"(?:{NUMERIC}|{FULL_EN}|{FULL_FR})"
PART: str = rf"(?:{WEEKDAY_RE}\s+)?{DAYNUM_RE}"
RANGE_RE: re.Pattern[str] = re.compile(
    rf"(?:\b(?:du|from)\s+)?(?:\ble\s+)?(?P<a>{FULL}|{PART})\s*(?:\bau\b|\ba\b|\bto\b|\buntil\b|\btill\b|\bthrough\b|-|–|—)\s*(?:\ble\s+)?(?P<b>{FULL})"
)
BETWEEN_RE: re.Pattern[str] = re.compile(rf"\b(?:entre|between)\s+(?:le\s+)?(?P<a>{FULL}|{PART})\s+(?:et|and)\s+(?:le\s+)?(?P<b>{FULL})")
EN_SHARED_RE: re.Pattern[str] = re.compile(
    rf"(?P<m>{MONTH_RE})\s+(?P<a>{DAYNUM_RE})\s*(?:-|–|—|to|through)\s*(?P<b>{DAYNUM_RE})(?:,?\s+(?P<y>{YEAR_RE}))?"
)
LIST_RE: re.Pattern[str] = re.compile(rf"(?:\bles?\s+)?(?P<parts>(?:{PART}\s*(?:,|\bet\b|\band\b|&)\s*(?:\ble\s+)?)+)(?P<b>{FULL})")
SINGLE_RE: re.Pattern[str] = re.compile(FULL)
UNTIL_RE: re.Pattern[str] = re.compile(rf"\b(?:jusqu'?\s?au|jusqu'?\s?a|until|till)\s+(?:le\s+|the\s+)?(?:{WEEKDAY_RE}\s+)?$")
REOPEN_RE: re.Pattern[str] = re.compile(
    r"\b(?:reouverture|reouvrons|reouvre|reouvrira|reouvrirons|rouvre|rouvrons|rouvrira|de retour|retour (?:le|des)|"
    r"reprise (?:le|du service|des services)|reprendrons|reprendra|(?:will )?resume[sd]?|reopen(?:ing|s)?|back (?:on|from))\b[^.!?|]{0,25}$"
)

CN_DATE: str = r"(?:(?P<y{n}>20\d\d)\s*年\s*)?(?P<m{n}>1[0-2]|0?[1-9])\s*月\s*(?P<d{n}>[12]\d|3[01]|0?[1-9])\s*[日号]"
CN_RANGE_RE: re.Pattern[str] = re.compile(
    CN_DATE.format(n=1) + r"\s*(?:至|到|-|–|—|~|～)\s*(?:" + CN_DATE.format(n=2) + r"|(?P<d3>[12]\d|3[01]|0?[1-9])\s*[日号])"
)
CN_SINGLE_RE: re.Pattern[str] = re.compile(CN_DATE.format(n=1))

CLOSED_WORDS: re.Pattern[str] = re.compile(
    r"\bfermee?s?\b|\bfermons\b|\bfermerons\b|\bfermera\b|\bfermeront\b|\bfermetures?\b|\bconges\b|\bvacances\b|\bclosed\b|\bclosure\b|\bpas de service\b|"
    r"\bnous serons absents?\b|休息|停业|关门|闭店|不营业|暂停营业|放假|店休"
)
FARM: re.Pattern[str] = re.compile(r"\b(?:la|une|notre|cette|de|des|du) ferme\b|\bferme (?:du|de|des|bio|urbaine|auberge)\b(?!\s*\d)")
NOT_CLOSED: re.Pattern[str] = re.compile(r"\bpas (?:de )?ferm|\bne ferm\w* pas\b|\bsans fermeture\b|\bnot closed\b|\bno closure\b")
GREETING: re.Pattern[str] = re.compile(r"\bbonnes? (?:vacances|fetes)\b|\bjoyeuses? fetes\b|\bhappy holidays\b|\bbonnes? conges\b")
OPEN_WORDS: re.Pattern[str] = re.compile(
    r"\bouverte?s?\b|\bouverture\b|\bhoraires?\b|\bopen\b|\bopening\b|\bhours\b|营业|开门|营业时间"
)
EARLY_CLOSE: re.Pattern[str] = re.compile(r"\bfermeture (?:anticipee|exceptionnelle a|a)\b|\bfermerons a\b|\bferme(?:ra|rons)? a\b|\bclos(?:e|ing) (?:early|at)\b")
EXCLUDE: re.Pattern[str] = re.compile(
    r"\bcommand|\bprecommand|\blivraison|\bdelivery\b|\breserv|\bbooking|\bretrait\b|\bclick|\binscri|\batelier|\bcours\b|"
    r"\bconcert|\bsoiree|\bevenement|\bevent|\bexpo|\bvernissage|\bspectacle|\bfestival\b|\bmarche de noel\b|\boffre|\bpromo|"
    r"\bconcours|\bcarte cadeau|\bgift|\bvalable|\bmenu\b|\breveillon|\bsoldes\b|\bnewsletter|\bpublie|\bposted\b|\barticle|"
    r"\bcopyright\b|©|\bmentions\b|\bcgv\b|\bconditions\b|\bcandidat|\brecrut|\bstage\b|\bpaiement|\bparution|\bdegustation|"
    r"\bbillet|\bticket|\bbrunch\b|\bmise a jour\b|\bvacances scolaires?\b|\bschool holidays?\b|\bouverture de (?:notre|nos|la|du|votre)\b|\binauguration|\bgrand opening|\bbientot\b|\bcoming soon\b|\bupdated?\b|\boffices?\b|\bbureaux?\b|\bsiege\b|\bboutique en ligne\b|\bexpedition|\bshipping\b|预订|外卖|订购|活动"
)

TIME_RE: str = r"(?:(?:[01]?\d|2[0-4])\s*(?:h|:)\s*(?:[0-5]\d)?(?:\s*(?:am|pm))?|(?:1[0-2]|0?[1-9])\s*(?:am|pm)\b|midi\b|minuit\b|noon\b|midnight\b)"
SPAN_RE: re.Pattern[str] = re.compile(
    rf"(?:\b(?:de|from)\s+)?(?P<a>{TIME_RE}|(?<=de )(?:[01]?\d|2[0-4])\b)\s*(?:-|–|—|\ba\b|\bto\b|\bjusqu'?\s?a\b|\buntil\b|>)\s*(?P<b>{TIME_RE})"
)
FROM_TIME_RE: re.Pattern[str] = re.compile(rf"\b(?:a partir de|des|from|after|apres)\s+(?P<t>{TIME_RE})")
UNTIL_TIME_RE: re.Pattern[str] = re.compile(rf"\b(?:jusqu'?\s?a|until|till|a|at)\s+(?P<t>{TIME_RE})")

DAYGROUP_RE: re.Pattern[str] = re.compile(
    r"(?P<all>\btous les jours\b|\b7\s*j?\s*/\s*7\b|\b7 jours sur 7\b|\beveryday\b|\bevery day\b|\bdaily\b|\b7 days a week\b)"
    r"|(?P<we>\b(?:le |the )?week-?ends?\b)"
    r"|(?:\b(?:du|from|le|les|the)\s+)?(?P<a>" + "|".join(sorted(list(WEEKDAYS) + list(DAY_SHORT), key=len, reverse=True)) + r")s?\b\.?"
    r"(?:\s*(?P<conn>-|–|—|\bau\b|\ba\b|\bto\b|\bthrough\b|,|\bet\b|&|\band\b)\s*(?:le\s+)?(?P<b>"
    + "|".join(sorted(list(WEEKDAYS) + list(DAY_SHORT), key=len, reverse=True)) + r")s?\b\.?)?"
)
EXCEPT_RE: re.Pattern[str] = re.compile(r"^\s*,?\s*(?:sauf|except|ferme(?:e|s)? le)\s+(?:le\s+|les\s+)?(?P<d>" + "|".join(sorted(list(WEEKDAYS) + list(DAY_SHORT), key=len, reverse=True)) + r")s?\b\.?(?:\s*(?:et|and|,)\s*(?:le\s+)?(?P<e>" + "|".join(sorted(list(WEEKDAYS) + list(DAY_SHORT), key=len, reverse=True)) + r")s?\b\.?)?")
HOURS_ANCHOR: re.Pattern[str] = re.compile(
    r"\bhoraires?\b|\bheures d'?\s?ouverture\b|\bopening hours\b|\bopening times\b|\bour hours\b|\bnous sommes ouverts?\b|"
    r"\bouvert(?:e|s)?(?= (?:du|tous|le|les)\b| 7)|\bopen(?= (?:from|every|daily|monday|tuesday|wednesday|thursday|friday|saturday|sunday|7)\b)|营业时间"
)
HOURS_EXCLUDE: re.Pattern[str] = re.compile(
    r"\bbrunch|\blivraison|\bdelivery|\bclick|\bretrait\b|\bhappy hour|\bbureau|\bstandard|\baccueil telephonique|\bservice client|"
    r"\bboutique en ligne|\bsecretariat|\bcommandes?\b|\bmarche\b|\bkitchen closes|\bderniere commande|\bdernier service"
)
FILLER: re.Pattern[str] = re.compile(
    r"^(?:[\s:,;/|&+\-–—.()]|\bet\b|\bde\b|\bdu\b|\ble\b|\bles\b|\bthe\b|\band\b|\bfrom\b|\bpuis\b|\bservice\b|\bmidi\b|"
    r"\bsoir\b|\bdejeuner\b|\bdiner\b|\blunch\b|\bdinner\b|\bnon-?stop\b|\ben continu\b|\bouverts?\b|\bopen\b|\bhoraires?\b|"
    r"\bd'?ouverture\b|\bopening\b|\bhours\b|\bnous sommes\b|\bwe are\b|\bmatin\b|\bapres-midi\b|\bseulement\b|\bonly\b|\bsur place\b)*$"
)
CLOSED_DAY_RE: re.Pattern[str] = re.compile(r"^\s*[:\-–—]?\s*(?:ferme(?:e|s)?|closed|fermeture|repos|off)\b")

PHONE_RE: re.Pattern[str] = re.compile(r"(?:\+33\s?(?:\(0\)\s?)?|0033\s?|\b0)[1-9](?:[\s.\-]?\d{2}){4}\b")
PHONE_LABEL: re.Pattern[str] = re.compile(r"(?:\btel\b|\btelephone\b|\bphone\b|\bappelez|\bappeler|\bcall\b|\bcontact\b|\breservations?\b|☎|📞|电话)[^\d+]{0,12}$")

MOVED: dict[str, str] = {
    "nous avons déménagé": r"\bnous avons demenage\b",
    "nous déménageons": r"\bnous demenageons\b",
    "a déménagé": r"\ba demenage (?:au|a|rue|avenue|boulevard|place)\b",
    "we have moved": r"\bwe(?: have|'ve) moved\b",
    "has moved to": r"\bhas moved to\b",
}


def fold(text: str) -> str:
    """Lower-case a text, strip accents and unify apostrophes and spaces.

    Args:
        text: Any text.

    Returns:
        The folded text (same length rules as common.fold, plus ’ read as ').
    """
    decomposed: str = unicodedata.normalize("NFKD", text)
    stripped: str = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return stripped.lower().replace("\u2019", "'").replace("\u00a0", " ").replace("\u202f", " ")


# ---------------------------------------------------------------------------
# Dates


def read_date(text: str) -> tuple[int | None, int | None, int | None, int | None] | None:
    """Read one date expression found by the patterns above.

    Args:
        text: A folded date such as "24/12", "lundi 3 aout", "december 24th, 2026", "1er janvier", or a bare day "24".

    Returns:
        (day, month or None, year or None, weekday or None), or None when the text is not a date.
    """
    value: str = text.strip()
    weekday: int | None = None
    name: str
    number: int
    for name, number in WEEKDAYS.items():
        if re.match(rf"{name}\b,?\s*", value):
            weekday = number
            value = re.sub(rf"^{name}\b,?\s*", "", value)
            break
    numeric: re.Match[str] | None = re.fullmatch(r"(\d{1,2})\s*[/.]\s*(\d{1,2})(?:\s*[/.]\s*(\d{2,4}))?", value)
    if numeric:
        year_text: str | None = numeric.group(3)
        year: int | None = None
        if year_text:
            year = int(year_text) + (2000 if len(year_text) == 2 else 0)
        return (int(numeric.group(1)), int(numeric.group(2)), year, weekday)
    french: re.Match[str] | None = re.fullmatch(rf"(\d{{1,2}})(?:er|eme|e|st|nd|rd|th)?\s+({MONTH_ALT})\.?(?:\s+(\d{{4}}))?", value)
    if french:
        return (int(french.group(1)), MONTHS[french.group(2)], int(french.group(3)) if french.group(3) else None, weekday)
    english: re.Match[str] | None = re.fullmatch(rf"({MONTH_ALT})\.?\s+(\d{{1,2}})(?:st|nd|rd|th)?(?:,?\s+(\d{{4}}))?", value)
    if english:
        return (int(english.group(2)), MONTHS[english.group(1)], int(english.group(3)) if english.group(3) else None, weekday)
    bare: re.Match[str] | None = re.fullmatch(r"(\d{1,2})(?:er|eme|e|st|nd|rd|th)?", value)
    if bare:
        return (int(bare.group(1)), None, None, weekday)
    return None


def make_date(year: int, month: int, day: int) -> datetime.date | None:
    """Build a date, or nothing when it does not exist.

    Args:
        year: The year.
        month: 1 to 12.
        day: 1 to 31.

    Returns:
        The date or None.
    """
    try:
        return datetime.date(year, month, day)
    except ValueError:
        return None


def candidates(day: int, month: int, year: int | None, weekday: int | None, ref: datetime.date) -> list[datetime.date]:
    """List the dates a day and month can stand for around the reference day.

    Args:
        day: Day of the month.
        month: Month.
        year: The year when written, else None.
        weekday: The weekday when written (Monday 0), checked against each candidate.
        ref: The day the page was read.

    Returns:
        The possible dates, oldest first; with a written year, at most that one.
    """
    years: list[int] = [year] if year is not None else [ref.year - 1, ref.year, ref.year + 1]
    found: list[datetime.date] = []
    one: int
    for one in years:
        date: datetime.date | None = make_date(one, month, day)
        if date is not None and (weekday is None or date.weekday() == weekday):
            found.append(date)
    return found


def resolve_range(
    start: tuple[int | None, int | None, int | None, int | None], end: tuple[int | None, int | None, int | None, int | None], ref: datetime.date
) -> tuple[datetime.date, datetime.date, bool] | None:
    """Turn two read dates into a range, choosing years when they are not written.

    The end is the first possible date not before the reference day; the start is the latest possible date not
    after the end (a start without a month takes the end's month, or the month before when its day is larger).

    Args:
        start: read_date() of the start.
        end: read_date() of the end (it has a month).
        ref: The day the page was read.

    Returns:
        (start, end, year inferred), or None when the range is past, too far ahead, too long or impossible.
    """
    end_day: int | None = end[0]
    end_month: int | None = end[1]
    if end_day is None or end_month is None:
        return None
    start_day: int | None = start[0]
    start_month: int | None = start[1]
    if start_day is None:
        return None
    if start_month is None:
        start_month = end_month if start_day <= end_day else (end_month - 2) % 12 + 1
    start_year: int | None = start[2]
    end_year: int | None = end[2]
    if end_year is not None and start_year is None:
        start_year = end_year if (start_month, start_day) <= (end_month, end_day) else end_year - 1
    inferred: bool = end_year is None
    ends: list[datetime.date] = [d for d in candidates(end_day, end_month, end_year, end[3], ref) if d >= ref]
    if not ends:
        return None
    last: datetime.date = ends[0]
    starts: list[datetime.date] = [d for d in candidates(start_day, start_month, start_year, start[3], ref) if d <= last]
    if not starts and start_year is None:
        starts = [d for d in candidates(start_day, start_month, last.year - 1, start[3], ref) if d <= last]
    if not starts:
        return None
    first: datetime.date = starts[-1]
    if (last - first).days > MAX_RANGE_DAYS:
        return None
    limit: int = MAX_AHEAD_INFERRED if inferred else MAX_AHEAD_EXPLICIT
    if (first - ref).days > limit:
        return None
    return (first, last, inferred)


def resolve_single(date: tuple[int | None, int | None, int | None, int | None], ref: datetime.date) -> tuple[datetime.date, bool] | None:
    """Turn one read date into a day, choosing the year when it is not written.

    Args:
        date: read_date() of the day (it has a month).
        ref: The day the page was read.

    Returns:
        (day, year inferred), or None when it is past, too far ahead or impossible.
    """
    if date[0] is None or date[1] is None:
        return None
    found: list[datetime.date] = [d for d in candidates(date[0], date[1], date[2], date[3], ref) if d >= ref]
    if not found:
        return None
    limit: int = MAX_AHEAD_INFERRED if date[2] is None else MAX_AHEAD_EXPLICIT
    if (found[0] - ref).days > limit:
        return None
    return (found[0], date[2] is None)


def find_dates(clause: str, ref: datetime.date) -> list[tuple[int, int, datetime.date, datetime.date, bool, str]]:
    """Find every date, range and list of days in a folded clause.

    Args:
        clause: Folded text of one clause.
        ref: The day the page was read.

    Returns:
        (start offset, end offset, first day, last day, year inferred, form) in text order; form is "range",
        "list", "single", "until" (a day after "jusqu'au") or "reopen" (a day after "réouverture le"). A list
        of days gives one entry per day. Expressions that cannot be resolved (past, ambiguous) are left out but
        their text is still consumed, so no part of them is read again as another date.
    """
    taken: list[tuple[int, int]] = []
    found: list[tuple[int, int, datetime.date, datetime.date, bool, str]] = []

    def free(a: int, b: int) -> bool:
        """Tell whether a stretch of the clause is not part of a date already read.

        Args:
            a: Start offset.
            b: End offset.

        Returns:
            True when it overlaps nothing taken.
        """
        return all(b <= x or a >= y for x, y in taken)

    match: re.Match[str]
    pattern: re.Pattern[str]
    for pattern in (CN_RANGE_RE,):
        for match in pattern.finditer(clause):
            if not free(match.start(), match.end()):
                continue
            taken.append((match.start(), match.end()))
            month_end: str | None = match.group("m2")
            day_end: str | None = match.group("d2") or match.group("d3")
            end_read: tuple[int | None, int | None, int | None, int | None] = (
                int(day_end or 0), int(month_end or match.group("m1")), int(match.group("y2") or match.group("y1") or 0) or None, None
            )
            start_read: tuple[int | None, int | None, int | None, int | None] = (
                int(match.group("d1")), int(match.group("m1")), int(match.group("y1") or 0) or None, None
            )
            got: tuple[datetime.date, datetime.date, bool] | None = resolve_range(start_read, end_read, ref)
            if got:
                found.append((match.start(), match.end(), got[0], got[1], got[2], "range"))
    for pattern in (BETWEEN_RE, RANGE_RE):
        for match in pattern.finditer(clause):
            if not free(match.start(), match.end()):
                continue
            a_read: tuple[int | None, int | None, int | None, int | None] | None = read_date(match.group("a"))
            b_read: tuple[int | None, int | None, int | None, int | None] | None = read_date(match.group("b"))
            if a_read is None or b_read is None or b_read[1] is None:
                continue
            taken.append((match.start(), match.end()))
            pair: tuple[datetime.date, datetime.date, bool] | None = resolve_range(a_read, b_read, ref)
            if pair:
                found.append((match.start(), match.end(), pair[0], pair[1], pair[2], "range"))
    for match in EN_SHARED_RE.finditer(clause):
        if not free(match.start(), match.end()):
            continue
        month_number: int = MONTHS[match.group("m").rstrip(".")]
        year_value: int | None = int(match.group("y")) if match.group("y") else None
        start_en: tuple[int | None, int | None, int | None, int | None] | None = read_date(match.group("a"))
        end_en: tuple[int | None, int | None, int | None, int | None] | None = read_date(match.group("b"))
        if start_en is None or end_en is None:
            continue
        taken.append((match.start(), match.end()))
        shared: tuple[datetime.date, datetime.date, bool] | None = resolve_range(
            (start_en[0], month_number, year_value, None), (end_en[0], month_number, year_value, None), ref
        )
        if shared:
            found.append((match.start(), match.end(), shared[0], shared[1], shared[2], "range"))
    for match in LIST_RE.finditer(clause):
        if not free(match.start(), match.end()):
            continue
        if re.search(rf"\b{MONTH_RE}\s*$", clause[: match.start()]):
            continue  # "december 31st & january 1st": the first day has its own month, read as two single days
        last_read: tuple[int | None, int | None, int | None, int | None] | None = read_date(match.group("b"))
        if last_read is None or last_read[1] is None:
            continue
        taken.append((match.start(), match.end()))
        days: list[tuple[int | None, int | None, int | None, int | None]] = []
        piece: str
        for piece in re.findall(PART, match.group("parts")):
            part_read: tuple[int | None, int | None, int | None, int | None] | None = read_date(piece)
            if part_read is not None and part_read[0] is not None:
                days.append((part_read[0], last_read[1], last_read[2], part_read[3]))
        days.append(last_read)
        one: tuple[int | None, int | None, int | None, int | None]
        for one in days:
            single: tuple[datetime.date, bool] | None = resolve_single(one, ref)
            if single:
                found.append((match.start(), match.end(), single[0], single[0], single[1], "list"))
    for pattern in (CN_SINGLE_RE, SINGLE_RE):
        for match in pattern.finditer(clause):
            if not free(match.start(), match.end()):
                continue
            taken.append((match.start(), match.end()))
            read: tuple[int | None, int | None, int | None, int | None] | None
            if pattern is CN_SINGLE_RE:
                read = (int(match.group("d1")), int(match.group("m1")), int(match.group("y1") or 0) or None, None)
            else:
                read = read_date(match.group(0))
            if read is None:
                continue
            before: str = clause[max(0, match.start() - 40): match.start()]
            if REOPEN_RE.search(before):
                reopen: tuple[datetime.date, bool] | None = resolve_single(read, ref)
                if reopen and 0 < (reopen[0] - ref).days <= MAX_REOPEN_AHEAD:
                    found.append((match.start(), match.end(), ref, reopen[0], reopen[1], "reopen"))
                continue
            if UNTIL_RE.search(before):
                until: tuple[datetime.date, bool] | None = resolve_single(read, ref)
                if until and (until[0] - ref).days <= MAX_RANGE_DAYS:
                    found.append((match.start(), match.end(), ref, until[0], until[1], "until"))
                continue
            day_found: tuple[datetime.date, bool] | None = resolve_single(read, ref)
            if day_found:
                found.append((match.start(), match.end(), day_found[0], day_found[0], day_found[1], "single"))
    found.sort(key=lambda item: (item[0], item[2]))
    return found


# ---------------------------------------------------------------------------
# Times


def read_time(text: str) -> int | None:
    """Read one time of day.

    Args:
        text: A folded time such as "12h", "12h30", "19:00", "7pm", "10:30 am", "midi", "minuit".

    Returns:
        Minutes after midnight (24:00 is 1440), or None.
    """
    value: str = text.strip()
    if value in ("midi", "noon"):
        return 720
    if value in ("minuit", "midnight"):
        return 1440
    match: re.Match[str] | None = re.fullmatch(r"(\d{1,2})\s*(?:h|:)?\s*(\d{2})?\s*(am|pm)?", value)
    if not match:
        return None
    hours: int = int(match.group(1))
    minutes: int = int(match.group(2) or 0)
    suffix: str | None = match.group(3)
    if suffix == "pm" and hours < 12:
        hours += 12
    if suffix == "am" and hours == 12:
        hours = 0
    if hours > 24 or minutes > 59 or (hours == 24 and minutes):
        return None
    return hours * 60 + minutes


def clock(minutes: int) -> str:
    """Write minutes after midnight as HH:MM.

    Args:
        minutes: 0 to 2880 (a time past midnight is written as the next day's hour).

    Returns:
        For example "09:30", "24:00".
    """
    if minutes > 1440:
        minutes -= 1440
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def read_spans(text: str) -> list[tuple[int, int]] | None:
    """Read every time span of a stretch of folded text.

    Args:
        text: Text such as "de 12h a 14h30 et de 19h a 22h30".

    Returns:
        The spans (an end not after its start runs past midnight), or None when one span is impossible.
    """
    spans: list[tuple[int, int]] = []
    match: re.Match[str]
    for match in SPAN_RE.finditer(text):
        start: int | None = read_time(match.group("a"))
        end: int | None = read_time(match.group("b"))
        if start is None or end is None or start >= 1440:
            return None
        if end <= start:
            end += 1440
        if end - start < 30 or end - start > 20 * 60:
            return None
        spans.append((start, end))
    return spans


# ---------------------------------------------------------------------------
# Notices


def clauses(lines: list[str]) -> list[tuple[str, str]]:
    """Cut the visible lines of a page into folded clauses, each with the heading above it.

    Args:
        lines: The page's visible text, one block per line.

    Returns:
        (clause, heading) pairs. The heading is the folded previous line when it is short (under 60 characters);
        when that line has a digit (a dated line of a list), the heading of that line is kept instead, for at most
        HEADING_REACH lines, so every line of "Fermetures : / Aligre : 31 décembre / Beaubourg : 1er janvier"
        has the heading "fermetures".
    """
    out: list[tuple[str, str]] = []
    previous: str = ""
    inherited: str = ""
    reach: int = 0
    line: str
    for line in lines:
        folded: str = " ".join(fold(line).split())
        if not folded:
            continue
        heading: str = previous if len(previous) < 60 else ""
        if heading and re.search(r"\d", heading) and inherited and reach < HEADING_REACH:
            heading = inherited
            reach += 1
        elif heading and not re.search(r"\d", heading):
            inherited = heading
            reach = 0
        else:
            inherited = ""
        pieces: list[str] = []
        part: str
        for part in re.split(r"(?<=[!?;])\s+|(?<=[a-z\u4e00-\u9fff)])\.\s+|\s+\|\s+|。|！", folded):
            if pieces and ABBREVIATION_END.search(pieces[-1]):
                pieces[-1] = f"{pieces[-1]}. {part.strip()}"  # "18 déc. au 3 janv.": the dot of a short month
            elif part.strip():
                pieces.append(part.strip())
        for part in pieces:
            out.append((part, heading))
        previous = folded
    return out


BRANCH_RE: re.Pattern[str] = re.compile(
    r"^[^a-z0-9]{0,3}(?P<place>[a-z][a-z'\-]{2,20}(?: [a-z][a-z'\-]{2,20})?)\s*(?::\s|(?= (?:ouverte?s?|open|closed|fermee?s?|ferme|fermeture)\b))"
)
NOT_BRANCH: set[str] = {
    "restaurant", "le restaurant", "boutique", "la boutique", "magasin", "le magasin", "cafe", "le cafe", "salon", "bar", "le bar",
    "nous", "we", "the", "our", "notre", "shop", "store", "cuisine", "equipe", "team", "cantine", "la cantine", "epicerie",
    "horaires", "hours", "info", "infos", "information", "informations", "attention", "important", "note", "notice", "news",
    "actualite", "actualites", "fermeture", "fermetures", "ouverture", "ouvertures", "conges", "vacances", "exceptionnellement",
    "exceptionnel", "exceptionnelle", "ferme", "fermee", "ouvert", "ouverte", "closed", "open", "aujourd'hui", "today", "demain",
    "tomorrow", "lieu", "la maison", "maison", "brasserie", "la brasserie", "bistrot", "le bistrot", "pizzeria", "la pizzeria",
    "creperie", "la creperie", "boulangerie", "la boulangerie", "patisserie", "la patisserie", "traiteur", "tous", "all", "also",
    "noel", "nouvel an", "jour de l'an", "reveillon", "fetes", "holidays", "holiday", "christmas", "new year", "et", "and", "puis",
}


def branch_of(clause: str) -> tuple[str, str]:
    """Split off the branch name a clause starts with, as on a site of several places ("aligre : 31 décembre").

    Args:
        clause: A folded clause.

    Returns:
        (place, rest): place is the branch name ("" when the clause names none), rest the clause after it.
    """
    match: re.Match[str] | None = BRANCH_RE.match(clause)
    if match is None:
        return "", clause
    place: str = match.group("place")
    if place in NOT_BRANCH or place.split()[0] in NOT_BRANCH or place.split()[0] in WEEKDAYS or place.split()[0] in MONTHS:
        return "", clause
    return place, clause[match.end():].lstrip()


def easter(year: int) -> datetime.date:
    """Give Easter Sunday of a year (Gregorian computus).

    Args:
        year: The year.

    Returns:
        The date.
    """
    a: int = year % 19
    b: int = year // 100
    c: int = year % 100
    d: int = (19 * a + b - b // 4 - (b - (b + 8) // 25 + 1) // 3 + 15) % 30
    e: int = (32 + 2 * (b % 4) + 2 * (c // 4) - d - c % 4) % 7
    f: int = d + e - 7 * ((a + 11 * d + 22 * e) // 451) + 114
    return datetime.date(year, f // 31, f % 31 + 1)


def holiday_like(day: datetime.date) -> bool:
    """Tell whether a day is a French public holiday or Christmas / New Year's Eve, the days sites give hours for.

    Args:
        day: The day.

    Returns:
        True for 1 January, Easter Monday, 1 and 8 May, Ascension, Whit Monday, 14 July, 15 August, 1 and 11
        November, 24, 25 and 31 December.
    """
    if (day.month, day.day) in {(1, 1), (5, 1), (5, 8), (7, 14), (8, 15), (11, 1), (11, 11), (12, 24), (12, 25), (12, 31)}:
        return True
    sunday: datetime.date = easter(day.year)
    return day in {sunday + datetime.timedelta(days=n) for n in (1, 39, 50)}


def only_spans(text: str) -> bool:
    """Tell whether a stretch of folded text is only time spans ("9h30-16h", ": 10h - 14h et 18h - 22h").

    Args:
        text: Folded text after a date.

    Returns:
        True when it has at least one span and nothing but spans, separators and "et" / "and".
    """
    spans: list[tuple[int, int]] | None = read_spans(text)
    if not spans:
        return False
    return not SPAN_RE.sub(" ", text).strip(" :-–—,;.()&").replace(" et ", " ").replace(" and ", " ").strip(" :-–—,;.()&")


def kind_of(text: str) -> str:
    """Tell which kind of notice word a stretch of folded text has, the last one winning.

    Args:
        text: Folded text before a date (or after it, for "25 décembre : fermé").

    Returns:
        "early" (an early closing: "fermeture anticipée à 17h"), "closed", "open" or "".
    """
    cleaned: str = GREETING.sub(" ", FARM.sub(" ", text))
    best: tuple[int, str] = (-1, "")
    match: re.Match[str] | None
    for match in EARLY_CLOSE.finditer(cleaned):
        best = max(best, (match.start(), "early"))
    for match in CLOSED_WORDS.finditer(cleaned):
        if NOT_CLOSED.search(cleaned[max(0, match.start() - 12): match.end() + 4]):
            best = max(best, (match.start(), "open"))
        elif not EARLY_CLOSE.search(cleaned[max(0, match.start() - 2): match.end() + 14]):
            best = max(best, (match.start(), "closed"))
    for match in OPEN_WORDS.finditer(cleaned):
        best = max(best, (match.start(), "open"))
    return best[1]


def notice_hours(text: str, kind: str) -> dict[str, str] | None:
    """Read the hours a notice gives for its day.

    Args:
        text: Folded text after (or around) the date, up to the next date.
        kind: "early", "closed" or "open".

    Returns:
        {"hours": "10:00-16:00"}, {"opens": "18:00"}, {"closes": "17:00"}, {} when none is given, or None when
        the text is contradictory (times next to a plain closure, an unreadable span).
    """
    spans: list[tuple[int, int]] | None = read_spans(text)
    if spans is None:
        return None
    if spans:
        if kind == "closed":
            return None
        return {"hours": ",".join(f"{clock(a)}-{clock(b)}" for a, b in spans)}
    after: re.Match[str] | None = FROM_TIME_RE.search(text)
    until: re.Match[str] | None = UNTIL_TIME_RE.search(text)
    if kind in ("early", "closed"):
        moment: re.Match[str] | None = after if kind == "closed" else (until or after)
        if moment is None:
            return {} if kind == "closed" else None
        minutes: int | None = read_time(moment.group("t"))
        return {"closes": clock(minutes)} if minutes is not None else None
    if after is not None:
        opens: int | None = read_time(after.group("t"))
        return {"opens": clock(opens)} if opens is not None else None
    if until is not None:
        closes: int | None = read_time(until.group("t"))
        return {"closes": clock(closes)} if closes is not None else None
    return {}


def find_notices(lines: list[str], ref: datetime.date, url: str) -> list[Notice]:
    """Find the dated closure and special-hours notices of one page.

    Args:
        lines: The page's visible text, one block per line.
        ref: The day the page was read; notices ending before it are dropped.
        url: The page address, kept with each notice.

    Returns:
        Notices {type: "closed" | "hours", from?, to, hours?, opens?, closes?, reopen?, url, d, inferred?}, nearest
        first, at most MAX_NOTICES; consecutive days of the same kind are joined.
    """
    notices: list[Notice] = []
    clause: str
    heading: str
    whole: str
    for whole, heading in clauses(lines):
        if EXCLUDE.search(whole):
            continue
        place: str
        place, clause = branch_of(whole)
        heading_kind: str = kind_of(heading) if heading and not EXCLUDE.search(heading) else ""
        last_kind: str = ""
        dates: list[tuple[int, int, datetime.date, datetime.date, bool, str]] = find_dates(clause, ref)
        index: int
        for index, (start, end, first, last, inferred, form) in enumerate(dates):
            previous_end: int = 0
            other: tuple[int, int, datetime.date, datetime.date, bool, str]
            for other in dates[:index]:
                if other[1] <= start:
                    previous_end = max(previous_end, other[1])
            next_start: int = len(clause)
            for other in dates[index + 1:]:
                if other[0] >= end:
                    next_start = min(next_start, other[0])
                    break
            before: str = clause[previous_end:start]
            after: str = clause[end:next_start]
            kind: str = ""
            follows: re.Match[str] | None = re.match(r"^\s*[:\-–—,]?\s*(?:\(?\s*inclus\)?\s*)?[:\-–—,]?\s*(\S+(?:\s+\S+){0,2})", after)
            if follows and kind_of(follows.group(1)):
                kind = kind_of(follows.group(1))
            if not kind:
                kind = kind_of(before)
            if not kind and before.strip(" :-–—,&") in ("", "et", "and", "ou", "or") and last_kind:
                kind = last_kind  # "ouvert le 31 décembre & le 1er janvier": the second day shares the first's word
            if not kind and not before.strip(" :-–—,") and heading_kind:
                kind = heading_kind
            if not kind and not before.strip(" :-–—,") and form in ("single", "list") and only_spans(after) and holiday_like(first):
                kind = "open"  # "31 décembre : 9h30-16h", a holiday and its hours alone (other days: an event's times)
            if kind == "closed" and form in ("single", "list") and re.match(rf"^\s*,?\s*(?:a|at)\s+{TIME_RE}", after):
                kind = "early"  # "fermera ses portes le 31 décembre à 17h"
            if kind == "open" and heading_kind == "closed" and not read_spans(after or before):
                continue  # "Fermetures : ... (ouvert le 31 midi) et 1er janvier": an opening without hours under a closure heading
            last_kind = kind
            if form in ("reopen", "until") and kind != "closed":
                if form == "reopen" and kind in ("", "open"):
                    kind = "closed"
                else:
                    continue
            if not kind:
                continue
            hours: dict[str, str] | None = notice_hours(after if after.strip() else before, kind)
            if hours is None:
                continue
            notice: Notice = {"type": "closed" if kind == "closed" else "hours"}
            if form == "reopen":
                notice["to"] = (last - datetime.timedelta(days=1)).isoformat()
                notice["reopen"] = last.isoformat()
                if (last - ref).days < 1:
                    continue
            elif form == "until":
                notice["to"] = last.isoformat()
            else:
                notice["from"] = first.isoformat()
                notice["to"] = last.isoformat()
            if kind == "early" and "closes" not in hours and "hours" not in hours:
                continue
            notice.update(hours)
            notice["url"] = url
            notice["d"] = ref.isoformat()
            if inferred:
                notice["inferred"] = True
            if place:
                notice["place"] = place
            notices.append(notice)
    return tidy_notices(notices)


def tidy_notices(notices: list[Notice]) -> list[Notice]:
    """Remove repeats, join consecutive days of the same kind, drop a reopening that only repeats a range's end.

    Args:
        notices: Notices of one or several pages.

    Returns:
        The notices, nearest first, at most MAX_NOTICES.
    """
    unique: list[Notice] = []
    seen: set[str] = set()
    notice: Notice
    detailed: set[str] = {
        f"{n.get('from')}/{n['to']}/{n.get('place', '')}" for n in notices if n["type"] == "hours" and ("hours" in n or "opens" in n or "closes" in n)
    }
    for notice in notices:
        if notice["type"] == "hours" and not ("hours" in notice or "opens" in notice or "closes" in notice):
            if f"{notice.get('from')}/{notice['to']}/{notice.get('place', '')}" in detailed:
                continue  # the same day with its hours given elsewhere on the site
        key: str = repr(sorted((k, v) for k, v in notice.items() if k not in ("url", "d", "inferred")))
        if key not in seen:
            seen.add(key)
            unique.append(notice)
    ranges: list[Notice] = [n for n in unique if "from" in n and n["type"] == "closed"]
    kept: list[Notice] = []
    for notice in unique:
        if "reopen" in notice and any(r["to"] == notice["to"] for r in ranges):
            continue
        if "from" not in notice and notice["type"] == "closed" and any(r["to"] == notice["to"] for r in ranges):
            continue
        if "from" not in notice and "reopen" not in notice and notice["type"] == "closed" and any(
            "reopen" in r and r["to"] == notice["to"] and r.get("place") == notice.get("place") for r in unique
        ):
            continue  # "fermé jusqu'au 6 janvier, réouverture le 7": one notice
        kept.append(notice)
    kept.sort(key=lambda n: (str(n.get("place") or ""), str(n.get("from") or n["to"]), str(n["to"]), str(n["type"])))
    joined: list[Notice] = []
    for notice in kept:
        if joined and simple_day(joined[-1]) and simple_day(notice) and joined[-1]["type"] == notice["type"] == "closed" and joined[-1].get("place") == notice.get("place"):
            last_to: datetime.date = datetime.date.fromisoformat(str(joined[-1]["to"]))
            this_from: datetime.date = datetime.date.fromisoformat(str(notice["from"]))
            if (this_from - last_to).days == 1:
                joined[-1] = {**joined[-1], "to": notice["to"]}
                continue
            if this_from <= last_to:
                if str(notice["to"]) > str(joined[-1]["to"]):
                    joined[-1] = {**joined[-1], "to": notice["to"]}
                continue
        joined.append(notice)
    joined.sort(key=lambda n: (str(n.get("from") or n["to"]), str(n["to"]), str(n["type"])))
    return joined[:MAX_NOTICES]


def simple_day(notice: Notice) -> bool:
    """Tell whether a notice is a plain closure with a start and an end and no hours.

    Args:
        notice: A notice.

    Returns:
        True for {type: closed, from, to} without hours or reopening.
    """
    return "from" in notice and not any(k in notice for k in ("hours", "opens", "closes", "reopen"))


def special_from_spec(specs: object, ref: datetime.date, url: str) -> list[Notice]:
    """Read the special dates of schema.org openingHoursSpecification entries (validFrom / validThrough).

    Args:
        specs: The openingHoursSpecification value (one entry or a list).
        ref: The day the page was read; past entries are dropped.
        url: The page address.

    Returns:
        Notices: "closed" when the entry has no hours or opens equals closes (00:00-00:00), else "hours".
    """
    items: list[object] = specs if isinstance(specs, list) else [specs]
    out: list[Notice] = []
    item: object
    for item in items:
        if not isinstance(item, dict):
            continue
        valid_from: str = str(item.get("validFrom") or "")[:10]
        valid_to: str = str(item.get("validThrough") or valid_from)[:10]
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", valid_from) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", valid_to):
            continue
        try:
            first: datetime.date = datetime.date.fromisoformat(valid_from)
            last: datetime.date = datetime.date.fromisoformat(valid_to)
        except ValueError:
            continue
        if last < ref or last < first or (last - first).days > MAX_RANGE_DAYS or (first - ref).days > MAX_AHEAD_EXPLICIT:
            continue
        opens: str = str(item.get("opens") or "")[:5]
        closes: str = str(item.get("closes") or "")[:5]
        notice: Notice = {"type": "closed", "from": first.isoformat(), "to": last.isoformat()}
        if re.fullmatch(r"\d{2}:\d{2}", opens) and re.fullmatch(r"\d{2}:\d{2}", closes) and opens != closes:
            notice = {"type": "hours", "from": first.isoformat(), "to": last.isoformat(), "hours": f"{opens}-{'24:00' if closes == '23:59' else closes}"}
        notice["url"] = url
        notice["d"] = ref.isoformat()
        out.append(notice)
    return out


def is_special(item: object) -> bool:
    """Tell whether an openingHoursSpecification entry is for special dates (a validity of at most 92 days).

    Args:
        item: One entry.

    Returns:
        True when it has validFrom and validThrough at most MAX_RANGE_DAYS apart.
    """
    if not isinstance(item, dict) or not item.get("validFrom"):
        return False
    try:
        first: datetime.date = datetime.date.fromisoformat(str(item.get("validFrom"))[:10])
        last: datetime.date = datetime.date.fromisoformat(str(item.get("validThrough") or item.get("validFrom"))[:10])
    except ValueError:
        return False
    return 0 <= (last - first).days <= MAX_RANGE_DAYS


# ---------------------------------------------------------------------------
# Weekly hours written in the text


def day_set(match: re.Match[str]) -> list[int] | None:
    """Turn a day-group match into the weekdays it names.

    Args:
        match: A DAYGROUP_RE match.

    Returns:
        Weekdays (Monday 0), or None when a name is not a day.
    """
    if match.group("all"):
        return [0, 1, 2, 3, 4, 5, 6]
    if match.group("we"):
        return [5, 6]
    first: int | None = day_number(match.group("a"))
    if first is None:
        return None
    if not match.group("b"):
        return [first]
    second: int | None = day_number(match.group("b"))
    if second is None:
        return None
    if match.group("conn") in (",", "et", "&", "and"):
        return sorted({first, second})
    days: list[int] = []
    step: int
    for step in range(7):
        day: int = (first + step) % 7
        days.append(day)
        if day == second:
            break
    return days


def day_number(name: str) -> int | None:
    """Give the weekday number of a day name or abbreviation.

    Args:
        name: Folded name such as "lundi", "lun", "mon", "tuesday".

    Returns:
        Monday 0 to Sunday 6, or None.
    """
    word: str = name.rstrip(".").rstrip("s") if name.rstrip(".") not in WEEKDAYS and name.rstrip(".") not in DAY_SHORT else name.rstrip(".")
    if word in WEEKDAYS:
        return WEEKDAYS[word]
    return DAY_SHORT.get(word)


def parse_block(text: str) -> tuple[Week, int] | None:
    """Read a block of weekly hours: day groups each followed by time spans or a closed word.

    Args:
        text: Folded text of the block, lines joined by " | ".

    Returns:
        (week, rules read), or None when the block is not wholly readable (a day group with no hours, hours
        with no day, two day groups in a row, other words in between).
    """
    if HALF_DAY.search(text):
        return None  # "(fermé dimanche midi)": a half-day rule this reader cannot write
    week: Week = [[] for _ in range(7)]
    tokens: list[tuple[int, int, str, object]] = []
    match: re.Match[str]
    reach: int = 0
    for match in DAYGROUP_RE.finditer(text):
        if match.start() < reach:
            continue
        days: list[int] | None = day_set(match)
        if days is None:
            return None
        end: int = match.end()
        excepted: re.Match[str] | None = EXCEPT_RE.match(text[end:])
        if excepted:
            removed: set[int] = {d for d in (day_number(excepted.group("d")), day_number(excepted.group("e") or "")) if d is not None}
            days = [d for d in days if d not in removed]
            end += excepted.end()
        reach = end
        tokens.append((match.start(), end, "days", days))
    for match in SPAN_RE.finditer(text):
        if any(a < match.end() and match.start() < b for a, b, _, _ in tokens):
            continue
        spans: list[tuple[int, int]] | None = read_spans(match.group(0))
        if not spans:
            return None
        tokens.append((match.start(), match.end(), "spans", spans))
    for match in re.finditer(r"\bferme(?:e|s)?\b|\bclosed\b|\brepos\b", text):
        if any(a < match.end() and match.start() < b for a, b, _, _ in tokens):
            continue
        tokens.append((match.start(), match.end(), "off", None))
    tokens.sort(key=lambda item: item[0])
    rules: int = 0
    current: list[int] | None = None
    had_times: bool = False
    cursor: int = 0
    token: tuple[int, int, str, object]
    for token in tokens:
        gap: str = text[cursor:token[0]]
        if not FILLER.match(gap):
            if rules and current is None and "|" in gap:
                break
            return None
        cursor = token[1]
        if token[2] == "days":
            if current is not None and not had_times:
                return None
            current = list(token[3])  # type: ignore[call-overload]
            had_times = False
            continue
        if current is None:
            return None
        if token[2] == "off":
            if had_times:
                return None
            for day in current:
                week[day] = []
            rules += 1
            had_times = True
            current = None
            continue
        for day in current:
            week[day] = sorted(week[day] + list(token[3]))  # type: ignore[call-overload]
        if not had_times:
            rules += 1
        had_times = True
    if current is not None and not had_times:
        return None
    if not rules or not any(week):
        return None
    return (week, rules)


def text_hours(lines: list[str]) -> tuple[Week | None, bool]:
    """Find the weekly opening hours written in a page's text.

    Args:
        lines: The page's visible text, one block per line.

    Returns:
        (week, seen): the week when exactly one readable hours block was found (several blocks must agree);
        seen is True when an hours block with times was there at all (so "unreadable" can be told apart from
        "none").
    """
    folded: list[str] = [" ".join(fold(line).split()) for line in lines]
    weeks: list[Week] = []
    seen: bool = False
    index: int
    line: str
    for index, line in enumerate(folded):
        anchor: re.Match[str] | None = HOURS_ANCHOR.search(line)
        if not anchor:
            continue
        context: str = " ".join(folded[max(0, index - 1): index + 1])
        if HOURS_EXCLUDE.search(context):
            continue
        block_lines: list[str] = [line[anchor.start():]]
        following: str
        truncated: bool = True
        for following in folded[index + 1: index + 1 + MAX_BLOCK_LINES]:
            if not (DAYGROUP_RE.search(following) or SPAN_RE.search(following) or re.search(r"\bferme|\bclosed", following)):
                truncated = False
                break
            if HOURS_EXCLUDE.search(following) or HOURS_ANCHOR.search(following) and following != block_lines[-1]:
                truncated = False
                break
            block_lines.append(following)
        if index + 1 + MAX_BLOCK_LINES >= len(folded):
            truncated = False
        block: str = " | ".join(block_lines)
        block = HOURS_ANCHOR.sub(" ", block, count=1)
        if not SPAN_RE.search(block):
            continue
        seen = True
        if truncated:
            continue
        if EXCLUDE.search(block) and re.search(r"\bcommand|\blivraison|\bdelivery|\bbrunch|\breveillon|\bmenu\b", block):
            continue
        parsed: tuple[Week, int] | None = parse_block(block)
        if parsed is not None and (parsed[1] >= 2 or sum(1 for day in parsed[0] if day) >= 5):
            weeks.append(parsed[0])
    if not weeks:
        return (None, seen)
    first: Week = weeks[0]
    if any(other != first for other in weeks[1:]):
        return (None, True)
    return (first, True)


# ---------------------------------------------------------------------------
# Phones and moving notices


def text_phones(lines: list[str]) -> list[str]:
    """Find phone numbers written next to a phone label in the visible text.

    Args:
        lines: The page's visible text, one block per line.

    Returns:
        The numbers as written, in page order, without repeats (French numbers only; site_facts.phone_digits
        later drops placeholders and foreign numbers).
    """
    found: list[str] = []
    line: str
    for line in lines:
        folded: str = fold(line)
        match: re.Match[str]
        for match in PHONE_RE.finditer(folded):
            if PHONE_LABEL.search(folded[max(0, match.start() - 30): match.start()]):
                number: str = match.group(0).strip()
                if number not in found:
                    found.append(number)
    return found


def moved_phrase(text: str) -> str:
    """Find a strong phrase saying the place has moved.

    Args:
        text: Folded visible text of a page.

    Returns:
        The phrase key, or "".
    """
    key: str
    pattern: str
    for key, pattern in MOVED.items():
        if re.search(pattern, text):
            return key
    return ""


def week_text(week: Week) -> str:
    """Write a week in the OSM opening_hours form (days with the same hours grouped).

    Args:
        week: Seven lists of spans, Monday first.

    Returns:
        For example "Tu-Sa 12:00-14:30,19:00-22:30".
    """
    rules: list[str] = []
    done: set[int] = set()
    day: int
    for day in range(7):
        if day in done or not week[day]:
            continue
        same: list[int] = [other for other in range(7) if week[other] == week[day]]
        done.update(same)
        runs: list[list[int]] = []
        member: int
        for member in same:
            if runs and member == runs[-1][-1] + 1:
                runs[-1].append(member)
            else:
                runs.append([member])
        selector: str = ",".join(
            DAY_CODES[run[0]] if len(run) == 1 else f"{DAY_CODES[run[0]]}{'-' if len(run) > 2 else ','}{DAY_CODES[run[-1]]}" for run in runs
        )
        rules.append(f"{selector} {','.join(f'{clock(a)}-{clock(b)}' for a, b in week[day])}")
    return "; ".join(rules)
