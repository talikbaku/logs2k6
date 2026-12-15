// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readUsage } from '../src/usage.mjs';
import { computeMix } from '../src/rates.mjs';
import { generateScript, lit, scenarioNames } from '../src/k6script.mjs';
import { generateReport, md } from '../src/report.mjs';
import { sampleCsv } from '../src/sample.mjs';
import { writeSafe } from '../src/safewrite.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'logs2k6.mjs');

/** @param {string} csv @param {object} [opt] */
function scriptFor(csv, opt = {}) {
  return generateScript(computeMix(readUsage(csv).rows, { minShare: 0, ...opt }), opt);
}

/** Wrap a k6 script so plain Node can parse it (k6 globals and modules don't exist in Node). @param {string} s */
function nodeCheck(s) {
  const dir = mkdtempSync(join(tmpdir(), 'logs2k6-'));
  try {
    const f = join(dir, 'load.mjs');
    writeFileSync(f, s);
    execFileSync(process.execPath, ['--check', f]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('generated script: BASE_URL from __ENV, required in setup(), no host baked in', () => {
  const s = scriptFor(sampleCsv());
  assert.match(s, /const BASE_URL = \(__ENV\.BASE_URL \|\| ''\)/);
  assert.match(s, /export function setup\(\) \{\n {2}if \(!BASE_URL\) throw new Error\('BASE_URL is required/);
  const hosts = [...s.matchAll(/https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/gi)].map((m) => m[1]);
  assert.deepEqual([...new Set(hosts)], ['staging.example.test'], 'no hosts other than the documentation placeholder');
  assert.match(s, /executor: 'constant-arrival-rate'/);
  assert.match(s, /http_req_failed: \['rate<0\.01'\]/);
  nodeCheck(s);
});

test('no latency threshold unless p95 is given; then exactly that one', () => {
  const s = scriptFor(sampleCsv());
  assert.doesNotMatch(s, /^\s*http_req_duration:/m, 'no active p(95) threshold by default');
  assert.match(s, /^\s*\/\/ http_req_duration: \['p\(95\)<500'\], \/\/ no latency target set/m);
  const t = scriptFor(sampleCsv(), { p95: 800 });
  assert.match(t, /^\s*http_req_duration: \['p\(95\)<800'\], \/\/ latency target from --p95/m);
  const mix = computeMix(readUsage(sampleCsv()).rows, { minShare: 0 });
  assert.match(generateReport(mix, {}), /Latency target: \*\*none set\*\*/);
  assert.match(generateReport(mix, { p95: 800 }), /Latency target: `p\(95\) < 800 ms`/);
});

test('path parameter pools: arrays in PARAMS_FILE pick a random value; PARAM_* still wins', () => {
  const s = scriptFor('method,path,calls,hour\nGET,/orders/{id}/items/{id},10,2026-11-25T10\nGET,/x/{toString},10,2026-11-25T10\n');
  // run the generated param()/hit() logic in Node with k6 stubs
  const body = s.slice(s.indexOf('/** @param {string} name */'), s.indexOf("  const res = http.request")).replace('export function', 'function');
  /** @param {Record<string, string>} env @param {Record<string, unknown>} params @param {string} path */
  const urlFor = (env, params, path) => new Function('__ENV', 'PARAMS', 'BASE_URL', 'ENDPOINTS', 'exec',
    `${body} return url; }\nreturn hit();`)(env, params, 'http://t', { s: { path } }, { scenario: { name: 's' } });
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const u = urlFor({}, { id: ['a', 'b', 'c'] }, '/orders/{id}/items/{id}');
    const m = /^http:\/\/t\/orders\/(\w)\/items\/(\w)$/.exec(u);
    assert.ok(m, u);
    assert.equal(m[1], m[2], 'one value per parameter per iteration');
    seen.add(m[1]);
  }
  assert.deepEqual([...seen].sort(), ['a', 'b', 'c']);
  assert.equal(urlFor({ PARAM_ID: '42' }, { id: ['a', 'b'] }, '/orders/{id}/items/{id}'), 'http://t/orders/42/items/42');
  assert.equal(urlFor({}, { id: '7' }, '/orders/{id}/items/{id}'), 'http://t/orders/7/items/7');
  assert.equal(urlFor({}, { id: [] }, '/orders/{id}/items/{id}'), 'http://t/orders/1/items/1', 'empty pool → placeholder');
  assert.equal(urlFor({}, { toString: '9' }, '/x/{toString}'), 'http://t/x/9', 'prototype names are plain keys');
  assert.match(s, /a pool \{"id": \["42", "57", "91"\]\}/);
});

test('steps: ramping-arrival-rate stages per endpoint, VU limits for the highest step, step table in the report', () => {
  const csv = 'method,path,calls,hour\nGET,/a,36000,2026-11-25T10\nGET,/b,60,2026-11-25T10\n';
  const s = scriptFor(csv, { steps: [1, 5, 10], duration: '5m' });
  assert.doesNotMatch(s, /constant-arrival-rate/);
  assert.match(s, /const RAMP = "30s"; \/\/ between steps/);
  assert.match(s, /"get_a": \{ executor: 'ramping-arrival-rate', exec: 'hit', startRate: 10, timeUnit: "1s", preAllocatedVUs: 50, maxVUs: 200,/);
  assert.match(s, /stages: \[\{ target: 10, duration: DURATION \}, \{ target: 50, duration: RAMP \}, \{ target: 50, duration: DURATION \}, \{ target: 100, duration: RAMP \}, \{ target: 100, duration: DURATION \}\] \}/);
  assert.match(s, /"get_b": .*startRate: 1, timeUnit: "1m"/);
  nodeCheck(s);
  const mix = computeMix(readUsage(csv).rows, { minShare: 0 });
  const report = generateReport(mix, { duration: '5m', steps: [1, 5, 10] });
  assert.match(report, /3 steps of 5m each, 30s ramps between \(16m in total\)/);
  assert.match(report, /## Steps/);
  assert.match(report, /\| 2 \| 5 \| 50\.08 \| 5m30s \| 5m \|/);
  assert.match(report, /\| 3 \| 10 \| 100 \| 11m \| 5m \|/);
  // the summary counts step 1 as it is, also when it is not x1
  const r24 = generateReport(computeMix(readUsage(csv).rows, { minShare: 0, scale: 0.1 }), { steps: [2, 4] });
  assert.match(r24, /2\.00 rps in the test at step 1\)/);
  assert.match(r24, /\| 1 \| 2 \| 2\.00 \|/);
  // steps below 1 stay distinct (the time unit comes from the lowest step)
  const low = scriptFor(csv, { steps: [0.04, 0.1, 1] });
  assert.match(low, /"get_a": .*startRate: 24, timeUnit: "1m"/);
  assert.match(low, /"get_b": .*startRate: 2, timeUnit: "1h"/);
  assert.match(low, /\{ target: 6, duration: DURATION \}/);
  // no active endpoints: --min-requests says so instead of "already met"
  const writesOnly = computeMix(readUsage('method,path,calls,hour\nPOST,/w,10,2026-11-25T10\n').rows, { minShare: 0 });
  assert.match(generateReport(writesOnly, { minRequests: { n: 10, seconds: 0, wanted: 0, capped: false, from: '5m' } }), /--min-requests 10: no active endpoints to check/);
  // without steps nothing changes
  assert.doesNotMatch(scriptFor(csv), /ramping|RAMP/);
  assert.doesNotMatch(generateReport(mix, {}), /## Steps/);
});

test('report: low traffic is flagged with counts and a duration; the coverage line is qualified', () => {
  const csv = 'method,path,calls,hour\nGET,/a,240,2026-11-25T10\nGET,/b,30,2026-11-25T10\nGET,/c,12,2026-11-25T10\n';
  const mix = computeMix(readUsage(csv).rows, { minShare: 0 });
  const r = generateReport(mix, { duration: '5m' });
  assert.match(r, /reproduce 100% of the traffic mix\*\* .*That is a share of calls, not a sample size: in 5m the test sends about 24 requests, the rarest active endpoint \(GET \/c\) about 1\.0\./);
  assert.match(r, /## Low traffic\n\n2 active endpoint\(s\) expect fewer than 10 requests in 5m/);
  assert.match(r, /\| GET \/c \| 12\/1h \| 1\.0 \|/);
  assert.match(r, /50m gives every active endpoint at least 10 requests; `--min-requests 10` picks it/);
  assert.doesNotMatch(generateReport(mix, { duration: '1h' }), /## Low traffic/);
});

test('writes are generated but disabled by default; enabled with includeWrites', () => {
  const s = scriptFor(sampleCsv());
  assert.match(s, /const INCLUDE_WRITES = false;/);
  const writesAt = s.indexOf('...(INCLUDE_WRITES ? {');
  assert.ok(writesAt > 0);
  // every POST/DELETE/PATCH scenario sits inside the INCLUDE_WRITES block
  const scenariosBlock = s.slice(s.indexOf('scenarios: {'), s.indexOf('thresholds:'));
  const beforeWrites = scenariosBlock.slice(0, scenariosBlock.indexOf('...(INCLUDE_WRITES'));
  assert.doesNotMatch(beforeWrites, /"(post|put|patch|delete)_/);
  assert.match(scenariosBlock.slice(scenariosBlock.indexOf('...(INCLUDE_WRITES')), /"post_api_v1_orders"/);
  assert.match(scriptFor(sampleCsv(), { includeWrites: true }), /const INCLUDE_WRITES = true;/);
});

test('log-derived strings enter the script only as JSON data', () => {
  // isSafePath already rejects these; this checks the second layer (lit) on its own
  for (const evil of ['/a`${process.exit(1)}`', '/a\u2028b', '</script><script>', '"); throw 1; ("', '/a\\', '*/ x /*']) {
    const src = `const v = ${lit(evil)};`;
    nodeCheck(src + '\nexport {};\n');
    assert.equal(new Function(`${src} return v;`)(), evil);
    assert.doesNotMatch(lit(evil), /[\u2028\u2029<]/);
  }
});

test('hostile rows never reach the script; the report escapes them', () => {
  const csv = [
    'method,path,calls,hour',
    'GET,/ok/{id},100,2026-11-25T10',
    'GET,"/x`${globalThis.boom=1}`",50,2026-11-25T10',
    'GET,"/y""+require(""fs"")+""",50,2026-11-25T10',
    'GET,@evil.test/steal,50,2026-11-25T10',
    'GET,"/z|<img src=x>",50,2026-11-25T10',
    '"GET\nX",/w,50,2026-11-25T10',
  ].join('\n');
  const { rows, skipped } = readUsage(csv);
  assert.deepEqual(rows.map((r) => r.path), ['/ok/{id}']);
  const mix = computeMix(rows, { minShare: 0 });
  const s = generateScript(mix);
  assert.doesNotMatch(s, /boom|require\(|evil\.test|<img/);
  nodeCheck(s);
  const report = generateReport(mix, { skipped });
  assert.doesNotMatch(report, /[^\\]<img|[^\\]`\$/, 'HTML and code spans from logs are escaped');
  assert.match(report, /\\<img/);
  assert.equal(md('a|b<c>`d'), 'a\\|b\\<c\\>\\`d');
});

test('scenario names are identifier-safe and unique', () => {
  const names = scenarioNames(/** @type {any} */ ([
    { method: 'GET', path: '/a/{id}' }, { method: 'GET', path: '/a/{id}' }, { method: 'GET', path: '/A/{ID}' },
  ]));
  assert.deepEqual(names, ['get_a_id', 'get_a_id_2', 'get_a_id_3']);
  for (const n of names) assert.match(n, /^[a-z0-9_]+$/);
});

test('path params get placeholders and env overrides', () => {
  const s = scriptFor('method,path,calls,hour\nGET,/orders/{id}/items/{itemId},10,2026-11-25T10\n');
  assert.match(s, /\{"id":"1","itemId":"1"\}/);
  assert.match(s, /__ENV\['PARAM_' \+ name\.toUpperCase\(\)\]/);
  assert.match(s, /TODO/);
});

test('CLI: sample → from-usage writes load.js and a report; help works', () => {
  const dir = mkdtempSync(join(tmpdir(), 'logs2k6-cli-'));
  try {
    const usage = join(dir, 'usage.csv');
    execFileSync(process.execPath, [BIN, 'sample', '-o', usage], { stdio: 'pipe' });
    const out = join(dir, 'load.js');
    execFileSync(process.execPath, [BIN, 'from-usage', usage, '--peak', '--scale', '0.1', '--top', '5', '-o', out], { stdio: 'pipe' });
    assert.ok(existsSync(out));
    const report = readFileSync(join(dir, 'load.report.md'), 'utf8');
    assert.match(report, /\| Endpoint \| Share \| RPS at basis \| RPS in test \|/);
    assert.match(report, /peak hour/);
    assert.match(execFileSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' }), /from-usage/);
    assert.match(execFileSync(process.execPath, [BIN, 'from-usage', '--help'], { encoding: 'utf8' }), /--min-share/);
    const bad = spawnSync(process.execPath, [BIN, 'from-usage', usage, '--bogus', '1'], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /unknown option --bogus/);
    // stdin input
    const piped = spawnSync(process.execPath, [BIN, 'from-usage', '-', '--avg'], { input: sampleCsv(), encoding: 'utf8' });
    assert.equal(piped.status, 0, piped.stderr);
    assert.match(piped.stdout, /export const options/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI: -o - writes the script to stdout and never creates files named -', () => {
  const dir = mkdtempSync(join(tmpdir(), 'logs2k6-stdout-'));
  try {
    const usage = join(dir, 'usage.csv');
    writeFileSync(usage, sampleCsv());
    const r = spawnSync(process.execPath, [BIN, 'from-usage', usage, '--peak', '-o', '-'], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /export const options/);
    assert.match(r.stderr, /no report written/);
    assert.deepEqual(readdirSync(dir), ['usage.csv']);
    // --report still works with the script on stdout
    const withReport = spawnSync(process.execPath, [BIN, 'from-usage', usage, '-o', '-', '--report', 'mix.md'], { cwd: dir, encoding: 'utf8' });
    assert.equal(withReport.status, 0, withReport.stderr);
    assert.match(withReport.stdout, /export const options/);
    assert.match(readFileSync(join(dir, 'mix.md'), 'utf8'), /\| Endpoint \|/);
    const badReport = spawnSync(process.execPath, [BIN, 'from-usage', usage, '-o', 'load.js', '--report', '-'], { cwd: dir, encoding: 'utf8' });
    assert.equal(badReport.status, 1);
    assert.match(badReport.stderr, /--report needs a file name/);
    // sample -o - goes to stdout too
    const smp = spawnSync(process.execPath, [BIN, 'sample', '-o', '-'], { cwd: dir, encoding: 'utf8' });
    assert.equal(smp.status, 0, smp.stderr);
    assert.match(smp.stdout, /^method,path,calls/);
    assert.deepEqual(readdirSync(dir).sort(), ['mix.md', 'usage.csv']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('writeSafe: clear errors for a directory or a symlink at the target', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'logs2k6-safe-'));
  try {
    const sub = join(dir, 'out');
    mkdirSync(sub);
    await assert.rejects(writeSafe(sub, 'x'), (e) => e instanceof Error && e.message.startsWith(`${sub} is a directory`));
    const target = join(dir, 'real.txt');
    writeFileSync(target, 'keep');
    const link = join(dir, 'load.js');
    symlinkSync(target, link);
    await assert.rejects(writeSafe(link, 'x'), (e) => e instanceof Error && e.message.startsWith(`${link} is a symlink`));
    assert.equal(readFileSync(target, 'utf8'), 'keep');
    // the CLI reports the same message
    const usage = join(dir, 'usage.csv');
    writeFileSync(usage, sampleCsv());
    const r = spawnSync(process.execPath, [BIN, 'from-usage', usage, '-o', sub], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /is a directory/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// End-to-end pipe with the sibling api-dead-ends checkout, when it is next to this repo (CI clones only logs2k6).
const ADE_BIN = join(ROOT, '..', 'api-dead-ends', 'bin', 'api-dead-ends.mjs');
test('pipe: api-dead-ends convert -o - | logs2k6 from-usage -', { skip: existsSync(ADE_BIN) ? false : 'api-dead-ends is not checked out next to logs2k6' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'logs2k6-pipe-'));
  try {
    const log = join(dir, 'access.log');
    writeFileSync(log, [
      '10.0.0.1 - - [24/Nov/2026:14:01:02 +0000] "GET /api/v1/products HTTP/1.1" 200 512 "-" "curl/8"',
      '10.0.0.1 - - [24/Nov/2026:14:02:02 +0000] "GET /api/v1/products/42 HTTP/1.1" 200 512 "-" "curl/8"',
      '10.0.0.2 - - [24/Nov/2026:14:03:02 +0000] "GET /api/v1/products HTTP/1.1" 200 512 "-" "curl/8"',
      '10.0.0.2 - - [24/Nov/2026:15:03:02 +0000] "GET /api/v1/products HTTP/1.1" 200 512 "-" "curl/8"',
      '',
    ].join('\n'));
    const conv = spawnSync(process.execPath, [ADE_BIN, 'convert', 'accesslog', log, '--hourly', '-o', '-'], { cwd: dir, encoding: 'utf8' });
    assert.equal(conv.status, 0, conv.stderr);
    assert.match(conv.stdout, /method,path,calls/);
    const k6 = spawnSync(process.execPath, [BIN, 'from-usage', '-', '--peak', '-o', '-'], { cwd: dir, input: conv.stdout, encoding: 'utf8' });
    assert.equal(k6.status, 0, k6.stderr);
    assert.match(k6.stdout, /2026-11-24T14:00 UTC/);
    assert.match(k6.stdout, /\/api\/v1\/products\/\{id\}|\/api\/v1\/products\//);
    assert.deepEqual(readdirSync(dir), ['access.log']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI: --min-requests lengthens the duration (capped at 2h); low traffic goes to stderr', () => {
  const dir = mkdtempSync(join(tmpdir(), 'logs2k6-min-'));
  try {
    const usage = join(dir, 'usage.csv');
    writeFileSync(usage, 'method,path,calls,hour\nGET,/a,240,2026-11-25T10\nGET,/b,30,2026-11-25T10\nGET,/c,12,2026-11-25T10\n');
    const run = (/** @type {string[]} */ ...a) => spawnSync(process.execPath, [BIN, 'from-usage', usage, '--min-share', '0', '-o', join(dir, 'load.js'), ...a], { encoding: 'utf8' });
    const plain = run();
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stderr, /warning: low traffic: 2 active endpoint\(s\) expect fewer than 10 requests in 5m: GET \/c ~1, GET \/b ~3/);
    assert.match(plain.stderr, /--min-requests 10/);
    assert.match(plain.stderr, /no latency threshold set/);
    const fixed = run('--min-requests', '10');
    assert.equal(fixed.status, 0, fixed.stderr);
    assert.match(fixed.stderr, /--min-requests 10: duration 50m/);
    assert.doesNotMatch(fixed.stderr, /low traffic/);
    assert.match(readFileSync(join(dir, 'load.js'), 'utf8'), /const DURATION = __ENV\.DURATION \|\| "50m";/);
    assert.match(readFileSync(join(dir, 'load.report.md'), 'utf8'), /test duration 50m per scenario \(lengthened from 5m by --min-requests 10/);
    const capped = run('--min-requests', '100');
    assert.match(capped.stderr, /capped at 2h; 8h20m would be needed/);
    assert.match(readFileSync(join(dir, 'load.report.md'), 'utf8'), /--min-requests 100 asked for 8h20m; capped at 2h/);
    assert.match(readFileSync(join(dir, 'load.report.md'), 'utf8'), /Even 2h is not enough/);
    // never shortens a longer --duration
    run('--min-requests', '10', '--duration', '1h');
    assert.match(readFileSync(join(dir, 'load.js'), 'utf8'), /"1h"/);
    assert.match(readFileSync(join(dir, 'load.report.md'), 'utf8'), /--min-requests 10 is already met at 1h/);
    // a --duration above the 2h cap that already meets the target is not reported as capped
    run('--min-requests', '30', '--duration', '3h');
    const met = readFileSync(join(dir, 'load.report.md'), 'utf8');
    assert.match(met, /--min-requests 30 is already met at 3h/);
    assert.doesNotMatch(met, /capped|## Low traffic/);
    // above the cap and still too short: the report names the real duration
    run('--min-requests', '100', '--duration', '3h');
    const short = readFileSync(join(dir, 'load.report.md'), 'utf8');
    assert.match(short, /--min-requests 100 asked for 8h20m; 3h from --duration is kept/);
    assert.match(short, /Even 3h is not enough/);
    // with --steps the hint gives the duration per step and the total
    const st = run('--steps', '1,2');
    assert.match(st.stderr, /Use a longer --duration \(50m per step, 1h41m in total, gives each at least 10\)/);
    for (const [flag, val, msg] of [['--min-requests', '0', /--min-requests must/], ['--steps', '1,0', /--steps must/], ['--steps', 'x', /--steps must/],
      ['--peak-window', '1.5', /--peak-window must/], ['--p95', '0', /--p95 must/]]) {
      const bad = run(flag, val);
      assert.equal(bad.status, 1, `${flag} ${val}`);
      assert.match(bad.stderr, msg);
    }
    const both = run('--avg', '--peak-window', '3');
    assert.match(both.stderr, /--peak-window works with --peak only/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const hasK6 = spawnSync('k6', ['version'], { stdio: 'ignore' }).status === 0;

test('k6 inspect accepts the generated script', { skip: hasK6 ? false : 'k6 is not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'logs2k6-k6-'));
  try {
    const f = join(dir, 'load.js');
    writeFileSync(f, scriptFor(sampleCsv()));
    const r = spawnSync('k6', ['inspect', f], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /constant-arrival-rate/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('k6 inspect accepts the --steps script', { skip: hasK6 ? false : 'k6 is not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'logs2k6-k6-steps-'));
  try {
    const f = join(dir, 'load.js');
    writeFileSync(f, scriptFor(sampleCsv(), { steps: [1, 5, 10], p95: 800, peakWindow: 3 }));
    const r = spawnSync('k6', ['inspect', f], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ramping-arrival-rate/);
    assert.match(r.stdout, /"target": 10|"target": \d+/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
