import type { RequestHandler } from 'express';
import { AppError } from '../errors';
import type { TokenService } from '../security/tokens';
import type { SessionGuard } from '../security/session-guard';
import type { TenantContext } from '../../infrastructure/database/db';

export const SESSION_REPLACED = () =>
  new AppError(401, 'session_replaced', 'You were signed out because your account signed in on another device.');
export const SESSION_ENDED = () => new AppError(401, 'session_ended', 'Your session has ended. Please sign in again.');

/**
 * A staff access token whose sign-in is still open. Every token carries its sign-in
 * (`sid`); the sign-in may have ended since the token was issued (signed out, another
 * device took over, password changed, idle), and then the token stops at once.
 * A token without `sid` cannot be checked, so it is refused.
 */
export async function verifyStaffToken(tokens: TokenService, sessions: SessionGuard | undefined, header: string | undefined) {
  if (!header?.startsWith('Bearer ')) throw AppError.unauthorized();
  let auth;
  try {
    auth = await tokens.verifyAccessToken(header.slice(7));
  } catch {
    throw AppError.unauthorized('Your session has expired. Please sign in again.');
  }
  if (!auth.sessionId) throw SESSION_ENDED();
  if (sessions) {
    const state = await sessions.state(auth.sessionId);
    if (state === 'replaced') throw SESSION_REPLACED();
    if (state === 'ended') throw SESSION_ENDED();
  }
  return auth;
}

export const authenticate =
  (tokens: TokenService, sessions?: SessionGuard): RequestHandler =>
  async (req, _res, next) => {
    req.auth = await verifyStaffToken(tokens, sessions, req.headers.authorization);
    // A temporary password unlocks nothing except choosing a new one (POST /auth/change-password).
    if (req.auth.mustChangePassword) {
      throw new AppError(403, 'password_change_required', 'Please choose a new password to continue.');
    }
    next();
  };

/**
 * Fast-fail permission check for clear errors. NOT the only check: every
 * database function re-verifies the permission against live data.
 */
export const requirePermission =
  (code: string): RequestHandler =>
  (req, _res, next) => {
    if (!req.auth) throw AppError.unauthorized();
    if (!req.auth.permissions.has(code)) throw AppError.forbidden();
    next();
  };

/** Build the DB context strictly from the verified token. */
export function tenantContext(
  req: Parameters<RequestHandler>[0],
): TenantContext {
  if (!req.auth) throw AppError.unauthorized();
  return {
    tenantId: req.auth.tenantId,
    userId: req.auth.userId,
    requestId: String(req.id),
    ip: req.ip,
  };
}
