import { Router } from 'express';
import type { Logger } from 'pino';
import { whatsappLogQuerySchema, whatsappSettingsSchema, whatsappTestSchema } from '@dinecore/contracts';
import { requirePermission, tenantContext } from '../../common/middleware/authenticate';
import { validateBody } from '../../common/middleware/validate';
import { AppError } from '../../common/errors';
import { requestMeta } from '../../common/http';
import { limiter } from '../../common/rate-limit';
import { decryptSecret, encryptSecret } from '../../common/security/mfa';
import { secretHint } from '../../common/security/secrets';
import { call, type Database } from '../../infrastructure/database/db';
import { SendError, createWhatsAppSender } from '../../infrastructure/whatsapp/providers';
import { TEMPLATE_VARIABLES } from '../../infrastructure/whatsapp/templates';

export interface WhatsAppDeps {
  db: Database;
  logger: Logger;
  /** Key for provider tokens (derived from PLATFORM_MFA_KEY); null = only the dev provider can be used. */
  secretsKey: string | null;
  allowDevProvider: boolean;
}

/** Restaurant settings for WhatsApp notifications (owner / admin: tenant.manage). Tokens are write-only. */
export function whatsappRoutes({ db, logger, secretsKey, allowDevProvider }: WhatsAppDeps) {
  const r = Router();
  const T = tenantContext;
  // A test message goes to any number the manager types: cap it per restaurant.
  const testLimiter = limiter({ windowMinutes: 60, limit: 20, key: (req) => `wa-test:${req.auth?.tenantId ?? 'anon'}`, message: 'Too many test messages. Try again later.' });

  r.get('/whatsapp-settings', requirePermission('tenant.manage'), async (req, res) => {
    const doc = await db.tenant(T(req), (q) => call<Record<string, unknown>>(q, 'app.whatsapp_settings_get'));
    res.json({ ...doc, templateVariables: TEMPLATE_VARIABLES, devProviderAllowed: allowDevProvider, tokensSupported: !!secretsKey });
  });

  r.put('/whatsapp-settings', requirePermission('tenant.manage'), validateBody(whatsappSettingsSchema), async (req, res) => {
    const { version, secret, ...doc } = req.body;
    if (doc.provider === 'dev' && !allowDevProvider) {
      throw new AppError(422, 'provider_not_allowed', 'The developer preview only works on a development server. Choose Meta or Twilio.');
    }
    if (secret && !secretsKey) throw new AppError(503, 'secrets_unavailable', 'The server cannot store tokens yet (PLATFORM_MFA_KEY is not set).');
    const enc = secret && secretsKey ? encryptSecret(secret, secretsKey) : null;
    const saved = await db.tenant(T(req), (q) =>
      call(q, 'app.whatsapp_settings_save', [version, JSON.stringify(doc), enc, secret ? secretHint(secret) : null]),
    );
    res.json({ ...(saved as object), templateVariables: TEMPLATE_VARIABLES, devProviderAllowed: allowDevProvider, tokensSupported: !!secretsKey });
  });

  // Sends one test message to the owner's own number, right away, and records the result.
  r.post('/whatsapp-settings/test', requirePermission('tenant.manage'), testLimiter, validateBody(whatsappTestSchema), async (req, res) => {
    const ctx = T(req);
    const [row] = await db.system(requestMeta(req), (q) =>
      q<{ provider: 'meta' | 'twilio' | 'dev'; sender_id: string | null; account_id: string | null; secret_enc: string | null; template_language: string }>(
        'SELECT * FROM sys.tenant_whatsapp_config($1)', [ctx.tenantId]),
    );
    if (!row) throw new AppError(422, 'not_configured', 'Save your WhatsApp settings first.');
    const [tenant] = await db.tenant(ctx, (q) => q<{ tenant_name: string }>('SELECT tenant_name FROM app.me()'));
    let ok = true;
    let error: string | null = null;
    try {
      if (row.provider !== 'dev' && !secretsKey) throw new SendError('The server cannot read tokens (PLATFORM_MFA_KEY is not set)', false);
      const sender = createWhatsAppSender({
        provider: row.provider, senderId: row.sender_id, accountId: row.account_id,
        secret: row.secret_enc && secretsKey ? decryptSecret(row.secret_enc, secretsKey) : null,
      }, logger);
      // Meta only delivers business-started messages from approved templates; every account has "hello_world".
      await sender.send({
        to: req.body.phone, kind: 'test', params: { restaurant: tenant?.tenant_name ?? 'DineCore' },
        template: row.provider === 'meta' ? 'hello_world' : null, language: row.provider === 'meta' ? 'en_US' : row.template_language, stopUrl: null,
      });
    } catch (err) {
      ok = false;
      error = err instanceof SendError ? err.message : 'Unexpected error while sending';
    }
    await db.tenant(ctx, (q) => call(q, 'app.whatsapp_test_result', [ok, error]));
    res.json({ ok, error });
  });

  r.get('/whatsapp-messages', requirePermission('tenant.manage'), async (req, res) => {
    const p = whatsappLogQuerySchema.parse(req.query);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.whatsapp_log_page', [p.status ?? null, p.limit, p.offset])));
  });

  return r;
}
