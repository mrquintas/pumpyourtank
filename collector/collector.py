"""PumpYourTank — coletor de preços da DGEG.

Periodicamente descarrega todos os postos/preços da API pública da DGEG
(precoscombustiveis.dgeg.gov.pt) e grava:
  * stations        — dados do posto (+ freguesia via CAOP/PostGIS)
  * current_prices  — preço atual por posto/combustível
  * price_history   — uma linha por cada atualização de preço (histórico)
  * daily_stats     — média/mín/máx nacional do dia
Também atualiza, aos poucos, o detalhe de cada posto (horário, serviços...).
"""
import logging
import os
import signal
import sys
import time
import unicodedata
from datetime import datetime, timedelta
from decimal import Decimal, InvalidOperation

import httpx
import psycopg
from psycopg.types.json import Jsonb

API = "https://precoscombustiveis.dgeg.gov.pt/api/PrecoComb"
INTERVAL_MIN = max(15, int(os.environ.get("COLLECT_INTERVAL_MIN", "60")))
DETAILS_PER_RUN = int(os.environ.get("DETAILS_PER_RUN", "400"))
DETAILS_MAX_AGE_DAYS = int(os.environ.get("DETAILS_MAX_AGE_DAYS", "7"))
DETAILS_DELAY_S = 0.4
DSN = (
    f"host={os.environ.get('DB_HOST', 'db')} dbname={os.environ['DB_NAME']} "
    f"user={os.environ['DB_USER']} password={os.environ['DB_PASSWORD']} "
    "application_name=pmt-collector connect_timeout=10"
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
    stream=sys.stdout,
)
log = logging.getLogger("collector")
logging.getLogger("httpx").setLevel(logging.WARNING)

_stop = False


def _handle_stop(*_):
    global _stop
    _stop = True
    log.info("sinal de paragem recebido")


signal.signal(signal.SIGTERM, _handle_stop)
signal.signal(signal.SIGINT, _handle_stop)


# ---------------------------------------------------------------- helpers
def norm(text: str) -> str:
    text = unicodedata.normalize("NFKD", text or "")
    return "".join(c for c in text if not unicodedata.combining(c)).lower()


def parse_price(raw) -> Decimal | None:
    """'1,939 €' / '1,939 €/litro' -> Decimal('1.939')."""
    if raw is None:
        return None
    s = str(raw).split("€")[0].strip().replace(".", "").replace(",", ".")
    try:
        p = Decimal(s)
    except InvalidOperation:
        return None
    return p if Decimal("0") < p < Decimal("100") else None


def parse_date(raw) -> datetime | None:
    for fmt in ("%Y-%m-%d %H:%M", "%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S"):
        try:
            return datetime.strptime(str(raw).strip(), fmt)
        except (TypeError, ValueError):
            continue
    return None


def clean(v, maxlen=300):
    if v is None:
        return None
    v = str(v).strip()
    return v[:maxlen] or None


def get_json(client: httpx.Client, path: str, params=None, tries=4):
    delay = 2
    for attempt in range(1, tries + 1):
        try:
            r = client.get(f"{API}/{path}", params=params)
            r.raise_for_status()
            data = r.json()
            if not data.get("status"):
                raise ValueError(f"status=false: {data.get('mensagem')}")
            return data["resultado"]
        except (httpx.HTTPError, ValueError) as e:
            if attempt == tries:
                raise
            log.warning("falha em %s (%s/%s): %s", path, attempt, tries, e)
            time.sleep(delay)
            delay *= 2


# ---------------------------------------------------------------- recolha
def collect(conn: psycopg.Connection, client: httpx.Client) -> dict:
    stats = {"stations": 0, "prices": 0, "history_new": 0}

    fuels = get_json(client, "GetTiposCombustiveis")
    with conn.cursor() as cur:
        cur.executemany(
            """INSERT INTO fuel_types (id, name, unit, road, active, updated_at)
               VALUES (%s, %s, %s, %s, %s, now())
               ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, unit = EXCLUDED.unit,
                 road = EXCLUDED.road, active = EXCLUDED.active, updated_at = now()""",
            [
                (int(f["Id"]), clean(f["Descritivo"], 100), clean(f.get("UnidadeMedida"), 20),
                 bool(f.get("fl_rodoviario")), bool(f.get("fl_ativo")))
                for f in fuels
            ],
        )
    conn.commit()

    stations: dict[int, dict] = {}
    prices_by_fuel: dict[int, list[tuple]] = {}
    for f in fuels:
        if not f.get("fl_ativo"):
            continue
        fid = int(f["Id"])
        rows = get_json(client, "PesquisarPostos",
                        {"idsTiposComb": fid, "qtdPorPagina": 20000, "pagina": 1})
        plist = []
        for r in rows:
            try:
                sid = int(r["Id"])
                lat, lon = float(r["Latitude"]), float(r["Longitude"])
            except (KeyError, TypeError, ValueError):
                continue
            if not (36.0 < lat < 43.0 and -10.0 < lon < -6.0):
                continue  # coordenadas inválidas
            price, pdate = parse_price(r.get("Preco")), parse_date(r.get("DataAtualizacao"))
            if price is None or pdate is None:
                continue
            stations[sid] = r
            plist.append((sid, fid, price, pdate))
        prices_by_fuel[fid] = plist
        log.info("combustível %s (%s): %d preços", fid, f["Descritivo"], len(plist))

    with conn.cursor() as cur:
        station_rows = []
        for sid, r in stations.items():
            name, brand = clean(r.get("Nome"), 200), clean(r.get("Marca"), 100)
            locality, address = clean(r.get("Localidade"), 200), clean(r.get("Morada"), 300)
            municipality = clean(r.get("Municipio"), 100)
            search = norm(" ".join(filter(None, [name, brand, locality, address, municipality])))
            station_rows.append((
                sid, name or f"Posto {sid}", brand, clean(r.get("TipoPosto"), 100), address,
                locality, clean(r.get("CodPostal"), 20), municipality,
                clean(r.get("Distrito"), 100), float(r["Latitude"]), float(r["Longitude"]), search,
            ))
        cur.executemany(
            """INSERT INTO stations (id, name, brand, station_type, address, locality, postal_code,
                   api_municipality, api_district, lat, lon, geog, search_text)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s,
                       ST_SetSRID(ST_MakePoint(%s, %s), 4326)::geography, %s)
               ON CONFLICT (id) DO UPDATE SET
                 name = EXCLUDED.name, brand = EXCLUDED.brand, station_type = EXCLUDED.station_type,
                 address = EXCLUDED.address, locality = EXCLUDED.locality,
                 postal_code = EXCLUDED.postal_code, api_municipality = EXCLUDED.api_municipality,
                 api_district = EXCLUDED.api_district, search_text = EXCLUDED.search_text,
                 dicofre = CASE WHEN stations.lat IS DISTINCT FROM EXCLUDED.lat
                                  OR stations.lon IS DISTINCT FROM EXCLUDED.lon
                                THEN NULL ELSE stations.dicofre END,
                 lat = EXCLUDED.lat, lon = EXCLUDED.lon, geog = EXCLUDED.geog,
                 last_seen = now()""",
            [row[:11] + (row[10], row[9]) + row[11:] for row in station_rows],
        )
        stats["stations"] = len(station_rows)

        # Freguesia: ponto dentro do polígono; senão, a mais próxima até 2 km (postos costeiros)
        cur.execute(
            """UPDATE stations s SET dicofre = f.dicofre
               FROM freguesias f
               WHERE s.dicofre IS NULL AND ST_Intersects(f.geom, s.geog::geometry)""")
        cur.execute(
            """UPDATE stations s SET dicofre = (
                   SELECT f.dicofre FROM freguesias f
                   WHERE ST_DWithin(f.geom, s.geog::geometry, 0.02)  -- ~2 km, usa o índice
                   ORDER BY f.geom <-> s.geog::geometry LIMIT 1)
               WHERE s.dicofre IS NULL""")

        for fid, plist in prices_by_fuel.items():
            if not plist:
                continue
            cols = [list(c) for c in zip(*plist)]  # station_id[], fuel_type_id[], price[], price_date[]
            cur.execute(
                """INSERT INTO current_prices (station_id, fuel_type_id, price, price_date)
                   SELECT * FROM unnest(%s::int[], %s::int[], %s::numeric[], %s::timestamp[])
                   ON CONFLICT (station_id, fuel_type_id) DO UPDATE SET
                     price = EXCLUDED.price, price_date = EXCLUDED.price_date,
                     collected_at = now()""",
                cols,
            )
            cur.execute(
                """INSERT INTO price_history (station_id, fuel_type_id, price, price_date)
                   SELECT * FROM unnest(%s::int[], %s::int[], %s::numeric[], %s::timestamp[])
                   ON CONFLICT DO NOTHING""",
                cols,
            )
            stats["history_new"] += cur.rowcount
            stats["prices"] += len(plist)

            # Remove preços de postos que deixaram de vender este combustível,
            # mas só se a resposta parecer completa (proteção contra respostas parciais).
            cur.execute("SELECT count(*) FROM current_prices WHERE fuel_type_id = %s", (fid,))
            existing = cur.fetchone()[0]
            if len(plist) >= 0.8 * existing:
                cur.execute(
                    """DELETE FROM current_prices
                       WHERE fuel_type_id = %s AND NOT (station_id = ANY(%s))""",
                    (fid, [p[0] for p in plist]),
                )

        cur.execute(
            """INSERT INTO daily_stats (day, fuel_type_id, avg_price, min_price, max_price, stations)
               SELECT (now() AT TIME ZONE 'Europe/Lisbon')::date, fuel_type_id,
                      round(avg(price), 3), min(price), max(price), count(*)
               FROM current_prices GROUP BY fuel_type_id
               ON CONFLICT (day, fuel_type_id) DO UPDATE SET
                 avg_price = EXCLUDED.avg_price, min_price = EXCLUDED.min_price,
                 max_price = EXCLUDED.max_price, stations = EXCLUDED.stations""")
    conn.commit()
    return stats


def collect_details(conn: psycopg.Connection, client: httpx.Client) -> int:
    """Atualiza horário/serviços/meios de pagamento de alguns postos por execução."""
    with conn.cursor() as cur:
        cur.execute(
            """SELECT id FROM stations
               WHERE details_updated_at IS NULL
                  OR details_updated_at < now() - make_interval(days => %s)
               ORDER BY details_updated_at NULLS FIRST LIMIT %s""",
            (DETAILS_MAX_AGE_DAYS, DETAILS_PER_RUN),
        )
        ids = [r[0] for r in cur.fetchall()]
    done = 0
    for sid in ids:
        if _stop:
            break
        if os.path.exists(TRIGGER_FILE):   # recolha pedida no site: os preços primeiro, o resto fica para a próxima
            log.info("detalhes interrompidos: recolha pedida no site")
            break
        try:
            d = get_json(client, "GetDadosPosto", {"id": sid}, tries=2)
        except Exception as e:  # noqa: BLE001
            log.warning("detalhe posto %s falhou: %s", sid, e)
            time.sleep(DETAILS_DELAY_S * 5)
            continue
        details = {
            "utilizacao": clean(d.get("Utilizacao"), 50),
            "sentido": clean((d.get("Morada") or {}).get("Sentido"), 200),
            "horario": {k: clean(v, 100) for k, v in (d.get("HorarioPosto") or {}).items()},
            "servicos": [clean(s.get("Descritivo"), 100) for s in d.get("Servicos") or []],
            "pagamentos": [clean(s.get("Descritivo"), 100) for s in d.get("MeiosPagamento") or []],
            "observacoes": clean(d.get("Observacoes"), 500),
        }
        with conn.cursor() as cur:
            cur.execute(
                "UPDATE stations SET details = %s, details_updated_at = now() WHERE id = %s",
                (Jsonb(details), sid),
            )
        conn.commit()
        done += 1
        time.sleep(DETAILS_DELAY_S)
    return done


# ---------------------------------------------------------------- mercados
YAHOO_BRENT = "https://query1.finance.yahoo.com/v8/finance/chart/BZ=F"
FRED_BRENT = "https://fred.stlouisfed.org/graph/fredgraph.csv"
ECB_EURUSD = "https://data-api.ecb.europa.eu/service/data/EXR/D.USD.EUR.SP00.A"
HISTORY_START = "2015-01-01"


def _last_day(cur, sql, params=()):
    cur.execute(sql, params)
    d = cur.fetchone()[0]
    return d


def _upsert_market(cur, series, source, points):
    points = [(d, v) for d, v in points if v and 0 < v < 100000]
    if not points:
        return 0
    days, vals = zip(*points)
    cur.execute(
        """INSERT INTO market_daily (day, series, value, source)
           SELECT d, %s, v, %s FROM unnest(%s::date[], %s::numeric[]) AS t(d, v)
           ON CONFLICT (series, day) DO UPDATE SET value = EXCLUDED.value, source = EXCLUDED.source""",
        (series, source, list(days), list(vals)))
    return len(points)


def collect_brent(cur, client) -> int:
    last = _last_day(cur, "SELECT max(day) FROM market_daily WHERE series = 'brent_usd'")
    start = datetime(2015, 1, 1) if last is None else datetime.combine(last - timedelta(days=10), datetime.min.time())
    try:
        r = client.get(YAHOO_BRENT, params={"period1": int(start.timestamp()), "period2": int(time.time()),
                                            "interval": "1d"},
                       headers={"User-Agent": "Mozilla/5.0 (PumpYourTank)"})
        r.raise_for_status()
        res = r.json()["chart"]["result"][0]
        ts, closes = res["timestamp"], res["indicators"]["quote"][0]["close"]
        pts = [(datetime.utcfromtimestamp(t).date(), c) for t, c in zip(ts, closes) if c is not None]
        return _upsert_market(cur, "brent_usd", "Yahoo Finance BZ=F", pts)
    except Exception as e:  # noqa: BLE001 — recorre ao FRED (Brent spot, com atraso)
        log.warning("Brent Yahoo falhou (%s); a usar FRED", e)
        start = HISTORY_START if last is None else str(last)
        r = client.get(FRED_BRENT, params={"id": "DCOILBRENTEU", "cosd": start}, headers={"Accept": "text/csv"})
        r.raise_for_status()
        pts = []
        for line in r.text.splitlines()[1:]:
            d, _, v = line.partition(",")
            try:
                pts.append((datetime.strptime(d, "%Y-%m-%d").date(), float(v)))
            except ValueError:
                continue
        return _upsert_market(cur, "brent_usd", "FRED DCOILBRENTEU", pts)


def collect_eurusd(cur, client) -> int:
    last = _last_day(cur, "SELECT max(day) FROM market_daily WHERE series = 'eurusd'")
    start = HISTORY_START if last is None else str(last - timedelta(days=7))
    r = client.get(ECB_EURUSD, params={"format": "csvdata", "startPeriod": start}, headers={"Accept": "text/csv"})
    r.raise_for_status()
    lines = r.text.splitlines()
    if not lines or "TIME_PERIOD" not in lines[0]:
        return 0  # sem observações novas (o BCE publica por volta das 16h CET)
    head = lines[0].split(",")
    i_d, i_v = head.index("TIME_PERIOD"), head.index("OBS_VALUE")
    pts = []
    for line in lines[1:]:
        c = line.split(",")
        try:
            pts.append((datetime.strptime(c[i_d], "%Y-%m-%d").date(), float(c[i_v])))
        except (ValueError, IndexError):
            continue
    return _upsert_market(cur, "eurusd", "BCE", pts)


def collect_official_avg(cur, client) -> int:
    """Preço médio diário oficial (DGEG) por combustível — histórico desde 2015."""
    cur.execute("SELECT id, name FROM fuel_types WHERE active")
    fuels = cur.fetchall()
    total = 0
    today = datetime.now().date()
    for fid, name in fuels:
        last = _last_day(cur, "SELECT max(day) FROM official_daily_avg WHERE fuel_type_id = %s", (fid,))
        start = HISTORY_START if last is None else str(last - timedelta(days=7))
        rows = get_json(client, "PMDGrafico", {"idsTiposComb": fid, "dataIni": start,
                                               "dataFim": str(today), "groupBy": "d"})
        pts = []
        for r in rows:
            try:
                d = datetime.strptime(r["Label"], "%Y-%m-%d").date()
                p = Decimal(str(r["PrecoMedio"]).replace(",", "."))
            except (KeyError, ValueError, InvalidOperation):
                continue
            if Decimal("0") < p < Decimal("100"):
                pts.append((d, p))
        if pts:
            days, vals = zip(*pts)
            cur.execute(
                """INSERT INTO official_daily_avg (day, fuel_type_id, avg_price)
                   SELECT d, %s, v FROM unnest(%s::date[], %s::numeric[]) AS t(d, v)
                   ON CONFLICT (fuel_type_id, day) DO UPDATE SET avg_price = EXCLUDED.avg_price""",
                (fid, list(days), list(vals)))
            total += len(pts)
    return total


def collect_markets(conn, client):
    for name, fn in (("brent", collect_brent), ("eurusd", collect_eurusd),
                     ("média oficial DGEG", collect_official_avg)):
        try:
            with conn.cursor() as cur:
                n = fn(cur, client)
            conn.commit()
            log.info("%s: %d pontos", name, n)
        except Exception as e:  # noqa: BLE001 — não impede a recolha de preços
            conn.rollback()
            log.warning("%s falhou: %s", name, e)


SNAPSHOT_HOUR = int(os.environ.get("SNAPSHOT_HOUR", "1"))   # hora (Lisboa) do registo diário
SNAPSHOT_MAX_AGE_DAYS = 90   # postos sem atualização há mais tempo não entram no registo diário


def snapshot_daily(conn) -> int:
    """Registo diário permanente (price_daily): o preço em vigor às SNAPSHOT_HOUR:00 de cada dia.

    Calculado a partir do price_history, por isso é exato e recupera os dias em falta
    (ex.: coletor parado ou sem internet). Os preços atuais continuam em current_prices.
    O primeiro dia registado é o primeiro cuja hora do registo já apanha a recolha a correr.
    """
    total = 0
    with conn.cursor() as cur:
        cur.execute(
            """SELECT d::date FROM generate_series(
                   coalesce((SELECT max(day) + 1 FROM price_daily),
                            (SELECT (min(collected_at) - make_interval(hours => %(h)s))::date + 1 FROM price_history)),
                   (now() - make_interval(hours => %(h)s))::date, interval '1 day') d""", {"h": SNAPSHOT_HOUR})
        days = [r[0] for r in cur.fetchall()]
        for day in days:
            cur.execute(
                """INSERT INTO price_daily (day, station_id, fuel_type_id, price, price_date)
                   SELECT DISTINCT ON (station_id, fuel_type_id)
                          %(d)s, station_id, fuel_type_id, price, price_date
                   FROM price_history
                   WHERE price_date < %(d)s::date + make_interval(hours => %(h)s)
                     AND price_date >= %(d)s::date - %(age)s
                   ORDER BY station_id, fuel_type_id, price_date DESC
                   ON CONFLICT DO NOTHING""", {"d": day, "h": SNAPSHOT_HOUR, "age": SNAPSHOT_MAX_AGE_DAYS})
            total += cur.rowcount
            log.info("registo diário %s (às %02d:00): %d preços", day, SNAPSHOT_HOUR, cur.rowcount)
    conn.commit()
    return total


def seconds_to_snapshot() -> float:
    """Segundos até à próxima SNAPSHOT_HOUR:00 (+30 s de margem), na hora local do contentor (TZ)."""
    now = datetime.now()
    at = now.replace(hour=SNAPSHOT_HOUR, minute=0, second=30, microsecond=0)
    if at <= now:
        at += timedelta(days=1)
    return (at - now).total_seconds()


def run_once():
    headers = {"User-Agent": "PumpYourTank/1.0 (consulta de precos; recolha horaria)",
               "Accept": "application/json"}
    with psycopg.connect(DSN) as conn, httpx.Client(timeout=60, headers=headers) as client:
        with conn.cursor() as cur:
            cur.execute("INSERT INTO collector_runs DEFAULT VALUES RETURNING id")
            run_id = cur.fetchone()[0]
        conn.commit()
        try:
            stats = collect(conn, client)
            with conn.cursor() as cur:
                cur.execute(
                    """UPDATE collector_runs SET finished_at = now(), ok = true,
                       stations = %s, prices = %s, history_new = %s WHERE id = %s""",
                    (stats["stations"], stats["prices"], stats["history_new"], run_id))
            conn.commit()
            log.info("recolha OK: %s", stats)
        except Exception as e:
            conn.rollback()
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE collector_runs SET finished_at = now(), ok = false, error = %s WHERE id = %s",
                    (str(e)[:1000], run_id))
            conn.commit()
            raise
        collect_markets(conn, client)
        try:   # registo diário dos dias já terminados (não impede o resto da recolha)
            snapshot_daily(conn)
        except Exception as e:  # noqa: BLE001
            conn.rollback()
            log.warning("registo diário falhou: %s", e)
        n = collect_details(conn, client)
        log.info("detalhes atualizados: %d postos", n)


TRIGGER_FILE = os.path.join(os.environ.get("TRIGGER_DIR", "/run/pmt-trigger"), "refresh")


def take_trigger() -> bool:
    """Recolha pedida no site (botão ⟳): a API deixa este ficheiro no volume partilhado."""
    try:
        os.remove(TRIGGER_FILE)
        return True
    except FileNotFoundError:
        return False
    except OSError as e:
        log.warning("ficheiro-sinal: %s", e)
        return False


def main():
    once = "--once" in sys.argv
    while not _stop:
        take_trigger()   # esta recolha já responde a um pedido pendente
        start = time.time()
        try:
            run_once()
        except Exception:
            log.exception("recolha falhou")
        if once:
            break
        # recolha de X em X minutos, mais uma sempre às SNAPSHOT_HOUR:00 (para o registo diário)
        wait = min(INTERVAL_MIN * 60 - (time.time() - start), seconds_to_snapshot())
        log.info("próxima recolha em %.0f s", max(wait, 60))
        end = time.time() + max(wait, 60)
        # relógio de parede: o monotonic pára enquanto a VM está suspensa (Hyper-V)
        while not _stop and time.time() < end:
            if os.path.exists(TRIGGER_FILE):
                log.info("recolha pedida no site")
                break
            time.sleep(3)


if __name__ == "__main__":
    main()
