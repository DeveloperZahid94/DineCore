import { HttpParams } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { BranchStore } from '@dinecore/web-core';
import { TenantInfoService } from '../../dashboard/shared/tenant-info.service';
import { todayIn } from '../../dashboard/shared/format';

export type Preset =
  | 'today' | 'yesterday' | 'last7' | 'last30' | 'thisMonth' | 'lastMonth' | 'thisQuarter' | 'lastQuarter'
  | 'thisYear' | 'lastYear' | 'thisFy' | 'lastFy' | 'custom';

/** Month the tax year starts in, by currency (Pakistan and Bangladesh: July; India and the UK: April). */
const FY_START: Record<string, number> = { PKR: 7, BDT: 7, EGP: 7, AUD: 7, NZD: 4, INR: 4, GBP: 4, JPY: 4, CAD: 1, USD: 1 };

const iso = (y: number, m: number, d: number) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.toISOString().slice(0, 10);
};
const lastDay = (y: number, m: number) => iso(y, m + 1, 0);

/**
 * The period and branch every finance report uses. Kept while switching reports, so the
 * accountant picks "last financial year" once and walks through all of them.
 */
@Injectable()
export class ReportFilters {
  private readonly branchStore = inject(BranchStore);
  private readonly tenant = inject(TenantInfoService);

  readonly tz = computed(() => this.branchStore.current()?.timezone ?? 'UTC');
  readonly preset = signal<Preset>('thisMonth');
  readonly from = signal('');
  readonly to = signal('');
  /** '' = every branch the user may see. */
  readonly branchId = signal('');
  readonly fyStart = computed(() => FY_START[this.tenant.currency()] ?? 1);

  readonly presets = computed<{ value: Preset; label: string }[]>(() => {
    const fy = this.fyLabel(0);
    const lfy = this.fyLabel(-1);
    return [
      { value: 'today', label: 'Today' }, { value: 'yesterday', label: 'Yesterday' },
      { value: 'last7', label: 'Last 7 days' }, { value: 'last30', label: 'Last 30 days' },
      { value: 'thisMonth', label: 'This month' }, { value: 'lastMonth', label: 'Last month' },
      { value: 'thisQuarter', label: 'This quarter' }, { value: 'lastQuarter', label: 'Last quarter' },
      { value: 'thisYear', label: 'This year' }, { value: 'lastYear', label: 'Last year' },
      { value: 'thisFy', label: `This financial year (${fy})` }, { value: 'lastFy', label: `Last financial year (${lfy})` },
      { value: 'custom', label: 'Custom dates' },
    ];
  });

  /** What the server is asked for; reports reload when it changes. */
  readonly query = computed(() => ({ from: this.from(), to: this.to(), branchId: this.branchId() }));
  readonly valid = computed(() => !!this.from() && !!this.to() && this.from() <= this.to());

  constructor() {
    void this.tenant.load().catch(() => undefined);
    this.apply('thisMonth');
  }

  params(extra: Record<string, string | number | null | undefined> = {}): HttpParams {
    let p = new HttpParams().set('from', this.from()).set('to', this.to());
    if (this.branchId()) p = p.set('branchId', this.branchId());
    for (const [k, v] of Object.entries(extra)) if (v !== null && v !== undefined && v !== '') p = p.set(k, String(v));
    return p;
  }

  apply(p: Preset) {
    this.preset.set(p);
    if (p === 'custom') return;
    const today = todayIn(this.tz());
    const [y, m] = today.split('-').map(Number);
    const q = Math.floor((m - 1) / 3);
    const set = (from: string, to: string) => {
      this.from.set(from);
      this.to.set(to < today || from > today ? to : today);
    };
    switch (p) {
      case 'today': return set(today, today);
      case 'yesterday': { const d = todayIn(this.tz(), -1); return set(d, d); }
      case 'last7': return set(todayIn(this.tz(), -6), today);
      case 'last30': return set(todayIn(this.tz(), -29), today);
      case 'thisMonth': return set(iso(y, m, 1), lastDay(y, m));
      case 'lastMonth': return set(iso(y, m - 1, 1), lastDay(y, m - 1));
      case 'thisQuarter': return set(iso(y, q * 3 + 1, 1), lastDay(y, q * 3 + 3));
      case 'lastQuarter': return set(iso(y, q * 3 - 2, 1), lastDay(y, q * 3));
      case 'thisYear': return set(iso(y, 1, 1), iso(y, 12, 31));
      case 'lastYear': return set(iso(y - 1, 1, 1), iso(y - 1, 12, 31));
      case 'thisFy': case 'lastFy': {
        const start = this.fyStartYear() + (p === 'lastFy' ? -1 : 0);
        return set(iso(start, this.fyStart(), 1), iso(start + 1, this.fyStart(), 0));
      }
    }
  }

  setDates(from: string, to: string) {
    this.preset.set('custom');
    this.from.set(from);
    this.to.set(to);
  }

  /** The calendar year the current financial year started in. */
  private fyStartYear(): number {
    const [y, m] = todayIn(this.tz()).split('-').map(Number);
    return m >= this.fyStart() ? y : y - 1;
  }

  private fyLabel(offset: number): string {
    const s = this.fyStart();
    const y = this.fyStartYear() + offset;
    return s === 1 ? String(y) : `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
  }
}
