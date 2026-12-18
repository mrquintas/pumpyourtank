"""PumpYourTank — API de consulta (só leitura).

Todos os dados vêm da base de dados PostgreSQL/PostGIS alimentada pelo coletor.
A ligação usa o utilizador `pmt_reader`, que apenas tem permissões de SELECT
e transações read-only com statement_timeout.
"""
import asyncio
import logging
import os
import re
import time
import unicodedata
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from typing import Annotated, Literal

from fastapi import FastAPI, HTTPException, Path, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

log = logging.getLogger("uvicorn.error")

DSN = (
    f"host={os.environ.get('DB_HOST', 'db')} dbname={os.environ['DB_NAME']} "
    f"user={os.environ['DB_USER']} password={os.environ['DB_PASSWORD']} "
    "application_name=pmt-api connect_timeout=5"
)
RATE_CAPACITY = int(os.environ.get("RATE_BURST", "60"))      # pedidos em rajada
RATE_REFILL = float(os.environ.get("RATE_PER_SEC", "2"))     # pedidos/s sustentados

pool = AsyncConnectionPool(DSN, min_size=1, max_size=10, open=False,
                           kwargs={"row_factory": dict_row, "autocommit": True})


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await pool.open(wait=True, timeout=30)
    yield
    await pool.close()


app = FastAPI(
    title="PumpYourTank API",
    lifespan=lifespan,
    docs_url=None, redoc_url=None, openapi_url=None,  # sem documentação pública em produção
)


# ------------------------------------------------------------ rate limiting
_buckets: dict[str, tuple[float, float]] = {}
_last_sweep = time.monotonic()


def client_ip(request: Request) -> str:
    # O Caddy é o único cliente da API e substitui X-Forwarded-For pelo IP real.
    fwd = request.headers.get("x-forwarded-for")
    if fwd:
        return fwd.split(",")[0].strip()
    return request.client.host if request.client else "?"


# ------------------------------------------------------------ contagem de visitantes (só em memória)
# Guarda apenas um hash do equipamento (id do browser ou IP), por dia; o healthcheck do Docker (loopback) não conta.
_LOCAL_IPS = {"127.0.0.1", "::1", "?"}
_visit_day = None
_visit_ips: set[int] = set()
_requests_today = 0
# "Online" = equipamentos com algum pedido à API nos últimos ONLINE_WINDOW segundos
# (calculado só quando alguém abre o painel de estado; nada corre em segundo plano).
# Cada browser envia um id aleatório (X-Client-Id, guardado só no browser), para que vários
# equipamentos atrás do mesmo IP público contem em separado; sem id conta o IP.
ONLINE_WINDOW = 120
_CLIENT_ID_RE = re.compile(r"^[A-Za-z0-9-]{8,40}$")
_MOBILE_RE = re.compile(r"Mobi|Android|iPhone|iPad|iPod", re.I)
_seen: dict[int, tuple[float, bool]] = {}   # hash(equipamento) -> (último pedido, é móvel)


def _device_key(request: Request, ip: str) -> int:
    cid = request.headers.get("x-client-id", "")
    return hash(("c", cid)) if _CLIENT_ID_RE.match(cid) else hash(("ip", ip))


def _count_visit(request: Request, ip: str, now: float) -> None:
    global _visit_day, _visit_ips, _requests_today
    if ip in _LOCAL_IPS:
        return
    today = datetime.now().date()
    if today != _visit_day:
        _visit_day, _visit_ips, _requests_today = today, set(), 0
    key = _device_key(request, ip)
    _visit_ips.add(key)
    _requests_today += 1
    _seen[key] = (now, bool(_MOBILE_RE.search(request.headers.get("user-agent", ""))))


@app.middleware("http")
async def rate_limit_and_headers(request: Request, call_next):
    global _last_sweep
    now = time.monotonic()
    ip = client_ip(request)
    tokens, last = _buckets.get(ip, (RATE_CAPACITY, now))
    tokens = min(RATE_CAPACITY, tokens + (now - last) * RATE_REFILL)
    if tokens < 1:
        _buckets[ip] = (tokens, now)
        return JSONResponse({"detail": "Demasiados pedidos. Tente novamente dentro de instantes."},
                            status_code=429, headers={"Retry-After": "10"})
    _buckets[ip] = (tokens - 1, now)
    _count_visit(request, ip, now)
    if now - _last_sweep > 300:  # limpa IPs inativos
        _last_sweep = now
        for k in [k for k, (_, t) in _buckets.items() if now - t > 600]:
            _buckets.pop(k, None)
        for k in [k for k, (t, _) in _seen.items() if now - t > ONLINE_WINDOW]:
            _seen.pop(k, None)

    response = await call_next(request)
    response.headers.setdefault("Cache-Control", "no-store")
    return response


@app.exception_handler(RequestValidationError)
async def validation_handler(_request: Request, exc: RequestValidationError):
    errors = [{"campo": ".".join(str(p) for p in e.get("loc", [])[1:]), "erro": e.get("msg")}
              for e in exc.errors()]
    return JSONResponse({"detail": "Parâmetros inválidos", "erros": errors}, status_code=422)


@app.exception_handler(Exception)
async def generic_handler(_request: Request, exc: Exception):
    log.exception("erro não tratado: %s", exc)
    return JSONResponse({"detail": "Erro interno"}, status_code=500)


def cached(data, seconds: int) -> JSONResponse:
    from fastapi.encoders import jsonable_encoder
    return JSONResponse(jsonable_encoder(data),
                        headers={"Cache-Control": f"public, max-age={seconds}"})


async def fetch(sql: str, params=None) -> list[dict]:
    async with pool.connection() as conn:
        cur = await conn.execute(sql, params)
        return await cur.fetchall()


async def fetch_one(sql: str, params=None) -> dict | None:
    rows = await fetch(sql, params)
    return rows[0] if rows else None


def norm(text: str) -> str:
    text = unicodedata.normalize("NFKD", text)
    return "".join(c for c in text if not unicodedata.combining(c)).lower().strip()


# Portugal Continental (com margem)
Lat = Annotated[float, Query(ge=36.5, le=42.5)]
Lon = Annotated[float, Query(ge=-10.0, le=-6.0)]
FuelId = Annotated[int, Query(ge=1, le=99999)]
DISTRITO_RE, CONCELHO_RE, FREGUESIA_RE = r"^\d{2}$", r"^\d{4}$", r"^\d{6}$"


# ------------------------------------------------------------ estado do servidor (painel de controlo)
# O /proc do contentor mostra os valores do anfitrião (a VM): CPU, memória e tempo ligado.
_cpu_prev: tuple[int, int, float] | None = None


def _cpu_times() -> tuple[int, int]:
    with open("/proc/stat") as f:
        vals = [int(v) for v in f.readline().split()[1:]]
    return sum(vals), vals[3] + (vals[4] if len(vals) > 4 else 0)   # total, idle + iowait


@app.get("/api/status")
async def server_status():
    global _cpu_prev
    now = time.monotonic()
    t1 = _cpu_times()
    if _cpu_prev is None or now - _cpu_prev[2] > 120:   # sem amostra recente: medir 0,3 s
        t0 = t1
        await asyncio.sleep(0.3)
        t1 = _cpu_times()
    else:
        t0 = _cpu_prev[:2]
    _cpu_prev = (*t1, time.monotonic())
    dt = t1[0] - t0[0]
    cpu = round(100 * (1 - (t1[1] - t0[1]) / dt), 1) if dt > 0 else None
    mem = {}
    with open("/proc/meminfo") as f:
        for line in f:
            k, v = line.split(":", 1)
            mem[k] = int(v.split()[0])
    with open("/proc/uptime") as f:
        uptime = float(f.read().split()[0])
    active = [mobile for t, mobile in _seen.values() if now - t < ONLINE_WINDOW]
    mobile = sum(active)
    return {
        "cpu_pct": cpu,
        "ram_pct": round(100 * (1 - mem["MemAvailable"] / mem["MemTotal"]), 1),
        "ram_total_mb": mem["MemTotal"] // 1024,
        "uptime_s": int(uptime),
        "online": len(active),
        "online_desktop": len(active) - mobile,
        "online_mobile": mobile,
        "visitors_today": len(_visit_ips),
        "requests_today": _requests_today,
    }


# ------------------------------------------------------------ endpoints
@app.get("/api/health")
async def health():
    row = await fetch_one("SELECT 1 AS ok")
    return {"ok": bool(row)}


@app.get("/api/meta")
async def meta():
    fuels = await fetch(
        """SELECT ft.id, ft.name, ft.unit, ft.road, count(cp.*) AS stations
           FROM fuel_types ft JOIN current_prices cp ON cp.fuel_type_id = ft.id
           GROUP BY ft.id ORDER BY count(cp.*) DESC, ft.name""")
    brands = await fetch(
        """SELECT brand AS name, count(*) AS stations FROM stations
           WHERE brand IS NOT NULL AND EXISTS (SELECT 1 FROM current_prices WHERE station_id = stations.id)
           GROUP BY brand ORDER BY brand""")
    types = await fetch(
        """SELECT station_type AS name, count(*) AS stations FROM stations
           WHERE station_type IS NOT NULL GROUP BY station_type ORDER BY station_type""")
    last = await fetch_one(
        """SELECT finished_at FROM collector_runs WHERE ok ORDER BY id DESC LIMIT 1""")
    fx = await fetch_one(
        """SELECT day, value AS eurusd FROM market_daily WHERE series = 'eurusd' ORDER BY day DESC LIMIT 1""")
    return cached({"fuels": fuels, "brands": brands, "station_types": types,
                   "last_update": last and last["finished_at"], "fx": fx}, 300)


@app.get("/api/geo/distritos")
async def distritos():
    rows = await fetch(
        """SELECT DISTINCT distrito_code AS code, distrito AS name
           FROM freguesias ORDER BY name""")
    return cached(rows, 86400)


@app.get("/api/geo/concelhos")
async def concelhos(distrito: Annotated[str, Query(pattern=DISTRITO_RE)]):
    rows = await fetch(
        """SELECT DISTINCT concelho_code AS code, concelho AS name
           FROM freguesias WHERE distrito_code = %s ORDER BY name""", (distrito,))
    return cached(rows, 86400)


@app.get("/api/geo/freguesias")
async def freguesias(concelho: Annotated[str, Query(pattern=CONCELHO_RE)]):
    rows = await fetch(
        """SELECT dicofre AS code, name FROM freguesias
           WHERE concelho_code = %s ORDER BY name""", (concelho,))
    return cached(rows, 86400)


LOCATE_SQL = """
    WITH pt AS (SELECT ST_SetSRID(ST_MakePoint(%(lon)s, %(lat)s), 4326) AS g)
    SELECT dicofre, name AS freguesia, concelho_code, concelho, distrito_code, distrito
    FROM freguesias, pt
    WHERE ST_DWithin(geom, pt.g, 0.05)          -- ~5 km, usa o índice GiST
    ORDER BY ST_Intersects(geom, pt.g) DESC, geom <-> pt.g
    LIMIT 1"""


@app.get("/api/locate")
async def locate(lat: Lat, lon: Lon):
    row = await fetch_one(LOCATE_SQL, {"lat": lat, "lon": lon})
    if not row:
        raise HTTPException(404, "Localização fora de Portugal Continental")
    return cached(row, 86400)


STATION_COLS = """
    s.id, s.name, s.brand, s.station_type, s.address, s.locality, s.postal_code,
    s.lat, s.lon, s.dicofre, f.name AS freguesia, f.concelho, f.distrito"""


async def query_cheapest(
    fuel: int, scope: str = "pais", code: str | None = None,
    lat: float | None = None, lon: float | None = None, radius_km: float = 10,
    brand: str | None = None, station_type: str | None = None,
    max_age_days: int = 30, limit: int = 25, dearest: bool = False,
) -> dict:
    """Postos mais baratos (ou mais caros) numa área + resumo estatístico dessa área."""
    has_point = lat is not None and lon is not None
    params: dict = {"fuel": fuel, "lat": lat, "lon": lon, "limit": limit,
                    "since": datetime.now() - timedelta(days=max_age_days)}
    where = ["cp.fuel_type_id = %(fuel)s", "cp.price_date >= %(since)s"]
    area = None

    if scope == "raio":
        if not has_point:
            raise HTTPException(422, "Para pesquisa por raio indique lat e lon")
        params["radius_m"] = radius_km * 1000
        where.append("ST_DWithin(s.geog, ST_SetSRID(ST_MakePoint(%(lon)s, %(lat)s), 4326)::geography, %(radius_m)s)")
        area = {"scope": scope, "code": None, "name": f"{radius_km:g} km"}
    elif scope in ("distrito", "concelho", "freguesia"):
        size = {"distrito": 2, "concelho": 4, "freguesia": 6}[scope]
        if code is None:
            if not has_point:
                raise HTTPException(422, f"Indique o código do {scope} ou a sua localização (lat/lon)")
            loc = await fetch_one(LOCATE_SQL, {"lat": lat, "lon": lon})
            if not loc:
                raise HTTPException(404, "Localização fora de Portugal Continental")
            code = loc["dicofre"][:size]
        if len(code) != size:
            raise HTTPException(422, f"Código de {scope} deve ter {size} dígitos")
        params["code"] = code
        where.append("s.dicofre = %(code)s" if size == 6 else f"left(s.dicofre, {size}) = %(code)s")
        col = {"distrito": ("distrito_code", "distrito"), "concelho": ("concelho_code", "concelho"),
               "freguesia": ("dicofre", "name")}[scope]
        area = await fetch_one(f"SELECT {col[1]} AS name FROM freguesias WHERE {col[0]} = %s LIMIT 1", (code,))
        if not area:
            raise HTTPException(404, f"{scope.capitalize()} não encontrado")
        area = {"scope": scope, "code": code, "name": area["name"]}

    if brand:
        params["brand"] = brand
        where.append("s.brand = %(brand)s")
    if station_type:
        params["station_type"] = station_type
        where.append("s.station_type = %(station_type)s")

    dist = ("ST_Distance(s.geog, ST_SetSRID(ST_MakePoint(%(lon)s, %(lat)s), 4326)::geography) / 1000"
            if has_point else "NULL::float")
    where_sql = " AND ".join(where)
    order = "cp.price DESC" if dearest else "cp.price"
    rows = await fetch(
        f"""SELECT {STATION_COLS}, cp.price, cp.price_date, round(({dist})::numeric, 2) AS distance_km
            FROM current_prices cp
            JOIN stations s ON s.id = cp.station_id
            LEFT JOIN freguesias f ON f.dicofre = s.dicofre
            WHERE {where_sql}
            ORDER BY {order}, distance_km NULLS LAST, cp.price_date DESC
            LIMIT %(limit)s""", params)
    summary = await fetch_one(
        f"""SELECT count(*) AS stations, round(avg(cp.price), 3) AS avg_price,
                   min(cp.price) AS min_price, max(cp.price) AS max_price
            FROM current_prices cp JOIN stations s ON s.id = cp.station_id
            WHERE {where_sql}""", params)
    return {"area": area, "summary": summary, "results": rows}


@app.get("/api/stations/cheapest")
async def cheapest(
    fuel: FuelId,
    scope: Literal["pais", "distrito", "concelho", "freguesia", "raio"] = "pais",
    code: Annotated[str | None, Query(pattern=r"^\d{2}(\d{2}(\d{2})?)?$")] = None,
    lat: Lat | None = None,
    lon: Lon | None = None,
    radius_km: Annotated[float, Query(ge=0.5, le=100)] = 10,
    brand: Annotated[str | None, Query(max_length=100)] = None,
    station_type: Annotated[str | None, Query(max_length=100)] = None,
    max_age_days: Annotated[int, Query(ge=1, le=3650)] = 30,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
):
    data = await query_cheapest(fuel, scope, code, lat, lon, radius_km, brand, station_type,
                                max_age_days, limit)
    return cached(data, 120)


@app.get("/api/stations/search")
async def search(
    q: Annotated[str, Query(min_length=2, max_length=80)],
    fuel: FuelId | None = None,
    limit: Annotated[int, Query(ge=1, le=50)] = 20,
):
    tokens = [t for t in norm(q).split() if len(t) >= 2][:6]
    if not tokens:
        raise HTTPException(422, "Pesquisa demasiado curta")
    params: dict = {"q": " ".join(tokens), "fuel": fuel, "limit": limit}
    conds = []
    for i, t in enumerate(tokens):
        params[f"t{i}"] = "%" + t.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        conds.append(f"s.search_text LIKE %(t{i})s")
    rows = await fetch(
        f"""SELECT {STATION_COLS}, cp.price, cp.price_date
            FROM stations s
            LEFT JOIN freguesias f ON f.dicofre = s.dicofre
            LEFT JOIN current_prices cp ON cp.station_id = s.id AND cp.fuel_type_id = %(fuel)s
            WHERE {" AND ".join(conds)}
              AND EXISTS (SELECT 1 FROM current_prices x WHERE x.station_id = s.id)
            ORDER BY similarity(s.search_text, %(q)s) DESC, s.name
            LIMIT %(limit)s""", params)
    return cached(rows, 300)


# ------------------------------------------------------------ favoritos (comparar postos)
# Os favoritos vivem só no browser; aqui só se pede a lista de ids (até 30).
IdList = Annotated[str, Query(pattern=r"^\d{1,9}(,\d{1,9}){0,29}$")]


def parse_ids(ids: str) -> list[int]:
    return list(dict.fromkeys(int(i) for i in ids.split(",")))


@app.get("/api/stations/compare")
async def compare(ids: IdList, fuel: FuelId):
    id_list = parse_ids(ids)
    rows = await fetch(
        f"""SELECT {STATION_COLS}, cp.price, cp.price_date
            FROM stations s
            LEFT JOIN freguesias f ON f.dicofre = s.dicofre
            LEFT JOIN current_prices cp ON cp.station_id = s.id AND cp.fuel_type_id = %(fuel)s
            WHERE s.id = ANY(%(ids)s)""", {"ids": id_list, "fuel": fuel})
    nat = await fetch_one(
        "SELECT avg_price FROM daily_stats WHERE fuel_type_id = %s ORDER BY day DESC LIMIT 1", (fuel,))
    return cached({"stations": rows, "national_avg": nat and nat["avg_price"]}, 60)


@app.get("/api/stations/compare/history")
async def compare_history(
    ids: IdList, fuel: FuelId,
    days: Annotated[int, Query(ge=1, le=3650)] = 30,
):
    params = {"ids": parse_ids(ids), "fuel": fuel, "since": datetime.now() - timedelta(days=days)}
    # inclui o último preço antes do período, para cada linha começar no valor que estava em vigor
    rows = await fetch(
        """SELECT station_id, price_date, price FROM (
               SELECT DISTINCT ON (station_id) station_id, %(since)s::timestamp AS price_date, price
               FROM price_history
               WHERE station_id = ANY(%(ids)s) AND fuel_type_id = %(fuel)s AND price_date < %(since)s
               ORDER BY station_id, price_date DESC) antes
           UNION ALL
           SELECT station_id, price_date, price FROM price_history
           WHERE station_id = ANY(%(ids)s) AND fuel_type_id = %(fuel)s AND price_date >= %(since)s
           ORDER BY station_id, price_date""", params)
    return cached(rows, 120)


# ------------------------------------------------------------ pedir uma recolha agora (botão ⟳ do site)
# A API não escreve na BD: deixa um ficheiro-sinal num volume tmpfs partilhado com o coletor,
# que o vê em poucos segundos e corre uma recolha. Limitado a um pedido por minuto (no total).
TRIGGER_FILE = os.path.join(os.environ.get("TRIGGER_DIR", "/run/pmt-trigger"), "refresh")
_last_trigger = 0.0


@app.post("/api/refresh")
async def request_refresh():
    global _last_trigger
    last = await fetch_one(
        """SELECT (finished_at IS NULL AND started_at > now() - interval '10 minutes') AS running,
                  (ok AND finished_at > now() - interval '2 minutes') AS recent
           FROM collector_runs ORDER BY id DESC LIMIT 1""")
    if last and last["running"]:
        return {"status": "running"}
    if last and last["recent"]:
        return {"status": "recent"}
    now = time.monotonic()
    if now - _last_trigger < 60 or os.path.exists(TRIGGER_FILE):
        return {"status": "queued"}
    try:
        with open(TRIGGER_FILE, "w") as f:
            f.write(str(int(time.time())))
    except OSError as e:
        log.warning("não foi possível pedir a recolha: %s", e)
        raise HTTPException(503, "Atualização indisponível de momento")
    _last_trigger = now
    return {"status": "queued"}


@app.get("/api/stations/{station_id}")
async def station(station_id: Annotated[int, Path(ge=1, le=10**9)]):
    s = await fetch_one(
        f"""SELECT {STATION_COLS}, s.details, s.api_municipality, s.api_district
            FROM stations s LEFT JOIN freguesias f ON f.dicofre = s.dicofre
            WHERE s.id = %s""", (station_id,))
    if not s:
        raise HTTPException(404, "Posto não encontrado")
    s["prices"] = await fetch(
        """SELECT ft.id AS fuel_id, ft.name AS fuel, ft.unit, cp.price, cp.price_date,
                  ds.avg_price AS national_avg
           FROM current_prices cp
           JOIN fuel_types ft ON ft.id = cp.fuel_type_id
           LEFT JOIN LATERAL (SELECT avg_price FROM daily_stats d
                              WHERE d.fuel_type_id = cp.fuel_type_id
                              ORDER BY day DESC LIMIT 1) ds ON true
           WHERE cp.station_id = %s ORDER BY ft.road DESC, ft.name""", (station_id,))
    return cached(s, 120)


@app.get("/api/stations/{station_id}/history")
async def station_history(
    station_id: Annotated[int, Path(ge=1, le=10**9)],
    fuel: FuelId | None = None,
    days: Annotated[int, Query(ge=1, le=3650)] = 365,
):
    params = {"sid": station_id, "fuel": fuel, "since": datetime.now() - timedelta(days=days)}
    rows = await fetch(
        """SELECT ph.fuel_type_id AS fuel_id, ft.name AS fuel, ph.price_date, ph.price
           FROM price_history ph JOIN fuel_types ft ON ft.id = ph.fuel_type_id
           WHERE ph.station_id = %(sid)s
             AND (%(fuel)s::int IS NULL OR ph.fuel_type_id = %(fuel)s)
             AND ph.price_date >= %(since)s
           ORDER BY ph.fuel_type_id, ph.price_date""", params)
    return cached(rows, 300)


@app.get("/api/stats/national")
async def national(fuel: FuelId, days: Annotated[int, Query(ge=1, le=3650)] = 90):
    rows = await fetch(
        """SELECT day, avg_price, min_price, max_price, stations FROM daily_stats
           WHERE fuel_type_id = %s AND day >= current_date - %s ORDER BY day""", (fuel, days))
    return cached(rows, 600)


@app.get("/api/stats/distritos")
async def stats_distritos(fuel: FuelId):
    rows = await fetch(
        """SELECT f.distrito_code AS code, f.distrito AS name, count(*) AS stations,
                  round(avg(cp.price), 3) AS avg_price, min(cp.price) AS min_price
           FROM current_prices cp
           JOIN stations s ON s.id = cp.station_id
           JOIN freguesias f ON f.dicofre = s.dicofre
           WHERE cp.fuel_type_id = %s AND cp.price_date >= now() - interval '30 days'
           GROUP BY 1, 2 ORDER BY avg_price""", (fuel,))
    return cached(rows, 600)


@app.get("/api/stats/distrito-postos")
async def distrito_postos(distrito: Annotated[str, Query(pattern=DISTRITO_RE)], fuel: FuelId):
    """Todos os postos ativos de um distrito, com freguesia e localidade (lista ao lado do mapa)."""
    rows = await fetch(
        """SELECT s.id, s.name, s.brand, s.address, s.locality, s.postal_code, s.lat, s.lon,
                  s.dicofre, f.name AS freguesia, f.concelho, cp.price
           FROM stations s
           JOIN freguesias f ON f.dicofre = s.dicofre
           LEFT JOIN current_prices cp ON cp.station_id = s.id AND cp.fuel_type_id = %(fuel)s
                                      AND cp.price_date >= now() - interval '30 days'
           WHERE left(s.dicofre, 2) = %(d)s
             AND EXISTS (SELECT 1 FROM current_prices x WHERE x.station_id = s.id)
           ORDER BY s.locality, cp.price NULLS LAST, s.name""", {"d": distrito, "fuel": fuel})
    return cached(rows, 300)


@app.get("/api/stats/raio-postos")
async def raio_postos(
    lat: Lat, lon: Lon, fuel: FuelId,
    radius_km: Annotated[float, Query(ge=0.5, le=100)] = 10,
):
    """Todos os postos ativos num raio à volta de um ponto (pode atravessar distritos)."""
    rows = await fetch(
        """SELECT s.id, s.name, s.brand, s.address, s.locality, s.postal_code, s.lat, s.lon,
                  s.dicofre, f.name AS freguesia, f.concelho, f.distrito, cp.price
           FROM stations s
           JOIN freguesias f ON f.dicofre = s.dicofre
           LEFT JOIN current_prices cp ON cp.station_id = s.id AND cp.fuel_type_id = %(fuel)s
                                      AND cp.price_date >= now() - interval '30 days'
           WHERE ST_DWithin(s.geog, ST_SetSRID(ST_MakePoint(%(lon)s, %(lat)s), 4326)::geography, %(r)s)
             AND EXISTS (SELECT 1 FROM current_prices x WHERE x.station_id = s.id)
           ORDER BY s.locality, cp.price NULLS LAST, s.name""",
        {"lat": lat, "lon": lon, "r": radius_km * 1000, "fuel": fuel})
    return cached(rows, 300)


@app.get("/api/stats/overview")
async def stats_overview(
    fuel: FuelId,
    lat: Lat | None = None,
    lon: Lon | None = None,
    radius_km: Annotated[float, Query(ge=0.5, le=100)] = 10,
    top: Annotated[int, Query(ge=1, le=20)] = 5,
    distrito: Annotated[str | None, Query(pattern=r"^\d{2}$")] = None,
):
    """Painel de estatísticas: tops por área, médias por distrito/marca e variação nacional."""
    has_point = lat is not None and lon is not None
    tops = {"pais": await query_cheapest(fuel, "pais", lat=lat, lon=lon, limit=top)}
    if has_point:
        for scope in ("distrito", "concelho", "freguesia", "raio"):
            tops[scope] = await query_cheapest(fuel, scope, lat=lat, lon=lon, radius_km=radius_km, limit=top)
    dearest = await query_cheapest(fuel, "pais", lat=lat, lon=lon, limit=top, dearest=True)

    trend = await fetch_one(
        """WITH d AS (SELECT day, avg_price FROM daily_stats WHERE fuel_type_id = %(f)s)
           SELECT (SELECT avg_price FROM d ORDER BY day DESC LIMIT 1) AS today,
                  (SELECT avg_price FROM d WHERE day <= current_date - 7 ORDER BY day DESC LIMIT 1) AS d7,
                  (SELECT avg_price FROM d WHERE day <= current_date - 30 ORDER BY day DESC LIMIT 1) AS d30,
                  (SELECT min(day) FROM d) AS since""", {"f": fuel})
    fresh = "cp.fuel_type_id = %(f)s AND cp.price_date >= now() - interval '30 days'"
    by_distrito = await fetch(
        f"""SELECT f.distrito_code AS code, f.distrito AS name, count(*) AS stations,
                   round(avg(cp.price), 3) AS avg_price, min(cp.price) AS min_price
            FROM current_prices cp JOIN stations s ON s.id = cp.station_id
            JOIN freguesias f ON f.dicofre = s.dicofre
            WHERE {fresh} GROUP BY 1, 2 ORDER BY avg_price""", {"f": fuel})
    by_brand = await fetch(
        f"""SELECT s.brand AS name, count(*) AS stations,
                   round(avg(cp.price), 3) AS avg_price, min(cp.price) AS min_price
            FROM current_prices cp JOIN stations s ON s.id = cp.station_id
            WHERE {fresh} AND s.brand IS NOT NULL
            GROUP BY s.brand HAVING count(*) >= 10 ORDER BY avg_price""", {"f": fuel})
    # marcas no distrito selecionado no mapa por distrito
    by_brand_distrito = None
    if distrito:
        name = await fetch_one("SELECT distrito AS name FROM freguesias WHERE distrito_code = %s LIMIT 1", (distrito,))
        if name:
            by_brand_distrito = {"code": distrito, "name": name["name"], "rows": await fetch(
                f"""SELECT s.brand AS name, count(*) AS stations,
                           round(avg(cp.price), 3) AS avg_price, min(cp.price) AS min_price
                    FROM current_prices cp JOIN stations s ON s.id = cp.station_id
                    WHERE {fresh} AND s.brand IS NOT NULL AND left(s.dicofre, 2) = %(d)s
                    GROUP BY s.brand HAVING count(*) >= 3 ORDER BY avg_price""", {"f": fuel, "d": distrito})}
    by_concelho = await fetch(
        f"""SELECT f.concelho_code AS code, f.concelho AS name, f.distrito, count(*) AS stations,
                   round(avg(cp.price), 3) AS avg_price
            FROM current_prices cp JOIN stations s ON s.id = cp.station_id
            JOIN freguesias f ON f.dicofre = s.dicofre
            WHERE {fresh} GROUP BY 1, 2, 3 HAVING count(*) >= 3 ORDER BY avg_price""", {"f": fuel})
    return cached({
        "tops": tops, "dearest": dearest["results"], "trend": trend,
        "by_distrito": by_distrito, "by_brand": by_brand, "by_brand_distrito": by_brand_distrito,
        "concelhos_cheapest": by_concelho[:top], "concelhos_dearest": by_concelho[::-1][:top],
    }, 120)


@app.get("/api/geo/freguesias-shapes")
async def freguesias_shapes(distrito: Annotated[str, Query(pattern=DISTRITO_RE)]):
    """Limites das freguesias de um distrito, simplificados (~50 m) para o mapa do distrito."""
    rows = await fetch(
        """SELECT dicofre AS code, name, concelho,
                  ST_AsGeoJSON(ST_SimplifyPreserveTopology(geom, 0.0005), 5)::json AS geometry
           FROM freguesias WHERE distrito_code = %s ORDER BY dicofre""", (distrito,))
    return cached(rows, 86400)


@app.get("/api/geo/shapes")
async def shapes():
    rows = await fetch(
        """SELECT kind, code, name, ST_AsGeoJSON(geom, 4)::json AS geometry
           FROM map_shapes ORDER BY kind, code""")
    return cached({
        "outline": next((r["geometry"] for r in rows if r["kind"] == "outline"), None),
        "distritos": [{"code": r["code"], "name": r["name"], "geometry": r["geometry"]}
                      for r in rows if r["kind"] == "distrito"],
    }, 86400)


@app.get("/api/map/stations")
async def stations_map(fuel: FuelId, max_age_days: Annotated[int, Query(ge=1, le=3650)] = 30):
    """Todos os postos com preço para um combustível, em formato compacto (para o mapa)."""
    rows = await fetch(
        """SELECT s.id, round(s.lat::numeric, 5) AS lat, round(s.lon::numeric, 5) AS lon,
                  cp.price, s.name, s.brand, s.station_type, cp.price_date
           FROM current_prices cp JOIN stations s ON s.id = cp.station_id
           WHERE cp.fuel_type_id = %s AND cp.price_date >= now() - make_interval(days => %s)""",
        (fuel, max_age_days))
    return cached({"fields": ["id", "lat", "lon", "price", "name", "brand", "type", "date"],
                   "rows": [[r["id"], float(r["lat"]), float(r["lon"]), float(r["price"]),
                             r["name"], r["brand"], r["station_type"],
                             r["price_date"].strftime("%Y-%m-%d %H:%M")] for r in rows]}, 120)


@app.get("/api/search/places")
async def search_places(q: Annotated[str, Query(min_length=2, max_length=80)]):
    """Pesquisa de locais (distritos, concelhos, freguesias) e postos pelo nome."""
    term = norm(q)
    if len(term) < 2:
        raise HTTPException(422, "Pesquisa demasiado curta")
    like = "%" + term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
    prefix = like[1:]
    areas = await fetch(
        """WITH a AS (
             SELECT 'distrito' AS type, distrito_code AS code, min(distrito) AS name, NULL AS context,
                    ST_Extent(geom) AS box FROM freguesias
             WHERE lower(f_unaccent(distrito)) LIKE %(like)s GROUP BY distrito_code
             UNION ALL
             SELECT 'concelho', concelho_code, min(concelho), min(distrito), ST_Extent(geom) FROM freguesias
             WHERE lower(f_unaccent(concelho)) LIKE %(like)s GROUP BY concelho_code
             UNION ALL
             SELECT 'freguesia', dicofre, name, concelho || ', ' || distrito, ST_Extent(geom)::box2d FROM freguesias
             WHERE lower(f_unaccent(name)) LIKE %(like)s GROUP BY dicofre
           )
           SELECT type, code, name, context,
                  ST_XMin(box) AS minx, ST_YMin(box) AS miny, ST_XMax(box) AS maxx, ST_YMax(box) AS maxy
           FROM a
           ORDER BY (lower(f_unaccent(name)) LIKE %(prefix)s) DESC,
                    array_position(ARRAY['distrito','concelho','freguesia'], type), length(name), name
           LIMIT 8""", {"like": like, "prefix": prefix})
    stations = await fetch(
        """SELECT 'posto' AS type, s.id, s.name, concat_ws(' · ', s.brand, s.locality) AS context, s.lat, s.lon, s.dicofre
           FROM stations s
           WHERE s.search_text LIKE %(like)s
             AND EXISTS (SELECT 1 FROM current_prices x WHERE x.station_id = s.id)
           ORDER BY similarity(s.search_text, %(t)s) DESC LIMIT 6""", {"like": like, "t": term})
    return cached({"areas": areas, "stations": stations}, 3600)


BARREL_L = 158.987


@app.get("/api/stats/brent")
async def stats_brent(fuel: FuelId, days: Annotated[int, Query(ge=1, le=4400)] = 365):
    """Brent (USD/bbl e €/L) vs preço médio oficial (DGEG) do combustível, dia a dia (ou semana a semana)."""
    bucket = "day" if days <= 730 else "week"
    ext = 6 if bucket == "week" else 0
    # Janela: N dias antes do último dia comum às duas séries, até ao dado mais recente de cada uma
    rows = await fetch(
        f"""WITH anchor AS (
              SELECT least((SELECT max(day) FROM official_daily_avg WHERE fuel_type_id = %(fuel)s),
                           (SELECT max(day) FROM market_daily WHERE series = 'brent_usd')) AS d),
            days AS (
              SELECT DISTINCT date_trunc('{bucket}', day)::date AS day FROM (
                SELECT day FROM official_daily_avg, anchor WHERE fuel_type_id = %(fuel)s AND day >= anchor.d - %(days)s
                UNION SELECT day FROM market_daily, anchor WHERE series = 'brent_usd' AND day >= anchor.d - %(days)s
              ) u),
            o AS (
              SELECT date_trunc('{bucket}', day)::date AS day, avg(avg_price) AS fuel_avg
              FROM official_daily_avg, anchor
              WHERE fuel_type_id = %(fuel)s AND day >= anchor.d - %(days)s GROUP BY 1)
            SELECT days.day, round(o.fuel_avg, 3) AS fuel_avg, b.value AS brent_usd, e.value AS eurusd,
                   round(b.value / e.value / {BARREL_L}, 4) AS brent_eur_l
            FROM days
            LEFT JOIN o ON o.day = days.day
            LEFT JOIN LATERAL (SELECT value FROM market_daily
                               WHERE series = 'brent_usd' AND day <= days.day + {ext}
                               ORDER BY day DESC LIMIT 1) b ON true
            LEFT JOIN LATERAL (SELECT value FROM market_daily
                               WHERE series = 'eurusd' AND day <= days.day + {ext}
                               ORDER BY day DESC LIMIT 1) e ON true
            ORDER BY days.day""", {"fuel": fuel, "days": days})

    latest = await fetch_one(
        f"""SELECT b.day AS brent_day, b.value AS brent_usd, e.value AS eurusd,
                   round(b.value / e.value / {BARREL_L}, 4) AS brent_eur_l
            FROM (SELECT day, value FROM market_daily WHERE series = 'brent_usd' ORDER BY day DESC LIMIT 1) b,
                 LATERAL (SELECT value FROM market_daily WHERE series = 'eurusd' AND day <= b.day
                          ORDER BY day DESC LIMIT 1) e""")
    fuel_now = await fetch_one(
        """SELECT day, avg_price FROM official_daily_avg WHERE fuel_type_id = %s
           ORDER BY day DESC LIMIT 1""", (fuel,))

    async def change(n: int) -> dict:
        # Cada série é comparada a partir do seu último dia com dados (a média DGEG sai com 1 dia de atraso)
        r = await fetch_one(
            f"""WITH lb AS (SELECT max(day) AS d FROM market_daily WHERE series = 'brent_usd'),
                     lf AS (SELECT max(day) AS d FROM official_daily_avg WHERE fuel_type_id = %(fuel)s)
                SELECT
                  (SELECT round(b.value / e.value / {BARREL_L}, 4)
                   FROM market_daily b, lb, LATERAL (SELECT value FROM market_daily
                        WHERE series = 'eurusd' AND day <= b.day ORDER BY day DESC LIMIT 1) e
                   WHERE b.series = 'brent_usd' AND b.day <= lb.d - %(n)s
                   ORDER BY b.day DESC LIMIT 1) AS brent_eur_l,
                  (SELECT value FROM market_daily, lb WHERE series = 'brent_usd' AND day <= lb.d - %(n)s
                   ORDER BY day DESC LIMIT 1) AS brent_usd,
                  (SELECT avg_price FROM official_daily_avg, lf WHERE fuel_type_id = %(fuel)s
                     AND day <= lf.d - %(n)s ORDER BY day DESC LIMIT 1) AS fuel_avg""",
            {"n": n, "fuel": fuel})
        return r

    def pct(now, before):
        if now is None or before in (None, 0):
            return None
        return round((float(now) / float(before) - 1) * 100, 1)

    changes = {}
    for label, n in (("1d", 1), ("7d", 7), ("15d", 15), ("30d", 30), ("1a", 365)):
        c = await change(n)
        changes[label] = {
            "brent_usd": pct(latest and latest["brent_usd"], c["brent_usd"]),
            "brent_eur_l": pct(latest and latest["brent_eur_l"], c["brent_eur_l"]),
            "fuel": pct(fuel_now and fuel_now["avg_price"], c["fuel_avg"]),
            "fuel_cents": None if not (fuel_now and c["fuel_avg"]) else round((float(fuel_now["avg_price"]) - float(c["fuel_avg"])) * 100, 1),
            "brent_cents": None if not (latest and c["brent_eur_l"]) else round((float(latest["brent_eur_l"]) - float(c["brent_eur_l"])) * 100, 1),
        }
    return cached({
        "bucket": bucket, "rows": rows, "latest": latest,
        "fuel_now": fuel_now, "changes": changes,
        "sources": {"brent": "Brent (ICE, via Yahoo Finance / FRED)", "fx": "Câmbio EUR/USD — BCE",
                    "fuel": "Preço médio diário — DGEG"},
    }, 900)


@app.get("/api/stats/official")
async def stats_official(
    fuels: Annotated[str, Query(pattern=r"^\d{1,5}(,\d{1,5}){0,9}$")],
    group: Literal["d", "m", "y"] = "d",
    days: Annotated[int, Query(ge=7, le=4400)] = 365,
):
    """Preço médio oficial (DGEG) por combustível, agrupado por dia, mês ou ano."""
    ids = sorted({int(x) for x in fuels.split(",")})
    trunc = {"d": "day", "m": "month", "y": "year"}[group]
    rows = await fetch(
        f"""SELECT o.fuel_type_id AS fuel_id, ft.name AS fuel,
                   date_trunc('{trunc}', o.day)::date AS day, round(avg(o.avg_price), 3) AS avg_price
            FROM official_daily_avg o JOIN fuel_types ft ON ft.id = o.fuel_type_id
            WHERE o.fuel_type_id = ANY(%s) AND o.day >= current_date - %s
            GROUP BY 1, 2, 3 ORDER BY 1, 3""", (ids, days))
    return cached(rows, 900)


WEEKDAYS = ["segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado", "domingo"]


def _weekday_payload(rows: list[dict], days_covered: int, min_days: int) -> dict:
    out = [{"dow": r["dow"], "name": WEEKDAYS[r["dow"] - 1], "dev_cents": float(r["dev_cents"]),
            "n": r["n"]} for r in rows]
    ok = days_covered >= min_days and len(out) == 7
    best = min(out, key=lambda r: r["dev_cents"]) if ok else None
    worst = max(out, key=lambda r: r["dev_cents"]) if ok else None
    return {"days": out, "days_covered": days_covered, "enough": ok, "min_days": min_days,
            "cheapest": best, "dearest": worst}


AREA_WEEKDAY_MIN_DAYS = 28


@app.get("/api/stats/weekday")
async def stats_weekday(
    fuel: FuelId,
    days: Annotated[int, Query(ge=28, le=4400)] = 365,
    lat: Lat | None = None,
    lon: Lon | None = None,
    radius_km: Annotated[float, Query(ge=0.5, le=100)] = 10,
    distrito: Annotated[str | None, Query(pattern=DISTRITO_RE)] = None,
    freguesia: Annotated[str | None, Query(pattern=FREGUESIA_RE)] = None,
    station: Annotated[int | None, Query(ge=1, le=10**9)] = None,
):
    """Dia da semana mais barato.

    Área (por prioridade): posto → freguesia → distrito → raio à volta de lat/lon.
    Preço médio dos postos da área, dia a dia, a partir do histórico recolhido por nós
    (só é fiável com >= 4 semanas de recolha). Sem área ou sem dados suficientes, usa a média oficial DGEG.
    """
    params = {"f": fuel, "days": days, "lat": lat, "lon": lon, "r": radius_km * 1000}
    area, cond = None, None
    if station:
        params["sid"] = station
        cond = "s.id = %(sid)s"
        n = await fetch_one("SELECT name FROM stations WHERE id = %s", (station,))
        area = {"scope": "posto", "name": n and n["name"]}
    elif freguesia:
        params["code"] = freguesia
        cond = "s.dicofre = %(code)s"
        n = await fetch_one("SELECT name FROM freguesias WHERE dicofre = %s", (freguesia,))
        area = {"scope": "freguesia", "name": n and n["name"]}
    elif distrito:
        params["code"] = distrito
        cond = "left(s.dicofre, 2) = %(code)s"
        n = await fetch_one("SELECT distrito AS name FROM freguesias WHERE distrito_code = %s LIMIT 1", (distrito,))
        area = {"scope": "distrito", "name": n and n["name"]}
    elif lat is not None and lon is not None:
        cond = "ST_DWithin(s.geog, ST_SetSRID(ST_MakePoint(%(lon)s, %(lat)s), 4326)::geography, %(r)s)"
        area = {"scope": "raio", "name": f"{radius_km:g} km"}
    if area:
        min_days = 14 if station else AREA_WEEKDAY_MIN_DAYS
        start = await fetch_one("SELECT min(collected_at)::date AS d FROM price_history")
        covered = (datetime.now().date() - start["d"]).days if start and start["d"] else 0
        stations = await fetch_one(
            f"""SELECT count(*) AS n FROM stations s JOIN current_prices cp ON cp.station_id = s.id
                WHERE cp.fuel_type_id = %(f)s AND {cond}""", params)
        area.update({"radius_km": radius_km, "stations": stations["n"], "days_covered": covered,
                     "min_days": min_days})
        if covered >= min_days and stations["n"] > 0:
            rows = await fetch(
                f"""WITH st AS (SELECT s.id FROM stations s WHERE {cond}),
                        h AS (SELECT station_id, price_date, price FROM price_history
                              WHERE fuel_type_id = %(f)s AND station_id IN (SELECT id FROM st)),
                        d AS (SELECT gs::date AS day FROM generate_series(
                                greatest((SELECT min(collected_at)::date FROM price_history), current_date - %(days)s),
                                current_date - 1, interval '1 day') gs),
                        p AS (SELECT d.day, avg(x.price) AS price FROM d
                              CROSS JOIN LATERAL (SELECT DISTINCT ON (h.station_id) h.price FROM h
                                                  WHERE h.price_date < d.day + 1
                                                  ORDER BY h.station_id, h.price_date DESC) x
                              GROUP BY d.day),
                        x AS (SELECT day, price, avg(price) OVER (PARTITION BY date_trunc('week', day)) AS wk_mean,
                                     count(*) OVER (PARTITION BY date_trunc('week', day)) AS wk_n FROM p)
                   SELECT extract(isodow FROM day)::int AS dow, round(avg(price - wk_mean) * 100, 2) AS dev_cents,
                          count(*) AS n
                   FROM x WHERE wk_n = 7 GROUP BY 1 ORDER BY 1""", params)
            out = _weekday_payload(rows, covered, min_days)
            if out["enough"]:
                return cached({**out, "source": "area", "area": area}, 1800)

    rows = await fetch(
        """WITH x AS (SELECT day, avg_price,
                             avg(avg_price) OVER (PARTITION BY date_trunc('week', day)) AS wk_mean,
                             count(*) OVER (PARTITION BY date_trunc('week', day)) AS wk_n
                      FROM official_daily_avg WHERE fuel_type_id = %s AND day >= current_date - %s)
           SELECT extract(isodow FROM day)::int AS dow, round(avg(avg_price - wk_mean) * 100, 2) AS dev_cents,
                  count(*) AS n
           FROM x WHERE wk_n = 7 GROUP BY 1 ORDER BY 1""", (fuel, days))
    covered = sum(r["n"] for r in rows)
    return cached({**_weekday_payload(rows, covered, 28), "source": "nacional", "area": area}, 1800)


@app.get("/api/stations/{station_id}/weekday")
async def station_weekday(
    station_id: Annotated[int, Path(ge=1, le=10**9)],
    fuel: FuelId,
    days: Annotated[int, Query(ge=14, le=3650)] = 180,
):
    """Dia da semana mais barato neste posto (preço em vigor no fim de cada dia, face à média da semana)."""
    rows = await fetch(
        """WITH h AS (SELECT price_date, price FROM price_history
                      WHERE station_id = %(s)s AND fuel_type_id = %(f)s),
                d AS (SELECT gs::date AS day FROM generate_series(
                        greatest((SELECT min(price_date)::date FROM h), current_date - %(days)s),
                        current_date - 1, interval '1 day') gs),
                p AS (SELECT d.day, (SELECT price FROM h WHERE h.price_date < d.day + 1
                                     ORDER BY price_date DESC LIMIT 1) AS price FROM d),
                x AS (SELECT day, price, avg(price) OVER (PARTITION BY date_trunc('week', day)) AS wk_mean,
                             count(*) OVER (PARTITION BY date_trunc('week', day)) AS wk_n
                      FROM p WHERE price IS NOT NULL)
           SELECT extract(isodow FROM day)::int AS dow, round(avg(price - wk_mean) * 100, 2) AS dev_cents,
                  count(*) AS n
           FROM x WHERE wk_n = 7 GROUP BY 1 ORDER BY 1""", {"s": station_id, "f": fuel, "days": days})
    covered = await fetch_one(
        """SELECT greatest(0, current_date - min(price_date)::date) AS d FROM price_history
           WHERE station_id = %s AND fuel_type_id = %s""", (station_id, fuel))
    return cached(_weekday_payload(rows, int(covered["d"] or 0) if covered else 0, 14), 3600)
