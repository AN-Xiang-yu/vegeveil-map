#!/usr/bin/env bash
# Weekly data refresh of veggie-map (see refresh.md). Run from the repository root.
# Writes only under veggie-map/data/ and the work folder; never commits or pushes.
# Needs: python3 >= 3.12, curl; shapely/pyproj/numpy for check_map_data.py; duckdb for the Overture step.
set -euo pipefail

WORK="${REFRESH_WORK:-$(mktemp -d)}"
PY="${PYTHON:-python3}"
DUCK_PY="${DUCKDB_PYTHON:-$PY}"
mkdir -p "$WORK/raw" "$WORK/gtfs" "$WORK/freshness"
export FRESHNESS_WORK="$WORK/freshness"
cd veggie-map

echo "== 1. OpenStreetMap venues"
"$PY" -I tools/fetch_osm.py --raw "$WORK/raw/osm-venues-raw.json"

echo "== 2. GTFS timetables"
curl -fsSL -D "$WORK/gtfs/headers.txt" -o "$WORK/gtfs/IDFM-gtfs.zip" https://eu.ftp.opendatasoft.com/stif/GTFS/IDFM-gtfs.zip
MODIFIED="$(grep -i '^last-modified:' "$WORK/gtfs/headers.txt" | cut -d' ' -f2- | tr -d '\r' || true)"
"$PY" -I tools/build_transit.py --zip "$WORK/gtfs/IDFM-gtfs.zip" --feed-date "${MODIFIED:-unknown} (HTTP Last-Modified)"

echo "== 3. Freshness checks"
env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY "$DUCK_PY" -I tools/freshness/overture.py --refresh
"$PY" -I tools/freshness/sirene.py
"$PY" -I tools/freshness/hygiene.py --refresh
"$PY" -I tools/freshness/websites.py --max 300
"$PY" -I tools/freshness/build.py

echo "== 4. Checks"
"$PY" -I tools/check_map_data.py
git -C .. status --short -- veggie-map/data
echo "work folder: $WORK"
