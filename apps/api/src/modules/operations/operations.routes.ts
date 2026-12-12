import { Router } from 'express';
import { z } from 'zod';
import {
  itemReadySchema,
  paymentSchema,
  placeOrderSchema,
  reasonSchema,
  reportRangeSchema,
  requestStatusSchema,
  ticketStatusSchema,
} from '@dinecore/contracts';
import { requirePermission, tenantContext } from '../../common/middleware/authenticate';
import { validateBody } from '../../common/middleware/validate';
import { idParam, idempotencyKey } from '../../common/http';
import { call, type Database } from '../../infrastructure/database/db';

const scopeSchema = z.enum(['active', 'today', 'all']).default('active');
const optionalUuid = z.uuid().optional();

/**
 * Restaurant operations: orders, kitchen display, service requests, table
 * sessions, billing & cash payments, dashboard and reports. Fine-grained
 * permission and branch checks happen inside every database function.
 */
export function operationsRoutes(db: Database) {
  const r = Router();
  const T = tenantContext;

  // ---------------------------------------------------------------- orders
  r.get('/branches/:id/orders', requirePermission('order.read'), async (req, res) => {
    const scope = scopeSchema.parse(req.query['scope'] ?? undefined);
    res.json({ items: await db.tenant(T(req), (q) => call(q, 'app.orders_list', [idParam(req), scope, 200])) });
  });
  r.get('/orders/:id', requirePermission('order.read'), async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.order_get', [idParam(req)])));
  });
  r.post('/orders/:id/confirm', requirePermission('order.manage'), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.order_confirm', [idParam(req)]));
    res.status(204).end();
  });
  r.post('/orders/:id/cancel', requirePermission('order.cancel'), validateBody(reasonSchema), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.order_cancel', [idParam(req), req.body.reason]));
    res.status(204).end();
  });
  r.post('/orders/:id/serve', requirePermission('service.operate'), async (req, res) => {
    res.json({ status: await db.tenant(T(req), (q) => call<string>(q, 'app.order_serve', [idParam(req)])) });
  });
  r.post('/tables/:id/orders', requirePermission('order.manage'), validateBody(placeOrderSchema), async (req, res) => {
    const key = idempotencyKey(req);
    const result = await db.tenant(T(req), (q) =>
      call<{ duplicate: boolean }>(q, 'app.staff_place_order', [idParam(req), key, JSON.stringify(req.body.items), req.body.note ?? null]),
    );
    res.status(result.duplicate ? 200 : 201).json(result);
  });
  r.post('/tables/:id/session', async (req, res) => {
    res.status(201).json({ sessionId: await db.tenant(T(req), (q) => call<string>(q, 'app.session_open', [idParam(req)])) });
  });
  r.post('/sessions/:id/confirm', requirePermission('order.manage'), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.session_confirm', [idParam(req)]));
    res.status(204).end();
  });

  // ---------------------------------------------------------------- kitchen
  r.get('/branches/:id/kitchen', async (req, res) => {
    const station = optionalUuid.parse(req.query['stationId'] || undefined) ?? null;
    res.json({ items: await db.tenant(T(req), (q) => call(q, 'app.kitchen_board', [idParam(req), station])), serverTime: new Date() });
  });
  r.post('/tickets/:id/status', validateBody(ticketStatusSchema), async (req, res) => {
    res.json({ status: await db.tenant(T(req), (q) => call<string>(q, 'app.ticket_set_status', [idParam(req), req.body.status])) });
  });
  r.post('/order-items/:id/ready', requirePermission('kitchen.operate'), validateBody(itemReadySchema), async (req, res) => {
    res.json({ ticketStatus: await db.tenant(T(req), (q) => call<string>(q, 'app.ticket_item_set_ready', [idParam(req), req.body.ready])) });
  });

  // ---------------------------------------------------------------- service requests
  r.get('/branches/:id/requests', async (req, res) => {
    res.json({ items: await db.tenant(T(req), (q) => call(q, 'app.service_requests_list', [idParam(req)])) });
  });
  r.post('/requests/:id/status', validateBody(requestStatusSchema), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.service_request_update', [idParam(req), req.body.status]));
    res.status(204).end();
  });

  // ---------------------------------------------------------------- billing
  r.get('/branches/:id/cashier', async (req, res) => {
    res.json({ items: await db.tenant(T(req), (q) => call(q, 'app.cashier_queue', [idParam(req)])) });
  });
  r.post('/sessions/:id/bill', requirePermission('bill.manage'), async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.bill_generate', [idParam(req)])));
  });
  r.get('/bills/:id', async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.bill_get', [idParam(req)])));
  });
  r.post('/bills/:id/void', requirePermission('bill.manage'), validateBody(reasonSchema), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.bill_void', [idParam(req), req.body.reason]));
    res.status(204).end();
  });
  r.post('/bills/:id/payments', requirePermission('payment.record'), validateBody(paymentSchema), async (req, res) => {
    const key = idempotencyKey(req);
    const result = await db.tenant(T(req), (q) =>
      call<{ duplicate: boolean }>(q, 'app.payment_record', [idParam(req), req.body.amount, req.body.tendered, key]),
    );
    res.status(result.duplicate ? 200 : 201).json(result);
  });
  r.post('/payments/:id/reverse', requirePermission('payment.reverse'), validateBody(reasonSchema), async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.payment_reverse', [idParam(req), req.body.reason])));
  });
  r.post('/sessions/:id/close', async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.session_close', [idParam(req)]));
    res.status(204).end();
  });

  // ---------------------------------------------------------------- dashboard & reports
  r.get('/branches/:id/dashboard', requirePermission('report.read'), async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.dashboard', [idParam(req)])));
  });
  const report = (fn: string, extra: unknown[] = []) =>
    async (req: Parameters<typeof T>[0], res: import('express').Response) => {
      const p = reportRangeSchema.parse(req.query);
      res.json(await db.tenant(T(req), (q) => call(q, fn, [p.branchId ?? null, p.from, p.to, ...extra])));
    };
  r.get('/reports/sales', requirePermission('report.read'), report('app.report_sales'));
  r.get('/reports/orders', requirePermission('report.read'), report('app.report_orders'));
  r.get('/reports/best-sellers', requirePermission('report.read'), report('app.report_best_sellers', [20]));
  r.get('/reports/payments', requirePermission('report.read'), report('app.report_payments'));

  return r;
}
