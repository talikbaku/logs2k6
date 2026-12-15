// @ts-check
// From usage rows to a load model: per-endpoint RPS at the peak hour (or on average) and the share of traffic.

/** @typedef {import('./usage.mjs').UsageRow} UsageRow */
/**
 * @typedef {{ method: string, path: string, calls: number, share: number, rps: number, testRps: number,
 *   active: boolean, rate: number, timeUnit: string, effectiveRps: number }} Endpoint
 * @typedef {{ method: string, path: string, calls: number, share: number, reason: string }} Dropped
 * @typedef {{ mode: 'peak'|'avg', basis: 'hour'|'day'|'span'|'window', period: string, periodSeconds: number,
 *   totalCalls: number, scale: number, peakWindow: number, endpoints: Endpoint[], dropped: Dropped[], warnings: string[] }} Mix
 */

/** Longest test duration --min-requests may choose (per scenario, or per step with --steps). */
export const MAX_DURATION_SECONDS = 7200;
/** Fewer expected requests than this per active endpoint triggers the low-traffic warning. */
export const LOW_TRAFFIC_REQUESTS = 10;
/** Short history: fewer hours than this (or fewer than 3 days) in the table. */
export const SHORT_HISTORY_HOURS = 72;

/** @type {Record<string, number>} */
const UNIT_SECONDS = { '1s': 1, '1m': 60, '1h': 3600 };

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

/**
 * The busiest n consecutive clock hours (hours missing from the table count as 0), inside the table's span.
 * Ties → the earliest window. If the table spans fewer than n hours, the whole span is used.
 * @param {UsageRow[]} rows   rows with an hour
 * @param {number} n
 * @returns {{ start: string, end: string, hours: Set<string>, length: number }}   end is exclusive ('YYYY-MM-DDTHH')
 */
export function peakWindow(rows, n) {
  /** @type {Map<number, number>} */
  const tot = new Map();
  for (const r of rows) {
    const t = Date.parse(`${r.hour}:00:00Z`);
    if (Number.isFinite(t)) tot.set(t, (tot.get(t) || 0) + r.calls);
  }
  const key = (/** @type {number} */ t) => new Date(t).toISOString().slice(0, 13);
  if (!tot.size) return { start: '', end: '', hours: new Set(), length: 0 };
  const ts = [...tot.keys()];
  const first = minOf(ts), span = Math.round((maxOf(ts) - first) / 3600e3) + 1;
  const len = Math.min(n, span);
  let best = 0, bestSum = -1, sum = 0;
  for (let i = 0; i < span; i++) {
    sum += tot.get(first + i * 3600e3) || 0;
    if (i >= len) sum -= tot.get(first + (i - len) * 3600e3) || 0;
    if (i >= len - 1 && sum > bestSum) { bestSum = sum; best = i - len + 1; }
  }
  const start = first + best * 3600e3;
  const hours = new Set(Array.from({ length: len }, (_, i) => key(start + i * 3600e3)));
  return { start: key(start), end: key(start + len * 3600e3), hours, length: len };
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
 *   includeWrites?: boolean, windowSeconds?: number, peakWindow?: number }} [opt]   minShare is a percent (0.5 = 0.5 %);
 *   peakWindow = hours averaged for --peak on an hourly table (default 1)
 * @returns {Mix}
 */
export function computeMix(rows, opt = {}) {
  const mode = opt.mode || 'peak';
  const scale = opt.scale ?? 1;
  const top = opt.top ?? 20;
  const minShare = opt.minShare ?? 0;
  const exclude = opt.excludeMethods || new Set();
  const win = opt.peakWindow ?? 1;
  /** @type {string[]} */
  const warnings = [];
  if (!rows.length) throw new Error('the usage table has no valid rows');
  if (!(scale > 0)) throw new Error('--scale must be a positive number');
  if (!Number.isInteger(win) || win < 1) throw new Error('--peak-window must be a positive whole number of hours');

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
      const span = bucketSpan([...new Set(hourly.map((r) => r.hour))], 'hour');
      const days = new Set(hourly.map((r) => r.day)).size;
      if (win === 1) {
        const h = peakHour(hourly);
        used = hourly.filter((r) => r.hour === h); periodSeconds = 3600; period = `${h}:00 UTC (peak hour)`;
      } else {
        const w = peakWindow(hourly, win);
        used = hourly.filter((r) => w.hours.has(r.hour)); periodSeconds = w.length * 3600;
        period = `${w.start}:00 to ${w.end}:00 UTC (busiest ${w.length} h, average)`;
        if (w.length < win) warnings.push(`--peak-window ${win} is longer than the table (${w.length} h): the whole table is averaged`);
      }
      if (span < SHORT_HISTORY_HOURS || days < 3) {
        warnings.push(`short history: the hourly data covers ${span} h on ${days} day(s), so the peak rests on `
          + (win === 1 ? `a single hour out of ${span}. Prefer 3 or more days of hourly data, or average the busiest hours with --peak-window (e.g. 3).`
            : `one ${Math.min(win, span)} h window out of ${span} h. Prefer 3 or more days of hourly data.`));
      }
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
      const days = new Set(daily.map((r) => r.day)).size;
      if (days < 3) warnings.push(`short history: the table covers ${days} day(s), so the peak rests on very few days. Prefer 3 or more days of data.`);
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

  if (win > 1 && !(basis === 'hour' && mode === 'peak')) warnings.push(`--peak-window ${win} needs an hour column and --peak; ignored`);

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
  return { mode, basis, period, periodSeconds, totalCalls, scale, peakWindow: win, endpoints, dropped, warnings };
}

/** Seconds → k6 duration string ('25m', '1h30m', '45s'). @param {number} sec */
export function formatDuration(sec) {
  const t = Math.max(1, Math.ceil(sec));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return `${h ? `${h}h` : ''}${m ? `${m}m` : ''}${s ? `${s}s` : ''}`;
}

/** Ramp between two --steps levels: 10 % of the step, between 5 s and 60 s. @param {number} stepSeconds */
export function rampSeconds(stepSeconds) {
  return Math.min(60, Math.max(5, Math.round(stepSeconds / 10)));
}

/**
 * k6 arrival-rate plan for --steps (multipliers of the scaled rate). The timeUnit is picked for the lowest step,
 * so steps below 1 keep their precision (0.04 x 1 rps is 144/1h, not 1/1m), and every target is computed in it
 * from the exact scaled rate.
 * @param {Endpoint} e @param {number[]} steps
 * @returns {{ timeUnit: string, targets: number[], rps: number[] }}
 */
export function stepPlan(e, steps) {
  const timeUnit = toArrival(e.testRps * minOf(steps)).timeUnit;
  const sec = UNIT_SECONDS[timeUnit];
  const targets = steps.map((m) => Math.max(1, Math.round(e.testRps * m * sec)));
  return { timeUnit, targets, rps: targets.map((t) => t / sec) };
}

/**
 * Requests each active endpoint gets in `seconds` of test (at its slowest step when steps are given).
 * @param {Mix} mix @param {number} seconds @param {number[]} [steps]
 * @returns {{ endpoint: Endpoint, rps: number, requests: number }[]}
 */
export function expectedRequests(mix, seconds, steps) {
  return mix.endpoints.filter((e) => e.active).map((e) => {
    const rps = steps?.length ? minOf(stepPlan(e, steps).rps) : e.effectiveRps;
    return { endpoint: e, rps, requests: rps * seconds };
  });
}

/**
 * Active endpoints that expect fewer than `min` requests in `seconds`, rarest first.
 * @param {Mix} mix @param {number} seconds @param {number} min @param {number[]} [steps]
 */
export function lowTraffic(mix, seconds, min, steps) {
  return expectedRequests(mix, seconds, steps).filter((x) => x.requests < min).sort((a, b) => a.requests - b.requests);
}

/**
 * The shortest duration (whole minutes above 60 s) that gives every active endpoint at least `min` requests,
 * capped at MAX_DURATION_SECONDS. `wanted` is the uncapped value.
 * @param {Mix} mix @param {number} min @param {number[]} [steps]
 * @returns {{ seconds: number, wanted: number, capped: boolean }}
 */
export function durationForMinRequests(mix, min, steps) {
  const ex = expectedRequests(mix, 1, steps);
  if (!ex.length) return { seconds: 0, wanted: 0, capped: false };
  let need = Math.max(1, Math.ceil(min / minOf(ex.map((x) => x.rps)) - 1e-9));
  if (need > 60) need = Math.ceil(need / 60) * 60;
  return { seconds: Math.min(need, MAX_DURATION_SECONDS), wanted: need, capped: need > MAX_DURATION_SECONDS };
}
