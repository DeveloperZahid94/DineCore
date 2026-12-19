import type { Request } from 'express';
import { ipKeyGenerator, rateLimit, type RateLimitRequestHandler } from 'express-rate-limit';

/** The client's IP as a rate-limit key (IPv6 grouped by /56, so one device cannot rotate addresses). */
export const ipKey = (req: Request) => ipKeyGenerator(req.ip ?? '');

export interface LimitOptions {
  windowMinutes: number;
  limit: number;
  /** Defaults to the client IP. */
  key?: (req: Request) => string;
  message?: string;
  /** Requests for which the limit does not count. */
  skip?: (req: Request) => boolean;
}

/**
 * Every rate limit in the API: answers 429 in the standard error body
 * ({ error: { code, message, requestId } }), like every other error.
 */
export function limiter({ windowMinutes, limit, key, skip, message = 'Too many requests. Please slow down.' }: LimitOptions): RateLimitRequestHandler {
  return rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit,
    ...(key ? { keyGenerator: key } : {}),
    ...(skip ? { skip } : {}),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (req, res, _next, options) => {
      res.status(options.statusCode).json({ error: { code: 'rate_limited', message, requestId: String(req.id) } });
    },
  });
}
