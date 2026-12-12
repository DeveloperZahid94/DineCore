import { Router } from 'express';
import { z } from 'zod';
import {
  branchSchema,
  branchUpdateSchema,
  branchWriteSchema,
  type Branch,
} from '@dinecore/contracts';
import {
  requirePermission,
  tenantContext,
} from '../../common/middleware/authenticate';
import { validateBody } from '../../common/middleware/validate';
import type { Database } from '../../infrastructure/database/db';

interface BranchRow {
  id: string;
  name: string;
  phone: string | null;
  address_line: string | null;
  city: string | null;
  country: string | null;
  timezone: string;
  tax_inclusive: boolean;
  is_active: boolean;
  archived_at: Date | null;
  created_at: Date;
  version: number;
  tax_rate: string;
  service_charge_rate: string;
  require_order_confirmation: boolean;
  receipt_footer: string | null;
}

const toBranch = (r: BranchRow): Branch =>
  branchSchema.parse({
    id: r.id,
    name: r.name,
    phone: r.phone,
    addressLine: r.address_line,
    city: r.city,
    country: r.country,
    timezone: r.timezone,
    taxInclusive: r.tax_inclusive,
    isActive: r.is_active,
    archivedAt: r.archived_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    version: r.version,
    taxRate: r.tax_rate,
    serviceChargeRate: r.service_charge_rate,
    requireOrderConfirmation: r.require_order_confirmation,
    receiptFooter: r.receipt_footer,
  });

const idParam = z.object({ id: z.uuid() });
const versionBody = z.object({ version: z.number().int().positive() });

/** Thin HTTP layer: all rules (permissions, branch scope, limits, audit) live in the DB functions. */
export function branchRoutes(db: Database) {
  const router = Router();

  router.get('/', requirePermission('branch.read'), async (req, res) => {
    const includeArchived = req.query['includeArchived'] === 'true';
    const rows = await db.tenant(tenantContext(req), (q) =>
      q<BranchRow>('SELECT * FROM app.branch_list($1)', [includeArchived]),
    );
    res.json({ items: rows.map(toBranch) });
  });

  router.get('/:id', requirePermission('branch.read'), async (req, res) => {
    const { id } = idParam.parse(req.params);
    const [row] = await db.tenant(tenantContext(req), (q) =>
      q<BranchRow>('SELECT * FROM app.branch_get($1)', [id]),
    );
    res.json(toBranch(row));
  });

  router.post(
    '/',
    requirePermission('branch.manage'),
    validateBody(branchWriteSchema),
    async (req, res) => {
      const b = req.body as z.infer<typeof branchWriteSchema>;
      const [{ id }] = await db.tenant(tenantContext(req), (q) =>
        q<{ id: string }>(
          'SELECT app.branch_create($1, $2, $3, $4, $5, $6, $7, $8) AS id',
          [
            b.name,
            b.timezone,
            b.phone ?? null,
            b.addressLine ?? null,
            b.city ?? null,
            b.country ?? null,
            b.taxInclusive,
            b.openingHours ?? null,
          ],
        ),
      );
      res.status(201).location(`${req.baseUrl}/${id}`).json({ id });
    },
  );

  router.put(
    '/:id',
    requirePermission('branch.manage'),
    validateBody(branchUpdateSchema),
    async (req, res) => {
      const { id } = idParam.parse(req.params);
      const b = req.body as z.infer<typeof branchUpdateSchema>;
      const [{ version }] = await db.tenant(tenantContext(req), (q) =>
        q<{ version: number }>(
          'SELECT app.branch_update($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) AS version',
          [
            id,
            b.version,
            b.name,
            b.timezone,
            b.phone ?? null,
            b.addressLine ?? null,
            b.city ?? null,
            b.country ?? null,
            b.taxInclusive,
            b.openingHours ?? null,
            b.isActive,
          ],
        ),
      );
      res.json({ id, version });
    },
  );

  router.post(
    '/:id/archive',
    requirePermission('branch.manage'),
    validateBody(versionBody),
    async (req, res) => {
      const { id } = idParam.parse(req.params);
      await db.tenant(tenantContext(req), (q) =>
        q('SELECT app.branch_archive($1, $2)', [id, req.body.version]),
      );
      res.status(204).end();
    },
  );

  return router;
}
