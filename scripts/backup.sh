#!/usr/bin/env bash
# Backs up the ScholarPilot docker compose stack: MongoDB (all application data, audit trail,
# workflow state) and the encrypted file storage volume (CVs, generated documents, screenshots).
# Redis is not backed up: queued work is persisted in MongoDB and re-queued by the worker on start.
#
# Usage: scripts/backup.sh            (run from the repository root; writes to ./backups)
# Env:   BACKUP_RETENTION_DAYS=14     delete local backups older than this
set -euo pipefail
cd "$(dirname "$0")/.."

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DIR="backups"
RETENTION="${BACKUP_RETENTION_DAYS:-14}"
PROJECT="$(docker compose config --format json | python3 -c 'import json,sys; print(json.load(sys.stdin)["name"])')"
mkdir -p "$DIR"

echo "== MongoDB -> $DIR/mongo-$STAMP.archive.gz"
docker compose exec -T mongo sh -c \
  'mongodump --quiet --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --db scholarpilot --archive --gzip' \
  > "$DIR/mongo-$STAMP.archive.gz"

echo "== File storage -> $DIR/storage-$STAMP.tgz"
docker run --rm -v "${PROJECT}_storage:/data:ro" -v "$PWD/$DIR:/backups" alpine:3 \
  tar czf "/backups/storage-$STAMP.tgz" -C /data .

for f in "$DIR/mongo-$STAMP.archive.gz" "$DIR/storage-$STAMP.tgz"; do
  [ -s "$f" ] || { echo "Backup file $f is empty" >&2; exit 1; }
done
( cd "$DIR" && shasum -a 256 "mongo-$STAMP.archive.gz" "storage-$STAMP.tgz" > "SHA256SUMS-$STAMP" )

find "$DIR" -maxdepth 1 -type f \( -name 'mongo-*' -o -name 'storage-*' -o -name 'SHA256SUMS-*' \) -mtime "+$RETENTION" -delete

echo "Backup $STAMP complete. Copy $DIR/*-$STAMP* off this host (and keep DATA_ENCRYPTION_KEY stored separately)."
