export interface ErrorDetail {
  path: string;
  message: string;
}

export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: ErrorDetail[],
  ) {
    super(message);
  }

  static unauthorized(message = 'Authentication required') {
    return new AppError(401, 'unauthorized', message);
  }
  static forbidden(message = 'You do not have permission to do this') {
    return new AppError(403, 'forbidden', message);
  }
  static notFound(message = 'Not found') {
    return new AppError(404, 'not_found', message);
  }
}

/** SQLSTATEs raised by DineCore database functions. */
const DB_ERRORS: Record<string, { status: number; code: string }> = {
  DC400: { status: 400, code: 'invalid_request' },
  DC401: { status: 401, code: 'unauthorized' },
  DC403: { status: 403, code: 'forbidden' },
  DC404: { status: 404, code: 'not_found' },
  DC409: { status: 409, code: 'conflict' },
  DC422: { status: 422, code: 'business_rule' },
  DC423: { status: 423, code: 'locked' },
};

/** PostgreSQL constraint errors caused by bad input: safe 400, no internals. */
const INPUT_ERRORS = new Set([
  '22001',
  '22003',
  '22007',
  '22P02',
  '23502',
  '23514',
]);

interface PgError {
  code?: string;
  message: string;
  hint?: string;
}

export function fromDatabaseError(err: unknown): AppError | undefined {
  const e = err as PgError;
  if (!e || typeof e.code !== 'string') return undefined;
  const mapped = DB_ERRORS[e.code];
  if (mapped)
    return new AppError(mapped.status, e.hint || mapped.code, e.message);
  if (INPUT_ERRORS.has(e.code))
    return new AppError(400, 'invalid_request', 'Some of the data is invalid');
  return undefined;
}
