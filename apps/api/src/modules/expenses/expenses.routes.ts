import { Router } from 'express';
import { z } from 'zod';
import {
  expenseCreateSchema,
  expensePaySchema,
  expensesQuerySchema,
  expenseUpdateSchema,
  reasonSchema,
  reportRangeSchema,
  supplierAdvanceSchema,
  supplierSaveSchema,
} from '@dinecore/contracts';
import { requirePermission, tenantContext } from '../../common/middleware/authenticate';
import { validateBody } from '../../common/middleware/validate';
import { idParam, idempotencyKey } from '../../common/http';
import { call, type Database } from '../../infrastructure/database/db';

const branchQuery = z.object({ branchId: z.uuid() });

/**
 * Expense tracker: expenses (paid, partly paid or on credit), suppliers and
 * their advances, and the expense report. Permission (expense.read /
 * expense.manage) and branch checks happen inside every database function.
 */
export function expensesRoutes(db: Database) {
  const r = Router();
  const T = tenantContext;
  const read = requirePermission('expense.read');
  const manage = requirePermission('expense.manage');

  // ---------------------------------------------------------------- expenses
  r.get('/expenses', read, async (req, res) => {
    const p = expensesQuerySchema.parse(req.query);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.expenses_list', [
      p.branchId ?? null, p.from, p.to, p.status ?? null, p.q || null, p.categoryId ?? null, p.supplierId ?? null, p.limit, p.offset,
    ])));
  });
  r.get('/expenses/:id', read, async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.expense_get', [idParam(req)])));
  });
  r.post('/branches/:id/expenses', manage, validateBody(expenseCreateSchema), async (req, res) => {
    const key = idempotencyKey(req);
    const doc = await db.tenant(T(req), (q) =>
      call<{ duplicate: boolean }>(q, 'app.expense_create', [idParam(req), JSON.stringify(req.body), key]),
    );
    res.status(doc.duplicate ? 200 : 201).json(doc);
  });
  r.put('/expenses/:id', manage, validateBody(expenseUpdateSchema), async (req, res) => {
    const { version, ...doc } = req.body;
    res.json(await db.tenant(T(req), (q) => call(q, 'app.expense_update', [idParam(req), version, JSON.stringify(doc)])));
  });
  r.post('/expenses/:id/payments', manage, validateBody(expensePaySchema), async (req, res) => {
    const key = idempotencyKey(req);
    const b = req.body;
    const doc = await db.tenant(T(req), (q) =>
      call<{ duplicate: boolean }>(q, 'app.expense_pay', [idParam(req), b.amount, b.method ?? null, b.paidOn ?? null, b.note ?? null, key, b.accountId ?? null]),
    );
    res.status(doc.duplicate ? 200 : 201).json(doc);
  });
  r.post('/expenses/:id/void', manage, validateBody(reasonSchema), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.expense_void', [idParam(req), req.body.reason]));
    res.status(204).end();
  });
  r.post('/expense-payments/:id/void', manage, validateBody(reasonSchema), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.expense_payment_void', [idParam(req), req.body.reason]));
    res.status(204).end();
  });
  r.get('/expense-categories', read, async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.expense_categories')));
  });

  // ---------------------------------------------------------------- suppliers
  r.get('/branches/:id/suppliers', read, async (req, res) => {
    const archived = req.query['archived'] === 'true';
    res.json(await db.tenant(T(req), (q) => call(q, 'app.suppliers_list', [idParam(req), archived])));
  });
  r.get('/suppliers/:id/ledger', read, async (req, res) => {
    const { branchId } = branchQuery.parse(req.query);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.supplier_ledger', [idParam(req), branchId])));
  });
  r.post('/suppliers', manage, validateBody(supplierSaveSchema), async (req, res) => {
    const b = req.body;
    res.status(201).json(await db.tenant(T(req), (q) =>
      call(q, 'app.supplier_save', [null, null, b.name, b.phone ?? null, b.note ?? null])));
  });
  r.put('/suppliers/:id', manage, validateBody(supplierSaveSchema), async (req, res) => {
    const b = req.body;
    res.json(await db.tenant(T(req), (q) =>
      call(q, 'app.supplier_save', [idParam(req), b.version ?? 0, b.name, b.phone ?? null, b.note ?? null])));
  });
  r.post('/suppliers/:id/archive', manage, async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.supplier_archive', [idParam(req)]));
    res.status(204).end();
  });
  r.post('/branches/:id/supplier-advances', manage, validateBody(supplierAdvanceSchema), async (req, res) => {
    const key = idempotencyKey(req);
    const b = req.body;
    res.status(201).json(await db.tenant(T(req), (q) => call(q, 'app.supplier_advance', [
      idParam(req), b.supplierId, b.amount, b.method ?? null, b.paidOn ?? null, b.note ?? null, key, b.accountId ?? null,
    ])));
  });

  // ---------------------------------------------------------------- report
  r.get('/expense-report', read, async (req, res) => {
    const p = reportRangeSchema.parse(req.query);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.report_expenses', [p.branchId ?? null, p.from, p.to])));
  });

  return r;
}
