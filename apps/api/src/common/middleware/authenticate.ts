import type { RequestHandler } from 'express';
import { AppError } from '../errors';
import type { TokenService } from '../security/tokens';
import type { TenantContext } from '../../infrastructure/database/db';

export const authenticate =
  (tokens: TokenService): RequestHandler =>
  async (req, _res, next) => {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw AppError.unauthorized();
    try {
      req.auth = await tokens.verifyAccessToken(header.slice(7));
    } catch {
      throw AppError.unauthorized(
        'Your session has expired. Please sign in again.',
      );
    }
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
