import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import { limiter } from './common/rate-limit';
import { pinoHttp } from 'pino-http';
import type { Logger } from 'pino';
import type { Env } from './config/env';
import type { Database } from './infrastructure/database/db';
import type { TokenService } from './common/security/tokens';
import type { Mailer } from './infrastructure/mail/mailer';
import type { MediaStore } from './infrastructure/storage/media-store';
import { MediaCleanup } from './infrastructure/storage/media-cleanup';
import type { AiService } from './infrastructure/ai/ai.service';
import { authenticate } from './common/middleware/authenticate';
import { SessionGuard } from './common/security/session-guard';
import { errorHandler, notFoundHandler } from './common/middleware/error-handler';
import { healthRoutes } from './modules/health/health.routes';
import { AuthService } from './modules/auth/auth.service';
import { authRoutes } from './modules/auth/auth.routes';
import { branchRoutes } from './modules/branches/branches.routes';
import { adminRoutes } from './modules/admin/admin.routes';
import { deriveKey } from './common/security/secrets';
import { whatsappRoutes } from './modules/whatsapp/whatsapp.routes';
import { operationsRoutes } from './modules/operations/operations.routes';
import { expensesRoutes } from './modules/expenses/expenses.routes';
import { accountsRoutes } from './modules/accounts/accounts.routes';
import { serviceRoutes } from './modules/service/service.routes';
import { payrollRoutes } from './modules/payroll/payroll.routes';
import { onlinePayRoutes } from './modules/online-pay/online-pay.routes';
import { publicRoutes } from './modules/public/public.routes';
import { platformRoutes } from './modules/platform/platform.routes';
import type { ServiceGate } from './modules/platform/service-gate';
import { MigrationsService } from './modules/platform/migrations.service';

/** One-time secrets that travel in a URL path never reach the logs. */
const SECRET_PATH = /(\/(?:invites|stop|qr)\/)[^/?#]+/g;
const redactUrl = (url: string | undefined) => (url ?? '').replace(SECRET_PATH, '$1[redacted]');

export interface AppDeps {
  env: Env;
  db: Database;
  tokens: TokenService;
  logger: Logger;
  mailer: Mailer;
  media: MediaStore;
  ai?: AiService;
  gate: ServiceGate;
  /** Refuses tokens whose sign-in has ended; shared with the realtime server. */
  sessions?: SessionGuard;
  /** Deletes unused photos and 3D models; shared with the daily job in main.ts. */
  mediaCleanup?: MediaCleanup;
}

export function createApp({
  env, db, tokens, logger, mailer, media, ai, gate, sessions = new SessionGuard(db), mediaCleanup = new MediaCleanup(db, media, logger),
}: AppDeps) {
  const app = express();
  const production = env.NODE_ENV === 'production';

  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);
  app.set('query parser', 'simple');

  app.use(
    pinoHttp({
      logger,
      genReqId: (_req, res) => {
        const id = randomUUID();
        res.setHeader('X-Request-Id', id);
        return id;
      },
      // Compact request logs; never log headers (they carry credentials and cookies).
      serializers: {
        req: (req) => ({ id: req.id, method: req.method, url: redactUrl(req.url) }),
        res: (res) => ({ statusCode: res.statusCode }),
      },
    }),
  );
  app.use(helmet());

  // Public media (menu photos, 3D models): immutable, sniff-proof, loadable cross-origin by our apps.
  app.use(
    '/media',
    cors({ origin: '*' }),
    express.static(media.directory, {
      immutable: true,
      maxAge: '365d',
      index: false,
      dotfiles: 'deny',
      fallthrough: false,
      setHeaders: (res) => {
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Content-Security-Policy', "default-src 'none'");
        res.setHeader('X-Content-Type-Options', 'nosniff');
      },
    }),
  );

  app.use(
    cors({
      origin: env.CORS_ORIGINS,
      credentials: true,
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Dinecore-Client', 'Idempotency-Key', 'X-Guest-Token', 'X-Confirm-Password'],
      maxAge: 600,
    }),
  );
  app.use(compression());
  app.use(limiter({ windowMinutes: 1, limit: production ? 600 : 6000 }));
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  app.use(healthRoutes(db));

  const api = express.Router();
  const auth = new AuthService(db, tokens);
  api.use('/auth', authRoutes(auth, db, mailer, tokens, {
    corsOrigins: env.CORS_ORIGINS,
    secureCookies: production,
    staffAppUrl: env.STAFF_APP_URL,
    // Strict in production; generous locally, where every test and every tab shares one IP.
    credentialLimit: production ? 20 : 500,
    sessions,
  }));
  api.use('/public', publicRoutes(db, gate, ai));
  if (env.PLATFORM_MFA_KEY) {
    api.use('/platform', platformRoutes(db, tokens, mailer, gate, new MigrationsService(db, logger, resolve(process.cwd(), 'db'), env.DATABASE_MIGRATION_URL), {
      mfaKey: env.PLATFORM_MFA_KEY,
      corsOrigins: env.CORS_ORIGINS,
      secureCookies: production,
      staffAppUrl: env.STAFF_APP_URL,
      loginLimit: production ? 10 : 200,
      media,
      mediaCleanup,
    }));
  }

  // Everything below requires a valid staff access token.
  api.use(authenticate(tokens, sessions));
  api.get('/service', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await gate.status(req.auth?.tenantId ?? null, 'staff'));
  });
  api.use(gate.staff);
  api.use('/branches', branchRoutes(db));
  api.use(adminRoutes({
    db, mailer, media, ai,
    publicOrderUrl: env.PUBLIC_ORDER_URL,
    staffAppUrl: env.STAFF_APP_URL,
    exposeDevLinks: !production,
  }));
  api.use(operationsRoutes(db));
  api.use(expensesRoutes(db));
  api.use(accountsRoutes(db));
  api.use(onlinePayRoutes(db));
  api.use(serviceRoutes(db));
  api.use(payrollRoutes(db));
  api.use(whatsappRoutes({
    db, logger,
    secretsKey: env.PLATFORM_MFA_KEY ? deriveKey(env.PLATFORM_MFA_KEY, 'whatsapp-secrets') : null,
    allowDevProvider: !production,
  }));

  app.use('/api/v1', api);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
