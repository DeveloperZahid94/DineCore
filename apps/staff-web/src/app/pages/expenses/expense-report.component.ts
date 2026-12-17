import { HttpClient, HttpParams } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { fromMinor, toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe, PagesComponent, paged } from '@dinecore/ui';
import { API_URL, BranchStore } from '@dinecore/web-core';
import { opsError } from '../orders/ops-shared';
import { todayIn, money } from '../dashboard/shared/format';
import { downloadCsv } from '../dashboard/shared/csv';
import { BarListComponent, ColumnChartComponent, type BarRow, type ChartPoint } from '../dashboard/shared/charts';
import { METHODS } from './expense-shared';

interface Report {
  from: string; to: string; spent: string; count: number; onCredit: string; previousSpent: string; paidOut: string; advancesGiven: string;
  byMethod: Record<string, string>; owedNow: string; advanceNow: string; overdue: { count: number; amount: string }; sales: string | null;
  byCategory: { name: string; amount: string; count: number }[];
  bySupplier: { id: string; name: string; spent: string; paid: string; owed: string; advance: string }[];
  daily: { day: string; spent: string; paid: string }[];
}
type Preset = 'today' | '7d' | '30d' | 'month' | 'lastMonth' | 'custom';

/** Where the money went: by category, supplier, method and day, with what is still owed. */
@Component({
  selector: 'dc-expense-report',
  imports: [FormsModule, IconComponent, MoneyPipe, ColumnChartComponent, BarListComponent, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './expense-report.component.html',
  styleUrl: './expense-report.component.scss',
})
export class ExpenseReportComponent {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  protected readonly branches = inject(BranchStore);

  readonly tz = input('UTC');
  readonly currency = input('PKR');
  readonly locale = input('en');
  readonly refresh = input(0);

  protected readonly minor = toMinor;
  protected readonly methods = METHODS;
  protected readonly preset = signal<Preset>('month');
  protected readonly from = signal('');
  protected readonly to = signal('');
  protected readonly branchId = signal<string>('current');
  protected readonly report = signal<Report | null>(null);
  protected readonly suppliers = paged(() => this.report()?.bySupplier, () => this.branchId());
  protected readonly loading = signal(false);
  protected readonly error = signal('');
  private seq = 0;

  protected readonly fmt = (v: string | number) => money(v, this.currency(), this.locale());

  protected readonly dailyPoints = computed<ChartPoint[]>(() => (this.report()?.daily ?? []).map((d) => ({
    label: d.day.slice(8), title: d.day, value: toMinor(d.spent) / 100,
    detail: `Spent ${this.fmt(d.spent)} · paid out ${this.fmt(d.paid)}`,
  })));
  protected readonly categoryRows = computed<BarRow[]>(() => {
    const r = this.report();
    const total = r ? toMinor(r.spent) : 0;
    return (r?.byCategory ?? []).map((c) => ({
      label: c.name, value: toMinor(c.amount), display: this.fmt(c.amount),
      detail: `${c.count} expense${c.count === 1 ? '' : 's'} · ${total ? Math.round((toMinor(c.amount) / total) * 100) : 0}%`,
    }));
  });
  protected readonly change = computed(() => {
    const r = this.report();
    if (!r) return null;
    const now = toMinor(r.spent);
    const before = toMinor(r.previousSpent);
    if (!before) return null;
    return Math.round(((now - before) / before) * 100);
  });
  /** Sales minus what was spent (only for people who can see sales). */
  protected readonly net = computed(() => {
    const r = this.report();
    if (!r || r.sales === null) return null;
    return toMinor(r.sales) - toMinor(r.spent);
  });
  /** Suppliers still waiting for money, most owed first. */
  protected readonly owing = computed(() => (this.report()?.bySupplier ?? []).filter((x) => toMinor(x.owed) > 0));
  /** "Cash 11,850 · Bank 2,000" — only methods actually used. */
  protected readonly methodLine = computed(() => {
    const r = this.report();
    if (!r) return '';
    return this.methods.filter((m) => toMinor(r.byMethod[m.code] ?? '0') > 0)
      .map((m) => `${m.label} ${this.fmt(r.byMethod[m.code])}`).join(' · ');
  });
  protected readonly showDetails = signal(false);

  constructor() {
    effect(() => {
      this.branches.currentId();
      this.refresh();
      untracked(() => {
        if (!this.from()) this.applyPreset('month');
        else void this.run();
      });
    });
  }

  protected applyPreset(p: Preset) {
    const tz = this.tz();
    const today = todayIn(tz);
    this.preset.set(p);
    if (p === 'custom') return;
    if (p === 'today') this.setRange(today, today);
    if (p === '7d') this.setRange(todayIn(tz, -6), today);
    if (p === '30d') this.setRange(todayIn(tz, -29), today);
    if (p === 'month') this.setRange(`${today.slice(0, 8)}01`, today);
    if (p === 'lastMonth') {
      const first = new Date(`${today.slice(0, 8)}01T00:00:00Z`);
      const lastDay = new Date(first.getTime() - 86_400_000);
      this.setRange(`${lastDay.toISOString().slice(0, 8)}01`, lastDay.toISOString().slice(0, 10));
    }
    void this.run();
  }

  protected customRange(from: string, to: string) {
    this.preset.set('custom');
    if (from) this.from.set(from);
    if (to) this.to.set(to);
    if (this.from() <= this.to()) void this.run();
    else this.error.set('Choose a start date on or before the end date.');
  }

  private setRange(from: string, to: string) {
    this.from.set(from);
    this.to.set(to);
  }

  async run() {
    const current = this.branches.currentId();
    if (!current || !this.from()) return;
    const seq = ++this.seq;
    this.loading.set(true);
    this.error.set('');
    let params = new HttpParams().set('from', this.from()).set('to', this.to());
    const b = this.branchId();
    if (b === 'current') params = params.set('branchId', current);
    else if (b) params = params.set('branchId', b);
    try {
      const r = await firstValueFrom(this.http.get<Report>(`${this.api}/api/v1/expense-report`, { params }));
      if (seq === this.seq) this.report.set(r);
    } catch (err) {
      if (seq === this.seq) this.error.set(opsError(err));
    } finally {
      if (seq === this.seq) this.loading.set(false);
    }
  }

  protected abs(n: number) {
    return fromMinor(Math.abs(n));
  }

  protected exportCsv() {
    const r = this.report();
    if (!r) return;
    const rows: unknown[][] = [
      ['Summary', 'Spent', r.spent], ['Summary', 'Expenses', r.count], ['Summary', 'Paid out', r.paidOut],
      ['Summary', 'Advances given', r.advancesGiven], ['Summary', 'Owed now', r.owedNow], ['Summary', 'Advance held now', r.advanceNow],
      ...(r.sales !== null ? [['Summary', 'Sales', r.sales]] : []),
      ...this.methods.map((m) => ['Paid by', m.label, r.byMethod[m.code] ?? '0']),
      ...r.byCategory.map((c) => ['Category', c.name, c.amount, c.count]),
      ...r.bySupplier.map((s) => ['Supplier', s.name, s.spent, s.paid, s.owed, s.advance]),
      ...r.daily.map((d) => ['Day', d.day, d.spent, d.paid]),
    ];
    downloadCsv(`dinecore-expenses-${r.from}_to_${r.to}.csv`, ['Section', 'Name', 'Amount', 'Paid / count', 'Owed', 'Advance'], rows);
  }
}
