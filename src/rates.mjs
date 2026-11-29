// @ts-check
// From usage rows to a load model: per-endpoint RPS at the peak hour (or on average) and the share of traffic.

/** @typedef {import('./usage.mjs').UsageRow} UsageRow */
/**
 * @typedef {{ method: string, path: string, calls: number, share: number, rps: number, testRps: number,
 *   active: boolean, rate: number, timeUnit: string, effectiveRps: number }} Endpoint
 * @typedef {{ method: string, path: string, calls: number, share: number, reason: string }} Dropped
 * @typedef {{ mode: 'peak'|'avg', basis: 'hour'|'day'|'span'|'window', period: string, periodSeconds: number,
 *   totalCalls: number, scale: number, endpoints: Endpoint[], dropped: Dropped[], warnings: string[] }} Mix
 */

export const SAFE_METHODS = new Set(['GET', 'HEAD']);

/**
 * Parse a k6-style duration ('90s', '5m', '1h30m'). Returns seconds, or NaN if invalid.
 * @param {string} s
 */
export function parseDuration(s) {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(String(s || '').trim());
  if (!m || !(m[1] || m[2] || m[3])) return NaN;
  const sec = Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
  return sec > 0 ? sec : NaN;
}

/**
 * The hour with the most calls in total (all endpoints, before any filter). Ties → the earliest hour.
 * @param {UsageRow[]} rows
 * @returns {string} 'YYYY-MM-DDTHH' or ''
 */
export function peakHour(rows) {
  return busiest(rows, 'hour');
}

/** @param {UsageRow[]} rows @param {'hour'|'day'} key */
function busiest(rows, key) {
  /** @type {Map<string, number>} */
  const tot = new Map();
  for (const r of rows) if (r[key]) tot.set(r[key], (tot.get(r[key]) || 0) + r.calls);
  let best = '', max = -1;
  for (const [k, n] of [...tot].sort((a, b) => (a[0] < b[0] ? -1 : 1))) if (n > max) { best = k; max = n; }
  return best;
}

/** Number of hours / days from the first to the last bucket, inclusive. @param {string[]} keys @param {'hour'|'day'} unit */
function bucketSpan(keys, unit) {
  const ts = keys.map((k) => Date.parse(unit === 'hour' ? `${k}:00:00Z` : `${k}T00:00:00Z`)).filter(Number.isFinite);
  if (!ts.length) return 0;
  const step = unit === 'hour' ? 3600e3 : 86400e3;
  return Math.round((maxOf(ts) - minOf(ts)) / step) + 1;
}

/**
 * Seconds covered by first_seen..last_seen. A last_seen exactly at midnight UTC is taken as a day-granular
 * timestamp ("seen on that day"), so the window is extended to the end of that day.
 * @param {UsageRow[]} rows
 */
export function coveredSeconds(rows) {
  const f = rows.map((r) => Date.parse(r.first_seen)).filter(Number.isFinite);
  const l = rows.map((r) => Date.parse(r.last_seen)).filter(Number.isFinite);
  if (!f.length || !l.length) return 0;
  let end = maxOf(l);
  if (end % 86400e3 === 0) end += 86400e3;
  return Math.max(0, (end - minOf(f)) / 1000);
}

/** Max / min without spreading (a spread of 100k+ values overflows the call stack). @param {number[]} a */
function maxOf(a) { let m = -Infinity; for (const x of a) if (x > m) m = x; return m; }
/** @param {number[]} a */
function minOf(a) { let m = Infinity; for (const x of a) if (x < m) m = x; return m; }

/**
 * k6 constant-arrival-rate needs an integer rate per timeUnit. Pick the unit that keeps it >= 1 and reasonably precise.
 * @param {number} rps
 * @returns {{ rate: number, timeUnit: string, effectiveRps: number }}
 */
export function toArrival(rps) {
  if (rps >= 10) { const rate = Math.round(rps); return { rate, timeUnit: '1s', effectiveRps: rate }; }
  if (rps * 60 >= 1) { const rate = Math.round(rps * 60); return { rate, timeUnit: '1m', effectiveRps: rate / 60 }; }
  const rate = Math.max(1, Math.round(rps * 3600));
  return { rate, timeUnit: '1h', effectiveRps: rate / 3600 };
}

/**
 * @param {UsageRow[]} rows
 * @param {{ mode?: 'peak'|'avg', scale?: number, top?: number, minShare?: number, excludeMethods?: Set<string>,
 *   includeWrites?: boolean, windowSeconds?: number }} [opt]   minShare is a percent (0.5 = 0.5 %)
 * @returns {Mix}
 */
export function computeMix(rows, opt = {}) {
  const mode = opt.mode || 'peak';
  const scale = opt.scale ?? 1;
  const top = opt.top ?? 20;
  const minShare = opt.minShare ?? 0;
  const exclude = opt.excludeMethods || new Set();
  /** @type {string[]} */
  const warnings = [];
  if (!rows.length) throw new Error('the usage table has no valid rows');
  if (!(scale > 0)) throw new Error('--scale must be a positive number');

  /** @type {UsageRow[]} */
  let used = rows;
  /** @type {Mix['basis']} */
  let basis;
  let period = '', periodSeconds = 0;

  const hourly = rows.filter((r) => r.hour);
  const daily = rows.filter((r) => r.day);
  if (opt.windowSeconds && mode === 'avg') {
    basis = 'window'; periodSeconds = opt.windowSeconds; period = `${opt.windowSeconds} s (--window)`;
  } else if (hourly.length) {
    basis = 'hour';
    if (hourly.length < rows.length) warnings.push(`${rows.length - hourly.length} row(s) without an hour were ignored`);
    if (mode === 'peak') {
      const h = peakHour(hourly);
      used = hourly.filter((r) => r.hour === h); periodSeconds = 3600; period = `${h}:00 UTC (peak hour)`;
    } else {
      const hours = bucketSpan([...new Set(hourly.map((r) => r.hour))], 'hour');
      used = hourly; periodSeconds = hours * 3600; period = `${hours} h average`;
    }
  } else if (daily.length) {
    basis = 'day';
    if (daily.length < rows.length) warnings.push(`${rows.length - daily.length} row(s) without a day were ignored`);
    if (mode === 'peak') {
      const d = busiest(daily, 'day');
      used = daily.filter((r) => r.day === d); periodSeconds = 86400; period = `${d} (busiest day, 24 h average)`;
      warnings.push('no hour column: the "peak" is the busiest day averaged over 24 h; real hourly peaks are usually higher. Export with --hourly for a true peak.');
    } else {
      const days = bucketSpan([...new Set(daily.map((r) => r.day))], 'day');
      used = daily; periodSeconds = days * 86400; period = `${days} day average`;
    }
  } else {
    // no hour/day: only an average is possible; --window (if given) wins over first_seen..last_seen in both modes
    if (opt.windowSeconds) { basis = 'window'; periodSeconds = opt.windowSeconds; period = `${opt.windowSeconds} s (--window, average)`; }
    else {
      basis = 'span';
      periodSeconds = coveredSeconds(rows);
      if (!periodSeconds) throw new Error('cannot tell the traffic window: no hour/day columns and first_seen..last_seen is empty or zero. Pass --window (e.g. --window 24h).');
      period = `${Math.round(periodSeconds / 3600)} h from first_seen..last_seen (average)`;
    }
    if (mode === 'peak') warnings.push('no hour column: --peak falls back to the average over the whole window. Export with --hourly for a true peak.');
  }

  // aggregate per endpoint
  /** @type {Map<string, { method: string, path: string, calls: number }>} */
  const acc = new Map();
  for (const r of used) {
    const k = `${r.method} ${r.path}`;
    const o = acc.get(k) || { method: r.method, path: r.path, calls: 0 };
    o.calls += r.calls; acc.set(k, o);
  }
  const all = [...acc.values()].sort((a, b) => b.calls - a.calls || (a.method + a.path < b.method + b.path ? -1 : 1));
  const totalCalls = all.reduce((s, e) => s + e.calls, 0);
  /** @type {Endpoint[]} */
  const endpoints = [];
  /** @type {Dropped[]} */
  const dropped = [];
  for (const e of all) {
    const share = totalCalls ? (e.calls / totalCalls) * 100 : 0;
    const reason = exclude.has(e.method) ? `method excluded`
      : share < minShare ? `share below ${minShare}%`
      : endpoints.length >= top ? `outside --top ${top}`
      : '';
    if (reason) { dropped.push({ ...e, share, reason }); continue; }
    const rps = e.calls / periodSeconds;
    const testRps = rps * scale;
    endpoints.push({ ...e, share, rps, testRps, active: SAFE_METHODS.has(e.method) || !!opt.includeWrites, ...toArrival(testRps) });
  }
  return { mode, basis, period, periodSeconds, totalCalls, scale, endpoints, dropped, warnings };
}
