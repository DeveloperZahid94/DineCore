import type { ErrorRequestHandler, RequestHandler } from 'express';
import multer from 'multer';
import { ZodError } from 'zod';
import { AppError, fromDatabaseError } from '../errors';

export const notFoundHandler: RequestHandler = () => {
  throw AppError.notFound('Route not found');
};

/** Single place that turns any error into the standard error body. Never leaks internals. */
// Express recognises error handlers by their 4-argument signature.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  let appError: AppError | undefined;

  if (err instanceof AppError) appError = err;
  else if (err instanceof ZodError) {
    appError = new AppError(
      400,
      'validation_failed',
      'Please check the highlighted fields',
      err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  } else if (err?.type === 'entity.parse.failed') {
    appError = new AppError(
      400,
      'invalid_json',
      'Request body is not valid JSON',
    );
  } else if (err?.status === 404 || err?.status === 403) {
    // express.static: a photo that does not exist (or was deleted with its restaurant), or a dotfile.
    appError = err.status === 404 ? AppError.notFound('File not found') : new AppError(403, 'forbidden', 'Not allowed');
  } else if (err?.type === 'entity.too.large') {
    appError = new AppError(
      413,
      'payload_too_large',
      'Request body is too large',
    );
  } else if (err instanceof multer.MulterError) {
    appError = err.code === 'LIMIT_FILE_SIZE'
      ? new AppError(413, 'file_too_large', 'Files must be under 15 MB')
      : new AppError(400, 'invalid_upload', 'Upload one file in the "file" field');
  } else if (err?.expose === true && typeof err.status === 'number' && err.status >= 400 && err.status < 500) {
    // Any other body-parser refusal (unsupported charset or encoding, aborted request): the client's fault, not ours.
    appError = new AppError(err.status, 'invalid_request', 'The request could not be read');
  } else {
    appError = fromDatabaseError(err);
  }

  if (!appError) {
    req.log.error({ err }, 'Unhandled error');
    appError = new AppError(
      500,
      'internal_error',
      'Something went wrong. Please try again.',
    );
  } else if (appError.status >= 500 && appError.code !== 'service_stopped') {
    req.log.error({ err }, appError.message);
  }

  res.status(appError.status).json({
    error: {
      code: appError.code,
      message: appError.message,
      requestId: String(req.id),
      ...(appError.details ? { details: appError.details } : {}),
    },
  });
};
