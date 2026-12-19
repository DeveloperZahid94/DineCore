import { Router } from 'express';
import multer from 'multer';
import { limiter } from '../../common/rate-limit';
import QRCode from 'qrcode';
import {
  aiDescribeSchema,
  areaSchema,
  areaUpdateSchema,
  auditPageQuerySchema,
  availabilitySchema,
  branchSettingsSchema,
  categorySchema,
  categoryUpdateSchema,
  floorLayoutSchema,
  menuItemSchema,
  menuItemUpdateSchema,
  staffInviteSchema,
  staffUpdateSchema,
  type StaffShift,
  stationSchema,
  stationUpdateSchema,
  tableCreateSchema,
  tableUpdateSchema,
  tablesGamesSchema,
  tablesOnlinePaySchema,
  taxSettingsSchema,
  type TaxSettingsInput,
  securitySettingsSchema,
  branchLocationSchema,
  tenantUpdateSchema,
  userPasswordResetSchema,
} from '@dinecore/contracts';
import { requirePermission, tenantContext } from '../../common/middleware/authenticate';
import { validateBody } from '../../common/middleware/validate';
import { bodyVersion, idParam } from '../../common/http';
import { AppError } from '../../common/errors';
import { newOpaqueToken } from '../../common/security/tokens';
import { hashPassword } from '../../common/security/passwords';
import { TEMP_PASSWORD_TTL_MS, generateTempPassword } from '../../common/security/secrets';
import { call, type Database } from '../../infrastructure/database/db';
import type { Mailer } from '../../infrastructure/mail/mailer';
import type { MediaStore } from '../../infrastructure/storage/media-store';
import type { AiService } from '../../infrastructure/ai/ai.service';

export interface AdminDeps {
  db: Database;
  mailer: Mailer;
  media: MediaStore;
  ai?: AiService;
  publicOrderUrl: string;
  staffAppUrl: string;
  exposeDevLinks: boolean;
}

const INVITE_TTL_MS = 72 * 60 * 60 * 1000;
/** 256-bit URL-safe QR token (never derived from ids). */
const newQrToken = () => newOpaqueToken().token;

/** Restaurant configuration: profile, staff, branches settings, floor & QR, stations, menu, media, AI copy. */
export function adminRoutes({ db, mailer, media, ai, publicOrderUrl, staffAppUrl, exposeDevLinks }: AdminDeps) {
  const r = Router();
  const T = (req: Parameters<typeof tenantContext>[0]) => tenantContext(req);
  // Emails go out from the platform's own mail server and anyone can register a restaurant:
  // a per-restaurant cap keeps one from using it to send spam.
  const mailLimiter = limiter({
    windowMinutes: 60, limit: exposeDevLinks ? 300 : 30, key: (req) => `mail:${req.auth?.tenantId ?? 'anon'}`,
    // Counts only requests that send mail: an invite always does; a temporary password only when asked to.
    skip: (req) => (req.path === '/staff' ? req.body?.access === 'password' && req.body?.sendEmail !== true : req.body?.sendEmail === false),
    message: 'Too many emails sent. Try again later.',
  });

  // ---------------------------------------------------------------- me & tenant
  r.get('/me', async (req, res) => {
    const [me] = await db.tenant(T(req), (q) => q('SELECT * FROM app.me()'));
    if (!me) throw AppError.unauthorized();
    res.json({
      ...me,
      permissions: [...req.auth!.permissions],
      allBranches: req.auth!.allBranches,
      branchIds: req.auth!.branchIds,
    });
  });

  /** Optional parts of DineCore this restaurant's plan includes (the database enforces them). */
  r.get('/modules', async (req, res) => {
    res.json({ items: await db.tenant(T(req), (q) => call<string[]>(q, 'app.my_modules')) });
  });
  r.get('/tenant', async (req, res) => {
    const [t] = await db.tenant(T(req), (q) => q('SELECT * FROM app.tenant_get()'));
    res.json(t);
  });

  r.put('/tenant', requirePermission('tenant.manage'), validateBody(tenantUpdateSchema), async (req, res) => {
    const b = req.body;
    const [row] = await db.tenant(T(req), (q) =>
      q<{ v: number }>('SELECT app.tenant_update($1, $2, $3, $4, $5, $6) AS v',
        [b.version, b.name, b.currency, b.locale, b.logoUrl ?? null, b.tagline ?? null]),
    );
    res.json({ version: row.v });
  });

  // Sign-in rules: idle sign-out and one device at a time (owners).
  r.get('/tenant/security', requirePermission('tenant.manage'), async (req, res) => {
    const [row] = await db.tenant(T(req), (q) =>
      q<{ idle_minutes: number | null; one_device: boolean; version: number }>('SELECT * FROM app.security_settings_get()'),
    );
    res.json({ idleMinutes: row.idle_minutes, oneDevice: row.one_device, version: row.version });
  });

  r.put('/tenant/security', requirePermission('tenant.manage'), validateBody(securitySettingsSchema), async (req, res) => {
    const b = req.body;
    const v = await db.tenant(T(req), (q) => call<number>(q, 'app.security_settings_update', [b.version, b.idleMinutes, b.oneDevice]));
    res.json({ version: v });
  });

  // Ordering only at the restaurant: where the branch is and how strict to be.
  r.get('/branches/:id/location', requirePermission('branch.manage'), async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.branch_location_get', [idParam(req)])));
  });
  r.put('/branches/:id/location', requirePermission('branch.manage'), validateBody(branchLocationSchema), async (req, res) => {
    const b = req.body;
    const v = await db.tenant(T(req), (q) => call<number>(q, 'app.branch_location_save', [idParam(req), b.version, b.mode, b.lat, b.lng, b.radiusM]));
    res.json({ version: v });
  });

  r.put('/branches/:id/settings', requirePermission('branch.manage'), validateBody(branchSettingsSchema), async (req, res) => {
    const b = req.body;
    const v = await db.tenant(T(req), (q) =>
      call<number>(q, 'app.branch_settings_update', [
        idParam(req), b.version, b.taxRate ?? null, b.serviceChargeRate ?? null, b.taxInclusive ?? null,
        b.requireOrderConfirmation, b.receiptFooter ?? null,
      ]),
    );
    res.json({ version: v });
  });

  // ---------------------------------------------------------------- taxes & charges (restaurant-wide)
  r.get('/tax-settings', async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.tax_settings_get')));
  });
  r.put('/tax-settings', requirePermission('tenant.manage'), validateBody(taxSettingsSchema), async (req, res) => {
    const b = req.body as TaxSettingsInput;
    res.json(
      await db.tenant(T(req), (q) =>
        call(q, 'app.tax_settings_save', [
          b.version, b.pricesIncludeTax, b.registrationLabel ?? null, b.registrationNumber ?? null, JSON.stringify(b.rules),
        ]),
      ),
    );
  });

  // ---------------------------------------------------------------- staff
  r.get('/roles', requirePermission('staff.read'), async (req, res) => {
    res.json({ items: await db.tenant(T(req), (q) => call(q, 'app.roles_list')) });
  });

  r.get('/staff', requirePermission('staff.read'), async (req, res) => {
    res.json({ items: await db.tenant(T(req), (q) => call(q, 'app.staff_list')) });
  });

  // A temporary password, shown once (and emailed if asked). The person must choose their own at sign-in.
  type StaffNotice = { userId: string; email: string; fullName: string; tenantName: string; inviterName: string; roleName: string };
  const withTempPassword = async (req: Parameters<typeof T>[0], sendEmail: boolean, kind: 'staff' | 'reset',
                                  run: (hash: string, expiresAt: Date) => Promise<StaffNotice>) => {
    const tempPassword = generateTempPassword();
    const expiresAt = new Date(Date.now() + TEMP_PASSWORD_TTL_MS);
    const who = await run(await hashPassword(tempPassword), expiresAt);
    const loginUrl = `${staffAppUrl}/login`;
    const emailed = sendEmail
      ? await mailer.temporaryPassword(who.email, { name: who.fullName, restaurant: who.tenantName, email: who.email, tempPassword, loginUrl, expiresAt }, kind, T(req).tenantId)
      : false;
    return { id: who.userId, credentials: { email: who.email, tempPassword, expiresAt: expiresAt.toISOString(), loginUrl }, emailed };
  };

  // Pages they can open and their planned shift (V038, app.staff_set_access).
  const setAccess = (q: Parameters<typeof call>[0], userId: string, pages: string[] | null, shift: StaffShift | null) =>
    call<number>(q, 'app.staff_set_access', [userId, pages, shift?.code ?? null, shift?.starts ?? null, shift?.ends ?? null]);

  r.post('/staff', requirePermission('staff.manage'), mailLimiter, validateBody(staffInviteSchema), async (req, res) => {
    const b = req.body;
    if (b.access === 'password') {
      const out = await withTempPassword(req, b.sendEmail, 'staff', (hash, expiresAt) =>
        db.tenant(T(req), async (q) => {
          const r = await call<StaffNotice>(q, 'app.staff_create', [b.email, b.fullName, b.role, b.branchIds, hash, expiresAt]);
          if (b.maxTables != null) await call(q, 'app.staff_set_capacity', [r.userId, b.maxTables]);
          await setAccess(q, r.userId, b.pages, b.shift ?? null);
          return r;
        }),
      );
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json(out);
      return;
    }
    const invite = newOpaqueToken();
    const result = await db.tenant(T(req), async (q) => {
      const r = await call<{ userId: string; tenantName: string; inviterName: string; roleName: string }>(q, 'app.staff_invite', [
        b.email, b.fullName, b.role, b.branchIds, invite.hash, new Date(Date.now() + INVITE_TTL_MS),
      ]);
      if (b.maxTables != null) await call(q, 'app.staff_set_capacity', [r.userId, b.maxTables]);
      await setAccess(q, r.userId, b.pages, b.shift ?? null);
      return r;
    });
    const url = `${staffAppUrl}/invite?token=${invite.token}`;
    void mailer.invite(b.email, {
      name: b.fullName, inviter: result.inviterName, restaurant: result.tenantName, role: result.roleName, url,
    }, T(req).tenantId);
    res.status(201).json({ id: result.userId, ...(exposeDevLinks ? { inviteUrl: url } : {}) });
  });

  r.post('/staff/:id/reinvite', requirePermission('staff.manage'), mailLimiter, async (req, res) => {
    const invite = newOpaqueToken();
    const result = await db.tenant(T(req), (q) =>
      call<{ email: string; fullName: string; tenantName: string; inviterName: string; roleName: string }>(q, 'app.staff_reinvite', [
        idParam(req), invite.hash, new Date(Date.now() + INVITE_TTL_MS),
      ]),
    );
    const url = `${staffAppUrl}/invite?token=${invite.token}`;
    void mailer.invite(result.email, {
      name: result.fullName, inviter: result.inviterName, restaurant: result.tenantName, role: result.roleName, url,
    }, T(req).tenantId);
    res.json({ ok: true, ...(exposeDevLinks ? { inviteUrl: url } : {}) });
  });

  // Forgotten password, or an invitation never accepted (this activates them).
  r.post('/staff/:id/reset-password', requirePermission('staff.manage'), mailLimiter, validateBody(userPasswordResetSchema), async (req, res) => {
    const out = await withTempPassword(req, req.body.sendEmail, 'reset', (hash, expiresAt) =>
      db.tenant(T(req), (q) => call<StaffNotice>(q, 'app.staff_reset_password', [idParam(req), hash, expiresAt])),
    );
    res.setHeader('Cache-Control', 'no-store');
    res.json(out);
  });

  r.put('/staff/:id', requirePermission('staff.manage'), validateBody(staffUpdateSchema), async (req, res) => {
    const b = req.body;
    const v = await db.tenant(T(req), async (q) => {
      const version = await call<number>(q, 'app.staff_update', [idParam(req), b.version, b.fullName, b.phone ?? null, b.role, b.branchIds, b.status]);
      // The table limit, and the pages and shift, are their own steps (same transaction); each returns the latest version.
      const latest = b.maxTables !== undefined ? await call<number>(q, 'app.staff_set_capacity', [idParam(req), b.maxTables]) : version;
      return b.pages !== undefined ? setAccess(q, idParam(req), b.pages, b.shift ?? null) : latest;
    });
    res.json({ version: v });
  });

  r.post('/staff/:id/archive', requirePermission('staff.manage'), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.staff_archive', [idParam(req), bodyVersion(req)]));
    res.status(204).end();
  });

  r.get('/audit/page', requirePermission('audit.read'), async (req, res) => {
    const p = auditPageQuerySchema.parse(req.query);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.audit_page', [p.q || null, p.actions ? p.actions.split(',').filter(Boolean) : null, p.from ?? null, p.to ?? null, p.limit, p.offset])));
  });
  r.get('/audit', requirePermission('audit.read'), async (req, res) => {
    const before = typeof req.query['before'] === 'string' ? new Date(req.query['before']) : null;
    const items = await db.tenant(T(req), (q) =>
      call(q, 'app.audit_list', [100, before && !isNaN(before.getTime()) ? before : null]),
    );
    res.json({ items });
  });

  // ---------------------------------------------------------------- floor, tables & QR
  r.get('/branches/:id/floor', requirePermission('table.read'), async (req, res) => {
    const floor = await db.tenant(T(req), (q) => call<{ tables: { qrToken: string | null }[] }>(q, 'app.floor', [idParam(req)]));
    for (const t of floor.tables) (t as Record<string, unknown>)['qrUrl'] = t.qrToken ? `${publicOrderUrl}/t/${t.qrToken}` : null;
    res.json(floor);
  });

  r.post('/branches/:id/areas', requirePermission('table.manage'), validateBody(areaSchema), async (req, res) => {
    const id = await db.tenant(T(req), (q) => call<string>(q, 'app.area_create', [idParam(req), req.body.name, req.body.sortOrder]));
    res.status(201).json({ id });
  });
  r.put('/areas/:id', requirePermission('table.manage'), validateBody(areaUpdateSchema), async (req, res) => {
    const v = await db.tenant(T(req), (q) => call<number>(q, 'app.area_update', [idParam(req), req.body.version, req.body.name, req.body.sortOrder]));
    res.json({ version: v });
  });
  r.post('/areas/:id/archive', requirePermission('table.manage'), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.area_archive', [idParam(req), bodyVersion(req)]));
    res.status(204).end();
  });

  r.post('/branches/:id/tables', requirePermission('table.manage'), validateBody(tableCreateSchema), async (req, res) => {
    const b = req.body;
    const id = await db.tenant(T(req), (q) => call<string>(q, 'app.table_create', [idParam(req), b.areaId, b.label, b.seats, newQrToken(), b.splitBill, b.games, b.onlinePay]));
    res.status(201).json({ id });
  });
  r.put('/tables/:id', requirePermission('table.manage'), validateBody(tableUpdateSchema), async (req, res) => {
    const b = req.body;
    const v = await db.tenant(T(req), (q) => call<number>(q, 'app.table_update', [idParam(req), b.version, b.areaId, b.label, b.seats, b.isActive, b.splitBill ?? null, b.games ?? null, b.onlinePay ?? null]));
    res.json({ version: v });
  });
  // Guest games on/off for every table in the branch.
  r.post('/branches/:id/tables/games', requirePermission('table.manage'), validateBody(tablesGamesSchema), async (req, res) => {
    const changed = await db.tenant(T(req), (q) => call<number>(q, 'app.tables_set_games', [idParam(req), req.body.allowed]));
    res.json({ changed });
  });
  // Scan to pay on/off for every table in the branch.
  r.post('/branches/:id/tables/online-pay', requirePermission('table.manage'), validateBody(tablesOnlinePaySchema), async (req, res) => {
    const changed = await db.tenant(T(req), (q) => call<number>(q, 'app.tables_set_online_pay', [idParam(req), req.body.allowed]));
    res.json({ changed });
  });
  r.put('/branches/:id/floor-layout', requirePermission('table.manage'), validateBody(floorLayoutSchema), async (req, res) => {
    const saved = await db.tenant(T(req), (q) => call<number>(q, 'app.floor_layout_save', [idParam(req), JSON.stringify(req.body.items)]));
    res.json({ saved });
  });
  r.post('/tables/:id/archive', requirePermission('table.manage'), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.table_archive', [idParam(req), bodyVersion(req)]));
    res.status(204).end();
  });
  r.post('/tables/:id/qr/regenerate', requirePermission('table.manage'), async (req, res) => {
    const token = await db.tenant(T(req), (q) => call<string>(q, 'app.table_qr_issue', [idParam(req), newQrToken()]));
    res.json({ qrUrl: `${publicOrderUrl}/t/${token}` });
  });
  r.post('/tables/:id/qr/revoke', requirePermission('table.manage'), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.table_qr_revoke', [idParam(req)]));
    res.status(204).end();
  });

  // Printable QR sheet: PNG data URLs (no third-party QR service ever sees the tokens).
  r.get('/branches/:id/qr-sheet', requirePermission('table.manage'), async (req, res) => {
    const floor = await db.tenant(T(req), (q) =>
      call<{ areas: { id: string; name: string }[]; tables: { id: string; label: string; areaId: string; qrToken: string | null }[] }>(
        q, 'app.floor', [idParam(req)],
      ),
    );
    const areaName = new Map(floor.areas.map((a) => [a.id, a.name]));
    const items = await Promise.all(
      floor.tables
        .filter((t) => t.qrToken)
        .map(async (t) => {
          const url = `${publicOrderUrl}/t/${t.qrToken}`;
          return {
            tableId: t.id, label: t.label, area: areaName.get(t.areaId) ?? '', url,
            image: await QRCode.toDataURL(url, { errorCorrectionLevel: 'M', margin: 1, width: 480, color: { dark: '#111111', light: '#ffffff' } }),
          };
        }),
    );
    res.json({ items });
  });

  // ---------------------------------------------------------------- kitchen stations
  r.get('/stations', async (req, res) => {
    res.json({ items: await db.tenant(T(req), (q) => call(q, 'app.station_list')) });
  });
  r.post('/stations', requirePermission('kitchen.manage'), validateBody(stationSchema), async (req, res) => {
    const b = req.body;
    res.status(201).json({ id: await db.tenant(T(req), (q) => call<string>(q, 'app.station_create', [b.name, b.color, b.sortOrder])) });
  });
  r.put('/stations/:id', requirePermission('kitchen.manage'), validateBody(stationUpdateSchema), async (req, res) => {
    const b = req.body;
    res.json({ version: await db.tenant(T(req), (q) => call<number>(q, 'app.station_update', [idParam(req), b.version, b.name, b.color, b.sortOrder])) });
  });
  r.post('/stations/:id/archive', requirePermission('kitchen.manage'), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.station_archive', [idParam(req), bodyVersion(req)]));
    res.status(204).end();
  });

  // ---------------------------------------------------------------- menu
  r.get('/menu', requirePermission('menu.read'), async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.menu_admin_get')));
  });
  r.post('/menu/categories', requirePermission('menu.manage'), validateBody(categorySchema), async (req, res) => {
    const b = req.body;
    res.status(201).json({ id: await db.tenant(T(req), (q) => call<string>(q, 'app.category_create', [b.name, b.icon ?? null, b.sortOrder])) });
  });
  r.put('/menu/categories/:id', requirePermission('menu.manage'), validateBody(categoryUpdateSchema), async (req, res) => {
    const b = req.body;
    res.json({
      version: await db.tenant(T(req), (q) =>
        call<number>(q, 'app.category_update', [idParam(req), b.version, b.name, b.icon ?? null, b.sortOrder, b.isActive]),
      ),
    });
  });
  r.post('/menu/categories/:id/archive', requirePermission('menu.manage'), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.category_archive', [idParam(req), bodyVersion(req)]));
    res.status(204).end();
  });
  r.post('/menu/items', requirePermission('menu.manage'), validateBody(menuItemSchema), async (req, res) => {
    res.status(201).json(await db.tenant(T(req), (q) => call(q, 'app.menu_item_save', [null, null, JSON.stringify(req.body)])));
  });
  r.put('/menu/items/:id', requirePermission('menu.manage'), validateBody(menuItemUpdateSchema), async (req, res) => {
    const { version, ...data } = req.body;
    res.json(await db.tenant(T(req), (q) => call(q, 'app.menu_item_save', [idParam(req), version, JSON.stringify(data)])));
  });
  r.post('/menu/items/:id/archive', requirePermission('menu.manage'), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.menu_item_archive', [idParam(req), bodyVersion(req)]));
    res.status(204).end();
  });
  r.post('/menu/items/:id/availability', validateBody(availabilitySchema), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.menu_item_set_availability', [idParam(req), req.body.branchId ?? null, req.body.available]));
    res.status(204).end();
  });

  // ---------------------------------------------------------------- media upload
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1, fields: 0 } });
  r.post('/media', requirePermission('menu.manage'), upload.single('file'), async (req, res) => {
    if (!req.file) throw new AppError(400, 'file_required', 'Choose a file to upload');
    // The plan's storage limit (V040): the upload is refused once the restaurant's files would pass it.
    const limitMb = await db.tenant(T(req), (q) => call<number>(q, 'app.media_limit_mb'));
    // ?purpose=qr: a payment QR, kept sharp (no lossy compression) so phones can scan it.
    res.status(201).json(await media.save(req.auth!.tenantId, req.file.buffer, {
      lossless: req.query['purpose'] === 'qr',
      limitBytes: limitMb * 1024 * 1024,
    }));
  });

  // ---------------------------------------------------------------- AI menu copy
  const aiLimiter = limiter({
    windowMinutes: 60, limit: 60, key: (req) => req.auth?.userId ?? 'anon', message: 'AI limit reached. Try again later.',
  });
  r.post('/menu/ai/describe', requirePermission('ai.use'), aiLimiter, validateBody(aiDescribeSchema), async (req, res) => {
    if (!ai) throw new AppError(503, 'ai_disabled', 'AI features are not configured for this server');
    res.json(await ai.describe(req.body));
  });

  return r;
}
