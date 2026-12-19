import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import express, { Router, type CookieOptions, type RequestHandler, type Response } from 'express';
import { limiter as rateLimiter } from '../../common/rate-limit';
import { z } from 'zod';
import { checkSql } from '@dinecore/domain';
import {
  backupSettingsSchema,
  emailSettingsSchema,
  emailTestSchema,
  invoiceFilterSchema,
  invoiceGenerateSchema,
  invoicePaymentSchema,
  invoiceVoidSchema,
  invoicesGenerateDueSchema,
  mediaCleanSchema,
  mediaSettingsSchema,
  membershipCancelSchema,
  membershipResumeSchema,
  migrationFileQuery,
  migrationsApplySchema,
  noticeCreateSchema,
  passwordConfirmSchema,
  planCodeParam,
  planModulesSchema,
  planSaveSchema,
  platformChangePasswordSchema,
  platformLoginSchema,
  sqlExecuteSchema,
  sqlRunSchema,
  subscriptionUpdateSchema,
  tenantCreateSchema,
  tenantDeleteFinishSchema,
  tenantDeleteStartSchema,
  tenantThemeSchema,
  tenantModulesSchema,
  tenantStatusSchema,
  userPasswordResetSchema,
} from '@dinecore/contracts';
import { validateBody } from '../../common/middleware/validate';
import { requireTrustedOrigin } from '../../common/middleware/trusted-origin';
import { idParam, requestMeta } from '../../common/http';
import { AppError } from '../../common/errors';
import { hashPassword, verifyPassword } from '../../common/security/passwords';
import { encryptSecret } from '../../common/security/mfa';
import type { MediaStore } from '../../infrastructure/storage/media-store';
import type { MediaCleanup } from '../../infrastructure/storage/media-cleanup';
import { MAX_BACKUP_UPLOAD, backupFileName, buildBackupFile, readBackupFile } from './tenant-backup-file';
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
import type { ServiceGate } from './service-gate';
import type { MigrationsService } from './migrations.service';
import type { InvoiceEmail, Mailer, TenantEmailRow } from '../../infrastructure/mail/mailer';

declare module 'express-serve-static-core' {
  interface Request {
    platform?: PlatformAuth;
  }
}

const COOKIE = 'dc_prt';
const COOKIE_PATH = '/api/v1/platform/auth';
const gzipAsync = promisify(gzip);
/** Mistakes in a typed statement are the admin's to see, so PostgreSQL's own message is passed on. */
const sqlError = (err: unknown): unknown => {
  const e = err as { code?: string; message?: string };
  if (typeof e.code !== 'string' || e.code.startsWith('DC') || !/^(0A|21|22|23|25|40|42|53|54|55|57|P0)/.test(e.code)) return err;
  const message = (e.message ?? 'The statement failed').replace('permission denied for view', 'This change is not allowed on');
  return new AppError(400, 'sql_error', e.code === '42501' && /schema core/.test(message) ? 'Use the table name on its own, without "core.".' : message);
};
const INVALID = () => new AppError(401, 'invalid_credentials', 'Incorrect email or password');

/** DineCore super-admin API. Separate realm, separate token audience. */
export function platformRoutes(
  db: Database,
  tokens: TokenService,
  mailer: Mailer,
  gate: ServiceGate,
  migrations: MigrationsService,
  opts: {
    mfaKey: string; corsOrigins: string[]; secureCookies: boolean; staffAppUrl: string; loginLimit: number;
    media: MediaStore; mediaCleanup: MediaCleanup;
  },
) {
  const emailSecretsKey = deriveKey(opts.mfaKey, 'email-secrets');
  const r = Router();
  const limiter = rateLimiter({ windowMinutes: 15, limit: opts.loginLimit, message: 'Too many attempts. Please wait.' });
  const cookie = (expires?: Date): CookieOptions => ({
    httpOnly: true, secure: opts.secureCookies, sameSite: 'strict', path: COOKIE_PATH, ...(expires ? { expires } : {}),
  });
  const guard = requireTrustedOrigin(opts.corsOrigins);

  const issue = async (res: Parameters<RequestHandler>[1], admin: { admin_id: string; email: string; full_name: string; session_id: string }, refresh: string, expires: Date) => {
    res.cookie(COOKIE, refresh, cookie(expires));
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      accessToken: await tokens.signPlatformToken({ id: admin.admin_id, email: admin.email, sessionId: admin.session_id }),
      expiresIn: PLATFORM_TOKEN_TTL_SECONDS,
      admin: { id: admin.admin_id, email: admin.email, fullName: admin.full_name },
    });
  };

  r.post('/auth/login', limiter, validateBody(platformLoginSchema), async (req, res) => {
    const [acct] = await db.system(requestMeta(req), (q) =>
      q<{ admin_id: string; password_hash: string; status: string; locked_until: Date | null }>(
        'SELECT * FROM sys.platform_login_lookup($1)', [req.body.email],
      ),
    );
    const ok = await verifyPassword(acct?.password_hash, req.body.password);
    if (!acct) throw INVALID();
    const refresh = newOpaqueToken();
    const expires = new Date(Date.now() + PLATFORM_REFRESH_TTL_MS);
    const [admin] = await db.system(requestMeta(req), (q) =>
      q<{ admin_id: string; email: string; full_name: string; session_id: string }>('SELECT * FROM sys.platform_login_complete($1, $2, $3, $4, $5)', [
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
          q<{ admin_id: string; email: string; full_name: string; session_id: string }>('SELECT * FROM sys.platform_rotate($1, $2, $3)', [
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
    // Signed out (here or in another tab), password changed, or the admin disabled: the token stops now,
    // not when it expires. Platform requests are few, so this is checked every time.
    const [row] = await db.system(requestMeta(req), (q) =>
      q<{ state: string }>('SELECT sys.platform_session_state($1) AS state', [req.platform!.sessionId]));
    if (row?.state !== 'active') throw new AppError(401, 'session_ended', 'Your session has ended. Please sign in again.');
    next();
  });
  const P = (req: Parameters<RequestHandler>[0]): PlatformContext => ({ adminId: req.platform!.adminId, ...requestMeta(req) });

  /** Second check for sensitive actions: a stolen or unattended session is not enough. */
  const confirmPassword = async (req: Parameters<RequestHandler>[0], password: string, path = 'password') => {
    const hash = await db.platform(P(req), (q) => call<string>(q, 'plat.admin_password_hash'));
    if (!(await verifyPassword(hash, password))) {
      throw new AppError(400, 'wrong_password', 'Your current password is incorrect', [{ path, message: 'Incorrect password' }]);
    }
  };

  // ---- Change own password. Same limiter as sign-in, so a stolen session cannot guess the current one.
  r.post('/me/password', limiter, validateBody(platformChangePasswordSchema), async (req, res) => {
    const { currentPassword, newPassword } = req.body as z.infer<typeof platformChangePasswordSchema>;
    await confirmPassword(req, currentPassword, 'currentPassword');
    if (currentPassword === newPassword) {
      throw new AppError(400, 'same_password', 'Choose a password different from your current one', [
        { path: 'newPassword', message: 'Must be different from the current password' },
      ]);
    }
    const passwordHash = await hashPassword(newPassword);
    const refresh = newOpaqueToken();
    const expires = new Date(Date.now() + PLATFORM_REFRESH_TTL_MS);
    const admin = await db.platform(P(req), (q) =>
      call<{ admin_id: string; email: string; full_name: string; session_id: string }>(q, 'plat.admin_change_password', [passwordHash, refresh.hash, expires]),
    );
    await issue(res, admin, refresh.token, expires);
  });

  const refreshMemberships = (req: Parameters<RequestHandler>[0]) =>
    db.system(requestMeta(req), (q) => q('SELECT sys.platform_subscriptions_refresh()'));
  const loginUrl = `${opts.staffAppUrl}/login`;

  r.get('/overview', async (req, res) => {
    await refreshMemberships(req);
    res.json(await db.platform(P(req), (q) => call(q, 'plat.overview')));
  });
  const pageQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(15), offset: z.coerce.number().int().min(0).default(0) });
  r.get('/audit', async (req, res) => {
    const p = pageQuery.parse(req.query);
    res.json(await db.platform(P(req), (q) => call(q, 'plat.audit_list', [p.limit, p.offset])));
  });

  // ------------------------------------------------------------- membership plans
  r.get('/plans', async (req, res) => res.json({ items: await db.platform(P(req), (q) => call(q, 'plat.plans_list')) }));
  r.put('/plans/:code', validateBody(planSaveSchema), async (req, res) => {
    const code = planCodeParam.parse(req.params['code']);
    const b = req.body as z.infer<typeof planSaveSchema>;
    res.json(
      await db.platform(P(req), (q) =>
        call(q, 'plat.plan_save', [
          code, b.name, b.description, b.priceMonthly, b.priceYearly, b.currency, b.trialDays,
          b.maxBranches, b.maxTables, b.maxStaff, JSON.stringify(b.features), b.sortOrder, b.isActive, b.maxMediaMb ?? null,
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
    // Hash before the transaction: never hold a pooled connection open during a slow hash.
    const passwordHash = await hashPassword(tempPassword);
    const created = await db.platform(P(req), async (q) => {
      const made = await call<{ tenantId: string; userId: string; branchId: string }>(q, 'plat.tenant_create', [
        b.restaurantName, b.slug, b.currency, b.timezone, b.branchName, b.ownerName, b.ownerEmail,
        passwordHash, expiresAt, b.planCode, b.billingCycle, b.billingEmail || null,
      ]);
      await call(q, 'plat.tenant_theme_set', [made.tenantId, b.theme, b.brandColor ?? null]);
      return made;
    });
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

  // The restaurant's look: only the platform chooses it.
  r.put('/tenants/:id/theme', validateBody(tenantThemeSchema), async (req, res) => {
    const b = req.body as z.infer<typeof tenantThemeSchema>;
    await db.platform(P(req), (q) => call(q, 'plat.tenant_theme_set', [idParam(req), b.theme, b.brandColor]));
    res.status(204).end();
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
    const passwordHash = await hashPassword(tempPassword);
    const user = await db.platform(P(req), async (q) =>
      call<{ email: string; fullName: string; tenantName: string }>(q, 'plat.user_reset_password', [
        idParam(req), passwordHash, expiresAt,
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
    const sendOne = async (t: ReminderTarget) => {
      const ok =
        kind === 'issued'
          ? await mailer.invoiceIssued(t.toEmail, invoiceEmail(t, t.toName))
          : await mailer.invoiceReminder(t.toEmail, invoiceEmail(t, t.toName));
      if (ok && kind === 'reminder') await db.platform(P(req), (q) => call(q, 'plat.invoice_mark_reminded', [t.id, t.toEmail]));
      if (ok) sent++;
    };
    // A few at a time: a slow mail server must not make a long batch outlive the HTTP request.
    const queue = [...targets];
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (let t = queue.shift(); t; t = queue.shift()) await sendOne(t);
    }));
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
    const paid = await db.platform(P(req), (q) =>
      call(q, 'plat.invoice_record_payment', [
        idParam(req), b.method, b.reference ?? null, b.paidAt ? new Date(`${b.paidAt}T12:00:00Z`) : null, b.notes ?? null,
      ]),
    );
    await gate.changed(); // "until the bill is paid" pauses end here
    res.json(paid);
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

  // ------------------------------------------------------------- messages, pauses, maintenance (db/functions/R__83)
  // These routes are never behind the gate: during maintenance the console is how it ends.
  r.get('/notices', async (req, res) => {
    const p = pageQuery.parse(req.query);
    res.json(await db.platform(P(req), (q) => call(q, 'plat.notices_overview', [p.limit, p.offset])));
  });
  r.post('/notices', limiter, validateBody(noticeCreateSchema), async (req, res) => {
    const b = req.body as z.infer<typeof noticeCreateSchema>;
    if (b.stopsAt) await confirmPassword(req, b.password ?? '');
    const notice = await db.platform(P(req), (q) =>
      call(q, 'plat.notice_create', [b.tenantId, b.tone, b.message, b.guestMessage || null, b.startsAt ?? null, b.stopsAt ?? null, b.endsAt ?? null, b.untilPaid]),
    );
    await gate.changed();
    res.status(201).json(notice);
  });
  r.post('/notices/:id/end', async (req, res) => {
    await db.platform(P(req), (q) => call(q, 'plat.notice_end', [idParam(req)]));
    await gate.changed();
    res.status(204).end();
  });

  // ------------------------------------------------------------- SQL editor (db/functions/R__80)
  // The database role decides what is possible; these routes choose the path and ask for confirmation.
  const statement = (sql: string, kind: 'read' | 'write') => {
    const c = checkSql(sql);
    if (c.kind === 'refused') throw new AppError(400, 'sql_refused', c.reason);
    if (c.kind !== kind) throw new AppError(400, 'sql_refused', kind === 'read' ? 'UPDATE and DELETE need a preview first.' : 'This statement does not change anything.');
    return c.sql;
  };
  const asSql = <T>(work: Promise<T>) => work.catch((err: unknown) => { throw sqlError(err); });

  r.get('/sql/tables', async (req, res) => res.json(await db.platform(P(req), (q) => call(q, 'plat.sql_tables'))));
  r.post('/sql/read', validateBody(sqlRunSchema), async (req, res) => {
    const { sql, tenantId } = req.body as z.infer<typeof sqlRunSchema>;
    const text = statement(sql, 'read');
    res.setHeader('Cache-Control', 'no-store');
    res.json(await asSql(db.platform(P(req), (q) => call(q, 'plat.sql_read', [text, tenantId]))));
  });
  r.post('/sql/preview', validateBody(sqlRunSchema), async (req, res) => {
    const { sql, tenantId } = req.body as z.infer<typeof sqlRunSchema>;
    const text = statement(sql, 'write');
    res.setHeader('Cache-Control', 'no-store');
    res.json(await asSql(db.platform(P(req), (q) => call(q, 'plat.sql_write', [text, tenantId, null]))));
  });
  r.post('/sql/execute', limiter, validateBody(sqlExecuteSchema), async (req, res) => {
    const { sql, tenantId, expectedRows, password } = req.body as z.infer<typeof sqlExecuteSchema>;
    const text = statement(sql, 'write');
    await confirmPassword(req, password);
    res.json(await asSql(db.platform(P(req), (q) => call(q, 'plat.sql_write', [text, tenantId, expectedRows]))));
  });

  // ------------------------------------------------------------- backups, one restaurant at a time (db/functions/R__81)
  const { media } = opts;
  const sendFile = (res: Response, body: Buffer, fileName: string, headers: Record<string, string> = {}) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.setHeader('Access-Control-Expose-Headers', ['Content-Disposition', ...Object.keys(headers)].join(', '));
    res.send(body);
  };
  /** A fresh backup carries the photos too (version 2); a stored one is the database rows only. */
  const sendBackup = async (res: Response, doc: string, tenantId?: string) => {
    const { name, takenAt } = JSON.parse(doc) as { name: string; takenAt: string };
    const body = tenantId ? await buildBackupFile(doc, await media.listTenant(tenantId)) : await gzipAsync(Buffer.from(doc, 'utf8'));
    sendFile(res, body, backupFileName(name, takenAt));
  };
  r.get('/backups', async (req, res) => res.json(await db.platform(P(req), (q) => call(q, 'plat.backups_overview'))));
  r.put('/backups/settings', validateBody(backupSettingsSchema), async (req, res) => {
    const b = req.body as z.infer<typeof backupSettingsSchema>;
    await db.platform(P(req), (q) => call(q, 'plat.backup_settings_save', [b.enabled, b.everyHours, b.keep]));
    res.status(204).end();
  });
  r.post('/tenants/:id/backups', async (req, res) => {
    res.status(201).json({ id: await db.platform(P(req), (q) => call(q, 'plat.backup_create', [idParam(req)])) });
  });
  // Files hold guests' phone numbers and staff pay, so downloads ask for the password again.
  r.post('/tenants/:id/backup-file', limiter, validateBody(passwordConfirmSchema), async (req, res) => {
    await confirmPassword(req, req.body.password);
    const id = idParam(req);
    await sendBackup(res, await db.platform(P(req), (q) => call<string>(q, 'plat.tenant_backup_doc', [id])), id);
  });
  r.post('/backups/:id/file', limiter, validateBody(passwordConfirmSchema), async (req, res) => {
    await confirmPassword(req, req.body.password);
    await sendBackup(res, await db.platform(P(req), (q) => call<string>(q, 'plat.backup_doc', [idParam(req)])));
  });

  // ------------------------------------------------------------- photos and 3D models (db/functions/R__85)
  // Usage against the plan's limit, then: check (deletes nothing) → clean (the count the
  // admin saw + their password; nothing is deleted if the count changed meanwhile).
  r.get('/media/settings', async (req, res) => res.json(await db.platform(P(req), (q) => call(q, 'plat.media_settings_get'))));
  r.put('/media/settings', validateBody(mediaSettingsSchema), async (req, res) => {
    res.json(await db.platform(P(req), (q) => call(q, 'plat.media_settings_save', [req.body.autoMode])));
  });
  r.get('/tenants/:id/media', async (req, res) => {
    const id = idParam(req);
    const overview = await db.platform(P(req), (q) => call<Record<string, unknown>>(q, 'plat.media_overview', [id]));
    res.json({ ...overview, usage: await media.usage(id, true) });
  });
  r.post('/tenants/:id/media/check', async (req, res) => {
    const id = idParam(req);
    const plan = await opts.mediaCleanup.check(P(req), id);
    res.json({
      total: plan.total,
      unusedFiles: plan.unused.length,
      unusedBytes: plan.unusedBytes,
      recent: plan.recent,
      // Enough for the admin to look at what would go; the count is what they confirm.
      sample: plan.unused.slice(0, 50).map((f) => ({ name: f.name, url: `/media/${id}/${f.name}`, bytes: f.bytes, modifiedAt: new Date(f.modifiedAt).toISOString() })),
    });
  });
  r.post('/tenants/:id/media/clean', limiter, validateBody(mediaCleanSchema), async (req, res) => {
    const { expectedFiles, password } = req.body as z.infer<typeof mediaCleanSchema>;
    await confirmPassword(req, password);
    const id = idParam(req);
    const deleted = await opts.mediaCleanup.clean(P(req), id, expectedFiles);
    res.json({ deleted, usage: await media.usage(id, true) });
  });

  // ------------------------------------------------------------- deleting a restaurant for good (db/functions/R__84)
  // 1. start: name + password; the restaurant is closed and its backup comes back as a file.
  // 2. finish: the browser sends the file's SHA-256; only a match deletes (the file arrived whole).
  r.post('/tenants/:id/delete/start', limiter, validateBody(tenantDeleteStartSchema), async (req, res) => {
    const { confirmName, password } = req.body as z.infer<typeof tenantDeleteStartSchema>;
    await confirmPassword(req, password);
    const id = idParam(req);
    const out = await db.platform(P(req), async (q) => {
      const s = await call<{ doc: string; rows: number; name: string }>(q, 'plat.tenant_delete_start', [id, confirmName]);
      const body = await buildBackupFile(s.doc, await media.listTenant(id));
      const sha256 = createHash('sha256').update(body).digest('hex');
      await call(q, 'plat.tenant_delete_file', [id, sha256]);
      return { body, sha256, rows: s.rows, name: s.name, takenAt: (JSON.parse(s.doc) as { takenAt: string }).takenAt };
    });
    sendFile(res, out.body, backupFileName(out.name, out.takenAt, 'before-delete'), { 'X-Backup-Sha256': out.sha256, 'X-Backup-Rows': String(out.rows) });
  });
  r.post('/tenants/:id/delete/finish', limiter, validateBody(tenantDeleteFinishSchema), async (req, res) => {
    const id = idParam(req);
    const out = await db.platform(P(req), (q) => call<{ name: string; slug: string; rows: number }>(q, 'plat.tenant_delete_finish', [id, req.body.sha256]));
    // The rows are gone; the photos follow. A leftover folder would only take disk space.
    await media.removeTenant(id).catch((err: unknown) => req.log.warn({ err, tenantId: id }, 'media folder of a deleted restaurant not removed'));
    await gate.changed();
    res.json(out);
  });
  r.post('/tenants/:id/delete/cancel', async (req, res) => {
    await db.platform(P(req), (q) => call(q, 'plat.tenant_delete_cancel', [idParam(req)]));
    await gate.changed();
    res.status(204).end();
  });

  // ------------------------------------------------------------- restore a restaurant from its backup file
  // The file is the request body; the password travels in a header (headers are never logged).
  r.post('/restore', limiter, express.raw({ type: () => true, limit: MAX_BACKUP_UPLOAD }), async (req, res) => {
    await confirmPassword(req, String(req.get('X-Confirm-Password') ?? ''));
    const file = await readBackupFile(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
    let wrote = false;
    try {
      const out = await db.platform(P(req), async (q) => {
        const result = await call<{ tenantId: string; name: string; slug: string; status: string; rows: number; takenAt: string }>(
          q, 'plat.tenant_restore', [file.text]);
        // Inside the transaction: if the files cannot be written, nothing is restored.
        wrote = true;
        const files = await media.restoreTenant(result.tenantId, file.media);
        return { ...result, files };
      });
      await gate.changed();
      res.status(201).json(out);
    } catch (err) {
      if (wrote) await media.removeTenant(file.tenantId).catch(() => undefined);
      throw err;
    }
  });

  // ------------------------------------------------------------- migrations and database checks (db/functions/R__82)
  r.get('/migrations', async (req, res) => res.json(await migrations.overview(P(req))));
  r.get('/migrations/file', (req, res) => {
    res.json(migrations.file(migrationFileQuery.parse(req.query).path));
  });
  r.post('/migrations/apply', limiter, validateBody(migrationsApplySchema), async (req, res) => {
    const { password, hash, backup } = req.body as z.infer<typeof migrationsApplySchema>;
    await confirmPassword(req, password);
    await migrations.start(P(req), req.platform!.email, hash, backup);
    res.status(202).json({ started: true });
  });

  return r;
}
