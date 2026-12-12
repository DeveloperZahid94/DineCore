import type { RequestHandler } from 'express';
import type { z } from 'zod';

/** Parses req.body with a Zod schema; unknown keys are stripped. Errors go to the error handler. */
export const validateBody =
  <S extends z.ZodType>(schema: S): RequestHandler =>
  (req, _res, next) => {
    req.body = schema.parse(req.body);
    next();
  };
