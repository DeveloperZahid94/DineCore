import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pino } from 'pino';
import { loadEnv } from './config/env';
import { Database } from './infrastructure/database/db';
import { TokenService } from './common/security/tokens';
import { Mailer } from './infrastructure/mail/mailer';
import { deriveKey } from './common/security/secrets';
import { MediaStore } from './infrastructure/storage/media-store';
import { MediaCleanup } from './infrastructure/storage/media-cleanup';
import { AiService } from './infrastructure/ai/ai.service';
import { Realtime } from './infrastructure/realtime/realtime';
import { OutboxDispatcher } from './infrastructure/realtime/outbox-dispatcher';
import { WhatsAppDispatcher } from './infrastructure/whatsapp/dispatcher';
import { ServiceGate } from './modules/platform/service-gate';
import { createApp } from './app';
import { SessionGuard } from './common/security/session-guard';

async function main() {
  const envFile = resolve(process.cwd(), '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  const env = loadEnv();
  const logger = pino({
    level: env.LOG_LEVEL,
    ...(env.NODE_ENV === 'development' ? { transport: { target: 'pino-pretty' } } : {}),
  });

  const db = new Database(env.DATABASE_URL, (err) => logger.warn({ err: err.message }, 'Idle database connection lost'));
  const tokens = await TokenService.create(env.JWT_PRIVATE_KEY, env.JWT_PUBLIC_KEY);
  // Restaurant email-provider secrets are encrypted with a key derived from the platform master key.
  const mailer = new Mailer(
    env.SMTP_URL,
    env.MAIL_FROM,
    logger,
    env.PLATFORM_MFA_KEY ? { db, secretsKey: deriveKey(env.PLATFORM_MFA_KEY, 'email-secrets') } : undefined,
  );
  const media = new MediaStore(env.MEDIA_DIR);
  const ai = env.aiEnabled ? new AiService(env.AI_MODEL, logger) : undefined;

  const gate = new ServiceGate(db, logger);
  const sessions = new SessionGuard(db);
  const mediaCleanup = new MediaCleanup(db, media, logger);
  const app = createApp({ env, db, tokens, logger, mailer, media, ai, gate, sessions, mediaCleanup });
  const server = createServer(app);
  const realtime = new Realtime(server, env.CORS_ORIGINS, tokens, db, logger, sessions);
  gate.onChange = () => realtime.broadcast('service.changed');
  const dispatcher = new OutboxDispatcher(env.DATABASE_URL, db, realtime, logger);

  server.listen(env.API_PORT, () => {
    logger.info(`DineCore API listening on :${env.API_PORT} (AI ${ai ? 'on' : 'off'}, platform ${env.PLATFORM_MFA_KEY ? 'on' : 'off'})`);
  });
  await dispatcher.start();
  // WhatsApp notifications queued by the database (with consent) are delivered here.
  const whatsapp = new WhatsAppDispatcher(db, logger, {
    secretsKey: env.PLATFORM_MFA_KEY ? deriveKey(env.PLATFORM_MFA_KEY, 'whatsapp-secrets') : null,
    publicOrderUrl: env.PUBLIC_ORDER_URL,
  });
  whatsapp.start();

  // Membership housekeeping: end "cancel at period end" memberships, flag overdue members.
  const housekeeping = setInterval(() => {
    db.system({ requestId: 'housekeeping' }, (q) => q('SELECT sys.platform_subscriptions_refresh() AS r'))
      .then(([row]) => {
        const r = (row as { r: { closed: number; pastDue: number; recovered: number } }).r;
        if (r.closed || r.pastDue || r.recovered) logger.info(r, 'Membership housekeeping');
      })
      .catch((err: Error) => logger.error({ err: err.message }, 'Membership housekeeping failed'));
  }, 10 * 60 * 1000);
  housekeeping.unref();

  // Automatic backups (off until switched on in the platform console). Also soon after start,
  // because a free-plan server sleeps and may have missed its time.
  // Most overdue restaurant first. One that fails (e.g. too big for the time limit) is skipped
  // for this run, so it cannot stop the backups of every restaurant after it.
  const backups = async () => {
    const skip: string[] = [];
    for (let i = 0; i < 1000; i++) {
      const [next] = await db.system({ requestId: 'backups' }, (q) =>
        q<{ id: string | null }>('SELECT sys.backups_next_due($1::uuid[]) AS id', [skip]),
      );
      if (!next?.id) return;
      try {
        const [row] = await db.system({ requestId: 'backups' }, async (q) => {
          // A whole restaurant's copy can take longer than the API role's 15 s statement limit.
          await q("SELECT set_config('statement_timeout', '5min', true)");
          return q<{ done: boolean }>('SELECT sys.backups_run_for($1) AS done', [next.id]);
        });
        if (row?.done) logger.info({ tenantId: next.id }, 'Automatic backup saved');
        else skip.push(next.id); // taken by another server, or no longer due
      } catch (err) {
        logger.error({ tenantId: next.id, err: (err as Error).message }, 'Automatic backup failed');
        skip.push(next.id);
      }
    }
  };
  const runBackups = () => void backups().catch((err: Error) => logger.error({ err: err.message }, 'Automatic backup failed'));
  const backupTimers = [setTimeout(runBackups, 60_000), setInterval(runBackups, 15 * 60 * 1000)];
  backupTimers.forEach((t) => t.unref());

  // Unused photos and 3D models: asked every hour, run at most once a day across all servers
  // (sys.media_sweep_claim). Off / report only / on is chosen in the platform console.
  const runMediaCleanup = () => void mediaCleanup.runDaily();
  const mediaTimers = [setTimeout(runMediaCleanup, 5 * 60 * 1000), setInterval(runMediaCleanup, 60 * 60 * 1000)];
  mediaTimers.forEach((t) => t.unref());

  const shutdown = (signal: string) => {
    logger.info(`${signal} received, shutting down`);
    setTimeout(() => process.exit(1), 10_000).unref();
    void (async () => {
      clearInterval(housekeeping);
      backupTimers.forEach((t) => clearTimeout(t));
      mediaTimers.forEach((t) => clearTimeout(t));
      whatsapp.stop();
      await dispatcher.stop();
      await realtime.close();
      server.close(async () => {
        await db.close();
        process.exit(0);
      });
    })();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
