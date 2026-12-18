import { AccountSelectComponent } from '../../core/account-select.component';
import { MoneyAccountsStore } from '../../core/money-accounts.store';
import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { fromMinor, toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe } from '@dinecore/ui';
import { API_URL, ToastService, newIdempotencyKey } from '@dinecore/web-core';
import { dateTimeIn, opsError } from '../orders/ops-shared';
import { EXPENSE_STATUS, METHODS, cleanAmount, methodLabel, type ExpenseDoc } from './expense-shared';

/** One expense: what is owed, its payments, and paying / voiding it. */
@Component({
  selector: 'dc-expense-detail',
  imports: [AccountSelectComponent, FormsModule, IconComponent, MoneyPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './expense-detail.component.html',
  styleUrl: './expense-detail.component.scss',
})
export class ExpenseDetailComponent {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);

  readonly expense = input.required<ExpenseDoc>();
  readonly canManage = input(false);
  readonly today = input.required<string>();
  readonly tz = input('UTC');
  readonly currency = input('PKR');
  readonly locale = input('en');
  readonly changed = output<ExpenseDoc>();
  readonly edit = output<void>();
  readonly closed = output<void>();

  protected readonly status = EXPENSE_STATUS;
  protected readonly methods = METHODS;
  protected readonly methodLabel = methodLabel;
  protected readonly minor = toMinor;

  protected readonly payAmount = signal('');
  /** An account id, or 'advance' (from the supplier's advance). '' until the accounts load. */
  protected readonly payAccount = signal('');
  private readonly accounts = inject(MoneyAccountsStore);
  protected readonly payDate = signal('');
  protected readonly payNote = signal('');
  protected readonly paying = signal(false);
  private payKey: { key: string; sig: string } | null = null;

  /** What is being voided: the whole expense, or one payment. */
  protected readonly voiding = signal<{ kind: 'expense' } | { kind: 'payment'; id: string; label: string } | null>(null);
  protected readonly reason = signal('');
  protected readonly busy = signal(false);

  protected readonly dueMinor = computed(() => toMinor(this.expense().due));
  protected readonly advanceMinor = computed(() => toMinor(this.expense().advanceAvailable));
  protected readonly paidPct = computed(() => {
    const e = this.expense();
    const a = toMinor(e.amount);
    return a ? Math.min(100, Math.round((toMinor(e.paid) / a) * 100)) : 0;
  });
  protected readonly open = computed(() => this.expense().status === 'unpaid' || this.expense().status === 'partial');
  protected readonly payProblem = computed<string | null>(() => {
    const a = cleanAmount(this.payAmount());
    if (!a || !toMinor(a)) return 'Enter the amount paid.';
    if (toMinor(a) > this.dueMinor()) return 'That is more than what is owed.';
    if (this.payAccount() === 'advance' && toMinor(a) > this.advanceMinor()) return 'That is more than the advance available.';
    return null;
  });

  constructor() {
    effect(() => {
      const e = this.expense();
      untracked(() => {
        const due = toMinor(e.due);
        const adv = toMinor(e.advanceAvailable);
        const list = this.accounts.listFor(e.branchId) ?? [];
        this.payAccount.set(adv > 0 ? 'advance' : this.accounts.defaultFor(list, 'pay', e.branchId));
        this.payAmount.set(due ? fromMinor(adv > 0 ? Math.min(adv, due) : due) : '');
        this.payDate.set(this.today());
        this.payNote.set('');
        this.voiding.set(null);
      });
    });
  }

  protected setAccount(id: string) {
    this.payAccount.set(id);
    const due = this.dueMinor();
    if (id === 'advance') this.payAmount.set(fromMinor(Math.min(this.advanceMinor(), due)));
    else if (!cleanAmount(this.payAmount())) this.payAmount.set(fromMinor(due));
  }

  protected payAll() {
    this.payAmount.set(fromMinor(this.payAccount() === 'advance' ? Math.min(this.advanceMinor(), this.dueMinor()) : this.dueMinor()));
  }

  protected async pay() {
    if (this.payProblem() || this.paying()) return;
    const e = this.expense();
    const adv = this.payAccount() === 'advance';
    const body = {
      amount: cleanAmount(this.payAmount()), method: adv ? 'advance' : this.payAccount() ? undefined : 'cash',
      accountId: adv ? undefined : this.payAccount() || undefined, paidOn: this.payDate() || undefined, note: this.payNote().trim() || null,
    };
    const sig = JSON.stringify([e.id, body]);
    if (!this.payKey || this.payKey.sig !== sig) this.payKey = { key: newIdempotencyKey(), sig };
    this.paying.set(true);
    try {
      const doc = await firstValueFrom(this.http.post<ExpenseDoc>(`${this.api}/api/v1/expenses/${e.id}/payments`, body,
        { headers: { 'Idempotency-Key': this.payKey.key } }));
      this.payKey = null;
      this.toast.success(doc.status === 'paid' ? 'Paid in full' : `Payment recorded · ${doc.due} still owed`);
      this.changed.emit(doc);
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.paying.set(false);
    }
  }

  protected askVoidPayment(id: string, label: string) {
    this.reason.set('');
    this.voiding.set({ kind: 'payment', id, label });
  }

  protected askVoidExpense() {
    this.reason.set('');
    this.voiding.set({ kind: 'expense' });
  }

  protected async confirmVoid() {
    const v = this.voiding();
    if (!v || this.reason().trim().length < 3 || this.busy()) return;
    this.busy.set(true);
    try {
      const url = v.kind === 'expense'
        ? `${this.api}/api/v1/expenses/${this.expense().id}/void`
        : `${this.api}/api/v1/expense-payments/${v.id}/void`;
      await firstValueFrom(this.http.post(url, { reason: this.reason().trim() }));
      this.toast.success(v.kind === 'expense' ? 'Expense voided' : 'Payment voided');
      this.voiding.set(null);
      this.changed.emit(await firstValueFrom(this.http.get<ExpenseDoc>(`${this.api}/api/v1/expenses/${this.expense().id}`)));
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected when(iso: string | null) {
    return dateTimeIn(iso, this.tz(), this.locale());
  }
}
