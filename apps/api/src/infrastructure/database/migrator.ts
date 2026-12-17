/**
 * Applies db/migrations, db/functions and db/seed. One implementation for the command line,
 * the pipeline (tools/db/migrate.mjs runs this file directly with Node) and the platform
 * console. Only erasable TypeScript here, because Node strips the types itself.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

export interface MigrationFile {
  path: string;
  kind: 'migration' | 'repeatable';
  version: string | null;
  name: string;
  sql: string;
  checksum: string;
}
/** What the database says has been applied (also returned by plat.migrations_state). */
export interface Ledger {
  migrations: { version: string; name: string; checksum: string | null; appliedAt: string }[];
  scripts: { path: string; checksum: string; previous: string[]; appliedAt: string }[];
}
export interface PlanItem extends Omit<MigrationFile, 'sql'> {
  /**
   * edited: a migration was changed after it ran, which is never allowed.
   * older:  the database already had this version of the file and moved on, so this copy is out of date.
   */
  state: 'applied' | 'pending' | 'edited' | 'older';
  isNew: boolean;
  appliedAt: string | null;
  /** The file contains statements that can remove data. */
  destructive: boolean;
}
export interface Plan {
  items: PlanItem[];
  pending: PlanItem[];
  /** Migrations in the database that these files do not have: the database is newer. */
  unknown: { version: string; name: string; appliedAt: string }[];
  /** Identifies exactly what would run, so nobody applies a list they have not seen. */
  hash: string;
}
export interface ApplyOptions {
  source: 'console' | 'command';
  actor: string;
  /** Console: refuse unless the plan is still the one that was shown, and never go backwards. */
  expectedHash?: string;
  strict?: boolean;
  /** Store a backup of every restaurant in the database first. */
  backup?: boolean;
  /** Wait for another run to finish instead of refusing. */
  wait?: boolean;
  onStep?: (step: { current: string; done: number; total: number }) => void;
}

export class MigrationError extends Error {
  readonly code: string;
  readonly file: string | null;
  constructor(code: string, message: string, file: string | null = null) {
    super(message);
    this.code = code;
    this.file = file;
  }
}

/** Any fixed number: the same for every runner, so two can never work at the same time. */
const LOCK = 7_226_001;
const DESTRUCTIVE = /\b(DROP\s+(TABLE|COLUMN|SCHEMA)|TRUNCATE|DELETE\s+FROM)\b/i;

export function readMigrationFiles(dbDir: string): MigrationFile[] {
  const list = (dir: string, pattern: RegExp, kind: MigrationFile['kind']) =>
    readdirSync(join(dbDir, dir))
      .filter((f) => pattern.test(f))
      .sort()
      .map((f): MigrationFile => {
        const raw = readFileSync(join(dbDir, dir, f), 'utf8').replace(/\r\n/g, '\n');
        return {
          path: `db/${dir}/${f}`,
          kind,
          version: kind === 'migration' ? f.slice(1, 4) : null,
          name: f.replace(/^.*?__(\d+_)?/, '').replace(/\.sql$/, ''),
          // psql meta-commands (\set, \echo, \i) are for manual runs only.
          sql: raw.replace(/^\\.*$/gm, ''),
          checksum: createHash('sha256').update(raw).digest('hex'),
        };
      });
  const migrations = list('migrations', /^V\d{3}__.+\.sql$/, 'migration');
  const twice = migrations.find((m, i) => i > 0 && m.version === migrations[i - 1].version);
  if (twice) throw new MigrationError('duplicate_version', `Two migrations have number ${twice.version}. Give the newer one the next free number.`, twice.path);
  return [...migrations, ...list('functions', /^R__.+\.sql$/, 'repeatable'), ...list('seed', /^R__.+\.sql$/, 'repeatable')];
}

export function buildPlan(files: MigrationFile[], ledger: Ledger): Plan {
  const versions = new Map(ledger.migrations.map((m) => [m.version, m]));
  const scripts = new Map(ledger.scripts.map((s) => [s.path, s]));
  const items = files.map((f): PlanItem => {
    const { sql, ...file } = f;
    const destructive = f.kind === 'migration' && DESTRUCTIVE.test(sql.replace(/--.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, ''));
    if (f.kind === 'migration') {
      const done = versions.get(f.version as string);
      // No checksum: applied by hand with psql, so there is nothing to compare with.
      const state = !done ? 'pending' : done.checksum && done.checksum !== f.checksum ? 'edited' : 'applied';
      return { ...file, destructive, state, isNew: !done, appliedAt: done?.appliedAt ?? null };
    }
    const done = scripts.get(f.path);
    const state = done?.checksum === f.checksum ? 'applied' : done?.previous.includes(f.checksum) ? 'older' : 'pending';
    return { ...file, destructive, state, isNew: !done, appliedAt: done?.appliedAt ?? null };
  });
  const here = new Set(files.map((f) => f.version));
  const pending = items.filter((i) => i.state === 'pending');
  return {
    items,
    pending,
    unknown: ledger.migrations.filter((m) => !here.has(m.version)).map(({ version, name, appliedAt }) => ({ version, name, appliedAt })),
    hash: createHash('sha256').update(pending.map((p) => `${p.path}:${p.checksum}`).join('\n')).digest('hex'),
  };
}

/** Why these files must not be applied to this database. `strict` adds the "would go backwards" cases. */
export function planProblem(plan: Plan, strict: boolean): MigrationError | null {
  const edited = plan.items.find((i) => i.state === 'edited');
  if (edited) return new MigrationError('edited', `${edited.path} was edited after being applied. Create a new migration instead.`, edited.path);
  if (!strict) return null;
  if (plan.unknown.length) {
    return new MigrationError('database_newer', `The database is newer than this server (it has migration ${plan.unknown[plan.unknown.length - 1].version}). Finish deploying the new version first.`);
  }
  const older = plan.items.find((i) => i.state === 'older');
  if (older) return new MigrationError('database_newer', `The database has a newer version of ${older.path} than this server. Finish deploying the new version first.`, older.path);
  return null;
}

async function connect(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url, application_name: 'dinecore-migrate', connectionTimeoutMillis: 15_000 });
  // A dropped connection already fails the running query. Without a handler it would also stop the process.
  client.on('error', () => undefined);
  await client.connect();
  return client;
}

async function loadLedger(client: pg.Client): Promise<Ledger> {
  const exists = async (table: string) => (await client.query('SELECT to_regclass($1) IS NOT NULL AS ok', [table])).rows[0].ok as boolean;
  const migrations = (await exists('meta.schema_migrations'))
    ? (await client.query(`SELECT version, name, checksum, applied_at AS "appliedAt" FROM meta.schema_migrations ORDER BY version`)).rows
    : [];
  // to_jsonb: "previous" only exists since V028.
  const scripts = (await exists('meta.repeatable_scripts'))
    ? (await client.query(`SELECT path, checksum, coalesce(to_jsonb(r) -> 'previous', '[]') AS previous, applied_at AS "appliedAt" FROM meta.repeatable_scripts r`)).rows
    : [];
  return { migrations, scripts };
}

/** Reads the ledger with the owner connection (for databases too old to have plat.migrations_state). */
export async function readLedger(url: string): Promise<Ledger> {
  const client = await connect(url);
  try {
    return await loadLedger(client);
  } finally {
    await client.end();
  }
}

function describe(err: unknown, sql: string): string {
  const e = err as { message?: string; position?: string; where?: string; code?: string };
  const line = e.position ? ` (line ${sql.slice(0, Number(e.position)).split('\n').length})` : '';
  const busy = e.code === '55P03' ? ' A table was in use for too long. Nothing is broken: try again at a quieter moment.' : '';
  return `${e.message ?? 'Unknown error'}${line}${busy}${e.where ? `\n${e.where}` : ''}`;
}

/** Runs everything pending, in order. Every file is its own transaction, so a failing file changes nothing. */
export async function applyMigrations(url: string, dbDir: string, opts: ApplyOptions): Promise<{ applied: string[] }> {
  const client = await connect(url);
  const applied: string[] = [];
  let started: number | null = null;
  let failure: MigrationError | null = null;
  try {
    const { rows: [role] } = await client.query(`SELECT rolsuper OR rolbypassrls AS powerful FROM pg_roles WHERE rolname = current_user`);
    // Functions belong to whoever creates them. Owned by a superuser, they would ignore the rules that keep restaurants apart.
    if (role.powerful) throw new MigrationError('wrong_role', 'Connect as dinecore_owner, not as a superuser.');

    if (opts.wait) {
      await client.query(`SET lock_timeout = '10min'`);
      await client.query('SELECT pg_advisory_lock($1)', [LOCK]);
    } else if (!(await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK])).rows[0].ok) {
      throw new MigrationError('busy', 'Another migration run is in progress. Wait for it to finish.');
    }
    // Waiting for a busy table blocks everyone behind us, so give up quickly rather than freeze the site.
    await client.query(`SET lock_timeout = '10s'`);

    const files = readMigrationFiles(dbDir);
    const plan = buildPlan(files, await loadLedger(client));
    const problem = planProblem(plan, !!opts.strict);
    if (problem) throw problem;
    if (opts.expectedHash && opts.expectedHash !== plan.hash) throw new MigrationError('plan_changed', 'The list of changes is different now. Check it again.');
    const todo = plan.items.filter((i) => i.state === 'pending' || i.state === 'older');
    if (!todo.length) return { applied };

    started = Date.now();
    if (opts.backup) {
      const { rows } = await client.query<{ id: string; name: string }>('SELECT id, name FROM core.tenants ORDER BY name');
      for (const [i, t] of rows.entries()) {
        opts.onStep?.({ current: `Backup of ${t.name}`, done: i, total: rows.length });
        await client.query('SELECT plat._backup_store($1, false)', [t.id]).catch((err) => {
          throw new MigrationError('backup_failed', `The backup of ${t.name} failed, so nothing was applied: ${describe(err, '')}`);
        });
      }
    }

    for (const [i, item] of todo.entries()) {
      opts.onStep?.({ current: item.path, done: i, total: todo.length });
      const { sql } = files.find((f) => f.path === item.path) as MigrationFile;
      try {
        await client.query(sql);
        if (item.kind === 'migration') {
          // Files record themselves; this adds the checksum, and the row if a file forgot.
          await client.query(
            `INSERT INTO meta.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)
             ON CONFLICT (version) DO UPDATE SET checksum = EXCLUDED.checksum`,
            [item.version, item.name, item.checksum],
          );
        } else {
          await client.query(
            `INSERT INTO meta.repeatable_scripts AS r (path, checksum) VALUES ($1, $2)
             ON CONFLICT (path) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now(),
               previous = array_append(array_remove(r.previous, r.checksum), r.checksum)`,
            [item.path, item.checksum],
          );
        }
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new MigrationError('failed', describe(err, sql), item.path);
      }
      applied.push(item.path);
    }
    return { applied };
  } catch (err) {
    failure = err instanceof MigrationError ? err : new MigrationError('failed', describe(err, ''));
    throw failure;
  } finally {
    if (started !== null) {
      await client
        .query(
          `INSERT INTO meta.migration_runs (source, actor, started_at, duration_ms, applied, failed_file, error)
           VALUES ($1, $2, to_timestamp($3 / 1000.0), $4, $5, $6, $7)`,
          [opts.source, opts.actor, started, Date.now() - started, applied, failure?.file ?? null, failure?.message.slice(0, 2000) ?? null],
        )
        .catch(() => undefined); // The history table itself arrives with V028.
    }
    await client.end().catch(() => undefined);
  }
}
