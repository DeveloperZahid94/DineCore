import pg from 'pg';
import type { Logger } from 'pino';
import type { Database } from '../database/db';
import type { OutboxEvent, Realtime } from './realtime';

const BATCH = 100;

/**
 * Transactional outbox -> Socket.IO. Events are written by the database in the
 * same transaction as the business change, so nothing is announced that was
 * not committed. Delivery is at-least-once (clients re-fetch, so duplicates are harmless).
 * Wakes on NOTIFY. Polls every 2 s only while LISTEN is down; with a healthy
 * listener a 30 s safety-net poll is enough (and keeps an idle database idle).
 */
export class OutboxDispatcher {
  private listener?: pg.Client;
  private timer?: NodeJS.Timeout;
  private purgeTimer?: NodeJS.Timeout;
  private draining = false;
  private again = false;
  private stopped = false;
  private listening = false;
  private lastDrain = 0;

  constructor(
    private readonly connectionString: string,
    private readonly db: Database,
    private readonly realtime: Realtime,
    private readonly logger: Logger,
  ) {}

  async start() {
    await this.listen();
    this.timer = setInterval(() => {
      if (!this.listening || Date.now() - this.lastDrain >= 30_000) void this.drain();
    }, 2_000);
    this.purgeTimer = setInterval(
      () => void this.db.system({ requestId: 'outbox-purge' }, (q) => q('SELECT sys.outbox_purge()')).catch(() => undefined),
      60 * 60 * 1000,
    );
    void this.drain();
  }

  private async listen() {
    if (this.stopped) return;
    try {
      this.listener = new pg.Client({ connectionString: this.connectionString, application_name: 'dinecore-outbox' });
      this.listener.on('notification', () => void this.drain());
      this.listener.on('error', (err) => {
        this.logger.warn({ err }, 'Outbox listener lost; reconnecting');
        this.listening = false;
        this.listener = undefined;
        setTimeout(() => void this.listen(), 2_000);
      });
      await this.listener.connect();
      await this.listener.query('LISTEN dinecore_outbox');
      this.listening = true;
    } catch (err) {
      this.listening = false;
      this.logger.warn({ err }, 'Outbox listener unavailable; relying on polling');
      setTimeout(() => void this.listen(), 5_000);
    }
  }

  async drain(): Promise<void> {
    if (this.draining) {
      this.again = true;
      return;
    }
    this.draining = true;
    this.lastDrain = Date.now();
    try {
      for (;;) {
        const count = await this.db.system({ requestId: 'outbox' }, async (q) => {
          const rows = await q<OutboxEvent>('SELECT * FROM sys.outbox_claim($1)', [BATCH]);
          for (const e of rows) this.realtime.publish(e);
          if (rows.length) await q('SELECT sys.outbox_mark($1)', [rows.map((r) => r.id)]);
          return rows.length;
        });
        if (count < BATCH) break;
      }
    } catch (err) {
      this.logger.error({ err }, 'Outbox drain failed');
    } finally {
      this.draining = false;
      if (this.again) {
        this.again = false;
        void this.drain();
      }
    }
  }

  async stop() {
    this.stopped = true;
    this.listening = false;
    clearInterval(this.timer);
    clearInterval(this.purgeTimer);
    await this.listener?.end().catch(() => undefined);
  }
}
