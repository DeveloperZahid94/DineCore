#!/usr/bin/env node
/**
 * One-time preparation of a Neon project for DineCore. Run on your own computer:
 *   node tools/deploy/neon-setup.mjs
 *
 * Asks for the Neon connection string, then creates the same least-privilege
 * roles as db/bootstrap/00_roles.sql, with fresh random passwords, for the
 * database named in that string (it must be empty). Also generates the production signing and encryption keys.
 * Tables are NOT created here: CI applies the migrations.
 *
 *   node tools/deploy/neon-setup.mjs --add-sql-role
 * For a project prepared before the SQL editor existed: only adds its restricted role.
 *
 * Results go to var/deploy/ (git-ignored). Refuses to run twice, because new
 * keys would sign everybody out and make stored provider secrets unreadable.
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import pg from 'pg';

const dir = join(resolve(import.meta.dirname, '..', '..'), 'var', 'deploy');
const envFile = join(dir, 'production.env');
const pasteFile = join(dir, 'paste-into-render-and-github.txt');

function fail(msg) {
  console.error(`\n${msg}`);
  process.exit(1);
}
const addSqlRole = process.argv.includes('--add-sql-role');
if (existsSync(envFile) && !addSqlRole) fail(`Already set up: ${envFile} exists. Delete it only if you really want new passwords and keys.`);

let input = process.env.NEON_URL;
if (!input) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  input = await rl.question('Paste the Neon connection string (postgresql://neondb_owner:…): ');
  rl.close();
}
let admin;
try {
  admin = new URL(input.trim().replace(/^psql\s+/, '').replace(/^['"]|['"]$/g, ''));
  if (!/^postgres(ql)?:$/.test(admin.protocol)) throw new Error();
} catch {
  fail('That is not a postgresql:// connection string.');
}
const DB = decodeURIComponent(admin.pathname.slice(1));
if (!DB) fail('The connection string has no database name.');
// Realtime uses LISTEN/NOTIFY, which Neon supports only on the direct (non-pooled) host.
admin.hostname = admin.hostname.replace('-pooler.', '.');
// Always verify the server's certificate, also with future versions of the driver.
if (admin.searchParams.get('sslmode') === 'require') admin.searchParams.set('sslmode', 'verify-full');

const run = async (url, work) => {
  const c = new pg.Client({ connectionString: url.href, application_name: 'dinecore-setup' });
  await c.connect();
  try {
    return await work(c);
  } finally {
    await c.end();
  }
};
const SQL_ROLE = ['CREATE ROLE dinecore_sql NOLOGIN NOCREATEDB NOCREATEROLE', 'GRANT dinecore_sql TO dinecore_owner'];
if (addSqlRole) {
  try {
    await run(admin, async (c) => {
      const { rowCount } = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = 'dinecore_sql'`);
      for (const q of rowCount ? SQL_ROLE.slice(1) : SQL_ROLE) await c.query(q);
    });
  } catch (err) {
    fail(`Could not add the role: ${err.message}`);
  }
  console.log('\nThe SQL editor role is ready.');
  process.exit(0);
}
const password = () => randomBytes(30).toString('base64url');
const owner = password();
const app = password();

try {
  await run(admin, async (c) => {
    const { rows } = await c.query(
      `SELECT (SELECT count(*)::int FROM pg_roles WHERE rolname IN ('dinecore_owner','dinecore_exec','dinecore_sql','dinecore_app')) AS roles,
              (SELECT count(*)::int FROM pg_class k JOIN pg_namespace n ON n.oid = k.relnamespace
                WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema') AS objects`,
    );
    if (rows[0].roles || rows[0].objects) throw new Error('This database is not empty or already has DineCore roles. Use a new, empty database.');
    await c.query(`CREATE ROLE dinecore_owner LOGIN NOCREATEDB NOCREATEROLE PASSWORD ${c.escapeLiteral(owner)}`);
    await c.query(`CREATE ROLE dinecore_exec NOLOGIN NOCREATEDB NOCREATEROLE`);
    await c.query(`CREATE ROLE dinecore_app LOGIN NOCREATEDB NOCREATEROLE PASSWORD ${c.escapeLiteral(app)}`);
    await c.query(`GRANT dinecore_exec TO dinecore_owner`);
    for (const q of SQL_ROLE) await c.query(q);
    await c.query(`ALTER ROLE dinecore_app SET statement_timeout = '15s'`);
    await c.query(`ALTER ROLE dinecore_app SET idle_in_transaction_session_timeout = '30s'`);
    // Neon keeps its own record of who owns a database, so ownership stays as it is
    // and the migration role gets exactly what it needs: connect and create schemas.
    const db = c.escapeIdentifier(DB);
    await c.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
    await c.query(`GRANT CONNECT, CREATE, TEMPORARY ON DATABASE ${db} TO dinecore_owner`);
    await c.query(`GRANT CONNECT ON DATABASE ${db} TO dinecore_app`);
    await c.query(`REVOKE ALL ON SCHEMA public FROM PUBLIC`);
  });

  const as = (user, pass) => {
    const u = new URL(admin.href);
    u.username = user;
    u.password = pass;
    u.pathname = `/${encodeURIComponent(DB)}`;
    return u;
  };
  const ownerUrl = as('dinecore_owner', owner);
  const appUrl = as('dinecore_app', app);

  // Prove the API role is as limited as it should be before anything depends on it.
  await run(appUrl, async (c) => {
    const { rows } = await c.query(
      `SELECT rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb AS powerful,
              has_schema_privilege('public', 'CREATE') AS can_create FROM pg_roles WHERE rolname = current_user`,
    );
    if (rows[0].powerful || rows[0].can_create) throw new Error('The API role has more rights than it should. Stopping.');
  });

  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const line = (k, type) => k.export({ type, format: 'pem' }).trim().replace(/\n/g, '\\n');
  const jwtPrivate = line(privateKey, 'pkcs8');
  const jwtPublic = line(publicKey, 'spki');
  const mfa = randomBytes(32).toString('base64');

  mkdirSync(dir, { recursive: true });
  writeFileSync(
    envFile,
    `# PRODUCTION SECRETS. Never commit or share. Keep a copy in a password manager.\nNODE_ENV=production\nDATABASE_MIGRATION_URL='${ownerUrl.href}'\nPLATFORM_MFA_KEY='${mfa}'\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    pasteFile,
    `PRODUCTION SECRETS. Never commit or share. Save in a password manager, then delete this file.

=== GitHub: Settings > Secrets and variables > Actions > New repository secret ===

Name:   NEON_DATABASE_MIGRATION_URL
Value:
${ownerUrl.href}


=== Render: asked for when you create the Blueprint ===

DATABASE_URL
${appUrl.href}

JWT_PRIVATE_KEY   (one line, including the \\n parts)
${jwtPrivate}

JWT_PUBLIC_KEY   (one line, including the \\n parts)
${jwtPublic}

PLATFORM_MFA_KEY
${mfa}
`,
    { mode: 0o600 },
  );
  console.log(`\nNeon is ready. Your values are in:\n  ${pasteFile}\n`);
} catch (err) {
  fail(`Setup failed: ${err.message}`);
}
