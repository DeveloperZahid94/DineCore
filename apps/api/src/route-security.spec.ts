import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { createApp } from './app';
import { loadEnv } from './config/env';
import { TokenService } from './common/security/tokens';
import type { Database } from './infrastructure/database/db';
import type { Mailer } from './infrastructure/mail/mailer';
import { MediaStore } from './infrastructure/storage/media-store';
import type { ServiceGate } from './modules/platform/service-gate';

/**
 * Every route the API serves, called without signing in. Only the routes listed as
 * public may answer; all others must refuse with 401 before reaching the database.
 * A new route that forgets its guard fails here.
 */
const PUBLIC = [/^\/health/, /^\/ready/, /^\/api\/v1\/auth\//, /^\/api\/v1\/public\//, /^\/api\/v1\/platform\/auth\//];

interface RouteInfo { method: string; path: string }

function listRoutes(stack: unknown[], prefix = ''): RouteInfo[] {
  const out: RouteInfo[] = [];
  for (const layer of stack as { route?: { path: string; methods: Record<string, boolean> }; handle?: { stack?: unknown[] }; rawPath?: unknown }[]) {
    if (layer.route) {
      for (const m of Object.keys(layer.route.methods)) out.push({ method: m.toUpperCase(), path: prefix + layer.route.path });
    } else if (layer.handle?.stack) {
      const at = typeof layer.rawPath === 'string' && layer.rawPath !== '/' ? layer.rawPath : '';
      out.push(...listRoutes(layer.handle.stack, prefix + at));
    }
  }
  return out;
}

describe('route security', () => {
  let server: Server;
  let base = '';
  let tokens: TokenService;
  let routes: RouteInfo[] = [];
  let dbCalls = 0;

  beforeAll(async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const priv = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const env = loadEnv({
      NODE_ENV: 'test', DATABASE_URL: 'postgres://nobody@localhost:1/none', CORS_ORIGINS: 'http://localhost:4201',
      JWT_PRIVATE_KEY: priv, JWT_PUBLIC_KEY: pub, PLATFORM_MFA_KEY: randomBytes(32).toString('base64'),
    });
    tokens = await TokenService.create(priv, pub);
    const refuse = () => { dbCalls++; throw new Error('the database must not be reached without a sign-in'); };
    const db = { tenant: refuse, system: refuse, platform: refuse, guest: refuse, ping: refuse, close: refuse } as unknown as Database;
    const gate = { staff: (_q: unknown, _s: unknown, next: () => void) => next(), status: refuse, changed: refuse, assertOpen: refuse } as unknown as ServiceGate;
    const app = createApp({
      env, db, tokens, gate, logger: pino({ level: 'silent' }), mailer: {} as Mailer,
      media: new MediaStore(mkdtempSync(join(tmpdir(), 'dc-media-'))),
    });
    routes = listRoutes((app as unknown as { router: { stack: unknown[] } }).router.stack);
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((done) => server.close(() => done())));

  const url = (path: string) => base + path.replace(/:\w+/g, '00000000-0000-4000-8000-000000000001').replace(/\*\w*|\{[^}]*\}/g, 'x');
  const call = (r: RouteInfo, authorization?: string) =>
    fetch(url(r.path), {
      method: r.method,
      headers: { 'Content-Type': 'application/json', ...(authorization ? { Authorization: authorization } : {}) },
      body: r.method === 'GET' || r.method === 'HEAD' ? undefined : '{}',
    });
  const guarded = () => routes.filter((r) => !PUBLIC.some((p) => p.test(r.path)));

  it('finds the routes', () => {
    expect(routes.length).toBeGreaterThan(150);
    expect(guarded().some((r) => r.path.startsWith('/api/v1/platform/'))).toBe(true);
  });

  it('refuses every non-public route without a sign-in, before the database', async () => {
    const open: string[] = [];
    for (const r of guarded()) {
      const res = await call(r);
      if (res.status !== 401) open.push(`${r.method} ${r.path} → ${res.status}`);
    }
    expect(open).toEqual([]);
    expect(dbCalls).toBe(0);
  });

  it('refuses forged, unsigned and cross-realm tokens', async () => {
    const staff = guarded().filter((r) => !r.path.startsWith('/api/v1/platform/'));
    const platform = guarded().filter((r) => r.path.startsWith('/api/v1/platform/'));
    const staffToken = await tokens.signAccessToken({
      id: '00000000-0000-4000-8000-000000000002', tenantId: '00000000-0000-4000-8000-000000000003', role: 'owner',
      permissions: ['tenant.manage'], allBranches: true, branchIds: [], sessionId: '00000000-0000-4000-8000-000000000004',
    } as unknown as Parameters<TokenService['signAccessToken']>[0]);
    const platformToken = await tokens.signPlatformToken({ id: '00000000-0000-4000-8000-000000000005', email: 'a@b.c', sessionId: '00000000-0000-4000-8000-000000000006' });
    const [head, body] = staffToken.split('.');
    const unsigned = `${head}.${body}.`;
    const wrong = [];
    for (const r of platform.slice(0, 40)) if ((await call(r, `Bearer ${staffToken}`)).status !== 401) wrong.push(`staff token on ${r.method} ${r.path}`);
    for (const r of staff.slice(0, 40)) {
      if ((await call(r, `Bearer ${platformToken}`)).status !== 401) wrong.push(`platform token on ${r.method} ${r.path}`);
      if ((await call(r, `Bearer ${unsigned}`)).status !== 401) wrong.push(`unsigned token on ${r.method} ${r.path}`);
      if ((await call(r, 'Bearer not-a-token')).status !== 401) wrong.push(`garbage on ${r.method} ${r.path}`);
    }
    expect(wrong).toEqual([]);
    expect(dbCalls).toBe(0);
  });
});
