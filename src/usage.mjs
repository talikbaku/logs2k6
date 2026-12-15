// @ts-check
// Read the usage table (CSV / JSON / JSONL) — the input contract shared with api-dead-ends.
// Columns: method,path,calls,first_seen,last_seen,status[,day][,hour]   (status = "200:120|500:3", hour = "2026-11-26T09")
// Every value here comes from production traffic, i.e. from whoever sent the requests: validate, never trust.

/**
 * @typedef {{ method: string, path: string, calls: number, first_seen: string, last_seen: string,
 *   status: Map<string, number>, day: string, hour: string }} UsageRow
 * @typedef {{ rows: UsageRow[], skipped: { reason: string, method: string, path: string, calls: number }[] }} UsageTable
 */

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
// A templated path: starts with '/', printable ASCII only, no whitespace / quotes / backslash / '@' (would change the host
// when appended to BASE_URL), no '?' or '#'. Placeholders like {id} are allowed.
const SAFE_PATH = /^\/[A-Za-z0-9\-._~!$&'()*+,;=:%{}/]*$/;
const PARAM = /\{([^{}]*)\}/g;

/** @param {string} path */
export function isSafePath(path) {
  if (typeof path !== 'string' || path.length > 300 || !SAFE_PATH.test(path) || path.startsWith('//')) return false;
  // no dot segments, encoded dots/slashes/backslashes or ';' path parameters: they could climb out of a BASE_URL prefix
  if (path.split('/').some((s) => s === '.' || s === '..') || /%2e|%2f|%5c|;/i.test(path)) return false;
  // every {placeholder} must be a plain identifier, and braces must be balanced
  const stripped = path.replace(PARAM, (_, name) => (/^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(name) && !['__proto__', 'constructor', 'prototype'].includes(name) ? '' : '\u0000'));
  return !/[{}\u0000]/.test(stripped);
}

/**
 * Route templates with `:name` segments (Express, APM resource names: /api/v1/orders/:id) → `{name}` placeholders.
 * Only whole segments that are a colon plus a plain identifier are converted; anything else is left for isSafePath.
 * @param {string} path
 */
export function normalizeTemplate(path) {
  return path.replace(/(^|\/):([A-Za-z_][A-Za-z0-9_]*)(?=\/|$)/g, '$1{$2}');
}

/** @param {string} path @returns {string[]} */
export function pathParams(path) {
  return [...path.matchAll(PARAM)].map((m) => m[1]);
}

/** @param {string} s */
export function parseStatus(s) {
  /** @type {Map<string, number>} */
  const m = new Map();
  for (const kv of String(s || '').split('|').filter(Boolean)) {
    const i = kv.lastIndexOf(':');
    if (i < 0) continue;
    const code = kv.slice(0, i).trim();
    const n = Number(kv.slice(i + 1));
    if (/^([1-5]\d\d|[1-5]xx)$/i.test(code) && Number.isFinite(n) && n >= 0) m.set(code, (m.get(code) || 0) + n);
  }
  return m;
}

/** Only real dates survive; anything else becomes ''. @param {unknown} v */
export function isoOrEmpty(v) {
  if (!v) return '';
  const s = String(v).trim();
  if (/^\d{10,13}(\.\d+)?$/.test(s)) { const n = Number(s); return new Date(n < 1e12 ? n * 1000 : n).toISOString(); }
  if (!/^\d{4}-\d\d-\d\d/.test(s) || !realDay(s.slice(0, 10))) return '';
  const t = Date.parse(s.replace(' UTC', 'Z').replace(' ', 'T'));
  return Number.isFinite(t) ? new Date(t).toISOString() : '';
}

/** A calendar day that exists: Date.parse rolls 2026-02-31 over to 2026-03-03, so check the round trip. @param {string} ymd */
function realDay(ymd) {
  const t = Date.parse(`${ymd}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === ymd;
}

/** 'YYYY-MM-DDTHH' (UTC) or ''. Accepts '2026-11-26T09', '2026-11-26 09', a full ISO time. @param {unknown} v */
export function hourOf(v) {
  if (!v) return '';
  const s = String(v).trim();
  const m = /^(\d{4}-\d\d-\d\d)[T ](\d\d)$/.exec(s);
  if (m) return Number(m[2]) < 24 && realDay(m[1]) ? `${m[1]}T${m[2]}` : '';
  const iso = isoOrEmpty(s);
  return iso ? iso.slice(0, 13) : '';
}

/** 'YYYY-MM-DD' or ''. @param {unknown} v */
export function dayOf(v) {
  if (!v) return '';
  const s = String(v).trim();
  if (/^\d{4}-\d\d-\d\d$/.test(s)) return realDay(s) ? s : '';
  const iso = isoOrEmpty(s);
  return iso ? iso.slice(0, 10) : '';
}

/**
 * Minimal RFC 4180 CSV parser (quotes, doubled quotes, CRLF).
 * @param {string} text
 * @returns {string[][]}
 */
export function parseCsv(text) {
  /** @type {string[][]} */
  const out = [];
  /** @type {string[]} */
  let row = [];
  let cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((x) => x !== '')) out.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x !== '')) out.push(row);
  return out;
}

/**
 * Parse the raw table text into plain records (no validation yet).
 * @param {string} text
 * @returns {Record<string, unknown>[]}
 */
export function parseRecords(text) {
  const t = text.replace(/^﻿/, '').trim();
  if (!t) return [];
  if (t.startsWith('[') || t.startsWith('{')) {
    try {
      const j = JSON.parse(t);
      const arr = Array.isArray(j) ? j : Array.isArray(j?.rows) ? j.rows : null;
      if (arr) return arr.filter((x) => x && typeof x === 'object');
    } catch { /* not a single JSON document — try JSONL */ }
    if (t.startsWith('{')) {
      return t.split(/\r?\n/).filter((l) => l.trim()).map((l, i) => {
        try { return JSON.parse(l); } catch { throw new Error(`line ${i + 1}: not valid JSON`); }
      }).filter((x) => x && typeof x === 'object');
    }
    throw new Error('input looks like JSON but cannot be parsed');
  }
  const [head, ...rest] = parseCsv(t);
  const cols = head.map((h) => h.trim().toLowerCase());
  for (const need of ['method', 'path', 'calls']) {
    if (!cols.includes(need)) throw new Error(`CSV header must contain "${need}" (got: ${printable(cols.join(',')).slice(0, 120)})`);
  }
  return rest.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i] ?? ''])));
}

/**
 * Validate and normalise records. Rows with an unsafe path or an unknown method are skipped (and reported).
 * @param {Record<string, unknown>[]} records
 * @returns {UsageTable}
 */
export function normalize(records) {
  /** @type {UsageRow[]} */
  const rows = [];
  /** @type {UsageTable['skipped']} */
  const skipped = [];
  for (const r of records) {
    const calls = Number(String(r.calls ?? '').replace(/[,_\s]/g, ''));
    const n = Number.isFinite(calls) && calls > 0 ? calls : 0;
    const method = String(r.method ?? '').trim().toUpperCase();
    const path = normalizeTemplate(String(r.path ?? '').trim());
    if (!METHODS.has(method)) { skipped.push({ reason: 'unknown method', method: printable(method), path: redactPath(path), calls: n }); continue; }
    if (!isSafePath(path)) { skipped.push({ reason: 'unsafe path', method, path: redactPath(path), calls: n }); continue; }
    if (!n) continue;
    const st = r.status instanceof Map ? r.status
      : r.status && typeof r.status === 'object' ? parseStatus(Object.entries(r.status).map(([k, v]) => `${k}:${v}`).join('|'))
      : parseStatus(String(r.status ?? ''));
    const hour = hourOf(r.hour);
    rows.push({
      method, path, calls: n,
      first_seen: isoOrEmpty(r.first_seen), last_seen: isoOrEmpty(r.last_seen),
      status: /** @type {Map<string, number>} */ (st),
      hour, day: hour ? hour.slice(0, 10) : dayOf(r.day),
    });
  }
  return { rows, skipped };
}

/**
 * A rejected path as it may appear in the report: no query or fragment, no scheme and host, no segment with '@'
 * (rejected rows are the ones most likely to carry tokens, e-mail addresses or internal hosts).
 * @param {string} path
 */
export function redactPath(path) {
  let p = String(path).replace(/[?#].*$/s, (m) => (m.length > 0 ? ' <query removed>' : ''));
  p = p.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '<absolute URL>').replace(/^\/\/[^/]*/, '<host>');
  p = p.split('/').map((seg) => (seg.includes('@') ? '<redacted>' : seg)).join('/');
  return printable(p);
}

/** For messages and the report only: drop control/odd characters, cap length. @param {string} s */
export function printable(s) {
  return String(s).replace(/[^\x20-\x7e]/g, '?').slice(0, 120);
}

/** @param {string} text */
export function readUsage(text) {
  return normalize(parseRecords(text));
}
