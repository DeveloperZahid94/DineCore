import { HttpClient, HttpParams } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe, PagerComponent, SheetComponent, PAGE_SIZE } from '@dinecore/ui';
import { API_URL, AuthStore, BranchStore, ToastService } from '@dinecore/web-core';
import { TenantFormat, debounce, opsError } from '../orders/ops-shared';
import { todayIn } from '../dashboard/shared/format';
import { downloadCsv } from '../dashboard/shared/csv';
import { ExpenseFormComponent } from './expense-form.component';
import { ExpenseDetailComponent } from './expense-detail.component';
import { SuppliersComponent } from './suppliers.component';
import { ExpenseReportComponent } from './expense-report.component';
import { EXPENSE_STATUS, type Category, type ExpenseDoc, type ExpensePage, type ExpenseRow, type ExpenseSummary, type Supplier } from './expense-shared';

type Tab = 'expenses' | 'suppliers' | 'report';
type Status = 'all' | 'owed' | 'paid' | 'void';
type Preset = 'today' | 'yesterday' | '7d' | '30d' | 'month' | 'custom';

/** Expense tracker: what the branch spends, what it still owes suppliers, and advances. */
@Component({
  selector: 'dc-expenses-page',
  imports: [FormsModule, IconComponent, MoneyPipe, PagerComponent, SheetComponent, ExpenseFormComponent, ExpenseDetailComponent,
    SuppliersComponent, ExpenseReportComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './expenses.page.html',
  styleUrl: './expenses.page.scss',
})
export class ExpensesPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);
  protected readonly auth = inject(AuthStore);
  protected readonly branches = inject(BranchStore);
  protected readonly fmt = inject(TenantFormat);
  protected readonly minor = toMinor;
  protected readonly statusMeta = EXPENSE_STATUS;

  protected readonly tab = signal<Tab>('expenses');
  protected readonly canManage = computed(() => this.auth.can('expense.manage'));
  protected readonly tz = computed(() => this.branches.current()?.timezone ?? 'UTC');
  protected readonly today = computed(() => todayIn(this.tz()));

  // Filters
  protected readonly preset = signal<Preset>('month');
  protected readonly from = signal(`${todayIn(this.tz()).slice(0, 8)}01`);
  protected readonly to = signal(todayIn(this.tz()));
  protected readonly status = signal<Status>('all');
  protected readonly q = signal('');
  protected readonly supplierFilter = signal('');

  // Data
  protected readonly summary = signal<ExpenseSummary | null>(null);
  protected readonly items = signal<ExpenseRow[]>([]);
  protected readonly total = signal(0);
  protected readonly page = signal(1);
  protected readonly pageSize = signal(PAGE_SIZE);
  protected readonly loading = signal(false);
  protected readonly error = signal('');
  protected readonly exporting = signal(false);
  protected readonly suppliers = signal<Supplier[]>([]);
  protected readonly categories = signal<Category[]>([]);
  /** Bumped after any change so the other tabs refresh their balances. */
  protected readonly version = signal(0);

  // Sheets
  protected readonly formOpen = signal(false);
  protected readonly editing = signal<ExpenseDoc | null>(null);
  protected readonly detail = signal<ExpenseDoc | null>(null);
  protected readonly detailOpen = signal(false);
  private seq = 0;

  constructor() {
    void this.fmt.load();
    const searchLater = debounce(() => void this.load(true), 300);
    let firstQ = true;
    effect(() => {
      this.q();
      if (firstQ) {
        firstQ = false;
        return;
      }
      untracked(searchLater);
    });
    effect(() => {
      this.branches.currentId();
      this.status();
      this.supplierFilter();
      untracked(() => {
        void this.load(true);
        void this.loadLookups();
      });
    });
    inject(DestroyRef).onDestroy(() => this.seq++);
  }

  protected applyPreset(p: Preset) {
    const tz = this.tz();
    const today = todayIn(tz);
    this.preset.set(p);
    if (p === 'today') this.setRange(today, today);
    if (p === 'yesterday') this.setRange(todayIn(tz, -1), todayIn(tz, -1));
    if (p === '7d') this.setRange(todayIn(tz, -6), today);
    if (p === '30d') this.setRange(todayIn(tz, -29), today);
    if (p === 'month') this.setRange(`${today.slice(0, 8)}01`, today);
    void this.load(true);
  }

  protected customRange(from: string, to: string) {
    this.preset.set('custom');
    if (from) this.from.set(from);
    if (to) this.to.set(to);
    if (this.from() <= this.to()) void this.load(true);
    else this.error.set('Choose a start date on or before the end date.');
  }

  private setRange(from: string, to: string) {
    this.from.set(from);
    this.to.set(to);
  }

  private params(offset: number, limit: number) {
    let p = new HttpParams().set('branchId', this.branches.currentId() ?? '').set('from', this.from()).set('to', this.to())
      .set('limit', limit).set('offset', offset);
    if (this.status() !== 'all') p = p.set('status', this.status());
    if (this.q().trim()) p = p.set('q', this.q().trim());
    if (this.supplierFilter()) p = p.set('supplierId', this.supplierFilter());
    return p;
  }

  async load(reset = false) {
    if (!this.branches.currentId()) return;
    if (reset) this.page.set(1);
    const seq = ++this.seq;
    this.loading.set(true);
    this.error.set('');
    try {
      const page = await firstValueFrom(this.http.get<ExpensePage>(`${this.api}/api/v1/expenses`, {
        params: this.params((this.page() - 1) * this.pageSize(), this.pageSize()),
      }));
      if (seq !== this.seq) return;
      if (!page.items.length && this.page() > 1 && page.total > 0) {
        this.page.set(Math.ceil(page.total / this.pageSize()));
        void this.load();
        return;
      }
      this.summary.set(page.summary);
      this.items.set(page.items);
      this.total.set(page.total);
    } catch (err) {
      if (seq === this.seq) this.error.set(opsError(err));
    } finally {
      if (seq === this.seq) this.loading.set(false);
    }
  }

  private async loadLookups() {
    const branch = this.branches.currentId();
    if (!branch) return;
    try {
      const [s, c] = await Promise.all([
        firstValueFrom(this.http.get<Supplier[]>(`${this.api}/api/v1/branches/${branch}/suppliers`)),
        firstValueFrom(this.http.get<Category[]>(`${this.api}/api/v1/expense-categories`)),
      ]);
      this.suppliers.set(s);
      this.categories.set(c);
    } catch {
      /* the list still works; the form shows suggestions only */
    }
  }

  protected goPage(p: number) {
    this.page.set(p);
    void this.load();
  }

  protected setPageSize(n: number) {
    this.pageSize.set(n);
    void this.load(true);
  }

  protected add() {
    this.editing.set(null);
    this.formOpen.set(true);
  }

  protected async open(id: string) {
    try {
      this.detail.set(await firstValueFrom(this.http.get<ExpenseDoc>(`${this.api}/api/v1/expenses/${id}`)));
      this.detailOpen.set(true);
    } catch (err) {
      this.toast.error(opsError(err));
    }
  }

  protected startEdit() {
    this.editing.set(this.detail());
    this.detailOpen.set(false);
    this.formOpen.set(true);
  }

  protected onSaved(doc: ExpenseDoc) {
    this.formOpen.set(false);
    this.editing.set(null);
    this.afterChange();
    // Show what was saved when something is still owed, so the next step is obvious.
    if (doc.status !== 'paid') {
      this.detail.set(doc);
      this.detailOpen.set(true);
    }
  }

  protected onDetailChanged(doc: ExpenseDoc) {
    this.detail.set(doc);
    this.afterChange();
  }

  private afterChange() {
    this.version.update((v) => v + 1);
    void this.load();
    void this.loadLookups();
  }

  /** Suppliers tab changed a balance: refresh the list and the form's supplier choices. */
  protected afterChangeFromSuppliers() {
    void this.load();
    void this.loadLookups();
  }

  /** Every matching expense (not just this page), up to 2,000. */
  protected async exportCsv() {
    this.exporting.set(true);
    try {
      const all: ExpenseRow[] = [];
      for (let offset = 0; offset < 2000; offset += 200) {
        const page = await firstValueFrom(this.http.get<ExpensePage>(`${this.api}/api/v1/expenses`, { params: this.params(offset, 200) }));
        all.push(...page.items);
        if (!page.hasMore) break;
      }
      downloadCsv(`dinecore-expenses-${this.from()}_to_${this.to()}.csv`,
        ['Date', 'Category', 'Supplier', 'Note', 'Bill no.', 'Amount', 'Paid', 'Owed', 'Status', 'Pay by'],
        all.map((e) => [e.date, e.category, e.supplier ?? '', e.description ?? '', e.reference ?? '', e.amount, e.paid,
          e.status === 'void' ? '0.00' : e.due, this.statusMeta[e.status].label, e.dueDate ?? '']));
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.exporting.set(false);
    }
  }

  protected rangeLabel() {
    const f = this.from();
    const t = this.to();
    return f === t ? f : `${f} → ${t}`;
  }

  protected supplierName(id: string) {
    return this.suppliers().find((s) => s.id === id)?.name ?? 'Supplier';
  }
}
