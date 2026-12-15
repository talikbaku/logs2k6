# Security

Report a vulnerability privately via GitHub → Security → [Report a vulnerability](https://github.com/talikbaku/logs2k6/security/advisories/new) or e-mail security@talik.dev. Please do not open a public issue. Supported: the latest release on npm (`logs2k6`) and the latest commit on `main`.

## Threat model

| Input / output | Trust | How it is handled |
|---|---|---|
| Usage table (method, path, calls from production traffic) | **untrusted** — anyone who sends requests controls the path | methods limited to known HTTP methods; paths must start with `/` and use URL-safe ASCII only, no `.`/`..` segments, encoded `.`, `/` or `\`, or `;`; placeholders must be plain identifiers (not `__proto__`, `constructor`, `prototype`); bad rows are skipped and listed in the report without query strings, hosts or `@` segments; strings enter the k6 script only as JSON data (`JSON.stringify`, plus escapes for U+2028/U+2029 and `<`), never as code, comments or template strings |
| `load.report.md` (endpoint list, skipped rows) | contains untrusted paths | non-printable characters replaced with `?`, Markdown characters escaped |
| Production host | never handled | the table has no host column; the script requires `BASE_URL` at run time and `setup()` refuses to start without it |
| Writes (non-GET/HEAD) | dangerous to run | generated but disabled (`INCLUDE_WRITES = false`) unless you pass `--include-writes` |
| Output files (`-o`, `--report`) | your file system | written through a temp file and rename; refuses to write through a symlink or to anything that is not a regular file |

## What the tool never does

The tool itself makes no network calls and has no `eval`, no child processes and no runtime dependencies (the tests optionally run `k6 inspect`). It reads only the aggregated table you give it and never raw logs. The generated script calls only `BASE_URL`, which you choose.

## Recommendations

- Use Node.js 22.24.0+ or 24.24.0+ (December 2026 security release). Node 20 is end-of-life and got no fix in the October or December 2026 releases; logs2k6 still runs on it.
- Run the generated script with k6 2.4.0+ (or 1.8.3+ on the 1.x line).
- Point `BASE_URL` at staging, never production.

## Reviews

0.2.0 (2026-12-14): a full code review (Claude Code `/security-review` method) and an audit against vulnerabilities published 2026-09-14 – 2026-12-14 (Node.js, including the December 2026 security release; npm publishing; GitHub Actions; k6, including 1.x). No vulnerability in logs2k6 or the generated script. New inputs (`:name` route segments, `--steps`, `--p95`, `--peak-window`, `--min-requests`, parameter pools) reach the script only as numbers or JSON data; `:__proto__`-style segments are rejected like their `{…}` forms. Changed: docs pin every `npx` command to a version; CI actions moved to Node 24 releases (pinned by commit SHA) without persisted credentials; recommended minimums are Node 22.24.0 / 24.24.0 and k6 2.4.0 (or 1.8.3 on 1.x).

0.1.0 (2026-11-29): a full code review (Claude Code `/security-review` method) and an audit against vulnerabilities published 2026-08-29 – 2026-11-29 (Node.js, npm publishing, GitHub Actions, k6). Fixed: rejected rows could copy tokens or internal hosts into the report; terminal control characters in a CSV header error; dot segments and encoded separators in paths; `{__proto__}` placeholders; a call-stack overflow on tables with 100k+ rows. CI installs a pinned k6 (2.4.0).
