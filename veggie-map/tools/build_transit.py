#!/usr/bin/env python3
"""Build the timetables (rail, then buses; weekday, Saturday, Sunday) that js/transit.js plans journeys on.

The input is the Île-de-France Mobilités GTFS feed (IDFM-gtfs.zip, dataset
offre-horaires-tc-gtfs-idfm, Licence Mobilités). The script reads it straight
from the zip (stop_times.txt is about 1.2 GB once unpacked, so it is streamed
row by row and never written to disk) and writes compact JSON files:

    data/transit/network.json        rail, one weekday (Tuesday) around Paris (loaded first)
    data/transit/bus.json            buses of the same day, numbered after network.json (loaded after it)
    data/transit/network-sat.json    rail and buses of one Saturday ...
    data/transit/bus-sat.json
    data/transit/network-sun.json    ... and of one Sunday (also used on public holidays)
    data/transit/bus-sun.json
    data/transit/network-late*.json  late trips (from LATE_FROM, or past midnight) of the weekday, Friday, Saturday,
    data/transit/bus-late*.json      Sunday, for departures after midnight (the service day before)
    data/transit/network-early*.json early trips (before EARLY_UNTIL) of the weekday, Saturday, Sunday, for late
    data/transit/bus-early*.json     departures that wait for the first trains (the service day after)
    data/transit/SOURCES.md          source, dates, licence, attribution, limits

Every rail file has the same stop, line and headsign numbering, taken over the trips of all the days kept, and so has
every bus file; the app downloads only the files of the day it plans for.

What is kept:

* four service days: by default the Tuesday, Friday, Saturday and Sunday inside
  the feed's calendar, not French public holidays, with the fullest timetable (rail and
  bus; pick_day()), outside the school holidays of SCHOOL_HOLIDAYS (Christmas
  and New Year); --date (the weekday), --friday, --saturday, --sunday pick others.
  The Friday gives only its late trips (the metro runs later on Friday nights);
  Monday to Friday otherwise use the Tuesday;
* rail, in network.json: route_type 0 (tram), 1 (metro), 2 (RER, Transilien,
  TER), 6 (cable car) and 7 (funicular); every trip of that day, whole, on a
  stop pattern that has at least one stop inside the box around Paris and the
  three inner départements (Hauts-de-Seine, Seine-Saint-Denis, Val-de-Marne);
* buses, in bus.json: route_type 3, Noctilien night buses included; every trip
  of that day, whole, that stops at least once inside the outlines of the four
  départements (data/map/departments.json);
* rail platforms ("quais", location_type 0) merged into one stop per parent
  station and set of lines: the two directions of metro line 1 at Châtelet
  become one stop, while line 14 at Châtelet stays a separate stop, because
  changing from 1 to 14 there is a 9-minute walk (transfers.txt says 540 s);
* bus platforms merged into one stop per parent station (both sides of the
  street), and stops of the same name less than MERGE_SAME_NAME metres apart
  merged into one;
* the walking times of transfers.txt between those stops (the shortest time
  between any two of their platforms), and for each stop the shortest walk
  between two of its own platforms, used as the time to change there; plus,
  for every bus stop, a walk to the WALK_LINKS_MAX nearest stops within
  WALK_LINK metres that transfers.txt does not join (straight line times
  DETOUR at WALK_SPEED), because bus stops on two sides of a street or outside
  a station often have no transfers.txt row.

Usage (isolated mode, because the feed is untrusted input):

    python3 -I tools/build_transit.py --zip /path/to/IDFM-gtfs.zip
    python3 -I tools/build_transit.py --zip ... --date 2027-01-05 --saturday 2027-01-09 --out data/transit
    python3 -I tools/build_transit.py --zip ... --feed-date '2026-12-26T16:53:00Z (HTTP Last-Modified)'

The same zip and dates give the same output bytes.
"""

import argparse
import collections
import collections.abc
import csv
import datetime
import gzip
import hashlib
import io
import json
import math
import pathlib
import re
import sys
import zipfile

SOURCE_URL: str = 'https://eu.ftp.opendatasoft.com/stif/GTFS/IDFM-gtfs.zip'
DATASET_URL: str = 'https://data.iledefrance-mobilites.fr/explore/dataset/offre-horaires-tc-gtfs-idfm/information/'
ATTRIBUTION: str = 'Données transport : Île-de-France Mobilités — Licence Mobilités'
RAIL_TYPES: dict[str, str] = {'0': 'tram', '1': 'metro', '2': 'rail', '6': 'cable', '7': 'funicular'}
RER_LINES: set[str] = {'A', 'B', 'C', 'D', 'E'}
# lon_min, lat_min, lon_max, lat_max: a box around Paris, Hauts-de-Seine, Seine-Saint-Denis and Val-de-Marne
BOX: tuple[float, float, float, float] = (2.14, 48.68, 2.63, 49.02)
DEFAULT_CHANGE: int = 120
COORD_SCALE: int = 100000
# RER and Transilien trips carry a four-letter mission code as headsign (UZAR, TEDI, ...)
MISSION_CODE: re.Pattern[str] = re.compile(r'[A-Z0-9]{4}')
BUS_TYPE: str = '3'
# Noctilien lines: N01, N02, N11 ... N162 (not "N", "Navette" or "NEY-FLA")
NIGHT_LINE: re.Pattern[str] = re.compile(r'N[0-9]{1,3}')
# bus headsigns that say only the direction, replaced by the last stop's name
GENERIC_HEADSIGNS: set[str] = {'aller', 'retour'}
# bus stops of the same name closer than this are one stop (metres)
MERGE_SAME_NAME: float = 50.0
# a bus stop gets a walk to the nearest stops within this distance (metres) ...
WALK_LINK: float = 250.0
# ... at most this many of them
WALK_LINKS_MAX: int = 8
# walking speed (metres per minute) and detour factor of a straight line, as in js/walk-route.js and js/transit.js
WALK_SPEED: float = 80.0
DETOUR: float = 1.3
METRES_PER_DEGREE: float = 6371008.8 * math.pi / 180
WEEKDAYS: list[str] = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
# the service days built: a day kind and the weekday (Monday 0) it is picked on
DAY_KINDS: list[str] = ['weekday', 'friday', 'saturday', 'sunday']
DAY_WEEKDAY: dict[str, int] = {'weekday': 1, 'friday': 4, 'saturday': 5, 'sunday': 6}
# the day kinds with whole day files (the Friday gives edge files only)
MAIN_DAYS: list[str] = ['weekday', 'saturday', 'sunday']
SUFFIX: dict[str, str] = {'weekday': '', 'friday': '-fri', 'saturday': '-sat', 'sunday': '-sun'}
# which edge files a day kind has (see edge_part()): its late trips, its early trips
EDGE_PARTS: dict[str, tuple[str, ...]] = {'weekday': ('late', 'early'), 'friday': ('late',), 'saturday': ('late', 'early'), 'sunday': ('late', 'early')}
# a trip is late when it leaves its first stop at this time or later (or arrives after midnight), early before EARLY_UNTIL (seconds)
LATE_FROM: int = 22 * 3600
EARLY_UNTIL: int = 7 * 3600
DAY_SECONDS: int = 86400
# French school holidays inside the feed calendar, first and last day (the Christmas holidays are the same in every zone):
# the typical days are picked outside them, since their timetables are thinner or special
SCHOOL_HOLIDAYS: list[tuple[str, str]] = [('2026-12-19', '2027-01-03')]


def table(zf: zipfile.ZipFile, name: str) -> csv.DictReader:
    """Open one GTFS table inside the zip as a stream of rows.

    Args:
        zf: The open feed.
        name: File name inside the zip, for example "stops.txt".

    Returns:
        reader: Rows as dictionaries keyed by column name.
    """
    return csv.DictReader(io.TextIOWrapper(zf.open(name), encoding='utf-8-sig', newline=''))


def easter(year: int) -> datetime.date:
    """Give the date of Easter Sunday (Gregorian calendar, anonymous algorithm).

    Args:
        year: The year.

    Returns:
        day: Easter Sunday of that year.
    """
    a: int = year % 19
    b: int = year // 100
    c: int = year % 100
    d: int = b // 4
    e: int = b % 4
    f: int = (b + 8) // 25
    g: int = (b - f + 1) // 3
    h: int = (19 * a + b - d - g + 15) % 30
    i: int = c // 4
    k: int = c % 4
    ell: int = (32 + 2 * e + 2 * i - h - k) % 7
    m: int = (a + 11 * h + 22 * ell) // 451
    month: int = (h + ell - 7 * m + 114) // 31
    day: int = (h + ell - 7 * m + 114) % 31 + 1
    return datetime.date(year, month, day)


def french_holidays(year: int) -> set[datetime.date]:
    """List the French public holidays (jours fériés) of a year.

    Args:
        year: The year.

    Returns:
        days: The eleven national public holidays.
    """
    sunday: datetime.date = easter(year)
    fixed: list[tuple[int, int]] = [(1, 1), (5, 1), (5, 8), (7, 14), (8, 15), (11, 1), (11, 11), (12, 25)]
    days: set[datetime.date] = {datetime.date(year, month, day) for month, day in fixed}
    days |= {sunday + datetime.timedelta(days=1), sunday + datetime.timedelta(days=39), sunday + datetime.timedelta(days=50)}
    return days


def services_on(calendar: list[dict[str, str]], exceptions: list[dict[str, str]], day: datetime.date) -> set[str]:
    """Find the service ids that run on one day.

    Args:
        calendar: Rows of calendar.txt.
        exceptions: Rows of calendar_dates.txt.
        day: The day.

    Returns:
        services: The service ids active that day.
    """
    ymd: str = day.strftime('%Y%m%d')
    column: str = WEEKDAYS[day.weekday()]
    services: set[str] = {row['service_id'] for row in calendar if row['start_date'] <= ymd <= row['end_date'] and row[column] == '1'}
    for row in exceptions:
        if row['date'] == ymd:
            if row['exception_type'] == '1':
                services.add(row['service_id'])
            elif row['exception_type'] == '2':
                services.discard(row['service_id'])
    return services


def seconds(text: str) -> int:
    """Turn a GTFS time ("25:47:00" is allowed) into seconds after the service day's midnight.

    Args:
        text: The time, H:MM:SS or HH:MM:SS.

    Returns:
        value: Seconds after midnight.
    """
    parts: list[str] = text.strip().split(':')
    return int(parts[0]) * 3600 + int(parts[1]) * 60 + int(parts[2])


def mode_of(route_type: str, short: str) -> str:
    """Name the mode of a route the way the app shows it.

    Args:
        route_type: GTFS route_type.
        short: route_short_name.

    Returns:
        mode: One of tram, metro, rer, train, cable, funicular.
    """
    mode: str = RAIL_TYPES[route_type]
    if mode == 'rail':
        return 'rer' if short in RER_LINES else 'train'
    return mode


def in_box(lon: float, lat: float) -> bool:
    """Tell whether a point lies inside BOX.

    Args:
        lon: Longitude.
        lat: Latitude.

    Returns:
        inside: True inside the box.
    """
    return BOX[0] <= lon <= BOX[2] and BOX[1] <= lat <= BOX[3]


def deltas(values: list[int]) -> list[int]:
    """Delta-encode a list of integers (the first value stays as it is).

    Args:
        values: The integers.

    Returns:
        encoded: values[0], values[1] - values[0], ...
    """
    encoded: list[int] = []
    last: int = 0
    for value in values:
        encoded.append(value - last)
        last = value
    return encoded


def in_school_holidays(day: datetime.date) -> bool:
    """Tell whether a day falls in the school holidays of SCHOOL_HOLIDAYS.

    Args:
        day: The day.

    Returns:
        inside: True inside one of the ranges (both ends included).
    """
    text: str = day.isoformat()
    return any(first <= text <= last for first, last in SCHOOL_HOLIDAYS)


def pick_day(calendar: list[dict[str, str]], exceptions: list[dict[str, str]], rail_services: dict[str, int], bus_services: dict[str, int],
             weekday: int) -> tuple[datetime.date, dict[str, tuple[int, int]]]:
    """Choose the typical day of one weekday: of the days of the feed outside public and school holidays, the fullest.

    A day's fullness is the smaller of two shares: its rail trips over the most rail trips of any such day, and its bus
    trips over the most bus trips. So a day with works on one line (fewer rail trips) and a day where the feed fades
    out (fewer bus trips) both lose to a normal day.

    Args:
        calendar: Rows of calendar.txt.
        exceptions: Rows of calendar_dates.txt.
        rail_services: Number of rail trips per service id.
        bus_services: Number of bus trips per service id.
        weekday: The weekday, Monday 0 ... Sunday 6.

    Returns:
        choice: The chosen day (the earliest of a tie) and the rail and bus trip counts of every day looked at (ISO date
            to counts).
    """
    first: datetime.date = datetime.datetime.strptime(min(row['start_date'] for row in calendar), '%Y%m%d').date()
    last: datetime.date = datetime.datetime.strptime(max(row['end_date'] for row in calendar), '%Y%m%d').date()
    counts: dict[str, tuple[int, int]] = {}
    day: datetime.date = first
    while day <= last:
        if day.weekday() == weekday and day not in french_holidays(day.year) and not in_school_holidays(day):
            active: set[str] = services_on(calendar, exceptions, day)
            counts[day.isoformat()] = (sum(rail_services.get(service, 0) for service in active), sum(bus_services.get(service, 0) for service in active))
        day += datetime.timedelta(days=1)
    if not counts:
        raise SystemExit(f'no {WEEKDAYS[weekday]} outside public and school holidays inside the feed calendar')
    most_rail: int = max(1, max(rail for rail, _ in counts.values()))
    most_bus: int = max(1, max(bus for _, bus in counts.values()))
    best: str = max(sorted(counts), key=lambda date: (min(counts[date][0] / most_rail, counts[date][1] / most_bus), -int(date.replace('-', ''))))
    return datetime.date.fromisoformat(best), counts


def load_departments(path: pathlib.Path) -> list[tuple[tuple[float, float, float, float], list[list[tuple[float, float]]]]]:
    """Read the outlines of the four départements, each polygon with its bounding box.

    Args:
        path: data/map/departments.json (GeoJSON, Polygon or MultiPolygon features).

    Returns:
        polygons: (lon_min, lat_min, lon_max, lat_max) and the rings of every polygon.
    """
    data: dict[str, list[dict[str, dict[str, list]]]] = json.loads(path.read_text(encoding='utf-8'))
    polygons: list[tuple[tuple[float, float, float, float], list[list[tuple[float, float]]]]] = []
    for feature in data['features']:
        geometry: dict[str, list] = feature['geometry']
        shapes: list = geometry['coordinates'] if geometry['type'] == 'MultiPolygon' else [geometry['coordinates']]
        for shape in shapes:
            rings: list[list[tuple[float, float]]] = [[(float(point[0]), float(point[1])) for point in ring] for ring in shape]
            lons: list[float] = [lon for lon, _ in rings[0]]
            lats: list[float] = [lat for _, lat in rings[0]]
            polygons.append(((min(lons), min(lats), max(lons), max(lats)), rings))
    return polygons


def inside_departments(lon: float, lat: float, polygons: list[tuple[tuple[float, float, float, float], list[list[tuple[float, float]]]]]) -> bool:
    """Tell whether a point lies inside one of the département polygons (even-odd rule, holes count).

    Args:
        lon: Longitude.
        lat: Latitude.
        polygons: The polygons of load_departments().

    Returns:
        inside: True inside Paris, Hauts-de-Seine, Seine-Saint-Denis or Val-de-Marne.
    """
    for box, rings in polygons:
        if not (box[0] <= lon <= box[2] and box[1] <= lat <= box[3]):
            continue
        crossings: int = 0
        for ring in rings:
            count: int = len(ring)
            for index in range(count):
                start: tuple[float, float] = ring[index]
                end: tuple[float, float] = ring[(index + 1) % count]
                if (start[1] > lat) != (end[1] > lat) and lon < start[0] + (lat - start[1]) * (end[0] - start[0]) / (end[1] - start[1]):
                    crossings += 1
        if crossings % 2:
            return True
    return False


def metres(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    """Give the straight-line distance between two points (equirectangular, fine at city scale).

    Args:
        lon1: Longitude of the first point.
        lat1: Latitude of the first point.
        lon2: Longitude of the second point.
        lat2: Latitude of the second point.

    Returns:
        distance: Metres.
    """
    kx: float = METRES_PER_DEGREE * math.cos(math.radians((lat1 + lat2) / 2))
    return math.hypot((lon2 - lon1) * kx, (lat2 - lat1) * METRES_PER_DEGREE)


def read_times(zf: zipfile.ZipFile, wanted: set[str]) -> dict[str, list[tuple[int, int, int, str, int, int]]]:
    """Stream stop_times.txt and keep the rows of some trips.

    Args:
        zf: The open feed.
        wanted: The trip ids to keep.

    Returns:
        times: Per trip, (sequence, arrival, departure, stop_id, no_board, no_alight) rows in file order; trips with a stop
            that has no times (on-demand services with a booking window) are left out.
    """
    times: dict[str, list[tuple[int, int, int, str, int, int]]] = collections.defaultdict(list)
    untimed: set[str] = set()
    rows_read: int = 0
    for row in table(zf, 'stop_times.txt'):
        rows_read += 1
        if row['trip_id'] not in wanted:
            continue
        if not (row['arrival_time'] or row['departure_time']):
            untimed.add(row['trip_id'])
            continue
        arrival: int = seconds(row['arrival_time'] or row['departure_time'])
        departure: int = seconds(row['departure_time'] or row['arrival_time'])
        # pickup_type / drop_off_type 1: none; 2: only by phoning first (on-demand), which the app cannot arrange
        times[row['trip_id']].append((int(row['stop_sequence']), arrival, departure, row['stop_id'], int(row['pickup_type'] in ('1', '2')), int(row['drop_off_type'] in ('1', '2'))))
    for trip_id in untimed:
        times.pop(trip_id, None)
    print(f'stop_times rows read: {rows_read}; trips left out for a stop without times (on-demand windows): {len(untimed)}', file=sys.stderr)
    return times


def split_lanes(runs: list[tuple[int, list[int]]]) -> list[list[list[int]]]:
    """Split the trips of one stop pattern so that no trip overtakes another (RAPTOR needs the same order at every stop).

    Args:
        runs: (first departure, clock) per trip; clock is arr0, dep0, arr1, dep1, ... in seconds.

    Returns:
        lanes: Groups of clocks, each in departure order and never overtaking.
    """
    runs.sort(key=lambda item: (item[0], item[1]))
    lanes: list[list[list[int]]] = []
    for _, clock in runs:
        placed: bool = False
        for lane in lanes:
            if all(clock[i] >= lane[-1][i] for i in range(len(clock))):
                lane.append(clock)
                placed = True
                break
        if not placed:
            lanes.append([clock])
    return lanes


def encode_patterns(out_patterns: list[tuple[int, int, list[int], list[int], list[list[int]]]], drop_dwells: bool) -> dict[str, dict[str, list[int]] | list[int] | int]:
    """Encode stop patterns and their trips into the compact arrays of the timetable files.

    Every trip is stored as its first departure (delta-encoded within its pattern) and the index of its time profile:
    the hops and dwells after the first departure, shared by the trips of the pattern that run the same way.

    Args:
        out_patterns: (route, headsign, stops, flags, lane of clocks) per pattern.
        drop_dwells: True to leave the dwells out of the profiles of a pattern whose trips never wait at a stop
            (patterns.dwell then says 0 for it; the bus file); False for the rail file, which has no dwell field.

    Returns:
        encoded: {"patterns": ..., "profiles": ..., "trips": ..., "trip_count": n, "stop_time_count": n}.
    """
    p_route: list[int] = []
    p_head: list[int] = []
    p_len: list[int] = []
    p_stops: list[int] = []
    p_flags: list[int] = []
    p_profiles: list[int] = []
    p_trips: list[int] = []
    p_dwell: list[int] = []
    profiles_flat: list[int] = []
    t_start: list[int] = []
    t_profile: list[int] = []
    trip_count: int = 0
    stop_time_count: int = 0
    for route, head, seq, flags, lane in out_patterns:
        p_route.append(route)
        p_head.append(head)
        p_len.append(len(seq))
        p_stops.extend(deltas(seq))
        p_flags.extend(flags)
        # hops and dwells after the first departure: arr1-dep0, dep1-arr1, arr2-dep1, ...
        full: list[tuple[int, ...]] = [tuple(clock[i + 1] - clock[i] for i in range(1, len(clock) - 1)) for clock in lane]
        waits: bool = not drop_dwells or any(profile[j] for profile in full for j in range(1, len(profile), 2))
        p_dwell.append(int(waits))
        profile_ids: dict[tuple[int, ...], int] = {}
        starts: list[int] = []
        for clock, whole in zip(lane, full):
            profile: tuple[int, ...] = whole if waits else whole[0::2]
            if profile not in profile_ids:
                profile_ids[profile] = len(profile_ids)
                profiles_flat.extend(profile)
            starts.append(clock[1])
            t_profile.append(profile_ids[profile])
        t_start.extend(deltas(starts))
        p_profiles.append(len(profile_ids))
        p_trips.append(len(lane))
        trip_count += len(lane)
        stop_time_count += len(lane) * len(seq)
    patterns: dict[str, list[int]] = {
        'route': p_route, 'head': p_head, 'len': p_len, 'stops': p_stops, 'flags': p_flags, 'profiles': p_profiles, 'trips': p_trips,
    }
    if drop_dwells:
        patterns['dwell'] = p_dwell
    return {
        'patterns': patterns, 'profiles': profiles_flat, 'trips': {'start': t_start, 'profile': t_profile},
        'trip_count': trip_count, 'stop_time_count': stop_time_count,
    }


def edge_part(clock: list[int]) -> str:
    """Tell which edge of the service day a trip belongs to, by its clock.

    Args:
        clock: arr0, dep0, arr1, dep1, ... of the trip, seconds after the service day's midnight.

    Returns:
        part: "late" when it leaves its first stop at LATE_FROM or later or arrives at its last stop after midnight
            (DAY_SECONDS or later); else "early" when it leaves its first stop before EARLY_UNTIL; else "".
    """
    if clock[1] >= LATE_FROM or clock[-2] >= DAY_SECONDS:
        return 'late'
    if clock[1] < EARLY_UNTIL:
        return 'early'
    return ''


def numbering_of(static: dict[str, object], before: str) -> str:
    """Give a short fingerprint of the stop, line and headsign numbering of a timetable file.

    Args:
        static: The parts every day of the file shares (routes, stops, transfers, headsigns, base).
        before: The fingerprint of the file this one is numbered after ("" for the rail file).

    Returns:
        fingerprint: 16 hex digits of SHA-256; the same for every day file and edge file that can be joined.
    """
    text: str = before + json.dumps(static, ensure_ascii=False, separators=(',', ':'), sort_keys=True)
    return hashlib.sha256(text.encode('utf-8')).hexdigest()[:16]


def day_encodings(keys: list[tuple], pattern_trips: dict[str, dict[tuple, list[tuple[int, list[int]]]]],
                  to_out: collections.abc.Callable[[tuple, list[list[int]]], tuple[int, int, list[int], list[int], list[list[int]]]],
                  drop_dwells: bool) -> tuple[dict[str, dict[str, dict[str, list[int]] | list[int] | int]], dict[str, dict[str, dict[str, list[int]] | list[int] | int]]]:
    """Encode the trips of every day kind into a day file part and an edge file part.

    Args:
        keys: The pattern keys kept, in the order the patterns are written.
        pattern_trips: Per day kind, (first departure, clock) of the trips of each pattern key.
        to_out: Turns a key and a lane of clocks into (route, headsign, stops, flags, lane) for encode_patterns().
        drop_dwells: True for the bus files (see encode_patterns()).

    Returns:
        encoded: Per day kind of MAIN_DAYS the encoding of all its trips, and per "<day kind> <part>" (the EDGE_PARTS of
            every day kind of DAY_KINDS, for example "friday late") the encoding of the trips of that part.
    """
    mains: dict[str, dict[str, dict[str, list[int]] | list[int] | int]] = {}
    edges: dict[str, dict[str, dict[str, list[int]] | list[int] | int]] = {}
    for day in DAY_KINDS:
        found: dict[tuple, list[tuple[int, list[int]]]] = pattern_trips.get(day, {})
        whole: list[tuple[int, int, list[int], list[int], list[list[int]]]] = []
        edge: dict[str, list[tuple[int, int, list[int], list[int], list[list[int]]]]] = {part: [] for part in EDGE_PARTS[day]}
        for key in keys:
            runs: list[tuple[int, list[int]]] = found.get(key, [])
            if not runs:
                continue
            if day in MAIN_DAYS:
                for lane in split_lanes(list(runs)):
                    whole.append(to_out(key, lane))
            for part in EDGE_PARTS[day]:
                edge_runs: list[tuple[int, list[int]]] = [run for run in runs if edge_part(run[1]) == part]
                if edge_runs:
                    for lane in split_lanes(edge_runs):
                        edge[part].append(to_out(key, lane))
        if day in MAIN_DAYS:
            mains[day] = encode_patterns(whole, drop_dwells)
        for part in EDGE_PARTS[day]:
            edges[f'{day} {part}'] = encode_patterns(edge[part], drop_dwells)
    return mains, edges


def edge_file(kind: str, day: str, part: str, date: datetime.date, numbering: str, encoded: dict[str, dict[str, list[int]] | list[int] | int]) -> dict[str, object]:
    """Build one edge file: the late or the early trips of a day kind, numbered as the day files.

    Args:
        kind: "rail" or "bus".
        day: The day kind (weekday, friday, saturday, sunday).
        part: "late" or "early" (edge_part()).
        date: The service day the trips are from.
        numbering: The fingerprint of the day files these trips are numbered after.
        encoded: The encoding of the trips (encode_patterns()).

    Returns:
        edge: The object written as network-late*.json, network-early*.json, bus-late*.json or bus-early*.json.
    """
    return {
        'format': 'veggie-transit-edge-1', 'kind': kind, 'service_day': day, 'part': part, 'service_date': date.isoformat(), 'numbering': numbering,
        'late_from': LATE_FROM, 'early_until': EARLY_UNTIL,
        'patterns': encoded['patterns'], 'profiles': encoded['profiles'], 'trips': encoded['trips'],
    }


def counts_of(encoded: dict[str, dict[str, list[int]] | list[int] | int]) -> dict[str, int]:
    """Give the pattern, trip and stop time counts of an encoding.

    Args:
        encoded: What encode_patterns() returns.

    Returns:
        counts: {"patterns": n, "trips": n, "stop_times": n}.
    """
    return {'patterns': len(encoded['patterns']['len']), 'trips': encoded['trip_count'], 'stop_times': encoded['stop_time_count']}


def rail_network(dates: dict[str, datetime.date], feed: dict[str, str], routes: dict[str, dict[str, str]], day_trips: dict[str, dict[str, dict[str, str]]],
                 times: dict[str, list[tuple[int, int, int, str, int, int]]], stops: dict[str, dict[str, str]],
                 transfer_rows: list[dict[str, str]]) -> tuple[dict[str, dict[str, object]], dict[str, dict[str, object]], dict[str, object]]:
    """Build the rail timetables (network*.json, network-late*.json, network-early*.json): metro, RER, tram, Transilien, cable car, funicular.

    Stops, lines and headsigns are numbered once over the trips of every day kind, so that every day file has the same
    numbering and an edge file of one day can be joined to the day file of another.

    Args:
        dates: The service day of each day kind.
        feed: Source, calendar_start, calendar_end and published of the feed.
        routes: Rail rows of routes.txt by route id.
        day_trips: Per day kind, the rail trips of its service day by trip id.
        times: Stop times per trip (read_times()).
        stops: Rows of stops.txt by stop id.
        transfer_rows: Rows of transfers.txt.

    Returns:
        result: The day files by day kind (MAIN_DAYS), the edge files by "<day kind> <part>", and what the bus files link
            to: "group_of" (platform to stop key), "stop_index" (stop key to index), "positions" (stop key to (lon, lat)),
            "routes", "headsigns" (counts), "numbering" and "summary" (counts for SOURCES.md).
    """
    # lines serving each platform on any day, then one stop per (parent station, set of lines)
    lines_at: dict[str, set[str]] = collections.defaultdict(set)
    for trips in day_trips.values():
        for trip_id, trip in trips.items():
            for row in times.get(trip_id, []):
                lines_at[row[3]].add(trip['route_id'])
    group_of: dict[str, tuple[str, tuple[str, ...]]] = {}
    for quai, lines in lines_at.items():
        parent: str = stops[quai]['parent_station'] or quai
        group_of[quai] = (parent, tuple(sorted(lines)))

    route_ids: list[str] = sorted(routes, key=lambda rid: (routes[rid]['route_type'], routes[rid]['route_short_name'], rid))
    route_index: dict[str, int] = {rid: index for index, rid in enumerate(route_ids)}

    # stop patterns: same route, headsign, stops and boarding rules; per day kind
    pattern_trips: dict[str, dict[tuple[int, str, tuple[tuple[str, tuple[str, ...]], ...], tuple[int, ...]], list[tuple[int, list[int]]]]] = {}
    for day, trips in day_trips.items():
        found: dict[tuple[int, str, tuple[tuple[str, tuple[str, ...]], ...], tuple[int, ...]], list[tuple[int, list[int]]]] = collections.defaultdict(list)
        for trip_id, trip in trips.items():
            rows: list[tuple[int, int, int, str, int, int]] = sorted(times.get(trip_id, []))
            groups: list[tuple[str, tuple[str, ...]]] = []
            flags: list[int] = []
            clock: list[int] = []
            for _, arrival, departure, quai, no_board, no_alight in rows:
                group: tuple[str, tuple[str, ...]] = group_of[quai]
                if groups and groups[-1] == group:
                    clock[-1] = departure
                    continue
                groups.append(group)
                flags.append(no_board | (no_alight << 1))
                clock.extend([arrival, departure])
            if len(groups) < 2:
                continue
            key: tuple[int, str, tuple[tuple[str, tuple[str, ...]], ...], tuple[int, ...]] = (route_index[trip['route_id']], trip['trip_headsign'], tuple(groups), tuple(flags))
            found[key].append((clock[1], clock))
        pattern_trips[day] = found

    def group_position(group: tuple[str, tuple[str, ...]]) -> tuple[float, float]:
        """Give the mean position of the platforms of a stop.

        Args:
            group: (parent station, lines).

        Returns:
            position: (lon, lat).
        """
        quais: list[str] = [quai for quai, other in group_of.items() if other == group]
        lon: float = sum(float(stops[quai]['stop_lon']) for quai in quais) / len(quais)
        lat: float = sum(float(stops[quai]['stop_lat']) for quai in quais) / len(quais)
        return lon, lat

    # drop patterns with no stop in the box, then number the stops that remain on any day
    positions: dict[tuple[str, tuple[str, ...]], tuple[float, float]] = {group: group_position(group) for group in set(group_of.values())}
    all_keys: set[tuple[int, str, tuple[tuple[str, tuple[str, ...]], ...], tuple[int, ...]]] = {key for found in pattern_trips.values() for key in found}
    kept_keys: set[tuple[int, str, tuple[tuple[str, tuple[str, ...]], ...], tuple[int, ...]]] = {key for key in all_keys if any(in_box(*positions[group]) for group in key[2])}
    used_groups: set[tuple[str, tuple[str, ...]]] = {group for key in kept_keys for group in key[2]}

    def stop_name(group: tuple[str, tuple[str, ...]]) -> str:
        """Give the name shown for a stop: its parent station's name, else its platform's name.

        Args:
            group: (parent station, lines).

        Returns:
            name: The station name.
        """
        parent_row: dict[str, str] | None = stops.get(group[0])
        if parent_row and parent_row['stop_name']:
            return parent_row['stop_name'].strip()
        quai: str = next(quai for quai, other in group_of.items() if other == group)
        return stops[quai]['stop_name'].strip()

    ordered: list[tuple[str, tuple[str, ...]]] = sorted(used_groups, key=lambda group: (round(positions[group][0] * COORD_SCALE), round(positions[group][1] * COORD_SCALE), group))
    stop_index: dict[tuple[str, tuple[str, ...]], int] = {group: index for index, group in enumerate(ordered)}

    # transfers between stops and the time to change trains inside one stop
    pair_time: dict[tuple[int, int], int] = {}
    change: list[int] = [0] * len(ordered)
    for row in transfer_rows:
        a: tuple[str, tuple[str, ...]] | None = group_of.get(row['from_stop_id'])
        b: tuple[str, tuple[str, ...]] | None = group_of.get(row['to_stop_id'])
        if a is None or b is None or a not in stop_index or b not in stop_index or not row['min_transfer_time']:
            continue
        value: int = int(row['min_transfer_time'])
        ia: int = stop_index[a]
        ib: int = stop_index[b]
        if ia == ib:
            change[ia] = value if not change[ia] else min(change[ia], value)
            continue
        if (ia, ib) not in pair_time or value < pair_time[(ia, ib)]:
            pair_time[(ia, ib)] = value
    change = [value if value else DEFAULT_CHANGE for value in change]

    def headsign(key: tuple[int, str, tuple[tuple[str, tuple[str, ...]], ...], tuple[int, ...]]) -> str:
        """Give the headsign shown for a pattern: the feed's, or the last stop's name when the feed gives a mission code.

        Args:
            key: (route, feed headsign, stops, flags) of the pattern.

        Returns:
            text: For example "Saint-Germain-en-Laye" rather than the RER mission code "UZAR".
        """
        text: str = key[1].strip()
        return stop_name(key[2][-1]) if not text or MISSION_CODE.fullmatch(text) else text

    heads: list[str] = sorted({headsign(key) for key in kept_keys})
    head_index: dict[str, int] = {head: index for index, head in enumerate(heads)}
    keys: list[tuple[int, str, tuple[tuple[str, tuple[str, ...]], ...], tuple[int, ...]]] = sorted(kept_keys, key=lambda key: (key[0], key[1], [stop_index[group] for group in key[2]], key[3]))

    def to_out(key: tuple[int, str, tuple[tuple[str, tuple[str, ...]], ...], tuple[int, ...]], lane: list[list[int]]) -> tuple[int, int, list[int], list[int], list[list[int]]]:
        """Turn a pattern key and a lane of its trips into what encode_patterns() takes.

        Args:
            key: (route, feed headsign, stops, flags) of the pattern.
            lane: Clocks of trips that never overtake one another.

        Returns:
            pattern: (route, headsign index, stop indices, flags, lane).
        """
        return key[0], head_index[headsign(key)], [stop_index[group] for group in key[2]], list(key[3]), lane

    mains_encoded: dict[str, dict[str, dict[str, list[int]] | list[int] | int]]
    edges_encoded: dict[str, dict[str, dict[str, list[int]] | list[int] | int]]
    mains_encoded, edges_encoded = day_encodings(keys, pattern_trips, to_out, False)

    transfer_pairs: list[tuple[int, int]] = sorted(pair_time)
    static: dict[str, object] = {
        'routes': {
            'short': [routes[rid]['route_short_name'] for rid in route_ids],
            'long': [routes[rid]['route_long_name'] for rid in route_ids],
            'color': [routes[rid]['route_color'].upper() or '888888' for rid in route_ids],
            'text': [routes[rid]['route_text_color'].upper() or 'FFFFFF' for rid in route_ids],
            'mode': [mode_of(routes[rid]['route_type'], routes[rid]['route_short_name']) for rid in route_ids],
        },
        'stops': {
            'name': [stop_name(group) for group in ordered],
            'lon': deltas([round(positions[group][0] * COORD_SCALE) for group in ordered]),
            'lat': deltas([round(positions[group][1] * COORD_SCALE) for group in ordered]),
            'change': change,
        },
        'transfers': {
            'from': deltas([a for a, _ in transfer_pairs]),
            'to': [b for _, b in transfer_pairs],
            'secs': [pair_time[pair] for pair in transfer_pairs],
        },
        'headsigns': heads,
    }
    numbering: str = numbering_of(static, '')
    mains: dict[str, dict[str, object]] = {}
    for day in MAIN_DAYS:
        encoded: dict[str, dict[str, list[int]] | list[int] | int] = mains_encoded[day]
        mains[day] = {
            'format': 'veggie-transit-1', 'service_day': day, 'service_date': dates[day].isoformat(), 'numbering': numbering,
            'feed': feed, 'attribution': ATTRIBUTION, **static,
            'patterns': encoded['patterns'], 'profiles': encoded['profiles'], 'trips': encoded['trips'],
        }
    edges: dict[str, dict[str, object]] = {name: edge_file('rail', *name.split(' '), dates[name.split(' ')[0]], numbering, encoded) for name, encoded in edges_encoded.items()}
    summary: dict[str, object] = {
        'routes': len(route_ids), 'stops': len(ordered), 'transfers': len(transfer_pairs), 'headsigns': len(heads),
        'days': {day: counts_of(mains_encoded[day]) for day in MAIN_DAYS},
        'edges': {name: counts_of(encoded) for name, encoded in edges_encoded.items()},
        'day_trips': {day: len(trips) for day, trips in day_trips.items()},
    }
    link: dict[str, object] = {
        'group_of': group_of, 'stop_index': stop_index, 'positions': positions, 'routes': len(route_ids), 'headsigns': len(heads),
        'numbering': numbering, 'summary': summary,
    }
    return mains, edges, link


def bus_network(dates: dict[str, datetime.date], feed: dict[str, str], routes: dict[str, dict[str, str]], day_trips: dict[str, dict[str, dict[str, str]]],
                times: dict[str, list[tuple[int, int, int, str, int, int]]], stops: dict[str, dict[str, str]],
                transfer_rows: list[dict[str, str]], polygons: list[tuple[tuple[float, float, float, float], list[list[tuple[float, float]]]]],
                rail: dict[str, object]) -> tuple[dict[str, dict[str, object]], dict[str, dict[str, object]], dict[str, object]]:
    """Build the bus timetables (bus*.json, bus-late*.json, bus-early*.json), numbered after the rail files so that they can be joined.

    Stops, lines and headsigns are numbered once over the trips of every day kind, as in rail_network().

    Args:
        dates: The service day of each day kind.
        feed: Source, calendar_start, calendar_end and published of the feed.
        routes: Bus rows (route_type 3) of routes.txt by route id.
        day_trips: Per day kind, the bus trips of its service day by trip id.
        times: Stop times per trip (read_times()).
        stops: Rows of stops.txt by stop id.
        transfer_rows: Rows of transfers.txt.
        polygons: The département outlines (load_departments()).
        rail: What rail_network() gives for linking: group_of, stop_index, positions, routes, headsigns, numbering.

    Returns:
        result: The day files by day kind (MAIN_DAYS), the edge files by "<day kind> <part>" and the counts for
            SOURCES.md.
    """
    rail_group_of: dict[str, tuple[str, tuple[str, ...]]] = rail['group_of']
    rail_index: dict[tuple[str, tuple[str, ...]], int] = rail['stop_index']
    rail_positions: dict[tuple[str, tuple[str, ...]], tuple[float, float]] = rail['positions']
    rail_stops: int = len(rail_index)
    rail_routes: int = rail['routes']
    rail_heads: int = rail['headsigns']

    # trips that stop at least once inside the four départements, kept whole; per day kind
    inside: dict[str, bool] = {}
    kept_trips: dict[str, list[str]] = {}
    for day, trips in day_trips.items():
        kept: list[str] = []
        for trip_id in trips:
            rows: list[tuple[int, int, int, str, int, int]] = times.get(trip_id, [])
            touches: bool = False
            for row in rows:
                quai: str = row[3]
                if quai not in inside:
                    inside[quai] = inside_departments(float(stops[quai]['stop_lon']), float(stops[quai]['stop_lat']), polygons)
                if inside[quai]:
                    touches = True
                    break
            if touches and len(rows) >= 2:
                kept.append(trip_id)
        kept_trips[day] = kept
        print(f'{day}: bus trips of the day: {len(trips)}, touching the four départements: {len(kept)}', file=sys.stderr)

    # one stop per parent station (both sides of the street), then same-name stops within MERGE_SAME_NAME metres
    quais: set[str] = {row[3] for kept in kept_trips.values() for trip_id in kept for row in times[trip_id]}
    station_of: dict[str, str] = {quai: stops[quai]['parent_station'] or quai for quai in quais}
    members: dict[str, list[str]] = collections.defaultdict(list)
    for quai in sorted(quais):
        members[station_of[quai]].append(quai)

    def station_name(station: str) -> str:
        """Give the name of a bus station: the parent's name, else its first platform's.

        Args:
            station: A parent station id, or a platform id when the platform has no parent.

        Returns:
            name: The name, trimmed.
        """
        row: dict[str, str] | None = stops.get(station)
        if row and row['stop_name'].strip():
            return row['stop_name'].strip()
        return stops[members[station][0]]['stop_name'].strip()

    def mean_position(platforms: list[str]) -> tuple[float, float]:
        """Give the mean position of some platforms.

        Args:
            platforms: Platform ids.

        Returns:
            position: (lon, lat).
        """
        lon: float = sum(float(stops[quai]['stop_lon']) for quai in platforms) / len(platforms)
        lat: float = sum(float(stops[quai]['stop_lat']) for quai in platforms) / len(platforms)
        return lon, lat

    names: dict[str, str] = {station: station_name(station) for station in members}
    station_pos: dict[str, tuple[float, float]] = {station: mean_position(found) for station, found in members.items()}
    root: dict[str, str] = {station: station for station in members}

    def find(station: str) -> str:
        """Find the cluster a station belongs to (union-find with path halving).

        Args:
            station: A station id.

        Returns:
            head: The id that stands for its cluster.
        """
        while root[station] != station:
            root[station] = root[root[station]]
            station = root[station]
        return station

    by_name: dict[str, list[str]] = collections.defaultdict(list)
    for station in sorted(members):
        by_name[names[station].casefold()].append(station)
    for same in by_name.values():
        for i, first in enumerate(same):
            for second in same[i + 1:]:
                if metres(*station_pos[first], *station_pos[second]) <= MERGE_SAME_NAME:
                    a: str = find(first)
                    b: str = find(second)
                    if a != b:
                        root[max(a, b)] = min(a, b)
    group_of: dict[str, str] = {quai: find(station_of[quai]) for quai in quais}
    group_quais: dict[str, list[str]] = collections.defaultdict(list)
    for quai in sorted(quais):
        group_quais[group_of[quai]].append(quai)
    positions: dict[str, tuple[float, float]] = {group: mean_position(found) for group, found in group_quais.items()}
    ordered: list[str] = sorted(group_quais, key=lambda group: (round(positions[group][0] * COORD_SCALE), round(positions[group][1] * COORD_SCALE), group))
    stop_index: dict[str, int] = {group: rail_stops + index for index, group in enumerate(ordered)}

    route_ids: list[str] = sorted({day_trips[day][trip_id]['route_id'] for day, kept in kept_trips.items() for trip_id in kept}, key=lambda rid: (routes[rid]['route_short_name'], rid))
    route_index: dict[str, int] = {rid: rail_routes + index for index, rid in enumerate(route_ids)}

    # stop patterns: same route, headsign, stops and boarding rules; per day kind
    pattern_trips: dict[str, dict[tuple[int, str, tuple[str, ...], tuple[int, ...]], list[tuple[int, list[int]]]]] = {}
    for day, kept in kept_trips.items():
        found: dict[tuple[int, str, tuple[str, ...], tuple[int, ...]], list[tuple[int, list[int]]]] = collections.defaultdict(list)
        for trip_id in kept:
            groups: list[str] = []
            flags: list[int] = []
            clock: list[int] = []
            for _, arrival, departure, quai, no_board, no_alight in sorted(times[trip_id]):
                group: str = group_of[quai]
                if groups and groups[-1] == group:
                    clock[-1] = departure
                    continue
                groups.append(group)
                flags.append(no_board | (no_alight << 1))
                clock.extend([arrival, departure])
            if len(groups) < 2:
                continue
            trip: dict[str, str] = day_trips[day][trip_id]
            key: tuple[int, str, tuple[str, ...], tuple[int, ...]] = (route_index[trip['route_id']], trip['trip_headsign'], tuple(groups), tuple(flags))
            found[key].append((clock[1], clock))
        pattern_trips[day] = found

    def headsign(key: tuple[int, str, tuple[str, ...], tuple[int, ...]]) -> str:
        """Give the headsign shown for a bus pattern: the feed's, or the last stop's name when the feed says only Aller or Retour.

        Args:
            key: (route, feed headsign, stops, flags) of the pattern.

        Returns:
            text: The direction to show.
        """
        text: str = key[1].strip()
        return names[key[2][-1]] if not text or text.casefold() in GENERIC_HEADSIGNS or MISSION_CODE.fullmatch(text) else text

    all_keys: set[tuple[int, str, tuple[str, ...], tuple[int, ...]]] = {key for found in pattern_trips.values() for key in found}
    heads: list[str] = sorted({headsign(key) for key in all_keys})
    head_index: dict[str, int] = {head: rail_heads + index for index, head in enumerate(heads)}
    keys: list[tuple[int, str, tuple[str, ...], tuple[int, ...]]] = sorted(all_keys, key=lambda item: (item[0], item[1], [stop_index[group] for group in item[2]], item[3]))

    def to_out(key: tuple[int, str, tuple[str, ...], tuple[int, ...]], lane: list[list[int]]) -> tuple[int, int, list[int], list[int], list[list[int]]]:
        """Turn a bus pattern key and a lane of its trips into what encode_patterns() takes.

        Args:
            key: (route, feed headsign, stops, flags) of the pattern.
            lane: Clocks of trips that never overtake one another.

        Returns:
            pattern: (route, headsign index, stop indices, flags, lane).
        """
        return key[0], head_index[headsign(key)], [stop_index[group] for group in key[2]], list(key[3]), lane

    mains_encoded: dict[str, dict[str, dict[str, list[int]] | list[int] | int]]
    edges_encoded: dict[str, dict[str, dict[str, list[int]] | list[int] | int]]
    mains_encoded, edges_encoded = day_encodings(keys, pattern_trips, to_out, True)

    # time to change buses inside one stop, and walks of transfers.txt to and from bus stops
    change: list[int] = [0] * len(ordered)
    pair_time: dict[tuple[int, int], int] = {}
    for row in transfer_rows:
        if not row['min_transfer_time']:
            continue
        ends: list[int] = []
        for stop_id in (row['from_stop_id'], row['to_stop_id']):
            if stop_id in group_of:
                ends.append(stop_index[group_of[stop_id]])
            elif stop_id in rail_group_of and rail_group_of[stop_id] in rail_index:
                ends.append(rail_index[rail_group_of[stop_id]])
        if len(ends) < 2 or (ends[0] < rail_stops and ends[1] < rail_stops):
            continue
        value: int = int(row['min_transfer_time'])
        if ends[0] == ends[1]:
            at: int = ends[0] - rail_stops
            change[at] = value if not change[at] else min(change[at], value)
            continue
        pair: tuple[int, int] = (ends[0], ends[1])
        if pair not in pair_time or value < pair_time[pair]:
            pair_time[pair] = value
    change = [value if value else DEFAULT_CHANGE for value in change]
    from_feed: int = len(pair_time)

    # short walks between a bus stop and any stop nearby that transfers.txt does not join (opposite sides of a street, a
    # bus stop outside a station): straight line times DETOUR at WALK_SPEED, both ways
    places: list[tuple[int, float, float]] = [(rail_index[group], *rail_positions[group]) for group in rail_index]
    places += [(stop_index[group], *positions[group]) for group in ordered]
    # grid cells WALK_LINK high; 1.55 times as wide in degrees, since a degree of longitude is about 0.66 of one of latitude here
    cell: float = WALK_LINK / METRES_PER_DEGREE
    grid: dict[tuple[int, int], list[tuple[int, float, float]]] = collections.defaultdict(list)
    for place in places:
        grid[(int(place[1] // (cell * 1.55)), int(place[2] // cell))].append(place)
    added: int = 0
    for group in ordered:
        index: int = stop_index[group]
        lon: float = positions[group][0]
        lat: float = positions[group][1]
        gx: int = int(lon // (cell * 1.55))
        gy: int = int(lat // cell)
        near: list[tuple[float, int]] = []
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for other, olon, olat in grid.get((gx + dx, gy + dy), []):
                    if other == index:
                        continue
                    distance: float = metres(lon, lat, olon, olat)
                    if distance <= WALK_LINK:
                        near.append((distance, other))
        for distance, other in sorted(near)[:WALK_LINKS_MAX]:
            secs: int = max(30, math.ceil(distance * DETOUR / WALK_SPEED * 60))
            for pair in ((index, other), (other, index)):
                if pair not in pair_time:
                    pair_time[pair] = secs
                    added += 1

    transfer_pairs: list[tuple[int, int]] = sorted(pair_time)
    static: dict[str, object] = {
        'base': {'stops': rail_stops, 'routes': rail_routes, 'headsigns': rail_heads},
        'routes': {
            'short': [routes[rid]['route_short_name'] for rid in route_ids],
            'long': [routes[rid]['route_long_name'] for rid in route_ids],
            'color': [routes[rid]['route_color'].upper() or '888888' for rid in route_ids],
            'text': [routes[rid]['route_text_color'].upper() or 'FFFFFF' for rid in route_ids],
            'mode': ['night' if NIGHT_LINE.fullmatch(routes[rid]['route_short_name']) else 'bus' for rid in route_ids],
        },
        'stops': {
            'name': [names[group] for group in ordered],
            'lon': deltas([round(positions[group][0] * COORD_SCALE) for group in ordered]),
            'lat': deltas([round(positions[group][1] * COORD_SCALE) for group in ordered]),
            'change': change,
        },
        'transfers': {
            'from': deltas([a for a, _ in transfer_pairs]),
            'to': [b for _, b in transfer_pairs],
            'secs': [pair_time[pair] for pair in transfer_pairs],
        },
        'headsigns': heads,
    }
    rail_numbering: str = rail['numbering']
    numbering: str = numbering_of(static, rail_numbering)
    mains: dict[str, dict[str, object]] = {}
    for day in MAIN_DAYS:
        encoded: dict[str, dict[str, list[int]] | list[int] | int] = mains_encoded[day]
        mains[day] = {
            'format': 'veggie-transit-bus-1', 'service_day': day, 'service_date': dates[day].isoformat(), 'numbering': numbering,
            'rail_numbering': rail_numbering, 'feed': feed, 'attribution': ATTRIBUTION, **static,
            'patterns': encoded['patterns'], 'profiles': encoded['profiles'], 'trips': encoded['trips'],
        }
    edges: dict[str, dict[str, object]] = {name: edge_file('bus', *name.split(' '), dates[name.split(' ')[0]], numbering, encoded) for name, encoded in edges_encoded.items()}
    night: int = sum(1 for rid in route_ids if NIGHT_LINE.fullmatch(routes[rid]['route_short_name']))
    summary: dict[str, object] = {
        'routes': len(route_ids), 'night_routes': night, 'platforms': len(quais), 'stops': len(ordered), 'transfers': len(transfer_pairs),
        'transfers_feed': from_feed, 'transfers_near': added,
        'days': {day: counts_of(mains_encoded[day]) for day in MAIN_DAYS},
        'edges': {name: counts_of(encoded) for name, encoded in edges_encoded.items()},
        'day_trips': {day: len(trips) for day, trips in day_trips.items()},
        'kept_trips': {day: len(kept) for day, kept in kept_trips.items()},
    }
    return mains, edges, summary


def file_names(day: str) -> dict[str, str]:
    """Give the names of the files of a day kind (a Friday has late files only).

    Args:
        day: weekday, friday, saturday or sunday.

    Returns:
        names: {"rail": ..., "bus": ..., "rail late": ..., "bus late": ..., "rail early": ..., "bus early": ...}, for
            example network-sat.json, bus-late-sat.json.
    """
    suffix: str = SUFFIX[day]
    names: dict[str, str] = {'rail': f'network{suffix}.json', 'bus': f'bus{suffix}.json'}
    for part in ('late', 'early'):
        names[f'rail {part}'] = f'network-{part}{suffix}.json'
        names[f'bus {part}'] = f'bus-{part}{suffix}.json'
    return names


def build(zip_path: pathlib.Path, out_dir: pathlib.Path, date_texts: dict[str, str | None], feed_date: str | None, departments: pathlib.Path) -> dict[str, object]:
    """Read the feed and write the day files, the edge files and SOURCES.md.

    Args:
        zip_path: Path of IDFM-gtfs.zip.
        out_dir: Folder to write into (created when missing).
        date_texts: Service day as YYYY-MM-DD per day kind, or None to pick the typical one.
        feed_date: When the feed was published (for example its HTTP Last-Modified), or None to use the zip's file time.
        departments: data/map/departments.json, the outlines of the four départements.

    Returns:
        summary: Dates, counts and sizes for the log.
    """
    zf: zipfile.ZipFile = zipfile.ZipFile(zip_path)
    published: str = feed_date or (datetime.datetime.fromtimestamp(zip_path.stat().st_mtime, datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ') + ' (file time of the zip on disk)')
    calendar: list[dict[str, str]] = list(table(zf, 'calendar.txt'))
    exceptions: list[dict[str, str]] = list(table(zf, 'calendar_dates.txt'))
    feed_start: str = min(row['start_date'] for row in calendar)
    feed_end: str = max(row['end_date'] for row in calendar)
    feed: dict[str, str] = {'source': SOURCE_URL, 'calendar_start': feed_start, 'calendar_end': feed_end, 'published': published}

    all_routes: list[dict[str, str]] = list(table(zf, 'routes.txt'))
    routes: dict[str, dict[str, str]] = {row['route_id']: row for row in all_routes if row['route_type'] in RAIL_TYPES}
    bus_routes: dict[str, dict[str, str]] = {row['route_id']: row for row in all_routes if row['route_type'] == BUS_TYPE}
    trip_rows: list[dict[str, str]] = list(table(zf, 'trips.txt'))
    all_trips: list[dict[str, str]] = [row for row in trip_rows if row['route_id'] in routes]
    all_bus_trips: list[dict[str, str]] = [row for row in trip_rows if row['route_id'] in bus_routes]
    rail_services: dict[str, int] = collections.Counter(row['service_id'] for row in all_trips)
    bus_services: dict[str, int] = collections.Counter(row['service_id'] for row in all_bus_trips)
    dates: dict[str, datetime.date] = {}
    looked: dict[str, dict[str, tuple[int, int]]] = {}
    for day in DAY_KINDS:
        if date_texts.get(day):
            dates[day] = datetime.date.fromisoformat(str(date_texts[day]))
            looked[day] = {}
        else:
            dates[day], looked[day] = pick_day(calendar, exceptions, rail_services, bus_services, DAY_WEEKDAY[day])
    rail_trips: dict[str, dict[str, dict[str, str]]] = {}
    bus_trips: dict[str, dict[str, dict[str, str]]] = {}
    for day in DAY_KINDS:
        active: set[str] = services_on(calendar, exceptions, dates[day])
        rail_trips[day] = {row['trip_id']: row for row in all_trips if row['service_id'] in active}
        bus_trips[day] = {row['trip_id']: row for row in all_bus_trips if row['service_id'] in active}
        print(f'{day} {dates[day].isoformat()}: {len(rail_trips[day])} rail trips, {len(bus_trips[day])} bus trips', file=sys.stderr)

    wanted: set[str] = set()
    for day in DAY_KINDS:
        wanted |= set(rail_trips[day]) | set(bus_trips[day])
    times: dict[str, list[tuple[int, int, int, str, int, int]]] = read_times(zf, wanted)
    stops: dict[str, dict[str, str]] = {row['stop_id']: row for row in table(zf, 'stops.txt')}
    transfer_rows: list[dict[str, str]] = list(table(zf, 'transfers.txt'))

    rail_mains: dict[str, dict[str, object]]
    rail_edges: dict[str, dict[str, object]]
    link: dict[str, object]
    rail_mains, rail_edges, link = rail_network(dates, feed, routes, rail_trips, times, stops, transfer_rows)
    bus_mains: dict[str, dict[str, object]]
    bus_edges: dict[str, dict[str, object]]
    bus_counts: dict[str, object]
    bus_mains, bus_edges, bus_counts = bus_network(dates, feed, bus_routes, bus_trips, times, stops, transfer_rows, load_departments(departments), link)
    rail_counts: dict[str, object] = link['summary']

    out_dir.mkdir(parents=True, exist_ok=True)
    outputs: list[tuple[str, dict[str, object]]] = []
    for day in DAY_KINDS:
        names: dict[str, str] = file_names(day)
        if day in MAIN_DAYS:
            outputs += [(names['rail'], rail_mains[day]), (names['bus'], bus_mains[day])]
        for part in EDGE_PARTS[day]:
            outputs += [(names[f'rail {part}'], rail_edges[f'{day} {part}']), (names[f'bus {part}'], bus_edges[f'{day} {part}'])]
    sizes: dict[str, int] = {}
    for name, value in outputs:
        text: str = json.dumps(value, ensure_ascii=False, separators=(',', ':')) + '\n'
        data: bytes = text.encode('utf-8')
        (out_dir / name).write_bytes(data)
        sizes[name] = len(data)
        sizes[name + '.gz'] = len(gzip.compress(data, compresslevel=6, mtime=0))
    write_sources(out_dir / 'SOURCES.md', dates, feed_start, feed_end, published, looked, rail_counts, bus_counts, sizes)
    write_feed(out_dir / 'feed.json', feed)
    return {'dates': {day: date.isoformat() for day, date in dates.items()}, 'rail': rail_counts, 'bus': bus_counts, 'bytes': sizes}


def write_feed(path: pathlib.Path, feed: dict[str, str]) -> None:
    """Write feed.json, the small file the planner reads (js/planner/service-day.js): the bundled feed's calendar and
    its publication time, so no leave-by claim is made outside the calendar or once the file is older than 30 days.

    Args:
        path: The file to write.
        feed: Source, calendar_start, calendar_end and published of the feed.

    Returns:
        None.
    """
    published: str = feed['published'].split(' ')[0]
    value: dict[str, str] = {
        'calendar_start': feed['calendar_start'],
        'calendar_end': feed['calendar_end'],
        'published': published,
        'source': feed['source'],
        'note': 'Copied from the feed field of network.json by tools/build_transit.py: the calendar of the bundled GTFS and its '
                'publication (HTTP Last-Modified). The planner makes no leave-by claim outside this calendar or once the file '
                'is older than 30 days.',
    }
    path.write_text(json.dumps(value, ensure_ascii=False, indent=1), encoding='utf-8')


def write_sources(path: pathlib.Path, dates: dict[str, datetime.date], feed_start: str, feed_end: str, published: str, looked: dict[str, dict[str, tuple[int, int]]],
                  rail: dict[str, object], bus: dict[str, object], sizes: dict[str, int]) -> None:
    """Write SOURCES.md: where the timetables come from, their licence, the days kept and what they leave out.

    Args:
        path: The file to write.
        dates: The service day kept per day kind.
        feed_start: First day of the feed calendar (YYYYMMDD).
        feed_end: Last day of the feed calendar (YYYYMMDD).
        published: When the feed was published.
        looked: Per day kind, the rail and bus trips of every candidate day looked at; empty when the day was given.
        rail: Counts of the rail files (rail_network()'s summary).
        bus: Counts of the bus files (bus_network()'s summary).
        sizes: Bytes of each file, raw and gzip -6 (key "<file>.gz").

    Returns:
        None.
    """
    span: str = f'{feed_start[:4]}-{feed_start[4:6]}-{feed_start[6:]} to {feed_end[:4]}-{feed_end[4:6]}-{feed_end[6:]}'

    def choice(day: str) -> str:
        """Say how the service day of a day kind was chosen.

        Args:
            day: The day kind.

        Returns:
            text: The rule and the trip counts looked at, or "given on the command line".
        """
        if not looked[day]:
            return 'given on the command line'
        listing: str = ', '.join(f'{date} {rail} + {bus}' for date, (rail, bus) in sorted(looked[day].items()))
        return f'the fullest {WEEKDAYS[DAY_WEEKDAY[day]].capitalize()} of the feed calendar outside French public and school holidays (rail + bus trips: {listing})'

    def size(name: str) -> str:
        """Write the size of one output file.

        Args:
            name: The file name.

        Returns:
            text: For example "632282 B, 79446 B gzip".
        """
        return f'{sizes[name]} B, {sizes[name + ".gz"]} B gzip'

    rail_days: dict[str, dict[str, int]] = rail['days']
    rail_edges: dict[str, dict[str, int]] = rail['edges']
    bus_days: dict[str, dict[str, int]] = bus['days']
    bus_edges: dict[str, dict[str, int]] = bus['edges']
    kept_trips: dict[str, int] = bus['kept_trips']
    day_trips: dict[str, int] = bus['day_trips']
    late: str = f'{LATE_FROM // 3600:02d}:00'
    early: str = f'{EARLY_UNTIL // 3600:02d}:00'
    lines: list[str] = [
        '# Transit timetable: sources',
        '',
        f'Attribution (show it wherever journeys are shown): "{ATTRIBUTION}".',
        '',
        '## Source',
        '',
        f'- Dataset: Île-de-France Mobilités, "Horaires prévus sur les lignes de transport en commun d\'Île-de-France (GTFS Datahub)", {DATASET_URL}',
        f'- File: {SOURCE_URL}',
        '- Licence: Licence Mobilités (Île-de-France Mobilités). Attribution required; a modified copy of the same kind of data is to be shared under the same licence.',
        f'- Feed: published {published}; calendar {span}.',
        '',
        '## Service days kept',
        '',
    ]
    for day in DAY_KINDS:
        lines.append(f'- {day}: {dates[day].isoformat()} ({WEEKDAYS[dates[day].weekday()].capitalize()}), {choice(day)}.')
    lines += [
        f'- Days inside the school holidays {", ".join(f"{first} to {last}" for first, last in SCHOOL_HOLIDAYS)} (Christmas and New Year) are not candidates.',
        '- Fullest: the largest of the smaller of two shares, its rail trips over the most rail trips of the candidates and its bus trips over',
        '  the most bus trips. So a day with works loses (metro 13 runs only from 12:00 on Sunday 2027-01-10: 402 trips, against 578 on',
        '  2027-01-17), and so does a day where the feed fades out (2027-01-20 on, with fewer and fewer bus trips; 2027-01-23 and 2027-01-24',
        '  hold only a few trips).',
        '',
        '## Which file the app uses for a day',
        '',
        'The app (js/transit.js, serviceDayFor()) takes the Paris date of the departure: Monday to Friday the weekday files, Saturday the',
        'Saturday files, Sunday the Sunday files, and a French public holiday (1 Jan, Easter Monday, 1 May, 8 May, Ascension, Whit Monday,',
        '14 Jul, 15 Aug, 1 Nov, 11 Nov, 25 Dec) the Sunday files. It downloads only that day\'s two files (rail, then buses), plus,',
        'when the day before or after is of another kind, small edge files of that day (rail and bus; never more than two of each):',
        '',
        f'- network-late*.json, bus-late*.json: the late trips (leaving their first stop at {late} or later, or arriving after midnight) of the service day before, for a',
        '  departure after midnight: Friday night into Saturday morning uses the Friday late trips, Saturday night into Sunday the Saturday',
        '  ones, Sunday night into Monday the Sunday ones;',
        f'- network-early*.json, bus-early*.json: the early trips (leaving their first stop before {early}) of the service day after, for a late departure that waits for the',
        '  first trains;',
        '- on a Friday (not a holiday), the weekday file without its late trips plus the Friday late trips (the metro runs about an hour',
        '  later on Friday and Saturday nights).',
        '',
        'Every day file and edge file of one kind (rail or bus) has the same stop, line and headsign numbering (field "numbering", a',
        'fingerprint of it), taken over the trips of all four service days, so an edge file of one day joins the day file of another.',
        '',
        '## Files',
        '',
        '| file | what | patterns | trips | stop times | size |',
        '| --- | --- | ---: | ---: | ---: | --- |',
    ]
    for day in DAY_KINDS:
        names: dict[str, str] = file_names(day)
        if day in MAIN_DAYS:
            lines.append(f'| {names["rail"]} | rail, {day} {dates[day].isoformat()} | {rail_days[day]["patterns"]} | {rail_days[day]["trips"]} | {rail_days[day]["stop_times"]} | {size(names["rail"])} |')
            lines.append(f'| {names["bus"]} | buses, {day} {dates[day].isoformat()} | {bus_days[day]["patterns"]} | {bus_days[day]["trips"]} | {bus_days[day]["stop_times"]} | {size(names["bus"])} |')
        for part in EDGE_PARTS[day]:
            for kind, counts in (('rail', rail_edges[f'{day} {part}']), ('bus', bus_edges[f'{day} {part}'])):
                what: str = 'rail' if kind == 'rail' else 'buses'
                lines.append(f'| {names[f"{kind} {part}"]} | {what}, {part} trips of {day} {dates[day].isoformat()} | {counts["patterns"]} | {counts["trips"]} | {counts["stop_times"]} | {size(names[f"{kind} {part}"])} |')
    bus_trip_text: str = '; '.join(f'{day} {kept_trips[day]} of {day_trips[day]}' for day in DAY_KINDS)
    lines += [
        '',
        'Each day file also carries the stops, lines, headsigns and walking transfers (the same in all three), so one day needs no other',
        'file; an edge file carries trips only.',
        '',
        '## What the rail files hold (network*.json)',
        '',
        f'- {rail["routes"]} lines of route_type 0 (tram), 1 (metro), 2 (RER, Transilien, TER), 6 (cable car), 7 (funicular).',
        f'- {rail["stops"]} stops: platforms merged into one stop per parent station and set of lines; position = mean of the platforms.',
        f'- {rail["transfers"]} walking transfers between stops, from transfers.txt (shortest time between their platforms).',
        f'- Patterns kept: those with at least one stop inside the box lon {BOX[0]}..{BOX[2]}, lat {BOX[1]}..{BOX[3]} (Paris, Hauts-de-Seine, Seine-Saint-Denis, Val-de-Marne; a box, so a little of the neighbouring départements is in it too); whole trips, also outside the four départements.',
        f'- Time to change trains inside one stop: the shortest transfers.txt time between two of its own platforms, else {DEFAULT_CHANGE} s.',
        '',
        '## What the bus files hold (bus*.json)',
        '',
        f'- {bus["routes"]} bus lines (route_type 3), {bus["night_routes"]} of them Noctilien night lines (N01, N02, N11 ... N162).',
        f'- Trips kept: the bus trips of the day that stop at least once inside the outlines of Paris, Hauts-de-Seine, Seine-Saint-Denis and Val-de-Marne (data/map/departments.json), kept whole ({bus_trip_text} in the whole region).',
        f'- {bus["stops"]} stops from {bus["platforms"]} platforms: one stop per parent station (usually both sides of the street), and stops of the same name less than {MERGE_SAME_NAME:g} m apart merged; position = mean of the platforms.',
        f'- {bus["transfers"]} walking transfers to, from or between bus stops: {bus["transfers_feed"]} from transfers.txt, and {bus["transfers_near"]} added for stops at most {WALK_LINK:g} m apart that transfers.txt does not join (the {WALK_LINKS_MAX} nearest per bus stop; straight line times {DETOUR} at {WALK_SPEED:g} m per minute, at least 30 s).',
        f'- Stop, line and headsign numbers continue those of the rail files (base: stops {rail["stops"]}, lines {rail["routes"]}); the app loads them after the rail files and plans by rail alone until it has.',
        '- Where the feed headsign of a bus trip says only "Aller" or "Retour", the last stop of the trip is shown instead.',
        f'- Time to change buses inside one stop: the shortest transfers.txt time between two of its platforms, else {DEFAULT_CHANGE} s.',
        '',
        '## Limits',
        '',
        '- One typical service day per kind: a Tuesday for Monday to Friday (Friday late trips apart), one Saturday, one Sunday. Works,',
        '  strikes, school holidays, the eves of public holidays (31 December, for example) and special events are not in it.',
        '- A public holiday uses the Sunday timetable; on some holidays the real service differs a little from a Sunday (1 May runs less).',
        '- Planned times, not real-time: no delays or cancellations; bus times in the feed are often estimated between timing points, and traffic is not in them.',
        '- Bus trips that never stop inside the four départements are left out, so a journey wholly in the outer départements is not found.',
        '- Ride lines on the map are straight lines between stops, not the track or the street (shapes.txt is not used).',
        '- Where the feed gives a four-letter mission code as headsign (RER, Transilien), the last stop of the trip is shown instead.',
        '- Built by tools/build_transit.py; rerun it on a newer zip to refresh (the dates are then picked again).',
        '',
    ]
    path.write_text('\n'.join(lines), encoding='utf-8')


def main() -> int:
    """Parse the command line and build the files.

    Args:
        None.

    Returns:
        code: Process exit code.
    """
    here: pathlib.Path = pathlib.Path(__file__).resolve().parent.parent
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--zip', required=True, type=pathlib.Path, help='path of IDFM-gtfs.zip')
    parser.add_argument('--out', type=pathlib.Path, default=here / 'data' / 'transit', help='output folder')
    parser.add_argument('--departments', type=pathlib.Path, default=here / 'data' / 'map' / 'departments.json', help='outlines of the four départements (GeoJSON)')
    parser.add_argument('--date', default=None, help='weekday service day YYYY-MM-DD (default: the typical Tuesday)')
    parser.add_argument('--friday', default=None, help='Friday service day for the Friday late trips (default: the typical Friday)')
    parser.add_argument('--saturday', default=None, help='Saturday service day (default: the typical Saturday)')
    parser.add_argument('--sunday', default=None, help='Sunday service day (default: the typical Sunday)')
    parser.add_argument('--feed-date', default=None, help='when the feed was published, e.g. its HTTP Last-Modified')
    args: argparse.Namespace = parser.parse_args()
    date_texts: dict[str, str | None] = {'weekday': args.date, 'friday': args.friday, 'saturday': args.saturday, 'sunday': args.sunday}
    summary: dict[str, object] = build(args.zip, args.out, date_texts, args.feed_date, args.departments)
    print(json.dumps(summary), file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main())
