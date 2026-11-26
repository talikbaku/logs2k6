// @ts-check
// Short markdown report: the endpoint mix that went into the k6 script.

import { num } from './k6script.mjs';

/** @typedef {import('./rates.mjs').Mix} Mix */

/** Markdown-safe inline text: printable ASCII, no table/HTML/code breakers. @param {string} s */
export function md(s) {
  return String(s).replace(/[^\x20-\x7e]/g, '?').replace(/[\\`*_|<>[\]]/g, (c) => `\\${c}`);
}

/** @param {number} n */
const pct = (n) => `${n.toFixed(n >= 10 ? 0 : n >= 1 ? 1 : 2)}%`;

/**
 * @param {Mix} mix
 * @param {{ duration?: string, skipped?: { reason: string, method: string, path: string, calls: number }[], script?: string }} [opt]
 */
export function generateReport(mix, opt = {}) {
  const active = mix.endpoints.filter((e) => e.active);
  const activeShare = active.reduce((s, e) => s + e.share, 0);
  const activeRps = active.reduce((s, e) => s + e.effectiveRps, 0);
  const L = [
    '# logs2k6 load model',
    '',
    `- Basis: **${md(mix.mode === 'peak' ? 'peak' : 'average')}**, ${md(mix.period)}`,
    `- Calls in the period: ${mix.totalCalls}; total RPS in production: ${num(mix.totalCalls / mix.periodSeconds)}`,
    `- Scale: ${mix.scale} → test duration ${md(opt.duration || '5m')} per scenario`,
    `- **Active scenarios reproduce ${pct(activeShare)} of the traffic** in the period (${active.length} of ${mix.endpoints.length} generated endpoint(s), ${num(activeRps)} rps in the test).`,
    ...(opt.script ? [`- Script: \`${md(opt.script)}\` — run with \`BASE_URL=https://staging.example.test k6 run ${md(opt.script)}\``] : []),
    '',
    '## Mix',
    '',
    '| Endpoint | Share | RPS at basis | RPS in test | k6 rate | Status |',
    '|---|---:|---:|---:|---|---|',
    ...mix.endpoints.map((e) => `| ${md(e.method)} ${md(e.path)} | ${pct(e.share)} | ${num(e.rps)} | ${num(e.effectiveRps)} | ${e.rate}/${e.timeUnit} | ${e.active ? 'active' : 'disabled (write)'} |`),
    '',
  ];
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
    '- Set the `p(95)` threshold to your own target.',
    '- Writes are disabled unless generated with `--include-writes`; give them a real request body first.',
    '');
  return L.join('\n');
}
