import { HttpClient, HttpParams } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe } from '@dinecore/ui';
import { API_URL, AuthStore, BranchStore } from '@dinecore/web-core';
import { TenantFormat } from '../orders/ops-shared';
import { money } from '../dashboard/shared/format';
import { ColumnChartComponent, type ChartPoint } from '../dashboard/shared/charts';
import { PayrollContext, monthKey } from './payroll-context';
import { shiftMonth, type Payroll } from './payroll-shared';

/** Payroll home: the pay run that needs attention, this month's summaries, the year's cost and a to-do list. */
@Component({
  selector: 'dc-payroll-home',
  imports: [RouterLink, IconComponent, MoneyPipe, ColumnChartComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './payroll-home.page.html',
  styleUrl: './payroll-home.page.scss',
})
export class PayrollHomePage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly auth = inject(AuthStore);
  private readonly branches = inject(BranchStore);
  protected readonly ctx = inject(PayrollContext);
  protected readonly fmt = inject(TenantFormat);
  protected readonly minor = toMinor;
  protected readonly key = monthKey;

  protected readonly firstName = computed(() => (this.auth.user()?.fullName ?? '').split(/\s+/)[0]);

  /** The month to act on: oldest approved-not-paid, else oldest ended-not-approved, else this month. */
  protected readonly focus = computed(() => {
    const t = this.ctx.overview()?.todo;
    return t?.toPay[0] ? monthKey(t.toPay[0].period) : t?.toApprove[0] ? monthKey(t.toApprove[0].period) : this.ctx.thisMonth();
  });
  protected readonly run = signal<Payroll | null>(null);

  /** Deduction summary: this month or the previous one. */
  protected readonly sumMonth = signal<'this' | 'last'>('this');
  protected readonly sumPeriod = computed(() => this.sumMonth() === 'this' ? this.ctx.thisMonth() : shiftMonth(this.ctx.thisMonth(), -1));
  protected readonly sum = signal<Payroll | null>(null);
  protected readonly extras = computed(() => (this.sum()?.people ?? []).reduce((t, r) =>
    t + toMinor(r.commission) + toMinor(r.ratingBonus) + toMinor(r.bonuses) + toMinor(r.leavePay), 0));

  protected readonly yearTotals = computed(() => (this.ctx.overview()?.months ?? []).reduce((t, m) => ({
    net: t.net + toMinor(m.net), gross: t.gross + toMinor(m.gross), off: t.off + toMinor(m.deductions) + toMinor(m.advances),
  }), { net: 0, gross: 0, off: 0 }));
  protected readonly points = computed<ChartPoint[]>(() => (this.ctx.overview()?.months ?? []).map((m) => ({
    label: m.label.slice(0, 3), title: `${m.label}${m.status === 'draft' ? ' · draft' : m.status === 'paid' ? ' · paid' : ' · approved'}`,
    value: toMinor(m.net) / 100,
    detail: `Net ${this.money(m.net)} · gross ${this.money(m.gross)} · ${m.people} ${m.people === 1 ? 'person' : 'people'}`,
  })));
  protected readonly years = computed(() => [this.ctx.thisYear(), this.ctx.thisYear() - 1, this.ctx.thisYear() - 2]);

  protected readonly todoEmpty = computed(() => {
    const o = this.ctx.overview();
    return !!o && !o.todo.pendingLeave && !o.todo.toApprove.length && !o.todo.toPay.length && !o.staff.withoutPay;
  });

  constructor() {
    void this.fmt.load();
    effect(() => {
      const p = this.focus();
      this.ctx.overview();
      untracked(() => void this.fetch(p).then((d) => this.run.set(d)));
    });
    effect(() => {
      const p = this.sumPeriod();
      this.ctx.overview();
      untracked(() => void this.fetch(p).then((d) => this.sum.set(d)));
    });
  }

  private async fetch(period: string): Promise<Payroll | null> {
    const b = this.branches.currentId();
    if (!b) return null;
    try {
      return await firstValueFrom(this.http.get<Payroll>(`${this.api}/api/v1/branches/${b}/payroll`, { params: new HttpParams().set('period', period) }));
    } catch {
      return null;   // e.g. a month before the branch opened: the card just shows nothing
    }
  }

  protected money(v: string | number) {
    return money(v, this.fmt.currency(), this.fmt.locale());
  }
  protected readonly axis = (v: number) => money(v, this.fmt.currency(), this.fmt.locale());

  /** Last day of a "2026-12" month, e.g. "31 Dec 2026". */
  protected payDay(period: string) {
    const [y, m] = period.split('-').map(Number);
    return new Intl.DateTimeFormat(this.fmt.locale(), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
      .format(new Date(Date.UTC(y, m, 0)));
  }
  protected date(day: string) {
    return new Intl.DateTimeFormat(this.fmt.locale(), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
      .format(new Date(`${day.slice(0, 10)}T00:00:00Z`));
  }
  protected setYear(v: string) {
    this.ctx.year.set(Number(v));
  }
}
