import type { Logger } from 'pino';
import type { Database } from '../database/db';
import { decryptSecret } from '../../common/security/mfa';
import { SendError, createWhatsAppSender } from './providers';
import type { MessageKind, Params } from './templates';

interface Claimed {
  id: string; tenant_id: string; phone: string; kind: MessageKind; params: Params; attempts: number;
  provider: 'meta' | 'twilio' | 'dev'; sender_id: string | null; account_id: string | null; secret_enc: string | null;
  template: string | null; template_language: string; stop_token: string;
}

/**
 * Sends queued WhatsApp messages. The database queues them (only with consent)
 * in the same transaction as the order / payment / booking; this loop delivers
 * them with retries. A slow or failing provider never blocks the restaurant.
 */
export class WhatsAppDispatcher {
  private timer?: NodeJS.Timeout;
  private purgeTimer?: NodeJS.Timeout;
  private busy = false;

  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
    private readonly opts: { secretsKey: string | null; publicOrderUrl: string },
  ) {}

  start() {
    this.timer = setInterval(() => void this.tick(), 3_000);
    this.purgeTimer = setInterval(
      () => void this.db.system({ requestId: 'whatsapp-purge' }, (q) => q('SELECT sys.whatsapp_purge()')).catch(() => undefined),
      60 * 60 * 1000,
    );
    this.timer.unref();
    this.purgeTimer.unref();
  }

  stop() {
    clearInterval(this.timer);
    clearInterval(this.purgeTimer);
  }

  stopUrl(token: string) {
    return `${this.opts.publicOrderUrl}/wa/stop/${token}`;
  }

  async tick(): Promise<number> {
    if (this.busy) return 0;
    this.busy = true;
    try {
      const rows = await this.db.system({ requestId: 'whatsapp' }, (q) => q<Claimed>('SELECT * FROM sys.whatsapp_claim($1)', [20]));
      await Promise.all(rows.map((r) => this.deliver(r)));
      return rows.length;
    } catch (err) {
      this.logger.error({ err: (err as Error).message }, 'WhatsApp dispatcher failed');
      return 0;
    } finally {
      this.busy = false;
    }
  }

  private async deliver(r: Claimed) {
    let ok = false;
    let providerId: string | null = null;
    let error: string | null = null;
    let retry = false;
    try {
      if (r.provider !== 'dev' && !this.opts.secretsKey) throw new SendError('WhatsApp tokens need PLATFORM_MFA_KEY on the server', false);
      const sender = createWhatsAppSender({
        provider: r.provider, senderId: r.sender_id, accountId: r.account_id,
        secret: r.secret_enc && this.opts.secretsKey ? decryptSecret(r.secret_enc, this.opts.secretsKey) : null,
      }, this.logger);
      const res = await sender.send({
        to: r.phone, kind: r.kind, params: r.params, template: r.template || null, language: r.template_language, stopUrl: this.stopUrl(r.stop_token),
      });
      ok = true;
      providerId = res.id;
    } catch (err) {
      error = err instanceof SendError ? err.message : 'Unexpected error while sending';
      retry = err instanceof SendError ? err.retry : true;
      this.logger.warn({ tenantId: r.tenant_id, kind: r.kind, attempt: r.attempts, reason: error }, 'WhatsApp message not delivered');
    }
    await this.db.system({ requestId: 'whatsapp' }, (q) =>
      q('SELECT sys.whatsapp_mark($1, $2, $3, $4, $5, $6)', [r.id, ok, r.provider, providerId, error, retry]),
    );
  }
}
