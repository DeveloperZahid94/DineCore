import { Router } from 'express';
import { z } from 'zod';
import {
  leaveAddSchema, leaveDecideSchema, leaveRequestSchema, messagesReadSchema, staffMessageSchema, payAdjustmentSchema, payPeriodSchema, payYearQuerySchema, payrollPaySchema, paySettingsSchema, reasonSchema,
} from '@dinecore/contracts';
import { requirePermission, tenantContext } from '../../common/middleware/authenticate';
import { validateBody } from '../../common/middleware/validate';
import { idParam, idempotencyKey } from '../../common/http';
import { call, type Database } from '../../infrastructure/database/db';

const monthQuery = z.object({ period: payPeriodSchema });
/** "2026-12" -> "2026-12-01" (the database keeps months as their first day). */
const firstDay = (period: string) => `${period}-01`;

/**
 * Payroll: pay settings, the monthly pay sheet worked out from shifts,
 * bonuses / deductions / salary advances, approve -> pay, payslips.
 * Everything needs payroll.manage (checked again inside each function).
 */
export function payrollRoutes(db: Database) {
  const r = Router();
  const T = tenantContext;
  const manage = requirePermission('payroll.manage');

  r.get('/branches/:id/pay-settings', manage, async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.pay_settings_list', [idParam(req)])));
  });
  r.put('/staff/:id/pay', manage, validateBody(paySettingsSchema), async (req, res) => {
    const { version, ...doc } = req.body;
    res.json({ version: await db.tenant(T(req), (q) => call<number>(q, 'app.pay_settings_save', [idParam(req), version ?? null, JSON.stringify(doc)])) });
  });

  r.get('/branches/:id/payroll', manage, async (req, res) => {
    const { period } = monthQuery.parse(req.query);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.payroll', [idParam(req), firstDay(period)])));
  });
  r.get('/branches/:id/payroll/overview', manage, async (req, res) => {
    const { year } = payYearQuerySchema.parse(req.query);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.payroll_overview', [idParam(req), year])));
  });
  r.post('/branches/:id/payroll/approve', manage, async (req, res) => {
    const { period } = monthQuery.parse(req.body ?? {});
    res.json(await db.tenant(T(req), (q) => call(q, 'app.payroll_approve', [idParam(req), firstDay(period)])));
  });
  r.post('/pay-runs/:id/reopen', manage, validateBody(reasonSchema), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.payroll_reopen', [idParam(req), req.body.reason]));
    res.status(204).end();
  });
  r.post('/pay-runs/:id/pay', manage, validateBody(payrollPaySchema), async (req, res) => {
    const b = req.body;
    res.json(await db.tenant(T(req), (q) => call(q, 'app.payroll_pay', [idParam(req), b.version, b.method ?? null, b.paidOn ?? null, b.accountId ?? null])));
  });
  r.get('/payslips/:id', manage, async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.payslip', [idParam(req)])));
  });

  r.post('/pay-adjustments', manage, validateBody(payAdjustmentSchema), async (req, res) => {
    const key = idempotencyKey(req);
    const b = req.body;
    const id = await db.tenant(T(req), (q) => call<string>(q, 'app.pay_adjustment_add', [
      b.userId, firstDay(b.period), b.kind, b.amount, b.note ?? null, b.method ?? null, key, b.accountId ?? null,
    ]));
    res.status(201).json({ id });
  });
  r.post('/pay-adjustments/:id/void', manage, validateBody(reasonSchema), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.pay_adjustment_void', [idParam(req), req.body.reason]));
    res.status(204).end();
  });

  // ---------------------------------------------------------------- my pay & leave (every staff member)
  r.get('/me/pay', async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.my_pay')));
  });
  r.get('/me/payslips/:id', async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.my_payslip', [idParam(req)])));
  });
  r.post('/me/leave', validateBody(leaveRequestSchema), async (req, res) => {
    const b = req.body;
    res.status(201).json(await db.tenant(T(req), (q) => call(q, 'app.leave_request', [b.branchId, b.kind, b.from, b.to, b.note ?? null])));
  });
  r.post('/me/leave/:id/cancel', async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.leave_cancel', [idParam(req)]));
    res.status(204).end();
  });

  // ---------------------------------------------------------------- leave (managers)
  const staffManage = requirePermission('staff.manage');
  r.get('/branches/:id/leave', staffManage, async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.leave_list', [idParam(req)])));
  });
  r.post('/leave/:id/decide', staffManage, validateBody(leaveDecideSchema), async (req, res) => {
    const b = req.body;
    res.json(await db.tenant(T(req), (q) => call(q, 'app.leave_decide', [idParam(req), b.version, b.approve, b.note ?? null])));
  });
  r.post('/leave', staffManage, validateBody(leaveAddSchema), async (req, res) => {
    const b = req.body;
    res.status(201).json(await db.tenant(T(req), (q) => call(q, 'app.leave_add_for', [b.userId, b.branchId, b.kind, b.from, b.to, b.note ?? null])));
  });

  // ---------------------------------------------------------------- my dashboard & messages
  const branchQuery = z.object({ branchId: z.uuid() });
  r.get('/me/dashboard', async (req, res) => {
    const { branchId } = branchQuery.parse(req.query);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.my_dashboard', [branchId])));
  });
  r.post('/me/messages/read', validateBody(messagesReadSchema), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.my_messages_read', [req.body.ids]));
    res.status(204).end();
  });
  r.get('/branches/:id/messages', staffManage, async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.staff_messages_sent', [idParam(req)])));
  });
  r.post('/branches/:id/messages', staffManage, validateBody(staffMessageSchema), async (req, res) => {
    const id = await db.tenant(T(req), (q) => call<string>(q, 'app.staff_message_send', [idParam(req), req.body.toUserId, req.body.body]));
    res.status(201).json({ id });
  });
  r.post('/messages/:id/delete', staffManage, async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.staff_message_delete', [idParam(req)]));
    res.status(204).end();
  });

  return r;
}
