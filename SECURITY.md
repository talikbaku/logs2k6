# Security

Report a vulnerability privately via GitHub → Security → [Report a vulnerability](https://github.com/talikbaku/logs2k6/security/advisories/new). Please do not open a public issue. Only the latest commit on `main` is supported (logs2k6 is not on npm yet).

## Threat model

| Input / output | Trust | How it is handled |
|---|---|---|
| Usage table (method, path, calls from production traffic) | **untrusted** — anyone who sends requests controls the path | methods limited to known HTTP methods; paths must start with `/` and use URL-safe ASCII only, placeholders must be plain identifiers; bad rows are skipped and listed in the report; strings enter the k6 script only as JSON data (`JSON.stringify`, plus escapes for U+2028/U+2029 and `<`), never as code, comments or template strings |
| `load.report.md` (endpoint list, skipped rows) | contains untrusted paths | non-printable characters replaced with `?`, Markdown characters escaped |
| Production host | never handled | the table has no host column; the script requires `BASE_URL` at run time and `setup()` refuses to start without it |
| Writes (non-GET/HEAD) | dangerous to run | generated but disabled (`INCLUDE_WRITES = false`) unless you pass `--include-writes` |
| Output files (`-o`, `--report`) | your file system | written through a temp file and rename; refuses to write through a symlink or to anything that is not a regular file |

## What the tool never does

The tool itself makes no network calls and has no `eval`, no child processes and no runtime dependencies (the tests optionally run `k6 inspect`). It reads only the aggregated table you give it and never raw logs. The generated script calls only `BASE_URL`, which you choose.
