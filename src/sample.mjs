// @ts-check
// Synthetic hourly usage table for a fake "Shop API". No real data: names, numbers and dates are made up.

/** [method, path, calls per hour at the daily peak, 5xx ratio, 404 ratio] @type {[string, string, number, number, number][]} */
const SHOP = [
  ['GET', '/api/v1/products', 21000, 0, 0],
  ['GET', '/api/v1/products/{id}', 14000, 0, 0.01],
  ['GET', '/api/v1/users/me', 8200, 0, 0],
  ['GET', '/api/v1/cart', 6600, 0, 0],
  ['GET', '/api/v1/categories', 3900, 0, 0],
  ['GET', '/api/v1/products/{id}/reviews', 2400, 0, 0.02],
  ['POST', '/api/v1/cart/items', 1900, 0.002, 0],
  ['GET', '/api/v1/orders', 1100, 0, 0],
  ['GET', '/api/v1/orders/{id}', 900, 0, 0.01],
  ['POST', '/api/v1/orders', 420, 0.01, 0],
  ['DELETE', '/api/v1/cart/items/{itemId}', 380, 0, 0.03],
  ['POST', '/api/v1/payments', 310, 0.02, 0],
  ['GET', '/api/v1/search', 260, 0.001, 0],
  ['HEAD', '/health', 120, 0, 0],
  ['PATCH', '/api/v1/users/me', 45, 0, 0],
  ['GET', '/api/v1/legacy/catalog', 12, 0, 0],
];

/** Small deterministic PRNG (mulberry32). @param {number} seed */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @param {{ seed?: number, days?: number, start?: string }} [opt]
 * @returns {string} CSV with an hour column
 */
export function sampleCsv(opt = {}) {
  const rand = rng(opt.seed ?? 42);
  const days = opt.days ?? 2;
  const start = Date.parse(`${opt.start || '2026-11-23'}T00:00:00Z`);
  const lines = ['method,path,calls,first_seen,last_seen,status,day,hour'];
  for (let h = 0; h < days * 24; h++) {
    const t = new Date(start + h * 3600e3).toISOString();
    const hour = t.slice(0, 13);
    const hod = h % 24;
    // daily curve: low at night, peak around 14:00 UTC; the last day is a bit busier (a "sale")
    const curve = 0.15 + 0.85 * Math.max(0, Math.sin(((hod - 5) / 18) * Math.PI)) ** 1.5;
    const boost = h >= (days - 1) * 24 ? 1.3 : 1;
    for (const [method, path, peak, e5, e4] of SHOP) {
      const calls = Math.round(peak * curve * boost * (0.9 + rand() * 0.2));
      if (!calls) continue;
      const n5 = Math.round(calls * e5), n4 = Math.round(calls * e4);
      const ok = method === 'POST' ? '201' : method === 'DELETE' ? '204' : '200';
      const status = [`${ok}:${calls - n5 - n4}`, n4 ? `404:${n4}` : '', n5 ? `500:${n5}` : ''].filter(Boolean).join('|');
      const last = new Date(start + h * 3600e3 + 3599e3).toISOString();
      lines.push([method, path, calls, t, last, status, hour.slice(0, 10), hour].join(','));
    }
  }
  return lines.join('\n') + '\n';
}
