import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type { ExpenseBook, SalariesFilter } from '@dinecore/contracts';
import { PAGE_SIZE, PagerComponent } from '@dinecore/ui';
import { API_URL, BranchStore, ToastService, errorMessage } from '@dinecore/web-core';
import { ReportFrameComponent } from './report-frame.component';
import { ReportFilters } from './report-filters';
import { AmountPipe, CountPipe, useReport } from './use-report';
import { dayLabel, downloadReportCsv, monthLabel } from './report-util';

const ALL_ROWS = 50_000;
const PRINT_ROWS = 2_000;

@Component({
  selector: 'dc-report-expenses',
  imports: [ReportFrameComponent, AmountPipe, CountPipe, PagerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-report-frame title="Expenses" description="What was spent in the period by category, supplier and month, with every expense listed."
                     [head]="r.data()?.head ?? null" [loading]="r.loading()" [error]="r.error()" (csv)="csv()"
                     [beforePrint]="loadAll" [afterPrint]="dropAll">
      <label filters class="dc-field"><span>Salaries</span>
        <select class="dc-select" [value]="salaries()" (change)="salaries.set($any($event.target).value)">
          <option value="all">Included</option><option value="exclude">Left out</option><option value="only">Salaries only</option>
        </select></label>
      <label filters class="dc-field"><span>Category</span>
        <select class="dc-select" [value]="categoryId()" (change)="categoryId.set($any($event.target).value)">
          <option value="">All categories</option>
          @for (c of categories(); track c.id) { <option [value]="c.id" [selected]="c.id === categoryId()">{{ c.name }}</option> }
        </select></label>
      <label filters class="dc-field"><span>Supplier</span>
        <select class="dc-select" [value]="supplierId()" (change)="supplierId.set($any($event.target).value)">
          <option value="">All suppliers</option>
          @for (s of suppliers(); track s.id) { <option [value]="s.id" [selected]="s.id === supplierId()">{{ s.name }}</option> }
        </select></label>

      @if (r.data(); as d) {
        <div class="rpt-summary">
          <div><span>Expenses</span><strong>{{ d.totals.count | cnt }}</strong></div>
          <div><span>Amount</span><strong>{{ d.totals.amount | amt }}</strong></div>
          <div><span>Paid</span><strong>{{ d.totals.paid | amt }}</strong></div>
          <div><span>Still owed</span><strong [class.neg]="d.totals.due !== '0' && d.totals.due !== '0.00'">{{ d.totals.due | amt }}</strong></div>
        </div>

        <h2>By category</h2>
        <div class="rpt-table-wrap">
          <table>
            <thead><tr><th scope="col">Category</th><th scope="col" class="num">Expenses</th><th scope="col" class="num">Amount</th>
              <th scope="col" class="num">Paid</th><th scope="col" class="num">Owed</th></tr></thead>
            <tbody>
              @for (c of d.byCategory; track c.name) {
                <tr><td>{{ c.name }}</td><td class="num">{{ c.count | cnt }}</td><td class="num">{{ c.amount | amt }}</td>
                  <td class="num">{{ c.paid | amt }}</td><td class="num">{{ c.due | amt }}</td></tr>
              } @empty { <tr><td colspan="5" class="rpt-empty">No expenses in this period.</td></tr> }
            </tbody>
            <tfoot><tr><td>Total</td><td class="num">{{ d.totals.count | cnt }}</td><td class="num">{{ d.totals.amount | amt }}</td>
              <td class="num">{{ d.totals.paid | amt }}</td><td class="num">{{ d.totals.due | amt }}</td></tr></tfoot>
          </table>
        </div>

        @if (d.bySupplier.length) {
          <h2>By supplier</h2>
          <div class="rpt-table-wrap">
            <table>
              <thead><tr><th scope="col">Supplier</th><th scope="col" class="num">Expenses</th><th scope="col" class="num">Amount</th>
                <th scope="col" class="num">Paid</th><th scope="col" class="num">Owed</th></tr></thead>
              <tbody>
                @for (s of d.bySupplier; track s.name) {
                  <tr><td>{{ s.name ?? 'No supplier' }}</td><td class="num">{{ s.count | cnt }}</td><td class="num">{{ s.amount | amt }}</td>
                    <td class="num">{{ s.paid | amt }}</td><td class="num">{{ s.due | amt }}</td></tr>
                }
              </tbody>
            </table>
          </div>
        }

        @if (d.byMonth.length > 1) {
          <h2>By month</h2>
          <div class="rpt-table-wrap">
            <table>
              <thead><tr><th scope="col">Month</th><th scope="col" class="num">Expenses</th><th scope="col" class="num">Amount</th></tr></thead>
              <tbody>
                @for (m of d.byMonth; track m.month) { <tr><td>{{ month(m.month) }}</td><td class="num">{{ m.count | cnt }}</td><td class="num">{{ m.amount | amt }}</td></tr> }
              </tbody>
              <tfoot><tr><td>Total</td><td class="num">{{ d.totals.count | cnt }}</td><td class="num">{{ d.totals.amount | amt }}</td></tr></tfoot>
            </table>
          </div>
        }

        <h2>Every expense</h2>
        <div class="rpt-table-wrap">
          <table>
            <thead><tr><th scope="col">Date</th><th scope="col">Category</th><th scope="col">Supplier</th><th scope="col">Description</th>
              <th scope="col">Reference</th><th scope="col" class="num">Amount</th><th scope="col" class="num">Paid</th><th scope="col" class="num">Owed</th></tr></thead>
            <tbody>
              @for (e of (all() ?? d.items); track $index) {
                <tr><td>{{ day(e.date) }}</td><td>{{ e.category }}</td><td>{{ e.supplier ?? '—' }}</td><td>{{ e.description ?? '' }}</td>
                  <td>{{ e.reference ?? '' }}</td><td class="num">{{ e.amount | amt }}</td><td class="num">{{ e.paid | amt }}</td><td class="num">{{ e.due | amt }}</td></tr>
              } @empty { <tr><td colspan="8" class="rpt-empty">No expenses in this period.</td></tr> }
            </tbody>
          </table>
          @if (!all()) {
            <div class="no-print"><dc-pager [total]="d.total" [page]="page()" [pageSize]="size" [sizes]="[]" label="Expense pages" (pageChange)="page.set($event)" /></div>
          }
        </div>
        <p class="rpt-note">Expenses count on their expense date. Salaries and staff advances are recorded under “Salaries” when they are paid. Voided expenses are left out.</p>
      }
    </dc-report-frame>
  `,
})
export class ExpensesReportPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly branches = inject(BranchStore);
  private readonly f = inject(ReportFilters);
  private readonly toast = inject(ToastService);
  protected readonly size = PAGE_SIZE;
  protected readonly salaries = signal<SalariesFilter>('all');
  protected readonly categoryId = signal('');
  protected readonly supplierId = signal('');
  protected readonly categories = signal<{ id: string; name: string }[]>([]);
  protected readonly suppliers = signal<{ id: string; name: string }[]>([]);
  protected readonly page = linkedSignal({
    source: () => [this.f.query(), this.salaries(), this.categoryId(), this.supplierId()], computation: () => 1,
  });
  protected readonly r = useReport<ExpenseBook>('expense-book', () => ({
    salaries: this.salaries(), categoryId: this.categoryId(), supplierId: this.supplierId(),
    limit: this.size, offset: (this.page() - 1) * this.size,
  }));
  protected readonly all = signal<ExpenseBook['items'] | null>(null);
  protected readonly day = dayLabel;
  protected readonly month = monthLabel;

  constructor() {
    void firstValueFrom(this.http.get<{ id: string; name: string }[]>(`${this.api}/api/v1/expense-categories`))
      .then((c) => this.categories.set(c)).catch(() => undefined);
    effect(() => {
      const b = this.branches.currentId();
      if (!b) return;
      untracked(() => void firstValueFrom(this.http.get<{ id: string; name: string }[]>(`${this.api}/api/v1/branches/${b}/suppliers`))
        .then((s) => this.suppliers.set(s)).catch(() => undefined));
    });
  }

  /** Paper is for a month or a quarter; a year of expenses belongs in the CSV. */
  protected readonly loadAll = async () => {
    const total = this.r.data()?.total ?? 0;
    if (total > PRINT_ROWS) {
      this.toast.error(`${total.toLocaleString()} expenses is too many to print (about ${Math.ceil(total / 45).toLocaleString()} pages). Choose a shorter period, or use CSV.`);
      return false;
    }
    this.all.set((await this.r.fetch({ limit: PRINT_ROWS, offset: 0 })).items);
    return true;
  };
  protected readonly dropAll = () => this.all.set(null);

  protected async csv() {
    try {
      const d = await this.r.fetch({ limit: ALL_ROWS, offset: 0 });
      if (d.total > d.items.length) this.toast.error(`Only the first ${d.items.length.toLocaleString()} expenses fit in one file. Choose a shorter period.`);
      downloadReportCsv('expenses', 'Expenses', d.head, [
        { title: 'By category', headers: ['Category', 'Expenses', 'Amount', 'Paid', 'Owed'],
          rows: [...d.byCategory.map((c) => [c.name, c.count, c.amount, c.paid, c.due]), ['Total', d.totals.count, d.totals.amount, d.totals.paid, d.totals.due]] },
        { title: 'By supplier', headers: ['Supplier', 'Expenses', 'Amount', 'Paid', 'Owed'],
          rows: d.bySupplier.map((s) => [s.name ?? 'No supplier', s.count, s.amount, s.paid, s.due]) },
        { title: 'By month', headers: ['Month', 'Expenses', 'Amount'], rows: d.byMonth.map((m) => [m.month.slice(0, 7), m.count, m.amount]) },
        { title: 'Every expense', headers: ['Date', 'Branch', 'Category', 'Supplier', 'Description', 'Reference', 'Amount', 'Paid', 'Owed'],
          rows: d.items.map((e) => [e.date, e.branch, e.category, e.supplier ?? '', e.description ?? '', e.reference ?? '', e.amount, e.paid, e.due]) },
      ]);
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }
}
