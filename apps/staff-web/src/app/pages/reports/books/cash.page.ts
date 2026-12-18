import { ChangeDetectionStrategy, Component, computed, signal } from '@angular/core';
import type { CashBook } from '@dinecore/contracts';
import { PagesComponent, paged } from '@dinecore/ui';
import { ReportFrameComponent } from './report-frame.component';
import { AmountPipe, useReport } from './use-report';
import { METHOD_LABEL, dayLabel, downloadReportCsv, isNegative } from './report-util';

@Component({
  selector: 'dc-report-cash',
  imports: [ReportFrameComponent, AmountPipe, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-report-frame title="Cash book" description="Money received from guests and paid out for expenses, day by day and by payment method."
                     [head]="r.data()?.head ?? null" [loading]="r.loading()" [error]="r.error()" (csv)="csv()"
                     [beforePrint]="showAll" [afterPrint]="showPages">
      @if (r.data(); as d) {
        <div class="rpt-summary">
          <div><span>Money in</span><strong>{{ d.totals.in | amt }}</strong></div>
          <div><span>Money out</span><strong>{{ d.totals.out | amt }}</strong></div>
          <div><span>Net</span><strong [class.neg]="neg(d.totals.net)">{{ d.totals.net | amt }}</strong></div>
          <div><span>Cash in hand change</span><strong [class.neg]="neg(d.totals.cashNet)">{{ d.totals.cashNet | amt }}</strong></div>
        </div>
        <div class="rpt-table-wrap">
          <table>
            <thead><tr><th scope="col">Day</th>
              @for (m of d.methodsIn; track m) { <th scope="col" class="num">In · {{ label(m) }}</th> }
              @for (m of d.methodsOut; track m) { <th scope="col" class="num">Out · {{ label(m) }}</th> }
              <th scope="col" class="num">Net</th><th scope="col" class="num">Cash net</th></tr></thead>
            <tbody>
              @for (x of (printing() ? d.days : days.items()); track x.day) {
                <tr><td>{{ day(x.day) }}</td>
                  @for (m of d.methodsIn; track m) { <td class="num">{{ (x.inBy?.[m] ?? 0) | amt }}</td> }
                  @for (m of d.methodsOut; track m) { <td class="num">{{ (x.outBy?.[m] ?? 0) | amt }}</td> }
                  <td class="num" [class.neg]="neg(x.net)">{{ x.net | amt }}</td><td class="num" [class.neg]="neg(x.cashNet)">{{ x.cashNet | amt }}</td></tr>
              } @empty { <tr><td [attr.colspan]="cols()" class="rpt-empty">No money in or out in this period.</td></tr> }
            </tbody>
            <tfoot><tr><td>Total</td>
              @for (m of d.methodsIn; track m) { <td class="num">{{ (d.totals.inBy[m] ?? 0) | amt }}</td> }
              @for (m of d.methodsOut; track m) { <td class="num">{{ (d.totals.outBy[m] ?? 0) | amt }}</td> }
              <td class="num" [class.neg]="neg(d.totals.net)">{{ d.totals.net | amt }}</td><td class="num" [class.neg]="neg(d.totals.cashNet)">{{ d.totals.cashNet | amt }}</td></tr></tfoot>
          </table>
          @if (!printing()) { <div class="no-print"><dc-pages [of]="days" label="Day pages" /></div> }
        </div>
        <p class="rpt-note">Money in: guest payments (reversed ones left out). Money out: expense, supplier and salary payments.
          Paying from a supplier advance moves no money, so it is not here.
          @if (!d.expensesIncluded) { Expenses are not part of this plan or your role, so only money in is shown. }</p>
      }
    </dc-report-frame>
  `,
})
export class CashReportPage {
  protected readonly r = useReport<CashBook>('cash-book');
  protected readonly days = paged(() => this.r.data()?.days ?? [], () => this.r.data());
  protected readonly cols = computed(() => 3 + (this.r.data()?.methodsIn.length ?? 0) + (this.r.data()?.methodsOut.length ?? 0));
  protected readonly printing = signal(false);
  protected readonly showAll = async () => this.printing.set(true);
  protected readonly showPages = () => this.printing.set(false);
  protected readonly day = dayLabel;
  protected readonly neg = isNegative;

  protected label(m: string) {
    return METHOD_LABEL[m] ?? m;
  }

  protected csv() {
    const d = this.r.data();
    if (!d) return;
    const ins = d.methodsIn;
    const outs = d.methodsOut;
    downloadReportCsv('cash-book', 'Cash book', d.head, [{
      headers: ['Day', ...ins.map((m) => `In - ${this.label(m)}`), ...outs.map((m) => `Out - ${this.label(m)}`), 'Money in', 'Money out', 'Net', 'Cash net'],
      rows: [...d.days.map((x) => [x.day, ...ins.map((m) => x.inBy?.[m] ?? '0.00'), ...outs.map((m) => x.outBy?.[m] ?? '0.00'), x.in, x.out, x.net, x.cashNet]),
             ['Total', ...ins.map((m) => d.totals.inBy[m] ?? '0.00'), ...outs.map((m) => d.totals.outBy[m] ?? '0.00'),
              d.totals.in, d.totals.out, d.totals.net, d.totals.cashNet]],
    }]);
  }
}
