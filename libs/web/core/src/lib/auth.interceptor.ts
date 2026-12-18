import { HttpErrorResponse, type HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { Router } from '@angular/router';
import { catchError, from, switchMap, throwError } from 'rxjs';
import { SESSION_END_CODES } from '@dinecore/contracts';
import { AuthStore } from './auth.store';
import { API_URL } from './config';
import { errorCode, errorMessage } from './errors';

/** Adds the Bearer token to API calls; on 401 refreshes once and retries. */
export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const auth = inject(AuthStore);
  const api = inject(API_URL);
  const router = inject(Router);

  const isApi = req.url.startsWith(`${api}/api/v1/`);
  const isAuthCall = req.url.startsWith(`${api}/api/v1/auth/`) || req.url.startsWith(`${api}/api/v1/public/`);
  if (!isApi || isAuthCall) return next(req);

  const withToken = (token: string | null) => (token ? req.clone({ setHeaders: { Authorization: `Bearer ${token}` } }) : req);

  return next(withToken(auth.accessToken)).pipe(
    catchError((err: unknown) => {
      if (!(err instanceof HttpErrorResponse) || err.status !== 401) return throwError(() => err);
      return from(auth.refresh()).pipe(
        switchMap((ok) => {
          if (!ok) {
            // e.g. "you were signed out because your account signed in on another device"
            const code = errorCode(err);
            if (!auth.endedReason() && SESSION_END_CODES.some((c) => c === code)) auth.endedReason.set(errorMessage(err));
            void router.navigate(['/login'], { queryParams: { returnUrl: router.url } });
            return throwError(() => err);
          }
          return next(withToken(auth.accessToken));
        }),
      );
    }),
  );
};
