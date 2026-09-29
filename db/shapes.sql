-- Contornos simplificados para o mapa (gerados a partir de `freguesias`)
CREATE TABLE IF NOT EXISTS map_shapes (
    kind  text NOT NULL,            -- 'outline' | 'distrito'
    code  text NOT NULL,
    name  text NOT NULL,
    geom  geometry(MultiPolygon, 4326) NOT NULL,
    PRIMARY KEY (kind, code)
);
GRANT SELECT ON map_shapes TO pmt_reader;

BEGIN;
DELETE FROM map_shapes;
INSERT INTO map_shapes (kind, code, name, geom)
SELECT 'distrito', distrito_code, min(distrito),
       ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SimplifyPreserveTopology(ST_Union(geom), 0.002)), 3))
FROM freguesias GROUP BY distrito_code;
-- Contorno: fecho morfológico de 3 km (em PT-TM06) para incluir estuários (Tejo, Sado, Ria de Aveiro...)
INSERT INTO map_shapes (kind, code, name, geom)
SELECT 'outline', 'PT', 'Portugal Continental',
       ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SimplifyPreserveTopology(
         ST_Transform(ST_Buffer(ST_Buffer(ST_Transform(ST_Union(geom), 3763), 3000, 'quad_segs=4'), -3000, 'quad_segs=4'), 4326),
         0.003)), 3))
FROM freguesias;
COMMIT;
SELECT kind, count(*), sum(ST_NPoints(geom)) AS pontos FROM map_shapes GROUP BY kind;
