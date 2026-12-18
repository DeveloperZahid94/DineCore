import { Router } from 'express';
import { accountTransferSchema, accountsReportQuery, moneyAccountSaveSchema, reasonSchema } from '@dinecore/contracts';
import { requirePermission, tenantContext } from '../../common/middleware/authenticate';
import { validateBody } from '../../common/middleware/validate';
import { idParam, idempotencyKey } from '../../common/http';
import { call, type Database } from '../../infrastructure/database/db';

/**
 * Money accounts (db/functions/R__65): where money is, and moving it between accounts.
 * Who may do what is decided by the database functions (several roles pick accounts;
 * only owners set them up).
 */
export function accountsRoutes(db: Database) {
  const r = Router();
  const T = tenantContext;

  // For the pickers: the accounts a branch can use (cashiers, expenses, payroll).
  r.get('/branches/:id/money-accounts', async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.money_accounts', [idParam(req), req.query['archived'] === 'true'])));
  });
  // Settings and reports: every account with its balance (owners and report readers; the database checks).
  r.get('/money-accounts', async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.money_accounts', [null, req.query['archived'] === 'true'])));
  });
  r.post('/money-accounts', requirePermission('tenant.manage'), validateBody(moneyAccountSaveSchema), async (req, res) => {
    res.status(201).json(await db.tenant(T(req), (q) => call(q, 'app.money_account_save', [null, null, JSON.stringify(req.body)])));
  });
  r.put('/money-accounts/:id', requirePermission('tenant.manage'), validateBody(moneyAccountSaveSchema), async (req, res) => {
    const { version, ...doc } = req.body;
    res.json(await db.tenant(T(req), (q) => call(q, 'app.money_account_save', [idParam(req), version ?? null, JSON.stringify(doc)])));
  });
  r.post('/money-accounts/:id/archive', requirePermission('tenant.manage'), async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.money_account_archive', [idParam(req)])));
  });

  r.get('/account-transfers', async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query['limit']) || 15, 1), 200);
    const offset = Math.max(Number(req.query['offset']) || 0, 0);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.account_transfers', [limit, offset])));
  });
  r.post('/account-transfers', validateBody(accountTransferSchema), async (req, res) => {
    const key = idempotencyKey(req);
    const b = req.body;
    const out = await db.tenant(T(req), (q) => call<{ duplicate: boolean }>(q, 'app.account_transfer',
      [b.fromAccountId, b.toAccountId, b.amount, b.date ?? null, b.note ?? null, key]));
    res.status(out.duplicate ? 200 : 201).json(out);
  });
  r.post('/account-transfers/:id/void', validateBody(reasonSchema), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.account_transfer_void', [idParam(req), req.body.reason]));
    res.status(204).end();
  });

  r.get('/reports/accounts', requirePermission('report.read'), async (req, res) => {
    const p = accountsReportQuery.parse(req.query);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.report_accounts',
      [p.branchId ?? null, p.from, p.to, p.accountId ?? null, p.limit, p.offset])));
  });

  return r;
}
