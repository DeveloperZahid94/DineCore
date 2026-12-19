import { Router } from 'express';
import { payClaimRejectSchema, payOptionSchema, PAY_CLAIM_STATUSES } from '@dinecore/contracts';
import { requirePermission, tenantContext } from '../../common/middleware/authenticate';
import { validateBody } from '../../common/middleware/validate';
import { bodyVersion, idParam } from '../../common/http';
import { call, type Database } from '../../infrastructure/database/db';

/**
 * Online payment from the table (db/functions/R__66): the ways guests may pay (owners
 * set them up) and the "I've paid" claims cashiers confirm or reject. Nothing is marked
 * paid until a person confirms the money arrived.
 */
export function onlinePayRoutes(db: Database) {
  const r = Router();
  const T = tenantContext;

  r.get('/pay-options', requirePermission('tenant.manage'), async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.pay_option_list', [req.query['archived'] === 'true'])));
  });
  r.post('/pay-options', requirePermission('tenant.manage'), validateBody(payOptionSchema), async (req, res) => {
    const doc = { ...req.body, version: undefined };
    res.status(201).json(await db.tenant(T(req), (q) => call(q, 'app.pay_option_save', [null, null, JSON.stringify(doc)])));
  });
  r.put('/pay-options/:id', requirePermission('tenant.manage'), validateBody(payOptionSchema), async (req, res) => {
    const { version, ...doc } = req.body;
    res.json(await db.tenant(T(req), (q) => call(q, 'app.pay_option_save', [idParam(req), version ?? null, JSON.stringify(doc)])));
  });
  r.post('/pay-options/:id/archive', requirePermission('tenant.manage'), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.pay_option_archive', [idParam(req), bodyVersion(req)]));
    res.status(204).end();
  });

  // Cashier: what guests say they paid (pending first; ?status=all for the last two days).
  r.get('/branches/:id/payment-claims', requirePermission('payment.record'), async (req, res) => {
    const s = String(req.query['status'] ?? 'pending');
    const status = (PAY_CLAIM_STATUSES as readonly string[]).includes(s) ? s : null;
    res.setHeader('Cache-Control', 'no-store');
    res.json(await db.tenant(T(req), (q) => call(q, 'app.payment_claims_list', [idParam(req), status])));
  });
  r.post('/payment-claims/:id/confirm', requirePermission('payment.record'), async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.payment_claim_confirm', [idParam(req)])));
  });
  r.post('/payment-claims/:id/reject', requirePermission('payment.record'), validateBody(payClaimRejectSchema), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.payment_claim_reject', [idParam(req), req.body.reason]));
    res.status(204).end();
  });
  return r;
}
