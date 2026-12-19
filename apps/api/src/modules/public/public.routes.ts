import { z } from 'zod';
import { Router, type RequestHandler } from 'express';
import { ipKey, limiter } from '../../common/rate-limit';
import { conciergeSchema, guestBillRequestSchema, guestPayClaimSchema, guestRequestSchema, guestReviewSchema, guestWhatsappSchema, guestPositionSchema, joinSessionSchema, placeOrderSchema, whatsappStopSchema, type PublicMenu } from '@dinecore/contracts';
import { validateBody } from '../../common/middleware/validate';
import { idParam, idempotencyKey, requestMeta } from '../../common/http';
import { AppError } from '../../common/errors';
import { hashToken, newOpaqueToken } from '../../common/security/tokens';
import { call, type Database, type GuestContext } from '../../infrastructure/database/db';
import type { ServiceGate } from '../platform/service-gate';
import type { AiService } from '../../infrastructure/ai/ai.service';

declare module 'express-serve-static-core' {
  interface Request {
    guest?: GuestContext & { sessionStatus: string };
  }
}

const limit = (windowMinutes: number, max: number, key?: (req: Parameters<RequestHandler>[0]) => string) =>
  limiter({ windowMinutes, limit: max, key });

/** The guest token header, if it is shaped like one. */
const guestToken = (req: Parameters<RequestHandler>[0]): string | null => {
  const token = req.headers['x-guest-token'];
  return typeof token === 'string' && token.length >= 20 && token.length <= 200 ? token : null;
};
const scanAgain = () => new AppError(401, 'session_invalid', 'Please scan the QR code on your table.');

/**
 * Customer (guest) API. A guest proves access with the opaque X-Guest-Token
 * issued when they scanned the table QR; it maps to exactly one table session.
 */
export function publicRoutes(db: Database, gate: ServiceGate, ai: AiService | undefined) {
  const r = Router();

  const identify = async (req: Parameters<RequestHandler>[0]) => {
    const token = guestToken(req);
    if (!token) throw scanAgain();
    const [row] = await db.system(requestMeta(req), (q) =>
      q<{ tenant_id: string; session_id: string; guest_id: string; session_status: string }>(
        'SELECT * FROM sys.guest_resolve($1)',
        [hashToken(token)],
      ),
    );
    if (!row) throw new AppError(401, 'session_invalid', 'Your table session has ended. Please scan the QR code again.');
    req.guest = {
      tenantId: row.tenant_id, sessionId: row.session_id, guestId: row.guest_id,
      sessionStatus: row.session_status, ...requestMeta(req),
    };
    return req.guest;
  };
  const guestAuth: RequestHandler = async (req, _res, next) => {
    await gate.assertOpen((await identify(req)).tenantId, 'guest');
    next();
  };
  const G = (req: Parameters<RequestHandler>[0]) => req.guest!;

  // Messages and pauses. With a guest token: for that restaurant; without: for everyone.
  r.get('/service', async (req, res) => {
    const guest = req.headers['x-guest-token'] ? await identify(req).catch(() => null) : null;
    res.setHeader('Cache-Control', 'no-store');
    // The staff wording only for the staff sign-in page, where it can only be a message to everyone.
    res.json(await gate.status(guest?.tenantId ?? null, req.query['app'] === 'staff' && !guest ? 'staff' : 'guest'));
  });

  // What a QR code points to (restaurant & table names, or why it can't take orders).
  r.get('/qr/:token', limit(10, 120), async (req, res) => {
    const found = await db.system(requestMeta(req), (q) =>
      call<{ tenantId: string; unavailableReason: string | null } | null>(q, 'sys.qr_resolve', [String(req.params['token'])]));
    if (!found) throw new AppError(404, 'qr_invalid', 'This QR code is not valid. Please ask a member of staff.');
    const { tenantId, ...info } = found;
    const { stopped } = await gate.status(tenantId, 'guest');
    res.json(stopped ? { ...info, unavailableReason: 'service_stopped', unavailableMessage: stopped.message } : info);
  });

  // Join (or open) the table session; returns a guest token for this device.
  // Per table (IP + QR) so guests sharing the restaurant's Wi-Fi do not block each other;
  // a looser per-IP ceiling for one address scanning many tables.
  r.post('/sessions', limit(10, 300), limit(10, 30, (req) => `${ipKey(req)}|${String(req.body?.qrToken ?? '').slice(0, 200)}`), validateBody(joinSessionSchema), async (req, res) => {
    const guest = newOpaqueToken();
    const pos = req.body.position;
    const result = await db.system(requestMeta(req), (q) =>
      call<{ sessionId: string }>(q, 'sys.guest_join', [req.body.qrToken, guest.hash, pos?.lat ?? null, pos?.lng ?? null, pos?.accuracy ?? null]));
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({ guestToken: guest.token, ...result });
  });

  // This phone shows it is at the restaurant after joining (its orders then stop waiting for a waiter).
  r.post('/location', limit(10, 20), validateBody(guestPositionSchema), async (req, res) => {
    const token = guestToken(req);
    if (!token) throw scanAgain();
    const b = req.body;
    res.json(await db.system(requestMeta(req), (q) => call(q, 'sys.guest_locate', [hashToken(token), b.lat, b.lng, b.accuracy])));
  });

  r.get('/menu', guestAuth, async (req, res) => {
    res.json(await db.guest(G(req), (q) => call(q, 'app.guest_menu')));
  });

  // "Often ordered together" for the guest's cart: ?items=<uuid>,<uuid>
  const suggestionQuery = z.object({ items: z.string().max(1200).transform((v) => v.split(',').filter(Boolean)).pipe(z.array(z.uuid()).max(30)) });
  r.get('/suggestions', guestAuth, async (req, res) => {
    const { items } = suggestionQuery.parse(req.query);
    res.setHeader('Cache-Control', 'private, max-age=30');
    res.json({ items: items.length ? await db.guest(G(req), (q) => call(q, 'app.guest_suggestions', [items])) : [] });
  });

  r.get('/session', guestAuth, async (req, res) => {
    res.json(await db.guest(G(req), (q) => call(q, 'app.guest_session')));
  });

  r.post('/orders', guestAuth, limit(10, 20, (req) => req.guest?.guestId ?? ipKey(req)), validateBody(placeOrderSchema), async (req, res) => {
    const key = idempotencyKey(req);
    const result = await db.guest(G(req), (q) =>
      call<{ duplicate: boolean }>(q, 'app.guest_place_order', [key, JSON.stringify(req.body.items), req.body.note ?? null, req.body.serveTogether]),
    );
    res.status(result.duplicate ? 200 : 201).json(result);
  });

  r.post('/orders/:id/cancel', guestAuth, async (req, res) => {
    await db.guest(G(req), (q) => call(q, 'app.guest_cancel_order', [idParam(req)]));
    res.status(204).end();
  });

  r.post('/requests', guestAuth, limit(10, 20, (req) => req.guest?.guestId ?? ipKey(req)), validateBody(guestRequestSchema), async (req, res) => {
    // "Bring the bill" always issues the final bill (one bill; splits go through /bill-request).
    const id = await db.guest(G(req), (q) => req.body.kind === 'bill'
      ? call<string>(q, 'app.guest_bill_request', [null])
      : call<string>(q, 'app.guest_request', [req.body.kind, req.body.note ?? null]));
    res.status(201).json({ id });
  });

  // Ask for the bill, optionally split (the table must allow it).
  r.post('/bill-request', guestAuth, limit(10, 20, (req) => req.guest?.guestId ?? ipKey(req)), validateBody(guestBillRequestSchema), async (req, res) => {
    const id = await db.guest(G(req), (q) => call<string>(q, 'app.guest_bill_request', [req.body.split ? JSON.stringify(req.body.split) : null]));
    res.status(201).json({ id });
  });

  // Paid online (scanned the restaurant's payment QR): a cashier confirms it. The amount is the server's.
  r.post('/pay-claims', guestAuth, limit(10, 10, (req) => req.guest?.guestId ?? ipKey(req)), validateBody(guestPayClaimSchema), async (req, res) => {
    const b = req.body;
    res.status(201).json(await db.guest(G(req), (q) => call(q, 'app.guest_pay_claim', [b.optionId, b.partId ?? null, b.reference ?? null])));
  });
  r.post('/pay-claims/:id/withdraw', guestAuth, async (req, res) => {
    await db.guest(G(req), (q) => call(q, 'app.guest_pay_claim_withdraw', [idParam(req)]));
    res.status(204).end();
  });

  // Rate the visit (one review per phone per visit; can be changed).
  r.post('/review', guestAuth, limit(10, 10, (req) => req.guest?.guestId ?? ipKey(req)), validateBody(guestReviewSchema), async (req, res) => {
    const b = req.body;
    res.json(await db.guest(G(req), (q) => call(q, 'app.guest_review_submit', [b.rating, b.food ?? null, b.service ?? null, b.tags, b.comment ?? null])));
  });

  // ---------------------------------------------------------------- WhatsApp (opt-in only)
  // The guest ticks a consent box; the exact wording they saw is stored as evidence.
  r.post('/whatsapp', guestAuth, limit(10, 6, (req) => req.guest?.guestId ?? ipKey(req)), validateBody(guestWhatsappSchema), async (req, res) => {
    res.json(await db.guest(G(req), (q) => call(q, 'app.guest_whatsapp_optin', [req.body.phone, req.body.wording])));
  });
  r.delete('/whatsapp', guestAuth, async (req, res) => {
    res.json(await db.guest(G(req), (q) => call(q, 'app.guest_whatsapp_optout')));
  });
  // "Stop these messages" link. GET only describes it (link previews must not unsubscribe anyone); POST stops.
  r.get('/whatsapp/stop/:token', limit(10, 60), async (req, res) => {
    const { token } = whatsappStopSchema.parse({ token: req.params['token'] });
    const [row] = await db.system(requestMeta(req), (q) =>
      q<{ restaurant: string; phone_hint: string; opted_in: boolean }>('SELECT * FROM sys.whatsapp_stop_info($1)', [token]));
    if (!row) throw new AppError(404, 'stop_invalid', 'This link is not valid.');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ restaurant: row.restaurant, phoneHint: row.phone_hint, optedIn: row.opted_in });
  });
  r.post('/whatsapp/stop', limit(10, 20), validateBody(whatsappStopSchema), async (req, res) => {
    const restaurant = await db.system(requestMeta(req), (q) => call<string>(q, 'sys.whatsapp_stop', [req.body.token]));
    res.json({ restaurant, optedIn: false });
  });

  // Model calls cost money: per guest, per table (new guest tokens for the same table share it) and per IP.
  r.post('/ai/concierge', guestAuth, limit(10, 60), limit(10, 30, (req) => `s:${req.guest?.sessionId ?? ipKey(req)}`),
    limit(10, 12, (req) => req.guest?.guestId ?? ipKey(req)), validateBody(conciergeSchema), async (req, res) => {
    const menu = await db.guest(G(req), (q) => call<PublicMenu>(q, 'app.guest_menu'));
    if (menu.features?.ai === false) throw new AppError(403, 'module_off', 'The AI assistant is not part of this restaurant\'s plan.');
    if (!ai) throw new AppError(503, 'ai_disabled', 'The AI assistant is not available here.');
    res.json(await ai.concierge(req.body.question, menu));
  });

  return r;
}
