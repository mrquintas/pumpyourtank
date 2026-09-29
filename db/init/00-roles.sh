#!/bin/bash
# Cria os utilizadores aplicacionais com privilégios mínimos.
#   pmt_writer — usado apenas pelo coletor (escreve preços)
#   pmt_reader — usado apenas pela API (só leitura)
set -euo pipefail

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
     -v writer_pw="$PMT_WRITER_PASSWORD" -v reader_pw="$PMT_READER_PASSWORD" <<'EOSQL'
CREATE ROLE pmt_writer LOGIN PASSWORD :'writer_pw' CONNECTION LIMIT 5;
CREATE ROLE pmt_reader LOGIN PASSWORD :'reader_pw' CONNECTION LIMIT 30;

ALTER ROLE pmt_reader SET default_transaction_read_only = on;
ALTER ROLE pmt_reader SET statement_timeout = '5s';
ALTER ROLE pmt_reader SET idle_in_transaction_session_timeout = '10s';
ALTER ROLE pmt_writer SET statement_timeout = '120s';
EOSQL
