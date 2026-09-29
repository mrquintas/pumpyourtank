# PumpYourTank

Consulta de preços de combustíveis em Portugal Continental, com histórico.
Fonte: API pública da DGEG (precoscombustiveis.dgeg.gov.pt). Limites administrativos: CAOP 2025 (DGT).

## Arquitetura (Docker Compose)

| Serviço     | Função                                              | Redes                 |
|-------------|-----------------------------------------------------|-----------------------|
| `db`        | PostgreSQL 16 + PostGIS                              | db_net (interna)      |
| `collector` | Recolhe preços de hora a hora (utilizador `pmt_writer`) | db_net, egress     |
| `api`       | FastAPI só de leitura (utilizador `pmt_reader`)      | db_net, web_net (internas) |
| `caddy`     | Site estático + proxy `/api` + HTTPS automático       | web_net, egress, portas 80/443 |

Tabelas principais: `stations`, `current_prices`, `price_history` (uma linha por cada
atualização de preço), `daily_stats`, `freguesias` (polígonos CAOP), `map_shapes`
(contornos simplificados), `official_daily_avg` (preço médio diário oficial DGEG desde 2015)
e `market_daily` (Brent em USD/barril — Yahoo Finance BZ=F, com FRED como alternativa —
e câmbio EUR/USD do BCE). O coletor atualiza tudo de hora a hora.

Frontend (`web/`): HTML/CSS/JS sem build; Leaflet e Chart.js alojados em `web/vendor/`.
Ao alterar `app.js`/`app.css`, atualizar o `?v=` em `index.html` (cache de 7 dias).

## Operações

```bash
cd ~/pumpmytank
docker compose ps                      # estado
docker compose logs -f collector       # logs da recolha
docker compose up -d --build           # aplicar alterações
docker compose run --rm collector python collector.py --once   # recolha manual
./scripts/load_caop.sh                 # reimportar freguesias (nova CAOP)
./scripts/backup.sh                    # backup manual (cron diário às 03:30)
```

Restaurar backup:
```bash
docker compose exec -T db sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists' < backups/<ficheiro>.dump
```

## Ativar domínio + HTTPS

1. No portal Azure: IP público da VM → Configuration → DNS name label = `pumpmytank`.
2. No NSG da VM: permitir entrada TCP 80 e 443 (e UDP 443).
3. Em `.env`: `SITE_ADDRESS=pumpmytank.<regiao>.cloudapp.azure.com`
4. `docker compose up -d caddy` — o certificado Let's Encrypt é obtido automaticamente.

## Segurança

- BD sem portas expostas, em rede interna sem internet; autenticação SCRAM.
- Utilizadores com privilégio mínimo; `pmt_reader` read-only com `statement_timeout`.
- Contentores sem root (app), `read_only`, `cap_drop: ALL`, `no-new-privileges`, limites de memória.
- API: validação de parâmetros, queries parametrizadas, rate limit por IP, sem docs/CORS, erros genéricos.
- Caddy: só GET/HEAD, CSP restritiva, HSTS, X-Frame-Options, sem dependências de CDN.
- Host: ufw (22/80/443), unattended-upgrades, segredos em `.env` (600), backups diários.
