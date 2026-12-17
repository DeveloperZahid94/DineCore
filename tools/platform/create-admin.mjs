#!/usr/bin/env node
/**
 * Creates a DineCore platform (super) administrator. Run on a trusted machine:
 *
 *   node tools/platform/create-admin.mjs --email ops@example.com --name "Ops Admin"
 *
 * Prints a random password ONCE. Store it in a password manager.
 * Connects with DATABASE_MIGRATION_URL (owner) — the API role cannot create admins.
 *
 *   node tools/platform/create-admin.mjs --reset --email ops@example.com
 * Forgotten password: sets a new random one, unlocks the account and signs it out everywhere.
 *
 *   node tools/platform/create-admin.mjs --demo
 * DEVELOPMENT ONLY: creates ops@dinecore.demo with a FIXED password, used by
 * the dev-only quick-login link on the platform login screen.
 * Refused when NODE_ENV=production.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import argon2 from 'argon2';
import pg from 'pg';

const root = resolve(import.meta.dirname, '..', '..');
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));

const { values } = parseArgs({ options: { email: { type: 'string' }, name: { type: 'string' }, demo: { type: 'boolean' }, reset: { type: 'boolean' } } });
const DEMO = { email: 'ops@dinecore.demo', name: 'Demo Platform Admin', password: 'demo-password-123' };
if (values.demo && process.env.NODE_ENV === 'production') {
  console.error('--demo is for local development only.');
  process.exit(1);
}
const email = values.demo ? DEMO.email : values.email?.trim().toLowerCase();
const name = values.demo ? DEMO.name : values.name?.trim();
if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || (!name && !values.reset)) {
  console.error('Usage: node tools/platform/create-admin.mjs --email <email> --name "<full name>"   (or: --reset --email <email>)');
  process.exit(1);
}

const password = values.demo ? DEMO.password : randomBytes(18).toString('base64url');
const hash = await argon2.hash(password, { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1 });

const client = new pg.Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
await client.connect();
if (values.reset) {
  const { rowCount } = await client
    .query(
      `WITH a AS (UPDATE core.platform_admins SET password_hash = $2, failed_login_count = 0, locked_until = NULL WHERE email = $1 RETURNING id),
            s AS (UPDATE core.platform_sessions SET revoked_at = now() WHERE admin_id IN (SELECT id FROM a) AND revoked_at IS NULL)
       INSERT INTO core.audit_logs (actor_type, actor_id, action, entity_type, entity_id)
       SELECT 'platform_admin', id, 'platform.password_reset', 'platform_admin', id FROM a`,
      [email, hash],
    )
    .finally(() => client.end());
  if (!rowCount) {
    console.error('No admin with this email.');
    process.exit(1);
  }
  console.log(`\nPassword reset for: ${email}\nPassword (shown once):  ${password}\n`);
  process.exit(0);
}
try {
  await client.query(
    // mfa_secret_enc is a leftover of the former authenticator sign-in: kept empty.
    values.demo
      ? `INSERT INTO core.platform_admins (email, full_name, password_hash, mfa_secret_enc) VALUES ($1, $2, $3, '')
         ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, mfa_secret_enc = EXCLUDED.mfa_secret_enc,
                                           status = 'active', failed_login_count = 0, locked_until = NULL`
      : `INSERT INTO core.platform_admins (email, full_name, password_hash, mfa_secret_enc) VALUES ($1, $2, $3, '')`,
    [email, name, hash],
  );
} catch (e) {
  if (e.code === '23505' && values.demo) {
    console.log('Demo platform admin already exists (ops@dinecore.demo).');
    process.exit(0);
  }
  console.error(e.code === '23505' ? 'An admin with this email already exists.' : e.message);
  process.exit(1);
} finally {
  await client.end();
}

console.log(`\nPlatform admin created: ${email}`);
console.log(`Password (shown once):  ${password}\n`);
