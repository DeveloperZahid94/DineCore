import { ChangeDetectionStrategy, Component, computed, signal } from '@angular/core';
import { MONEY_ACCOUNT_KIND_LABEL, type SalesBook } from '@dinecore/contracts';
import { PagesComponent, paged } from '@dinecore/ui';
import { ReportFrameComponent } from './report-frame.component';
import { AmountPipe, CountPipe, useReport } from './use-report';
import { dayLabel, downloadReportCsv, monthLabel } from './report-util';

type View = 'day' | 'month' | 'branch' | 'account';
interface Row { label: string; key: string; bills: number; netSales: string; serviceCharges: string; tax: string; total: string }
const HEADING: Record<View, string> = { day: 'Day', month: 'Month', branch: 'Branch', account: 'Account' };

@Component({
  selector: 'dc-report-sales',
  imports: [ReportFrameComponent, AmountPipe, CountPipe, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-report-frame title="Sales" [head]="r.data()?.head ?? null" [loading]="r.loading()" [error]="r.error()" (csv)="csv()"
                     [beforePrint]="showAll" [afterPrint]="showPages">
      <label filters class="dc-field"><span>Show</span>
        <select class="dc-select" (change)="view.set($any($event.target).value)">
          <option value="day" [selected]="view() === 'day'">By day</option>
          <option value="month" [selected]="view() === 'month'">By month</option>
          <option value="branch" [selected]="view() === 'branch'">By branch</option>
          <option value="account" [selected]="view() === 'account'">Payments by account</option>
        </select></label>

      @if (r.data(); as d) {
        <div class="rpt-table-wrap">
          @if (view() === 'account') {
            <table>
              <thead><tr><th scope="col">Account</th><th scope="col">Type</th><th scope="col" class="num">Payments</th><th scope="col" class="num">Amount</th>
                <th scope="col" class="num">Reversed</th><th scope="col" class="num">Reversed amount</th></tr></thead>
              <tbody>
                @for (p of d.byAccount; track p.account) {
                  <tr><td>{{ p.account }}</td><td>{{ kind(p.kind) }}</td><td class="num">{{ p.count | cnt }}</td><td class="num">{{ p.amount | amt }}</td>
                    <td class="num">{{ p.reversedCount | cnt }}</td><td class="num">{{ p.reversedAmount | amt }}</td></tr>
                } @empty { <tr><td colspan="6" class="rpt-empty">No payments in this period.</td></tr> }
              </tbody>
            </table>
          } @else {
            <table>
              <thead><tr><th scope="col">{{ heading() }}</th><th scope="col" class="num">Bills</th><th scope="col" class="num">Net sales</th>
                <th scope="col" class="num">Service charges</th><th scope="col" class="num">Tax</th><th scope="col" class="num">Total</th></tr></thead>
              <tbody>
                @for (x of (printing() ? rows() : list.items()); track x.key) {
                  <tr><td>{{ x.label }}</td><td class="num">{{ x.bills | cnt }}</td><td class="num">{{ x.netSales | amt }}</td>
                    <td class="num">{{ x.serviceCharges | amt }}</td><td class="num">{{ x.tax | amt }}</td><td class="num">{{ x.total | amt }}</td></tr>
                } @empty { <tr><td colspan="6" class="rpt-empty">No paid bills in this period.</td></tr> }
              </tbody>
              <tfoot><tr><td>Total</td><td class="num">{{ d.totals.bills | cnt }}</td><td class="num">{{ d.totals.netSales | amt }}</td>
                <td class="num">{{ d.totals.serviceCharges | amt }}</td><td class="num">{{ d.totals.tax | amt }}</td><td class="num">{{ d.totals.total | amt }}</td></tr></tfoot>
            </table>
            @if (!printing()) { <div class="no-print"><dc-pages [of]="list" label="Pages" /></div> }
          }
        </div>
      }
    </dc-report-frame>
  `,
})
export class SalesReportPage {
  protected readonly r = useReport<SalesBook>('sales-book');
  protected readonly view = signal<View>('day');
  protected readonly heading = computed(() => HEADING[this.view()]);
  /** key: what goes in the CSV; label: what is shown. */
  protected readonly rows = computed<Row[]>(() => {
    const d = this.r.data();
    if (!d) return [];
    switch (this.view()) {
      case 'month': return d.months.map((m) => ({ ...m, key: m.month.slice(0, 7), label: monthLabel(m.month) }));
      case 'branch': return d.byBranch.map((b) => ({ ...b, key: b.branch, label: b.branch }));
      default: return d.days.map((x) => ({ ...x, key: x.day, label: dayLabel(x.day) }));
    }
  });
  protected readonly list = paged(() => this.rows(), () => [this.r.data(), this.view()]);
  protected readonly printing = signal(false);
  protected readonly showAll = async () => this.printing.set(true);
  protected readonly showPages = () => this.printing.set(false);

  protected kind(k: string) {
    return MONEY_ACCOUNT_KIND_LABEL[k as keyof typeof MONEY_ACCOUNT_KIND_LABEL] ?? k;
  }

  protected csv() {
    const d = this.r.data();
    if (!d) return;
    if (this.view() === 'account') {
      downloadReportCsv('payments-by-account', 'Payments by account', d.head, [{
        headers: ['Account', 'Type', 'Payments', 'Amount', 'Reversed', 'Reversed amount'],
        rows: d.byAccount.map((p) => [p.account, this.kind(p.kind), p.count, p.amount, p.reversedCount, p.reversedAmount]),
      }]);
      return;
    }
    downloadReportCsv(`sales-by-${this.view()}`, `Sales by ${this.view()}`, d.head, [{
      headers: [this.heading(), 'Bills', 'Net sales', 'Service charges', 'Tax', 'Total'],
      rows: [...this.rows().map((x) => [x.key, x.bills, x.netSales, x.serviceCharges, x.tax, x.total]),
             ['Total', d.totals.bills, d.totals.netSales, d.totals.serviceCharges, d.totals.tax, d.totals.total]],
    }]);
  }
}
