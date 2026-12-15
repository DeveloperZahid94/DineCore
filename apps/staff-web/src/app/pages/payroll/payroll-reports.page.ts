import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe } from '@dinecore/ui';
import { TenantFormat } from '../orders/ops-shared';
import { money } from '../dashboard/shared/format';
import { downloadCsv } from '../dashboard/shared/csv';
import { ColumnChartComponent, type ChartPoint } from '../dashboard/shared/charts';
import { PayrollContext } from './payroll-context';

/** Payroll cost over a year: month by month, with the split and a CSV. */
@Component({
  selector: 'dc-payroll-reports',
  imports: [IconComponent, MoneyPipe, ColumnChartComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="dc-page">
      <header class="p-head">
        <div><h1>Payroll reports</h1><p class="dc-muted">What staff cost each month. Months not approved yet are worked out live.</p></div>
        <select class="dc-select" aria-label="Year" [value]="ctx.year()" (change)="ctx.year.set(+$any($event.target).value)">
          @for (y of years(); track y) { <option [value]="y">{{ y }}</option> }
        </select>
        <button type="button" class="dc-btn" (click)="csv()" [disabled]="!months().length"><dc-icon name="download" [size]="15" />CSV</button>
      </header>

      <div class="tiles" [class.dim]="ctx.loading()">
        <div class="tile"><span>Gross pay</span><strong>{{ t().gross | money: fmt.currency() : fmt.locale() }}</strong><small>basic + overtime + extras</small></div>
        <div class="tile ext"><span>Extras</span><strong>{{ t().extras | money: fmt.currency() : fmt.locale() }}</strong><small>commission, 5★, bonuses, paid leave</small></div>
        <div class="tile off"><span>Taken off</span><strong>{{ t().off | money: fmt.currency() : fmt.locale() }}</strong><small>deductions + advances</small></div>
        <div class="tile net"><span>Net pay</span><strong>{{ t().net | money: fmt.currency() : fmt.locale() }}</strong><small>{{ t().paid | money: fmt.currency() : fmt.locale() }} paid out</small></div>
      </div>

      <div class="dc-card chart">
        <h2>Gross pay by month</h2>
        <dc-column-chart [points]="points()" ariaLabel="Gross pay per month" labelHeader="Month" valueHeader="Gross pay" [format]="axis" emptyText="No payroll this year yet." />
      </div>

      <div class="dc-card dc-card--flush">
        <div class="dc-table-wrap">
          <table class="dc-table">
            <thead><tr>
              <th scope="col">Month</th><th scope="col" class="num">People</th><th scope="col" class="num">Basic + overtime</th><th scope="col" class="num">Extras</th>
              <th scope="col" class="num">Gross</th><th scope="col" class="num">Deductions</th><th scope="col" class="num">Advances</th><th scope="col" class="num">Net</th><th scope="col">Status</th>
            </tr></thead>
            <tbody>
              @for (m of months(); track m.period) {
                <tr>
                  <td><strong>{{ m.label }}</strong></td><td class="num">{{ m.people }}</td>
                  <td class="num">{{ minor(m.basic) | money: fmt.currency() : fmt.locale() }}</td>
                  <td class="num">{{ minor(m.extras) | money: fmt.currency() : fmt.locale() }}</td>
                  <td class="num">{{ minor(m.gross) | money: fmt.currency() : fmt.locale() }}</td>
                  <td class="num">{{ minor(m.deductions) | money: fmt.currency() : fmt.locale() }}</td>
                  <td class="num">{{ minor(m.advances) | money: fmt.currency() : fmt.locale() }}</td>
                  <td class="num b">{{ minor(m.net) | money: fmt.currency() : fmt.locale() }}</td>
                  <td><span class="dc-badge" [class.dc-badge--success]="m.status === 'paid'" [class.dc-badge--warning]="m.status === 'approved'">{{ status(m.status, m.ended) }}</span></td>
                </tr>
              } @empty {
                <tr><td colspan="9" class="dc-faint">No payroll this year.</td></tr>
              }
            </tbody>
            @if (months().length) {
              <tfoot><tr>
                <th scope="row">Total</th><td></td>
                <td class="num">{{ t().basic | money: fmt.currency() : fmt.locale() }}</td><td class="num">{{ t().extras | money: fmt.currency() : fmt.locale() }}</td>
                <td class="num">{{ t().gross | money: fmt.currency() : fmt.locale() }}</td><td class="num">{{ t().deductions | money: fmt.currency() : fmt.locale() }}</td>
                <td class="num">{{ t().advances | money: fmt.currency() : fmt.locale() }}</td><td class="num b">{{ t().net | money: fmt.currency() : fmt.locale() }}</td><td></td>
              </tr></tfoot>
            }
          </table>
        </div>
      </div>
    </section>
  `,
  styles: `
    .p-head { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-bottom: var(--dc-space-4);
      > div { flex: 1 1 280px; } h1 { font-size: var(--dc-text-xl); } p { margin: 2px 0 0; } .dc-btn, .dc-select { min-height: 44px; } .dc-select { width: auto; } }
    .tiles { display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); margin-bottom: var(--dc-space-4); }
    .tile { --c: var(--dc-text); display: flex; flex-direction: column; gap: 2px; padding: 12px 16px; border-radius: var(--dc-radius-md);
      border: 1px solid var(--dc-border); background: var(--dc-glass); box-shadow: var(--dc-highlight);
      span { font-size: 0.68rem; font-weight: 800; letter-spacing: 0.1em; text-transform: uppercase; color: var(--dc-text-faint); }
      strong { font: 600 var(--dc-text-xl) / 1.2 var(--dc-font-display); color: var(--c); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
      small { font-size: var(--dc-text-xs); color: var(--dc-text-muted); }
      &.ext { --c: var(--dc-success); } &.off { --c: var(--dc-warning); } &.net { --c: var(--dc-brand-2); } }
    .chart { padding: var(--dc-space-4) var(--dc-space-5); margin-bottom: var(--dc-space-4); h2 { font-size: var(--dc-text-md); margin-bottom: var(--dc-space-3); } }
    .b { font-weight: 800; }
    tfoot th, tfoot td { font-weight: 800; border-top: 1px solid var(--dc-border-strong); }
    .dim { opacity: 0.6; }
  `,
})
export class PayrollReportsPage {
  protected readonly ctx = inject(PayrollContext);
  protected readonly fmt = inject(TenantFormat);
  protected readonly minor = toMinor;
  protected readonly months = computed(() => this.ctx.overview()?.months ?? []);
  protected readonly years = computed(() => [0, 1, 2, 3].map((n) => this.ctx.thisYear() - n));
  protected readonly t = computed(() => this.months().reduce((t, m) => ({
    basic: t.basic + toMinor(m.basic), extras: t.extras + toMinor(m.extras), gross: t.gross + toMinor(m.gross),
    deductions: t.deductions + toMinor(m.deductions), advances: t.advances + toMinor(m.advances), net: t.net + toMinor(m.net),
    off: t.off + toMinor(m.deductions) + toMinor(m.advances), paid: t.paid + (m.status === 'paid' ? toMinor(m.net) : 0),
  }), { basic: 0, extras: 0, gross: 0, deductions: 0, advances: 0, net: 0, off: 0, paid: 0 }));
  protected readonly points = computed<ChartPoint[]>(() => this.months().map((m) => ({
    label: m.label.slice(0, 3), title: m.label, value: toMinor(m.gross) / 100,
    detail: `Gross ${this.axis(m.gross)} · net ${this.axis(m.net)}`,
  })));
  protected readonly axis = (v: number | string) => money(v, this.fmt.currency(), this.fmt.locale());

  constructor() {
    void this.fmt.load();
  }

  protected status(s: string, ended: boolean) {
    return s === 'paid' ? 'Paid' : s === 'approved' ? 'Approved' : ended ? 'Not approved' : 'In progress';
  }

  protected csv() {
    downloadCsv(`dinecore-payroll-${this.ctx.year()}.csv`,
      ['Month', 'People', 'Basic + overtime', 'Extras', 'Gross', 'Deductions', 'Advances', 'Net', 'Status'],
      this.months().map((m) => [m.label, m.people, m.basic, m.extras, m.gross, m.deductions, m.advances, m.net, this.status(m.status, m.ended)]));
  }
}
