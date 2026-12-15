// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readUsage, isSafePath, parseStatus, hourOf, normalizeTemplate } from '../src/usage.mjs';
import { computeMix, peakHour, peakWindow, toArrival, parseDuration, coveredSeconds, formatDuration, rampSeconds,
  stepPlan, expectedRequests, lowTraffic, durationForMinRequests } from '../src/rates.mjs';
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
  // impossible calendar days are rejected, not rolled over (2026-02-31 is not 2026-03-03)
  assert.equal(hourOf('2026-02-31T05'), '');
  assert.equal(hourOf('2026-02-31T05:00:00Z'), '');
  assert.equal(hourOf('2028-02-29T05'), '2028-02-29T05');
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

test(':name route segments become {name} placeholders and merge with {name} rows', () => {
  assert.equal(normalizeTemplate('/api/v1/orders/:id'), '/api/v1/orders/{id}');
  assert.equal(normalizeTemplate('/api/v1/orders/:orderId/items/:item_id'), '/api/v1/orders/{orderId}/items/{item_id}');
  assert.equal(normalizeTemplate('/:id'), '/{id}');
  // not a whole plain segment: left alone
  assert.equal(normalizeTemplate('/v1/things:batch'), '/v1/things:batch');
  assert.equal(normalizeTemplate('/a/:id.json'), '/a/:id.json');
  const { rows, skipped } = readUsage('method,path,calls,hour\nGET,/api/v1/orders/:id,5,2026-11-25T10\nGET,/api/v1/orders/{id},3,2026-11-25T10\nGET,/a/:__proto__,1,2026-11-25T10\n');
  assert.deepEqual(rows.map((r) => r.path), ['/api/v1/orders/{id}', '/api/v1/orders/{id}']);
  assert.equal(skipped.length, 1, 'prototype names stay rejected after normalising');
  const mix = computeMix(rows, { minShare: 0 });
  assert.equal(mix.endpoints.length, 1);
  assert.equal(mix.endpoints[0].calls, 8);
});

test('--peak-window: busiest n consecutive hours, gaps count as 0, ties → earliest', () => {
  const csv = 'method,path,calls,hour\nGET,/a,100,2026-11-25T08\nGET,/a,10,2026-11-25T09\nGET,/a,60,2026-11-25T11\nGET,/a,60,2026-11-25T12\nGET,/a,5,2026-11-25T13\n';
  const { rows } = readUsage(csv);
  assert.equal(peakHour(rows), '2026-11-25T08');
  const w = peakWindow(rows, 2);
  assert.equal(w.start, '2026-11-25T11');
  assert.equal(w.end, '2026-11-25T13');
  // 08-10 = 110 (10:00 is missing, counts as 0) vs 11-13 = 125
  assert.equal(peakWindow(rows, 3).start, '2026-11-25T11');
  assert.equal(peakWindow(rows, 99).length, 6, 'longer than the table: the whole span');
  const mix = computeMix(rows, { peakWindow: 2, minShare: 0 });
  assert.equal(mix.periodSeconds, 7200);
  assert.equal(mix.endpoints[0].rps, 120 / 7200);
  assert.match(mix.period, /2026-11-25T11:00 to 2026-11-25T13:00 UTC \(busiest 2 h, average\)/);
  assert.ok(computeMix(rows, { peakWindow: 99 }).warnings.some((w) => /longer than the table/.test(w)));
  assert.throws(() => computeMix(rows, { peakWindow: 0 }), /--peak-window/);
  // without an hour column it is ignored, with a note
  const daily = readUsage('method,path,calls,day\nGET,/x,10,2026-11-24\n').rows;
  assert.ok(computeMix(daily, { peakWindow: 3 }).warnings.some((w) => /--peak-window 3 needs an hour column/.test(w)));
});

test('short history (< 72 h or < 3 days) is noted for --peak; 3 days of hourly data is not', () => {
  const short = computeMix(readUsage(HOURLY).rows, { minShare: 0 });
  assert.ok(short.warnings.some((w) => /short history: the hourly data covers 3 h on 1 day\(s\)/.test(w)));
  assert.ok(short.warnings.some((w) => /--peak-window/.test(w)));
  const long = computeMix(readUsage(sampleCsv({ days: 3 })).rows, { minShare: 0 });
  assert.ok(!long.warnings.some((w) => /short history/.test(w)));
  assert.ok(!computeMix(readUsage(HOURLY).rows, { mode: 'avg' }).warnings.some((w) => /short history/.test(w)));
  const daily = readUsage('method,path,calls,day\nGET,/x,10,2026-11-24\nGET,/x,10,2026-11-25\n').rows;
  assert.ok(computeMix(daily, {}).warnings.some((w) => /short history: the table covers 2 day/.test(w)));
});

const LOW = 'method,path,calls,hour\nGET,/a,240,2026-11-25T10\nGET,/b,30,2026-11-25T10\nGET,/c,12,2026-11-25T10\n';

test('expected requests per endpoint and the low-traffic list', () => {
  const mix = computeMix(readUsage(LOW).rows, { minShare: 0 });
  assert.deepEqual(mix.endpoints.map((e) => `${e.rate}/${e.timeUnit}`), ['4/1m', '30/1h', '12/1h']);
  const ex = expectedRequests(mix, 300);
  assert.deepEqual(ex.map((x) => Math.round(x.requests * 100) / 100), [20, 2.5, 1]);
  assert.deepEqual(lowTraffic(mix, 300, 10).map((x) => x.endpoint.path), ['/c', '/b'], 'rarest first');
  assert.deepEqual(lowTraffic(mix, 3600, 10).map((x) => x.endpoint.path), []);
  // with steps the lowest step counts
  assert.deepEqual(stepPlan(mix.endpoints[2], [1, 5, 0.5]), { timeUnit: '1h', targets: [12, 60, 6], rps: [12 / 3600, 60 / 3600, 6 / 3600] });
  assert.equal(expectedRequests(mix, 3600, [0.5, 2])[2].requests, 6);
});

test('durationForMinRequests: shortest whole-minute duration, capped at 2h', () => {
  const mix = computeMix(readUsage(LOW).rows, { minShare: 0 });
  // /c at 12/h needs 3000 s for 10 requests → 50 min
  assert.deepEqual(durationForMinRequests(mix, 10), { seconds: 3000, wanted: 3000, capped: false });
  const big = durationForMinRequests(mix, 100);
  assert.equal(big.seconds, 7200);
  assert.equal(big.capped, true);
  assert.equal(formatDuration(big.wanted), '8h20m');
  assert.equal(durationForMinRequests(mix, 1).seconds, 300);
  assert.equal(formatDuration(2280), '38m');
  assert.equal(formatDuration(5430), '1h30m30s');
  assert.equal(rampSeconds(300), 30);
  assert.equal(rampSeconds(30), 5);
  assert.equal(rampSeconds(7200), 60);
});

test('steps below 1 keep their precision: the time unit comes from the lowest step', () => {
  const mix = computeMix(readUsage('method,path,calls,hour\nGET,/a,36000,2026-11-25T10\nGET,/b,600,2026-11-25T10\n').rows, { minShare: 0 });
  const [a, b] = mix.endpoints.map((e) => stepPlan(e, [0.04, 0.1, 1]));
  // /a: 10 rps → 0.4, 1, 10 rps (was 1, 1, 10 when rounded per second)
  assert.deepEqual({ u: a.timeUnit, t: a.targets }, { u: '1m', t: [24, 60, 600] });
  assert.deepEqual(a.rps, [0.4, 1, 10]);
  // /b: 1/6 rps → 0.0067, 0.0167, 0.167 rps (was 1/1m for the first two steps)
  assert.deepEqual({ u: b.timeUnit, t: b.targets }, { u: '1h', t: [24, 60, 600] });
  // a first step other than 1 is not the scaled rate
  const c = stepPlan(mix.endpoints[0], [2, 4]);
  assert.deepEqual({ u: c.timeUnit, t: c.targets }, { u: '1s', t: [20, 40] });
});

test('hour rows on impossible days are rejected, so --peak-window never picks a window for calls it then drops', () => {
  const { rows } = readUsage('method,path,calls,hour\nGET,/a,1000,2026-02-31T05\nGET,/a,10,2026-03-03T04\nGET,/a,10,2026-03-03T06\nGET,/a,1,2026-03-01T00\n');
  assert.equal(rows.filter((r) => r.hour).length, 3);
  const mix = computeMix(rows, { peakWindow: 3, minShare: 0 });
  assert.equal(mix.totalCalls, 20);
});
