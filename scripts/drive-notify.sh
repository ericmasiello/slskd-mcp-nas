#!/bin/bash
# Tells Synology Drive about new downloads. Drive Server doesn't notice files
# slskd writes from inside its container, only changes made on the NAS host,
# so a DSM scheduled task runs this on the host every 5 minutes (README,
# "Downloads sync to the Mac"):
#   bash /volume1/docker/slskd-mcp-nas/scripts/drive-notify.sh
#
# It touches every entry in the downloads folder that changed since the last
# run, setting its mtime to this run's stamp, so the next run can tell it
# apart and leaves it alone. The first run, with no stamp, touches everything.
# "Changed" is by ctime as well as mtime: a file slskd moves in from its
# incomplete folder may keep an older mtime, but its ctime is new.
#
# Reads the downloads path from the project's .env (SLSKD_DOWNLOADS_DIR,
# written by nas-setup.sh); keeps its stamp in drive-notify/ in the project.
# Quiet on success; a message and a non-zero exit on failure.
set -eu

project="${DRIVE_NOTIFY_PROJECT_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"

die() {
  echo "drive-notify: $*" >&2
  exit 1
}

env_file="$project/.env"
[ -f "$env_file" ] || die "no $env_file; run scripts/nas-setup.sh"
lines="$(grep -E '^SLSKD_DOWNLOADS_DIR=' "$env_file")" \
  || die "SLSKD_DOWNLOADS_DIR is not set in $env_file"
line="${lines##*$'\n'}"   # the last one wins, as in docker compose
dir="${line#*=}"
# Accept a value in single or double quotes, as docker compose does.
case "$dir" in
  \"*\") dir="${dir#\"}"; dir="${dir%\"}" ;;
  \'*\') dir="${dir#\'}"; dir="${dir%\'}" ;;
esac
[ -n "$dir" ] || die "SLSKD_DOWNLOADS_DIR is empty in $env_file"
[ -d "$dir" ] || die "downloads folder $dir does not exist"

state="$project/drive-notify"
mkdir -p "$state" || die "can't create $state"
prev="$state/stamp"
next="$state/stamp.next"
list="$state/list"
# A fresh file, so its mtime is now: everything touched this run gets it.
rm -f "$next"
: > "$next" || die "can't write $next"

if [ ! -e "$prev" ]; then
  find "$dir" -mindepth 1 -exec touch -c -r "$next" {} + \
    || die "touching everything in $dir failed"
else
  # Written since the last run.
  find "$dir" -mindepth 1 -newer "$prev" -exec touch -c -r "$next" {} + \
    || die "touching new entries in $dir failed"
  # Changed since the last run with an mtime no later than the stamp: either
  # touched by the last run (mtime equal to the stamp: leave it), or moved in
  # with an older mtime (touch it).
  find "$dir" -mindepth 1 -cnewer "$prev" ! -newer "$prev" -print0 > "$list" \
    || die "listing moved-in entries in $dir failed"
  while IFS= read -r -d '' entry; do
    if [ -n "$(find "$prev" -maxdepth 0 -newer "$entry")" ]; then
      touch -c -r "$next" -- "$entry" || die "touching $entry failed"
    fi
  done < "$list"
  rm -f "$list"
fi

mv -f "$next" "$prev" || die "can't save $prev"
