-- Registo diário permanente: preço em vigor no fim de cada dia, por posto e combustível.
-- Preenchido pelo coletor a partir do price_history assim que o dia termina (recupera dias em falta).
-- Os preços atuais continuam em current_prices, atualizados a cada recolha.
CREATE TABLE IF NOT EXISTS price_daily (
    day           date NOT NULL,
    station_id    integer NOT NULL,           -- sem FK: o registo fica mesmo que o posto desapareça
    fuel_type_id  integer NOT NULL REFERENCES fuel_types (id),
    price         numeric(6, 3) NOT NULL CHECK (price > 0 AND price < 100),
    price_date    timestamp NOT NULL,         -- quando o posto fixou este preço
    PRIMARY KEY (day, station_id, fuel_type_id)
);
CREATE INDEX IF NOT EXISTS price_daily_station_idx ON price_daily (station_id, fuel_type_id, day);
CREATE INDEX IF NOT EXISTS price_daily_fuel_day_idx ON price_daily (fuel_type_id, day);

GRANT SELECT ON price_daily TO pmt_reader;
GRANT SELECT, INSERT ON price_daily TO pmt_writer;
