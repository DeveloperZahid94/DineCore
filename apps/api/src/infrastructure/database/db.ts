import pg from 'pg';

/** Values derived from the VERIFIED access token — never from request input. */
export interface TenantContext {
  tenantId: string;
  userId: string;
  requestId: string;
  ip?: string;
}

/** Values derived from a VERIFIED guest token (resolved by sys.guest_resolve). */
export interface GuestContext {
  tenantId: string;
  guestId: string;
  sessionId: string;
  requestId: string;
  ip?: string;
}

export interface PlatformContext {
  adminId: string;
  requestId: string;
  ip?: string;
}

export type Query = <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<R[]>;

/**
 * Calls a database function that returns a single value (usually jsonb).
 * `fn` is ALWAYS a constant from our code (never user input); arguments are
 * passed as bind parameters.
 */
export async function call<T = unknown>(q: Query, fn: string, args: unknown[] = []): Promise<T> {
  if (!/^(app|sys|plat)\.[a-z_]+$/.test(fn)) throw new Error(`Invalid function name ${fn}`);
  const placeholders = args.map((_, i) => `$${i + 1}`).join(', ');
  const [row] = await q<{ r: T }>(`SELECT ${fn}(${placeholders}) AS r`, args);
  return row.r;
}

/**
 * The API connects as `dinecore_app`, which can ONLY execute database functions.
 * Every request runs in its own transaction; context is set with
 * set_config(..., true) (transaction-local) so it never leaks between pooled connections.
 */
export class Database {
  readonly pool: pg.Pool;

  constructor(connectionString: string, onIdleError: (err: Error) => void = () => undefined) {
    this.pool = new pg.Pool({
      connectionString,
      max: 20,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      application_name: 'dinecore-api',
    });
    // A server restart or scale-to-zero drops idle connections. The pool replaces
    // them, but without a handler the event would stop the whole process.
    this.pool.on('error', onIdleError);
  }

  /** Staff work: calls `app.*` functions as a tenant user. */
  tenant<T>(ctx: TenantContext, work: (q: Query) => Promise<T>): Promise<T> {
    return this.transaction(
      [
        ['app.tenant_id', ctx.tenantId],
        ['app.user_id', ctx.userId],
        ['app.request_id', ctx.requestId],
        ['app.ip', ctx.ip ?? ''],
      ],
      work,
    );
  }

  /** Guest work: calls `app.guest_*` functions for one table session. */
  guest<T>(ctx: GuestContext, work: (q: Query) => Promise<T>): Promise<T> {
    return this.transaction(
      [
        ['app.tenant_id', ctx.tenantId],
        ['app.guest_id', ctx.guestId],
        ['app.session_id', ctx.sessionId],
        ['app.request_id', ctx.requestId],
        ['app.ip', ctx.ip ?? ''],
      ],
      work,
    );
  }

  /** Platform admin work: calls `plat.*` functions. */
  platform<T>(ctx: PlatformContext, work: (q: Query) => Promise<T>): Promise<T> {
    return this.transaction(
      [
        ['app.platform_admin_id', ctx.adminId],
        ['app.request_id', ctx.requestId],
        ['app.ip', ctx.ip ?? ''],
      ],
      work,
    );
  }

  /** Pre-authentication work: calls `sys.*` functions. */
  system<T>(meta: { requestId: string; ip?: string }, work: (q: Query) => Promise<T>): Promise<T> {
    return this.transaction(
      [
        ['app.request_id', meta.requestId],
        ['app.ip', meta.ip ?? ''],
      ],
      work,
    );
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  close(): Promise<void> {
    return this.pool.end();
  }

  private async transaction<T>(settings: [string, string][], work: (q: Query) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    // A connection whose ROLLBACK failed may still be inside a transaction: destroy it, never reuse it.
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      const names = settings.map((_, i) => `set_config($${i * 2 + 1}, $${i * 2 + 2}, true)`).join(', ');
      await client.query(`SELECT ${names}`, settings.flat());
      const q: Query = async (sql, params) => (await client.query(sql, params)).rows;
      const result = await work(q);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch((e: Error) => {
        broken = e;
      });
      throw err;
    } finally {
      client.release(broken);
    }
  }
}
