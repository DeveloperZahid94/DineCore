import { HttpClient, HttpErrorResponse, type HttpInterceptorFn } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { catchError, firstValueFrom, from, switchMap, throwError } from 'rxjs';
import { API_URL, CLIENT_HEADER } from '@dinecore/web-core';

interface PlatformSession {
  accessToken: string;
  expiresIn: number;
  admin: { id: string; email: string; fullName: string };
}

/** Platform-admin session: separate realm, token in memory only. */
@Injectable({ providedIn: 'root' })
export class PlatformAuth {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly session = signal<PlatformSession | null>(null);
  private readonly router = inject(Router);
  private refreshing?: Promise<boolean>;
  private timer?: ReturnType<typeof setTimeout>;
  /** Every console tab on this computer: signing out in one signs out all of them at once. */
  private readonly tabs = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('dc.platform-auth');

  readonly admin = computed(() => this.session()?.admin ?? null);

  constructor() {
    if (this.tabs) {
      this.tabs.onmessage = (e: MessageEvent<{ type?: string }>) => {
        if (e.data?.type !== 'signed-out' || !this.session()) return;
        this.clear();
        void this.router.navigate(['/login']);
      };
    }
  }

  get token(): string | null {
    return this.session()?.accessToken ?? null;
  }

  async init(): Promise<void> {
    await this.refresh();
  }

  async login(email: string, password: string) {
    this.set(
      await firstValueFrom(
        this.http.post<PlatformSession>(`${this.api}/api/v1/platform/auth/login`, { email, password }, { withCredentials: true }),
      ),
    );
  }

  refresh(): Promise<boolean> {
    this.refreshing ??= firstValueFrom(
      this.http.post<PlatformSession>(`${this.api}/api/v1/platform/auth/refresh`, null, { withCredentials: true, headers: CLIENT_HEADER }),
    )
      .then((s) => {
        this.set(s);
        return true;
      })
      .catch(() => {
        this.clear();
        return false;
      })
      .finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  /** The new session replaces this one; every other session of this admin ends. */
  async changePassword(currentPassword: string, newPassword: string) {
    this.set(
      await firstValueFrom(
        this.http.post<PlatformSession>(`${this.api}/api/v1/platform/me/password`, { currentPassword, newPassword }, { withCredentials: true }),
      ),
    );
  }

  async logout() {
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/platform/auth/logout`, null, { withCredentials: true, headers: CLIENT_HEADER }));
    } finally {
      this.clear();
      this.tabs?.postMessage({ type: 'signed-out' });
    }
  }

  private set(s: PlatformSession) {
    this.session.set(s);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), Math.max((s.expiresIn - 60) * 1000, 10_000));
  }

  private clear() {
    clearTimeout(this.timer);
    this.session.set(null);
  }
}

/** Adds the platform token to platform API calls; on 401 refreshes once and retries. */
export const platformInterceptor: HttpInterceptorFn = (req, next) => {
  const auth = inject(PlatformAuth);
  const api = inject(API_URL);
  const router = inject(Router);
  if (!req.url.startsWith(`${api}/api/v1/platform/`) || req.url.includes('/platform/auth/')) return next(req);

  const withToken = () => (auth.token ? req.clone({ setHeaders: { Authorization: `Bearer ${auth.token}` } }) : req);
  return next(withToken()).pipe(
    catchError((err: unknown) => {
      if (!(err instanceof HttpErrorResponse) || err.status !== 401) return throwError(() => err);
      return from(auth.refresh()).pipe(
        switchMap((ok) => {
          if (!ok) {
            void router.navigate(['/login']);
            return throwError(() => err);
          }
          return next(withToken());
        }),
      );
    }),
  );
};

export const platformGuard: CanActivateFn = () => (inject(PlatformAuth).admin() ? true : inject(Router).createUrlTree(['/login']));
