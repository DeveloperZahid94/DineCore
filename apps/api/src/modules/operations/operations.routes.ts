import { Router } from 'express';
import { z } from 'zod';
import {
  billRegisterQuery,
  expenseBookQuery,
  payrollBookQuery,
  dayQuerySchema,
  kitchenVoiceSchema,
  guestVoiceSchema,
  orderMoveSchema,
  reservationSchema,
  reservationSeatSchema,
  reservationStatusSchema,
  reservationUpdateSchema,
  tableMergeSchema,
  tableTransferSchema,
  tableUnmergeSchema,
  itemReadySchema,
  itemStatusSchema,
  serveItemsSchema,
  paymentSchema,
  billSplitSchema,
  billsQuerySchema,
  ordersPageQuerySchema,
  partPaymentSchema,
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

/** What staff confirm when ticking the WhatsApp box on a booking (stored with the consent record). */
const STAFF_CONSENT_WORDING = 'Staff confirmed the guest agreed to receive booking confirmations and changes on WhatsApp at this number.';
const withConsentWording = <T extends { whatsappConsent?: boolean }>(doc: T) =>
  doc.whatsappConsent ? { ...doc, whatsappWording: STAFF_CONSENT_WORDING } : doc;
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
  // Order history, one page at a time (search covers every order, not just the page).
  r.get('/branches/:id/orders/page', requirePermission('order.read'), async (req, res) => {
    const p = ordersPageQuerySchema.parse(req.query);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.orders_page', [idParam(req), p.scope, p.q || null, p.limit, p.offset, p.status ?? null])));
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
      call<{ duplicate: boolean }>(q, 'app.staff_place_order', [
        idParam(req), key, JSON.stringify(req.body.items), req.body.note ?? null, req.body.serveTogether,
      ]),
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

  // ---------------------------------------------------------------- table management
  // Transfers, merges and order moves are recorded in an append-only history.
  r.post('/sessions/:id/transfer', requirePermission('table.move'), validateBody(tableTransferSchema), async (req, res) => {
    const sessionId = await db.tenant(T(req), (q) => call<string>(q, 'app.table_transfer', [idParam(req), req.body.toTableId, req.body.reason ?? null]));
    res.json({ sessionId });
  });
  r.post('/sessions/:id/merge', requirePermission('table.move'), validateBody(tableMergeSchema), async (req, res) => {
    const sessionId = await db.tenant(T(req), (q) => call<string>(q, 'app.table_merge', [idParam(req), req.body.tableId, req.body.reason ?? null]));
    res.json({ sessionId });
  });
  r.post('/tables/:id/unmerge', requirePermission('table.move'), validateBody(tableUnmergeSchema), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.table_unmerge', [idParam(req), req.body.reason ?? null]));
    res.status(204).end();
  });
  r.post('/orders/:id/move', requirePermission('table.move'), validateBody(orderMoveSchema), async (req, res) => {
    const sessionId = await db.tenant(T(req), (q) => call<string>(q, 'app.order_move', [idParam(req), req.body.toTableId, req.body.reason ?? null]));
    res.json({ sessionId });
  });
  r.get('/branches/:id/table-moves', requirePermission('table.read'), async (req, res) => {
    const { day } = dayQuerySchema.parse(req.query);
    res.json({ items: await db.tenant(T(req), (q) => call(q, 'app.table_moves_list', [idParam(req), day ?? null])) });
  });

  // ---------------------------------------------------------------- reservations
  r.get('/branches/:id/reservations', requirePermission('reservation.manage'), async (req, res) => {
    const { day } = dayQuerySchema.parse(req.query);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.reservations_list', [idParam(req), day ?? null])));
  });
  r.post('/branches/:id/reservations', requirePermission('reservation.manage'), validateBody(reservationSchema), async (req, res) => {
    res.status(201).json(await db.tenant(T(req), (q) => call(q, 'app.reservation_save', [null, null, idParam(req), JSON.stringify(withConsentWording(req.body))])));
  });
  r.put('/reservations/:id', requirePermission('reservation.manage'), validateBody(reservationUpdateSchema), async (req, res) => {
    const { version, ...doc } = req.body;
    res.json(await db.tenant(T(req), (q) => call(q, 'app.reservation_save', [idParam(req), version, null, JSON.stringify(withConsentWording(doc))])));
  });
  r.post('/reservations/:id/status', requirePermission('reservation.manage'), validateBody(reservationStatusSchema), async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.reservation_set_status', [idParam(req), req.body.version, req.body.status])));
  });
  r.post('/reservations/:id/seat', requirePermission('reservation.manage'), validateBody(reservationSeatSchema), async (req, res) => {
    res.json({ sessionId: await db.tenant(T(req), (q) => call<string>(q, 'app.reservation_seat', [idParam(req), req.body.tableId ?? null])) });
  });

  // ---------------------------------------------------------------- kitchen
  r.get('/branches/:id/kitchen', async (req, res) => {
    const station = optionalUuid.parse(req.query['stationId'] || undefined) ?? null;
    res.json({ items: await db.tenant(T(req), (q) => call(q, 'app.kitchen_board', [idParam(req), station])), serverTime: new Date() });
  });
  // Voice announcements for new orders (spoken by the kitchen screen's browser).
  r.get('/branches/:id/kitchen-voice', async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.kitchen_voice_get', [idParam(req)])));
  });
  r.put('/branches/:id/kitchen-voice', requirePermission('branch.manage'), validateBody(kitchenVoiceSchema), async (req, res) => {
    const b = req.body;
    res.json(await db.tenant(T(req), (q) => call(q, 'app.kitchen_voice_save', [idParam(req), b.version, b.enabled, b.template, b.lang, b.rate])));
  });
  r.put('/branches/:id/guest-voice', requirePermission('branch.manage'), validateBody(guestVoiceSchema), async (req, res) => {
    const b = req.body;
    res.json(await db.tenant(T(req), (q) => call(q, 'app.guest_voice_save', [idParam(req), b.version, b.enabled, b.placed, b.ready, b.lang])));
  });
  r.post('/tickets/:id/status', validateBody(ticketStatusSchema), async (req, res) => {
    res.json({ status: await db.tenant(T(req), (q) => call<string>(q, 'app.ticket_set_status', [idParam(req), req.body.status])) });
  });
  r.post('/order-items/:id/ready', requirePermission('kitchen.operate'), validateBody(itemReadySchema), async (req, res) => {
    res.json({ ticketStatus: await db.tenant(T(req), (q) => call<string>(q, 'app.ticket_item_set_ready', [idParam(req), req.body.ready])) });
  });
  // Per-dish tracking: the kitchen starts / finishes one dish; the waiter serves whatever is ready.
  r.post('/order-items/:id/status', requirePermission('kitchen.operate'), validateBody(itemStatusSchema), async (req, res) => {
    res.json({ status: await db.tenant(T(req), (q) => call<string>(q, 'app.order_item_set_status', [idParam(req), req.body.status])) });
  });
  r.post('/order-items/serve', requirePermission('service.operate'), validateBody(serveItemsSchema), async (req, res) => {
    res.json({ served: await db.tenant(T(req), (q) => call<number>(q, 'app.order_items_serve', [req.body.itemIds])) });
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
  // Bill history: search & date filter (cashiers for their branch; managers for all branches).
  r.get('/bills', async (req, res) => {
    const p = billsQuerySchema.parse(req.query);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.bills_list', [
      p.branchId ?? null, p.from, p.to, p.status ?? null, p.q || null, p.limit, p.offset,
    ])));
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
  // Split bills: set the split, then take payment part by part.
  r.post('/bills/:id/split', validateBody(billSplitSchema), async (req, res) => {
    const b = req.body;
    res.json(await db.tenant(T(req), (q) => call(q, 'app.bill_split_set', [
      idParam(req), b.mode, b.mode === 'equal' ? b.parts : null, b.mode === 'custom' ? b.amounts : null,
    ])));
  });
  r.post('/bill-parts/:id/payments', requirePermission('payment.record'), validateBody(partPaymentSchema), async (req, res) => {
    const key = idempotencyKey(req);
    const result = await db.tenant(T(req), (q) =>
      call<{ duplicate: boolean }>(q, 'app.payment_record_part', [idParam(req), req.body.amount ?? null, req.body.tendered, key]),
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
  r.get('/reports/tables', requirePermission('report.read'), report('app.report_tables'));
  r.get('/reports/reviews', requirePermission('report.read'), report('app.report_reviews'));

  // ---------------------------------------------------------------- finance books (R__61)
  // Every number is summed by the database; the screens and the exports show the same JSON.
  r.get('/reports/profit-loss', requirePermission('report.read'), report('app.report_pnl'));
  r.get('/reports/sales-book', requirePermission('report.read'), report('app.report_sales_book'));
  r.get('/reports/item-sales', requirePermission('report.read'), report('app.report_item_sales'));
  r.get('/reports/tax', requirePermission('report.read'), report('app.report_tax'));
  r.get('/reports/cash-book', requirePermission('report.read'), report('app.report_cash_book'));
  r.get('/reports/bill-register', requirePermission('report.read'), async (req, res) => {
    const p = billRegisterQuery.parse(req.query);
    res.json(await db.tenant(T(req), (q) =>
      call(q, 'app.report_bill_register', [p.branchId ?? null, p.from, p.to, p.status, p.limit, p.offset])));
  });
  r.get('/reports/expense-book', requirePermission('expense.read'), async (req, res) => {
    const p = expenseBookQuery.parse(req.query);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.report_expense_book',
      [p.branchId ?? null, p.from, p.to, p.categoryId ?? null, p.supplierId ?? null, p.salaries, p.limit, p.offset])));
  });
  r.get('/reports/payroll-book', requirePermission('payroll.manage'), async (req, res) => {
    const p = payrollBookQuery.parse(req.query);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.report_payroll_book', [p.branchId, p.from, p.to])));
  });

  return r;
}
