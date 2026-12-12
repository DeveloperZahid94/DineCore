import type { RequestHandler } from 'express';
import { AppError } from '../errors';

/**
 * CSRF defence for cookie-authenticated endpoints (refresh / logout):
 * the request must come from an allow-listed Origin AND carry a custom header,
 * which browsers cannot send cross-site without a CORS preflight we reject.
 */
export const requireTrustedOrigin =
  (allowed: readonly string[]): RequestHandler =>
  (req, _res, next) => {
    const origin = req.headers.origin;
    if (
      !origin ||
      !allowed.includes(origin) ||
      req.headers['x-dinecore-client'] !== '1'
    ) {
      throw AppError.forbidden('Request origin not allowed');
    }
    next();
  };
