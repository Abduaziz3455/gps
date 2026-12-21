#!/bin/bash
# Nightly backup of the dispatcher's data on the home server.
#
#   Install:  install -m 700 scripts/backup.sh ~/bin/gps-backup.sh
#   crontab:  30 3 * * * $HOME/bin/gps-backup.sh >> $HOME/backups/gps/backup.log 2>&1
#
# Each night gets its own folder, ~/backups/gps/YYYY-MM-DD, with the whole database and .env. It is written to a
# temporary folder and checked first: a night that fails leaves the earlier copies alone, and nothing old is deleted.
# The gate photos are one shared folder, ~/backups/gps/photos, where each night adds the new ones.
#
# After a good night data/.backup-ok is touched: when it gets old, the app tells the owner (src/health.js).
#
# The copies sit on the same disk as the data. They cover a bad update or a deletion by mistake, not a dead disk.
# Not copied: the map (data/basemap.pmtiles, scripts/basemap.sh fetches it) and the plate reader's models.
#
# Restore: docs/ARCHITECTURE.md, section 9a.
set -euo pipefail
umask 077

KEEP=7                 # nights to keep
KEEP_PHOTOS_DAYS=120   # the app itself deletes photos after 90 days
MIN_FREE_GB=20         # refuse to fill the disk
APP="${APP:-$HOME/Projects/gps}"
ROOT="${ROOT:-$HOME/backups/gps}"
CONTAINER=tbb-dispatcher
COPY=.backup-copy.db   # in data/, the only folder that the container and this script share

log() { echo "$(date '+%F %T') $*"; }
trap 'log "FAILED at line $LINENO"' ERR

mkdir -p "$ROOT"
exec 9>"$ROOT/.lock"
flock -n 9 || { log "another backup is running, skipping"; exit 0; }

# The server can be switched off at 03:30, or restarted halfway through.
find "$ROOT" -mindepth 1 -maxdepth 1 -type d -name '.tmp-*' -exec rm -rf {} +
trap 'rm -f "$APP/data/$COPY" "$APP/data/$COPY"-*' EXIT   # with the -wal and -shm that opening it makes
rm -f "$APP/data/$COPY" "$APP/data/$COPY"-*

free=$(df --output=avail -BG "$ROOT" | tail -1 | tr -dc 0-9)
[ "$free" -ge "$MIN_FREE_GB" ] || { log "FAILED: only ${free} GB free"; exit 1; }

day=$(date +%F)
tmp="$ROOT/.tmp-$day"
mkdir "$tmp"

# The database, by SQLite's own backup: a plain copy of a file in use can be broken. The copy is then opened and checked.
docker exec -i -e COPY="/app/data/$COPY" "$CONTAINER" node --disable-warning=ExperimentalWarning - <<'JS'
const { DatabaseSync, backup } = require('node:sqlite');
(async () => {
  const live = new DatabaseSync('/app/data/dispatcher.db', { readOnly: true });
  await backup(live, process.env.COPY, { rate: 1e6 }); // all in one step: a write in between would start it again
  live.close();
  const copy = new DatabaseSync(process.env.COPY, { readOnly: true });
  const ok = copy.prepare('PRAGMA integrity_check').get().integrity_check;
  const { n } = copy.prepare('SELECT COUNT(*) n FROM vehicles').get();
  if (ok !== 'ok' || !n) throw new Error(`the copy is not good: ${ok}, ${n} vehicles`);
})().catch((e) => { console.error(e.message); process.exit(1); });
JS
gzip -c "$APP/data/$COPY" > "$tmp/dispatcher.db.gz"
gzip -t "$tmp/dispatcher.db.gz"
cp -p "$APP/.env" "$tmp/env"

# Photos: only the new ones. The old ones leave this folder a month after they leave the app.
mkdir -p "$ROOT/photos"
cp -au "$APP/data/photos/." "$ROOT/photos/"
find "$ROOT/photos" -type f -mtime +"$KEEP_PHOTOS_DAYS" -delete
find "$ROOT/photos" -mindepth 1 -type d -empty -delete

rm -rf "${ROOT:?}/$day"
mv "$tmp" "$ROOT/$day"
touch "$APP/data/.backup-ok"
log "ok $day $(du -sh "$ROOT/$day" | cut -f1), photos $(du -sh "$ROOT/photos" | cut -f1), ${free} GB were free"

# Keep the newest $KEEP nights. Counting copies, not days: after a week of failures the last good copy must still be there.
find "$ROOT" -mindepth 1 -maxdepth 1 -type d -name '20??-??-??' | sort -r | tail -n +$((KEEP + 1)) | xargs -r rm -rf
