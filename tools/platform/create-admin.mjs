#!/usr/bin/env node
/**
 * Creates a DineCore platform (super) administrator. Run on a trusted machine:
 *
 *   node tools/platform/create-admin.mjs --email ops@example.com --name "Ops Admin"
 *
 * Prints a random password and the TOTP secret / otpauth URI ONCE. Add the
 * secret to an authenticator app, then store the password in a password manager.
 * Connects with DATABASE_MIGRATION_URL (owner) — the API role cannot create admins.
 *
 *   node tools/platform/create-admin.mjs --demo
 * DEVELOPMENT ONLY: creates ops@dinecore.demo with a FIXED password and TOTP
 * secret, used by the dev-only quick-login link on the platform login screen.
 * Refused when NODE_ENV=production.
 */
import { createCipheriv, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import argon2 from 'argon2';
import { generateSecret, generateURI } from 'otplib';
import pg from 'pg';

const root = resolve(import.meta.dirname, '..', '..');
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));

const { values } = parseArgs({ options: { email: { type: 'string' }, name: { type: 'string' }, demo: { type: 'boolean' } } });
const DEMO = { email: 'ops@dinecore.demo', name: 'Demo Platform Admin', password: 'demo-password-123', secret: 'DINECOREDEMOPLATFORMTOTPSECRETKY' };
if (values.demo && process.env.NODE_ENV === 'production') {
  console.error('--demo is for local development only.');
  process.exit(1);
}
const email = values.demo ? DEMO.email : values.email?.trim().toLowerCase();
const name = values.demo ? DEMO.name : values.name?.trim();
if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !name) {
  console.error('Usage: node tools/platform/create-admin.mjs --email <email> --name "<full name>"');
  process.exit(1);
}
const key = process.env.PLATFORM_MFA_KEY;
if (!key || Buffer.from(key, 'base64').length !== 32) {
  console.error('PLATFORM_MFA_KEY (32 bytes, base64) must be set — generate with: npm run keys:mfa');
  process.exit(1);
}

const password = values.demo ? DEMO.password : randomBytes(18).toString('base64url');
const secret = values.demo ? DEMO.secret : generateSecret();
const iv = randomBytes(12);
const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), iv);
const enc = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
const secretEnc = Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
const hash = await argon2.hash(password, { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1 });

const client = new pg.Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
await client.connect();
try {
  await client.query(
    values.demo
      ? `INSERT INTO core.platform_admins (email, full_name, password_hash, mfa_secret_enc) VALUES ($1, $2, $3, $4)
         ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, mfa_secret_enc = EXCLUDED.mfa_secret_enc,
                                           status = 'active', failed_login_count = 0, locked_until = NULL`
      : 'INSERT INTO core.platform_admins (email, full_name, password_hash, mfa_secret_enc) VALUES ($1, $2, $3, $4)',
    [email, name, hash, secretEnc],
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
console.log(`Password (shown once):  ${password}`);
console.log(`TOTP secret:            ${secret}`);
console.log(`Authenticator URI:      ${generateURI({ secret, label: email, issuer: 'DineCore Platform' })}\n`);
