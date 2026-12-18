/* PumpYourTank — frontend (sem dependências para além de Leaflet e Chart.js) */
(() => {
  "use strict";

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];

  const DEFAULT_FUEL = 2101; // Gasóleo simples
  const CHIP_FUELS = [[2101, "Gasóleo"], [3201, "Gasolina 95"], [3405, "Gasolina 98"], [1120, "GPL"]];
  // Gráfico oficial: cada combustível tem sempre a mesma cor (paleta categórica validada, ordem fixa)
  const OFF_FUELS = [2101, 3201, 2105, 3205, 3405, 1120, 3400, 2150];
  const CAT = {
    light: ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#4a3aa7", "#e34948"],
    dark: ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#008300", "#9085e9", "#e66767"],
  };
  // Mapa: do mais barato (verde) ao mais caro (vermelho)
  const PRICE_RAMP = ["#1a9850", "#66bd63", "#a6d96a", "#fdae61", "#f46d43", "#d73027"];
  // mapa por distrito: uma escala por cor de destaque (data-palette)
  const CHORO = {
    verde: { light: ["#d7efeb", "#a6dbd2", "#6fc0b3", "#3a9e91", "#0f766e"], dark: ["#17403b", "#1f5d56", "#2a7d73", "#3aa294", "#6fd6c6"] },
    azul: { light: ["#dbe7fb", "#a9c5f3", "#6f9de8", "#3b74d9", "#1d4ed8"], dark: ["#152544", "#1e3a6b", "#2a5296", "#3b6fc4", "#7fb0f5"] },
    violeta: { light: ["#ece4fb", "#cfbdf5", "#a98bea", "#8257dc", "#6d28d9"], dark: ["#251a42", "#36256a", "#4b3394", "#6a4cc0", "#b9a2f7"] },
    dourado: { light: ["#fbf1d6", "#f3dc9c", "#e3bd5c", "#c9962a", "#a16207"], dark: ["#3a2c0c", "#5a4312", "#80601a", "#b08626", "#f2c14e"] },
  };
  // ordem do botão de cor; valor = cor da barra do browser (meta theme-color)
  const PALETTES = { verde: "#0f766e", azul: "#1d4ed8", violeta: "#6d28d9", dourado: "#a16207" };
  const VIEWS = { estatisticas: "Estatísticas", mapa: "Mapa", favoritos: "Favoritos", ajuda: "Ajuda" };   // vistas e títulos da página
  const PALETTE_NAMES = { verde: "Verde", azul: "Azul", violeta: "Violeta", dourado: "Dourado" };
  const BARREL_L = 158.987;
  const TANK_L = 50;
  const PT_CENTER = [39.6, -8.0];

  const state = {
    view: "mapa", fuel: DEFAULT_FUEL, brand: "", stype: "", scope: "visivel", radius: 10,
    lat: null, lon: null, loc: null, currency: "EUR", fx: null,
    fuels: [], fuelUnits: {}, fuelNames: {},
    mapRows: [], thresholds: null, lastPanel: null,
    brentMode: "price", brentDays: 30, wkDays: 365, offGroup: "d", offDays: 30, offOn: new Set([2101, 3205]),
    stats: null, brent: null, official: null, insightIdx: 0,
  };
  let panelSeq = 0, statsSeq = 0;
  const charts = {};
  // estatísticas: freguesias e postos do distrito selecionado (filtro distrito → freguesia → posto)
  const dp = { key: null, rows: [], name: "", freg: null, fregName: "", station: null, sort: "price", brand: null, mode: "distrito" };
  const brandOk = (r) => !dp.brand || r.brand === dp.brand;
  // origem das listas: "distrito" ou "raio". O raio é à volta do que está na caixa de pesquisa da barra
  // (state.rc: a localização por defeito, ou o local/posto escolhido); com a caixa vazia o raio não atua.
  const raioOn = () => dp.mode === "raio" && !!state.rc;
  function dpSource() {
    if (raioOn()) {
      const c = state.rc;
      return { key: `r:${c.lat.toFixed(4)},${c.lon.toFixed(4)},${state.radius}:${state.fuel}`,
        path: "stats/raio-postos", name: () => `${state.radius} km ${c.here ? "à sua volta" : "de " + c.name}`,
        params: { lat: c.lat.toFixed(5), lon: c.lon.toFixed(5), radius_km: state.radius, fuel: state.fuel } };
    }
    if (state.selDistrito) {
      const code = state.selDistrito;
      return { key: `${code}:${state.fuel}`, path: "stats/distrito-postos",
        name: () => (state.stats?.by_distrito || []).find((d) => d.code === code)?.name || "",
        params: { distrito: code, fuel: state.fuel } };
    }
    return null;
  }
  const dpReady = () => !!dp.rows.length && dp.key === dpSource()?.key;
  // distância ao centro da pesquisa (ou, sem ele, à localização)
  const distKm = (r) => {
    const c = state.rc || (state.lat != null ? { lat: state.lat, lon: state.lon } : null);
    return c ? haversineKm(c.lat, c.lon, r.lat, r.lon) : null;
  };

  // ------------------------------------------------------------ utilitários
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const isDark = () => document.documentElement.dataset.theme === "dark";
  const palette = () => (PALETTES[document.documentElement.dataset.palette] ? document.documentElement.dataset.palette : "verde");
  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const usd = () => state.currency === "USD" && state.fx;
  const sym = () => (usd() ? "$" : "€");
  const conv = (eur) => (usd() ? eur * state.fx : eur);
  const nf = (v, dec) => Number(v).toLocaleString("pt-PT", { minimumFractionDigits: dec, maximumFractionDigits: dec });

  const fmtPrice = (p, unit, dec = 3) => p == null || p === "" ? "—"
    : `${nf(conv(+p), dec)} ${sym()}${unit && unit !== "litro" ? "/" + unit : ""}`;
  const fmtMoney = (eur) => `${nf(conv(eur), 2)} ${sym()}`;
  const fmtCents = (eurDelta, signed = true, dec = 1) => {
    const v = conv(eurDelta) * 100;
    return `${signed && v > 0 ? "+" : ""}${nf(v, dec)} ${usd() ? "¢" : "cênt."}`;
  };
  const cap = (t) => t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
  const fmtPct = (v) => v == null ? "—" : `${v > 0 ? "+" : ""}${nf(v, 1)}%`;
  const deltaCls = (v) => v == null || Math.abs(v) < 0.05 ? "delta-flat" : v > 0 ? "delta-up" : "delta-down";

  const parseDate = (s) => s ? new Date(String(s).replace(" ", "T")) : null;
  const fmtDate = (s, withYear = false) => {
    const d = parseDate(s);
    if (!d || isNaN(d)) return "";
    return d.toLocaleString("pt-PT", { day: "2-digit", month: "2-digit", ...(withYear ? { year: "numeric" } : {}), hour: "2-digit", minute: "2-digit" });
  };
  const daysOld = (s) => { const d = parseDate(s); return d ? (Date.now() - d) / 864e5 : 0; };
  const dayTs = (d) => new Date(d + "T12:00:00").getTime();

  // fresh: ignora a cache do browser. Os restantes pedidos levam a versão dos dados (_v = hora da última
  // recolha), para que uma recolha nova nunca mostre respostas antigas guardadas na cache.
  async function api(path, params = {}, { fresh = false } = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== "") qs.set(k, v);
    if (state.dataVer && !fresh) qs.set("_v", state.dataVer);
    const res = await fetch(`/api/${path}${qs.toString() ? "?" + qs : ""}`,
      { headers: { Accept: "application/json", "X-Client-Id": clientId }, cache: fresh ? "no-store" : "default" });
    let body = null;
    try { body = await res.json(); } catch { /* ignore */ }
    if (!res.ok) throw new Error((body && body.detail) || `Erro ${res.status}`);
    return body;
  }

  const store = {
    get(k, d) { try { const v = localStorage.getItem("pmt." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("pmt." + k, JSON.stringify(v)); } catch { /* ignore */ } },
  };
  // id aleatório deste browser (só para contar equipamentos online atrás do mesmo IP; não identifica a pessoa)
  const clientId = (() => {
    let id = store.get("cid", null);
    if (typeof id !== "string" || !/^[A-Za-z0-9-]{8,40}$/.test(id)) {
      id = crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36);
      store.set("cid", id);
    }
    return id;
  })();

  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

  function fillSelect(sel, items, placeholder, selected) {
    sel.innerHTML = (placeholder !== null ? `<option value="">${esc(placeholder)}</option>` : "")
      + items.map((i) => `<option value="${esc(i.value)}"${String(i.value) === String(selected) ? " selected" : ""}>${esc(i.label)}</option>`).join("");
  }

  function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371, dLat = (lat2 - lat1) * Math.PI / 180, dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  // ------------------------------------------------------------ mapa
  const PT_BOUNDS = L.latLngBounds([36.85, -9.6], [42.2, -6.15]);
  const map = L.map("map", {
    zoomControl: false, minZoom: 6, maxBounds: PT_BOUNDS.pad(0.25), maxBoundsViscosity: 1.0, preferCanvas: true,
  }).setView(PT_CENTER, 7);
  // O mapa pode nascer escondido (as Estatísticas são a página inicial): enquadrar só com tamanho,
  // senão o Leaflet calcula uma posição inválida (NaN) e rebenta ao aparecer. Ver showView().
  if (map.getSize().x > 0) map.fitBounds(PT_BOUNDS);
  L.control.zoom({ position: "topright" }).addTo(map);
  const renderer = L.canvas({ padding: 0.3 });

  const OSM = "© <a href=\"https://www.openstreetmap.org/copyright\">OpenStreetMap</a>";
  const ESRI = (svc, opts = {}) => L.tileLayer(
    `https://server.arcgisonline.com/ArcGIS/rest/services/${svc}/MapServer/tile/{z}/{y}/{x}`, { maxZoom: 19, ...opts });
  const baseLayers = {
    "Cinzento claro": L.layerGroup([
      ESRI("Canvas/World_Light_Gray_Base", { maxZoom: 16, attribution: "© Esri, HERE, Garmin, OpenStreetMap" }),
      ESRI("Canvas/World_Light_Gray_Reference", { maxZoom: 16 })]),
    "Cinzento escuro": L.layerGroup([
      ESRI("Canvas/World_Dark_Gray_Base", { maxZoom: 16, attribution: "© Esri, HERE, Garmin, OpenStreetMap" }),
      ESRI("Canvas/World_Dark_Gray_Reference", { maxZoom: 16 })]),
    "Ruas": ESRI("World_Street_Map", { attribution: "© Esri, HERE, Garmin, OpenStreetMap" }),
    "OpenStreetMap": L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: OSM }),
    "Satélite": L.layerGroup([
      ESRI("World_Imagery", { attribution: "Imagens © Esri, Maxar, Earthstar Geographics" }),
      ESRI("Reference/World_Boundaries_and_Places")]),
    "Relevo": L.tileLayer("https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", {
      subdomains: "abc", maxZoom: 17, attribution: `${OSM}, SRTM · © <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)` }),
  };
  let currentBase = null;
  function setBase(name) {
    const layer = baseLayers[name] || baseLayers["Cinzento claro"];
    if (currentBase && map.hasLayer(currentBase)) map.removeLayer(currentBase);
    layer.addTo(map);
    currentBase = layer;
    map.getContainer().classList.toggle("base-darkgray", layer === baseLayers["Cinzento escuro"]);
  }
  setBase(store.get("basemap", null) || (isDark() ? "Cinzento escuro" : "Cinzento claro"));
  map.on("baselayerchange", (e) => {
    currentBase = e.layer; store.set("basemap", e.name);
    map.getContainer().classList.toggle("base-darkgray", e.name === "Cinzento escuro");
  });

  map.createPane("mask").style.zIndex = 350;
  const distritosLayer = L.layerGroup().addTo(map);
  L.control.layers(baseLayers, { "Limites dos distritos": distritosLayer }, { position: "bottomright" }).addTo(map);

  let shapesPromise = null;
  const getShapes = () => (shapesPromise ||= api("geo/shapes", { v: 2 }));
  let maskLayer = null, outlineLayer = null, distritosGeo = null;

  async function loadShapes() {
    const { outline, distritos } = await getShapes();
    if (outline) {
      const flip = (ring) => ring.map(([x, y]) => [y, x]);
      const holes = outline.coordinates.map((poly) => flip(poly[0]));
      maskLayer = L.polygon([[[89, -179], [89, 179], [-89, 179], [-89, -179]], ...holes], {
        pane: "mask", interactive: false, stroke: false, fillOpacity: 1,
      }).addTo(map);
      outlineLayer = L.polygon(holes, { pane: "mask", interactive: false, fill: false, weight: 1.5 }).addTo(map);
    }
    distritosGeo = L.geoJSON({ type: "FeatureCollection", features: distritos.map((d) => ({ type: "Feature", properties: { name: d.name }, geometry: d.geometry })) }, {
      pane: "mask", interactive: false, style: { weight: 0.8, opacity: 0.6, fill: false, dashArray: "3 3" },
    }).addTo(distritosLayer);
    styleShapes();
    toggleMask();
  }
  // Com muito zoom o contorno simplificado deixa de ser preciso junto à costa: esconde a máscara
  function toggleMask() {
    const show = map.getZoom() < 11;
    for (const l of [maskLayer, outlineLayer]) {
      if (!l) continue;
      if (show && !map.hasLayer(l)) l.addTo(map);
      if (!show && map.hasLayer(l)) map.removeLayer(l);
    }
  }
  map.on("zoomend", toggleMask);

  function styleShapes() {
    maskLayer?.setStyle({ fillColor: cssVar("--bg") });
    outlineLayer?.setStyle({ color: cssVar("--accent") });
    distritosGeo?.setStyle({ color: cssVar("--muted") });
  }

  // --- todos os postos, coloridos pelo preço relativo na zona visível
  const dots = L.layerGroup().addTo(map);
  let meMarker = null, radiusCircle = null;

  function dotRadius() {
    const z = map.getZoom();
    if (window.matchMedia("(max-width: 760px)").matches) return z < 8 ? 2.6 : z < 10 ? 4 : z < 12 ? 5.5 : 7;
    return z < 8 ? 3.5 : z < 10 ? 5 : z < 12 ? 6.5 : 8;
  }

  async function loadMapData() {
    const fuel = state.fuel;
    const data = await api("map/stations", { fuel });
    if (fuel !== state.fuel) return;
    const f = Object.fromEntries(data.fields.map((k, i) => [k, i]));
    dots.clearLayers();
    const r = dotRadius(), stroke = cssVar("--card");
    state.mapRows = data.rows.map((row) => {
      const s = { id: row[f.id], lat: row[f.lat], lon: row[f.lon], price: row[f.price], name: row[f.name],
        brand: row[f.brand], type: row[f.type], date: row[f.date] };
      s.m = L.circleMarker([s.lat, s.lon], { renderer, radius: r, weight: 1, color: stroke, fillOpacity: 0.95, fillColor: PRICE_RAMP[2] })
        .bindTooltip(() => `<b>${esc(s.name)}</b><br>${esc(s.brand || "")} · <b>${fmtPrice(s.price, state.fuelUnits[state.fuel])}</b>`,
          { className: "stip", direction: "top", offset: [0, -4] })
        .on("click", () => openStation(s.id));
      return s;
    });
    applyFilters();
    recolor();
  }

  const passFilter = (s) => (!state.brand || s.brand === state.brand) && (!state.stype || s.type === state.stype);

  function applyFilters() {
    for (const s of state.mapRows) {
      const ok = passFilter(s);
      if (ok && !dots.hasLayer(s.m)) s.m.addTo(dots);
      else if (!ok && dots.hasLayer(s.m)) dots.removeLayer(s.m);
    }
    const f = [state.stype, state.brand].filter(Boolean).join(" · ");
    $("#areacard .aclabel").textContent = "Resumo da área visível" + (f ? ` · ${f}` : "");
  }

  // --- o resumo da área visível pode ser minimizado num ícone sobre o mapa
  function setAreaCardMin(min) {
    $("#areacard").hidden = min;
    $("#acicon").hidden = !min;
    store.set("areacardMin", min);
  }
  $("#accollapse").addEventListener("click", () => { setAreaCardMin(true); $("#acicon").focus(); });
  $("#acicon").addEventListener("click", () => { setAreaCardMin(false); $("#accollapse").focus(); });
  setAreaCardMin(store.get("areacardMin", false));

  function inView(rows) {
    const b = map.getBounds();
    return rows.filter((s) => b.contains([s.lat, s.lon]));
  }

  function recolor() {
    const vis = inView(state.mapRows.filter(passFilter));
    const prices = vis.map((s) => s.price).sort((a, b) => a - b);
    const n = prices.length;
    const th = n ? [1, 2, 3, 4, 5].map((k) => prices[Math.min(n - 1, Math.floor(k * n / 6))]) : null;
    state.thresholds = th;
    const r = dotRadius();
    for (const s of state.mapRows) {
      let i = 0;
      if (th) while (i < 5 && s.price > th[i]) i++;
      s.bin = i;
      s.m.setStyle({ fillColor: PRICE_RAMP[i], radius: r });
    }
    const unit = state.fuelUnits[state.fuel];
    $("#acmin").textContent = n ? fmtPrice(prices[0], unit) : "—";
    $("#acmax").textContent = n ? fmtPrice(prices[n - 1], unit) : "—";
    $("#acavg").textContent = n ? fmtPrice(prices.reduce((a, b) => a + b, 0) / n, unit) : "—";
    $("#account").textContent = n.toLocaleString("pt-PT");
    $("#btsum").textContent = n ? `desde ${fmtPrice(prices[0], unit)}` : "";
    if (!$("#acbar").children.length) {
      $("#acbar").innerHTML = PRICE_RAMP.map(() => "<i></i>").join("");
      [...$("#acbar").children].forEach((el, i) => { el.style.background = PRICE_RAMP[i]; });
    }
    if (!$("#panel").hidden && state.scope === "visivel" && $("#stationcard").hidden) refreshPanel();
  }
  map.on("moveend", debounce(recolor, 120));

  function drawMe() {
    if (meMarker) { map.removeLayer(meMarker); meMarker = null; }
    if (radiusCircle) { map.removeLayer(radiusCircle); radiusCircle = null; }
    if (state.lat == null) return;
    meMarker = L.circleMarker([state.lat, state.lon], {
      radius: 8, color: "#fff", weight: 3, fillColor: cssVar("--me"), fillOpacity: 1, interactive: false,
    }).addTo(map);
    if (!$("#panel").hidden && state.scope === "raio") {
      radiusCircle = L.circle([state.lat, state.lon], {
        radius: state.radius * 1000, color: cssVar("--me"), weight: 1, fillOpacity: 0.05, interactive: false,
      }).addTo(map);
    }
  }

  // ------------------------------------------------------------ inicialização
  async function init() {
    const meta = await api("meta", {}, { fresh: true });
    state.dataVer = meta.last_update ? Date.parse(meta.last_update).toString(36) : null;
    const distritos = await api("geo/distritos");
    state.fuels = meta.fuels;
    state.fuelUnits = Object.fromEntries(meta.fuels.map((f) => [f.id, f.unit]));
    state.fuelNames = Object.fromEntries(meta.fuels.map((f) => [f.id, f.name]));
    state.fx = meta.fx ? +meta.fx.eurusd : null;
    state.fxDay = meta.fx?.day;
    state.lastUpdate = meta.last_update;
    updateStamp();
    setInterval(updateStamp, 60000);

    const savedFuel = store.get("fuel", DEFAULT_FUEL);
    state.fuel = state.fuelNames[savedFuel] ? savedFuel : (state.fuelNames[DEFAULT_FUEL] ? DEFAULT_FUEL : meta.fuels[0].id);
    buildFuelControls();
    fillSelect($("#brand"), meta.brands.map((b) => ({ value: b.name, label: b.name })), "Todas as marcas", "");
    fillSelect($("#stype"), meta.station_types.map((t) => ({ value: t.name, label: t.name })), "Todos os tipos", "");
    fillSelect($("#seldistrito"), distritos.map((d) => ({ value: d.code, label: d.name })), "Distrito…", "");

    setCurrency(store.get("currency", "EUR"), false);
    setRadius(store.get("radius", 10));
    const off = store.get("offOn", null);
    if (Array.isArray(off) && off.length) state.offOn = new Set(off.filter((id) => OFF_FUELS.includes(id)));

    bind();
    loadShapes().catch(() => { /* o mapa funciona sem máscara */ });

    // Links diretos: #estatisticas, #estatisticas/<lat>/<lon>, #mapa/<lat>/<lon>
    const [hView, hLat, hLon] = decodeURIComponent(location.hash.slice(1)).split("/");
    let saved = store.get("loc", null);
    if (isFinite(parseFloat(hLat)) && isFinite(parseFloat(hLon))) saved = { lat: parseFloat(hLat), lon: parseFloat(hLon) };
    if (saved && typeof saved.lat === "number") await setLocation(saved.lat, saved.lon, "guardada");
    // página inicial: Estatísticas. O Mapa abre com #mapa e a Ajuda com #ajuda (o refresh mantém a vista).
    showView(hView);
    loadMapData().catch((e) => console.error(e));
  }

  function updateStamp() {
    if (!state.lastUpdate) return;
    const mins = Math.round((Date.now() - new Date(state.lastUpdate)) / 60000);
    const rel = mins < 1 ? "agora mesmo" : mins < 60 ? `há ${mins} min` : `há ${Math.round(mins / 60)} h`;
    $("#updated").textContent = `Atualizado ${rel}`;
    $("#updated").title = new Date(state.lastUpdate).toLocaleString("pt-PT");
  }

  function buildFuelControls() {
    const main = CHIP_FUELS.filter(([id]) => state.fuelNames[id]);
    const others = state.fuels.filter((f) => !main.some(([id]) => id === f.id));
    const otherSel = (id) => `<select aria-label="Outros combustíveis" data-other="${id}"><option value="">Mais…</option>${others.map((f) => `<option value="${f.id}">${esc(f.name)}</option>`).join("")}</select>`;
    $("#fuelchips").innerHTML = main.map(([id, label]) => `<button type="button" class="chip" data-fuel="${id}">${esc(label)}</button>`).join("")
      + `<span class="chip chip-more">${otherSel("chips")}</span>`;
    $("#sfuelpills").innerHTML = main.map(([id, label]) => `<button type="button" data-fuel="${id}">${esc(label)}</button>`).join("")
      + `<span class="pill-more">${otherSel("pills")}</span>`;
    $("#ffuelpills").innerHTML = main.map(([id, label]) => `<button type="button" data-fuel="${id}">${esc(label)}</button>`).join("")
      + `<span class="pill-more">${otherSel("favpills")}</span>`;
    $$("[data-fuel]").forEach((b) => b.addEventListener("click", () => setFuel(+b.dataset.fuel)));
    $$("select[data-other]").forEach((s) => s.addEventListener("change", () => { if (s.value) setFuel(+s.value); }));
    markFuel();
  }

  function markFuel() {
    $$("[data-fuel]").forEach((b) => b.classList.toggle("active", +b.dataset.fuel === state.fuel));
    const isOther = !CHIP_FUELS.some(([id]) => id === state.fuel);
    $$("select[data-other]").forEach((s) => {
      s.value = isOther ? String(state.fuel) : "";
      s.closest(".chip, .pill-more")?.classList.toggle("active", isOther);
    });
  }

  function bind() {
    $$(".mainnav button, .bottomnav button").forEach((b) => b.addEventListener("click", () => showView(b.dataset.view)));
    // Ajuda: o índice desliza até à secção (sem mudar o endereço, que guarda a vista); os cartões abrem a vista
    $$(".helptoc a").forEach((a) => a.addEventListener("click", (e) => {
      e.preventDefault();
      $(a.getAttribute("href"))?.scrollIntoView({ behavior: "smooth", block: "start" });
    }));
    $$("[data-goto]").forEach((b) => b.addEventListener("click", () => showView(b.dataset.goto)));
    $$("#currency button").forEach((b) => b.addEventListener("click", () => setCurrency(b.dataset.cur)));
    $("#theme").addEventListener("click", () => setTheme(isDark() ? "light" : "dark"));
    $("#refreshbtn").addEventListener("click", requestRefresh);
    bindFavs();
    // cor de destaque: cada clique passa à cor seguinte
    $("#palbtn").addEventListener("click", () => {
      const keys = Object.keys(PALETTES);
      setPalette(keys[(keys.indexOf(palette()) + 1) % keys.length]);
    });
    syncPalette();

    $("#geo").addEventListener("click", useGeolocation);
    $("#sgeo").addEventListener("click", useGeolocation);
    $("#bestbtn").addEventListener("click", () => ($("#panel").hidden ? openPanel() : closePanel()));
    $("#panelclose").addEventListener("click", closePanel);
    $$(".tabs button").forEach((b) => b.addEventListener("click", () => setScope(b.dataset.scope)));
    $("#brand").addEventListener("change", (e) => { state.brand = e.target.value; applyFilters(); recolor(); refreshPanel(); });
    $("#stype").addEventListener("change", (e) => { state.stype = e.target.value; applyFilters(); recolor(); refreshPanel(); });
    $("#radius").addEventListener("input", (e) => { setRadius(e.target.value); drawMe(); });
    $("#radius").addEventListener("change", () => { store.set("radius", state.radius); refreshPanel(); });
    $("#sradius").addEventListener("input", (e) => setRadius(e.target.value));
    $("#sradius").addEventListener("change", () => {
      store.set("radius", state.radius);
      // só atua se houver algo na caixa de pesquisa (o centro do raio); senão só muda o número
      if (!state.rc) return;
      dp.mode = "raio";
      if (!state.selDistrito) state.selDistrito = state.rc.dist;
      loadStats();
    });
    $("#seldistrito").addEventListener("change", async (e) => { await loadConcelhos(e.target.value); refreshPanel(); });
    $("#selconcelho").addEventListener("change", async (e) => { await loadFreguesias(e.target.value); refreshPanel(); });
    $("#selfreguesia").addEventListener("change", () => refreshPanel());

    // pesquisa de locais
    const q = $("#placeq");
    q.addEventListener("input", debounce(() => searchPlaces(q.value.trim()), 250));
    q.addEventListener("keydown", onSearchKey);
    q.addEventListener("focus", () => { if ($("#placeres").children.length && q.value.trim().length >= 2) $("#placeres").hidden = false; });
    document.addEventListener("click", (e) => { if (!e.target.closest(".floattop")) $("#placeres").hidden = true; });

    // estatísticas
    $$("#brentmode button").forEach((b) => b.addEventListener("click", () => {
      state.brentMode = b.dataset.mode; segActive("#brentmode", b); drawBrent();
    }));
    $$("#brentrange button").forEach((b) => b.addEventListener("click", async () => {
      state.brentDays = +b.dataset.days; segActive("#brentrange", b); await loadBrent(); drawBrent();
    }));
    $$("#offgroup button").forEach((b) => b.addEventListener("click", async () => {
      state.offGroup = b.dataset.group; segActive("#offgroup", b);
      if (state.offGroup === "y" && state.offDays < 1825) { state.offDays = 4400; segActive("#offrange", $('#offrange [data-days="4400"]')); }
      if (state.offGroup === "m" && state.offDays < 365) { state.offDays = 1825; segActive("#offrange", $('#offrange [data-days="1825"]')); }
      await loadOfficial(); drawOfficial();
    }));
    $$("#offrange button").forEach((b) => b.addEventListener("click", async () => {
      state.offDays = +b.dataset.days; segActive("#offrange", b); await loadOfficial(); drawOfficial();
    }));
    $$("#wkrange button").forEach((b) => b.addEventListener("click", async () => {
      state.wkDays = +b.dataset.days; segActive("#wkrange", b); await loadWeekday(); renderWeekday();
    }));
    // cartões de "Explorar por distrito": altura do maior entre o mapa e o ranking completo (sem scroll).
    // Mede o conteúdo (soma dos filhos), não a caixa, porque a caixa estica com a linha.
    const natH = (el) => {
      const cs = getComputedStyle(el);
      let h = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
      for (const c of el.children) {
        if (c.hidden) continue;
        const s = getComputedStyle(c);
        h += c.offsetHeight + parseFloat(s.marginTop) + parseFloat(s.marginBottom);
      }
      return Math.ceil(h);
    };
    const fitExRow = () => {
      const h = Math.max(natH($("#chorobox")), natH($("#rankbox")));
      if (h > 50) $("#exgrid").style.setProperty("--exrow", h + "px");
    };
    const exRO = new ResizeObserver(fitExRow);
    ["#chorobox", "#rankbox", "#sdistritos", "#choromap"].forEach((s) => exRO.observe($(s)));
    // ✕ da ficha e do cartão Postos: larga o posto (a localização mantém-se)
    // (todos os ✕ limpam também a caixa de pesquisa da barra)
    const dropStation = () => {
      dp.station = null; xsClear();
      if (dp.rows.length) renderDistPick(); else dpStationEmpty();
      reloadWeekday();
    };
    $("#dpsclose").addEventListener("click", dropStation);
    $("#xposto").addEventListener("click", dropStation);
    // ✕ ao lado dos títulos: limpar a seleção de cada cartão
    // limpar o distrito (no ranking ou no mapa de Portugal): volta ao zoom do país inteiro
    const clearDistrito = () => { dp.mode = "distrito"; state.selDistrito = null; xsClear(); loadStats(); };
    $("#xdist").addEventListener("click", clearDistrito);
    $("#xmap").addEventListener("click", clearDistrito);
    $("#xfreg").addEventListener("click", () => { xsClear(); selectFreg(null); });
    $("#xbrand").addEventListener("click", () => { xsClear(); selectBrand(null); });
    // estado do servidor (fechado por defeito)
    $("#srvicon").addEventListener("click", () => { setSrvOpen(true); $("#srvmin").focus(); });
    $("#srvmin").addEventListener("click", () => { setSrvOpen(false); $("#srvicon").focus(); });
    // pesquisa com autocomplete na barra
    const xq = $("#xsq");
    xq.addEventListener("input", debounce(() => xsSearch(xq.value.trim()), 200));
    xq.addEventListener("keydown", xsKey);
    xq.addEventListener("focus", () => xq.select());   // escrever substitui a localidade mostrada por defeito
    // ✕ da própria caixa (type=search): limpa tudo — mapa volta a Portugal e saem todos os filtros
    xq.addEventListener("search", () => {
      if (xq.value) return;   // (o evento também dispara com Enter)
      xsClear();   // raio volta aos 10 km e deixa de ter centro
      Object.assign(dp, { mode: "distrito", freg: null, station: null, brand: null });
      state.selDistrito = null; kpiPick = null;
      $("#xsres").hidden = true;
      loadStats();
    });
    xq.addEventListener("blur", () => setTimeout(() => { $("#xsres").hidden = true; $(".xsearch").setAttribute("aria-expanded", "false"); }, 150));
    $$("#dpsort button").forEach((b) => b.addEventListener("click", () => {
      dp.sort = b.dataset.sort; segActive("#dpsort", b);
      if (dp.rows.length) { renderDistPick(); $("#dppostos").scrollTop = 0; }
    }));
    $("#iprev").addEventListener("click", () => showInsight(state.insightIdx - 1, true));
    $("#inext").addEventListener("click", () => showInsight(state.insightIdx + 1, true));

    $("#scclose").addEventListener("click", () => closeStationCard());
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !$("#stationcard").hidden && !$("#station").open) closeStationCard();
    });
    const dlg = $("#station");
    dlg.querySelector(".close").addEventListener("click", () => dlg.close());
    dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
  }

  const segActive = (group, btn) => $$(`${group} button`).forEach((b) => b.classList.toggle("active", b === btn));

  // ------------------------------------------------------------ vistas, moeda, tema
  let mapShown = false;
  function showView(view) {
    state.view = VIEWS[view] ? view : "estatisticas";
    if (state.view !== "mapa") closeStationCard(false);
    for (const v of Object.keys(VIEWS)) $(`#view-${v}`).hidden = state.view !== v;
    $$(".mainnav button, .bottomnav button").forEach((b) => b.classList.toggle("active", b.dataset.view === state.view));
    // Estatísticas é a página inicial (endereço limpo); o Mapa fica em #mapa e a Ajuda em #ajuda
    history.replaceState(null, "", state.view === "estatisticas" ? location.pathname : `#${state.view}`);
    document.title = `${VIEWS[state.view]} — PumpYourTank`;
    if (state.view === "mapa") {
      // o mapa foi criado escondido (sem tamanho): na 1.ª vez, primeiro o tamanho real e depois Portugal
      map.invalidateSize({ pan: false });
      if (!mapShown) { mapShown = true; map.fitBounds(PT_BOUNDS, { animate: false }); }
      recolor();
    } else if (state.view === "estatisticas") loadStats();
    else if (state.view === "favoritos") loadFavs();
  }

  function setFuel(id) {
    if (!state.fuelNames[id]) return;
    state.fuel = id;
    store.set("fuel", id);
    markFuel();
    loadMapData().catch((e) => console.error(e));
    if (!$("#panel").hidden) refreshPanel();
    if (state.view === "estatisticas") loadStats();
    if (state.view === "favoritos") loadFavs();
  }

  function setCurrency(c, rerender = true) {
    state.currency = c === "USD" && state.fx ? "USD" : "EUR";
    store.set("currency", state.currency);
    $$("#currency button").forEach((b) => {
      const on = b.dataset.cur === state.currency;
      b.classList.toggle("active", on); b.setAttribute("aria-pressed", String(on));
    });
    const fxTxt = state.fx ? `1 € = ${nf(state.fx, 4)} $ (BCE, ${new Date(state.fxDay + "T12:00:00").toLocaleDateString("pt-PT")})` : "";
    $('#currency [data-cur="USD"]').title = `Preços em dólares — ${fxTxt}`;
    if (!rerender) return;
    recolor();
    if (state.lastPanel) renderPanel(state.lastPanel);
    if (state.view === "estatisticas" && state.stats) renderStats();
    if (state.view === "favoritos") renderFavs();
    refreshOpenStation();
  }

  function refreshOpenStation() {
    if (!state.openStationId) return;
    if (!$("#stationcard").hidden) openStationCard(state.openStationId, { refocus: false });
    else if ($("#station").open) openStationModal(state.openStationId);
  }

  function setTheme(t) {
    document.documentElement.dataset.theme = t;
    store.set("theme", t);
    const base = store.get("basemap", null);
    if (!base || base === "Cinzento claro" || base === "Cinzento escuro") setBase(t === "dark" ? "Cinzento escuro" : "Cinzento claro");
    restyle();
  }

  function setPalette(c) {
    document.documentElement.dataset.palette = PALETTES[c] ? c : "verde";
    store.set("palette", palette());
    syncPalette();
    restyle();
  }
  function syncPalette() {
    const keys = Object.keys(PALETTES), next = keys[(keys.indexOf(palette()) + 1) % keys.length];
    $("#palbtn").title = `Cor: ${PALETTE_NAMES[palette()]} — clique para ${PALETTE_NAMES[next]}`;
    $("#palbtn").setAttribute("aria-label", `Cor do tema: ${PALETTE_NAMES[palette()]}. Mudar para ${PALETTE_NAMES[next]}`);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", PALETTES[palette()]);
  }

  // volta a pintar o que usa cores do tema fora do CSS (mapa, gráficos)
  function restyle() {
    styleShapes();
    const stroke = cssVar("--card");
    state.mapRows.forEach((s) => s.m.setStyle({ color: stroke }));
    drawMe();
    if (state.view === "estatisticas" && state.stats) renderStats();
    if (state.view === "favoritos") renderFavs();
    if (focusMarker) focusMarker.setStyle({ color: cssVar("--accent") });
    refreshOpenStation();
  }

  function setRadius(v) {
    state.radius = +v;
    $("#radius").value = state.radius; $("#sradius").value = state.radius;
    $("#radiusval").textContent = state.radius; $("#sradiusval").textContent = state.radius;
  }

  // ------------------------------------------------------------ localização
  function useGeolocation() {
    if (!("geolocation" in navigator)) return showLocMsg("O seu navegador não suporta geolocalização.");
    if (!window.isSecureContext) return showLocMsg("A geolocalização só funciona em HTTPS.");
    const btns = [$("#geo"), $("#sgeo")];
    btns.forEach((b) => { b.disabled = true; b.classList.add("busy"); });
    const done = () => btns.forEach((b) => { b.disabled = false; b.classList.remove("busy"); });
    navigator.geolocation.getCurrentPosition(
      (pos) => { done(); setLocation(pos.coords.latitude, pos.coords.longitude, "gps"); },
      (err) => {
        done();
        showLocMsg(err.code === 1 ? "Permissão de localização recusada — pesquise um local." : "Não foi possível obter a localização.");
      },
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 },
    );
  }

  function showLocMsg(msg) { $("#locinfo").textContent = msg; $("#slocinfo").textContent = msg; }

  async function setLocation(lat, lon, source) {
    try {
      const loc = await api("locate", { lat: lat.toFixed(5), lon: lon.toFixed(5) });
      state.lat = lat; state.lon = lon; state.loc = loc;
      // a localização guardada (refresh) não pré-seleciona o distrito: as estatísticas começam sem filtros
      if (source !== "guardada") state.selDistrito = loc.distrito_code;
      store.set("loc", { lat, lon });
      const html = `📍 <b>${esc(loc.freguesia)}</b>, ${esc(loc.concelho)} (${esc(loc.distrito)})`;
      $("#locinfo").innerHTML = html; $("#slocinfo").innerHTML = html;
      xsShowLoc(loc.freguesia === loc.concelho ? `${loc.freguesia} (${loc.distrito})` : `${loc.freguesia}, ${loc.concelho}`);
      state.rc = { lat, lon, name: loc.freguesia, dist: loc.distrito_code, here: true };   // centro do raio
      $("#seldistrito").value = loc.distrito_code;
      await loadConcelhos(loc.distrito_code, loc.concelho_code);
      await loadFreguesias(loc.concelho_code, loc.dicofre);
      drawMe();
      if (source === "gps" && state.view === "mapa") map.setView([lat, lon], 13);
      if (source !== "guardada") {
        if (!$("#panel").hidden) refreshPanel();
        if (state.view === "estatisticas") loadStats();
      }
    } catch (e) {
      showLocMsg(e.message.includes("fora") ? "Esse ponto está fora de Portugal Continental." : e.message);
    }
  }

  async function loadConcelhos(distrito, selected = "") {
    const sc = $("#selconcelho"), sf = $("#selfreguesia");
    fillSelect(sf, [], "Freguesia…", ""); sf.disabled = true;
    if (!distrito) { fillSelect(sc, [], "Concelho…", ""); sc.disabled = true; return; }
    const rows = await api("geo/concelhos", { distrito });
    fillSelect(sc, rows.map((r) => ({ value: r.code, label: r.name })), "Concelho…", selected);
    sc.disabled = false;
  }

  async function loadFreguesias(concelho, selected = "") {
    const sf = $("#selfreguesia");
    if (!concelho) { fillSelect(sf, [], "Freguesia…", ""); sf.disabled = true; return; }
    const rows = await api("geo/freguesias", { concelho });
    fillSelect(sf, rows.map((r) => ({ value: r.code, label: r.name })), "Freguesia…", selected);
    sf.disabled = false;
  }

  // ------------------------------------------------------------ pesquisa de locais
  let placeItems = [], placeSel = -1;
  const TYPE_LABEL = { distrito: "Distrito", concelho: "Concelho", freguesia: "Freguesia", posto: "Posto" };

  async function searchPlaces(q) {
    const ul = $("#placeres");
    if (q.length < 2) { ul.hidden = true; return; }
    let d;
    try { d = await api("search/places", { q }); } catch { return; }
    if ($("#placeq").value.trim() !== q) return;
    placeItems = [...d.areas, ...d.stations];
    placeSel = -1;
    ul.innerHTML = placeItems.length ? placeItems.map((p, i) => `<li role="option" data-i="${i}">
        <span class="ptype">${TYPE_LABEL[p.type]}</span>
        <div><div class="pname">${esc(p.name)}</div>${p.context ? `<div class="pctx">${esc(p.context)}</div>` : ""}</div></li>`).join("")
      : `<li class="none">Sem resultados para “${esc(q)}”.</li>`;
    ul.hidden = false;
    ul.querySelectorAll("li[data-i]").forEach((li) => li.addEventListener("click", () => pickPlace(placeItems[+li.dataset.i])));
  }

  function onSearchKey(e) {
    const lis = [...$("#placeres").querySelectorAll("li[data-i]")];
    if (e.key === "Escape") { $("#placeres").hidden = true; return; }
    if (!lis.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      placeSel = (placeSel + (e.key === "ArrowDown" ? 1 : -1) + lis.length) % lis.length;
      lis.forEach((li, i) => li.classList.toggle("sel", i === placeSel));
    } else if (e.key === "Enter") {
      e.preventDefault();
      pickPlace(placeItems[placeSel >= 0 ? placeSel : 0]);
    }
  }

  async function pickPlace(p) {
    if (!p) return;
    $("#placeres").hidden = true;
    $("#placeq").value = p.name;
    if (state.view !== "mapa") showView("mapa");
    if (p.type === "posto") {
      openStation(p.id);
      return;
    }
    map.fitBounds([[p.miny, p.minx], [p.maxy, p.maxx]], { padding: [30, 30] });
    const dist = p.code.slice(0, 2);
    $("#seldistrito").value = dist;
    await loadConcelhos(dist, p.type !== "distrito" ? p.code.slice(0, 4) : "");
    if (p.type === "freguesia") await loadFreguesias(p.code.slice(0, 4), p.code);
    setScope(p.type, false);
    openPanel();
  }

  // ------------------------------------------------------------ painel "Melhores postos"
  function openPanel() {
    $("#panel").hidden = false;
    $("#bestbtn").setAttribute("aria-expanded", "true");
    $("#view-mapa").classList.add("panel-open");
    drawMe();
    refreshPanel();
  }
  function closePanel() {
    $("#panel").hidden = true;
    $("#bestbtn").setAttribute("aria-expanded", "false");
    $("#view-mapa").classList.remove("panel-open");
    drawMe();
  }

  function setScope(scope, doRefresh = true) {
    state.scope = scope;
    $$(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.scope === scope));
    $$(".scopeopts [data-for]").forEach((el) => { el.hidden = !el.dataset.for.split(" ").includes(scope); });
    $("#selconcelho").hidden = scope === "distrito";
    $("#selfreguesia").hidden = scope !== "freguesia";
    drawMe();
    if (doRefresh) refreshPanel();
  }

  const refreshPanel = debounce(doRefreshPanel, 80);

  async function doRefreshPanel() {
    if ($("#panel").hidden) return;
    const seq = ++panelSeq;
    const base = { fuel: state.fuel, brand: state.brand, station_type: state.stype, limit: 50 };
    let data;
    try {
      if (state.scope === "visivel") {
        let rows = inView(state.mapRows.filter(passFilter));
        const prices = rows.map((s) => s.price);
        const n = prices.length;
        const summary = n ? { stations: n, avg_price: prices.reduce((a, b) => a + b, 0) / n, min_price: Math.min(...prices), max_price: Math.max(...prices) } : null;
        rows = rows.sort((a, b) => a.price - b.price || (b.date > a.date ? 1 : -1)).slice(0, 50).map((s) => ({
          id: s.id, name: s.name, brand: s.brand, lat: s.lat, lon: s.lon, price: s.price, price_date: s.date,
          distance_km: state.lat != null ? haversineKm(state.lat, state.lon, s.lat, s.lon) : null,
        }));
        data = { results: rows, summary, area: { scope: "visivel", name: "zona visível do mapa" } };
      } else if (state.scope === "raio") {
        const ref = state.lat != null ? { lat: state.lat, lon: state.lon } : { lat: map.getCenter().lat, lon: map.getCenter().lng };
        data = await api("stations/cheapest", { ...base, scope: "raio", lat: ref.lat.toFixed(5), lon: ref.lon.toFixed(5), radius_km: state.radius });
        data.area = { scope: "raio", name: `${state.radius} km ${state.lat != null ? "de si" : "do centro do mapa"}` };
      } else if (state.scope === "pais") {
        data = await api("stations/cheapest", { ...base, scope: "pais", lat: state.lat, lon: state.lon });
        data.area = { scope: "pais", name: "Portugal Continental" };
      } else {
        const code = { distrito: $("#seldistrito").value, concelho: $("#selconcelho").value, freguesia: $("#selfreguesia").value }[state.scope];
        if (!code) {
          data = { empty: `Escolha ${state.scope === "freguesia" ? "a freguesia" : "o " + state.scope} acima, pesquise um local ou use a sua localização.` };
        } else {
          data = await api("stations/cheapest", { ...base, scope: state.scope, code, lat: state.lat, lon: state.lon });
        }
      }
    } catch (e) {
      data = { error: e.message };
    }
    if (seq !== panelSeq) return;
    state.lastPanel = data;
    renderPanel(data);
  }

  function priceClass(p, s) {
    if (!s || s.min_price == null || s.avg_price == null) return "";
    const min = +s.min_price, avg = +s.avg_price;
    if (p <= min + (avg - min) * 0.5) return "p-cheap";
    if (p <= avg) return "p-mid";
    return "p-dear";
  }

  function renderPanel(data) {
    const out = $("#results"), sum = $("#summary");
    if (data.error || data.empty) {
      sum.textContent = "";
      out.innerHTML = `<li class="${data.error ? "error" : "empty"}">${esc(data.error || data.empty)}</li>`;
      return;
    }
    const { results, summary, area } = data;
    const unit = state.fuelUnits[state.fuel];
    if (summary && summary.stations > 0) {
      sum.innerHTML = `<b>${summary.stations}</b> postos em <b>${esc(area?.name || "")}</b> · média <b>${fmtPrice(summary.avg_price, unit)}</b> · mín. <b class="p-cheap">${fmtPrice(summary.min_price, unit)}</b>`;
    } else sum.textContent = "";
    if (!results.length) { out.innerHTML = `<li class="empty">Nenhum posto encontrado com estes filtros.</li>`; return; }
    out.innerHTML = results.map((r, i) => {
      const cls = priceClass(+r.price, summary);
      const stale = r.price_date && daysOld(r.price_date) > 7;
      const place = [r.locality, r.concelho].filter(Boolean).filter((v, j, a) => a.indexOf(v) === j).join(" · ");
      return `<li class="card" data-id="${r.id}" data-lat="${r.lat}" data-lon="${r.lon}" tabindex="0">
        <span class="rank">${i + 1}</span>
        <div><div class="name">${esc(r.name)}</div>
          <div class="sub">${esc(r.brand || "")}${r.brand && place ? " · " : ""}${esc(place)}${r.distance_km != null ? ` · <b>${nf(r.distance_km, 1)} km</b>` : ""}</div></div>
        <div class="price ${cls}">${fmtPrice(r.price, unit)}
          <small class="${stale ? "stale" : ""}">${r.price_date ? (stale ? "⚠ " : "") + esc(fmtDate(r.price_date)) : ""}</small></div>
      </li>`;
    }).join("");
    out.querySelectorAll(".card").forEach((c) => {
      const go = () => openStation(+c.dataset.id);
      c.addEventListener("click", go);
      c.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    });
  }

  // ------------------------------------------------------------ estatísticas
  async function loadStats() {
    const seq = ++statsSeq;
    try {
      const [ov] = await Promise.all([
        api("stats/overview", { fuel: state.fuel, lat: state.lat, lon: state.lon, radius_km: state.radius, distrito: state.selDistrito }),
        loadBrent(), loadOfficial(), loadWeekday(),
      ]);
      if (seq !== statsSeq) return;
      state.stats = ov;
      renderStats();
    } catch (e) {
      if (seq === statsSeq) $("#kpis").innerHTML = `<div class="error">${esc(e.message)}</div>`;
    }
  }
  // o dia mais barato segue o filtro: posto → freguesia → distrito → raio da localização
  async function loadWeekday() {
    // freguesia/posto só contam se pertencem às listas atuais; no modo raio não se filtra pelo distrito
    const same = dp.key != null && dp.key === dpSource()?.key;
    state.weekday = await api("stats/weekday", {
      fuel: state.fuel, days: state.wkDays, lat: state.lat, lon: state.lon, radius_km: state.radius,
      distrito: raioOn() ? null : state.selDistrito, freguesia: same ? dp.freg : null, station: same ? dp.station : null,
    });
  }
  const reloadWeekday = () => loadWeekday().then(renderWeekday).catch(() => {});

  const WK_AREA = {
    posto: (a) => [a.name, `no posto ${a.name}`],
    freguesia: (a) => [`Freguesia de ${a.name}`, `na freguesia de ${a.name}`],
    distrito: (a) => [`Distrito de ${a.name}`, `no distrito de ${a.name}`],
    raio: (a) => [`num raio de ${nf(a.radius_km, 0)} km`, "à sua volta"],
  };

  function renderWeekday() {
    const w = state.weekday, box = $("#weekday");
    if (!w) return;
    const a = w.area;
    const [short, where] = a ? (WK_AREA[a.scope] || WK_AREA.raio)(a) : ["Portugal", "em Portugal"];
    if (w.source === "area") {
      $("#wktitle").textContent = `Dia mais barato para abastecer · ${short}`;
      $("#wkhint").textContent = a.scope === "posto"
        ? `Preço deste posto, dia a dia, face à média de cada semana (${a.days_covered} dias de histórico).`
        : `Preço médio dos ${a.stations} postos ${where}, dia a dia, face à média de cada semana (${a.days_covered} dias de histórico).`;
    } else if (a) {
      $("#wktitle").textContent = `Dia mais barato para abastecer · ${short}`;
      $("#wkhint").innerHTML = `${esc(cap(where))}${a.scope === "posto" ? "" : ` (${a.stations} postos)`} ainda estamos a recolher histórico: <b>${a.days_covered} de ${a.min_days} dias</b>. Até lá mostramos a <b>média nacional</b> (DGEG).`;
    } else {
      $("#wktitle").textContent = "Dia mais barato para abastecer · Portugal";
      $("#wkhint").textContent = "Média nacional oficial (DGEG). Use a sua localização para ver o resultado para a sua zona.";
    }
    if (!w.enough) { box.innerHTML = `<p class="hint">Ainda não há dados suficientes para este combustível.</p>`; return; }
    const maxAbs = Math.max(...w.days.map((d) => Math.abs(d.dev_cents)), 0.01);
    box.innerHTML = w.days.map((d) => `<div class="wkrow${d.dow === w.cheapest.dow ? " best" : ""}${d.dow === w.dearest.dow ? " worst" : ""}">
        <span class="wkname">${esc(cap(d.name))}${d.dow === w.cheapest.dow ? " 💚" : d.dow === w.dearest.dow ? " 🔺" : ""}</span>
        <span class="wktrack"><span class="wkbar" data-v="${d.dev_cents}"></span></span>
        <span class="wkval">${fmtCents(d.dev_cents / 100, true, 2)}</span></div>`).join("")
      + `<p class="wknote"><b>${esc(cap(w.cheapest.name))}</b> tem sido o dia mais barato para abastecer ${esc(state.fuelNames[state.fuel]?.toLowerCase() || "")} ${w.source === "area" ? esc(where) : "em Portugal"}; ${esc(w.dearest.name)} o mais caro. Em Portugal os preços costumam mudar à segunda-feira.</p>`;
    box.querySelectorAll(".wkbar").forEach((b) => {
      const v = +b.dataset.v, w2 = Math.abs(v) / maxAbs * 50;
      b.style.width = w2 + "%";
      b.style.left = (v < 0 ? 50 - w2 : 50) + "%";
    });
  }

  async function loadBrent() { state.brent = await api("stats/brent", { fuel: state.fuel, days: state.brentDays }); }
  async function loadOfficial() {
    const ids = [...state.offOn];
    state.official = ids.length ? await api("stats/official", { fuels: ids.join(","), group: state.offGroup, days: state.offDays }) : [];
  }

  function renderStats() {
    const st = state.stats;
    if (!st) return;
    const unit = state.fuelUnits[state.fuel];
    const nat = st.tops.pais.summary;
    const b = state.brent || {};
    const ch = b.changes || {};

    $("#kpis").innerHTML = `
      <div class="kpi"><div class="lbl">Preço médio agora</div><div class="val">${fmtPrice(nat.avg_price, unit)}</div>
        <div class="note">${esc(state.fuelNames[state.fuel])} · ${nat.stations.toLocaleString("pt-PT")} postos</div></div>
      <div class="kpi kpilink" data-station="${st.tops.pais.results[0]?.id || ""}" data-dicofre="${esc(st.tops.pais.results[0]?.dicofre || "")}" role="button" tabindex="0"
        title="Ver em Explorar por distrito: ${esc(st.tops.pais.results[0]?.name || "")}"><div class="lbl">Mais barato</div><div class="val p-cheap">${fmtPrice(nat.min_price, unit)}</div>
        <div class="note">${esc(st.tops.pais.results[0]?.name || "")}</div></div>
      <div class="kpi kpilink" data-station="${st.dearest?.[0]?.id || ""}" data-dicofre="${esc(st.dearest?.[0]?.dicofre || "")}" role="button" tabindex="0"
        title="Ver em Explorar por distrito: ${esc(st.dearest?.[0]?.name || "")}"><div class="lbl">Mais caro</div><div class="val p-dear">${fmtPrice(nat.max_price, unit)}</div>
        <div class="note">diferença de ${fmtCents(+nat.max_price - +nat.min_price, false)} por litro</div></div>
      <div class="kpi"><div class="lbl">Petróleo Brent</div><div class="val">${b.latest ? nf(b.latest.brent_usd, 2) + " $" : "—"}</div>
        <div class="note">por barril · ${b.latest ? fmtPrice(b.latest.brent_eur_l) + "/litro" : ""}</div></div>
      <div class="kpi"><div class="lbl">Variação a 30 dias</div>
        <div class="val"><span class="${deltaCls(ch["30d"]?.fuel)}">${fmtPct(ch["30d"]?.fuel)}</span></div>
        <div class="note">combustível · Brent <span class="${deltaCls(ch["30d"]?.brent_eur_l)}">${fmtPct(ch["30d"]?.brent_eur_l)}</span></div></div>`;

    // "Mais barato" / "Mais caro": em "Explorar por distrito", filtrar distrito → freguesia → posto
    $("#kpis").querySelectorAll(".kpilink[data-station]").forEach((k) => {
      const id = +k.dataset.station, dicofre = k.dataset.dicofre;
      if (!id || !dicofre) return;
      const go = () => {
        kpiPick = { id, dicofre };
        if (state.selDistrito === dicofre.slice(0, 2) && dpReady()) { applyKpiPick(); return; }
        dp.mode = "distrito"; state.selDistrito = dicofre.slice(0, 2);
        loadStats();   // carrega o distrito; applyKpiPick() corre quando a lista de postos chegar
      };
      k.addEventListener("click", go);
      k.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
    });
    renderInsights();
    // "Onde abastecer" escondida: não desenhar (um mapa Leaflet num contentor invisível não tem tamanho)
    if (!$("#ondeabastecer").hidden) renderTops(st, unit);
    $("#sdistritos").innerHTML = strip(st.by_distrito, state.selDistrito, unit);
    // escolher o distrito pelo nome: filtra freguesias, postos e marcas (clicar outra vez limpa)
    $("#sdistritos").querySelectorAll("li[data-code]").forEach((li) => {
      const go = () => {
        dp.mode = "distrito";   // escolher um distrito volta a mostrar o distrito inteiro
        state.selDistrito = li.dataset.code === state.selDistrito ? null : li.dataset.code; loadStats();
      };
      li.addEventListener("click", go);
      li.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    });
    $("#xdist").hidden = !state.selDistrito;
    $("#xmap").hidden = !state.selDistrito;
    $("#sdistritoshint").textContent = "Preço médio, do mais barato para o mais caro. "
      + (state.selDistrito ? "Clique no distrito destacado para voltar a ver todos." : "Clique num distrito para o selecionar.");
    renderBrands();
    const concList = (rows, cls) => `<ol class="toplist">${rows.map((c) => `<li><div><div class="tname">${esc(c.name)}</div><div class="tsub">${esc(c.distrito)} · ${c.stations} postos</div></div><span class="tp ${cls}">${fmtPrice(c.avg_price, unit)}</span></li>`).join("")}</ol>`;
    $("#sconcelhos").innerHTML = `<div class="two"><div><h4>Mais baratos</h4>${concList(st.concelhos_cheapest, "p-cheap")}</div>
      <div><h4>Mais caros</h4>${concList(st.concelhos_dearest, "p-dear")}</div></div>`;
    $("#view-estatisticas").querySelectorAll(".dot").forEach((d) => { d.style.left = d.dataset.pos + "%"; });

    drawBrent();
    drawOfficial();
    renderWeekday();
    drawChoropleth(st.by_distrito, unit).catch(() => {});
    loadDistPick();
  }

  // Preço médio por marca: acompanha o filtro país → distrito → freguesia
  function renderBrands() {
    const st = state.stats;
    if (!st) return;
    const unit = state.fuelUnits[state.fuel];
    let rows, where, min;
    if (dpReady()) {
      min = dp.freg ? 1 : 3;
      where = dp.freg ? dp.fregName : dp.name;
      const g = new Map();
      for (const r of dp.rows) {
        if (r.price == null || !r.brand || (dp.freg && r.dicofre !== dp.freg)) continue;
        const b = g.get(r.brand) || { name: r.brand, stations: 0, sum: 0, min_price: Infinity };
        b.stations++; b.sum += +r.price; b.min_price = Math.min(b.min_price, +r.price);
        g.set(r.brand, b);
      }
      rows = [...g.values()].filter((b) => b.stations >= min)
        .map((b) => ({ ...b, avg_price: b.sum / b.stations })).sort((a, b) => a.avg_price - b.avg_price);
    } else if (!raioOn() && state.selDistrito && st.by_brand_distrito) {
      ({ rows, name: where } = st.by_brand_distrito); min = 3;   // enquanto a lista de postos carrega
    } else {
      rows = st.by_brand; where = null; min = 10;
    }
    $("#sbrandstitle").textContent = `Preço médio por marca · ${where || "Portugal"}`;
    $("#sbrandshint").textContent = (min === 1
      ? `Todas as marcas com postos em ${where}.`
      : `Marcas com pelo menos ${min} postos${where ? " em " + where : ""}.`)
      + (dp.brand ? ` Filtro: ${dp.brand} (clique de novo para limpar).` : " Clique numa marca para filtrar os postos.");
    $("#xbrand").hidden = !dp.brand;
    $("#sbrands").innerHTML = strip(rows, null, unit);
    $("#sbrands").querySelectorAll(".dot").forEach((d) => { d.style.left = d.dataset.pos + "%"; });
    // clicar numa marca filtra postos, freguesias e o mapa do distrito
    $("#sbrands").querySelectorAll(".strip li").forEach((li, i) => {
      const name = rows[i]?.name;
      if (!name) return;
      li.dataset.brand = name; li.tabIndex = 0;
      li.classList.toggle("me", name === dp.brand);
      const go = () => selectBrand(name === dp.brand ? null : name);
      li.addEventListener("click", go);
      li.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    });
  }

  function selectBrand(name) {
    dp.brand = name; dp.station = null;
    if (dp.rows.length) renderDistPick(); else renderBrands();
  }

  function renderTops(st, unit) {
    const LABEL = { pais: "País", distrito: "Distrito", concelho: "Concelho", freguesia: "Freguesia", raio: "Raio" };
    const title = { pais: () => "Portugal", distrito: (a) => a.name, concelho: (a) => a.name, freguesia: (a) => a.name, raio: (a) => a.name };
    // distrito/concelho/freguesia ficam a cargo de "Explorar por distrito"
    // "País" e "Os 5 mais caros do país" retirados por agora
    const cards = ["raio"].filter((k) => st.tops[k]).map((k) => {
      const t = st.tops[k];
      return `<section class="sbox"><h3>${LABEL[k]} · ${esc(title[k](t.area || {}))}</h3>
        <p class="hint">${t.summary.stations} postos · média ${fmtPrice(t.summary.avg_price, unit)}</p>
        ${topList(t.results, unit, k !== "pais")}</section>`;
    });
    if (!st.tops.raio) {
      cards.unshift(`<section class="sbox placeholder"><h3>Raio · ${state.radius} km</h3>
        <p class="hint">Use a sua localização para ver os 5 postos mais baratos num raio de ${state.radius} km.</p>
        <button type="button" class="btn primary" id="sgeo2">Usar a minha localização</button></section>`);
    }
    // ficha do posto escolhido no "Raio": num cartão ao lado, em vez da janela
    // o cartão está sempre lá (não mexe na grelha); sem posto escolhido mostra uma indicação
    // o ✕ fica dentro da área com scroll (fixo no topo), para não tapar a barra de scroll
    cards.push(`<section class="sbox dpstation tstation" aria-label="Informação do posto"><div class="tsscroll">
      ${state.topStation ? `<button type="button" class="iconbtn close" id="tsclose" aria-label="Fechar"><svg class="i"><use href="#i-close"/></svg></button>` : ""}
      <div id="tsbody">${state.topStation ? "" : `<h3>Ficha do posto</h3>
        <p class="hint">${st.tops.raio ? "Escolha um posto da lista do raio para ver aqui a ficha." : "Use a sua localização e escolha um posto da lista do raio para ver aqui a ficha."}</p>`}</div></div></section>`);
    // mapa do distrito primeiro. Reaproveita o cartão (e o mapa Leaflet) já existente em vez de o recriar:
    // recriar um mapa Leaflet cujo contentor saiu do DOM dá erros e faz piscar.
    const keepMap = (state.selDistrito || raioOn()) ? $("#tops .dmapbox") : null;
    cards.unshift(keepMap ? `<div id="dmapslot"></div>` : distMapCard());
    $("#tops").innerHTML = cards.join("");
    if (keepMap) $("#dmapslot").replaceWith(keepMap);
    drawDistMap().catch((e) => console.error("mapa do distrito:", e));
    $("#sgeo2")?.addEventListener("click", useGeolocation);
    $("#tsclose")?.addEventListener("click", () => { state.topStation = null; renderTops(st, unit); });
    if (state.topStation) {
      const id = state.topStation;
      showStationIn($("#tsbody"), id, () => state.topStation === id);
    }
    $("#tops").querySelectorAll(".toplist li[data-id]").forEach((li) => {
      const go = () => {
        const id = +li.dataset.id;
        state.topStation = state.topStation === id ? null : id;   // clicar de novo fecha
        renderTops(st, unit);
      };
      li.classList.toggle("on", +li.dataset.id === state.topStation);
      li.addEventListener("click", go);
      li.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    });
  }

  function topList(rows, unit, showDist = true) {
    if (!rows.length) return `<p class="hint">Sem postos com preço para este combustível.</p>`;
    return `<ol class="toplist">${rows.map((r, i) => `<li data-id="${r.id}" tabindex="0">
        <span class="rk">${i + 1}</span>
        <div><div class="tname">${esc(r.name)}</div>
          <div class="tsub">${esc([r.brand, r.locality, r.concelho].filter(Boolean).filter((v, j, a) => a.indexOf(v) === j).join(" · "))}${showDist && r.distance_km != null ? ` · ${nf(r.distance_km, 1)} km` : ""}</div></div>
        <span class="tp">${fmtPrice(r.price, unit)}</span></li>`).join("")}</ol>`;
  }

  function strip(rows, highlight, unit) {
    if (!rows.length) return `<p class="hint">Sem dados.</p>`;
    const vals = rows.map((r) => +r.avg_price);
    const lo = Math.min(...vals), hi = Math.max(...vals), span = hi - lo || 1;
    return `<div class="strip-axis"><span></span><span><span>${fmtPrice(lo)}</span><span>${fmtPrice(hi)}</span></span><span></span></div>
      <ul class="strip">${rows.map((r) => `<li class="${r.code && r.code === highlight ? "me" : ""}"${r.code ? ` data-code="${esc(r.code)}" tabindex="0"` : ""} title="${esc(r.name)}: média ${fmtPrice(r.avg_price, unit)} · mín. ${fmtPrice(r.min_price, unit)} · ${r.stations} postos">
        <span class="sname">${esc(r.name)}</span>
        <span class="track"><span class="dot" data-pos="${((+r.avg_price - lo) / span * 100).toFixed(1)}"></span></span>
        <span class="sval">${nf(conv(+r.avg_price), 3)}</span></li>`).join("")}</ul>`;
  }

  // --- "Sabia que…"
  let insightTimer = null;
  function renderInsights() {
    const st = state.stats, b = state.brent || {}, ch = b.changes || {};
    const fuel = esc(state.fuelNames[state.fuel]?.toLowerCase() || "combustível");
    const nat = st.tops.pais.summary;
    const list = [];
    list.push(`Encher um depósito de ${TANK_L} L no posto mais barato do país em vez do mais caro poupa <b>${fmtMoney((+nat.max_price - +nat.min_price) * TANK_L)}</b>.`);
    if (st.tops.concelho) {
      const c = st.tops.concelho;
      list.push(`No concelho de ${esc(c.area.name)}, abastecer ${TANK_L} L no posto mais barato em vez de num posto médio poupa <b>${fmtMoney((+c.summary.avg_price - +c.summary.min_price) * TANK_L)}</b>.`);
    }
    const d = st.by_distrito;
    if (d.length > 1) list.push(`${esc(d[0].name)} é o distrito mais barato para ${fuel} e ${esc(d[d.length - 1].name)} o mais caro — diferença média de <b>${fmtCents(+d[d.length - 1].avg_price - +d[0].avg_price, false)}</b> por litro.`);
    const br = st.by_brand;
    if (br.length) list.push(`Entre as marcas com pelo menos 10 postos, <b>${esc(br[0].name)}</b> é a mais barata em média: ${fmtCents(+br[0].avg_price - +nat.avg_price)} por litro face à média nacional.`);
    if (b.latest && b.fuel_now) {
      const share = +b.latest.brent_eur_l / +b.fuel_now.avg_price * 100;
      list.push(`O petróleo (Brent) representa cerca de <b>${nf(share, 0)}%</b> do preço de um litro de ${fuel}; o resto são impostos (ISP e IVA), refinação, logística e margens.`);
    }
    if (ch["30d"]?.brent_eur_l != null && ch["30d"]?.fuel != null) {
      list.push(`Nos últimos 30 dias o Brent variou <b>${fmtPct(ch["30d"].brent_eur_l)}</b> em euros e o ${fuel} <b>${fmtPct(ch["30d"].fuel)}</b>.`);
    }
    if (state.weekday?.enough) list.push(`Historicamente, <b>${esc(state.weekday.cheapest.name)}</b> é o dia mais barato para abastecer ${fuel} ${state.weekday.source === "area" ? "na sua zona" : "em Portugal"} e ${esc(state.weekday.dearest.name)} o mais caro.`);
    if (ch["1a"]?.fuel != null) list.push(`Face a há um ano, o preço médio do ${fuel} está <b>${fmtPct(ch["1a"].fuel)}</b> (${fmtCents((ch["1a"].fuel_cents || 0) / 100)} por litro).`);
    state.insights = list;
    // todos empilhados na mesma célula: a barra fica sempre com a altura do texto mais longo
    $("#insighttext").innerHTML = list.map((t) => `<div class="ins">${t}</div>`).join("");
    $("#idots").innerHTML = list.map(() => "<i></i>").join("");
    showInsight(Math.min(state.insightIdx, list.length - 1));
    clearInterval(insightTimer);
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      insightTimer = setInterval(() => { if (state.view === "estatisticas" && !$("#insight").matches(":hover")) showInsight(state.insightIdx + 1); }, 5000);
    }
  }
  function showInsight(i, manual = false) {
    const n = state.insights?.length || 0;
    if (!n) return;
    state.insightIdx = (i + n) % n;
    [...$("#insighttext").children].forEach((el, j) => {
      el.classList.toggle("on", j === state.insightIdx);
      el.setAttribute("aria-hidden", j === state.insightIdx ? "false" : "true");
    });
    [...$("#idots").children].forEach((d, j) => d.classList.toggle("on", j === state.insightIdx));
    if (manual) clearInterval(insightTimer);
  }

  // --- rótulos diretos no fim de cada linha (a legenda continua presente)
  const endLabels = {
    id: "endLabels",
    afterDatasetsDraw(chart) {
      const { ctx } = chart;
      ctx.save();
      ctx.font = "600 11px system-ui, sans-serif";
      ctx.textBaseline = "middle";
      chart.data.datasets.forEach((ds, i) => {
        const meta = chart.getDatasetMeta(i);
        if (meta.hidden || !meta.data.length || !ds.endLabel) return;
        const pt = meta.data[meta.data.length - 1];
        ctx.fillStyle = cssVar("--text");
        ctx.fillText(ds.endLabel, pt.x + 6, pt.y);
      });
      ctx.restore();
    },
  };

  function timeTicks(days) {
    return (v) => {
      const d = new Date(v);
      if (days > 1825) return d.getFullYear();
      if (days > 180) return d.toLocaleDateString("pt-PT", { month: "short", year: "2-digit" });
      return d.toLocaleDateString("pt-PT", { day: "2-digit", month: "short" });
    };
  }

  // --- Brent vs combustível
  function drawBrent() {
    const b = state.brent;
    if (!b) return;
    const fuelName = state.fuelNames[state.fuel];
    const rows = b.rows;
    const pct = state.brentMode === "pct";
    const has = (r, which) => (which === "fuel" ? r.fuel_avg != null : r.brent_usd != null) && r.eurusd != null;
    // na moeda escolhida (€ ou $), com o câmbio do próprio dia: combustível por litro, Brent por barril
    const val = (r, which) => which === "fuel"
      ? (usd() ? +r.fuel_avg * +r.eurusd : +r.fuel_avg)
      : (usd() ? +r.brent_usd : +r.brent_usd / +r.eurusd);
    const base = rows.find((r) => has(r, "fuel") && has(r, "brent")) || rows[0];
    const series = (which) => rows.filter((r) => has(r, which)).map((r) => ({
      x: dayTs(r.day), y: pct ? (val(r, which) / val(base, which) - 1) * 100 : val(r, which),
    }));
    const fuelPts = series("fuel"), brentPts = series("brent");
    const few = rows.length <= 31;
    const last = (a) => a.length ? a[a.length - 1].y : null;
    const cFuel = cssVar("--s-fuel"), cBrent = cssVar("--s-brent"), text = cssVar("--muted"), line = cssVar("--line");
    const days = state.brentDays;

    $("#brenttitle").textContent = `Brent vs. ${fuelName}`;
    $("#brenthint").textContent = pct
      ? `Variação percentual desde ${new Date(dayTs(base?.day)).toLocaleDateString("pt-PT")}. Combustível: preço médio oficial DGEG; Brent: preço do barril.`
      : `${fuelName}: preço médio oficial DGEG por litro (eixo da esquerda). Brent: preço do barril em ${usd() ? "dólares" : "euros"} (eixo da direita, área sombreada).`;
    // área do Brent: a mesma cor, transparente
    const rgba = (hex, a) => { const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim()); if (!m) return hex; const n = parseInt(m[1], 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; };

    const pad = days <= 7 ? 432e5 : 0;
    const xRange = rows.length ? { min: dayTs(rows[0].day) - pad, max: dayTs(rows[rows.length - 1].day) + pad } : {};
    charts.brent?.destroy();
    charts.brent = new Chart($("#brentchart"), {
      type: "line",
      data: { datasets: [
        { label: `${fuelName} (${sym()}/litro)`, endLabel: pct ? fmtPct(last(fuelPts)) : `${nf(last(fuelPts) ?? 0, 3)} ${sym()}`,
          data: fuelPts, yAxisID: "y", borderColor: cFuel, backgroundColor: cFuel, borderWidth: 2.5,
          pointRadius: few ? 3.5 : 0, pointHoverRadius: 5, tension: 0.2, order: 1 },
        // Brent como área (linha fina + preenchimento suave), por baixo da linha do combustível
        { label: `Brent (${sym()}/barril)`, endLabel: pct ? fmtPct(last(brentPts)) : `${nf(last(brentPts) ?? 0, 2)} ${sym()}`,
          data: brentPts, yAxisID: pct ? "y" : "y2", borderColor: cBrent, backgroundColor: rgba(cBrent, 0.14),
          fill: pct ? "origin" : "start", borderWidth: 1.5, pointRadius: 0, pointHoverRadius: 4, tension: 0.15, order: 2 },
      ] },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false, parsing: false,
        layout: { padding: { right: pct ? 60 : 8 } },
        interaction: { mode: "index", intersect: false },
        scales: {
          x: { type: "linear", grid: { display: false }, ...xRange,
            ticks: { color: text, maxTicksLimit: 8, ...(days <= 7 ? { stepSize: 864e5 } : {}), callback: timeTicks(days) } },
          y: { position: "left", grid: { color: line },
            title: { display: !pct, text: `${sym()}/litro`, color: cFuel },
            ticks: { color: pct ? text : cFuel, callback: (v) => pct ? `${v > 0 ? "+" : ""}${nf(v, 1)}%` : `${nf(v, days <= 30 ? 3 : 2)} ${sym()}` } },
          y2: { display: !pct, position: "right", grid: { drawOnChartArea: false },
            title: { display: true, text: `${sym()}/barril`, color: cBrent },
            ticks: { color: cBrent, callback: (v) => `${nf(v, 0)} ${sym()}` } },
        },
        plugins: {
          legend: { labels: { color: text, boxWidth: 14, usePointStyle: true, pointStyle: "line" } },
          tooltip: { callbacks: {
            title: (it) => new Date(it[0].parsed.x).toLocaleDateString("pt-PT", { weekday: "short", day: "2-digit", month: "long", year: "numeric" }),
            label: (c) => c.datasetIndex === 0
              ? `${fuelName}: ${pct ? fmtPct(c.parsed.y) : nf(c.parsed.y, 3) + " " + sym() + "/L"}`
              : `Brent: ${pct ? fmtPct(c.parsed.y) : nf(c.parsed.y, 2) + " " + sym() + "/barril"}`,
          } },
        },
      },
      plugins: pct ? [endLabels] : [],
    });

    // painel lateral
    const ch = b.changes || {};
    const brentNowL = b.latest ? (usd() ? +b.latest.brent_usd / BARREL_L : +b.latest.brent_eur_l) : null;
    const fuelNow = b.fuel_now ? +b.fuel_now.avg_price : null;
    const row = (label, k) => `<tr><td>${label}</td>
      <td class="${deltaCls(ch[k]?.brent_eur_l)}">${fmtPct(ch[k]?.brent_eur_l)}</td>
      <td class="${deltaCls(ch[k]?.fuel)}">${fmtPct(ch[k]?.fuel)}</td></tr>`;
    $("#brentside").innerHTML = `
      <div class="bs-item"><div class="lbl"><i class="sw-brent"></i>Brent</div>
        <div class="val">${b.latest ? (usd() ? nf(b.latest.brent_usd, 2) + " $" : nf(+b.latest.brent_eur_l * BARREL_L, 2) + " €") + "/barril" : "—"}</div>
        <div class="sub">${brentNowL != null ? nf(brentNowL, 3) + " " + sym() + " por litro de crude" : ""}${b.latest ? " · " + new Date(dayTs(b.latest.brent_day)).toLocaleDateString("pt-PT") : ""}</div></div>
      <div class="bs-item"><div class="lbl"><i class="sw-fuel"></i>${esc(fuelName)} (média DGEG)</div>
        <div class="val">${fuelNow != null ? fmtPrice(fuelNow) + "/L" : "—"}</div>
        <div class="sub">${b.fuel_now ? new Date(dayTs(b.fuel_now.day)).toLocaleDateString("pt-PT") : ""}${brentNowL != null && fuelNow != null ? ` · petróleo ≈ ${nf(+b.latest.brent_eur_l / fuelNow * 100, 0)}% do preço` : ""}</div></div>
      <div class="bs-item"><table class="chgtable"><thead><tr><th>Variação (€)</th><th>Brent</th><th>Combust.</th></tr></thead>
        <tbody>${row("1 dia", "1d")}${row("7 dias", "7d")}${row("1 mês", "30d")}${row("1 ano", "1a")}</tbody></table></div>`;
    $("#brentside .sw-brent").style.background = cBrent;
    $("#brentside .sw-fuel").style.background = cFuel;
  }

  // --- preço médio oficial, vários combustíveis (estilo DGEG)
  function drawOfficial() {
    const palette = isDark() ? CAT.dark : CAT.light;
    const colorOf = (id) => palette[OFF_FUELS.indexOf(id)];
    const avail = OFF_FUELS.filter((id) => state.fuelNames[id]);
    $("#offlegend").innerHTML = avail.map((id) => `<button type="button" data-off="${id}" class="${state.offOn.has(id) ? "on" : ""}" aria-pressed="${state.offOn.has(id)}"><i></i>${esc(state.fuelNames[id])}</button>`).join("");
    $("#offlegend").querySelectorAll("button").forEach((btn) => {
      btn.querySelector("i").style.background = colorOf(+btn.dataset.off);
      btn.addEventListener("click", async () => {
        const id = +btn.dataset.off;
        if (state.offOn.has(id)) state.offOn.delete(id); else state.offOn.add(id);
        store.set("offOn", [...state.offOn]);
        await loadOfficial(); drawOfficial();
      });
    });
    const byFuel = new Map();
    for (const r of state.official || []) {
      if (!byFuel.has(r.fuel_id)) byFuel.set(r.fuel_id, []);
      byFuel.get(r.fuel_id).push({ x: dayTs(r.day), y: conv(+r.avg_price) });
    }
    const text = cssVar("--muted"), line = cssVar("--line");
    const pointR = (n) => (n <= 45 ? 3 : 0);
    const datasets = [...byFuel.entries()].map(([id, pts]) => ({
      label: state.fuelNames[id], data: pts, borderColor: colorOf(id), backgroundColor: colorOf(id),
      borderWidth: 2, pointRadius: pointR(pts.length), pointHoverRadius: 4, cubicInterpolationMode: "monotone",
      endLabel: datasets_endLabel(pts),
    }));
    function datasets_endLabel(pts) { return pts.length ? `${nf(pts[pts.length - 1].y, 3)} ${sym()}` : ""; }
    const fmtX = (v) => {
      const d = new Date(v);
      if (state.offGroup === "y") return String(d.getFullYear());
      if (state.offGroup === "m") return d.toLocaleDateString("pt-PT", { month: "short", year: "2-digit" });
      return d.toLocaleDateString("pt-PT", { day: "2-digit", month: "short", ...(state.offDays > 365 ? { year: "2-digit" } : {}) });
    };
    charts.off?.destroy();
    charts.off = new Chart($("#offchart"), {
      type: "line",
      data: { datasets },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false, parsing: false,
        layout: { padding: { right: 60 } },
        interaction: { mode: "index", intersect: false },
        scales: {
          x: { type: "linear", grid: { color: line }, ticks: { color: text, maxTicksLimit: 10, callback: fmtX } },
          y: { grid: { color: line }, ticks: { color: text, callback: (v) => `${nf(v, 2)} ${sym()}` } },
        },
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: {
            title: (it) => {
              const d = new Date(it[0].parsed.x);
              return state.offGroup === "y" ? String(d.getFullYear())
                : state.offGroup === "m" ? d.toLocaleDateString("pt-PT", { month: "long", year: "numeric" })
                  : d.toLocaleDateString("pt-PT", { weekday: "short", day: "2-digit", month: "long", year: "numeric" });
            },
            label: (c) => `${c.dataset.label}: ${nf(c.parsed.y, 3)} ${sym()}/L`,
          } },
        },
      },
      plugins: [endLabels],
    });
  }

  // --- ao lado do mapa: freguesias e postos — do distrito selecionado ou num raio à volta da localização
  async function loadDistPick() {
    const src = dpSource(), key = src?.key ?? null;
    if (key === dp.key) return;
    const base = (k) => k?.slice(0, k.lastIndexOf(":"));   // sem o combustível
    if (base(dp.key) !== base(key)) dp.freg = null;   // a freguesia só se mantém se a área não mudou
    const keepStation = dp.station;
    dp.key = key; dp.rows = [];
    if (!src) {
      dp.name = ""; dp.station = null; dpStationEmpty();
      $("#dptitle").textContent = "Freguesias";
      $("#dphint").textContent = "Clique num distrito no mapa para ver as freguesias.";
      $("#dpptitle").textContent = "Postos";
      $("#dpphint").textContent = "Escolha um distrito e uma freguesia para ver os postos.";
      $("#dpfreg").hidden = true; $("#dppostos").hidden = true;
      $("#xfreg").hidden = true; $("#xposto").hidden = true;
      return;
    }
    $("#dphint").textContent = "A carregar…";
    try {
      const rows = await api(src.path, src.params);
      if (dp.key !== key) return;
      dp.rows = rows;
      if (!rows.some((r) => r.id === keepStation)) { dp.station = null; dpStationEmpty(); }
      dp.name = src.name();
      $("#dptitle").textContent = `Freguesias · ${dp.name}`;
      $("#dphint").textContent = raioOn()
        ? "Aumente o raio para incluir mais freguesias. Escolha uma para filtrar os postos."
        : "Escolha uma freguesia para filtrar os postos.";
      $("#dpfreg").hidden = false; $("#dppostos").hidden = false;
      renderDistPick();
      applyKpiPick();   // se veio de "Mais barato"/"Mais caro"
    } catch (e) {
      if (dp.key === key) { dp.key = null; $("#dphint").textContent = e.message; }
    }
  }

  function renderDistPick() {
    const unit = state.fuelUnits[state.fuel];
    // filtros encadeados: distrito → freguesia → marca (com marca, só freguesias onde ela existe)
    const fregs = new Map();
    for (const r of dp.rows) {
      const f = fregs.get(r.dicofre) || { code: r.dicofre, name: r.freguesia, concelho: r.concelho, n: 0 };
      if (brandOk(r)) f.n++;
      fregs.set(r.dicofre, f);
    }
    const fl = [...fregs.values()].filter((f) => f.n > 0 || f.code === dp.freg)
      .sort((a, b) => a.name.localeCompare(b.name, "pt"));
    const total = dp.rows.filter(brandOk).length;
    const item = (attrs, sel, name, sub, val, cls = "") => `<li ${attrs} tabindex="0" class="${sel ? "sel" : ""}">
        <span class="dpmain"><span class="dpname">${esc(name)}</span>${sub ? `<span class="dpsub">${esc(sub)}</span>` : ""}</span>
        <span class="dpval ${cls}">${val}</span></li>`;
    $("#dpfreg").innerHTML = item(`data-freg=""`, !dp.freg, "Todas as freguesias", "", total, "n")
      + fl.map((f) => item(`data-freg="${f.code}"`, f.code === dp.freg, f.name, f.concelho, f.n, "n")).join("");
    dp.fregName = dp.freg ? fregs.get(dp.freg)?.name || "" : "";
    $("#xfreg").hidden = !dp.freg;
    $("#xposto").hidden = !dp.station;
    if (!dp.station) dpStationEmpty();
    renderBrands();
    const postos = dp.rows.filter((r) => (!dp.freg || r.dicofre === dp.freg) && brandOk(r));
    if (dp.sort === "price") {   // a API devolve por localidade; sem preço vai para o fim
      postos.sort((a, b) => (a.price == null) - (b.price == null) || (+a.price || 0) - (+b.price || 0)
        || (a.locality || "").localeCompare(b.locality || "", "pt"));
    } else if (dp.sort === "dist" && state.lat != null) {
      postos.sort((a, b) => distKm(a) - distKm(b));
    }
    $("#dpptitle").textContent = `Postos · ${dp.freg ? dp.fregName : dp.name}${dp.brand ? " · " + dp.brand : ""}`;
    $("#dpphint").textContent = `${postos.length} postos. Escolha um para o usar como a sua localização.`;
    $("#dppostos").innerHTML = postos.length
      ? postos.map((r) => {
        const d = distKm(r);
        return item(`data-id="${r.id}"`, r.id === dp.station, r.locality || r.freguesia,
          [r.name, r.brand, d != null ? `${nf(d, 1)} km` : null].filter(Boolean).join(" · "),
          r.price != null ? fmtPrice(r.price, unit) : "—");
      }).join("")
      : `<li class="none">Sem postos.</li>`;
    const bind = (sel, fn) => $(sel).querySelectorAll("li[tabindex]").forEach((li) => {
      li.addEventListener("click", () => fn(li));
      li.addEventListener("keydown", (e) => { if (e.key === "Enter") fn(li); });
    });
    bind("#dpfreg", (li) => selectFreg(li.dataset.freg));
    bind("#dppostos", (li) => pickStation(+li.dataset.id));
    renderChoroLegend();
    drawChoroDetail().catch((e) => console.error("mapa de Portugal:", e));
    drawDistMap().catch((e) => console.error("mapa do distrito:", e));
  }

  async function pickStation(id) {
    const r = dp.rows.find((x) => x.id === id);
    if (!r) return;
    dp.station = id;
    renderDistPick();
    showDpStation(id);
    await setLocation(r.lat, r.lon, "posto");
    if (state.lat !== r.lat || state.lon !== r.lon) return;
    const addr = [r.address, [r.postal_code, r.locality].filter(Boolean).join(" ")].filter(Boolean).join(", ");
    const html = `📍 <b>${esc(r.name)}</b>${addr ? ", " + esc(addr) : ""}`;
    $("#locinfo").innerHTML = html; $("#slocinfo").innerHTML = html;
    xsShowLoc(r.name);
    state.rc = { lat: r.lat, lon: r.lon, name: r.name, dist: r.dicofre?.slice(0, 2) || state.selDistrito, here: false };
  }

  // --- mapa do distrito selecionado (ao lado do "Raio"), com os postos e o posto escolhido destacado
  const dm = { map: null, outline: null, dots: null, code: null, freg: null, fregCode: null, zoomFreg: undefined };
  const fregShapeCache = new Map();
  function getFregShapes(code) {
    if (!fregShapeCache.has(code)) {
      fregShapeCache.set(code, api("geo/freguesias-shapes", { distrito: code })
        .catch((e) => { fregShapeCache.delete(code); throw e; }));
    }
    return fregShapeCache.get(code);
  }
  const fregStyle = (f) => f.properties.code === dp.freg
    ? { color: cssVar("--accent"), weight: 2, opacity: 1, fillColor: cssVar("--accent"), fillOpacity: 0.18 }
    : { color: cssVar("--muted"), weight: 0.6, opacity: 0.6, fillColor: cssVar("--accent"), fillOpacity: 0 };

  // posto pedido pelos cartões "Mais barato"/"Mais caro": aplicado quando a lista do distrito estiver carregada
  let kpiPick = null;
  // (também usado pela pesquisa da barra: { id: null, dicofre } escolhe só a freguesia)
  function applyKpiPick() {
    if (!kpiPick || !dpReady()) return;
    const { id, dicofre } = kpiPick;
    if (id && !dp.rows.some((r) => r.id === id)) { kpiPick = null; return; }
    kpiPick = null;
    dp.freg = dicofre; dp.station = id || null; dp.brand = null;
    renderDistPick();
    if (id) showDpStation(id);
    reloadWeekday();
    const li = $(`#dppostos li[data-id="${id}"]`), list = $("#dppostos");
    if (li) list.scrollTop = li.offsetTop - list.offsetTop - 40;
    const fli = $("#dpfreg li.sel"), flist = $("#dpfreg");   // a freguesia também fica visível na lista
    if (fli) flist.scrollTop = fli.offsetTop - flist.offsetTop - 40;
    // descer até "Explorar por distrito" (depois de tudo desenhado, para o scroll não ser cancelado)
    requestAnimationFrame(() => $("#exgrid").previousElementSibling.scrollIntoView({ behavior: "smooth", block: "start" }));
  }

  // --- pesquisa com autocomplete na barra das Estatísticas (mesmos dados da BD que a pesquisa do mapa)
  let xsItems = [], xsSel = -1, xsSeq = 0;
  const foldChar = (c) => c.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  function xsHighlight(text, q) {   // realça o termo pesquisado, ignorando acentos e maiúsculas
    const chars = [...text], folded = chars.map(foldChar);
    if (folded.some((c) => c.length !== 1)) return esc(text);
    const i = folded.join("").indexOf([...q].map(foldChar).join(""));
    if (i < 0) return esc(text);
    return esc(chars.slice(0, i).join("")) + "<mark>" + esc(chars.slice(i, i + q.length).join("")) + "</mark>" + esc(chars.slice(i + q.length).join(""));
  }
  async function xsSearch(q) {
    const ul = $("#xsres"), seq = ++xsSeq;
    if (q.length < 2) { ul.hidden = true; return; }
    let d;
    try { d = await api("search/places", { q }); } catch { return; }
    if (seq !== xsSeq) return;
    xsItems = [...d.areas, ...d.stations];
    xsSel = -1;
    ul.innerHTML = xsItems.length ? xsItems.map((p, i) => `<li role="option" data-i="${i}">
        <span class="ptype">${TYPE_LABEL[p.type]}</span>
        <div><div class="pname">${xsHighlight(p.name, q)}</div>${p.context ? `<div class="pctx">${esc(p.context)}</div>` : ""}</div></li>`).join("")
      : `<li class="none">Sem resultados para “${esc(q)}”.</li>`;
    ul.hidden = false;
    $(".xsearch").setAttribute("aria-expanded", "true");
    // mousedown (e não click): escolhe antes de o campo perder o foco
    ul.querySelectorAll("li[data-i]").forEach((li) => li.addEventListener("mousedown", (e) => { e.preventDefault(); xsPick(xsItems[+li.dataset.i]); }));
  }
  function xsKey(e) {
    const ul = $("#xsres"), lis = [...ul.querySelectorAll("li[data-i]")];
    if (e.key === "Escape") { ul.hidden = true; return; }
    if (!lis.length || ul.hidden) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      xsSel = (xsSel + (e.key === "ArrowDown" ? 1 : -1) + lis.length) % lis.length;
      lis.forEach((li, i) => li.classList.toggle("sel", i === xsSel));
      lis[xsSel].scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      xsPick(xsItems[xsSel >= 0 ? xsSel : 0]);
    }
  }
  // distrito/concelho → distrito; freguesia → distrito + freguesia; posto → distrito + freguesia + posto
  function xsPick(p) {
    if (!p) return;
    const ul = $("#xsres");
    ul.hidden = true; $(".xsearch").setAttribute("aria-expanded", "false");
    $("#xsq").value = p.name; $("#xsq").blur();
    const code = p.type === "posto" ? p.dicofre : p.code;
    if (!code) return;
    const dist = code.slice(0, 2);
    // centro do raio: o posto, ou o centro da área escolhida
    state.rc = p.type === "posto"
      ? { lat: +p.lat, lon: +p.lon, name: p.name, dist, here: false }
      : { lat: (+p.miny + +p.maxy) / 2, lon: (+p.minx + +p.maxx) / 2, name: p.name, dist, here: false };
    kpiPick = p.type === "freguesia" ? { id: null, dicofre: p.code } : p.type === "posto" ? { id: p.id, dicofre: p.dicofre } : null;
    dp.mode = "distrito";
    if (state.selDistrito === dist && dpReady()) {
      if (kpiPick) applyKpiPick(); else selectFreg(null);
      return;
    }
    state.selDistrito = dist;
    loadStats();   // applyKpiPick() corre quando a lista do distrito chegar
  }
  // limpar a caixa: sem centro, o raio deixa de atuar e volta aos 10 km
  const xsClear = () => {
    $("#xsq").value = ""; $("#xsres").hidden = true;
    state.rc = null;
    setRadius(10); store.set("radius", 10);
    if (dp.mode === "raio") { dp.mode = "distrito"; loadStats(); }   // listas voltam ao distrito
  };
  // por defeito a caixa mostra a localidade onde está (se o utilizador não estiver a escrever)
  const xsShowLoc = (text) => { if (document.activeElement !== $("#xsq")) $("#xsq").value = text; };

  // --- estado do servidor (controlo): CPU, RAM, tempo ligado e visitantes; atualiza de 10 em 10 s quando aberto
  let srvTimer = null;
  const fmtUptime = (s) => {
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    return (d ? `${d}d ` : "") + `${h}h${String(m).padStart(2, "0")}min`;
  };
  async function loadSrv() {
    let s;
    try { s = await api("status"); } catch (e) { $("#srvrows").innerHTML = `<dt>Erro</dt><dd>${esc(e.message)}</dd>`; return; }
    const lvl = (p) => (p == null ? "" : p >= 85 ? "p-dear" : p >= 60 ? "p-mid" : "p-cheap");
    const row = (ic, label, val, cls = "") => `<dt><svg class="i"><use href="#${ic}"/></svg>${label}</dt><dd class="${cls}">${val}</dd>`;
    $("#srvrows").innerHTML =
      row("i-cpu", "CPU", s.cpu_pct == null ? "—" : `${nf(s.cpu_pct, 0)}%`, lvl(s.cpu_pct))
      + row("i-ram", "RAM", `${nf(s.ram_pct, 0)}%`, lvl(s.ram_pct))
      + row("i-power", "Ligado há", fmtUptime(s.uptime_s))
      + row("i-users", "Online",   // equipamentos distintos nos últimos 2 min, por tipo
        `<span class="devs" title="${nf(s.online_desktop, 0)} computador(es) · ${nf(s.online_mobile, 0)} telemóvel(eis)/tablet(s)">`
        + `<svg class="i" aria-label="Computador"><use href="#i-desktop"/></svg>${nf(s.online_desktop, 0)}`
        + `<svg class="i" aria-label="Telemóvel"><use href="#i-mobile"/></svg>${nf(s.online_mobile, 0)}</span>${nf(s.online, 0)}`, "online");
  }
  function setSrvOpen(open) {
    $("#srvcard").hidden = !open;
    $("#srvicon").hidden = open;
    clearInterval(srvTimer); srvTimer = null;
    if (open) {
      loadSrv();
      srvTimer = setInterval(() => { if (state.view === "estatisticas" && !document.hidden) loadSrv(); }, 10000);
    }
  }

  // escolher uma freguesia (na lista ou no mapa do distrito); null = todas
  function selectFreg(code) {
    dp.freg = code || null; dp.station = null;
    renderDistPick();
    const list = $("#dpfreg"), li = list.querySelector("li.sel");
    if (li && dp.freg) list.scrollTop = li.offsetTop - list.offsetTop - 40; else list.scrollTop = 0;
    $("#dppostos").scrollTop = 0;
    reloadWeekday();
  }
  function distMapCard() {
    if (!state.selDistrito && !raioOn()) {
      return `<section class="sbox placeholder"><h3>Mapa do distrito</h3>
        <p class="hint">Escolha um distrito no mapa ou no ranking acima para o ver aqui, com os postos.</p></section>`;
    }
    return `<section class="sbox dmapbox"><h3 id="dmaptitle">Distrito</h3><p class="hint" id="dmaphint">A carregar…</p><div id="dmap" class="dmap"></div></section>`;
  }
  // legenda do mapa de Portugal: com um distrito escolhido, mostra os preços dos postos desse distrito
  function renderChoroLegend() {
    if (!dpReady()) return;   // sem distrito nem raio: fica a legenda nacional (drawChoropleth)
    const prices = dp.rows.filter((r) => r.price != null).map((r) => +r.price);
    const q = sextiles(prices);
    if (!q) return;
    const avg = prices.reduce((a, b) => a + b, 0) / prices.length, from = [q.lo, ...q.th];
    const ico = (id, cls, label) => `<svg class="i legico ${cls}" role="img" aria-label="${label}"><title>${label}</title><use href="#${id}"/></svg>`;
    const leg = $("#choroleg");
    leg.innerHTML = `<span class="legtitle">Postos · ${esc(dp.name)}</span>`
      + ico("i-down", "p-cheap", "Mais barato")
      + PRICE_RAMP.map((c, i) => `<span class="sw" title="${i < 5 ? `até ${fmtPrice(q.th[i])}` : `acima de ${fmtPrice(q.th[4])}`}"><i></i>${nf(conv(from[i]), 3)}</span>`).join("")
      + ico("i-up", "p-dear", "Mais caro")
      + `<span class="legstats">${prices.length} postos · mín. ${fmtPrice(q.lo)} · média ${fmtPrice(avg)} · máx. ${fmtPrice(Math.max(...prices))}</span>`;
    leg.querySelectorAll(".sw i").forEach((el, i) => { el.style.background = PRICE_RAMP[i]; });
  }
  // --- camadas partilhadas pelo mapa do distrito e pelo mapa de Portugal (com zoom ao distrito)
  // freguesias clicáveis do distrito
  function fregLayer(fshapes, pane) {
    const layer = L.geoJSON({ type: "FeatureCollection", features: fshapes.map((f) => ({
      type: "Feature", properties: { code: f.code, name: f.name, concelho: f.concelho }, geometry: f.geometry })) }, {
      pane, style: fregStyle,
      onEachFeature: (f, l) => {
        l.bindTooltip(() => {
          const n = dp.rows.filter((r) => r.dicofre === f.properties.code && brandOk(r)).length;
          return `<b>${esc(f.properties.name)}</b><br>${esc(f.properties.concelho)} · ${n} ${n === 1 ? "posto" : "postos"}`;
        }, { sticky: true, className: "stip" });
        l.on("mouseover", () => { if (f.properties.code !== dp.freg) l.setStyle({ weight: 1.6, opacity: 1, color: cssVar("--accent") }); });
        l.on("mouseout", () => layer.resetStyle(l));
        l.on("click", () => selectFreg(f.properties.code === dp.freg ? null : f.properties.code));
      },
    });
    return layer;
  }
  // postos com a cor do preço relativo no distrito (sextis); o escolhido a azul, por cima.
  // `fadeMore(r)` esbate postos além dos de outra freguesia/marca. Devolve o posto escolhido.
  function drawStationDots(group, fadeMore = () => false, pane) {
    group.clearLayers();
    const q = sextiles(dp.rows.map((r) => r.price));
    const color = (p) => { if (p == null || !q) return cssVar("--muted"); let i = 0; while (i < 5 && p > q.th[i]) i++; return PRICE_RAMP[i]; };
    const unit = state.fuelUnits[state.fuel], stroke = cssVar("--card");
    const paneOpt = pane ? { pane } : {};   // sem pane: o por omissão do Leaflet
    const tip = (r) => `<b>${esc(r.name)}</b><br>${esc(r.locality || "")} · <b>${fmtPrice(r.price, unit)}</b>`;
    let sel = null;
    for (const r of dp.rows) {
      if (r.id === dp.station) { sel = r; continue; }
      const faded = (dp.freg && r.dicofre !== dp.freg) || !brandOk(r) || fadeMore(r);
      L.circleMarker([r.lat, r.lon], { ...paneOpt, radius: 5, weight: 1, color: stroke, fillColor: color(r.price == null ? null : +r.price),
        fillOpacity: faded ? 0.25 : 0.95, opacity: faded ? 0.3 : 1 })
        .bindTooltip(tip(r), { className: "stip", direction: "top", offset: [0, -4] })
        .on("click", () => pickStation(r.id)).addTo(group);
    }
    if (sel) {
      L.circleMarker([sel.lat, sel.lon], { ...paneOpt, radius: 9, weight: 3, color: "#fff", fillColor: cssVar("--me"), fillOpacity: 1 })
        .bindTooltip(tip(sel), { className: "stip", direction: "top", offset: [0, -8] }).addTo(group);
    }
    return sel;
  }
  const sextiles = (vals) => {
    const p = vals.filter((v) => v != null).map(Number).sort((a, b) => a - b), n = p.length;
    return n ? { lo: p[0], th: [1, 2, 3, 4, 5].map((k) => p[Math.min(n - 1, Math.floor(k * n / 6))]) } : null;
  };

  async function drawDistMap() {
    const el = $("#dmap");
    if (dm.map && dm.map.getContainer() !== el) {
      // o cartão foi redesenhado: o contentor antigo já saiu do DOM e o Leaflet pode falhar ao desmontá-lo
      try { dm.map.remove(); } catch { /* ignorar: o mapa antigo é descartado de qualquer forma */ }
      Object.assign(dm, { map: null, outline: null, code: null, freg: null, fregCode: null, zoomFreg: undefined,
        circle: null, fitKey: null });
    }
    if (!el) return;
    const code = state.selDistrito;
    if (!dm.map) {
      // vista inicial logo à criação: sem ela o Leaflet põe as camadas em fila e pode desenhá-las
      // antes do renderizador estar pronto ("reading 'min'"); o enquadramento certo vem a seguir
      dm.map = L.map(el, { scrollWheelZoom: false, zoomSnap: 0.25 }).setView(PT_CENTER, 7);
      dm.map.attributionControl.setPrefix(false);
      ESRI(isDark() ? "Canvas/World_Dark_Gray_Base" : "Canvas/World_Light_Gray_Base",
        { maxZoom: 16, attribution: "© Esri, HERE, Garmin, OpenStreetMap" }).addTo(dm.map);
      dm.dots = L.layerGroup().addTo(dm.map);
      dm.map.createPane("fregs").style.zIndex = 390;   // por baixo dos postos (overlayPane = 400)
      const m = dm.map;
      new ResizeObserver(() => { if (dm.map === m) m.invalidateSize(); }).observe(el);
    }
    const { distritos } = await getShapes();
    if (!dm.map || dm.map.getContainer() !== el || state.selDistrito !== code) return;
    if (dm.code !== code) {
      dm.outline?.remove(); dm.outline = null;
      const d = code && distritos.find((x) => x.code === code);
      if (d) {
        dm.outline = L.geoJSON(d.geometry, { interactive: false,
          style: { color: cssVar("--accent"), weight: 2, fillColor: cssVar("--accent"), fillOpacity: 0.05 } }).addTo(dm.map);
      }
      dm.code = code;
    }
    // círculo do raio à volta da localização
    const raio = raioOn(), hasLoc = state.lat != null;
    const circleBounds = hasLoc ? L.latLng(state.lat, state.lon).toBounds(state.radius * 2000) : null;
    if (hasLoc) {
      if (!dm.circle) {
        dm.circle = L.circle([state.lat, state.lon], { radius: state.radius * 1000, interactive: false,
          color: cssVar("--me"), weight: 1.5, dashArray: "5 5", fillColor: cssVar("--me"), fillOpacity: 0.05 }).addTo(dm.map);
      }
      dm.circle.setLatLng([state.lat, state.lon]).setRadius(state.radius * 1000);
    } else if (dm.circle) { dm.circle.remove(); dm.circle = null; }
    // enquadramento: o raio (modo raio) ou o distrito; a freguesia escolhida tem prioridade (mais abaixo)
    const fitKey = raio ? `r:${state.lat},${state.lon},${state.radius}` : `d:${code}`;
    if (dm.fitKey !== fitKey) {
      dm.fitKey = fitKey; dm.zoomFreg = undefined;
      const b = raio ? circleBounds : dm.outline?.getBounds();
      if (b) dm.map.fitBounds(b, { padding: [10, 10], animate: false });
    }
    // limites das freguesias (clicáveis), por baixo dos postos
    let fshapes = [];
    if (code) { try { fshapes = await getFregShapes(code); } catch { /* sem limites: mostra só os postos */ } }
    if (!dm.map || dm.map.getContainer() !== el || state.selDistrito !== code) return;
    if (dm.fregCode !== code && fshapes.length) {
      dm.freg?.remove();
      dm.freg = fregLayer(fshapes, "fregs").addTo(dm.map);
      dm.fregCode = code; dm.zoomFreg = undefined;
    }
    dm.freg?.setStyle(fregStyle);
    if (dm.zoomFreg !== dp.freg) {   // zoom à freguesia escolhida (ou volta ao raio / distrito)
      const first = dm.zoomFreg === undefined;
      dm.zoomFreg = dp.freg;
      let b = null;
      if (dp.freg) dm.freg?.eachLayer((l) => { if (l.feature.properties.code === dp.freg) b = l.getBounds(); });
      if (!b && !first) b = raio ? circleBounds : dm.outline?.getBounds();
      if (b) dm.map.fitBounds(b, { padding: [14, 14], maxZoom: 14 });
    }
    const name = (state.stats?.by_distrito || []).find((d) => d.code === code)?.name || "";
    $("#dmaptitle").textContent = raio ? `Raio · ${state.radius} km` : `Distrito · ${name}`;
    dm.dots.clearLayers();
    if (!dpReady()) return;
    // quantos postos da área estão dentro do círculo (só esbate pelo raio se o círculo apanhar algum)
    const inRaio = hasLoc && !raio ? dp.rows.filter((r) => brandOk(r) && distKm(r) <= state.radius).length : 0;
    const sel = drawStationDots(dm.dots, (r) => inRaio > 0 && distKm(r) > state.radius);
    $("#dmaphint").textContent = `${dp.rows.filter(brandOk).length} postos${dp.brand ? " " + dp.brand : ""}`
      + (inRaio > 0 ? ` (${inRaio} a menos de ${state.radius} km)` : "")
      + (dp.freg ? ` · freguesia de ${dp.fregName} em destaque` : "")
      + (sel ? ` · selecionado: ${sel.name}` : " · clique num posto para o escolher");
  }

  // ficha do posto escolhido, num cartão ao lado da lista de postos
  function showDpStation(id) {
    $("#dpsclose").hidden = false;
    return showStationIn($("#dpsbody"), id, () => dp.station === id);
  }
  // sem posto escolhido o cartão continua lá (não mexe na grelha), com uma indicação
  function dpStationEmpty() {
    $("#dpsclose").hidden = true;
    $("#dpsbody").innerHTML = `<h3>Ficha do posto</h3>
      <p class="hint">${dp.rows.length ? "Escolha um posto na lista ou no mapa do distrito para ver aqui a ficha." : "Escolha um distrito e depois um posto para ver aqui a ficha."}</p>`;
  }

  // ficha do posto (a mesma da janela) dentro de um cartão; `still()` diz se ainda é o posto pedido
  async function showStationIn(body, id, still) {
    body.innerHTML = `<p class="sub">A carregar…</p>`;
    state.openStationId = id;
    let s;
    try { s = await api(`stations/${id}`); } catch (e) { body.innerHTML = `<p class="error">${esc(e.message)}</p>`; return; }
    if (!still() || !body.isConnected) return;
    body.innerHTML = stationHTML(s, true);
    wireHistory(body, id, s, 30);
  }

  // --- mapa coroplético por distrito
  let choroMap = null, choroLayer = null, choroMe = null, choroFitCode;
  const choroVisible = () => { const el = $("#choromap"); return !!el && el.offsetWidth > 0 && el.offsetHeight > 0; };
  function choroBounds() {   // a freguesia escolhida, o círculo do raio, o distrito escolhido, ou Portugal inteiro
    let b = null;
    if (state.selDistrito && dp.freg) cd.freg?.eachLayer((l) => { if (l.feature.properties.code === dp.freg) b = l.getBounds(); });
    if (!b && raioOn()) b = L.latLng(state.rc.lat, state.rc.lon).toBounds(state.radius * 2000);
    if (!b && state.selDistrito) choroLayer.eachLayer((l) => { if (l.feature.properties.code === state.selDistrito) b = l.getBounds(); });
    return b || choroLayer.getBounds();
  }

  // detalhe do distrito escolhido no mapa de Portugal: freguesias clicáveis e postos com as cores da legenda
  const cd = { freg: null, fregCode: null, dots: null, zoomFreg: undefined };
  async function drawChoroDetail() {
    if (!choroMap || !choroLayer) return;
    if (!cd.dots) {
      choroMap.createPane("cfregs").style.zIndex = 410;   // por cima dos distritos (overlayPane = 400)
      choroMap.createPane("cdots").style.zIndex = 420;    // postos por cima das freguesias
      cd.dots = L.layerGroup().addTo(choroMap);
    }
    // círculo do raio (modo raio): tracejado azul à volta da localização, por baixo dos postos
    if (raioOn()) {
      const ll = [state.rc.lat, state.rc.lon];
      if (!cd.circle) {
        cd.circle = L.circle(ll, { pane: "cfregs", radius: state.radius * 1000, interactive: false,
          color: cssVar("--me"), weight: 2, dashArray: "6 5", fillColor: cssVar("--me"), fillOpacity: 0.07 }).addTo(choroMap);
      }
      cd.circle.setLatLng(ll).setRadius(state.radius * 1000);
    } else if (cd.circle) { cd.circle.remove(); cd.circle = null; }
    const code = state.selDistrito;
    if (!code) {
      cd.freg?.remove();
      Object.assign(cd, { freg: null, fregCode: null, zoomFreg: undefined });
      cd.dots.clearLayers();
      return;
    }
    let fshapes = [];
    try { fshapes = await getFregShapes(code); } catch { /* sem limites: só os postos */ }
    if (state.selDistrito !== code) return;
    if (cd.fregCode !== code) {
      cd.freg?.remove();
      cd.freg = fshapes.length ? fregLayer(fshapes, "cfregs").addTo(choroMap) : null;
      cd.fregCode = code; cd.zoomFreg = undefined;
    }
    cd.freg?.setStyle(fregStyle);
    if (dpReady()) drawStationDots(cd.dots, undefined, "cdots"); else cd.dots.clearLayers();
    if (cd.zoomFreg !== dp.freg) {   // zoom à freguesia escolhida (ou de volta ao distrito)
      const first = cd.zoomFreg === undefined;
      cd.zoomFreg = dp.freg;
      if ((!first || dp.freg) && choroVisible()) choroMap.flyToBounds(choroBounds(), { padding: [12, 12], duration: 0.5 });
    }
  }
  async function drawChoropleth(rows, unit) {
    const { distritos } = await getShapes();
    if (!choroMap) {
      choroMap = L.map("choromap", {
        zoomControl: false, attributionControl: false, dragging: false, scrollWheelZoom: false,
        doubleClickZoom: false, boxZoom: false, keyboard: false, touchZoom: false, zoomSnap: 0.1,
        zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false,
      });
      // escondido (ex.: no separador Mapa) o contentor fica 0×0: enquadrar aí deixa o Leaflet com posição
      // inválida (NaN). Só enquadrar com tamanho; ao voltar a aparecer este observador enquadra de novo.
      new ResizeObserver(() => {
        if (!choroVisible()) return;
        choroMap.invalidateSize({ pan: false });
        if (choroLayer) choroMap.fitBounds(choroBounds(), { padding: [8, 8], animate: false });
      }).observe($("#choromap"));
    }
    const ramp = CHORO[palette()][isDark() ? "dark" : "light"];
    const byCode = Object.fromEntries(rows.map((r) => [r.code, r]));
    const vals = rows.map((r) => +r.avg_price);
    const lo = Math.min(...vals), hi = Math.max(...vals), step = (hi - lo) / ramp.length || 1;
    const bin = (v) => Math.min(ramp.length - 1, Math.floor((v - lo) / step));
    const mine = state.selDistrito;
    if (choroLayer) choroMap.removeLayer(choroLayer);
    choroLayer = L.geoJSON({ type: "FeatureCollection", features: distritos.map((d) => ({
      type: "Feature", properties: { code: d.code, name: d.name }, geometry: d.geometry })) }, {
      style: (f) => {
        const r = byCode[f.properties.code];
        return {
          // o distrito escolhido fica mais claro, para se verem as freguesias e os postos por cima
          fillColor: r ? ramp[bin(+r.avg_price)] : cssVar("--line"), fillOpacity: f.properties.code === mine ? 0.3 : 1,
          color: f.properties.code === mine ? cssVar("--text") : cssVar("--card"),
          weight: f.properties.code === mine ? 2.5 : 1,
        };
      },
      onEachFeature: (f, layer) => {
        const r = byCode[f.properties.code];
        layer.bindTooltip(() => r
          ? `<b>${esc(f.properties.name)}</b><br>Média: ${fmtPrice(r.avg_price, unit)}<br>Mínimo: ${fmtPrice(r.min_price, unit)}<br>${r.stations} postos`
          : `<b>${esc(f.properties.name)}</b><br>Sem dados`, { sticky: true, className: "chorotip" });
        layer.on("mouseover", () => layer.setStyle({ weight: 2.5, color: cssVar("--text") }));
        layer.on("mouseout", () => choroLayer.resetStyle(layer));
        // clicar no distrito já selecionado limpa a seleção e volta a mostrar o país todo
        layer.on("click", (e) => {
          dp.mode = "distrito";   // escolher um distrito volta a mostrar o distrito inteiro
          if (f.properties.code === state.selDistrito) { state.selDistrito = null; loadStats(); }
          else setLocation(e.latlng.lat, e.latlng.lng, "mapa");
        });
      },
    }).addTo(choroMap);
    // zoom ao distrito escolhido (animado quando a escolha muda); sem distrito, Portugal inteiro
    const code = state.selDistrito || null, changed = choroFitCode !== undefined && choroFitCode !== code;
    choroFitCode = code;
    const fit = (anim) => {
      if (!choroVisible()) return;   // escondido: o ResizeObserver enquadra quando voltar a aparecer
      choroMap.invalidateSize({ pan: false });
      if (anim) choroMap.flyToBounds(choroBounds(), { padding: [12, 12], duration: 0.6 });
      else choroMap.fitBounds(choroBounds(), { padding: [8, 8], animate: false });
    };
    fit(changed);
    if (!changed) requestAnimationFrame(() => requestAnimationFrame(() => fit(false)));
    if (choroMe) { choroMap.removeLayer(choroMe); choroMe = null; }
    if (state.lat != null) {
      choroMe = L.circleMarker([state.lat, state.lon], { radius: 6, color: "#fff", weight: 2, fillColor: cssVar("--me"), fillOpacity: 1, interactive: false }).addTo(choroMap);
    }
    const leg = $("#choroleg");
    const ico = (id, cls, label) => `<svg class="i legico ${cls}" role="img" aria-label="${label}"><title>${label}</title><use href="#${id}"/></svg>`;
    leg.innerHTML = ico("i-down", "p-cheap", "Mais barato") + ramp.map((c, i) => `<span class="sw" title="${fmtPrice(lo + step * i)} – ${fmtPrice(lo + step * (i + 1))}"><i></i>${nf(conv(lo + step * i), 3)}</span>`).join("") + ico("i-up", "p-dear", "Mais caro");
    leg.querySelectorAll(".sw i").forEach((el, i) => { el.style.background = ramp[i]; });
    renderChoroLegend();   // com distrito escolhido, a legenda passa a mostrar os preços dos postos dele
    drawChoroDetail().catch((e) => console.error("mapa de Portugal:", e));
  }

  // ------------------------------------------------------------ ficha do posto
  // No mapa: cartão à esquerda + zoom ao posto (e regresso ao zoom anterior ao fechar).
  // Nas estatísticas: janela (dialog).
  const stationCharts = new WeakMap();
  let prevView = null, focusMarker = null;

  function openStation(id) {
    if (state.view === "mapa") return openStationCard(id);
    return openStationModal(id);
  }

  async function openStationModal(id) {
    state.openStationId = id;
    const dlg = $("#station"), body = $("#stationbody");
    if (!dlg.open) { body.innerHTML = `<p class="sub">A carregar…</p>`; dlg.showModal(); }
    let s;
    try { s = await api(`stations/${id}`); } catch (e) { body.innerHTML = `<p class="error">${esc(e.message)}</p>`; return; }
    if (state.openStationId !== id) return;
    body.innerHTML = stationHTML(s, false);
    wireHistory(body, id, s, 90);
  }

  async function openStationCard(id, { refocus = true } = {}) {
    state.openStationId = id;
    const card = $("#stationcard"), body = $("#scbody");
    if (!prevView) prevView = { center: map.getCenter(), zoom: map.getZoom() };
    const row = state.mapRows.find((r) => r.id === id);
    const wasHidden = card.hidden;
    card.hidden = false;
    $("#view-mapa").classList.add("card-open");
    if (refocus) { body.innerHTML = `<p class="sub">A carregar…</p>`; card.scrollTop = 0; }
    if (row && refocus) focusOn(row.lat, row.lon, wasHidden);
    let s;
    try { s = await api(`stations/${id}`); } catch (e) { body.innerHTML = `<p class="error">${esc(e.message)}</p>`; return; }
    if (state.openStationId !== id) return;
    if (!row && refocus) focusOn(+s.lat, +s.lon, wasHidden);
    body.innerHTML = stationHTML(s, true);
    wireHistory(body, id, s, 30);
  }

  function closeStationCard(flyBack = true) {
    const card = $("#stationcard");
    if (card.hidden) return;
    card.hidden = true;
    $("#view-mapa").classList.remove("card-open");
    $("#scbody").innerHTML = "";
    state.openStationId = null;
    if (focusMarker) { map.removeLayer(focusMarker); focusMarker = null; }
    if (prevView && flyBack) map.flyTo(prevView.center, prevView.zoom, { duration: 0.7 });
    prevView = null;
  }

  // Centra o posto na parte do mapa que não está tapada pelos painéis
  function focusOn(lat, lon) {
    const z = Math.max(map.getZoom(), 16);
    const size = map.getSize();
    let offset;
    if (window.matchMedia("(max-width: 760px)").matches) {
      offset = L.point(0, -Math.min(size.y * 0.62, size.y * 0.55) / 2);
    } else {
      const mr = $("#map").getBoundingClientRect();
      const left = $("#panel").hidden ? 0 : $(".leftcol").getBoundingClientRect().right - mr.left;
      const right = mr.right - $(".rightcol").getBoundingClientRect().left;
      offset = L.point((left - right) / 2, 0);
    }
    const center = map.unproject(map.project([lat, lon], z).subtract(offset), z);
    map.flyTo(center, z, { duration: 0.7 });
    if (focusMarker) map.removeLayer(focusMarker);
    focusMarker = L.circleMarker([lat, lon], {
      radius: 14, color: cssVar("--accent"), weight: 3, fill: false, interactive: false,
    }).addTo(map);
  }

  function stationHTML(s, compact) {
    const d = s.details || {};
    const addr = [s.address, [s.postal_code, s.locality].filter(Boolean).join(" ")].filter(Boolean).join(", ");
    const area = [s.freguesia, s.concelho, s.distrito].filter(Boolean).join(" · ");
    const cur = s.prices.find((p) => p.fuel_id === state.fuel);
    const prices = s.prices.map((p) => {
      const diff = p.national_avg != null ? +p.price - +p.national_avg : null;
      const diffTxt = diff == null ? "" : `<span class="${diff <= 0 ? "p-cheap" : "p-dear"}">${fmtCents(diff)}</span>`;
      const stale = daysOld(p.price_date) > 7;
      return `<tr><td>${esc(p.fuel)}</td><td class="num"><b>${fmtPrice(p.price, p.unit)}</b></td>
        <td class="num">${diffTxt}</td><td class="num ${stale ? "stale" : ""}">${esc(fmtDate(p.price_date, !compact))}</td></tr>`;
    }).join("");
    const hLabels = { DiasUteis: "Dias úteis", Sabado: "Sábado", Domingo: "Domingo", Feriado: "Feriados" };
    const hours = d.horario ? Object.entries(hLabels).filter(([k]) => d.horario[k]).map(([k, l]) => `<dt>${l}</dt><dd>${esc(d.horario[k])}</dd>`).join("") : "";
    const chips = (arr) => (arr || []).filter(Boolean).map((x) => `<span class="mchip">${esc(x)}</span>`).join("");
    const fuelOpts = s.prices.map((p) => `<option value="${p.fuel_id}"${p.fuel_id === state.fuel ? " selected" : ""}>${esc(p.fuel)}</option>`).join("");
    const bigPrice = compact && cur ? `<div class="sc-price"><span class="big ${cur.national_avg != null && +cur.price <= +cur.national_avg ? "p-cheap" : "p-dear"}">${fmtPrice(cur.price, cur.unit)}</span>
      <span class="lbl">${esc(cur.fuel)} · ${esc(fmtDate(cur.price_date))}</span></div>` : "";
    return `
      <h2><a class="gmlink" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=${+s.lat},${+s.lon}"
        title="Como chegar (Google Maps)"><svg class="gmico" aria-hidden="true"><use href="#i-gmaps"/></svg><span>${esc(s.name)}</span></a></h2>
      ${favBtnHTML(+s.id)}
      <div class="sub">${esc(s.brand || "")}${s.station_type ? " · " + esc(s.station_type) : ""}</div>
      <div class="sub">${esc(addr)}</div>
      <div class="sub">${esc(area)}${d.sentido ? " · Sentido: " + esc(d.sentido) : ""}</div>
      ${bigPrice}
      ${s.prices.length ? `<div class="sc-metric" data-wk>A calcular o dia da semana mais barato neste posto…</div>` : ""}      <h3>Preços atuais</h3>
      <div class="tablewrap"><table class="pricetable"><thead><tr><th>Combustível</th><th class="num">Preço</th><th class="num">vs. média</th><th class="num">Atualizado</th></tr></thead>
      <tbody>${prices || `<tr><td colspan="4">Sem preços.</td></tr>`}</tbody></table></div>
      ${s.prices.length ? `<div class="charthead"><h3>Histórico de preços</h3>
        <select class="hfuel" aria-label="Combustível">${fuelOpts}</select>
        <select class="hdays" aria-label="Período"><option value="30">30 dias</option><option value="90">90 dias</option><option value="365">1 ano</option><option value="3650">Tudo</option></select></div>
        <div class="chartbox"><canvas class="hchart"></canvas></div>` : ""}
      ${hours ? `<h3>Horário</h3><dl class="hours">${hours}</dl>` : ""}
      ${d.servicos?.length ? `<h3>Serviços</h3><div class="mchips">${chips(d.servicos)}</div>` : ""}
      ${d.pagamentos?.length ? `<h3>Meios de pagamento</h3><div class="mchips">${chips(d.pagamentos)}</div>` : ""}
      ${d.observacoes && d.observacoes !== "-" ? `<h3>Observações</h3><p class="sub">${esc(d.observacoes)}</p>` : ""}`;
  }

  async function loadStationWeekday(container, id, fuel) {
    const el = container.querySelector("[data-wk]");
    if (!el) return;
    let w;
    try { w = await api(`stations/${id}/weekday`, { fuel }); } catch { el.hidden = true; return; }
    if (!el.isConnected) return;
    const fname = esc(state.fuelNames[fuel] || "");
    if (!w.enough) {
      el.innerHTML = `📅 Dia mais barato neste posto (${fname}): <i>a recolher dados — ${w.days_covered} de ${w.min_days} dias de histórico</i>.`;
    } else {
      el.innerHTML = `📅 Dia mais barato neste posto (${fname}): <b>${esc(w.cheapest.name)}</b> (${fmtCents(w.cheapest.dev_cents / 100, true, 2)} face à média da semana); mais caro: ${esc(w.dearest.name)}.`;
    }
  }

  function wireHistory(container, id, s, days) {
    if (!s.prices.length) return;
    const fSel = container.querySelector(".hfuel"), dSel = container.querySelector(".hdays");
    if (!s.prices.some((p) => p.fuel_id === state.fuel)) fSel.value = s.prices[0].fuel_id;
    dSel.value = String(days);
    const load = () => drawHistory(container, id, +fSel.value, +dSel.value);
    loadStationWeekday(container, id, +fSel.value);
    fSel.addEventListener("change", () => loadStationWeekday(container, id, +fSel.value));
    fSel.addEventListener("change", load);
    dSel.addEventListener("change", load);
    load();
  }

  async function drawHistory(container, id, fuel, days) {
    const [hist, nat] = await Promise.all([
      api(`stations/${id}/history`, { fuel, days }),
      api("stats/official", { fuels: fuel, group: "d", days: Math.max(days, 7) }),
    ]);
    const canvas = container.querySelector(".hchart");
    if (!canvas || !canvas.isConnected || state.openStationId !== id) return;
    const pts = hist.map((h) => ({ x: parseDate(h.price_date).getTime(), y: conv(+h.price) }));
    if (pts.length) pts.push({ x: Date.now(), y: pts[pts.length - 1].y });
    const natPts = nat.map((n) => ({ x: dayTs(n.day), y: conv(+n.avg_price) }));
    const text = cssVar("--muted"), line = cssVar("--line"), cFuel = cssVar("--s-fuel");
    stationCharts.get(container)?.destroy();
    stationCharts.set(container, new Chart(canvas, {
      type: "line",
      data: { datasets: [
        { label: "Este posto", data: pts, stepped: "before", borderColor: cFuel, backgroundColor: cFuel, pointRadius: 2, borderWidth: 2 },
        { label: "Média nacional (DGEG)", data: natPts, borderColor: text, backgroundColor: text, borderDash: [4, 4], pointRadius: 0, borderWidth: 1.5 },
      ] },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false, parsing: false,
        interaction: { mode: "nearest", intersect: false },
        scales: {
          x: { type: "linear", grid: { display: false }, ticks: { color: text, maxTicksLimit: 5, callback: timeTicks(days) } },
          y: { grid: { color: line }, ticks: { color: text, callback: (v) => `${nf(v, 2)} ${sym()}` } },
        },
        plugins: {
          legend: { labels: { color: text, boxWidth: 10, font: { size: 11 } } },
          tooltip: { callbacks: {
            title: (items) => new Date(items[0].parsed.x).toLocaleString("pt-PT", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }),
            label: (c) => `${c.dataset.label}: ${nf(c.parsed.y, 3)} ${sym()}`,
          } },
        },
      },
    }));
  }

  // ------------------------------------------------------------ ⟳ pedir uma recolha nova
  // O servidor deixa um sinal ao coletor; aqui espera-se que a hora da última recolha mude e recarrega-se a página
  // (a vista fica no endereço e as escolhas no browser, por isso volta tudo como estava, com os preços novos).
  async function requestRefresh() {
    const btn = $("#refreshbtn");
    if (btn.classList.contains("spin")) return;
    const stop = (msg) => {
      btn.classList.remove("spin"); btn.disabled = false;
      btn.title = msg || "Atualizar preços agora (recolha nova da DGEG)";
      updateStamp();
      if (msg) { $("#updated").textContent = msg; setTimeout(updateStamp, 6000); }
    };
    btn.classList.add("spin"); btn.disabled = true; btn.title = "A atualizar…";
    $("#updated").textContent = "A atualizar…";
    const before = state.lastUpdate;
    let status;
    try {
      const res = await fetch("/api/refresh", { method: "POST", headers: { Accept: "application/json", "X-Client-Id": clientId } });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.detail || `Erro ${res.status}`);
      status = body.status;
    } catch (e) {
      stop(`Não foi possível atualizar: ${e.message}`);
      return;
    }
    // espera até 3 min pela recolha (os preços ficam gravados ~10 s depois de começar)
    const until = Date.now() + 180000;
    while (Date.now() < until) {
      try {
        const m = await api("meta", {}, { fresh: true });
        if (m.last_update && m.last_update !== before) { location.reload(); return; }
        if (status === "recent") { stop("Os preços já estão atualizados"); return; }
      } catch { /* tenta outra vez */ }
      await new Promise((r) => setTimeout(r, 4000));
    }
    stop("A recolha está a demorar — tente daqui a pouco");
  }

  // ------------------------------------------------------------ favoritos
  // Guardados só neste browser (localStorage), até 30 postos.
  const FAV_MAX = 30;
  const favIds = () => {
    const v = store.get("favs", []);
    return Array.isArray(v) ? v.filter((x) => Number.isInteger(x) && x > 0).slice(0, FAV_MAX) : [];
  };
  const isFav = (id) => favIds().includes(id);
  state.favDays = 30;
  // "Costumo meter": em valor (€/$) ou em litros; cada modo guarda o seu número
  const okAmt = (v, d) => (+v > 0 && +v <= 1000 ? +v : d);
  state.favMode = store.get("favMode", "eur") === "L" ? "L" : "eur";
  state.favAmt = okAmt(store.get("favAmt", 50), 50);
  state.favL = okAmt(store.get("favL", 40), 40);
  const favQty = () => (state.favMode === "L" ? state.favL : state.favAmt);
  let favSeq = 0, favSearchSeq = 0;

  function favBtnHTML(id) {
    const on = isFav(id);
    return `<button type="button" class="favbtn${on ? " on" : ""}" data-fav="${id}" aria-pressed="${on}"
      title="${on ? "Remover dos favoritos" : "Adicionar aos favoritos"}"><svg class="i"><use href="#i-star${on ? "-fill" : ""}"/></svg>
      <span>${on ? "Nos favoritos" : "Adicionar aos favoritos"}</span></button>`;
  }

  function toggleFav(id) {
    const f = favIds();
    if (!f.includes(id) && f.length >= FAV_MAX) { alert(`Pode ter até ${FAV_MAX} postos favoritos.`); return; }
    store.set("favs", f.includes(id) ? f.filter((x) => x !== id) : [...f, id]);
    $$(".favbtn[data-fav]").forEach((b) => { b.outerHTML = favBtnHTML(+b.dataset.fav); });
    if (state.view === "favoritos") loadFavs();
  }

  function bindFavs() {
    // ☆ nas fichas e ✕ na tabela (o HTML é refeito, por isso a escuta é no documento)
    document.addEventListener("click", (e) => {
      const b = e.target.closest("[data-fav]");
      if (!b) return;
      e.preventDefault();
      toggleFav(+b.dataset.fav);
    });
    $("#favtable").addEventListener("click", (e) => {
      const b = e.target.closest("[data-open]");
      if (b) openStation(+b.dataset.open);
    });
    const amt = $("#favamt");
    const syncMode = () => {
      amt.value = favQty();
      amt.setAttribute("aria-label", state.favMode === "L" ? "Litros que costuma meter" : "Valor que costuma meter");
      $$("#favmode button").forEach((b) => {
        const on = b.dataset.mode === state.favMode;
        b.classList.toggle("active", on); b.setAttribute("aria-pressed", String(on));
      });
    };
    syncMode();
    amt.addEventListener("input", () => {
      const v = parseFloat(String(amt.value).replace(",", "."));
      if (!(v > 0 && v <= 1000)) return;
      if (state.favMode === "L") { state.favL = v; store.set("favL", v); } else { state.favAmt = v; store.set("favAmt", v); }
      renderFavs();
    });
    $$("#favmode button").forEach((b) => b.addEventListener("click", () => {
      state.favMode = b.dataset.mode === "L" ? "L" : "eur";
      store.set("favMode", state.favMode);
      syncMode(); renderFavs();
    }));
    $$("#favrange button").forEach((b) => b.addEventListener("click", () => {
      state.favDays = +b.dataset.days; segActive("#favrange", b); loadFavs();
    }));
    // pesquisa para adicionar postos
    const q = $("#favq"), res = $("#favres");
    const hide = () => { res.hidden = true; $(".favsearch").setAttribute("aria-expanded", "false"); };
    q.addEventListener("input", debounce(() => favSearch(q.value.trim()), 200));
    q.addEventListener("keydown", (e) => {
      const items = [...res.querySelectorAll("li[data-id]")];
      if (e.key === "Escape") { hide(); return; }
      if (!items.length || res.hidden) return;
      let i = items.findIndex((li) => li.classList.contains("sel"));
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        i = e.key === "ArrowDown" ? Math.min(items.length - 1, i + 1) : Math.max(0, i - 1);
        items.forEach((li, k) => li.classList.toggle("sel", k === i));
        items[i].scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter") {
        e.preventDefault();
        (items[i] || items[0]).click();
      }
    });
    q.addEventListener("blur", () => setTimeout(hide, 150));
    res.addEventListener("click", (e) => {
      const li = e.target.closest("li[data-id]");
      if (!li) return;
      const id = +li.dataset.id;
      if (!isFav(id)) toggleFav(id);
      q.value = ""; hide();
    });
  }

  async function favSearch(text) {
    const res = $("#favres"), seq = ++favSearchSeq;
    if (text.length < 2) { res.hidden = true; return; }
    let rows;
    try { rows = await api("stations/search", { q: text, fuel: state.fuel, limit: 12 }); } catch { return; }
    if (seq !== favSearchSeq) return;
    const unit = state.fuelUnits[state.fuel];
    res.innerHTML = rows.length ? rows.map((r) => {
      const on = isFav(r.id);
      return `<li role="option" data-id="${r.id}" tabindex="-1">
        <span class="ptype">${on ? "★ favorito" : esc(r.brand || "posto")}</span>
        <span><div class="pname">${esc(r.name)}</div><div class="pctx">${esc([r.locality, r.concelho].filter(Boolean).join(" · "))}${r.price != null ? " · " + fmtPrice(r.price, unit) : ""}</div></span></li>`;
    }).join("") : `<li class="none">Nenhum posto encontrado.</li>`;
    res.hidden = false;
    $(".favsearch").setAttribute("aria-expanded", "true");
  }

  async function loadFavs() {
    const ids = favIds(), seq = ++favSeq;
    if (!ids.length) { state.fav = null; renderFavs(); return; }
    if (!state.fav) $("#favhint").textContent = "A carregar…";
    try {
      const params = { ids: ids.join(","), fuel: state.fuel };
      const [cmp, hist] = await Promise.all([
        api("stations/compare", params),
        api("stations/compare/history", { ...params, days: state.favDays }),
      ]);
      if (seq !== favSeq) return;
      state.fav = { ids, cmp, hist };
    } catch (e) {
      if (seq === favSeq) $("#favtable").innerHTML = `<p class="error">${esc(e.message)}</p>`;
      return;
    }
    renderFavs();
  }

  // cor fixa por favorito (ordem em que foi adicionado), para a tabela e o gráfico baterem certo
  const favColor = (id) => {
    const pal = CAT[isDark() ? "dark" : "light"];
    return pal[Math.max(0, favIds().indexOf(id)) % pal.length];
  };

  function renderFavs() {
    const fname = state.fuelNames[state.fuel] || "";
    const unit = state.fuelUnits[state.fuel];
    $("#favtitle").textContent = fname ? `Comparação — ${fname}` : "Comparação";
    const modeL = state.favMode === "L";
    $("#favamtsym").textContent = modeL ? "L" : sym();
    const ids = favIds();
    if (!ids.length || !state.fav) {
      $("#favhint").textContent = "";
      $("#favtable").innerHTML = `<div class="favempty"><svg class="i"><use href="#i-star"/></svg>
        <p><b>Ainda não tem postos favoritos.</b></p>
        <p class="muted">Procure acima os postos onde costuma abastecer, ou abra a ficha de um posto (no mapa ou nas estatísticas) e toque em <b>☆ Adicionar aos favoritos</b>.</p></div>`;
      $("#favchartbox").hidden = true;
      charts.fav?.destroy(); charts.fav = null;
      return;
    }
    const byId = new Map(state.fav.cmp.stations.map((s) => [s.id, s]));
    const list = ids.map((id) => byId.get(id)).filter(Boolean);
    const priced = list.filter((s) => s.price != null).sort((a, b) => a.price - b.price);
    const without = list.filter((s) => s.price == null);
    const cheap = priced[0], dear = priced[priced.length - 1];
    const money = (v) => `${nf(v, 2)} ${sym()}`;
    const qty = favQty();
    // modo Valor: quantos litros dá o mesmo dinheiro; poupança = o que custam nele os litros que o mais caro daria.
    // modo Litros: quanto custam esses litros; poupança = diferença para o mais caro.
    const litres = (s) => (modeL ? qty : qty / conv(+s.price));
    const cost = (s) => (modeL ? qty * conv(+s.price) : qty);
    const save = (s) => (modeL ? cost(dear) - cost(s) : qty - litres(dear) * conv(+s.price));
    const qtyTxt = modeL ? `${nf(qty, qty % 1 ? 1 : 0)} L` : money(qty);

    // resumo
    if (priced.length >= 2 && +dear.price > +cheap.price) {
      $("#favhint").innerHTML = modeL
        ? `Para <b>${qtyTxt}</b> de ${esc(fname)}, no <b>${esc(cheap.name)}</b> paga <b>${money(cost(cheap))}</b> e no ${esc(dear.name)} ${money(cost(dear))}
           — poupa <b class="p-cheap">${money(save(cheap))}</b> por abastecimento.`
        : `Com <b>${qtyTxt}</b> de ${esc(fname)}, no <b>${esc(cheap.name)}</b> recebe <b>${nf(litres(cheap) - litres(dear), 2)} L a mais</b>
           do que no ${esc(dear.name)} — para os mesmos litros, poupa <b class="p-cheap">${money(save(cheap))}</b> por abastecimento.`;
    } else if (priced.length >= 2) {
      $("#favhint").textContent = `Todos os favoritos têm o mesmo preço de ${fname}.`;
    } else {
      $("#favhint").textContent = priced.length ? "Adicione mais postos para os comparar." : `Nenhum dos favoritos vende ${fname}.`;
    }

    const nat = state.fav.cmp.national_avg;
    const row = (s, i) => {
      const diff = +s.price - +cheap.price;
      const vsNat = nat != null ? +s.price - +nat : null;
      const stale = daysOld(s.price_date) > 7;
      return `<tr class="${i === 0 && priced.length > 1 ? "best" : ""}">
        <td class="favrank"><span class="dot" style="background:${favColor(s.id)}"></span>${i + 1}</td>
        <td><button type="button" class="linkbtn" data-open="${s.id}">${esc(s.name)}</button>
          <div class="tsub">${esc([s.brand, s.locality || s.concelho].filter(Boolean).join(" · "))}</div></td>
        <td class="num"><b>${fmtPrice(s.price, unit)}</b>${vsNat != null ? `<div class="tsub ${vsNat <= 0 ? "p-cheap" : "p-dear"}">${fmtCents(vsNat)} vs. média</div>` : ""}</td>
        <td class="num">${i === 0 ? `<span class="p-cheap">mais barato</span>` : `<span class="p-dear">${fmtCents(diff)}/L</span>`}</td>
        <td class="num">${modeL
          ? `<b>${money(cost(s))}</b>${s !== cheap && priced.length > 1 ? `<div class="tsub p-dear">+${money(cost(s) - cost(cheap))}</div>` : ""}`
          : `<b>${nf(litres(s), 2)} L</b>${s !== dear && priced.length > 1 ? `<div class="tsub p-cheap">+${nf(litres(s) - litres(dear), 2)} L</div>` : ""}`}</td>
        <td class="num">${s === dear || priced.length < 2 || save(s) < 0.005 ? "—" : `<b class="p-cheap">${money(save(s))}</b>`}</td>
        <td class="num ${stale ? "stale" : ""}">${esc(fmtDate(s.price_date))}</td>
        <td class="num"><button type="button" class="iconbtn favdel" data-fav="${s.id}" aria-label="Remover ${esc(s.name)} dos favoritos" title="Remover dos favoritos"><svg class="i"><use href="#i-close"/></svg></button></td>
      </tr>`;
    };
    const rowNo = (s) => `<tr class="nofuel">
        <td class="favrank"><span class="dot" style="background:${favColor(s.id)}"></span>—</td>
        <td><button type="button" class="linkbtn" data-open="${s.id}">${esc(s.name)}</button>
          <div class="tsub">${esc([s.brand, s.locality || s.concelho].filter(Boolean).join(" · "))}</div></td>
        <td class="num muted" colspan="5">Não vende ${esc(fname)}</td>
        <td class="num"><button type="button" class="iconbtn favdel" data-fav="${s.id}" aria-label="Remover ${esc(s.name)} dos favoritos" title="Remover dos favoritos"><svg class="i"><use href="#i-close"/></svg></button></td>
      </tr>`;
    $("#favtable").innerHTML = `<div class="tablewrap"><table class="pricetable favtbl">
      <thead><tr><th>#</th><th>Posto</th><th class="num">Preço</th><th class="num">vs. mais barato</th>
        <th class="num">${modeL ? `Custo de ${qtyTxt}` : `Litros com ${qtyTxt}`}</th><th class="num">Poupança vs. mais caro</th><th class="num">Atualizado</th><th></th></tr></thead>
      <tbody>${priced.map(row).join("")}${without.map(rowNo).join("")}</tbody></table></div>`;
    drawFavChart(list);
  }

  function drawFavChart(list) {
    const box = $("#favchartbox");
    const byStation = new Map();
    for (const h of state.fav.hist) {
      if (!byStation.has(h.station_id)) byStation.set(h.station_id, []);
      byStation.get(h.station_id).push({ x: parseDate(h.price_date).getTime(), y: conv(+h.price) });
    }
    // postos com o mesmo preço ficam com linhas sobrepostas: cada uma tem espessura e tracejado próprios
    // (a primeira mais grossa por baixo, as seguintes mais finas e tracejadas por cima), para se verem todas
    const DASHES = [[], [10, 6], [3, 4], [14, 4, 3, 4], [6, 3]];
    const datasets = list.filter((s) => byStation.get(s.id)?.length).map((s, i) => {
      const pts = byStation.get(s.id);
      const n = pts.length;
      pts.push({ x: Date.now(), y: pts[n - 1].y });   // a linha vai até hoje
      const c = favColor(s.id);
      return {
        label: s.name, data: pts, stepped: "before", borderColor: c, backgroundColor: c,
        borderWidth: Math.max(2, 6 - 1.5 * i), borderDash: DASHES[i % DASHES.length],
        pointRadius: pts.map((_, k) => (k < n ? 3.5 : 0)), pointHoverRadius: 5,   // ponto = mudança de preço
        order: -i,   // as linhas seguintes desenham-se por cima
      };
    });
    box.hidden = !datasets.length;
    charts.fav?.destroy(); charts.fav = null;
    if (!datasets.length) return;
    const text = cssVar("--muted"), line = cssVar("--line");
    charts.fav = new Chart($("#favchart"), {
      type: "line",
      data: { datasets },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false, parsing: false,
        interaction: { mode: "nearest", axis: "x", intersect: false },
        scales: {
          x: { type: "linear", grid: { display: false }, ticks: { color: text, maxTicksLimit: 6, callback: timeTicks(state.favDays) } },
          y: { grid: { color: line }, ticks: { color: text, callback: (v) => `${nf(v, 3)} ${sym()}` } },
        },
        plugins: {
          // legenda com o traço de cada linha (cor + tracejado), como no gráfico
          // (o `order` das linhas muda o desenho; a legenda e a tooltip mantêm a ordem dos favoritos)
          legend: { labels: { color: text, font: { size: 11 }, usePointStyle: true, pointStyle: "line", pointStyleWidth: 34,
            sort: (a, b) => a.datasetIndex - b.datasetIndex } },
          tooltip: { itemSort: (a, b) => a.datasetIndex - b.datasetIndex, callbacks: {
            title: (items) => new Date(items[0].parsed.x).toLocaleString("pt-PT", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }),
            label: (c) => `${c.dataset.label}: ${nf(c.parsed.y, 3)} ${sym()}`,
          } },
        },
      },
    });
  }

  init().catch((e) => {
    console.error(e);
    $("#results").innerHTML = `<li class="error">Não foi possível carregar os dados: ${esc(e.message)}</li>`;
  });
})();
