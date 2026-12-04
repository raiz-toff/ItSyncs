#!/bin/sh
# Makes one backup of the ItSyncs server in Docker, checks it, and puts it into a folder of yours.
# The guide is docs/BACKUP-AND-UPDATES.md.
#
#   sh docs/nightly-backup.sh /srv/backups        keeps the backups of the last 14 days
#   sh docs/nightly-backup.sh /srv/backups 30     keeps the backups of the last 30 days
#
# Every run adds one line to backup.log in that folder: "OK" with the name of the backup, or "FAILED".
# An older backup is deleted only after a new one was made and checked.
set -eu

folder=${1:?Name the folder for the backups, for example: sh docs/nightly-backup.sh /srv/backups}
days=${2:-14}
folder=$(cd "$folder" && pwd)
name="itsyncs-backup-$(date -u +%Y-%m-%dT%H-%M-%SZ).tar"
log="$folder/backup.log"

result="FAILED: no new backup was made. Run this script by hand to see why."
trap 'echo "$(date "+%Y-%m-%d %H:%M") $result" >> "$log"' EXIT

# 1. The server writes the backup while it keeps running. Code 3: made, but the server has lost contents.
code=0
docker exec itsyncs itsyncs backup --to "/data/backups/$name" || code=$?
if [ "$code" -ne 0 ] && [ "$code" -ne 3 ]; then exit "$code"; fi

# 2. Out of the server's own disk space, into your folder.
docker cp "itsyncs:/data/backups/$name" "$folder/$name.part"
docker exec itsyncs rm "/data/backups/$name"

# 3. Read the whole copy again, with the image the server itself runs. Only a backup that is whole
# gets its final name.
image=$(docker inspect --format '{{.Config.Image}}' itsyncs)
docker run --rm --user "$(id -u):$(id -g)" --volume "$folder:/backups:ro" "$image" \
  itsyncs verify --from "/backups/$name.part"
mv "$folder/$name.part" "$folder/$name"

# 4. Now the old ones can go.
find "$folder" -maxdepth 1 -name 'itsyncs-backup-*.tar' -mtime "+$days" -exec rm {} +

if [ "$code" -eq 3 ]; then
  result="WARNING $name: made and checked, but the server itself has lost contents. Run: docker exec itsyncs itsyncs attention"
else
  result="OK $name"
fi
echo "$result"
