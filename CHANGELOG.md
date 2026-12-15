# Changelog

## 0.2.0 — 2026-12-14

Shaped by feedback from the first real-world run of 0.1.0 against a staging API. Before you upgrade: generated scripts no longer fail on latency unless you set a target with `--p95 <ms>`.

- **Behaviour change: no latency threshold by default.** Without `--p95 <ms>` the script sets only `http_req_failed` and carries a commented-out `p(95)` line to fill in; the report says no latency target was set. Before, `p(95)<500` was always set as a placeholder and failed first runs that had no real target. Pass `--p95 500` to get the old behaviour.
- Low traffic warning: the report ("Low traffic") and stderr list every active endpoint that expects fewer than 10 requests in the test, with the expected count and a duration that fixes it. The coverage line now says it is a share of calls, not a sample size, and gives the expected requests in total and for the rarest endpoint.
- `--min-requests <n>`: lengthens `--duration` so every active endpoint gets at least n requests (whole minutes, at most 2 h); the report says what it chose, from what, and whether the cap was hit.
- `--peak-window <h>`: with `--peak`, average the busiest h consecutive hours instead of a single hour (default 1). The report notes when the table covers fewer than 72 hours or 3 days ("short history").
- `--steps <m,…>`: stepped load. Each endpoint scenario becomes `ramping-arrival-rate`, holding each multiplier of the scaled rate for `--duration` with a short ramp between; the time unit is chosen for the lowest step, so steps below 1 (`0.1,0.5,1`) stay distinct; VU limits are sized for the highest step; the report has a step table. Without `--steps` the script is unchanged. CI runs `k6 inspect` on a `--steps` script too.
- Path parameter pools: in `PARAMS_FILE` a value may be an array (`{"id": ["42", "57"]}`); each iteration picks one at random, the same one for every use of that parameter in the request. `PARAM_<NAME>` stays a single value and still wins.
- Route templates: `:name` path segments (`/api/v1/orders/:id`, as written by many frameworks and APM tools) are accepted and normalised to `{name}`. Paths such as `/x/:__proto__`, `/x/:constructor` or a `:name` longer than 41 characters, read as literal paths in 0.1.0, are now rejected as unsafe like their `{…}` forms.
- Input: hours and days that do not exist on the calendar (`2026-02-31T05`) are rejected instead of being rolled over to the next month.
- Docs: hourly counts from Datadog APM metrics (`api-dead-ends query|convert datadog-apm --hourly`, and a manual recipe) in docs/INPUT.md; stress testing with `--scale` above 1 and `--steps` in the README; a user reported a 0.1.0 script working on k6 1.x.

## 0.1.0 — 2026-11-29

- `logs2k6 from-usage`: usage table (CSV / JSON / JSONL, same contract as api-dead-ends) → k6 script with one `constant-arrival-rate` scenario per endpoint, at the peak hour (`--peak`) or on average (`--avg`), with `--scale`, `--top`, `--min-share`, `--exclude-method`, `--duration`, `--window`, `--p95`, `--report` / `--no-report`.
- `BASE_URL` required at run time; no host from the traffic in the script; log-derived strings only as JSON data.
- Writes (non-GET/HEAD) generated but disabled unless `--include-writes`.
- Markdown report with the endpoint mix, dropped endpoints and rejected input rows.
- `logs2k6 sample`: synthetic hourly usage table (fake Shop API).
- Security (release review): rejected input rows appear in the report without query strings, hosts or `@` segments (they could hold tokens, e-mail addresses or internal hosts); CSV header errors carry no terminal control characters; paths with `.`/`..` segments, encoded `.`, `/`, `\` or `;` are rejected; `{__proto__}`, `{constructor}` and `{prototype}` placeholders are rejected; no call-stack overflow on tables with 100k+ rows; CI pins k6 2.4.0.
- CI runs the tests on Node 20, 22 and 24 with k6 installed, so `k6 inspect` checks the generated script. Run by hand with k6 v2.4.0 against a local test server: for the example at `--scale 0.5` it planned 11.07 req/s and k6 sent 11.35 req/s (within 3 %), same endpoint mix.
