#!/bin/bash
# Backup da BD (formato custom do pg_dump) com rotação:
#   diário  — um por dia, mantém os últimos KEEP_DAILY (7)
#   semanal — o de domingo, mantém os últimos KEEP_WEEKLY (4)
#   mensal  — o do dia 1, mantém os últimos KEEP_MONTHLY (12)
# O semanal e o mensal são hardlinks do diário: não ocupam espaço extra enquanto o diário existir.
# Cron (utilizador bantunes): 30 3 * * * ~/pumpmytank/scripts/backup.sh >> ~/pumpmytank/backups/backup.log 2>&1
set -euo pipefail
cd "$(dirname "$0")/.."
KEEP_DAILY=${KEEP_DAILY:-7}
KEEP_WEEKLY=${KEEP_WEEKLY:-4}
KEEP_MONTHLY=${KEEP_MONTHLY:-12}
D=backups/db
mkdir -p "$D/diario" "$D/semanal" "$D/mensal" && chmod 700 backups "$D" "$D"/*

day=$(TZ=Europe/Lisbon date +%F)
f="$D/diario/pumpmytank-$day.dump"
docker compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc -Z6' > "$f.tmp"
[ -s "$f.tmp" ] || { echo "$(date -Is) ERRO: dump vazio"; rm -f "$f.tmp"; exit 1; }
mv "$f.tmp" "$f" && chmod 600 "$f"

[ "$(TZ=Europe/Lisbon date +%u)" = 7 ]  && ln -f "$f" "$D/semanal/pumpmytank-$day.dump"
[ "$(TZ=Europe/Lisbon date +%d)" = 01 ] && ln -f "$f" "$D/mensal/pumpmytank-$day.dump"

# (o ls falha com a pasta vazia: || true para não parar o script por causa do pipefail)
prune() { { ls -1t "$1"/pumpmytank-*.dump 2>/dev/null || true; } | tail -n +"$(($2 + 1))" | xargs -r rm --; }
prune "$D/diario" "$KEEP_DAILY"
prune "$D/semanal" "$KEEP_WEEKLY"
prune "$D/mensal" "$KEEP_MONTHLY"

echo "$(date -Is) backup ok: $f ($(du -h "$f" | cut -f1)) · diários $(ls "$D/diario" | wc -l), semanais $(ls "$D/semanal" | wc -l), mensais $(ls "$D/mensal" | wc -l)"
