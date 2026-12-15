# logs2k6

[![Tests status](https://github.com/talikbaku/logs2k6/actions/workflows/test.yml/badge.svg)](https://github.com/talikbaku/logs2k6/actions/workflows/test.yml)
[![npm version](https://img.shields.io/npm/v/logs2k6)](https://www.npmjs.com/package/logs2k6)
![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)
[![Sponsor](https://img.shields.io/badge/sponsor-%E2%99%A5-db61a2)](https://github.com/sponsors/talikbaku)

**Turn real production traffic into a readable k6 load test you can commit** — with the real endpoint mix and the real peak-hour rate, so you test the load your users actually create instead of a guessed model.

**Website:** [talik.dev/logs2k6](https://talik.dev/logs2k6/)

For QA and performance engineers who already have API logs or traffic stats. logs2k6 reads a usage table (requests per endpoint per hour), finds the busiest hour, and writes:

- `load.js` — a plain k6 script: one `constant-arrival-rate` scenario per endpoint, at its share of the peak, scaled to your test environment (or stepped load with `--steps`);
- `load.report.md` — the mix: endpoint, share, RPS at peak, RPS in the test, what was left out and why, and endpoints that get too few requests to measure.

logs2k6 itself has no dependencies and works offline. It reads only aggregated counts (method + templated path + hour) — never raw logs — and the generated script contains no host from your logs. Needs Node 20+ (22 or 24 recommended) and [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/) to run the result.

> **Status: v0.2, early.** On npm as `logs2k6`. The generated script is checked in CI with `k6 inspect`, and was run by hand with k6 v2.4.0 against a local test server: for the example at `--scale 0.5` the report planned 11.07 req/s and k6 sent 11.35 req/s, with the same endpoint mix (other `--scale` values give other numbers). A user reported a 0.1.0 script working on k6 1.x against a staging API. Use k6 2.4.0 or newer (or 1.8.3+ on the 1.x line). We have not tested k6 1.x ourselves: 0.1.0 scripts use only `constant-arrival-rate` and thresholds, and `ramping-arrival-rate` (used by `--steps`) has not been reported on k6 1.x yet. Please [tell me](https://github.com/talikbaku/logs2k6/issues) how it goes on your system.

**New in 0.2:** no placeholder latency threshold (`--p95` sets a real one), a warning when rare endpoints get too few requests (`--min-requests`), stepped stress tests (`--steps 1,2,5`), ID pools for path parameters, and `--peak-window` for short history. Shaped by the first real-world run against a staging API; see the [CHANGELOG](CHANGELOG.md).

## What you get

From the synthetic example ([`examples/load.report.md`](examples/load.report.md), `--peak --scale 0.1`):

```text
Endpoint                     Share  RPS at basis  RPS in test  k6 rate  Status
GET /api/v1/products           35%          8.23         0.82  49/1m    active
GET /api/v1/products/{id}      23%          5.50         0.55  33/1m    active
GET /api/v1/users/me           12%          2.92         0.30  18/1m    active
GET /api/v1/cart               10%          2.43         0.25  15/1m    active
POST /api/v1/cart/items       3.2%          0.75        0.083  5/1m     disabled (write)
… (trimmed; basis = the busiest hour, 2026-11-24 14:00 UTC)
Active scenarios reproduce 94% of the traffic mix (8 of 11 endpoints); in 5m the rarest gets about 10 requests.
```

## Quick start

```bash
# 1. Hourly usage table from your logs, e.g. with api-dead-ends.
#    Other sources and the table format: docs/INPUT.md
npx api-dead-ends@0.4.1 convert accesslog access.log --hourly -o usage.csv
#    or, with only a browser login to Kibana (needs Playwright):
#    npx api-dead-ends@0.4.1 fetch kibana --url "<Discover URL>" --service shop --days 7 --hourly -o usage.csv

# 2. k6 script at the busiest hour, 10 % of production load.
#    --scale is your test environment's size relative to production; the default 1 is the full production rate.
npx logs2k6@0.2.0 from-usage usage.csv --peak --scale 0.1 -o load.js

# 3. Read load.report.md, then run against STAGING (never production).
#    Path parameters like {id} default to "1" and usually return 404: set real ones
#    (one value with PARAM_ID, or a pool in PARAMS_FILE, see below).
PARAM_ID=42 BASE_URL=https://staging.example.test k6 run load.js
```

No data at hand? Try the synthetic example (a fake Shop API):

```bash
git clone https://github.com/talikbaku/logs2k6.git && cd logs2k6
node bin/logs2k6.mjs sample -o usage.csv
node bin/logs2k6.mjs from-usage usage.csv --peak --scale 0.1 -o load.js
```

Then open `load.report.md` and `load.js`. There is no server behind the fake Shop API: to run it, point `BASE_URL` at a test service that has these paths.

**♥ Useful? [Sponsor it on GitHub](https://github.com/sponsors/talikbaku)**: monthly or one-time, it pays for fixes and new sources.

## What the script looks like

- `BASE_URL` comes from `__ENV.BASE_URL`; `setup()` throws if it is missing. It is not checked against an allowlist — pointing it at staging is up to you.
- All endpoints live in one data table (`ENDPOINTS`); every string from the traffic is written with `JSON.stringify`, never as code.
- Path parameters get the placeholder `"1"` with a TODO. Set real IDs with `PARAM_<NAME>` (upper-cased: `{itemId}` → `PARAM_ITEMID=42`) or `PARAMS_FILE=params.json` with the original names (`{"itemId": "42"}`); `PARAM_*` wins. In `PARAMS_FILE` a value may be a pool, `{"itemId": ["42", "57", "91"]}`: each iteration picks one at random (the same one for every `{itemId}` in that request). `PARAM_*` stays a single value.
- **One ID is not realistic traffic.** If every request asks for the same item, caches (CDN, app, database) serve it hot and the results look better than production. Give a pool of real IDs when you can.
- Everything except GET/HEAD (POST, PUT, PATCH, DELETE, OPTIONS) counts as a write: generated, but behind `INCLUDE_WRITES = false` unless you pass `--include-writes`. Writes send an empty JSON body `{}` and can create, change or delete data (DELETE uses your `PARAM_*` IDs). Use them only against a disposable environment, never production.
- Thresholds: `http_req_failed` rate < 1 % (404s from placeholder IDs count as failures). No latency threshold unless you pass `--p95 <ms>`: the script carries a commented-out `p(95)` line to fill in, so a failed run means a real target was missed. Check: no 5xx.
- `DURATION=10m` overrides the test length at run time.

Full example: [`examples/load.js`](examples/load.js) and [`examples/load.report.md`](examples/load.report.md), generated with `--peak --scale 0.1` from [`examples/shop-usage-hourly.csv`](examples/shop-usage-hourly.csv).

## Stress testing: `--scale` above 1 and `--steps`

`--scale` is a plain multiplier: `0.1` sizes the load for a test environment at a tenth of production, `3` sends three times the production peak with the same endpoint mix. To find where the system breaks, use `--steps`: each endpoint scenario becomes `ramping-arrival-rate` and holds each multiplier of the scaled rate for `--duration`, with a short ramp (10 % of the step, 5–60 s) between steps. VU limits are sized for the highest step, and the report has a step table (RPS and start time per step).

```bash
# production peak, then 2x, 5x and 10x, 5 minutes each (about 22 minutes in total)
npx logs2k6@0.2.0 from-usage usage.csv --scale 1 --steps 1,2,5,10 --p95 800 -o stress.js
```

Run it only against an environment you are allowed to overload, and watch `dropped_iterations`: when the target cannot keep up, k6 sends less than the step asks for.

## Commands

```text
logs2k6 from-usage <usage.csv|json|jsonl|-> [options]
  --peak | --avg          RPS at the busiest hour (default) or on average
  --peak-window <h>       with --peak: average the busiest h consecutive hours  [1]
  --scale <f>             multiplier of production RPS (0.1 = 10 %, 3 = 3x)     [1]
  --steps <m,…>           stepped load: hold each multiplier for --duration (e.g. 1,2,5)
  --top <n>               at most n endpoints, by calls                       [20]
  --min-share <pct>       drop endpoints below this share, in percent        [0.5]
  --exclude-method <M,…>  drop these methods entirely
  --include-writes        enable non-GET/HEAD scenarios (generated but off by default)
  --duration <d>          test duration per scenario, or per step (90s, 5m, 1h) [5m]
  --min-requests <n>      lengthen --duration so each active endpoint gets n requests (max 2h)
  --window <d>            traffic window: for tables without hour/day, or with --avg
  --p95 <ms>              p(95) latency threshold                             [none]
  -o <load.js>            script path (default: stdout); report goes next to it
  --report <file.md> | --no-report

logs2k6 sample [-o usage.csv] [--seed N] [--days N]     reproducible with --seed
logs2k6 --help | <command> --help | --version
```

## Input

The usage table: `method,path,calls,first_seen,last_seen,status[,day][,hour]`, paths already templated (`/api/v1/orders/{id}`, or `/api/v1/orders/:id`, which becomes `{id}`). With an `hour` column you get the busiest hour; with only `day` you get a 24-hour average of the busiest day (real peaks are higher, the report says so). Full contract, which api-dead-ends sources give hourly data, validation and the RPS math: [docs/INPUT.md](docs/INPUT.md).

## Limits

- It reproduces the **request mix and rate**, not sessions: one request per iteration, no user journeys, no think time, no auth, no query strings or headers — only method + templated path.
- The peak is the busiest hour's average (calls / 3600). Bursts inside that hour are higher; add headroom with `--scale` if you need it. With little history one hour decides everything: the report warns below 72 hours or 3 days of data, and `--peak-window 3` averages the busiest 3 hours instead.
- The `status` column is not used: endpoints that fail in production are generated like the rest ([api-dead-ends](https://github.com/talikbaku/api-dead-ends) lists them; remove them from the table if you don't want them).
- k6 needs whole numbers: each rate is rounded to whole requests per second (≥ 10 req/s), per minute, or per hour (the report's "k6 rate" column shows which). Rounding goes either way; endpoints below 1 request per hour are raised to 1/h.
- Rare endpoints (rates per hour) get only a handful of requests in a 5-minute run. The report and the CLI list every active endpoint that expects fewer than 10 requests; use a longer `--duration` / `DURATION`, or `--min-requests 10` to pick the duration for you (at most 2 hours).
- Each scenario has fixed VU limits (at most max(5, 2 × its req/s), at the highest step with `--steps`). If the target is slow, k6 reports `dropped_iterations` and the real rate is below the plan — check it before trusting the result.

## Family

Tools for QA from real traffic, each standalone. All of them on [talik.dev](https://talik.dev/):

- [curl2k6](https://github.com/talikbaku/curl2k6) — a curl, HAR file, Postman collection or OpenAPI spec → a k6 load test and a regression check ([site](https://talik.dev/curl2k6/))
- **logs2k6** — a day of production traffic → a k6 load test with the real endpoint mix and peak rate ([site](https://talik.dev/logs2k6/) · [npm](https://www.npmjs.com/package/logs2k6))
- [api-dead-ends](https://github.com/talikbaku/api-dead-ends) — the same traffic vs your OpenAPI spec: endpoints that fail or spike, are never called, undocumented (shadow) or deprecated but still used ([site](https://talik.dev/api-dead-ends/) · [npm](https://www.npmjs.com/package/api-dead-ends))

**Try it on your traffic and tell me what broke** — [open an issue](https://github.com/talikbaku/logs2k6/issues). Useful? ⭐ Star the repo.

More: [docs/INPUT.md](docs/INPUT.md) · [CHANGELOG.md](CHANGELOG.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) · [ACCESSIBILITY.md](ACCESSIBILITY.md)

## License

[MIT](LICENSE) © 2026 Talat Gurbanbayov
