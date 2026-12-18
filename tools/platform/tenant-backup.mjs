#!/usr/bin/env node
/**
 * Backups of single restaurants, on this computer. Uses DATABASE_MIGRATION_URL.
 *
 *   node tools/platform/tenant-backup.mjs save [--dir <folder>] [--slug <restaurant>]
 *       One .json.gz file per restaurant (default folder: var/backup). Good for a scheduled task.
 *   node tools/platform/tenant-backup.mjs restore <file>
 *       Puts a restaurant back. Only into a database where it does not exist (any more).
 *       Files from the platform console (version 2) also hold its photos: they go to MEDIA_DIR.
 *       (The console itself restores too: Backups → Restore from a file.)
 *
 * Production: node --env-file=var/deploy/production.env tools/platform/tenant-backup.mjs save
 * The files hold personal data and password hashes: keep them private.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import pg from 'pg';

const root = resolve(import.meta.dirname, '..', '..');
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));
const { values, positionals } = parseArgs({ allowPositionals: true, options: { dir: { type: 'string' }, slug: { type: 'string' } } });
const [command, file] = positionals;
if (command !== 'save' && !(command === 'restore' && file)) {
  console.error('Usage: tenant-backup.mjs save [--dir <folder>] [--slug <restaurant>]  |  tenant-backup.mjs restore <file>');
  process.exit(1);
}

const client = new pg.Client({ connectionString: process.env.DATABASE_MIGRATION_URL, application_name: 'dinecore-backup' });
await client.connect();

async function save() {
  const dir = resolve(values.dir ?? join(root, 'var', 'backup'));
  mkdirSync(dir, { recursive: true });
  const { rows } = await client.query('SELECT id, slug FROM core.tenants WHERE $1::text IS NULL OR slug = $1 ORDER BY slug', [values.slug ?? null]);
  if (!rows.length) throw new Error('No matching restaurant.');
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  for (const t of rows) {
    const { rows: [r] } = await client.query('SELECT plat._backup_doc($1) AS doc', [t.id]);
    const path = join(dir, `dinecore-${t.slug}-${stamp}.json.gz`);
    writeFileSync(path, gzipSync(r.doc), { mode: 0o600 });
    console.log(path);
  }
  console.log(`${rows.length} backup(s) saved.`);
}

async function restore() {
  const raw = readFileSync(resolve(file));
  // The text is handed to PostgreSQL untouched, so amounts and large numbers are not rounded by JavaScript.
  const text = (raw[0] === 0x1f ? gunzipSync(raw) : raw).toString('utf8');
  const doc = JSON.parse(text);
  if (doc.format !== 'dinecore-tenant-backup' || (doc.version !== 1 && doc.version !== 2) || !/^[0-9a-f-]{36}$/.test(doc.tenantId ?? '')) {
    throw new Error('This is not a DineCore restaurant backup.');
  }
  await client.query('BEGIN');
  if ((await client.query('SELECT 1 FROM core.tenants WHERE id = $1', [doc.tenantId])).rowCount) {
    throw new Error(`"${doc.name}" still exists in this database. Nothing was changed.`);
  }
  const { rows: [m] } = await client.query('SELECT max(version) AS v FROM meta.schema_migrations');
  if (m.v < doc.migration) throw new Error(`The backup is from a newer DineCore version (${doc.migration}, this database: ${m.v}). Run db:migrate first.`);

  // Parents before children, from the real foreign keys.
  const { rows: fks } = await client.query(
    `SELECT DISTINCT c.relname AS child, p.relname AS parent
       FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class p ON p.oid = k.confrelid
      WHERE k.contype = 'f' AND k.connamespace = 'core'::regnamespace AND k.conrelid <> k.confrelid`,
  );
  const left = new Set(Object.keys(doc.tables));
  const order = [];
  while (left.size) {
    const ready = [...left].filter((t) => !fks.some((f) => f.child === t && left.has(f.parent)));
    if (!ready.length) throw new Error(`Cannot order these tables: ${[...left].join(', ')}`);
    for (const t of ready) {
      order.push(t);
      left.delete(t);
    }
  }
  // The rows already went through the app's triggers once: no new notifications or assignments.
  for (const t of order) await client.query(`ALTER TABLE core.${pg.escapeIdentifier(t)} DISABLE TRIGGER USER`);
  let total = 0;
  for (const t of order) {
    const id = pg.escapeIdentifier(t);
    // Columns added after the backup was taken keep their defaults.
    const { rows: cols } = await client.query(
      `SELECT quote_ident(attname) AS c FROM pg_attribute
        WHERE attrelid = format('core.%I', $1::text)::regclass AND attnum > 0 AND NOT attisdropped AND attname = ANY ($2) ORDER BY attnum`,
      [t, Object.keys(doc.tables[t][0])],
    );
    const names = cols.map((x) => x.c);
    // Plans are shared, with their own ids in every database: matched by code.
    const picks = names.map((c) => (t === 'tenants' && c === 'plan_id' ? '(SELECT id FROM core.subscription_plans WHERE code = $3)' : `r.${c}`));
    const res = await client.query(
      `INSERT INTO core.${id} (${names.join(', ')}) OVERRIDING SYSTEM VALUE
       SELECT ${picks.join(', ')} FROM json_populate_recordset(NULL::core.${id}, $1::json -> 'tables' -> $2::text) r`,
      t === 'tenants' ? [text, t, doc.planCode] : [text, t],
    );
    total += res.rowCount;
  }
  for (const t of order) await client.query(`ALTER TABLE core.${pg.escapeIdentifier(t)} ENABLE TRIGGER USER`);
  for (const t of ['order_events', 'consent_events']) {
    await client.query(`SELECT setval(pg_get_serial_sequence('core.${t}', 'id'), (SELECT coalesce(max(id), 1) FROM core.${t}))`);
  }
  // Photos and 3D models (version 2), with the same names the API gave them.
  const media = Object.entries(doc.media ?? {}).filter(([n]) => /^[0-9a-f-]{36}\.(webp|glb)$/.test(n));
  if (media.length) {
    const dir = join(resolve(root, process.env.MEDIA_DIR ?? 'var/media'), doc.tenantId);
    mkdirSync(dir, { recursive: true });
    for (const [n, b64] of media) writeFileSync(join(dir, n), Buffer.from(b64, 'base64'));
  }
  await client.query('COMMIT');
  console.log(`Restored "${doc.name}" as of ${doc.takenAt}: ${total} rows in ${order.length} tables, ${media.length} photos. Staff sign in with their own passwords.`);
}

try {
  await (command === 'save' ? save() : restore());
} catch (e) {
  await client.query('ROLLBACK').catch(() => undefined);
  console.error(`\n${e.message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
