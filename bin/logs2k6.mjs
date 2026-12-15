#!/usr/bin/env node
// @ts-check
// logs2k6 — turn real production traffic (a usage table) into a readable k6 load test.

import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, basename, extname } from 'node:path';
import { readUsage, printable } from '../src/usage.mjs';
import { computeMix, parseDuration, durationForMinRequests, formatDuration, rampSeconds, MAX_DURATION_SECONDS } from '../src/rates.mjs';
import { generateScript } from '../src/k6script.mjs';
import { generateReport, lowTrafficCheck } from '../src/report.mjs';
import { sampleCsv } from '../src/sample.mjs';
import { writeSafe } from '../src/safewrite.mjs';

const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));

const HELP = `logs2k6 ${pkg.version} — turn real production traffic into a readable k6 load test (early)

Usage:
  logs2k6 from-usage <usage.csv|json|jsonl|-> [options]   usage table → k6 script + markdown report
  logs2k6 sample [-o usage.csv] [--seed N] [--days N]    write a synthetic hourly usage table (fake Shop API)
  logs2k6 <command> --help                                help for one command
  logs2k6 --version

Input: the usage table from \`api-dead-ends fetch … --hourly\` / \`api-dead-ends convert … --hourly\`,
or any CSV/JSON with columns method,path,calls,first_seen,last_seen,status[,day][,hour]. See docs/INPUT.md.

Example:
  logs2k6 sample -o usage.csv
  logs2k6 from-usage usage.csv --peak --scale 0.1 -o load.js
  BASE_URL=https://staging.example.test k6 run load.js
`;

const HELP_FROM_USAGE = `logs2k6 from-usage <usage.csv|json|jsonl|-> [options]

Builds a k6 script with one constant-arrival-rate scenario per endpoint, at the endpoint's real RPS
(ramping-arrival-rate with --steps).

  --peak                 RPS at the peak hour (the hour with the most calls in total) [default]
  --peak-window <h>      with --peak: average the busiest h consecutive hours            [default 1]
  --avg                  average RPS over the whole table
  --scale <f>            multiply production RPS by this factor (0.1 = 10 %, 3 = 3x)   [default 1]
  --steps <m,…>          step load: hold each multiplier of the scaled rate for --duration, short
                         ramps between (e.g. 1,2,5); VU limits sized for the highest step
  --top <n>              keep at most n endpoints, by calls                         [default 20]
  --min-share <pct>      drop endpoints below this share of traffic, in percent    [default 0.5]
  --exclude-method <M,…> drop these methods entirely (e.g. DELETE,PATCH)
  --include-writes       enable non-GET/HEAD scenarios (off by default: generated but disabled)
  --duration <d>         test duration per scenario (per step with --steps), k6 format (90s, 5m, 1h) [default 5m]
  --min-requests <n>     lengthen --duration so every active endpoint gets at least n requests (max 2h)
  --window <d>           traffic window length for tables without hour/day (instead of first_seen..last_seen)
  --p95 <ms>             p(95) latency threshold; without it the script sets none (only the error rate)
  -o, --out <load.js>    write the script here (default, or -o -: stdout)
  --report <file.md>     write the report here (default with -o <file>: <name>.report.md next to the script;
                         with the script on stdout the report is skipped unless --report is given)
  --no-report            do not write the report

Without an hour column: --peak uses the busiest day (24 h average) or falls back to the average.
Paths may use {name} or :name placeholders (/orders/:id becomes /orders/{id}).
Endpoints that expect fewer than 10 requests in the test (or --min-requests) are flagged in the report and here.
The script requires BASE_URL at run time and never contains a host from the logs.
`;

const HELP_SAMPLE = `logs2k6 sample [-o usage.csv] [--seed N] [--days N]

Writes a synthetic hourly usage table for a fake Shop API (no real data) to stdout (default, or -o -) or -o <file>.
  logs2k6 sample | logs2k6 from-usage - --peak --scale 0.1 -o load.js
`;

/**
 * @param {string[]} argv
 * @param {Set<string>} bools
 */
function parseArgs(argv, bools) {
  /** @type {Record<string, string|boolean>} */
  const flags = {};
  /** @type {string[]} */
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o') { flags.out = need(argv, ++i, a); continue; }
    if (a === '-h') { flags.help = true; continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const k = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (bools.has(k)) { flags[k] = true; continue; }
      flags[k] = eq > 0 ? a.slice(eq + 1) : need(argv, ++i, a);
      continue;
    }
    pos.push(a);
  }
  return { flags, pos };
}

/** @param {string[]} argv @param {number} i @param {string} name */
function need(argv, i, name) {
  if (i >= argv.length) throw new Error(`${name} needs a value`);
  return argv[i];
}

/** @param {string|boolean|undefined} v @param {string} name @param {number} def */
function number(v, name, def) {
  if (v === undefined) return def;
  const n = Number(v);
  if (typeof v !== 'string' || !Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
}

async function readStdin() {
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const c of process.stdin) chunks.push(/** @type {Buffer} */ (c));
  return Buffer.concat(chunks).toString('utf8');
}

/** @param {string[]} argv */
async function fromUsage(argv) {
  const { flags, pos } = parseArgs(argv, new Set(['peak', 'avg', 'include-writes', 'no-report', 'help']));
  if (flags.help) { process.stdout.write(HELP_FROM_USAGE); return; }
  const allowed = new Set(['peak', 'avg', 'peak-window', 'scale', 'steps', 'top', 'min-share', 'exclude-method', 'include-writes',
    'duration', 'min-requests', 'window', 'p95', 'out', 'report', 'no-report', 'help']);
  for (const k of Object.keys(flags)) if (!allowed.has(k)) throw new Error(`unknown option --${k} (see logs2k6 from-usage --help)`);
  if (pos.length !== 1) throw new Error('expected one input file (or - for stdin). See logs2k6 from-usage --help');
  if (flags.peak && flags.avg) throw new Error('use either --peak or --avg');

  let duration = typeof flags.duration === 'string' ? flags.duration : '5m';
  if (!parseDuration(duration)) throw new Error('--duration must look like 90s, 5m or 1h30m');
  const peakWindow = number(flags['peak-window'], '--peak-window', 1);
  if (!Number.isInteger(peakWindow) || peakWindow < 1 || peakWindow > 168) throw new Error('--peak-window must be a whole number of hours from 1 to 168');
  if (flags.avg && flags['peak-window'] !== undefined) throw new Error('--peak-window works with --peak only');
  /** @type {number[] | undefined} */
  let steps;
  if (flags.steps !== undefined) {
    steps = String(flags.steps).split(',').map((x) => x.trim()).filter(Boolean).map(Number);
    if (!steps.length || steps.length > 20 || steps.some((m) => !Number.isFinite(m) || m <= 0 || m > 1000)) {
      throw new Error('--steps must be 1 to 20 comma-separated multipliers above 0 (and at most 1000), e.g. 1,2,5');
    }
  }
  let minRequests = 0;
  if (flags['min-requests'] !== undefined) {
    minRequests = number(flags['min-requests'], '--min-requests', 0);
    if (!Number.isInteger(minRequests) || minRequests < 1 || minRequests > 100000) throw new Error('--min-requests must be a whole number from 1 to 100000');
  }
  let p95;
  if (flags.p95 !== undefined) {
    p95 = number(flags.p95, '--p95', 0);
    if (!(p95 > 0)) throw new Error('--p95 must be a positive number of milliseconds');
  }
  let windowSeconds;
  if (flags.window !== undefined) {
    windowSeconds = parseDuration(String(flags.window));
    if (!windowSeconds) throw new Error('--window must look like 24h, 30m or 1h30m');
  }
  const top = number(flags.top, '--top', 20);
  if (!Number.isInteger(top) || top < 1) throw new Error('--top must be a positive integer');
  const exclude = new Set(String(flags['exclude-method'] || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean));

  const text = pos[0] === '-' ? await readStdin() : await readFile(pos[0], 'utf8');
  const { rows, skipped } = readUsage(text);
  const mix = computeMix(rows, {
    mode: flags.avg ? 'avg' : 'peak',
    scale: number(flags.scale, '--scale', 1),
    top,
    minShare: number(flags['min-share'], '--min-share', 0.5),
    excludeMethods: exclude,
    includeWrites: !!flags['include-writes'],
    windowSeconds,
    peakWindow,
  });
  /** @type {{ n: number, seconds: number, wanted: number, capped: boolean, from: string } | undefined} */
  let minReq;
  if (minRequests) {
    const fit = durationForMinRequests(mix, minRequests, steps);
    const from = duration;
    if (fit.seconds > (parseDuration(duration) || 0)) duration = formatDuration(fit.seconds);
    minReq = { n: minRequests, ...fit, from };
  }
  const script = generateScript(mix, { duration, includeWrites: !!flags['include-writes'], version: pkg.version, p95, steps });
  // `-o -` (or no -o) sends the script to stdout; a report is then written only when --report names a file.
  const toStdout = typeof flags.out !== 'string' || flags.out === '-';
  const out = toStdout ? '' : String(flags.out);
  if (flags.report === '-') throw new Error('--report needs a file name (the report is never written to stdout)');
  const reportPath = flags['no-report'] ? ''
    : typeof flags.report === 'string' ? flags.report
    : out ? join(dirname(out), `${basename(out, extname(out))}.report.md`) : '';
  const report = generateReport(mix, { duration, skipped, script: out ? basename(out) : '', p95, steps, minRequests: minReq });

  if (out) await writeSafe(out, script); else process.stdout.write(script);
  if (reportPath) await writeSafe(reportPath, report);

  const active = mix.endpoints.filter((e) => e.active);
  const log = (/** @type {string} */ s) => process.stderr.write(s + '\n');
  log(`logs2k6: ${mix.endpoints.length} endpoint(s), ${active.length} active; basis ${printable(mix.period)}; scale ${mix.scale}`);
  if (skipped.length) log(`logs2k6: ${skipped.length} input row(s) rejected (unknown method or unsafe path) — listed in the report`);
  for (const w of mix.warnings) log(`logs2k6: note: ${w}`);
  if (minReq && minReq.seconds > (parseDuration(minReq.from) || 0)) {
    log(`logs2k6: --min-requests ${minReq.n}: duration ${duration}${steps ? ' per step' : ''}${minReq.capped ? ` (capped at ${formatDuration(MAX_DURATION_SECONDS)}; ${formatDuration(minReq.wanted)} would be needed)` : ''}`);
  }
  const chk = lowTrafficCheck(mix, { duration, steps, minRequests: minRequests || undefined });
  if (chk.low.length) {
    // request counts: whole numbers ("~3", "<1"), not "~2.7"
    const count = (/** @type {number} */ n) => (n < 1 ? '<1' : `~${Math.round(n)}`);
    const list = chk.low.slice(0, 5).map((x) => `${printable(x.endpoint.method)} ${printable(x.endpoint.path)} ${count(x.requests)}`).join(', ');
    log(`logs2k6: warning: low traffic: ${chk.low.length} active endpoint(s) expect fewer than ${chk.min} requests in ${duration}${steps ? ' at the lowest step' : ''}: ${list}${chk.low.length > 5 ? ', …' : ''}.`);
    const nSteps = steps?.length || 1;
    const total = (/** @type {number} */ sec) => sec * nSteps + rampSeconds(sec) * (nSteps - 1);
    log(chk.fix && !chk.fix.capped
      ? `logs2k6:   Use a longer --duration (${formatDuration(chk.fix.seconds)}${steps ? ` per step, ${formatDuration(total(chk.fix.seconds))} in total,` : ''} gives each at least ${chk.min}), or --min-requests ${chk.min}.`
      : `logs2k6:   Even ${formatDuration(Math.max(MAX_DURATION_SECONDS, chk.seconds))}${steps ? ' per step' : ''} is not enough at this scale: raise --scale or drop rare endpoints with --min-share.`);
  }
  if (p95 === undefined) log('logs2k6: no latency threshold set (only the error rate); add one with --p95 <ms>');
  if (!active.length) log('logs2k6: warning: no active scenarios (all endpoints are writes). Use --include-writes against a disposable environment.');
  if (out) log(`logs2k6: wrote ${out}${reportPath ? ` and ${reportPath}` : ''}. Run: BASE_URL=https://staging.example.test k6 run ${out}`);
  else if (!reportPath && !flags['no-report']) log('logs2k6: script written to stdout; no report written (add --report <file.md> to get one)');
  else if (!out && reportPath) log(`logs2k6: script written to stdout; report written to ${reportPath}`);
}

/** @param {string[]} argv */
async function sample(argv) {
  const { flags, pos } = parseArgs(argv, new Set(['help']));
  if (flags.help) { process.stdout.write(HELP_SAMPLE); return; }
  if (pos.length) throw new Error('sample takes no positional arguments');
  const csv = sampleCsv({ seed: number(flags.seed, '--seed', 42), days: Math.max(1, Math.floor(number(flags.days, '--days', 2))) });
  if (typeof flags.out === 'string' && flags.out !== '-') {
    await writeSafe(flags.out, csv);
    process.stderr.write(`logs2k6: wrote synthetic ${flags.out}. Next: logs2k6 from-usage ${flags.out} --peak --scale 0.1 -o load.js\n`);
  } else process.stdout.write(csv);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') { process.stdout.write(HELP); return; }
  if (cmd === '--version' || cmd === '-v') { process.stdout.write(pkg.version + '\n'); return; }
  if (cmd === 'from-usage') return fromUsage(rest);
  if (cmd === 'sample') return sample(rest);
  throw new Error(`unknown command "${printable(cmd)}". See logs2k6 --help`);
}

main().catch((e) => {
  process.stderr.write(`logs2k6: error: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
});
