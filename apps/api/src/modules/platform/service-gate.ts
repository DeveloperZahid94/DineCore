import type { RequestHandler } from 'express';
import type { Logger } from 'pino';
import type { ServiceStatus } from '@dinecore/contracts';
import { AppError } from '../../common/errors';
import { call, type Database } from '../../infrastructure/database/db';

interface Notice {
  id: string; tenantId: string | null; tone: 'info' | 'warning' | 'danger'; message: string; guestMessage: string | null;
  stopsAt: string | null; endsAt: string | null;
}

const GUEST_STOPPED = 'Ordering from your phone is not available right now. Please ask a member of staff.';
const TTL_MS = 15_000;

/**
 * Messages from the platform, paused restaurants and maintenance mode (db/functions/R__83).
 * One small query every 15 seconds at most answers for every request; the moments when a
 * service stops or a message ends are checked on every request, so they are exact.
 */
export class ServiceGate {
  private notices: Notice[] = [];
  private loadedAt = 0;
  private loading: Promise<void> | null = null;
  /** Database clock minus ours. Times come from the database, so "stop now" is compared on its clock. */
  private skewMs = 0;
  /** Tells connected apps to look again. */
  onChange: () => void = () => undefined;

  constructor(private readonly db: Database, private readonly logger: Logger) {}

  private async load() {
    if (Date.now() - this.loadedAt < TTL_MS) return;
    this.loading ??= this.db
      .system({ requestId: 'notices' }, async (q) => {
        const sent = Date.now();
        const [{ ms }] = await q<{ ms: number }>('SELECT extract(epoch FROM clock_timestamp()) * 1000 AS ms');
        const skew = Number(ms) - (sent + Date.now()) / 2;
        return { notices: await call<Notice[]>(q, 'sys.notices_active'), skew };
      })
      .then(({ notices, skew }) => {
        this.notices = notices;
        this.skewMs = skew;
      })
      // Keep the last known answer: a hiccup must not stop, or reopen, every restaurant.
      .catch((err: Error) => this.logger.error({ err: err.message }, 'Reading notices failed'))
      .finally(() => {
        this.loadedAt = Date.now();
        this.loading = null;
      });
    await this.loading;
  }

  /** After an admin changed something: no waiting for the next refresh. */
  async changed() {
    // A read already under way may have started before the change was saved: read again after it.
    await this.loading;
    this.loadedAt = 0;
    await this.load();
    this.onChange();
  }

  /** `tenantId` null: what applies to everyone, e.g. before signing in. */
  async status(tenantId: string | null, audience: 'staff' | 'guest'): Promise<ServiceStatus> {
    await this.load();
    const now = Date.now() + this.skewMs;
    const past = (at: string | null) => !!at && new Date(at).getTime() <= now;
    const mine = this.notices.filter((n) => (!n.tenantId || n.tenantId === tenantId) && !past(n.endsAt));
    const text = (n: Notice) => (audience === 'staff' ? n.message : n.guestMessage);
    // Maintenance wins over a restaurant's own pause.
    const stop = mine.filter((n) => past(n.stopsAt)).sort((a, b) => Number(!!a.tenantId) - Number(!!b.tenantId))[0];
    return {
      stopped: stop ? { message: text(stop) ?? GUEST_STOPPED, until: stop.endsAt, everyone: !stop.tenantId } : null,
      notices: mine
        .filter((n) => !past(n.stopsAt) && text(n))
        .map((n) => ({ id: n.id, tone: n.tone, message: text(n) as string, stopsAt: n.stopsAt, endsAt: n.endsAt })),
    };
  }

  async assertOpen(tenantId: string | null, audience: 'staff' | 'guest') {
    const { stopped } = await this.status(tenantId, audience);
    if (stopped) throw new AppError(503, 'service_stopped', stopped.message);
  }

  /** For everything behind a staff sign-in. */
  readonly staff: RequestHandler = async (req, _res, next) => {
    await this.assertOpen(req.auth?.tenantId ?? null, 'staff');
    next();
  };
}
