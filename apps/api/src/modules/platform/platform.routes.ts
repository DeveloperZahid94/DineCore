import { Router, type CookieOptions, type RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import {
  emailSettingsSchema,
  emailTestSchema,
  invoiceFilterSchema,
  invoiceGenerateSchema,
  invoicePaymentSchema,
  invoiceVoidSchema,
  invoicesGenerateDueSchema,
  membershipCancelSchema,
  membershipResumeSchema,
  planCodeParam,
  planModulesSchema,
  planSaveSchema,
  platformLoginSchema,
  subscriptionUpdateSchema,
  tenantCreateSchema,
  tenantModulesSchema,
  tenantStatusSchema,
  userPasswordResetSchema,
} from '@dinecore/contracts';
import { validateBody } from '../../common/middleware/validate';
import { requireTrustedOrigin } from '../../common/middleware/trusted-origin';
import { idParam, requestMeta } from '../../common/http';
import { AppError } from '../../common/errors';
import { hashPassword, verifyPassword } from '../../common/security/passwords';
import { decryptSecret, encryptSecret, verifyTotp } from '../../common/security/mfa';
import { TEMP_PASSWORD_TTL_MS, deriveKey, generateTempPassword, secretHint } from '../../common/security/secrets';
import {
  PLATFORM_REFRESH_TTL_MS,
  PLATFORM_TOKEN_TTL_SECONDS,
  hashToken,
  newOpaqueToken,
  type PlatformAuth,
  type TokenService,
} from '../../common/security/tokens';
import { call, type Database, type PlatformContext } from '../../infrastructure/database/db';
import type { InvoiceEmail, Mailer, TenantEmailRow } from '../../infrastructure/mail/mailer';

declare module 'express-serve-static-core' {
  interface Request {
    platform?: PlatformAuth;
  }
}

const COOKIE = 'dc_prt';
const COOKIE_PATH = '/api/v1/platform/auth';
const INVALID = () => new AppError(401, 'invalid_credentials', 'Incorrect email, password or code');

/** DineCore super-admin API. Separate realm, separate token audience, mandatory TOTP. */
export function platformRoutes(
  db: Database,
  tokens: TokenService,
  mailer: Mailer,
  opts: { mfaKey: string; corsOrigins: string[]; secureCookies: boolean; staffAppUrl: string; loginLimit: number },
) {
  const emailSecretsKey = deriveKey(opts.mfaKey, 'email-secrets');
  const r = Router();
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: opts.loginLimit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: { code: 'rate_limited', message: 'Too many attempts. Please wait.' } },
  });
  const cookie = (expires?: Date): CookieOptions => ({
    httpOnly: true, secure: opts.secureCookies, sameSite: 'strict', path: COOKIE_PATH, ...(expires ? { expires } : {}),
  });
  const guard = requireTrustedOrigin(opts.corsOrigins);

  const issue = async (res: Parameters<RequestHandler>[1], admin: { admin_id: string; email: string; full_name: string }, refresh: string, expires: Date) => {
    res.cookie(COOKIE, refresh, cookie(expires));
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      accessToken: await tokens.signPlatformToken({ id: admin.admin_id, email: admin.email }),
      expiresIn: PLATFORM_TOKEN_TTL_SECONDS,
      admin: { id: admin.admin_id, email: admin.email, fullName: admin.full_name },
    });
  };

  r.post('/auth/login', limiter, validateBody(platformLoginSchema), async (req, res) => {
    const [acct] = await db.system(requestMeta(req), (q) =>
      q<{ admin_id: string; password_hash: string; mfa_secret_enc: string; status: string; locked_until: Date | null }>(
        'SELECT * FROM sys.platform_login_lookup($1)', [req.body.email],
      ),
    );
    const passwordOk = await verifyPassword(acct?.password_hash, req.body.password);
    if (!acct) throw INVALID();
    let totpOk = false;
    if (passwordOk) {
      try {
        totpOk = await verifyTotp(decryptSecret(acct.mfa_secret_enc, opts.mfaKey), req.body.totp);
      } catch {
        totpOk = false;
      }
    }
    const ok = passwordOk && totpOk;
    const refresh = newOpaqueToken();
    const expires = new Date(Date.now() + PLATFORM_REFRESH_TTL_MS);
    const [admin] = await db.system(requestMeta(req), (q) =>
      q<{ admin_id: string; email: string; full_name: string }>('SELECT * FROM sys.platform_login_complete($1, $2, $3, $4, $5)', [
        acct.admin_id, ok, refresh.hash, expires, req.ip ?? null,
      ]),
    );
    if (!ok || !admin) throw INVALID();
    await issue(res, admin, refresh.token, expires);
  });

  r.post('/auth/refresh', guard, async (req, res) => {
    const presented = req.cookies?.[COOKIE];
    const next = newOpaqueToken();
    const expires = new Date(Date.now() + PLATFORM_REFRESH_TTL_MS);
    const [admin] = presented
      ? await db.system(requestMeta(req), (q) =>
          q<{ admin_id: string; email: string; full_name: string }>('SELECT * FROM sys.platform_rotate($1, $2, $3)', [
            hashToken(presented), next.hash, expires,
          ]),
        )
      : [];
    if (!admin) {
      res.clearCookie(COOKIE, cookie());
      throw AppError.unauthorized('Your session has ended. Please sign in again.');
    }
    await issue(res, admin, next.token, expires);
  });

  r.post('/auth/logout', guard, async (req, res) => {
    const presented = req.cookies?.[COOKIE];
    if (presented) await db.system(requestMeta(req), (q) => q('SELECT sys.platform_logout($1)', [hashToken(presented)]));
    res.clearCookie(COOKIE, cookie());
    res.status(204).end();
  });

  // Everything below requires a platform token (audience dinecore-platform).
  r.use(async (req, _res, next) => {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw AppError.unauthorized();
    try {
      req.platform = await tokens.verifyPlatformToken(header.slice(7));
    } catch {
      throw AppError.unauthorized('Your session has expired. Please sign in again.');
    }
    next();
  });
  const P = (req: Parameters<RequestHandler>[0]): PlatformContext => ({ adminId: req.platform!.adminId, ...requestMeta(req) });

  const refreshMemberships = (req: Parameters<RequestHandler>[0]) =>
    db.system(requestMeta(req), (q) => q('SELECT sys.platform_subscriptions_refresh()'));
  const loginUrl = `${opts.staffAppUrl}/login`;

  r.get('/overview', async (req, res) => {
    await refreshMemberships(req);
    res.json(await db.platform(P(req), (q) => call(q, 'plat.overview')));
  });
  r.get('/audit', async (req, res) => res.json({ items: await db.platform(P(req), (q) => call(q, 'plat.audit_list', [200])) }));

  // ------------------------------------------------------------- membership plans
  r.get('/plans', async (req, res) => res.json({ items: await db.platform(P(req), (q) => call(q, 'plat.plans_list')) }));
  r.put('/plans/:code', validateBody(planSaveSchema), async (req, res) => {
    const code = planCodeParam.parse(req.params['code']);
    const b = req.body as z.infer<typeof planSaveSchema>;
    res.json(
      await db.platform(P(req), (q) =>
        call(q, 'plat.plan_save', [
          code, b.name, b.description, b.priceMonthly, b.priceYearly, b.currency, b.trialDays,
          b.maxBranches, b.maxTables, b.maxStaff, JSON.stringify(b.features), b.sortOrder, b.isActive,
        ]),
      ),
    );
  });

  // ------------------------------------------------------------- modules (what each plan / restaurant gets)
  r.get('/modules', async (req, res) => res.json({ items: await db.platform(P(req), (q) => call(q, 'plat.modules_list')) }));
  r.put('/plans/:code/modules', validateBody(planModulesSchema), async (req, res) => {
    const code = planCodeParam.parse(req.params['code']);
    res.json(await db.platform(P(req), (q) => call(q, 'plat.plan_set_modules', [code, req.body.modules])));
  });
  r.put('/tenants/:id/modules', validateBody(tenantModulesSchema), async (req, res) => {
    res.json({ items: await db.platform(P(req), (q) => call(q, 'plat.tenant_set_modules', [idParam(req), JSON.stringify(req.body.overrides)])) });
  });

  // ------------------------------------------------------------- restaurants
  const listQuery = z.object({
    search: z.string().trim().max(100).optional(),
    status: z.enum(['active', 'suspended', 'closed']).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  });
  r.get('/tenants', async (req, res) => {
    const p = listQuery.parse(req.query);
    res.json(await db.platform(P(req), (q) => call(q, 'plat.tenants_list', [p.search || null, p.status ?? null, p.limit, p.offset])));
  });
  r.get('/tenants/:id', async (req, res) => {
    const t = await db.platform(P(req), (q) => call(q, 'plat.tenant_get', [idParam(req)]));
    if (!t) throw AppError.notFound('Tenant not found');
    res.json(t);
  });

  /** Onboard a restaurant. The owner's temporary password is returned ONCE and never stored in clear text. */
  r.post('/tenants', validateBody(tenantCreateSchema), async (req, res) => {
    const b = req.body as z.infer<typeof tenantCreateSchema>;
    const tempPassword = generateTempPassword();
    const expiresAt = new Date(Date.now() + TEMP_PASSWORD_TTL_MS);
    const created = await db.platform(P(req), async (q) =>
      call<{ tenantId: string; userId: string; branchId: string }>(q, 'plat.tenant_create', [
        b.restaurantName, b.slug, b.currency, b.timezone, b.branchName, b.ownerName, b.ownerEmail,
        await hashPassword(tempPassword), expiresAt, b.planCode, b.billingCycle, b.billingEmail || null,
      ]),
    );
    const emailed = b.sendEmail
      ? await mailer.temporaryPassword(
          b.ownerEmail,
          { name: b.ownerName, restaurant: b.restaurantName, email: b.ownerEmail, tempPassword, loginUrl, expiresAt },
          'welcome',
        )
      : false;
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({ ...created, credentials: { email: b.ownerEmail, tempPassword, expiresAt, loginUrl }, emailed });
  });

  r.post('/tenants/:id/status', validateBody(tenantStatusSchema), async (req, res) => {
    await db.platform(P(req), (q) => call(q, 'plat.tenant_set_status', [idParam(req), req.body.status, req.body.reason]));
    res.status(204).end();
  });
  r.post('/tenants/:id/subscription', validateBody(subscriptionUpdateSchema), async (req, res) => {
    const b = req.body as z.infer<typeof subscriptionUpdateSchema>;
    await db.platform(P(req), (q) =>
      call(q, 'plat.tenant_subscription_update', [
        idParam(req), b.planCode, b.billingCycle, b.billingEmail || null,
        b.paidThrough ? new Date(`${b.paidThrough}T23:59:59Z`) : null,
      ]),
    );
    res.status(204).end();
  });
  r.post('/tenants/:id/cancel', validateBody(membershipCancelSchema), async (req, res) => {
    res.json(await db.platform(P(req), (q) => call(q, 'plat.tenant_cancel', [idParam(req), req.body.mode, req.body.reason])));
  });
  r.post('/tenants/:id/resume', validateBody(membershipResumeSchema), async (req, res) => {
    await db.platform(P(req), (q) => call(q, 'plat.tenant_resume', [idParam(req), req.body.reason]));
    res.status(204).end();
  });

  /** Support: issue a temporary password for any restaurant user. Shown ONCE. */
  r.post('/users/:id/reset-password', validateBody(userPasswordResetSchema), async (req, res) => {
    const tempPassword = generateTempPassword();
    const expiresAt = new Date(Date.now() + TEMP_PASSWORD_TTL_MS);
    const user = await db.platform(P(req), async (q) =>
      call<{ email: string; fullName: string; tenantName: string }>(q, 'plat.user_reset_password', [
        idParam(req), await hashPassword(tempPassword), expiresAt,
      ]),
    );
    const emailed = req.body.sendEmail
      ? await mailer.temporaryPassword(
          user.email,
          { name: user.fullName, restaurant: user.tenantName, email: user.email, tempPassword, loginUrl, expiresAt },
          'reset',
        )
      : false;
    res.setHeader('Cache-Control', 'no-store');
    res.json({ credentials: { email: user.email, tempPassword, expiresAt, loginUrl }, emailed });
  });

  // ------------------------------------------------------------- platform billing
  interface InvoiceDoc {
    id: string; number: string; tenantName: string; description: string; amount: string; currency: string;
    dueDate: string; daysOverdue: number;
  }
  interface ReminderTarget extends InvoiceDoc { toEmail: string; toName: string }
  const invoiceEmail = (i: InvoiceDoc, name: string): InvoiceEmail => ({
    name, restaurant: i.tenantName, number: i.number, description: i.description,
    amount: i.amount, currency: i.currency, dueDate: i.dueDate, daysOverdue: i.daysOverdue,
  });
  /** Emails each invoice to its billing contact; returns how many were handed to the mail server. */
  const sendInvoices = async (req: Parameters<RequestHandler>[0], ids: string[], kind: 'issued' | 'reminder') => {
    if (ids.length === 0) return { sent: 0, failed: 0 };
    const targets = await db.platform(P(req), (q) => call<ReminderTarget[]>(q, 'plat.invoice_reminders_prepare', [ids]));
    let sent = 0;
    for (const t of targets) {
      const ok =
        kind === 'issued'
          ? await mailer.invoiceIssued(t.toEmail, invoiceEmail(t, t.toName))
          : await mailer.invoiceReminder(t.toEmail, invoiceEmail(t, t.toName));
      if (ok && kind === 'reminder') await db.platform(P(req), (q) => call(q, 'plat.invoice_mark_reminded', [t.id, t.toEmail]));
      if (ok) sent++;
    }
    return { sent, failed: targets.length - sent };
  };

  const invoiceQuery = z.object({
    filter: invoiceFilterSchema.optional(),
    tenantId: z.uuid().optional(),
    search: z.string().trim().max(100).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  });
  r.get('/invoices', async (req, res) => {
    const p = invoiceQuery.parse(req.query);
    await refreshMemberships(req);
    res.json(
      await db.platform(P(req), (q) =>
        call(q, 'plat.invoices_list', [p.filter ?? null, p.tenantId ?? null, p.search || null, p.limit, p.offset]),
      ),
    );
  });
  r.post('/tenants/:id/invoices', validateBody(invoiceGenerateSchema), async (req, res) => {
    const b = req.body as z.infer<typeof invoiceGenerateSchema>;
    const inv = await db.platform(P(req), (q) => call<InvoiceDoc>(q, 'plat.invoice_generate', [idParam(req), b.dueDays, b.notes ?? null]));
    const mail = b.sendEmail ? await sendInvoices(req, [inv.id], 'issued') : { sent: 0, failed: 0 };
    res.status(201).json({ invoice: inv, emailed: mail.sent > 0 });
  });
  r.post('/invoices/generate-due', validateBody(invoicesGenerateDueSchema), async (req, res) => {
    const b = req.body as z.infer<typeof invoicesGenerateDueSchema>;
    const out = await db.platform(P(req), (q) =>
      call<{ created: number; items: InvoiceDoc[] }>(q, 'plat.invoices_generate_due', [b.daysAhead, b.dueDays]),
    );
    const mail = b.sendEmail ? await sendInvoices(req, out.items.map((i) => i.id), 'issued') : { sent: 0, failed: 0 };
    res.json({ created: out.created, emailed: mail.sent });
  });
  r.post('/invoices/remind-overdue', async (req, res) => {
    const targets = await db.platform(P(req), (q) => call<ReminderTarget[]>(q, 'plat.invoice_reminders_prepare', [null]));
    res.json(await sendInvoices(req, targets.map((t) => t.id), 'reminder'));
  });
  r.post('/invoices/:id/remind', async (req, res) => {
    const out = await sendInvoices(req, [idParam(req)], 'reminder');
    if (out.sent + out.failed === 0) throw new AppError(409, 'invoice_not_open', 'Only unpaid invoices with a billing email can be reminded');
    if (out.sent === 0) throw new AppError(502, 'email_failed', 'The reminder could not be sent. Check the mail server.');
    res.json(out);
  });
  r.post('/invoices/:id/payment', validateBody(invoicePaymentSchema), async (req, res) => {
    const b = req.body as z.infer<typeof invoicePaymentSchema>;
    res.json(
      await db.platform(P(req), (q) =>
        call(q, 'plat.invoice_record_payment', [
          idParam(req), b.method, b.reference ?? null, b.paidAt ? new Date(`${b.paidAt}T12:00:00Z`) : null, b.notes ?? null,
        ]),
      ),
    );
  });
  r.post('/invoices/:id/void', validateBody(invoiceVoidSchema), async (req, res) => {
    res.json(await db.platform(P(req), (q) => call(q, 'plat.invoice_void', [idParam(req), req.body.reason])));
  });

  // ------------------------------------------------------------- restaurant email provider
  r.put('/tenants/:id/email', validateBody(emailSettingsSchema), async (req, res) => {
    const b = req.body as z.infer<typeof emailSettingsSchema>;
    const tenantId = idParam(req);
    await db.platform(P(req), (q) =>
      call(q, 'plat.email_settings_save', [
        tenantId, b.provider, b.fromEmail, b.fromName, b.replyTo || null,
        b.secret ? encryptSecret(b.secret, emailSecretsKey) : null, b.secret ? secretHint(b.secret) : null,
        b.smtpHost ?? null, b.smtpPort ?? null, b.smtpSecure, b.smtpUser ?? null, b.isEnabled,
      ]),
    );
    mailer.forget(tenantId);
    res.status(204).end();
  });
  r.delete('/tenants/:id/email', async (req, res) => {
    const tenantId = idParam(req);
    await db.platform(P(req), (q) => call(q, 'plat.email_settings_delete', [tenantId]));
    mailer.forget(tenantId);
    res.status(204).end();
  });
  r.post('/tenants/:id/email/test', validateBody(emailTestSchema), async (req, res) => {
    const tenantId = idParam(req);
    const { row, name } = await db.platform(P(req), async (q) => ({
      row: (await q<TenantEmailRow>('SELECT * FROM plat.email_settings_secret($1)', [tenantId]))[0],
      name: (await call<{ name: string } | null>(q, 'plat.tenant_get', [tenantId]))?.name ?? 'Your restaurant',
    }));
    if (!row) throw AppError.notFound('Save the email settings first');
    let error: string | null = null;
    try {
      await mailer.sendTest(mailer.decryptConfig(row), req.body.to, name);
    } catch (err) {
      error = (err as Error).message;
    }
    await db.platform(P(req), (q) => call(q, 'plat.email_settings_test_result', [tenantId, !error, error]));
    res.json({ ok: !error, error });
  });

  return r;
}
