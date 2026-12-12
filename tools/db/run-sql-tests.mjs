#!/usr/bin/env node
/**
 * Runs every db/tests/T*.sql file AS THE API ROLE (DATABASE_URL), so the tests
 * prove what the application itself can and cannot do. Tests roll back.
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pg from 'pg';

const root = resolve(import.meta.dirname, '..', '..');
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));

const files = readdirSync(join(root, 'db/tests'))
  .filter((f) => /^T\d{3}__.+\.sql$/.test(f))
  .sort();
let failed = 0;
for (const f of files) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const notices = [];
  client.on('notice', (n) => notices.push(n.message));
  await client.connect();
  try {
    await client.query(
      readFileSync(join(root, 'db/tests', f), 'utf8').replace(/^\\.*$/gm, ''),
    );
    if (!notices.some((n) => n.includes('ALL CHECKS PASSED')))
      throw new Error('did not report success');
    console.log(`PASS  ${f}`);
  } catch (e) {
    failed++;
    console.error(`FAIL  ${f}: ${e.message}`);
  } finally {
    await client.end();
  }
}
process.exit(failed ? 1 : 0);
