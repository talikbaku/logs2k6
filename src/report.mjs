// @ts-check
// Short markdown report: the endpoint mix that went into the k6 script.

import { num } from './k6script.mjs';
import { parseDuration, formatDuration, rampSeconds, stepPlan, expectedRequests, lowTraffic,
  durationForMinRequests, LOW_TRAFFIC_REQUESTS, MAX_DURATION_SECONDS } from './rates.mjs';

/** @typedef {import('./rates.mjs').Mix} Mix */

/** Markdown-safe inline text: printable ASCII, no table/HTML/code breakers. @param {string} s */
export function md(s) {
  return String(s).replace(/[^\x20-\x7e]/g, '?').replace(/[\\`*_|<>[\]]/g, (c) => `\\${c}`);
}

/** @param {number} n */
const pct = (n) => `${n.toFixed(n >= 10 ? 0 : n >= 1 ? 1 : 2)}%`;

/** Expected request count, rounded for display. @param {number} n */
export const reqs = (n) => (n >= 10 ? String(Math.round(n)) : n >= 1 ? n.toFixed(1) : n.toFixed(2));

/**
 * Low-traffic check shared by the report and the CLI: active endpoints that expect fewer than `min` requests.
 * @param {Mix} mix @param {{ duration?: string, steps?: number[], minRequests?: number }} opt
 */
export function lowTrafficCheck(mix, opt) {
  const seconds = parseDuration(opt.duration || '5m') || 300;
  const min = opt.minRequests || LOW_TRAFFIC_REQUESTS;
  const low = lowTraffic(mix, seconds, min, opt.steps);
  const fix = low.length ? durationForMinRequests(mix, min, opt.steps) : null;
  return { seconds, min, low, fix };
}

/**
 * @param {Mix} mix
 * @param {{ duration?: string, skipped?: { reason: string, method: string, path: string, calls: number }[], script?: string,
 *   p95?: number, steps?: number[], minRequests?: { n: number, seconds: number, wanted: number, capped: boolean, from: string } }} [opt]
 *   minRequests: set when --min-requests chose the duration (`from` = the --duration it started from)
 */
export function generateReport(mix, opt = {}) {
  const active = mix.endpoints.filter((e) => e.active);
  const activeShare = active.reduce((s, e) => s + e.share, 0);
  const duration = opt.duration || '5m';
  const steps = opt.steps?.length ? opt.steps : null;
  // per-endpoint step plans (rps per step), shared by the summary, the step table and the request total
  const plans = steps ? active.map((e) => stepPlan(e, steps)) : [];
  const activeRps = steps ? plans.reduce((s, p) => s + p.rps[0], 0) : active.reduce((s, e) => s + e.effectiveRps, 0);
  const chk = lowTrafficCheck(mix, { duration, steps: steps || undefined, minRequests: opt.minRequests?.n });
  const ex = expectedRequests(mix, chk.seconds, steps || undefined);
  const rarest = ex.length ? ex.reduce((a, b) => (b.requests < a.requests ? b : a)) : null;
  const ramp = steps ? rampSeconds(chk.seconds) : 0;
  const total = steps ? steps.length * chk.seconds + (steps.length - 1) * ramp : chk.seconds;
  const mr = opt.minRequests;
  const fromSec = mr ? parseDuration(mr.from) || 0 : 0;
  const durationNote = !mr ? ''
    : !active.length ? ` (--min-requests ${mr.n}: no active endpoints to check)`
    : fromSec >= mr.wanted ? ` (--min-requests ${mr.n} is already met at ${md(mr.from)})`
    : mr.capped && fromSec >= MAX_DURATION_SECONDS ? ` (--min-requests ${mr.n} asked for ${formatDuration(mr.wanted)}; ${md(mr.from)} from --duration is kept, see Low traffic)`
    : mr.capped ? ` (--min-requests ${mr.n} asked for ${formatDuration(mr.wanted)}; capped at ${formatDuration(MAX_DURATION_SECONDS)}, see Low traffic)`
    : ` (lengthened from ${md(mr.from)} by --min-requests ${mr.n}: the rarest active endpoint needs ${md(duration)} to get ${mr.n} requests)`;
  const sent = steps ? plans.reduce((s, p) => s + p.rps.reduce((a, r) => a + r * chk.seconds, 0), 0) : ex.reduce((s, x) => s + x.requests, 0);
  const sample = !active.length ? '' : ` That is a share of calls, not a sample size: in ${md(formatDuration(total))} the test sends about ${reqs(sent)} requests${rarest ? `, the rarest active endpoint (${md(rarest.endpoint.method)} ${md(rarest.endpoint.path)}) about ${reqs(rarest.requests)}${steps ? ' at the lowest step' : ''}` : ''}.`;
  const L = [
    '# logs2k6 load model',
    '',
    `- Basis: **${md(mix.mode === 'peak' ? 'peak' : 'average')}**, ${md(mix.period)}`,
    `- Calls in the period: ${mix.totalCalls}; total RPS in production: ${num(mix.totalCalls / mix.periodSeconds)}`,
    steps
      ? `- Scale: ${mix.scale} → ${steps.length} steps of ${md(duration)} each, ${formatDuration(ramp)} ramps between (${md(formatDuration(total))} in total)${durationNote}`
      : `- Scale: ${mix.scale} → test duration ${md(duration)} per scenario${durationNote}`,
    `- **Active scenarios reproduce ${pct(activeShare)} of the traffic mix** in the period (${active.length} of ${mix.endpoints.length} generated endpoint(s), ${num(activeRps)} rps in the test${steps ? ' at step 1' : ''}).${sample}`,
    opt.p95 ? `- Latency target: \`p(95) < ${Number(opt.p95)} ms\` (from --p95).`
      : '- Latency target: **none set**. The run fails only on errors (`http_req_failed` ≥ 1 %); add a target with `--p95 <ms>` or the commented line in the script.',
    ...(opt.script ? [`- Script: \`${md(opt.script)}\` — run with \`BASE_URL=https://staging.example.test k6 run ${md(opt.script)}\``] : []),
    '',
    '## Mix',
    '',
    '| Endpoint | Share | RPS at basis | RPS in test | k6 rate | Status |',
    '|---|---:|---:|---:|---|---|',
    ...mix.endpoints.map((e) => `| ${md(e.method)} ${md(e.path)} | ${pct(e.share)} | ${num(e.rps)} | ${num(e.effectiveRps)} | ${e.rate}/${e.timeUnit} | ${e.active ? 'active' : 'disabled (write)'} |`),
    '',
  ];
  if (steps) {
    L.push('## Steps', '',
      `Each endpoint scenario uses \`ramping-arrival-rate\`: it holds each step for ${md(duration)} (\`DURATION\`), with a ${formatDuration(ramp)} ramp to the next. Steps multiply the scaled rate; VU limits are sized for the highest step.`, '',
      '| Step | × scaled rate | RPS in test | Starts at | Holds for |', '|---:|---:|---:|---:|---|');
    steps.forEach((m, i) => {
      const rps = plans.reduce((s, p) => s + p.rps[i], 0);
      L.push(`| ${i + 1} | ${m} | ${num(rps)} | ${i ? formatDuration(i * (chk.seconds + ramp)) : '0s'} | ${md(duration)} |`);
    });
    L.push('', 'Watch `dropped_iterations`: when the target cannot keep up, k6 sends less than the step asks for.', '');
  }
  if (chk.low.length) {
    const fix = chk.fix;
    L.push('## Low traffic', '',
      `${chk.low.length} active endpoint(s) expect fewer than ${chk.min} requests in ${md(duration)}${steps ? ' at the lowest step' : ''}: too few samples for latency percentiles or error rates.`, '',
      '| Endpoint | k6 rate | Expected requests |', '|---|---|---:|',
      ...chk.low.slice(0, 50).map((x) => `| ${md(x.endpoint.method)} ${md(x.endpoint.path)} | ${x.endpoint.rate}/${x.endpoint.timeUnit} | ${reqs(x.requests)} |`),
      '',
      fix && !fix.capped
        ? `Use a longer \`--duration\` (or \`DURATION\` at run time): ${md(formatDuration(fix.seconds))} gives every active endpoint at least ${chk.min} requests; \`--min-requests ${chk.min}\` picks it for you.`
        : `Even ${formatDuration(Math.max(MAX_DURATION_SECONDS, chk.seconds))} is not enough for every endpoint at this scale: raise \`--scale\`, drop rare endpoints with \`--min-share\`, or accept fewer samples for them.`,
      '');
  }
  if (mix.dropped.length) {
    L.push('## Not in the script', '', '| Endpoint | Share | Reason |', '|---|---:|---|');
    for (const d of mix.dropped.slice(0, 50)) L.push(`| ${md(d.method)} ${md(d.path)} | ${pct(d.share)} | ${md(d.reason)} |`);
    if (mix.dropped.length > 50) L.push(`| … ${mix.dropped.length - 50} more | | |`);
    L.push('');
  }
  if (opt.skipped?.length) {
    L.push('## Rejected input rows', '', '| Method | Path | Calls | Reason |', '|---|---|---:|---|');
    for (const s of opt.skipped.slice(0, 20)) L.push(`| ${md(s.method)} | ${md(s.path)} | ${s.calls} | ${md(s.reason)} |`);
    L.push('');
  }
  if (mix.warnings.length) L.push('## Notes', '', ...mix.warnings.map((w) => `- ${md(w)}`), '');
  L.push('## Before you run', '',
    '- Point `BASE_URL` at a test or staging environment, never production.',
    '- Replace path parameter placeholders (`PARAMS` in the script) with IDs that exist there.',
    opt.p95 ? '- Check that the `p(95)` threshold is your real target.' : '- Decide on a latency target and set it with `--p95 <ms>`; without one, a slow but error-free run passes.',
    '- Writes are disabled unless generated with `--include-writes`; give them a real request body first.',
    ...(mr ? ['- `DURATION` at run time overrides the duration chosen by `--min-requests`.'] : []),
    '');
  return L.join('\n');
}
