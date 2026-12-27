# Transit timetable: sources

Attribution (show it wherever journeys are shown): "Données transport : Île-de-France Mobilités — Licence Mobilités".

## Source

- Dataset: Île-de-France Mobilités, "Horaires prévus sur les lignes de transport en commun d'Île-de-France (GTFS Datahub)", https://data.iledefrance-mobilites.fr/explore/dataset/offre-horaires-tc-gtfs-idfm/information/
- File: https://eu.ftp.opendatasoft.com/stif/GTFS/IDFM-gtfs.zip
- Licence: Licence Mobilités (Île-de-France Mobilités). Attribution required; a modified copy of the same kind of data is to be shared under the same licence.
- Feed: published 2026-12-26T16:53:00Z (HTTP Last-Modified of the download); calendar 2026-12-23 to 2027-01-24.

## Service days kept

- weekday: 2027-01-19 (Tuesday), the fullest Tuesday of the feed calendar outside French public and school holidays (rail + bus trips: 2027-01-05 26393 + 117724, 2027-01-12 26404 + 117723, 2027-01-19 26426 + 117796).
- friday: 2027-01-08 (Friday), the fullest Friday of the feed calendar outside French public and school holidays (rail + bus trips: 2027-01-08 27144 + 117926, 2027-01-15 27134 + 117943, 2027-01-22 27149 + 96881).
- saturday: 2027-01-16 (Saturday), the fullest Saturday of the feed calendar outside French public and school holidays (rail + bus trips: 2027-01-09 21842 + 75006, 2027-01-16 21846 + 75028, 2027-01-23 4168 + 914).
- sunday: 2027-01-17 (Sunday), the fullest Sunday of the feed calendar outside French public and school holidays (rail + bus trips: 2027-01-10 18768 + 47350, 2027-01-17 18952 + 47136, 2027-01-24 3940 + 727).
- Days inside the school holidays 2026-12-19 to 2027-01-03 (Christmas and New Year) are not candidates.
- Fullest: the largest of the smaller of two shares, its rail trips over the most rail trips of the candidates and its bus trips over
  the most bus trips. So a day with works loses (metro 13 runs only from 12:00 on Sunday 2027-01-10: 402 trips, against 578 on
  2027-01-17), and so does a day where the feed fades out (2027-01-20 on, with fewer and fewer bus trips; 2027-01-23 and 2027-01-24
  hold only a few trips).

## Which file the app uses for a day

The app (js/transit.js, serviceDayFor()) takes the Paris date of the departure: Monday to Friday the weekday files, Saturday the
Saturday files, Sunday the Sunday files, and a French public holiday (1 Jan, Easter Monday, 1 May, 8 May, Ascension, Whit Monday,
14 Jul, 15 Aug, 1 Nov, 11 Nov, 25 Dec) the Sunday files. It downloads only that day's two files (rail, then buses), plus,
when the day before or after is of another kind, small edge files of that day (rail and bus; never more than two of each):

- network-late*.json, bus-late*.json: the late trips (leaving their first stop at 22:00 or later, or arriving after midnight) of the service day before, for a
  departure after midnight: Friday night into Saturday morning uses the Friday late trips, Saturday night into Sunday the Saturday
  ones, Sunday night into Monday the Sunday ones;
- network-early*.json, bus-early*.json: the early trips (leaving their first stop before 07:00) of the service day after, for a late departure that waits for the
  first trains;
- on a Friday (not a holiday), the weekday file without its late trips plus the Friday late trips (the metro runs about an hour
  later on Friday and Saturday nights).

Every day file and edge file of one kind (rail or bus) has the same stop, line and headsign numbering (field "numbering", a
fingerprint of it), taken over the trips of all four service days, so an edge file of one day joins the day file of another.

## Files

| file | what | patterns | trips | stop times | size |
| --- | --- | ---: | ---: | ---: | --- |
| network.json | rail, weekday 2027-01-19 | 730 | 26182 | 494969 | 632434 B, 79529 B gzip |
| bus.json | buses, weekday 2027-01-19 | 1911 | 67157 | 1627845 | 4434693 B, 423331 B gzip |
| network-late.json | rail, late trips of weekday 2027-01-19 | 185 | 1769 | 31901 | 58507 B, 11215 B gzip |
| bus-late.json | buses, late trips of weekday 2027-01-19 | 793 | 3536 | 88686 | 330668 B, 46272 B gzip |
| network-early.json | rail, early trips of weekday 2027-01-19 | 423 | 2438 | 41078 | 143062 B, 22092 B gzip |
| bus-early.json | buses, early trips of weekday 2027-01-19 | 1370 | 7296 | 179268 | 682183 B, 83436 B gzip |
| network-late-fri.json | rail, late trips of friday 2027-01-08 | 192 | 2307 | 43965 | 63877 B, 11849 B gzip |
| bus-late-fri.json | buses, late trips of friday 2027-01-08 | 781 | 3681 | 94960 | 332146 B, 46131 B gzip |
| network-sat.json | rail, saturday 2027-01-16 | 474 | 21690 | 390767 | 460334 B, 59780 B gzip |
| bus-sat.json | buses, saturday 2027-01-16 | 1498 | 49426 | 1252928 | 3238996 B, 337361 B gzip |
| network-late-sat.json | rail, late trips of saturday 2027-01-16 | 202 | 2519 | 45062 | 68341 B, 12195 B gzip |
| bus-late-sat.json | buses, late trips of saturday 2027-01-16 | 706 | 3357 | 88805 | 329658 B, 44466 B gzip |
| network-early-sat.json | rail, early trips of saturday 2027-01-16 | 325 | 1824 | 28721 | 96946 B, 16024 B gzip |
| bus-early-sat.json | buses, early trips of saturday 2027-01-16 | 1181 | 5692 | 152764 | 479274 B, 63873 B gzip |
| network-sun.json | rail, sunday 2027-01-17 | 458 | 18813 | 331015 | 414549 B, 55185 B gzip |
| bus-sun.json | buses, sunday 2027-01-17 | 1232 | 35438 | 914269 | 2556184 B, 294938 B gzip |
| network-late-sun.json | rail, late trips of sunday 2027-01-17 | 198 | 1756 | 30819 | 62011 B, 11977 B gzip |
| bus-late-sun.json | buses, late trips of sunday 2027-01-17 | 636 | 2730 | 72041 | 286975 B, 40323 B gzip |
| network-early-sun.json | rail, early trips of sunday 2027-01-17 | 306 | 1451 | 23291 | 85520 B, 14381 B gzip |
| bus-early-sun.json | buses, early trips of sunday 2027-01-17 | 857 | 3515 | 101540 | 317400 B, 45410 B gzip |

Each day file also carries the stops, lines, headsigns and walking transfers (the same in all three), so one day needs no other
file; an edge file carries trips only.

## What the rail files hold (network*.json)

- 59 lines of route_type 0 (tram), 1 (metro), 2 (RER, Transilien, TER), 6 (cable car), 7 (funicular).
- 1126 stops: platforms merged into one stop per parent station and set of lines; position = mean of the platforms.
- 673 walking transfers between stops, from transfers.txt (shortest time between their platforms).
- Patterns kept: those with at least one stop inside the box lon 2.14..2.63, lat 48.68..49.02 (Paris, Hauts-de-Seine, Seine-Saint-Denis, Val-de-Marne; a box, so a little of the neighbouring départements is in it too); whole trips, also outside the four départements.
- Time to change trains inside one stop: the shortest transfers.txt time between two of its own platforms, else 120 s.

## What the bus files hold (bus*.json)

- 534 bus lines (route_type 3), 58 of them Noctilien night lines (N01, N02, N11 ... N162).
- Trips kept: the bus trips of the day that stop at least once inside the outlines of Paris, Hauts-de-Seine, Seine-Saint-Denis and Val-de-Marne (data/map/departments.json), kept whole (weekday 67157 of 117796; friday 67263 of 117926; saturday 49426 of 75028; sunday 35438 of 47136 in the whole region).
- 6254 stops from 14984 platforms: one stop per parent station (usually both sides of the street), and stops of the same name less than 50 m apart merged; position = mean of the platforms.
- 18143 walking transfers to, from or between bus stops: 18082 from transfers.txt, and 61 added for stops at most 250 m apart that transfers.txt does not join (the 8 nearest per bus stop; straight line times 1.3 at 80 m per minute, at least 30 s).
- Stop, line and headsign numbers continue those of the rail files (base: stops 1126, lines 59); the app loads them after the rail files and plans by rail alone until it has.
- Where the feed headsign of a bus trip says only "Aller" or "Retour", the last stop of the trip is shown instead.
- Time to change buses inside one stop: the shortest transfers.txt time between two of its platforms, else 120 s.

## Limits

- One typical service day per kind: a Tuesday for Monday to Friday (Friday late trips apart), one Saturday, one Sunday. Works,
  strikes, school holidays, the eves of public holidays (31 December, for example) and special events are not in it.
- A public holiday uses the Sunday timetable; on some holidays the real service differs a little from a Sunday (1 May runs less).
- Planned times, not real-time: no delays or cancellations; bus times in the feed are often estimated between timing points, and traffic is not in them.
- Bus trips that never stop inside the four départements are left out, so a journey wholly in the outer départements is not found.
- Ride lines on the map are straight lines between stops, not the track or the street (shapes.txt is not used).
- Where the feed gives a four-letter mission code as headsign (RER, Transilien), the last stop of the trip is shown instead.
- Built by tools/build_transit.py; rerun it on a newer zip to refresh (the dates are then picked again).
