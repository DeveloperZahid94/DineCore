import { z } from 'zod';

export const uuid = z.uuid();
export const version = z.number().int().positive();

/** Standard error body returned by every API endpoint. */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(), // machine-readable, e.g. 'version_conflict'
    message: z.string(), // safe to show to the user
    requestId: z.string().optional(),
    details: z
      .array(z.object({ path: z.string(), message: z.string() }))
      .optional(),
  }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;
