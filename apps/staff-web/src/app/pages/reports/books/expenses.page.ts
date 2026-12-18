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
type View = 'list' | 'category' | 'supplier' | 'month';

@Component({
  selector: 'dc-report-expenses',
  imports: [ReportFrameComponent, AmountPipe, CountPipe, PagerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-report-frame title="Expenses" [head]="r.data()?.head ?? null" [loading]="r.loading()" [error]="r.error()" (csv)="csv()"
                     [beforePrint]="loadAll" [afterPrint]="dropAll">
      <label filters class="dc-field"><span>Show</span>
        <select class="dc-select" (change)="view.set($any($event.target).value)">
          <option value="list" [selected]="view() === 'list'">Every expense</option>
          <option value="category" [selected]="view() === 'category'">By category</option>
          <option value="supplier" [selected]="view() === 'supplier'">By supplier</option>
          <option value="month" [selected]="view() === 'month'">By month</option>
        </select></label>
      <label filters class="dc-field"><span>Salaries</span>
        <select class="dc-select" (change)="salaries.set($any($event.target).value)">
          <option value="all" [selected]="salaries() === 'all'">Included</option>
          <option value="exclude" [selected]="salaries() === 'exclude'">Left out</option>
          <option value="only" [selected]="salaries() === 'only'">Salaries only</option>
        </select></label>
      <label filters class="dc-field"><span>Category</span>
        <select class="dc-select" (change)="categoryId.set($any($event.target).value)">
          <option value="" [selected]="!categoryId()">All categories</option>
          @for (c of categories(); track c.id) { <option [value]="c.id" [selected]="c.id === categoryId()">{{ c.name }}</option> }
        </select></label>
      <label filters class="dc-field"><span>Supplier</span>
        <select class="dc-select" (change)="supplierId.set($any($event.target).value)">
          <option value="" [selected]="!supplierId()">All suppliers</option>
          @for (s of suppliers(); track s.id) { <option [value]="s.id" [selected]="s.id === supplierId()">{{ s.name }}</option> }
        </select></label>

      @if (r.data(); as d) {
        <div class="rpt-table-wrap">
          @switch (view()) {
            @case ('list') {
              <table>
                <thead><tr><th scope="col">Date</th><th scope="col">Category</th><th scope="col">Supplier</th><th scope="col">Description</th>
                  <th scope="col">Reference</th><th scope="col" class="num">Amount</th><th scope="col" class="num">Paid</th><th scope="col" class="num">Owed</th></tr></thead>
                <tbody>
                  @for (e of (all() ?? d.items); track $index) {
                    <tr><td>{{ day(e.date) }}</td><td>{{ e.category }}</td><td>{{ e.supplier ?? '—' }}</td><td>{{ e.description ?? '' }}</td>
                      <td>{{ e.reference ?? '' }}</td><td class="num">{{ e.amount | amt }}</td><td class="num">{{ e.paid | amt }}</td><td class="num">{{ e.due | amt }}</td></tr>
                  } @empty { <tr><td colspan="8" class="rpt-empty">No expenses in this period.</td></tr> }
                </tbody>
                <tfoot><tr><td colspan="5">Total · {{ d.totals.count | cnt }}</td><td class="num">{{ d.totals.amount | amt }}</td>
                  <td class="num">{{ d.totals.paid | amt }}</td><td class="num">{{ d.totals.due | amt }}</td></tr></tfoot>
              </table>
              @if (!all()) {
                <div class="no-print"><dc-pager [total]="d.total" [page]="page()" [pageSize]="size" [sizes]="[]" label="Expense pages" (pageChange)="page.set($event)" /></div>
              }
            }
            @case ('month') {
              <table>
                <thead><tr><th scope="col">Month</th><th scope="col" class="num">Expenses</th><th scope="col" class="num">Amount</th></tr></thead>
                <tbody>
                  @for (m of d.byMonth; track m.month) { <tr><td>{{ month(m.month) }}</td><td class="num">{{ m.count | cnt }}</td><td class="num">{{ m.amount | amt }}</td></tr> }
                  @empty { <tr><td colspan="3" class="rpt-empty">No expenses in this period.</td></tr> }
                </tbody>
                <tfoot><tr><td>Total</td><td class="num">{{ d.totals.count | cnt }}</td><td class="num">{{ d.totals.amount | amt }}</td></tr></tfoot>
              </table>
            }
            @default {
              <table>
                <thead><tr><th scope="col">{{ view() === 'category' ? 'Category' : 'Supplier' }}</th><th scope="col" class="num">Expenses</th>
                  <th scope="col" class="num">Amount</th><th scope="col" class="num">Paid</th><th scope="col" class="num">Owed</th></tr></thead>
                <tbody>
                  @for (g of (view() === 'category' ? d.byCategory : d.bySupplier); track g.name) {
                    <tr><td>{{ g.name ?? 'No supplier' }}</td><td class="num">{{ g.count | cnt }}</td><td class="num">{{ g.amount | amt }}</td>
                      <td class="num">{{ g.paid | amt }}</td><td class="num">{{ g.due | amt }}</td></tr>
                  } @empty { <tr><td colspan="5" class="rpt-empty">No expenses in this period.</td></tr> }
                </tbody>
                <tfoot><tr><td>Total</td><td class="num">{{ d.totals.count | cnt }}</td><td class="num">{{ d.totals.amount | amt }}</td>
                  <td class="num">{{ d.totals.paid | amt }}</td><td class="num">{{ d.totals.due | amt }}</td></tr></tfoot>
              </table>
            }
          }
        </div>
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
  protected readonly view = signal<View>('list');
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

  /** Only the list needs every row; paper is for a month or a quarter, a year belongs in the CSV. */
  protected readonly loadAll = async () => {
    if (this.view() !== 'list') return true;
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
    const d = this.r.data();
    if (!d) return;
    const t = d.totals;
    switch (this.view()) {
      case 'month':
        downloadReportCsv('expenses-by-month', 'Expenses by month', d.head, [{ headers: ['Month', 'Expenses', 'Amount'],
          rows: [...d.byMonth.map((m) => [m.month.slice(0, 7), m.count, m.amount]), ['Total', t.count, t.amount]] }]);
        return;
      case 'category':
      case 'supplier': {
        const groups = this.view() === 'category' ? d.byCategory : d.bySupplier;
        downloadReportCsv(`expenses-by-${this.view()}`, `Expenses by ${this.view()}`, d.head, [{
          headers: [this.view() === 'category' ? 'Category' : 'Supplier', 'Expenses', 'Amount', 'Paid', 'Owed'],
          rows: [...groups.map((g) => [g.name ?? 'No supplier', g.count, g.amount, g.paid, g.due]), ['Total', t.count, t.amount, t.paid, t.due]] }]);
        return;
      }
    }
    try {
      const all = await this.r.fetch({ limit: ALL_ROWS, offset: 0 });
      if (all.total > all.items.length) this.toast.error(`Only the first ${all.items.length.toLocaleString()} expenses fit in one file. Choose a shorter period.`);
      downloadReportCsv('expenses', 'Expenses', all.head, [{
        headers: ['Date', 'Branch', 'Category', 'Supplier', 'Description', 'Reference', 'Amount', 'Paid', 'Owed'],
        rows: [...all.items.map((e) => [e.date, e.branch, e.category, e.supplier ?? '', e.description ?? '', e.reference ?? '', e.amount, e.paid, e.due]),
               ['Total', '', '', '', '', '', t.amount, t.paid, t.due]],
      }]);
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }
}
