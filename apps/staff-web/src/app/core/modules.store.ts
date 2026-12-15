import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { API_URL } from '@dinecore/web-core';

/** Optional parts of DineCore (set per plan by the platform admin). */
export type ModuleCode = 'reports' | 'expenses' | 'payroll' | 'audit' | 'whatsapp' | 'games' | 'ai';

/**
 * Which modules this restaurant's plan includes, so screens can hide what is
 * off. The server enforces modules on its own; this is only for the UI.
 * Until loaded (or if loading fails) everything counts as on.
 */
@Injectable({ providedIn: 'root' })
export class ModulesStore {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly on = signal<string[] | null>(null);

  async load() {
    try {
      this.on.set((await firstValueFrom(this.http.get<{ items: string[] }>(`${this.api}/api/v1/modules`))).items);
    } catch {
      this.on.set(null);
    }
  }

  has(code: ModuleCode | undefined): boolean {
    const list = this.on();
    return !code || !list || list.includes(code);
  }
}
