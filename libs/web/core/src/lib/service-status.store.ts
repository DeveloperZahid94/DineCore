import { HttpErrorResponse, type HttpInterceptorFn } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { tap } from 'rxjs';
import type { ServiceStatus } from '@dinecore/contracts';

const EVERY_MS = 60_000;
const WHILE_STOPPED_MS = 20_000;

/**
 * Messages from DineCore, and whether the service is stopped (one restaurant or
 * maintenance). Each app says where to ask with `start`; the server enforces a stop itself.
 */
@Injectable({ providedIn: 'root' })
export class ServiceStatusStore {
  readonly status = signal<ServiceStatus | null>(null);
  private ask?: () => Promise<ServiceStatus>;
  private timer?: ReturnType<typeof setTimeout>;
  private loading?: Promise<void>;

  start(ask: () => Promise<ServiceStatus>) {
    this.ask = ask;
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void this.load();
    });
    void this.load();
  }

  load(): Promise<void> {
    this.loading ??= this.refresh().finally(() => (this.loading = undefined));
    return this.loading;
  }

  private async refresh() {
    clearTimeout(this.timer);
    try {
      const before = this.status();
      const next = await this.ask?.();
      if (next) {
        // Screens behind the notice failed to load meanwhile: start them fresh.
        if (before?.stopped && !next.stopped) return this.reopen();
        this.status.set(next);
      }
    } catch {
      // Offline or asleep: keep what we know and ask again later.
    }
    const s = this.status();
    const stops = (s?.notices ?? []).filter((n) => n.stopsAt).map((n) => new Date(n.stopsAt as string).getTime() - Date.now() + 500);
    const wait = Math.max(1000, Math.min(s?.stopped ? WHILE_STOPPED_MS : EVERY_MS, ...stops));
    // Hidden tabs ask when they are opened again.
    this.timer = setTimeout(() => void (document.hidden ? undefined : this.load()), wait);
  }

  protected reopen() {
    location.reload();
  }
}

/** Any request refused because the service is stopped brings the notice up at once. */
export const serviceStatusInterceptor: HttpInterceptorFn = (req, next) => {
  const store = inject(ServiceStatusStore);
  return next(req).pipe(
    tap({
      error: (err: unknown) => {
        if (err instanceof HttpErrorResponse && err.error?.error?.code === 'service_stopped') void store.load();
      },
    }),
  );
};
