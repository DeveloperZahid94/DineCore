import { ChangeDetectionStrategy, Component } from '@angular/core';
import type { PnlReport } from '@dinecore/contracts';
import { ReportFrameComponent } from './report-frame.component';
import { AmountPipe, CountPipe, useReport } from './use-report';
import { downloadReportCsv, isNegative, monthLabel } from './report-util';

@Component({
  selector: 'dc-report-pnl',
  imports: [ReportFrameComponent, AmountPipe, CountPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-report-frame title="Profit & loss" description="Income from paid bills (tax left out) minus expenses. Use it for accounts and the income tax return."
                     [head]="r.data()?.head ?? null" [loading]="r.loading()" [error]="r.error()" (csv)="csv()">
      @if (r.data(); as d) {
        <div class="rpt-summary">
          <div><span>Income</span><strong>{{ d.income.total | amt }}</strong></div>
          @if (d.expenses) { <div><span>Expenses</span><strong>{{ d.expenses.total | amt }}</strong></div> }
          @if (d.netProfit !== null) {
            <div><span>{{ neg(d.netProfit) ? 'Net loss' : 'Net profit' }}</span><strong [class.neg]="neg(d.netProfit)">{{ d.netProfit | amt }}</strong></div>
          }
          <div><span>Tax collected</span><strong>{{ d.income.taxCollected | amt }}</strong></div>
        </div>

        <div class="rpt-table-wrap">
          <table>
            <thead><tr><th scope="col">Statement</th><th scope="col" class="num">Amount</th></tr></thead>
            <tbody>
              <tr class="sub"><td>Income</td><td></td></tr>
              <tr class="indent"><td>Net sales (food &amp; drinks, tax left out) · {{ d.income.bills | cnt }} bills</td><td class="num">{{ d.income.netSales | amt }}</td></tr>
              <tr class="indent"><td>Service charges</td><td class="num">{{ d.income.serviceCharges | amt }}</td></tr>
              <tr class="total"><td>Total income</td><td class="num">{{ d.income.total | amt }}</td></tr>
              @if (d.expenses; as e) {
                <tr class="sub"><td>Expenses</td><td></td></tr>
                @for (c of e.byCategory; track c.name) {
                  <tr class="indent"><td>{{ c.name }} <span class="dc-faint">· {{ c.count | cnt }}</span></td><td class="num">{{ c.amount | amt }}</td></tr>
                } @empty { <tr class="indent"><td class="dc-faint">No expenses recorded</td><td class="num">{{ 0 | amt }}</td></tr> }
                <tr class="total"><td>Total expenses</td><td class="num">{{ e.total | amt }}</td></tr>
                <tr class="total"><td>{{ neg(d.netProfit) ? 'Net loss' : 'Net profit' }}</td>
                  <td class="num" [class.neg]="neg(d.netProfit)">{{ d.netProfit | amt }}</td></tr>
              }
            </tbody>
          </table>
        </div>
        @if (!d.expensesIncluded) { <p class="rpt-note">Expenses are not part of this plan or your role, so this shows income only.</p> }

        <h2>Not income</h2>
        <div class="rpt-table-wrap">
          <table>
            <tbody>
              <tr><td>Tax collected on bills (owed to the tax office)</td><td class="num">{{ d.income.taxCollected | amt }}</td></tr>
              <tr class="total"><td>Money received from guests (income + tax)</td><td class="num">{{ d.income.grossReceipts | amt }}</td></tr>
            </tbody>
          </table>
        </div>
        @if (d.salariesNotPaid && d.salariesNotPaid !== '0' && d.salariesNotPaid !== '0.00') {
          <p class="rpt-note">Salaries approved but not paid yet: {{ d.salariesNotPaid | amt }}. They become an expense on the day they are paid.</p>
        }

        <h2>Month by month</h2>
        <div class="rpt-table-wrap">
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
        </div>
        <p class="rpt-note">A sale counts on the day its bill was paid. An expense counts on its expense date; salaries count when a payroll is paid.</p>
      }
    </dc-report-frame>
  `,
})
export class PnlReportPage {
  protected readonly r = useReport<PnlReport>('profit-loss');
  protected readonly neg = isNegative;
  protected readonly month = monthLabel;

  protected csv() {
    const d = this.r.data();
    if (!d) return;
    const statement: unknown[][] = [
      ['Income', ''], [`Net sales (tax left out), ${d.income.bills} bills`, d.income.netSales], ['Service charges', d.income.serviceCharges],
      ['Total income', d.income.total],
    ];
    if (d.expenses) {
      statement.push(['Expenses', ''], ...d.expenses.byCategory.map((c) => [c.name, c.amount]), ['Total expenses', d.expenses.total],
        [isNegative(d.netProfit) ? 'Net loss' : 'Net profit', d.netProfit]);
    }
    statement.push([], ['Tax collected (not income)', d.income.taxCollected], ['Money received from guests', d.income.grossReceipts]);
    if (d.salariesNotPaid) statement.push(['Salaries approved, not paid yet', d.salariesNotPaid]);
    downloadReportCsv('profit-and-loss', 'Profit & loss', d.head, [
      { headers: ['Line', 'Amount'], rows: statement },
      { title: 'Month by month', headers: d.expensesIncluded ? ['Month', 'Income', 'Expenses', 'Profit'] : ['Month', 'Income'],
        rows: d.months.map((m) => (d.expensesIncluded ? [m.month.slice(0, 7), m.income, m.expenses, m.profit] : [m.month.slice(0, 7), m.income])) },
    ]);
  }
}
