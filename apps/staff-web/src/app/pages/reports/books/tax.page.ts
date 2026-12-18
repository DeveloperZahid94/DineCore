import { ChangeDetectionStrategy, Component, computed } from '@angular/core';
import type { TaxReport } from '@dinecore/contracts';
import { ReportFrameComponent } from './report-frame.component';
import { AmountPipe, CountPipe, useReport } from './use-report';
import { downloadReportCsv, monthLabel } from './report-util';

@Component({
  selector: 'dc-report-tax',
  imports: [ReportFrameComponent, AmountPipe, CountPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-report-frame title="Tax" description="Every tax and charge as printed on paid bills, month by month: what you file for sales tax."
                     [head]="r.data()?.head ?? null" [loading]="r.loading()" [error]="r.error()" (csv)="csv()">
      @if (r.data(); as d) {
        @if (!d.head.taxNumber) {
          <p class="rpt-note no-print">Add your tax registration number in Settings → Taxes, so it prints on this report and on bills.</p>
        }
        <div class="rpt-summary">
          <div><span>Taxable sales</span><strong>{{ d.totals.netSales | amt }}</strong></div>
          <div><span>Tax collected</span><strong>{{ d.totals.tax | amt }}</strong></div>
          <div><span>Service charges</span><strong>{{ d.totals.serviceCharges | amt }}</strong></div>
          <div><span>Bills</span><strong>{{ d.totals.bills | cnt }}</strong></div>
        </div>

        <h2>Taxes and charges</h2>
        <div class="rpt-table-wrap">
          <table>
            <thead><tr><th scope="col">Line</th><th scope="col">Type</th><th scope="col" class="num">Rate</th><th scope="col" class="num">Bills</th>
              <th scope="col" class="num">Amount</th></tr></thead>
            <tbody>
              @for (l of d.lines; track l.kind + l.label) {
                <tr><td>{{ l.name }}</td><td>{{ l.kind === 'tax' ? (l.included ? 'Tax (inside menu prices)' : 'Tax (added)') : 'Charge' }}</td>
                  <td class="num">{{ rate(l.rate) }}%</td><td class="num">{{ l.bills | cnt }}</td><td class="num">{{ l.amount | amt }}</td></tr>
              } @empty { <tr><td colspan="5" class="rpt-empty">No taxes or charges on bills in this period.</td></tr> }
            </tbody>
          </table>
        </div>

        <h2>Month by month</h2>
        <div class="rpt-table-wrap">
          <table>
            <thead><tr><th scope="col">Month</th><th scope="col" class="num">Bills</th><th scope="col" class="num">Taxable sales</th>
              @for (c of columns(); track c) { <th scope="col" class="num">{{ c }}</th> }
              <th scope="col" class="num">Total tax</th><th scope="col" class="num">Service charges</th><th scope="col" class="num">Bill total</th></tr></thead>
            <tbody>
              @for (m of d.months; track m.month) {
                <tr><td>{{ month(m.month) }}</td><td class="num">{{ m.bills | cnt }}</td><td class="num">{{ m.netSales | amt }}</td>
                  @for (c of columns(); track c) { <td class="num">{{ (m.byTax[c] ?? 0) | amt }}</td> }
                  <td class="num">{{ m.tax | amt }}</td><td class="num">{{ m.serviceCharges | amt }}</td><td class="num">{{ m.total | amt }}</td></tr>
              } @empty { <tr><td [attr.colspan]="6 + columns().length" class="rpt-empty">No paid bills in this period.</td></tr> }
            </tbody>
            <tfoot><tr><td>Total</td><td class="num">{{ d.totals.bills | cnt }}</td><td class="num">{{ d.totals.netSales | amt }}</td>
              @for (c of columns(); track c) { <td class="num">{{ lineTotal(c) | amt }}</td> }
              <td class="num">{{ d.totals.tax | amt }}</td><td class="num">{{ d.totals.serviceCharges | amt }}</td><td class="num">{{ d.totals.total | amt }}</td></tr></tfoot>
          </table>
        </div>
        <p class="rpt-note">Taxable sales = bill totals less service charges and tax. If a tax also applies to service charges, it is included in that tax's amount.</p>
      }
    </dc-report-frame>
  `,
})
export class TaxReportPage {
  protected readonly r = useReport<TaxReport>('tax');
  protected readonly month = monthLabel;
  /** One column per tax line ("GST 16%"), in the order they appear. */
  protected readonly columns = computed(() => (this.r.data()?.lines ?? []).filter((l) => l.kind === 'tax').map((l) => l.label));

  protected rate(r: string) {
    return r.includes('.') ? r.replace(/0+$/, '').replace(/\.$/, '') : r;
  }

  /** The database's own total for a tax line (not re-added here). */
  protected lineTotal(label: string) {
    return this.r.data()?.lines.find((l) => l.label === label && l.kind === 'tax')?.amount ?? '0';
  }

  protected csv() {
    const d = this.r.data();
    if (!d) return;
    const cols = this.columns();
    downloadReportCsv('tax', 'Tax', d.head, [
      { title: 'Taxes and charges', headers: ['Line', 'Type', 'Rate %', 'Bills', 'Amount'],
        rows: d.lines.map((l) => [l.name, l.kind === 'tax' ? (l.included ? 'Tax (inside menu prices)' : 'Tax (added)') : 'Charge', this.rate(l.rate), l.bills, l.amount]) },
      { title: 'Month by month', headers: ['Month', 'Bills', 'Taxable sales', ...cols, 'Total tax', 'Service charges', 'Bill total'],
        rows: [...d.months.map((m) => [m.month.slice(0, 7), m.bills, m.netSales, ...cols.map((c) => m.byTax[c] ?? '0.00'), m.tax, m.serviceCharges, m.total]),
               ['Total', d.totals.bills, d.totals.netSales, ...cols.map((c) => this.lineTotal(c)), d.totals.tax, d.totals.serviceCharges, d.totals.total]] },
    ]);
  }
}
