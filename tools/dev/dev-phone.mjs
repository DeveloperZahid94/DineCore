#!/usr/bin/env node
/**
 * `npm run dev:phone`: like `npm run dev`, but the guest app is reachable from a
 * phone on the same Wi-Fi, and table QR codes point at this computer's network
 * address, so you can scan them with the phone camera.
 *
 * Nothing is written to .env: the overrides exist only while this runs.
 *   npm run dev:phone                 (auto-detects the Wi-Fi address)
 *   npm run dev:phone -- --ip 192.168.1.14
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..', '..');
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));

function lanAddress() {
  const flag = process.argv.indexOf('--ip');
  if (flag > 0 && process.argv[flag + 1]) return process.argv[flag + 1];
  const candidates = [];
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    if (/vEthernet|WSL|Hyper-V|VirtualBox|VMware|docker|Loopback/i.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) candidates.push({ name, address: a.address });
    }
  }
  // Prefer typical home / office Wi-Fi ranges.
  const score = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2);
  candidates.sort((x, y) => score(x.address) - score(y.address));
  return candidates[0]?.address;
}

const ip = lanAddress();
if (!ip) {
  console.error('Could not find this computer\'s Wi-Fi address. Run `ipconfig` and pass it: npm run dev:phone -- --ip 192.168.x.x');
  process.exit(1);
}

const guestUrl = `http://${ip}:4200`;
const origins = new Set((process.env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean));
for (const port of [4200, 4201, 4202]) {
  origins.add(`http://localhost:${port}`);
  origins.add(`http://${ip}:${port}`);
}
// Real environment variables win over .env, so the API picks these up without touching the file.
const env = { ...process.env, PUBLIC_ORDER_URL: guestUrl, CORS_ORIGINS: [...origins].join(',') };

console.log(`
  Phone testing on ${ip}
  ─────────────────────────────────────────────────────────────
  1. Phone and computer on the SAME Wi-Fi.
  2. Staff app on this computer: http://localhost:4201  →  Tables & QR
     (QR codes now point to ${guestUrl}/t/…)
  3. Scan a table QR with the phone camera, or open ${guestUrl}/demo
  If the phone cannot connect: allow "Node.js" on PRIVATE networks in
  Windows Firewall (the prompt appears the first time), and make sure the
  Wi-Fi is set to a Private network, not Public.
  Stop with Ctrl+C.
`);

const run = (args) => spawn('npx', args, { cwd: root, env, stdio: 'inherit', shell: true });
const children = [
  // The API runs directly (same command as `nx serve api`): Nx would reload .env over these overrides.
  run(['tsx', 'watch', '--clear-screen=false', '--tsconfig', 'tsconfig.base.json', 'apps/api/src/main.ts']),
  run(['nx', 'run-many', '-t', 'serve', '-p', 'staff-web', 'platform-admin', '--parallel=2', '--output-style=stream']),
  run(['nx', 'serve', 'customer-web', '--host', '0.0.0.0']),
];

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (!c.killed) c.kill();
  setTimeout(() => process.exit(0), 1500).unref();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const c of children) c.on('exit', (code) => { if (!stopping && code) { console.error(`A dev server exited (code ${code}); stopping the rest.`); stop(); } });
