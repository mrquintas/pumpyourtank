#!/bin/bash
# Importa as freguesias da CAOP 2025 (Continente) para a tabela `freguesias`.
# Uso: ./scripts/load_caop.sh
set -euo pipefail
cd "$(dirname "$0")/.."

GPKG=/data/Continente_CAOP2025.gpkg

docker compose run --rm caop-loader ogr2ogr -f PostgreSQL PG: "$GPKG" \
  -sql "SELECT dtmnfr, freguesia, municipio, distrito_ilha, geom FROM cont_freguesias" \
  -nln caop_stage -t_srs EPSG:4326 -nlt MULTIPOLYGON -lco GEOMETRY_NAME=geom \
  -lco SPATIAL_INDEX=NONE -overwrite

docker compose exec -T db sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'EOSQL'
BEGIN;
UPDATE stations SET dicofre = NULL;
DELETE FROM freguesias;
INSERT INTO freguesias (dicofre, name, concelho, distrito, geom)
SELECT dtmnfr, freguesia, municipio, distrito_ilha, ST_Multi(ST_CollectionExtract(ST_MakeValid(geom), 3))
FROM caop_stage;
DROP TABLE caop_stage;
COMMIT;
ANALYZE freguesias;
SELECT count(*) AS freguesias, count(DISTINCT concelho_code) AS concelhos,
       count(DISTINCT distrito_code) AS distritos FROM freguesias;
EOSQL

docker compose exec -T db sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < db/shapes.sql
