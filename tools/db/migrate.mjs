#!/usr/bin/env node
/**
 * DineCore database runner.
 *
 *   node tools/db/migrate.mjs            apply pending migrations, then changed functions & seed
 *   node tools/db/migrate.mjs --status   show what would run, change nothing
 *
 * Connects with DATABASE_MIGRATION_URL (the dinecore_owner role).
 *
 * The SQL files are the source of truth and stay runnable by hand with psql
 * (see db/run_all.sql). This runner only adds bookkeeping:
 *   - db/migrations/V###__*.sql  run once, in order; each file records itself in
 *                                meta.schema_migrations. Editing an applied file is an error.
 *   - db/functions/R__*.sql      re-run whenever their content changes.
 *   - db/seed/R__*.sql           re-run whenever their content changes.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pg from 'pg';

const root = resolve(import.meta.dirname, '..', '..');
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));

const statusOnly = process.argv.includes('--status');
const url = process.env.DATABASE_MIGRATION_URL;
if (!url) {
  console.error('DATABASE_MIGRATION_URL is not set (see .env.example).');
  process.exit(1);
}

const list = (dir, pattern) =>
  readdirSync(join(root, dir))
    .filter((f) => pattern.test(f))
    .sort()
    .map((f) => {
      const raw = readFileSync(join(root, dir, f), 'utf8');
      return {
        file: f,
        path: `${dir}/${f}`,
        // psql meta-commands (\set, \echo, \i) are for manual runs only.
        sql: raw.replace(/^\\.*$/gm, ''),
        checksum: createHash('sha256')
          .update(raw.replace(/\r\n/g, '\n'))
          .digest('hex'),
      };
    });

const migrations = list('db/migrations', /^V\d{3}__.+\.sql$/);
const repeatables = [
  ...list('db/functions', /^R__.+\.sql$/),
  ...list('db/seed', /^R__.+\.sql$/),
];

const client = new pg.Client({
  connectionString: url,
  application_name: 'dinecore-migrate',
});
await client.connect();

try {
  const { rows: ledgerExists } = await client.query(
    `SELECT to_regclass('meta.schema_migrations') IS NOT NULL AS ok`,
  );
  const applied = new Map();
  if (ledgerExists[0].ok) {
    const { rows } = await client.query(
      'SELECT version, checksum FROM meta.schema_migrations',
    );
    rows.forEach((r) => applied.set(r.version, r.checksum));
  }

  // 1. Versioned migrations
  for (const m of migrations) {
    const version = m.file.slice(1, 4);
    if (applied.has(version)) {
      const recorded = applied.get(version);
      if (recorded && recorded !== m.checksum) {
        throw new Error(
          `${m.path} was edited after being applied. Create a new migration instead.`,
        );
      }
      continue;
    }
    console.log(`${statusOnly ? 'PENDING ' : 'APPLY   '} ${m.path}`);
    if (statusOnly) continue;
    await client.query(m.sql);
    await client.query(
      'UPDATE meta.schema_migrations SET checksum = $1 WHERE version = $2',
      [m.checksum, version],
    );
  }

  // 2. Repeatable scripts (functions, then seed)
  if (!statusOnly) {
    await client.query(`CREATE TABLE IF NOT EXISTS meta.repeatable_scripts (
      path text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  }
  const { rows: rep } = await client
    .query(
      `SELECT path, checksum FROM meta.repeatable_scripts WHERE to_regclass('meta.repeatable_scripts') IS NOT NULL`,
    )
    .catch(() => ({ rows: [] }));
  const repApplied = new Map(rep.map((r) => [r.path, r.checksum]));

  for (const r of repeatables) {
    if (repApplied.get(r.path) === r.checksum) continue;
    console.log(`${statusOnly ? 'CHANGED ' : 'RUN     '} ${r.path}`);
    if (statusOnly) continue;
    await client.query(r.sql);
    await client.query(
      `INSERT INTO meta.repeatable_scripts (path, checksum) VALUES ($1, $2)
       ON CONFLICT (path) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now()`,
      [r.path, r.checksum],
    );
  }

  console.log(
    statusOnly ? 'Status check complete.' : 'Database is up to date.',
  );
} catch (err) {
  console.error(`\nFAILED: ${err.message}`);
  if (err.where) console.error(err.where);
  process.exitCode = 1;
} finally {
  await client.end();
}
