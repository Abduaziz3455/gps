#!/bin/sh
# Fetches the map's data: Uzbekistan cut out of Protomaps' daily build of OpenStreetMap (free, no key), about 610 MB.
# The app notices the new file within a minute; phones ask for the new map the next time they open it. The old file stays
# in use until the new one is whole and checked. On the server it runs from cron on the 1st of each month; by hand:
#   sh scripts/basemap.sh            writes data/basemap.pmtiles
#   sh scripts/basemap.sh FILE BBOX  another file or area (west,south,east,north), for development
set -eu
cd "$(dirname "$0")/.."
OUT=${1:-data/basemap.pmtiles}
BBOX=${2:-55.9,37.0,73.3,45.7}
IMAGE=protomaps/go-pmtiles:v1.31.2
DIR=$(cd "$(dirname "$OUT")" && pwd)
NAME=$(basename "$OUT")
NEW=".$NAME.new"

# A day's build appears during that day: take the newest there is.
SOURCE=
for ago in 0 1 2 3 4 5 6; do
  day=$(date -u -d "$ago days ago" +%Y%m%d 2>/dev/null || date -u -v-"${ago}"d +%Y%m%d)
  url="https://build.protomaps.com/$day.pmtiles"
  if curl -sfI -m 20 -o /dev/null "$url"; then SOURCE=$url; break; fi
done
[ -n "$SOURCE" ] || { echo "no Protomaps build found for the last week" >&2; exit 1; }

trap 'rm -f "$DIR/$NEW"' EXIT
echo "$SOURCE -> $OUT"
docker run --rm --user "$(id -u):$(id -g)" -v "$DIR:/out" "$IMAGE" extract "$SOURCE" "/out/$NEW" --bbox="$BBOX"
docker run --rm -v "$DIR:/out:ro" "$IMAGE" verify "/out/$NEW"
# The style (public/js/basemap.js) is written for version 4 of Protomaps' layers. Another one would draw an empty map.
docker run --rm -v "$DIR:/out:ro" "$IMAGE" show "/out/$NEW" --metadata | grep -q '"version":"4\.' ||
  { echo "Protomaps changed its map format: the old file stays, public/js/basemap.js has to follow" >&2; exit 1; }
chmod 644 "$DIR/$NEW"
mv "$DIR/$NEW" "$DIR/$NAME"
ls -l "$DIR/$NAME"
