import { ChangeDetectionStrategy, Component, inject, linkedSignal, signal } from '@angular/core';
import type { BillRegister, BillStatusFilter } from '@dinecore/contracts';
import { PAGE_SIZE, PagerComponent } from '@dinecore/ui';
import { ToastService, errorMessage } from '@dinecore/web-core';
import { ReportFrameComponent } from './report-frame.component';
import { ReportFilters } from './report-filters';
import { AmountPipe, CountPipe, useReport } from './use-report';
import { dayLabel, downloadReportCsv } from './report-util';

const ALL_ROWS = 50_000;
const PRINT_ROWS = 2_000;

@Component({
  selector: 'dc-report-bills',
  imports: [ReportFrameComponent, AmountPipe, CountPipe, PagerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-report-frame title="Bill register" description="Every bill number in the period, paid and voided, in order: for audits and tax inspections."
                     [head]="r.data()?.head ?? null" [loading]="r.loading()" [error]="r.error()" (csv)="csv()"
                     [beforePrint]="loadAll" [afterPrint]="dropAll">
      <label filters class="dc-field"><span>Bills</span>
        <select class="dc-select" [value]="status()" (change)="status.set($any($event.target).value)">
          <option value="all">Paid and voided</option><option value="paid">Paid only</option><option value="void">Voided only</option>
        </select></label>

      @if (r.data(); as d) {
        <div class="rpt-summary">
          <div><span>Paid bills</span><strong>{{ d.totals.paid | cnt }}</strong></div>
          <div><span>Paid total</span><strong>{{ d.totals.total | amt }}</strong></div>
          <div><span>Voided bills</span><strong>{{ d.totals.voided | cnt }}</strong></div>
          <div><span>Voided amount</span><strong>{{ d.totals.voidedAmount | amt }}</strong></div>
        </div>
        <div class="rpt-table-wrap">
          <table>
            <thead><tr><th scope="col">Bill</th><th scope="col">Date</th><th scope="col">Time</th>@if (!d.head.branches.length || d.head.branches.length > 1) { <th scope="col">Branch</th> }
              <th scope="col">Table</th><th scope="col">Status</th><th scope="col" class="num">Net sales</th><th scope="col" class="num">Service</th>
              <th scope="col" class="num">Tax</th><th scope="col" class="num">Total</th></tr></thead>
            <tbody>
              @for (b of (all() ?? d.items); track b.number) {
                <tr><td><strong>{{ b.number }}</strong></td><td>{{ day(b.day) }}</td><td>{{ b.time }}</td>
                  @if (!d.head.branches.length || d.head.branches.length > 1) { <td>{{ b.branch }}</td> }
                  <td>{{ b.table }}</td>
                  <td>@if (b.status === 'void') { <span class="rpt-badge warn" [title]="b.voidReason ?? ''">Voided</span>
                        @if (b.voidReason) { <div class="dc-faint">{{ b.voidReason }}</div> } } @else { Paid }</td>
                  <td class="num">{{ b.netSales | amt }}</td><td class="num">{{ b.serviceCharges | amt }}</td>
                  <td class="num">{{ b.tax | amt }}</td><td class="num">{{ b.total | amt }}</td></tr>
              } @empty { <tr><td colspan="10" class="rpt-empty">No bills in this period.</td></tr> }
            </tbody>
            <tfoot><tr><td [attr.colspan]="(!d.head.branches.length || d.head.branches.length > 1) ? 6 : 5">Paid bills total · {{ d.totals.paid | cnt }}</td>
              <td class="num">{{ d.totals.netSales | amt }}</td><td class="num">{{ d.totals.serviceCharges | amt }}</td>
              <td class="num">{{ d.totals.tax | amt }}</td><td class="num">{{ d.totals.total | amt }}</td></tr></tfoot>
          </table>
          @if (!all()) {
            <div class="no-print"><dc-pager [total]="d.total" [page]="page()" [pageSize]="size" [sizes]="[]" label="Bill pages" (pageChange)="page.set($event)" /></div>
          }
        </div>
        <p class="rpt-note">Voided bills are listed on the day they were voided and are not part of the totals.</p>
      }
    </dc-report-frame>
  `,
})
export class BillsReportPage {
  private readonly f = inject(ReportFilters);
  private readonly toast = inject(ToastService);
  protected readonly size = PAGE_SIZE;
  protected readonly status = signal<BillStatusFilter>('all');
  /** Back to page 1 whenever the period, branch or status changes. */
  protected readonly page = linkedSignal({ source: () => [this.f.query(), this.status()], computation: () => 1 });
  protected readonly r = useReport<BillRegister>('bill-register',
    () => ({ status: this.status(), limit: this.size, offset: (this.page() - 1) * this.size }));
  /** Every row, while printing. */
  protected readonly all = signal<BillRegister['items'] | null>(null);
  protected readonly day = dayLabel;

  /** Paper is for a month or a quarter; a year of bills belongs in the CSV. */
  protected readonly loadAll = async () => {
    const total = this.r.data()?.total ?? 0;
    if (total > PRINT_ROWS) {
      this.toast.error(`${total.toLocaleString()} bills is too many to print (about ${Math.ceil(total / 45).toLocaleString()} pages). Choose a shorter period, or use CSV.`);
      return false;
    }
    this.all.set((await this.r.fetch({ limit: PRINT_ROWS, offset: 0 })).items);
    return true;
  };
  protected readonly dropAll = () => this.all.set(null);

  protected async csv() {
    try {
      const d = await this.r.fetch({ limit: ALL_ROWS, offset: 0 });
      if (d.total > d.items.length) this.toast.error(`Only the first ${d.items.length.toLocaleString()} bills fit in one file. Choose a shorter period.`);
      downloadReportCsv('bill-register', 'Bill register', d.head, [{
        headers: ['Bill', 'Date', 'Time', 'Branch', 'Table', 'Status', 'Net sales', 'Service charges', 'Tax', 'Total', 'Void reason'],
        rows: [...d.items.map((b) => [b.number, b.day, b.time, b.branch, b.table, b.status === 'void' ? 'Voided' : 'Paid', b.netSales,
                                       b.serviceCharges, b.tax, b.total, b.voidReason ?? '']),
               ['Paid bills total', '', '', '', '', String(d.totals.paid), d.totals.netSales, d.totals.serviceCharges, d.totals.tax, d.totals.total, '']],
      }]);
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }
}
