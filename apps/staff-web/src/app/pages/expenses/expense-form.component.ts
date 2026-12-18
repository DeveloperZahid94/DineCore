import { AccountSelectComponent } from '../../core/account-select.component';
import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { fromMinor, toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe } from '@dinecore/ui';
import { API_URL, ToastService, newIdempotencyKey } from '@dinecore/web-core';
import { opsError } from '../orders/ops-shared';
import { METHODS, categoryChoices, cleanAmount, type Category, type ExpenseDoc, type PayMethod, type Supplier } from './expense-shared';

type Payment = 'full' | 'part' | 'credit';

/**
 * Add or edit an expense. A new one is paid in full, partly, or bought on
 * credit; any supplier advance can be used first. Whatever is not paid is
 * owed to the supplier, so that case needs one.
 */
@Component({
  selector: 'dc-expense-form',
  imports: [AccountSelectComponent, FormsModule, IconComponent, MoneyPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './expense-form.component.html',
  styleUrl: './expense-form.component.scss',
})
export class ExpenseFormComponent {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);

  readonly branchId = input.required<string>();
  readonly today = input.required<string>();
  readonly currency = input('PKR');
  readonly locale = input('en');
  readonly suppliers = input<Supplier[]>([]);
  readonly categories = input<Category[]>([]);
  /** Set to edit; null to add a new expense. */
  readonly expense = input<ExpenseDoc | null>(null);
  readonly saved = output<ExpenseDoc>();
  readonly cancelled = output<void>();
  readonly supplierAdded = output<void>();

  protected readonly methods = METHODS;
  protected readonly minor = toMinor;

  protected readonly amount = signal('');
  protected readonly category = signal('');
  protected readonly date = signal('');
  protected readonly supplierId = signal('');
  protected readonly description = signal('');
  protected readonly reference = signal('');
  protected readonly dueDate = signal('');
  protected readonly payment = signal<Payment>('full');
  protected readonly method = signal<PayMethod>('cash');
  /** The account the money left (cash drawer, bank…). */
  protected readonly accountId = signal('');
  protected readonly paidNow = signal('');
  protected readonly useAdvance = signal(false);
  protected readonly advanceAmount = signal('');
  protected readonly saving = signal(false);
  protected readonly error = signal('');
  private key = newIdempotencyKey();

  // Adding a supplier without leaving the form.
  protected readonly addingSupplier = signal(false);
  protected readonly newSupplierName = signal('');
  protected readonly newSupplierPhone = signal('');
  protected readonly extraSuppliers = signal<Supplier[]>([]);

  protected readonly editing = computed(() => !!this.expense());
  protected readonly allSuppliers = computed(() => {
    const extra = this.extraSuppliers().filter((x) => !this.suppliers().some((s) => s.id === x.id));
    return [...this.suppliers(), ...extra].filter((s) => !s.archived);
  });
  protected readonly supplier = computed(() => this.allSuppliers().find((s) => s.id === this.supplierId()) ?? null);
  protected readonly choices = computed(() => categoryChoices(this.categories()));
  protected readonly quickChoices = computed(() => this.choices().slice(0, 5));

  protected readonly amountMinor = computed(() => {
    const a = cleanAmount(this.amount());
    return a ? toMinor(a) : 0;
  });
  protected readonly advanceAvail = computed(() => { const s = this.supplier(); return s ? toMinor(s.advance) : 0; });
  protected readonly advanceMinor = computed(() => {
    if (!this.useAdvance() || !this.advanceAvail()) return 0;
    const a = cleanAmount(this.advanceAmount());
    // Never use more advance than the expense itself.
    return a ? Math.min(toMinor(a), this.amountMinor()) : 0;
  });
  protected readonly paidMinor = computed(() => {
    const rest = Math.max(this.amountMinor() - this.advanceMinor(), 0);
    if (this.payment() === 'full') return rest;
    if (this.payment() === 'credit') return 0;
    const p = cleanAmount(this.paidNow());
    return p ? toMinor(p) : 0;
  });
  protected readonly owedMinor = computed(() => this.amountMinor() - this.advanceMinor() - this.paidMinor());

  /** The first thing stopping a save, in plain words (null = ready). */
  protected readonly problem = computed<string | null>(() => {
    if (!this.amountMinor()) return 'Enter the amount spent.';
    if (!this.category().trim()) return 'Choose a category.';
    const e = this.expense();
    if (e) {
      if (this.amountMinor() < toMinor(e.paid)) return `The amount cannot be less than what is already paid.`;
      if (this.amountMinor() > toMinor(e.paid) && !this.supplierId()) return 'Choose the supplier you owe the rest to.';
      return null;
    }
    if (this.advanceMinor() > this.advanceAvail()) return 'That is more than the advance available.';
    if (this.payment() === 'part' && !this.paidMinor()) return 'Enter how much you paid now.';
    if (this.owedMinor() < 0) return 'Paid now is more than the expense.';
    if (this.owedMinor() > 0 && !this.supplierId()) return 'Choose the supplier you owe the rest to.';
    return null;
  });

  constructor() {
    // Load the expense being edited (or reset for a new one).
    effect(() => {
      const e = this.expense();
      const today = this.today();
      untracked(() => {
        this.error.set('');
        this.key = newIdempotencyKey();
        this.amount.set(e?.amount ?? '');
        this.category.set(e?.category ?? '');
        this.date.set(e?.date ?? today);
        this.supplierId.set(e?.supplierId ?? '');
        this.description.set(e?.description ?? '');
        this.reference.set(e?.reference ?? '');
        this.dueDate.set(e?.dueDate ?? '');
        this.payment.set('full');
        this.method.set('cash');
        this.paidNow.set('');
        this.useAdvance.set(false);
        this.advanceAmount.set('');
        this.addingSupplier.set(false);
      });
    });
    // Picking a supplier with an advance offers it, up to the expense amount.
    effect(() => {
      const avail = this.advanceAvail();
      untracked(() => {
        if (this.editing()) return;
        this.useAdvance.set(avail > 0);
        this.advanceAmount.set(avail > 0 ? fromMinor(avail) : '');
      });
    });
  }

  protected fmt(minor: number) {
    return fromMinor(Math.max(0, minor));
  }

  protected setPayment(p: Payment) {
    this.payment.set(p);
    if (p === 'part' && !this.paidNow()) {
      const half = Math.round((this.amountMinor() - this.advanceMinor()) / 2);
      if (half > 0) this.paidNow.set(fromMinor(half));
    }
  }

  protected async addSupplier() {
    const name = this.newSupplierName().trim();
    if (!name) return;
    try {
      const s = await firstValueFrom(this.http.post<{ id: string; version: number; name: string }>(`${this.api}/api/v1/suppliers`,
        { name, phone: this.newSupplierPhone().trim() || null }));
      this.extraSuppliers.update((l) => [...l, {
        id: s.id, name: s.name, phone: null, note: null, version: s.version, archived: false, owed: '0', advance: '0', openBills: 0, lastActivity: null,
      }]);
      this.supplierId.set(s.id);
      this.addingSupplier.set(false);
      this.newSupplierName.set('');
      this.newSupplierPhone.set('');
      this.supplierAdded.emit();
      this.toast.success(`Supplier “${s.name}” added`);
    } catch (err) {
      this.toast.error(opsError(err));
    }
  }

  async save() {
    if (this.problem() || this.saving()) return;
    this.saving.set(true);
    this.error.set('');
    const base = {
      date: this.date() || undefined,
      category: this.category().trim(),
      supplierId: this.supplierId() || null,
      description: this.description().trim() || null,
      reference: this.reference().trim() || null,
      amount: fromMinor(this.amountMinor()),
    };
    try {
      let doc: ExpenseDoc;
      const e = this.expense();
      if (e) {
        doc = await firstValueFrom(this.http.put<ExpenseDoc>(`${this.api}/api/v1/expenses/${e.id}`, {
          ...base, dueDate: this.dueDate() || null, version: e.version,
        }));
        this.toast.success('Expense updated');
      } else {
        doc = await firstValueFrom(this.http.post<ExpenseDoc>(`${this.api}/api/v1/branches/${this.branchId()}/expenses`, {
          ...base,
          dueDate: this.owedMinor() > 0 ? this.dueDate() || null : null,
          paidNow: this.paidMinor() ? fromMinor(this.paidMinor()) : '',
          method: this.method(),
          accountId: this.paidMinor() && this.accountId() ? this.accountId() : undefined,
          fromAdvance: this.advanceMinor() ? fromMinor(this.advanceMinor()) : '',
        }, { headers: { 'Idempotency-Key': this.key } }));
        this.key = newIdempotencyKey();
        this.toast.success(doc.status === 'paid' ? 'Expense saved · paid' : `Expense saved · ${doc.due} owed to ${doc.supplier}`);
      }
      this.saved.emit(doc);
    } catch (err) {
      this.error.set(opsError(err));
    } finally {
      this.saving.set(false);
    }
  }
}
