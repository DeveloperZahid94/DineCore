#!/usr/bin/env node
/**
 * Creates a ready-to-use local .env from .env.example:
 *   - random database passwords (superuser, owner, app role)
 *   - a fresh Ed25519 key pair for access tokens
 *   - a key that encrypts restaurants' email and WhatsApp secrets
 *
 *   npm run setup                 (refuses to overwrite an existing .env)
 *   npm run setup -- --force      (replace it; you must then recreate the database volume)
 *   npm run setup -- --out <file> (write somewhere else, e.g. for testing)
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..', '..');
const { values } = parseArgs({ options: { force: { type: 'boolean' }, out: { type: 'string' } } });
const target = values.out ? resolve(values.out) : join(root, '.env');

if (existsSync(target) && !values.force && !values.out) {
  console.log('.env already exists — nothing changed. (Use --force to replace it.)');
  process.exit(0);
}

const secret = () => randomBytes(24).toString('base64url');
const pg = { su: secret(), owner: secret(), app: secret() };
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const oneLine = (pem) => pem.trim().replace(/\n/g, '\\n');

const values_ = {
  POSTGRES_SUPERUSER_PASSWORD: pg.su,
  DINECORE_OWNER_PASSWORD: pg.owner,
  DINECORE_APP_PASSWORD: pg.app,
  DATABASE_MIGRATION_URL: `postgresql://dinecore_owner:${pg.owner}@localhost:5433/dinecore`,
  DATABASE_URL: `postgresql://dinecore_app:${pg.app}@localhost:5433/dinecore`,
  JWT_PRIVATE_KEY: `"${oneLine(privateKey.export({ type: 'pkcs8', format: 'pem' }))}"`,
  JWT_PUBLIC_KEY: `"${oneLine(publicKey.export({ type: 'spki', format: 'pem' }))}"`,
  PLATFORM_MFA_KEY: randomBytes(32).toString('base64'),
};

const template = readFileSync(join(root, '.env.example'), 'utf8');
const out = template
  .split(/\r?\n/)
  .map((line) => {
    const m = /^([A-Z_]+)=/.exec(line);
    return m && m[1] in values_ ? `${m[1]}=${values_[m[1]]}` : line;
  })
  .join('\n');

writeFileSync(target, out, { mode: 0o600 });
console.log(`Created ${values.out ? target : '.env'} with random passwords and fresh keys.`);
if (values.force) {
  console.log('NOTE: database passwords changed. Recreate the local database: docker compose down -v && docker compose up -d --wait');
}
