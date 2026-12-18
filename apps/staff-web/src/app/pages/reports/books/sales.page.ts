import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import type { SalesBook } from '@dinecore/contracts';
import { PagesComponent, paged } from '@dinecore/ui';
import { ReportFrameComponent } from './report-frame.component';
import { AmountPipe, CountPipe, useReport } from './use-report';
import { METHOD_LABEL, dayLabel, downloadReportCsv } from './report-util';

@Component({
  selector: 'dc-report-sales',
  imports: [ReportFrameComponent, AmountPipe, CountPipe, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-report-frame title="Sales" description="Paid bills day by day: sales without tax, service charges, tax and the bill total."
                     [head]="r.data()?.head ?? null" [loading]="r.loading()" [error]="r.error()" (csv)="csv()"
                     [beforePrint]="showAll" [afterPrint]="showPages">
      @if (r.data(); as d) {
        <div class="rpt-summary">
          <div><span>Bills paid</span><strong>{{ d.totals.bills | cnt }}</strong></div>
          <div><span>Net sales</span><strong>{{ d.totals.netSales | amt }}</strong></div>
          <div><span>Tax</span><strong>{{ d.totals.tax | amt }}</strong></div>
          <div><span>Total</span><strong>{{ d.totals.total | amt }}</strong></div>
          <div><span>Average bill</span><strong>{{ d.totals.averageBill | amt }}</strong></div>
        </div>

        <h2>Day by day</h2>
        <div class="rpt-table-wrap">
          <table>
            <thead><tr><th scope="col">Day</th><th scope="col" class="num">Bills</th><th scope="col" class="num">Net sales</th>
              <th scope="col" class="num">Service charges</th><th scope="col" class="num">Tax</th><th scope="col" class="num">Total</th></tr></thead>
            <tbody>
              @for (x of (printing() ? d.days : days.items()); track x.day) {
                <tr><td>{{ day(x.day) }}</td><td class="num">{{ x.bills | cnt }}</td><td class="num">{{ x.netSales | amt }}</td>
                  <td class="num">{{ x.serviceCharges | amt }}</td><td class="num">{{ x.tax | amt }}</td><td class="num">{{ x.total | amt }}</td></tr>
              } @empty { <tr><td colspan="6" class="rpt-empty">No paid bills in this period.</td></tr> }
            </tbody>
            <tfoot><tr><td>Total · {{ d.totals.days | cnt }} days</td><td class="num">{{ d.totals.bills | cnt }}</td><td class="num">{{ d.totals.netSales | amt }}</td>
              <td class="num">{{ d.totals.serviceCharges | amt }}</td><td class="num">{{ d.totals.tax | amt }}</td><td class="num">{{ d.totals.total | amt }}</td></tr></tfoot>
          </table>
          @if (!printing()) { <div class="no-print"><dc-pages [of]="days" label="Day pages" /></div> }
        </div>

        @if (d.byBranch.length > 1) {
          <h2>By branch</h2>
          <div class="rpt-table-wrap">
            <table>
              <thead><tr><th scope="col">Branch</th><th scope="col" class="num">Bills</th><th scope="col" class="num">Net sales</th>
                <th scope="col" class="num">Service charges</th><th scope="col" class="num">Tax</th><th scope="col" class="num">Total</th></tr></thead>
              <tbody>
                @for (b of d.byBranch; track b.branch) {
                  <tr><td>{{ b.branch }}</td><td class="num">{{ b.bills | cnt }}</td><td class="num">{{ b.netSales | amt }}</td>
                    <td class="num">{{ b.serviceCharges | amt }}</td><td class="num">{{ b.tax | amt }}</td><td class="num">{{ b.total | amt }}</td></tr>
                }
              </tbody>
            </table>
          </div>
        }

        <h2>Payments received</h2>
        <div class="rpt-table-wrap">
          <table>
            <thead><tr><th scope="col">Method</th><th scope="col" class="num">Payments</th><th scope="col" class="num">Amount</th>
              <th scope="col" class="num">Reversed</th><th scope="col" class="num">Reversed amount</th></tr></thead>
            <tbody>
              @for (p of d.payments; track p.method) {
                <tr><td>{{ method(p.method) }}</td><td class="num">{{ p.count | cnt }}</td><td class="num">{{ p.amount | amt }}</td>
                  <td class="num">{{ p.reversedCount }}</td><td class="num">{{ p.reversedAmount | amt }}</td></tr>
              } @empty { <tr><td colspan="5" class="rpt-empty">No payments in this period.</td></tr> }
            </tbody>
          </table>
        </div>
        <p class="rpt-note">Voided bills: {{ d.voided.count | cnt }} worth {{ d.voided.amount | amt }} (not sales; listed in the Bill register).
          A reversed payment re-opens its bill, so it is not counted as a sale.</p>
      }
    </dc-report-frame>
  `,
})
export class SalesReportPage {
  protected readonly r = useReport<SalesBook>('sales-book');
  protected readonly days = paged(() => this.r.data()?.days ?? [], () => this.r.data());
  protected readonly printing = signal(false);
  protected readonly showAll = async () => this.printing.set(true);
  protected readonly showPages = () => this.printing.set(false);
  protected readonly day = dayLabel;

  protected method(m: string) {
    return METHOD_LABEL[m] ?? m;
  }

  protected csv() {
    const d = this.r.data();
    if (!d) return;
    downloadReportCsv('sales', 'Sales', d.head, [
      { title: 'Day by day', headers: ['Day', 'Bills', 'Net sales', 'Service charges', 'Tax', 'Total'],
        rows: [...d.days.map((x) => [x.day, x.bills, x.netSales, x.serviceCharges, x.tax, x.total]),
               ['Total', d.totals.bills, d.totals.netSales, d.totals.serviceCharges, d.totals.tax, d.totals.total]] },
      { title: 'By branch', headers: ['Branch', 'Bills', 'Net sales', 'Service charges', 'Tax', 'Total'],
        rows: d.byBranch.map((b) => [b.branch, b.bills, b.netSales, b.serviceCharges, b.tax, b.total]) },
      { title: 'Payments received', headers: ['Method', 'Payments', 'Amount', 'Reversed', 'Reversed amount'],
        rows: d.payments.map((p) => [this.method(p.method), p.count, p.amount, p.reversedCount, p.reversedAmount]) },
      { title: 'Voided bills', headers: ['Bills', 'Amount'], rows: [[d.voided.count, d.voided.amount]] },
    ]);
  }
}
