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

GRANT SELECT ON market_daily, official_daily_avg TO pmt_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON market_daily, official_daily_avg TO pmt_writer;
