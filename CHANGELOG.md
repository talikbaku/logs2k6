# Changelog

## 0.1.0 — unreleased

- `logs2k6 from-usage`: usage table (CSV / JSON / JSONL, same contract as api-dead-ends) → k6 script with one `constant-arrival-rate` scenario per endpoint, at the peak hour (`--peak`) or on average (`--avg`), with `--scale`, `--top`, `--min-share`, `--exclude-method`, `--duration`, `--window`.
- `BASE_URL` required at run time; no host from the traffic in the script; log-derived strings only as JSON data.
- Writes (non-GET/HEAD) generated but disabled unless `--include-writes`.
- Markdown report with the endpoint mix, dropped endpoints and rejected input rows.
- `logs2k6 sample`: synthetic hourly usage table (fake Shop API).
