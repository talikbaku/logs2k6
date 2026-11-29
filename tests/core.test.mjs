// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readUsage, isSafePath, parseStatus, hourOf } from '../src/usage.mjs';
import { computeMix, peakHour, toArrival, parseDuration, coveredSeconds } from '../src/rates.mjs';
import { sampleCsv } from '../src/sample.mjs';

const HOURLY = `method,path,calls,first_seen,last_seen,status,hour
GET,/api/v1/products,3600,2026-11-25T09:00:00Z,2026-11-25T09:59:59Z,200:3600,2026-11-25T09
GET,/api/v1/products,7200,2026-11-25T10:00:00Z,2026-11-25T10:59:59Z,200:7100|500:100,2026-11-25T10
POST,/api/v1/orders,1800,2026-11-25T10:00:00Z,2026-11-25T10:59:59Z,201:1800,2026-11-25T10
GET,/api/v1/products,1800,2026-11-25T11:00:00Z,2026-11-25T11:59:59Z,200:1800,2026-11-25T11
`;

test('parseStatus keeps only real status codes', () => {
  assert.deepEqual([...parseStatus('200:120|500:3|=cmd:9|2xx:1')], [['200', 120], ['500', 3], ['2xx', 1]]);
});

test('hourOf accepts the hour format and ISO times, rejects junk', () => {
  assert.equal(hourOf('2026-11-26T09'), '2026-11-26T09');
  assert.equal(hourOf('2026-11-26T09:41:00Z'), '2026-11-26T09');
  assert.equal(hourOf('2026-11-26T25'), '');
  assert.equal(hourOf('soon'), '');
});

test('peak hour = hour with max total calls; ties → earliest', () => {
  const { rows } = readUsage(HOURLY);
  assert.equal(peakHour(rows), '2026-11-25T10');
  const tie = readUsage('method,path,calls,hour\nGET,/a,5,2026-11-25T12\nGET,/b,5,2026-11-25T08\n').rows;
  assert.equal(peakHour(tie), '2026-11-25T08');
});

test('RPS at the peak hour = calls in that hour / 3600', () => {
  const mix = computeMix(readUsage(HOURLY).rows, { mode: 'peak', minShare: 0 });
  assert.equal(mix.basis, 'hour');
  assert.equal(mix.periodSeconds, 3600);
  const get = mix.endpoints.find((e) => e.method === 'GET');
  const post = mix.endpoints.find((e) => e.method === 'POST');
  assert.equal(get?.rps, 2);
  assert.equal(post?.rps, 0.5);
  assert.equal(Math.round((get?.share || 0) * 100) / 100, 80);
});

test('average RPS = all calls / hours from first to last hour (inclusive)', () => {
  const mix = computeMix(readUsage(HOURLY).rows, { mode: 'avg', minShare: 0 });
  assert.equal(mix.periodSeconds, 3 * 3600);
  assert.equal(mix.endpoints[0].rps, (3600 + 7200 + 1800) / (3 * 3600));
});

test('scale multiplies RPS; arrival rate is an integer >= 1 with a fitting time unit', () => {
  const mix = computeMix(readUsage(HOURLY).rows, { mode: 'peak', scale: 0.1, minShare: 0 });
  const get = mix.endpoints.find((e) => e.method === 'GET');
  assert.ok(Math.abs((get?.testRps || 0) - 0.2) < 1e-9);
  assert.deepEqual(toArrival(25.4), { rate: 25, timeUnit: '1s', effectiveRps: 25 });
  assert.deepEqual(toArrival(0.5), { rate: 30, timeUnit: '1m', effectiveRps: 0.5 });
  assert.equal(toArrival(0.0001).rate, 1);
  assert.equal(toArrival(0.0001).timeUnit, '1h');
});

test('table without hour: RPS from first_seen..last_seen; midnight last_seen covers that whole day', () => {
  const csv = 'method,path,calls,first_seen,last_seen,status\nGET,/x,86400,2026-11-24T00:00:00Z,2026-11-24T00:00:00Z,200:86400\n';
  const { rows } = readUsage(csv);
  assert.equal(coveredSeconds(rows), 86400);
  const mix = computeMix(rows, { mode: 'peak' });
  assert.equal(mix.basis, 'span');
  assert.equal(mix.endpoints[0].rps, 1);
  assert.ok(mix.warnings.some((w) => /falls back/.test(w)));
});

test('table without hour or usable times: clear error, or --window for the average', () => {
  const { rows } = readUsage('method,path,calls\nGET,/x,3600\n');
  assert.throws(() => computeMix(rows, { mode: 'avg' }), /--window/);
  const mix = computeMix(rows, { mode: 'avg', windowSeconds: 3600 });
  assert.equal(mix.endpoints[0].rps, 1);
  // default mode (--peak) honours --window too when there is no hour/day column
  const peak = computeMix(rows, { windowSeconds: 7200 });
  assert.equal(peak.basis, 'window');
  assert.equal(peak.endpoints[0].rps, 0.5);
});

test('daily table: --peak takes the busiest day over 24 h, with a note', () => {
  const csv = 'method,path,calls,day\nGET,/x,86400,2026-11-24\nGET,/x,172800,2026-11-25\n';
  const mix = computeMix(readUsage(csv).rows, { mode: 'peak' });
  assert.equal(mix.basis, 'day');
  assert.equal(mix.endpoints[0].rps, 2);
  assert.ok(mix.warnings.length);
});

test('--top, --min-share (percent) and --exclude-method filter endpoints', () => {
  const csv = 'method,path,calls,hour\nGET,/a,900,2026-11-25T10\nGET,/b,60,2026-11-25T10\nDELETE,/c,30,2026-11-25T10\nGET,/d,10,2026-11-25T10\n';
  const mix = computeMix(readUsage(csv).rows, { top: 2, minShare: 2, excludeMethods: new Set(['DELETE']) });
  assert.deepEqual(mix.endpoints.map((e) => e.path), ['/a', '/b']);
  assert.deepEqual(mix.dropped.map((d) => [d.path, d.reason]), [['/c', 'method excluded'], ['/d', 'share below 2%']]);
});

test('writes are inactive by default, active with includeWrites', () => {
  const rows = readUsage(HOURLY).rows;
  assert.equal(computeMix(rows, { minShare: 0 }).endpoints.find((e) => e.method === 'POST')?.active, false);
  assert.equal(computeMix(rows, { minShare: 0, includeWrites: true }).endpoints.find((e) => e.method === 'POST')?.active, true);
});

test('unsafe paths and unknown methods are rejected, not passed on', () => {
  for (const p of ['/a b', '/a"b', '/a\\b', '/x\u2028y', '//evil.test/x', '@evil.test/x', 'http://evil.test/', '/a?q=1', '/a/{x-y}', '/a/{', '/a`b']) {
    assert.equal(isSafePath(p), false, p);
  }
  assert.equal(isSafePath('/api/v1/orders/{id}/items/{itemId}'), true);
  const { rows, skipped } = readUsage('method,path,calls\nGET,/ok,1\nGET,"/x""y",1\nBREW,/pot,1\nGET,/a b,1\n');
  assert.deepEqual(rows.map((r) => r.path), ['/ok']);
  assert.equal(skipped.length, 3);
});

test('JSON and JSONL inputs are accepted', () => {
  const json = JSON.stringify([{ method: 'get', path: '/a', calls: 5, hour: '2026-11-25T10', status: { 200: 5 } }]);
  assert.equal(readUsage(json).rows[0].method, 'GET');
  const jsonl = '{"method":"GET","path":"/a","calls":1}\n{"method":"HEAD","path":"/b","calls":2}\n';
  assert.equal(readUsage(jsonl).rows.length, 2);
  assert.equal(readUsage(JSON.stringify({ rows: [{ method: 'GET', path: '/a', calls: 1 }] })).rows.length, 1);
});

test('parseDuration', () => {
  assert.equal(parseDuration('5m'), 300);
  assert.equal(parseDuration('1h30m'), 5400);
  assert.ok(Number.isNaN(parseDuration('5 minutes')));
  assert.ok(Number.isNaN(parseDuration('0s')));
});

test('sample is synthetic, deterministic and hourly', () => {
  const a = sampleCsv(), b = sampleCsv();
  assert.equal(a, b);
  const { rows, skipped } = readUsage(a);
  assert.equal(skipped.length, 0);
  assert.ok(rows.every((r) => r.hour && r.path.startsWith('/')));
  assert.equal(new Set(rows.map((r) => r.hour)).size, 48);
});

test('rejected rows never copy queries, hosts or @-segments into the report', async () => {
  const { generateReport } = await import('../src/report.mjs');
  const csv = 'method,path,calls,hour\n'
    + 'GET,/api/reset?token=sk_live_SECRET123&email=alice@corp.example,5,2026-11-26T09\n'
    + 'GET,https://internal-prod.corp.example/api/v1/x?api_key=AKIA123,5,2026-11-26T09\n'
    + 'GET,/users/bob@corp.example/profile,5,2026-11-26T09\n'
    + 'GET,/products,100,2026-11-26T09\n';
  const { rows, skipped } = readUsage(csv);
  assert.equal(skipped.length, 3);
  const mix = computeMix(rows, {});
  const report = generateReport(mix, { duration: '5m', skipped, script: 'load.js' });
  for (const leak of ['SECRET123', 'AKIA123', 'internal-prod', 'alice', 'bob@', 'corp.example']) assert.ok(!report.includes(leak), leak);
  assert.match(report, /Rejected input rows/);
  assert.match(report, /unsafe path/);
});

test('CSV header errors carry no control characters', () => {
  assert.throws(() => readUsage('meth\x1b]0;PWNED\x07od,path\n'), (e) => /^[\x20-\x7e]*$/.test(e.message));
});

test('dot segments, encoded separators, ; and prototype names are unsafe paths', () => {
  for (const p of ['/api/../admin', '/api/./x', '/%2e%2e/etc', '/a%2Fb', '/a%5cb', '/a;b/x', '/a/{__proto__}', '/a/{constructor}', '/a/{prototype}']) {
    assert.equal(isSafePath(p), false, p);
  }
  assert.equal(isSafePath('/api/v1.2/items/{id}'), true);
});

test('large tables do not overflow the call stack', () => {
  const rows = Array.from({ length: 200000 }, (_, i) => ({
    method: 'GET', path: `/p${i % 50}`, calls: 1, status: new Map(),
    first_seen: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
    last_seen: new Date(Date.UTC(2026, 0, 2) + i * 1000).toISOString(),
  }));
  assert.ok(coveredSeconds(rows) > 0);
});
