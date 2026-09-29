-- PumpMyTank — esquema da base de dados
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS unaccent;

REVOKE ALL ON DATABASE pumpmytank FROM PUBLIC;
GRANT CONNECT ON DATABASE pumpmytank TO pmt_writer, pmt_reader;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO pmt_writer, pmt_reader;

-- unaccent() não é IMMUTABLE; este wrapper permite usá-lo em índices/pesquisa
CREATE FUNCTION f_unaccent(text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
    AS $$ SELECT public.unaccent('public.unaccent', $1) $$;

-- Limites administrativos oficiais (CAOP 2025, DGT) — Portugal Continental
CREATE TABLE freguesias (
    dicofre        text PRIMARY KEY,                           -- DDCCFF
    name           text NOT NULL,
    concelho       text NOT NULL,
    distrito       text NOT NULL,
    concelho_code  text GENERATED ALWAYS AS (left(dicofre, 4)) STORED,
    distrito_code  text GENERATED ALWAYS AS (left(dicofre, 2)) STORED,
    geom           geometry(MultiPolygon, 4326) NOT NULL
);
CREATE INDEX freguesias_geom_idx     ON freguesias USING gist (geom);
CREATE INDEX freguesias_concelho_idx ON freguesias (concelho_code);
CREATE INDEX freguesias_distrito_idx ON freguesias (distrito_code);

CREATE TABLE fuel_types (
    id          integer PRIMARY KEY,
    name        text NOT NULL,
    unit        text,
    road        boolean NOT NULL DEFAULT true,
    active      boolean NOT NULL DEFAULT true,
    updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE stations (
    id                  integer PRIMARY KEY,               -- Id DGEG
    name                text NOT NULL,
    brand               text,
    station_type        text,
    address             text,
    locality            text,
    postal_code         text,
    api_municipality    text,
    api_district        text,
    lat                 double precision NOT NULL,
    lon                 double precision NOT NULL,
    geog                geography(Point, 4326) NOT NULL,
    dicofre             text REFERENCES freguesias (dicofre),
    search_text         text NOT NULL DEFAULT '',
    details             jsonb,
    details_updated_at  timestamptz,
    first_seen          timestamptz NOT NULL DEFAULT now(),
    last_seen           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stations_geog_idx    ON stations USING gist (geog);
CREATE INDEX stations_dicofre_idx ON stations (dicofre);
CREATE INDEX stations_search_idx  ON stations USING gin (search_text gin_trgm_ops);
CREATE INDEX stations_brand_idx   ON stations (brand);

-- Preço atual por posto/combustível
CREATE TABLE current_prices (
    station_id    integer NOT NULL REFERENCES stations (id) ON DELETE CASCADE,
    fuel_type_id  integer NOT NULL REFERENCES fuel_types (id),
    price         numeric(6, 3) NOT NULL CHECK (price > 0 AND price < 100),
    price_date    timestamp NOT NULL,                      -- DataAtualizacao DGEG (hora de Lisboa)
    collected_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (station_id, fuel_type_id)
);
CREATE INDEX current_prices_fuel_price_idx ON current_prices (fuel_type_id, price);

-- Histórico: uma linha por cada atualização de preço reportada à DGEG
CREATE TABLE price_history (
    station_id    integer NOT NULL REFERENCES stations (id) ON DELETE CASCADE,
    fuel_type_id  integer NOT NULL REFERENCES fuel_types (id),
    price_date    timestamp NOT NULL,
    price         numeric(6, 3) NOT NULL CHECK (price > 0 AND price < 100),
    collected_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (station_id, fuel_type_id, price_date)
);
CREATE INDEX price_history_fuel_date_idx ON price_history (fuel_type_id, price_date);

-- Estatística nacional diária (para gráficos de tendência)
CREATE TABLE daily_stats (
    day           date NOT NULL,
    fuel_type_id  integer NOT NULL REFERENCES fuel_types (id),
    avg_price     numeric(6, 3) NOT NULL,
    min_price     numeric(6, 3) NOT NULL,
    max_price     numeric(6, 3) NOT NULL,
    stations      integer NOT NULL,
    PRIMARY KEY (day, fuel_type_id)
);

CREATE TABLE collector_runs (
    id           bigserial PRIMARY KEY,
    started_at   timestamptz NOT NULL DEFAULT now(),
    finished_at  timestamptz,
    ok           boolean,
    stations     integer,
    prices       integer,
    history_new  integer,
    error        text
);

-- Mercados (Brent, câmbio) e preço médio diário oficial da DGEG
CREATE TABLE IF NOT EXISTS market_daily (
    day     date NOT NULL,
    series  text NOT NULL,                 -- 'brent_usd' (USD/barril) | 'eurusd' (USD por 1 EUR)
    value   numeric(12, 4) NOT NULL CHECK (value > 0),
    source  text NOT NULL,
    PRIMARY KEY (series, day)
);

CREATE TABLE IF NOT EXISTS official_daily_avg (
    day           date NOT NULL,
    fuel_type_id  integer NOT NULL REFERENCES fuel_types (id),
    avg_price     numeric(6, 3) NOT NULL CHECK (avg_price > 0 AND avg_price < 100),
    PRIMARY KEY (fuel_type_id, day)
);

-- Privilégios
GRANT SELECT ON ALL TABLES IN SCHEMA public TO pmt_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON fuel_types, stations, current_prices,
      price_history, daily_stats, collector_runs TO pmt_writer;
GRANT SELECT ON freguesias TO pmt_writer;
GRANT USAGE ON SEQUENCE collector_runs_id_seq TO pmt_writer;
GRANT EXECUTE ON FUNCTION f_unaccent(text) TO pmt_writer, pmt_reader;

GRANT SELECT ON market_daily, official_daily_avg TO pmt_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON market_daily, official_daily_avg TO pmt_writer;
