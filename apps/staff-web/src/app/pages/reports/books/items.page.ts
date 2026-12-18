import { ChangeDetectionStrategy, Component, computed, signal } from '@angular/core';
import type { ItemSales } from '@dinecore/contracts';
import { PagesComponent, paged } from '@dinecore/ui';
import { ReportFrameComponent } from './report-frame.component';
import { AmountPipe, CountPipe, useReport } from './use-report';
import { downloadReportCsv } from './report-util';

type View = 'dish' | 'category';

@Component({
  selector: 'dc-report-items',
  imports: [ReportFrameComponent, AmountPipe, CountPipe, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-report-frame title="Item sales" [head]="r.data()?.head ?? null" [loading]="r.loading()" [error]="r.error()" (csv)="csv()"
                     [beforePrint]="showAll" [afterPrint]="showPages">
      <label filters class="dc-field"><span>Show</span>
        <select class="dc-select" (change)="view.set($any($event.target).value)">
          <option value="dish" [selected]="view() === 'dish'">By dish</option>
          <option value="category" [selected]="view() === 'category'">By category</option>
        </select></label>
      @if (view() === 'dish') {
        <label filters class="dc-field"><span>Category</span>
          <select class="dc-select" (change)="category.set($any($event.target).value)">
            <option value="" [selected]="!category()">All categories</option>
            @for (c of r.data()?.categories ?? []; track c.category) { <option [value]="c.category" [selected]="c.category === category()">{{ c.category }}</option> }
          </select></label>
      }

      @if (r.data(); as d) {
        <div class="rpt-table-wrap">
          @if (view() === 'category') {
            <table>
              <thead><tr><th scope="col">Category</th><th scope="col" class="num">Dishes</th><th scope="col" class="num">Quantity</th>
                <th scope="col" class="num">Amount</th><th scope="col" class="num">Share</th></tr></thead>
              <tbody>
                @for (c of d.categories; track c.category) {
                  <tr><td>{{ c.category }}</td><td class="num">{{ c.dishes | cnt }}</td><td class="num">{{ c.quantity | cnt }}</td>
                    <td class="num">{{ c.amount | amt }}</td><td class="num">{{ c.share ?? 0 }}%</td></tr>
                } @empty { <tr><td colspan="5" class="rpt-empty">Nothing sold in this period.</td></tr> }
              </tbody>
              <tfoot><tr><td>Total</td><td class="num">{{ d.totals.dishes | cnt }}</td><td class="num">{{ d.totals.quantity | cnt }}</td>
                <td class="num">{{ d.totals.amount | amt }}</td><td class="num">100%</td></tr></tfoot>
            </table>
          } @else {
            <table>
              <thead><tr><th scope="col">Dish</th><th scope="col">Category</th><th scope="col" class="num">Quantity</th>
                <th scope="col" class="num">Bills</th><th scope="col" class="num">Amount</th><th scope="col" class="num">Share</th></tr></thead>
              <tbody>
                @for (i of (printing() ? shown() : list.items()); track i.category + i.name) {
                  <tr><td>{{ i.name }}</td><td>{{ i.category }}</td><td class="num">{{ i.quantity | cnt }}</td><td class="num">{{ i.bills | cnt }}</td>
                    <td class="num">{{ i.amount | amt }}</td><td class="num">{{ i.share ?? 0 }}%</td></tr>
                } @empty { <tr><td colspan="6" class="rpt-empty">Nothing sold in this period.</td></tr> }
              </tbody>
              <tfoot><tr><td colspan="2">Total</td><td class="num">{{ sum().quantity | cnt }}</td><td></td><td class="num">{{ sum().amount | amt }}</td><td></td></tr></tfoot>
            </table>
            @if (!printing()) { <div class="no-print"><dc-pages [of]="list" label="Dish pages" /></div> }
          }
        </div>
      }
    </dc-report-frame>
  `,
})
export class ItemsReportPage {
  protected readonly r = useReport<ItemSales>('item-sales');
  protected readonly view = signal<View>('dish');
  protected readonly category = signal('');
  protected readonly shown = computed(() => (this.r.data()?.items ?? []).filter((i) => !this.category() || i.category === this.category()));
  protected readonly list = paged(() => this.shown(), () => [this.r.data(), this.category()]);
  /** Totals of what is shown, from the database's per-category sums (exact). */
  protected readonly sum = computed(() => {
    const d = this.r.data();
    if (!d) return { quantity: 0, amount: '0' };
    if (!this.category()) return { quantity: d.totals.quantity, amount: d.totals.amount };
    const c = d.categories.find((x) => x.category === this.category());
    return { quantity: c?.quantity ?? 0, amount: c?.amount ?? '0' };
  });
  protected readonly printing = signal(false);
  protected readonly showAll = async () => this.printing.set(true);
  protected readonly showPages = () => this.printing.set(false);

  protected csv() {
    const d = this.r.data();
    if (!d) return;
    if (this.view() === 'category') {
      downloadReportCsv('item-sales-by-category', 'Item sales by category', d.head, [{
        headers: ['Category', 'Dishes', 'Quantity', 'Amount', 'Share %'],
        rows: [...d.categories.map((c) => [c.category, c.dishes, c.quantity, c.amount, c.share ?? 0]),
               ['Total', d.totals.dishes, d.totals.quantity, d.totals.amount, 100]],
      }]);
      return;
    }
    downloadReportCsv('item-sales', this.category() ? `Item sales · ${this.category()}` : 'Item sales', d.head, [{
      headers: ['Dish', 'Category', 'Quantity', 'Bills', 'Amount', 'Share %'],
      rows: [...this.shown().map((i) => [i.name, i.category, i.quantity, i.bills, i.amount, i.share ?? 0]),
             ['Total', '', this.sum().quantity, '', this.sum().amount, '']],
    }]);
  }
}
