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
 *
 * The work itself is shared with the platform console: apps/api/src/infrastructure/database/migrator.ts
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { applyMigrations, buildPlan, planProblem, readLedger, readMigrationFiles } from '../../apps/api/src/infrastructure/database/migrator.ts';

const root = resolve(import.meta.dirname, '..', '..');
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));

const url = process.env.DATABASE_MIGRATION_URL;
if (!url) {
  console.error('DATABASE_MIGRATION_URL is not set (see .env.example).');
  process.exit(1);
}

try {
  if (process.argv.includes('--status')) {
    const plan = buildPlan(readMigrationFiles(join(root, 'db')), await readLedger(url));
    for (const i of plan.items) {
      if (i.state !== 'applied') console.log(`${i.state.toUpperCase().padEnd(8)} ${i.path}`);
    }
    for (const u of plan.unknown) console.log(`NOT HERE V${u.version} ${u.name} (in the database, not in these files)`);
    const problem = planProblem(plan, false);
    if (problem) throw problem;
    console.log('Status check complete.');
  } else {
    await applyMigrations(url, join(root, 'db'), {
      source: 'command',
      actor: process.env.GITHUB_ACTIONS ? 'GitHub Actions' : 'Command line',
      wait: true,
      onStep: (s) => console.log(`APPLY    ${s.current}`),
    });
    console.log('Database is up to date.');
  }
} catch (err) {
  console.error(`\nFAILED: ${err.file ? `${err.file}: ` : ''}${err.message}`);
  process.exitCode = 1;
}
