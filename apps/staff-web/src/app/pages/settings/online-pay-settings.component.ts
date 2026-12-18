import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { MONEY_ACCOUNT_KIND_LABEL, type MoneyAccount, type PayOption } from '@dinecore/contracts';
import { IconComponent, SheetComponent } from '@dinecore/ui';
import { API_URL, BranchStore, ToastService, mediaUrl } from '@dinecore/web-core';
import { opsError } from '../orders/ops-shared';

interface Draft {
  id: string | null; version: number | null; label: string; accountId: string; branchId: string;
  accountTitle: string; accountNumber: string; qrUrl: string | null; instructions: string; isActive: boolean;
}

/**
 * Settings → Online payment: the ways guests may pay from their table (Google Pay, JazzCash,
 * Raast…): the QR picture they scan, the account details, and the account the money lands in.
 * Tables choose whether to offer it (Tables & QR). A cashier confirms every payment.
 */
@Component({
  selector: 'dc-online-pay-settings',
  imports: [FormsModule, RouterLink, IconComponent, SheetComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="dc-card">
      <header class="head">
        <h2><span class="dc-icon-tile dc-icon-tile--info"><dc-icon name="qr" [size]="18" /></span>Online payment</h2>
        <button type="button" class="dc-btn dc-btn--primary" (click)="edit(null)" [disabled]="!payInto().length"><dc-icon name="plus" [size]="16" />Add a way to pay</button>
      </header>
      <ol class="how">
        <li>Add each way guests can pay you, such as Google Pay, JazzCash, Easypaisa or Raast: upload its QR code and the account details.</li>
        <li>Switch <strong>Online payment</strong> on for the tables that should offer it, in <a routerLink="/tables">Tables &amp; QR</a>.</li>
        <li>Once their bill is ready, guests there see <strong>Pay online</strong>, pay in their own app and tap <strong>I've paid</strong>.
          A cashier checks the money arrived and confirms it on the Cashier screen. Only then is the bill paid.</li>
      </ol>
      @if (!payInto().length && loaded()) {
        <p class="dc-alert dc-alert--info">First add the bank or mobile-wallet account the money goes into, in the <strong>Accounts</strong> tab.</p>
      }

      <div class="options">
        @for (o of options(); track o.id) {
          <article class="option" [class.off]="!o.isActive">
            <div class="qr">
              @if (o.qrUrl) { <img [src]="mediaUrl(api, o.qrUrl)" [alt]="'QR code for ' + o.label" /> } @else { <dc-icon name="qr" [size]="28" /> }
            </div>
            <div class="body">
              <h3>{{ o.label }} @if (!o.isActive) { <span class="dc-badge">Hidden</span> }</h3>
              @if (o.accountTitle || o.accountNumber) { <p>{{ o.accountTitle }}@if (o.accountTitle && o.accountNumber) { · }<span class="dc-mono">{{ o.accountNumber }}</span></p> }
              <p class="dc-faint">Into {{ o.accountName }} ({{ kind[o.accountKind] }}) · {{ o.branchName ?? 'All branches' }}</p>
              @if (o.accountClosed) { <p class="dc-error">Its account is closed: guests do not see this option.</p> }
            </div>
            <div class="acts">
              <button type="button" class="dc-btn dc-btn--sm" (click)="edit(o)"><dc-icon name="edit" [size]="14" />Edit</button>
              <button type="button" class="dc-btn dc-btn--ghost dc-btn--sm" (click)="removing.set(o)"><dc-icon name="trash" [size]="14" />Remove</button>
            </div>
          </article>
        } @empty {
          @if (loaded()) { <p class="dc-faint empty">No ways to pay online yet.</p> }
        }
      </div>
    </section>

    <dc-sheet [open]="!!draft()" [label]="draft()?.id ? 'Edit way to pay' : 'Add a way to pay'" (closed)="draft.set(null)">
      @if (draft(); as d) {
        <form class="sheet-form" (ngSubmit)="save()">
          <h2>{{ d.id ? 'Edit ' + d.label : 'Add a way to pay' }}</h2>
          <label class="dc-field"><span>Name guests see</span>
            <input class="dc-input" name="label" maxlength="40" required [(ngModel)]="d.label" placeholder="e.g. Google Pay, JazzCash, Raast" /></label>
          <div class="row2">
            <label class="dc-field"><span>Money goes into</span>
              <select class="dc-select" name="account" required [(ngModel)]="d.accountId" (ngModelChange)="accountPicked(d)">
                @for (a of payInto(); track a.id) { <option [value]="a.id">{{ a.name }} · {{ kind[a.kind] }}</option> }
              </select></label>
            <label class="dc-field"><span>Offered at</span>
              <select class="dc-select" name="branch" [(ngModel)]="d.branchId" [disabled]="!!accountBranch(d)">
                <option value="">All branches</option>
                @for (b of branches.branches(); track b.id) { <option [value]="b.id">{{ b.name }}</option> }
              </select></label>
          </div>
          <div class="row2">
            <label class="dc-field"><span>Account title (optional)</span>
              <input class="dc-input" name="title" maxlength="80" [(ngModel)]="d.accountTitle" placeholder="Name on the account" /></label>
            <label class="dc-field"><span>Account / wallet number</span>
              <input class="dc-input" name="number" maxlength="60" [(ngModel)]="d.accountNumber" placeholder="IBAN, 03xx-xxxxxxx, UPI ID…" /></label>
          </div>
          <div class="dc-field"><span>QR code to scan</span>
            <div class="qr-row">
              @if (d.qrUrl) { <img class="qr-preview" [src]="mediaUrl(api, d.qrUrl)" alt="QR code preview" /> }
              <label class="dc-btn dc-btn--sm"><input type="file" accept="image/jpeg,image/png,image/webp" class="dc-sr-only" (change)="upload($event, d)" />
                <dc-icon name="upload" [size]="15" />{{ uploading() ? 'Uploading…' : d.qrUrl ? 'Replace' : 'Upload QR picture' }}</label>
              @if (d.qrUrl) { <button type="button" class="dc-btn dc-btn--ghost dc-btn--sm" (click)="d.qrUrl = null">Remove</button> }
            </div>
            <small>A clear photo or screenshot of your merchant QR (from your bank or wallet app). Add the QR, the number, or both.</small>
          </div>
          <label class="dc-field"><span>Note for guests (optional)</span>
            <textarea class="dc-textarea" name="note" maxlength="300" rows="2" [(ngModel)]="d.instructions" placeholder="e.g. Put your table number in the payment note"></textarea></label>
          <label class="dc-check"><input type="checkbox" name="active" [(ngModel)]="d.isActive" /> Show to guests</label>
          @if (error()) { <p class="dc-error" role="alert">{{ error() }}</p> }
          <div class="actions"><button type="button" class="dc-btn" (click)="draft.set(null)">Cancel</button>
            <button type="submit" class="dc-btn dc-btn--primary" [disabled]="busy() || uploading() || !d.label.trim() || !d.accountId || (!d.qrUrl && !d.accountNumber.trim())">
              <dc-icon name="save" [size]="16" />Save</button></div>
        </form>
      }
    </dc-sheet>

    <dc-sheet [open]="!!removing()" label="Remove a way to pay" (closed)="removing.set(null)">
      @if (removing(); as o) {
        <div class="sheet-form">
          <h2>Remove {{ o.label }}?</h2>
          <p class="dc-muted">Guests no longer see it. Payments already made with it stay in the records.</p>
          @if (error()) { <p class="dc-error" role="alert">{{ error() }}</p> }
          <div class="actions"><button type="button" class="dc-btn" (click)="removing.set(null)">Cancel</button>
            <button type="button" class="dc-btn dc-btn--danger" [disabled]="busy()" (click)="remove(o)">Remove</button></div>
        </div>
      }
    </dc-sheet>
  `,
  styles: `
    :host { display: grid; gap: var(--dc-space-4); }
    .head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
    h2 { display: flex; align-items: center; gap: 10px; margin: 0; font-size: var(--dc-text-lg); }
    .how { margin: 12px 0 16px; padding-left: 20px; display: grid; gap: 6px; font-size: var(--dc-text-sm); color: var(--dc-text-muted);
      a { color: var(--dc-brand-2); font-weight: 700; } }
    .options { display: grid; gap: 10px; }
    .option { display: grid; grid-template-columns: 84px 1fr auto; gap: 14px; align-items: center; padding: 12px; border-radius: var(--dc-radius-md);
      border: 1px solid var(--dc-border); background: var(--dc-surface-2);
      &.off { opacity: 0.7; }
      h3 { display: flex; align-items: center; gap: 8px; margin: 0 0 4px; font: 700 var(--dc-text-md) var(--dc-font-sans); }
      p { margin: 0; font-size: var(--dc-text-sm); } }
    .qr { width: 84px; height: 84px; display: grid; place-items: center; border-radius: 12px; background: #fff; color: #1c1917; overflow: hidden;
      img { width: 100%; height: 100%; object-fit: contain; } }
    .acts { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
    .empty { margin: 0; }
    .sheet-form { display: grid; gap: 12px; padding: var(--dc-space-5); h2 { margin: 0; } }
    .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    .qr-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; label { cursor: pointer; } }
    .qr-preview { width: 120px; height: 120px; object-fit: contain; border-radius: 12px; background: #fff; border: 1px solid var(--dc-border); }
    small { font-size: var(--dc-text-xs); color: var(--dc-text-faint); }
    .actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 4px; }
    @media (max-width: 560px) { .row2 { grid-template-columns: 1fr; } .option { grid-template-columns: 64px 1fr; .acts { grid-column: 1 / -1; } } .qr { width: 64px; height: 64px; } }
  `,
})
export class OnlinePaySettingsComponent {
  private readonly http = inject(HttpClient);
  protected readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);
  protected readonly branches = inject(BranchStore);
  protected readonly mediaUrl = mediaUrl;
  protected readonly kind = MONEY_ACCOUNT_KIND_LABEL;

  protected readonly options = signal<PayOption[]>([]);
  private readonly accounts = signal<MoneyAccount[]>([]);
  /** Online money lands in a bank or wallet account that is still open. */
  protected readonly payInto = computed(() => this.accounts().filter((a) => !a.archived && (a.kind === 'bank' || a.kind === 'wallet')));
  protected readonly loaded = signal(false);
  protected readonly draft = signal<Draft | null>(null);
  protected readonly removing = signal<PayOption | null>(null);
  protected readonly busy = signal(false);
  protected readonly uploading = signal(false);
  protected readonly error = signal('');

  constructor() {
    void this.load();
  }

  private async load() {
    try {
      const [options, accounts] = await Promise.all([
        firstValueFrom(this.http.get<PayOption[]>(`${this.api}/api/v1/pay-options`)),
        firstValueFrom(this.http.get<MoneyAccount[]>(`${this.api}/api/v1/money-accounts`)),
      ]);
      this.options.set(options);
      this.accounts.set(accounts);
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.loaded.set(true);
    }
  }

  protected edit(o: PayOption | null) {
    this.error.set('');
    const first = this.payInto()[0];
    const d: Draft = o
      ? { id: o.id, version: o.version, label: o.label, accountId: o.accountId, branchId: o.branchId ?? '', accountTitle: o.accountTitle ?? '',
          accountNumber: o.accountNumber ?? '', qrUrl: o.qrUrl, instructions: o.instructions ?? '', isActive: o.isActive }
      : { id: null, version: null, label: '', accountId: first?.id ?? '', branchId: first?.branchId ?? '', accountTitle: '',
          accountNumber: first?.number ?? '', qrUrl: null, instructions: '', isActive: true };
    this.draft.set(d);
  }

  /** An account kept by one branch: the option is for that branch only. */
  protected accountBranch(d: Draft) {
    return this.accounts().find((a) => a.id === d.accountId)?.branchId ?? null;
  }

  protected accountPicked(d: Draft) {
    const a = this.accounts().find((x) => x.id === d.accountId);
    if (a?.branchId) d.branchId = a.branchId;
    if (a?.number && !d.accountNumber.trim()) d.accountNumber = a.number;
  }

  protected async upload(event: Event, d: Draft) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    this.uploading.set(true);
    this.error.set('');
    try {
      const fd = new FormData();
      fd.append('file', file, file.name);
      const res = await firstValueFrom(this.http.post<{ url: string; kind: string }>(`${this.api}/api/v1/media`, fd, { params: { purpose: 'qr' } }));
      if (res.kind !== 'image') throw new Error('Upload a picture of the QR code');
      d.qrUrl = res.url;
      this.draft.set({ ...d });
    } catch (err) {
      this.error.set(err instanceof Error && !('status' in err) ? err.message : opsError(err));
    } finally {
      this.uploading.set(false);
    }
  }

  protected async save() {
    const d = this.draft();
    if (!d) return;
    this.busy.set(true);
    this.error.set('');
    const body = {
      ...(d.version ? { version: d.version } : {}),
      label: d.label.trim(), accountId: d.accountId, branchId: d.branchId || null,
      accountTitle: d.accountTitle.trim() || null, accountNumber: d.accountNumber.trim() || null,
      qrUrl: d.qrUrl, instructions: d.instructions.trim() || null, isActive: d.isActive,
    };
    try {
      if (d.id) await firstValueFrom(this.http.put(`${this.api}/api/v1/pay-options/${d.id}`, body));
      else await firstValueFrom(this.http.post(`${this.api}/api/v1/pay-options`, body));
      this.draft.set(null);
      this.toast.success(`${body.label} saved`);
      await this.load();
    } catch (err) {
      this.error.set(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected async remove(o: PayOption) {
    this.busy.set(true);
    this.error.set('');
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/pay-options/${o.id}/archive`, { version: o.version }));
      this.removing.set(null);
      this.toast.success(`${o.label} removed`);
      await this.load();
    } catch (err) {
      this.error.set(opsError(err));
    } finally {
      this.busy.set(false);
    }
  }
}
