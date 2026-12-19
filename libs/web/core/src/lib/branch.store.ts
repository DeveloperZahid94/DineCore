import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type { Branch } from '@dinecore/contracts';
import { API_URL } from './config';
import { safeStorage } from './storage';

export interface BranchDetail extends Branch {
  taxRate: string;
  serviceChargeRate: string;
  requireOrderConfirmation: boolean;
  receiptFooter: string | null;
}

const KEY = 'dc.branch';

/** Branches the user can access + the one they are working in (remembered per device). */
@Injectable({ providedIn: 'root' })
export class BranchStore {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);

  readonly branches = signal<Branch[]>([]);
  readonly currentId = signal<string | null>(null);
  readonly current = computed(() => this.branches().find((b) => b.id === this.currentId()) ?? null);

  async load() {
    const res = await firstValueFrom(this.http.get<{ items: Branch[] }>(`${this.api}/api/v1/branches`));
    this.branches.set(res.items);
    const saved = safeStorage.get(KEY);
    const pick = res.items.find((b) => b.id === saved) ?? res.items[0] ?? null;
    this.select(pick?.id ?? null);
  }

  select(id: string | null) {
    this.currentId.set(id);
    if (id) safeStorage.set(KEY, id);
  }
}
