import type { Request } from 'express';
import { z } from 'zod';
import { AppError } from './errors';

const uuid = z.uuid();

/** A UUID path parameter (404 for malformed ids: no information leak). */
export function idParam(req: Request, name = 'id'): string {
  const parsed = uuid.safeParse(req.params[name]);
  if (!parsed.success) throw AppError.notFound();
  return parsed.data;
}

/** Required Idempotency-Key header (a client-generated UUID) for orders & payments. */
export function idempotencyKey(req: Request): string {
  const parsed = uuid.safeParse(req.headers['idempotency-key']);
  if (!parsed.success) {
    throw new AppError(400, 'idempotency_key_required', 'An Idempotency-Key header (UUID) is required');
  }
  return parsed.data;
}

export const requestMeta = (req: Request) => ({ requestId: String(req.id), ip: req.ip });

/** `{ version }` body of an optimistic-lock write such as an archive (400 when missing or not a positive integer). */
export const versionBodySchema = z.object({ version: z.number().int().positive() });
export const bodyVersion = (req: Request): number => versionBodySchema.parse(req.body ?? {}).version;
