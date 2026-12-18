import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { SESSION_END_CODES, type LoginRequest, type RegisterRequest, type SessionResponse, type SessionUser } from '@dinecore/contracts';
import { API_URL } from './config';
import { errorCode, errorMessage } from './errors';

/** Header that lets the API's CSRF guard accept cookie-authenticated calls. */
export const CLIENT_HEADER = { 'X-Dinecore-Client': '1' };

/**
 * Staff session. The access token lives ONLY in memory (never localStorage);
 * the refresh token is an httpOnly cookie the browser sends to /api/v1/auth.
 */
@Injectable({ providedIn: 'root' })
export class AuthStore {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);

  private readonly session = signal<SessionResponse | null>(null);
  readonly user = computed<SessionUser | null>(() => this.session()?.user ?? null);
  readonly isAuthenticated = computed(() => !!this.session());
  /** Signed in with a temporary password: the app must ask for a new one first. */
  readonly mustChangePassword = computed(() => this.session()?.user.mustChangePassword === true);
  readonly ready = signal(false);
  /**
   * Why this device was signed out (another device took over, idle, password
   * changed), for the sign-in page to explain. Cleared by the next sign-in.
   */
  readonly endedReason = signal<string | null>(null);

  private refreshing?: Promise<boolean>;
  private timer?: ReturnType<typeof setTimeout>;
  /** Every tab of this app on this computer: signing out in one signs out all of them at once. */
  private readonly tabs = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('dc.staff-auth');

  constructor() {
    if (this.tabs) {
      this.tabs.onmessage = (e: MessageEvent<{ type?: string; reason?: string | null }>) => {
        if (e.data?.type !== 'signed-out' || !this.session()) return;
        this.endedReason.set(e.data.reason ?? null);
        this.clear();
      };
    }
  }

  get accessToken(): string | null {
    return this.session()?.accessToken ?? null;
  }

  can(permission: string): boolean {
    return this.user()?.permissions.includes(permission) ?? false;
  }

  canAny(...permissions: string[]): boolean {
    return permissions.some((p) => this.can(p));
  }

  /**
   * May this person open the menu page (a STAFF_PAGES code)? Managers choose the pages;
   * null = all their role allows. Pages without a code ("My dashboard") are always open.
   */
  canOpenPage(page: string | undefined): boolean {
    const pages = this.user()?.pages;
    return !page || pages == null || pages.includes(page);
  }

  /** Called once at startup: restores a session from the refresh cookie if there is one. */
  async init(): Promise<void> {
    await this.refresh();
    this.ready.set(true);
  }

  async login(body: LoginRequest) {
    this.set(await firstValueFrom(this.http.post<SessionResponse>(`${this.api}/api/v1/auth/login`, body, { withCredentials: true })));
  }

  async register(body: RegisterRequest) {
    this.set(await firstValueFrom(this.http.post<SessionResponse>(`${this.api}/api/v1/auth/register`, body, { withCredentials: true })));
  }

  async acceptInvite(token: string, password: string) {
    this.set(
      await firstValueFrom(
        this.http.post<SessionResponse>(`${this.api}/api/v1/auth/invites/accept`, { token, password }, { withCredentials: true }),
      ),
    );
  }

  /**
   * Change the password (also completes a temporary one). The API signs out
   * every other session and returns a fresh one. Auth calls skip the
   * interceptor, so the bearer token is attached here.
   */
  async changePassword(currentPassword: string, newPassword: string) {
    this.set(
      await firstValueFrom(
        this.http.post<SessionResponse>(
          `${this.api}/api/v1/auth/change-password`,
          { currentPassword, newPassword },
          { withCredentials: true, headers: { ...CLIENT_HEADER, Authorization: `Bearer ${this.accessToken ?? ''}` } },
        ),
      ),
    );
  }

  /** Rotates the refresh cookie and gets a new access token. De-duplicated across callers. */
  refresh(): Promise<boolean> {
    this.refreshing ??= firstValueFrom(
      this.http.post<SessionResponse>(`${this.api}/api/v1/auth/refresh`, null, { withCredentials: true, headers: CLIENT_HEADER }),
    )
      .then((s) => {
        this.set(s);
        return true;
      })
      .catch((err: unknown) => {
        const code = errorCode(err);
        // Also on start-up: "you were signed out after 30 minutes without activity".
        if (SESSION_END_CODES.includes(code as (typeof SESSION_END_CODES)[number])) {
          this.endedReason.set(errorMessage(err));
        }
        this.clear();
        return false;
      })
      .finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  /**
   * This sign-in ended elsewhere (realtime notice) or by the idle timer: forget it
   * here and keep the reason for the sign-in page. Also tells the server, which
   * is harmless if it already knows.
   */
  async endSession(reason: string | null) {
    if (!this.session()) return;
    this.endedReason.set(reason);
    await this.logout().catch(() => undefined);
  }

  async logout() {
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/auth/logout`, null, { withCredentials: true, headers: CLIENT_HEADER }));
    } finally {
      this.clear();
      this.tabs?.postMessage({ type: 'signed-out', reason: this.endedReason() });
    }
  }

  private set(s: SessionResponse) {
    this.session.set(s);
    this.endedReason.set(null);
    clearTimeout(this.timer);
    // Refresh one minute before the access token expires.
    this.timer = setTimeout(() => void this.refresh(), Math.max((s.expiresIn - 60) * 1000, 10_000));
  }

  private clear() {
    clearTimeout(this.timer);
    this.session.set(null);
  }
}
