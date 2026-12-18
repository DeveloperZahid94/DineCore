import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import type { PnlReport } from '@dinecore/contracts';
import { ReportFrameComponent } from './report-frame.component';
import { AmountPipe, CountPipe, useReport } from './use-report';
import { downloadReportCsv, isNegative, monthLabel } from './report-util';

type View = 'statement' | 'months';

@Component({
  selector: 'dc-report-pnl',
  imports: [ReportFrameComponent, AmountPipe, CountPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-report-frame title="Profit & loss" [head]="r.data()?.head ?? null" [loading]="r.loading()" [error]="r.error()" (csv)="csv()">
      <label filters class="dc-field"><span>Show</span>
        <select class="dc-select" (change)="view.set($any($event.target).value)">
          <option value="statement" [selected]="view() === 'statement'">Statement</option>
          <option value="months" [selected]="view() === 'months'">Month by month</option>
        </select></label>

      @if (r.data(); as d) {
        <div class="rpt-table-wrap">
          @if (view() === 'statement') {
            <table>
              <thead><tr><th scope="col">Line</th><th scope="col" class="num">Amount</th></tr></thead>
              <tbody>
                <tr class="sub"><td>Income</td><td></td></tr>
                <tr class="indent"><td>Net sales (tax left out) · {{ d.income.bills | cnt }} bills</td><td class="num">{{ d.income.netSales | amt }}</td></tr>
                <tr class="indent"><td>Service charges</td><td class="num">{{ d.income.serviceCharges | amt }}</td></tr>
                <tr class="total"><td>Total income</td><td class="num">{{ d.income.total | amt }}</td></tr>
                @if (d.expenses; as e) {
                  <tr class="sub"><td>Expenses</td><td></td></tr>
                  @for (c of e.byCategory; track c.name) {
                    <tr class="indent"><td>{{ c.name }}</td><td class="num">{{ c.amount | amt }}</td></tr>
                  }
                  <tr class="total"><td>Total expenses</td><td class="num">{{ e.total | amt }}</td></tr>
                  <tr class="total"><td>{{ neg(d.netProfit) ? 'Net loss' : 'Net profit' }}</td>
                    <td class="num" [class.neg]="neg(d.netProfit)">{{ d.netProfit | amt }}</td></tr>
                }
                <tr class="sub"><td>Not income</td><td></td></tr>
                <tr class="indent"><td>Tax collected (owed to the tax office)</td><td class="num">{{ d.income.taxCollected | amt }}</td></tr>
                @if (d.salariesNotPaid && d.salariesNotPaid !== '0' && d.salariesNotPaid !== '0.00') {
                  <tr class="indent"><td>Salaries approved, not paid yet</td><td class="num">{{ d.salariesNotPaid | amt }}</td></tr>
                }
              </tbody>
            </table>
          } @else {
            <table>
              <thead><tr><th scope="col">Month</th><th scope="col" class="num">Income</th>
                @if (d.expensesIncluded) { <th scope="col" class="num">Expenses</th><th scope="col" class="num">Profit</th> }</tr></thead>
              <tbody>
                @for (m of d.months; track m.month) {
                  <tr><td>{{ month(m.month) }}</td><td class="num">{{ m.income | amt }}</td>
                    @if (d.expensesIncluded) { <td class="num">{{ m.expenses | amt }}</td><td class="num" [class.neg]="neg(m.profit)">{{ m.profit | amt }}</td> }</tr>
                }
              </tbody>
              <tfoot><tr><td>Total</td><td class="num">{{ d.income.total | amt }}</td>
                @if (d.expenses) { <td class="num">{{ d.expenses.total | amt }}</td><td class="num" [class.neg]="neg(d.netProfit)">{{ d.netProfit | amt }}</td> }</tr></tfoot>
            </table>
          }
        </div>
      }
    </dc-report-frame>
  `,
})
export class PnlReportPage {
  protected readonly r = useReport<PnlReport>('profit-loss');
  protected readonly view = signal<View>('statement');
  protected readonly neg = isNegative;
  protected readonly month = monthLabel;

  protected csv() {
    const d = this.r.data();
    if (!d) return;
    if (this.view() === 'months') {
      downloadReportCsv('profit-and-loss-by-month', 'Profit & loss by month', d.head, [{
        headers: d.expensesIncluded ? ['Month', 'Income', 'Expenses', 'Profit'] : ['Month', 'Income'],
        rows: [...d.months.map((m) => (d.expensesIncluded ? [m.month.slice(0, 7), m.income, m.expenses, m.profit] : [m.month.slice(0, 7), m.income])),
               d.expensesIncluded ? ['Total', d.income.total, d.expenses?.total, d.netProfit] : ['Total', d.income.total]],
      }]);
      return;
    }
    const rows: unknown[][] = [
      ['Income', ''], [`Net sales (tax left out), ${d.income.bills} bills`, d.income.netSales], ['Service charges', d.income.serviceCharges],
      ['Total income', d.income.total],
    ];
    if (d.expenses) {
      rows.push(['Expenses', ''], ...d.expenses.byCategory.map((c) => [c.name, c.amount]), ['Total expenses', d.expenses.total],
        [isNegative(d.netProfit) ? 'Net loss' : 'Net profit', d.netProfit]);
    }
    rows.push(['Not income', ''], ['Tax collected (owed to the tax office)', d.income.taxCollected]);
    if (d.salariesNotPaid && Number(d.salariesNotPaid)) rows.push(['Salaries approved, not paid yet', d.salariesNotPaid]);
    downloadReportCsv('profit-and-loss', 'Profit & loss', d.head, [{ headers: ['Line', 'Amount'], rows }]);
  }
}
