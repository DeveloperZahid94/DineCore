#!/usr/bin/env node
/**
 * Points a built web app at its production API (used by render.yaml).
 *   API_ORIGIN=https://api.example.com node tools/deploy/static-site.mjs staff-web
 *
 * REST and media go through the site's own address ("same-origin": the host
 * rewrites /api and /media to the API), so the SameSite=Strict sign-in cookie is
 * first-party. Websockets are not rewritten, so realtime connects to the API directly.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const app = process.argv[2];
if (!['customer-web', 'staff-web', 'platform-admin'].includes(app)) {
  console.error('Usage: API_ORIGIN=https://… node tools/deploy/static-site.mjs <customer-web|staff-web|platform-admin>');
  process.exit(1);
}
const origin = process.env.API_ORIGIN ?? '';
if (!/^https:\/\/[a-z0-9.-]+$/.test(origin)) {
  console.error('API_ORIGIN must be an https origin without a path, e.g. https://api.example.com');
  process.exit(1);
}
const file = join(resolve(import.meta.dirname, '..', '..'), 'dist', 'apps', app, 'browser', 'index.html');
const html = readFileSync(file, 'utf8');
const out = html.replace(
  /<meta name="dc-api" content="[^"]*"\s*\/?>/,
  `<meta name="dc-api" content="same-origin"><meta name="dc-realtime" content="${origin}">`,
);
if (out === html) {
  console.error(`No <meta name="dc-api"> found in ${file}`);
  process.exit(1);
}
writeFileSync(file, out);
console.log(`${app}: REST through its own address, realtime at ${origin}`);
