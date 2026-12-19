import type { Server as HttpServer } from 'node:http';
import { Server, type Namespace } from 'socket.io';
import type { Logger } from 'pino';
import { z } from 'zod';
import { hashToken, type TokenService } from '../../common/security/tokens';
import type { SessionGuard } from '../../common/security/session-guard';
import type { Database } from '../database/db';

export interface OutboxEvent {
  id: string;
  tenant_id: string;
  branch_id: string | null;
  session_id: string | null;
  topic: string;
  payload: Record<string, unknown>;
}

/** Topics a guest may receive for their own session. */
const GUEST_TOPICS = new Set([
  'order.created', 'order.updated', 'order.ready', 'order.served', 'order.cancelled',
  'service.request.updated', 'bill.generated', 'payment.recorded', 'payment.reversed', 'table.session.closed',
  'table.session.moved', 'table.session.merged', 'order.moved',
  // Scan to pay: someone at the table said "I've paid"; staff confirmed or rejected it.
  'payment.claimed', 'payment.claim.decided',
  // First name of the guest's waiter only (no staff ids).
  'waiter.assigned',
]);

const joinSchema = z.object({ branchId: z.uuid() });

/**
 * A staff branch room is named by tenant AND branch: an owner's `allBranches` claim
 * covers only their own restaurant, so another restaurant's branch id must never
 * name a room they share.
 */
const branchRoom = (tenantId: string, branchId: string) => `t:${tenantId}:branch:${branchId}`;

/**
 * Socket.IO is a NOTIFICATION channel only: events carry ids/statuses and clients
 * re-fetch through the authorised REST API. Rooms are assigned by the server:
 *   /staff  -> `t:{tenant}:branch:{id}` (only branches in the verified token, within its tenant)
 *   /guest  -> `session:{id}` (from the verified guest token)
 */
export class Realtime {
  readonly io: Server;
  private readonly staff: Namespace;
  private readonly guest: Namespace;

  constructor(
    http: HttpServer,
    origins: string[],
    private readonly tokens: TokenService,
    private readonly db: Database,
    private readonly logger: Logger,
    private readonly sessions?: SessionGuard,
  ) {
    this.io = new Server(http, {
      path: '/realtime',
      cors: { origin: origins, credentials: false },
      serveClient: false,
      maxHttpBufferSize: 16_000,
    });
    this.staff = this.io.of('/staff');
    this.guest = this.io.of('/guest');
    this.configureStaff();
    this.configureGuest();
  }

  private configureStaff() {
    this.staff.use(async (socket, next) => {
      try {
        const auth = await this.tokens.verifyAccessToken(String(socket.handshake.auth?.['token'] ?? ''));
        if (auth.mustChangePassword) throw new Error('password change required');
        if (!auth.sessionId || (this.sessions && (await this.sessions.state(auth.sessionId)) !== 'active')) throw new Error('session ended');
        socket.data['auth'] = auth;
        // Disconnect when the access token expires; the client reconnects with a fresh one.
        const ms = auth.expiresAt * 1000 - Date.now();
        const timer = setTimeout(() => socket.disconnect(true), Math.max(ms, 0));
        socket.on('disconnect', () => clearTimeout(timer));
        next();
      } catch {
        next(new Error('unauthorized'));
      }
    });
    this.staff.on('connection', (socket) => {
      // Its own room, so "you were signed out" reaches exactly this sign-in.
      const sessionId = socket.data['auth']?.sessionId;
      if (sessionId) socket.join(`sid:${sessionId}`);
      socket.on('join', (raw: unknown, ack?: (r: { ok: boolean }) => void) => {
        const parsed = joinSchema.safeParse(raw);
        const auth = socket.data['auth'];
        const allowed = parsed.success && (auth.allBranches || auth.branchIds.includes(parsed.data.branchId));
        if (allowed) {
          for (const room of socket.rooms) if (room.startsWith('t:')) socket.leave(room);
          socket.join(branchRoom(auth.tenantId, parsed.data.branchId));
        }
        if (typeof ack === 'function') ack({ ok: !!allowed });
      });
    });
  }

  private configureGuest() {
    this.guest.use(async (socket, next) => {
      try {
        const token = String(socket.handshake.auth?.['guestToken'] ?? '');
        if (token.length < 20 || token.length > 200) throw new Error('bad token');
        const rows = await this.db.system({ requestId: 'socket' }, (q) =>
          q<{ session_id: string }>('SELECT session_id FROM sys.guest_resolve($1)', [hashToken(token)]),
        );
        if (!rows[0]) throw new Error('unknown');
        socket.data['sessionId'] = rows[0].session_id;
        next();
      } catch {
        next(new Error('unauthorized'));
      }
    });
    this.guest.on('connection', (socket) => socket.join(`session:${socket.data['sessionId']}`));
  }

  /** To every connected app, e.g. "look at the service status again". Never carries data. */
  broadcast(topic: string) {
    const message = { topic, payload: {}, at: Date.now() };
    this.staff.emit('event', message);
    this.guest.emit('event', message);
  }

  publish(e: OutboxEvent) {
    // A sign-in ended in the database: refuse its tokens here, tell its screens, close their sockets.
    if (e.topic === 'auth.session_ended') {
      const sid = e.payload['sid'];
      const reason = String(e.payload['reason'] ?? 'ended');
      if (typeof sid !== 'string') return;
      this.sessions?.ended(sid, reason);
      this.staff.to(`sid:${sid}`).emit('event', { topic: 'session.ended', payload: { sessionId: sid, reason }, at: Date.now() });
      this.staff.in(`sid:${sid}`).disconnectSockets(true);
      return;
    }
    const message = { topic: e.topic, payload: e.payload, at: Date.now() };
    if (e.branch_id) this.staff.to(branchRoom(e.tenant_id, e.branch_id)).emit('event', message);
    if (e.session_id && GUEST_TOPICS.has(e.topic)) this.guest.to(`session:${e.session_id}`).emit('event', message);
    // Merged tables: guests' phones now belong to the main session, so their sockets follow it.
    const into = e.topic === 'table.session.merged' ? e.payload['intoSessionId'] : null;
    if (e.session_id && typeof into === 'string') {
      this.guest.in(`session:${e.session_id}`).socketsJoin(`session:${into}`);
      this.guest.in(`session:${e.session_id}`).socketsLeave(`session:${e.session_id}`);
    }
  }

  close() {
    return new Promise<void>((resolve) => this.io.close(() => resolve()));
  }
}
