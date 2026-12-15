import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe } from '@dinecore/ui';
import { TenantFormat } from '../orders/ops-shared';
import { PayrollContext, monthKey } from './payroll-context';

/** Every month of the year: draft / approved / paid, with totals. Opens the pay run. */
@Component({
  selector: 'dc-payroll-runs',
  imports: [RouterLink, IconComponent, MoneyPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="dc-page">
      <header class="p-head">
        <div><h1>Pay runs</h1><p class="dc-muted">One run a month: check it, approve it (payslips are fixed), then pay.</p></div>
        <label class="year"><span class="dc-sr-only">Year</span>
          <select class="dc-select" [value]="ctx.year()" (change)="ctx.year.set(+$any($event.target).value)">
            @for (y of years(); track y) { <option [value]="y">{{ y }}</option> }
          </select></label>
        <a class="dc-btn dc-btn--primary" [routerLink]="['/payroll/runs', ctx.thisMonth()]"><dc-icon name="plus" [size]="16" />This month</a>
      </header>
      @if (ctx.error()) { <p class="dc-alert" role="alert">{{ ctx.error() }}</p> }

      <div class="dc-card dc-card--flush" [class.dim]="ctx.loading()">
        <div class="dc-table-wrap">
          <table class="dc-table">
            <thead><tr>
              <th scope="col">Month</th><th scope="col">Status</th><th scope="col" class="num">People</th><th scope="col" class="num">Gross</th>
              <th scope="col" class="num">Taken off</th><th scope="col" class="num">Net pay</th><th scope="col">Paid on</th>
              <th scope="col"><span class="dc-sr-only">Open</span></th>
            </tr></thead>
            <tbody>
              @for (m of months(); track m.period) {
                <tr>
                  <td><strong>{{ m.label }}</strong>@if (m.current) { <small class="dc-faint"> · this month</small> }</td>
                  <td>
                    @switch (m.status) {
                      @case ('draft') { <span class="dc-badge" [class.dc-badge--info]="m.ended">{{ m.ended ? 'To approve' : 'In progress' }}</span> }
                      @case ('approved') { <span class="dc-badge dc-badge--warning">Approved · to pay</span> }
                      @case ('paid') { <span class="dc-badge dc-badge--success">Paid</span> }
                    }
                  </td>
                  <td class="num">{{ m.people }}</td>
                  <td class="num">{{ minor(m.gross) | money: fmt.currency() : fmt.locale() }}</td>
                  <td class="num">{{ minor(m.deductions) + minor(m.advances) | money: fmt.currency() : fmt.locale() }}</td>
                  <td class="num net">{{ minor(m.net) | money: fmt.currency() : fmt.locale() }}</td>
                  <td>{{ m.paidOn ?? '—' }}</td>
                  <td class="act"><a class="dc-btn dc-btn--sm" [routerLink]="['/payroll/runs', key(m.period)]">
                    {{ m.status === 'paid' ? 'Payslips' : m.status === 'approved' ? 'Pay' : 'Open' }}<dc-icon name="chevronRight" [size]="14" /></a></td>
                </tr>
              } @empty {
                <tr><td colspan="8"><div class="dc-empty"><span class="icon"><dc-icon name="calendar" [size]="36" /></span><strong>No pay runs this year</strong></div></td></tr>
              }
            </tbody>
          </table>
        </div>
      </div>
    </section>
  `,
  styles: `
    .p-head { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-bottom: var(--dc-space-4);
      > div { flex: 1 1 260px; } h1 { font-size: var(--dc-text-xl); } p { margin: 2px 0 0; }
      .dc-btn, .dc-select { min-height: 44px; } }
    .net { font-weight: 800; }
    .act { text-align: right; .dc-btn { min-height: 40px; } }
    .dim { opacity: 0.6; }
  `,
})
export class PayrollRunsPage {
  protected readonly ctx = inject(PayrollContext);
  protected readonly fmt = inject(TenantFormat);
  protected readonly minor = toMinor;
  protected readonly key = monthKey;
  protected readonly months = computed(() => [...(this.ctx.overview()?.months ?? [])].reverse());
  protected readonly years = computed(() => [0, 1, 2, 3].map((n) => this.ctx.thisYear() - n));

  constructor() {
    void this.fmt.load();
  }
}
