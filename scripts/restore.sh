#!/usr/bin/env bash
# Restores a backup produced by scripts/backup.sh into the docker compose stack.
# Replaces ALL current data. The .env must contain the same DATA_ENCRYPTION_KEY that was
# in use when the backup was taken, otherwise stored CVs and MFA secrets cannot be decrypted.
#
# Usage: scripts/restore.sh backups/mongo-<stamp>.archive.gz [backups/storage-<stamp>.tgz]
set -euo pipefail
cd "$(dirname "$0")/.."

MONGO_ARCHIVE="${1:?path to mongo-*.archive.gz required}"
STORAGE_ARCHIVE="${2:-}"
[ -s "$MONGO_ARCHIVE" ] || { echo "Not found or empty: $MONGO_ARCHIVE" >&2; exit 1; }
[ -z "$STORAGE_ARCHIVE" ] || [ -s "$STORAGE_ARCHIVE" ] || { echo "Not found or empty: $STORAGE_ARCHIVE" >&2; exit 1; }

STAMP="$(basename "$MONGO_ARCHIVE" | sed -E 's/^mongo-(.*)\.archive\.gz$/\1/')"
SUMS="$(dirname "$MONGO_ARCHIVE")/SHA256SUMS-$STAMP"
if [ -f "$SUMS" ]; then
  echo "== Verifying checksums"
  ( cd "$(dirname "$MONGO_ARCHIVE")" && shasum -a 256 -c "SHA256SUMS-$STAMP" )
fi

read -r -p "This replaces all ScholarPilot data with backup $STAMP. Type RESTORE to continue: " answer
[ "$answer" = "RESTORE" ] || { echo "Aborted."; exit 1; }

PROJECT="$(docker compose config --format json | python3 -c 'import json,sys; print(json.load(sys.stdin)["name"])')"

echo "== Stopping application services"
docker compose stop nginx web worker api

echo "== Restoring MongoDB"
docker compose exec -T mongo sh -c \
  'mongorestore --quiet --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --nsInclude "scholarpilot.*" --drop --archive --gzip' \
  < "$MONGO_ARCHIVE"

if [ -n "$STORAGE_ARCHIVE" ]; then
  echo "== Restoring file storage"
  docker run --rm -v "${PROJECT}_storage:/data" -v "$(cd "$(dirname "$STORAGE_ARCHIVE")" && pwd):/backups:ro" alpine:3 \
    sh -c "find /data -mindepth 1 -delete && tar xzf /backups/$(basename "$STORAGE_ARCHIVE") -C /data && chown -R 10001 /data"
fi

echo "== Starting application services"
docker compose up -d api worker web nginx
echo "Restore complete. Run: BASE_URL=http://127.0.0.1:\${HTTP_PORT:-8080} node scripts/smoke.mjs"
