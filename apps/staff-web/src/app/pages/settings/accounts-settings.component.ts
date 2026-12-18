import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { MONEY_ACCOUNT_KIND_LABEL, type MoneyAccount, type MoneyAccountKind } from '@dinecore/contracts';
import { IconComponent, MoneyPipe, PAGE_SIZE, PagerComponent, SheetComponent } from '@dinecore/ui';
import { API_URL, BranchStore, ToastService, newIdempotencyKey } from '@dinecore/web-core';
import { MoneyAccountsStore } from '../../core/money-accounts.store';
import { TenantInfoService } from '../dashboard/shared/tenant-info.service';
import { opsError } from '../orders/ops-shared';
import { signedMinor } from '../reports/books/report-util';

interface Transfer { id: string; from: string; to: string; amount: string; date: string; note: string | null; by: string | null; voided: boolean; voidReason: string | null }
interface Draft { id: string | null; version: number | null; name: string; kind: MoneyAccountKind; branchId: string; number: string; openingBalance: string; openingDate: string }

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Settings → Accounts: where the restaurant's money is (cash drawer, bank, card machine, wallet).
 * Every payment taken and every expense or salary paid names one of these, so balances and the
 * Accounts report are exact. Money moved between them (cash banked) is recorded here.
 */
@Component({
  selector: 'dc-accounts-settings',
  imports: [FormsModule, IconComponent, MoneyPipe, SheetComponent, PagerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="dc-card">
      <header class="head">
        <h2><span class="dc-icon-tile dc-icon-tile--success"><dc-icon name="wallet" [size]="18" /></span>Accounts</h2>
        <div class="acts">
          <button type="button" class="dc-btn" (click)="openMove()" [disabled]="open().length < 2"><dc-icon name="transfer" [size]="16" />Move money</button>
          <button type="button" class="dc-btn dc-btn--primary" (click)="edit(null)"><dc-icon name="plus" [size]="16" />Add account</button>
        </div>
      </header>
      <p class="dc-muted">Every payment you take and every expense or salary you pay says which account it went into or came from.</p>

      <div class="dc-table-wrap">
        <table class="dc-table">
          <thead><tr><th scope="col">Account</th><th scope="col">Type</th><th scope="col">Branch</th><th scope="col">Number</th>
            <th scope="col" class="num">Balance</th><th scope="col"><span class="dc-sr-only">Actions</span></th></tr></thead>
          <tbody>
            @for (a of accounts(); track a.id) {
              <tr [class.closed]="a.archived">
                <td><strong>{{ a.name }}</strong>@if (a.archived) { <span class="dc-badge">Closed</span> }</td>
                <td>{{ kind[a.kind] }}</td><td>{{ a.branchName ?? 'All branches' }}</td><td>{{ a.number ?? '' }}</td>
                <td class="num" [class.neg]="minor(a.balance) < 0">{{ minor(a.balance) | money: fmt.currency() : fmt.locale() }}</td>
                <td class="row-acts">
                  @if (!a.archived) {
                    <button type="button" class="dc-btn dc-btn--sm" (click)="edit(a)"><dc-icon name="edit" [size]="14" />Edit</button>
                    <button type="button" class="dc-btn dc-btn--ghost dc-btn--sm" (click)="closing.set(a)"><dc-icon name="archive" [size]="14" />Close</button>
                  }
                </td>
              </tr>
            } @empty { <tr><td colspan="6" class="dc-faint">No accounts yet. Add your cash drawer and bank accounts.</td></tr> }
          </tbody>
        </table>
      </div>
    </section>

    <section class="dc-card">
      <h2><span class="dc-icon-tile dc-icon-tile--info"><dc-icon name="transfer" [size]="18" /></span>Money moved</h2>
      <div class="dc-table-wrap">
        <table class="dc-table">
          <thead><tr><th scope="col">Date</th><th scope="col">From</th><th scope="col">To</th><th scope="col">Note</th><th scope="col" class="num">Amount</th>
            <th scope="col"><span class="dc-sr-only">Actions</span></th></tr></thead>
          <tbody>
            @for (t of transfers(); track t.id) {
              <tr [class.closed]="t.voided">
                <td>{{ t.date }}</td><td>{{ t.from }}</td><td>{{ t.to }}</td>
                <td>{{ t.voided ? 'Undone: ' + t.voidReason : (t.note ?? '') }}</td>
                <td class="num">{{ minor(t.amount) | money: fmt.currency() : fmt.locale() }}</td>
                <td class="row-acts">@if (!t.voided) { <button type="button" class="dc-btn dc-btn--ghost dc-btn--sm" (click)="undoing.set(t); reason.set('')">Undo</button> }</td>
              </tr>
            } @empty { <tr><td colspan="6" class="dc-faint">No money moved between accounts yet.</td></tr> }
          </tbody>
        </table>
      </div>
      <dc-pager [total]="transferTotal()" [page]="page()" [pageSize]="size" [sizes]="[]" label="Transfer pages" (pageChange)="goPage($event)" />
    </section>

    <dc-sheet [open]="!!draft()" [label]="draft()?.id ? 'Edit account' : 'Add account'" (closed)="draft.set(null)">
      @if (draft(); as d) {
        <form class="sheet-form" (ngSubmit)="save()">
          <h2>{{ d.id ? 'Edit account' : 'Add account' }}</h2>
          <label class="dc-field"><span>Name</span>
            <input class="dc-input" name="name" maxlength="60" required [(ngModel)]="d.name" placeholder="e.g. Cash drawer, Meezan Bank, JazzCash" /></label>
          <div class="row2">
            <label class="dc-field"><span>Type</span>
              <select class="dc-select" name="kind" [(ngModel)]="d.kind">
                @for (k of kinds; track k) { <option [value]="k">{{ kind[k] }}</option> }
              </select></label>
            <label class="dc-field"><span>Branch</span>
              <select class="dc-select" name="branch" [(ngModel)]="d.branchId">
                <option value="">All branches</option>
                @for (b of branches.branches(); track b.id) { <option [value]="b.id">{{ b.name }}</option> }
              </select></label>
          </div>
          <label class="dc-field"><span>Account number (optional)</span>
            <input class="dc-input" name="number" maxlength="60" [(ngModel)]="d.number" placeholder="IBAN, account or wallet number" /></label>
          <div class="row2">
            <label class="dc-field"><span>Opening balance</span>
              <input class="dc-input" name="open" inputmode="decimal" [(ngModel)]="d.openingBalance" placeholder="0" /></label>
            <label class="dc-field"><span>On</span>
              <input class="dc-input" type="date" name="openDate" [max]="todayIso" [(ngModel)]="d.openingDate" /></label>
          </div>
          <small class="dc-faint">The balance on that day, before anything recorded here. Money moves count from then.</small>
          @if (error()) { <p class="dc-error">{{ error() }}</p> }
          <div class="actions"><button type="button" class="dc-btn" (click)="draft.set(null)">Cancel</button>
            <button type="submit" class="dc-btn dc-btn--primary" [disabled]="busy() || !d.name.trim()"><dc-icon name="save" [size]="16" />Save</button></div>
        </form>
      }
    </dc-sheet>

    <dc-sheet [open]="moving()" label="Move money" (closed)="moving.set(false)">
      <form class="sheet-form" (ngSubmit)="move()">
        <h2>Move money</h2>
        <div class="row2">
          <label class="dc-field"><span>From</span>
            <select class="dc-select" name="from" [(ngModel)]="from">
              @for (a of open(); track a.id) { <option [value]="a.id">{{ a.name }} · {{ minor(a.balance) | money: fmt.currency() : fmt.locale() }}</option> }
            </select></label>
          <label class="dc-field"><span>To</span>
            <select class="dc-select" name="to" [(ngModel)]="to">
              @for (a of open(); track a.id) { <option [value]="a.id">{{ a.name }}</option> }
            </select></label>
        </div>
        <div class="row2">
          <label class="dc-field"><span>Amount</span><input class="dc-input" name="amt" inputmode="decimal" [(ngModel)]="amount" /></label>
          <label class="dc-field"><span>Date</span><input class="dc-input" type="date" name="day" [max]="todayIso" [(ngModel)]="day" /></label>
        </div>
        <label class="dc-field"><span>Note (optional)</span><input class="dc-input" name="note" maxlength="200" [(ngModel)]="note" placeholder="e.g. Evening cash deposit" /></label>
        @if (error()) { <p class="dc-error">{{ error() }}</p> }
        <div class="actions"><button type="button" class="dc-btn" (click)="moving.set(false)">Cancel</button>
          <button type="submit" class="dc-btn dc-btn--primary" [disabled]="busy() || !amount.trim() || from === to"><dc-icon name="transfer" [size]="16" />Move</button></div>
      </form>
    </dc-sheet>

    <dc-sheet [open]="!!closing()" label="Close account" (closed)="closing.set(null)">
      @if (closing(); as a) {
        <div class="sheet-form">
          <h2>Close {{ a.name }}?</h2>
          <p class="dc-muted">Closed accounts can't take new payments. Its history stays in the reports. Move its money to another account first.</p>
          @if (error()) { <p class="dc-error">{{ error() }}</p> }
          <div class="actions"><button type="button" class="dc-btn" (click)="closing.set(null)">Cancel</button>
            <button type="button" class="dc-btn dc-btn--danger" [disabled]="busy()" (click)="close(a)">Close account</button></div>
        </div>
      }
    </dc-sheet>

    <dc-sheet [open]="!!undoing()" label="Undo a money move" (closed)="undoing.set(null)">
      @if (undoing(); as t) {
        <form class="sheet-form" (ngSubmit)="undo(t)">
          <h2>Undo moving {{ minor(t.amount) | money: fmt.currency() : fmt.locale() }}?</h2>
          <p class="dc-muted">From {{ t.from }} to {{ t.to }} on {{ t.date }}. The money goes back.</p>
          <label class="dc-field"><span>Why</span><input class="dc-input" name="why" maxlength="300" [ngModel]="reason()" (ngModelChange)="reason.set($event)" /></label>
          @if (error()) { <p class="dc-error">{{ error() }}</p> }
          <div class="actions"><button type="button" class="dc-btn" (click)="undoing.set(null)">Cancel</button>
            <button type="submit" class="dc-btn dc-btn--danger" [disabled]="busy() || reason().trim().length < 3">Undo</button></div>
        </form>
      }
    </dc-sheet>
  `,
  styles: `
    :host { display: grid; gap: var(--dc-space-4); }
    .head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
    .head h2, h2 { display: flex; align-items: center; gap: 10px; margin: 0 0 6px; font-size: var(--dc-text-lg); }
    .acts, .row-acts { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
    .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    tr.closed td { color: var(--dc-text-faint); }
    .neg { color: var(--dc-danger); }
    .dc-badge { margin-left: 8px; }
    .sheet-form { display: grid; gap: 12px; padding: var(--dc-space-5); }
    .sheet-form h2 { margin: 0; }
    .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    .actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 4px; }
    @media (max-width: 520px) { .row2 { grid-template-columns: 1fr; } }
  `,
})
export class AccountsSettingsComponent {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);
  private readonly store = inject(MoneyAccountsStore);
  protected readonly branches = inject(BranchStore);
  protected readonly fmt = inject(TenantInfoService);

  protected readonly kind = MONEY_ACCOUNT_KIND_LABEL;
  protected readonly kinds = Object.keys(MONEY_ACCOUNT_KIND_LABEL) as MoneyAccountKind[];
  protected readonly todayIso = today();
  protected readonly size = PAGE_SIZE;
  protected readonly accounts = signal<MoneyAccount[]>([]);
  protected readonly open = computed(() => this.accounts().filter((a) => !a.archived));
  protected readonly transfers = signal<Transfer[]>([]);
  protected readonly transferTotal = signal(0);
  protected readonly page = signal(1);

  protected readonly draft = signal<Draft | null>(null);
  protected readonly moving = signal(false);
  protected readonly closing = signal<MoneyAccount | null>(null);
  protected readonly undoing = signal<Transfer | null>(null);
  protected readonly reason = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected from = '';
  protected to = '';
  protected amount = '';
  protected day = today();
  protected note = '';
  private moveKey = newIdempotencyKey();

  constructor() {
    void this.fmt.load().catch(() => undefined);
    void this.load();
  }

  /** Balances can be below zero (more paid out than came in). */
  protected minor(v: string | null | undefined) {
    return signedMinor(v);
  }

  private async load() {
    try {
      const [list, moves] = await Promise.all([
        firstValueFrom(this.http.get<MoneyAccount[]>(`${this.api}/api/v1/money-accounts`, { params: { archived: 'true' } })),
        firstValueFrom(this.http.get<{ total: number; items: Transfer[] }>(`${this.api}/api/v1/account-transfers`,
          { params: { limit: this.size, offset: (this.page() - 1) * this.size } })),
      ]);
      this.accounts.set(list);
      this.transfers.set(moves.items);
      this.transferTotal.set(moves.total);
    } catch (err) {
      this.toast.error(opsError(err));
    }
  }

  protected goPage(p: number) {
    this.page.set(p);
    void this.load();
  }

  protected edit(a: MoneyAccount | null) {
    this.error.set('');
    this.draft.set(a
      ? { id: a.id, version: a.version, name: a.name, kind: a.kind, branchId: a.branchId ?? '', number: a.number ?? '', openingBalance: a.openingBalance, openingDate: a.openingDate }
      : { id: null, version: null, name: '', kind: 'cash', branchId: this.branches.currentId() ?? '', number: '', openingBalance: '', openingDate: today() });
  }

  protected openMove() {
    const list = this.open();
    this.error.set('');
    this.from = list.find((a) => a.kind === 'cash')?.id ?? list[0]?.id ?? '';
    this.to = list.find((a) => a.id !== this.from && a.kind === 'bank')?.id ?? list.find((a) => a.id !== this.from)?.id ?? '';
    this.amount = '';
    this.day = today();
    this.note = '';
    this.moveKey = newIdempotencyKey();
    this.moving.set(true);
  }

  protected async save() {
    const d = this.draft();
    if (!d) return;
    const body = {
      name: d.name.trim(), kind: d.kind, branchId: d.branchId || null, number: d.number.trim() || null,
      openingBalance: d.openingBalance.trim().replace(/,/g, ''), openingDate: d.openingDate || undefined, version: d.version ?? undefined,
    };
    await this.run(async () => {
      if (d.id) await firstValueFrom(this.http.put(`${this.api}/api/v1/money-accounts/${d.id}`, body));
      else await firstValueFrom(this.http.post(`${this.api}/api/v1/money-accounts`, body));
      this.draft.set(null);
      this.toast.success(d.id ? 'Account saved' : 'Account added');
    });
  }

  protected async move() {
    await this.run(async () => {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/account-transfers`,
        { fromAccountId: this.from, toAccountId: this.to, amount: this.amount.trim().replace(/,/g, ''), date: this.day || undefined, note: this.note.trim() || null },
        { headers: { 'Idempotency-Key': this.moveKey } }));
      this.moving.set(false);
      this.toast.success('Money moved');
    });
  }

  protected async close(a: MoneyAccount) {
    await this.run(async () => {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/money-accounts/${a.id}/archive`, {}));
      this.closing.set(null);
      this.toast.success(`${a.name} closed`);
    });
  }

  protected async undo(t: Transfer) {
    await this.run(async () => {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/account-transfers/${t.id}/void`, { reason: this.reason().trim() }));
      this.undoing.set(null);
      this.toast.success('Money move undone');
    });
  }

  private async run(fn: () => Promise<void>) {
    this.busy.set(true);
    this.error.set('');
    try {
      await fn();
      this.store.refresh();
      await this.load();
    } catch (err) {
      this.error.set(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }
}
