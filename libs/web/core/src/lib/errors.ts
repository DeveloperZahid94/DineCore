import { HttpErrorResponse } from '@angular/common/http';

export interface ApiFieldError {
  path: string;
  message: string;
}

/** Human-friendly message from any API / network error. */
export function errorMessage(err: unknown, fallback = 'Something went wrong. Please try again.'): string {
  if (err instanceof HttpErrorResponse) {
    if (err.status === 0) return 'You appear to be offline. Check your connection and try again.';
    const msg = err.error?.error?.message;
    if (typeof msg === 'string' && msg) return msg;
  }
  return fallback;
}

export function errorCode(err: unknown): string | undefined {
  return err instanceof HttpErrorResponse ? err.error?.error?.code : undefined;
}

export function fieldErrors(err: unknown): Record<string, string> {
  const details: ApiFieldError[] = err instanceof HttpErrorResponse ? (err.error?.error?.details ?? []) : [];
  return Object.fromEntries(details.map((d) => [d.path, d.message]));
}
