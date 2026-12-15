import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { API_URL, BranchStore } from '@dinecore/web-core';
import { opsError } from '../orders/ops-shared';
import { todayIn } from '../dashboard/shared/format';
import type { PayStatus } from './payroll-shared';

export interface PayMonth {
  /** "2026-12-01" */
  period: string; label: string; status: PayStatus; runId: string | null; paidOn: string | null;
  current: boolean; ended: boolean; people: number;
  gross: string; net: string; deductions: string; advances: string; basic: string; extras: string;
}
export interface PayOverview {
  year: number; today: string; currentPeriod: string;
  months: PayMonth[];
  staff: { active: number; onPayroll: number; withoutPay: number; monthly: number; daily: number; hourly: number };
  todo: {
    pendingLeave: number;
    toApprove: { period: string; label: string }[];
    toPay: { runId: string; period: string; label: string; net: string }[];
  };
}

/** "2026-12-01" -> "2026-12" (the month key used in payroll URLs). */
export const monthKey = (period: string) => period.slice(0, 7);

/**
 * Shared by every screen of the payroll workspace: the year in view and its
 * overview (month totals + to-do list). Provided by the payroll layout.
 */
@Injectable()
export class PayrollContext {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly branches = inject(BranchStore);

  readonly tz = computed(() => this.branches.current()?.timezone ?? 'UTC');
  readonly thisYear = computed(() => Number(todayIn(this.tz()).slice(0, 4)));
  readonly thisMonth = computed(() => todayIn(this.tz()).slice(0, 7));
  readonly year = signal(Number(todayIn(this.tz()).slice(0, 4)));
  readonly overview = signal<PayOverview | null>(null);
  readonly loading = signal(false);
  readonly error = signal('');

  /** Things waiting for the payroll person (badge on the menu). */
  readonly todoCount = computed(() => {
    const t = this.overview()?.todo;
    return t ? t.pendingLeave + t.toApprove.length + t.toPay.length + (this.overview()?.staff.withoutPay ? 1 : 0) : 0;
  });

  constructor() {
    effect(() => {
      this.branches.currentId();
      this.year();
      untracked(() => void this.reload());
    });
  }

  async reload() {
    const b = this.branches.currentId();
    if (!b) return;
    this.loading.set(true);
    this.error.set('');
    try {
      this.overview.set(await firstValueFrom(this.http.get<PayOverview>(`${this.api}/api/v1/branches/${b}/payroll/overview`,
        { params: new HttpParams().set('year', this.year()) })));
    } catch (err) {
      this.error.set(opsError(err));
    } finally {
      this.loading.set(false);
    }
  }
}
