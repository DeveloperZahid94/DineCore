import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { API_URL } from '@dinecore/web-core';

/** Row returned by GET /tenant (app.tenant_get). */
export interface TenantInfo {
  id: string;
  name: string;
  slug: string;
  status: string;
  currency: string;
  locale: string;
  logo_url: string | null;
  brand_color: string | null;
  /** Restaurant theme id (RESTAURANT_THEMES); null = the default. */
  theme: string | null;
  tagline?: string | null;
  plan_code: string;
  plan_name: string;
  plan_expires_at: string | null;
  max_branches: number;
  max_tables: number;
  max_staff: number;
  version: number;
  /** ending: 7 days or less · grace: paid period over, still working · ended: no new orders */
  plan_state: 'ok' | 'ending' | 'grace' | 'ended';
  used_branches: number;
  used_tables: number;
  used_staff: number;
}

/** Cached restaurant profile (currency/locale for money formatting). */
@Injectable({ providedIn: 'root' })
export class TenantInfoService {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  readonly tenant = signal<TenantInfo | null>(null);
  private pending?: Promise<TenantInfo>;

  load(force = false): Promise<TenantInfo> {
    const cached = this.tenant();
    if (!force && cached) return Promise.resolve(cached);
    this.pending ??= firstValueFrom(this.http.get<TenantInfo>(`${this.api}/api/v1/tenant`))
      .then((t) => {
        this.tenant.set(t);
        return t;
      })
      .finally(() => (this.pending = undefined));
    return this.pending;
  }

  /** Before the restaurant loads (or if it cannot): one default for every page. */
  currency() {
    return this.tenant()?.currency?.trim() || 'PKR';
  }

  locale() {
    return this.tenant()?.locale || 'en';
  }
}
