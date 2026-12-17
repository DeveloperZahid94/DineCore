#!/usr/bin/env node
/**
 * Checks a live deployment from outside. Read-only: signs nobody in, creates nothing.
 *   node tools/deploy/check.mjs
 *   API=https://… SITES=https://…,https://… node tools/deploy/check.mjs
 */
import { createHash } from 'node:crypto';

const api = process.env.API ?? 'https://dinecore-api.onrender.com';
const sites = (process.env.SITES ?? 'https://dinecore-order.onrender.com,https://dinecore-staff.onrender.com,https://dinecore-admin.onrender.com').split(',');
let bad = 0;
const ok = (c, label, extra = '') => {
  if (!c) bad++;
  console.log(`${c ? '✓' : '✗'} ${label}${c ? '' : `  ${extra}`}`);
};
const get = (u, o = {}) => fetch(u, { signal: AbortSignal.timeout(120_000), redirect: 'manual', ...o });

console.log('Waking the API (up to a minute on the free plan)…');
let r = await get(`${api}/ready`).catch((e) => ({ status: e.message }));
ok(r.status === 200, 'API is up and reaches the database', `status ${r.status}`);

for (const s of sites) {
  r = await get(s);
  const html = await r.text();
  ok(r.status === 200 && html.includes('content="same-origin"') && html.includes(`name="dc-realtime" content="${api}"`), `${s} serves the production build`, `status ${r.status}`);
  ok(r.headers.get('content-security-policy')?.includes("script-src 'self'") && r.headers.get('x-frame-options') === 'DENY', `${s} sends security headers`);
  ok((await get(`${s}/some/app/page`)).status === 200, `${s} opens deep links`);
  // Without a session this must be the API's own JSON error, which proves POST passes through the rewrite.
  r = await get(`${s}/api/v1/auth/refresh`, { method: 'POST', headers: { origin: s, 'x-dinecore-client': '1' } });
  const body = await r.json().catch(() => null);
  ok(r.status === 401 && body?.error, `${s} passes sign-in requests to the API`, `status ${r.status}`);
}
r = await get(`${api}/api/v1/auth/refresh`, { method: 'POST', headers: { origin: 'https://evil.example', 'x-dinecore-client': '1' } });
ok(r.status === 403, 'API refuses unknown origins', `status ${r.status}`);

// Rate limits are per visitor address. The limiter publishes a hash of the address it saw.
const ip = (await (await get('https://api.ipify.org')).text()).trim();
const hash = (v) => createHash('sha256').update(v).digest('hex').slice(0, 12);
const FAKE = '203.0.113.9';
const seen = async (base, headers = {}) => {
  const h = (await get(`${base}/api/v1/branches`, { headers })).headers.get('ratelimit-policy') ?? '';
  const pk = /pk=:([^:]+):/.exec(h)?.[1];
  return pk ? Buffer.from(pk, 'base64').toString() : 'none';
};
for (const base of [api, sites[1] ?? sites[0]]) {
  const plain = await seen(base);
  const spoof = await seen(base, { 'x-forwarded-for': FAKE });
  ok(spoof !== 'none' && spoof !== hash(FAKE), `${base}: visitor address cannot be faked`, 'lower TRUST_PROXY in render.yaml');
  if (plain !== hash(ip)) console.log(`! ${base}: limits are shared between visitors (safe, but strict). TRUST_PROXY may need to go up.`);
}
console.log(bad ? `\n${bad} check(s) failed.` : '\nAll checks passed.');
process.exit(bad ? 1 : 0);
