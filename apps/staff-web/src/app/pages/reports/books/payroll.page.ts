import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import type { PayrollBook } from '@dinecore/contracts';
import { BranchStore } from '@dinecore/web-core';
import { ReportFrameComponent } from './report-frame.component';
import { ReportFilters } from './report-filters';
import { AmountPipe, CountPipe, useReport } from './use-report';
import { downloadReportCsv } from './report-util';

const STATUS: Record<string, string> = { estimate: 'Not approved (estimate)', approved: 'Approved, not paid', paid: 'Paid' };
type View = 'employee' | 'month';

@Component({
  selector: 'dc-report-payroll',
  imports: [ReportFrameComponent, AmountPipe, CountPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-report-frame title="Payroll" [head]="r.data()?.head ?? null" [loading]="r.loading()" [error]="r.error()" [oneBranch]="true" (csv)="csv()">
      <label filters class="dc-field"><span>Show</span>
        <select class="dc-select" (change)="view.set($any($event.target).value)">
          <option value="employee" [selected]="view() === 'employee'">By employee</option>
          <option value="month" [selected]="view() === 'month'">By month</option>
        </select></label>

      @if (r.data(); as d) {
        <div class="rpt-table-wrap">
          @if (view() === 'employee') {
            <table>
              <thead><tr><th scope="col">Employee</th><th scope="col" class="num">Months</th><th scope="col" class="num">Days</th><th scope="col" class="num">Hours</th>
                <th scope="col" class="num">Overtime h</th><th scope="col" class="num">Basic</th><th scope="col" class="num">Overtime</th>
                <th scope="col" class="num">Commission</th><th scope="col" class="num">5★ bonus</th><th scope="col" class="num">Bonuses</th>
                <th scope="col" class="num">Paid leave</th><th scope="col" class="num">Gross</th><th scope="col" class="num">Deductions</th>
                <th scope="col" class="num">Advances</th><th scope="col" class="num">Net</th><th scope="col" class="num">Paid out</th></tr></thead>
              <tbody>
                @for (p of d.people; track p.userId) {
                  <tr><td>{{ p.name }}@if (p.estimated) { <span class="rpt-badge warn" title="Includes a month not approved yet">estimate</span> }</td>
                    <td class="num">{{ p.months | cnt }}</td><td class="num">{{ p.days | cnt }}</td><td class="num">{{ p.hours }}</td><td class="num">{{ p.overtimeHours }}</td>
                    <td class="num">{{ p.basic | amt }}</td><td class="num">{{ p.overtime | amt }}</td><td class="num">{{ p.commission | amt }}</td>
                    <td class="num">{{ p.ratingBonus | amt }}</td><td class="num">{{ p.bonuses | amt }}</td><td class="num">{{ p.leavePay | amt }}</td>
                    <td class="num">{{ p.gross | amt }}</td><td class="num">{{ p.deductions | amt }}</td><td class="num">{{ p.advances | amt }}</td>
                    <td class="num">{{ p.net | amt }}</td><td class="num">{{ p.paid | amt }}</td></tr>
                } @empty { <tr><td colspan="16" class="rpt-empty">Nobody has pay set up for this branch.</td></tr> }
              </tbody>
              <tfoot><tr><td>Total</td><td></td><td class="num">{{ d.totals.days | cnt }}</td><td class="num">{{ d.totals.hours }}</td><td class="num">{{ d.totals.overtimeHours }}</td>
                <td class="num">{{ d.totals.basic | amt }}</td><td class="num">{{ d.totals.overtime | amt }}</td><td class="num">{{ d.totals.commission | amt }}</td>
                <td class="num">{{ d.totals.ratingBonus | amt }}</td><td class="num">{{ d.totals.bonuses | amt }}</td><td class="num">{{ d.totals.leavePay | amt }}</td>
                <td class="num">{{ d.totals.gross | amt }}</td><td class="num">{{ d.totals.deductions | amt }}</td><td class="num">{{ d.totals.advances | amt }}</td>
                <td class="num">{{ d.totals.net | amt }}</td><td class="num">{{ d.totals.paid | amt }}</td></tr></tfoot>
            </table>
          } @else {
            <table>
              <thead><tr><th scope="col">Month</th><th scope="col">Status</th><th scope="col" class="num">People</th><th scope="col" class="num">Gross</th>
                <th scope="col" class="num">Deductions</th><th scope="col" class="num">Advances</th><th scope="col" class="num">Net</th><th scope="col" class="num">Paid out</th></tr></thead>
              <tbody>
                @for (m of d.months; track m.month) {
                  <tr><td>{{ m.label }}</td><td>{{ status(m.status) }}</td><td class="num">{{ m.people | cnt }}</td><td class="num">{{ m.gross | amt }}</td>
                    <td class="num">{{ m.deductions | amt }}</td><td class="num">{{ m.advances | amt }}</td><td class="num">{{ m.net | amt }}</td><td class="num">{{ m.paid | amt }}</td></tr>
                }
              </tbody>
              <tfoot><tr><td colspan="3">Total</td><td class="num">{{ d.totals.gross | amt }}</td><td class="num">{{ d.totals.deductions | amt }}</td>
                <td class="num">{{ d.totals.advances | amt }}</td><td class="num">{{ d.totals.net | amt }}</td><td class="num">{{ d.totals.paid | amt }}</td></tr></tfoot>
            </table>
          }
        </div>
      }
    </dc-report-frame>
  `,
})
export class PayrollReportPage {
  private readonly branches = inject(BranchStore);
  private readonly filters = inject(ReportFilters);
  protected readonly view = signal<View>('employee');
  protected readonly r = useReport<PayrollBook>('payroll-book', () => ({ branchId: this.branchId() }));

  /** Payroll is per branch: with "all branches" chosen elsewhere, it is the one being worked in. */
  protected branchId() {
    return this.filters.branchId() || this.branches.currentId();
  }

  protected status(s: string) {
    return STATUS[s] ?? s;
  }

  protected csv() {
    const d = this.r.data();
    if (!d) return;
    const t = d.totals;
    if (this.view() === 'month') {
      downloadReportCsv('payroll-by-month', 'Payroll by month', d.head, [{
        headers: ['Month', 'Status', 'People', 'Gross', 'Deductions', 'Advances', 'Net', 'Paid out'],
        rows: [...d.months.map((m) => [m.month.slice(0, 7), this.status(m.status), m.people, m.gross, m.deductions, m.advances, m.net, m.paid]),
               ['Total', '', '', t.gross, t.deductions, t.advances, t.net, t.paid]],
      }]);
      return;
    }
    downloadReportCsv('payroll', 'Payroll by employee', d.head, [{
      headers: ['Employee', 'Role', 'Months', 'Days', 'Hours', 'Overtime hours', 'Basic', 'Overtime', 'Commission', '5-star bonus', 'Bonuses',
                'Paid leave', 'Gross', 'Deductions', 'Advances', 'Net', 'Paid out', 'Includes estimate'],
      rows: [...d.people.map((p) => [p.name, p.roleName, p.months, p.days, p.hours, p.overtimeHours, p.basic, p.overtime, p.commission, p.ratingBonus,
                                      p.bonuses, p.leavePay, p.gross, p.deductions, p.advances, p.net, p.paid, p.estimated ? 'yes' : 'no']),
             ['Total', '', '', t.days, t.hours, t.overtimeHours, t.basic, t.overtime, t.commission, t.ratingBonus, t.bonuses, t.leavePay,
              t.gross, t.deductions, t.advances, t.net, t.paid, '']],
    }]);
  }
}
