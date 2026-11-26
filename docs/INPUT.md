# Input: the usage table

logs2k6 does not read raw logs. It reads a **usage table**: request counts per endpoint, already aggregated and with templated paths. This is the same table that [api-dead-ends](https://github.com/talikbaku/api-dead-ends) produces, so the two tools share one contract.

## Where it comes from

- `api-dead-ends fetch kibana|victorialogs … --hourly -o usage.csv` (Kibana is verified on real data; VictoriaLogs is tested against a fake server only). `fetch elasticsearch` gives daily rows only (`--daily`).
- `api-dead-ends convert accesslog <access.log> --hourly -o usage.csv` (nginx / Apache / JSON access logs), or `convert prometheus … --hourly`
- Other api-dead-ends sources (Datadog, Loki, CloudWatch, App Insights, …) give daily or total counts only: logs2k6 then falls back to the busiest day's average or the whole-window average.
- Any CSV / JSON you build yourself with the columns below (a SQL `GROUP BY`, a spreadsheet export, …).

`--hourly` matters: without an hour column logs2k6 can only compute averages, not the real peak.

## Columns

| Column | Required | Example | Meaning |
|---|---|---|---|
| `method` | yes | `GET` | HTTP method. Known methods only (GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS); other rows are rejected. |
| `path` | yes | `/api/v1/orders/{id}` | **Templated** path: IDs already replaced with `{name}` placeholders. No host, query string or fragment. |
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

## How RPS is computed

| Table has | `--peak` (default) | `--avg` |
|---|---|---|
| `hour` | the hour with the most calls across all endpoints (ties: the earliest); RPS = calls in that hour / 3600 | all calls / (hours from the first to the last hour, inclusive × 3600) |
| `day` only | the busiest day; RPS = calls that day / 86400 (a 24 h average, with a note — real peaks are higher) | all calls / (days from first to last, inclusive × 86400) |
| neither | falls back to the average, with a note | all calls / seconds from the earliest `first_seen` to the latest `last_seen`. A `last_seen` exactly at midnight UTC counts as "seen that day" and extends to the end of that day. Use `--window 24h` when the timestamps are missing. |

The peak hour is chosen on the whole table, before `--exclude-method`, `--top` and `--min-share`. Test RPS = production RPS × `--scale`.

## Validation

Every value in the table comes from production traffic, i.e. from whoever sent the requests. logs2k6 treats it as untrusted:

- paths must start with `/` and contain only URL-safe ASCII (no spaces, quotes, backslashes, backticks, `@`, `?`, `#`, control characters); placeholders must be plain identifiers like `{id}`;
- rows that fail are skipped and listed under "Rejected input rows" in the report;
- the remaining strings enter the k6 script only as JSON data (`JSON.stringify`, plus escapes for U+2028/U+2029 and `<`), never inside comments or template strings;
- the host is never part of the table, and the script requires `BASE_URL` at run time.
