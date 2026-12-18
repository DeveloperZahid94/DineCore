import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type { MoneyAccount } from '@dinecore/contracts';
import { API_URL, BranchStore } from '@dinecore/web-core';

export type AccountPurpose = 'receive' | 'pay';
const REMEMBER = (purpose: AccountPurpose, branchId: string) => `dc.account.${purpose}.${branchId}`;

/**
 * The money accounts a branch can use (cash drawer, bank, card machine, wallet), for every
 * "received into" / "paid from" choice. Remembers, per device, the account last used for
 * receiving and for paying, so the usual one is already chosen.
 */
@Injectable({ providedIn: 'root' })
export class MoneyAccountsStore {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly branches = inject(BranchStore);
  private readonly byBranch = signal<Record<string, MoneyAccount[]>>({});
  private readonly loading = new Map<string, Promise<MoneyAccount[]>>();

  readonly current = computed(() => this.byBranch()[this.branches.currentId() ?? ''] ?? null);

  /** A branch's accounts once loaded (null before). Reading it in a template or computed tracks it. */
  listFor(branchId: string | null): MoneyAccount[] | null {
    return branchId ? (this.byBranch()[branchId] ?? null) : null;
  }

  load(branchId = this.branches.currentId(), force = false): Promise<MoneyAccount[]> {
    if (!branchId) return Promise.resolve([]);
    const have = this.byBranch()[branchId];
    if (have && !force) return Promise.resolve(have);
    let p = this.loading.get(branchId);
    if (!p || force) {
      p = firstValueFrom(this.http.get<MoneyAccount[]>(`${this.api}/api/v1/branches/${branchId}/money-accounts`))
        .then((list) => {
          this.byBranch.update((m) => ({ ...m, [branchId]: list }));
          return list;
        })
        .finally(() => this.loading.delete(branchId));
      this.loading.set(branchId, p);
    }
    return p;
  }

  /** After settings change an account. */
  refresh() {
    this.byBranch.set({});
  }

  find(id: string | null | undefined): MoneyAccount | null {
    if (!id) return null;
    for (const list of Object.values(this.byBranch())) {
      const a = list.find((x) => x.id === id);
      if (a) return a;
    }
    return null;
  }

  /** The account to start with: last used here for this purpose, else the first cash account. */
  defaultFor(list: MoneyAccount[], purpose: AccountPurpose, branchId: string | null): string {
    const saved = branchId ? localStorage.getItem(REMEMBER(purpose, branchId)) : null;
    if (saved && list.some((a) => a.id === saved)) return saved;
    return (list.find((a) => a.kind === 'cash') ?? list[0])?.id ?? '';
  }

  remember(purpose: AccountPurpose, id: string, branchId = this.branches.currentId()) {
    if (branchId && id && id !== 'advance') localStorage.setItem(REMEMBER(purpose, branchId), id);
  }
}
