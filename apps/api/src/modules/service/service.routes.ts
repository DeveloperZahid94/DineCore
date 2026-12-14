import { Router } from 'express';
import { assignmentModeSchema, reportRangeSchema, sessionAssignSchema, shiftEndSchema, shiftForSchema } from '@dinecore/contracts';
import { requirePermission, tenantContext } from '../../common/middleware/authenticate';
import { validateBody } from '../../common/middleware/validate';
import { idParam } from '../../common/http';
import { call, type Database } from '../../infrastructure/database/db';

/**
 * Service staff: shifts (clock in / out), who serves which table, the service
 * board for the Floor screen, attendance and staff performance. Permission and
 * branch checks happen inside every database function.
 */
export function serviceRoutes(db: Database) {
  const r = Router();
  const T = tenantContext;

  // ---------------------------------------------------------------- my shift
  r.get('/me/shift', async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.my_shift')));
  });
  r.post('/branches/:id/shifts/start', async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.shift_start', [idParam(req)])));
  });
  r.post('/me/shift/end', validateBody(shiftEndSchema), async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.shift_end', [req.body.note ?? null])));
  });

  // ---------------------------------------------------------------- managers
  r.post('/branches/:id/shifts/start-for', requirePermission('service.assign'), validateBody(shiftForSchema), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.shift_start_for', [req.body.userId, idParam(req)]));
    res.status(204).end();
  });
  r.post('/staff/:id/shift/end', requirePermission('service.assign'), validateBody(shiftEndSchema), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.shift_end_for', [idParam(req), req.body.note ?? null]));
    res.status(204).end();
  });
  r.put('/branches/:id/assignment', requirePermission('service.assign'), validateBody(assignmentModeSchema), async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.branch_assignment_set', [idParam(req), req.body.mode, req.body.escalateSeconds])));
  });

  // ---------------------------------------------------------------- floor
  r.get('/branches/:id/service-board', requirePermission('table.read'), async (req, res) => {
    res.json(await db.tenant(T(req), (q) => call(q, 'app.service_board', [idParam(req)])));
  });
  r.post('/sessions/:id/assign', validateBody(sessionAssignSchema), async (req, res) => {
    await db.tenant(T(req), (q) => call(q, 'app.session_assign', [idParam(req), req.body.waiterId]));
    res.status(204).end();
  });

  // ---------------------------------------------------------------- attendance & performance
  r.get('/branches/:id/shifts', requirePermission('staff.read'), async (req, res) => {
    const { from, to } = reportRangeSchema.parse(req.query);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.shifts_list', [idParam(req), from, to])));
  });
  r.get('/reports/staff', requirePermission('report.read'), async (req, res) => {
    const p = reportRangeSchema.parse(req.query);
    res.json(await db.tenant(T(req), (q) => call(q, 'app.report_staff', [p.branchId ?? null, p.from, p.to])));
  });

  return r;
}
