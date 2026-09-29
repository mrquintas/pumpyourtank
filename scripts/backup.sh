#!/bin/bash
# Backup diário da BD (formato custom do pg_dump). Mantém os últimos 14.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p backups && chmod 700 backups
f="backups/pumpmytank-$(date +%F).dump"
docker compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc -Z6' > "$f.tmp"
mv "$f.tmp" "$f" && chmod 600 "$f"
ls -1t backups/pumpmytank-*.dump | tail -n +15 | xargs -r rm --
