import { AccountSelectComponent } from '../../core/account-select.component';
import { HttpClient, HttpParams } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { toMinor } from '@dinecore/domain';
import { IconComponent, MoneyPipe, PagesComponent, SheetComponent, paged } from '@dinecore/ui';
import { API_URL, ToastService, newIdempotencyKey } from '@dinecore/web-core';
import { opsError } from '../orders/ops-shared';
import { downloadCsv } from '../dashboard/shared/csv';
import { METHODS, cleanAmount, methodLabel, type PayMethod, type Supplier, type SupplierLedger } from './expense-shared';

/** Suppliers with what is owed to them and the advance held, their statement, and advances. */
@Component({
  selector: 'dc-suppliers',
  imports: [AccountSelectComponent, FormsModule, IconComponent, MoneyPipe, SheetComponent, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './suppliers.component.html',
  styleUrl: './suppliers.component.scss',
})
export class SuppliersComponent {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);

  readonly branchId = input.required<string>();
  readonly canManage = input(false);
  readonly today = input.required<string>();
  readonly currency = input('PKR');
  readonly locale = input('en');
  /** Bumped by the page after an expense changes, to refresh balances. */
  readonly refresh = input(0);
  readonly openExpense = output<string>();
  readonly changed = output<void>();

  protected readonly minor = toMinor;
  protected readonly methods = METHODS;
  protected readonly methodLabel = methodLabel;

  protected readonly list = signal<Supplier[]>([]);
  protected readonly loading = signal(false);
  protected readonly q = signal('');
  protected readonly visible = computed(() => {
    const q = this.q().trim().toLowerCase();
    return q ? this.list().filter((s) => s.name.toLowerCase().includes(q) || (s.phone ?? '').includes(q)) : this.list();
  });
  protected readonly shown = paged(() => this.visible(), () => this.q());
  protected readonly totals = computed(() => this.list().reduce(
    (t, s) => ({ owed: t.owed + toMinor(s.owed), advance: t.advance + toMinor(s.advance), open: t.open + s.openBills }),
    { owed: 0, advance: 0, open: 0 }));

  // Add / edit
  protected readonly editing = signal<Supplier | 'new' | null>(null);
  protected readonly fName = signal('');
  protected readonly fPhone = signal('');
  protected readonly fNote = signal('');
  protected readonly saving = signal(false);

  // Statement
  protected readonly ledger = signal<SupplierLedger | null>(null);
  protected readonly ledgerFor = signal<Supplier | null>(null);
  protected readonly openBills = paged(() => this.ledger()?.open, () => this.ledgerFor());
  protected readonly history = paged(() => this.ledger()?.entries, () => this.ledgerFor());
  protected readonly advAmount = signal('');
  protected readonly advMethod = signal<PayMethod>('cash');
  /** The account the advance was paid from. */
  protected readonly advAccount = signal('');
  protected readonly advNote = signal('');
  protected readonly advOpen = signal(false);
  protected readonly advBusy = signal(false);
  private advKey: { key: string; sig: string } | null = null;
  protected readonly voidingId = signal<string | null>(null);
  protected readonly voidReason = signal('');

  constructor() {
    effect(() => {
      this.branchId();
      this.refresh();
      untracked(() => void this.load());
    });
  }

  async load() {
    this.loading.set(true);
    try {
      this.list.set(await firstValueFrom(this.http.get<Supplier[]>(`${this.api}/api/v1/branches/${this.branchId()}/suppliers`)));
      const l = this.ledgerFor();
      if (l) await this.openLedger(l, false);
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.loading.set(false);
    }
  }

  protected startEdit(s: Supplier | 'new') {
    this.editing.set(s);
    this.fName.set(s === 'new' ? '' : s.name);
    this.fPhone.set(s === 'new' ? '' : s.phone ?? '');
    this.fNote.set(s === 'new' ? '' : s.note ?? '');
  }

  protected async saveSupplier() {
    const s = this.editing();
    if (!s || !this.fName().trim() || this.saving()) return;
    this.saving.set(true);
    const body = { name: this.fName().trim(), phone: this.fPhone().trim() || null, note: this.fNote().trim() || null };
    try {
      if (s === 'new') await firstValueFrom(this.http.post(`${this.api}/api/v1/suppliers`, body));
      else await firstValueFrom(this.http.put(`${this.api}/api/v1/suppliers/${s.id}`, { ...body, version: s.version }));
      this.toast.success(s === 'new' ? 'Supplier added' : 'Supplier updated');
      this.editing.set(null);
      await this.load();
      this.changed.emit();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.saving.set(false);
    }
  }

  protected async archive(s: Supplier) {
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/suppliers/${s.id}/archive`, {}));
      this.toast.success(`${s.name} archived`);
      this.editing.set(null);
      this.closeLedger();
      await this.load();
      this.changed.emit();
    } catch (err) {
      this.toast.error(opsError(err));
    }
  }

  protected async openLedger(s: Supplier, reset = true) {
    this.ledgerFor.set(s);
    if (reset) {
      this.ledger.set(null);
      this.advOpen.set(false);
      this.voidingId.set(null);
    }
    try {
      this.ledger.set(await firstValueFrom(this.http.get<SupplierLedger>(`${this.api}/api/v1/suppliers/${s.id}/ledger`, {
        params: new HttpParams().set('branchId', this.branchId()),
      })));
    } catch (err) {
      this.toast.error(opsError(err));
      this.ledgerFor.set(null);
    }
  }

  protected closeLedger() {
    this.ledgerFor.set(null);
    this.ledger.set(null);
  }

  protected startAdvance(s: Supplier) {
    void this.openLedger(s).then(() => this.advOpen.set(true));
  }

  protected async giveAdvance() {
    const s = this.ledgerFor();
    const amount = cleanAmount(this.advAmount());
    if (!s || !amount || !toMinor(amount) || this.advBusy()) return;
    const body = { supplierId: s.id, amount, accountId: this.advAccount() || undefined, method: this.advAccount() ? undefined : this.advMethod(), note: this.advNote().trim() || null };
    const sig = JSON.stringify(body);
    if (!this.advKey || this.advKey.sig !== sig) this.advKey = { key: newIdempotencyKey(), sig };
    this.advBusy.set(true);
    try {
      const l = await firstValueFrom(this.http.post<SupplierLedger>(`${this.api}/api/v1/branches/${this.branchId()}/supplier-advances`, body,
        { headers: { 'Idempotency-Key': this.advKey.key } }));
      this.advKey = null;
      this.ledger.set(l);
      this.advOpen.set(false);
      this.advAmount.set('');
      this.advNote.set('');
      this.toast.success(`Advance given · ${s.name} now holds ${l.advance}`);
      void this.load();
      this.changed.emit();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.advBusy.set(false);
    }
  }

  protected async voidEntry(id: string) {
    if (this.voidReason().trim().length < 3) return;
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/expense-payments/${id}/void`, { reason: this.voidReason().trim() }));
      this.toast.success('Voided');
      this.voidingId.set(null);
      this.voidReason.set('');
      await this.load();
      this.changed.emit();
    } catch (err) {
      this.toast.error(opsError(err));
    }
  }

  protected exportStatement() {
    const l = this.ledger();
    if (!l) return;
    const label: Record<string, string> = { bill: 'Bill', payment: 'Payment', advance: 'Advance given', from_advance: 'Paid from advance' };
    downloadCsv(`statement-${l.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-${this.today()}.csv`,
      ['Date', 'Type', 'Details', 'Method', 'Bill amount', 'Paid', 'Voided'],
      l.entries.map((e) => [e.date, label[e.type], [e.text, e.reference ? 'No. ' + e.reference : ''].filter(Boolean).join(' · '),
        e.method ? methodLabel(e.method) : '', e.type === 'bill' ? e.amount : '', e.type === 'bill' ? '' : e.amount, e.voided ? 'yes' : '']));
  }
}
