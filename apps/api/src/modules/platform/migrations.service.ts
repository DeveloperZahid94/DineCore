import type { Logger } from 'pino';
import { AppError } from '../../common/errors';
import { call, type Database, type PlatformContext } from '../../infrastructure/database/db';
import {
  MigrationError,
  applyMigrations,
  buildPlan,
  planProblem,
  readLedger,
  readMigrationFiles,
  type Ledger,
} from '../../infrastructure/database/migrator';

type State = Ledger & { runs: unknown[] };
/** The functions of R__82 are not there yet: this database is older than this screen. */
const isMissing = (err: unknown) => ['42883', '42P01', '3F000'].includes((err as { code?: string }).code ?? '');
const refused = (err: unknown) => (err instanceof MigrationError ? new AppError(409, err.code, err.message) : err);

/**
 * Migrations from the platform console. Only files shipped with this server can run, never SQL
 * from a request. The API's own connection stays execute-only: the owner connection exists only
 * when DATABASE_MIGRATION_URL is set on the server, and is open only while something is applied.
 */
export class MigrationsService {
  private running: { current: string; done: number; total: number } | null = null;
  private last: { at: string; ok: boolean; message: string } | null = null;

  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
    private readonly dbDir: string,
    private readonly ownerUrl: string | undefined,
  ) {}

  private files() {
    try {
      return readMigrationFiles(this.dbDir);
    } catch (err) {
      if (err instanceof MigrationError) throw refused(err);
      throw new AppError(503, 'no_migration_files', 'The migration files are missing on this server.');
    }
  }

  private async state(ctx: PlatformContext): Promise<State & { outdated: boolean }> {
    try {
      return { ...(await this.db.platform(ctx, (q) => call<State>(q, 'plat.migrations_state'))), outdated: false };
    } catch (err) {
      if (!isMissing(err)) throw err;
      if (!this.ownerUrl) throw new AppError(409, 'database_outdated', 'The database is older than this server. Apply the migrations from the command line or the pipeline.');
      // Any signed-in admin function proves the account is still active.
      await this.db.platform(ctx, (q) => call(q, 'plat.plans_list'));
      return { ...(await readLedger(this.ownerUrl)), runs: [], outdated: true };
    }
  }

  async overview(ctx: PlatformContext) {
    const files = this.files();
    const state = await this.state(ctx);
    const plan = buildPlan(files, state);
    const checks = state.outdated ? [] : await this.db.platform(ctx, (q) => call(q, 'plat.database_checks'));
    return {
      canApply: !!this.ownerUrl,
      problem: planProblem(plan, true)?.message ?? null,
      hash: plan.hash,
      items: plan.items.map(({ path, kind, name, version, state: s, isNew, appliedAt, destructive }) => ({ path, kind, name, version, state: s, isNew, appliedAt, destructive })),
      unknown: plan.unknown,
      runs: state.runs,
      checks,
      running: this.running,
      last: this.last,
    };
  }

  /** One file's SQL, to read before applying. The path is looked up in the list, never opened directly. */
  file(path: string) {
    const f = this.files().find((x) => x.path === path);
    if (!f) throw AppError.notFound('File not found');
    return { path: f.path, sql: f.sql.trim() };
  }

  /** Checks everything it can, then works in the background: hosting proxies cut long requests off. */
  async start(ctx: PlatformContext, actor: string, expectedHash: string, backup: boolean) {
    const url = this.ownerUrl;
    if (!url) throw new AppError(403, 'apply_disabled', 'This server may not change the database structure.');
    if (this.running) throw new AppError(409, 'busy', 'A migration run is already in progress.');
    this.running = { current: 'Checking', done: 0, total: 0 };
    try {
      const plan = buildPlan(this.files(), await this.state(ctx));
      const problem = planProblem(plan, true);
      if (problem) throw refused(problem);
      if (plan.hash !== expectedHash) throw new AppError(409, 'plan_changed', 'The list of changes is different now. Check it again.');
      if (!plan.pending.length) throw new AppError(409, 'nothing_pending', 'Everything is already applied.');
      await this.log(ctx, 'started', { files: plan.pending.map((p) => p.path), backup });
    } catch (err) {
      this.running = null;
      throw err;
    }
    void this.run(url, ctx, actor, expectedHash, backup);
  }

  private async run(url: string, ctx: PlatformContext, actor: string, expectedHash: string, backup: boolean) {
    const at = new Date().toISOString();
    try {
      const { applied } = await applyMigrations(url, this.dbDir, {
        source: 'console', actor, expectedHash, backup, strict: true,
        onStep: (step) => { this.running = step; },
      });
      this.last = { at, ok: true, message: `${applied.length} file${applied.length === 1 ? '' : 's'} applied.` };
      this.logger.info({ applied, actor }, 'Migrations applied from the console');
      await this.log(ctx, 'applied', { files: applied }).catch((err: Error) => this.logger.error({ err: err.message }, 'Audit entry failed'));
    } catch (err) {
      const e = err as Error & { file?: string | null };
      this.last = { at, ok: false, message: `${e.file ? `${e.file}: ` : ''}${e.message}` };
      this.logger.error({ err: e.message, file: e.file, actor }, 'Migrations from the console failed');
      await this.log(ctx, 'failed', { file: e.file ?? null, error: e.message.slice(0, 500) }).catch(() => undefined);
    } finally {
      this.running = null;
    }
  }

  private async log(ctx: PlatformContext, event: string, data: object) {
    await this.db.platform(ctx, (q) => call(q, 'plat.migrations_log', [event, JSON.stringify(data)])).catch((err) => {
      if (!isMissing(err)) throw err;
    });
  }
}
