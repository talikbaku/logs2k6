// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readUsage } from '../src/usage.mjs';
import { computeMix } from '../src/rates.mjs';
import { generateScript, lit, scenarioNames } from '../src/k6script.mjs';
import { generateReport, md } from '../src/report.mjs';
import { sampleCsv } from '../src/sample.mjs';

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
  assert.match(s, /http_req_duration: \['p\(95\)<500'\]/);
  nodeCheck(s);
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
