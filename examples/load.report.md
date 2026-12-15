# logs2k6 load model

- Basis: **peak**, 2026-11-24T14:00 UTC (peak hour)
- Calls in the period: 84327; total RPS in production: 23.42
- Scale: 0.1 → test duration 5m per scenario
- **Active scenarios reproduce 94% of the traffic mix** in the period (8 of 11 generated endpoint(s), 2.22 rps in the test). That is a share of calls, not a sample size: in 5m the test sends about 665 requests, the rarest active endpoint (GET /api/v1/orders/{id}) about 10.
- Latency target: **none set**. The run fails only on errors (`http_req_failed` ≥ 1 %); add a target with `--p95 <ms>` or the commented line in the script.
- Script: `load.js` — run with `BASE_URL=https://staging.example.test k6 run load.js`

## Mix

| Endpoint | Share | RPS at basis | RPS in test | k6 rate | Status |
|---|---:|---:|---:|---|---|
| GET /api/v1/products | 35% | 8.23 | 0.82 | 49/1m | active |
| GET /api/v1/products/{id} | 23% | 5.50 | 0.55 | 33/1m | active |
| GET /api/v1/users/me | 12% | 2.92 | 0.30 | 18/1m | active |
| GET /api/v1/cart | 10% | 2.43 | 0.25 | 15/1m | active |
| GET /api/v1/categories | 5.8% | 1.36 | 0.13 | 8/1m | active |
| GET /api/v1/products/{id}/reviews | 3.8% | 0.90 | 0.083 | 5/1m | active |
| POST /api/v1/cart/items | 3.2% | 0.75 | 0.083 | 5/1m | disabled (write) |
| GET /api/v1/orders | 1.8% | 0.43 | 0.050 | 3/1m | active |
| GET /api/v1/orders/{id} | 1.4% | 0.34 | 0.033 | 2/1m | active |
| DELETE /api/v1/cart/items/{itemId} | 0.63% | 0.15 | 0.015 | 53/1h | disabled (write) |
| POST /api/v1/orders | 0.63% | 0.15 | 0.015 | 53/1h | disabled (write) |

## Not in the script

| Endpoint | Share | Reason |
|---|---:|---|
| POST /api/v1/payments | 0.48% | share below 0.5% |
| GET /api/v1/search | 0.43% | share below 0.5% |
| HEAD /health | 0.18% | share below 0.5% |
| PATCH /api/v1/users/me | 0.06% | share below 0.5% |
| GET /api/v1/legacy/catalog | 0.02% | share below 0.5% |

## Notes

- short history: the hourly data covers 48 h on 2 day(s), so the peak rests on a single hour out of 48. Prefer 3 or more days of hourly data, or average the busiest hours with --peak-window (e.g. 3).

## Before you run

- Point `BASE_URL` at a test or staging environment, never production.
- Replace path parameter placeholders (`PARAMS` in the script) with IDs that exist there.
- Decide on a latency target and set it with `--p95 <ms>`; without one, a slow but error-free run passes.
- Writes are disabled unless generated with `--include-writes`; give them a real request body first.
