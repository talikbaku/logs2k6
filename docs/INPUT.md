# Input: the usage table

logs2k6 does not read raw logs. It reads a **usage table**: request counts per endpoint, already aggregated and with templated paths. This is the same table that [api-dead-ends](https://github.com/talikbaku/api-dead-ends) produces, so the two tools share one contract.

## Where it comes from

- `api-dead-ends fetch kibana|victorialogs … --hourly -o usage.csv` (Kibana is verified on real data; VictoriaLogs is tested against a fake server only). `fetch elasticsearch` gives daily rows only (`--daily`).
- `api-dead-ends convert accesslog <access.log> --hourly -o usage.csv` (nginx / Apache / JSON access logs), or `convert prometheus … --hourly`
- `api-dead-ends query|convert datadog-apm … --hourly` (api-dead-ends 0.5.0 or newer): hourly counts from Datadog APM trace metrics, see [below](#hourly-counts-from-datadog-apm-metrics).
- Other api-dead-ends sources (Loki, CloudWatch, App Insights, the Datadog logs source, …) give daily or total counts only: logs2k6 then falls back to the busiest day's average or the whole-window average.
- Any CSV / JSON you build yourself with the columns below (a SQL `GROUP BY`, a spreadsheet export, …).

`--hourly` matters: without an hour column logs2k6 can only compute averages, not the real peak.

## Columns

| Column | Required | Example | Meaning |
|---|---|---|---|
| `method` | yes | `GET` | HTTP method. Known methods only (GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS); other rows are rejected. |
| `path` | yes | `/api/v1/orders/{id}` | **Templated** path: IDs already replaced with `{name}` placeholders (`:name` segments are accepted too, see below). No host, query string or fragment. |
| `calls` | yes | `1234` | Number of requests in this row. |
| `first_seen` | no | `2026-11-26T09:00:00.000Z` | Earliest request in the row (ISO 8601, UTC). |
| `last_seen` | no | `2026-11-26T09:59:59.000Z` | Latest request in the row. |
| `status` | no | `200:120\|500:3` | Status code counts, `code:count` joined with `\|`. Not used for the load model in v0.1. |
| `day` | no | `2026-11-26` | UTC day, if the table is split per day. |
| `hour` | no | `2026-11-26T09` | UTC hour, if the table is split per hour. Implies `day`. |

CSV must have a header row. JSON may be an array of objects or `{ "rows": [...] }`; JSONL is one object per line. Pass `-` to read from stdin.

```csv
method,path,calls,first_seen,last_seen,status,day,hour
GET,/api/v1/products,8230,2026-11-24T14:00:00.000Z,2026-11-24T14:59:59.000Z,200:8230,2026-11-24,2026-11-24T14
GET,/api/v1/products/{id},5500,2026-11-24T14:00:00.000Z,2026-11-24T14:59:59.000Z,200:5445|404:55,2026-11-24,2026-11-24T14
```

`logs2k6 sample` writes a full synthetic example (a fake Shop API, two days, hourly).

### Route templates with `:name`

Many frameworks and APM tools write routes as `/api/v1/orders/:id`. logs2k6 accepts these and turns every path segment that is a colon plus a plain identifier into a placeholder: `/api/v1/orders/:id/items/:itemId` → `/api/v1/orders/{id}/items/{itemId}`. Rows that end up with the same path are merged. Only whole segments are converted (`/v1/things:batch` and `/files/:name.json` stay as they are), and the result goes through the same validation as any other path.

## Hourly counts from Datadog APM metrics

Datadog APM trace metrics are unsampled request counts per endpoint, which is what logs2k6 needs. With api-dead-ends 0.5.0 or newer:

```bash
# prints the query (with 1-hour buckets) and the curl command; save the response as datadog-apm.json
npx api-dead-ends@0.5.0 query datadog-apm --service orders-api --days 14 --hourly --metric trace.http.server.request.hits > query.txt
npx api-dead-ends@0.5.0 convert datadog-apm datadog-apm.json --hourly --spec openapi.json -o usage.csv
npx logs2k6@0.2.0 from-usage usage.csv --peak -o load.js
```

The conversion normalises `:param` routes to `{param}`. The metric name depends on the tracer and the framework (`trace.http.server.request.hits`, `trace.<framework>.request.hits`, …); use the one your service reports.

**By hand** (older api-dead-ends, or another tool): query the metric with 1-hour buckets, summed, per endpoint:

```text
sum:trace.http.server.request.hits{service:orders-api} by {resource_name}.as_count().rollup(sum, 3600)
```

- `trace.http.server.request.hits` counts every request, not just sampled traces. Use `.rollup(sum, 3600)` so each point is the number of requests in that hour (not a per-second rate or an average).
- `resource_name` usually looks like `GET /api/v1/orders/:id`: the method and the route. If it has no method, add `http.method` to the `by {…}` list. As a metric tag it may be normalised (lower-cased, some characters replaced by `_`): check a few names against your routes.
- Shape each point into one row: `method` and `path` from `resource_name` (split at the first space), `calls` = the point's value, `hour` = the point's UTC hour (`2026-11-26T09`), `day` = its date. `first_seen` / `last_seen` and `status` can stay empty.

```csv
method,path,calls,first_seen,last_seen,status,day,hour
GET,/api/v1/orders/:id,412,,,,2026-11-26,2026-11-26T09
GET,/api/v1/orders,95,,,,2026-11-26,2026-11-26T09
```

Datadog returns at most 1,500 points per series, so query at most 62 days of hourly buckets at once.

## How RPS is computed

| Table has | `--peak` (default) | `--avg` |
|---|---|---|
| `hour` | the hour with the most calls across all endpoints (ties: the earliest); RPS = calls in that hour / 3600. With `--peak-window N`: the N consecutive hours with the most calls (hours missing from the table count as 0), RPS = calls in them / (N × 3600) | all calls / (hours from the first to the last hour, inclusive × 3600) |
| `day` only | the busiest day; RPS = calls that day / 86400 (a 24 h average, with a note — real peaks are higher) | all calls / (days from first to last, inclusive × 86400) |
| neither | falls back to the average, with a note | all calls / seconds from the earliest `first_seen` to the latest `last_seen`. A `last_seen` exactly at midnight UTC counts as "seen that day" and extends to the end of that day. Use `--window 24h` when the timestamps are missing. |

The peak hour is chosen on the whole table, before `--exclude-method`, `--top` and `--min-share`. Test RPS = production RPS × `--scale` (× each step with `--steps`).

When the table covers fewer than 72 hours or fewer than 3 days, the report notes that the peak rests on short history: one unusual hour can then set the whole load. Export more days, or use `--peak-window 3`.

## Requests per endpoint

Expected requests = the endpoint's k6 rate × the test duration (with `--steps`: at the lowest step, per step). Active endpoints that expect fewer than 10 requests (or fewer than `--min-requests n`) are listed under "Low traffic" in the report and on stderr, with a duration that would fix it. `--min-requests n` lengthens `--duration` (never shortens it) to the shortest whole-minute duration that gives every active endpoint at least n requests, at most 2 hours; the report says what it chose and whether the cap was hit.

## Validation

Every value in the table comes from production traffic, i.e. from whoever sent the requests. logs2k6 treats it as untrusted:

- paths must start with `/` and contain only URL-safe ASCII (no spaces, quotes, backslashes, backticks, `@`, `?`, `#`, control characters); placeholders must be plain identifiers like `{id}`;
- rows that fail are skipped and listed under "Rejected input rows" in the report;
- the remaining strings enter the k6 script only as JSON data (`JSON.stringify`, plus escapes for U+2028/U+2029 and `<`), never inside comments or template strings;
- the host is never part of the table, and the script requires `BASE_URL` at run time.
