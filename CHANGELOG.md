# Changelog

## 0.1.0 — 2026-11-29

- `logs2k6 from-usage`: usage table (CSV / JSON / JSONL, same contract as api-dead-ends) → k6 script with one `constant-arrival-rate` scenario per endpoint, at the peak hour (`--peak`) or on average (`--avg`), with `--scale`, `--top`, `--min-share`, `--exclude-method`, `--duration`, `--window`, `--p95`, `--report` / `--no-report`.
- `BASE_URL` required at run time; no host from the traffic in the script; log-derived strings only as JSON data.
- Writes (non-GET/HEAD) generated but disabled unless `--include-writes`.
- Markdown report with the endpoint mix, dropped endpoints and rejected input rows.
- `logs2k6 sample`: synthetic hourly usage table (fake Shop API).
- Security (release review): rejected input rows appear in the report without query strings, hosts or `@` segments (they could hold tokens, e-mail addresses or internal hosts); CSV header errors carry no terminal control characters; paths with `.`/`..` segments, encoded `.`, `/`, `\` or `;` are rejected; `{__proto__}`, `{constructor}` and `{prototype}` placeholders are rejected; no call-stack overflow on tables with 100k+ rows; CI pins k6 2.4.0.
- CI runs the tests on Node 20, 22 and 24 with k6 installed, so `k6 inspect` checks the generated script. Run by hand with k6 v2.4.0 against a local test server: for the example at `--scale 0.5` it planned 11.07 req/s and k6 sent 11.35 req/s (within 3 %), same endpoint mix.
