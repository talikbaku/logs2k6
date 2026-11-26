# logs2k6

> **Early / unreleased.** v0.1 is local only; not on npm yet. Interfaces may change.

**Turn real production traffic into a readable k6 load test you can commit** — with the real endpoint mix and the real peak RPS, so you can check the load before a release instead of guessing the model.

logs2k6 reads a usage table (requests per endpoint per hour), finds the peak hour, and writes:

- `load.js` — a plain k6 script: one `constant-arrival-rate` scenario per endpoint, at its share of the peak, scaled to your test environment;
- `load.report.md` — the mix: endpoint, share, RPS at peak, RPS in the test, and what was left out.

Zero dependencies, Node 20+, offline. Raw logs never leave your machine; the tool only sees aggregated counts.

## Quick start

```bash
# 1. Hourly usage table from your logs / APM (or any CSV with the same columns, see docs/INPUT.md)
npx api-dead-ends fetch kibana --url "<Discover URL>" --service shop --days 7 --hourly -o usage.csv

# 2. k6 script at the peak hour, 10 % of production load
logs2k6 from-usage usage.csv --peak --scale 0.1 -o load.js

# 3. Run it against staging (BASE_URL is required; the script never contains your production host)
BASE_URL=https://staging.example.test k6 run load.js
```

No data at hand? Try the synthetic example (a fake Shop API):

```bash
logs2k6 sample -o usage.csv
logs2k6 from-usage usage.csv --peak --scale 0.1 -o load.js
```

Until it is published, run it from the checkout: `node bin/logs2k6.mjs …` (or `npm link`).

## Commands

```text
logs2k6 from-usage <usage.csv|json|jsonl|-> [options]
  --peak | --avg          RPS at the peak hour (default) or on average
  --scale <f>             fraction of production RPS (0.1 = 10 %)              [1]
  --top <n>               at most n endpoints, by calls                       [20]
  --min-share <pct>       drop endpoints below this share, in percent        [0.5]
  --exclude-method <M,…>  drop these methods entirely
  --include-writes        enable non-GET/HEAD scenarios (generated but off by default)
  --duration <d>          test duration per scenario (90s, 5m, 1h)            [5m]
  --window <d>            traffic window for tables without hour/day (with --avg)
  --p95 <ms>              p(95) threshold placeholder                         [500]
  -o <load.js>            script path (default: stdout); report goes next to it
  --report <file.md> | --no-report

logs2k6 sample [-o usage.csv] [--seed N] [--days N]
logs2k6 --help | <command> --help | --version
```

## What the script looks like

- `BASE_URL` comes from `__ENV.BASE_URL`; `setup()` throws if it is missing.
- All endpoints live in one data table (`ENDPOINTS`); every string from the traffic is written with `JSON.stringify`.
- Path parameters (`{id}`) get a placeholder `"1"` with a TODO; override with `PARAM_ID=42`, or `PARAMS_FILE=params.json`.
- Writes (POST/PUT/PATCH/DELETE) are generated but sit behind `INCLUDE_WRITES = false` unless you pass `--include-writes`. Never run writes against production.
- Thresholds: `http_req_failed` rate < 1 %, `p(95)` latency placeholder.
- `DURATION=10m` overrides the test length at run time.

See [`examples/load.js`](examples/load.js) and [`examples/load.report.md`](examples/load.report.md), generated from [`examples/shop-usage-hourly.csv`](examples/shop-usage-hourly.csv).

## Input

The usage table: `method,path,calls,first_seen,last_seen,status[,day][,hour]`, paths already templated (`/api/v1/orders/{id}`). Full contract and the RPS math: [docs/INPUT.md](docs/INPUT.md).

## Sister project: api-dead-ends (errors, duplicates, dead and shadow endpoints from the same traffic)

[api-dead-ends](https://github.com/talikbaku/api-dead-ends) reads the same usage table and compares it with your OpenAPI spec: endpoints that fail, are never called, are undocumented (shadow) or deprecated but still used. Use it to produce the hourly table for logs2k6 (`--hourly`), and to see what your load test should *not* include.

## License

MIT
